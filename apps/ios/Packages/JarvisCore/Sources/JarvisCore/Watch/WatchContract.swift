import Foundation

public enum WatchLimits {
    public static let wireBytes = 64_000
    // Data is base64-encoded inside JSON, so leave room for envelope expansion.
    public static let payloadBytes = 40_000
    public static let dictationBytes = 2_880_000
    public static let dictationDuration: Duration = .seconds(60)
    public static let dictationRequestTimeout: Duration = .seconds(100)
    public static let dictationFinishTimeout: Duration = .seconds(105)
    public static let dictationWatchTimeout: Duration = .seconds(110)
    public static func displayText(_ text: String, maximumBytes: Int = 16_000, notice: String = "… Full reply on iPhone.") -> String {
        guard text.utf8.count > maximumBytes else { return text }
        var bytes = Array(text.utf8.prefix(maximumBytes))
        while !bytes.isEmpty, String(bytes: bytes, encoding: .utf8) == nil { bytes.removeLast() }
        return (String(bytes: bytes, encoding: .utf8) ?? "") + notice
    }

    public static func voiceTextChunks(_ text: String) -> [String] {
        var chunks: [String] = []
        var chunk = ""
        var byteCount = 0
        for scalar in text.unicodeScalars {
            let size = scalar.utf8.count
            if byteCount + size > 4_000 {
                chunks.append(chunk)
                chunk = ""
                byteCount = 0
            }
            chunk.unicodeScalars.append(scalar)
            byteCount += size
        }
        chunks.append(chunk)
        return chunks
    }
}

public enum WatchCodec {
    public static func encode<T: Encodable>(_ value: T) throws -> Data {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.withoutEscapingSlashes, .sortedKeys]
        let data = try encoder.encode(value)
        guard data.count < WatchLimits.wireBytes else { throw WatchFailure.invalidRequest }
        return data
    }
}

/// Allow-listed paired-device operations. Credentials use a separate Keychain-only channel.
public enum WatchAction: String, Codable, Sendable {
    case snapshot, history, sendTurn, tasks, workouts, lifts, saveLift, deleteLift, captureLift, logWorkout
    /// A Chat turn about one Home message. Its own action, so an iPhone without it refuses the whole request instead
    /// of sending the words as ordinary Chat.
    case sendHomeTurn
    case dashboard, brief, agenda, bodyFat, notes, note
    case createWatchTask, updateWatchTask, completeWatchTask
    case answerReminder
    case respondToNotification
    case startVoice, voiceHeartbeat, audio, muteVoice, playbackCompleted, endVoice
    case startDictation, dictationAudio, finishDictation, cancelDictation
}

public struct WatchRequest: Codable, Equatable, Sendable {
    public var version = 1
    public var id: UUID
    public var action: WatchAction
    public var text: String?
    public var itemID: String?
    public var data: Data?
    public var flag: Bool?
    public var sequence: UInt64?
    public init(action: WatchAction, text: String? = nil, itemID: String? = nil, data: Data? = nil, flag: Bool? = nil, id: UUID = UUID(), sequence: UInt64? = nil) {
        self.id = id; self.action = action; self.text = text; self.itemID = itemID; self.data = data; self.flag = flag; self.sequence = sequence
    }
    public var isValid: Bool {
        version == 1 && (sequence == nil || action == .audio) && (text?.utf8.count ?? 0) <= 8_000 && (itemID?.utf8.count ?? 0) <= 200 &&
        (data?.count ?? 0) <= WatchLimits.payloadBytes &&
            ((action != .sendTurn && action != .sendHomeTurn) || !(text ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty) &&
            (action != .sendHomeTurn || homeMessage != nil) &&
            (action != .createWatchTask || createWatchTaskRequest != nil) &&
            (action != .updateWatchTask || updateWatchTaskRequest != nil) &&
            (action != .completeWatchTask || completionWatchTask != nil) &&
            (action != .answerReminder || reminder != nil) &&
            (action != .respondToNotification || notificationResponse != nil) &&
            (action != .captureLift || liftCapture != nil) &&
            (action != .logWorkout || sessionInput != nil) && validDictation
    }

    private var validDictation: Bool {
        switch action {
        case .startDictation:
            return text == nil && itemID == nil && data == nil && flag == nil
        case .dictationAudio:
            guard text == nil, flag == nil, let itemID, UUID(uuidString: itemID) != nil,
                  let data, !data.isEmpty, data.count.isMultiple(of: 2) else { return false }
            return true
        case .finishDictation, .cancelDictation:
            return text == nil && flag == nil && data == nil && itemID.flatMap(UUID.init(uuidString:)) != nil
        default:
            return true
        }
    }
}

/// No stored Watch task, row index or title can substitute for the occurrence from the mirrored notification.
public extension WatchRequest {
    static func answerReminder(_ action: JarvisReminderAction, session: UUID) throws -> Self {
        .init(action: .answerReminder, text: action.decision.rawValue, itemID: action.id, data: try WatchCodec.encode(session))
    }

