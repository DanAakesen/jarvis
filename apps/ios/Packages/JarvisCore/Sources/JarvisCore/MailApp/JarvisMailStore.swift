import Foundation
import Observation

/// A short line Mail shows above its bar, with at most one thing to do about it.
public struct JarvisMailNotice: Equatable, Identifiable, Sendable {
    public enum Action: Equatable, Sendable {
        case undo(UUID)
        case cancelSend(String)
        case sendAgain(String)
        case checkSend
    }

    public let id: UUID
    public let text: String
    public let action: Action?
    public let actionTitle: String?
    /// How long it stays. A countdown also draws the time left.
    public let duration: TimeInterval
    public let countsDown: Bool

    init(_ text: String, action: Action? = nil, actionTitle: String? = nil, duration: TimeInterval = 2.5,
         countsDown: Bool = false) {
        id = UUID()
        self.text = text
        self.action = action
        self.actionTitle = actionTitle
        self.duration = duration
        self.countsDown = countsDown
    }
}

/// What Mail hands to Chat: the words and the exact message they are about. Never the message's text.
public struct JarvisMailChatRequest: Equatable, Sendable {
    public let words: String
    public let selection: JarvisMailSelection

    public init(words: String, selection: JarvisMailSelection) {
        self.words = words
        self.selection = selection
    }
}

/// One opening of a conversation by Dan.
public struct JarvisMailConversation: Identifiable, Equatable, Sendable {
    public let id: UUID
    public let threadId: String
    /// Where Dan opened it from, which decides what counts as unread here.
    public let place: JarvisMailPlace
    public var row: JarvisMailRow
    public var messages: [JarvisMailMessage]
    public var isLoading: Bool
    public var error: String?
    public var expanded: Set<String>

    /// The message the reply, Summarize and "to me" are about: the newest that is not an unsent draft.
    public var latest: JarvisMailMessage? { messages.last { !$0.isDraft } ?? messages.last }
}

/// Mail on the iPhone: the list, the open conversation, Dan's changes and what is left to send.
/// The service stays the authority; a change shows at once and is put back if the service does not confirm it.
@MainActor @Observable public final class JarvisMailStore {
    public enum Phase: Equatable, Sendable {
        case idle, loading, ready, reconnect, notConnected
        case failed(String)
    }

    public enum Filter: String, CaseIterable, Identifiable, Sendable {
        case all, unread, needsReply
        public var id: String { rawValue }
        public var title: String {
            switch self {
            case .all: "All"
            case .unread: "Unread"
            case .needsReply: "Needs reply"
            }
        }
    }

    public static let undoSeconds: TimeInterval = 5
    /// How long a list and the counts are shown again without being asked for again.
    public static let freshSeconds: TimeInterval = 60
    static let pageSize = 30

    public private(set) var phase: Phase = .idle
    public private(set) var accountId: String?
    /// Whose Gmail the counts are, for a figure kept outside the store (the icon badge).
    public enum Mailbox: Equatable, Sendable {
        /// Gmail has not answered since sign-in, so a figure kept outside stays.
        case unknown
        /// Switched away, disconnected or waiting for a reconnect.
        case gone
        case account(String)
    }
    public private(set) var mailbox = Mailbox.unknown
    public private(set) var capabilities: JarvisMailCapabilities?
    public private(set) var isOffline = false
    public private(set) var place: JarvisMailPlace = .folder(.inbox)
    public private(set) var filter: Filter = .all
    /// `nil` while not searching.
    public private(set) var query: String?
    public private(set) var isRefreshing = false
    public private(set) var labels: [JarvisMailLabel] = []
    /// Unread messages per label as Gmail counts them. A label it could not count is absent, never zero.
    public private(set) var unreadCounts: [String: Int] = [:]
    public private(set) var needsReplyCount: Int?
    /// Summarize is confirming the shown message before it goes to Chat.
    public private(set) var isPreparingChat = false
    /// Gmail answered and changes can be sent. A saved copy alone is not connected.
    public private(set) var isConnected = false
    public private(set) var selection: Set<String>?
    public internal(set) var notice: JarvisMailNotice?
    /// The send's cancel window or recovery, kept apart so another action never hides it.
    public internal(set) var sendNotice: JarvisMailNotice?
    public private(set) var conversation: JarvisMailConversation?
    public internal(set) var composer: JarvisMailComposer?
    /// The sender's layout of opened messages, by message id. Memory only.
    public internal(set) var presentations: [String: JarvisMailPresentation] = [:]
    /// Opened or read while the Unread view was up; they stay until Dan leaves that filter.
    private var keep: Set<String> = []
    /// Every list read in this session, so another filter or folder shows at once. Memory only.
    private var pages: [ListKey: ListPage] = [:]
    private var paging: Set<ListKey> = []

    @ObservationIgnored let backend: JarvisMailBackend
    @ObservationIgnored private let snapshots: (any JarvisMailSnapshotKeeping)?
    /// What composes keep their text in; taken anew for each sign-in, so an ended one can write nothing.
    @ObservationIgnored private(set) var drafts: (any JarvisMailDraftKeeping)?
    @ObservationIgnored let now: @Sendable () -> Date
    @ObservationIgnored let sleep: @Sendable (TimeInterval) async throws -> Void
    @ObservationIgnored private(set) var adapter: (any JarvisMailAdapter)?
    @ObservationIgnored private(set) var sends: JarvisMailSendCoordinator?
    /// The right to write of this sign-in and account. Sign-out and an account change end it.
    @ObservationIgnored private var session: JarvisMailSession?
    @ObservationIgnored private(set) var generation = UUID()
    /// The status read on its way, shared by everything that needs the account meanwhile.
    @ObservationIgnored private var connecting: (id: UUID, task: Task<Bool, Never>)?
    /// The newest read of each list on its way. An answer to a replaced read is dropped.
    @ObservationIgnored private var reads: [ListKey: ListRead] = [:]
    @ObservationIgnored private var positions: [ListKey: String] = [:]
    /// Dan's changes that a slower list read must not undo.
    @ObservationIgnored private var effects: [String: Effect] = [:]
    /// Moves with every change that may leave a held list behind; a list read before it is read again when shown.
    @ObservationIgnored private var epoch = 0
    /// `epoch` at the last change made elsewhere; an answer asked before it is never shown.
    @ObservationIgnored private var outsideEpoch = 0
    /// Until then lists are read from Gmail itself: the saved copy learns of a change made elsewhere only at its next
    /// sync.
    @ObservationIgnored private var directUntil = Date.distantPast
    /// A change was made elsewhere, so the next return reads Inbox All and Unread, not only the shown list.
    @ObservationIgnored private var inboxOutdated = false
    /// The newest revision the service has given for a conversation.
    @ObservationIgnored private var known: [String: String] = [:]
    /// Changed without a new revision: read it again before the next change.
    @ObservationIgnored private var outdated: Set<String> = []
    @ObservationIgnored private var seenMessages: [String: Set<String>] = [:]
    /// Draft messages Gmail no longer has, so a saved copy cannot bring them back.
    @ObservationIgnored private var goneDraftMessages: Set<String> = []
    /// Per conversation, the revisions whose draft Gmail no longer has, and its row as Gmail gives it now.
    @ObservationIgnored private var lostDrafts: [String: (stale: Set<String>, row: JarvisMailRow)] = [:]
    @ObservationIgnored private var chains: [String: Task<Void, Never>] = [:]
    @ObservationIgnored private var undos: [UUID: Undo] = [:]
    @ObservationIgnored private var details: [String: JarvisMailDetail] = [:]
    @ObservationIgnored private var detailOrder: [String] = []
    @ObservationIgnored private var markedOpening: UUID?
    @ObservationIgnored private var readIntents: [String: Int] = [:]
    /// Moves when a change of Dan's settles or the account changes; a counts read asked before that is dropped.
    @ObservationIgnored private var countsVersion = 0
    @ObservationIgnored private var mailboxLosses = 0
    /// The read on its way for `countsVersion`, shared by everything that asks meanwhile.
    @ObservationIgnored private var labelsRead: (version: Int, task: Task<Void, Never>)?
    @ObservationIgnored private var countsReadAt: Date?
    /// Changes of Dan's that move counts and have not settled.
    @ObservationIgnored private var countingChanges: Set<UUID> = []
    /// A change has settled since the counts were read, so those held are wrong until a read succeeds.
    @ObservationIgnored private var countsOutdated = false
    /// The load of the open conversation, including its read mark.
    @ObservationIgnored private var loading: Task<Void, Never>?
    @ObservationIgnored var heldComposers: [String: JarvisMailComposer] = [:]
    /// The compose each send came from, by send id, so it is let go once Gmail has sent it.
    @ObservationIgnored var watchedSends: [String: JarvisMailComposer] = [:]
    /// Sends shown as in progress during this run.
    @ObservationIgnored var trackedSends: Set<String> = []
    @ObservationIgnored var presentationOrder: [String] = []
    @ObservationIgnored var presentationReads: Set<String> = []
    /// Layout reads that failed; the text shows until Dan opens the mail again or the connection returns.
    var presentationFailures: Set<String> = []

