import AppKit
import Foundation
import StudioCore
import UserNotifications

/// An action on this Mac that waits for the user's answer in the app.
struct DeviceAsk: Identifiable {
    let id = UUID()
    let chatId: String
    let op: String
    let args: JSONValue
    let summary: String
    let reply: (Bool) -> Void
}

/// The app's state: Lizard sign-in, the cloud connection, chats, and what Claude may do on this Mac.
@MainActor
final class AppModel: ObservableObject {
    static let shared = AppModel()

    enum Account: Equatable { case unknown, signedOut, signedIn(String) }

    @Published private(set) var account: Account = .unknown
    @Published var selectedChatId: String?
    @Published private(set) var deviceAsks: [DeviceAsk] = []
    @Published var signInError: String?
    @Published var signingIn = false
    @Published var drafts: [String: String] = [:]
    /// Bumped on every change of the client's state, so views redraw.
    @Published private(set) var revision = 0

    let settings = AppSettings()
    let client: StudioClient
    let auth: LizardAuth
    let cloud: CloudSetup
    let chrome: ChromeController
    let mac = MacController()

    /// Mac actions the user already approved in Claude's own ask: op + args, for a minute.
    private var preApproved: [(key: String, until: Date)] = []
    /// Chats where the user allowed every Mac action.
    private var trustedChats: Set<String> = []
    /// File copies already approved: later chunks of the same path go through.
    private var approvedFiles: [String: Date] = [:]
    private var reconnectDelay: TimeInterval = 2
    private var reconnectTask: Task<Void, Never>?
    private var connecting = false
    /// The last failure needs the user (a plan, an API key): don't retry it on a timer.
    private var stuck = false
    private var lastActivity = Date()

    private init() {
        let saved = Storage.load([ChatInfo].self, "chats.json") ?? []
        client = StudioClient(chats: saved)
        let creds = Storage.loadCredentials()
        auth = LizardAuth(credentials: creds) { Storage.saveCredentials($0) }
        cloud = CloudSetup(api: LizardAPI(auth: auth), state: Storage.load(CloudState.self, "cloud.json") ?? CloudState()) {
            Storage.save($0, "cloud.json")
        }
        // UserDefaults reads are safe from any thread; Chrome ops run off the main one.
        chrome = ChromeController(appName: { UserDefaults.standard.string(forKey: "browserApp") ?? "Google Chrome" })
        account = creds == nil ? .signedOut : .signedIn(creds?.user ?? "")
        selectedChatId = client.chats.first?.id

        client.onChange = { [weak self] in self?.clientChanged() }
        client.persist = { Storage.save($0, "chats.json") }
        client.opHandler = { [weak self] op, args, session, reply in
            Task { @MainActor in self?.handleOp(op, args, session, reply) }
        }
        client.onTurnEnded = { [weak self] chat, result in self?.turnEnded(chat, result) }

        startIdleWatch()
        if creds != nil { connect() }
    }

    var selectedChat: Chat? { client.chat(selectedChatId) }

    private func clientChanged() {
        revision &+= 1
        lastActivity = client.chats.contains { $0.running } ? Date() : lastActivity
        if case .failed = client.phase { scheduleReconnect() }
    }

    // MARK: sign-in

    func signInWithLizard() {
        signingIn = true
        signInError = nil
        Task {
            do {
                let creds = try await OAuthLoopback.signIn()
                await finishSignIn(creds)
            } catch {
                signInError = error.localizedDescription
            }
            signingIn = false
        }
    }

    func signIn(apiKey: String) {
        let key = apiKey.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !key.isEmpty else { return }
        signingIn = true
        signInError = nil
        Task {
            await finishSignIn(LizardCredentials(kind: .apiKey, accessToken: key))
            signingIn = false
        }
    }

    private func finishSignIn(_ creds: LizardCredentials) async {
        await auth.set(creds)
        do {
            let me = try await cloud.api.call("GET", "/api/auth/me")
            let name = me["username"]?.string ?? me["githubLogin"]?.string ?? ""
            await auth.setUser(name)
            account = .signedIn(name)
            connect()
        } catch {
            await auth.set(nil)
            account = .signedOut
            signInError = error.localizedDescription
        }
    }

