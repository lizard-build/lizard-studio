import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

public enum BridgeEvent: Sendable {
    case open
    case message(JSONValue)
    case closed(code: Int, reason: String)
}

/// A link to the bridge: the WebSocket below, or a stand-in in tests.
public protocol BridgeTransport: AnyObject {
    func send(_ message: JSONValue)
    func close()
}

/// The WebSocket to the bridge in the Studio sandbox (src/host/cloud-bridge.mjs). Messages are
/// the host's JSON frames, one per text message, exactly as the extension sends and gets them.
public final class BridgeClient: NSObject, URLSessionWebSocketDelegate, BridgeTransport, @unchecked Sendable {
    public typealias Event = BridgeEvent

    /// A bridge answers in well under a second; past this the sandbox is asleep or gone.
    static let openTimeout: TimeInterval = 15
    static let pingInterval: TimeInterval = 20

    private let onEvent: @Sendable (Event) -> Void
    private let queue = DispatchQueue(label: "build.lizard.studio.bridge")
    private var session: URLSession?
    private var task: URLSessionWebSocketTask?
    private var pinger: Timer?
    private var opened = false
    private var finished = false

    public init(onEvent: @escaping @Sendable (Event) -> Void) {
        self.onEvent = onEvent
    }

    public func connect(to url: URL) {
        queue.sync {
            let config = URLSessionConfiguration.default
            config.timeoutIntervalForRequest = Self.openTimeout
            let session = URLSession(configuration: config, delegate: self, delegateQueue: nil)
            let task = session.webSocketTask(with: url)
            // Screenshots and transcript pages run to megabytes; the default cap is 1 MB.
            task.maximumMessageSize = 64 * 1024 * 1024
            self.session = session
            self.task = task
            task.resume()
            receive(task)
        }
        queue.asyncAfter(deadline: .now() + Self.openTimeout) { [weak self] in
            guard let self, !self.opened, !self.finished else { return }
            self.finish(code: 4000, reason: "The cloud did not answer.")
        }
    }

    public func send(_ message: JSONValue) {
        let text = message.jsonText()
        queue.async { [weak self] in
            guard let self else { return }
            self.task?.send(.string(text)) { [weak self] error in
                if let error { self?.finish(code: 1006, reason: error.localizedDescription) }
            }
        }
    }

    public func close() {
        queue.async { [weak self] in
            guard let self, !self.finished else { return }
            self.finished = true
            self.stopPinger()
            self.task?.cancel(with: .normalClosure, reason: nil)
            self.session?.invalidateAndCancel()
        }
    }

    private func receive(_ task: URLSessionWebSocketTask) {
        task.receive { [weak self] result in
            guard let self else { return }
            switch result {
            case .success(let message):
                self.markOpen()
                var text = ""
                switch message {
                case .string(let s): text = s
                case .data(let d): text = String(decoding: d, as: UTF8.self)
                @unknown default: break
                }
                if let json = try? JSONValue.parse(text) { self.onEvent(.message(json)) }
                self.receive(task)
            case .failure(let error):
                let code = task.closeCode.rawValue
                let reason = task.closeReason.map { String(decoding: $0, as: UTF8.self) } ?? error.localizedDescription
                self.finish(code: code == 0 ? 1006 : code, reason: reason)
            }
        }
    }

    private func markOpen() {
        queue.async { [weak self] in
            guard let self, !self.opened, !self.finished else { return }
            self.opened = true
            self.onEvent(.open)
            self.startPinger()
        }
    }

    private func startPinger() {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.pinger = Timer.scheduledTimer(withTimeInterval: Self.pingInterval, repeats: true) { [weak self] _ in
                self?.send(["type": "cloudPing", "at": .number(Date().timeIntervalSince1970 * 1000)])
            }
        }
    }

    private func stopPinger() {
        DispatchQueue.main.async { [weak self] in
            self?.pinger?.invalidate()
            self?.pinger = nil
        }
    }

    private func finish(code: Int, reason: String) {
        queue.async { [weak self] in
            guard let self, !self.finished else { return }
            self.finished = true
            self.stopPinger()
            self.task?.cancel(with: .goingAway, reason: nil)
            self.session?.invalidateAndCancel()
            self.onEvent(.closed(code: code, reason: reason))
        }
    }

    // MARK: URLSessionWebSocketDelegate

    public func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask, didOpenWithProtocol protocol: String?) {
        markOpen()
    }

    public func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask,
                           didCloseWith closeCode: URLSessionWebSocketTask.CloseCode, reason: Data?) {
        finish(code: closeCode.rawValue, reason: reason.map { String(decoding: $0, as: UTF8.self) } ?? "")
    }

    public func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        if let http = task.response as? HTTPURLResponse, http.statusCode == 403 {
            finish(code: 4403, reason: "The cloud refused the key.")
        } else if let error {
            finish(code: 1006, reason: error.localizedDescription)
        }
    }
}
