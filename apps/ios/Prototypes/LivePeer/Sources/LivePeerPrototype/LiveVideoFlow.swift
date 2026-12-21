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

/// How far the camera's picture has travelled, as three running totals in the order a frame takes: handed over by the
/// camera, encoded, sent. A total the report did not carry is nil, which says nothing, and is not the same as zero.
public struct LiveVideoFlowSample: Equatable, Sendable {
    /// Frames the camera handed to the video source (`media-source`, `frames`).
    public var captured: Int?
    /// Frames the encoder produced (`outbound-rtp`, `framesEncoded`).
    public var encoded: Int?
    /// Video bytes put on the wire (`outbound-rtp`, `bytesSent`).
    public var sentBytes: Int?

    public init(captured: Int? = nil, encoded: Int? = nil, sentBytes: Int? = nil) {
        self.captured = captured
        self.encoded = encoded
        self.sentBytes = sentBytes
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

    public let window: Duration
    private var captured: Stage?
    private var encoded: Stage?
    private var sent: Stage?
    private var hasReading = false

    public init(window: Duration = .seconds(6)) {
        self.window = window
    }

    /// Takes one reading and returns the verdict. The first call starts the clock, whether or not it carries a sample, and
    /// the first sample starts it again: a call that had nothing to read for a while does not blame a stage the moment
    /// something can be read. A nil sample is no evidence: with none ever read the verdict stays `checking`.
    public mutating func observe(_ sample: LiveVideoFlowSample?, now: ContinuousClock.Instant) -> LiveVideoFlow {
        var capturedStage = captured ?? Stage(movedAt: now)
        var encodedStage = encoded ?? Stage(movedAt: now)
        var sentStage = sent ?? Stage(movedAt: now)
        if let sample {
            if !hasReading {
                capturedStage = Stage(movedAt: now)
                encodedStage = Stage(movedAt: now)
                sentStage = Stage(movedAt: now)
            }
            hasReading = true
            capturedStage.read(sample.captured, at: now)
            encodedStage.read(sample.encoded, at: now)
            sentStage.read(sample.sentBytes, at: now)
        }
        captured = capturedStage
        encoded = encodedStage
        sent = sentStage

        guard hasReading else { return .checking }
        if !sentStage.hasStopped(at: now, window: window) { return sentStage.everMoved ? .flowing : .checking }
        if capturedStage.total != nil, capturedStage.hasStopped(at: now, window: window) { return .fault(.noCapture) }
        if encodedStage.hasStopped(at: now, window: window) { return .fault(.notEncoded) }
        return .fault(.notSent)
    }
}
