import Foundation

/// A tool Claude called, with its input and, once it ran, its result.
public struct ToolCall: Equatable, Sendable {
    public var id: String
    public var name: String
    /// Raw input JSON as it streams in; `input` once complete.
    public var inputJSON: String
    public var input: JSONValue?
    public var result: String?
    public var resultIsError: Bool = false
    public var resultImages: Int = 0

    public var finished: Bool { result != nil }
}

/// One piece of a message: text, thinking, a tool call or a note about attached images.
public struct Block: Identifiable, Equatable, Sendable {
    public enum Kind: Equatable, Sendable { case text, thinking, tool, images }
    public var id: String
    public var kind: Kind
    public var text: String
    public var tool: ToolCall?

    public init(id: String, kind: Kind, text: String = "", tool: ToolCall? = nil) {
        self.id = id; self.kind = kind; self.text = text; self.tool = tool
    }
}

public struct ChatMessage: Identifiable, Equatable, Sendable {
    public enum Role: String, Equatable, Sendable { case user, assistant, notice, error }
    public var id: String
    public var role: Role
    public var blocks: [Block]
    public var date: Date
    public var streaming: Bool = false

    public var plainText: String {
        blocks.filter { $0.kind == .text }.map(\.text).joined(separator: "\n\n")
    }
}

/// How a turn ended (`result` event).
public struct TurnResult: Equatable, Sendable {
    public var isError: Bool
    public var text: String
    public var costUSD: Double?
    public var durationMs: Double?
    public var inputTokens: Int?
    public var outputTokens: Int?
}

/// What an event meant for the chat around the transcript.
public enum EventEffect: Equatable, Sendable {
    case none
    case initialized(sessionId: String, model: String?)
    case turnEnded(TurnResult)
}

/// The visible conversation, built from Claude Code's stream-json events (live) and from the
/// host's transcript replay (history). Streamed deltas build blocks as they arrive; the final
/// `assistant` events then settle tool inputs and full texts. Subagent traffic is skipped.
public struct Transcript: Equatable, Sendable {
    public private(set) var messages: [ChatMessage] = []
    public private(set) var sessionId: String?
    public private(set) var model: String?

    /// Content block index -> position in the streaming message's blocks.
    private var streamBlocks: [Int: Int] = [:]
    private var streamingId: String?

    public init() {}

    // MARK: local messages

    public mutating func addUser(_ text: String, images: Int = 0, id: String = UUID().uuidString, date: Date = Date()) {
        var blocks: [Block] = []
        if !text.isEmpty { blocks.append(Block(id: id + ".t", kind: .text, text: text)) }
        if images > 0 { blocks.append(Block(id: id + ".i", kind: .images, text: images == 1 ? "1 image" : "\(images) images")) }
        messages.append(ChatMessage(id: id, role: .user, blocks: blocks, date: date))
    }

    public mutating func addNotice(_ text: String, error: Bool = false) {
        let id = UUID().uuidString
        messages.append(ChatMessage(id: id, role: error ? .error : .notice,
                                    blocks: [Block(id: id + ".t", kind: .text, text: text)], date: Date()))
    }

    mutating func appendMessage(_ m: ChatMessage) { messages.append(m) }

    public mutating func clear() {
        messages = []
        streamBlocks = [:]
        streamingId = nil
    }

    /// Ends any message still marked as streaming (a stopped or failed turn).
    public mutating func settle() {
        for i in messages.indices where messages[i].streaming { messages[i].streaming = false }
        streamingId = nil
        streamBlocks = [:]
    }

    // MARK: events

    /// Replays history from the host's `transcript` frames: `{type: user|assistant, message, timestamp}`.
    public mutating func applyHistory(_ events: [JSONValue]) {
        for e in events {
            let date = (e["timestamp"]?.string).flatMap(Self.parseDate) ?? Date()
            switch e["type"]?.string {
            case "assistant": applyAssistant(e, date: date)
            case "user": applyUser(e, date: date, history: true)
            case "local_command":
                if let text = e["content"]?.string { addNotice(Self.stripTags(text)) }
            default: break
            }
        }
        settle()
    }

