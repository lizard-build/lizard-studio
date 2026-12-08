import AppKit
import ApplicationServices
import CoreGraphics
import Foundation
import StudioCore

/// Runs the `mac_*` ops that Claude Code in the cloud sandbox sends through the host: shell commands,
/// AppleScript, screenshots, mouse and keyboard, apps and windows, clipboard and file transfer.
///
/// Screenshots are scaled down before the model sees them, so the model clicks in image pixels. The
/// controller remembers where each screenshot sat on screen and maps those pixels back to screen points.
final class MacController: @unchecked Sendable {
    init() {}

    // MARK: - State

    /// Where a screenshot came from: the captured area in global screen points (top-left origin, the
    /// space CGEvent uses, with the main display's top-left at 0,0) and the size of the image sent.
    private struct ShotMapping {
        var area: CGRect
        var imageWidth: Int
        var imageHeight: Int
    }

    private let lock = NSLock()
    private var lastShot: ShotMapping?
    private var displayShots: [Int: ShotMapping] = [:]

    // These two are synchronous so the lock is never held across an await.
    private func remember(_ shot: ShotMapping, display: Int?) {
        lock.lock()
        defer { lock.unlock() }
        lastShot = shot
        if let display { displayShots[display] = shot }
    }

    private func savedShot(display: Int?) -> ShotMapping? {
        lock.lock()
        defer { lock.unlock() }
        if let display { return displayShots[display] }
        return lastShot
    }

    // MARK: - Entry points

    func handle(op: String, args: JSONValue) async -> OpReply {
        do {
            switch op {
            case "mac_shell": return try await shell(args)
            case "mac_applescript": return try await appleScript(args)
            case "mac_screenshot": return try await screenshot(args)
            case "mac_click": return try await click(args)
            case "mac_drag": return try await drag(args)
            case "mac_scroll": return try await scroll(args)
            case "mac_type": return try await typeText(args)
            case "mac_key": return try await pressKey(args)
            case "mac_open": return try await openTarget(args)
            case "mac_apps": return await appsAndWindows()
            case "mac_clipboard": return try await clipboard(args)
            case "mac_file_read": return try fileRead(args)
            case "mac_file_write": return try fileWrite(args)
            default: return .failure("Unknown Mac op: \(op)")
            }
        } catch let error as MacError {
            return .failure(error.message)
        } catch {
            return .failure(error.localizedDescription)
        }
    }

    /// One line for the permission prompt. Pure: it never touches the screen, files or other apps.
    static func describe(op: String, args: JSONValue) -> String {
        switch op {
        case "mac_shell":
            let cwd = abbreviate(expandPath(nonEmpty(args.argString("cwd")) ?? "~"))
            return "Run in \(cwd): \(clip(args.argString("command") ?? "", 200))"
        case "mac_applescript":
            let label = isJavaScript(args.argString("language")) ? "JavaScript for Automation" : "AppleScript"
            return "Run \(label): \(clip(args.argString("script") ?? "", 120))"
        case "mac_screenshot":
            if let app = nonEmpty(args.argString("app")) { return "Take a screenshot of the \(app) window" }
            return "Take a screenshot of display \(args.argInt("display") ?? 1)"
        case "mac_click":
            let button = (args.argString("button") ?? "left").lowercased()
            let verb: String
            switch (button, args.argFlag("double")) {
            case ("right", true): verb = "Double-right-click"
            case ("right", false): verb = "Right-click"
            case ("middle", _), ("center", _): verb = "Middle-click"
            case (_, true): verb = "Double-click"
            default: verb = "Click"
            }
            return "\(verb) at \(fmt(args.argNumber("x"))), \(fmt(args.argNumber("y")))" + onDisplay(args)
        case "mac_drag":
            return "Drag from \(fmt(args.argNumber("fromX"))), \(fmt(args.argNumber("fromY")))"
                + " to \(fmt(args.argNumber("toX"))), \(fmt(args.argNumber("toY")))" + onDisplay(args)
        case "mac_scroll":
            var parts: [String] = []
            let dy = clampLines(args.argNumber("dy") ?? 0), dx = clampLines(args.argNumber("dx") ?? 0)
            if dy != 0 { parts.append("\(dy > 0 ? "down" : "up") \(abs(dy))") }
            if dx != 0 { parts.append("\(dx > 0 ? "right" : "left") \(abs(dx))") }
            var text = parts.isEmpty ? "Scroll" : "Scroll \(parts.joined(separator: ", ")) lines"
            if args.argNumber("x") != nil || args.argNumber("y") != nil {
                text += " at \(fmt(args.argNumber("x"))), \(fmt(args.argNumber("y")))"
            }
            return text + onDisplay(args)
        case "mac_type":
            return "Type \"\(clip(args.argString("text") ?? "", 60))\""
        case "mac_key":
            return "Press \(args.argString("key") ?? "")"
        case "mac_open":
            let target = clip(args.argString("target") ?? "", 200)
            if let app = nonEmpty(args.argString("app")) { return "Open \(target) in \(app)" }
            return "Open \(target)"
        case "mac_apps":
            return "List apps and windows"
        case "mac_clipboard":
            return args.argString("text") == nil ? "Read the clipboard" : "Write to the clipboard"
        case "mac_file_read":
            return "Copy \(abbreviate(expandPath(args.argString("path") ?? ""))) to the cloud"
        case "mac_file_write":
            let name = ((args.argString("name") ?? "") as NSString).lastPathComponent
            let path = nonEmpty(args.argString("path")) ?? "~/Downloads/"
            let shown = abbreviate(expandPath(path))
            let folder = shown.hasSuffix("/") ? shown : shown + "/"
            if name.isEmpty { return "Save a file to \(shown)" }
            if path.hasSuffix("/") { return "Save \(name) to \(folder)" }
            if (shown as NSString).lastPathComponent == name {
                let parent = (shown as NSString).deletingLastPathComponent
                return "Save \(name) to \(parent.hasSuffix("/") ? parent : parent + "/")"
            }
            return "Save \(name) to \(shown)"
        default:
            return "Run unknown Mac op \(op)"
        }
    }

