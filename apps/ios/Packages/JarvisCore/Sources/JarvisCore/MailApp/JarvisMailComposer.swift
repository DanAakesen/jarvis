import Foundation
import Observation

/// What the editor showed when Dan opened a picker. It goes back with what he picked, so a removal that arrives while
/// he picks is not recreated, and the file reaches only the compose it was picked for.
public struct JarvisMailAttachChoice: Sendable, Equatable {
    let composer: UUID
    let removals: Int
    /// The removal was on screen with no files lost, so attaching makes a new draft.
    let recreates: Bool
}

/// One message Dan is writing. It is saved as a Gmail draft as he types, and sent only from the review of an exact
/// saved revision.
@MainActor @Observable public final class JarvisMailComposer: Identifiable {
    public enum Step: Equatable, Sendable { case edit, review }
    public enum SaveState: Equatable, Sendable {
        case idle, saving, saved
        case failed(String)
    }

    public nonisolated let id = UUID()
    public let key: String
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

    static let changedNote = "Also changed in Gmail. Your text is kept on this iPhone."

    private var removedNote: String {
        let files = lostFiles.isEmpty ? "" : ", without \(lostFiles.joined(separator: ", "))"
        return "Removed or sent in Gmail. Your text is kept on this iPhone\(files)."
    }

