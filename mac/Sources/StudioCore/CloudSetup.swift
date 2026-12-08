import Foundation

/// What this app remembers about the user's Studio cloud.
public struct CloudState: Codable, Equatable, Sendable {
    public var workspaceId: String?
    public var projectId: String?
    public var sandboxId: String?
    public var bridgeKey: String?
    public var hostname: String?
    public var portToken: String?
    public var hostVersion: String?
    /// The branch the host came from ("" = npm), so a changed choice installs again.
    public var hostSource: String?
    public var size: String?

    public init() {}
}

/// Finds (or creates) the user's Lizard Studio sandbox, wakes it, makes sure the Studio host
/// runs there and returns the bridge's WebSocket URL. The Chrome extension sets up the same
/// sandbox (src/cloud.js): one workspace and project "Lizard Studio", volume "studio-data",
/// a sandbox from template "claude" with metadata lizardStudio=host. Both clients share it.
public final class CloudSetup: @unchecked Sendable {
    public static let name = "Lizard Studio"
    public static let region = "us-east-1"
    public static let bridgePort = 8789
    public static let hostPackage = "@lizard-build/lizard-studio-host"

    public let api: LizardAPI
    private let lock = NSLock()
    private var _state: CloudState
    private let save: @Sendable (CloudState) -> Void
    /// "" installs the newest host from npm; a branch name installs that branch of
    /// lizard-build/lizard-studio instead (to try host changes before they ship).
    public var hostBranch: String = ""

    public init(api: LizardAPI, state: CloudState, save: @escaping @Sendable (CloudState) -> Void) {
        self.api = api
        self._state = state
        self.save = save
    }

    public var state: CloudState { lock.withLock { _state } }

    private func update(_ change: (inout CloudState) -> Void) {
        let s = lock.withLock { () -> CloudState in change(&_state); return _state }
        save(s)
    }

    public func forget() { update { $0 = CloudState() } }

    // MARK: ensure

    public func ensure(progress: @escaping @Sendable (String) -> Void) async throws -> URL {
        var setup = false
        var sb = try await sandboxInfo(state.sandboxId)
        if sb == nil {
            progress("Finding your Lizard Studio cloud…")
            sb = try await findSandbox()
            setup = true
        }
        if sb == nil {
            progress("Creating your Lizard Studio cloud…")
            sb = try await createSandbox()
            setup = true
        }
        guard var box = sb, let id = box["id"]?.string else { throw LizardError("No sandbox.", code: "SANDBOX_GONE") }
        let status = box["status"]?.string ?? ""
        if ["paused", "pausing", "crashed"].contains(status) {
            progress("Waking the sandbox…")
            do { try await api.call("POST", "/api/sandboxes/\(id)/resume", body: .object([:]), timeout: 180) }
            catch let e as LizardError where e.status == 409 {}
            setup = true
        }
        box = try await waitRunning(id)
        if setup || state.bridgeKey == nil || state.hostSource != hostBranch {
            progress("Starting the Lizard Studio host…")
            try await runSetup(id)
        }
        let exposed = (box["exposedPorts"]?.array ?? []).contains { ($0["port"]?.int ?? $0.int) == Self.bridgePort }
        if !exposed || state.hostname == nil {
            try await exposeBridge(id)
        } else if let token = box["accessToken"]?.string, token != state.portToken {
            update { $0.portToken = token }
        }
        // The agent logins from the project's Agents page; a refusal changes nothing here.
        _ = try? await api.call("POST", "/api/studio/agent-env", body: ["sandboxId": .string(id)], timeout: 30)
        return try bridgeURL()
    }

    public func bridgeURL() throws -> URL {
        let s = state
        guard let host = s.hostname, let key = s.bridgeKey else { throw LizardError("The cloud is not set up.", code: "SETUP_FAILED") }
        var c = URLComponents()
        c.scheme = "wss"
        c.host = host
        c.path = "/studio"
        c.queryItems = [URLQueryItem(name: "k", value: key), URLQueryItem(name: "client", value: "mac"),
                        URLQueryItem(name: "lizard_token", value: s.portToken ?? "")]
        guard let url = c.url else { throw LizardError("Bad bridge address.", code: "SETUP_FAILED") }
        return url
    }

    // MARK: sandbox

    func sandboxInfo(_ id: String?) async throws -> JSONValue? {
        guard let id, !id.isEmpty else { return nil }
        do {
            let sb = try await api.call("GET", "/api/sandboxes/\(id)")
            let status = sb["status"]?.string ?? ""
            if !(sb["deletedAt"]?.isNull ?? true) || ["deleted", "stopped", "terminated", "failed"].contains(status) { return nil }
            return sb
        } catch let e as LizardError where e.status == 404 || e.status == 410 || e.status == 403 {
            return nil
        }
    }

