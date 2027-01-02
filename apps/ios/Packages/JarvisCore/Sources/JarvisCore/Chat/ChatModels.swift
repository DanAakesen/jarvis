import Foundation

public enum ChatLanguage: String, Codable, Equatable, Sendable {
    case da
    case en
}

public enum ConversationChannel: String, Codable, Equatable, Sendable {
    case chat
    case voice
}

public enum ConversationRole: String, Codable, Equatable, Sendable {
    case dan
    case jarvis
}

public enum ChatAttachmentLimits {
    public static let maximumCount = 5
    public static let maximumFileBytes = 20 * 1024 * 1024
    public static let maximumImageBytes = 10 * 1024 * 1024
}

public struct ChatSession: Codable, Equatable, Sendable {
    public let id: String
    public let channel: ConversationChannel
    public let language: ChatLanguage
    public let runtimeTest: ChatRuntimeTest?

    public init(id: String, channel: ConversationChannel, language: ChatLanguage, runtimeTest: ChatRuntimeTest? = nil) {
        self.id = id
        self.channel = channel
        self.language = language
        self.runtimeTest = runtimeTest
    }
}

public struct ChatMessage: Codable, Equatable, Sendable {
    public let id: String
    public let sessionId: String
    public let role: ConversationRole
    public let text: String
    public let model: String?
    public let at: String
    /// Structured content saved with an assistant reply.
    public let blocks: [ChatBlock]
    /// Optional server-attached native navigation/context links bound to confirmed blocks on this reply.
    public let nativeResults: [ChatNativeResult]
    /// The press id the server stored this message under, when it echoes one. An older backend sends none, and a
    /// malformed echo is read as none: a stored message is never dropped for it.
    public let submissionId: ChatSubmissionID?
    public let replyToTurnId: String?
    /// The running turn's first message, on the message a Steer stored.
    public let sourceTurnId: String?
    /// The stream sent this saved reply without its blocks and native results; History has them under the same id.
    public let detailOmitted: Bool

    private enum CodingKeys: String, CodingKey {
        case id, sessionId, role, text, model, at, blocks, nativeResults, submissionId, sourceTurnId, replyToTurnId
        case detailOmitted
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = try container.decode(String.self, forKey: .id)
        sessionId = try container.decode(String.self, forKey: .sessionId)
        role = try container.decode(ConversationRole.self, forKey: .role)
        text = try container.decode(String.self, forKey: .text)
        model = try container.decodeIfPresent(String.self, forKey: .model)
        at = try container.decode(String.self, forKey: .at)
        submissionId = try? container.decodeIfPresent(ChatSubmissionID.self, forKey: .submissionId)
        sourceTurnId = try? container.decodeIfPresent(String.self, forKey: .sourceTurnId)
        replyToTurnId = try? container.decodeIfPresent(String.self, forKey: .replyToTurnId)
        detailOmitted = (try? container.decodeIfPresent(Bool.self, forKey: .detailOmitted)) ?? false
        blocks = ChatBlock.decodeLossy(from: container, forKey: .blocks)
        nativeResults = ChatNativeResult.decodeLossy(
            from: container, forKey: .nativeResults, role: role, blocks: blocks
        )
    }
}

public struct ChatFoodInvitation: Codable, Equatable, Sendable {
    public let id: String
    public let summary: String
    public let expiresAt: String
}

public struct ChatTurnFailure: Codable, Equatable, Sendable {
    public let code: String?
    public let message: String?

    enum CodingKeys: String, CodingKey {
        case code
        case message = "error"
    }
}

public enum ChatEvent: Equatable, Sendable {
    /// Local transport state; never included in the replayed server event sequence.
    case connectionState(ChatConnectionState)
    case user(ChatMessage)
    case delta(text: String)
    case acknowledgment(text: String)
    case commentary(text: String)
    case toolActivity(ChatToolActivity)
    case progress(ChatProgress)
    case foodInvitation(ChatFoodInvitation?)
    case continued(ChatMessage)
    case interrupted(ChatMessage)
    case superseded(messageID: String)
    case done(ChatMessage)
    case error(ChatTurnFailure)
    case unknown(name: String, data: String)
}

public enum ChatConnectionState: Equatable, Sendable {
    case reconnecting
    case connected
}

public struct ActiveChatTurn: Codable, Equatable, Hashable, Sendable {
    public let sessionId: String
    public let messageId: String
    /// The press that opened this turn, when the server names it (owner only, lowercase). It is never proof of a later
    /// Steer, and a missing or unreadable value only means the server does not say.
    public let submissionId: ChatSubmissionID?

