import XCTest
@testable import StudioCore

/// Runs only with STUDIO_TEST_BRIDGE=ws://…/studio?k=… and STUDIO_TEST_CWD set: a real bridge, host and Claude.
final class LiveBridgeTests: XCTestCase {
    func testChatWithMacToolOverRealBridge() throws {
        let env = ProcessInfo.processInfo.environment
        guard let bridge = env["STUDIO_TEST_BRIDGE"].flatMap(URL.init(string:)), let cwd = env["STUDIO_TEST_CWD"] else {
            throw XCTSkip("no test bridge")
        }
        let client = StudioClient(chats: [])
        var ops: [String] = []
        client.opHandler = { op, args, _, reply in
            ops.append(op)
            if op == "mac_shell" { reply(["exitCode": 0, "stdout": .string("swift-says-\(args["command"]?.string?.count ?? 0)\n"), "stderr": ""], nil) }
            else { reply(nil, "Unknown browser op: \(op)") }
        }
        let connected = expectation(description: "connected")
        let ended = expectation(description: "turn ended")
        var result: TurnResult?
        client.onChange = { if client.phase == .connected, client.restored { connected.fulfill(); client.onChange = {} } }
        client.onTurnEnded = { _, r in result = r; ended.fulfill() }
        client.connect { NodeTransport(url: bridge, onEvent: $0) }
        wait(for: [connected], timeout: 20)
        XCTAssertGreaterThanOrEqual(client.bridgeVersion ?? 0, 6)
        XCTAssertGreaterThanOrEqual(client.hostVersion ?? 0, 47)

        let chat = client.newChat(cwd: cwd, mode: "bypassPermissions", model: "haiku")
        client.prompt(chat, text: "Run `echo hi` with the mac shell tool (mcp__mac__shell) and reply with its stdout only.")
        wait(for: [ended], timeout: 180)
        XCTAssertEqual(result?.isError, false)
        XCTAssertTrue(ops.contains("mac_shell"), "ops: \(ops)")
        XCTAssertNotNil(chat.info.sessionId)
        let tool = chat.transcript.messages.flatMap(\.blocks).compactMap(\.tool).first { $0.name == "mcp__mac__shell" }
        XCTAssertNotNil(tool?.result)
        XCTAssertTrue(chat.transcript.messages.last?.plainText.contains("swift-says") ?? false, chat.transcript.messages.last?.plainText ?? "")

        // History of the same session from the cloud's transcript file.
        let fresh = StudioClient(chats: [chat.info])
        let restored = expectation(description: "history")
        fresh.onChange = {
            if fresh.restored, let c = fresh.chat(chat.id) {
                if c.historyState == .none { fresh.loadHistory(c) }
                if c.historyState == .loaded { restored.fulfill(); fresh.onChange = {} }
            }
        }
        client.disconnect()
        fresh.connect { NodeTransport(url: bridge, onEvent: $0) }
        wait(for: [restored], timeout: 30)
        let replay = fresh.chat(chat.id)!.transcript.messages
        XCTAssertEqual(replay.first?.role, .user)
        XCTAssertTrue(replay.flatMap(\.blocks).contains { $0.tool?.name == "mcp__mac__shell" && $0.tool?.result != nil })
        fresh.deleteChat(fresh.chat(chat.id)!)
        fresh.disconnect()
    }
}
