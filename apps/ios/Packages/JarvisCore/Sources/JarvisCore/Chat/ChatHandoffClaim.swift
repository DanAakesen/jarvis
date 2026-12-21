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

/// What a picker was opened for, taken when it opened and carried with whatever it later returns. A slow photo or file
/// can arrive after a newer hand-off, another conversation or a sign-out, and nothing about the file says which it was
/// for, so the ticket does.
public struct ChatPickTicket: Equatable, Sendable {
    /// The Home plus choice the picker was opened for, or nil for the owner's own plus menu.
    public let handoffID: UUID?
    /// The conversation Chat was showing then, or nil while it had none yet.
    public let sessionID: String?

    public init(handoffID: UUID?, sessionID: String?) {
        self.handoffID = handoffID
        self.sessionID = sessionID
    }
}

/// Where a picked file goes when it arrives, decided against the ticket and never by guessing. It never joins a choice,
/// a conversation or an account it was not opened for, and it is never dropped without a word.
public enum ChatPickPolicy {
    public enum Refusal: Equatable, Sendable {
        /// The sign-in ended, or Chat was reset, so no unsent message of this Chat can hold the file.
        case signedOut
    }

    public enum Placement: Equatable, Sendable {
        /// The picker's own choice and conversation are still the current ones: the usual rules apply (the composer
        /// while it is the choice's own, otherwise the request kept for the choice).
        case asOpened
        /// The choice it was opened for is gone or replaced by another. The file is kept as a request of its own, apart
        /// from the draft and from the newer choice, for the owner's explicit action.
        case keepOnItsOwn
        /// Chat moved to another conversation while the picker was open, and the owner is still signed in. The file was
        /// picked for the conversation it was opened in, so it is kept as a request of its own, apart from the draft,
        /// the old conversation and the new one. Nothing attaches it to either until the owner adds it.
        case keepApartFromConversation(openedIn: String)
        /// Nothing can hold the file. It is not attached anywhere, and the notice says to choose it again.
        case refuse(Refusal)

        /// The notice for a result that did not go where the owner picked it, or nil when it did.
        public var copyKey: JarvisChatLocalizationKey? {
            switch self {
            case .asOpened: nil
            case .keepOnItsOwn: .pickKeptApart
            case .keepApartFromConversation: .pickConversationChanged
            case .refuse(.signedOut): .pickSignedOut
            }
        }
    }

    /// `ticket` is nil for a file that never came through a picker (a meal photo from Health): it follows the usual rules.
    public static func placement(
        ticket: ChatPickTicket?,
        currentChoice: UUID?,
        currentSessionID: String?,
        isSessionValid: Bool
    ) -> Placement {
        guard isSessionValid else { return .refuse(.signedOut) }
        guard let ticket else { return .asOpened }
        if let opened = ticket.sessionID, opened != currentSessionID { return .keepApartFromConversation(openedIn: opened) }
        return ticket.handoffID == currentChoice ? .asOpened : .keepOnItsOwn
    }
}
