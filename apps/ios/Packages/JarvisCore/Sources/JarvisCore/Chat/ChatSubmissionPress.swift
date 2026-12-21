import Foundation

/// The identity of one press of Send or Steer, minted by the phone and carried on the wire as the optional
/// `submissionId`. The server compares it case-insensitively and refuses any other shape, so this type holds exactly a
/// canonical lowercase UUID and nothing else (no `urn:uuid:` form, no braces, no surrounding space).
public struct ChatSubmissionID: Hashable, Sendable, Codable, CustomStringConvertible {
    public let rawValue: String

    private init(canonical: String) { rawValue = canonical }

    public static func mint() -> ChatSubmissionID {
        ChatSubmissionID(canonical: UUID().uuidString.lowercased())
    }

    /// Nil for anything that is not the canonical 8-4-4-4-12 hexadecimal shape. The shape is checked byte by byte, not
    /// with a pattern, so a trailing newline or a non-ASCII digit is never accepted.
    public init?(_ string: String) {
        let bytes = Array(string.utf8)
        guard bytes.count == 36 else { return nil }
        for (index, byte) in bytes.enumerated() {
            if [8, 13, 18, 23].contains(index) {
                guard byte == 0x2D else { return nil }
            } else {
                let isHex = (0x30...0x39).contains(byte) || (0x41...0x46).contains(byte) || (0x61...0x66).contains(byte)
                guard isHex else { return nil }
            }
        }
        self.init(canonical: string.lowercased())
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        let text = try container.decode(String.self)
        guard let id = ChatSubmissionID(text) else {
            throw DecodingError.dataCorruptedError(in: container, debugDescription: "Not a canonical submission id.")
        }
        self = id
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(rawValue)
    }

    public var description: String { rawValue }

    /// Whether a value the server echoed is this press's id. A missing, malformed or different echo never matches.
    public func matches(_ echoed: String?) -> Bool {
        guard let echoed, let other = ChatSubmissionID(echoed) else { return false }
        return other == self
    }
}

/// What the server answered when a press it had already stored arrived again (HTTP 409, code `submission_received`).
/// It proves the words were stored, in this conversation, as this message, and nothing about whether the assistant used
/// them. `sourceTurnID` is the message itself for a Send, or the running turn's first message for a Steer. `turnID` is
/// present only while that turn can still be followed.
public struct ChatSubmissionReceipt: Equatable, Sendable {
    public enum Kind: String, Equatable, Sendable {
        case turn
        case steer
    }

    public let submissionID: ChatSubmissionID
    public let kind: Kind
    public let sessionID: String
    public let messageID: String
    public let sourceTurnID: String
    public let turnID: String?

    public init(
        submissionID: ChatSubmissionID, kind: Kind, sessionID: String, messageID: String, sourceTurnID: String,
        turnID: String? = nil
    ) {
        self.submissionID = submissionID
        self.kind = kind
        self.sessionID = sessionID
        self.messageID = messageID
        self.sourceTurnID = sourceTurnID
        self.turnID = turnID
    }
}

/// One press of Send or Steer that has not been confirmed yet: its id, and every post that carried it. The id is kept
/// across an explicit retry of the same held press so the server can name the stored message instead of storing it again.
/// A press that is pressed again with new words, or after an edit, is a new press with a new id.
public struct ChatHeldPress: Equatable, Sendable {
    /// One post made with the press's id: the route it took, in the conversation it was posted for, and for a Steer
    /// the running turn it was aimed at. A Steer whose answer was lost may be retried as a Send, so a press can carry
    /// both kinds and the server may have stored either.
    public struct Attempt: Equatable, Sendable {
        public let kind: ChatSubmissionReceipt.Kind
        public let sessionID: String
        public let targetTurnID: String?

        public init(kind: ChatSubmissionReceipt.Kind, sessionID: String, targetTurnID: String? = nil) {
            self.kind = kind
            self.sessionID = sessionID
            self.targetTurnID = targetTurnID
        }
    }

