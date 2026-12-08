import AppKit
import CoreGraphics
import Foundation
import StudioCore

/// Answers the host's `browser` ops by driving the user's own Chrome, or another browser with
/// Chrome's scripting dictionary. Tabs and page scripts go through JavaScript for Automation
/// (`osascript -l JavaScript`); screenshots go through `screencapture`. The data shapes match the
/// Chrome extension's, because the host's security gate and the MCP relay read them.
final class ChromeController: @unchecked Sendable {
    private let appName: @Sendable () -> String
    private let workingTabs = WorkingTabs()

    /// `appName` names the browser to drive, e.g. "Google Chrome"; it is read on every op.
    init(appName: @escaping @Sendable () -> String) {
        self.appName = appName
    }

    func handle(op: String, args: JSONValue, session: String) async -> OpReply {
        let call = Call(op: op, args: args, session: session, app: appName())
        switch op {
        case "tabs":
            return await listTabs(call)
        case "tab_open":
            return await openTab(call)
        case "tab_activate", "tab_close", "info", "dom", "eval", "snapshot", "click", "type", "fill", "key",
             "navigate", "reload", "screenshot":
            return await runTabOp(call)
        case "console", "network", "dialog", "handle_dialog", "upload_begin", "upload_chunk", "upload_commit", "upload_abort":
            return .failure("\(op) needs the Lizard Studio Chrome extension; the Mac app drives Chrome through AppleScript and cannot read it.")
        default:
            return .failure("Unknown browser op: \(op)")
        }
    }

    // MARK: - Types

    private struct Call: Sendable {
        let op: String
        let args: JSONValue
        let session: String
        let app: String
        /// The host sets preserveWorkingTab when the agent touches a tab this chat isn't attached to.
        var pinsTabs: Bool { !session.isEmpty && !(args["preserveWorkingTab"]?.truthy ?? false) }
    }

    /// One JXA run: the op name the JXA program dispatches on, its arguments, and a time limit.
    private struct Plan {
        var op: String
        var params: [String: JSONValue] = [:]
        var timeout: TimeInterval = ChromeController.defaultTimeout
    }

    private enum Outcome {
        /// The JXA program answered with an object, `ok` true or false.
        case answered(JSONValue)
        /// osascript failed, timed out or printed something else; already a friendly message.
        case failed(String)
    }

    private struct OpError: Error {
        let message: String
        init(_ message: String) { self.message = message }
    }

    private struct Viewport: Sendable {
        var width: Double   // CSS px
        var height: Double  // CSS px
        var scale: Double   // devicePixelRatio: page zoom times the display's backing scale
    }

    /// Each chat's working tab: set by an explicit tabId, or by the first call without one.
    private actor WorkingTabs {
        private var bySession: [String: Int] = [:]
        func tab(for session: String) -> Int? { bySession[session] }
        func set(_ tabId: Int, for session: String) { bySession[session] = tabId }
        func drop(_ tabId: Int, for session: String) {
            if bySession[session] == tabId { bySession[session] = nil }
        }
    }

    private static let defaultTimeout: TimeInterval = 20
    private static let loadWaitMs = 20_000
    private static let loadTimeout: TimeInterval = 27
    private static let evalWaitMs = 15_000
    private static let evalTimeout: TimeInterval = 23
    private static let maxImageEdge = 1568
    private static let webOnly = "Only http and https URLs can be opened."

    // MARK: - Ops without a tab

    private func listTabs(_ call: Call) async -> OpReply {
        let out: JSONValue
        switch await runJXA(["op": "tabs", "app": .string(call.app)], call: call, timeout: Self.defaultTimeout) {
        case .failed(let message): return .failure(message)
        case .answered(let value): out = value
        }
        guard out["ok"]?.bool == true, var data = out["data"]?.object else {
            return .failure(failureMessage(out, call: call, tabId: nil))
        }
        // Only report a pin that still points at an open tab.
        var working: JSONValue = .null
        if !call.session.isEmpty, let pin = await workingTabs.tab(for: call.session),
           (data["tabs"]?.array ?? []).contains(where: { $0["tabId"]?.int == pin }) {
            working = JSONValue(pin)
        }
        data["workingTabId"] = working
        if data.index(forKey: "activeTabId") == nil { data["activeTabId"] = JSONValue.null }
        return .success(.object(data))
    }

