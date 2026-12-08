import AppKit
import SwiftUI
import UniformTypeIdentifiers
import StudioCore

struct Composer: View {
    @EnvironmentObject var model: AppModel
    let chat: Chat
    @State private var images: [ImageAttachment] = []
    @State private var previews: [NSImage] = []
    @FocusState private var focused: Bool

    private var text: Binding<String> {
        Binding(get: { model.drafts[chat.id] ?? "" }, set: { model.drafts[chat.id] = $0 })
    }

    var body: some View {
        VStack(spacing: 8) {
            if !previews.isEmpty {
                ScrollView(.horizontal) {
                    HStack {
                        ForEach(Array(previews.enumerated()), id: \.offset) { i, img in
                            Image(nsImage: img).resizable().scaledToFill().frame(width: 56, height: 56)
                                .clipShape(RoundedRectangle(cornerRadius: 8))
                                .overlay(alignment: .topTrailing) {
                                    Button { images.remove(at: i); previews.remove(at: i) } label: {
                                        Image(systemName: "xmark.circle.fill")
                                    }
                                    .buttonStyle(.plain).offset(x: 5, y: -5)
                                }
                        }
                    }
                    .padding(.top, 6)
                }
            }
            HStack(alignment: .bottom, spacing: 8) {
                Menu {
                    Button("Attach Image…", action: pickImage)
                    Button("Capture Part of the Screen", action: captureScreen)
                } label: { Image(systemName: "plus.circle").font(.title2) }
                .menuStyle(.borderlessButton).menuIndicator(.hidden).fixedSize()
                .help("Attach an image")

                TextField(chat.running ? "Add to the queue…" : "Message Claude", text: text, axis: .vertical)
                    .textFieldStyle(.plain)
                    .font(.system(size: 14))
                    .lineLimit(1...12)
                    .focused($focused)
                    .onSubmit(send)
                    .onPasteCommand(of: [.png, .tiff, .jpeg, .fileURL]) { providers in load(providers) }

                if chat.running {
                    Button { model.client.stop(chat) } label: { Image(systemName: "stop.circle.fill").font(.title2) }
                        .buttonStyle(.plain).help("Stop (⌘.)").keyboardShortcut(".", modifiers: .command)
                }
                Button(action: send) { Image(systemName: "arrow.up.circle.fill").font(.title2) }
                    .buttonStyle(.plain)
                    .disabled(text.wrappedValue.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && images.isEmpty)
                    .help("Send (Return)")
            }
            .padding(.horizontal, 12).padding(.vertical, 10)
            .background(RoundedRectangle(cornerRadius: 16).fill(Color(nsColor: .textBackgroundColor)))
            .overlay(RoundedRectangle(cornerRadius: 16).strokeBorder(.quaternary))
            if !chat.queued.isEmpty {
                Text("\(chat.queued.count) queued — sent when Claude finishes").font(.caption).foregroundStyle(.secondary)
            }
        }
        .frame(maxWidth: 820)
        .padding(.horizontal, 24).padding(.bottom, 16).padding(.top, 6)
        .frame(maxWidth: .infinity)
        .onDrop(of: [.image, .fileURL], isTargeted: nil) { providers in load(providers); return true }
        .onAppear { focused = true }
    }

    private func send() {
        let t = text.wrappedValue
        guard !t.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !images.isEmpty else { return }
        model.send(t, images: images, in: chat)
        images = []
        previews = []
    }

    private func add(_ image: NSImage) {
        guard let a = ImageCodec.attachment(image) else { return }
        images.append(a)
        previews.append(image)
    }

    private func load(_ providers: [NSItemProvider]) {
        for p in providers {
            if p.canLoadObject(ofClass: NSImage.self) {
                _ = p.loadObject(ofClass: NSImage.self) { obj, _ in
                    if let img = obj as? NSImage { DispatchQueue.main.async { add(img) } }
                }
            } else if p.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier) {
                _ = p.loadObject(ofClass: URL.self) { url, _ in
                    if let url, let img = NSImage(contentsOf: url) { DispatchQueue.main.async { add(img) } }
                }
            }
        }
    }

    private func pickImage() {
        let panel = NSOpenPanel()
        panel.allowedContentTypes = [.image]
        panel.allowsMultipleSelection = true
        if panel.runModal() == .OK {
            for url in panel.urls { if let img = NSImage(contentsOf: url) { add(img) } }
        }
    }

    private func captureScreen() {
        let path = NSTemporaryDirectory() + "lizard-capture-\(UUID().uuidString).png"
        Task {
            _ = await ProcessRunner.run("/usr/sbin/screencapture", ["-i", "-x", path], timeout: 120)
            if let img = NSImage(contentsOfFile: path) { add(img) }
            try? FileManager.default.removeItem(atPath: path)
        }
    }
}

enum ImageCodec {
    /// JPEG, longer edge at most 1568 px (what Claude reads without scaling it again).
    static func attachment(_ image: NSImage) -> ImageAttachment? {
        guard let cg = image.cgImage(forProposedRect: nil, context: nil, hints: nil) else { return nil }
        let scale = min(1, 1568 / CGFloat(max(cg.width, cg.height)))
        let w = Int(CGFloat(cg.width) * scale), h = Int(CGFloat(cg.height) * scale)
        guard let ctx = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 0,
                                  space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else { return nil }
        ctx.interpolationQuality = .high
        ctx.setFillColor(NSColor.white.cgColor)
        ctx.fill(CGRect(x: 0, y: 0, width: w, height: h))
        ctx.draw(cg, in: CGRect(x: 0, y: 0, width: w, height: h))
        guard let scaled = ctx.makeImage(),
              let data = NSBitmapImageRep(cgImage: scaled).representation(using: .jpeg, properties: [.compressionFactor: 0.85]) else { return nil }
        return ImageAttachment(mediaType: "image/jpeg", base64: data.base64EncodedString())
    }
}
