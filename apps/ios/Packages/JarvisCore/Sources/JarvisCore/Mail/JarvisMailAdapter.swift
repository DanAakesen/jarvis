import Foundation

/// A failed Mail call. Sign-in failures stay `JarvisClientError.signInRequired` or `.notOwner`, so the app's
/// existing gate handles them; cancellation stays `CancellationError`.
public struct JarvisMailError: Error, Equatable, Sendable {
    public enum Code: String, Sendable {
        /// Gmail sign-in expired on the server (not the Jarvis sign-in).
        case reconnect
        /// Google or the service refused this operation.
        case permission
        /// Another Gmail account is linked now: read `status()` again and drop what was shown.
        case accountChanged
        case notFound
        /// Changed elsewhere (stale revision or cursor), or busy.
        case conflict
        case tooLarge
        case throttled
        case invalid
        /// A part of the mail cannot be read whole. The same request fails the same way.
        case content
        case unavailable
        case notConnected
        case network
        case server
    }

    public let code: Code
    /// 0 when there was no usable HTTP answer.
    public let status: Int
    /// The service's short code, for example `stale_cursor`, `not_synced`, `recipient_review` or `outcome_unknown`.
    public let reason: String?
    public let message: String
    public let retryAfter: Duration?
    /// A write may or may not have happened. Read the state before doing anything else.
    public let outcomeUnknown: Bool

    public init(_ code: Code, message: String, status: Int = 0, reason: String? = nil,
                retryAfter: Duration? = nil, outcomeUnknown: Bool = false) {
        self.code = code
        self.message = message
        self.status = status
        self.reason = reason
        self.retryAfter = retryAfter
        self.outcomeUnknown = outcomeUnknown
    }
}

/// The Swift form of Windows' `MailAdapter`, bound to the account `status()` returned. No read writes anything:
/// marking read is an explicit `act`.
public protocol JarvisMailAdapter: Sendable {
    var accountId: String { get }
    /// The saved copy the server keeps (`/mail/sync/*`): fast, searchable, with freshness. Same revisions.
    var mirror: any JarvisMailMirror { get }

    func status() async throws -> JarvisMailStatus
    func labels() async throws -> [JarvisMailLabel]
    func threads(_ query: JarvisMailThreadsQuery) async throws -> JarvisMailPage
    func home(_ filter: JarvisMailHomeFilter, cursor: String?, limit: Int) async throws -> JarvisMailPage
    func detail(threadId: String, messageId: String?) async throws -> JarvisMailDetail
    func changes(cursor: String) async throws -> JarvisMailChanges

    /// Repeating the same items and action with the same key returns the first answer without writing again.
    func act(_ items: [JarvisMailActionItem], _ action: JarvisMailAction, labelId: String?,
             key: String) async throws -> [JarvisMailActionResult]

    func createDraft(_ input: JarvisMailDraftCreate, key: String) async throws -> JarvisMailDraft
    func getDraft(_ draftId: String) async throws -> JarvisMailDraft
    func patchDraft(_ draftId: String, revision: String, _ patch: JarvisMailDraftPatch,
                    key: String) async throws -> JarvisMailDraft
    func upload(_ file: JarvisMailUpload, key: String) async throws -> JarvisMailAttachment
    func download(messageId: String, attachmentId: String) async throws -> Data
    /// The sender's layout of one message as an inert page for display, or `nil` when the message has none.
    func presentation(messageId: String, threadId: String) async throws -> String?

    /// Queues the reviewed revision. Persist the key first (`JarvisMailSendCoordinator` does).
    func send(draftId: String, revision: String, key: String) async throws -> JarvisMailReceipt
    func receipt(sendId: String) async throws -> JarvisMailReceipt
    func cancel(sendId: String, key: String) async throws -> JarvisMailReceipt
    /// `notFound`: no send is recorded under this key (yet). Only the same key may ever be repeated.
    func receiptByKey(_ key: String) async throws -> JarvisMailReceipt
    /// Cancellable sends, for launch and foreground. Never polled.
    func queuedSends() async throws -> [JarvisMailReceipt]
    func sendLookup(draftId: String, revision: String) async throws -> JarvisMailReceipt?
    /// A suggested plain body for one exact message revision. Nothing is saved or sent.
    func replySuggestion(threadId: String, messageId: String, revision: String, key: String) async throws -> String
}

public protocol JarvisMailMirror: Sendable {
    func state() async throws -> JarvisMailSyncState
    /// Asks the server to read Gmail changes now (pull to refresh). Changes nothing in Gmail.
    func refresh() async throws -> JarvisMailSyncState
    /// Dan's explicit "read again" for truncated bodies of one conversation.
    func refreshThread(_ threadId: String) async throws -> JarvisMailBodiesRefresh
    func labels() async throws -> [JarvisMailLabel]
    func threads(_ query: JarvisMailThreadsQuery) async throws -> JarvisMailPage
    func home(_ filter: JarvisMailHomeFilter, cursor: String?, limit: Int) async throws -> JarvisMailPage
    func detail(threadId: String) async throws -> JarvisMailDetail
    func changes(cursor: String, limit: Int) async throws -> JarvisMailChanges
    func download(messageId: String, attachmentId: String) async throws -> Data
}

public extension JarvisMailMirror {
    func home(_ filter: JarvisMailHomeFilter, limit: Int = 30) async throws -> JarvisMailPage {
        try await home(filter, cursor: nil, limit: limit)
    }

    func changes(cursor: String) async throws -> JarvisMailChanges {
        try await changes(cursor: cursor, limit: 200)
    }
}

public extension JarvisMailAdapter {
    func home(_ filter: JarvisMailHomeFilter, limit: Int = 30) async throws -> JarvisMailPage {
        try await home(filter, cursor: nil, limit: limit)
    }

    func detail(threadId: String) async throws -> JarvisMailDetail {
        try await detail(threadId: threadId, messageId: nil)
    }

    func act(_ items: [JarvisMailActionItem], _ action: JarvisMailAction, labelId: String? = nil)
        async throws -> [JarvisMailActionResult] {
        try await act(items, action, labelId: labelId, key: JarvisMailKey.new())
    }

    func undo(_ undo: JarvisMailUndo) async throws -> [JarvisMailActionResult] {
        try await self.undo(undo, key: JarvisMailKey.new())
    }

    /// One attempt at the revisions the undone action left. Nothing is read first: a later change is a `conflict`.
    func undo(_ undo: JarvisMailUndo, key: String) async throws -> [JarvisMailActionResult] {
        try await act(undo.items, undo.action, labelId: undo.labelId, key: key)
    }

    /// The revision Gmail holds now. For a new edit or reply only, never to reverse an earlier action.
    func currentRevision(threadId: String, messageId: String? = nil) async throws -> String {
        let detail = try await detail(threadId: threadId, messageId: messageId)
        guard let messageId else { return detail.thread.revision }
        guard let message = detail.messages.first(where: { $0.messageId == messageId }) else {
            throw JarvisMailError(.notFound, message: "That message is no longer there.", status: 404, reason: "missing")
        }
        return message.revision
    }
}