    private func openTab(_ call: Call) async -> OpReply {
        let url = Self.text(call.args["url"]).trimmingCharacters(in: .whitespacesAndNewlines)
        guard Self.isWebURL(url) else { return .failure(Self.webOnly) }
        var params: [String: JSONValue] = [
            "op": "open", "app": .string(call.app), "url": .string(url),
            "active": .bool(call.args["active"]?.truthy ?? false),
        ]
        var outcome = await runJXA(params, call: call, timeout: Self.defaultTimeout)
        if case .answered(let first) = outcome, first["code"]?.string == "not_running" {
            // tab_open is the one op that may start the browser; -g keeps it behind the user's work.
            let launch = await ProcessRunner.run("/usr/bin/open", ["-g", "-a", call.app], timeout: 10)
            guard !launch.timedOut, launch.exitCode == 0 else {
                let why = launch.stderrText.trimmingCharacters(in: .whitespacesAndNewlines)
                return .failure("Couldn't start \(call.app)" + (why.isEmpty ? "." : ": \(why)"))
            }
            params["waitMs"] = JSONValue(6000)
            outcome = await runJXA(params, call: call, timeout: 18)
        }
        let out: JSONValue
        switch outcome {
        case .failed(let message): return .failure(message)
        case .answered(let value): out = value
        }
        guard out["ok"]?.bool == true, let data = out["data"], let tabId = data["tabId"]?.int else {
            return .failure(failureMessage(out, call: call, tabId: nil))
        }
        if call.pinsTabs { await workingTabs.set(tabId, for: call.session) }
        return .success(data)
    }

    // MARK: - Ops on a tab

    private func runTabOp(_ call: Call) async -> OpReply {
        var explicitTab: Int?
        if let raw = call.args["tabId"], !raw.isNull {
            guard let id = Self.tabID(raw) else { return .failure(Self.noTab(Self.describe(raw))) }
            explicitTab = id
        }
        if call.op == "tab_close" && explicitTab == nil { return .failure("tabId is required to close a tab.") }

        let plan: Plan
        do {
            plan = try Self.plan(for: call)
        } catch let error as OpError {
            return .failure(error.message)
        } catch {
            return .failure("\(error)")
        }

        if call.op == "screenshot", !CGPreflightScreenCaptureAccess() {
            await MainActor.run { _ = CGRequestScreenCaptureAccess() }
            return .failure("Lizard Studio needs Screen Recording permission: System Settings → Privacy & Security → Screen & System Audio Recording.")
        }

        var params = plan.params
        params["op"] = .string(plan.op)
        params["app"] = .string(call.app)
        params["tabId"] = Self.json(explicitTab)
        var pinned: Int?
        if explicitTab == nil && !call.session.isEmpty { pinned = await workingTabs.tab(for: call.session) }
        params["pinnedTabId"] = Self.json(pinned)

        let out: JSONValue
        switch await runJXA(params, call: call, timeout: plan.timeout) {
        case .failed(let message): return .failure(message)
        case .answered(let value): out = value
        }

        // Like the extension: the resolved tab becomes the working tab before the op's own result
        // counts, and closing the working tab unpins it.
        let resolved = out["tabId"]?.int
        let succeeded = out["ok"]?.bool == true
        if let resolved, call.pinsTabs {
            await workingTabs.set(resolved, for: call.session)
            if call.op == "tab_close" && succeeded { await workingTabs.drop(resolved, for: call.session) }
        }
        guard succeeded else { return .failure(failureMessage(out, call: call, tabId: resolved ?? explicitTab)) }
        let data: JSONValue = out["data"] ?? JSONValue.object([:])
        if call.op == "screenshot" { return await capture(data, tabId: resolved ?? explicitTab ?? 0, call: call) }
        return .success(data)
    }

