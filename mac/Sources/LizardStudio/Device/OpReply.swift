import Foundation
import StudioCore

/// The answer to one host `browser` frame: becomes `{type:"browserResult", bid, ok, data?, error?}`.
struct OpReply: Sendable {
    var ok: Bool
    var data: JSONValue?
    var error: String?

    static func success(_ data: JSONValue) -> OpReply { OpReply(ok: true, data: data, error: nil) }
    static func failure(_ error: String) -> OpReply { OpReply(ok: false, data: nil, error: error) }

    func frame(bid: Int) -> JSONValue {
        var o: [String: JSONValue] = ["type": "browserResult", "bid": .number(Double(bid)), "ok": .bool(ok)]
        if let data { o["data"] = data }
        if let error { o["error"] = .string(error) }
        return .object(o)
    }
}

/// Runs a program and collects its output. Used for osascript, screencapture, zsh and open.
enum ProcessRunner {
    struct Output: Sendable {
        var exitCode: Int32
        var stdout: Data
        var stderr: Data
        var timedOut: Bool
        var stdoutText: String { String(decoding: stdout, as: UTF8.self) }
        var stderrText: String { String(decoding: stderr, as: UTF8.self) }
    }

    static func run(_ executable: String, _ arguments: [String], stdin: Data? = nil, cwd: String? = nil,
                    environment: [String: String]? = nil, timeout: TimeInterval = 60) async -> Output {
        await withCheckedContinuation { (cont: CheckedContinuation<Output, Never>) in
            DispatchQueue.global(qos: .userInitiated).async {
                cont.resume(returning: runBlocking(executable, arguments, stdin: stdin, cwd: cwd,
                                                   environment: environment, timeout: timeout))
            }
        }
    }

    private static func runBlocking(_ executable: String, _ arguments: [String], stdin: Data?, cwd: String?,
                                    environment: [String: String]?, timeout: TimeInterval) -> Output {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: executable)
        process.arguments = arguments
        if let cwd { process.currentDirectoryURL = URL(fileURLWithPath: (cwd as NSString).expandingTildeInPath) }
        if let environment { process.environment = environment }
        let outPipe = Pipe(), errPipe = Pipe(), inPipe = Pipe()
        process.standardOutput = outPipe
        process.standardError = errPipe
        process.standardInput = stdin == nil ? FileHandle.nullDevice : inPipe

        // Read as data arrives rather than to EOF: a program the command left running in the
        // background can hold the pipes open long after the command itself is gone.
        let sink = Sink()
        let eof = DispatchGroup()
        for (pipe, isOut) in [(outPipe, true), (errPipe, false)] {
            eof.enter()
            pipe.fileHandleForReading.readabilityHandler = { h in
                let chunk = h.availableData
                if chunk.isEmpty {
                    if sink.end(isOut) { h.readabilityHandler = nil; eof.leave() }
                } else {
                    sink.add(chunk, isOut)
                }
            }
        }
        let finished = DispatchSemaphore(value: 0)
        process.terminationHandler = { _ in finished.signal() }
        do {
            try process.run()
        } catch {
            for pipe in [outPipe, errPipe] { pipe.fileHandleForReading.readabilityHandler = nil }
            return Output(exitCode: -1, stdout: Data(), stderr: Data("Could not start \(executable): \(error.localizedDescription)".utf8), timedOut: false)
        }
        if let stdin {
            DispatchQueue.global().async {
                try? inPipe.fileHandleForWriting.write(contentsOf: stdin)
                try? inPipe.fileHandleForWriting.close()
            }
        }
        var timedOut = false
        if finished.wait(timeout: .now() + timeout) == .timedOut {
            timedOut = true
            killTree(process.processIdentifier)
            if finished.wait(timeout: .now() + 2) == .timedOut {
                kill(process.processIdentifier, SIGKILL)
                _ = finished.wait(timeout: .now() + 1)
            }
        }
        // Whatever is still holding the pipes gets a moment, then we stop listening.
        _ = eof.wait(timeout: .now() + (timedOut ? 0.5 : 2))
        for pipe in [outPipe, errPipe] { pipe.fileHandleForReading.readabilityHandler = nil }
        // terminationStatus throws while the process still runs.
        let code = process.isRunning ? -9 : process.terminationStatus
        let (out, err) = sink.taken()
        return Output(exitCode: code, stdout: out, stderr: err, timedOut: timedOut)
    }

    /// Output collected from two pipes on their own threads.
    private final class Sink: @unchecked Sendable {
        private let lock = NSLock()
        private var out = Data(), err = Data()
        private var ended: Set<Bool> = []
        func add(_ chunk: Data, _ isOut: Bool) { lock.lock(); if isOut { out.append(chunk) } else { err.append(chunk) }; lock.unlock() }
        /// True the first time a pipe reports its end.
        func end(_ isOut: Bool) -> Bool { lock.lock(); defer { lock.unlock() }; return ended.insert(isOut).inserted }
        func taken() -> (Data, Data) { lock.lock(); defer { lock.unlock() }; return (out, err) }
    }

    /// SIGTERM to a process and everything it started (children found with pgrep -P).
    private static func killTree(_ pid: pid_t) {
        let probe = Process()
        probe.executableURL = URL(fileURLWithPath: "/usr/bin/pgrep")
        probe.arguments = ["-P", String(pid)]
        let pipe = Pipe()
        probe.standardOutput = pipe
        probe.standardError = FileHandle.nullDevice
        if (try? probe.run()) != nil {
            probe.waitUntilExit()
            let children = String(decoding: pipe.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
                .split(whereSeparator: \.isNewline).compactMap { pid_t($0) }
            for child in children { killTree(child) }
        }
        kill(pid, SIGTERM)
    }
}

extension Data {
    /// At most `limit` bytes as text, with a note when cut.
    func clippedText(_ limit: Int = 100_000) -> String {
        if count <= limit { return String(decoding: self, as: UTF8.self) }
        return String(decoding: prefix(limit), as: UTF8.self) + "\n…[\(count - limit) more bytes cut]"
    }
}
