// Meetings are plain files, same shape as the Mac app: one folder per meeting
// in the app's Documents (visible in the Files app) holding meta.json,
// transcript.json, notes.md, summary.md and audio.m4a.
import Foundation
import Observation

struct Segment: Codable, Hashable, Identifiable {
    var id = UUID()
    var t: Double      // seconds from the start
    var end: Double
    var text: String
}

struct Meeting: Codable, Hashable, Identifiable {
    var id: String
    var title: String
    var startedAt: Date
    var durationSec: Double = 0
    var attendees: [String] = []
    var invite: String? = nil   // calendar event description
}

@Observable
final class Library {
    var meetings: [Meeting] = []

    static let root: URL = {
        let docs = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
        let dir = docs.appendingPathComponent("meetings", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }()

    private let enc: JSONEncoder = {
        let e = JSONEncoder()
        e.outputFormatting = [.prettyPrinted, .sortedKeys]
        e.dateEncodingStrategy = .iso8601
        return e
    }()
    private let dec: JSONDecoder = {
        let d = JSONDecoder()
        d.dateDecodingStrategy = .iso8601
        return d
    }()

    init() { reload() }

    func dir(_ id: String) -> URL { Self.root.appendingPathComponent(id, isDirectory: true) }
    func audioURL(_ id: String) -> URL { dir(id).appendingPathComponent("audio.m4a") }

    func reload() {
        let ids = (try? FileManager.default.contentsOfDirectory(atPath: Self.root.path)) ?? []
        meetings = ids.compactMap { id in
            guard let d = try? Data(contentsOf: dir(id).appendingPathComponent("meta.json")) else { return nil }
            return try? dec.decode(Meeting.self, from: d)
        }.sorted { $0.startedAt > $1.startedAt }
    }

    func create(title: String) -> Meeting {
        let now = Date()
        let f = DateFormatter()
        f.dateFormat = "yyyy-MM-dd'T'HH-mm-ss"
        let id = f.string(from: now) + "-" + String(Int.random(in: 0..<1_000_000), radix: 36)
        try? FileManager.default.createDirectory(at: dir(id), withIntermediateDirectories: true)
        let fallback = "Meeting " + now.formatted(date: .abbreviated, time: .shortened)
        let m = Meeting(id: id, title: title.isEmpty ? fallback : title, startedAt: now)
        save(m)
        return m
    }

    func save(_ m: Meeting) {
        if let d = try? enc.encode(m) { try? d.write(to: dir(m.id).appendingPathComponent("meta.json"), options: .atomic) }
        if let i = meetings.firstIndex(where: { $0.id == m.id }) { meetings[i] = m } else { meetings.insert(m, at: 0) }
    }

    func transcript(_ id: String) -> [Segment] {
        guard let d = try? Data(contentsOf: dir(id).appendingPathComponent("transcript.json")) else { return [] }
        return (try? dec.decode([Segment].self, from: d)) ?? []
    }

    func saveTranscript(_ id: String, _ segs: [Segment]) {
        if let d = try? enc.encode(segs) { try? d.write(to: dir(id).appendingPathComponent("transcript.json"), options: .atomic) }
    }

    func text(_ id: String, _ name: String) -> String {
        (try? String(contentsOf: dir(id).appendingPathComponent(name), encoding: .utf8)) ?? ""
    }

    func writeText(_ id: String, _ name: String, _ s: String) {
        try? s.write(to: dir(id).appendingPathComponent(name), atomically: true, encoding: .utf8)
    }

    func delete(_ id: String) {
        try? FileManager.default.removeItem(at: dir(id))
        meetings.removeAll { $0.id == id }
    }

    // Everything about a meeting as one markdown doc (for Share).
    func markdown(_ m: Meeting) -> String {
        var out = "# \(m.title)\n\n\(m.startedAt.formatted(date: .long, time: .shortened))"
        if !m.attendees.isEmpty { out += " · " + m.attendees.joined(separator: ", ") }
        out += "\n\n"
        let summary = text(m.id, "summary.md")
        if !summary.isEmpty { out += summary + "\n\n" }
        let notes = text(m.id, "notes.md")
        if !notes.isEmpty { out += "## My notes\n\n" + notes + "\n\n" }
        let segs = transcript(m.id)
        if !segs.isEmpty {
            out += "## Transcript\n\n"
            out += segs.map { "[\(clock($0.t))] \($0.text)" }.joined(separator: "\n")
        }
        return out
    }
}

func clock(_ sec: Double) -> String {
    let s = max(0, Int(sec.rounded()))
    let h = s / 3600, m = (s % 3600) / 60, r = s % 60
    return h > 0 ? String(format: "%d:%02d:%02d", h, m, r) : String(format: "%d:%02d", m, r)
}
