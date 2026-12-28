import Foundation

/// What the owner's History says about one typed Voice press: the stored message, in the conversation the press was
/// made in. It proves the words were stored and nothing else. It never says the assistant heard, used or answered
/// them, and it is not a Chat receipt (`ChatSubmissionReceipt`), which belongs to Chat's own presses.
///
/// `dispatch` is the one thing it can add, and only when the server itself recorded it on this exact press: the words
/// were stored but never handed to the model. Nil means the server does not say. It is never inferred from a reply,
/// from the root's answer or from the words, and a root that was answered does not show that a correction joined to it
/// ran.
public struct VoicePressReceipt: Equatable, Sendable {
    public let submissionID: ChatSubmissionID
    public let sessionID: String
    public let messageID: String
    /// The root message of the press: the message itself when it stands alone, or the running press's message when a
    /// correction joined it.
    public let sourceTurnID: String
    public let dispatch: ChatStoredSubmissionDispatch?

    public init(
        submissionID: ChatSubmissionID, sessionID: String, messageID: String, sourceTurnID: String,
        dispatch: ChatStoredSubmissionDispatch? = nil
    ) {
        self.submissionID = submissionID
        self.sessionID = sessionID
        self.messageID = messageID
        self.sourceTurnID = sourceTurnID
        self.dispatch = dispatch
    }

    /// The same storage proof with no claim about the model.
    fileprivate var withoutDispatch: VoicePressReceipt {
        VoicePressReceipt(
            submissionID: submissionID, sessionID: sessionID, messageID: messageID, sourceTurnID: sourceTurnID
        )
    }
}

/// One typed Voice press that left the phone without a confirmed outcome: the `clientMessageId` it went out under and
/// where it was made. The server stores a typed Voice press under that same id with kind `voice`, so the owner's
/// History can answer later, on this or another connection, without anything being sent again.
///
/// A match needs all of: the same signed-in session (`Scope.epoch`) the press was made under, the owner's own Dan
/// message, the Voice channel, the same id (any letter case), kind `voice`, the conversation the press was made in
/// (never the one the call is in now), and a root that agrees with the one the press knows. Words, the author's device
/// and the time are never looked at, so another device saying the same words is not a match. A press made before a
/// conversation was confirmed has no scope and can never match; it stays with its owner.
///
/// This type belongs to Voice. Chat's own presses are matched by `ChatHeldPress`, and neither reads the other's kind or
/// channel: a Chat id never matches a Voice receipt, and a Voice id never matches a Chat one.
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

    /// The Chat conversation the owner was in when they started the call, and the signed-in session that named it.
    public struct LaunchOrigin: Equatable, Sendable {
        public let epoch: Int
        public let chatSessionID: String

        /// Nil unless both are known and the conversation id is a real one.
        public init?(epoch: Int?, chatSessionID: String?) {
            guard let epoch, let chatSessionID, StoredMessageID.isValid(chatSessionID) else { return nil }
            self.epoch = epoch
            self.chatSessionID = chatSessionID
        }

        /// The Chat a Realtime connection's presses belong to. A Retry brings back the same call, so it keeps that call's
        /// own Chat; any other start takes only what a Chat staged for it. CarPlay has none, and a Chat named under
        /// another signed-in session is never used.
        public static func forConnection(
            isRetry: Bool, fromCarPlay: Bool, epoch: Int?, staged: Self?, call: Self?
        ) -> Self? {
            guard !fromCarPlay, let origin = isRetry ? call : staged, origin.epoch == epoch else { return nil }
            return origin
        }
    }

    public let clientMessageID: String
    public let scope: Scope?
    /// The root message id when the press knows it. A press only learns it from the server, so it is usually nil and
    /// any non-empty root then agrees.
    public let knownRoot: String?
    /// The Chat the owner left to start the call this press was typed in, when Chat itself said so at that moment. It is
    /// not the Voice conversation and not whatever Chat is open later: a call started from Home, CarPlay, the Watch or
    /// an App Intent has none, and none is ever inferred.
    public let launchOrigin: LaunchOrigin?

    public init(
        clientMessageID: String, scope: Scope?, knownRoot: String? = nil, launchOrigin: LaunchOrigin? = nil
    ) {
        self.clientMessageID = clientMessageID
        self.scope = scope
        self.knownRoot = knownRoot
        self.launchOrigin = launchOrigin
    }

    /// The Chat the press came from, only while the signed-in session is still the one that named it.
    public func originChatSessionID(epoch: Int) -> String? {
        guard let launchOrigin, launchOrigin.epoch == epoch else { return nil }
        return launchOrigin.chatSessionID
    }

    /// The press's own message in the owner's History, read for `epoch`'s session. Nil for anything that does not prove
    /// it: another account, another conversation, another id, another channel, a Chat press or a kind this build does
    /// not know, a missing id (an older server), or a root that disagrees. The server's "never handed to the model"
    /// record is carried only from this exact row.
    public func receipt(in message: ChatHistoryMessage, epoch: Int) -> VoicePressReceipt? {
        guard message.role == .dan,
              message.channel == .voice,
              let echoed = message.submissionId,
              message.submissionKind == .voice,
              let root = message.sourceTurnId
        else { return nil }
        let receipt = VoicePressReceipt(
            submissionID: echoed, sessionID: message.sessionId, messageID: message.id, sourceTurnID: root,
            dispatch: message.submissionDispatch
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

    /// The first exact row of `page`. When several rows claim this press and disagree about the model, the storage
    /// proof stands and the claim about the model is dropped, so a contradiction is never read as a positive record.
    public func receipt(in page: ChatHistoryPage, epoch: Int) -> VoicePressReceipt? {
        let matches = page.messages.compactMap { receipt(in: $0, epoch: epoch) }
        guard let first = matches.first else { return nil }
        return matches.contains { $0.dispatch != first.dispatch } ? first.withoutDispatch : first
    }
}

/// Finds typed Voice presses in the owner's History of one conversation, newest first, by reading a bounded number of
/// pages through the server's own cursor instead of only the newest page. One sweep is one bounded read per
/// conversation; nothing here repeats by itself, sends anything or decides anything. A page that cannot be read ends
/// the sweep, and a press it did not reach stays unknown (never failed, never settled).
public enum VoicePressHistorySearch {
    public static let pageSize = 50
    public static let maxPages = 4

    /// The exact receipts for `presses` (all made in one conversation) that the pages prove, keyed by
    /// `clientMessageID`. `readPage` gets the cursor to read before (nil for the newest page) and answers nil when the
    /// page cannot be read.
    public static func receipts(
        for presses: [VoiceHeldPress],
        epoch: Int,
        readPage: @Sendable (_ before: String?) async -> ChatHistoryPage?
    ) async -> [String: VoicePressReceipt] {
        var remaining = presses
        var found: [String: VoicePressReceipt] = [:]
        var cursor: String?
        var seenCursors = Set<String>()
        for _ in 0..<maxPages {
            guard !remaining.isEmpty, let page = await readPage(cursor) else { break }
            for press in remaining {
                if let receipt = press.receipt(in: page, epoch: epoch) { found[press.clientMessageID] = receipt }
            }
            remaining.removeAll { found[$0.clientMessageID] != nil }
            guard let next = page.nextCursor, !next.isEmpty, seenCursors.insert(next).inserted else { break }
            cursor = next
        }
        return found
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
