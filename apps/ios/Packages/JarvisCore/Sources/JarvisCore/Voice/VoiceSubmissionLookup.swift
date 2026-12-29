import Foundation

/// Server message and conversation ids are positive decimal integers that fit in a signed 64-bit value. They are
/// compared as text and moved as integers only through this type, so a cursor is never built through a floating-point
/// number and never overflows.
public enum StoredMessageID {
    public static func isValid(_ value: String) -> Bool {
        value.range(of: #"^[1-9][0-9]{0,18}$"#, options: .regularExpression) != nil && Int64(value) != nil
    }

    /// The History cursor that makes the message with this id the newest row of a page (`before` is exclusive, so the
    /// cursor is one past the id). Nil for an id that is not valid or has no cursor in range.
    public static func cursorIncluding(_ id: String) -> String? {
        guard isValid(id), let value = Int64(id), value < Int64.max else { return nil }
        return String(value + 1)
    }
}

/// Which stored press a lookup means. The server compares every field it is given with the stored press and refuses a
/// mismatch, so a lookup can never be answered with another press. Nothing here holds words.
public struct StoredSubmissionExpectation: Equatable, Sendable {
    public let submissionID: ChatSubmissionID
    public let channel: ConversationChannel
    /// Always `turn`, `steer` or `voice`.
    public let kind: ChatStoredSubmissionKind
    public let sessionID: String
    public let sourceTurnID: String?

    public init?(
        submissionID: ChatSubmissionID, channel: ConversationChannel, kind: ChatStoredSubmissionKind,
        sessionID: String, sourceTurnID: String? = nil
    ) {
        switch kind {
        case .turn, .steer, .voice: break
        case .other: return nil
        }
        guard StoredMessageID.isValid(sessionID), sourceTurnID.map(StoredMessageID.isValid) ?? true else { return nil }
        self.submissionID = submissionID
        self.channel = channel
        self.kind = kind
        self.sessionID = sessionID
        self.sourceTurnID = sourceTurnID
    }

    /// A typed Voice press, named by the Voice conversation it was made in (never a Chat) and by the root it already
    /// knows. Nil for a press without a confirmed conversation, one made under another signed-in session than `epoch`,
    /// or one whose id is not a submission id: those can never be looked up.
    public init?(voice held: VoiceHeldPress, epoch: Int) {
        guard let scope = held.scope, scope.epoch == epoch, let id = ChatSubmissionID(held.clientMessageID) else {
            return nil
        }
        self.init(
            submissionID: id, channel: .voice, kind: .voice, sessionID: scope.sessionID, sourceTurnID: held.knownRoot
        )
    }

    /// One post a Chat press made: the conversation it was posted to and, for a Steer, the turn it aimed at.
    public init?(chat press: ChatHeldPress, attempt: ChatHeldPress.Attempt) {
        switch attempt.kind {
        case .turn:
            self.init(
                submissionID: press.id, channel: .chat, kind: .turn, sessionID: attempt.sessionID, sourceTurnID: nil
            )
        case .steer:
            guard let target = attempt.targetTurnID else { return nil }
            self.init(
                submissionID: press.id, channel: .chat, kind: .steer, sessionID: attempt.sessionID,
                sourceTurnID: target
            )
        }
    }

    /// The optional query that makes the server check each of these against the stored press.
    var queryItems: [URLQueryItem] {
        var items = [
            URLQueryItem(name: "sessionId", value: sessionID),
            URLQueryItem(name: "channel", value: channel.rawValue),
            URLQueryItem(name: "kind", value: kind.wire),
        ]
        if let sourceTurnID { items.append(URLQueryItem(name: "sourceTurnId", value: sourceTurnID)) }
        return items
    }
}

/// What the server holds for one press: it is **stored**, in the conversation named here, and nothing more. It does not
/// say the assistant heard, used or answered the words, or that anything the words asked for happened.
public struct StoredSubmission: Equatable, Sendable {
    public let submissionID: ChatSubmissionID
    public let kind: ChatStoredSubmissionKind
    public let channel: ConversationChannel
    public let sessionID: String
    public let messageID: String
    /// The press's own message when it stands alone, or the root it joined (a Steer or a Voice correction).
    public let sourceTurnID: String
    /// The stored Jarvis message the server linked to this press by id. It locates a message in the conversation's
    /// History and claims neither that the request was carried out nor that anything was played.
    public let answerMessageID: String?
    /// The server's one explicit "stored, never handed to the model". Absent means the server does not say, and is
    /// dropped whenever an answer is linked, because the answer wins.
    public let dispatch: ChatStoredSubmissionDispatch?

