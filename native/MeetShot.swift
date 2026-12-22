// One full-size picture of the meeting window, as JPEG on stdout. Used by
// Claude Wingman's "Look at the screen" (server/screen.js): the frames
// MeetWatch streams are too small to read slides from.
// Usage: meetshot '{"patterns":["meet","zoom"]}'   exit 2 = no meeting window
// With "find":true it takes no picture and prints JSON for server/obs.js: which
// window is the meeting, and every window on screen, front to back.
import CoreGraphics
import Foundation
import ImageIO
import ScreenCaptureKit

var patterns = ["meet", "zoom", "teams", "webex"]
var find = false
if CommandLine.arguments.count > 1,
   let d = CommandLine.arguments[1].data(using: .utf8),
   let o = try? JSONSerialization.jsonObject(with: d) as? [String: Any],
   let p = o["patterns"] as? [String], !p.isEmpty {
    patterns = p.map { $0.lowercased() }
    find = o["find"] as? Bool ?? false
}

func fail(_ code: Int32, _ why: String) -> Never {
    fputs(why + "\n", stderr)
    exit(code)
}

// Same choice as MeetWatch.windowScore: keep the two in step.
let meetingApps = ["zoom.us", "microsoft teams", "webex", "cisco webex"]
func score(_ w: SCWindow) -> Int {
    guard let title = w.title?.lowercased(), !title.isEmpty,
          w.frame.width >= 320, w.frame.height >= 240 else { return 0 }
    let app = (w.owningApplication?.applicationName ?? "").lowercased()
    var s = 0
    if meetingApps.contains(where: { app.contains($0) }) { s += 4 }
    for p in patterns where title.range(of: "\\b" + NSRegularExpression.escapedPattern(for: p) + "\\b",
                                        options: .regularExpression) != nil { s += 2; break }
    return s
}

func printWindows(_ all: [SCWindow]) -> Never {
    // OBS's own projector windows can carry a meeting app's name. Between two
    // meeting windows, the one making sound (Chrome's 🔊) is the call.
    let found = all.filter { !($0.owningApplication?.applicationName ?? "").hasPrefix("OBS") }
        .map { ($0, score($0), ($0.title ?? "").contains("🔊") ? 1 : 0) }.filter { $0.1 >= 2 }
    let win = found.max(by: {
        ($0.1, $0.2, $0.0.frame.width * $0.0.frame.height) < ($1.1, $1.2, $1.0.frame.width * $1.0.frame.height)
    })?.0
    let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
    let windows = list.filter { $0[kCGWindowLayer as String] as? Int == 0 }.compactMap { w -> [String: Any]? in
        guard let b = w[kCGWindowBounds as String] as? NSDictionary, let r = CGRect(dictionaryRepresentation: b) else { return nil }
        return ["app": w[kCGWindowOwnerName as String] as? String ?? "", "title": w[kCGWindowName as String] as? String ?? "",
                "x": r.minX, "y": r.minY, "w": r.width, "h": r.height]
    }
    var out: [String: Any] = ["windows": windows, "meeting": NSNull()]
    if let win { out["meeting"] = ["id": Int(win.windowID), "title": win.title ?? "", "app": win.owningApplication?.applicationName ?? ""] }
    guard let d = try? JSONSerialization.data(withJSONObject: out) else { fail(1, "JSON failed") }
    FileHandle.standardOutput.write(d)
    exit(0)
}

_ = CGMainDisplayID() // connects to the window server; ScreenCaptureKit asserts without it
Task {
    do {
        let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
        if find { printWindows(content.windows) }
        let found = content.windows.map { ($0, score($0)) }.filter { $0.1 >= 2 }
        guard let win = found.max(by: {
            ($0.1, $0.0.frame.width * $0.0.frame.height) < ($1.1, $1.0.frame.width * $1.0.frame.height)
        })?.0 else { fail(2, "no meeting window") }
        let cfg = SCStreamConfiguration()
        let scale = min(2.0, 2000.0 / max(win.frame.width, win.frame.height))
        cfg.width = Int(win.frame.width * scale)
        cfg.height = Int(win.frame.height * scale)
        cfg.showsCursor = true
        let img = try await SCScreenshotManager.captureImage(
            contentFilter: SCContentFilter(desktopIndependentWindow: win), configuration: cfg)
        let out = NSMutableData()
        guard let dst = CGImageDestinationCreateWithData(out, "public.jpeg" as CFString, 1, nil) else { fail(1, "no JPEG writer") }
        CGImageDestinationAddImage(dst, img, [kCGImageDestinationLossyCompressionQuality: 0.8] as CFDictionary)
        guard CGImageDestinationFinalize(dst) else { fail(1, "JPEG failed") }
        FileHandle.standardOutput.write(out as Data)
        exit(0)
    } catch {
        fail(1, error.localizedDescription)
    }
}
RunLoop.main.run()