    @ObservationIgnored private let adapter: any JarvisMailAdapter
    @ObservationIgnored private let drafts: (any JarvisMailDraftKeeping)?
    /// What the Gmail draft holds, as read or written since this compose was opened.
    @ObservationIgnored private var saved: Fields?
    /// What it held when this iPhone last read or wrote it, before a restart.
    @ObservationIgnored private var restored: Fields?
    /// Text sent to Gmail that may or may not be there: a write under way, or one whose answer was lost.
    @ObservationIgnored private var maybeWritten: Fields?
    @ObservationIgnored private var touched: Set<String> = []
    @ObservationIgnored private var isApplying = false
    /// The one read or write of the Gmail draft under way.
    @ObservationIgnored private var saving: Task<Bool, Never>?
    /// A create whose answer was lost is repeated with its own key before anything else.
    @ObservationIgnored private var pendingCreate: (key: String, input: JarvisMailDraftCreate, sent: Fields)?
    @ObservationIgnored private var reviewed: (draftId: String, revision: String, fields: Fields)?
    @ObservationIgnored private var isDiscarded = false
    /// Retired, or its sign-in has ended: it keeps, writes and sends nothing.
    private var isDetached: Bool { isDiscarded || drafts?.hasEnded == true }
    @ObservationIgnored private var isConflicted = false
    @ObservationIgnored private var lostFiles: [String] = []
    /// Names of the files in the Gmail draft, as last read or written.
    @ObservationIgnored private var draftFiles: [String] = []
    /// What Review last told Dan writing would do, and the Gmail revision it was about.
    @ObservationIgnored private var acknowledged: (note: String, revision: String?)?
    @ObservationIgnored private var isReviewing = false
    /// Gmail's copy could not be read, so what is held may be old: nothing is written or reviewed until it is read.
    @ObservationIgnored private var needsReread = false
    /// Counts removals found, so a press never acts on one that arrived while it waited.
    @ObservationIgnored private var removals = 0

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
        // A record from before Gmail's text was kept says what it held only when nothing was unsaved.
        restored = record.base ?? (record.isUnsaved || record.draftId == nil ? nil : JarvisMailDraftText(
            to: record.to, cc: record.cc, subject: record.subject, body: record.body))
        maybeWritten = record.maybeWritten
        isConflicted = record.isConflicted == true
        lostFiles = record.lostFiles ?? []
        draftFiles = record.files ?? []
        isRemoved = record.isRemoved == true
        error = holdNote
    }

    /// The last read was refused because Gmail's copy cannot be read whole, so trying again is refused the same way.
    public private(set) var isUnreadable = false

    /// An existing draft that has not been read and has nothing typed here: there is nothing safe to edit.
    public var isAwaitingDraft: Bool { draftId != nil && saved == nil && restored == nil && touched.isEmpty }

    public var title: String {
        switch mode {
        case .compose: isGmailDraft ? "Draft" : "New message"
        case .reply: "Reply"
        case .replyAll: "Reply all"
        case .forward: "Forward"
        }
    }

    /// Opened from Gmail's drafts rather than written here.
    private var isGmailDraft: Bool { key.drop { $0 != "/" }.hasPrefix("/draft:") }

    /// Jarvis can write a reply to a received message, never a forward or a new mail.
    public var canSuggest: Bool { (mode == .reply || mode == .replyAll) && messageId != nil && threadId != nil }

    public var hasContent: Bool {
        !body.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !attachments.isEmpty
            || ["to", "cc", "subject"].contains { touched.contains($0) && !fields[$0].isEmpty }
    }

    public var isDirty: Bool {
        guard let saved else { return hasContent || draftId != nil }
        return !saved.matches(fields) || maybeWritten?.matches(fields) == false
    }

    /// Fields holding text the Gmail draft does not, or may not.
    private var unsavedFields: Set<String> {
        guard let base = saved ?? restored else { return touched }
        return Set(Fields.names.filter { name in
            !fields.same(name, as: base) || maybeWritten.map { !fields.same(name, as: $0) } == true
        })
    }

    /// Something typed here is not in Gmail yet.
    var hasUnsavedText: Bool { draftId == nil ? isDirty : !unsavedFields.isEmpty }

    /// Holds text or work that a fresh compose of the same draft would not have.
    var isInUse: Bool { hasUnsavedText || uploading > 0 || isSending }

    var accountId: String { adapter.accountId }

    public var canReview: Bool {
        guard uploading == 0, let recipients = JarvisMailFormat.addresses(to), !recipients.isEmpty,
              JarvisMailFormat.addresses(cc) != nil else { return false }
        return !body.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    /// Why typing is not written to Gmail by itself.
    private var holdNote: String? { isRemoved ? removedNote : isConflicted ? Self.changedNote : nil }

    /// Saves the draft; `force` creates it even when nothing is typed yet (Reply all and Forward). Autosave never
    /// writes over Gmail's newer text or brings a removed draft back; Review or Attach can.
    @discardableResult
    public func save(force: Bool = false) async -> Bool {
        await save(force: force, press: nil)
    }

    /// `press` is set for Review or Attach: the removals found when Dan pressed it.
    private func save(force: Bool, press: Int?) async -> Bool {
        // Kept before waiting, as the wait can outlast the app.
        persist()
        while let running = saving { _ = await running.value }
        // Nothing is typed into a draft that has not been read, so there is nothing to save.
        guard !isDetached, !isAwaitingDraft else { return false }
        persist()
        if needsReread && draftId != nil && (force || press != nil || isDirty) {
            guard await load() else { return false }
            return await save(force: force, press: press)
        }
        guard (force && draftId == nil) || isDirty || pendingCreate != nil else {
            isConflicted = false
            return draftId != nil
        }
        if draftId != nil && saved == nil {
            guard await load() else { return false }
            return await save(force: force, press: press)
        }
        if let press {
            // A removal that arrived while this press waited is only shown; acting on it takes another press.
            guard removals == press, isAcknowledged() else { return false }
        } else if let note = holdNote {
            saveState = .failed(note)
            return false
        }
        // Checked in the same turn that claims the lane, so no read or save can change it first.
        return await exclusively { await self.performSave() }
    }

    private func exclusively(_ work: @escaping @MainActor () async -> Bool) async -> Bool {
        let task = Task {
            defer { saving = nil }
            return await work()
        }
        saving = task
        return await task.value
    }

    /// Returns once no read or write of the Gmail draft is under way.
    func settle() async {
        while let running = saving { _ = await running.value }
    }

    /// Waits for a read or write under way, then reads Gmail again if what is held may be old.
    private func readyToWrite() async -> Bool {
        await settle()
        while needsReread && draftId != nil {
            guard await load() else { return false }
            await settle()
        }
        return true
    }

    /// Reads the Gmail draft, keeping what only this iPhone has.
    @discardableResult
    public func load() async -> Bool {
        while let running = saving { _ = await running.value }
        guard draftId != nil else { return false }
        return await exclusively { await self.read() }
    }

    private func read() async -> Bool {
        guard let draftId else { return false }
        let before = fields, unsaved = unsavedFields
        // A draft being read again shows that it is loading, not the last passing failure.
        if isAwaitingDraft && !isUnreadable {
            error = nil
            saveState = .idle
        }
        do {
            let draft = try await adapter.getDraft(draftId)
            // An answer about a draft this compose no longer has says nothing about its new one.
            guard draftId == self.draftId else { return false }
            merge(draft, unsaved: unsaved, before: before)
            isUnreadable = false
            needsReread = false
            error = holdNote
            saveState = holdNote.map { .failed($0) } ?? (isDirty ? .idle : .saved)
            persist()
            return true
        } catch {
            guard draftId == self.draftId else { return false }
            if Self.isGone(error) {
                loseDraft()
            } else {
                distrust(error)
                saveState = .failed(failureText(error))
                self.error = failureText(error)
            }
            return false
        }
    }

    /// After a failed read, or a write without an answer, the held copy may not be Gmail's draft any more.
    private func distrust(_ error: any Error) {
        needsReread = true
        step = .edit
        isUnreadable = (error as? JarvisMailError)?.code == .content
    }

    /// The service's words for mail it cannot read whole ("incomplete content") say nothing to Dan. The same request is
    /// refused again, so he is sent to Gmail; without a link, as the iPhone knows no account to open it in.
    private func failureText(_ error: any Error) -> String {
        guard (error as? JarvisMailError)?.code == .content else { return JarvisMailStore.message(error) }
        // Without a draft yet, it is the original of a forward that cannot be copied.
        if draftId == nil { return "Jarvis can't copy all of the original message. Forward it from Gmail." }
        return isAwaitingDraft ? "Open it in Gmail Drafts. Nothing was changed."
            : "Jarvis can't show this whole draft. Your text stays on this iPhone; open the draft in Gmail Drafts."
    }

    /// Takes Gmail's draft without giving up text only this iPhone has: a field keeps it when it was unsaved, or typed
    /// while Gmail answered. Where Gmail's text moved too, nothing is written until Dan reviews.
    private func merge(_ draft: JarvisMailDraft, unsaved: Set<String>, before: Fields) {
        let base = saved ?? restored
        let server = Fields(draft), local = fields
        var next = server
        var isBoth = false
        for name in Fields.names where unsaved.contains(name) || !local.same(name, as: before) {
            next[name] = local[name]
            // A draft never read on this iPhone has nothing to lose where Gmail's field is empty.
            let moved = base.map { !server.sameText(name, as: $0) }
                ?? (revision == nil ? !server[name].isEmpty : draft.revision != revision)
            // Gmail holding what this iPhone last sent is that write arriving, not another app's change.
            let isOwn = maybeWritten.map { server.sameText(name, as: $0) } == true
            if moved && !isOwn && !local.sameText(name, as: server) { isBoth = true }
        }
        if draft.revision != revision { step = .edit }
        revision = draft.revision
        apply(next)
        saved = server
        restored = nil
        maybeWritten = nil
        attachments = draft.attachments
        needsRecipients = draft.recipientReviewRequired == true
        draftFiles = draft.attachments.map(\.name)
        isConflicted = isBoth || isConflicted && isDirty
    }

    /// The service's answer for a draft Gmail no longer has; an outage is never this.
    static func isGone(_ error: any Error) -> Bool {
        guard let failure = error as? JarvisMailError else { return false }
        return failure.code == .notFound && failure.reason == "missing"
    }

    /// Replaced, put away unread or signed out: whatever still arrives for it keeps, writes and sends nothing.
    func retire() {
        isDiscarded = true
    }

    /// Gmail no longer has the draft. Text typed but not saved there stays on this iPhone as its own unsent compose;
    /// with none, nothing is kept.
    func loseDraft() {
        guard !isDetached, let gone = draftId else { return }
        removals += 1
        let hasEdits = !unsavedFields.isEmpty && hasContent
        restored = nil
        maybeWritten = nil
        isConflicted = false
        // A failed read was about the draft that is gone.
        needsReread = false
        isUnreadable = false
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
            lostFiles = draftFiles
            draftFiles = []
            acknowledged = nil
            // A draft made from this later must hold what is on screen.
            touched.formUnion(Fields.names)
            error = removedNote
            saveState = .failed(removedNote)
            persist()
        } else {
            error = nil
            discard()
        }
        onRemoved?(self, gone)
    }

    private func performSave() async -> Bool {
        // Checked again here: sign-out can come between claiming the lane and writing.
        guard !isDetached else { return false }
        saveState = .saving
        do {
            if draftId == nil {
                let pending = try pendingCreate ?? (JarvisMailKey.new(), createInput(), fields)
                pendingCreate = pending
                let draft = try await adapter.createDraft(pending.input, key: pending.key)
                pendingCreate = nil
                adopt(draft, sent: pending.sent, isNew: true)
            }
            if !isDetached, let draftId, let revision, let patch = try changes(), !patch.isEmpty {
                let sent = fields
                maybeWritten = sent
                persist()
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
            // Changed somewhere else: take what Gmail has, keep what is typed here, and ask for a new review.
            // The refused write is not there, and a read that fails says why itself.
            maybeWritten = nil
            if await read() {
                step = .edit
                error = isConflicted ? Self.changedNote
                    : "This draft also changed somewhere else. Read it before sending."
                saveState = .failed(isConflicted ? Self.changedNote : "Changed elsewhere")
            }
        } catch {
            let failure = error as? JarvisMailError
            let isUnknown = failure?.outcomeUnknown == true
            if !isUnknown {
                pendingCreate = nil
                maybeWritten = nil
            }
            // What a lost answer left in Gmail is only known by reading it.
            if draftId != nil && (isUnknown || failure?.code == .content) { distrust(error) }
            saveState = .failed(failureText(error))
        }
        persist()
        return false
    }

    /// Read when a picker opens.
    public func attachChoice() -> JarvisMailAttachChoice {
        JarvisMailAttachChoice(composer: id, removals: removals, recreates: isRemoved && lostFiles.isEmpty)
    }

    public func attach(name: String, mimeType: String, data: Data, choice: JarvisMailAttachChoice) async {
        guard choice.composer == id else { return }
        guard data.count <= 10 * 1024 * 1024 else {
            error = "\(name) is larger than 10 MB."
            return
        }
        uploading += 1
        defer { uploading -= 1 }
        // Only a removal on screen when the picker opened is recreated; one found since is named as lost.
        let press = choice.recreates && isRemoved && lostFiles.isEmpty ? choice.removals : nil
        // Saving first waits for a read or save under way, so a conflict or removal is known before adding.
        guard await save(force: true, press: press) else {
            if removals != choice.removals {
                leftBehind(name)
            } else if press == nil && holdNote != nil {
                sayReviewFirst()
            }
            return
        }
        do {
            // The save may have outlasted the sign-in.
            guard !isDetached else { return }
            let attachment = try await adapter.upload(
                JarvisMailUpload(name: name, mimeType: mimeType, data: data), key: JarvisMailKey.new())
            if await readyToWrite() {
                if isConflicted { return sayReviewFirst() }
                if await replaceAttachments({ $0.map { .existing($0.id) } + [.upload(attachment.id)] }) { return }
            }
        } catch {
            self.error = JarvisMailStore.message(error)
        }
        if draftId == nil { leftBehind(name) }
    }

    private func sayReviewFirst() {
        error = (isRemoved ? "Removed or sent in Gmail." : "Also changed in Gmail.") + " Review first, then attach."
    }

    /// A file that did not go along with a removed draft.
    private func leftBehind(_ file: String) {
        guard isRemoved, !lostFiles.contains(file) else { return }
        lostFiles.append(file)
        error = removedNote
        saveState = .failed(removedNote)
        persist()
    }

    public func remove(_ attachment: JarvisMailAttachment) async {
        uploading += 1
        defer { uploading -= 1 }
        _ = await replaceAttachments { $0.filter { $0.id != attachment.id }.map { .existing($0.id) } }
    }

    /// Writes only the files, in turn with reads and saves, so unsaved text stays.
    private func replaceAttachments(
        _ make: @escaping @MainActor ([JarvisMailAttachment]) -> [JarvisMailAttachmentRef]
    ) async -> Bool {
        guard await readyToWrite() else { return false }
        return await exclusively {
            guard !self.isDetached, !self.needsReread, let draftId = self.draftId,
                  let revision = self.revision else { return false }
            let sent = self.fields, unsaved = self.unsavedFields
            do {
                let patch = JarvisMailDraftPatch(attachments: make(self.attachments))
                let draft = try await self.adapter.patchDraft(draftId, revision: revision, patch,
                                                              key: JarvisMailKey.new())
                self.step = .edit
                self.merge(draft, unsaved: unsaved, before: sent)
                self.persist()
                return true
            } catch {
                if Self.isGone(error) {
                    self.loseDraft()
                } else {
                    if (error as? JarvisMailError)?.code == .content { self.distrust(error) }
                    self.error = self.failureText(error)
                }
                return false
            }
        }
    }

    /// What Review must say once before writing: what it would replace or leave behind.
    private var warning: String? {
        if isConflicted { return "Press Review again to replace Gmail's newer text with this." }
        guard isRemoved, !lostFiles.isEmpty else { return nil }
        return "Press Review again to make a new Gmail draft, without \(lostFiles.joined(separator: ", "))."
    }

    /// True once Dan has been told the current warning for this Gmail revision; otherwise tells him now.
    private func isAcknowledged() -> Bool {
        guard let note = warning else { return true }
        if acknowledged?.note == note && acknowledged?.revision == revision { return true }
        acknowledged = (note, revision)
        error = note
        return false
    }

    @discardableResult
    public func review() async -> Bool {
        guard canReview, !isReviewing else { return false }
        isReviewing = true
        defer { isReviewing = false }
        guard await save(force: false, press: removals), !isDirty, canReview, let draftId, let revision else {
            // A removal or conflict this press found is said now; only another press acts on it.
            if !needsReread && (saved != nil || isRemoved) { _ = isAcknowledged() }
            return false
        }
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
        guard !isSending else { return nil }
        isSending = true
        defer { isSending = false }
        await settle()
        guard !isDetached else { return nil }
        // A failed read has gone back to editing; it is never silent about why nothing was sent.
        guard !needsReread else {
            step = .edit
            error = error ?? "Gmail's draft could not be read, so nothing was sent. Review it again."
            return nil
        }
        guard step == .review, let reviewed, reviewed.draftId == draftId, reviewed.revision == revision,
              reviewed.fields.matches(fields) else {
            step = .edit
            error = "The message changed after you reviewed it, so nothing was sent. Review it again."
            return nil
        }
        return try await coordinator.send(draftId: reviewed.draftId, revision: reviewed.revision)
    }

    /// Asks Jarvis for a reply to the exact source message. Typed text is never replaced; a suggestion is offered.
    public func suggest() async {
        guard canSuggest, !isDetached, !isSuggesting, !isAwaitingDraft, let threadId, let messageId else { return }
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
            guard !Task.isCancelled, !isDetached else { return }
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
        // An unread draft with nothing typed has nothing to keep, and must not replace what was stored.
        guard !isDetached, let drafts, !isAwaitingDraft else { return }
        guard hasContent || draftId != nil else { return drafts.remove(key) }
        drafts.save(JarvisMailDraftRecord(
            accountId: adapter.accountId, mode: mode, threadId: threadId, messageId: messageId,
            sourceRevision: sourceRevision, quote: quote, to: to, cc: cc, subject: subject, body: body,
            draftId: draftId, revision: revision, touched: touched,
            isUnsaved: hasUnsavedText,
            isRemoved: isRemoved ? true : nil, base: saved ?? restored,
            isConflicted: isConflicted ? true : nil, lostFiles: lostFiles.isEmpty ? nil : lostFiles,
            files: draftFiles.isEmpty ? nil : draftFiles, maybeWritten: maybeWritten
        ), key: key)
    }

    /// The message was sent: nothing is kept.
    func discard() {
        isDiscarded = true
        drafts?.remove(key)
    }

    private func edited(_ field: String, _ changed: Bool) {
        guard changed, !isApplying else { return }
        touched.insert(field)
        error = nil
        if saveState == .saved { saveState = .idle }
    }

    private var fields: Fields { Fields(to: to, cc: cc, subject: subject, body: body) }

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
        isConflicted = false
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
        restored = nil
        maybeWritten = nil
        attachments = draft.attachments
        draftFiles = draft.attachments.map(\.name)
        lostFiles = []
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

    private typealias Fields = JarvisMailDraftText
}