    private enum CodingKeys: String, CodingKey { case sessionId, messageId, submissionId }

    public init(sessionId: String, messageId: String, submissionId: ChatSubmissionID? = nil) {
        self.sessionId = sessionId
        self.messageId = messageId
        self.submissionId = submissionId
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        sessionId = try container.decode(String.self, forKey: .sessionId)
        messageId = try container.decode(String.self, forKey: .messageId)
        submissionId = try? container.decodeIfPresent(ChatSubmissionID.self, forKey: .submissionId)
    }

    /// A turn is the same turn however it was named, so the submission id is evidence about it and not part of it.
    public static func == (lhs: ActiveChatTurn, rhs: ActiveChatTurn) -> Bool {
        lhs.sessionId == rhs.sessionId && lhs.messageId == rhs.messageId
    }

    public func hash(into hasher: inout Hasher) {
        hasher.combine(sessionId)
        hasher.combine(messageId)
    }
}

public enum ActiveChatTurnSelection {
    public static func select(
        turns: [ActiveChatTurn],
        forSessionID sessionID: String?,
        excluding excludedTurns: Set<ActiveChatTurn> = [],
        allowDifferentSessionFallback: Bool = false
    ) -> ActiveChatTurn? {
        let candidates = excludedTurns.isEmpty
            ? turns
            : turns.filter { !excludedTurns.contains($0) }
        guard let sessionID else {
            return candidates.first
        }
        if let matchingTurn = candidates.first(where: { $0.sessionId == sessionID }) {
            return matchingTurn
        }
        return allowDifferentSessionFallback ? candidates.first : nil
    }
}

public enum ChatToolOutcome: String, Codable, Equatable, Sendable {
    case ok
    case refused
    case error
}

public struct ChatHistoryToolCall: Codable, Equatable, Sendable {
    public let id: String
    public let tool: String
    public internal(set) var activityId: String? = nil
    public internal(set) var itemNames: [String]? = nil
    public internal(set) var incomplete: Bool? = nil
    public internal(set) var startedAt: Double? = nil
    public internal(set) var endedAt: Double? = nil
    public let outcome: ChatToolOutcome
    public internal(set) var outcomeUnknown: Bool? = nil
    public internal(set) var status: String? = nil
    public let taskId: String?
    public let artifactId: String?
}

public struct ChatAttachmentDescriptor: Codable, Equatable, Sendable {
    public enum Status: String, Codable, Equatable, Sendable {
        case uploaded
        case ready
        case failed
    }

    public let id: String
    public let name: String
    public let contentType: String
    public let size: Int
    public let status: Status
}

public struct ChatHistoryAttachment: Codable, Equatable, Sendable {
    public let id: String
    public let name: String
    public let contentType: String
    public let size: Int

    public init(id: String, name: String, contentType: String, size: Int) {
        self.id = id
        self.name = name
        self.contentType = contentType
        self.size = size
    }
}

/// The kind of press the server stored a message for. Chat's two routes and a typed Voice press are told apart here and
/// owned by their own receipts (`ChatSubmissionReceipt`, `VoicePressReceipt`); a kind a newer server adds decodes as
/// `.other`, so it can never hide a message or its page.
public enum ChatStoredSubmissionKind: Equatable, Sendable, Codable {
    case turn
    case steer
    case voice
    case other(String)

    public init(wire: String) {
        switch wire {
        case "turn": self = .turn
        case "steer": self = .steer
        case "voice": self = .voice
        default: self = .other(wire)
        }
    }

    public var wire: String {
        switch self {
        case .turn: "turn"
        case .steer: "steer"
        case .voice: "voice"
        case .other(let wire): wire
        }
    }

    /// The Chat press kind, or nil for anything Chat does not own.
    public var chatKind: ChatSubmissionReceipt.Kind? {
        switch self {
        case .turn: .turn
        case .steer: .steer
        case .voice, .other: nil
        }
    }

    public init(from decoder: Decoder) throws {
        self.init(wire: try decoder.singleValueContainer().decode(String.self))
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(wire)
    }
}

/// What the server records about a typed Voice press whose words were stored but never handed to the model. Only the
/// server's own positive record counts, and only for the one press that carries it: an absent field means the server does
/// not say (an older service, or a press it has no record for), never that the words reached the model, and any value
/// this build does not know decodes as absent.
public enum ChatStoredSubmissionDispatch: String, Equatable, Sendable, Codable {
    case undispatched
}

