// Sends finished meetings to scribe on a Mac over the local network, so they
// sit next to the Mac's own recordings (server/import.js). No Mac in reach:
// the meeting waits on the phone and goes the next time the app is opened.
import Foundation
import Observation

@MainActor
@Observable
final class MacSync {
    static let defaultHost = "clawds-Mac-mini.local:3123"

    var host: String = UserDefaults.standard.string(forKey: "macHost") ?? MacSync.defaultHost {
        didSet { UserDefaults.standard.set(host, forKey: "macHost") }
    }
    var sent: Set<String> = []     // meeting ids the Mac has, as they are now
    var status = ""                // one line for the settings sheet
    private var running = false
    private var again = false

    private var base: URL? {
        let h = host.trimmingCharacters(in: .whitespacesAndNewlines)
        if h.isEmpty { return nil }
        return URL(string: h.contains("://") ? h : "http://" + h)
    }

    // What the Mac was last sent: a line for the text files, a line for audio.
    private func marker(_ library: Library, _ id: String) -> URL { library.dir(id).appendingPathComponent(".sent") }

    private func signature(_ library: Library, _ id: String) -> String {
        ["meta.json", "transcript.json", "notes.md", "summary.md"].map { name in
            let a = try? FileManager.default.attributesOfItem(atPath: library.dir(id).appendingPathComponent(name).path)
            let size = (a?[.size] as? NSNumber)?.intValue ?? -1
            let time = (a?[.modificationDate] as? Date)?.timeIntervalSince1970 ?? 0
            return "\(size)@\(Int(time * 1000))"
        }.joined(separator: ",") + "|" + host
    }

    func refresh(_ library: Library) {
        sent = Set(library.meetings.map(\.id).filter { id in
            let m = (try? String(contentsOf: marker(library, id), encoding: .utf8)) ?? ""
            return m == signature(library, id) + "\naudio"
        })
    }

    // Send everything the Mac doesn't have yet. `skip` = the meeting being recorded.
    func run(_ library: Library, skip: String?) async {
        if running { again = true; return }
        running = true
        defer { running = false }
        repeat {
            again = false
            refresh(library)
            guard let base else { status = "No Mac address set."; return }
            let todo = library.meetings.filter { $0.id != skip && !sent.contains($0.id) }
            if todo.isEmpty { if status.isEmpty || status.hasPrefix("Sending") { status = "Everything is on the Mac." }; continue }
            for m in todo.reversed() {
                status = "Sending \(m.title)…"
                do {
                    try await send(m.id, library: library, base: base)
                    sent.insert(m.id)
                    status = "Everything is on the Mac."
                } catch {
                    status = "Mac not reached: \(error.localizedDescription) Will try again."
                    return
                }
            }
        } while again
    }

    private func send(_ id: String, library: Library, base: URL) async throws {
        let dir = library.dir(id)
        let sig = signature(library, id)
        func object(_ name: String) -> Any? {
            (try? Data(contentsOf: dir.appendingPathComponent(name))).flatMap { try? JSONSerialization.jsonObject(with: $0) }
        }
        guard let meta = object("meta.json") else { throw SyncError.message("meeting file missing.") }
        let body: [String: Any] = [
            "meta": meta,
            "transcript": object("transcript.json") ?? [],
            "notes": library.text(id, "notes.md"),
            "summary": library.text(id, "summary.md"),
        ]
        var req = URLRequest(url: base.appendingPathComponent("api/import/\(id)"), timeoutInterval: 15)
        req.httpMethod = "PUT"
        req.setValue("application/json", forHTTPHeaderField: "content-type")
        let (data, resp) = try await URLSession.shared.upload(for: req, from: JSONSerialization.data(withJSONObject: body))
        try check(resp, data)
        let reply = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
        var hasAudio = reply?["hasAudio"] as? Bool ?? false

        let audio = library.audioURL(id)
        if !hasAudio, FileManager.default.fileExists(atPath: audio.path) {
            var up = URLRequest(url: base.appendingPathComponent("api/import/\(id)/audio"), timeoutInterval: 600)
            up.httpMethod = "PUT"
            up.setValue("audio/mp4", forHTTPHeaderField: "content-type")
            let (d, r) = try await URLSession.shared.upload(for: up, fromFile: audio)
            try check(r, d)
            hasAudio = true
        }
        // a meeting with no audio file is done once its text is over
        try? (sig + "\naudio").write(to: marker(library, id), atomically: true, encoding: .utf8)
    }

    private func check(_ resp: URLResponse, _ data: Data) throws {
        guard let http = resp as? HTTPURLResponse else { throw SyncError.message("no answer.") }
        if http.statusCode == 200 { return }
        let msg = ((try? JSONSerialization.jsonObject(with: data)) as? [String: Any])?["error"] as? String
        throw SyncError.message(msg ?? "the Mac answered \(http.statusCode).")
    }
}

enum SyncError: LocalizedError {
    case message(String)
    var errorDescription: String? { if case .message(let s) = self { return s } else { return nil } }
}