    /// Ops that only look. The app may run these without asking. Copying a file to the cloud is
    /// not one of them: it would let Claude take any file (~/.ssh too) without a word.
    static func isReadOnly(op: String, args: JSONValue) -> Bool {
        switch op {
        case "mac_screenshot", "mac_apps": return true
        case "mac_clipboard": return args.argString("text") == nil
        default: return false
        }
    }

    // MARK: - Shell and AppleScript

    private func shell(_ args: JSONValue) async throws -> OpReply {
        let command = try Self.required(args, "command", op: "mac_shell")
        let cwd = Self.expandPath(Self.nonEmpty(args.argString("cwd")) ?? "~")
        var isDirectory: ObjCBool = false
        guard FileManager.default.fileExists(atPath: cwd, isDirectory: &isDirectory), isDirectory.boolValue else {
            throw MacError("No such folder: \(Self.abbreviate(cwd))")
        }
        var environment = ProcessInfo.processInfo.environment
        // Apps started from the Dock often have no LANG, and many tools then print non-ASCII text badly.
        if environment["LANG"] == nil { environment["LANG"] = "en_US.UTF-8" }
        // A login shell reads ~/.zprofile, which is where Homebrew puts itself on PATH.
        let out = await ProcessRunner.run("/bin/zsh", ["-l", "-c", command],
                                          stdin: args.argString("stdin").map { Data($0.utf8) },
                                          cwd: cwd, environment: environment,
                                          timeout: Self.timeout(args, default: 60))
        if let message = Self.launchError(out) { throw MacError(message) }
        var data: [String: JSONValue] = [
            "exitCode": .number(Double(out.exitCode)),
            "stdout": .string(out.stdout.clippedText(100_000)),
            "stderr": .string(out.stderr.clippedText(100_000)),
        ]
        if out.timedOut { data["timedOut"] = true }
        return .success(.object(data))
    }

    private func appleScript(_ args: JSONValue) async throws -> OpReply {
        let script = try Self.required(args, "script", op: "mac_applescript")
        let language = (args.argString("language") ?? "applescript").lowercased()
        guard language == "applescript" || Self.isJavaScript(language) else {
            throw MacError("Unknown language \"\(language)\": use \"applescript\" or \"javascript\".")
        }
        let timeout = Self.timeout(args, default: 60)
        // With no script file, osascript reads the script from stdin, so it never has to be quoted.
        let out = await ProcessRunner.run("/usr/bin/osascript", Self.isJavaScript(language) ? ["-l", "JavaScript"] : [],
                                          stdin: Data(script.utf8), timeout: timeout)
        if let message = Self.launchError(out) { throw MacError(message) }
        if out.timedOut { throw MacError("The script ran longer than \(Int(timeout)) s and was stopped.") }
        guard out.exitCode == 0 else {
            let error = out.stderrText.trimmingCharacters(in: .whitespacesAndNewlines)
            throw MacError(Self.explainAppleScriptError(error, script: script)
                ?? (error.isEmpty ? "osascript exited with code \(out.exitCode)." : error))
        }
        let result = out.stdout.clippedText(100_000).trimmingCharacters(in: .whitespacesAndNewlines)
        return .success(["result": .string(result)])
    }

    private static func isJavaScript(_ language: String?) -> Bool {
        ["javascript", "js", "jxa"].contains((language ?? "").lowercased())
    }

