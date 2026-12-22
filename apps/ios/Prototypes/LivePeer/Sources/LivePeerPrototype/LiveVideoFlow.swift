import Foundation

/// One entry of the peer connection's statistics report, reduced to what the camera check reads. The native adapter fills
/// it from the library's report, so this module never sees a library type.
public struct LiveStatsRecord: Equatable, Sendable {
    public var type: String
    /// `video` or `audio` where the entry has one.
    public var kind: String?
    public var numbers: [String: Double]

    public init(type: String, kind: String? = nil, numbers: [String: Double] = [:]) {
        self.type = type
        self.kind = kind
        self.numbers = numbers
    }
}

/// The state of the track on the call's video sender, as the library reports it at the moment of the reading.
public enum LiveVideoTrackState: Equatable, Sendable {
    /// The sender holds no track: the camera is not attached to the call.
    case detached
    /// A track is attached but switched off, which sends black or nothing.
    case disabled
    /// The track has ended and can never send again.
    case ended
    /// Attached, enabled and not ended.
    case live
}

/// How far the camera's picture has travelled, as three running totals in the order a frame takes: handed over by the
/// camera, encoded, sent. A total the report did not carry is nil, which says nothing, and is not the same as zero. It
/// holds counts and one state only: never a frame, a description of the session or anything the call said.
public struct LiveVideoFlowSample: Equatable, Sendable {
    /// Frames the camera handed to the video source (`media-source`, `frames`).
    public var captured: Int?
    /// Frames the encoder produced (`outbound-rtp`, `framesEncoded`).
    public var encoded: Int?
    /// Video bytes put on the wire (`outbound-rtp`, `bytesSent`).
    public var sentBytes: Int?
    /// The sender's track when it was read; nil when the adapter did not say.
    public var track: LiveVideoTrackState?

    public init(captured: Int? = nil, encoded: Int? = nil, sentBytes: Int? = nil, track: LiveVideoTrackState? = nil) {
        self.captured = captured
        self.encoded = encoded
        self.sentBytes = sentBytes
        self.track = track
    }

    public init(_ records: [LiveStatsRecord]) {
        func total(_ type: String, _ key: String) -> Int? {
            let values = records.filter { $0.type == type && $0.kind == "video" }
                .compactMap { $0.numbers[key] }
                .filter { $0.isFinite && $0 >= 0 }
            return values.isEmpty ? nil : Int(values.reduce(0, +))
        }
        self.init(
            captured: total("media-source", "frames"),
            encoded: total("outbound-rtp", "framesEncoded"),
            sentBytes: total("outbound-rtp", "bytesSent"))
    }
}

/// The first stage at which the camera's picture stopped, in terms the page can word.
public enum LiveVideoFault: Equatable, Sendable {
    /// The host's answer does not receive the call's video, so nothing the phone sends can be seen.
    case notAccepted
    /// The call's video sender holds no track, or its track ended.
    case noTrack
    /// The track is attached but switched off.
    case trackOff
    /// The camera hands over no frames, or stopped doing so.
    case noCapture
    /// Frames arrive but the encoder produces none: the video was not taken into the call.
    case notEncoded
    /// Frames are encoded but no video bytes leave the phone.
    case notSent
}

/// What the camera's picture is doing now. Only `flowing` is evidence: video bytes are leaving the phone. It does not say
/// the host decoded them, which only the host can say.
public enum LiveVideoFlow: Equatable, Sendable {
    /// Not enough evidence yet, or none can be read.
    case checking
    case flowing
    case fault(LiveVideoFault)
}

/// Reads the camera's picture from successive samples. Each stage is judged on its own movement: a total that grew
/// since the last reading moved, and a stage that has not moved for `window` has stopped. The first reading is the
/// baseline, so totals that were already running (a camera started again on the same sender) count for nothing.
public struct LiveVideoFlowWatch: Equatable, Sendable {
    private struct Stage: Equatable, Sendable {
        var total: Int?
        var movedAt: ContinuousClock.Instant
        var everMoved = false

        mutating func read(_ value: Int?, at now: ContinuousClock.Instant) {
            guard let value else { return }
            // A smaller total is a counter that started over, and is not movement.
            if let total, value > total {
                movedAt = now
                everMoved = true
            }
            total = value
        }

        func hasStopped(at now: ContinuousClock.Instant, window: Duration) -> Bool {
            now - movedAt > window
        }
    }