    static func respond(to action: JarvisNotificationAction, session: UUID, confirmDelete: Bool = false) throws -> Self {
        .init(action: .respondToNotification, itemID: session.uuidString,
              data: try WatchCodec.encode(action), flag: confirmDelete)
    }

    func response(for session: UUID) -> JarvisNotificationAction? {
        guard itemID == session.uuidString else { return nil }
        return notificationResponse
    }

    private var notificationResponse: JarvisNotificationAction? {
        guard action == .respondToNotification, let itemID, UUID(uuidString: itemID) != nil,
              text == nil, sequence == nil, let flag, let data,
              let value = try? JSONDecoder().decode(JarvisNotificationAction.self, from: data) else { return nil }
        if flag, case .undo = value { return value }
        return flag ? nil : value
    }

    func reminder(for session: UUID) -> JarvisReminderAction? {
        guard let reminder, reminder.session == session else { return nil }
        return reminder.action
    }

    private var reminder: (session: UUID, action: JarvisReminderAction)? {
        guard action == .answerReminder, flag == nil, sequence == nil,
              let itemID, let text, let decision = JarvisReminderAction.Decision(rawValue: text),
              let tap = JarvisReminderAction(occurrence: itemID, decision: decision),
              let data, data.count <= 64, let session = try? JSONDecoder().decode(UUID.self, from: data)
        else { return nil }
        return (session, tap)
    }
}

/// A Watch Chat turn about one exact Home message ("tell me more", "yes, do that"). The iPhone sends it with that id
/// and revision, for the sign-in whose copy showed it, or not at all.
public extension WatchRequest {
    private struct HomeMessage: Codable { let id: String; let revision: String; let account: String }

    /// `account` is the sign-in of the copy that showed the message (`WatchHomeBriefing.section.value?.account`). A copy
    /// that names none cannot be followed up.
    static func sendTurn(_ text: String, about message: JarvisHomeBriefingRef, account: String?) throws -> WatchRequest {
        guard let account, !account.isEmpty else { throw WatchFailure.messageChanged }
        return .init(action: .sendHomeTurn, text: text,
                     data: try WatchCodec.encode(HomeMessage(id: message.id, revision: message.revision, account: account)))
    }

    private var homeContext: HomeMessage? {
        guard action == .sendHomeTurn, let data, let value = try? JSONDecoder().decode(HomeMessage.self, from: data),
              [value.id, value.revision, value.account].allSatisfy({ !$0.isEmpty && $0.utf16.count <= 128 })
        else { return nil }
        return value
    }

    var homeMessage: JarvisHomeBriefingRef? {
        homeContext.map { JarvisHomeBriefingRef(id: $0.id, revision: $0.revision) }
    }