    /// Turns the macOS privacy errors into steps the user can follow.
    private static func explainAppleScriptError(_ error: String, script: String) -> String? {
        if error.contains("-1743") || error.localizedCaseInsensitiveContains("Not authorized to send Apple events") {
            let app = firstCapture(#"Apple events to (.+?)\.? \(-1743\)"#, in: error)
                ?? firstCapture(#"application\s+"([^"]+)""#, in: script)
                ?? firstCapture(#"Application\(\s*["']([^"']+)["']"#, in: script)
                ?? "that app"
            return "macOS blocked Lizard Studio from controlling \(app): allow it in System Settings → Privacy & Security → Automation."
        }
        if error.contains("-25211") || error.localizedCaseInsensitiveContains("not allowed assistive access") {
            return "macOS blocked Lizard Studio from controlling other apps' windows and menus: allow it in System Settings → Privacy & Security → Accessibility."
        }
        return nil
    }

    // MARK: - Screenshots

    private struct DisplayInfo: Sendable {
        let number: Int            // 1-based in NSScreen order; 1 is the display with the menu bar
        let id: CGDirectDisplayID
        let frame: CGRect          // global points, top-left origin
        let scale: Double
    }

    private struct WindowInfo: Sendable {
        let id: CGWindowID
        let pid: pid_t
        let owner: String
        let title: String
        let bounds: CGRect         // global points, top-left origin
    }

    private struct EncodedImage {
        let data: Data
        let width: Int
        let height: Int
    }

    private func screenshot(_ args: JSONValue) async throws -> OpReply {
        try await Self.requireScreenRecording()
        let displays = await Self.displays()
        let file = FileManager.default.temporaryDirectory
            .appendingPathComponent("lizard-shot-\(UUID().uuidString).png")
        defer { try? FileManager.default.removeItem(at: file) }

        let area: CGRect
        let displayNumber: Int?
        let isWindow: Bool
        let label: String
        if let app = Self.nonEmpty(args.argString("app")) {
            guard let window = await Self.frontWindow(of: app) else { throw MacError("No visible window of \(app).") }
            // -o leaves out the shadow, so the image covers exactly the window's bounds.
            try await Self.capture(["-x", "-o", "-l", String(window.id), "-t", "png", file.path], into: file)
            area = window.bounds
            displayNumber = Self.displayNumber(containing: window.bounds, in: displays)
            isWindow = true
            label = window.title.isEmpty ? "\(window.owner) window"
                : "\(window.owner) window \"\(Self.clip(window.title, 60))\""
        } else {
            let number = args.argInt("display") ?? 1
            guard let display = displays.first(where: { $0.number == number }) else {
                throw MacError(Self.noDisplay(number, count: displays.count))
            }
            // screencapture -D counts displays in CGGetActiveDisplayList order, which can differ from NSScreen's.
            guard let index = Self.activeDisplayIDs().firstIndex(of: display.id) else {
                throw MacError("Display \(number) is not active (asleep or mirrored).")
            }
            try await Self.capture(["-x", "-D", String(index + 1), "-t", "png", file.path], into: file)
            area = display.frame
            displayNumber = number
            isWindow = false
            label = "Display \(number)"
        }

        guard let png = try? Data(contentsOf: file),
              let image = Self.jpeg(fromPNG: png, maxLongEdge: 1568, maxWidth: Int(area.width.rounded())) else {
            throw MacError("Couldn't read the screenshot file.")
        }
        remember(ShotMapping(area: area, imageWidth: image.width, imageHeight: image.height),
                 display: isWindow ? nil : displayNumber)

        let points = "\(Int(area.width.rounded()))×\(Int(area.height.rounded())) pt"
        let pixels = "\(image.width)×\(image.height) px"
        var note: String
        if isWindow {
            note = "\(label), \(points) at \(Int(area.minX.rounded())), \(Int(area.minY.rounded())) on screen,"
                + " shown at \(pixels). Pass image coordinates to click/drag/scroll;"
                + " they map onto the window where it was when captured."
        } else {
            note = "\(label), \(points) shown at \(pixels). Pass image coordinates to click/drag/scroll."
            if displays.count > 1 {
                note += " This Mac has \(displays.count) displays; mac_apps shows how they are arranged."
            }
        }
        return .success([
            "dataUrl": .string("data:image/jpeg;base64," + image.data.base64EncodedString()),
            "width": .number(Double(image.width)),
            "height": .number(Double(image.height)),
            "display": displayNumber.map { JSONValue($0) } ?? .null,
            "note": .string(note),
        ])
    }

    private static func requireScreenRecording() async throws {
        if CGPreflightScreenCaptureAccess() { return }
        // Shows the system prompt the first time and adds Lizard Studio to the list in System Settings.
        await MainActor.run { _ = CGRequestScreenCaptureAccess() }
        throw MacError(screenRecordingMessage)
    }

    private static func capture(_ arguments: [String], into file: URL) async throws {
        let out = await ProcessRunner.run("/usr/sbin/screencapture", arguments, timeout: 30)
        if let message = launchError(out) { throw MacError(message) }
        let attributes = try? FileManager.default.attributesOfItem(atPath: file.path)
        let size = (attributes?[.size] as? NSNumber)?.intValue ?? 0
        guard out.exitCode == 0, size > 0 else {
            let detail = out.stderrText.trimmingCharacters(in: .whitespacesAndNewlines)
            throw MacError(detail.isEmpty ? "screencapture failed with exit code \(out.exitCode)."
                                          : "screencapture failed: \(detail)")
        }
    }

    /// Scales the image so its longer edge is at most `maxLongEdge` and its width at most `maxWidth`
    /// (the captured width in points, so on Retina one image pixel is about one point), then encodes JPEG.
    private static func jpeg(fromPNG png: Data, maxLongEdge: Int, maxWidth: Int) -> EncodedImage? {
        guard let source = NSBitmapImageRep(data: png)?.cgImage, source.width > 0, source.height > 0 else { return nil }
        let sourceWidth = Double(source.width), sourceHeight = Double(source.height)
        var scale = min(1, Double(maxLongEdge) / max(sourceWidth, sourceHeight))
        if maxWidth > 0 { scale = min(scale, Double(maxWidth) / sourceWidth) }
        let width = max(1, Int((sourceWidth * scale).rounded()))
        let height = max(1, Int((sourceHeight * scale).rounded()))
        let space = CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB()
        guard let context = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
                                      space: space, bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else { return nil }
        let rect = CGRect(x: 0, y: 0, width: width, height: height)
        // JPEG has no alpha: paint white under the transparent corners of window shots.
        context.setFillColor(gray: 1, alpha: 1)
        context.fill(rect)
        context.interpolationQuality = .high
        context.draw(source, in: rect)
        guard let scaled = context.makeImage(),
              let data = NSBitmapImageRep(cgImage: scaled).representation(using: .jpeg, properties: [.compressionFactor: 0.8])
        else { return nil }
        return EncodedImage(data: data, width: width, height: height)
    }

    @MainActor private static func displays() -> [DisplayInfo] {
        let screens = NSScreen.screens
        guard let primary = screens.first else { return [] }
        // Cocoa puts the origin at the bottom-left of the primary display with y going up; CGEvent
        // puts it at the top-left with y going down.
        let top = primary.frame.maxY
        return screens.enumerated().map { index, screen in
            let id = (screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value ?? 0
            let frame = screen.frame
            return DisplayInfo(number: index + 1, id: id,
                               frame: CGRect(x: frame.minX, y: top - frame.maxY, width: frame.width, height: frame.height),
                               scale: Double(screen.backingScaleFactor))
        }
    }

    private static func activeDisplayIDs() -> [CGDirectDisplayID] {
        var count: UInt32 = 0
        guard CGGetActiveDisplayList(0, nil, &count) == .success, count > 0 else { return [] }
        let capacity = count
        var ids = [CGDirectDisplayID](repeating: 0, count: Int(capacity))
        guard CGGetActiveDisplayList(capacity, &ids, &count) == .success else { return [] }
        return Array(ids.prefix(Int(count)))
    }

    /// The display that holds most of `rect`.
    private static func displayNumber(containing rect: CGRect, in displays: [DisplayInfo]) -> Int? {
        var best: (number: Int, area: CGFloat)?
        for display in displays {
            let overlap = rect.intersection(display.frame)
            guard !overlap.isNull else { continue }
            let area = overlap.width * overlap.height
            if area > (best?.area ?? 0) { best = (display.number, area) }
        }
        return best?.number
    }

    private static func noDisplay(_ number: Int, count: Int) -> String {
        "There is no display \(number); this Mac has \(count == 1 ? "1 display" : "\(count) displays"). mac_apps lists them."
    }

    /// On-screen normal windows (layer 0), front to back.
    private static func visibleWindows() -> [WindowInfo] {
        guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
                as? [[String: Any]] else { return [] }
        return list.compactMap { info -> WindowInfo? in
            guard (info[kCGWindowLayer as String] as? Int) == 0,
                  let number = info[kCGWindowNumber as String] as? Int,
                  let boundsDictionary = info[kCGWindowBounds as String] as? NSDictionary,
                  let bounds = CGRect(dictionaryRepresentation: boundsDictionary as CFDictionary),
                  bounds.width > 0, bounds.height > 0 else { return nil }
            if let alpha = info[kCGWindowAlpha as String] as? Double, alpha <= 0 { return nil }
            return WindowInfo(id: CGWindowID(truncatingIfNeeded: number),
                              pid: pid_t(truncatingIfNeeded: (info[kCGWindowOwnerPID as String] as? Int) ?? 0),
                              owner: info[kCGWindowOwnerName as String] as? String ?? "",
                              title: info[kCGWindowName as String] as? String ?? "",
                              bounds: bounds)
        }
    }

    /// The frontmost visible window of an app, matched by window owner name, app name, bundle name or
    /// bundle ID (all case-insensitive), then by a part of the owner name ("Chrome" for "Google Chrome").
    private static func frontWindow(of app: String) async -> WindowInfo? {
        var query = app.trimmingCharacters(in: .whitespaces).lowercased()
        if query.hasSuffix(".app") { query = String(query.dropLast(4)) }
        let pids = await matchingPIDs(for: query)
        // Skip tiny helper windows some apps keep on screen.
        let windows = visibleWindows().filter { $0.bounds.width >= 40 && $0.bounds.height >= 40 }
        if let window = windows.first(where: { $0.owner.lowercased() == query || pids.contains($0.pid) }) {
            return window
        }
        guard query.count >= 3 else { return nil }
        return windows.first { $0.owner.lowercased().contains(query) }
    }

    @MainActor private static func matchingPIDs(for query: String) -> Set<pid_t> {
        var pids = Set<pid_t>()
        for app in NSWorkspace.shared.runningApplications {
            let names = [app.localizedName, app.bundleIdentifier, app.bundleURL?.deletingPathExtension().lastPathComponent]
            if names.contains(where: { $0?.lowercased() == query }) {
                pids.insert(app.processIdentifier)
            } else if let url = app.bundleURL,
                      let bundleName = Bundle(url: url)?.object(forInfoDictionaryKey: "CFBundleName") as? String,
                      bundleName.lowercased() == query {
                pids.insert(app.processIdentifier)
            }
        }
        return pids
    }

    // MARK: - Mouse

    /// Maps image pixels of the last screenshot (or of `display`'s last full-display screenshot, or that
    /// display's own bounds at 1:1 when it has none) to global screen points.
    private func screenPoint(x: Double, y: Double, display: Int?) async throws -> CGPoint {
        var mapping = savedShot(display: display)
        if mapping == nil {
            let displays = await Self.displays()
            // No screenshot yet: the coordinates are points on that display (the main one by default).
            guard let target = displays.first(where: { $0.number == (display ?? 1) }) else {
                throw MacError(Self.noDisplay(display ?? 1, count: displays.count))
            }
            mapping = ShotMapping(area: target.frame, imageWidth: Int(target.frame.width.rounded()),
                                  imageHeight: Int(target.frame.height.rounded()))
        }
        guard let shot = mapping, shot.imageWidth > 0, shot.imageHeight > 0 else { throw MacError("No display found.") }
        let width = Double(shot.imageWidth), height = Double(shot.imageHeight)
        guard x >= 0, y >= 0, x <= width, y <= height else {
            throw MacError("\(Self.fmt(x)), \(Self.fmt(y)) is outside the screenshot (\(shot.imageWidth)×\(shot.imageHeight) px)."
                + " Take a new screenshot, or pass display.")
        }
        let area = shot.area
        let pointX = Double(area.minX) + x * Double(area.width) / width
        let pointY = Double(area.minY) + y * Double(area.height) / height
        // The right and bottom edges belong to the next display, so stay one point inside.
        return CGPoint(x: min(pointX, Double(area.maxX) - 1), y: min(pointY, Double(area.maxY) - 1))
    }

    private func click(_ args: JSONValue) async throws -> OpReply {
        guard let x = args.argNumber("x"), let y = args.argNumber("y") else { throw MacError("mac_click needs x and y.") }
        let (downType, upType, button) = try Self.mouseButton(args.argString("button") ?? "left")
        let point = try await screenPoint(x: x, y: y, display: args.argInt("display"))
        try await Self.requireAccessibility()

        let source = CGEventSource(stateID: .hidSystemState)
        Self.postMouse(.mouseMoved, at: point, button: .left, source: source)
        await Self.pause(40)
        let clicks = args.argFlag("double") ? 2 : 1
        // The click state (1, then 2) is what makes the second press count as a double-click.
        for clickState in 1...clicks {
            Self.postMouse(downType, at: point, button: button, clickState: clickState, source: source)
            await Self.pause(25)
            Self.postMouse(upType, at: point, button: button, clickState: clickState, source: source)
            if clickState < clicks { await Self.pause(60) }
        }
        return .success(["clicked": true, "x": .number(Self.round1(point.x)), "y": .number(Self.round1(point.y))])
    }

    private func drag(_ args: JSONValue) async throws -> OpReply {
        guard let fromX = args.argNumber("fromX"), let fromY = args.argNumber("fromY"),
              let toX = args.argNumber("toX"), let toY = args.argNumber("toY") else {
            throw MacError("mac_drag needs fromX, fromY, toX and toY.")
        }
        let display = args.argInt("display")
        let start = try await screenPoint(x: fromX, y: fromY, display: display)
        let end = try await screenPoint(x: toX, y: toY, display: display)
        try await Self.requireAccessibility()

        let source = CGEventSource(stateID: .hidSystemState)
        Self.postMouse(.mouseMoved, at: start, button: .left, source: source)
        await Self.pause(50)
        Self.postMouse(.leftMouseDown, at: start, button: .left, clickState: 1, source: source)
        // Hold a moment first: some apps only start a drag once the button has been down for a bit.
        await Self.pause(100)
        let steps = 20
        for step in 1...steps {
            let t = CGFloat(step) / CGFloat(steps)
            let point = CGPoint(x: start.x + (end.x - start.x) * t, y: start.y + (end.y - start.y) * t)
            Self.postMouse(.leftMouseDragged, at: point, button: .left, clickState: 1, source: source)
            await Self.pause(15)
        }
        await Self.pause(50)
        Self.postMouse(.leftMouseUp, at: end, button: .left, clickState: 1, source: source)
        return .success(["dragged": true])
    }

    private func scroll(_ args: JSONValue) async throws -> OpReply {
        let dy = Self.clampLines(args.argNumber("dy") ?? 0)
        let dx = Self.clampLines(args.argNumber("dx") ?? 0)
        guard dx != 0 || dy != 0 else {
            throw MacError("mac_scroll needs dy (lines, positive scrolls down) or dx (lines, positive scrolls right).")
        }
        let x = args.argNumber("x"), y = args.argNumber("y")
        guard (x == nil) == (y == nil) else { throw MacError("mac_scroll needs both x and y, or neither.") }
        var point: CGPoint?
        if let x, let y { point = try await screenPoint(x: x, y: y, display: args.argInt("display")) }
        try await Self.requireAccessibility()

        let source = CGEventSource(stateID: .hidSystemState)
        if let point {
            // Scroll events go to the window under the pointer.
            Self.postMouse(.mouseMoved, at: point, button: .left, source: source)
            await Self.pause(50)
        }
        // Small steps rather than one jump: some apps cap or drop large deltas.
        var restY = dy, restX = dx
        while restY != 0 || restX != 0 {
            let stepY = max(-5, min(5, restY)), stepX = max(-5, min(5, restX))
            CGEvent(scrollWheelEvent2Source: source, units: .line, wheelCount: 2,
                    wheel1: Int32(-stepY), wheel2: Int32(-stepX), wheel3: 0)?.post(tap: .cghidEventTap)
            restY -= stepY
            restX -= stepX
            await Self.pause(15)
        }
        return .success(["scrolled": true])
    }

    private static func mouseButton(_ name: String) throws -> (down: CGEventType, up: CGEventType, button: CGMouseButton) {
        switch name.lowercased() {
        case "left": return (.leftMouseDown, .leftMouseUp, .left)
        case "right": return (.rightMouseDown, .rightMouseUp, .right)
        case "middle", "center": return (.otherMouseDown, .otherMouseUp, .center)
        default: throw MacError("Unknown button \"\(name)\": use left or right.")
        }
    }

    private static func postMouse(_ type: CGEventType, at point: CGPoint, button: CGMouseButton,
                                  clickState: Int? = nil, source: CGEventSource?) {
        guard let event = CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: point,
                                  mouseButton: button) else { return }
        if let clickState { event.setIntegerValueField(.mouseEventClickState, value: Int64(clickState)) }
        event.post(tap: .cghidEventTap)
    }

    private static func clampLines(_ value: Double) -> Int {
        Int(max(-50, min(50, value.rounded())))
    }

    // MARK: - Keyboard

    private enum TypingPiece {
        case returnKey
        case text([UniChar])
    }

    private func typeText(_ args: JSONValue) async throws -> OpReply {
        guard let text = args.argString("text") else { throw MacError("mac_type needs `text`.") }
        if text.isEmpty { return .success(["typed": 0]) }
        try await Self.requireAccessibility()

        let source = CGEventSource(stateID: .hidSystemState)
        for piece in Self.typingPieces(text) {
            switch piece {
            case .returnKey: await Self.postKey(KeyCodes.returnKey, flags: [], source: source)
            case .text(let units): Self.postUnicode(units, source: source)
            }
            // Apps drop characters when events arrive faster than they handle them.
            await Self.pause(12)
        }
        return .success(["typed": .number(Double(text.count))])
    }

    /// Splits text into runs of at most 16 UTF-16 units (the event carries up to 20) without cutting a
    /// character in half; each line break becomes a Return key press.
    private static func typingPieces(_ text: String) -> [TypingPiece] {
        var pieces: [TypingPiece] = []
        var buffer: [UniChar] = []
        func flush() {
            if !buffer.isEmpty { pieces.append(.text(buffer)) }
            buffer.removeAll()
        }
        func append(_ units: [UniChar]) {
            if buffer.count + units.count > 16 { flush() }
            buffer.append(contentsOf: units)
        }
        for character in text {
            if character == "\n" || character == "\r" || character == "\r\n" {
                flush()
                pieces.append(.returnKey)
                continue
            }
            let units = Array(String(character).utf16)
            if units.count <= 16 {
                append(units)
            } else {
                // A very long character (some emoji sequences): send it scalar by scalar.
                for scalar in character.unicodeScalars { append(Array(String(scalar).utf16)) }
            }
        }
        flush()
        return pieces
    }

    private static func postUnicode(_ units: [UniChar], source: CGEventSource?) {
        for keyDown in [true, false] {
            guard let event = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: keyDown) else { continue }
            // No modifiers, or a held Shift or Cmd would turn the text into shortcuts.
            event.flags = []
            units.withUnsafeBufferPointer { buffer in
                event.keyboardSetUnicodeString(stringLength: buffer.count, unicodeString: buffer.baseAddress)
            }
            event.post(tap: .cghidEventTap)
        }
    }

    private func pressKey(_ args: JSONValue) async throws -> OpReply {
        guard let key = args.argString("key"), !key.isEmpty else { throw MacError("mac_key needs `key`, e.g. \"cmd+c\".") }
        guard let press = KeyCodes.parse(key) else {
            throw MacError("Unknown key \"\(key)\". Examples: Return, Tab, Escape, Space, Delete, ForwardDelete, Up, "
                + "PageDown, Home, F5, a, 7, /, cmd+c, cmd+shift+t, ctrl+a, option+Left, cmd+Space.")
        }
        try await Self.requireAccessibility()
        await Self.postKey(press.code, flags: press.flags, source: CGEventSource(stateID: .hidSystemState))
        return .success(["pressed": .string(key)])
    }

    /// Modifiers are sent as flags on both the down and the up event, not as separate key presses.
    private static func postKey(_ code: CGKeyCode, flags: CGEventFlags, source: CGEventSource?) async {
        guard let down = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: true),
              let up = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: false) else { return }
        down.flags = flags
        up.flags = flags
        down.post(tap: .cghidEventTap)
        await pause(20)
        up.post(tap: .cghidEventTap)
    }

