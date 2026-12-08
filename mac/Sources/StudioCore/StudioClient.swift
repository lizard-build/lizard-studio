import Foundation

/// A chat as this app keeps it between launches.
public struct ChatInfo: Codable, Equatable, Sendable {
    public var id: String
    public var title: String
    public var cwd: String
    public var sessionId: String?
    public var model: String?
    public var effort: String?
    public var mode: String
    public var createdAt: Date
    public var updatedAt: Date
    /// Started from the Chrome extension; found running in the cloud.
    public var fromBrowser: Bool = false

    public init(id: String, title: String, cwd: String, mode: String, model: String? = nil) {
        self.id = id; self.title = title; self.cwd = cwd; self.mode = mode; self.model = model
        self.createdAt = Date(); self.updatedAt = Date()
    }
}

/// Claude asks before using a tool (`permission` frame).
public struct PermissionAsk: Identifiable, Equatable, Sendable {
    public var requestId: String
    public var toolName: String
    public var input: JSONValue
    public var suggestions: JSONValue?
    public var id: String { requestId }
}

public struct ModelOption: Identifiable, Equatable, Sendable {
    public var id: String
    public var label: String
    public var description: String

    public init(id: String, label: String, description: String = "") {
        self.id = id; self.label = label; self.description = description
    }
}

/// One chat while the app runs.
public final class Chat: Identifiable {
    public var info: ChatInfo
    public var transcript = Transcript()
    /// The host has a claude process for this chat.
    public var started = false
    public var running = false
    public var turnStartedAt: Date?
    public var permissions: [PermissionAsk] = []
    public var lastResult: TurnResult?
    public var historyState: HistoryState = .none
    public var queued: [PendingPrompt] = []
    public var unread = false

    public enum HistoryState: Equatable { case none, loading, loaded }
    public struct PendingPrompt: Equatable { public var text: String; public var images: [ImageAttachment] }

    public var id: String { info.id }

    init(info: ChatInfo) { self.info = info }
}

public struct ImageAttachment: Equatable, Sendable {
    public var mediaType: String
    public var base64: String
    public init(mediaType: String, base64: String) { self.mediaType = mediaType; self.base64 = base64 }
}

/// The host protocol from the Mac app's side. It speaks to the Studio host through the bridge
/// the way the extension's panel and worker do (session-runtime.js, chat.js): chats are host
/// sessions keyed by id, Claude's stream-json arrives as `event` frames, and `browser` frames
/// (browser_* and the Mac's mac_* tools) are answered by `opHandler`.
///
/// Everything runs on the main queue; `onChange` fires after each change for the UI.
public final class StudioClient {
    public enum Phase: Equatable {
        case idle
        case connecting(String)
        case connected
        /// The Chrome extension opened the cloud; this app stays off until asked.
        case takenOver
        case failed(String)
    }

    public private(set) var phase: Phase = .idle
    public private(set) var chats: [Chat] = []
    public private(set) var models: [ModelOption] = []
    public private(set) var hostVersion: Int?
    public private(set) var bridgeVersion: Int?
    public private(set) var restored = false
    /// Claude Code sign-in in the cloud: the link while it runs, the outcome after.
    public private(set) var claudeLoginURL: String?
    public private(set) var claudeLoginMessage: String?
    public private(set) var claudeLoginRunning = false
    public private(set) var folders: [String] = []
    public private(set) var browserCalls = 0

    public var onChange: () -> Void = {}
    /// Saves the chat list.
    public var persist: ([ChatInfo]) -> Void = { _ in }
    /// Answers one `browser` frame: op, args, chat id, reply.
    public var opHandler: (String, JSONValue, String, @escaping (JSONValue?, String?) -> Void) -> Void = { op, _, _, reply in
        reply(nil, "Unknown browser op: \(op)")
    }
    /// A chat's turn ended (for notifications).
    public var onTurnEnded: (Chat, TurnResult) -> Void = { _, _ in }

    private var bridge: BridgeTransport?
    private var outbox: [JSONValue] = []
    private var nextRequest = 1
    private var history: [String: (chat: String, events: [JSONValue])] = [:]
    private var pending: [String: (JSONValue) -> Void] = [:]