    private static func plan(for call: Call) throws -> Plan {
        let args = call.args
        switch call.op {
        case "tab_activate":
            return Plan(op: "activate")
        case "tab_close":
            return Plan(op: "close")
        case "info":
            return Plan(op: "info", params: ["js": .string(ChromeScripts.selection)])
        case "dom":
            var page: [String: JSONValue] = ["format": .string(args["format"]?.string == "html" ? "html" : "text")]
            if let selector = nonEmpty(args["selector"]) { page["selector"] = .string(selector) }
            return pagePlan(ChromeScripts.dom, page)
        case "snapshot":
            return pagePlan(ChromeScripts.snapshot, ["interactiveOnly": .bool(args["interactiveOnly"] != .bool(false))])
        case "click":
            var page = try target(args, allowPoint: true)
            guard !page.isEmpty else { throw OpError("Pass ref (from browser_snapshot), selector, or x and y.") }
            page["double"] = .bool(args["double"]?.truthy ?? false)
            return pagePlan(ChromeScripts.click, page)
        case "type":
            var page = try target(args, allowPoint: false)
            page["text"] = .string(text(args["text"]))
            page["submit"] = .bool(args["submit"]?.truthy ?? false)
            return pagePlan(ChromeScripts.typeText, page)
        case "fill":
            var page = try target(args, allowPoint: false)
            guard !page.isEmpty else { throw OpError("Pass ref (from browser_snapshot) or selector to fill.") }
            page["value"] = .string(text(args["value"]))
            return pagePlan(ChromeScripts.fill, page)
        case "key":
            let key = text(args["key"])
            guard !key.isEmpty else { throw OpError("Pass key, for example \"Enter\" or \"Control+a\".") }
            return pagePlan(ChromeScripts.key, ["key": .string(key)])
        case "eval":
            let key = "k" + UUID().uuidString.replacingOccurrences(of: "-", with: "")
            let scripts = ChromeScripts.eval(text(args["expression"]), key: key)
            return Plan(op: "eval", params: [
                "js": .string(scripts.direct), "jsEval": .string(scripts.viaEval),
                "poll": .string(scripts.poll), "cancel": .string(scripts.cancel),
                "waitMs": JSONValue(evalWaitMs),
            ], timeout: evalTimeout)
        case "navigate":
            // Refs live in the page's DOM, so the new document starts without any.
            let url = text(args["url"]).trimmingCharacters(in: .whitespacesAndNewlines)
            guard isWebURL(url) else { throw OpError(webOnly) }
            return Plan(op: "navigate", params: ["url": .string(url), "waitMs": JSONValue(loadWaitMs)], timeout: loadTimeout)
        case "reload":
            return Plan(op: "reload", params: ["hard": .bool(args["hardReload"]?.truthy ?? false), "waitMs": JSONValue(loadWaitMs)],
                        timeout: loadTimeout)
        case "screenshot":
            return Plan(op: "shot")
        default:
            throw OpError("Unknown browser op: \(call.op)")
        }
    }

    private static func pagePlan(_ body: String, _ args: [String: JSONValue]) -> Plan {
        Plan(op: "page", params: ["js": .string(ChromeScripts.page(body, args: .object(args)))])
    }

    /// The element an action aims at, as page-script arguments: a ref, a selector or a point.
    private static func target(_ args: JSONValue, allowPoint: Bool) throws -> [String: JSONValue] {
        if let raw = args["ref"]?.string?.trimmingCharacters(in: .whitespaces), !raw.isEmpty {
            var ref = raw.lowercased()
            if ref.hasPrefix("@") { ref.removeFirst() }
            // Checked here because the ref goes into a CSS selector in the page.
            guard ref.count > 1, ref.hasPrefix("e"), ref.dropFirst().allSatisfy({ $0.isASCII && $0.isNumber }) else {
                throw OpError("Unknown ref \(raw): refs look like @e5. Take a new browser_snapshot.")
            }
            return ["ref": .string(ref)]
        }
        if let selector = nonEmpty(args["selector"]) { return ["selector": .string(selector)] }
        if allowPoint, let x = args["x"]?.double, let y = args["y"]?.double, x.isFinite, y.isFinite {
            return ["x": .number(x), "y": .number(y)]
        }
        return [:]
    }

    // MARK: - Screenshot

