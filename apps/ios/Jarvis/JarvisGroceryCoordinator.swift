import Combine
import EventKit
import Foundation
import JarvisCore
import UIKit

enum JarvisGroceryCopy {
    static let title = "Apple Reminders"
    static let settingsNote = "The grocery list Jarvis shares"
    static let listHeading = "Grocery list"
    static let listNote = "Jarvis reads only this list. Its name, items and checkmarks go to your Jarvis account."
    static let connect = "Connect Apple Reminders"
    static let connectNote = "iPhone asks for access when you tap."
    static let accessOff = "Reminders access is off"
    static let accessOffNote = "Turn it on in iPhone Settings."
    static let openSettings = "Open Settings"
    static let noList = "No list chosen"
    static let chooseHeading = "Choose a list"
    static let chooseNote = "Changing or unlinking deletes nothing in Apple Reminders."
    static let noLists = "No list you can edit in Apple Reminders."
    static let selected = "Selected"
    static let unlink = "Unlink"
    static let unlinkAsk = "Unlink the grocery list?"
    static let unlinkBody = "Apple Reminders stays as it is."
    static let cancel = "Cancel"
    static let ok = "OK"
    static let missing = "List not found"
    static let missingNote = "It was removed or iCloud renamed its identity. Choose it again."
    static let rejected = "Jarvis no longer accepts this iPhone's link."
    static let rejectedNote = "Choose the list again in Settings."
    static let tooLarge = "Too large to send."
    static let tooLargeNote = "Other devices show the last complete copy."
    static let unreachable = "Not sent to Jarvis yet."
    static let unreachableNote = "It retries."
    static let unconfirmed = "Jarvis has not confirmed the link yet. It is checked automatically."
    static let unlinkPending = "Jarvis has not been told about the unlink yet. It retries."
    static let notSynced = "Not synced yet"
    static let addItem = "Add item"
    static let untitled = "Untitled"
    static let checkOff = "Check off"
    static let reopen = "Reopen"
    static let conflict = "That item changed in Apple. Check it and try again."
    static let failed = "Apple did not save the change."
    static let uncertain = "Could not confirm the change. Check the list."
    static let linkChanged = "The list Jarvis holds changed. Check it and choose again."
    static let linkAccess = "Turn on Reminders access first."
    static let linkUnavailable = "That list cannot be edited or is gone."
    static let linkStorage = "iPhone could not keep the link secret. Try again."

    static func synced(_ date: Date?) -> String {
        date.map { "Synced \($0.formatted(date: .omitted, time: .shortened))" } ?? notSynced
    }
    static func replaces(_ name: String) -> String { "Jarvis holds “\(name)” from an earlier link. Choosing replaces it." }
    static func completed(_ count: Int) -> String { "Completed (\(count))" }
    static func problems(_ count: Int) -> String {
        count == 1 ? "A change from elsewhere was not applied." : "\(count) changes from elsewhere were not applied."
    }

    static func linkError(_ error: JarvisGroceryLinkError) -> String {
        switch error {
        case .accessNeeded: linkAccess
        case .listUnavailable: linkUnavailable
        case .serverChanged: linkChanged
        case .tooLarge: "\(tooLarge) \(tooLargeNote)"
        case .unconfirmed: unconfirmed
        case .storage: linkStorage
        }
    }
}

/// The app side of the grocery bridge: foreground catch-up, Apple change notices, the silent push and the screens.
@MainActor
final class JarvisGroceryCoordinator: ObservableObject {
    static let shared = JarvisGroceryCoordinator()

    /// What a row shows while Apple has not yet read an edit back.
    struct PendingEdit: Equatable {
        var title: String?
        var completed: Bool?
    }

    @Published private(set) var snapshot = JarvisGrocerySnapshot()
    @Published private(set) var lists: [JarvisAppleReminderList] = []
    @Published private(set) var isWorking = false
    @Published private(set) var pendingEdits: [String: PendingEdit] = [:]
    @Published var message: String?

    private lazy var reminders = JarvisRemindersStore()
    private lazy var bridge: JarvisGroceryBridge? = makeBridge()
    private var identity: MicrosoftAccessTokenProvider?
    private var chains: [String: Task<String?, Never>] = [:]
    private var chainLength: [String: Int] = [:]
    private var debounce: Task<Void, Never>?
    private var retry: Task<Void, Never>?
    private var retries = 0
    private var isRegistered = false
    private var observer: NSObjectProtocol?

    private static var isFixture: Bool {
#if DEBUG && targetEnvironment(simulator)
        ProcessInfo.processInfo.arguments.contains { $0.hasPrefix("--screenshot-") || $0.hasPrefix("--ui-test") }
#else
        false
#endif
    }

    private init() {}

    func activate() {
        guard observer == nil, !Self.isFixture else { return }
        observer = NotificationCenter.default.addObserver(
            forName: .EKEventStoreChanged, object: nil, queue: .main
        ) { [weak self] _ in
            Task { @MainActor in self?.appleChanged() }
        }
    }