    private static func requireAccessibility() async throws {
        if AXIsProcessTrusted() { return }
        await MainActor.run {
            // The literal is the value of kAXTrustedCheckOptionPrompt. Using it avoids reading that
            // global var, which newer compilers flag as not concurrency-safe.
            _ = AXIsProcessTrustedWithOptions(["AXTrustedCheckOptionPrompt": true] as CFDictionary)
        }
        throw MacError(accessibilityMessage)
    }

    // MARK: - Apps, open, clipboard

    private func openTarget(_ args: JSONValue) async throws -> OpReply {
        let target = try Self.required(args, "target", op: "mac_open")
        let app = Self.nonEmpty(args.argString("app"))
        var arguments: [String] = app.map { ["-a", $0] } ?? []
        if Self.looksLikeURL(target) {
            arguments.append(target)
        } else {
            let path = Self.expandPath(target)
            if FileManager.default.fileExists(atPath: path) {
                arguments.append(path)
            } else if app != nil {
                arguments.append(target)
            } else {
                // Not a URL and not a file: take it as an app name ("Safari", "Visual Studio Code").
                arguments = ["-a", target.trimmingCharacters(in: .whitespacesAndNewlines)]
            }
        }
        let out = await ProcessRunner.run("/usr/bin/open", arguments, timeout: 30)
        if let message = Self.launchError(out) { throw MacError(message) }
        guard out.exitCode == 0, !out.timedOut else {
            let detail = out.stderrText.trimmingCharacters(in: .whitespacesAndNewlines)
            throw MacError(detail.isEmpty ? "open failed with exit code \(out.exitCode)." : detail)
        }
        return .success(["opened": .string(target)])
    }

