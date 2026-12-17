// clawd scribe for iPhone — record a meeting, get a transcript and notes.
// Everything runs on the phone. Finished meetings are also sent to scribe on
// a Mac on the same Wi-Fi (Sync.swift).
import SwiftUI

@main
struct ScribeApp: App {
    @State private var library = Library()
    @State private var recorder = Recorder()
    @State private var sync = MacSync()
    @Environment(\.scenePhase) private var phase

    var body: some Scene {
        WindowGroup {
            HomeView()
                .environment(library)
                .environment(recorder)
                .environment(sync)
                .tint(Color(red: 0.69, green: 0.33, blue: 0.18))
                .onChange(of: phase, initial: true) { _, p in
                    if p == .active { Task { await sync.run(library, skip: recorder.meetingId) } }
                }
        }
    }
}

let scribeRed = Color(red: 0.76, green: 0.31, blue: 0.24)

struct HomeView: View {
    @Environment(Library.self) private var library
    @Environment(Recorder.self) private var recorder
    @State private var path: [String] = []
    @State private var error: String?
    @State private var starting = false
    @State private var showMac = false
    @Environment(MacSync.self) private var sync

    var body: some View {
        NavigationStack(path: $path) {
            List {
                if library.meetings.isEmpty {
                    Text("No meetings yet. Tap Record when one starts.")
                        .foregroundStyle(.secondary)
                }
                ForEach(library.meetings) { m in
                    NavigationLink(value: m.id) {
                        VStack(alignment: .leading, spacing: 2) {
                            HStack {
                                if recorder.meetingId == m.id { Circle().fill(scribeRed).frame(width: 8, height: 8) }
                                Text(m.title).font(.headline).lineLimit(2)
                                Spacer()
                                if recorder.meetingId != m.id {
                                    Image(systemName: sync.sent.contains(m.id) ? "checkmark.circle" : "arrow.up.circle")
                                        .font(.caption)
                                        .foregroundStyle(sync.sent.contains(m.id) ? Color.secondary : scribeRed)
                                }
                            }
                            Text(m.startedAt.formatted(date: .abbreviated, time: .shortened)
                                 + (m.durationSec > 0 ? " · " + clock(m.durationSec) : ""))
                                .font(.caption).foregroundStyle(.secondary)
                        }
                    }
                }
                .onDelete { idx in
                    for i in idx {
                        let id = library.meetings[i].id
                        if id != recorder.meetingId { library.delete(id) }
                    }
                }
            }
            .navigationTitle("scribe")
            .navigationDestination(for: String.self) { id in MeetingView(id: id) }
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button { showMac = true } label: { Image(systemName: "desktopcomputer") }
                }
            }
            .sheet(isPresented: $showMac) { MacSheet() }
            .refreshable { await sync.run(library, skip: recorder.meetingId) }
            .onChange(of: path) { _, p in
                // back on the list: send whatever was just finished or edited
                if p.isEmpty { Task { await sync.run(library, skip: recorder.meetingId) } }
            }
            .safeAreaInset(edge: .bottom) {
                VStack(spacing: 6) {
                    if let error { Text(error).font(.footnote).foregroundStyle(scribeRed) }
                    if let id = recorder.meetingId {
                        Button { path = [id] } label: {
                            Label("Recording — open", systemImage: "waveform")
                                .frame(maxWidth: .infinity).padding(.vertical, 14)
                        }
                        .buttonStyle(.borderedProminent).tint(scribeRed)
                    } else {
                        Button { Task { await record() } } label: {
                            Text(starting ? "Starting…" : "● Record")
                                .font(.title2.bold())
                                .frame(maxWidth: .infinity).padding(.vertical, 14)
                        }
                        .buttonStyle(.borderedProminent).tint(scribeRed)
                        .disabled(starting)
                    }
                }
                .padding()
                .background(.bar)
            }
        }
    }

    private func record() async {
        starting = true
        error = nil
        defer { starting = false }
        var m = library.create(title: "")
        do {
            try await recorder.start(m, library: library)
            path = [m.id]
        } catch {
            library.delete(m.id)
            self.error = error.localizedDescription
            return
        }
        // name it after the calendar event, if there is one
        if let ev = await CalendarPeek.current() {
            m.title = ev.title
            m.attendees = ev.attendees
            m.invite = ev.notes
            library.save(m)
        }
    }
}

struct MeetingView: View {
    let id: String
    @Environment(Library.self) private var library
    @Environment(Recorder.self) private var recorder
    @State private var meeting: Meeting?
    @State private var notes = ""
    @State private var summary = ""
    @State private var saved: [Segment] = []
    @State private var working: String?
    @State private var error: String?
    @State private var stopping = false
    @FocusState private var notesFocused: Bool
    @Environment(MacSync.self) private var sync

    private var live: Bool { recorder.meetingId == id }
    private var segments: [Segment] { live ? recorder.segments : saved }

