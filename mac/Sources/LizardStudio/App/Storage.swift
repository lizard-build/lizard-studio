import Foundation
import Security
import StudioCore

/// Files in ~/Library/Application Support/Lizard Studio, and the Lizard sign-in in the Keychain.
enum Storage {
    static let folder: URL = {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first!
        let url = base.appendingPathComponent("Lizard Studio", isDirectory: true)
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        return url
    }()

    static func load<T: Decodable>(_ type: T.Type, _ name: String) -> T? {
        guard let data = try? Data(contentsOf: folder.appendingPathComponent(name)) else { return nil }
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        return try? decoder.decode(type, from: data)
    }

    static func save<T: Encodable>(_ value: T, _ name: String) {
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .iso8601
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        guard let data = try? encoder.encode(value) else { return }
        let url = folder.appendingPathComponent(name)
        try? data.write(to: url, options: [.atomic])
        try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
    }

    // MARK: Keychain

    private static let service = "build.lizard.studio.mac"
    private static let account = "lizard"

    static func loadCredentials() -> LizardCredentials? {
        let query: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service,
                                    kSecAttrAccount as String: account, kSecReturnData as String: true]
        var item: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &item) == errSecSuccess, let data = item as? Data else { return nil }
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        return try? decoder.decode(LizardCredentials.self, from: data)
    }

    static func saveCredentials(_ value: LizardCredentials?) {
        let base: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service,
                                   kSecAttrAccount as String: account]
        SecItemDelete(base as CFDictionary)
        guard let value else { return }
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .iso8601
        guard let data = try? encoder.encode(value) else { return }
        var add = base
        add[kSecValueData as String] = data
        add[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        SecItemAdd(add as CFDictionary, nil)
    }
}

/// Settings kept in UserDefaults.
enum MacControl: String, CaseIterable, Identifiable {
    case ask, askActions, allow, off
    var id: String { rawValue }
    var label: String {
        switch self {
        case .ask: return "Ask every time"
        case .askActions: return "Ask before actions; allow looking"
        case .allow: return "Allow everything"
        case .off: return "Off"
        }
    }
}

final class AppSettings: ObservableObject {
    private let d = UserDefaults.standard

    @Published var macControl: MacControl { didSet { d.set(macControl.rawValue, forKey: "macControl") } }
    @Published var browserControl: Bool { didSet { d.set(browserControl, forKey: "browserControl") } }
    @Published var browserApp: String { didSet { d.set(browserApp, forKey: "browserApp") } }
    @Published var quickPanelHotKey: Bool { didSet { d.set(quickPanelHotKey, forKey: "quickPanelHotKey") } }
    @Published var defaultMode: String { didSet { d.set(defaultMode, forKey: "defaultMode") } }
    @Published var defaultModel: String { didSet { d.set(defaultModel, forKey: "defaultModel") } }
    @Published var defaultFolder: String { didSet { d.set(defaultFolder, forKey: "defaultFolder") } }
    @Published var hostBranch: String { didSet { d.set(hostBranch, forKey: "hostBranch") } }
    @Published var idleMinutes: Int { didSet { d.set(idleMinutes, forKey: "idleMinutes") } }
    @Published var notifyWhenDone: Bool { didSet { d.set(notifyWhenDone, forKey: "notifyWhenDone") } }

    init() {
        macControl = MacControl(rawValue: d.string(forKey: "macControl") ?? "") ?? .ask
        browserControl = d.object(forKey: "browserControl") as? Bool ?? true
        browserApp = d.string(forKey: "browserApp") ?? "Google Chrome"
        quickPanelHotKey = d.object(forKey: "quickPanelHotKey") as? Bool ?? true
        defaultMode = d.string(forKey: "defaultMode") ?? "default"
        defaultModel = d.string(forKey: "defaultModel") ?? "default"
        defaultFolder = d.string(forKey: "defaultFolder") ?? "/workspace"
        hostBranch = d.string(forKey: "hostBranch") ?? ""
        idleMinutes = d.object(forKey: "idleMinutes") as? Int ?? 30
        notifyWhenDone = d.object(forKey: "notifyWhenDone") as? Bool ?? true
    }
}