    func signOut() {
        client.disconnect()
        reconnectTask?.cancel()
        Task { await auth.set(nil) }
        cloud.forget()
        account = .signedOut
    }

    // MARK: cloud connection

    func connect() {
        guard !connecting else { return }
        stuck = false
        reconnectTask?.cancel()
        connecting = true
        lastActivity = Date()
        cloud.hostBranch = settings.hostBranch
        client.setConnecting("Checking your cloud…")
        Task {
            do {
                let url = try await cloud.ensure { text in
                    Task { @MainActor in AppModel.shared.client.setConnecting(text) }
                }
                client.connect(to: url)
                reconnectDelay = 2
            } catch let e as LizardError {
                stuck = ["NEEDS_KEY", "NEEDS_PLAN"].contains(e.code)
                if e.code == "SIGNED_OUT" { account = .signedOut; client.disconnect() }
                else { client.setFailed(e.message) }
            } catch {
                client.setFailed(error.localizedDescription)
            }
            connecting = false
        }
    }

    /// After a drop the sandbox may have paused or been replaced: `ensure` wakes or finds it.
    private func scheduleReconnect() {
        guard reconnectTask == nil, !stuck, !connecting, case .signedIn = account else { return }
        let delay = reconnectDelay
        reconnectDelay = min(60, reconnectDelay * 2)
        reconnectTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(delay * 1_000_000_000))
            guard !Task.isCancelled else { return }
            self?.reconnectTask = nil
            self?.connect()
        }
    }

    /// Take the cloud back from the Chrome extension.
    func useHere() { connect() }

    /// Stay connected only while someone uses the app or a turn runs, so the sandbox can pause.
    private func startIdleWatch() {
        Timer.scheduledTimer(withTimeInterval: 60, repeats: true) { _ in
            Task { @MainActor in
                let m = AppModel.shared
                guard m.client.phase == .connected, !NSApp.isActive,
                      !m.client.chats.contains(where: { $0.running || !$0.permissions.isEmpty }),
                      m.deviceAsks.isEmpty, m.client.browserCalls == 0,
                      Date().timeIntervalSince(m.lastActivity) > 10 * 60 else { return }
                m.client.disconnect()
            }
        }
    }

    func noteActivity() {
        lastActivity = Date()
        if case .signedIn = account, client.phase == .idle { connect() }
    }

    // MARK: chats

    @discardableResult
    func newChat(folder: String? = nil) -> Chat {
        let c = client.newChat(cwd: folder ?? settings.defaultFolder, mode: settings.defaultMode,
                               model: settings.defaultModel == "default" ? nil : settings.defaultModel)
        selectedChatId = c.id
        return c
    }

    func send(_ text: String, images: [ImageAttachment] = [], in chat: Chat? = nil) {
        noteActivity()
        let c = chat ?? selectedChat ?? newChat()
        client.prompt(c, text: text, images: images)
        drafts[c.id] = ""
    }

    func open(_ chat: Chat) {
        selectedChatId = chat.id
        chat.unread = false
        if chat.historyState == .none, client.restored { client.loadHistory(chat) }
        revision &+= 1
    }

    // MARK: permissions

    func answer(_ chat: Chat, _ ask: PermissionAsk, allow: Bool, always: Bool = false, answers: JSONValue? = nil) {
        if allow, ask.toolName.hasPrefix("mcp__mac__") {
            // The user just said yes to this exact call in Claude's ask; don't ask twice.
            let name = String(ask.toolName.dropFirst("mcp__mac__".count))
            for op in Self.ops(forTool: name) {
                preApproved.append((Self.key(op, ask.input, tool: name), Date().addingTimeInterval(60)))
            }
            if always { trustedChats.insert(chat.id) }
        }
        client.answer(chat, ask, allow: allow, always: always, answers: answers)
    }

    private static func ops(forTool name: String) -> [String] {
        switch name {
        case "file_get": return ["mac_file_read"]
        case "file_put": return ["mac_file_write"]
        default: return ["mac_" + name]
        }
    }

    /// What identifies one Mac action: the op and its arguments (file copies: the path).
    private static func key(_ op: String, _ args: JSONValue, tool: String? = nil) -> String {
        if op == "mac_file_read" || op == "mac_file_write" { return op + "|" + (args["path"]?.string ?? "") }
        return op + "|" + args.jsonText()
    }

    func answerDevice(_ ask: DeviceAsk, allow: Bool, forChat: Bool = false) {
        if allow, forChat { trustedChats.insert(ask.chatId) }
        if allow, ask.op == "mac_file_read" || ask.op == "mac_file_write" {
            approvedFiles[Self.key(ask.op, ask.args)] = Date().addingTimeInterval(600)
        }
        deviceAsks.removeAll { $0.id == ask.id }
        ask.reply(allow)
    }

    // MARK: ops from the host

    private func handleOp(_ op: String, _ args: JSONValue, _ session: String, _ reply: @escaping (JSONValue?, String?) -> Void) {
        noteActivity()
        let finish: (OpReply) -> Void = { r in reply(r.ok ? (r.data ?? .null) : nil, r.ok ? nil : (r.error ?? "Failed.")) }
        if op.hasPrefix("mac_") {
            macOp(op, args, session, finish)
            return
        }
        guard settings.browserControl else {
            finish(.failure("The user turned off browser control in Lizard Studio (Settings → Browser). Ask them to turn it on, or work without the browser."))
            return
        }
        let chrome = self.chrome
        Task.detached { finish(await chrome.handle(op: op, args: args, session: session)) }
    }

    private func macOp(_ op: String, _ args: JSONValue, _ session: String, _ finish: @escaping (OpReply) -> Void) {
        let run = { [mac] in Task.detached { finish(await mac.handle(op: op, args: args)) } }
        let policy = settings.macControl
        if policy == .off {
            finish(.failure("The user turned off Mac control in Lizard Studio (Settings → Mac). Continue without it and say what you could not do."))
            return
        }
        let now = Date()
        preApproved.removeAll { $0.until < now }
        approvedFiles = approvedFiles.filter { $0.value > now }
        let key = Self.key(op, args)
        if let i = preApproved.firstIndex(where: { $0.key == key }) {
            preApproved.remove(at: i)
            if op == "mac_file_read" || op == "mac_file_write" { approvedFiles[key] = now.addingTimeInterval(600) }
            _ = run()
            return
        }
        if policy == .allow || trustedChats.contains(session) || approvedFiles[key] != nil
            || (policy == .askActions && MacController.isReadOnly(op: op, args: args)) {
            _ = run()
            return
        }
        let ask = DeviceAsk(chatId: session, op: op, args: args, summary: MacController.describe(op: op, args: args)) { allowed in
            if allowed { _ = run() }
            else { finish(.failure("The user refused this action on their Mac. Do not retry it; ask what to do instead.")) }
        }
        deviceAsks.append(ask)
        if client.chat(session) != nil, selectedChatId != session, !NSApp.isActive { selectedChatId = session }
        NSApp.requestUserAttention(.criticalRequest)
        notify(title: "Lizard Studio wants to act on your Mac", body: ask.summary, id: "ask-\(ask.id)")
        // The host gives up after a few minutes; answer before it does.
        DispatchQueue.main.asyncAfter(deadline: .now() + 170) { [weak self] in
            guard let self, self.deviceAsks.contains(where: { $0.id == ask.id }) else { return }
            self.deviceAsks.removeAll { $0.id == ask.id }
            finish(.failure("The user did not answer in time. Ask them before trying again."))
        }
    }

    // MARK: notifications

    private func turnEnded(_ chat: Chat, _ result: TurnResult) {
        if selectedChatId != chat.id || !NSApp.isActive { chat.unread = true }
        guard settings.notifyWhenDone, !NSApp.isActive else { return }
        let text = chat.transcript.messages.last { $0.role == .assistant }?.plainText ?? result.text
        notify(title: chat.info.title, body: String(text.prefix(180)), id: "done-\(chat.id)")
    }

    func notify(title: String, body: String, id: String) {
        guard Bundle.main.bundleIdentifier != nil else { return }
        let center = UNUserNotificationCenter.current()
        center.requestAuthorization(options: [.alert, .sound]) { granted, _ in
            guard granted else { return }
            let content = UNMutableNotificationContent()
            content.title = title
            content.body = body
            center.add(UNNotificationRequest(identifier: id, content: content, trigger: nil))
        }
    }
}
