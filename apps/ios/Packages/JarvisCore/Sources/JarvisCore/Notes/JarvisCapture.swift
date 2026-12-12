import Foundation

/// One Dictate capture (#2301) as it is sent to `POST /capture`: exactly the submission id, the words and the time
/// zone. A retry sends this same value, so the server finishes the first capture instead of filing a second one.
public struct JarvisCaptureRequest: Equatable, Sendable {
    public static let maximumLength = 2_000

    public let submissionId: UUID
    public let text: String
    public let timeZone: String

    /// Nil when the words are empty or longer than the server takes.
    public init?(text: String, timeZone: TimeZone = .current, submissionId: UUID = UUID()) {
        let words = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !words.isEmpty, words.count <= Self.maximumLength else { return nil }
        self.submissionId = submissionId
        self.text = words
        self.timeZone = timeZone.identifier
    }

    public func encoded() throws -> Data {
        struct Body: Encodable {
            let submissionId: String
            let text: String
            let timeZone: String
        }
        // Sorted keys, so a retry sends byte-for-byte the same body.
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        return try encoder.encode(Body(submissionId: submissionId.uuidString.lowercased(), text: text, timeZone: timeZone))
    }
}

/// What the server filed: a task, a note, or an order that Jarvis has started on. `summary` is the server's own
/// sentence for the owner.
public struct JarvisCaptureResult: Decodable, Equatable, Sendable {
    public enum Kind: String, Decodable, Sendable { case task, note, order }

    public let submissionId: String
    public let undoId: String
    public let kind: Kind
    public let summary: String
    public let decidedBy: String?
    public let fallbackReason: String?
    /// False for an order: it starts at once and cannot be taken back.
    public let undoable: Bool
    public let undoExpiresAt: String?
}

/// The answer to `DELETE /capture/:undoId`.
public struct JarvisCaptureUndone: Decodable, Equatable, Sendable {
    public let undoId: String
    public let summary: String
    public let undone: Bool
}

/// Why a capture or an Undo did not go through, from the contract's `{error, code, retryable}`.
public enum JarvisCaptureFailure: Error, Equatable, Sendable {
    /// 400 `invalid_capture`: the words could not be taken (or looked like a secret).
    case invalid
    /// 409 `capture_conflict`: other words were already sent under this submission.
    case conflict
    /// 409 `capture_undone`: Undo had already begun, so nothing was saved.
    case undone
    /// 409 `item_changed`: the item was changed after it was written; nothing was removed or written again.
    case itemChanged
    /// 409 `order_started`: an order cannot be undone.
    case orderStarted
    /// 410 `capture_expired` or `undo_expired`.
    case expired
    /// 404: the capture made nothing (or has not reached the server yet).
    case notFound
    /// 503 `capture_unavailable`: retry the same request.
    case unavailable
    /// 503 `capture_outcome_unknown`: an order may already have reached Jarvis. Never resend it by itself.
    case outcomeUnknown
    case offline
    case timedOut
    case signIn
    case invalidResponse

    /// Reads a non-200 answer.
    public init(status: Int, body: Data) {
        struct Reason: Decodable { let code: String? }
        let code = (try? JSONDecoder().decode(Reason.self, from: body))?.code
        switch (status, code) {
        case (400, _): self = .invalid
        case (409, "capture_conflict"): self = .conflict
        case (409, "capture_undone"): self = .undone
        case (409, "item_changed"): self = .itemChanged
        case (409, "order_started"): self = .orderStarted
        case (410, _): self = .expired
        case (404, _): self = .notFound
        case (503, "capture_outcome_unknown"): self = .outcomeUnknown
        case (503, _), (429, _): self = .unavailable
        default: self = .invalidResponse
        }
    }

    public init(_ error: Error) {
        if let failure = error as? JarvisCaptureFailure {
            self = failure
            return
        }
        switch error as? JarvisClientError {
        case .networkFailure?: self = .offline
        case .timedOut?: self = .timedOut
        case .signInRequired?, .notOwner?: self = .signIn
        case .serviceUnavailable?, .rateLimited?: self = .unavailable
        default: self = .invalidResponse
        }
    }

