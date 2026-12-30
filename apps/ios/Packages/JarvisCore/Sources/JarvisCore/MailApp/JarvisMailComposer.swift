import Foundation
import Observation

/// One message Dan is writing. It is saved as a Gmail draft as he types, and sent only from the review of an exact
/// saved revision.
@MainActor @Observable public final class JarvisMailComposer: Identifiable {
    public enum Step: Equatable, Sendable { case edit, review }
    public enum SaveState: Equatable, Sendable {
        case idle, saving, saved
        case failed(String)
    }

    public nonisolated let id = UUID()
    public private(set) var key: String
    public let mode: JarvisMailDraftMode
    public let threadId: String?
    public let messageId: String?
    public private(set) var sourceRevision: String?
    public private(set) var quote: String

    public var to: String { didSet { edited("to", to != oldValue) } }
    public var cc: String { didSet { edited("cc", cc != oldValue) } }
    public var subject: String { didSet { edited("subject", subject != oldValue) } }
    public var body: String { didSet { edited("body", body != oldValue) } }

    public private(set) var attachments: [JarvisMailAttachment] = []
    public private(set) var uploading = 0
    public private(set) var draftId: String?
    public private(set) var revision: String?
    public private(set) var step: Step = .edit
    public private(set) var saveState: SaveState = .idle
    public private(set) var isSuggesting = false
    public private(set) var suggestion: String?
    public var error: String?
    public private(set) var isSending = false
    public private(set) var needsRecipients = false
    /// Gmail no longer has the draft this was; what is typed stays on this iPhone.
    public private(set) var isRemoved = false
    /// Told the draft ID Gmail no longer has, once.
    @ObservationIgnored var onRemoved: ((JarvisMailComposer, String) -> Void)?
    /// Dan put its sheet away, so nothing brings it back.
    @ObservationIgnored var isClosed = false

    static let removedNote = "Removed in Gmail. Your text is kept on this iPhone."

    @ObservationIgnored private let adapter: any JarvisMailAdapter
    @ObservationIgnored private let drafts: (any JarvisMailDraftKeeping)?
    /// What the Gmail draft holds.
    @ObservationIgnored private var saved: Fields?
    @ObservationIgnored private var touched: Set<String> = []
    @ObservationIgnored private var isApplying = false
    @ObservationIgnored private var saving: Task<Bool, Never>?
    /// A create whose answer was lost is repeated with its own key before anything else.
    @ObservationIgnored private var pendingCreate: (key: String, input: JarvisMailDraftCreate, sent: Fields)?
    @ObservationIgnored private var reviewed: (draftId: String, revision: String, fields: Fields)?
    @ObservationIgnored private var isDiscarded = false
    /// Restored with everything already in its Gmail draft, and not typed in since: Gmail's text wins.
    @ObservationIgnored private var restoredSaved = false

    init(key: String, mode: JarvisMailDraftMode, adapter: any JarvisMailAdapter,
         drafts: (any JarvisMailDraftKeeping)?, threadId: String? = nil, messageId: String? = nil,
         sourceRevision: String? = nil, quote: String = "", to: String = "", cc: String = "",
         subject: String = "", body: String = "", draftId: String? = nil) {
        self.key = key
        self.mode = mode
        self.adapter = adapter
        self.drafts = drafts
        self.threadId = threadId
        self.messageId = messageId
        self.sourceRevision = sourceRevision
        self.quote = quote
        self.to = to
        self.cc = cc
        self.subject = subject
        self.body = body
        self.draftId = draftId
    }

    /// Restores an unsent compose kept on this iPhone.
    convenience init(key: String, record: JarvisMailDraftRecord, adapter: any JarvisMailAdapter,
                     drafts: (any JarvisMailDraftKeeping)?) {
        self.init(key: key, mode: record.mode, adapter: adapter, drafts: drafts, threadId: record.threadId,
                  messageId: record.messageId, sourceRevision: record.sourceRevision, quote: record.quote,
                  to: record.to, cc: record.cc, subject: record.subject, body: record.body, draftId: record.draftId)
        revision = record.revision
        touched = record.touched
        restoredSaved = !record.isUnsaved
        isRemoved = record.isRemoved == true
        if isRemoved { error = Self.removedNote }
    }

    public var title: String {
        switch mode {
        case .compose: "New message"
        case .reply: "Reply"
        case .replyAll: "Reply all"
        case .forward: "Forward"
        }
    }

    /// Jarvis can write a reply to a received message, never a forward or a new mail.
    public var canSuggest: Bool { (mode == .reply || mode == .replyAll) && messageId != nil && threadId != nil }