    public init(chats saved: [ChatInfo]) {
        chats = saved.sorted { $0.updatedAt > $1.updatedAt }.map(Chat.init(info:))
    }

    public func chat(_ id: String?) -> Chat? {
        guard let id else { return nil }
        return chats.first { $0.id == id }
    }

    // MARK: connection

    public func setConnecting(_ text: String) {
        phase = .connecting(text)
        onChange()
    }

    public func setFailed(_ text: String) {
        phase = .failed(text)
        onChange()
    }

    public func connect(to url: URL) {
        connect { events in
            let client = BridgeClient(onEvent: events)
            client.connect(to: url)
            return client
        }
    }

    /// `open` makes the transport; it reports through the handler it is given.
    public func connect(_ open: (@escaping @Sendable (BridgeEvent) -> Void) -> BridgeTransport) {
        bridge?.close()
        restored = false
        phase = .connecting("Connecting…")
        bridge = open { [weak self] event in
            DispatchQueue.main.async { self?.bridgeEvent(event) }
        }
        onChange()
    }

    public func disconnect() {
        bridge?.close()
        bridge = nil
        phase = .idle
        dropLive()
        onChange()
    }

    private func bridgeEvent(_ event: BridgeEvent) {
        switch event {
        case .open:
            phase = .connecting("Restoring chats…")
            // Say who we are first: the bridge then sends the Mac tools here (bridge v6).
            raw(["type": "cloudHello", "client": "mac"])
            raw(["type": "runtimeAttach", "windowId": 1])
            onChange()
        case .message(let msg):
            receive(msg)
        case .closed(let code, let reason):
            bridge = nil
            dropLive()
            if code == 4009 {
                phase = .takenOver
            } else if case .failed = phase {
            } else {
                phase = .failed(reason.isEmpty ? "The connection closed (\(code))." : reason)
            }
            onChange()
        }
    }

    /// The host's processes are out of reach: nothing runs as far as this app can tell.
    private func dropLive() {
        restored = false
        for c in chats {
            if c.running { c.transcript.settle() }
            c.started = false
            c.running = false
            c.permissions = []
        }
    }

    private func raw(_ msg: JSONValue) {
        bridge?.send(msg)
    }

    /// Chat traffic waits for the host's restore, as the extension's does.
    private func send(_ msg: JSONValue) {
        if restored, bridge != nil { bridge?.send(msg) } else { outbox.append(msg) }
    }

    private func requestId() -> String {
        defer { nextRequest += 1 }
        return "mac-\(nextRequest)-\(Int(Date().timeIntervalSince1970))"
    }

    // MARK: frames

    func receive(_ msg: JSONValue) {
        let type = msg["type"]?.string ?? ""
        let id = msg["id"]?.string
        switch type {
        case "cloudPong":
            return
        case "cloudHello":
            bridgeVersion = msg["bridgeVersion"]?.int
            for (cid, state) in msg["chats"]?.object ?? [:] {
                if let c = chat(cid), let at = state["lastResultAt"]?.double, at / 1000 > c.info.updatedAt.timeIntervalSince1970 {
                    c.unread = true
                }
            }
        case "daemonSnapshot":
            snapshot(msg["sessions"]?.array ?? [])
        case "daemonRestoreDone":
            restored = true
            phase = .connected
            let queued = outbox
            outbox = []
            for m in queued { bridge?.send(m) }
            if models.isEmpty { bridge?.send(["type": "refreshModels", "cwd": "/workspace"]) }
        case "ready":
            hostVersion = msg["version"]?.int
        case "models":
            models = (msg["models"]?.array ?? []).compactMap { m in
                guard let id = m["id"]?.string, let label = m["label"]?.string else { return nil }
                return ModelOption(id: id, label: label, description: m["description"]?.string ?? "")
            }
        case "browser":
            browserOp(msg)
            return
        case "transcript":
            historyFrame(msg)
        case "authUrl":
            claudeLoginURL = msg["url"]?.string
        case "authDone":
            claudeLoginRunning = false
            claudeLoginURL = nil
            claudeLoginMessage = (msg["ok"]?.bool ?? false) ? "Claude is signed in." : (msg["message"]?.string ?? "Sign-in failed.")
        case "cloudDirs", "cloudDone":
            if let req = msg["reqId"]?.string, let done = pending.removeValue(forKey: req) { done(msg) }
            if type == "cloudDirs" { folders = (msg["dirs"]?.array ?? []).compactMap { $0.string ?? $0["path"]?.string } }
        case "agentExit":
            if msg["agent"]?.string ?? "claude" == "claude" {
                for c in chats where c.started { c.started = false; if c.running { c.running = false; c.transcript.settle() } }
            }
        default:
            if let c = chat(id) { chatFrame(c, type: type, msg: msg) }
            else if type == "error", let text = msg["message"]?.string { claudeLoginMessage = text }
        }
        onChange()
    }