    /// Step two of a screenshot, after JXA showed the tab and reported its window's bounds: find
    /// that window's CGWindowID, capture it, cut away the browser's toolbar and scale down.
    private func capture(_ data: JSONValue, tabId: Int, call: Call) async -> OpReply {
        guard let b = data["bounds"], let x = b["x"]?.double, let y = b["y"]?.double,
              let width = b["width"]?.double, let height = b["height"]?.double, width > 0, height > 0 else {
            return .failure("Couldn't read where the \(call.app) window is.")
        }
        let bounds = CGRect(x: x, y: y, width: width, height: height)
        // Measured on the side with a short limit: a page stuck in a dialog must not block the picture.
        async let viewport = measureViewport(tabId: tabId, call: call)
        if data["changed"]?.bool == true {
            try? await Task.sleep(nanoseconds: 400_000_000)  // give the newly shown tab time to paint
        }
        var pids: Set<pid_t> = []
        if let bundleID = data["bundleId"]?.string, !bundleID.isEmpty {
            pids = await MainActor.run {
                Set(NSRunningApplication.runningApplications(withBundleIdentifier: bundleID).map(\.processIdentifier))
            }
        }
        guard let windowID = Self.windowID(matching: bounds, pids: pids, owner: call.app, title: data["title"]?.string ?? "") else {
            return .failure("Couldn't find the \(call.app) window on screen. Make sure it isn't hidden or on another desktop, then try again.")
        }

        let file = FileManager.default.temporaryDirectory.appendingPathComponent("lizard-shot-\(UUID().uuidString).png")
        defer { try? FileManager.default.removeItem(at: file) }
        let shot = await ProcessRunner.run("/usr/sbin/screencapture", ["-x", "-o", "-l", String(windowID), "-t", "png", file.path],
                                           timeout: 15)
        guard !shot.timedOut, shot.exitCode == 0, let png = try? Data(contentsOf: file), !png.isEmpty else {
            let why = shot.stderrText.trimmingCharacters(in: .whitespacesAndNewlines)
            return .failure("Couldn't capture the \(call.app) window" + (why.isEmpty ? "." : ": \(why)"))
        }
        let measured = await viewport
        guard let encoded = Self.screenshotPNG(png, windowSize: bounds.size, viewport: measured) else {
            return .failure("Couldn't read the captured image.")
        }
        return .success(["dataUrl": .string("data:image/png;base64," + encoded.base64EncodedString())])
    }

    private func measureViewport(tabId: Int, call: Call) async -> Viewport? {
        let params: [String: JSONValue] = ["op": "page", "app": .string(call.app), "tabId": JSONValue(tabId),
                                           "js": .string(ChromeScripts.viewport)]
        let outcome = await runJXA(params, call: call, timeout: 4)
        guard case .answered(let out) = outcome, out["ok"]?.bool == true, let d = out["data"],
              let w = d["w"]?.double, let h = d["h"]?.double, let s = d["dpr"]?.double, w > 0, h > 0, s > 0 else { return nil }
        return Viewport(width: w, height: h, scale: s)
    }

