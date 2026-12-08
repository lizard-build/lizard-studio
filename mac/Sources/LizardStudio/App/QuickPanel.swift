import AppKit
import SwiftUI
import StudioCore

/// A floating panel over every app (⌥Space): ask, watch the answer, keep going or open the chat.
@MainActor
final class QuickPanel: NSObject, NSWindowDelegate {
    static let shared = QuickPanel()

    private var panel: NSPanel?
    private var previousApp: NSRunningApplication?

    func toggle() {
        if let panel, panel.isVisible { hide(); return }
        show()
    }

    func show() {
        previousApp = NSWorkspace.shared.frontmostApplication
        let panel = self.panel ?? makePanel()
        self.panel = panel
        if let screen = NSScreen.main {
            let frame = screen.visibleFrame
            let size = panel.frame.size
            panel.setFrameOrigin(NSPoint(x: frame.midX - size.width / 2, y: frame.maxY - size.height - frame.height * 0.12))
        }
        panel.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        AppModel.shared.noteActivity()
    }

    func hide() {
        panel?.orderOut(nil)
        previousApp?.activate()
    }

    private func makePanel() -> NSPanel {
        let panel = NSPanel(contentRect: NSRect(x: 0, y: 0, width: 680, height: 460),
                            styleMask: [.titled, .closable, .resizable, .fullSizeContentView, .nonactivatingPanel],
                            backing: .buffered, defer: false)
        panel.titleVisibility = .hidden
        panel.titlebarAppearsTransparent = true
        panel.isMovableByWindowBackground = true
        panel.level = .floating
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        panel.hidesOnDeactivate = false
        panel.isReleasedWhenClosed = false
        panel.standardWindowButton(.miniaturizeButton)?.isHidden = true
        panel.standardWindowButton(.zoomButton)?.isHidden = true
        panel.delegate = self
        let root = QuickAskView(close: { [weak self] in self?.hide() })
            .environmentObject(AppModel.shared)
            .environmentObject(AppModel.shared.settings)
        panel.contentView = NSHostingView(rootView: root)
        return panel
    }

    func windowWillClose(_ notification: Notification) { previousApp?.activate() }
}

struct QuickAskView: View {
    @EnvironmentObject var model: AppModel
    @Environment(\.openWindow) private var openWindow
    let close: () -> Void
    @State private var text = ""
    @State private var chatId: String?
    @FocusState private var focused: Bool

    private var chat: Chat? { model.client.chat(chatId) }

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 10) {
                Image(systemName: "sparkles").foregroundStyle(.secondary)
                TextField(chat == nil ? "Ask Claude to do something on your Mac…" : "Reply…", text: $text, axis: .vertical)
                    .textFieldStyle(.plain)
                    .font(.system(size: 18))
                    .lineLimit(1...5)
                    .focused($focused)
                    .onSubmit(send)
                if let chat, chat.running {
                    Button { model.client.stop(chat) } label: { Image(systemName: "stop.circle.fill").font(.title2) }
                        .buttonStyle(.plain).help("Stop")
                }
            }
            .padding(.horizontal, 18).padding(.vertical, 14)

            if let chat {
                Divider()
                ScrollViewReader { proxy in
                    ScrollView {
                        VStack(alignment: .leading, spacing: 12) {
                            ForEach(chat.transcript.messages.suffix(12)) { m in MessageView(message: m, compact: true) }
                            AsksView(chat: chat)
                            Color.clear.frame(height: 1).id("end")
                        }
                        .padding(16)
                    }
                    .onChange(of: model.revision) { _, _ in proxy.scrollTo("end", anchor: .bottom) }
                }
                Divider()
                HStack {
                    StatusLine(chat: chat)
                    Spacer()
                    Button("New") { chatId = nil; focused = true }
                    Button("Open in Window") {
                        model.open(chat)
                        openWindow(id: "main")
                        close()
                        NSApp.activate(ignoringOtherApps: true)
                    }
                }
                .controlSize(.small)
                .padding(.horizontal, 14).padding(.vertical, 8)
            } else {
                QuickSuggestions { text = $0; send() }
                    .padding(.horizontal, 18).padding(.bottom, 14)
            }
        }
        .background(.regularMaterial)
        .onAppear { focused = true }
        .onExitCommand(perform: close)
    }

    private func send() {
        let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !t.isEmpty else { return }
        let target = chat ?? model.newChat()
        chatId = target.id
        model.send(t, in: target)
        text = ""
    }
}

struct QuickSuggestions: View {
    let pick: (String) -> Void
    private let items = [
        "What's on my screen right now?",
        "Summarize the Chrome tab I'm looking at",
        "Tidy up my Downloads folder by file type",
        "Find the biggest files in my home folder",
    ]
    var body: some View {
        FlowLayout(spacing: 8) {
            ForEach(items, id: \.self) { s in
                Button(s) { pick(s) }.buttonStyle(.bordered).controlSize(.small)
            }
        }
    }
}