public struct ChatHistoryMessage: Codable, Equatable, Sendable {
    public let id: String
    public let sessionId: String
    public let channel: ConversationChannel
    public let language: ChatLanguage
    public let role: ConversationRole
    public let text: String
    public let model: String?
    public let replyToTurnId: String?
    public let interrupted: Bool
    public let voiceMinutes: Double?
    public let at: String
    public let toolCalls: [ChatHistoryToolCall]
    public let attachments: [ChatHistoryAttachment]
    public let blocks: [ChatBlock]
    public let nativeResults: [ChatNativeResult]
    /// What the server stored about the press that wrote this message (owner only). Each field is read on its own and
    /// an unreadable one is simply absent, so a newer value can never hide the message or its page.
    public let submissionId: ChatSubmissionID?
    public let submissionKind: ChatStoredSubmissionKind?
    public let sourceTurnId: String?
    public let submissionDispatch: ChatStoredSubmissionDispatch?
    /// A stored transcript of something Jarvis said in a Live call. Presentation only: it proves nothing was heard.
    public let liveSpeech: Bool

    private enum CodingKeys: String, CodingKey {
        case id, sessionId, channel, language, role, text, model, replyToTurnId, interrupted, voiceMinutes, at, toolCalls, attachments, blocks, nativeResults
        case submissionId, submissionKind, sourceTurnId, submissionDispatch, liveSpeech
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = try container.decode(String.self, forKey: .id)
        sessionId = try container.decode(String.self, forKey: .sessionId)
        channel = try container.decode(ConversationChannel.self, forKey: .channel)
        language = try container.decode(ChatLanguage.self, forKey: .language)
        role = try container.decode(ConversationRole.self, forKey: .role)
        text = try container.decode(String.self, forKey: .text)
        model = try container.decodeIfPresent(String.self, forKey: .model)
        replyToTurnId = try container.decodeIfPresent(String.self, forKey: .replyToTurnId)
        interrupted = try container.decode(Bool.self, forKey: .interrupted)
        voiceMinutes = try container.decodeIfPresent(Double.self, forKey: .voiceMinutes)
        at = try container.decode(String.self, forKey: .at)
        toolCalls = try container.decode([ChatHistoryToolCall].self, forKey: .toolCalls)
        attachments = try container.decode([ChatHistoryAttachment].self, forKey: .attachments)
        blocks = ChatBlock.decodeLossy(from: container, forKey: .blocks)
        nativeResults = ChatNativeResult.decodeLossy(
            from: container, forKey: .nativeResults, role: role, blocks: blocks
        )
        submissionId = try? container.decodeIfPresent(ChatSubmissionID.self, forKey: .submissionId)
        submissionKind = (try? container.decodeIfPresent(String.self, forKey: .submissionKind))
            .map(ChatStoredSubmissionKind.init(wire:))
        sourceTurnId = try? container.decodeIfPresent(String.self, forKey: .sourceTurnId)
        submissionDispatch = (try? container.decodeIfPresent(String.self, forKey: .submissionDispatch))
            .flatMap(ChatStoredSubmissionDispatch.init(rawValue:))
        liveSpeech = (try? container.decodeIfPresent(Bool.self, forKey: .liveSpeech)) ?? false
    }
}

public enum ChatHistoryOrdering {
    public static func ordered(_ messages: [ChatHistoryMessage]) -> [ChatHistoryMessage] {
        messages.sorted(by: isBefore)
    }

    public static func isBefore(_ lhs: ChatHistoryMessage, _ rhs: ChatHistoryMessage) -> Bool {
        if let leftID = UInt64(lhs.id), let rightID = UInt64(rhs.id), leftID != rightID {
            return leftID < rightID
        }
        if lhs.at != rhs.at { return lhs.at < rhs.at }
        return lhs.id < rhs.id
    }
}

public struct ChatHistoryPage: Codable, Equatable, Sendable {
    public enum DispatchedSubmissionStatus: Equatable, Sendable {
        case confirmedComplete(userMessageID: String)
        case acceptedWithoutReply(userMessageID: String)
        case unknown
        case absent
    }

    public let messages: [ChatHistoryMessage]
    public let nextCursor: String?

    public init(messages: [ChatHistoryMessage], nextCursor: String? = nil) {
        self.messages = messages
        self.nextCursor = nextCursor
    }

    public func confirmsReply(toTurn messageID: String, inSession sessionID: String? = nil) -> Bool {
        messages.contains {
            $0.channel == .chat &&
                (sessionID == nil || $0.sessionId == sessionID) &&
                $0.role == .jarvis &&
                !$0.interrupted &&
                $0.replyToTurnId == messageID
        }
    }