    public var hasContent: Bool {
        !body.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !attachments.isEmpty
            || ["to", "cc", "subject"].contains { touched.contains($0) && !value($0).isEmpty }
    }

    /// Reading the Gmail draft again cannot touch unsaved typing: nothing was typed, or all of it is saved.
    var canReload: Bool { touched.isEmpty || restoredSaved || !isDirty }

    public var isDirty: Bool {
        guard let saved else { return hasContent || draftId != nil }
        return !saved.matches(fields)
    }

    public var canReview: Bool {
        guard uploading == 0, let recipients = JarvisMailFormat.addresses(to), !recipients.isEmpty,
              JarvisMailFormat.addresses(cc) != nil else { return false }
        return !body.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    /// Saves the draft; `force` creates it even when nothing is typed yet (Reply all and Forward). Autosave never puts
    /// a removed draft back in Gmail; reviewing or attaching does.
    @discardableResult
    public func save(force: Bool = false) async -> Bool {
        await save(force: force, isExplicit: false)
    }

    private func save(force: Bool, isExplicit: Bool) async -> Bool {
        while let running = saving { _ = await running.value }
        guard !isDiscarded else { return false }
        persist()
        guard !isRemoved || isExplicit else { return false }
        guard (force && draftId == nil) || isDirty || pendingCreate != nil else { return draftId != nil }
        if draftId != nil && saved == nil {
            guard await load() else { return false }
            guard isDirty else { return true }
        }
        let task = Task { await performSave() }
        saving = task
        return await task.value
    }

    /// Reads the Gmail draft this compose was opened from.
    @discardableResult
    public func load() async -> Bool {
        guard let draftId else { return false }
        do {
            let draft = try await adapter.getDraft(draftId)
            let local = fields
            let keepsLocal = !touched.isEmpty && !restoredSaved
            revision = draft.revision
            saved = Fields(draft)
            attachments = draft.attachments
            needsRecipients = draft.recipientReviewRequired == true
            apply(keepsLocal ? local : Fields(draft))
            saveState = .saved
            error = nil
            return true
        } catch {
            if Self.isGone(error) {
                loseDraft()
            } else {
                saveState = .failed(JarvisMailStore.message(error))
                self.error = JarvisMailStore.message(error)
            }
            return false
        }
    }

    /// The service's answer for a draft Gmail no longer has; an outage is never this.
    static func isGone(_ error: any Error) -> Bool {
        guard let failure = error as? JarvisMailError else { return false }
        return failure.code == .notFound && failure.reason == "missing"
    }

    /// Gmail no longer has the draft. Text typed but not saved there stays on this iPhone as its own unsent compose;
    /// with none, nothing is kept.
    func loseDraft() {
        guard let gone = draftId else { return }
        let typed = !touched.isEmpty && !restoredSaved
        let hasEdits = (saved.map { !$0.matches(fields) } ?? typed) && hasContent
        draftId = nil
        revision = nil
        saved = nil
        reviewed = nil
        attachments = []
        needsRecipients = false
        step = .edit
        saveState = .idle
        if hasEdits {
            isRemoved = true
            // A draft made from this later must hold what is on screen.
            touched.formUnion(["to", "cc", "subject", "body"])
            error = Self.removedNote
            persist()
        } else {
            error = nil
            discard()
        }
        onRemoved?(self, gone)
    }

    /// Keeps the text under another key, so it can be opened again.
    func move(to newKey: String) {
        drafts?.remove(key)
        key = newKey
        persist()
    }

    private func performSave() async -> Bool {
        defer { saving = nil }
        saveState = .saving
        do {
            if draftId == nil {
                let pending = try pendingCreate ?? (JarvisMailKey.new(), createInput(), fields)
                pendingCreate = pending
                let draft = try await adapter.createDraft(pending.input, key: pending.key)
                pendingCreate = nil
                adopt(draft, sent: pending.sent, isNew: true)
            }
            if let draftId, let revision, let patch = try changes(), !patch.isEmpty {
                let sent = fields
                let draft = try await adapter.patchDraft(draftId, revision: revision, patch, key: JarvisMailKey.new())
                adopt(draft, sent: sent, isNew: false)
            }
            saveState = .saved
            error = nil
            persist()
            return true
        } catch is InvalidAddress {
            saveState = .failed("Check the address")
        } catch where Self.isGone(error) && draftId != nil {
            loseDraft()
            return false
        } catch let failure as JarvisMailError where failure.code == .conflict && draftId != nil {
            // Changed somewhere else: take its revision, keep what is typed here, and ask for a new review.
            if let draftId, let latest = try? await adapter.getDraft(draftId) {
                revision = latest.revision
                saved = Fields(latest)
                attachments = latest.attachments
                step = .edit
                error = "This draft also changed somewhere else. Read it before sending."
            }
            saveState = .failed("Changed elsewhere")
        } catch {
            if (error as? JarvisMailError)?.outcomeUnknown != true { pendingCreate = nil }
            saveState = .failed(JarvisMailStore.message(error))
        }
        persist()
        return false
    }

    public func attach(name: String, mimeType: String, data: Data) async {
        guard data.count <= 10 * 1024 * 1024 else {
            error = "\(name) is larger than 10 MB."
            return
        }
        uploading += 1
        defer { uploading -= 1 }
        guard await save(force: true, isExplicit: true) else { return }
        do {
            let attachment = try await adapter.upload(JarvisMailUpload(name: name, mimeType: mimeType, data: data),
                                                      key: JarvisMailKey.new())
            try await replaceAttachments { $0.map { .existing($0.id) } + [.upload(attachment.id)] }
        } catch {
            if Self.isGone(error) { loseDraft() } else { self.error = JarvisMailStore.message(error) }
        }
    }

    public func remove(_ attachment: JarvisMailAttachment) async {
        uploading += 1
        defer { uploading -= 1 }
        do {
            try await replaceAttachments { $0.filter { $0.id != attachment.id }.map { .existing($0.id) } }
        } catch {
            if Self.isGone(error) { loseDraft() } else { self.error = JarvisMailStore.message(error) }
        }
    }

    private func replaceAttachments(
        _ make: @escaping ([JarvisMailAttachment]) -> [JarvisMailAttachmentRef]
    ) async throws {
        while let running = saving { _ = await running.value }
        guard let draftId, let revision else { return }
        let sent = fields
        let draft = try await adapter.patchDraft(draftId, revision: revision,
                                                 JarvisMailDraftPatch(attachments: make(attachments)),
                                                 key: JarvisMailKey.new())
        step = .edit
        adopt(draft, sent: sent, isNew: false)
        persist()
    }

    @discardableResult
    public func review() async -> Bool {
        guard canReview else { return false }
        guard await save(force: false, isExplicit: true), !isDirty, let draftId, let revision else { return false }
        guard !needsRecipients else {
            error = "Choose who it goes to, then review again."
            return false
        }
        reviewed = (draftId, revision, fields)
        step = .review
        return true
    }

    public func keepEditing() {
        step = .edit
    }

    /// Queues exactly what was reviewed. `nil` when it changed after the review; nothing is sent then.
    func send(with coordinator: JarvisMailSendCoordinator) async throws -> JarvisMailSendCoordinator.Outcome? {
        guard step == .review, !isSending, let reviewed, reviewed.draftId == draftId, reviewed.revision == revision,
              reviewed.fields.matches(fields) else {
            step = .edit
            error = "The message changed after you reviewed it, so nothing was sent. Review it again."
            return nil
        }
        isSending = true
        defer { isSending = false }
        return try await coordinator.send(draftId: reviewed.draftId, revision: reviewed.revision)
    }

    /// Asks Jarvis for a reply to the exact source message. Typed text is never replaced; a suggestion is offered.
    public func suggest() async {
        guard canSuggest, !isSuggesting, let threadId, let messageId else { return }
        isSuggesting = true
        defer { isSuggesting = false }
        let start = body
        do {
            let text: String
            do {
                var revision = sourceRevision
                if revision == nil {
                    revision = try await adapter.currentRevision(threadId: threadId, messageId: messageId)
                }
                text = try await adapter.replySuggestion(threadId: threadId, messageId: messageId,
                                                         revision: revision ?? "", key: JarvisMailKey.new())
            } catch let failure as JarvisMailError where failure.code == .conflict {
                // Reading a message changes its revision.
                let revision = try await adapter.currentRevision(threadId: threadId, messageId: messageId)
                sourceRevision = revision
                text = try await adapter.replySuggestion(threadId: threadId, messageId: messageId, revision: revision,
                                                         key: JarvisMailKey.new())
            }
            guard !Task.isCancelled, !isDiscarded else { return }
            if body == start && start.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                body = text
                suggestion = nil
            } else {
                suggestion = text
            }
        } catch {
            if !(error is CancellationError) { self.error = JarvisMailStore.message(error) }
        }
    }

