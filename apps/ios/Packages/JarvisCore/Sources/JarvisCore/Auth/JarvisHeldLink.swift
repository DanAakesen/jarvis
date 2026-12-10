import Foundation

/// How far the gate is from letting a link through.
public enum JarvisLinkAccess: Equatable, Sendable {
    /// Unlocked and uncovered: a link opens at once.
    case open
    /// Covered, but an unlock attempt is in progress or about to start (loading, Face ID waiting, privacy cover).
    case authenticating
    /// A failed or cancelled unlock is showing. No attempt runs until the owner presses a button.
    case refused
    /// Face ID is unavailable or was set aside and the passcode button is showing. Only an item that was already held
    /// when the attempt fell back to the passcode still belongs to it.
    case passcode
    /// Signed out or on a sign-in screen.
    case signedOut
}

public enum JarvisHeldLinkOutcome<Link: Equatable & Sendable>: Equatable, Sendable {
    case nothing
    /// The link waits for the unlock attempt that is in progress.
    case held
    case open(Link)
    /// The link is discarded and must not open later.
    case dropped(Link)
}

/// Holds at most one widget, control or Live Activity link, or tapped notification (`JarvisGateItem`), while the gate
/// is closed. A held item belongs to the one unlock attempt that is in progress or starts right after the tap.
/// Everything else discards it: an item that arrives while signed out or after a refused unlock, any failed or
/// cancelled authentication (also a repeat of the same state), the app going to the background, and a short lifetime
/// as a backstop. The one exception is the passcode fallback of the same attempt: when Face ID is unavailable, or the
/// owner sets it aside for the passcode, the item stays for the passcode that follows, until that passcode fails.
public struct JarvisHeldLink<Link: Equatable & Sendable>: Sendable {
    public static var lifetime: TimeInterval { 60 }

    private struct Held: Sendable {
        let link: Link
        let heldAt: Date
        var awaitingPasscode = false
    }

    private var held: Held?

    public init() {}

    public var link: Link? { held?.link }

    public mutating func receive(_ link: Link, access: JarvisLinkAccess, now: Date) -> JarvisHeldLinkOutcome<Link> {
        switch access {
        case .open:
            held = nil
            return .open(link)
        case .authenticating:
            held = Held(link: link, heldAt: now)
            return .held
        case .refused, .passcode, .signedOut:
            held = nil
            return .dropped(link)
        }
    }

    /// Call whenever the gate state may have changed, including a repeat of the same state.
    public mutating func accessChanged(_ access: JarvisLinkAccess, now: Date) -> JarvisHeldLinkOutcome<Link> {
        guard let current = held else { return .nothing }
        switch access {
        case .authenticating:
            return .nothing
        case .open:
            held = nil
            return now.timeIntervalSince(current.heldAt) > Self.lifetime ? .dropped(current.link) : .open(current.link)
        case .passcode where current.awaitingPasscode:
            return .nothing
        case .refused, .passcode, .signedOut:
            held = nil
            return .dropped(current.link)
        }
    }

    public mutating func authenticationFailed() -> JarvisHeldLinkOutcome<Link> {
        drop()
    }

    /// The biometric attempt ended in favour of the passcode (unavailable, locked out, or "Use Passcode"). Call it
    /// before the gate shows the passcode state. The held item waits for the passcode attempt that follows.
    public mutating func fellBackToPasscode() {
        held?.awaitingPasscode = true
    }

    public mutating func movedToBackground() -> JarvisHeldLinkOutcome<Link> {
        drop()
    }

    public mutating func expire(now: Date) -> JarvisHeldLinkOutcome<Link> {
        guard let current = held, now.timeIntervalSince(current.heldAt) > Self.lifetime else { return .nothing }
        return drop()
    }

    private mutating func drop() -> JarvisHeldLinkOutcome<Link> {
        guard let current = held else { return .nothing }
        held = nil
        return .dropped(current.link)
    }
}