    /// Foreground catch-up: queued changes, receipts and Apple edits.
    func resume() async {
        guard !Self.isFixture, !JarvisComposition.accountAccessSuspended, let bridge else { return }
        if await bridge.isLinked() { registerForSilentWake() }
        retries = 0
        await sync(.checkIn)
        await reload()
    }

    /// The silent `groceries` push. iOS allows about 30 seconds.
    func wake() async -> UIBackgroundFetchResult {
        guard !Self.isFixture, !JarvisComposition.accountAccessSuspended else { return .noData }
        let result = JarvisGroceryWakeResult()
        return await withCheckedContinuation { continuation in
            let deadline = JarvisBackgroundRefresh { finished in
                continuation.resume(returning: finished ? result.value : .failed)
            }
            deadline.start(timeout: .seconds(25)) { [weak self] in
                let outcome = await self?.sync(.checkIn) ?? .idle
                if outcome == .failed { throw JarvisClientError.networkFailure }
                result.value = outcome == .applied ? .newData : .noData
            }
        }
    }

    func didRegisterForRemoteNotifications(deviceToken: Data) async {
        guard !Self.isFixture, let bridge else { return }
        let token = deviceToken.map { String(format: "%02x", $0) }.joined()
        if await bridge.setPushToken(token) { await sync(.checkIn) }
    }

    func reload() async {
        guard let bridge else { return }
        let next = await bridge.snapshot()
        if next != snapshot { snapshot = next }
    }

    // MARK: Settings

    func openSettings() async {
        await reload()
        lists = await reminders.editableLists()
        if !JarvisComposition.accountAccessSuspended { _ = await bridge?.sync(.checkIn) }
        await reload()
    }

    /// The colour Dan gave a list in Apple Reminders, to tell same-named lists apart.
    func color(of listID: String) -> CGColor? { reminders.color(of: listID) }

    /// The only place Reminders permission is requested.
    func connect() async {
        _ = await reminders.requestAccess()
        await reload()
        lists = await reminders.editableLists()
    }

    func link(_ list: JarvisAppleReminderList) async {
        guard let bridge, !isWorking else { return }
        isWorking = true
        defer { isWorking = false }
        message = nil
        activate()
        do {
            try await bridge.link(listID: list.id, sourceID: list.sourceID, replacing: snapshot.serverLink?.id)
            isRegistered = false
            registerForSilentWake()
        } catch {
            message = JarvisGroceryCopy.linkError(error as? JarvisGroceryLinkError ?? .unconfirmed)
        }
        await reload()
    }

    func unlink() async {
        guard let bridge, !isWorking else { return }
        isWorking = true
        defer { isWorking = false }
        clearEdits()
        await bridge.unlink()
        _ = await bridge.sync(.checkIn)
        await reload()
    }

    /// Unlinks and forgets the list while the session still exists. False when Jarvis could not be told yet.
    func signOut() async -> Bool {
        debounce?.cancel()
        retry?.cancel()
        clearEdits()
        lists = []
        isRegistered = false
        guard !Self.isFixture, let bridge else { return true }
        let told = await bridge.signOut()
        await reload()
        return told
    }

    // MARK: Edits

    func add(_ title: String) async {
        let title = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !title.isEmpty, let bridge else { return }
        message = nil
        report(await bridge.edit(.add(title: title)).status)
        await reload()
        await sync(.checkIn)
    }

    /// The edit still being confirmed for an item, so a later one can build on what it leaves in Apple.
    func pendingWrite(for itemId: String) -> Task<String?, Never>? { chains[itemId] }

    func setCompleted(_ item: JarvisGroceryItem, _ completed: Bool) {
        enqueue(item, PendingEdit(completed: completed)) {
            .setCompleted(itemId: item.id, expectedRevision: $0, completed: completed)
        }
    }

    /// `item` is the row as it was when renaming began, so a collaborator's edit since then is never overwritten.
    func rename(_ item: JarvisGroceryItem, to title: String, after: Task<String?, Never>? = nil) {
        let title = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !title.isEmpty, title != (pendingEdits[item.id]?.title ?? item.title) else { return }
        enqueue(item, PendingEdit(title: title), after: after) {
            .rename(itemId: item.id, expectedRevision: $0, title: title)
        }
    }

