import Foundation
import JarvisCore
import SwiftUI

/// Captures a draft recording, then sends it through Jarvis's shared multilingual transcription route.
@MainActor
final class ChatDictation: ObservableObject {
    @Published private(set) var isListening = false
    @Published private(set) var isTranscribing = false
    @Published private(set) var levels = [Float](repeating: 0, count: 48)

    private let audio = VoiceAudioEngine()
    private var task: Task<Void, Never>?
    private var deadline: Task<Void, Never>?
    private var session = UUID()
    private var sendRequest = DictationSendRequest()

    /// Listening or writing the words down: Send waits for the transcript instead of dropping it.
    var isActive: Bool { isListening || isTranscribing }
    @Published private(set) var isSendRequested = false

    var buttonTitle: JarvisChatLocalizationKey {
        if isListening { return .stopDictation }
        return isTranscribing ? .transcribing : .dictate
    }

    var buttonImage: String {
        if isListening { return "stop.circle.fill" }
        return isTranscribing ? "ellipsis" : "mic"
    }

    func toggle(client: JarvisClient?, update: @escaping (String) -> Void, failed: @escaping () -> Void) {
        dictate(client: client, deliver: { text, _ in update(text) }, failed: failed)
    }

    /// Stops listening, waits for the final transcript, then sends it once. A failed, empty or cancelled dictation
    /// sends nothing and leaves the draft as it was.
    func finishAndSend() {
        guard sendRequest.request(isDictating: isActive) else { return }
        isSendRequested = true
        finish()
    }

    /// `deliver` gets the transcript and whether Send was pressed meanwhile. A second call while listening stops.
    func dictate(client: JarvisClient?, deliver: @escaping (String, Bool) -> Void, failed: @escaping () -> Void) {
        if isListening { finish(); return }
        guard task == nil else { return }
        guard let client else { failed(); return }
        let current = UUID()
        session = current
        task = Task { [weak self] in
            guard let self else { return }
            defer { if self.session == current { self.stop() } }
            let allowed = await VoiceAudioEngine.requestMicrophonePermission()
            guard !Task.isCancelled else { return }
            guard allowed else { failed(); return }
            do {
                let stream = try self.audio.startCapture(mode: .measurement)
                self.isListening = true
                self.deadline = Task { [weak self] in
                    try? await Task.sleep(for: .seconds(55))
                    guard !Task.isCancelled else { return }
                    self?.finish()
                }
                var recording = Data()
                var lastMeterUpdate = Date.distantPast
                for await chunk in stream {
                    try Task.checkCancellation()
                    let remaining = WatchLimits.dictationBytes - recording.count
                    recording.append(contentsOf: chunk.prefix(remaining))
                    if Date().timeIntervalSince(lastMeterUpdate) >= 0.05 {
                        self.addLevel(for: chunk)
                        lastMeterUpdate = Date()
                    }
                    if recording.count == WatchLimits.dictationBytes { self.finish(); break }
                }
                try Task.checkCancellation()
                guard self.isTranscribing, !recording.isEmpty, !self.audio.didDropCapture else {
                    failed()
                    return
                }
                let text = try await client.transcribeDictationAudio(recording)
                    .trimmingCharacters(in: .whitespacesAndNewlines)
                try Task.checkCancellation()
                let sends = self.sendRequest.take()
                self.isSendRequested = false
                if text.isEmpty { failed() } else { deliver(text, sends) }
            } catch {
                if !Task.isCancelled { failed() }
            }
        }
    }

    private func finish() {
        guard isListening else { return }
        isListening = false
        isTranscribing = true
        deadline?.cancel()
        deadline = nil
        audio.stop()
    }

    func stop() {
        session = UUID()
        sendRequest.cancel()
        isSendRequested = false
        // A failed startup can own an active session before isListening is set.
        audio.stop()
        task?.cancel()
        task = nil
        deadline?.cancel()
        deadline = nil
        isListening = false
        isTranscribing = false
        levels = [Float](repeating: 0, count: levels.count)
    }

    private func addLevel(for chunk: Data) {
        let level = chunk.withUnsafeBytes { bytes -> Float in
            var peak = 0
            for offset in stride(from: 0, to: bytes.count - bytes.count % 2, by: 2) {
                let sample = bytes.loadUnaligned(fromByteOffset: offset, as: Int16.self)
                peak = max(peak, abs(Int(Int16(littleEndian: sample))))
            }
            return min(Float(peak) / 8_192, 1)
        }
        let previous = levels.last ?? 0
        levels.removeFirst()
        levels.append(max(level, previous * 0.7))
    }
}