    /// "https://…", "file://…", and scheme-only links such as "mailto:a@b.c" or
    /// "x-apple.systempreferences:com.apple.preference.security".
    private static func looksLikeURL(_ text: String) -> Bool {
        if text.contains("://") { return true }
        guard let colon = text.firstIndex(of: ":"), colon != text.startIndex else { return false }
        let scheme = text[..<colon]
        guard scheme.count >= 2, let first = scheme.first, first.isASCII, first.isLetter else { return false }
        return scheme.allSatisfy { $0.isASCII && ($0.isLetter || $0.isNumber || "+.-".contains($0)) }
    }

    private func appsAndWindows() async -> OpReply {
        let displays = await Self.displays()
        let apps = await Self.regularApps()
        let windows = Self.visibleWindows().prefix(300).map { window -> JSONValue in
            .object([
                "windowId": .number(Double(window.id)),
                "app": .string(window.owner),
                "title": .string(window.title),
                "x": .number(Double(window.bounds.minX)),
                "y": .number(Double(window.bounds.minY)),
                "width": .number(Double(window.bounds.width)),
                "height": .number(Double(window.bounds.height)),
                "display": Self.displayNumber(containing: window.bounds, in: displays).map { JSONValue($0) } ?? .null,
            ])
        }
        let displayList = displays.map { display -> JSONValue in
            .object([
                "display": .number(Double(display.number)),
                "x": .number(Double(display.frame.minX)),
                "y": .number(Double(display.frame.minY)),
                "width": .number(Double(display.frame.width)),
                "height": .number(Double(display.frame.height)),
                "scale": .number(display.scale),
                "main": .bool(display.number == 1),
            ])
        }
        return .success(["displays": .array(displayList), "apps": .array(apps), "windows": .array(windows)])
    }

