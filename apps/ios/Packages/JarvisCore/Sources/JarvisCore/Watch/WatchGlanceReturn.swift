import Foundation

/// When the Watch app goes back to the glance on its own. The wrist drops, the Watch dims, and when the person
/// looks again after `idleInterval` of not looking, Jarvis shows the glance instead of whatever page was left open,
/// unless something is still going on there. It only decides at the moment of waking: it keeps no timer and holds
/// nothing awake, so the system's own return to the clock is never fought.
///
/// A destination that something else chose (a complication or notification link, a reply opened from a
/// notification) always wins: `receivedDestination()` cancels the return, whichever of the link and the wake comes
/// first. Pure and Foundation-only; the Watch app feeds it the scene's attention and what is going on.
public struct WatchGlanceReturn: Equatable, Sendable {
    /// How long Jarvis must have been out of sight before the next wake returns to the glance.
    public static let idleInterval: TimeInterval = 120

    /// What is going on in the app that a return to the glance would cut off. Any one of them keeps the page.
    public struct Blockers: OptionSet, Equatable, Sendable {
        public let rawValue: Int
        public init(rawValue: Int) { self.rawValue = rawValue }

        /// Voice is running or starting, a reply is on its way, or the open conversation moved while the person was away.
        public static let conversation = Blockers(rawValue: 1 << 0)
        /// Dictation, or the system's dictation sheet, is capturing.
        public static let capture = Blockers(rawValue: 1 << 1)
        /// A chat draft or a message that was not sent waits for the person.
        public static let draft = Blockers(rawValue: 1 << 2)
        /// A form is open with something typed in it.
        public static let editing = Blockers(rawValue: 1 << 3)

        /// The blockers for what the app reports. `draft` is text the person wrote, so whitespace does not count.
        public init(voiceActive: Bool, startingVoice: Bool, dictating: Bool, replyInFlight: Bool,
                    conversationMoved: Bool, draft: String, hasUnsentMessage: Bool, isEditing: Bool, isCapturing: Bool) {
            var value: Blockers = []
            if voiceActive || startingVoice || replyInFlight || conversationMoved { value.insert(.conversation) }
            if dictating || isCapturing { value.insert(.capture) }
            if !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || hasUnsentMessage { value.insert(.draft) }
            if isEditing { value.insert(.editing) }
            self = value
        }
    }

    public enum Decision: Equatable, Sendable {
        case stay
        case returnToGlance
    }

    /// A link to the glance at its top (the Jarvis orb complication) can arrive at any moment, so it answers to the
    /// same blockers as the wake: a page with work in progress stays as it is and the person finds it again. From Home
    /// itself there is no page to cut off, so the glance scrolls to its top whatever is going on.
    public static func glanceLink(blockers: Blockers, isOnHome: Bool) -> Decision {
        isOnHome || blockers.isEmpty ? .returnToGlance : .stay
    }

    private var awaySince: Date?

    public init() {}

    /// The person is out of sight right now: a loss has been recorded and not yet answered by a wake or a link.
    public var isAway: Bool { awaySince != nil }

    /// The person stopped looking: the scene left the foreground or the Watch dimmed. Only the first moment counts,
    /// so a dim followed by a background does not restart the clock.
    public mutating func attentionLost(at now: Date) {
        if awaySince == nil { awaySince = now }
    }

    /// A link or a reply notification chose the destination. The return no longer applies to this wake.
    public mutating func receivedDestination() {
        awaySince = nil
    }

    /// The person is looking again. Returns `.returnToGlance` when Jarvis was out of sight for `idleInterval` or
    /// longer and nothing in `blockers` is going on. A wake that finds a blocker stays, and so does a wake without a
    /// matching loss (the first launch) or a clock that moved backwards.
    public mutating func attentionRegained(at now: Date, blockers: Blockers) -> Decision {
        let left = awaySince
        awaySince = nil
        guard let left, blockers.isEmpty, now.timeIntervalSince(left) >= Self.idleInterval else { return .stay }
        return .returnToGlance
    }
}
