import XCTest
@testable import StudioCore

final class TranscriptTests: XCTestCase {
    private func ev(_ text: String) -> JSONValue { try! JSONValue.parse(text) }

    func testStreamingBuildsTextAndToolBlocks() {
        var t = Transcript()
        let init_ = t.apply(event: ev(#"{"type":"system","subtype":"init","session_id":"s1","model":"claude-opus","tools":[]}"#))
        XCTAssertEqual(init_, .initialized(sessionId: "s1", model: "claude-opus"))
        t.apply(event: ev(#"{"type":"stream_event","event":{"type":"message_start","message":{"id":"m1"}}}"#))
        t.apply(event: ev(#"{"type":"stream_event","event":{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}}"#))
        t.apply(event: ev(#"{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hel"}}}"#))
        t.apply(event: ev(#"{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"lo"}}}"#))
        t.apply(event: ev(#"{"type":"stream_event","event":{"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"tu1","name":"mcp__mac__shell","input":{}}}}"#))
        t.apply(event: ev(#"{"type":"stream_event","event":{"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\"command\":"}}}"#))
        t.apply(event: ev(#"{"type":"stream_event","event":{"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"\"ls\"}"}}}"#))
        t.apply(event: ev(#"{"type":"stream_event","event":{"type":"content_block_stop","index":1}}"#))
        XCTAssertEqual(t.messages.count, 1)
        XCTAssertTrue(t.messages[0].streaming)
        XCTAssertEqual(t.messages[0].blocks[0].text, "Hello")
        XCTAssertEqual(t.messages[0].blocks[1].tool?.input?["command"]?.string, "ls")

        // The canonical copies arrive one block at a time; nothing doubles.
        t.apply(event: ev(#"{"type":"assistant","message":{"id":"m1","content":[{"type":"text","text":"Hello"}]}}"#))
        t.apply(event: ev(#"{"type":"assistant","message":{"id":"m1","content":[{"type":"tool_use","id":"tu1","name":"mcp__mac__shell","input":{"command":"ls"}}]}}"#))
        t.apply(event: ev(#"{"type":"stream_event","event":{"type":"message_stop"}}"#))
        XCTAssertEqual(t.messages[0].blocks.count, 2)
        XCTAssertFalse(t.messages[0].streaming)

        t.apply(event: ev(#"{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"tu1","content":[{"type":"text","text":"a.txt"}]}]}}"#))
        XCTAssertEqual(t.messages.count, 1, "a tool result is not a user bubble")
        XCTAssertEqual(t.messages[0].blocks[1].tool?.result, "a.txt")

        let end = t.apply(event: ev(#"{"type":"result","subtype":"success","is_error":false,"result":"Hello","total_cost_usd":0.01,"usage":{"input_tokens":5,"output_tokens":7}}"#))
        guard case .turnEnded(let r) = end else { return XCTFail("no turn end") }
        XCTAssertEqual(r.outputTokens, 7)
        XCTAssertFalse(r.isError)
    }

    func testSubagentStreamIsSkipped() {
        var t = Transcript()
        t.apply(event: ev(#"{"type":"assistant","parent_tool_use_id":"tu9","message":{"id":"x","content":[{"type":"text","text":"inner"}]}}"#))
        XCTAssertTrue(t.messages.isEmpty)
    }

    func testAssistantWithoutStreamingAndErrorResult() {
        var t = Transcript()
        t.apply(event: ev(#"{"type":"assistant","message":{"id":"m2","content":[{"type":"thinking","thinking":"hmm"},{"type":"text","text":"Done."}]}}"#))
        XCTAssertEqual(t.messages[0].blocks.map(\.kind), [.thinking, .text])
        t.apply(event: ev(#"{"type":"result","subtype":"error_during_execution","is_error":true,"result":"Invalid API key · Please run /login"}"#))
        XCTAssertEqual(t.messages.last?.role, .error)
        XCTAssertEqual(t.messages.last?.plainText, "Invalid API key · Please run /login")
    }

    func testHistoryReplay() {
        var t = Transcript()
        t.applyHistory([
            ev(#"{"type":"user","message":{"role":"user","content":"Open my calendar"},"timestamp":"2026-12-08T10:00:00.000Z"}"#),
            ev(#"{"type":"assistant","message":{"id":"a1","content":[{"type":"text","text":"Opening it."}]},"timestamp":"2026-12-08T10:00:01.000Z"}"#),
            ev(#"{"type":"assistant","message":{"id":"a1","content":[{"type":"tool_use","id":"t1","name":"mcp__mac__open","input":{"target":"Calendar"}}]}}"#),
            ev(#"{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t1","content":"{\"opened\":\"Calendar\"}"}]}}"#),
            ev(#"{"type":"user","message":{"role":"user","content":[{"type":"text","text":"[Request interrupted by user]"}]}}"#),
        ])
        XCTAssertEqual(t.messages.map(\.role), [.user, .assistant, .notice])
        XCTAssertEqual(t.messages[0].plainText, "Open my calendar")
        XCTAssertEqual(t.messages[1].blocks.count, 2)
        XCTAssertEqual(t.messages[1].blocks[1].tool?.result, #"{"opened":"Calendar"}"#)
    }

    func testStripTags() {
        let s = Transcript.stripTags("hi<system-reminder>secret</system-reminder> <command-name>/usage</command-name>")
        XCTAssertEqual(s, "hi /usage ")
    }
}

final class CoreTests: XCTestCase {
    func testSHA256AndPKCE() {
        XCTAssertEqual(PKCE.base64url(SHA256.hash(Data("abc".utf8))), "ungWv48Bz-pBQUDeXa4iI7ADYaOWF3qctBD_YfIAFa0")
        // RFC 7636 appendix B
        XCTAssertEqual(PKCE.challenge(for: "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"), "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM")
        XCTAssertEqual(PKCE.randomText().count, 64)
    }

    func testJSONValueRoundTrip() throws {
        let v = try JSONValue.parse(#"{"a":[1,2.5,true,null,"x"],"b":{"c":"d"}}"#)
        XCTAssertEqual(v["a"]?[0]?.int, 1)
        XCTAssertEqual(v["a"]?[1]?.double, 2.5)
        XCTAssertEqual(v["a"]?[2]?.bool, true)
        XCTAssertEqual(v["b"]?["c"]?.string, "d")
        XCTAssertEqual(try JSONValue.parse(v.jsonText()), v)
        XCTAssertEqual(JSONValue.object(["n": 3]).jsonText(), #"{"n":3}"#)
    }

    func testCloudSetupMatch() {
        XCTAssertEqual(CloudSetup.match("x\n@@KEY@@abc_D-1\n@@HOST@@1.0.84\n", "@@KEY@@([A-Za-z0-9_-]+)"), "abc_D-1")
        XCTAssertEqual(CloudSetup.match("@@HOST@@1.0.84\n", "@@HOST@@(\\S+)"), "1.0.84")
    }

    func testFormEncode() {
        XCTAssertEqual(LizardAuth.formEncode(["redirect_uri": "http://127.0.0.1:47789/callback", "a": "b c"]),
                       "a=b%20c&redirect_uri=http%3A%2F%2F127.0.0.1%3A47789%2Fcallback")
    }
}