    /// The front-most normal-layer window of the browser whose bounds match the JXA bounds. Both
    /// use top-left screen coordinates in points. Falls back to off-screen windows (other desktops).
    private static func windowID(matching bounds: CGRect, pids: Set<pid_t>, owner: String, title: String) -> CGWindowID? {
        let passes: [CGWindowListOption] = [[.optionOnScreenOnly, .excludeDesktopElements], [.optionAll, .excludeDesktopElements]]
        for options in passes {
            guard let list = CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [[String: Any]] else { continue }
            var matches: [(id: CGWindowID, name: String)] = []
            for info in list {
                guard (info[kCGWindowLayer as String] as? NSNumber)?.intValue == 0,
                      let number = (info[kCGWindowNumber as String] as? NSNumber)?.uint32Value,
                      let dict = info[kCGWindowBounds as String] as? NSDictionary,
                      let rect = CGRect(dictionaryRepresentation: dict as CFDictionary) else { continue }
                let pid = (info[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value ?? 0
                let ownerName = info[kCGWindowOwnerName as String] as? String ?? ""
                guard pids.contains(pid) || ownerName == owner else { continue }
                guard abs(rect.minX - bounds.minX) <= 2, abs(rect.minY - bounds.minY) <= 2,
                      abs(rect.width - bounds.width) <= 2, abs(rect.height - bounds.height) <= 2 else { continue }
                matches.append((id: number, name: info[kCGWindowName as String] as? String ?? ""))
            }
            guard let first = matches.first else { continue }
            // Windows stacked at the same spot: prefer the one titled after the tab.
            if matches.count > 1, !title.isEmpty, let titled = matches.first(where: { $0.name.contains(title) }) {
                return titled.id
            }
            return first.id
        }
        return nil
    }

    /// Crops the capture to the page viewport (so its pixels line up with click x/y) and scales
    /// it so the longer edge is at most 1568 px. Returns PNG data.
    private static func screenshotPNG(_ data: Data, windowSize: CGSize, viewport: Viewport?) -> Data? {
        guard let rep = NSBitmapImageRep(data: data), var image = rep.cgImage else { return nil }
        if let crop = viewportCrop(imageWidth: image.width, imageHeight: image.height, windowSize: windowSize, viewport: viewport),
           let cropped = image.cropping(to: crop) {
            image = cropped
        }
        let longest = max(image.width, image.height)
        if longest > maxImageEdge {
            let factor = Double(maxImageEdge) / Double(longest)
            let w = max(1, Int((Double(image.width) * factor).rounded()))
            let h = max(1, Int((Double(image.height) * factor).rounded()))
            func context(_ space: CGColorSpace) -> CGContext? {
                CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 0, space: space,
                          bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
            }
            let own = image.colorSpace.flatMap { $0.model == .rgb ? $0 : nil }
            guard let ctx = own.flatMap(context) ?? context(CGColorSpaceCreateDeviceRGB()) else { return nil }
            ctx.interpolationQuality = .high
            ctx.draw(image, in: CGRect(x: 0, y: 0, width: w, height: h))
            guard let scaled = ctx.makeImage() else { return nil }
            image = scaled
        }
        return NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:])
    }

    /// The page area in image pixels, assuming Chrome's usual layout: tab strip and toolbar on top,
    /// page below to the window's bottom edge, side panel (if any) on the right. When the numbers
    /// don't fit that (DevTools docked at the bottom, odd window types) keep the whole window.
    private static func viewportCrop(imageWidth: Int, imageHeight: Int, windowSize: CGSize, viewport: Viewport?) -> CGRect? {
        guard let vp = viewport, windowSize.width > 0 else { return nil }
        let imageW = Double(imageWidth), imageH = Double(imageHeight)
        let pixelsPerPoint = imageW / Double(windowSize.width)
        let pageW = (vp.width * vp.scale).rounded(), pageH = (vp.height * vp.scale).rounded()
        var top = imageH - pageH
        if top < 0 && top >= -2 { top = 0 }  // rounding
        guard pageW >= 50, pageH >= 50, pageW <= imageW + 2, top >= 0, top / pixelsPerPoint <= 260 else { return nil }
        return CGRect(x: 0, y: top, width: min(pageW, imageW), height: min(pageH, imageH))
    }

    // MARK: - osascript

    private func runJXA(_ params: [String: JSONValue], call: Call, timeout: TimeInterval) async -> Outcome {
        // The script goes in on stdin: argv is visible to every local user and has a length limit.
        let program = "var P = " + ChromeScripts.asciiJSON(.object(params)) + ";\n" + ChromeScripts.jxa
        let result = await ProcessRunner.run("/usr/bin/osascript", ["-l", "JavaScript"], stdin: Data(program.utf8), timeout: timeout)
        if result.timedOut {
            return .failed("\(call.op) timed out: \(call.app) did not answer within \(Int(timeout)) seconds. The page may be busy or "
                + "showing a dialog. If macOS is asking whether Lizard Studio may control \(call.app), answer that first.")
        }
        let text = result.stdoutText.trimmingCharacters(in: .whitespacesAndNewlines)
        if let value = try? JSONValue.parse(text), value.object != nil { return .answered(value) }
        let stderr = result.stderrText.trimmingCharacters(in: .whitespacesAndNewlines)
        let detail = !stderr.isEmpty ? stderr : !text.isEmpty ? text : "osascript exited with status \(result.exitCode)"
        return .failed(classify(detail, number: Self.trailingErrorNumber(detail), call: call))
    }