    var body: some View {
        ScrollViewReader { scroll in
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    if let meeting { header(meeting) }
                    if live { liveBar }
                    if let error { Text(error).font(.footnote).foregroundStyle(scribeRed) }

                    section("My notes")
                    TextEditor(text: $notes)
                        .focused($notesFocused)
                        .frame(minHeight: 110)
                        .padding(6)
                        .background(RoundedRectangle(cornerRadius: 10).stroke(.quaternary))
                        .onChange(of: notes) { _, v in library.writeText(id, "notes.md", v) }

                    if !live { notesSection }

                    section("Transcript")
                    if segments.isEmpty && recorder.volatile.isEmpty {
                        Text(live ? "Text shows up as people talk." : "No transcript.")
                            .foregroundStyle(.secondary)
                    }
                    ForEach(segments) { s in
                        HStack(alignment: .firstTextBaseline, spacing: 8) {
                            Text(clock(s.t)).font(.caption.monospacedDigit()).foregroundStyle(.secondary)
                            Text(s.text)
                        }
                    }
                    if live && !recorder.volatile.isEmpty {
                        Text(recorder.volatile).foregroundStyle(.secondary)
                    }
                    Color.clear.frame(height: 1).id("end")
                }
                .padding()
            }
            .onChange(of: recorder.segments.count) { _, _ in
                if live && !notesFocused { withAnimation { scroll.scrollTo("end") } }
            }
        }
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if let meeting, !live {
                ShareLink(item: library.markdown(meeting)) { Image(systemName: "square.and.arrow.up") }
            }
        }
        .onAppear(perform: load)
    }

    private func load() {
        meeting = library.meetings.first { $0.id == id }
        notes = library.text(id, "notes.md")
        summary = library.text(id, "summary.md")
        saved = library.transcript(id)
    }

    @ViewBuilder private func header(_ m: Meeting) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            TextField("Title", text: Binding(
                get: { meeting?.title ?? "" },
                set: { v in
                    meeting?.title = v
                    if let mm = meeting { library.save(mm) }
                }), axis: .vertical)
                .font(.title2.bold())
            Text(m.startedAt.formatted(date: .abbreviated, time: .shortened))
                .font(.caption).foregroundStyle(.secondary)
            if !m.attendees.isEmpty {
                Text(m.attendees.joined(separator: ", ")).font(.caption).foregroundStyle(.secondary)
            }
        }
        .onChange(of: library.meetings) { _, all in
            // calendar title lands a moment after the recording starts
            if let fresh = all.first(where: { $0.id == id }), fresh.title != meeting?.title { meeting = fresh }
        }
    }

    private var liveBar: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 10) {
                Circle().fill(scribeRed).frame(width: 10, height: 10)
                TimelineView(.periodic(from: .now, by: 1)) { ctx in
                    Text(clock(ctx.date.timeIntervalSince(recorder.startedAt)))
                        .font(.title3.monospacedDigit().bold())
                }
                GeometryReader { g in
                    ZStack(alignment: .leading) {
                        Capsule().fill(.quaternary)
                        Capsule().fill(.green).frame(width: g.size.width * CGFloat(min(1, recorder.level * 6)))
                    }
                }
                .frame(height: 8)
            }
            if !recorder.status.isEmpty {
                Text(recorder.status).font(.footnote).foregroundStyle(.secondary)
            }
            Button { Task { await stop() } } label: {
                Text(stopping ? "Stopping…" : "■ Stop")
                    .font(.headline).frame(maxWidth: .infinity).padding(.vertical, 12)
            }
            .buttonStyle(.borderedProminent).tint(.primary)
            .disabled(stopping)
            Text("Fine to lock the phone. Keep scribe open in the background.")
                .font(.caption).foregroundStyle(.secondary)
        }
    }

    private var notesSection: some View {
        VStack(alignment: .leading, spacing: 8) {
            section("Notes")
            Button { Task { await generate() } } label: {
                Text(working ?? (summary.isEmpty ? "✨ Write notes" : "✨ Rewrite notes"))
                    .font(.headline).frame(maxWidth: .infinity).padding(.vertical, 10)
            }
            .buttonStyle(.borderedProminent)
            .disabled(working != nil || (segments.isEmpty && notes.isEmpty))
            if !summary.isEmpty {
                Text(rendered(summary))
                    .textSelection(.enabled)
                    .padding(12)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(RoundedRectangle(cornerRadius: 10).fill(.quaternary.opacity(0.5)))
            }
        }
    }

    private func section(_ s: String) -> some View {
        Text(s.uppercased()).font(.caption.bold()).foregroundStyle(.secondary).padding(.top, 6)
    }

    private func rendered(_ md: String) -> AttributedString {
        (try? AttributedString(markdown: md, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace)))
            ?? AttributedString(md)
    }

    private func stop() async {
        stopping = true
        let segs = await recorder.stop()
        saved = segs
        if var m = library.meetings.first(where: { $0.id == id }) {
            m.durationSec = Date().timeIntervalSince(m.startedAt)
            library.save(m)
            meeting = m
        }
        stopping = false
        if !segs.isEmpty || !notes.isEmpty { await generate() }
        await sync.run(library, skip: recorder.meetingId)
    }

    private func generate() async {
        guard let m = meeting else { return }
        error = nil
        working = "Writing notes…"
        defer { working = nil }
        do {
            let md = try await NotesWriter.write(meeting: m, transcript: segments, myNotes: notes) { p in
                Task { @MainActor in working = p }
            }
            summary = md
            library.writeText(id, "summary.md", md)
        } catch {
            self.error = error.localizedDescription
        }
    }
}

// Where finished meetings are sent.
struct MacSheet: View {
    @Environment(MacSync.self) private var sync
    @Environment(Library.self) private var library
    @Environment(Recorder.self) private var recorder
    @Environment(\.dismiss) private var dismiss
    @State private var host = ""

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField(MacSync.defaultHost, text: $host)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .keyboardType(.URL)
                } header: { Text("Mac running scribe") } footer: {
                    Text("Finished meetings are sent here over Wi-Fi. A ✓ on a meeting means the Mac has it.")
                }
                Section {
                    Button("Send now") {
                        sync.host = host
                        Task { await sync.run(library, skip: recorder.meetingId) }
                    }
                    if !sync.status.isEmpty { Text(sync.status).font(.footnote).foregroundStyle(.secondary) }
                }
            }
            .navigationTitle("Send to Mac")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { sync.host = host; dismiss() }
                }
            }
            .onAppear { host = sync.host }
        }
    }
}
