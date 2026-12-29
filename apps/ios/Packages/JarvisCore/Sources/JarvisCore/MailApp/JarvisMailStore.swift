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
    static let pageSize = 30

    public private(set) var phase: Phase = .idle
    public private(set) var accountId: String?
    public private(set) var capabilities: JarvisMailCapabilities?
    public private(set) var isOffline = false
    public private(set) var place: JarvisMailPlace = .folder(.inbox)
    public private(set) var filter: Filter = .all
    /// `nil` while not searching.
    public private(set) var query: String?
    public private(set) var rows: [JarvisMailRow] = []
    public private(set) var isLoading = false
    public private(set) var isRefreshing = false
    public private(set) var isLoadingMore = false
    public private(set) var listError: String?
    public private(set) var isPartialSearch = false
    public private(set) var savedAt: Date?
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
    private var nextCursor: String?

    @ObservationIgnored let backend: JarvisMailBackend
    @ObservationIgnored private let snapshots: (any JarvisMailSnapshotKeeping)?
    @ObservationIgnored let drafts: (any JarvisMailDraftKeeping)?
    @ObservationIgnored let now: @Sendable () -> Date
    @ObservationIgnored let sleep: @Sendable (TimeInterval) async throws -> Void
    @ObservationIgnored private(set) var adapter: (any JarvisMailAdapter)?
    @ObservationIgnored private(set) var sends: JarvisMailSendCoordinator?
    @ObservationIgnored private(set) var generation = UUID()
    @ObservationIgnored private var listToken = UUID()
    @ObservationIgnored private var listRequest: ListRequest?
    /// Dan's changes that a slower list read must not undo.
    @ObservationIgnored private var effects: [String: Effect] = [:]
    @ObservationIgnored private var epoch = 0
    /// The newest revision the service has given for a conversation.
    @ObservationIgnored private var known: [String: String] = [:]
    /// Changed without a new revision: read it again before the next change.
    @ObservationIgnored private var outdated: Set<String> = []
    @ObservationIgnored private var seenMessages: [String: Set<String>] = [:]
    @ObservationIgnored private var chains: [String: Task<Void, Never>] = [:]
    @ObservationIgnored private var undos: [UUID: Undo] = [:]
    @ObservationIgnored private var details: [String: JarvisMailDetail] = [:]
    @ObservationIgnored private var detailOrder: [String] = []
    @ObservationIgnored private var markedOpening: UUID?
    @ObservationIgnored private var readIntents: [String: Int] = [:]
    /// Moves when a change of Dan's settles or the account changes; a counts read asked before that is dropped.
    @ObservationIgnored private var countsVersion = 0
    /// The read on its way for `countsVersion`, shared by everything that asks meanwhile.
    @ObservationIgnored private var labelsRead: (version: Int, task: Task<Void, Never>)?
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
    /// Layout reads that failed; the text stays until Dan opens the mail again or the connection returns.
    @ObservationIgnored var presentationFailures: Set<String> = []

    public init(backend: JarvisMailBackend, snapshots: (any JarvisMailSnapshotKeeping)? = nil,
                drafts: (any JarvisMailDraftKeeping)? = nil, now: @escaping @Sendable () -> Date = { Date() },
                sleep: @escaping @Sendable (TimeInterval) async throws -> Void = { try await Task.sleep(for: .seconds($0)) }) {
        self.backend = backend
        self.snapshots = snapshots
        self.drafts = drafts
        self.now = now
        self.sleep = sleep
    }

    // MARK: What the page shows

    public var visibleRows: [JarvisMailRow] {
        filter == .unread ? rows.filter { $0.isUnread || keep.contains($0.id) } : rows
    }

    public var canLoadMore: Bool { nextCursor != nil }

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

    public func activate() async {
        if phase == .idle, rows.isEmpty, let snapshot = await snapshots?.load() {
            guard phase == .idle else { return }
            accountId = snapshot.accountId
            rows = snapshot.rows
            savedAt = snapshot.savedAt
            phase = .ready
        }
        if adapter == nil {
            await connect()
        } else {
            await sync()
            await recoverSends()
            await flushDrafts()
        }
    }

    /// The open page's sync: the list, then Gmail's own unread counts, so a change made elsewhere shows.
    public func sync() async {
        if await reload() { await loadLabels() }
    }

    public func connect() async {
        let run = generation
        if rows.isEmpty { phase = .loading }
        do {
            let status = try await backend.status()
            guard run == generation else { return }
            isOffline = false
            if let accountId, let next = status.accountId, accountId != next {
                // Answers still on their way belong to the other account.
                generation = UUID()
                clearContent()
            }
            capabilities = status.capabilities
            switch status.state {
            case .ready:
                guard let id = status.accountId else {
                    phase = .failed("Mail returned no account.")
                    return
                }
                accountId = id
                let adapter = backend.adapter(id)
                self.adapter = adapter
                sends = JarvisMailSendCoordinator(mail: adapter, store: backend.pendingSends)
                phase = .ready
                isConnected = true
                await reload()
                await loadLabels()
                await recoverSends()
                await flushDrafts()
            case .reconnect: phase = .reconnect
            case .notConnected: phase = .notConnected
            case .unavailable:
                listError = "Mail is unavailable right now."
                phase = rows.isEmpty ? .failed("Mail is unavailable right now.") : .ready
            }
        } catch {
            guard run == generation else { return }
            if Self.isNetwork(error) { isOffline = true } else { listError = Self.message(error) }
            phase = rows.isEmpty ? .failed(Self.message(error)) : .ready
        }
    }

    /// Set by the network path, so changes are refused at once while there is no connection.
    public func setOnline(_ online: Bool) async {
        if !online {
            isOffline = true
        } else if isOffline {
            isOffline = false
            presentationFailures = []
            await activate()
        }
    }

    /// `direct` reads Gmail itself, for an outcome the service could not confirm. False when nothing could be read.
    @discardableResult
    public func reload(direct: Bool = false) async -> Bool {
        guard let adapter else {
            if phase != .loading { await connect() }
            return false
        }
        let run = generation
        let token = UUID()
        let requested = epoch
        listToken = token
        isLoading = rows.isEmpty
        defer { if token == listToken { isLoading = false } }
        let limit = min(100, max(Self.pageSize, rows.count))
        do {
            let (page, request) = try await firstPage(adapter, limit: limit, direct: direct)
            guard run == generation, token == listToken else { return false }
            land(page.items, requested: requested, replacing: true)
            listRequest = request
            nextCursor = page.nextCursor
            isPartialSearch = query?.isEmpty == false && page.isPartial
            isOffline = false
            listError = nil
            savedAt = now()
            if phase != .ready { phase = .ready }
            if query == nil, filter == .all, place == .folder(.inbox), let accountId {
                await snapshots?.save(JarvisMailSnapshot(accountId: accountId, savedAt: now(),
                                                         rows: Array(rows.prefix(Self.pageSize))))
            }
            return true
        } catch {
            guard run == generation, token == listToken else { return false }
            handle(error)
            if rows.isEmpty, case .ready = phase { phase = .failed(Self.message(error)) }
            return false
        }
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
        await reload()
        await loadLabels()
        await recoverSends()
    }

    public func loadMore() async {
        guard let adapter, let cursor = nextCursor, let request = listRequest, !isLoadingMore else { return }
        isLoadingMore = true
        defer { isLoadingMore = false }
        let run = generation
        let token = listToken
        let requested = epoch
        do {
            let page = try await fetch(adapter, request, cursor: cursor)
            guard run == generation, token == listToken else { return }
            land(page.items, requested: requested, replacing: false)
            nextCursor = page.nextCursor
        } catch {
            guard run == generation, token == listToken else { return }
            if (error as? JarvisMailError)?.code == .conflict { await reload() } else { handle(error) }
        }
    }

    public func show(_ next: JarvisMailPlace) async {
        place = next
        filter = .all
        query = nil
        clearList()
        await reload()
    }

    public func setFilter(_ next: Filter) async {
        guard next != filter else { return }
        keep = []
        selection = nil
        nextCursor = nil
        filter = next
        // Needs reply is an Inbox suggestion, as on Windows.
        if next == .needsReply || place == .folder(.needsReply) {
            place = .folder(.inbox)
            if next == .needsReply { rows = [] }
        }
        await reload()
    }

    public func beginSearch() {
        guard query == nil else { return }
        query = ""
        filter = .all
        selection = nil
    }

    public func search(_ text: String) async {
        guard query != nil else { return }
        query = text
        nextCursor = nil
        await reload()
    }

    public func endSearch() async {
        guard query != nil else { return }
        query = nil
        clearList()
        await reload()
    }

    /// Folder and label names, and the unread messages Gmail counts for each. A read asked before a change of Dan's
    /// settled is dropped.
    public func loadLabels() async {
        guard let adapter else { return }
        if let read = labelsRead, read.version == countsVersion { return await read.task.value }
        let version = countsVersion
        let run = generation
        let task = Task { @MainActor [weak self] in
            let list = try? await adapter.labels()
            guard let self, run == self.generation, version == self.countsVersion else { return }
            self.land(list)
        }
        labelsRead = (version, task)
        await task.value
        if labelsRead?.task == task { labelsRead = nil }
    }

    private func land(_ list: [JarvisMailLabel]?) {
        guard let list else {
            // A number from before Dan's change would be wrong, so none is shown.
            if countsOutdated { unreadCounts = [:] }
            return
        }
        countsOutdated = false
        labels = list.filter { $0.type == .user }.sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
        unreadCounts = Dictionary(list.compactMap { label in label.unread.map { (label.id, $0) } },
                                  uniquingKeysWith: { _, new in new })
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
        guard let page = try? await adapter.mirror.home(.needsReply, cursor: nil, limit: 100),
              run == generation else { return }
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
            if !(await reload(direct: true)) && run == generation { restore(outcome.unconfirmed) }
        } else if !outcome.refused.isEmpty || !outcome.arrived.isEmpty {
            await reload()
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
        } else if result.status == .applied {
            outdated.insert(threadId)
        } else {
            known[threadId] = sent
        }
        epoch += 1
        effects[threadId]?.stale.insert(sent)
        effects[threadId]?.epoch = epoch
    }

    private func enqueue(_ threads: [String], _ work: @escaping @MainActor () async -> Void) -> Task<Void, Never> {
        let earlier = threads.compactMap { chains[$0] }
        let task = Task { @MainActor in
            for prior in earlier { await prior.value }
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
        rows = rows.compactMap { row in
            guard threads.contains(row.threadId) else { return row }
            var next = row
            next.labelIds = change.applied(to: row.labelIds)
            return change.onlyMarksRead || next.belongs(to: place) ? next : nil
        }
        if let current = conversation, threads.contains(current.threadId) {
            conversation?.row.labelIds = change.applied(to: current.row.labelIds)
        }
    }

    private func restore(_ targets: [Target]) {
        for target in targets {
            effects[target.row.threadId] = nil
            reinsert(target)
        }
    }

    private func reinsert(_ target: Target) {
        if conversation?.threadId == target.row.threadId { conversation?.row = target.row }
        if let index = rows.firstIndex(where: { $0.id == target.row.id }) {
            rows[index] = target.row
        } else if target.row.belongs(to: place) {
            rows.insert(target.row, at: min(target.index, rows.count))
        }
    }

    // MARK: Conversation

    /// Dan opening a conversation. Only this, after its mail has loaded, marks it read.
    @discardableResult
    public func open(_ row: JarvisMailRow) -> Task<Void, Never> {
        let opening = UUID()
        if filter == .unread { keep.insert(row.id) }
        let saved = details[row.threadId]?.messages ?? []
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
            conversation?.messages = detail.messages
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
        switch (error as? JarvisMailError)?.code {
        case .network: isOffline = true
        case .reconnect: phase = .reconnect
        case .accountChanged:
            clearContent()
            adapter = nil
            sends = nil
            isConnected = false
            phase = .loading
            Task { await connect() }
        case .some: listError = Self.message(error)
        case nil: if !(error is CancellationError) { listError = Self.message(error) }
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
        accountId = nil
        adapter = nil
        sends = nil
        isConnected = false
        capabilities = nil
        phase = .idle
        isOffline = false
    }

    private func clearContent() {
        clearList()
        place = .folder(.inbox)
        filter = .all
        query = nil
        labels = []
        unreadCounts = [:]
        countsVersion += 1
        labelsRead = nil
        countingChanges = []
        countsOutdated = false
        needsReplyCount = nil
        savedAt = nil
        notice = nil
        sendNotice = nil
        listError = nil
        conversation = nil
        composer = nil
        heldComposers = [:]
        watchedSends = [:]
        trackedSends = []
        effects = [:]
        known = [:]
        outdated = []
        seenMessages = [:]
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

    private func clearList() {
        rows = []
        keep = []
        selection = nil
        nextCursor = nil
        listRequest = nil
        listToken = UUID()
        isPartialSearch = false
    }

    // MARK: Lists

    private struct ListRequest: Equatable {
        var home: JarvisMailHomeFilter?
        var query: JarvisMailThreadsQuery
        var mirror: Bool
    }

    private func request(limit: Int) -> ListRequest {
        let search = query?.trimmingCharacters(in: .whitespacesAndNewlines)
        let terms = [search, filter == .unread ? "is:unread" : nil].compactMap { $0 }.filter { !$0.isEmpty }
        var home: JarvisMailHomeFilter?
        var folder = place
        if place == .folder(.inbox) && (search ?? "").isEmpty {
            home = switch filter {
            case .all: .all
            case .unread: .unread
            case .needsReply: .needsReply
            }
        } else if filter == .needsReply {
            folder = .folder(.needsReply)
        }
        let threads = JarvisMailThreadsQuery(place: folder, search: terms.isEmpty ? nil : terms.joined(separator: " "),
                                             limit: limit)
        return ListRequest(home: home, query: threads, mirror: folder != .folder(.drafts))
    }

    /// The saved copy first; Gmail itself when the copy cannot answer yet or `direct` is asked for.
    private func firstPage(_ adapter: any JarvisMailAdapter, limit: Int,
                           direct: Bool) async throws -> (JarvisMailPage, ListRequest) {
        var next = request(limit: limit)
        if direct { next.mirror = false }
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

    private func land(_ threads: [JarvisMailThread], requested: Int, replacing: Bool) {
        let incoming = threads.map(JarvisMailRow.init).compactMap { overlay($0, requested: requested) }
        if replacing {
            var next = incoming
            if filter == .unread {
                for (index, row) in rows.enumerated()
                    where keep.contains(row.id) && !next.contains(where: { $0.id == row.id }) {
                    next.insert(row, at: min(index, next.count))
                }
            }
            rows = next
        } else {
            let held = Set(rows.map(\.id))
            rows += incoming.filter { !held.contains($0.id) }
        }
        if let current = conversation, let row = incoming.first(where: { $0.threadId == current.threadId }) {
            conversation?.row = row
        }
        if let selection { self.selection = selection.intersection(rows.map(\.id)) }
    }

    /// A read that started before Dan's change, or that still holds the old revision, must not undo it on screen.
    private func overlay(_ row: JarvisMailRow, requested: Int) -> JarvisMailRow? {
        let id = row.threadId
        guard let effect = effects[id] else {
            known[id] = row.revision
            outdated.remove(id)
            return row
        }
        if requested >= effect.epoch && !effect.stale.contains(row.revision) {
            effects[id] = nil
            known[id] = row.revision
            outdated.remove(id)
            return row
        }
        var changed = row
        changed.labelIds = effect.change.applied(to: row.labelIds)
        return effect.change.onlyMarksRead || changed.belongs(to: place) ? changed : nil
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