    @MainActor private static func regularApps() -> [JSONValue] {
        NSWorkspace.shared.runningApplications
            .filter { $0.activationPolicy == .regular }
            .map { app -> JSONValue in
                .object([
                    "name": .string(app.localizedName ?? app.bundleIdentifier ?? "pid \(app.processIdentifier)"),
                    "bundleId": JSONValue(app.bundleIdentifier),
                    "pid": .number(Double(app.processIdentifier)),
                    "active": .bool(app.isActive),
                    "hidden": .bool(app.isHidden),
                ])
            }
    }

    private func clipboard(_ args: JSONValue) async throws -> OpReply {
        if let text = args.argString("text") {
            let written = await MainActor.run { () -> Bool in
                let board = NSPasteboard.general
                board.clearContents()
                return board.setString(text, forType: .string)
            }
            guard written else { throw MacError("Couldn't write to the clipboard.") }
            return .success(["written": .number(Double(text.count))])
        }
        let text = await MainActor.run { NSPasteboard.general.string(forType: .string) ?? "" }
        return .success(["text": .string(Data(text.utf8).clippedText(200_000))])
    }

    // MARK: - Files

    /// Upper bound for one read, so a bad `length` can't load a huge file into memory.
    private static let maxReadChunk = 64 << 20

    private func fileRead(_ args: JSONValue) throws -> OpReply {
        let given = try Self.required(args, "path", op: "mac_file_read")
        let path = Self.expandPath(given)
        func failure(_ reason: String) -> MacError { MacError("Can't read \(given): \(reason)") }

        var isDirectory: ObjCBool = false
        guard FileManager.default.fileExists(atPath: path, isDirectory: &isDirectory) else { throw failure("no such file") }
        guard !isDirectory.boolValue else { throw failure("it is a folder") }
        let offset = args.argInt("offset") ?? 0
        guard offset >= 0 else { throw failure("offset must be 0 or more") }

        let size: Int
        var data = Data()
        do {
            let attributes = try FileManager.default.attributesOfItem(atPath: path)
            size = (attributes[.size] as? NSNumber)?.intValue ?? 0
            let length = min(max(0, args.argInt("length") ?? (size - offset)), Self.maxReadChunk)
            if offset < size, length > 0 {
                let handle = try FileHandle(forReadingFrom: URL(fileURLWithPath: path))
                defer { try? handle.close() }
                try handle.seek(toOffset: UInt64(offset))
                data = try handle.read(upToCount: length) ?? Data()
            }
        } catch {
            throw failure(Self.reason(error))
        }
        return .success([
            "name": .string((path as NSString).lastPathComponent),
            "size": .number(Double(size)),
            "data": .string(data.base64EncodedString()),
        ])
    }