    public enum Verdict: Equatable, Sendable {
        /// The server stored exactly this press. The words are in the conversation and must not be sent again.
        case storedHere(ChatSubmissionReceipt)
        /// The answer does not prove this press was stored: the request stays with its owner.
        case notProof
    }

    public let id: ChatSubmissionID
    public private(set) var attempts: [Attempt]

    private init(id: ChatSubmissionID, attempts: [Attempt]) {
        self.id = id
        self.attempts = attempts
    }

    public static func begin() -> ChatHeldPress {
        ChatHeldPress(id: .mint(), attempts: [])
    }

    /// The press after one more post carrying its id.
    public func posted(_ attempt: Attempt) -> ChatHeldPress {
        attempts.contains(attempt) ? self : ChatHeldPress(id: id, attempts: attempts + [attempt])
    }

    /// Whether a `submission_received` answer proves this press was stored. It needs the same id, a post this press
    /// really made in the conversation it was made for (never the route's conversation alone), and a receipt that
    /// agrees with itself. Anything less is not proof.
    public func verdict(for receipt: ChatSubmissionReceipt) -> Verdict {
        guard receipt.submissionID == id else { return .notProof }
        if let turnID = receipt.turnID, turnID != receipt.sourceTurnID { return .notProof }
        let proven = attempts.contains { attempt in
            guard attempt.kind == receipt.kind, attempt.sessionID == receipt.sessionID else { return false }
            switch attempt.kind {
            case .turn: return receipt.sourceTurnID == receipt.messageID
            case .steer: return attempt.targetTurnID != nil && attempt.targetTurnID == receipt.sourceTurnID
            }
        }
        return proven ? .storedHere(receipt) : .notProof
    }

    /// The notice for a press that stays with its owner because the server's answer did not prove it was stored: nothing
    /// was sent again, and the owner checks Chat before sending it again.
    public static func unprovenCopyKey(placement: ChatFailedRequestPlacement) -> JarvisChatLocalizationKey {
        placement == .backInComposer ? .submissionUnproven : .submissionUnprovenApart
    }
}

/// A held press that went back into the composer, known by the composer's input session, how many edits it had seen and
/// which attachments it held, and never by its words. Pressing Send again keeps the press's id only while the composer is
/// exactly as the press left it; any edit, a replaced draft or different files make it a new press with its own id, so
/// an intentional repeat of the same words is never taken for the first.
public struct ChatPressClaim: Equatable, Sendable {
    public let press: ChatHeldPress
    private let revision: UUID
    private let editCount: Int
    private let attachmentIDs: [UUID]

    public init(press: ChatHeldPress, composer: ComposerDraft, attachmentIDs: [UUID]) {
        self.press = press
        self.revision = composer.revision
        self.editCount = composer.editCount
        self.attachmentIDs = attachmentIDs
    }

    public func holds(composer: ComposerDraft, attachmentIDs: [UUID]) -> Bool {
        composer.revision == revision && composer.editCount == editCount && attachmentIDs == self.attachmentIDs
    }
}

/// What following a reply may change about a request Dan still holds. Following is observation of a conversation: the
/// active-turn list names no submission, so the reply may be another device's turn with the same words, and a request
/// held for its owner (an unconfirmed Send, a failed Steer, text kept apart) keeps its notice and its Retry. A request
/// that dispatched while the lookup ran keeps its recovery, and only a recovery flag with no request behind it is released.
public struct ChatFollowingEffects: Equatable, Sendable {
    public let releasesRecoveryFlag: Bool
    public let mayReplaceNotice: Bool

    public init(holdsFailedRequest: Bool, holdsPendingRequest: Bool = false) {
        releasesRecoveryFlag = !holdsPendingRequest
        mayReplaceNotice = !holdsFailedRequest
    }
}