    /// Rows never lock: a second edit of one item waits and builds on exactly what the first left in Apple.
    private func enqueue(_ item: JarvisGroceryItem, _ change: PendingEdit, after: Task<String?, Never>? = nil,
                         _ edit: @escaping @Sendable (String) -> JarvisGroceryEdit) {
        guard let bridge else { return }
        var pending = pendingEdits[item.id] ?? PendingEdit()
        pending.title = change.title ?? pending.title
        pending.completed = change.completed ?? pending.completed
        pendingEdits[item.id] = pending
        message = nil
        let previous = chains[item.id] ?? after
        let number = (chainLength[item.id] ?? 0) + 1
        chainLength[item.id] = number
        chains[item.id] = Task { [weak self] in
            var expected: String? = item.revision
            if let previous { expected = await previous.value }
            var result = JarvisGroceryEditResult(status: .conflict)
            if let expected { result = await bridge.edit(edit(expected)) }
            guard let self else { return result.revision }
            self.report(result.status)
            await self.reload()
            if self.chainLength[item.id] == number {
                self.chains[item.id] = nil
                self.chainLength[item.id] = nil
                self.pendingEdits[item.id] = nil
                await self.sync(.checkIn)
            }
            return result.revision
        }
    }

    // MARK: Helpers

    private func clearEdits() {
        chains = [:]
        chainLength = [:]
        pendingEdits = [:]
        message = nil
    }

    private func report(_ status: JarvisGroceryReceiptStatus) {
        switch status {
        case .confirmed: break
        case .conflict: message = JarvisGroceryCopy.conflict
        case .failed: message = JarvisGroceryCopy.failed
        case .uncertain: message = JarvisGroceryCopy.uncertain
        }
    }

    private func appleChanged() {
        debounce?.cancel()
        debounce = Task { [weak self] in
            try? await Task.sleep(for: .seconds(1))
            guard !Task.isCancelled else { return }
            await self?.sync(.appleChange)
            await self?.reload()
        }
    }

    @discardableResult
    private func sync(_ reason: JarvisGrocerySyncReason) async -> JarvisGrocerySyncOutcome {
        guard !JarvisComposition.accountAccessSuspended, let bridge, await bridge.needsSync() else { return .idle }
        let grant = JarvisBackgroundGrant()
        grant.begin(name: "groceries.sync")
        defer { grant.end() }
        let outcome = await bridge.sync(reason)
        await reload()
        scheduleRetry(after: outcome)
        return outcome
    }

    /// Unsent receipts retry while the app is open; otherwise the next foreground or push sends them.
    private func scheduleRetry(after outcome: JarvisGrocerySyncOutcome) {
        retry?.cancel()
        guard outcome == .failed else {
            retries = 0
            return
        }
        let delays = [30, 120, 600]
        guard retries < delays.count, UIApplication.shared.applicationState == .active else { return }
        let delay = delays[retries]
        retries += 1
        retry = Task { [weak self] in
            try? await Task.sleep(for: .seconds(delay))
            guard !Task.isCancelled else { return }
            await self?.sync(.checkIn)
        }
    }

    /// A silent push needs no alert permission and shows no question.
    private func registerForSilentWake() {
        guard !isRegistered, UIApplication.shared.applicationState != .background else { return }
        isRegistered = true
        UIApplication.shared.registerForRemoteNotifications()
    }

    private func makeBridge() -> JarvisGroceryBridge? {
        guard !Self.isFixture,
              let client = try? JarvisComposition.makeClient(
                  accessTokenProvider: JarvisBackgroundAccessTokenProvider(), requestTimeout: .seconds(8),
                  retryPolicy: RetryPolicy(maximumRetries: 1)
              ),
              let store = JarvisGroceryFileStore() else { return nil }
        return JarvisGroceryBridge(
            reminders: reminders, api: JarvisGroceryClient(client: client), store: store,
            secrets: JarvisGroceryKeychain(), account: { [weak self] in await self?.signedInAccounts() ?? [] }
        )
    }

    private func signedInAccounts() -> [String] {
        // A failed setup is tried again, so one bad moment never holds the list until the app restarts.
        identity = identity ?? (try? MicrosoftAccessTokenProvider())
        return identity?.cachedAccountIDs ?? []
    }
}

private final class JarvisGroceryWakeResult {
    var value = UIBackgroundFetchResult.noData
}

/// The link, item IDs and write journal in Application Support: never backed up, and readable after first unlock so a
/// silent push can apply queued changes while the iPhone is locked.
private struct JarvisGroceryFileStore: JarvisGroceryStateStore {
    private let url: URL

    init?() {
        guard var folder = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first?
            .appendingPathComponent("JarvisGroceries", isDirectory: true) else { return nil }
        try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try? folder.setResourceValues(values)
        url = folder.appendingPathComponent("state.json")
    }

    func load() throws -> Data? {
        guard FileManager.default.fileExists(atPath: url.path) else { return nil }
        return try Data(contentsOf: url)
    }

    func save(_ data: Data) throws {
        try data.write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    }
}

/// One Keychain item per link, on this device only.
private struct JarvisGroceryKeychain: JarvisGrocerySecretStore {
    private func item(_ linkId: String) throws -> KeychainTokenStore {
        try KeychainTokenStore(account: "grocery-link-key.\(linkId)")
    }

    func read(linkId: String) async throws -> String? { try await item(linkId).read() }
    func write(_ key: String, linkId: String) async throws { try await item(linkId).write(key) }
    func delete(linkId: String) async throws { try await item(linkId).delete() }
}
