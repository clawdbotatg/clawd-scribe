// Records the meeting with the phone's mic. One audio path: mic → converter
// → (a) audio.m4a and (b) Apple's on-device SpeechTranscriber. The "audio"
// background mode keeps it running with the screen locked.
import AVFoundation
import Observation
import Speech
import UIKit

// Lives on the audio thread: converts each mic buffer once, then writes it
// and hands it to the speech analyzer.
final class AudioPipe {
    let outFormat: AVAudioFormat
    var converter: AVAudioConverter?
    var file: AVAudioFile?
    let feed: AsyncStream<AnalyzerInput>.Continuation
    var onLevel: ((Float) -> Void)?
    private var levelAcc: Float = 0
    private var levelN = 0

    init(outFormat: AVAudioFormat, file: AVAudioFile?, feed: AsyncStream<AnalyzerInput>.Continuation) {
        self.outFormat = outFormat
        self.file = file
        self.feed = feed
    }

    func setInput(_ fmt: AVAudioFormat) {
        converter = AVAudioConverter(from: fmt, to: outFormat)
    }

    func push(_ buf: AVAudioPCMBuffer) {
        guard let converter else { return }
        let ratio = outFormat.sampleRate / buf.format.sampleRate
        let cap = AVAudioFrameCount(Double(buf.frameLength) * ratio) + 1024
        guard let out = AVAudioPCMBuffer(pcmFormat: outFormat, frameCapacity: cap) else { return }
        var used = false
        var err: NSError?
        converter.convert(to: out, error: &err) { _, status in
            if used { status.pointee = .noDataNow; return nil }
            used = true
            status.pointee = .haveData
            return buf
        }
        if err != nil || out.frameLength == 0 { return }
        try? file?.write(from: out)
        feed.yield(AnalyzerInput(buffer: out))
        meter(out)
    }

    private func meter(_ b: AVAudioPCMBuffer) {
        let n = Int(b.frameLength)
        if let f = b.floatChannelData?[0] {
            for i in 0..<n { levelAcc += f[i] * f[i] }
        } else if let s = b.int16ChannelData?[0] {
            for i in 0..<n { let v = Float(s[i]) / 32768; levelAcc += v * v }
        }
        levelN += n
        if levelN >= Int(outFormat.sampleRate / 10) {
            let rms = sqrt(levelAcc / Float(levelN))
            levelAcc = 0; levelN = 0
            onLevel?(rms)
        }
    }
}

@MainActor
@Observable
final class Recorder {
    var meetingId: String? = nil
    var startedAt = Date()
    var level: Float = 0
    var segments: [Segment] = []
    var volatile = ""
    var status = ""          // shown under the timer ("downloading speech model…", errors)
    var isRecording: Bool { meetingId != nil }

    private var engine: AVAudioEngine?
    private var pipe: AudioPipe?
    private var analyzer: SpeechAnalyzer?
    private var feed: AsyncStream<AnalyzerInput>.Continuation?
    private var resultsTask: Task<Void, Never>?
    private var observers: [NSObjectProtocol] = []
    private weak var library: Library?

    func start(_ meeting: Meeting, library: Library) async throws {
        guard !isRecording else { return }
        self.library = library
        guard await AVAudioApplication.requestRecordPermission() else {
            throw err("Microphone is off for scribe — Settings → Privacy → Microphone.")
        }

        let session = AVAudioSession.sharedInstance()
        try session.setCategory(.playAndRecord, mode: .default, options: [.defaultToSpeaker, .allowBluetoothHFP])
        try session.setActive(true)

        // speech model (downloaded once by iOS, then on-device)
        let locale = await SpeechTranscriber.supportedLocale(equivalentTo: Locale.current)
            ?? Locale(identifier: "en-US")
        let transcriber = SpeechTranscriber(
            locale: locale,
            transcriptionOptions: [],
            reportingOptions: [.volatileResults],
            attributeOptions: [.audioTimeRange])
        if let req = try await AssetInventory.assetInstallationRequest(supporting: [transcriber]) {
            status = "Getting the speech model (once)…"
            try await req.downloadAndInstall()
            status = ""
        }
        guard let fmt = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [transcriber]) else {
            throw err("Speech recognition isn't available on this phone.")
        }

        let analyzer = SpeechAnalyzer(modules: [transcriber])
        try await analyzer.prepareToAnalyze(in: fmt)
        let (stream, feed) = AsyncStream<AnalyzerInput>.makeStream()
        try await analyzer.start(inputSequence: stream)