    /// One live stream-json object (the `data` of an `event` frame).
    @discardableResult
    public mutating func apply(event e: JSONValue) -> EventEffect {
        // A subagent's own stream: its parent tool call stands for it.
        if let parent = e["parent_tool_use_id"], !parent.isNull { return .none }
        switch e["type"]?.string {
        case "system":
            if e["subtype"]?.string == "init", let id = e["session_id"]?.string {
                sessionId = id
                model = e["model"]?.string
                return .initialized(sessionId: id, model: model)
            }
            if e["subtype"]?.string == "compact_boundary" { addNotice("Conversation compacted.") }
        case "stream_event":
            if let ev = e["event"] { applyStream(ev) }
        case "assistant":
            applyAssistant(e, date: Date())
        case "user":
            applyUser(e, date: Date(), history: false)
        case "result":
            settle()
            let usage = e["usage"]
            let r = TurnResult(
                isError: e["is_error"]?.bool ?? false,
                text: e["result"]?.string ?? "",
                costUSD: e["total_cost_usd"]?.double,
                durationMs: e["duration_ms"]?.double,
                inputTokens: usage?["input_tokens"]?.int,
                outputTokens: usage?["output_tokens"]?.int)
            if r.isError {
                let text = r.text.isEmpty ? (e["subtype"]?.string ?? "The turn failed.") : r.text
                addNotice(text, error: true)
            }
            return .turnEnded(r)
        default:
            break
        }
        return .none
    }

    private mutating func applyStream(_ ev: JSONValue) {
        switch ev["type"]?.string {
        case "message_start":
            let id = ev["message"]?["id"]?.string ?? UUID().uuidString
            streamBlocks = [:]
            streamingId = id
            if !messages.contains(where: { $0.id == id }) {
                messages.append(ChatMessage(id: id, role: .assistant, blocks: [], date: Date(), streaming: true))
            }
        case "content_block_start":
            guard let mi = streamingIndex(), let index = ev["index"]?.int, let cb = ev["content_block"] else { return }
            let bid = "\(messages[mi].id).\(index)"
            var block: Block
            switch cb["type"]?.string {
            case "text": block = Block(id: bid, kind: .text, text: cb["text"]?.string ?? "")
            case "thinking": block = Block(id: bid, kind: .thinking, text: cb["thinking"]?.string ?? "")
            case "tool_use", "server_tool_use":
                let call = ToolCall(id: cb["id"]?.string ?? bid, name: cb["name"]?.string ?? "tool", inputJSON: "")
                block = Block(id: call.id, kind: .tool, tool: call)
            default: return
            }
            messages[mi].blocks.append(block)
            streamBlocks[index] = messages[mi].blocks.count - 1
        case "content_block_delta":
            guard let mi = streamingIndex(), let index = ev["index"]?.int, let bi = streamBlocks[index],
                  messages[mi].blocks.indices.contains(bi), let d = ev["delta"] else { return }
            switch d["type"]?.string {
            case "text_delta": messages[mi].blocks[bi].text += d["text"]?.string ?? ""
            case "thinking_delta": messages[mi].blocks[bi].text += d["thinking"]?.string ?? ""
            case "input_json_delta": messages[mi].blocks[bi].tool?.inputJSON += d["partial_json"]?.string ?? ""
            default: break
            }
        case "content_block_stop":
            guard let mi = streamingIndex(), let index = ev["index"]?.int, let bi = streamBlocks[index],
                  messages[mi].blocks.indices.contains(bi), var call = messages[mi].blocks[bi].tool else { return }
            if call.input == nil, let parsed = try? JSONValue.parse(call.inputJSON.isEmpty ? "{}" : call.inputJSON) {
                call.input = parsed
                messages[mi].blocks[bi].tool = call
            }
        case "message_stop":
            if let mi = streamingIndex() { messages[mi].streaming = false }
            streamingId = nil
            streamBlocks = [:]
        default:
            break
        }
    }

    private func streamingIndex() -> Int? {
        guard let id = streamingId else { return nil }
        return messages.lastIndex(where: { $0.id == id })
    }

    private mutating func applyAssistant(_ e: JSONValue, date: Date) {
        guard let msg = e["message"], let content = msg["content"]?.array else { return }
        let id = msg["id"]?.string ?? UUID().uuidString
        let mi: Int
        if let found = messages.lastIndex(where: { $0.id == id }) {
            mi = found
        } else {
            messages.append(ChatMessage(id: id, role: .assistant, blocks: [], date: date))
            mi = messages.count - 1
        }
        for (n, c) in content.enumerated() {
            switch c["type"]?.string {
            case "text":
                merge(text: c["text"]?.string ?? "", kind: .text, into: mi, fallbackId: "\(id).a\(messages[mi].blocks.count).\(n)")
            case "thinking":
                merge(text: c["thinking"]?.string ?? "", kind: .thinking, into: mi, fallbackId: "\(id).a\(messages[mi].blocks.count).\(n)")
            case "tool_use", "server_tool_use":
                let toolId = c["id"]?.string ?? "\(id).tool\(n)"
                let input = c["input"] ?? .object([:])
                if let bi = messages[mi].blocks.firstIndex(where: { $0.tool?.id == toolId }) {
                    messages[mi].blocks[bi].tool?.input = input
                    messages[mi].blocks[bi].tool?.inputJSON = input.jsonText()
                } else {
                    let call = ToolCall(id: toolId, name: c["name"]?.string ?? "tool", inputJSON: input.jsonText(), input: input)
                    messages[mi].blocks.append(Block(id: toolId, kind: .tool, tool: call))
                }
            default:
                break
            }
        }
    }