    var homeAccount: String? { homeContext?.account }
}

/// The iPhone's side of a Watch Chat turn. A turn about a Home message goes with exactly that id and revision, only
/// while the iPhone's sign-in is the one whose copy showed it; it is never sent as ordinary Chat instead.
public enum WatchChatTurn {
    /// `account` is the iPhone's sign-in now. It is checked before `session` gives the Chat session, again after it and
    /// once more as the request leaves, so a sign-out or another sign-in during any of those waits sends nothing.
    @MainActor
    public static func send(
        _ request: WatchRequest, through chat: JarvisChatClient,
        account: @escaping @MainActor @Sendable () -> String?, session: @MainActor () async throws -> String
    ) async throws -> AsyncThrowingStream<ChatEvent, any Error> {
        try require(request, signedInAs: account())
        let sessionId = try await session()
        try require(request, signedInAs: account())
        var beforeSend: (@Sendable () async throws -> Void)?
        if request.action == .sendHomeTurn {
            beforeSend = { try await require(request, signedInAs: account()) }
        }
        do {
            return try await chat.sendTurn(
                sessionId: sessionId, text: request.text ?? "", homeBriefingRef: request.homeMessage,
                beforeSend: beforeSend)
        } catch let error as JarvisChatClientError where error.homeFollowUpRefusal != nil {
            throw WatchFailure.messageChanged
        }
    }

    @MainActor
    private static func require(_ request: WatchRequest, signedInAs account: String?) throws {
        guard request.action == .sendHomeTurn else { return }
        guard let expected = request.homeAccount else { throw WatchFailure.invalidRequest }
        guard expected == account else { throw WatchFailure.messageChanged }
    }

    /// What the Watch is told when a reply fails, from the server's code or the error the stream threw.
    public static func failure(code: String?) -> WatchFailure {
        code.flatMap(ChatHomeFollowUpRefusal.init(rawValue:)) != nil ? .messageChanged : .failed
    }

    public static func failure(for error: any Error) -> WatchFailure {
        (error as? JarvisChatClientError)?.homeFollowUpRefusal != nil ? .messageChanged : .failed
    }
}

public struct WatchVoiceSequence: Sendable {
    public private(set) var last: UInt64?
    private let streamID: UUID?
    public init(streamID: UUID? = nil) { self.streamID = streamID }
    public mutating func accept(_ sequence: UInt64?, streamID: String? = nil) -> Bool {
        if let expected = self.streamID {
            guard streamID == expected.uuidString, sequence != nil else { return false }
        }
        guard let sequence else { return last == nil }
        guard last.map({ sequence > $0 }) ?? true else { return false }
        last = sequence
        return true
    }
}

public struct WatchVoiceBackpressure: Sendable {
    public private(set) var drops = 0
    private var lastProgress: Date
    private var probedStall = false
    public init(now: Date) { lastProgress = now }
    public mutating func progressed(at now: Date) { lastProgress = now }
    public mutating func dropped() { drops += 1 }
    public mutating func acknowledgedAudio(at now: Date) {
        progressed(at: now)
        probedStall = false
    }
    public mutating func beginStallProbe() -> Bool {
        guard !probedStall else { return false }
        probedStall = true
        return true
    }
    public func stalled(at now: Date) -> Bool { now.timeIntervalSince(lastProgress) >= 5 }
}

public enum WatchFailure: String, Error, Codable, Sendable {
    case unavailable, healthUnavailable, signInRequired, network, credentialStorage, dictationSetup, invalidRequest, failed, busy
    /// A turn about a Home message the server no longer has; nothing was sent.
    case messageChanged
    public var message: String {
        switch self {
        case .messageChanged: "That Home message changed or is gone. Open the current one first."
        case .unavailable: "Connect to your iPhone and open Jarvis."
        case .healthUnavailable: "Health history is unavailable. Try again on your iPhone."
        case .signInRequired: "Sign in to Jarvis on your iPhone."
        case .network: "Network or service unavailable. Check your connection and try again."
        case .credentialStorage: "Secure dictation credentials are unavailable. Restart Jarvis on your Watch."
        case .dictationSetup: "iPhone unavailable. Open Jarvis on your iPhone to set up direct dictation."
        case .invalidRequest: "Check the entered values."
        case .failed: "The request failed. Check your iPhone before trying again."
        case .busy: "A request is already running."
        }
    }
}

public struct WatchReply: Codable, Sendable {
    public var version = 1
    public var id: UUID
    public var data: Data?
    public var failure: WatchFailure?
    public var taskError: WatchTaskMutationFailure?
    public var voicePipeline: Bool?
    /// The data leaves something out: for Workouts, the iPhone could not read Apple Health.
    public var partial: Bool?
    /// Opaque sign-in scope of the paired phone that answered a live dashboard read.
    public var reminderSession: UUID?
    public init(id: UUID, data: Data? = nil, failure: WatchFailure? = nil, taskError: WatchTaskMutationFailure? = nil, voicePipeline: Bool? = nil, partial: Bool? = nil) {
        self.id = id; self.data = data; self.failure = failure; self.taskError = taskError; self.voicePipeline = voicePipeline
        self.partial = partial
    }