    private func snapshot(_ sessions: [JSONValue]) {
        for s in sessions {
            guard let sid = s["id"]?.string, (s["agent"]?.string ?? "claude") == "claude" else { continue }
            var c = chat(sid)
            if c == nil {
                // A chat the extension runs in the cloud: show it here too.
                guard let cwd = s["spec"]?["cwd"]?.string else { continue }
                var info = ChatInfo(id: sid, title: "Chat from Chrome", cwd: cwd,
                                    mode: s["spec"]?["permissionMode"]?.string ?? "default",
                                    model: s["spec"]?["model"]?.string)
                info.fromBrowser = true
                info.sessionId = s["sessionId"]?.string
                let created = Chat(info: info)
                chats.insert(created, at: 0)
                c = created
                save()
            }
            guard let c else { continue }
            c.started = s["started"]?.bool ?? false
            c.running = s["running"]?.bool ?? false
            if let session = s["sessionId"]?.string, c.info.sessionId != session { c.info.sessionId = session; save() }
            if c.running, c.turnStartedAt == nil {
                let ms = s["turnStartedAt"]?.double ?? 0
                c.turnStartedAt = ms > 0 ? Date(timeIntervalSince1970: ms / 1000) : Date()
            }
        }
    }

    private func chatFrame(_ c: Chat, type: String, msg: JSONValue) {
        switch type {
        case "started":
            c.started = true
        case "turnStarted":
            c.running = true
            c.turnStartedAt = c.turnStartedAt ?? Date()
        case "event":
            guard let data = msg["data"] else { return }
            switch c.transcript.apply(event: data) {
            case .initialized(let sessionId, _):
                c.started = true
                if c.info.sessionId != sessionId { c.info.sessionId = sessionId; save() }
            case .turnEnded(let result):
                c.running = false
                c.turnStartedAt = nil
                c.permissions = []
                c.lastResult = result
                c.info.updatedAt = Date()
                save()
                onTurnEnded(c, result)
                drainQueue(c)
            case .none:
                break
            }
        case "permission":
            guard let req = msg["requestId"]?.string else { return }
            c.permissions.removeAll { $0.requestId == req }
            c.permissions.append(PermissionAsk(requestId: req, toolName: msg["toolName"]?.string ?? "tool",
                                               input: msg["input"] ?? .null, suggestions: msg["suggestions"]))
        case "permissionCancel":
            c.permissions.removeAll { $0.requestId == msg["requestId"]?.string }
        case "interrupted":
            c.running = false
            c.turnStartedAt = nil
            c.permissions = []
            c.transcript.settle()
        case "exit":
            c.started = false
            if c.running {
                c.running = false
                c.transcript.settle()
            }
            c.turnStartedAt = nil
            c.permissions = []
        case "error", "needsFolder":
            if let text = msg["message"]?.string, !text.isEmpty { c.transcript.addNotice(text, error: true) }
            if type == "needsFolder" { c.running = false }
        default:
            break
        }
    }

    // MARK: chats

    @discardableResult
    public func newChat(cwd: String = "/workspace", mode: String = "default", model: String? = nil) -> Chat {
        let c = Chat(info: ChatInfo(id: "mac-" + UUID().uuidString.lowercased(), title: "New chat", cwd: cwd, mode: mode, model: model))
        c.historyState = .loaded
        chats.insert(c, at: 0)
        save()
        onChange()
        return c
    }