    /// The same storage proof as a Voice receipt, for `VoiceHeldPress.isProven(by:epoch:)`.
    public var voiceReceipt: VoicePressReceipt {
        VoicePressReceipt(
            submissionID: submissionID, sessionID: sessionID, messageID: messageID, sourceTurnID: sourceTurnID,
            dispatch: dispatch
        )
    }

    /// The same storage proof as a Chat receipt, for `ChatHeldPress.verdict(for:)`. Nil for a Voice press.
    public var chatReceipt: ChatSubmissionReceipt? {
        guard let kind = kind.chatKind else { return nil }
        return ChatSubmissionReceipt(
            submissionID: submissionID, kind: kind, sessionID: sessionID, messageID: messageID,
            sourceTurnID: sourceTurnID
        )
    }
}

/// The answer to one lookup. Everything except a validated 200 is `unknown`: an unknown press, an older backend, a
/// mismatch, an unavailable lookup, a malformed question, a failed connection and an unreadable or contradictory body
/// all say nothing about whether the words were sent. None of them may justify a resend, a redirection or clearing.
public enum StoredSubmissionLookup: Equatable, Sendable {
    public enum Reason: Equatable, Sendable {
        /// 404: no receipt for this owner. Also an older backend, another owner, a test conversation and a press
        /// stored before the lookup existed.
        case notFound
        /// 409: the id is stored for a press that is not the one described.
        case conflict
        /// 503: this server has no lookup.
        case unavailable
        /// 400, or any other status the route does not define and the client accepts.
        case refused
        /// A 200 that is unreadable, names another press or contradicts itself.
        case unreadable
        /// The request did not complete, including a server error the client reports as a failed request.
        case failed
    }

    case stored(StoredSubmission)
    case unknown(Reason)

    /// Reads a 200 body for `expectation`. Nil unless it names this exact press: the same id (any letter case), the
    /// same kind, channel and conversation, the root the caller knows, a root and message that are ids, and a linked
    /// answer only where that kind can have one.
    static func parse(_ data: Data, expecting expectation: StoredSubmissionExpectation) -> StoredSubmission? {
        guard data.count <= 16 * 1024,
              let body = try? JSONDecoder().decode(Body.self, from: data),
              expectation.submissionID.matches(body.submissionId),
              let wireKind = body.kind, ChatStoredSubmissionKind(wire: wireKind) == expectation.kind,
              body.channel == expectation.channel.rawValue,
              let sessionID = body.sessionId, sessionID == expectation.sessionID,
              let messageID = body.messageId, StoredMessageID.isValid(messageID),
              let sourceTurnID = body.sourceTurnId, StoredMessageID.isValid(sourceTurnID),
              expectation.sourceTurnID.map({ $0 == sourceTurnID }) ?? true
        else { return nil }
        switch expectation.kind {
        case .turn: guard sourceTurnID == messageID else { return nil }
        case .steer, .voice, .other: break
        }
        var answerMessageID: String?
        switch body.answer {
        case .absent:
            break
        case .invalid:
            return nil
        case .linked(let answer):
            guard StoredMessageID.isValid(answer) else { return nil }
            // A Voice correction joins another root and has no answer of its own.
            if expectation.kind == .voice, sourceTurnID != messageID { return nil }
            answerMessageID = answer
        }
        let dispatch: ChatStoredSubmissionDispatch? = answerMessageID == nil
            ? body.dispatch.flatMap(ChatStoredSubmissionDispatch.init(rawValue:)) : nil
        return StoredSubmission(
            submissionID: expectation.submissionID, kind: expectation.kind, channel: expectation.channel,
            sessionID: sessionID, messageID: messageID, sourceTurnID: sourceTurnID,
            answerMessageID: answerMessageID, dispatch: dispatch
        )
    }

    private struct Body: Decodable {
        let submissionId: String?
        let kind: String?
        let channel: String?
        let sessionId: String?
        let messageId: String?
        let sourceTurnId: String?
        let answer: Answer
        /// Any value this build does not know reads as absent.
        let dispatch: String?

        /// An `answerMessageId` that is present but not a string is a contradiction, never an absent answer.
        enum Answer: Equatable {
            case absent
            case linked(String)
            case invalid
        }

        private enum CodingKeys: String, CodingKey {
            case submissionId, kind, channel, sessionId, messageId, sourceTurnId, answerMessageId, dispatch
        }