    /// A full text that streaming already showed (or showed the start of) replaces it; new text is added.
    private mutating func merge(text: String, kind: Block.Kind, into mi: Int, fallbackId: String) {
        guard !text.isEmpty else { return }
        if messages[mi].blocks.contains(where: { $0.kind == kind && $0.text == text }) { return }
        if let bi = messages[mi].blocks.firstIndex(where: { $0.kind == kind && !$0.text.isEmpty && text.hasPrefix($0.text) }) {
            messages[mi].blocks[bi].text = text
            return
        }
        if let bi = messages[mi].blocks.firstIndex(where: { $0.kind == kind && $0.text.isEmpty }) {
            messages[mi].blocks[bi].text = text
            return
        }
        messages[mi].blocks.append(Block(id: fallbackId, kind: kind, text: text))
    }

    private mutating func applyUser(_ e: JSONValue, date: Date, history: Bool) {
        guard let msg = e["message"] else { return }
        if let text = msg["content"]?.string {
            addUserText(text, images: 0, date: date)
            return
        }
        guard let content = msg["content"]?.array else { return }
        var texts: [String] = []
        var images = 0
        for c in content {
            switch c["type"]?.string {
            case "tool_result":
                attachResult(c)
            case "text":
                if let t = c["text"]?.string { texts.append(t) }
            case "image":
                images += 1
            default:
                break
            }
        }
        if !texts.isEmpty || images > 0 { addUserText(texts.joined(separator: "\n\n"), images: images, date: date) }
    }

    private mutating func addUserText(_ raw: String, images: Int, date: Date) {
        let text = Self.stripTags(raw).trimmingCharacters(in: .whitespacesAndNewlines)
        if text.hasPrefix("[Request interrupted") { addNotice("Stopped."); return }
        if text.isEmpty && images == 0 { return }
        addUser(text, images: images, date: date)
    }

    private mutating func attachResult(_ c: JSONValue) {
        guard let toolId = c["tool_use_id"]?.string else { return }
        var text = ""
        var images = 0
        if let s = c["content"]?.string { text = s }
        else if let parts = c["content"]?.array {
            for p in parts {
                if p["type"]?.string == "text", let t = p["text"]?.string { text += (text.isEmpty ? "" : "\n") + t }
                if p["type"]?.string == "image" { images += 1 }
            }
        }
        if text.count > 20_000 { text = String(text.prefix(20_000)) + "\n…" }
        for mi in messages.indices.reversed() {
            if let bi = messages[mi].blocks.firstIndex(where: { $0.tool?.id == toolId }) {
                messages[mi].blocks[bi].tool?.result = text
                messages[mi].blocks[bi].tool?.resultIsError = c["is_error"]?.bool ?? false
                messages[mi].blocks[bi].tool?.resultImages = images
                return
            }
        }
    }

    // MARK: helpers

    /// Host-added wrappers (<system-reminder>, command tags) are not part of what the user typed.
    static func stripTags(_ text: String) -> String {
        var out = text
        for tag in ["system-reminder", "local-command-stdout", "local-command-caveat"] {
            while let open = out.range(of: "<\(tag)>"), let close = out.range(of: "</\(tag)>", range: open.upperBound..<out.endIndex) {
                if tag == "local-command-stdout" {
                    out.replaceSubrange(open.lowerBound..<close.upperBound, with: out[open.upperBound..<close.lowerBound])
                } else {
                    out.removeSubrange(open.lowerBound..<close.upperBound)
                }
            }
        }
        for tag in ["command-name", "command-message", "command-args"] {
            out = out.replacingOccurrences(of: "<\(tag)>", with: "").replacingOccurrences(of: "</\(tag)>", with: " ")
        }
        return out
    }

    static func parseDate(_ s: String) -> Date? {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let d = f.date(from: s) { return d }
        f.formatOptions = [.withInternetDateTime]
        return f.date(from: s)
    }
}