        // audio file in the analyzer's format, AAC
        let settings: [String: Any] = [
            AVFormatIDKey: kAudioFormatMPEG4AAC,
            AVSampleRateKey: fmt.sampleRate,
            AVNumberOfChannelsKey: fmt.channelCount,
            AVEncoderBitRateKey: 32000,
        ]
        let file = try? AVAudioFile(forWriting: library.audioURL(meeting.id), settings: settings,
                                    commonFormat: fmt.commonFormat, interleaved: fmt.isInterleaved)

        let pipe = AudioPipe(outFormat: fmt, file: file, feed: feed)
        pipe.onLevel = { [weak self] v in Task { @MainActor in self?.level = v } }

        meetingId = meeting.id
        startedAt = Date()
        segments = []
        volatile = ""
        self.analyzer = analyzer
        self.feed = feed
        self.pipe = pipe

        resultsTask = Task { [weak self] in
            do {
                for try await r in transcriber.results {
                    let text = String(r.text.characters).trimmingCharacters(in: .whitespacesAndNewlines)
                    await MainActor.run {
                        guard let self else { return }
                        if r.isFinal {
                            if !text.isEmpty {
                                self.segments.append(Segment(t: r.range.start.seconds, end: r.range.end.seconds, text: text))
                                if let id = self.meetingId { self.library?.saveTranscript(id, self.segments) }
                            }
                            self.volatile = ""
                        } else {
                            self.volatile = text
                        }
                    }
                }
            } catch {
                await MainActor.run { self?.status = "Transcription stopped: \(error.localizedDescription)" }
            }
        }

        try startEngine()
        watchInterruptions()
    }

    private func startEngine() throws {
        let engine = AVAudioEngine()
        let input = engine.inputNode
        let inFmt = input.outputFormat(forBus: 0)
        guard inFmt.sampleRate > 0, let pipe else { throw err("No microphone input.") }
        pipe.setInput(inFmt)
        input.installTap(onBus: 0, bufferSize: 4096, format: inFmt) { buf, _ in pipe.push(buf) }
        engine.prepare()
        try engine.start()
        self.engine = engine
    }

    private func restartEngine() {
        engine?.inputNode.removeTap(onBus: 0)
        engine?.stop()
        engine = nil
        do {
            try AVAudioSession.sharedInstance().setActive(true)
            try startEngine()
            status = ""
        } catch {
            status = "Mic paused (\(error.localizedDescription)). Open scribe to resume."
        }
    }

    // A phone call, Siri or a route change (AirPods) stops the engine.
    private func watchInterruptions() {
        let nc = NotificationCenter.default
        observers.append(nc.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: .main) { [weak self] note in
            let raw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt
            Task { @MainActor in
                guard let self, self.isRecording else { return }
                if raw == AVAudioSession.InterruptionType.began.rawValue {
                    self.status = "Paused — interrupted (call?)"
                } else {
                    self.restartEngine()
                }
            }
        })
        observers.append(nc.addObserver(forName: .AVAudioEngineConfigurationChange, object: nil, queue: .main) { [weak self] _ in
            Task { @MainActor in
                guard let self, self.isRecording else { return }
                self.restartEngine()
            }
        })
        observers.append(nc.addObserver(forName: UIApplication.willEnterForegroundNotification, object: nil, queue: .main) { [weak self] _ in
            Task { @MainActor in
                guard let self, self.isRecording, !(self.engine?.isRunning ?? false) else { return }
                self.restartEngine()
            }
        })
    }

    // Returns the final transcript.
    func stop() async -> [Segment] {
        guard let id = meetingId else { return segments }
        observers.forEach { NotificationCenter.default.removeObserver($0) }
        observers = []
        engine?.inputNode.removeTap(onBus: 0)
        engine?.stop()
        engine = nil
        feed?.finish()
        try? await analyzer?.finalizeAndFinishThroughEndOfInput()
        await resultsTask?.value
        if !volatile.isEmpty {
            let t = segments.last?.end ?? 0
            segments.append(Segment(t: t, end: t, text: volatile))
            volatile = ""
        }
        library?.saveTranscript(id, segments)
        pipe?.file = nil // closes audio.m4a
        pipe = nil
        analyzer = nil
        feed = nil
        resultsTask = nil
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        meetingId = nil
        level = 0
        status = ""
        return segments
    }

    private func err(_ s: String) -> NSError {
        NSError(domain: "scribe", code: 1, userInfo: [NSLocalizedDescriptionKey: s])
    }
}
