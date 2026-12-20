import Foundation

/// What a hand-off put into the composer, known by identity and never by its words: the hand-off, the composer's input
/// session, how many edits that session had seen and which attachments it held. It holds only while the composer is
/// exactly as the hand-off left it, so an owner's draft that merely reads the same is never taken for the hand-off's own,
/// and a draft that changed (another device, dictation, a send) is never taken for it either.
public struct ChatHandoffClaim: Equatable, Sendable {
    public let handoffID: UUID
    private let revision: UUID
    private let editCount: Int
    private let attachmentIDs: [UUID]

    public init(handoffID: UUID, composer: ComposerDraft, attachmentIDs: [UUID]) {
        self.handoffID = handoffID
        self.revision = composer.revision
        self.editCount = composer.editCount
        self.attachmentIDs = attachmentIDs
    }

    /// Where a hand-off stands against the composer it once filled.
    public enum Standing: Equatable, Sendable {
        /// This hand-off never filled the composer (or a different one did).
        case none
        /// It filled the composer and nothing has changed it since.
        case holds
        /// It filled the composer, which has changed since: what is there now is the owner's (edited, sent, replaced by
        /// another device). The hand-off's words are never placed a second time.
        case changed
    }

    public func standing(handoffID: UUID, composer: ComposerDraft, attachmentIDs: [UUID]) -> Standing {
        guard handoffID == self.handoffID else { return .none }
        return holds(handoffID: handoffID, composer: composer, attachmentIDs: attachmentIDs) ? .holds : .changed
    }

    public func holds(handoffID: UUID, composer: ComposerDraft, attachmentIDs: [UUID]) -> Bool {
        handoffID == self.handoffID
            && composer.revision == revision
            && composer.editCount == editCount
            && attachmentIDs == self.attachmentIDs
    }
}

/// Where the result of a plus choice from Home goes: a photo, a file or a camera picture. The choice was made against
/// a composer that was free, and then the result joins the message being composed; or against a composer that holds
/// something else, and then the result is kept as a request of its own and never touches that draft. A composer that
/// changed while the picker was open is not free any more, so the result is kept apart as well. The owner's own plus
/// menu has no choice, and its files join the draft in front of them, as they always did.
public struct ChatPlusChoice: Equatable, Sendable {
    public enum Destination: Equatable, Sendable {
        case composer
        case apart
    }

    public let handoffID: UUID
    public private(set) var claim: ChatHandoffClaim?
    /// The request kept apart for this choice, once there is one. Results join it, so the words and the files the owner
    /// picked for them stay one message.
    public private(set) var apartRequestID: UUID?

    private init(handoffID: UUID, claim: ChatHandoffClaim?, apartRequestID: UUID?) {
        self.handoffID = handoffID
        self.claim = claim
        self.apartRequestID = apartRequestID
    }

    /// The composer took the hand-off's words, or was free: the result joins it while it stays as it is now.
    public static func composerBound(claim: ChatHandoffClaim) -> ChatPlusChoice {
        ChatPlusChoice(handoffID: claim.handoffID, claim: claim, apartRequestID: nil)
    }

    /// The composer holds another draft or files: every result is kept apart, with the words kept for this hand-off
    /// when there were any.
    public static func apart(handoffID: UUID, requestID: UUID?) -> ChatPlusChoice {
        ChatPlusChoice(handoffID: handoffID, claim: nil, apartRequestID: requestID)
    }

    public func destination(composer: ComposerDraft, attachmentIDs: [UUID]) -> Destination {
        guard let claim, claim.holds(handoffID: handoffID, composer: composer, attachmentIDs: attachmentIDs) else {
            return .apart
        }
        return .composer
    }

    /// A result joined the composer: the composer is still the hand-off's own, now with that file in it.
    public mutating func didJoinComposer(composer: ComposerDraft, attachmentIDs: [UUID]) {
        guard claim != nil else { return }
        claim = ChatHandoffClaim(handoffID: handoffID, composer: composer, attachmentIDs: attachmentIDs)
    }

    /// A result was kept apart. The rest of this choice follows it, so one pick never splits between the composer and a
    /// request of its own.
    public mutating func didKeepApart(requestID: UUID) {
        claim = nil
        apartRequestID = requestID
    }
}