    /// The Studio sandbox the extension made: in project "Lizard Studio", newest first.
    func findSandbox() async throws -> JSONValue? {
        guard let project = try await findProject(create: false), let pid = project["id"]?.string else { return nil }
        let list = try await api.call("GET", "/api/projects/\(pid)/sandboxes").array ?? []
        let alive = list.filter { ["running", "pausing", "paused", "resuming", "crashed"].contains($0["status"]?.string ?? "") }
        let pick = alive.first { $0["template"]?.string == "claude" } ?? alive.first
        guard let id = pick?["id"]?.string else { return nil }
        update { $0.sandboxId = id; $0.bridgeKey = nil; $0.hostname = nil; $0.portToken = nil }
        return try await sandboxInfo(id)
    }

    func findProject(create: Bool) async throws -> JSONValue? {
        let workspaces = list(try await api.call("GET", "/api/workspaces"), key: "workspaces")
        var ws = workspaces.first { $0["id"]?.string == state.workspaceId && state.workspaceId != nil }
            ?? workspaces.first { $0["name"]?.string == Self.name }
        if ws == nil {
            guard create else { return nil }
            ws = try await api.call("POST", "/api/workspaces", body: ["name": .string(Self.name)])
        }
        guard let wid = ws?["id"]?.string else { return nil }
        update { $0.workspaceId = wid }
        let projects = list(try await api.call("GET", "/api/projects"), key: "projects")
        var project = projects.first { $0["id"]?.string == state.projectId && state.projectId != nil }
            ?? projects.first { $0["name"]?.string == Self.name && ($0["workspaceId"]?.string ?? $0["workspace_id"]?.string) == wid }
        if project == nil {
            guard create else { return nil }
            project = try await api.call("POST", "/api/projects", body: ["name": .string(Self.name), "workspaceId": .string(wid)])
        }
        if let pid = project?["id"]?.string { update { $0.projectId = pid } }
        return project
    }

    private func list(_ v: JSONValue, key: String) -> [JSONValue] { v.array ?? v[key]?.array ?? [] }

    func createSandbox() async throws -> JSONValue? {
        guard let project = try await findProject(create: true), let pid = project["id"]?.string else {
            throw LizardError("Could not make the Lizard Studio project.", code: "SETUP_FAILED")
        }
        _ = try await api.call("POST", "/api/projects/\(pid)/volumes", body: [
            "name": "studio-data", "sizeGb": 50, "getOrCreate": true, "region": .string(Self.region),
        ])
        let size = state.size ?? "medium"
        // The bridge pauses its own sandbox with the session key. Lizard gives one only to a
        // sign-in that is not an OAuth app's (an API key here).
        let body: JSONValue = [
            "projectId": .string(pid), "template": "claude", "size": .string(size), "region": .string(Self.region),
            "timeoutMs": 7_200_000, "onTimeout": "pause", "volumeName": "studio-data", "withSessionKey": true,
            "metadata": ["lizardStudio": "host"],
        ]
        let deadline = Date().addingTimeInterval(7 * 60)
        while true {
            do {
                let sb = try await api.call("POST", "/api/sandboxes", body: body, timeout: 180)
                update { $0.sandboxId = sb["id"]?.string; $0.bridgeKey = nil; $0.hostname = nil; $0.portToken = nil; $0.size = size }
                return sb
            } catch let e as LizardError {
                if e.code == "volume_attached", Date() < deadline { try await Task.sleep(nanoseconds: 15_000_000_000); continue }
                if e.code == "SESSION_REQUIRED" {
                    throw LizardError("Lizard lets only an API key create the Lizard Studio cloud. Set it up once from the Lizard Studio Chrome extension, or sign in with an API key.", code: "NEEDS_KEY", status: e.status)
                }
                if e.status == 402 { throw LizardError("Start Lizard Pro on lizard.build to create the Lizard Studio cloud.", code: "NEEDS_PLAN", status: 402) }
                throw e
            }
        }
    }