    /// The Watch signs itself out on `signInRequired`, so the iPhone says it only while it holds no sign-in. Otherwise
    /// the request was refused for a replaced one: it failed, and it is not sent again.
    public func answering(holdingSignIn: @autoclosure () -> Bool) -> WatchReply {
        guard failure == .signInRequired, holdingSignIn() else { return self }
        var reply = self
        reply.failure = .failed
        return reply
    }
}

public struct WatchEvent: Codable, Sendable {
    public var version = 2
    public enum Kind: String, Codable, Sendable { case chatDelta, chatDone, chatError, voiceState, voiceAudio, voiceTranscript, voiceUserTranscript, voiceUserTranscriptDelta, interrupt }
    public var deliveryID: UUID
    public var kind: Kind
    public var requestID: UUID
    public var text: String?
    public var responseID: String?
    public var muted: Bool?
    public var marksPlaybackEnd: Bool { kind == .voiceState && text == "Playback finished" }

    public init(
        _ kind: Kind,
        requestID: UUID,
        text: String? = nil,
        responseID: String? = nil,
        muted: Bool? = nil,
        deliveryID: UUID = UUID()
    ) {
        self.deliveryID = deliveryID
        self.kind = kind
        self.requestID = requestID
        self.text = text
        self.responseID = responseID
        self.muted = muted
    }
}

public enum WatchEventScheduling {
    /// Pack adjacent unsent fragments without crossing a response, caption or playback boundary.
    public static func appendVoiceFragment(_ next: WatchEvent, to last: inout WatchEvent) -> Bool {
        guard last.kind == next.kind, last.requestID == next.requestID, last.responseID == next.responseID,
              let first = last.text, let second = next.text else { return false }
        switch next.kind {
        case .voiceAudio:
            guard var pcm = Data(base64Encoded: first), let more = Data(base64Encoded: second),
                  pcm.count + more.count <= 24_000 else { return false }
            pcm.append(more)
            last.text = pcm.base64EncodedString()
        case .voiceTranscript, .voiceUserTranscriptDelta:
            guard next.responseID != nil, first.utf8.count + second.utf8.count <= 4_000 else { return false }
            last.text = first + second
        default:
            return false
        }
        return true
    }

    public static func isBarrier(_ event: WatchEvent) -> Bool {
        event.kind != .voiceAudio && event.kind != .voiceTranscript
    }

    public static func isCancelledFragment(_ event: WatchEvent, by interrupt: WatchEvent) -> Bool {
        interrupt.kind == .interrupt && !isBarrier(event) && event.requestID == interrupt.requestID &&
            (interrupt.responseID == nil || event.responseID == interrupt.responseID)
    }