    public init(backend: JarvisMailBackend, snapshots: (any JarvisMailSnapshotKeeping)? = nil,
                drafts: (any JarvisMailDraftKeeping)? = nil, now: @escaping @Sendable () -> Date = { Date() },
                sleep: @escaping @Sendable (TimeInterval) async throws -> Void = { try await Task.sleep(for: .seconds($0)) }) {
        self.backend = backend
        self.snapshots = snapshots
        self.drafts = drafts?.forThisSignIn()
        self.now = now
        self.sleep = sleep
        Self.alive = Self.alive.filter { $0.store != nil } + [Weak(store: self)]
    }

    private struct Weak { weak var store: JarvisMailStore? }
    /// Every Mail store alive, so sign-out reaches one whose screen is only being replaced.
    private static var alive: [Weak] = []

    /// Sign-out: each store keeps what is on screen and lets go while it can still be written, and only then are the
    /// drafts unbound. Replacing the signed-in shell does not reset a store by itself.
    public static func endSessions(unbinding files: JarvisDraftStore) {
        let stores = alive.compactMap(\.store)
        stores.forEach { $0.reset() }
        files.bind(account: nil)
        stores.forEach { $0.drafts = $0.drafts?.forThisSignIn() }
    }

    // MARK: What the page shows

    public var rows: [JarvisMailRow] { list.rows }

    public var visibleRows: [JarvisMailRow] {
        filter == .unread ? rows.filter { $0.isUnread || keep.contains($0.id) } : rows
    }

    /// Nothing to show and no answer yet for this list, so it is not called empty.
    public var isLoading: Bool { !list.isAnswered && visibleRows.isEmpty }
    public var isLoadingMore: Bool { paging.contains(currentKey) }
    public var listError: String? { list.error }
    public var isPartialSearch: Bool { list.isPartialSearch }
    /// When the shown list was read.
    public var savedAt: Date? { list.savedAt }
    public var canLoadMore: Bool { list.nextCursor != nil }

    /// The mail at the top of the shown list, so coming back lands on it. `nil` at the top.
    public var listPosition: String? {
        get { positions[currentKey] }
        set { positions[currentKey] = newValue == visibleRows.first?.id ? nil : newValue }
    }

    public var title: String {
        query != nil ? "Search" : JarvisMailFormat.title(place, labels: labels)
    }

    public var headerInfo: String? {
        if let selection { return "\(selection.count) selected" }
        if let query, !query.isEmpty { return isLoading ? nil : "\(visibleRows.count) found" }
        if isOffline { return "Offline" }
        if place == .folder(.inbox), let unread = unreadCounts["INBOX"], unread > 0 { return "\(unread) unread" }
        return nil
    }

    public var canCompose: Bool { capabilities?.drafts != false && accountId != nil }

    // MARK: Connecting and reading

    /// The Mail page opening or coming back to the front. What was read moments ago is shown as it is.
    public func activate() async {
        await restoreSnapshot()
        if adapter == nil, await !establish() { return }
        let key = currentKey
        // Drafts are written and discarded wherever Dan reads mail, so a return asks Gmail again, also for a list
        // that shows a draft: the saved copy can lag behind.
        if key.place == .folder(.drafts) { pages[key]?.readAt = nil }
        let read: ReadResult? = showsDraftMark ? await startRead(key, direct: true).value : await freshen(key)
        switch read {
        case nil: await loadLabelsIfStale()
        case .landed: await loadLabels()
        case .failed(let message): showFailure(of: key, message)
        case .superseded: break
        }
        if inboxOutdated {
            inboxOutdated = false
            await freshenInbox()
        }
        await checkDrafts()
        // A draft that could not be opened is read again once Mail is back.
        if let open = composer, open.isAwaitingDraft, open.error != nil { await open.load() }
        await recoverSends()
        await flushDrafts()
    }

    private var showsDraftMark: Bool { place != .folder(.drafts) && rows.contains(where: \.isDraft) }

    /// Signed-in prefetch, so Mail opens on the Inbox's All and Unread lists and its counts. Reads only: nothing is
    /// opened, marked, sent or saved to Gmail and no pictures are fetched. A read that is fresh or already on its way
    /// is not repeated.
    public func prepareForDisplay() async {
        await restoreSnapshot()
        if adapter == nil, await !establish() { return }
        if await freshenInbox() { await loadLabelsIfStale() }
    }

    /// The counts alone, for the icon badge. Counts read within the last minute are used as they are.
    public func prepareCounts() async {
        await restoreSnapshot()
        if adapter == nil, await !establish() { return }
        await loadLabelsIfStale()
    }

    /// Inbox All and Unread, each only if what is held may be old. False when one failed or the account changed.
    @discardableResult
    private func freshenInbox() async -> Bool {
        let run = generation
        for filter in [Filter.all, .unread] {
            let read = await freshen(ListKey(place: .folder(.inbox), filter: filter))
            if case .failed = read { return false }
            guard run == generation else { return false }
        }
        return true
    }

    /// The open page's sync: the list, then Gmail's own unread counts, so a change made elsewhere shows.
    public func sync() async {
        if await reload() { await loadLabels() }
    }

    /// Dan's "Try again" and a changed account: the status, then the shown list and counts read afresh.
    public func connect() async {
        guard await establish() else { return }
        await reload()
        await loadLabels()
        await recoverSends()
        await flushDrafts()
    }

    private func restoreSnapshot() async {
        // Only before anything is shown: never over a connected account or Google's sign-in notice.
        func isBlank() -> Bool {
            switch phase {
            case .idle, .failed: accountId == nil && rows.isEmpty
            default: false
            }
        }
        guard isBlank(), let snapshot = await snapshots?.load(), isBlank() else { return }
        accountId = snapshot.accountId
        list = ListPage(rows: snapshot.rows, savedAt: snapshot.savedAt, isAnswered: !snapshot.rows.isEmpty)
        phase = .ready
    }

    /// Asks which account is linked, once for everyone asking meanwhile. Reads no mail. True when it is ready.
    private func establish() async -> Bool {
        if let connecting { return await connecting.task.value }
        let id = UUID()
        let task = Task { @MainActor [weak self] in await self?.readStatus() ?? false }
        connecting = (id, task)
        let ready = await task.value
        if connecting?.id == id { connecting = nil }
        return ready
    }

    private func readStatus() async -> Bool {
        let run = generation
        // A status asked before Gmail was lost says nothing about it now.
        let lost = mailboxLosses
        if rows.isEmpty && !list.isAnswered { phase = .loading }
        do {
            let status = try await backend.status()
            guard run == generation, lost == mailboxLosses else { return false }
            isOffline = false
            if let accountId, let next = status.accountId, accountId != next {
                // Answers still on their way belong to the other account.
                generation = UUID()
                clearContent()
                loseMailbox()
            }
            capabilities = status.capabilities
            switch status.state {
            case .ready:
                guard let id = status.accountId else {
                    phase = .failed("Mail returned no account.")
                    return false
                }
                accountId = id
                // The same sign-in and account keep their session, so a reconnect strands nothing.
                if session?.hasEnded != false {
                    let drafts = self.drafts
                    session = JarvisMailSession { drafts?.hasEnded == true }
                }
                guard let session else { return false }
                let adapter = session.holding(backend.adapter(id))
                self.adapter = adapter
                sends = JarvisMailSendCoordinator(mail: adapter, store: backend.pendingSends, session: session)
                list.error = nil
                phase = .ready
                isConnected = true
                mailbox = .account(id)
                return true
            case .reconnect:
                phase = .reconnect
                loseMailbox()
            case .notConnected:
                phase = .notConnected
                loseMailbox()
            case .unavailable:
                list.error = "Mail is unavailable right now."
                phase = isLoading ? .failed("Mail is unavailable right now.") : .ready
            }
        } catch {
            guard run == generation, lost == mailboxLosses else { return false }
            if Self.isNetwork(error) { isOffline = true } else { list.error = Self.message(error) }
            phase = isLoading ? .failed(Self.message(error)) : .ready
        }
        return false
    }

    /// Set by the network path, so changes are refused at once while there is no connection.
    public func setOnline(_ online: Bool) async {
        if !online {
            isOffline = true
        } else if isOffline {
            isOffline = false
            presentationFailures = []
            // Anything may have changed meanwhile.
            markListsStale()
            await activate()
        }
    }

