import Foundation
@testable import StudioCore

/// Tests on Linux: Foundation's WebSocket needs a libcurl built with it, so a Node child holds
/// the socket and passes JSON lines both ways.
final class NodeTransport: BridgeTransport, @unchecked Sendable {
    private let process = Process()
    private let input = Pipe()
    private let output = Pipe()
    private var buffer = Data()

    init(url: URL, onEvent: @escaping @Sendable (BridgeEvent) -> Void) {
        let script = """
        const ws = new WebSocket(process.argv[1]);
        ws.onopen = () => console.log(JSON.stringify({__open: true}));
        ws.onmessage = (e) => console.log(e.data);
        ws.onclose = (e) => { console.log(JSON.stringify({__closed: e.code, reason: e.reason})); process.exit(0); };
        let rest = "";
        process.stdin.on("data", (d) => { rest += d; let i; while ((i = rest.indexOf("\\n")) >= 0) { ws.send(rest.slice(0, i)); rest = rest.slice(i + 1); } });
        process.stdin.on("end", () => ws.close());
        """
        process.executableURL = URL(fileURLWithPath: "/usr/bin/env")
        process.arguments = ["node", "-e", script, url.absoluteString]
        process.standardInput = input
        process.standardOutput = output
        output.fileHandleForReading.readabilityHandler = { [weak self] h in
            let chunk = h.availableData
            guard let self, !chunk.isEmpty else { return }
            self.buffer.append(chunk)
            while let nl = self.buffer.firstIndex(of: 10) {
                let line = self.buffer[self.buffer.startIndex..<nl]
                self.buffer = Data(self.buffer[(nl + 1)...])
                guard let v = try? JSONValue.parse(Data(line)) else { continue }
                if v["__open"] != nil { onEvent(.open) }
                else if let code = v["__closed"]?.int { onEvent(.closed(code: code, reason: v["reason"]?.string ?? "")) }
                else { onEvent(.message(v)) }
            }
        }
        try? process.run()
    }

    func send(_ message: JSONValue) {
        try? input.fileHandleForWriting.write(contentsOf: Data((message.jsonText() + "\n").utf8))
    }

    func close() {
        try? input.fileHandleForWriting.close()
    }
}
