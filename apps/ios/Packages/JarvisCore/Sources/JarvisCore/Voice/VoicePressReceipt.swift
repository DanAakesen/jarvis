import Foundation

/// What the owner's History says about one typed Voice press: the stored message, in the conversation the press was
/// made in. It proves the words were stored and nothing else. It never says the assistant heard, used or answered
/// them, and it is not a Chat receipt (`ChatSubmissionReceipt`), which belongs to Chat's own presses.
public struct VoicePressReceipt: Equatable, Sendable {
    public let submissionID: ChatSubmissionID
    public let sessionID: String
    public let messageID: String
    /// The root message of the press: the message itself when it stands alone, or the running press's message when a
    /// correction joined it.
    public let sourceTurnID: String

    public init(submissionID: ChatSubmissionID, sessionID: String, messageID: String, sourceTurnID: String) {
        self.submissionID = submissionID
        self.sessionID = sessionID
        self.messageID = messageID
        self.sourceTurnID = sourceTurnID
    }
}

/// One typed Voice press that left the phone without a confirmed outcome: the `clientMessageId` it went out under and
/// where it was made. The server stores a typed Voice press under that same id with kind `voice`, so the owner's
/// History can answer later, on this or another connection, without anything being sent again.
///
/// A match needs all of: the same signed-in session (`Scope.epoch`) the press was made under, the owner's own Dan
/// message, the same id (any letter case), kind `voice`, the conversation the press was made in (never the one the call
/// is in now), and a root that agrees with the one the press knows. Words, the author's device and the time are never
/// looked at, so another device saying the same words is not a match. A press made before a conversation was
/// confirmed has no scope and can never match; it stays with its owner.
///
/// This type belongs to Voice. Chat's own presses are matched by `ChatHeldPress`, and neither reads the other's kind.
public struct VoiceHeldPress: Equatable, Sendable {
    /// Where the press was made: the signed-in session and the confirmed conversation.
    public struct Scope: Equatable, Sendable {
        public let epoch: Int
        public let sessionID: String

        /// Nil unless both are known, so a press made before the relay confirmed its conversation, or with no
        /// signed-in session, can never be matched against someone else's history.
        public init?(epoch: Int?, sessionID: String?) {
            guard let epoch, let sessionID, !sessionID.isEmpty else { return nil }
            self.epoch = epoch
            self.sessionID = sessionID
        }
    }

    public let clientMessageID: String
    public let scope: Scope?
    /// The root message id when the press knows it. A press only learns it from the server, so it is usually nil and
    /// any non-empty root then agrees.
    public let knownRoot: String?

    public init(clientMessageID: String, scope: Scope?, knownRoot: String? = nil) {
        self.clientMessageID = clientMessageID
        self.scope = scope
        self.knownRoot = knownRoot
    }

    /// The press's own message in the owner's History, read for `epoch`'s session. Nil for anything that does not prove
    /// it: another account, another conversation, another id, a Chat press or a kind this build does not know, a
    /// missing id (an older server), or a root that disagrees.
    public func receipt(in message: ChatHistoryMessage, epoch: Int) -> VoicePressReceipt? {
        guard message.role == .dan,
              let echoed = message.submissionId,
              message.submissionKind == .voice,
              let root = message.sourceTurnId
        else { return nil }
        let receipt = VoicePressReceipt(
            submissionID: echoed, sessionID: message.sessionId, messageID: message.id, sourceTurnID: root
        )
        return isProven(by: receipt, epoch: epoch) ? receipt : nil
    }

    /// The one rule that says a receipt is this press's own, whether it was read from History here or handed over by
    /// whoever owns the stored messages: the signed-in session the press was made under, its id (any letter case), the
    /// conversation it was made in and a non-empty root that agrees with the one the press knows.
    public func isProven(by receipt: VoicePressReceipt, epoch: Int) -> Bool {
        guard let scope, scope.epoch == epoch,
              let mine = ChatSubmissionID(clientMessageID), receipt.submissionID == mine,
              receipt.sessionID == scope.sessionID,
              !receipt.sourceTurnID.isEmpty,
              knownRoot.map({ $0 == receipt.sourceTurnID }) ?? true
        else { return false }
        return true
    }

    public func receipt(in page: ChatHistoryPage, epoch: Int) -> VoicePressReceipt? {
        for message in page.messages {
            if let receipt = receipt(in: message, epoch: epoch) { return receipt }
        }
        return nil
    }
}

/// The composer a typed press was made from, known by its input session and how many edits that session had seen, and
/// never by its words. A stored press clears the draft only while it is exactly as that press left it: an edit, or the
/// same words typed again on purpose, is the owner's newer draft and stays. Chat's own presses use `ChatPressClaim`.
public struct VoicePressClaim: Equatable, Sendable {
    public let clientMessageID: String
    private let revision: UUID
    private let editCount: Int

    public init(clientMessageID: String, composer: ComposerDraft) {
        self.clientMessageID = clientMessageID
        self.revision = composer.revision
        self.editCount = composer.editCount
    }

    public func holds(clientMessageID: String, composer: ComposerDraft) -> Bool {
        clientMessageID == self.clientMessageID && composer.revision == revision && composer.editCount == editCount
    }

    /// The press this composer is still exactly as it left, or nil once the composer was edited (even back to the same
    /// words) or consumed. Send again from such a composer is that press's retry; from any other it is a new message.
    public func untouchedPressID(in composer: ComposerDraft) -> String? {
        holds(clientMessageID: clientMessageID, composer: composer) ? clientMessageID : nil
    }
}
