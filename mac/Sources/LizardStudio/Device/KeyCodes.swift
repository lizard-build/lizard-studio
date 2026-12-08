import CoreGraphics
import Foundation

/// macOS virtual key codes for the US (ANSI) layout: the kVK_* values from Carbon's HIToolbox/Events.h,
/// written out so the app doesn't need Carbon.
enum KeyCodes {
    static let returnKey: CGKeyCode = 0x24
    static let tab: CGKeyCode = 0x30
    static let space: CGKeyCode = 0x31

    /// A key plus the modifier flags to send with it.
    struct Press {
        let code: CGKeyCode
        let flags: CGEventFlags
    }

    /// Parses a chord such as "cmd+shift+t", "Return", "option+Left" or "F5".
    /// Parts are split on "+"; every part but the last must be a modifier. A literal plus key is "+"
    /// on its own, "plus", or a trailing "++" ("cmd++"). Returns nil for anything it doesn't know.
    static func parse(_ chord: String) -> Press? {
        let parts = split(chord)
        guard let last = parts.last else { return nil }
        var flags: CGEventFlags = []
        for part in parts.dropLast() {
            guard let flag = modifiers[part.trimmingCharacters(in: .whitespaces).lowercased()] else { return nil }
            flags.insert(flag)
        }
        guard let base = key(last) else { return nil }
        return Press(code: base.code, flags: flags.union(base.flags))
    }

    /// One key name or character, without modifiers.
    static func key(_ raw: String) -> Press? {
        let trimmed = raw.trimmingCharacters(in: .whitespaces)
        if trimmed.isEmpty {
            return raw.isEmpty ? nil : Press(code: space, flags: [])
        }
        if trimmed.count == 1 {
            if let code = characters[trimmed.lowercased()] { return Press(code: code, flags: []) }
            // Shifted US punctuation ("?" is shift+/).
            if let base = shifted[trimmed], let code = characters[base] { return Press(code: code, flags: .maskShift) }
        }
        // "Page Down", "page_down", "page-down" and "PageDown" all mean the same key.
        let name = trimmed.lowercased()
            .replacingOccurrences(of: " ", with: "")
            .replacingOccurrences(of: "_", with: "")
            .replacingOccurrences(of: "-", with: "")
        return named[name]
    }

    // MARK: Tables

    private static func split(_ chord: String) -> [String] {
        // Keep spaces: " " on its own (or "cmd+ ") means the space bar.
        let text = chord.trimmingCharacters(in: .newlines)
        if text == "+" { return ["+"] }
        if text.hasSuffix("++") {
            return text.dropLast(2).split(separator: "+", omittingEmptySubsequences: false).map(String.init) + ["+"]
        }
        return text.split(separator: "+", omittingEmptySubsequences: false).map(String.init)
    }

    private static let modifiers: [String: CGEventFlags] = [
        "cmd": .maskCommand, "command": .maskCommand, "meta": .maskCommand,
        "shift": .maskShift,
        "option": .maskAlternate, "opt": .maskAlternate, "alt": .maskAlternate,
        "ctrl": .maskControl, "control": .maskControl,
        "fn": .maskSecondaryFn,
    ]

    /// Unshifted characters on the US keyboard.
    private static let characters: [String: CGKeyCode] = [
        "a": 0x00, "s": 0x01, "d": 0x02, "f": 0x03, "h": 0x04, "g": 0x05, "z": 0x06, "x": 0x07,
        "c": 0x08, "v": 0x09, "b": 0x0B, "q": 0x0C, "w": 0x0D, "e": 0x0E, "r": 0x0F, "y": 0x10,
        "t": 0x11, "1": 0x12, "2": 0x13, "3": 0x14, "4": 0x15, "6": 0x16, "5": 0x17, "=": 0x18,
        "9": 0x19, "7": 0x1A, "-": 0x1B, "8": 0x1C, "0": 0x1D, "]": 0x1E, "o": 0x1F, "u": 0x20,
        "[": 0x21, "i": 0x22, "p": 0x23, "l": 0x25, "j": 0x26, "'": 0x27, "k": 0x28, ";": 0x29,
        "\\": 0x2A, ",": 0x2B, "/": 0x2C, "n": 0x2D, "m": 0x2E, ".": 0x2F, "`": 0x32,
    ]

    /// Shifted character → the unshifted character on the same key.
    private static let shifted: [String: String] = [
        "!": "1", "@": "2", "#": "3", "$": "4", "%": "5", "^": "6", "&": "7", "*": "8", "(": "9", ")": "0",
        "_": "-", "+": "=", "{": "[", "}": "]", "|": "\\", ":": ";", "\"": "'", "<": ",", ">": ".",
        "?": "/", "~": "`",
    ]

    /// Named keys. Arrows, Home/End, Page Up/Down, Forward Delete and F-keys carry the same flags the
    /// hardware sends for them (fn, and numeric pad for arrows), so apps treat them like real presses.
    private static let named: [String: Press] = {
        var table: [String: Press] = [:]
        let fn: CGEventFlags = .maskSecondaryFn
        let arrow: CGEventFlags = [.maskSecondaryFn, .maskNumericPad]
        func add(_ names: [String], _ code: CGKeyCode, _ flags: CGEventFlags = []) {
            for name in names { table[name] = Press(code: code, flags: flags) }
        }
        add(["return", "enter"], 0x24)
        add(["tab"], 0x30)
        add(["space", "spacebar"], 0x31)
        add(["delete", "backspace"], 0x33)
        add(["forwarddelete", "fwddelete", "deleteforward"], 0x75, fn)
        add(["escape", "esc"], 0x35)
        add(["up", "arrowup", "uparrow"], 0x7E, arrow)
        add(["down", "arrowdown", "downarrow"], 0x7D, arrow)
        add(["left", "arrowleft", "leftarrow"], 0x7B, arrow)
        add(["right", "arrowright", "rightarrow"], 0x7C, arrow)
        add(["home"], 0x73, fn)
        add(["end"], 0x77, fn)
        add(["pageup", "pgup"], 0x74, fn)
        add(["pagedown", "pgdn", "pgdown"], 0x79, fn)
        // F1 … F20 in order.
        let functionKeys: [CGKeyCode] = [
            0x7A, 0x78, 0x63, 0x76, 0x60, 0x61, 0x62, 0x64, 0x65, 0x6D,
            0x67, 0x6F, 0x69, 0x6B, 0x71, 0x6A, 0x40, 0x4F, 0x50, 0x5A,
        ]
        for (index, code) in functionKeys.enumerated() { add(["f\(index + 1)"], code, fn) }
        // Punctuation by name, for callers that avoid raw symbols.
        add(["minus", "hyphen", "dash"], 0x1B)
        add(["equal", "equals"], 0x18)
        add(["plus"], 0x18, .maskShift)
        add(["leftbracket", "openbracket"], 0x21)
        add(["rightbracket", "closebracket"], 0x1E)
        add(["backslash"], 0x2A)
        add(["semicolon"], 0x29)
        add(["quote", "apostrophe"], 0x27)
        add(["comma"], 0x2B)
        add(["period", "dot"], 0x2F)
        add(["slash"], 0x2C)
        add(["grave", "backtick", "backquote"], 0x32)
        return table
    }()
}
