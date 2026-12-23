// One full-size picture of the meeting window, as JPEG on stdout. Used by
// Claude Wingman's "Look at the screen" (server/screen.js): the frames
// MeetWatch streams are too small to read slides from.
// Usage: meetshot '{"find":true,"patterns":["meet","zoom"]}'  no picture, prints
// JSON: the windows that could be the meeting, and every window on screen, front
// to back. server/obs.js picks the call from those.
// Then: meetshot '{"id":123,"title":"Meet - x"}'  the picture of that window, and
// only while it still has that title (another tab in front = exit 2).
import CoreGraphics
import Foundation
import ImageIO
import ScreenCaptureKit

var patterns = ["meet", "zoom", "teams", "webex", "vdo.ninja"]
var find = false
var id = 0
var title = ""
if CommandLine.arguments.count > 1,
   let d = CommandLine.arguments[1].data(using: .utf8),
   let o = try? JSONSerialization.jsonObject(with: d) as? [String: Any] {
    if let p = o["patterns"] as? [String], !p.isEmpty { patterns = p.map { $0.lowercased() } }
    find = o["find"] as? Bool ?? false
    id = o["id"] as? Int ?? 0
    title = o["title"] as? String ?? ""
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
    // OBS's own projector windows can carry a meeting app's name.
    let candidates = all.filter { !($0.owningApplication?.applicationName ?? "").hasPrefix("OBS") && score($0) >= 2 }
        .map { ["id": Int($0.windowID), "title": $0.title ?? "", "app": $0.owningApplication?.applicationName ?? "",
                "score": score($0), "area": $0.frame.width * $0.frame.height] as [String: Any] }
    let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
    let windows = list.filter { $0[kCGWindowLayer as String] as? Int == 0 }.compactMap { w -> [String: Any]? in
        guard let b = w[kCGWindowBounds as String] as? NSDictionary, let r = CGRect(dictionaryRepresentation: b) else { return nil }
        return ["app": w[kCGWindowOwnerName as String] as? String ?? "", "title": w[kCGWindowName as String] as? String ?? "",
                "x": r.minX, "y": r.minY, "w": r.width, "h": r.height]
    }
    let out: [String: Any] = ["windows": windows, "candidates": candidates, "byId": true]
    guard let d = try? JSONSerialization.data(withJSONObject: out) else { fail(1, "JSON failed") }
    FileHandle.standardOutput.write(d)
    exit(0)
}

_ = CGMainDisplayID() // connects to the window server; ScreenCaptureKit asserts without it
Task {
    do {
        let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
        if find { printWindows(content.windows) }
        guard id != 0, !title.isEmpty,
              let win = content.windows.first(where: { Int($0.windowID) == id && $0.title == title })
        else { fail(2, "that window is gone") }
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
