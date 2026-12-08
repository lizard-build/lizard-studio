import AppKit
import SwiftUI
import UniformTypeIdentifiers
import StudioCore

struct ChatView: View {
    @EnvironmentObject var model: AppModel
    let chat: Chat

    var body: some View {
        let _ = model.revision
        VStack(spacing: 0) {
            ChatHeader(chat: chat)
            Divider()
            if chat.transcript.messages.isEmpty, chat.historyState != .loading {
                Greeting { model.send($0, in: chat) }
            } else {
                Messages(chat: chat)
            }
            Composer(chat: chat)
        }
        .onAppear {
            if chat.historyState == .none, model.client.restored { model.client.loadHistory(chat) }
        }
        .onChange(of: model.client.restored) { _, restored in
            if restored, chat.historyState == .none { model.client.loadHistory(chat) }
        }
    }
}

struct ChatHeader: View {
    @EnvironmentObject var model: AppModel
    let chat: Chat
    @State private var picking = false

    static let modes: [(String, String)] = [
        ("default", "Ask before acting"), ("acceptEdits", "Accept edits"), ("auto", "Auto"),
        ("plan", "Plan only"), ("bypassPermissions", "Don't ask"),
    ]
    static let efforts: [(String?, String)] = [(nil, "Default"), ("low", "Low"), ("medium", "Medium"), ("high", "High"), ("xhigh", "Extra high"), ("max", "Max")]

    var body: some View {
        HStack(spacing: 10) {
            Text(chat.info.title).font(.headline).lineLimit(1)
            Spacer()
            Button { picking = true } label: {
                Label(folderName(chat.info.cwd), systemImage: "folder")
            }
            .disabled(chat.started)
            .help(chat.started ? chat.info.cwd : "Folder in the cloud: \(chat.info.cwd)")
            .popover(isPresented: $picking) { FolderPicker(chat: chat, done: { picking = false }) }

            Menu {
                let models = model.client.models.isEmpty
                    ? [ModelOption(id: "default", label: "Default", description: ""), ModelOption(id: "opus", label: "Opus", description: ""),
                       ModelOption(id: "sonnet", label: "Sonnet", description: ""), ModelOption(id: "haiku", label: "Haiku", description: "")]
                    : model.client.models
                ForEach(models) { m in
                    Button { model.client.configure(chat, model: .some(m.id == "default" ? nil : m.id)); model.settings.defaultModel = m.id } label: {
                        if (chat.info.model ?? "default") == m.id { Label(m.label, systemImage: "checkmark") } else { Text(m.label) }
                    }
                }
                Divider()
                Menu("Effort") {
                    ForEach(Self.efforts, id: \.1) { e in
                        Button { model.client.configure(chat, effort: .some(e.0)) } label: {
                            if chat.info.effort == e.0 { Label(e.1, systemImage: "checkmark") } else { Text(e.1) }
                        }
                    }
                }
            } label: {
                Label(modelLabel, systemImage: "cpu")
            }
            .fixedSize()

            Menu {
                ForEach(Self.modes, id: \.0) { mode in
                    Button { model.client.configure(chat, mode: mode.0); model.settings.defaultMode = mode.0 } label: {
                        if chat.info.mode == mode.0 { Label(mode.1, systemImage: "checkmark") } else { Text(mode.1) }
                    }
                }
            } label: {
                Label(Self.modes.first { $0.0 == chat.info.mode }?.1 ?? chat.info.mode, systemImage: "hand.raised")
            }
            .fixedSize()
            .help("What Claude may do in the cloud without asking. Actions on this Mac follow Settings → Mac.")
        }
        .controlSize(.small)
        .padding(.horizontal, 16).padding(.vertical, 9)
    }

    private var modelLabel: String {
        let id = chat.info.model ?? "default"
        return model.client.models.first { $0.id == id }?.label ?? id.capitalized
    }
}

struct FolderPicker: View {
    @EnvironmentObject var model: AppModel
    let chat: Chat
    let done: () -> Void
    @State private var folders: [String] = []
    @State private var newName = ""
    @State private var repo = ""
    @State private var error: String?
    @State private var busy = false

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("Folder in the cloud").font(.headline)
            List {
                ForEach(["/workspace"] + folders.filter { $0 != "/workspace" }, id: \.self) { f in
                    Button { pick(f) } label: {
                        HStack {
                            Image(systemName: "folder")
                            Text(f == "/workspace" ? "/workspace" : (f as NSString).lastPathComponent)
                            Spacer()
                            if chat.info.cwd == f { Image(systemName: "checkmark") }
                        }
                    }
                    .buttonStyle(.plain)
                }
            }
            .frame(height: 200)
            HStack {
                TextField("New folder", text: $newName)
                Button("Create") {
                    busy = true
                    model.client.makeFolder(newName) { path, err in busy = false; if let path { pick(path) } else { error = err } }
                }
                .disabled(newName.isEmpty || busy)
            }
            HStack {
                TextField("Clone a Git repository (URL)", text: $repo)
                Button("Clone") {
                    busy = true
                    model.client.cloneRepo(repo) { path, err in busy = false; if let path { pick(path) } else { error = err } }
                }
                .disabled(repo.isEmpty || busy)
            }
            if busy { ProgressView().controlSize(.small) }
            if let error { Text(error).font(.caption).foregroundStyle(.red) }
        }
        .padding(14)
        .frame(width: 360)
        .onAppear { model.client.listFolders { folders = $0 } }
    }

    private func pick(_ path: String) {
        model.client.setFolder(chat, path)
        model.settings.defaultFolder = path
        done()
    }
}

