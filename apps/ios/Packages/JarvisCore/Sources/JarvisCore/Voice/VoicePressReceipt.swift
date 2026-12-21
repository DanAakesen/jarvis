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
        guard let scope, scope.epoch == epoch,
              let mine = ChatSubmissionID(clientMessageID),
              message.role == .dan,
              message.sessionId == scope.sessionID,
              let echoed = message.submissionId, echoed == mine,
              message.submissionKind == .voice,
              let root = message.sourceTurnId, !root.isEmpty,
              knownRoot.map({ $0 == root }) ?? true
        else { return nil }
        return VoicePressReceipt(
            submissionID: mine, sessionID: message.sessionId, messageID: message.id, sourceTurnID: root
        )
    }

    public func receipt(in page: ChatHistoryPage, epoch: Int) -> VoicePressReceipt? {
        for message in page.messages {
            if let receipt = receipt(in: message, epoch: epoch) { return receipt }
        }
        return nil
    }
}