    public func useSuggestion() {
        guard let suggestion else { return }
        body = suggestion
        self.suggestion = nil
    }

    /// Keeps the text on this iPhone, so it survives the app being closed.
    public func persist() {
        guard !isDiscarded, let drafts else { return }
        guard hasContent || draftId != nil else { return drafts.remove(key) }
        drafts.save(JarvisMailDraftRecord(
            accountId: adapter.accountId, mode: mode, threadId: threadId, messageId: messageId,
            sourceRevision: sourceRevision, quote: quote, to: to, cc: cc, subject: subject, body: body,
            draftId: draftId, revision: revision, touched: touched, isUnsaved: isDirty,
            isRemoved: isRemoved ? true : nil
        ), key: key)
    }

    /// The message was sent: nothing is kept.
    func discard() {
        isDiscarded = true
        drafts?.remove(key)
    }

    private func edited(_ field: String, _ changed: Bool) {
        guard changed, !isApplying else { return }
        restoredSaved = false
        touched.insert(field)
        error = nil
        if saveState == .saved { saveState = .idle }
    }

    private var fields: Fields { Fields(to: to, cc: cc, subject: subject, body: body) }

    private func value(_ field: String) -> String {
        switch field {
        case "to": to
        case "cc": cc
        case "subject": subject
        default: body
        }
    }