    /// `direct` reads Gmail itself, for an outcome the service could not confirm. False when nothing could be read.
    @discardableResult
    public func reload(direct: Bool = false) async -> Bool {
        guard adapter != nil else {
            if phase != .loading { await connect() }
            return false
        }
        if case .landed = await readShown(direct: direct) { return true }
        return false
    }

    private func readShown(direct: Bool) async -> ReadResult {
        let key = currentKey
        let result = await startRead(key, direct: direct).value
        if case .failed(let message) = result { showFailure(of: key, message) }
        return result
    }

    /// For a confirmed change to mail made elsewhere, in Chat or Voice. It asks nothing itself: the next return reads
    /// Inbox All, Unread and the counts from Gmail. Rows stay up until then; counts from before are not shown.
    public func invalidateLists() {
        markListsStale()
        outsideEpoch = epoch
        directUntil = now().addingTimeInterval(Self.freshSeconds)
        inboxOutdated = true
        // Drops a count on its way and keeps the next one from joining it.
        countsVersion += 1
        countsOutdated = true
        unreadCounts = [:]
        needsReplyCount = nil
    }

    /// Lists and counts held so far are read again, behind what is shown, the next time they are shown.
    func markListsStale() {
        epoch += 1
        countsReadAt = nil
    }

    private func isFresh(_ key: ListKey) -> Bool {
        guard adapter != nil, phase == .ready, !isOffline, let page = pages[key], page.error == nil,
              page.epoch == epoch, let readAt = page.readAt else { return false }
        return now().timeIntervalSince(readAt) < Self.freshSeconds
    }

    /// Joins the read of a list already on its way, or starts one when what is held may be old. `nil` when it is not.
    private func freshen(_ key: ListKey) async -> ReadResult? {
        if isFresh(key) { return nil }
        if let running = reads[key], running.epoch == epoch { return await running.task.value }
        guard adapter != nil else { return .superseded }
        return await startRead(key, direct: false).value
    }

    /// Reads one list into that list, whichever is shown by the time it answers.
    private func startRead(_ key: ListKey, direct: Bool) -> Task<ReadResult, Never> {
        let id = UUID()
        let run = generation
        let requested = epoch
        let limit = min(100, max(Self.pageSize, pages[key]?.rows.count ?? 0))
        let task = Task { @MainActor [weak self] () -> ReadResult in
            guard let self, let adapter = self.adapter, run == self.generation else { return .superseded }
            do {
                let (page, request) = try await self.firstPage(adapter, key, limit: limit, direct: direct)
                guard run == self.generation, self.reads[key]?.id == id else { return .superseded }
                // Asked before a change made elsewhere: ask again rather than show it.
                if requested < self.outsideEpoch { return await self.startRead(key, direct: direct).value }
                self.reads[key] = nil
                self.land(page, request, in: key, requested: requested, read: id)
                if key == .inbox, let accountId = self.accountId {
                    await self.snapshots?.save(JarvisMailSnapshot(
                        accountId: accountId, savedAt: self.now(),
                        rows: Array((self.pages[key]?.rows ?? []).prefix(Self.pageSize))))
                }
                return .landed
            } catch {
                guard run == self.generation, self.reads[key]?.id == id else { return .superseded }
                self.reads[key] = nil
                self.handle(error, in: key)
                return .failed(Self.message(error))
            }
        }
        reads[key] = ListRead(id: id, epoch: requested, task: task)
        return task
    }

    /// A shown list that has never been answered says why, instead of looking empty.
    private func showFailure(of key: ListKey, _ message: String) {
        guard key == currentKey, reads[key] == nil, isLoading, rows.isEmpty, phase == .ready else { return }
        phase = .failed(message)
    }

    public func refresh() async {
        guard let adapter else { return await connect() }
        isRefreshing = true
        defer { isRefreshing = false }
        do {
            _ = try await adapter.mirror.refresh()
        } catch {
            if Self.isNetwork(error) {
                isOffline = true
                show("Needs a connection")
                return
            }
        }
        markListsStale()
        await reload(direct: showsDraftMark)
        await loadLabels()
        await recoverSends()
    }

    public func loadMore() async {
        let key = currentKey
        guard let adapter, let held = pages[key], let cursor = held.nextCursor, let request = held.request,
              !paging.contains(key) else { return }
        paging.insert(key)
        defer { paging.remove(key) }
        let run = generation
        let requested = epoch
        do {
            let page = try await fetch(adapter, request, cursor: cursor)
            guard run == generation, pages[key]?.read == held.read else { return }
            append(page, to: key, requested: requested)
        } catch {
            guard run == generation, pages[key]?.read == held.read else { return }
            if (error as? JarvisMailError)?.code == .conflict {
                _ = await startRead(key, direct: false).value
            } else {
                handle(error, in: key)
            }
        }
    }

    public func show(_ next: JarvisMailPlace) async {
        switchList(place: next, filter: .all, query: nil)
        await showList()
    }

    public func setFilter(_ next: Filter) async {
        guard next != filter else { return }
        // Needs reply is an Inbox suggestion, as on Windows.
        let isInbox = next == .needsReply || place == .folder(.needsReply)
        switchList(place: isInbox ? .folder(.inbox) : place, filter: next, query: query)
        await showList()
    }

    public func beginSearch() {
        guard query == nil else { return }
        switchList(place: place, filter: .all, query: "")
        selection = nil
        Task { await showList() }
    }

    public func search(_ text: String) async {
        guard query != nil else { return }
        switchList(place: place, filter: filter, query: text)
        if currentKey.search == nil {
            await showList()
        } else {
            await reload()
        }
    }

    public func endSearch() async {
        guard query != nil else { return }
        switchList(place: place, filter: filter, query: nil)
        await showList()
    }

    /// Shows another list at once when it is held, and keeps the one Dan leaves as he left it.
    private func switchList(place: JarvisMailPlace, filter: Filter, query: String?) {
        let old = currentKey
        self.place = place
        self.filter = filter
        self.query = query
        let next = currentKey
        guard next != old else { return }
        keep = []
        selection = nil
        let left = pages[old]
        if old.search != nil {
            // Searches are not kept.
            pages[old] = nil
            reads[old] = nil
            positions[old] = nil
        } else if old.filter == .unread, var page = left {
            page.rows.removeAll { !$0.isUnread }
            if page.rows.isEmpty && page.nextCursor != nil { page.isAnswered = false }
            pages[old] = page
        }
        // Until a new search answers, the rows before it stay up.
        if next.search != nil { pages[next] = ListPage(rows: left?.rows ?? [], savedAt: left?.savedAt) }
        // Dan acts on what is shown, unless a change of his since it was read says otherwise.
        for row in rows where !(effects[row.threadId]?.stale.contains(row.revision) ?? false) {
            known[row.threadId] = row.revision
        }
        if case .failed = phase, adapter != nil || list.isAnswered { phase = .ready }
    }

    private func showList() async {
        if adapter == nil, await !establish() { return }
        let key = currentKey
        switch await freshen(key) {
        case .landed: await loadLabelsIfStale()
        case .failed(let message): showFailure(of: key, message)
        case .superseded, nil: break
        }
    }

    /// Folder and label names, and the unread messages Gmail counts for each. A read asked before a change of Dan's
    /// settled is dropped.
    public func loadLabels() async {
        guard let adapter else { return }
        if let read = labelsRead, read.version == countsVersion { return await read.task.value }
        let version = countsVersion
        let run = generation
        let task = Task { @MainActor [weak self] in
            let answer: Result<[JarvisMailLabel], any Error>
            do { answer = .success(try await adapter.labels()) } catch { answer = .failure(error) }
            guard let self, run == self.generation, version == self.countsVersion else { return }
            switch answer {
            case .success(let list): self.land(list)
            case .failure(let error):
                // Another account or none: its count must not stay on as if it were this one's.
                switch (error as? JarvisMailError)?.code {
                case .accountChanged, .reconnect, .notConnected: self.handle(error)
                default: self.land(nil)
                }
            }
        }
        labelsRead = (version, task)
        await task.value
        if labelsRead?.task == task { labelsRead = nil }
    }

    private func loadLabelsIfStale() async {
        if let countsReadAt, !countsOutdated, now().timeIntervalSince(countsReadAt) < Self.freshSeconds { return }
        await loadLabels()
    }

    private func land(_ list: [JarvisMailLabel]?) {
        guard let list else {
            // A number from before Dan's change would be wrong, so none is shown.
            if countsOutdated { unreadCounts = [:] }
            return
        }
        countsOutdated = false
        countsReadAt = now()
        labels = list.filter { $0.type == .user }.sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
        let counts = Dictionary(list.compactMap { label in label.unread.map { (label.id, $0) } },
                                uniquingKeysWith: { _, new in new })
        // Mail changed somewhere: lists held but not shown may be behind it.
        if !unreadCounts.isEmpty && counts != unreadCounts { staleLists(except: currentKey) }
        unreadCounts = counts
        if let accountId { mailbox = .account(accountId) }
    }

