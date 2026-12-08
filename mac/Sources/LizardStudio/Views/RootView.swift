import AppKit
import SwiftUI
import StudioCore

struct RootView: View {
    @EnvironmentObject var model: AppModel

    var body: some View {
        switch model.account {
        case .unknown:
            ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
        case .signedOut:
            SignInView()
        case .signedIn:
            NavigationSplitView {
                Sidebar()
                    .navigationSplitViewColumnWidth(min: 220, ideal: 260, max: 360)
            } detail: {
                VStack(spacing: 0) {
                    CloudBanner()
                    if let chat = model.selectedChat {
                        ChatView(chat: chat).id(chat.id)
                    } else {
                        EmptyChatView()
                    }
                }
            }
        }
    }
}

// MARK: sidebar

struct Sidebar: View {
    @EnvironmentObject var model: AppModel
    @State private var search = ""
    @State private var renaming: String?
    @State private var newTitle = ""

    private var chats: [Chat] {
        let q = search.trimmingCharacters(in: .whitespaces).lowercased()
        let all = model.client.chats
        return q.isEmpty ? all : all.filter { $0.info.title.lowercased().contains(q) || $0.info.cwd.lowercased().contains(q) }
    }

    var body: some View {
        let _ = model.revision
        List(selection: Binding(get: { model.selectedChatId }, set: { id in
            if let c = model.client.chat(id) { model.open(c) }
        })) {
            Section {
                ForEach(chats) { chat in
                    ChatRow(chat: chat)
                        .tag(chat.id)
                        .contextMenu {
                            Button("Rename…") { renaming = chat.id; newTitle = chat.info.title }
                            Button("Copy Folder Path") {
                                NSPasteboard.general.clearContents()
                                NSPasteboard.general.setString(chat.info.cwd, forType: .string)
                            }
                            Divider()
                            Button("Delete Chat", role: .destructive) {
                                if model.selectedChatId == chat.id { model.selectedChatId = nil }
                                model.client.deleteChat(chat)
                            }
                        }
                }
            }
        }
        .searchable(text: $search, placement: .sidebar, prompt: "Search chats")
        .safeAreaInset(edge: .bottom) { CloudChip().padding(10) }
        .toolbar {
            ToolbarItem {
                Button { model.newChat() } label: { Label("New Chat", systemImage: "square.and.pencil") }
                    .help("New chat (⌘N)")
            }
        }
        .alert("Rename Chat", isPresented: Binding(get: { renaming != nil }, set: { if !$0 { renaming = nil } })) {
            TextField("Title", text: $newTitle)
            Button("Save") { if let c = model.client.chat(renaming) { model.client.rename(c, to: newTitle) }; renaming = nil }
            Button("Cancel", role: .cancel) { renaming = nil }
        }
    }
}

struct ChatRow: View {
    let chat: Chat

    var body: some View {
        HStack(spacing: 8) {
            Group {
                if chat.running { ProgressView().controlSize(.mini) }
                else if !chat.permissions.isEmpty { Image(systemName: "hand.raised.fill").foregroundStyle(.orange) }
                else if chat.unread { Circle().fill(Color.accentColor).frame(width: 7, height: 7) }
                else { Circle().fill(.clear).frame(width: 7, height: 7) }
            }
            .frame(width: 14)
            VStack(alignment: .leading, spacing: 2) {
                Text(chat.info.title).lineLimit(1)
                HStack(spacing: 4) {
                    if chat.info.fromBrowser { Image(systemName: "globe").font(.caption2) }
                    Text(folderName(chat.info.cwd)).lineLimit(1)
                    Text("·")
                    Text(chat.info.updatedAt, style: .relative)
                }
                .font(.caption).foregroundStyle(.secondary)
            }
        }
        .padding(.vertical, 2)
    }
}

func folderName(_ path: String) -> String {
    path == "/workspace" ? "workspace" : (path as NSString).lastPathComponent
}

struct CloudChip: View {
    @EnvironmentObject var model: AppModel