    private func fileWrite(_ args: JSONValue) throws -> OpReply {
        let name = ((args.argString("name") ?? "") as NSString).lastPathComponent  // never a path
        let given = Self.nonEmpty(args.argString("path")) ?? "~/Downloads/"
        var destination = Self.expandPath(given)
        var isFolder = given.hasSuffix("/")
        if !isFolder {
            var isDirectory: ObjCBool = false
            isFolder = FileManager.default.fileExists(atPath: destination, isDirectory: &isDirectory) && isDirectory.boolValue
        }
        if isFolder {
            guard !name.isEmpty, name != ".", name != "..", name != "/" else {
                throw MacError("mac_file_write needs a file `name` when `path` is a folder.")
            }
            destination = (destination as NSString).appendingPathComponent(name)
        }
        let shown = Self.abbreviate(destination)
        func failure(_ reason: String) -> MacError { MacError("Can't write \(shown): \(reason)") }

        guard let chunk = Data(base64Encoded: args.argString("data") ?? "", options: .ignoreUnknownCharacters) else {
            throw failure("`data` is not valid base64")
        }
        let offset = args.argInt("offset") ?? 0
        guard offset >= 0 else { throw failure("offset must be 0 or more") }
        let url = URL(fileURLWithPath: destination)
        if offset > 0, !FileManager.default.fileExists(atPath: destination) {
            throw failure("the start of the upload is missing; send it again from offset 0")
        }
        do {
            if offset == 0 {
                // The first chunk creates the file, replacing any old one.
                try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
                try chunk.write(to: url)
            } else {
                let handle = try FileHandle(forWritingTo: url)
                defer { try? handle.close() }
                try handle.seek(toOffset: UInt64(offset))
                try handle.write(contentsOf: chunk)
            }
        } catch {
            throw failure(Self.reason(error))
        }

        let written = offset + chunk.count
        guard args.argFlag("done") else { return .success(["received": .number(Double(written))]) }
        let attributes = try? FileManager.default.attributesOfItem(atPath: destination)
        let total = (attributes?[.size] as? NSNumber)?.intValue ?? written
        if let expected = args.argInt("size"), expected > 0, expected != total {
            throw failure("got \(total) of \(expected) bytes; some parts are missing")
        }
        return .success(["saved": .string(destination), "bytes": .number(Double(total))])
    }