    /// Gmail is switched away, disconnected or needs a reconnect: its counts go, and every read asked before is
    /// dropped, so none of them can bring them back.
    private func loseMailbox() {
        mailbox = .gone
        unreadCounts = [:]
        mailboxLosses += 1
        countsVersion += 1
        labelsRead = nil
        connecting = nil
        reads = [:]
        markListsStale()
    }

    private func staleLists(except key: ListKey) {
        let isCurrent = pages[key]?.epoch == epoch
        epoch += 1
        if isCurrent { pages[key]?.epoch = epoch }
    }

    /// Changes that move Gmail's unread counts.
    private static let countedActions: Set<JarvisMailAction> = [
        .read, .unread, .archive, .inbox, .spam, .unspam, .trash, .restore,
    ]

    /// Reads Gmail's counts once, when the last change on its way has settled. They are never worked out from the
    /// rows, which hold conversations, not messages.
    private func recounting(_ change: Task<Void, Never>) -> Task<Void, Never> {
        let id = UUID()
        countingChanges.insert(id)
        return Task { @MainActor [weak self] in
            await change.value
            // Gone after sign-out or an account switch.
            guard let self, self.countingChanges.remove(id) != nil else { return }
            self.countsVersion += 1
            self.countsOutdated = true
            if self.countingChanges.isEmpty { await self.loadLabels() }
        }
    }

    /// Only a complete answer is counted; otherwise no number is shown.
    public func loadNeedsReplyCount() async {
        guard let adapter else { return }
        let run = generation
        let requested = epoch
        guard let page = try? await adapter.mirror.home(.needsReply, cursor: nil, limit: 100),
              run == generation, requested >= outsideEpoch else { return }
        needsReplyCount = page.nextCursor == nil && page.isExhaustive ? page.items.count : nil
    }

    // MARK: Selecting

    public func beginSelecting(_ id: String? = nil) {
        selection = Set(id.map { [$0] } ?? [])
    }

    public func toggleSelection(_ id: String) {
        guard selection != nil else { return }
        if selection?.remove(id) == nil { selection?.insert(id) }
    }

    public func endSelecting() {
        selection = nil
    }

    private func selectedRows(_ ids: [String]) -> [JarvisMailRow] {
        ids.compactMap { id in rows.first { $0.id == id } ?? (conversation?.row.id == id ? conversation?.row : nil) }
    }

    // MARK: Changes

    @discardableResult
    public func toggleRead(_ ids: [String]) -> Task<Void, Never>? {
        let unread = selectedRows(ids).contains { $0.isUnread }
        return perform(unread ? .read : .unread, on: ids)
    }

    @discardableResult
    public func toggleStar(_ ids: [String]) -> Task<Void, Never>? {
        let unstarred = selectedRows(ids).contains { !$0.isStarred }
        return perform(unstarred ? .star : .unstar, on: ids)
    }

    @discardableResult
    public func toggleLabel(_ labelId: String, _ ids: [String]) -> Task<Void, Never>? {
        let missing = selectedRows(ids).contains { !$0.labelIds.contains(labelId) }
        return perform(missing ? .addLabel : .removeLabel, on: ids, labelId: labelId)
    }

    /// Shows the change at once, then asks the service. `nil` when nothing may change now.
    @discardableResult
    public func perform(_ action: JarvisMailAction, on ids: [String], labelId: String? = nil) -> Task<Void, Never>? {
        guard allowChange(), let adapter else { return nil }
        var found: [Target] = []
        for id in ids {
            let target: Target? = if let index = rows.firstIndex(where: { $0.id == id }) {
                Target(row: rows[index], index: index)
            } else if let conversation, conversation.row.id == id {
                Target(row: conversation.row, index: rows.count)
            } else {
                nil
            }
            if let target, !found.contains(where: { $0.row.threadId == target.row.threadId }) { found.append(target) }
        }
        guard !found.isEmpty else { return nil }
        let targets = found
        let threads = targets.map(\.row.threadId)
        if action == .read || action == .unread {
            for id in threads { readIntents[id, default: 0] += 1 }
            // A choice Dan makes while the conversation is open is never overridden by opening it.
            if let conversation, threads.contains(conversation.threadId) { markedOpening = conversation.id }
        }
        if filter == .unread && action == .read { keep.formUnion(targets.map(\.row.id)) }
        // A newer change replaces the offer to undo an older one.
        clearUndo()
        let change = JarvisMailLabelChange(action, labelId: labelId)
        for target in targets { record(change, on: target.row) }
        apply(change, to: Set(threads))
        for target in targets {
            var row = target.row
            row.labelIds = change.applied(to: row.labelIds)
            shelve(row)
        }
        selection = nil
        let committed = enqueue(threads) { [weak self] in
            await self?.commit(action, labelId: labelId, targets: targets, adapter: adapter)
        }
        return Self.countedActions.contains(action) ? recounting(committed) : committed
    }

    /// Reverses one change with exactly the revisions its results returned. A later change is never overwritten.
    @discardableResult
    public func undo(_ id: UUID) -> Task<Void, Never>? {
        guard let record = undos[id], allowChange(), let adapter else { return nil }
        undos[id] = nil
        notice = nil
        epoch += 1
        for target in record.targets {
            effects[target.row.threadId] = nil
            reinsert(target)
        }
        return recounting(enqueue(record.targets.map(\.row.threadId)) { [weak self] in
            await self?.commitUndo(record, adapter: adapter)
        })
    }

    private func commitUndo(_ record: Undo, adapter: any JarvisMailAdapter) async {
        let run = generation
        let results: [JarvisMailActionResult]
        do {
            results = try await adapter.undo(record.undo, key: JarvisMailKey.new())
        } catch {
            guard run == generation else { return }
            for item in record.undo.items { outdated.insert(item.threadId) }
            show((error as? JarvisMailError)?.outcomeUnknown == true
                    ? "Jarvis could not confirm the Undo. Check the conversation." : Self.message(error), duration: 5)
            handle(error)
            await reload(direct: true)
            return
        }
        guard run == generation else { return }
        var refused = 0
        var unconfirmed = 0
        for (item, result) in zip(record.undo.items, results) {
            switch result.status {
            case .applied, .unchanged:
                settle(item.threadId, sent: item.expectedRevision, result: result)
            case .uncertain:
                unconfirmed += 1
                outdated.insert(item.threadId)
            case .conflict, .failed:
                refused += 1
                outdated.insert(item.threadId)
            }
        }
        if unconfirmed > 0 {
            show("Jarvis could not confirm the Undo. Check the conversation.", duration: 5)
        } else if refused == results.count {
            show("Could not undo. It changed since, so it was left as it is.", duration: 5)
        } else if refused > 0 {
            show("Could not undo \(refused) of \(results.count). They changed since.", duration: 5)
        }
        await reload(direct: refused + unconfirmed > 0)
    }

    private func commit(_ action: JarvisMailAction, labelId: String?, targets: [Target],
                        adapter: any JarvisMailAdapter) async {
        let run = generation
        var outcome = Outcome()
        var items: [(Target, JarvisMailActionItem)] = []
        for target in targets {
            do {
                if let revision = try await revision(for: target.row, adapter: adapter) {
                    items.append((target, JarvisMailActionItem(threadId: target.row.threadId, expectedRevision: revision)))
                } else {
                    outcome.arrived.append(target)
                }
            } catch {
                outcome.refused.append(target)
            }
            guard run == generation else { return }
        }
        var drafted: [Target] = []
        if !items.isEmpty {
            do {
                let results = try await adapter.act(items.map(\.1), action, labelId: labelId, key: JarvisMailKey.new())
                guard run == generation else { return }
                for ((target, item), result) in zip(items, results) {
                    switch result.status {
                    case .applied, .unchanged:
                        settle(item.threadId, sent: item.expectedRevision, result: result)
                        outcome.confirm(target, [result])
                    case .conflict where result.error == "draft_present": drafted.append(target)
                    case .conflict, .failed: outcome.refused.append(target)
                    case .uncertain: outcome.unconfirmed.append(target)
                    }
                }
            } catch {
                guard run == generation else { return }
                handle(error)
                if (error as? JarvisMailError)?.outcomeUnknown == true {
                    outcome.unconfirmed += items.map(\.0)
                } else {
                    outcome.refused += items.map(\.0)
                    outcome.reason = Self.message(error)
                }
            }
        }
        // A conversation holding a draft refuses a whole-thread change; its messages are named one by one.
        for target in drafted {
            switch await changeMessages(action, labelId: labelId, row: target.row, adapter: adapter) {
            case .done(let results): outcome.confirm(target, results)
            case .arrived: outcome.arrived.append(target)
            case .refused: outcome.refused.append(target)
            case .unconfirmed: outcome.unconfirmed.append(target)
            }
            guard run == generation else { return }
        }
        // Refused changes go back at once. An unconfirmed one is never assumed either way: Gmail is read again.
        restore(outcome.refused + outcome.arrived)
        for target in outcome.refused + outcome.arrived + outcome.unconfirmed { outdated.insert(target.row.threadId) }
        for target in outcome.unconfirmed { effects[target.row.threadId] = nil }
        report(action, labelId: labelId, outcome: outcome, total: targets.count)
        if !outcome.unconfirmed.isEmpty {
            // Put back only when Gmail could not be read; a read that a newer one replaced says nothing.
            if case .failed = await readShown(direct: true), run == generation { restore(outcome.unconfirmed) }
        } else if !outcome.refused.isEmpty || !outcome.arrived.isEmpty {
            await reload()
        } else if rows.isEmpty && !list.isAnswered {
            // Dan emptied a list with more behind it.
            await showList()
        }
    }