    /// Audio and its own captions can travel together. Only one caption is awaiting a receipt,
    /// so a lost receipt can be retried before the next text fragment is applied.
    public static func nextDeliveryIndex(in queue: [WatchEvent], inFlight: [WatchEvent]) -> Int? {
        guard !queue.isEmpty else { return nil }
        guard let active = inFlight.first else { return 0 }
        guard !isBarrier(active) else { return nil }
        let sendingCaption = inFlight.contains { $0.kind == .voiceTranscript }
        for (index, event) in queue.enumerated() {
            guard !isBarrier(event), event.requestID == active.requestID,
                  event.responseID == active.responseID else { break }
            if event.kind == .voiceAudio || !sendingCaption { return index }
        }
        return nil
    }
}

/// A wire envelope keeps unsolicited streaming updates separate from request/reply traffic.
public enum WatchWire: Codable, Sendable { case request(WatchRequest), event(WatchEvent) }

public struct WatchHealthSnapshot: Codable, Equatable, Sendable {
    public var version = 1
    public var generatedAt: Date
    public var dayStart: Date
    public var weekStart: Date
    public var steps: Int?
    /// A complete training-target read makes nil an explicit clear. Old phones omit this field.
    public var trainingTargetsRead: Bool?
    public var stepGoal: Int?
    public var hourlySteps: [Int]?
    /// When the steps were measured, if later than `generatedAt` (a read on the Watch itself).
    public var stepsAt: Date?
    public var gym: Int?
    public var gymGoal: Int?
    public var runs: Int?
    public var runGoal: Int?
    public var dailyKcal: Int?
    public var weeklyKcal: Int?
    public var tasksToday: Int?
    /// True when the iPhone could not read Apple Health, so `gym` and `runs` were not updated.
    public var trainingIncomplete: Bool?
    /// The server's task counts for the ring. Nil when they could not be read; never zero in that case.
    public var taskSummary: JarvisTaskTodaySummary?
    /// This week's steps from Monday, by `yyyy-MM-dd`, for the step catch-up.
    public var weekSteps: [String: Int]?
    /// The newest iPhone read folded in. Retained values keep their own age in `generatedAt`, so this is what keeps a
    /// late, older read from replacing newer counts.
    public var newestReadAt: Date?