    /// Reconciles whether an unacknowledged `POST /turns` actually landed on the server in `sessionID`.
    /// Requires a known non-empty Chat `sessionID` and positive content correlation: exact trimmed text and exact
    /// server attachment ID set equality (including zero attachments `[]`). Ignores Voice, proactive/other channels,
    /// other sessions, and pre-existing `priorMessageIDs`. Returns `.unknown` whenever absence cannot be proved
    /// (missing session, no positive correlation key, or a truncated page that did not reach `priorMessageIDs`).
    public func dispatchedSubmissionStatus(
        sessionID: String?,
        submittedText: String,
        submittedAttachmentIDs: [String] = [],
        priorMessageIDs: Set<String>
    ) -> DispatchedSubmissionStatus {
        guard let sessionID, !sessionID.isEmpty else {
            return .unknown
        }
        let normalizedTarget = submittedText.trimmingCharacters(in: .whitespacesAndNewlines)
        let expectedAttachmentIDs = Set(submittedAttachmentIDs)
        guard !normalizedTarget.isEmpty || !submittedAttachmentIDs.isEmpty else {
            return .unknown
        }
        let ordered = ChatHistoryOrdering.ordered(messages.filter { message in
            message.channel == .chat && message.sessionId == sessionID
        })
        let matchedRequest = ordered.last { message in
            guard message.role == .dan, !priorMessageIDs.contains(message.id) else {
                return false
            }
            let textMatches = message.text.trimmingCharacters(in: .whitespacesAndNewlines) == normalizedTarget
            guard textMatches else { return false }
            guard message.attachments.count == submittedAttachmentIDs.count else {
                return false
            }
            return Set(message.attachments.map(\.id)) == expectedAttachmentIDs
        }
        guard let matchedRequest else {
            let reachedPriorWatermark = nextCursor == nil ||
                (!priorMessageIDs.isEmpty && ordered.contains { priorMessageIDs.contains($0.id) })
            return reachedPriorWatermark ? .absent : .unknown
        }
        if confirmsReply(toTurn: matchedRequest.id, inSession: sessionID) {
            return .confirmedComplete(userMessageID: matchedRequest.id)
        }
        return .acceptedWithoutReply(userMessageID: matchedRequest.id)
    }

    /// In an isolated test, the next Dan message bounds what could be this request's reply.
    public func confirmsTestReply(to messageID: String, sessionID: String) -> Bool {
        let rows = ChatHistoryOrdering.ordered(messages.filter { $0.sessionId == sessionID && $0.channel == .chat })
        guard let request = rows.firstIndex(where: { $0.id == messageID && $0.role == .dan }) else { return false }
        return rows.dropFirst(request + 1).prefix { $0.role != .dan }.contains {
            !$0.interrupted && !$0.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        }
    }
}

public struct ChatAttachmentUpload: Sendable, Equatable {
    public let fileName: String
    public let contentType: String
    public let data: Data

    public init(fileName: String, contentType: String, data: Data) {
        self.fileName = fileName
        self.contentType = contentType
        self.data = data
    }
}

/// The server's refusal of a draft revision it has already sent (HTTP 409, code `draft_already_sent`). Nothing was
/// stored for the refused request. `messageId` is present only when the refused revision is the one that was sent, so it
/// names the stored message; a revision older than `sentRevision` has no message of its own. `turnId` is present only
/// when that message started a turn that can still be followed (a steer has none).
///
/// `currentRevision` is present only on a refused composite (`reason: superseded_composite`): a draft revision made by
/// adding a passage to the draft before it, refused because that earlier draft was sent first. Its `sentRevision` is the
/// earlier draft, strictly below `draftRevision`, and `currentRevision` is the draft the server holds now, newer than
/// the refused one. It carries no `messageId` or `turnId` because nothing was stored for it. The message the server
/// names for an older revision (`sentMessageId`) is the newest one sent, not this revision's words, so it is not read.
public struct DraftAlreadySent: Equatable, Sendable {
    public let draftRevision: Int
    public let sentRevision: Int
    public let messageId: String?
    public let sessionId: String?
    public let turnId: String?
    public let currentRevision: Int?

    public var isSupersededComposite: Bool { currentRevision != nil }

    public init(
        draftRevision: Int, sentRevision: Int, messageId: String? = nil, sessionId: String? = nil, turnId: String? = nil,
        currentRevision: Int? = nil
    ) {
        self.draftRevision = draftRevision
        self.sentRevision = sentRevision
        self.messageId = messageId
        self.sessionId = sessionId
        self.turnId = turnId
        self.currentRevision = currentRevision
    }
}