    private enum MessageOutcome {
        case done([JarvisMailActionResult])
        case arrived, refused, unconfirmed
    }

    private func changeMessages(_ action: JarvisMailAction, labelId: String?, row: JarvisMailRow,
                                adapter: any JarvisMailAdapter) async -> MessageOutcome {
        do {
            let detail = try await adapter.detail(threadId: row.threadId, messageId: nil)
            guard row.holdsSameMessages(as: detail, seen: seenMessages[row.threadId]) else { return .arrived }
            let change = JarvisMailLabelChange(action, labelId: labelId)
            let messages = detail.messages.filter {
                !$0.isDraft && change.applied(to: Set($0.labelIds)) != Set($0.labelIds)
            }
            guard !messages.isEmpty else { return .done([]) }
            let items = messages.map {
                JarvisMailActionItem(threadId: row.threadId, messageId: $0.messageId, expectedRevision: $0.revision)
            }
            outdated.insert(row.threadId)
            let results = try await adapter.act(items, action, labelId: labelId, key: JarvisMailKey.new())
            if results.allSatisfy({ $0.status == .applied || $0.status == .unchanged }) { return .done(results) }
            // Some messages changed and others did not: read it again rather than claim either.
            if results.contains(where: { $0.status == .applied || $0.status == .uncertain }) { return .unconfirmed }
            return .refused
        } catch {
            outdated.insert(row.threadId)
            return (error as? JarvisMailError)?.outcomeUnknown == true ? .unconfirmed : .refused
        }
    }

    /// Confirmed, partial, refused and unconfirmed outcomes are told apart. Undo covers only proven changes.
    private func report(_ action: JarvisMailAction, labelId: String?, outcome: Outcome, total: Int) {
        let word: String? = switch action {
        case .archive: "Archived"
        case .trash: "Moved to Trash"
        case .spam: "Moved to Spam"
        case .inbox, .unspam, .restore: "Moved to Inbox"
        case .addLabel: "Label added"
        case .removeLabel: "Label removed"
        case .read, .unread, .star, .unstar, .important, .unimportant: nil
        }
        let changed = outcome.changed
        let refused = outcome.refused.count + outcome.arrived.count
        let unconfirmed = outcome.unconfirmed.count
        let undo = word != nil && unconfirmed == 0
            ? JarvisMailUndo(after: action, labelId: labelId, results: outcome.results) : nil
        let text: String
        if refused + unconfirmed == 0 {
            guard let word else { return }
            text = changed.isEmpty ? "Already up to date"
                : total > 1 ? "\(changed.count) conversations. \(word)" : word
        } else if total == 1 {
            if unconfirmed > 0 {
                text = "Jarvis could not confirm that change. Check the conversation."
            } else if !outcome.arrived.isEmpty {
                text = "New mail arrived in this conversation, so nothing was changed."
            } else {
                text = outcome.reason ?? "That change was refused, so nothing was changed."
            }
        } else {
            var parts: [String] = []
            if !changed.isEmpty { parts.append("\(word ?? "Changed") \(changed.count) of \(total).") }
            if unconfirmed > 0 { parts.append("\(unconfirmed) not confirmed; check before doing it again.") }
            if refused > 0 { parts.append("\(refused) refused and left as before.") }
            text = parts.joined(separator: " ")
        }
        guard let undo else { return show(text, duration: refused + unconfirmed > 0 ? 5 : 2.5) }
        let id = UUID()
        undos = [id: Undo(undo: undo, targets: changed)]
        notice = JarvisMailNotice(text, action: .undo(id),
                                  actionTitle: refused > 0 ? "Undo \(changed.count)" : "Undo",
                                  duration: Self.undoSeconds, countsDown: true)
    }

    /// The revision to change a conversation with. After a change without one, a fresh read supplies it, unless mail
    /// Dan has not seen arrived in the meantime.
    private func revision(for row: JarvisMailRow, adapter: any JarvisMailAdapter,
                          where holds: (JarvisMailDetail) -> Bool = { _ in true }) async throws -> String? {
        let id = row.threadId
        guard outdated.contains(id) else { return known[id] ?? row.revision }
        let detail = try await adapter.detail(threadId: id, messageId: nil)
        guard row.holdsSameMessages(as: detail, seen: seenMessages[id]), holds(detail) else { return nil }
        outdated.remove(id)
        known[id] = detail.thread.revision
        return detail.thread.revision
    }

    private func settle(_ threadId: String, sent: String, result: JarvisMailActionResult) {
        if let revision = result.revision {
            known[threadId] = revision
            outdated.remove(threadId)
            setRevision(revision, of: threadId)
        } else if result.status == .applied {
            outdated.insert(threadId)
        } else {
            known[threadId] = sent
            setRevision(sent, of: threadId)
        }
        epoch += 1
        effects[threadId]?.stale.insert(sent)
        effects[threadId]?.epoch = epoch
    }

    private func setRevision(_ revision: String, of threadId: String) {
        for (key, page) in pages {
            guard let index = page.rows.firstIndex(where: { $0.threadId == threadId }) else { continue }
            pages[key]?.rows[index].revision = revision
        }
    }

    private func enqueue(_ threads: [String], _ work: @escaping @MainActor () async -> Void) -> Task<Void, Never> {
        let earlier = threads.compactMap { chains[$0] }
        let session = session
        let task = Task { @MainActor in
            for prior in earlier { await prior.value }
            // Queued for a sign-in or account that has ended: it neither runs nor reports.
            guard session?.hasEnded != true else { return }
            await work()
        }
        for id in threads { chains[id] = task }
        return task
    }

    private func record(_ change: JarvisMailLabelChange, on row: JarvisMailRow) {
        epoch += 1
        var effect = effects[row.threadId] ?? Effect(change: JarvisMailLabelChange(), stale: [], epoch: epoch)
        effect.change = effect.change.then(change)
        effect.stale.insert(row.revision)
        if let revision = known[row.threadId] { effect.stale.insert(revision) }
        effect.epoch = epoch
        effects[row.threadId] = effect
    }

    private func apply(_ change: JarvisMailLabelChange, to threads: Set<String>) {
        let shown = currentKey
        for (key, page) in pages {
            var next = page
            next.rows = page.rows.compactMap { row in
                guard threads.contains(row.threadId) else { return row }
                var changed = row
                changed.labelIds = change.applied(to: row.labelIds)
                guard change.onlyMarksRead || changed.belongs(to: key.place) else { return nil }
                // Only the shown Unread list keeps what was read.
                return key != shown && key.filter == .unread && !changed.isUnread ? nil : changed
            }
            if next.rows.isEmpty && !page.rows.isEmpty && next.nextCursor != nil { next.isAnswered = false }
            pages[key] = next
        }
        if let current = conversation, threads.contains(current.threadId) {
            conversation?.row.labelIds = change.applied(to: current.row.labelIds)
        }
    }

    /// Puts a row Dan changed or got back into the held lists it now belongs to, where their loaded part reaches it.
    private func shelve(_ row: JarvisMailRow) {
        let shown = currentKey
        let date = row.date ?? .distantPast
        for (key, page) in pages where key != shown && key.search == nil && page.isAnswered
            && (key.filter != .unread || row.isUnread) && row.belongs(to: key.place)
            && !page.rows.contains(where: { $0.id == row.id }) {
            guard key.listsByLabel else {
                // Only Gmail can say whether it joined this list, so an empty one is not called empty.
                if page.rows.isEmpty { pages[key]?.isAnswered = false }
                continue
            }
            if page.nextCursor != nil, let last = page.rows.last, date < (last.date ?? .distantPast) { continue }
            let index = page.rows.firstIndex { ($0.date ?? .distantPast) < date } ?? page.rows.count
            pages[key]?.rows.insert(row, at: index)
        }
    }