    public func deleteChat(_ c: Chat) {
        if c.started { send(["type": "close", "id": .string(c.id)]) }
        chats.removeAll { $0.id == c.id }
        save()
        onChange()
    }

    /// The cloud folder of a chat that has not started yet.
    public func setFolder(_ c: Chat, _ path: String) {
        guard !c.started else { return }
        c.info.cwd = path
        save()
        onChange()
    }

    public func rename(_ c: Chat, to title: String) {
        c.info.title = title
        save()
        onChange()
    }

    public func prompt(_ c: Chat, text: String, images: [ImageAttachment] = []) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty || !images.isEmpty else { return }
        if c.info.title == "New chat" || c.info.title == "Chat from Chrome" {
            c.info.title = String(trimmed.split(separator: "\n").first ?? "Chat").prefix(60).description
        }
        c.info.updatedAt = Date()
        // Move it to the top of the list.
        chats.removeAll { $0.id == c.id }
        chats.insert(c, at: 0)
        save()
        c.transcript.addUser(trimmed, images: images.count)
        if c.running {
            c.queued.append(Chat.PendingPrompt(text: trimmed, images: images))
        } else {
            sendPrompt(c, text: trimmed, images: images)
        }
        onChange()
    }

    private func sendPrompt(_ c: Chat, text: String, images: [ImageAttachment]) {
        ensureStarted(c)
        c.running = true
        c.turnStartedAt = Date()
        c.lastResult = nil
        send(["type": "prompt", "id": .string(c.id), "text": .string(text),
              "images": .array(images.map { ["mediaType": .string($0.mediaType), "data": .string($0.base64)] })])
    }

    private func drainQueue(_ c: Chat) {
        guard !c.queued.isEmpty, !c.running else { return }
        let next = c.queued.removeFirst()
        sendPrompt(c, text: next.text, images: next.images)
    }

    private func ensureStarted(_ c: Chat) {
        guard !c.started else { return }
        var start: [String: JSONValue] = [
            "type": "start", "id": .string(c.id), "agent": "claude", "cwd": .string(c.info.cwd),
            "permissionMode": .string(c.info.mode), "device": "mac",
        ]
        if let m = c.info.model, !m.isEmpty, m != "default" { start["model"] = .string(m) }
        if let e = c.info.effort, !e.isEmpty { start["effort"] = .string(e) }
        if let s = c.info.sessionId { start["resume"] = .string(s) }
        send(.object(start))
        c.started = true
    }

    public func stop(_ c: Chat) {
        c.queued = []
        send(["type": "interrupt", "id": .string(c.id)])
    }

    /// Model, effort or permission mode changed: a running process restarts with them (resuming).
    public func configure(_ c: Chat, model: String?? = nil, effort: String?? = nil, mode: String? = nil) {
        if let model { c.info.model = model }
        if let effort { c.info.effort = effort }
        if let mode { c.info.mode = mode }
        save()
        if c.started, !c.running {
            var m: [String: JSONValue] = ["type": "restartSession", "id": .string(c.id), "permissionMode": .string(c.info.mode)]
            if let model = c.info.model, model != "default" { m["model"] = .string(model) }
            if let effort = c.info.effort { m["effort"] = .string(effort) }
            send(.object(m))
        }
        onChange()
    }

    public func answer(_ c: Chat, _ ask: PermissionAsk, allow: Bool, always: Bool = false, answers: JSONValue? = nil, message: String? = nil) {
        var m: [String: JSONValue] = ["type": "permissionResult", "id": .string(c.id), "requestId": .string(ask.requestId),
                                      "behavior": allow ? "allow" : "deny"]
        if allow, always, let s = ask.suggestions, case .array(let list) = s, !list.isEmpty { m["updatedPermissions"] = s }
        if let answers { m["updatedInput"] = ["answers": answers] }
        if !allow { m["message"] = .string(message ?? "The user denied this tool use.") }
        send(.object(m))
        c.permissions.removeAll { $0.requestId == ask.requestId }
        onChange()
    }

    /// Replays the session's history from the cloud (once per chat per launch).
    public func loadHistory(_ c: Chat) {
        guard c.historyState == .none, let session = c.info.sessionId else {
            if c.info.sessionId == nil { c.historyState = .loaded }
            return
        }
        c.historyState = .loading
        let req = requestId()
        history[req] = (c.id, [])
        send(["type": "loadTranscript", "id": .string(c.id), "sessionId": .string(session), "cwd": .string(c.info.cwd), "requestId": .string(req)])
        onChange()
    }

    private func historyFrame(_ msg: JSONValue) {
        guard let req = msg["requestId"]?.string, var entry = history[req] else { return }
        entry.events += msg["events"]?.array ?? []
        history[req] = entry
        guard msg["done"]?.bool ?? true else { return }
        history[req] = nil
        guard let c = chat(entry.chat) else { return }
        var t = Transcript()
        t.applyHistory(entry.events)
        // Live messages of a running turn may already be here; keep those the file lacks.
        let known = Set(t.messages.map(\.id))
        let live = c.transcript
        c.transcript = t
        c.transcript.append(live.messages.filter { !known.contains($0.id) && $0.role != .user })
        c.historyState = .loaded
        if c.info.title == "Chat from Chrome", let first = t.messages.first(where: { $0.role == .user })?.plainText, !first.isEmpty {
            c.info.title = String(first.prefix(60))
            save()
        }
    }

    // MARK: browser and Mac ops

    private func browserOp(_ msg: JSONValue) {
        guard let bid = msg["bid"]?.int else { return }
        let op = msg["op"]?.string ?? ""
        browserCalls += 1
        onChange()
        opHandler(op, msg["args"] ?? .object([:]), msg["session"]?.string ?? "") { [weak self] data, error in
            DispatchQueue.main.async {
                guard let self else { return }
                var reply: [String: JSONValue] = ["type": "browserResult", "bid": .number(Double(bid)), "ok": .bool(error == nil)]
                if let data { reply["data"] = data }
                if let error { reply["error"] = .string(error) }
                // Straight to the bridge: the host waits for this.
                self.raw(.object(reply))
                self.browserCalls -= 1
                self.onChange()
            }
        }
    }

    // MARK: cloud helpers

    public func listFolders(_ done: @escaping ([String]) -> Void = { _ in }) {
        let req = requestId()
        pending[req] = { msg in done((msg["dirs"]?.array ?? []).compactMap { $0.string ?? $0["path"]?.string }) }
        raw(["type": "cloudListDirs", "reqId": .string(req)])
    }

    public func makeFolder(_ name: String, _ done: @escaping (String?, String?) -> Void) {
        let req = requestId()
        pending[req] = { msg in done(msg["path"]?.string, msg["error"]?.string) }
        raw(["type": "cloudMkdir", "reqId": .string(req), "name": .string(name)])
    }

    public func cloneRepo(_ url: String, _ done: @escaping (String?, String?) -> Void) {
        let req = requestId()
        pending[req] = { msg in done(msg["path"]?.string, msg["error"]?.string) }
        raw(["type": "cloudClone", "reqId": .string(req), "url": .string(url)])
    }

    public func setIdleMinutes(_ minutes: Int) { raw(["type": "cloudConfig", "idleMinutes": .number(Double(minutes))]) }

    public func pauseCloud() { raw(["type": "cloudPauseNow"]) }

    public func claudeLogin() {
        claudeLoginRunning = true
        claudeLoginMessage = nil
        claudeLoginURL = nil
        send(["type": "authLogin", "id": "mac-login"])
        onChange()
    }

    public func claudeLoginCode(_ code: String) {
        send(["type": "authCode", "id": "mac-login", "code": .string(code.trimmingCharacters(in: .whitespacesAndNewlines))])
    }

    public func claudeLoginCancel() {
        claudeLoginRunning = false
        claudeLoginURL = nil
        send(["type": "authCancel"])
        onChange()
    }

    private func save() { persist(chats.map(\.info)) }
}

extension Transcript {
    /// Adds messages kept from before a history replay.
    mutating func append(_ more: [ChatMessage]) {
        for m in more { appendMessage(m) }
    }
}