    private func failureMessage(_ out: JSONValue, call: Call, tabId: Int?) -> String {
        let tab = tabId.map { "tab \($0)" } ?? "the tab"
        switch out["code"]?.string {
        case "not_running"?:
            return Self.notRunning(call.app)
        case "no_tab"?:
            return Self.noTab(call.args["tabId"].map(Self.describe) ?? "?")
        case "no_active_tab"?:
            return "No active browser tab."
        case "no_answer"?:
            return "The page in \(tab) did not answer. It may still be loading, be a page \(call.app) keeps scripts out of "
                + "(chrome:// pages, the Web Store), or be showing a dialog. Check it with browser_screenshot, then try again."
        case "context_destroyed"?:
            // Workflows retry on "context ... destroyed", the way they do for CDP.
            return "Execution context was destroyed: the page in \(tab) navigated or reloaded before the expression finished."
        case "eval_timeout"?:
            return "The expression's promise did not settle within \(Self.evalWaitMs / 1000) seconds."
        case "minimized"?:
            return "The \(call.app) window with \(tab) is minimized. Un-minimize it (browser_tab_activate does that) and try again."
        default:
            break
        }
        let error = out["error"]?.string ?? "\(call.op) failed."
        if out["jxa"]?.bool == true { return classify(error, number: out["errorNumber"]?.int ?? 0, call: call) }
        return error  // the page script's own message
    }

    /// Turns an Apple Event or osascript error into something the agent (or user) can act on.
    private func classify(_ error: String, number: Int, call: Call) -> String {
        let lower = error.lowercased()
        if lower.contains("javascript") && (lower.contains("applescript") || lower.contains("apple event")) {
            return "Turn on JavaScript from Apple Events in Chrome: View → Developer → Allow JavaScript from Apple Events. Then try again."
        }
        if number == -1743 || lower.contains("not authorized to send apple events") || lower.contains("not allowed to send apple events") {
            return "Lizard Studio may not control Chrome: allow it in System Settings → Privacy & Security → Automation."
        }
        if number == -600 || lower.contains("isn't running") || lower.contains("isn’t running") {
            return Self.notRunning(call.app)
        }
        if lower.contains("application can't be found") || lower.contains("application can’t be found") {
            return "\(call.app) is not installed on this Mac."
        }
        if number == -1728 || number == -1719 {
            return "The tab or window went away while \(call.op) ran. Call browser_tabs for the current list."
        }
        if number == -1712 {
            return "\(call.op) timed out: \(call.app) did not answer in time."
        }
        return "\(call.app) could not run \(call.op): \(error)"
    }

    // MARK: - Helpers

    private static func notRunning(_ app: String) -> String {
        "\(app) is not running. Open it, or use browser_tab_open after the user opens it."
    }

    private static func noTab(_ id: String) -> String {
        "No tab with id \(id) — call browser_tabs for the current list."
    }

    private static func tabID(_ value: JSONValue) -> Int? {
        if let n = value.double, n.rounded() == n, abs(n) < 9e15 { return Int(n) }
        if let s = value.string?.trimmingCharacters(in: .whitespaces), let n = Int(s) { return n }
        return nil
    }

    private static func describe(_ value: JSONValue) -> String { value.string ?? value.jsonText() }

    private static func json(_ id: Int?) -> JSONValue {
        guard let id else { return JSONValue.null }
        return JSONValue(id)
    }

    /// Arguments arrive as loose JSON; read numbers and booleans as text the way JavaScript would.
    private static func text(_ value: JSONValue?) -> String {
        switch value {
        case .string(let s)?: return s
        case .number(let n)?: return n.rounded() == n && abs(n) < 9e15 ? String(Int64(n)) : String(n)
        case .bool(let b)?: return b ? "true" : "false"
        default: return ""
        }
    }

    private static func nonEmpty(_ value: JSONValue?) -> String? {
        guard let s = value?.string, !s.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
        return s
    }

    private static func isWebURL(_ url: String) -> Bool {
        url.range(of: #"^https?://[^\s/?#]+"#, options: [.regularExpression, .caseInsensitive]) != nil
    }

    /// osascript ends its errors with the number in brackets: "… (-1743)".
    private static func trailingErrorNumber(_ text: String) -> Int {
        guard text.hasSuffix(")"), let open = text.lastIndex(of: "(") else { return 0 }
        return Int(text[text.index(after: open)..<text.index(before: text.endIndex)]) ?? 0
    }
}