    private func restore(_ targets: [Target]) {
        epoch += 1
        for target in targets {
            effects[target.row.threadId] = nil
            reinsert(target)
        }
    }

    private func reinsert(_ target: Target) {
        if conversation?.threadId == target.row.threadId { conversation?.row = target.row }
        for (key, page) in pages {
            if let index = page.rows.firstIndex(where: { $0.id == target.row.id }) {
                pages[key]?.rows[index] = target.row
            }
        }
        if !rows.contains(where: { $0.id == target.row.id }), target.row.belongs(to: place) {
            list.rows.insert(target.row, at: min(target.index, rows.count))
        }
        shelve(target.row)
    }

    // MARK: Conversation

    /// Dan opening a conversation. Only this, after its mail has loaded, marks it read.
    @discardableResult
    public func open(_ row: JarvisMailRow) -> Task<Void, Never> {
        let opening = UUID()
        if filter == .unread { keep.insert(row.id) }
        let saved = withoutGoneDrafts(details[row.threadId]?.messages ?? [])
        var next = JarvisMailConversation(id: opening, threadId: row.threadId, place: place, row: row, messages: saved,
                                          isLoading: true, error: nil, expanded: [])
        if let latest = next.latest { next.expanded = [latest.messageId] }
        conversation = next
        presentationFailures = []
        let task = Task { await load(opening) }
        loading = task
        return task
    }

    @discardableResult
    public func retryOpen() -> Task<Void, Never>? {
        guard let current = conversation else { return nil }
        conversation?.error = nil
        conversation?.isLoading = true
        presentationFailures = []
        let task = Task { await load(current.id) }
        loading = task
        return task
    }

    public func closeConversation() {
        conversation = nil
    }

    public func toggleExpanded(_ messageId: String) {
        if conversation?.expanded.remove(messageId) == nil { conversation?.expanded.insert(messageId) }
    }

    /// Reads a cut-off body again; Dan asks for it.
    public func readAgain() async {
        guard let adapter, let current = conversation, allowOnline() else { return }
        do {
            let result = try await adapter.mirror.refreshThread(current.threadId)
            if result.result == .deferred { show("Jarvis will read it again shortly.") }
            forgetPresentations(of: current.messages.map(\.messageId))
            await load(current.id)
        } catch {
            show(Self.message(error))
        }
    }

    private func load(_ opening: UUID) async {
        guard let current = conversation, current.id == opening else { return }
        guard let adapter else {
            conversation?.isLoading = false
            conversation?.error = "Offline. This conversation is not saved on this iPhone."
            return
        }
        let id = current.threadId
        do {
            var authoritative = false
            let detail: JarvisMailDetail
            if let saved = try? await adapter.mirror.detail(threadId: id),
               saved.messages.allSatisfy({ $0.bodyState == .ready }) {
                detail = saved
            } else {
                detail = try await adapter.detail(threadId: id, messageId: nil)
                authoritative = true
            }
            guard conversation?.id == opening else { return }
            cache(detail)
            seenMessages[id] = Set(detail.messages.filter { !$0.isDraft }.map(\.messageId))
            conversation?.messages = authoritative ? detail.messages : withoutGoneDrafts(detail.messages)
            conversation?.isLoading = false
            conversation?.error = nil
            if conversation?.expanded.isEmpty == true, let latest = conversation?.latest {
                conversation?.expanded = [latest.messageId]
            }
            if authoritative {
                known[id] = detail.thread.revision
                outdated.remove(id)
            }
            isOffline = false
            // Only an unread message of the folder Dan opened from: one filed elsewhere stays unread.
            if markedOpening != opening, detail.messages.contains(where: current.place.showsUnread),
               capabilities?.modify != false {
                markedOpening = opening
                await markRead(detail, in: current.place, authoritative: authoritative, adapter: adapter)
            }
            if !authoritative { await checkDrafts() }
        } catch {
            guard conversation?.id == opening else { return }
            conversation?.isLoading = false
            if Self.isNetwork(error) {
                isOffline = true
                if conversation?.messages.isEmpty == true {
                    conversation?.error = "Offline. This conversation is not saved on this iPhone."
                }
            } else if (error as? JarvisMailError)?.code == .notFound {
                conversation?.error = "This conversation was moved or removed."
                await reload()
            } else {
                conversation?.error = Self.message(error)
            }
        }
    }

    // MARK: Drafts changed elsewhere

    /// A saved copy can still show a draft that was removed or rewritten elsewhere. Gmail itself says which drafts are
    /// left; the received mail on screen stays and nothing is marked.
    func checkDrafts() async {
        guard let adapter, !isOffline, let current = conversation,
              current.messages.contains(where: \.isDraft) else { return }
        let run = generation
        let id = current.threadId
        let detail: JarvisMailDetail?
        do {
            detail = try await adapter.detail(threadId: id, messageId: nil)
        } catch {
            guard (error as? JarvisMailError)?.code == .notFound else { return }
            detail = nil
        }
        guard run == generation, let shown = conversation, shown.id == current.id else { return }
        let had = shown.messages.filter(\.isDraft).map(\.messageId)
        let drafts = detail?.messages.filter(\.isDraft) ?? []
        guard detail == nil || had != drafts.map(\.messageId) else { return }
        conversation?.messages = shown.messages.filter { !$0.isDraft } + drafts
        if let detail { cache(detail) } else { details[id] = nil }
        // Its revision moved; the next change reads it again and refuses mail Dan has not seen.
        outdated.insert(id)
        draftsWentElsewhere(Set(had).subtracting(drafts.map(\.messageId)))
        markListsStale()
        if detail == nil {
            conversation?.error = "This conversation was moved or removed."
            await reload()
        } else {
            _ = await freshen(currentKey)
        }
    }

    /// Gmail no longer has this draft: its row goes now, not when the list is next read.
    func forgetDraft(_ draftId: String) {
        var messages: Set<String> = []
        for key in pages.keys where key.place == .folder(.drafts) {
            messages.formUnion((pages[key]?.rows ?? []).filter { $0.draftId == draftId }.map(\.messageId))
            pages[key]?.rows.removeAll { $0.draftId == draftId }
        }
        draftsWentElsewhere(messages)
        markListsStale()
        Task {
            await checkDrafts()
            _ = await freshen(currentKey)
        }
    }

    private func draftsWentElsewhere(_ messageIds: Set<String>) {
        goneDraftMessages.formUnion(messageIds)
        // Read into a local first: assigning through `conversation?` while reading it is an access conflict.
        let messages = withoutGoneDrafts(conversation?.messages ?? [])
        conversation?.messages = messages
        // A saved copy may still hold them, so lists come from Gmail for a while.
        directUntil = now().addingTimeInterval(Self.freshSeconds)
    }

    private func withoutGoneDrafts(_ messages: [JarvisMailMessage]) -> [JarvisMailMessage] {
        messages.filter { !$0.isDraft || !goneDraftMessages.contains($0.messageId) }
    }

    /// The quiet read mark of an opening. A failure leaves the row unread and is never tried again later.
    private func markRead(_ detail: JarvisMailDetail, in place: JarvisMailPlace, authoritative: Bool,
                          adapter: any JarvisMailAdapter) async {
        let id = detail.thread.threadId
        let intent = readIntents[id, default: 0]
        await recounting(enqueue([id]) { [weak self] in
            guard let self, self.readIntents[id, default: 0] == intent else { return }
            let row = self.conversation?.threadId == id ? self.conversation!.row : JarvisMailRow(detail.thread)
            var expected = detail.thread.revision
            do {
                if self.outdated.contains(id) {
                    guard let fresh = try await self.revision(for: row, adapter: adapter, where: {
                        $0.messages.contains(where: place.showsUnread)
                    }) else { return }
                    expected = fresh
                }
                var result = try await adapter.act([JarvisMailActionItem(threadId: id, expectedRevision: expected)],
                                                   .read, labelId: nil, key: JarvisMailKey.new()).first
                if result?.status == .conflict && result?.error == "draft_present" {
                    if case .done = await self.changeMessages(.read, labelId: nil, row: row, adapter: adapter) {
                        self.confirmRead(row, intent: intent)
                    }
                    return
                }
                if result?.status == .conflict && !authoritative {
                    // The saved copy was behind. One direct read, and only if it holds the same mail.
                    let fresh = try await adapter.detail(threadId: id, messageId: nil)
                    guard fresh.messages.contains(where: place.showsUnread),
                          row.holdsSameMessages(as: fresh, seen: self.seenMessages[id]) else { return }
                    expected = fresh.thread.revision
                    result = try await adapter.act([JarvisMailActionItem(threadId: id, expectedRevision: expected)],
                                                   .read, labelId: nil, key: JarvisMailKey.new()).first
                }
                guard let result, result.status == .applied || result.status == .unchanged else { return }
                self.record(JarvisMailLabelChange(.read), on: row)
                self.settle(id, sent: expected, result: result)
                self.confirmRead(row, intent: intent)
            } catch {
                if Self.isNetwork(error) { self.isOffline = true }
                if (error as? JarvisMailError)?.outcomeUnknown == true { self.outdated.insert(id) }
            }
        }).value
    }