    private struct TrackFault: Equatable, Sendable {
        var since: ContinuousClock.Instant
        var state: LiveVideoTrackState
    }

    public let window: Duration
    private var captured: Stage?
    private var encoded: Stage?
    private var sent: Stage?
    private var hasReading = false
    // When the sender's track was first seen not live, and what it was; nil while it is live or not read.
    private var trackBad: TrackFault?

    public init(window: Duration = .seconds(6)) {
        self.window = window
    }

    /// Takes one reading and returns the verdict. The first call starts the clock, whether or not it carries a sample, and
    /// the first sample starts it again: a call that had nothing to read for a while does not blame a stage the moment
    /// something can be read. A nil sample is no evidence: with none ever read the verdict stays `checking`. A track that
    /// stays missing, off or ended for the window is named before anything else, since a switched-off track still sends
    /// black frames that move every count; otherwise the first stage whose total has stopped moving is named.
    public mutating func observe(_ sample: LiveVideoFlowSample?, now: ContinuousClock.Instant) -> LiveVideoFlow {
        var capturedStage = captured ?? Stage(movedAt: now)
        var encodedStage = encoded ?? Stage(movedAt: now)
        var sentStage = sent ?? Stage(movedAt: now)
        if let sample {
            if !hasReading {
                capturedStage = Stage(movedAt: now)
                encodedStage = Stage(movedAt: now)
                sentStage = Stage(movedAt: now)
                trackBad = nil
            }
            hasReading = true
            capturedStage.read(sample.captured, at: now)
            encodedStage.read(sample.encoded, at: now)
            sentStage.read(sample.sentBytes, at: now)
            if let track = sample.track {
                if track == .live {
                    trackBad = nil
                } else if trackBad?.state != track {
                    trackBad = TrackFault(since: trackBad?.since ?? now, state: track)
                }
            }
        }
        captured = capturedStage
        encoded = encodedStage
        sent = sentStage

        guard hasReading else { return .checking }
        // First, because a switched-off track still sends black frames, which move the byte count and show nothing.
        if let trackBad, now - trackBad.since > window {
            return .fault(trackBad.state == .disabled ? .trackOff : .noTrack)
        }
        if !sentStage.hasStopped(at: now, window: window) { return sentStage.everMoved ? .flowing : .checking }
        if capturedStage.total != nil, capturedStage.hasStopped(at: now, window: window) { return .fault(.noCapture) }
        if encodedStage.hasStopped(at: now, window: window) { return .fault(.notEncoded) }
        return .fault(.notSent)
    }
}

/// What the host's answer says about the call's video, read from the one media section for video. Only the verdict is
/// kept: the text of the answer is read here and never stored, shown or logged.
public enum LiveAnswerVideo: Equatable, Sendable {
    /// The answer has no media section to read, or the video one is not readable. It says nothing either way.
    case unknown
    /// The video section is open and the host receives on it.
    case receiving
    /// The video section is refused (port 0) or the host does not receive on it (`sendonly` or `inactive`).
    case notReceiving
    /// The answer has media sections and none of them is video.
    case missing

    /// True when the answer itself shows that nothing the phone sends as video can be received.
    public var refusesVideo: Bool { self == .notReceiving || self == .missing }

    public init(sdp: String) {
        var sawMedia = false
        var sawVideo = false
        var inVideo = false
        var videoPort: Int?
        var sessionDirection = "sendrecv"
        var videoDirection: String?
        for line in sdp.split(whereSeparator: \.isNewline) {
            if line.hasPrefix("m=") {
                sawMedia = true
                let fields = line.dropFirst(2).split(separator: " ")
                inVideo = fields.first == "video" && !sawVideo
                if inVideo {
                    sawVideo = true
                    videoPort = fields.count > 1 ? Int(fields[1]) : nil
                }
            } else if ["a=sendrecv", "a=sendonly", "a=recvonly", "a=inactive"].contains(String(line)) {
                let direction = String(line.dropFirst(2))
                if !sawMedia { sessionDirection = direction } else if inVideo { videoDirection = direction }
            }
        }
        guard sawMedia else { self = .unknown; return }
        guard sawVideo else { self = .missing; return }
        guard let videoPort else { self = .unknown; return }
        let direction = videoDirection ?? sessionDirection
        self = videoPort != 0 && (direction == "recvonly" || direction == "sendrecv") ? .receiving : .notReceiving
    }
}