struct Greeting: View {
    let pick: (String) -> Void
    private let items = [
        ("display", "What's on my screen right now?"),
        ("globe", "Summarize the Chrome tab I'm looking at"),
        ("folder", "Tidy up my Downloads folder by file type"),
        ("externaldrive", "Find the biggest files in my home folder"),
        ("calendar", "What's on my calendar today?"),
        ("terminal", "Clone a repo in the cloud and run its tests"),
    ]

    var body: some View {
        VStack(spacing: 22) {
            Spacer()
            Text("What should I do?").font(.system(size: 30, weight: .semibold))
            Text("Claude runs in your Lizard cloud and can act on this Mac and its Chrome when you let it.")
                .foregroundStyle(.secondary)
            LazyVGrid(columns: [GridItem(.adaptive(minimum: 230), spacing: 10)], spacing: 10) {
                ForEach(items, id: \.1) { item in
                    Button { pick(item.1) } label: {
                        HStack(spacing: 10) {
                            Image(systemName: item.0).frame(width: 20)
                            Text(item.1).multilineTextAlignment(.leading)
                            Spacer(minLength: 0)
                        }
                        .padding(12)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(RoundedRectangle(cornerRadius: 10).fill(.quaternary.opacity(0.4)))
                    }
                    .buttonStyle(.plain)
                }
            }
            .frame(maxWidth: 720)
            Spacer()
        }
        .padding(24)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

struct Messages: View {
    @EnvironmentObject var model: AppModel
    let chat: Chat

    var body: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 18) {
                    if chat.historyState == .loading {
                        HStack { ProgressView().controlSize(.small); Text("Loading the chat…").foregroundStyle(.secondary) }
                    }
                    ForEach(chat.transcript.messages) { m in
                        MessageView(message: m).id(m.id)
                    }
                    AsksView(chat: chat)
                    if chat.running { StatusLine(chat: chat) }
                    Color.clear.frame(height: 1).id("end")
                }
                .frame(maxWidth: 820)
                .padding(.horizontal, 24).padding(.vertical, 18)
                .frame(maxWidth: .infinity)
            }
            .onAppear { proxy.scrollTo("end", anchor: .bottom) }
            .onChange(of: model.revision) { _, _ in
                withAnimation(.easeOut(duration: 0.15)) { proxy.scrollTo("end", anchor: .bottom) }
            }
        }
    }
}

/// "Working · 12 s", with the latest cost when a turn ended.
struct StatusLine: View {
    let chat: Chat
    var body: some View {
        TimelineView(.periodic(from: .now, by: 1)) { ctx in
            HStack(spacing: 6) {
                if chat.running {
                    ProgressView().controlSize(.mini)
                    Text("Working · \(Int(ctx.date.timeIntervalSince(chat.turnStartedAt ?? ctx.date))) s")
                } else if let r = chat.lastResult {
                    Image(systemName: r.isError ? "xmark.circle" : "checkmark.circle")
                    Text(summary(r))
                }
            }
            .font(.caption).foregroundStyle(.secondary)
        }
    }

    private func summary(_ r: TurnResult) -> String {
        var parts: [String] = []
        if let ms = r.durationMs { parts.append(String(format: "%.0f s", ms / 1000)) }
        if let cost = r.costUSD, cost > 0 { parts.append(String(format: "$%.3f", cost)) }
        return parts.isEmpty ? "Done" : parts.joined(separator: " · ")
    }
}

// MARK: asks

struct AsksView: View {
    @EnvironmentObject var model: AppModel
    let chat: Chat

    var body: some View {
        ForEach(model.deviceAsks.filter { $0.chatId == chat.id }) { ask in DeviceAskCard(ask: ask) }
        ForEach(chat.permissions) { ask in
            if ask.toolName == "AskUserQuestion" { QuestionCard(chat: chat, ask: ask) }
            else { PermissionCard(chat: chat, ask: ask) }
        }
        if needsClaudeLogin { ClaudeLoginCard() }
    }

    private var needsClaudeLogin: Bool {
        if model.client.claudeLoginRunning { return true }
        guard let last = chat.transcript.messages.last, last.role == .error else { return false }
        let t = last.plainText.lowercased()
        return t.contains("/login") || t.contains("invalid api key") || t.contains("not logged in") || t.contains("oauth token")
    }
}

struct DeviceAskCard: View {
    @EnvironmentObject var model: AppModel
    let ask: DeviceAsk