    private func confirmRead(_ row: JarvisMailRow, intent: Int) {
        guard readIntents[row.threadId, default: 0] == intent else { return }
        if filter == .unread { keep.insert(row.id) }
        apply(JarvisMailLabelChange(.read), to: [row.threadId])
    }

    /// Names a selected message as Mail shows it now, so two questions with the same words can be told apart on
    /// screen. Read when drawn, never kept or sent. `nil` once Mail no longer lists its conversation.
    public func shownName(of selection: JarvisMailSelection) -> String? {
        guard selection.accountId == accountId else { return nil }
        let message = conversation?.threadId == selection.threadId
            ? conversation?.messages.first { $0.messageId == selection.messageId } : nil
        let row = rows.first { $0.threadId == selection.threadId }
        let sender: String?, subject: String, date: Date?
        if let message {
            sender = message.labelIds.contains("SENT") ? "You"
                : message.from.name ?? (message.from.isUnknown ? "Unknown sender" : message.from.email)
            (subject, date) = (message.subject, message.date)
        } else if let row {
            // A row speaks for its newest message only; an older one gets the subject alone.
            let isShown = row.messageId == selection.messageId
            (sender, subject, date) = (isShown ? row.sender : nil, row.subject, isShown ? row.date : nil)
        } else {
            return nil
        }
        let time = date.map { JarvisMailFormat.messageTime($0) }
        return [sender, subject.isEmpty ? "No subject" : subject, time].compactMap { $0 }.joined(separator: " · ")
    }

    /// Summarize: the exact message Dan is reading, with its revision after this opening's read mark settled.
    /// `nil` (nothing is sent) if he moved on, the account changed or Gmail could not confirm it.
    public func chatRequest(summarizing message: JarvisMailMessage) async -> JarvisMailChatRequest? {
        guard !isPreparingChat, let adapter, let accountId, let opening = conversation?.id,
              conversation?.threadId == message.threadId, allowOnline() else { return nil }
        isPreparingChat = true
        defer { isPreparingChat = false }
        let run = generation
        // Cached messages show before the opening has loaded and marked the mail read, which changes the revision.
        await loading?.value
        await chains[message.threadId]?.value
        do {
            let revision = try await adapter.currentRevision(threadId: message.threadId, messageId: message.messageId)
            guard run == generation, self.accountId == accountId, conversation?.id == opening,
                  conversation?.messages.contains(where: { $0.messageId == message.messageId }) == true else {
                return nil
            }
            let isPartial = message.bodyState != .ready || message.contentGap.map { $0.status != .alternative } == true
            // Chat may change this mail, so lists are read again when shown.
            markListsStale()
            return JarvisMailChatRequest(
                words: JarvisMailFormat.summarizeRequest(isPartial: isPartial),
                selection: JarvisMailSelection(accountId: accountId, threadId: message.threadId,
                                               messageId: message.messageId, revision: revision)
            )
        } catch {
            if run == generation { show(Self.message(error)) }
            return nil
        }
    }

    public func download(_ attachment: JarvisMailAttachment, of messageId: String) async -> Data? {
        guard let adapter, allowOnline() else { return nil }
        do {
            return try await adapter.download(messageId: messageId, attachmentId: attachment.id)
        } catch {
            show(Self.message(error))
            return nil
        }
    }

    private func cache(_ detail: JarvisMailDetail) {
        let id = detail.thread.threadId
        details[id] = detail
        detailOrder.removeAll { $0 == id }
        detailOrder.append(id)
        if detailOrder.count > 20 { details[detailOrder.removeFirst()] = nil }
    }

    // MARK: Notices

    func show(_ text: String, duration: TimeInterval = 2.5) {
        clearUndo()
        notice = JarvisMailNotice(text, duration: duration)
    }

    private func clearUndo() {
        undos = [:]
        if case .undo = notice?.action { notice = nil }
    }

    /// The view's timer for one notice ran out.
    public func dismissNotice(_ id: UUID) {
        guard notice?.id == id else { return }
        if case .undo(let undoID) = notice?.action { undos[undoID] = nil }
        notice = nil
    }

    // MARK: Failures

    func allowOnline() -> Bool {
        guard isOffline else { return true }
        show("Needs a connection")
        return false
    }

    private func allowChange() -> Bool {
        guard allowOnline() else { return false }
        guard adapter != nil else {
            show("Mail is still connecting.")
            return false
        }
        guard capabilities?.modify != false else {
            show("Google has not allowed changes from Jarvis.")
            return false
        }
        return true
    }

    func handle(_ error: any Error) {
        handle(error, in: currentKey)
    }

    private func handle(_ error: any Error, in key: ListKey) {
        switch (error as? JarvisMailError)?.code {
        case .network: isOffline = true
        case .reconnect:
            phase = .reconnect
            loseMailbox()
        case .notConnected:
            phase = .notConnected
            loseMailbox()
        case .accountChanged:
            clearContent()
            loseMailbox()
            adapter = nil
            sends = nil
            isConnected = false
            phase = .loading
            Task { await connect() }
        case .some: pages[key, default: ListPage()].error = Self.message(error)
        case nil: if !(error is CancellationError) { pages[key, default: ListPage()].error = Self.message(error) }
        }
    }

    static func isNetwork(_ error: any Error) -> Bool {
        (error as? JarvisMailError)?.code == .network
    }

    static func message(_ error: any Error) -> String {
        (error as? JarvisMailError)?.message ?? "Mail could not be reached."
    }

    // MARK: Sign-out and account change

    /// Sign-out: nothing of this account stays in memory.
    public func reset() {
        generation = UUID()
        clearContent()
        connecting = nil
        accountId = nil
        mailbox = .unknown
        adapter = nil
        sends = nil
        isConnected = false
        capabilities = nil
        phase = .idle
        isOffline = false
        drafts = drafts?.forThisSignIn()
    }

    private func clearContent() {
        // First: nothing queued, retried or waiting under this sign-in or account may write from here on.
        session?.end()
        pages = [:]
        paging = []
        reads = [:]
        positions = [:]
        keep = []
        selection = nil
        place = .folder(.inbox)
        filter = .all
        query = nil
        labels = []
        unreadCounts = [:]
        countsVersion += 1
        countsReadAt = nil
        outsideEpoch = 0
        directUntil = .distantPast
        inboxOutdated = false
        labelsRead = nil
        countingChanges = []
        countsOutdated = false
        needsReplyCount = nil
        notice = nil
        sendNotice = nil
        conversation = nil
        // Nothing detached here may keep, write or send anything later. What is on screen is stored first, also when
        // Dan changed it back, so an earlier stored copy cannot return.
        composer?.persist()
        for kept in [composer].compactMap({ $0 }) + heldComposers.values + watchedSends.values { kept.retire() }
        composer = nil
        heldComposers = [:]
        watchedSends = [:]
        trackedSends = []
        effects = [:]
        known = [:]
        outdated = []
        seenMessages = [:]
        goneDraftMessages = []
        lostDrafts = [:]
        chains = [:]
        undos = [:]
        details = [:]
        detailOrder = []
        readIntents = [:]
        presentations = [:]
        presentationOrder = []
        presentationReads = []
        presentationFailures = []
    }

    // MARK: Lists

    /// One list: a folder or label with a filter, or a search of it.
    private struct ListKey: Hashable {
        var place: JarvisMailPlace
        var filter: Filter
        /// The search words, trimmed; `nil` outside search and while its field is empty.
        var search: String?

        static let inbox = ListKey(place: .folder(.inbox), filter: .all)

        /// Whether a row's labels alone say it is listed here. Other lists come only from Gmail.
        var listsByLabel: Bool {
            guard filter != .needsReply else { return false }
            return switch place {
            case .label, .folder(.inbox), .folder(.spam), .folder(.trash): true
            default: false
            }
        }
    }

    private struct ListPage {
        var rows: [JarvisMailRow] = []
        var nextCursor: String?
        var request: ListRequest?
        var isPartialSearch = false
        var savedAt: Date?
        var error: String?
        /// Gmail or a saved copy has answered, so an empty list is truly empty.
        var isAnswered = false
        /// When this run read it, and what had changed by then.
        var readAt: Date?
        var epoch = 0
        /// The read that gave these rows; a next page asked of an older one is dropped.
        var read: UUID?
    }

    private enum ReadResult {
        case landed, superseded
        case failed(String)
    }