    /// Whether the owner may send the very same capture again. Never for an unknown outcome: an order may already
    /// have reached Jarvis, so the owner looks in Chat instead.
    public var canRetryCapture: Bool {
        switch self {
        case .unavailable, .offline, .timedOut, .invalidResponse: true
        default: false
        }
    }

    /// Whether the owner may send the same Undo again. A busy or unknown Undo removed nothing and may be repeated.
    public var canRetryUndo: Bool {
        switch self {
        case .unavailable, .outcomeUnknown, .offline, .timedOut, .invalidResponse: true
        default: false
        }
    }

    /// The line for a capture that did not go through.
    public var captureMessage: String {
        switch self {
        case .invalid: "Jarvis could not take those words. Nothing was saved."
        case .conflict: "Something else was already sent with this capture. Nothing more was saved."
        case .undone: "This capture was undone, so nothing was saved."
        case .itemChanged: "It was already saved and has since been changed, so it was not saved again."
        case .expired: "This capture is too old to finish. Say it again if you still need it."
        case .unavailable: "Dictate is busy right now. Try again; it will not be saved twice."
        case .outcomeUnknown: "This may already have been sent to Jarvis. Look in Chat before you say it again."
        case .offline: "No connection. Try again; it will not be saved twice."
        case .timedOut: "No answer in time. Try again; it will not be saved twice."
        case .signIn: "Sign in again to use Dictate."
        case .notFound, .orderStarted, .invalidResponse: "The answer could not be read. Try again; it will not be saved twice."
        }
    }

    /// The line for an Undo that did not go through.
    public var undoMessage: String {
        switch self {
        case .itemChanged: "It was changed after it was saved, so it was not removed."
        case .orderStarted: "Jarvis has already started on it, so it cannot be undone."
        case .expired: "It is too late to undo this. Remove it in Notes or Tasks."
        case .notFound: "There was nothing to undo."
        case .unavailable, .outcomeUnknown: "Undo could not finish. Nothing was removed; try again."
        case .offline: "No connection. Nothing was removed; try again."
        case .timedOut: "No answer in time. Nothing was removed; try again."
        case .signIn: "Sign in again to undo."
        default: "Undo could not finish. Nothing was removed."
        }
    }
}

/// Dictate's two routes. Both are safe to send again: the capture is idempotent per submission and Undo answers the
/// same on a repeat.
public final class JarvisCaptureClient: Sendable {
    private let client: JarvisClient
    private static let failureStatuses: Set<Int> = [400, 404, 409, 410, 429, 503]

    public init(client: JarvisClient) {
        self.client = client
    }

    public func capture(_ request: JarvisCaptureRequest) async throws -> JarvisCaptureResult {
        let response: HTTPResponse
        do {
            response = try await client.performAuthenticatedRequest(
                method: .post, path: ["capture"], headers: ["Cache-Control": "no-store"], body: try request.encoded(),
                idempotent: true, additionalSuccessStatuses: Self.failureStatuses,
                timeout: .seconds(60), limitToConfiguredTimeout: false
            )
        } catch is CancellationError {
            throw CancellationError()
        } catch {
            throw JarvisCaptureFailure(error)
        }
        guard response.statusCode == 200 else { throw JarvisCaptureFailure(status: response.statusCode, body: response.body) }
        guard let result = try? JSONDecoder().decode(JarvisCaptureResult.self, from: response.body),
              result.submissionId.lowercased() == request.submissionId.uuidString.lowercased(), !result.undoId.isEmpty else {
            throw JarvisCaptureFailure.invalidResponse
        }
        return result
    }

    public func undo(_ result: JarvisCaptureResult) async throws -> JarvisCaptureUndone {
        let response: HTTPResponse
        do {
            response = try await client.performAuthenticatedRequest(
                method: .delete, path: ["capture", result.undoId], contentType: nil,
                idempotent: true, additionalSuccessStatuses: Self.failureStatuses
            )
        } catch is CancellationError {
            throw CancellationError()
        } catch {
            throw JarvisCaptureFailure(error)
        }
        guard response.statusCode == 200 else { throw JarvisCaptureFailure(status: response.statusCode, body: response.body) }
        guard let undone = try? JSONDecoder().decode(JarvisCaptureUndone.self, from: response.body), undone.undone else {
            throw JarvisCaptureFailure.invalidResponse
        }
        return undone
    }
}