    func waitRunning(_ id: String) async throws -> JSONValue {
        let deadline = Date().addingTimeInterval(4 * 60)
        while true {
            guard let sb = try await sandboxInfo(id) else {
                update { $0.sandboxId = nil }
                throw LizardError("The sandbox is gone.", code: "SANDBOX_GONE")
            }
            let status = sb["status"]?.string ?? ""
            if status == "running" { return sb }
            if status == "crashed" || status == "failed" { throw LizardError("The sandbox did not start.", code: "SANDBOX_DEAD") }
            if Date() > deadline { throw LizardError("The sandbox is taking too long to start.", code: "SANDBOX_SLOW") }
            try await Task.sleep(nanoseconds: 2_000_000_000)
        }
    }

    /// Lizard's exec API: runs a bash script in the sandbox and returns its stdout.
    public func exec(_ id: String, _ script: String, timeout: Int = 300) async throws -> String {
        var r = try await api.call("POST", "/api/sandboxes/\(id)/exec",
                                   body: ["cmd": ["bash", "-c", .string(script)], "timeoutMs": .number(Double(timeout * 1000))],
                                   timeout: TimeInterval(timeout + 20))
        if let op = r["operationId"]?.string, r["exitCode"]?.int == nil {
            let deadline = Date().addingTimeInterval(TimeInterval(timeout + 30))
            while Date() < deadline {
                try await Task.sleep(nanoseconds: 2_000_000_000)
                let polled = try await api.call("GET", "/api/sandboxes/\(id)/exec-operations/\(op)")
                let result = polled["result"] ?? polled
                if result["exitCode"]?.int != nil || ["done", "failed"].contains(polled["status"]?.string ?? "") { r = result; break }
            }
        }
        let code = r["exitCode"]?.int ?? 0
        if code != 0 {
            let err = (r["stderr"]?.string ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                .split(separator: "\n").suffix(3).joined(separator: " ")
            throw LizardError(err.isEmpty ? "Setup exited with code \(code)" : err, code: "SETUP_FAILED")
        }
        return r["stdout"]?.string ?? ""
    }

    /// Installs or updates the Studio host and starts the bridge (the host's cloud-setup.sh).
    func runSetup(_ id: String) async throws {
        let api = LizardAuth.base.absoluteString
        let branch = hostBranch.trimmingCharacters(in: .whitespaces)
        let script: String
        if branch.isEmpty || branch.range(of: "^[A-Za-z0-9._/-]+$", options: .regularExpression) == nil {
            script = """
            set -e
            t=$(mktemp -d)
            u=$(curl -fsSL --retry 3 -m 30 https://registry.npmjs.org/\(Self.hostPackage)/latest | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).dist.tarball))')
            curl -fsSL --retry 3 -m 120 "$u" | tar xz -C "$t"
            STUDIO_HOST_PKG="$t/package" bash "$t/package/src/host/cloud-setup.sh" ensure '\(id)' '\(api)'
            """
        } else {
            // A branch of the repository: cloud-setup.sh installs it as a development host.
            script = """
            set -e
            t=$(mktemp -d)
            curl -fsSL --retry 3 -m 120 'https://codeload.github.com/lizard-build/lizard-studio/tar.gz/refs/heads/\(branch)' | tar xz -C "$t"
            d=$(ls -d "$t"/*/ | head -1)
            STUDIO_HOST_SRC="${d}src/host" bash "${d}src/host/cloud-setup.sh" ensure '\(id)' '\(api)'
            """
        }
        let out = try await exec(id, script, timeout: 300)
        guard let key = Self.match(out, "@@KEY@@([A-Za-z0-9_-]+)") else {
            throw LizardError("The sandbox didn't report its bridge key.", code: "SETUP_FAILED")
        }
        let version = Self.match(out, "@@HOST@@(\\S+)")
        update { $0.bridgeKey = key; $0.hostVersion = version; $0.hostSource = branch }
    }

    func exposeBridge(_ id: String) async throws {
        let r = try await api.call("POST", "/api/sandboxes/\(id)/expose/\(Self.bridgePort)", body: .object([:]))
        let url = r["url"]?.string.flatMap(URL.init(string:))
        let hostname = r["hostname"]?.string ?? url?.host ?? "\(id)-\(Self.bridgePort).sandbox.\(Self.region).onlizard.com"
        var token = r["accessToken"]?.string
        if token == nil, let url, let c = URLComponents(url: url, resolvingAgainstBaseURL: false) {
            token = c.queryItems?.first { $0.name == "lizard_token" }?.value
        }
        update { $0.hostname = hostname; $0.portToken = token }
    }

    static func match(_ text: String, _ pattern: String) -> String? {
        guard let re = try? NSRegularExpression(pattern: pattern),
              let m = re.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)),
              m.numberOfRanges > 1, let r = Range(m.range(at: 1), in: text) else { return nil }
        return String(text[r])
    }
}