    var body: some View {
        let _ = model.revision
        HStack(spacing: 8) {
            Circle().fill(color).frame(width: 8, height: 8)
            Text(text).font(.caption).lineLimit(1)
            Spacer()
            SettingsLink { Image(systemName: "gearshape") }.buttonStyle(.plain).help("Settings")
        }
        .padding(.horizontal, 10).padding(.vertical, 7)
        .background(RoundedRectangle(cornerRadius: 8).fill(.quaternary.opacity(0.5)))
    }

    private var color: Color {
        switch model.client.phase {
        case .connected: return .green
        case .connecting: return .yellow
        case .idle: return .gray
        case .takenOver: return .blue
        case .failed: return .red
        }
    }

    private var text: String {
        switch model.client.phase {
        case .connected:
            let n = model.client.chats.filter(\.running).count
            return n > 0 ? "Cloud · \(n) working" : "Cloud · connected"
        case .connecting(let s): return s
        case .idle: return "Cloud · asleep"
        case .takenOver: return "Cloud · open in Chrome"
        case .failed: return "Cloud · not connected"
        }
    }
}

/// What the connection needs from the user, above the chat.
struct CloudBanner: View {
    @EnvironmentObject var model: AppModel

    var body: some View {
        let _ = model.revision
        switch model.client.phase {
        case .takenOver:
            banner("Lizard Studio is open in Chrome. Only one place holds your cloud chats at a time.",
                   icon: "globe", button: "Use Here") { model.useHere() }
        case .failed(let text):
            banner(text, icon: "exclamationmark.triangle.fill", button: "Retry") { model.connect() }
        case .idle:
            banner("The cloud is asleep. It wakes when you send a message.", icon: "moon.zzz", button: "Wake Now") { model.connect() }
        case .connected:
            if let v = model.client.hostVersion, v < 47 {
                banner("Your cloud runs an older Lizard Studio host (v\(v)) without the Mac tools. Chats work; Claude can't act on this Mac until it updates.",
                       icon: "arrow.triangle.2.circlepath", button: nil) {}
            }
        case .connecting:
            EmptyView()
        }
    }

    private func banner(_ text: String, icon: String, button: String?, action: @escaping () -> Void) -> some View {
        HStack(spacing: 10) {
            Image(systemName: icon)
            Text(text).font(.callout).fixedSize(horizontal: false, vertical: true)
            Spacer()
            if let button { Button(button, action: action) }
        }
        .padding(.horizontal, 16).padding(.vertical, 10)
        .background(.yellow.opacity(0.12))
        .overlay(alignment: .bottom) { Divider() }
    }
}

struct EmptyChatView: View {
    @EnvironmentObject var model: AppModel
    var body: some View {
        VStack(spacing: 16) {
            Image(systemName: "bolt.horizontal.circle").font(.system(size: 44)).foregroundStyle(.secondary)
            Text("Pick a chat or start a new one").foregroundStyle(.secondary)
            Button("New Chat") { model.newChat() }.keyboardShortcut("n")
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

/// Lays out its children in rows that wrap.
struct FlowLayout: Layout {
    var spacing: CGFloat = 8

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let width = proposal.width ?? 600
        var x: CGFloat = 0, y: CGFloat = 0, row: CGFloat = 0, widest: CGFloat = 0
        for s in subviews {
            let size = s.sizeThatFits(.unspecified)
            if x > 0, x + size.width > width { x = 0; y += row + spacing; row = 0 }
            x += size.width + spacing
            widest = max(widest, x - spacing)
            row = max(row, size.height)
        }
        return CGSize(width: min(width, widest), height: y + row)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var x = bounds.minX, y = bounds.minY, row: CGFloat = 0
        for s in subviews {
            let size = s.sizeThatFits(.unspecified)
            if x > bounds.minX, x + size.width > bounds.maxX { x = bounds.minX; y += row + spacing; row = 0 }
            s.place(at: CGPoint(x: x, y: y), proposal: ProposedViewSize(size))
            x += size.width + spacing
            row = max(row, size.height)
        }
    }
}
