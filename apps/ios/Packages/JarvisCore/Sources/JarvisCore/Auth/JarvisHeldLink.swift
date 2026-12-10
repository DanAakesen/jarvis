import Foundation

/// How far the gate is from letting a link through.
public enum JarvisLinkAccess: Equatable, Sendable {
    /// Unlocked and uncovered: a link opens at once.
    case open
    /// Covered, but an unlock attempt is in progress or about to start (loading, Face ID waiting, privacy cover).
    case authenticating
    /// A failed, cancelled or passcode-only unlock is showing. No attempt runs until the owner presses a button.
    case refused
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

/// Holds at most one widget, control or Live Activity link while the gate is closed. A held link belongs to the one
/// unlock attempt that is in progress or starts right after the tap. Everything else discards it: a link that arrives
/// while signed out or after a refused unlock, any failed or cancelled authentication (also a repeat of the same
/// state), the app going to the background, and a short lifetime as a backstop.
public struct JarvisHeldLink<Link: Equatable & Sendable>: Sendable {
    public static var lifetime: TimeInterval { 60 }

    private struct Held: Sendable {
        let link: Link
        let heldAt: Date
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
        case .refused, .signedOut:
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
        case .refused, .signedOut:
            held = nil
            return .dropped(current.link)
        }
    }

    public mutating func authenticationFailed() -> JarvisHeldLinkOutcome<Link> {
        drop()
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