    private func createInput() throws -> JarvisMailDraftCreate {
        var input = JarvisMailDraftCreate(mode: mode, threadId: threadId, messageId: messageId)
        let isNewMail = mode == .compose
        if isNewMail || touched.contains("to") { input.to = try Self.addresses(to) }
        if touched.contains("cc") || isNewMail && !cc.isEmpty { input.cc = try Self.addresses(cc) }
        if isNewMail || touched.contains("subject") { input.subject = subject }
        // A forward left untouched copies the original message on the server.
        if mode != .forward || touched.contains("body") { input.text = body }
        return input
    }

    private func changes() throws -> JarvisMailDraftPatch? {
        guard let saved, !saved.matches(fields) else { return nil }
        var patch = JarvisMailDraftPatch()
        if !Fields.sameAddresses(to, saved.to) { patch.to = try Self.addresses(to) }
        if !Fields.sameAddresses(cc, saved.cc) { patch.cc = try Self.addresses(cc) }
        if subject != saved.subject { patch.subject = subject }
        if body != saved.body { patch.text = body }
        return patch
    }

    /// Takes what the service derived, such as reply recipients, without replacing anything typed meanwhile.
    private func adopt(_ draft: JarvisMailDraft, sent: Fields, isNew: Bool) {
        draftId = draft.draftId
        revision = draft.revision
        isRemoved = false
        let server = Fields(draft)
        var next = fields
        if to == sent.to && !Fields.sameAddresses(to, server.to) { next.to = server.to }
        if cc == sent.cc && !Fields.sameAddresses(cc, server.cc) { next.cc = server.cc }
        if subject == sent.subject { next.subject = server.subject }
        if body == sent.body {
            next.body = server.body
        } else if isNew && mode == .forward {
            next.body = body + server.body
        }
        apply(next)
        saved = server
        attachments = draft.attachments
        needsRecipients = draft.recipientReviewRequired == true
    }

    private func apply(_ next: Fields) {
        isApplying = true
        to = next.to
        cc = next.cc
        subject = next.subject
        body = next.body
        isApplying = false
    }

    private static func addresses(_ text: String) throws -> [JarvisMailAddress] {
        guard let result = JarvisMailFormat.addresses(text) else { throw InvalidAddress() }
        return result
    }

    private struct InvalidAddress: Error {}

    private struct Fields: Equatable {
        var to: String
        var cc: String
        var subject: String
        var body: String

        init(to: String, cc: String, subject: String, body: String) {
            self.to = to
            self.cc = cc
            self.subject = subject
            self.body = body
        }

        init(_ draft: JarvisMailDraft) {
            self.init(to: JarvisMailFormat.addressText(draft.to), cc: JarvisMailFormat.addressText(draft.cc),
                      subject: draft.subject, body: draft.text)
        }

        func matches(_ other: Fields) -> Bool {
            Self.sameAddresses(to, other.to) && Self.sameAddresses(cc, other.cc)
                && subject == other.subject && body == other.body
        }

        static func sameAddresses(_ first: String, _ second: String) -> Bool {
            let parsed = { (text: String) in JarvisMailFormat.addresses(text)?.map { $0.email.lowercased() } }
            return parsed(first).flatMap { one in parsed(second).map { one == $0 } } ?? (first == second)
        }
    }
}
