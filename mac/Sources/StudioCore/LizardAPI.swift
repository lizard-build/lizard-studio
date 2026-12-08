import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

public struct LizardError: Error, LocalizedError, Equatable, Sendable {
    public var message: String
    public var code: String
    public var status: Int

    public init(_ message: String, code: String = "", status: Int = 0) {
        self.message = message; self.code = code; self.status = status
    }
    public var errorDescription: String? { message }
}

/// How this app signs in to Lizard: an OAuth grant (Sign in with Lizard) or a pasted API key.
public struct LizardCredentials: Codable, Equatable, Sendable {
    public enum Kind: String, Codable, Sendable { case oauth, apiKey }
    public var kind: Kind
    public var accessToken: String
    public var refreshToken: String?
    public var expiresAt: Date?
    public var user: String?

    public init(kind: Kind, accessToken: String, refreshToken: String? = nil, expiresAt: Date? = nil, user: String? = nil) {
        self.kind = kind; self.accessToken = accessToken; self.refreshToken = refreshToken
        self.expiresAt = expiresAt; self.user = user
    }
}

/// Keeps the credentials and refreshes an OAuth token one request at a time: reusing a spent
/// refresh token revokes the whole grant.
public actor LizardAuth {
    public static let base = URL(string: "https://lizard.build")!
    /// Lizard Studio's OAuth client (its document lists this app's loopback redirects too).
    public static let clientId = "https://lizard.build/studio/oauth/client.json"

    private var credentials: LizardCredentials?
    private var refreshing: Task<String, Error>?
    private let save: @Sendable (LizardCredentials?) -> Void

    public init(credentials: LizardCredentials?, save: @escaping @Sendable (LizardCredentials?) -> Void) {
        self.credentials = credentials
        self.save = save
    }

    public var current: LizardCredentials? { credentials }
    public var signedIn: Bool { credentials != nil }

    public func set(_ value: LizardCredentials?) {
        credentials = value
        refreshing = nil
        save(value)
    }

    public func setUser(_ user: String) {
        guard var c = credentials else { return }
        c.user = user
        credentials = c
        save(c)
    }

    public func accessToken(force: Bool = false) async throws -> String {
        guard let c = credentials else { throw LizardError("Sign in with Lizard first.", code: "SIGNED_OUT", status: 401) }
        guard c.kind == .oauth, let refresh = c.refreshToken else { return c.accessToken }
        if !force, let exp = c.expiresAt, exp.timeIntervalSinceNow > 60 { return c.accessToken }
        if let refreshing { return try await refreshing.value }
        let task = Task { () throws -> String in
            do {
                let r = try await Self.tokenRequest([
                    "grant_type": "refresh_token", "refresh_token": refresh, "client_id": Self.clientId,
                ])
                var next = c
                next.accessToken = r.accessToken
                next.refreshToken = r.refreshToken ?? refresh
                next.expiresAt = Date().addingTimeInterval(r.expiresIn)
                self.set(next)
                return r.accessToken
            } catch let e as LizardError where e.status == 400 || e.status == 401 {
                self.set(nil)
                throw LizardError("Your Lizard sign-in expired. Sign in again.", code: "SIGNED_OUT", status: 401)
            }
        }
        refreshing = task
        defer { refreshing = nil }
        return try await task.value
    }

    public struct TokenResponse: Sendable {
        public var accessToken: String
        public var refreshToken: String?
        public var expiresIn: TimeInterval
    }

    /// POST /oauth/token (form encoded).
    public static func tokenRequest(_ form: [String: String]) async throws -> TokenResponse {
        var req = URLRequest(url: base.appendingPathComponent("oauth/token"))
        req.httpMethod = "POST"
        req.timeoutInterval = 30
        req.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
        req.httpBody = Data(formEncode(form).utf8)
        let (data, response) = try await URLSession.shared.data(for: req)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        let json = (try? JSONValue.parse(data)) ?? .null
        guard (200..<300).contains(status), let token = json["access_token"]?.string else {
            let message = json["error_description"]?.string ?? json["error"]?.string ?? "Lizard answered \(status)"
            throw LizardError(message, code: json["error"]?.string ?? "HTTP_\(status)", status: status)
        }
        return TokenResponse(accessToken: token, refreshToken: json["refresh_token"]?.string,
                             expiresIn: json["expires_in"]?.double ?? 3600)
    }

    public static func formEncode(_ form: [String: String]) -> String {
        var allowed = CharacterSet.alphanumerics
        allowed.insert(charactersIn: "-._~")
        return form.sorted { $0.key < $1.key }.map { key, value in
            "\(key)=\(value.addingPercentEncoding(withAllowedCharacters: allowed) ?? value)"
        }.joined(separator: "&")
    }
}

