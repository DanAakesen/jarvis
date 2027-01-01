import Foundation

/// The link, local item IDs and write journal, kept on this phone only.
public protocol JarvisGroceryStateStore: Sendable {
    func load() throws -> Data?
    func save(_ data: Data) throws
}

/// Per-link secrets in protected device storage.
public protocol JarvisGrocerySecretStore: Sendable {
    func read(linkId: String) async throws -> String?
    func write(_ key: String, linkId: String) async throws
    func delete(linkId: String) async throws
}

public struct JarvisGroceryLinkSummary: Equatable, Sendable {
    public let id: String
    public let listID: String
    public let name: String
    public let sourceName: String
    public let status: JarvisGroceryListStatus
}

public enum JarvisGrocerySendIssue: String, Codable, Sendable {
    case unreachable, rejected, tooLarge
}

public struct JarvisGrocerySnapshot: Equatable, Sendable {
    public var authorization: JarvisAppleRemindersAuthorization = .notDetermined
    public var link: JarvisGroceryLinkSummary?
    /// nil while the linked list cannot be read; an empty list is an empty array.
    public var items: [JarvisGroceryItem]?
    /// The link Jarvis holds, as last read.
    public var serverLink: JarvisGroceryServerLink?
    public var serverKnown = false
    /// Queued changes from elsewhere that Apple did not confirm.
    public var problems: [JarvisGroceryChange] = []
    public var sentAt: Date?
    public var issue: JarvisGrocerySendIssue?
    /// A link whose reply was lost, not yet verified with its key.
    public var linkUnconfirmed = false
    public var unlinkPending = false

    public init() {}
}

public enum JarvisGroceryEdit: Equatable, Sendable {
    case add(title: String)
    case rename(itemId: String, expectedRevision: String, title: String)
    case setCompleted(itemId: String, expectedRevision: String, completed: Bool)
}

public struct JarvisGroceryEditResult: Equatable, Sendable {
    public let status: JarvisGroceryReceiptStatus
    /// Read back from Apple after a confirmed edit; a following edit of the same item builds on it.
    public let revision: String?

    public init(status: JarvisGroceryReceiptStatus, revision: String? = nil) {
        self.status = status
        self.revision = revision
    }
}

public enum JarvisGroceryLinkError: Error, Equatable, Sendable {
    case accessNeeded, listUnavailable, serverChanged, tooLarge, unconfirmed, storage
}

public enum JarvisGrocerySyncReason: Sendable {
    /// Apple reported a change: send only when the linked list differs from the last accepted send.
    case appleChange
    /// Foreground, silent push, refresh or a local edit: always check in.
    case checkIn
}

public enum JarvisGrocerySyncOutcome: Sendable, Equatable {
    case idle, synced, applied, failed
}

