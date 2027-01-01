import Foundation

/// Registration-scoped switches. A missing list on the wire is a client without interactive categories.
public enum JarvisPushKind: String, CaseIterable, Codable, Hashable, Sendable {
    case needsYou, updates, reminder, factory, reply

    public var title: String {
        switch self {
        case .needsYou: "Needs you"
        case .updates: "Done for you"
        case .reminder: "Reminders"
        case .factory: "Software Factory"
        case .reply: "Replies"
        }
    }

    public var detail: String {
        switch self {
        case .needsYou: "Approvals and questions"
        case .updates: "Actions, briefings and other updates"
        case .reminder: "Tasks when they’re due"
        case .factory: "Builds and work ready to review"
        case .reply: "Chat answers while you’re away"
        }
    }
}

public struct JarvisNotificationQuestion: Codable, Equatable, Identifiable, Sendable {
    public let id: String
    public let sessionId: String
    public let messageId: String
    public let summary: String
    public let options: [String]
    public let expiresAt: String

    public func answer(_ text: String) -> JarvisNotificationAction? {
        guard let id = ChatSubmissionID(id),
              let target = JarvisReplyNotificationTarget(sessionID: sessionId, messageID: messageId)
        else { return nil }
        return .answer(id, target, text)
    }
}

/// A tap carries only the exact identifiers issued with this alert. Typed content never enters UserDefaults.
public enum JarvisNotificationAction: Sendable, Equatable, Codable {
    public static let editable = "jarvis.approval.edit"
    public static let question = "jarvis.question"
    public static let done = "jarvis.done"
    public static let changeID = "jarvis.approval.change"
    public static let answerID = "jarvis.question.answer"
    public static let undoID = "jarvis.done.undo"

    case change(String, String)
    case answer(ChatSubmissionID, JarvisReplyNotificationTarget, String)
    case undo(ChatSubmissionID, JarvisReplyNotificationTarget)

    public var key: String {
        switch self {
        case .change(let id, _): "approval-" + id
        case .answer(let id, _, _): "question-" + id.rawValue
        case .undo(let id, _): "undo-" + id.rawValue
        }
    }

    public init?(category: String, identifier: String, userInfo: [AnyHashable: Any], text: String?) {
        if category == Self.editable, identifier == Self.changeID,
           let id = userInfo["confirmationID"] as? String, JarvisApprovalsClient.validID(id), let text {
            self = .change(id, text)
            return
        }
        guard let target = JarvisReplyNotificationTarget(userInfo: userInfo), target.isProactive else { return nil }
        if category == Self.question, identifier == Self.answerID,
           let raw = userInfo["questionID"] as? String, let id = ChatSubmissionID(raw), let text {
            self = .answer(id, target, text)
        } else if category == Self.done, identifier == Self.undoID,
                  let raw = userInfo["undoID"] as? String, let id = ChatSubmissionID(raw) {
            self = .undo(id, target)
        } else { return nil }
    }
}

public enum JarvisNotificationResult: Sendable, Equatable, Codable {
    case correctionSent, answerSaved, undoPreview(String), undone, unavailable, busy, retryLookup, unverified, invalidText
    public var canRetry: Bool { self == .busy || self == .retryLookup }
    /// False when this answer does not say whether an earlier request landed.
    public var isSettled: Bool { !canRetry && self != .unverified }
    public var message: String {
        switch self {
        case .correctionSent: "Change requested. The original was declined."
        case .answerSaved: "Answer saved in Chat."
        case .undoPreview: "Review the task before deleting it."
        case .undone: "Task creation undone."
        case .unavailable: "This item changed or is no longer waiting. Check Jarvis for the latest."
        case .busy: "Jarvis is still working. Try again shortly."
        case .retryLookup: "Couldn’t check the task. Try again to review it."
        case .unverified: "Couldn’t verify the result. Check Jarvis before trying again."
        case .invalidText: "Check the length of your response and try again."
        }
    }
}

private struct UndoReply: Decodable {
    let status: String
    let task: String?
}