/// Why a turn carrying a Home message was refused: `stale_briefing` (409), `briefing_unavailable` (503), or a server
/// that does not take the reference from this device yet (`invalid_briefing_request`, 400).
public enum ChatHomeFollowUpRefusal: String, Equatable, Sendable {
    case stale = "stale_briefing"
    case unavailable = "briefing_unavailable"
    case unsupported = "invalid_briefing_request"

    /// Sending the same reference again cannot succeed. An unreadable moment passes, so Retry keeps it.
    public var blocksResend: Bool { self != .unavailable }
}

public enum JarvisChatClientError: Error, Equatable, Sendable {
    case draftAlreadySent(DraftAlreadySent)
    /// A Steer the server refused because the reply is still unwinding an acknowledged stop (HTTP 409, code
    /// `turn_stopping`). Nothing was stored and the draft revision was not used, so the text is still the owner's.
    case turnStopping
    /// The server had already stored this exact press (HTTP 409, code `submission_received`). It proves storage only.
    case submissionReceived(ChatSubmissionReceipt)
    /// The server holds this press's id for different words or files (HTTP 409, code `submission_conflict`). It says
    /// nothing about what was stored, so the request stays with its owner.
    case submissionConflict(ChatSubmissionID)
    /// The server would not bind the selected email to this turn (HTTP 409, code `mail_selection_unavailable`).
    /// Nothing was stored; the words and their selection stay with the owner.
    case mailSelectionUnavailable
    case invalidTextLength
    case tooManyAttachments
    case invalidAttachmentIDs
    case invalidScreenContext
    case invalidUpload
    case invalidResponse
    case responseTooLarge
    case turnNotFound
    case reattachTimedOut
    case streamEnded
    case serverEvent(code: String?, message: String?)
    /// A turn that continued a Home message was refused before it started, so nothing was stored or sent.
    case homeFollowUpRefused(ChatHomeFollowUpRefusal)

    public var serverFailure: ChatTurnFailure? {
        guard case let .serverEvent(code, message) = self else { return nil }
        return ChatTurnFailure(code: code, message: message?.isEmpty == false ? message : nil)
    }

    /// A refused Home message, from the answer before the turn or an `error` event in its stream.
    public var homeFollowUpRefusal: ChatHomeFollowUpRefusal? {
        switch self {
        case .homeFollowUpRefused(let refusal): refusal
        case .serverEvent(let code, _): code.flatMap(ChatHomeFollowUpRefusal.init(rawValue:))
        default: nil
        }
    }

    public var draftRefusal: DraftAlreadySent? {
        guard case let .draftAlreadySent(refusal) = self else { return nil }
        return refusal
    }

    public var submissionReceipt: ChatSubmissionReceipt? {
        guard case let .submissionReceived(receipt) = self else { return nil }
        return receipt
    }

    public var isSubmissionConflict: Bool {
        if case .submissionConflict = self { return true }
        return false
    }
}

public struct ReattachPolicy: Sendable {
    public let maximumDuration: Duration
    public let retryInterval: Duration = .seconds(2)

    public init(maximumDuration: Duration = .seconds(15 * 60)) {
        self.maximumDuration = min(max(maximumDuration, .zero), .seconds(15 * 60))
    }
}

public protocol ChatClock: Sendable {
    func now() async -> Duration
    func sleep(for duration: Duration) async throws
}

public struct ContinuousChatClock: ChatClock {
    private let origin = ContinuousClock().now

    public init() {}

    public func now() async -> Duration {
        ContinuousClock().now - origin
    }

    public func sleep(for duration: Duration) async throws {
        try await Task.sleep(for: duration)
    }
}

/// A live frame that travels with a chat turn. `source` tells the model whether the input is a live screen share
/// or a live camera view; it is never sent as a file attachment.
public struct ChatVisualContext: Codable, Equatable, Sendable {
    public let source: VoiceScreenSource
    public let capturedAt: String
    public let question: String?
    public let turnId: String
    public let frameId: String

    public init(source: VoiceScreenSource, capturedAt: String, question: String?, turnId: String, frameId: String) {
        self.source = source
        self.capturedAt = capturedAt
        self.question = question
        self.turnId = turnId
        self.frameId = frameId
    }
}

public struct ChatProgress: Decodable, Equatable, Sendable {
    public enum Phase: String, Decodable, Sendable { case model, tools }
    public let phase: Phase
}