    public func accepts(_ incoming: WatchHealthSnapshot) -> Bool {
        incoming.generatedAt >= (newestReadAt ?? generatedAt)
    }
    public init(now: Date = Date(), calendar: Calendar = .current) {
        generatedAt = now; dayStart = calendar.startOfDay(for: now)
        weekStart = calendar.dateInterval(of: .weekOfYear, for: now)?.start ?? dayStart
    }
    public func expiresAt(calendar: Calendar = .current) -> Date {
        let ageLimit = generatedAt.addingTimeInterval(900)
        let midnight = calendar.date(byAdding: .day, value: 1, to: dayStart) ?? ageLimit
        return min(ageLimit, midnight)
    }
    public func isCurrent(at now: Date, calendar: Calendar = .current) -> Bool {
        version == 1 && now.timeIntervalSince(generatedAt) >= 0 && now.timeIntervalSince(generatedAt) < 900 && calendar.isDate(now, inSameDayAs: dayStart)
    }
    public var cumulativeSteps: [Int] {
        var total = 0
        return (hourlySteps ?? []).map { total += max(0, $0); return total }
    }
}

public struct WatchLiftInput: Codable, Equatable, Sendable {
    public var submissionID: UUID
    public var exercise: String
    public var kilograms: Double
    public var reps: Int
    public var sets: Int
    public init(submissionID: UUID = UUID(), exercise: String, kilograms: Double, reps: Int, sets: Int) {
        self.submissionID = submissionID; self.exercise = exercise; self.kilograms = kilograms; self.reps = reps; self.sets = sets
    }
    /// Reject unsupported/corrupt reads instead of clamping and overwriting saved values.
    public init?(record: [String: JSONValue]) {
        guard case .string(let name)? = record["exerciseName"],
              case .number(let weight)? = record["weightKg"],
              case .number(let repCount)? = record["reps"],
              case .number(let setCount)? = record["sets"],
              (1...1000).contains(repCount), (1...100).contains(setCount),
              repCount.rounded() == repCount, setCount.rounded() == setCount else { return nil }
        self.init(exercise: name, kilograms: weight, reps: Int(repCount), sets: Int(setCount))
        guard isValid else { return nil }
    }
    public var isValid: Bool {
        JarvisLiftDraft(idempotencyKey: submissionID, exerciseName: exercise,
                        weightKg: kilograms, reps: reps, sets: sets).isValid
    }
}

/// One edit of the waiting draft: the words the editor opens with, tied to the composer that held them.
public struct WatchDraftEdit: Equatable, Identifiable, Sendable {
    public let id: UUID
    public let text: String
}

/// Dictation never submits a message. Failed sends preserve the draft for manual recovery.
public struct WatchComposer: Equatable, Sendable {
    public var draft = ""
    public private(set) var sending = false
    /// New on Delete and with a new composer at sign-out, so an edit begun before either cannot write back.
    private var generation = UUID()
    public init() {}
    public mutating func appendDictation(_ text: String) {
        draft = draft.isEmpty ? text : draft + " " + text
    }
    public func editDraft() -> WatchDraftEdit? {
        guard !sending, !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
        return WatchDraftEdit(id: generation, text: draft)
    }
    /// Done: the edited words replace the draft, without sending. Dropped if that draft is gone, changed or being sent.
    @discardableResult
    public mutating func save(_ text: String, from edit: WatchDraftEdit) -> Bool {
        guard stillHolds(edit) else { return false }
        draft = text
        return true
    }
    /// Delete: the unsent draft only.
    @discardableResult
    public mutating func discard(_ edit: WatchDraftEdit) -> Bool {
        guard stillHolds(edit) else { return false }
        draft = ""
        generation = UUID()
        return true
    }
    private func stillHolds(_ edit: WatchDraftEdit) -> Bool {
        !sending && edit.id == generation && draft == edit.text
    }
    public mutating func beginSend() -> String? {
        let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !sending, !text.isEmpty, text.utf8.count <= 8_000 else { return nil }
        sending = true; return text
    }
    public mutating func finishSend(success: Bool) { sending = false; if success { draft = "" } }

    /// Resends a message that failed earlier. It never reads the draft, so editing the draft cannot change what is resent.
    public mutating func beginResend() -> Bool {
        guard !sending else { return false }
        sending = true; return true
    }
    /// A resend clears the draft only when the draft is that same message, not text typed since.
    public mutating func finishResend(text: String, success: Bool) {
        sending = false
        if success, draft.trimmingCharacters(in: .whitespacesAndNewlines) == text { draft = "" }
    }

    /// Idle reachability changes are connection status, not interrupted user actions.
    /// An acknowledged send can still have an in-flight response; never recreate its cleared draft.
    public mutating func handleConnectionLoss(hasInFlightTurn: Bool, hasVoiceSession: Bool) -> Bool {
        guard sending || hasInFlightTurn || hasVoiceSession else { return false }
        sending = false
        return true
    }
}

/// A message the iPhone did not confirm. It keeps the request that failed, so Retry sends the same request id and the
/// iPhone's duplicate check (`JarvisWatchBridge`) cannot run one message twice.
public struct WatchUnsentTurn: Equatable, Sendable {
    public let messageID: String
    public let request: WatchRequest
    public init(messageID: String, request: WatchRequest) {
        self.messageID = messageID; self.request = request
    }
    public var text: String { request.text ?? "" }
}

public struct WatchHistoryMessage: Codable, Sendable {
    public var id: String
    public var role: ConversationRole
    public var text: String
    public init(id: String, role: ConversationRole, text: String) {
        self.id = id
        self.role = role
        self.text = WatchLimits.displayText(text, maximumBytes: WatchLimits.payloadBytes / 2)
    }
}
