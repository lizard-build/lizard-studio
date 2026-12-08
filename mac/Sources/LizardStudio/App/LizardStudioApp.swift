import AppKit
import SwiftUI
import StudioCore

@main
struct LizardStudioApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var delegate
    @StateObject private var model = AppModel.shared

    var body: some Scene {
        Window("Lizard Studio", id: "main") {
            RootView()
                .environmentObject(model)
                .environmentObject(model.settings)
                .frame(minWidth: 720, minHeight: 480)
        }
        .defaultSize(width: 1080, height: 760)
        .commands {
            CommandGroup(replacing: .newItem) {
                Button("New Chat") { model.newChat() }.keyboardShortcut("n")
                // ⌥Space is a global hot key (HotKey.swift); a menu shortcut would toggle twice.
                Button("Quick Ask  ⌥Space") { QuickPanel.shared.toggle() }
            }
        }

        Settings {
            SettingsView()
                .environmentObject(model)
                .environmentObject(model.settings)
        }

        MenuBarExtra {
            MenuBarContent().environmentObject(model)
        } label: {
            Image(systemName: model.client.chats.contains { $0.running } ? "bolt.horizontal.circle.fill" : "bolt.horizontal.circle")
        }
    }
}

final class AppDelegate: NSObject, NSApplicationDelegate {
    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.regular)
        HotKey.shared.register { QuickPanel.shared.toggle() }
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }

    func applicationDidBecomeActive(_ notification: Notification) {
        Task { @MainActor in AppModel.shared.noteActivity() }
    }
}

struct MenuBarContent: View {
    @EnvironmentObject var model: AppModel
    @Environment(\.openWindow) private var openWindow

    var body: some View {
        Text(statusText)
        Divider()
        Button("Quick Ask  ⌥Space") { QuickPanel.shared.toggle() }
        Button("New Chat") {
            model.newChat()
            openWindow(id: "main")
            NSApp.activate(ignoringOtherApps: true)
        }
        Button("Open Lizard Studio") {
            openWindow(id: "main")
            NSApp.activate(ignoringOtherApps: true)
        }
        Divider()
        if model.client.phase == .connected {
            Button("Pause the Cloud") { model.client.pauseCloud() }
        } else {
            Button("Connect") { model.connect() }
        }
        SettingsLink { Text("Settings…") }
        Divider()
        Button("Quit Lizard Studio") { NSApp.terminate(nil) }.keyboardShortcut("q")
    }

    private var statusText: String {
        let running = model.client.chats.filter(\.running).count
        switch model.client.phase {
        case .connected: return running > 0 ? "Cloud: \(running) working" : "Cloud: connected"
        case .connecting(let s): return s
        case .takenOver: return "Cloud: open in Chrome"
        case .failed: return "Cloud: can't connect"
        case .idle: return "Cloud: asleep"
        }
    }
}
