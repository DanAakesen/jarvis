/// Whether this call's audio can leave the phone, from the call's own lifecycle only: the peer connection is up (ICE and
/// DTLS), and since it last came up, or the voice unit last restarted, the statistics show audio packets going out. The
/// host's `ready`, an applied answer and the microphone capturing locally prove none of that.
public struct LiveSendReadiness: Equatable, Sendable {
    public private(set) var isConnected = false
    public private(set) var isSending = false
    /// The transport was up and is not now: it may come back.
    public private(set) var isDisconnected = false
    /// Moves on every reset. Whoever reads the statistics takes it first, and a reading from before a reset is ignored.
    public private(set) var generation = 0

    // Nil after a reset: the next audio record only sets the mark that newer packets must pass.
    private var baseline: Double? = 0

    public init() {}

    public mutating func connection(up: Bool) {
        guard up != isConnected else { return }
        isConnected = up
        isDisconnected = !up
        if !up { awaitAudio() }
    }

    /// The system took the microphone, restarted the voice unit or a hold was lifted: only packets after the next
    /// reading count.
    public mutating func awaitAudio() {
        isSending = false
        baseline = nil
        generation += 1
    }

    /// The library's `outbound-rtp` audio entry counts the packets sent for Dan's track (silence included while muted).
    /// A reading without that entry says nothing and sets no mark.
    public mutating func read(_ records: [LiveStatsRecord], generation asked: Int) {
        guard isConnected, !isSending, asked == generation else { return }
        let counts = records.filter { $0.type == "outbound-rtp" && $0.kind == "audio" }
            .compactMap { $0.numbers["packetsSent"] }.filter { $0.isFinite && $0 >= 0 }
        guard !counts.isEmpty else { return }
        let sent = counts.reduce(0, +)
        guard let baseline else {
            self.baseline = sent
            return
        }
        isSending = sent > baseline
    }
}
