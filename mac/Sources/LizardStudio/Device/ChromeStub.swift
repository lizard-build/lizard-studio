import Foundation
import StudioCore

// Temporary: replaced by ChromeController.swift.
final class ChromeController: @unchecked Sendable {
    private let appName: @Sendable () -> String
    init(appName: @escaping @Sendable () -> String) { self.appName = appName }
    func handle(op: String, args: JSONValue, session: String) async -> OpReply {
        .failure("\(appName()) control is not built yet.")
    }
}
