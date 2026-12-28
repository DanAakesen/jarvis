import Foundation
import JarvisCore

/// Where the phone is playing the call, as a class: never a device name or identifier.
public enum LiveAudioOutput: String, Sendable { case earpiece, loudspeaker, wired, bluetooth, other }

/// One Live call's audio start as this phone saw it. Times from the media's creation and output classes only: never
/// words, a session description, a name or an identifier.
public struct LiveAudioStart: Equatable, Sendable {
    public enum Edge: String, CaseIterable, Sendable {
        /// The offer, with its ICE candidates, is ready.
        case offerReady
        case answerApplied
        /// The voice unit may start: the first point at which the microphone can be on.
        case audioEnabled
        /// WebRTC activated its audio session.
        case sessionActive
        /// ICE and DTLS are up.
        case connected
        /// The first of Jarvis's audio packets arrived.
        case firstPacket
        /// The voice unit delivered microphone samples or pulled Jarvis's audio for playback.
        case voiceRunning
        /// The first of Jarvis's words reached the captions. Not evidence that anything was played.
        case firstCaption
        /// Jarvis's audio was first pulled for playback. Not evidence that Dan heard it.
        case firstPlayback
    }

    private struct Totals: Equatable, Sendable {
        var captured = 0.0
        var played = 0.0
    }

    private let origin: ContinuousClock.Instant
    public private(set) var times: [Edge: Duration] = [:]
    /// The output when the voice unit first proved to be running, before the earpiece was moved.
    public private(set) var outputAtVoiceRunning: LiveAudioOutput?
    public private(set) var outputAtFirstPlayback: LiveAudioOutput?
    private var isRunning = false
    // The totals audio must pass to show the unit running. Nil until the first reading after an interruption.
    private var baseline: Totals? = Totals()

    public init(at origin: ContinuousClock.Instant = .now) {
        self.origin = origin
    }

    /// The unit runs and Jarvis has been played: nothing more to read until an interruption.
    public var isSettled: Bool { isRunning && times[.firstPlayback] != nil }

    /// The first time an edge is seen wins.
    public mutating func mark(_ edge: Edge, at now: ContinuousClock.Instant = .now) {
        if times[edge] == nil { times[edge] = now - origin }
    }

    /// A raw event from the provider's data channel; only the time of Jarvis's first transcript fragment is kept.
    public mutating func providerEvent(_ data: Data, at now: ContinuousClock.Instant = .now) {
        guard times[.firstCaption] == nil, LiveTranscriptFragment.decode(data)?.speaker == .jarvis else { return }
        mark(.firstCaption, at: now)
    }

    /// Takes one statistics reading with the output as it is now. The library says nothing when it starts its voice unit,
    /// and starting it can move the route after the loudspeaker was already chosen, so this is true when the reading is
    /// the first (since the start or an interruption) to show the unit running and the call is on the earpiece.
    public mutating func read(
        _ records: [LiveStatsRecord], output: LiveAudioOutput, at now: ContinuousClock.Instant = .now
    ) -> Bool {
        func total(_ type: String, _ key: String) -> Double {
            records.filter { $0.type == type && $0.kind == "audio" }.compactMap { $0.numbers[key] }
                .filter { $0.isFinite && $0 > 0 }.reduce(0, +)
        }
        let totals = Totals(
            captured: total("media-source", "totalSamplesDuration"),
            played: total("inbound-rtp", "jitterBufferEmittedCount"))
        if total("inbound-rtp", "packetsReceived") > 0 { mark(.firstPacket, at: now) }
        if totals.played > 0, times[.firstPlayback] == nil {
            mark(.firstPlayback, at: now)
            outputAtFirstPlayback = output
        }
        guard let baseline else {
            self.baseline = totals
            return false
        }
        guard !isRunning, totals.captured > baseline.captured || totals.played > baseline.played else { return false }
        isRunning = true
        if times[.voiceRunning] == nil { outputAtVoiceRunning = output }
        mark(.voiceRunning, at: now)
        return output == .earpiece
    }

    /// The system restarts the voice unit after an interruption, so only audio newer than the next reading counts.
    public mutating func interruptionEnded() {
        isRunning = false
        baseline = nil
    }

    /// One line for the device log, in milliseconds from the start.
    public var summary: String {
        var parts = Edge.allCases.compactMap { edge -> String? in
            guard let time = times[edge]?.components else { return nil }
            return "\(edge.rawValue)=\(time.seconds * 1000 + time.attoseconds / 1_000_000_000_000_000)"
        }
        if let outputAtVoiceRunning { parts.append("outputAtVoiceRunning=\(outputAtVoiceRunning.rawValue)") }
        if let outputAtFirstPlayback { parts.append("outputAtFirstPlayback=\(outputAtFirstPlayback.rawValue)") }
        return parts.joined(separator: " ")
    }
}