private extension JarvisMailDraftText {
    static let names = ["to", "cc", "subject", "body"]

    init(_ draft: JarvisMailDraft) {
        self.init(to: JarvisMailFormat.addressText(draft.to), cc: JarvisMailFormat.addressText(draft.cc),
                  subject: draft.subject, body: draft.text)
    }

    subscript(name: String) -> String {
        get {
            switch name {
            case "to": to
            case "cc": cc
            case "subject": subject
            default: body
            }
        }
        set {
            switch name {
            case "to": to = newValue
            case "cc": cc = newValue
            case "subject": subject = newValue
            default: body = newValue
            }
        }
    }

    /// Addresses compare as addresses: Gmail writes them its own way.
    func same(_ name: String, as other: Self) -> Bool {
        name == "to" || name == "cc" ? Self.sameAddresses(self[name], other[name]) : self[name] == other[name]
    }

    /// Whether another app changed the words: Gmail and others rewrite line endings and trailing space.
    func sameText(_ name: String, as other: Self) -> Bool {
        guard name == "body" else { return same(name, as: other) }
        let words = { (text: String) in
            var tidy = text.replacingOccurrences(of: "\r\n", with: "\n")
            while tidy.last?.isWhitespace == true { tidy.removeLast() }
            return tidy
        }
        return words(body) == words(other.body)
    }

    func matches(_ other: Self) -> Bool {
        Self.names.allSatisfy { same($0, as: other) }
    }

    static func sameAddresses(_ first: String, _ second: String) -> Bool {
        let parsed = { (text: String) in JarvisMailFormat.addresses(text)?.map { $0.email.lowercased() } }
        return parsed(first).flatMap { one in parsed(second).map { one == $0 } } ?? (first == second)
    }
}