    private struct ListRead {
        let id: UUID
        let epoch: Int
        let task: Task<ReadResult, Never>
    }

    private struct ListRequest: Equatable {
        var home: JarvisMailHomeFilter?
        var query: JarvisMailThreadsQuery
        var mirror: Bool
    }

    private var currentKey: ListKey {
        let search = query?.trimmingCharacters(in: .whitespacesAndNewlines)
        return ListKey(place: place, filter: filter, search: search?.isEmpty == false ? search : nil)
    }

    /// The shown list.
    private var list: ListPage {
        get { pages[currentKey] ?? ListPage() }
        set { pages[currentKey] = newValue }
    }

    private func request(_ key: ListKey, limit: Int) -> ListRequest {
        let terms = [key.search, key.filter == .unread ? "is:unread" : nil].compactMap { $0 }
        var home: JarvisMailHomeFilter?
        var folder = key.place
        if key.place == .folder(.inbox) && key.search == nil {
            home = switch key.filter {
            case .all: .all
            case .unread: .unread
            case .needsReply: .needsReply
            }
        } else if key.filter == .needsReply {
            folder = .folder(.needsReply)
        }
        let threads = JarvisMailThreadsQuery(place: folder, search: terms.isEmpty ? nil : terms.joined(separator: " "),
                                             limit: limit)
        return ListRequest(home: home, query: threads, mirror: folder != .folder(.drafts))
    }

    /// The saved copy first; Gmail itself when the copy cannot answer yet or `direct` is asked for.
    private func firstPage(_ adapter: any JarvisMailAdapter, _ key: ListKey, limit: Int,
                           direct: Bool) async throws -> (JarvisMailPage, ListRequest) {
        var next = request(key, limit: limit)
        if direct || now() < directUntil { next.mirror = false }
        if next.mirror {
            do {
                let page = try await fetch(adapter, next, cursor: nil)
                if !page.items.isEmpty || page.isExhaustive { return (page, next) }
            } catch let error as JarvisMailError where [.notFound, .unavailable, .server].contains(error.code) {
                // Fall through to the direct read.
            }
            next.mirror = false
        }
        return (try await fetch(adapter, next, cursor: nil), next)
    }

    private func fetch(_ adapter: any JarvisMailAdapter, _ request: ListRequest,
                       cursor: String?) async throws -> JarvisMailPage {
        var query = request.query
        query.cursor = cursor
        if let home = request.home {
            return request.mirror
                ? try await adapter.mirror.home(home, cursor: cursor, limit: query.limit)
                : try await adapter.home(home, cursor: cursor, limit: query.limit)
        }
        return request.mirror ? try await adapter.mirror.threads(query) : try await adapter.threads(query)
    }

    private func land(_ page: JarvisMailPage, _ request: ListRequest, in key: ListKey, requested: Int, read: UUID) {
        let isShown = key == currentKey
        let held = pages[key] ?? ListPage()
        if !request.mirror && key.place != .folder(.drafts) {
            noteLostDrafts(held.rows, live: page.items.map(JarvisMailRow.init))
        }
        let incoming = listedRows(page, fromCopy: request.mirror).compactMap {
            overlay($0, in: key, requested: requested, isShown: isShown)
        }
        var next = incoming
        if key.filter == .unread && isShown {
            for (index, row) in held.rows.enumerated()
                where keep.contains(row.id) && !next.contains(where: { $0.id == row.id }) {
                next.insert(row, at: min(index, next.count))
            }
        } else if key.filter == .unread {
            next.removeAll { !$0.isUnread }
        }
        // Only a whole Drafts list says a draft is gone.
        var removed: [JarvisMailRow] = []
        if key.place == .folder(.drafts), key.filter == .all, key.search == nil, page.nextCursor == nil {
            let kept = Set(page.items.compactMap(\.draftId))
            removed = held.rows.filter { row in row.draftId.map { !kept.contains($0) } ?? false }
            if !removed.isEmpty { draftsWentElsewhere(Set(removed.map(\.messageId))) }
        }
        let changedElsewhere = !removed.isEmpty || held.isAnswered && Self.differs(held.rows, next)
        let readAt = now()
        pages[key] = ListPage(rows: next, nextCursor: page.nextCursor, request: request,
                              isPartialSearch: key.search != nil && page.isPartial, savedAt: readAt,
                              isAnswered: true, readAt: readAt, epoch: requested, read: read)
        if changedElsewhere {
            staleLists(except: key)
            countsReadAt = nil
        }
        isOffline = false
        guard isShown else { return }
        if phase != .ready { phase = .ready }
        follow(incoming)
    }

    private func append(_ page: JarvisMailPage, to key: ListKey, requested: Int) {
        let isShown = key == currentKey
        let incoming = listedRows(page, fromCopy: pages[key]?.request?.mirror == true).compactMap {
            overlay($0, in: key, requested: requested, isShown: isShown)
        }
        let held = Set(pages[key]?.rows.map(\.id) ?? [])
        pages[key]?.rows += incoming.filter {
            !held.contains($0.id) && (isShown || key.filter != .unread || $0.isUnread)
        }
        pages[key]?.nextCursor = page.nextCursor
        if isShown { follow(incoming) }
    }

    /// A page's rows. Where the saved copy still shows a draft Gmail no longer has, Gmail's row stands in.
    private func listedRows(_ page: JarvisMailPage, fromCopy: Bool) -> [JarvisMailRow] {
        page.items.map(JarvisMailRow.init).map { row in
            guard fromCopy, let lost = lostDrafts[row.threadId], lost.stale.contains(row.revision) else { return row }
            var live = lost.row
            // The copy's row says whether it is unread in this folder.
            if row.isUnread { live.labelIds.insert("UNREAD") } else { live.labelIds.remove("UNREAD") }
            return live
        }
    }

    /// Only Gmail's own answer for a conversation says its draft is gone; a row missing from a page proves nothing.
    private func noteLostDrafts(_ held: [JarvisMailRow], live: [JarvisMailRow]) {
        for row in live {
            guard !row.isDraft else {
                lostDrafts[row.threadId] = nil
                continue
            }
            var stale = lostDrafts[row.threadId]?.stale ?? []
            stale.formUnion(held.filter { $0.threadId == row.threadId && $0.isDraft }.map(\.revision))
            if !stale.isEmpty { lostDrafts[row.threadId] = (stale, row) }
        }
    }

    /// The open conversation and the selection follow what the shown list now says.
    private func follow(_ incoming: [JarvisMailRow]) {
        if let current = conversation, let row = incoming.first(where: { $0.threadId == current.threadId }) {
            conversation?.row = row
        }
        if let selection { self.selection = selection.intersection(rows.map(\.id)) }
    }

    /// Whether a fresh read shows something else than was held, other than a longer or shorter tail.
    private static func differs(_ old: [JarvisMailRow], _ new: [JarvisMailRow]) -> Bool {
        let shared = min(old.count, new.count)
        if shared == 0 { return old.count != new.count }
        return old.prefix(shared).map { [$0.threadId, $0.revision] }
            != new.prefix(shared).map { [$0.threadId, $0.revision] }
    }

    /// A read that started before Dan's change, or that still holds the old revision, must not undo it on screen.
    /// Only the shown list's read says which revision the next change uses.
    private func overlay(_ row: JarvisMailRow, in key: ListKey, requested: Int, isShown: Bool) -> JarvisMailRow? {
        let id = row.threadId
        let effect = effects[id]
        if effect.map({ requested >= $0.epoch && !$0.stale.contains(row.revision) }) ?? true {
            if isShown {
                effects[id] = nil
                known[id] = row.revision
                outdated.remove(id)
            }
            return row
        }
        guard let effect else { return row }
        var changed = row
        changed.labelIds = effect.change.applied(to: row.labelIds)
        if !isShown, effect.stale.contains(row.revision), let latest = known[id], !effect.stale.contains(latest) {
            changed.revision = latest
        }
        return effect.change.onlyMarksRead || changed.belongs(to: key.place) ? changed : nil
    }
}

private struct Effect {
    var change: JarvisMailLabelChange
    var stale: Set<String>
    var epoch: Int
}

private struct Target: Sendable {
    let row: JarvisMailRow
    let index: Int
}

/// How each conversation of one action ended.
private struct Outcome {
    var changed: [Target] = []
    var results: [JarvisMailActionResult] = []
    var refused: [Target] = []
    var arrived: [Target] = []
    var unconfirmed: [Target] = []
    var reason: String?

    mutating func confirm(_ target: Target, _ answers: [JarvisMailActionResult]) {
        results += answers
        if answers.contains(where: { $0.status == .applied }) { changed.append(target) }
    }
}

private struct Undo {
    let undo: JarvisMailUndo
    let targets: [Target]
}