/// Keeps one selected Apple Reminders list in step with Jarvis. Apple is authoritative: every write is checked against
/// a fresh read, journalled before it happens and read back afterwards. Sync and receipts run one at a time, and so do
/// Apple reads and writes. Only the linked list is ever read, and a link is never moved to another list.
public actor JarvisGroceryBridge {
    private let reminders: any JarvisAppleRemindersAccess
    private let api: any JarvisGroceryAPI
    private let store: any JarvisGroceryStateStore
    private let secrets: any JarvisGrocerySecretStore
    /// The signed-in Microsoft accounts on this phone; empty while they cannot be read.
    private let account: @Sendable () async -> [String]
    private let now: @Sendable () -> Date
    private let newID: @Sendable () -> String
    private let newKey: @Sendable () -> String
    private var state = Persisted()
    private var isLoaded = false
    private var busy: Set<Lane> = []
    private var waiting: [Lane: [CheckedContinuation<Void, Never>]] = [:]

    public init(
        reminders: any JarvisAppleRemindersAccess,
        api: any JarvisGroceryAPI,
        store: any JarvisGroceryStateStore,
        secrets: any JarvisGrocerySecretStore,
        account: @escaping @Sendable () async -> [String],
        now: @escaping @Sendable () -> Date = { Date() },
        newID: @escaping @Sendable () -> String = { UUID().uuidString.lowercased() },
        newKey: @escaping @Sendable () -> String = { JarvisGroceryBridge.randomKey() }
    ) {
        self.reminders = reminders
        self.api = api
        self.store = store
        self.secrets = secrets
        self.account = account
        self.now = now
        self.newID = newID
        self.newKey = newKey
    }

    /// 32 bytes from the system's cryptographic generator, as lowercase hex.
    public static func randomKey() -> String {
        var generator = SystemRandomNumberGenerator()
        return (0..<32).map { _ in String(format: "%02x", UInt8.random(in: .min ... .max, using: &generator)) }.joined()
    }

    // MARK: - Reading

    public func isLinked() -> Bool {
        try? load()
        return state.link != nil
    }

    /// Whether foreground or background triggers have anything to do; Settings checks in regardless.
    public func needsSync() -> Bool {
        try? load()
        return state.link != nil || state.pending != nil || !state.retiring.isEmpty
    }

    public func snapshot() async -> JarvisGrocerySnapshot {
        await enter(.apple)
        defer { leave(.apple) }
        var result = JarvisGrocerySnapshot()
        result.authorization = await reminders.authorization()
        guard (try? load()) != nil else { return result }
        let accounts = await account()
        result.serverKnown = state.server != nil
        result.serverLink = state.server?.link
        result.unlinkPending = !state.retiring.isEmpty
        result.linkUnconfirmed = state.pending != nil
        result.issue = state.issue
        guard let link = state.link, Self.belongs(link, to: accounts) else { return result }
        let view = try? await readLinked()
        let status = view?.status ?? (result.authorization == .fullAccess ? .linked : .needsAccess)
        result.link = JarvisGroceryLinkSummary(
            id: link.id, listID: link.listID, name: view?.name ?? link.name, sourceName: link.sourceName, status: status
        )
        result.items = view.flatMap { $0.status == .linked ? $0.items : nil }
        result.sentAt = state.sentAt
        if state.server?.link?.id.lowercased() == link.id {
            result.problems = (state.server?.changes ?? []).filter { ["conflict", "uncertain", "failed"].contains($0.status) }
        }
        return result
    }

    // MARK: - Link, change and unlink

    /// Links exactly this list. `previousLinkID` is the link Jarvis held when the owner chose, so a link made
    /// elsewhere since is never replaced by accident.
    public func link(listID: String, sourceID: String, replacing previousLinkID: String?) async throws {
        await enter(.network)
        defer { leave(.network) }
        try load()
        guard await reminders.authorization() == .fullAccess else { throw JarvisGroceryLinkError.accessNeeded }
        guard let list = await reminders.list(id: listID, sourceID: sourceID), list.isEditable else {
            throw JarvisGroceryLinkError.listUnavailable
        }
        let linkId = newID().lowercased()
        let key = newKey()
        do { try await secrets.write(key, linkId: linkId) } catch { throw JarvisGroceryLinkError.storage }
        var link = Link(id: linkId, listID: list.id, sourceID: list.sourceID, name: list.title,
                        sourceName: list.sourceTitle, account: await account().first)
        let view: AppleList
        do {
            await enter(.apple)
            defer { leave(.apple) }
            view = try await read(link)
            guard view.status == .linked else { throw JarvisAppleRemindersError.listMissing }
        } catch {
            try? await secrets.delete(linkId: linkId)
            throw JarvisGroceryLinkError.listUnavailable
        }
        link.tracked = view.tracked
        state.pending = link
        try persist()
        let response: JarvisGroceryState
        do {
            response = try await api.link(JarvisGroceryLinkRequest(
                linkId: linkId, previousLinkId: previousLinkID?.lowercased(), name: view.name, items: view.items,
                apnsToken: state.pushToken
            ), key: key)
        } catch JarvisGroceryAPIError.rejected {
            await discardPending()
            if let server = try? await api.state() { state.server = server }
            try persist()
            throw JarvisGroceryLinkError.serverChanged
        } catch JarvisGroceryAPIError.tooLarge {
            await discardPending()
            try persist()
            throw JarvisGroceryLinkError.tooLarge
        } catch {
            // The reply may be lost: the pending link is verified with its key at the next sync.
            state.issue = .unreachable
            try persist()
            throw JarvisGroceryLinkError.unconfirmed
        }
        guard response.link?.id.lowercased() == linkId else {
            await discardPending()
            try persist()
            throw JarvisGroceryLinkError.serverChanged
        }
        try await promote(link, response: response, view: view)
    }

    /// Stops using the list. Apple Reminders is never changed.
    public func unlink() async {
        await enter(.apple)
        if (try? load()) != nil {
            for link in [state.link, state.pending].compactMap({ $0 }) where !state.retiring.contains(link.id) {
                state.retiring.append(link.id)
            }
            forgetList()
            try? persist()
        }
        leave(.apple)
        await enter(.network)
        defer { leave(.network) }
        await retire()
    }

    /// Unlinks and forgets everything about the list. False when Jarvis could not be told yet.
    @discardableResult
    public func signOut() async -> Bool {
        await unlink()
        state.pushToken = nil
        try? persist()
        return state.retiring.isEmpty
    }

    /// The silent-wake token, sent only with this link. Returns whether it changed.
    public func setPushToken(_ token: String) -> Bool {
        guard (try? load()) != nil else { return false }
        let token = token.lowercased()
        guard state.pushToken != token else { return false }
        state.pushToken = token
        try? persist()
        return true
    }

    // MARK: - Sync

    @discardableResult
    public func sync(_ reason: JarvisGrocerySyncReason) async -> JarvisGrocerySyncOutcome {
        await enter(.network)
        defer { leave(.network) }
        do {
            try load()
            return try await runSync(reason)
        } catch is CancellationError {
            return .failed
        } catch {
            state.issue = .unreachable
            try? persist()
            return .failed
        }
    }

    private func runSync(_ reason: JarvisGrocerySyncReason) async throws -> JarvisGrocerySyncOutcome {
        let accounts = await account()
        // First, so nothing of another account's list is ever sent.
        try await matchSignIn(accounts)
        if accounts.isEmpty, state.link != nil || state.pending != nil {
            // The sign-in cannot be read now: keep the link and its queue, and send and apply nothing until it can.
            await retire()
            state.issue = .unreachable
            try persist()
            return .failed
        }
        guard try await settlePending() else { return .failed }
        await retire()
        guard let linkId = state.link?.id else {
            // Not linked here: remember what Jarvis holds so Settings can name it before replacing it.
            state.server = try await api.state()
            state.issue = nil
            try persist()
            return .synced
        }
        guard let key = try await secrets.read(linkId: linkId) else {
            await enter(.apple)
            defer { leave(.apple) }
            forgetList()
            try persist()
            return .failed
        }
        if reason == .checkIn { await reminders.refreshSources() }
        try await recoverInterruptedWrites()

        var applied = false
        for round in 0... {
            let view: AppleList
            do {
                await enter(.apple)
                defer { leave(.apple) }
                guard state.link?.id == linkId else { return .idle }
                view = try await readLinked()
            }
            let receipts = (state.link?.journal ?? []).compactMap { entry -> JarvisGroceryReceipt? in
                guard !entry.acknowledged, let status = entry.status else { return nil }
                return JarvisGroceryReceipt(requestId: entry.requestId, status: status)
            }
            let fingerprint = view.fingerprint(token: state.pushToken)
            if reason == .appleChange, round == 0, receipts.isEmpty, fingerprint == state.sent, state.issue == nil {
                return .idle
            }
            let request = JarvisGrocerySyncRequest(
                linkId: linkId, name: view.name, status: view.status, items: view.items, receipts: receipts,
                apnsToken: state.pushToken
            )
            let response: JarvisGroceryState
            do {
                response = try await api.sync(request, key: key)
            } catch JarvisGroceryAPIError.rejected {
                return await markRejected(linkId)
            } catch JarvisGroceryAPIError.tooLarge {
                state.issue = .tooLarge
                try persist()
                return .failed
            }
            guard state.link?.id == linkId else { return .idle }
            guard response.link?.id.lowercased() == linkId else { return await markRejected(linkId) }
            acknowledge(receipts, pending: response.changes)
            state.server = response
            state.sentAt = now()
            state.sent = fingerprint
            state.issue = nil
            try persist()
            let todo = response.changes.filter { $0.status == "pending" && entry($0.requestId.lowercased()) == nil }
            // A later trigger drains anything still queued after a few rounds.
            if todo.isEmpty || view.status != .linked || round >= 5 { break }
            try await apply(todo, linkId: linkId)
            applied = true
        }
        return applied ? .applied : .synced
    }

    /// The key or link is not accepted: keep the local link, apply nothing and say so.
    private func markRejected(_ linkId: String) async -> JarvisGrocerySyncOutcome {
        // Only to name what Jarvis holds now; a read never authenticates this phone.
        let server = try? await api.state()
        guard state.link?.id == linkId else { return .idle }
        if let server { state.server = server }
        state.issue = .rejected
        try? persist()
        return .failed
    }

    /// A link whose reply was lost is accepted only when Jarvis accepts its key.
    private func settlePending() async throws -> Bool {
        guard let pending = state.pending else { return true }
        guard let key = try await secrets.read(linkId: pending.id) else {
            state.pending = nil
            try persist()
            return true
        }
        let view: AppleList
        do {
            await enter(.apple)
            defer { leave(.apple) }
            view = try await read(pending)
        }
        guard state.pending?.id == pending.id else { return true }
        do {
            let response = try await api.sync(JarvisGrocerySyncRequest(
                linkId: pending.id, name: view.name, status: view.status, items: view.items, receipts: [],
                apnsToken: state.pushToken
            ), key: key)
            guard state.pending?.id == pending.id else { return true }
            if response.link?.id.lowercased() == pending.id {
                try await promote(pending, response: response, view: view)
            } else {
                await discardPending()
                try persist()
            }
        } catch JarvisGroceryAPIError.rejected {
            await discardPending()
            try persist()
        } catch JarvisGroceryAPIError.tooLarge {
            state.issue = .tooLarge
            try persist()
            return false
        }
        return true
    }

    private func promote(_ link: Link, response: JarvisGroceryState, view: AppleList) async throws {
        await enter(.apple)
        defer { leave(.apple) }
        guard state.pending?.id == link.id else { return }
        if let old = state.link, old.id != link.id { try? await secrets.delete(linkId: old.id) }
        var link = link
        link.tracked = view.tracked
        state.link = link
        state.pending = nil
        state.retiring.removeAll { $0 == link.id }
        state.server = response
        state.sentAt = now()
        state.sent = view.fingerprint(token: state.pushToken)
        state.issue = nil
        try persist()
    }

    private func discardPending() async {
        guard let pending = state.pending else { return }
        try? await secrets.delete(linkId: pending.id)
        state.pending = nil
    }

    private func retire() async {
        for linkId in state.retiring {
            do {
                if let key = try await secrets.read(linkId: linkId) {
                    do { try await api.unlink(linkId: linkId, key: key) }
                    catch JarvisGroceryAPIError.rejected {}
                    try? await secrets.delete(linkId: linkId)
                }
                state.retiring.removeAll { $0 == linkId }
                try persist()
            } catch {
                return
            }
        }
    }

    /// Drops a link another sign-in made. One made while the sign-in could not be read takes the first one that can.
    private func matchSignIn(_ accounts: [String]) async throws {
        guard let current = accounts.first else { return }
        await enter(.apple)
        defer { leave(.apple) }
        let links = [state.link, state.pending].compactMap { $0 }
        if links.contains(where: { !Self.belongs($0, to: accounts) }) {
            for link in links { try? await secrets.delete(linkId: link.id) }
            forgetList()
        } else if links.contains(where: { $0.account == nil }) {
            if state.link?.account == nil { state.link?.account = current }
            if state.pending?.account == nil { state.pending?.account = current }
        } else {
            return
        }
        try persist()
    }

    private func forgetList() {
        state.link = nil
        state.pending = nil
        state.server = nil
        state.sentAt = nil
        state.sent = nil
        state.issue = nil
    }

    private func acknowledge(_ receipts: [JarvisGroceryReceipt], pending changes: [JarvisGroceryChange]) {
        let waiting = Set(changes.filter { $0.status == "pending" }.map { $0.requestId.lowercased() })
        let done = Set(receipts.map(\.requestId)).subtracting(waiting)
        guard var journal = state.link?.journal else { return }
        for index in journal.indices where done.contains(journal[index].requestId) { journal[index].acknowledged = true }
        // Acknowledged entries are kept for a while as replay protection and as predecessors of later edits.
        var surplus = journal.filter(\.acknowledged).count - 500
        journal.removeAll { entry in
            guard entry.acknowledged, surplus > 0 else { return false }
            surplus -= 1
            return true
        }
        state.link?.journal = journal
    }

    // MARK: - Applying queued changes

    private func apply(_ changes: [JarvisGroceryChange], linkId: String) async throws {
        var queue = changes
        while !queue.isEmpty {
            try Task.checkCancellation()
            // A predecessor in the same batch goes first.
            let ids = Set(queue.map { $0.requestId.lowercased() })
            let next = queue.firstIndex { !ids.contains($0.afterRequestId?.lowercased() ?? "") } ?? 0
            let change = queue.remove(at: next)
            await enter(.apple)
            defer { leave(.apple) }
            guard state.link?.id == linkId else { return }
            try await apply(change)
        }
    }

    private func apply(_ change: JarvisGroceryChange) async throws {
        var record = Entry(
            requestId: change.requestId.lowercased(), kind: change.kind, itemId: change.itemId?.lowercased(),
            title: change.title?.trimmingCharacters(in: .whitespacesAndNewlines)
        )
        guard entry(record.requestId) == nil else { return }
        let view = try await readLinked()
        // Without the list the change stays queued until access returns.
        guard view.status == .linked, let link = state.link else { return }
        guard let kind = JarvisGroceryChangeKind(rawValue: change.kind) else { return try finish(record, .failed) }
        if kind == .add {
            guard let title = record.title, !title.isEmpty, view.isEditable else { return try finish(record, .failed) }
            let result = try await add(title, listID: link.listID) { localID in
                record.localID = localID
                try self.journal(record)
            }
            return try finish(record, result.status, result.revision)
        }
        guard let itemId = record.itemId, let reminder = view.reminders[itemId] else {
            return try finish(record, .conflict)
        }
        if let after = change.afterRequestId?.lowercased() {
            // Only on top of exactly what that predecessor left in Apple.
            guard let before = entry(after), before.status == .confirmed, before.itemId == itemId,
                  before.resultRevision == reminder.revision else { return try finish(record, .conflict) }
        } else {
            guard change.expectedRevision == reminder.revision else { return try finish(record, .conflict) }
        }
        let result = try await write(kind, itemId: itemId, reminder: reminder, title: record.title, view: view) {
            try self.journal(record)
        }
        try finish(record, result.status, result.revision)
    }

    /// Never writes again: an interrupted write is confirmed only if Apple shows it, otherwise uncertain.
    private func recoverInterruptedWrites() async throws {
        await enter(.apple)
        defer { leave(.apple) }
        guard state.link?.journal.contains(where: { $0.status == nil }) == true else { return }
        let view = try await readLinked()
        guard view.status == .linked, var journal = state.link?.journal else { return }
        for index in journal.indices where journal[index].status == nil {
            let entry = journal[index]
            let reminder = entry.itemId.flatMap { view.reminders[$0] }
            let done: Bool
            switch JarvisGroceryChangeKind(rawValue: entry.kind) {
            case .add: done = view.reminders.values.contains { $0.id == entry.localID }
            case .rename: done = reminder != nil && reminder?.title == entry.title
            case .complete: done = reminder?.isCompleted == true
            case .reopen: done = reminder?.isCompleted == false
            case nil: done = false
            }
            journal[index].status = done ? .confirmed : .uncertain
        }
        state.link?.journal = journal
        try persist()
    }

    // MARK: - Local edits

    /// An edit made on this phone, held to the same checks as a queued one.
    public func edit(_ edit: JarvisGroceryEdit) async -> JarvisGroceryEditResult {
        await enter(.apple)
        defer { leave(.apple) }
        let failed = JarvisGroceryEditResult(status: .failed)
        do {
            try load()
            guard let link = state.link, Self.belongs(link, to: await account()) else { return failed }
            let view = try await readLinked()
            guard view.status == .linked else { return failed }
            switch edit {
            case .add(let title):
                let title = title.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !title.isEmpty, view.isEditable else { return failed }
                return try await add(title, listID: link.listID) { _ in }
            case .rename(let itemId, let expected, let title):
                guard let reminder = view.reminders[itemId], reminder.revision == expected else {
                    return JarvisGroceryEditResult(status: .conflict)
                }
                return try await write(.rename, itemId: itemId, reminder: reminder,
                                       title: title.trimmingCharacters(in: .whitespacesAndNewlines), view: view) {}
            case .setCompleted(let itemId, let expected, let completed):
                guard let reminder = view.reminders[itemId], reminder.revision == expected else {
                    return JarvisGroceryEditResult(status: .conflict)
                }
                return try await write(completed ? .complete : .reopen, itemId: itemId, reminder: reminder,
                                       title: nil, view: view) {}
            }
        } catch {
            return failed
        }
    }

    // MARK: - Apple writes (inside the apple lane)

    private func add(_ title: String, listID: String, before: (String) throws -> Void) async throws
        -> JarvisGroceryEditResult {
        let draft: String
        do { draft = try await reminders.draft(title: title, listID: listID) }
        catch { return JarvisGroceryEditResult(status: .failed) }
        try before(draft)
        var saved = draft
        var threw = false
        do { saved = try await reminders.saveDraft(draft, listID: listID) } catch { threw = true }
        guard let view = try? await readLinked() else { return JarvisGroceryEditResult(status: .uncertain) }
        if let added = view.reminders.values.first(where: { $0.id == saved }),
           added.title == title, !added.isCompleted {
            return JarvisGroceryEditResult(status: .confirmed, revision: added.revision)
        }
        return JarvisGroceryEditResult(status: threw ? .failed : .uncertain)
    }

    private func write(_ kind: JarvisGroceryChangeKind, itemId: String, reminder: JarvisAppleReminder, title: String?,
                       view: AppleList, before: () throws -> Void) async throws -> JarvisGroceryEditResult {
        let newTitle = kind == .rename ? title : nil
        let completed: Bool? = kind == .complete ? true : kind == .reopen ? false : nil
        let holds = { (value: JarvisAppleReminder) in
            (newTitle == nil || value.title == newTitle) && (completed == nil || value.isCompleted == completed)
        }
        if kind == .rename, newTitle?.isEmpty ?? true { return JarvisGroceryEditResult(status: .failed) }
        if holds(reminder) { return JarvisGroceryEditResult(status: .confirmed, revision: reminder.revision) }
        guard view.isEditable, let listID = state.link?.listID else { return JarvisGroceryEditResult(status: .failed) }
        try before()
        var threw = false
        do {
            try await reminders.update(listID: listID, expected: reminder, title: newTitle, completed: completed)
        } catch JarvisAppleRemindersError.changed, JarvisAppleRemindersError.itemMissing {
            return JarvisGroceryEditResult(status: .conflict)
        } catch JarvisAppleRemindersError.readOnly, JarvisAppleRemindersError.accessDenied {
            return JarvisGroceryEditResult(status: .failed)
        } catch {
            threw = true
        }
        guard let after = try? await readLinked() else { return JarvisGroceryEditResult(status: .uncertain) }
        if let value = after.reminders[itemId], holds(value) {
            return JarvisGroceryEditResult(status: .confirmed, revision: value.revision)
        }
        return JarvisGroceryEditResult(status: threw ? .failed : .uncertain)
    }

    private func entry(_ requestId: String) -> Entry? {
        state.link?.journal.first { $0.requestId == requestId }
    }

    /// Recorded durably before Apple is written; a failure here stops the write.
    private func journal(_ entry: Entry) throws {
        state.link?.journal.append(entry)
        do {
            try persist()
        } catch {
            state.link?.journal.removeAll { $0.requestId == entry.requestId }
            throw error
        }
    }

    private func finish(_ entry: Entry, _ status: JarvisGroceryReceiptStatus, _ revision: String? = nil) throws {
        var entry = entry
        entry.status = status
        entry.resultRevision = status == .confirmed ? revision : nil
        if let index = state.link?.journal.firstIndex(where: { $0.requestId == entry.requestId }) {
            state.link?.journal[index] = entry
        } else {
            state.link?.journal.append(entry)
        }
        try persist()
    }

    // MARK: - Reading Apple (inside the apple lane)

    /// Reads the linked list and remembers the item IDs.
    private func readLinked() async throws -> AppleList {
        guard let link = state.link else { throw JarvisAppleRemindersError.listMissing }
        let view = try await read(link)
        if state.link?.id == link.id, view.status == .linked,
           view.tracked != link.tracked || view.name != link.name {
            state.link?.tracked = view.tracked
            state.link?.name = view.name
            try persist()
        }
        return view
    }

    private func read(_ link: Link) async throws -> AppleList {
        guard await reminders.authorization() == .fullAccess else {
            return AppleList(status: .needsAccess, name: link.name, tracked: link.tracked)
        }
        guard let list = await reminders.list(id: link.listID, sourceID: link.sourceID) else {
            return AppleList(status: .missing, name: link.name, tracked: link.tracked)
        }
        let current = try await reminders.reminders(listID: list.id)
        let tracked = track(link.tracked, current)
        let ordered = zip(tracked, current).sorted { left, right in
            let a = left.1, b = right.1
            if a.isCompleted != b.isCompleted { return !a.isCompleted }
            if a.isCompleted { return (a.completedAt ?? .distantPast) > (b.completedAt ?? .distantPast) }
            return (a.createdAt ?? .distantPast) < (b.createdAt ?? .distantPast)
        }
        return AppleList(
            status: .linked, name: list.title, isEditable: list.isEditable, tracked: tracked,
            items: ordered.map {
                JarvisGroceryItem(id: $0.0.itemId, title: $0.1.title, completed: $0.1.isCompleted,
                                  revision: $0.1.revision)
            },
            reminders: Dictionary(ordered.map { ($0.0.itemId, $0.1) }, uniquingKeysWith: { first, _ in first })
        )
    }

    /// Keeps item IDs by Apple's identifier. After a full iCloud resync that changes identifiers, an ID follows only
    /// an unambiguous external identifier; anything else is a new item, never matched by title.
    private func track(_ previous: [Tracked], _ current: [JarvisAppleReminder]) -> [Tracked] {
        let byLocal = Dictionary(previous.map { ($0.localID, $0) }, uniquingKeysWith: { first, _ in first })
        let present = Set(current.map(\.id))
        let gone = Dictionary(grouping: previous.filter { !present.contains($0.localID) && $0.externalID != nil },
                              by: { $0.externalID ?? "" })
        let counts = Dictionary(current.compactMap(\.externalID).map { ($0, 1) }, uniquingKeysWith: +)
        return current.map { reminder in
            if let known = byLocal[reminder.id] {
                return Tracked(itemId: known.itemId, localID: reminder.id, externalID: reminder.externalID)
            }
            if let external = reminder.externalID, counts[external] == 1, let match = gone[external], match.count == 1 {
                return Tracked(itemId: match[0].itemId, localID: reminder.id, externalID: external)
            }
            return Tracked(itemId: newID().lowercased(), localID: reminder.id, externalID: reminder.externalID)
        }
    }

    // MARK: - Storage and ordering

    private func load() throws {
        guard !isLoaded else { return }
        // A read failure (before first unlock) is thrown, so the saved state is never overwritten.
        if let data = try store.load() {
            state = (try? JSONDecoder().decode(Persisted.self, from: data)) ?? Persisted()
        }
        isLoaded = true
    }

    private func persist() throws {
        // Saved state that could not be read is never overwritten.
        guard isLoaded else { return }
        try store.save(JSONEncoder().encode(state))
    }

    /// False only when the sign-in can be read and it is not the one that linked.
    private static func belongs(_ link: Link, to accounts: [String]) -> Bool {
        guard !accounts.isEmpty, let linked = link.account else { return true }
        return accounts.contains(linked)
    }

    private func enter(_ lane: Lane) async {
        if busy.insert(lane).inserted { return }
        await withCheckedContinuation { waiting[lane, default: []].append($0) }
    }

    private func leave(_ lane: Lane) {
        if var queue = waiting[lane], !queue.isEmpty {
            let next = queue.removeFirst()
            waiting[lane] = queue
            next.resume()
        } else {
            busy.remove(lane)
        }
    }

    private enum Lane { case apple, network }

    private struct AppleList {
        let status: JarvisGroceryListStatus
        let name: String
        var isEditable = false
        let tracked: [Tracked]
        var items: [JarvisGroceryItem] = []
        var reminders: [String: JarvisAppleReminder] = [:]

        func fingerprint(token: String?) -> String {
            "\(status.rawValue)|\(name)|\(token ?? "")|" + items.map { "\($0.id):\($0.revision)" }.joined(separator: ",")
        }
    }

    private struct Persisted: Codable {
        var link: Link?
        var pending: Link?
        var retiring: [String] = []
        var server: JarvisGroceryState?
        var sentAt: Date?
        var sent: String?
        var issue: JarvisGrocerySendIssue?
        var pushToken: String?
    }

    private struct Link: Codable {
        let id: String
        let listID: String
        let sourceID: String
        var name: String
        let sourceName: String
        var account: String?
        var tracked: [Tracked] = []
        var journal: [Entry] = []
    }

    private struct Tracked: Codable, Equatable {
        let itemId: String
        let localID: String
        let externalID: String?
    }

    private struct Entry: Codable {
        let requestId: String
        let kind: String
        let itemId: String?
        let title: String?
        var localID: String?
        /// nil while the Apple write is in progress.
        var status: JarvisGroceryReceiptStatus?
        var resultRevision: String?
        var acknowledged = false
    }
}
