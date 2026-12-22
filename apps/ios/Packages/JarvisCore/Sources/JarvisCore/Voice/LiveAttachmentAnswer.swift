import Foundation

/// What the call said about one send of an attachment message.
public enum LiveAttachmentAnswer: Equatable, Sendable {
    case accepted
    /// Nothing was stored; the same message can be sent again.
    case refused
    case filesGone
    /// The host cannot read the photo. Nothing was stored.
    case unreadable
    /// The call is still saving earlier photos. Nothing was stored.
    case busy
    /// No answer, or one that does not say whether the message was stored.
    case unsure
    /// The call will not take this message, or already holds its id. It must not be sent again.
    case declined
}

/// The call did not confirm that it took the photo.
public struct LiveAttachmentNotConfirmed: Error, Sendable {
    public init() {}
}

/// As above, and the same message must not be sent again.
public struct LiveAttachmentDeclined: Error, Sendable {
    public init() {}
}

extension LiveAttachmentAnswer {
    /// Returns only when the call accepted the photo, which is what makes it the one the call asks about. A stored
    /// record alone does not show that, so an unsure send is repeated with the same ids by Dan's next press.
    public func confirm() throws {
        switch self {
        case .accepted: return
        case .filesGone: throw LiveAttachmentFilesGone()
        case .unreadable: throw LiveAttachmentUnreadable()
        case .busy: throw LiveAttachmentBusy()
        case .declined: throw LiveAttachmentDeclined()
        case .refused, .unsure: throw LiveAttachmentNotConfirmed()
        }
    }
}