        init(from decoder: Decoder) throws {
            let container = try decoder.container(keyedBy: CodingKeys.self)
            submissionId = try container.decodeIfPresent(String.self, forKey: .submissionId)
            kind = try container.decodeIfPresent(String.self, forKey: .kind)
            channel = try container.decodeIfPresent(String.self, forKey: .channel)
            sessionId = try container.decodeIfPresent(String.self, forKey: .sessionId)
            messageId = try container.decodeIfPresent(String.self, forKey: .messageId)
            sourceTurnId = try container.decodeIfPresent(String.self, forKey: .sourceTurnId)
            if !container.contains(.answerMessageId) || (try? container.decodeNil(forKey: .answerMessageId)) == true {
                answer = .absent
            } else if let linked = try? container.decode(String.self, forKey: .answerMessageId) {
                answer = .linked(linked)
            } else {
                answer = .invalid
            }
            dispatch = try? container.decodeIfPresent(String.self, forKey: .dispatch)
        }
    }
}

/// What one held typed Voice press is known to be after it was checked against the server's own records. Only
/// `neverHandedToModel` lets the owner's Retry send the words again; storage and an unknown outcome never do.
public enum VoicePressOutcome: Equatable, Sendable {
    /// The words are stored in the conversation the press was made in. `answerMessageID` is the stored Jarvis message
    /// the server linked to the press by id, when it named one. That locates a message and nothing more: it is not proof
    /// that the request was carried out, and playback is not implied.
    case stored(VoicePressReceipt, answerMessageID: String?)
    /// Stored, and the server itself recorded that the words were never handed to the model.
    case neverHandedToModel(VoicePressReceipt)
    /// Nothing the server said settles it. The press stays whole with its owner.
    case unknown

    public var permitsSendingAgain: Bool {
        if case .neverHandedToModel = self { return true }
        return false
    }

    public var receipt: VoicePressReceipt? {
        switch self {
        case .stored(let receipt, _), .neverHandedToModel(let receipt): receipt
        case .unknown: nil
        }
    }
}

/// Settles held typed Voice presses against the server's own records, without sending anything. The exact lookup comes
/// first, because it is owner scoped and finds a press however far back it is. Where the lookup cannot answer (an older
/// backend, an unavailable lookup or a failed read), a bounded read of the owner's History may still find the press, but
/// finding nothing there means nothing was read, never that nothing was stored.
public enum VoicePressCheck {
    /// `lookup` is the exact owner-scoped read of one press, `readPage` one bounded History page of the named
    /// conversation, and `readMessage` the one stored message with that id in the named conversation. None of them
    /// sends anything.
    public static func outcomes(
        for presses: [VoiceHeldPress],
        epoch: Int,
        lookup: @Sendable (StoredSubmissionExpectation) async throws -> StoredSubmissionLookup,
        readPage: @Sendable (_ sessionID: String, _ before: String?) async -> ChatHistoryPage?,
        readMessage: @Sendable (_ sessionID: String, _ id: String) async -> ChatHistoryMessage?
    ) async -> [String: VoicePressOutcome] {
        var outcomes: [String: VoicePressOutcome] = [:]
        var unanswered: [VoiceHeldPress] = []
        for press in presses {
            guard !Task.isCancelled else { return outcomes }
            guard let expectation = StoredSubmissionExpectation(voice: press, epoch: epoch) else { continue }
            let answer = (try? await lookup(expectation)) ?? .unknown(.failed)
            switch answer {
            case .stored(let stored):
                let receipt = stored.voiceReceipt
                guard press.isProven(by: receipt, epoch: epoch) else {
                    unanswered.append(press)
                    continue
                }
                if let answerID = stored.answerMessageID {
                    // The link only names a message. It counts once that exact message is read back from the same
                    // conversation as a finished Jarvis message, and even then it only locates it. A cut-off reply
                    // (#2910) is shown as partial and is not the answer.
                    let located = await readMessage(stored.sessionID, answerID)
                    let isAnswer = located.map {
                        $0.id == answerID && $0.sessionId == stored.sessionID && $0.role == .jarvis && !$0.interrupted
                    }
                    outcomes[press.clientMessageID] = .stored(receipt, answerMessageID: isAnswer == true ? answerID : nil)
                } else {
                    outcomes[press.clientMessageID] = stored.dispatch == .undispatched
                        ? .neverHandedToModel(receipt) : .stored(receipt, answerMessageID: nil)
                }
            case .unknown(.conflict):
                // The server said the id belongs to another press. No other read may overrule that.
                continue
            case .unknown:
                unanswered.append(press)
            }
        }
        for (sessionID, group) in Dictionary(grouping: unanswered, by: { $0.scope?.sessionID }) {
            guard let sessionID, !Task.isCancelled else { continue }
            let receipts = await VoicePressHistorySearch.receipts(for: group, epoch: epoch) { before in
                await readPage(sessionID, before)
            }
            for (id, receipt) in receipts {
                outcomes[id] = receipt.dispatch == .undispatched
                    ? .neverHandedToModel(receipt) : .stored(receipt, answerMessageID: nil)
            }
        }
        return outcomes
    }
}
