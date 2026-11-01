// Meeting notes from Apple's on-device model (Apple Intelligence). Its context
// window is small (~4k tokens), so a long transcript is boiled down in pieces
// first, then the pieces + your notes become the final notes.
import EventKit
import Foundation
import FoundationModels

enum NotesWriter {
    static let pieceChars = 6000

    static func unavailableReason() -> String? {
        switch SystemLanguageModel.default.availability {
        case .available: return nil
        case .unavailable(.appleIntelligenceNotEnabled): return "Turn on Apple Intelligence in Settings to write notes."
        case .unavailable(.modelNotReady): return "Apple Intelligence is still downloading. Try again in a bit."
        case .unavailable(.deviceNotEligible): return "This phone can't run Apple Intelligence."
        case .unavailable: return "Apple Intelligence isn't available right now."
        }
    }

    private static func ask(_ instructions: String, _ prompt: String) async throws -> String {
        let model = SystemLanguageModel(guardrails: .permissiveContentTransformations)
        let session = LanguageModelSession(model: model, instructions: instructions)
        return try await session.respond(to: prompt).content
    }

    private static func pieces(_ text: String, size: Int) -> [String] {
        var out: [String] = []
        var cur = ""
        for line in text.split(separator: "\n", omittingEmptySubsequences: false) {
            if cur.count + line.count > size, !cur.isEmpty { out.append(cur); cur = "" }
            cur += line + "\n"
        }
        if !cur.isEmpty { out.append(cur) }
        return out
    }

    // Shrink a long transcript into bullet points that fit the final prompt.
    private static func condense(_ text: String, progress: (String) -> Void) async throws -> String {
        var text = text
        var size = pieceChars
        while text.count > pieceChars {
            let parts = pieces(text, size: size)
            var bullets: [String] = []
            do {
                for (i, p) in parts.enumerated() {
                    progress("Reading part \(i + 1) of \(parts.count)…")
                    bullets.append(try await ask(
                        "You condense part of a meeting transcript. Keep facts, names, numbers, decisions and action items with who owns them. Use short bullet points. No intro.",
                        p))
                }
            } catch LanguageModelSession.GenerationError.exceededContextWindowSize {
                size /= 2
                if size < 1000 { throw NSError(domain: "scribe", code: 2, userInfo: [NSLocalizedDescriptionKey: "Transcript too dense for the on-device model."]) }
                continue
            }
            text = bullets.joined(separator: "\n")
        }
        return text
    }

    static func write(meeting: Meeting, transcript: [Segment], myNotes: String, progress: @escaping (String) -> Void) async throws -> String {
        if let why = unavailableReason() {
            throw NSError(domain: "scribe", code: 1, userInfo: [NSLocalizedDescriptionKey: why])
        }
        let raw = transcript.map { "[\(clock($0.t))] \($0.text)" }.joined(separator: "\n")
        let body = try await condense(raw, progress: progress)
        progress("Writing notes…")
        var prompt = "Meeting: \(meeting.title)\n"
        if !meeting.attendees.isEmpty { prompt += "Invited: \(meeting.attendees.joined(separator: ", "))\n" }
        if let inv = meeting.invite, !inv.isEmpty { prompt += "Invite description: \(inv.prefix(800))\n" }
        if !myNotes.isEmpty { prompt += "\nMy rough notes (what I thought mattered — weigh these heavily):\n\(myNotes.prefix(1500))\n" }
        prompt += "\n" + (raw.count > pieceChars ? "Condensed transcript:\n" : "Transcript:\n") + body
        return try await ask("""
            You write clean meeting notes from a transcript and the user's rough notes. \
            The transcript has no speaker names; only name people when the text makes it clear. \
            Output markdown with exactly these sections, skipping any that would be empty:
            ## Summary
            (2-4 sentences)
            ## Key points
            ## Decisions
            ## Action items
            (- [ ] owner — task)
            Be concrete and short. Don't invent anything.
            """, prompt)
    }
}

// Names a new recording after the calendar event happening now.
enum CalendarPeek {
    static func current() async -> (title: String, attendees: [String], notes: String?)? {
        let store = EKEventStore()
        guard (try? await store.requestFullAccessToEvents()) == true else { return nil }
        let now = Date()
        let pred = store.predicateForEvents(withStart: now.addingTimeInterval(-4 * 3600),
                                            end: now.addingTimeInterval(20 * 60), calendars: nil)
        let events = store.events(matching: pred).filter { !$0.isAllDay && $0.endDate > now }
        // in progress first (latest start), else the next to start
        let pick = events.filter { $0.startDate <= now }.max { $0.startDate < $1.startDate }
            ?? events.min { $0.startDate < $1.startDate }
        guard let ev = pick, let title = ev.title, !title.isEmpty else { return nil }
        let people = (ev.attendees ?? []).compactMap { $0.name }.filter { !$0.isEmpty }
        return (title, people, ev.notes)
    }
}