    // MARK: - Helpers

    private static let screenRecordingMessage = "Lizard Studio needs Screen Recording permission: System Settings → Privacy & Security → Screen & System Audio Recording. Turn it on, then quit and reopen Lizard Studio."
    private static let accessibilityMessage = "Lizard Studio needs Accessibility permission to use the mouse and keyboard: System Settings → Privacy & Security → Accessibility."

    private static func required(_ args: JSONValue, _ key: String, op: String) throws -> String {
        guard let value = nonEmpty(args.argString(key)) else { throw MacError("\(op) needs `\(key)`.") }
        return value
    }

    private static func nonEmpty(_ text: String?) -> String? {
        guard let text, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
        return text
    }

    private static func timeout(_ args: JSONValue, default value: TimeInterval) -> TimeInterval {
        guard let seconds = args.argNumber("timeoutSec"), seconds > 0 else { return value }
        return min(seconds, 600)
    }

    /// ProcessRunner reports a program that never started as exit code -1 with a "Could not start" message.
    private static func launchError(_ out: ProcessRunner.Output) -> String? {
        guard out.exitCode == -1, out.stdout.isEmpty else { return nil }
        let text = out.stderrText
        return text.hasPrefix("Could not start") ? text : nil
    }

    /// Expands ~ and resolves relative paths against the home folder (an app's own working folder is /).
    private static func expandPath(_ path: String) -> String {
        var expanded = (path.trimmingCharacters(in: .whitespacesAndNewlines) as NSString).expandingTildeInPath
        if !expanded.hasPrefix("/") { expanded = (NSHomeDirectory() as NSString).appendingPathComponent(expanded) }
        return (expanded as NSString).standardizingPath
    }

    private static func abbreviate(_ path: String) -> String {
        (path as NSString).abbreviatingWithTildeInPath
    }

    /// One line, at most `limit` characters.
    private static func clip(_ text: String, _ limit: Int) -> String {
        let oneLine = text.replacingOccurrences(of: "\r\n", with: "\n")
            .components(separatedBy: .newlines)
            .joined(separator: " ⏎ ")
            .trimmingCharacters(in: .whitespaces)
        return oneLine.count > limit ? String(oneLine.prefix(limit)) + "…" : oneLine
    }

    private static func onDisplay(_ args: JSONValue) -> String {
        args.argInt("display").map { " on display \($0)" } ?? ""
    }

    private static func fmt(_ value: Double?) -> String {
        guard let value else { return "?" }
        if value == value.rounded(), abs(value) < 1e9 { return String(Int(value)) }
        return String(format: "%.1f", value)
    }

    private static func round1(_ value: CGFloat) -> Double {
        (Double(value) * 10).rounded() / 10
    }

    private static func pause(_ milliseconds: UInt64) async {
        try? await Task.sleep(nanoseconds: milliseconds * 1_000_000)
    }

    private static func firstCapture(_ pattern: String, in text: String) -> String? {
        guard let regex = try? NSRegularExpression(pattern: pattern),
              let match = regex.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)),
              match.numberOfRanges > 1,
              let range = Range(match.range(at: 1), in: text) else { return nil }
        return String(text[range])
    }

    /// A short reason for a file error, with a hint when macOS privacy settings are the likely cause.
    private static func reason(_ error: Error) -> String {
        let nsError = error as NSError
        let posix: NSError? = nsError.domain == NSPOSIXErrorDomain
            ? nsError : nsError.userInfo[NSUnderlyingErrorKey] as? NSError
        if let posix, posix.domain == NSPOSIXErrorDomain {
            let text = String(cString: strerror(Int32(posix.code)))
            if posix.code == Int(EPERM) {
                return text + " (allow Lizard Studio in System Settings → Privacy & Security → Files and Folders or Full Disk Access)"
            }
            return text
        }
        return nsError.localizedDescription
    }
}

/// An error whose message goes back to the model as is.
private struct MacError: Error {
    let message: String
    init(_ message: String) { self.message = message }
}

/// Lenient readers for op arguments: numbers may arrive as strings, flags as strings or numbers.
private extension JSONValue {
    func argString(_ key: String) -> String? { self[key]?.string }

    func argNumber(_ key: String) -> Double? {
        switch self[key] {
        case .number(let value)?: return value.isFinite ? value : nil
        case .string(let text)?:
            guard let value = Double(text.trimmingCharacters(in: .whitespaces)), value.isFinite else { return nil }
            return value
        default: return nil
        }
    }

    func argInt(_ key: String) -> Int? {
        guard let value = argNumber(key), abs(value) < 1e15 else { return nil }
        return Int(value.rounded())
    }

    func argFlag(_ key: String) -> Bool {
        switch self[key] {
        case .bool(let value)?: return value
        case .number(let value)?: return value != 0
        case .string(let text)?: return ["true", "1", "yes"].contains(text.lowercased())
        default: return false
        }
    }
}
