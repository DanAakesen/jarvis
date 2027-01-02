/// Whether this call's audio can leave the phone, from the call's own lifecycle only: the peer connection is up (ICE and
/// DTLS), and since it last came up, or the voice unit last restarted, the statistics show the microphone's audio going
/// out. The host's `ready` and an applied answer prove neither.
public struct LiveSendReadiness: Equatable, Sendable {
    public private(set) var isConnected = false
    public private(set) var isCapturing = false
    /// The transport was up and is not now: it may come back.
    public private(set) var isDisconnected = false

    private struct Totals: Equatable, Sendable {
        var sent = 0.0
        var captured = 0.0
    }

    // Nil after a loss: the next reading only sets the mark that newer audio must pass.
    private var baseline: Totals? = Totals()

    public init() {}

    public mutating func connection(up: Bool) {
        guard up != isConnected else { return }
        isConnected = up
        isDisconnected = !up
        if !up { awaitCapture() }
    }

    /// The system took the microphone or restarted the voice unit: only audio after the next reading counts.
    public mutating func awaitCapture() {
        isCapturing = false
        baseline = nil
    }

    public mutating func read(_ records: [LiveStatsRecord]) {
        guard isConnected, !isCapturing else { return }
        func total(_ type: String, _ key: String) -> Double {
            records.filter { $0.type == type && $0.kind == "audio" }.compactMap { $0.numbers[key] }
                .filter { $0.isFinite && $0 > 0 }.reduce(0, +)
        }
        let totals = Totals(
            sent: total("outbound-rtp", "packetsSent"), captured: total("media-source", "totalSamplesDuration"))
        guard let baseline else {
            self.baseline = totals
            return
        }
        isCapturing = totals.sent > baseline.sent || totals.captured > baseline.captured
    }
}
