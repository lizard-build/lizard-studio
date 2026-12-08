import AppKit
import Foundation
import Network
import StudioCore

/// Sign in with Lizard: OAuth with PKCE, the browser comes back to a one-shot listener on
/// 127.0.0.1. Lizard matches redirect URIs exactly, so the ports are fixed and listed in
/// Studio's client document (lizard-client public/studio/oauth/client.json).
enum OAuthLoopback {
    static let ports: [UInt16] = [47789, 47790, 47791]

    static func signIn() async throws -> LizardCredentials {
        let verifier = PKCE.randomText()
        let state = PKCE.randomText(bytes: 16)
        let (listener, port) = try await listen()
        defer { listener.cancel() }
        let redirect = "http://127.0.0.1:\(port)/callback"
        let url = PKCE.authorizeURL(redirect: redirect, state: state, challenge: PKCE.challenge(for: verifier))
        await MainActor.run { _ = NSWorkspace.shared.open(url) }

        let query = try await waitForCallback(listener)
        if let error = query["error"] {
            throw LizardError(error == "access_denied" ? "Sign-in was cancelled." : (query["error_description"] ?? error), code: "SIGNED_OUT")
        }
        guard query["state"] == state, let code = query["code"] else {
            throw LizardError("The sign-in answer did not match. Try again.", code: "SIGNED_OUT")
        }
        let token = try await LizardAuth.tokenRequest([
            "grant_type": "authorization_code", "code": code, "redirect_uri": redirect,
            "client_id": LizardAuth.clientId, "code_verifier": verifier,
        ])
        return LizardCredentials(kind: .oauth, accessToken: token.accessToken, refreshToken: token.refreshToken,
                                 expiresAt: Date().addingTimeInterval(token.expiresIn))
    }

    private static func listen() async throws -> (NWListener, UInt16) {
        for port in ports {
            let params = NWParameters.tcp
            params.requiredLocalEndpoint = NWEndpoint.hostPort(host: "127.0.0.1", port: NWEndpoint.Port(rawValue: port)!)
            params.allowLocalEndpointReuse = true
            guard let listener = try? NWListener(using: params) else { continue }
            let ready: Bool = await withCheckedContinuation { cont in
                let once = Once()
                listener.stateUpdateHandler = { state in
                    switch state {
                    case .ready: if once.claim() { cont.resume(returning: true) }
                    case .failed, .cancelled: if once.claim() { cont.resume(returning: false) }
                    default: break
                    }
                }
                listener.newConnectionHandler = { $0.cancel() }
                listener.start(queue: .global())
            }
            if ready { return (listener, port) }
            listener.cancel()
        }
        throw LizardError("Ports \(ports.map(String.init).joined(separator: ", ")) are busy; close what uses them and try again.", code: "SIGNED_OUT")
    }

    /// The first GET /callback: its query, after a page that says the tab can close.
    private static func waitForCallback(_ listener: NWListener) async throws -> [String: String] {
        let once = Once()
        return try await withCheckedThrowingContinuation { (cont: CheckedContinuation<[String: String], Error>) in
            DispatchQueue.global().asyncAfter(deadline: .now() + 300) {
                if once.claim() { cont.resume(throwing: LizardError("Sign-in took too long. Try again.", code: "SIGNED_OUT")) }
            }
            listener.newConnectionHandler = { conn in
                conn.start(queue: .global())
                conn.receive(minimumIncompleteLength: 1, maximumLength: 16384) { data, _, _, _ in
                    let request = data.map { String(decoding: $0, as: UTF8.self) } ?? ""
                    let line = request.split(separator: "\r\n").first ?? ""
                    let parts = line.split(separator: " ")
                    let target = parts.count > 1 ? String(parts[1]) : "/"
                    guard target.hasPrefix("/callback") else {
                        conn.send(content: Data("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".utf8),
                                  completion: .contentProcessed { _ in conn.cancel() })
                        return
                    }
                    let body = "<!doctype html><meta charset=utf-8><title>Lizard Studio</title><body style=\"font:16px -apple-system;padding:48px;text-align:center\"><h2>Signed in</h2><p>You can close this tab and go back to Lizard Studio.</p>"
                    let response = "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: \(body.utf8.count)\r\nConnection: close\r\n\r\n" + body
                    conn.send(content: Data(response.utf8), completion: .contentProcessed { _ in conn.cancel() })
                    var query: [String: String] = [:]
                    for item in URLComponents(string: "http://127.0.0.1" + target)?.queryItems ?? [] { query[item.name] = item.value ?? "" }
                    if once.claim() { cont.resume(returning: query) }
                }
            }
        }
    }
}

/// Lets exactly one of several callbacks resume a continuation.
private final class Once: @unchecked Sendable {
    private let lock = NSLock()
    private var done = false
    func claim() -> Bool { lock.lock(); defer { lock.unlock() }; if done { return false }; done = true; return true }
}