    var body: some View {
        Card(tint: .orange) {
            Label("Claude wants to act on this Mac", systemImage: "desktopcomputer").font(.subheadline.weight(.semibold))
            Text(ask.summary).font(.system(.body, design: .monospaced)).textSelection(.enabled)
                .lineLimit(8)
            HStack {
                Button("Allow") { model.answerDevice(ask, allow: true) }.keyboardShortcut(.defaultAction)
                Button("Allow for This Chat") { model.answerDevice(ask, allow: true, forChat: true) }
                Spacer()
                Button("Deny", role: .destructive) { model.answerDevice(ask, allow: false) }
            }
        }
    }
}

struct PermissionCard: View {
    @EnvironmentObject var model: AppModel
    let chat: Chat
    let ask: PermissionAsk

    var body: some View {
        Card(tint: .accentColor) {
            Label("Claude wants to use \(ToolStyle.title(ask.toolName))", systemImage: ToolStyle.icon(ask.toolName))
                .font(.subheadline.weight(.semibold))
            let summary = ToolStyle.summary(ask.toolName, ask.input)
            if !summary.isEmpty {
                Text(summary).font(.system(.callout, design: .monospaced)).textSelection(.enabled).lineLimit(10)
            }
            HStack {
                Button("Allow") { model.answer(chat, ask, allow: true) }.keyboardShortcut(.defaultAction)
                if case .array(let s) = ask.suggestions ?? .null, !s.isEmpty {
                    Button("Always Allow") { model.answer(chat, ask, allow: true, always: true) }
                }
                Spacer()
                Button("Deny", role: .destructive) { model.answer(chat, ask, allow: false) }
            }
        }
    }
}

/// AskUserQuestion: one choice per question, sent back as `answers`.
struct QuestionCard: View {
    @EnvironmentObject var model: AppModel
    let chat: Chat
    let ask: PermissionAsk
    @State private var picked: [String: String] = [:]
    @State private var other: [String: String] = [:]

    var body: some View {
        let questions = ask.input["questions"]?.array ?? []
        Card(tint: .accentColor) {
            ForEach(Array(questions.enumerated()), id: \.offset) { _, q in
                let text = q["question"]?.string ?? ""
                VStack(alignment: .leading, spacing: 6) {
                    Text(text).font(.subheadline.weight(.semibold))
                    FlowLayout(spacing: 6) {
                        ForEach(Array((q["options"]?.array ?? []).enumerated()), id: \.offset) { _, o in
                            let label = o["label"]?.string ?? ""
                            Button { picked[text] = label } label: {
                                Text(label).padding(.horizontal, 4)
                            }
                            .buttonStyle(.bordered)
                            .tint(picked[text] == label ? Color.accentColor : nil)
                            .help(o["description"]?.string ?? "")
                        }
                    }
                    TextField("Or type an answer", text: Binding(get: { other[text] ?? "" }, set: { other[text] = $0; picked[text] = $0 }))
                        .textFieldStyle(.roundedBorder)
                }
            }
            HStack {
                Button("Send Answers") {
                    var answers: [String: JSONValue] = [:]
                    for (q, a) in picked where !a.isEmpty { answers[q] = .string(a) }
                    model.answer(chat, ask, allow: true, answers: .object(answers))
                }
                .keyboardShortcut(.defaultAction)
                .disabled(picked.values.allSatisfy(\.isEmpty))
                Spacer()
                Button("Skip") { model.answer(chat, ask, allow: false) }
            }
        }
    }
}

struct ClaudeLoginCard: View {
    @EnvironmentObject var model: AppModel
    @State private var code = ""

    var body: some View {
        Card(tint: .purple) {
            Label("Claude isn't signed in in your cloud", systemImage: "person.badge.key").font(.subheadline.weight(.semibold))
            if let url = model.client.claudeLoginURL {
                Text("Sign in in the browser, then paste the code here.").font(.callout)
                HStack {
                    Button("Open Sign-in Page") { if let u = URL(string: url) { NSWorkspace.shared.open(u) } }
                    TextField("Code", text: $code).textFieldStyle(.roundedBorder)
                    Button("Submit") { model.client.claudeLoginCode(code); code = "" }.disabled(code.isEmpty)
                }
            } else if model.client.claudeLoginRunning {
                HStack { ProgressView().controlSize(.small); Text("Starting sign-in…") }
            } else {
                if let msg = model.client.claudeLoginMessage { Text(msg).font(.callout).foregroundStyle(.secondary) }
                Button("Sign In to Claude") { model.client.claudeLogin() }
            }
        }
        .onChange(of: model.client.claudeLoginURL) { _, url in
            if let url, let u = URL(string: url) { NSWorkspace.shared.open(u) }
        }
    }
}

struct Card<Content: View>: View {
    var tint: Color
    @ViewBuilder var content: Content

    var body: some View {
        VStack(alignment: .leading, spacing: 10) { content }
            .padding(14)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(RoundedRectangle(cornerRadius: 12).fill(tint.opacity(0.08)))
            .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(tint.opacity(0.35)))
    }
}