extension JarvisApprovalsClient {
    public func respond(
        to action: JarvisNotificationAction, confirmDelete: Bool = false,
        beforeAnswer: (@Sendable () async throws -> Void)? = nil
    ) async throws -> JarvisNotificationResult {
        switch action {
        case .change(let id, let text):
            guard Self.validID(id) else { throw JarvisApprovalsClientError.invalidConfirmationID }
            let change = text.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !change.isEmpty, change.utf16.count <= 440 else { return .invalidText }
            let response = try await client.performAuthenticatedRequest(
                method: .post, path: ["now", "confirmations", id],
                body: try JSONEncoder().encode(["decision": "change", "text": change]),
                idempotent: false, additionalSuccessStatuses: [404], beforeSend: beforeAnswer
            )
            if response.statusCode == 404 { return .unavailable }
            return response.statusCode == 204 ? .correctionSent : .unverified
        case .answer(let id, let target, let text):
            let answer = text.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !answer.isEmpty, answer.utf16.count <= 20_000 else { return .invalidText }
            // An older server may ignore a new field on a normal turn. Require its live question first.
            let feed = try await pendingConfirmations()
            guard feed.notificationActions == true else { return .unavailable }
            guard let question = feed.questions?.first(where: { id.matches($0.id) }) else {
                return try await storedAnswer(id, target: target, answer: answer)
            }
            guard question.sessionId == target.sessionID, question.messageId == target.messageID else { return .unavailable }
            try Task.checkCancellation()
            do {
                let stream = try await JarvisChatClient(client: client).sendTurn(
                    sessionId: target.sessionID, text: answer, submissionId: id, notificationQuestionId: id,
                    beforeSend: beforeAnswer
                )
                for try await event in stream {
                    guard case .user(let stored) = event else { continue }
                    guard stored.submissionId == id, stored.sessionId == target.sessionID,
                          stored.role == .dan, stored.text == answer else { return .unverified }
                    return .answerSaved
                }
                return try await storedAnswer(id, target: target, answer: answer)
            } catch JarvisChatClientError.streamEnded {
                return try await storedAnswer(id, target: target, answer: answer)
            } catch JarvisChatClientError.submissionReceived(let receipt) {
                guard receipt.kind == .turn, receipt.sessionID == target.sessionID,
                      receipt.submissionID == id else { return .unverified }
                return .answerSaved
            } catch JarvisChatClientError.submissionConflict {
                return .unavailable
            } catch JarvisClientError.httpStatus(404) {
                return .unavailable
            } catch JarvisClientError.httpStatus(409) {
                return .busy
            }
        case .undo(let id, let target):
            let response = try await client.performAuthenticatedRequest(
                method: .post, path: ["now", "actions", id.rawValue, "undo"],
                body: try JSONEncoder().encode([
                    "sessionId": target.sessionID, "messageId": target.messageID,
                    "operation": confirmDelete ? "delete" : "preview"
                ]),
                idempotent: false, additionalSuccessStatuses: [404, 409, 502, 503], beforeSend: beforeAnswer
            )
            guard response.body.count < 64 * 1024, let reply = try? JSONDecoder().decode(UndoReply.self, from: response.body)
            else { return .unverified }
            switch (response.statusCode, reply.status) {
            case (200, "ready") where !confirmDelete:
                guard let task = reply.task, !task.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return .unverified }
                return .undoPreview(task)
            case (200, "undone"): return .undone
            case (404, "gone"), (409, "changed"): return .unavailable
            case (503, "running"): return .busy
            case (503, "retry"): return .retryLookup
            default: return .unverified
            }
        }
    }

    /// Once the Chat write lands the question disappears from Now. A different device could have used the same
    /// question ID for different words, so check the exact stored row as well as the receipt. Never send a new turn.
    private func storedAnswer(_ id: ChatSubmissionID, target: JarvisReplyNotificationTarget,
                              answer: String) async throws -> JarvisNotificationResult {
        guard let expected = StoredSubmissionExpectation(submissionID: id, channel: .chat, kind: .turn,
                                                         sessionID: target.sessionID) else { return .unverified }
        let chat = JarvisChatClient(client: client)
        try Task.checkCancellation()
        switch try await chat.submission(expected) {
        case .unknown(.notFound), .unknown(.conflict): return .unavailable
        case .unknown: return .unverified
        case .stored(let stored):
            try Task.checkCancellation()
            guard let cursor = StoredMessageID.cursorIncluding(stored.messageID) else { return .unverified }
            let page = try await chat.history(limit: 1, before: cursor, sessionId: target.sessionID)
            guard let row = page.messages.first, row.id == stored.messageID, row.role == .dan, row.channel == .chat,
                  row.submissionId == id, row.submissionKind == .turn else { return .unverified }
            return row.text == answer ? .answerSaved : .unavailable
        }
    }
}
