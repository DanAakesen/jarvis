import Foundation

/// The write was for a sign-in or mail account that has ended, so it never left the phone.
public struct JarvisMailSessionEnded: Error {}

/// One connection's right to write, for the sign-in and mail account it was made in. Once it ends, nothing made under
/// it writes to the service: not what is queued, retried or still waiting for an earlier answer.
public final class JarvisMailSession: @unchecked Sendable {
    private let lock = NSLock()
    private var isEnded = false
    private let isSignedOut: @Sendable () -> Bool

    public init(isSignedOut: @escaping @Sendable () -> Bool = { false }) {
        self.isSignedOut = isSignedOut
    }

    public var hasEnded: Bool { lock.withLock { isEnded } || isSignedOut() }

    public func end() {
        lock.withLock { isEnded = true }
    }

    public func check() throws {
        if hasEnded { throw JarvisMailSessionEnded() }
    }

    /// `adapter` with every write held to this session. Reads pass through.
    public func holding(_ adapter: any JarvisMailAdapter) -> any JarvisMailAdapter {
        SessionMail(base: adapter, session: self)
    }

    /// Checked now and again just before the request leaves, after its sign-in token has been read.
    nonisolated(nonsending) fileprivate func write<Value: Sendable>(
        _ call: nonisolated(nonsending) () async throws -> Value
    ) async throws -> Value {
        try check()
        return try await JarvisDispatch.$check.withValue({ [self] in try check() }, operation: call)
    }
}

private struct SessionMail: JarvisMailAdapter {
    let base: any JarvisMailAdapter
    let session: JarvisMailSession

    var accountId: String { base.accountId }
    var mirror: any JarvisMailMirror { SessionMirror(base: base.mirror, session: session) }

    func act(_ items: [JarvisMailActionItem], _ action: JarvisMailAction, labelId: String?,
             key: String) async throws -> [JarvisMailActionResult] {
        try await session.write { try await base.act(items, action, labelId: labelId, key: key) }
    }

    func createDraft(_ input: JarvisMailDraftCreate, key: String) async throws -> JarvisMailDraft {
        try await session.write { try await base.createDraft(input, key: key) }
    }

    func patchDraft(_ draftId: String, revision: String, _ patch: JarvisMailDraftPatch,
                    key: String) async throws -> JarvisMailDraft {
        try await session.write { try await base.patchDraft(draftId, revision: revision, patch, key: key) }
    }

    func upload(_ file: JarvisMailUpload, key: String) async throws -> JarvisMailAttachment {
        try await session.write { try await base.upload(file, key: key) }
    }

    func send(draftId: String, revision: String, key: String) async throws -> JarvisMailReceipt {
        try await session.write { try await base.send(draftId: draftId, revision: revision, key: key) }
    }

    func cancel(sendId: String, key: String) async throws -> JarvisMailReceipt {
        try await session.write { try await base.cancel(sendId: sendId, key: key) }
    }

    func replySuggestion(threadId: String, messageId: String, revision: String, key: String) async throws -> String {
        try await session.write {
            try await base.replySuggestion(threadId: threadId, messageId: messageId, revision: revision, key: key)
        }
    }

    func status() async throws -> JarvisMailStatus { try await base.status() }
    func labels() async throws -> [JarvisMailLabel] { try await base.labels() }
    func threads(_ query: JarvisMailThreadsQuery) async throws -> JarvisMailPage { try await base.threads(query) }

    func home(_ filter: JarvisMailHomeFilter, cursor: String?, limit: Int) async throws -> JarvisMailPage {
        try await base.home(filter, cursor: cursor, limit: limit)
    }

    func detail(threadId: String, messageId: String?) async throws -> JarvisMailDetail {
        try await base.detail(threadId: threadId, messageId: messageId)
    }

    func changes(cursor: String) async throws -> JarvisMailChanges { try await base.changes(cursor: cursor) }
    func getDraft(_ draftId: String) async throws -> JarvisMailDraft { try await base.getDraft(draftId) }

    func download(messageId: String, attachmentId: String) async throws -> Data {
        try await base.download(messageId: messageId, attachmentId: attachmentId)
    }

    func presentation(messageId: String, threadId: String) async throws -> String? {
        try await base.presentation(messageId: messageId, threadId: threadId)
    }

    func receipt(sendId: String) async throws -> JarvisMailReceipt { try await base.receipt(sendId: sendId) }
    func receiptByKey(_ key: String) async throws -> JarvisMailReceipt { try await base.receiptByKey(key) }
    func queuedSends() async throws -> [JarvisMailReceipt] { try await base.queuedSends() }

    func sendLookup(draftId: String, revision: String) async throws -> JarvisMailReceipt? {
        try await base.sendLookup(draftId: draftId, revision: revision)
    }
}

private struct SessionMirror: JarvisMailMirror {
    let base: any JarvisMailMirror
    let session: JarvisMailSession

    func refresh() async throws -> JarvisMailSyncState {
        try await session.write { try await base.refresh() }
    }

    func refreshThread(_ threadId: String) async throws -> JarvisMailBodiesRefresh {
        try await session.write { try await base.refreshThread(threadId) }
    }

    func state() async throws -> JarvisMailSyncState { try await base.state() }
    func labels() async throws -> [JarvisMailLabel] { try await base.labels() }
    func threads(_ query: JarvisMailThreadsQuery) async throws -> JarvisMailPage { try await base.threads(query) }

    func home(_ filter: JarvisMailHomeFilter, cursor: String?, limit: Int) async throws -> JarvisMailPage {
        try await base.home(filter, cursor: cursor, limit: limit)
    }

    func detail(threadId: String) async throws -> JarvisMailDetail { try await base.detail(threadId: threadId) }

    func changes(cursor: String, limit: Int) async throws -> JarvisMailChanges {
        try await base.changes(cursor: cursor, limit: limit)
    }

    func download(messageId: String, attachmentId: String) async throws -> Data {
        try await base.download(messageId: messageId, attachmentId: attachmentId)
    }
}
