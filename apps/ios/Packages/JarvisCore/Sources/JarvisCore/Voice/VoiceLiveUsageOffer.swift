/// Whether Chat, Home and Voice offer "Check Live usage". Only a Live call that ended on a fault offers it: a normal
/// hang-up says nothing, and Usage holds the numbers either way.
public struct VoiceLiveUsageOffer: Equatable, Sendable {
    public private(set) var isOffered = false
    private var isDismissed = false

    public init() {}

    /// The call reported its own end. Dan's End stops the app listening first, so it never arrives here.
    public mutating func callEnded(isFault: Bool) {
        if isFault && !isDismissed { isOffered = true }
    }

    /// Dan's End. A fault's offer stays when he closes the failed screen; an End that goes nowhere near Chat (CarPlay,
    /// a session change) drops it.
    public mutating func ownerEnded(returnToChat: Bool) {
        if !returnToChat { withdraw() }
    }

    /// Used or closed by Dan: the same call reporting its end again brings nothing back.
    public mutating func dismiss() {
        isOffered = false
        isDismissed = true
    }

    /// A new call starts, or the account changed.
    public mutating func withdraw() {
        isOffered = false
        isDismissed = false
    }
}