/// PKCE pieces for the authorization code flow.
public enum PKCE {
    public static func randomText(bytes: Int = 48) -> String {
        var g = SystemRandomNumberGenerator()
        return base64url(Data((0..<bytes).map { _ in UInt8.random(in: 0...255, using: &g) }))
    }
    public static func challenge(for verifier: String) -> String {
        base64url(SHA256.hash(Data(verifier.utf8)))
    }
    public static func base64url(_ data: Data) -> String {
        data.base64EncodedString().replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }
    public static func authorizeURL(redirect: String, state: String, challenge: String) -> URL {
        var c = URLComponents(url: LizardAuth.base.appendingPathComponent("oauth/authorize"), resolvingAgainstBaseURL: false)!
        c.queryItems = [
            URLQueryItem(name: "response_type", value: "code"),
            URLQueryItem(name: "client_id", value: LizardAuth.clientId),
            URLQueryItem(name: "redirect_uri", value: redirect),
            URLQueryItem(name: "state", value: state),
            URLQueryItem(name: "code_challenge", value: challenge),
            URLQueryItem(name: "code_challenge_method", value: "S256"),
            URLQueryItem(name: "scope", value: "mcp"),
        ]
        return c.url!
    }
}

/// Calls to https://lizard.build with the user's token.
public final class LizardAPI: Sendable {
    public let auth: LizardAuth

    public init(auth: LizardAuth) { self.auth = auth }

    @discardableResult
    public func call(_ method: String, _ path: String, body: JSONValue? = nil, timeout: TimeInterval = 60) async throws -> JSONValue {
        try await call(method, path, body: body, timeout: timeout, retried: false)
    }

    private func call(_ method: String, _ path: String, body: JSONValue?, timeout: TimeInterval, retried: Bool) async throws -> JSONValue {
        let token = try await auth.accessToken()
        var req = URLRequest(url: URL(string: LizardAuth.base.absoluteString + path)!)
        req.httpMethod = method
        req.timeoutInterval = timeout
        req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        if let body {
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = body.encoded()
        }
        let data: Data, response: URLResponse
        do {
            (data, response) = try await URLSession.shared.data(for: req)
        } catch let e as URLError where e.code == .timedOut {
            throw LizardError("Lizard took too long to answer.", code: "NETWORK")
        } catch {
            throw LizardError("Can't reach Lizard. Check your connection.", code: "NETWORK")
        }
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        if status == 401, !retried, await auth.current?.kind == .oauth {
            _ = try await auth.accessToken(force: true)
            return try await call(method, path, body: body, timeout: timeout, retried: true)
        }
        let json = data.isEmpty ? JSONValue.null : ((try? JSONValue.parse(data)) ?? .null)
        guard (200..<300).contains(status) else {
            if status == 401 { await auth.set(nil) }
            let errorText = json["error"]?.string.flatMap { $0.count > 3 ? $0 : nil }
            let message = json["message"]?.string ?? json["error_description"]?.string ?? errorText ?? "Lizard answered \(status)"
            let code = json["code"]?.string ?? json["error"]?.string ?? "HTTP_\(status)"
            throw LizardError(message, code: code, status: status)
        }
        return json
    }
}
