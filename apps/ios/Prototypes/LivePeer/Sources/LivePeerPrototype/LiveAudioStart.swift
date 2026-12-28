import Foundation
import JarvisCore

/// Where the phone is playing the call, as a class: never a device name or identifier.
public enum LiveAudioOutput: String, Sendable {
    case earpiece, loudspeaker, wired, bluetooth, other

    /// Only a bare iPhone's earpiece moves to the loudspeaker. With AirPods, a headset or a car connected, an earpiece
    /// route is a passing step while it takes the call, or Dan's own choice, and the speaker override beats a headset:
    /// forcing it would take the call off that device.
    public func movesToLoudspeaker(deviceConnected: Bool) -> Bool { self == .earpiece && !deviceConnected }
}

/// One Live call's audio start as this phone saw it. Times from the media's creation and output classes only: never
/// words, a session description, a name or an identifier.
public struct LiveAudioStart: Sendable {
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
        /// The first of Jarvis's audio packets arrived. They may be silence.
        case firstPacket
        /// The voice unit delivered microphone samples or pulled Jarvis's audio for playback.
        case voiceRunning
        /// The first of Jarvis's words reached the captions. Not evidence that anything was played.
        case firstCaption
        /// The first of Jarvis's audio that was not silence was pulled for playback. Not evidence that Dan heard it.
        case firstSound
    }

    public struct Route: Equatable, Sendable {
        public let output: LiveAudioOutput
        public let at: Duration
    }

    private struct Totals: Sendable {
        var captured = 0.0
        var played = 0.0
    }

    // Mean square of the received level (full scale 1): a peak of about -34 dBFS, far above silence and comfort noise.
    private static let audible = 0.0004
    private static let routeLimit = 12

    private let origin: ContinuousClock.Instant
    public private(set) var times: [Edge: Duration] = [:]
    /// Each change of output, in order.
    public private(set) var routes: [Route] = []
    private var isRunning = false
    // The totals audio must pass to show the unit running. Nil until the first reading after an interruption.
    private var baseline: Totals? = Totals()
    private var received = (energy: 0.0, seconds: 0.0)

    public init(at origin: ContinuousClock.Instant = .now) {
        self.origin = origin
    }

    /// The unit runs and Jarvis has sounded: nothing more to read until an interruption.
    public var isSettled: Bool { isRunning && times[.firstSound] != nil }

    /// The first time an edge is seen wins.
    public mutating func mark(_ edge: Edge, at now: ContinuousClock.Instant = .now) {
        if times[edge] == nil { times[edge] = now - origin }
    }

    public mutating func route(_ output: LiveAudioOutput, at now: ContinuousClock.Instant = .now) {
        guard routes.last?.output != output, routes.count < Self.routeLimit else { return }
        routes.append(Route(output: output, at: now - origin))
    }

    /// A raw event from the provider's data channel; only the time of Jarvis's first transcript fragment is kept.
    public mutating func providerEvent(_ data: Data, at now: ContinuousClock.Instant = .now) {
        guard times[.firstCaption] == nil, LiveTranscriptFragment.decode(data)?.speaker == .jarvis else { return }
        mark(.firstCaption, at: now)
    }

    /// Takes one statistics reading with the output as it is now. The library says nothing when it starts its voice unit,
    /// and starting it can move the route after the output was already chosen, so this is true when the reading is the
    /// first (since the start or an interruption) to show the unit running: the time to check the output again.
    public mutating func read(
        _ records: [LiveStatsRecord], output: LiveAudioOutput, at now: ContinuousClock.Instant = .now
    ) -> Bool {
        func total(_ type: String, _ key: String) -> Double {
            records.filter { $0.type == type && $0.kind == "audio" }.compactMap { $0.numbers[key] }
                .filter { $0.isFinite && $0 > 0 }.reduce(0, +)
        }
        route(output, at: now)
        if total("inbound-rtp", "packetsReceived") > 0 { mark(.firstPacket, at: now) }
        let heard = (energy: total("inbound-rtp", "totalAudioEnergy"), seconds: total("inbound-rtp", "totalSamplesDuration"))
        if heard.seconds > received.seconds,
           heard.energy - received.energy > Self.audible * (heard.seconds - received.seconds) {
            mark(.firstSound, at: now)
        }
        received = heard
        let totals = Totals(
            captured: total("media-source", "totalSamplesDuration"),
            played: total("inbound-rtp", "jitterBufferEmittedCount"))
        guard let baseline else {
            self.baseline = totals
            return false
        }
        guard !isRunning, totals.captured > baseline.captured || totals.played > baseline.played else { return false }
        isRunning = true
        mark(.voiceRunning, at: now)
        return true
    }

    /// The system restarts the voice unit after an interruption, so only audio newer than the next reading counts.
    public mutating func interruptionEnded() {
        isRunning = false
        baseline = nil
    }

    /// One line for the device log, in milliseconds from the start.
    public var summary: String {
        func milliseconds(_ time: Duration) -> Int64 {
            time.components.seconds * 1000 + time.components.attoseconds / 1_000_000_000_000_000
        }
        var parts = Edge.allCases.compactMap { edge in times[edge].map { "\(edge.rawValue)=\(milliseconds($0))" } }
        if !routes.isEmpty {
            parts.append("routes=" + routes.map { "\($0.output.rawValue)@\(milliseconds($0.at))" }.joined(separator: ","))
        }
        return parts.joined(separator: " ")
    }
}
