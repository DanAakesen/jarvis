import Foundation
import XCTest
@testable import JarvisCore

final class JarvisGroceryBridgeTests: XCTestCase {
    func testLinkingSendsOnlyTheChosenListAmongSameNamedListsAndItems() async throws {
        let world = World()
        await world.apple.seed("local", ["Milk", "Secret gift"])
        await world.apple.seed("shared", ["Milk", "Milk", ""])

        try await world.bridge.link(listID: "shared", sourceID: "icloud", replacing: nil)

        let request = try await unwrap(world.jarvis.linkRequests.first)
        XCTAssertNil(request.previousLinkId)
        XCTAssertEqual(request.name, "Groceries")
        XCTAssertEqual(request.items.map(\.title), ["Milk", "Milk", ""])
        XCTAssertEqual(Set(request.items.map(\.id)).count, 3)
        XCTAssertEqual(request.linkId, request.linkId.lowercased())
        let read = await world.apple.readLists
        XCTAssertEqual(Set(read), ["shared"], "Items of a list that was not chosen are never read")
    }

    func testQueuedAddSurvivesALostReceiptWithoutASecondAdd() async throws {
        for delivered in [true, false] {
            let world = World()
            try await world.linkShared()
            await world.jarvis.queue("add", title: "Eggs", requestId: "r-add")

            await world.jarvis.loseNextReceipt(delivered: delivered)
            _ = await world.bridge.sync(.checkIn)
            var status = await world.jarvis.status("r-add")
            XCTAssertEqual(status, delivered ? "confirmed" : "pending")

            let outcome = await world.makeBridge().sync(.checkIn)
            status = await world.jarvis.status("r-add")
            let titles = await world.apple.titles("shared")
            XCTAssertEqual(outcome, .synced)
            XCTAssertEqual(status, "confirmed")
            XCTAssertEqual(titles, ["Eggs"])
        }
    }

    func testAnInterruptedAddIsConfirmedOnlyIfAppleHoldsItAndIsNeverRepeated() async throws {
        for saved in [true, false] {
            let world = World()
            try await world.linkShared()
            await world.jarvis.queue("add", title: "Eggs", requestId: "r-add")
            // The process dies during the Apple write: only the state journalled before it survives.
            let journalled = Box<Data?>(nil)
            await world.apple.beforeSave { journalled.value = world.memory.data }
            if !saved { await world.apple.failNextSave() }
            _ = await world.bridge.sync(.checkIn)
            world.memory.data = journalled.value
            await world.jarvis.reopenReceipt("r-add")

            _ = await world.makeBridge().sync(.checkIn)

            let status = await world.jarvis.status("r-add")
            let titles = await world.apple.titles("shared")
            XCTAssertEqual(status, saved ? "confirmed" : "uncertain")
            XCTAssertEqual(titles, saved ? ["Eggs"] : [])
        }
    }

    func testCheckThenReopenWhileAsleepEndsOpenInTheSameAndInALaterSync() async throws {
        for together in [true, false] {
            let world = World()
            await world.apple.seed("shared", ["Milk"])
            try await world.linkShared()
            let row = try await unwrap(world.jarvis.items.first)
            await world.jarvis.queue("complete", itemId: row.id, expected: row.revision, requestId: "r-check")
            if !together { _ = await world.bridge.sync(.checkIn) }
            await world.jarvis.queue("reopen", itemId: row.id, expected: row.revision, after: "r-check",
                                     requestId: "r-reopen")

            _ = await world.bridge.sync(.checkIn)

            let statuses = await [world.jarvis.status("r-check"), world.jarvis.status("r-reopen")]
            let completed = await world.apple.reminders("shared").map(\.isCompleted)
            XCTAssertEqual(statuses, ["confirmed", "confirmed"], "together: \(together)")
            XCTAssertEqual(completed, [false])
        }
    }

    func testACollaboratorEditBetweenCheckAndReopenIsKept() async throws {
        let world = World()
        await world.apple.seed("shared", ["Milk"])
        try await world.linkShared()
        let row = try await unwrap(world.jarvis.items.first)
        await world.jarvis.queue("complete", itemId: row.id, expected: row.revision, requestId: "r-check")
        _ = await world.bridge.sync(.checkIn)
        await world.apple.collaborator("shared", title: "Milk", rename: "Oat milk")
        await world.jarvis.queue("reopen", itemId: row.id, expected: row.revision, after: "r-check",
                                 requestId: "r-reopen")

        _ = await world.bridge.sync(.checkIn)

        let status = await world.jarvis.status("r-reopen")
        let reminders = await world.apple.reminders("shared")
        XCTAssertEqual(status, "conflict")
        XCTAssertEqual(reminders.map(\.title), ["Oat milk"])
        XCTAssertEqual(reminders.map(\.isCompleted), [true])
    }

    func testStaleEditsNeverOverrideAChangeAndChangeBackOrFollowAMovedItem() async throws {
        let world = World()
        await world.apple.seed("shared", ["Milk", "Bread"])
        try await world.linkShared()
        let rows = await world.jarvis.items
        await world.apple.collaborator("shared", title: "Milk", rename: "Juice")
        await world.apple.collaborator("shared", title: "Juice", rename: "Milk")
        await world.apple.move("Bread", from: "shared", to: "local")
        await world.jarvis.queue("rename", itemId: rows[0].id, title: "Soy milk", expected: rows[0].revision,
                                 requestId: "r-rename")
        await world.jarvis.queue("complete", itemId: rows[1].id, expected: rows[1].revision, requestId: "r-moved")

        _ = await world.bridge.sync(.checkIn)

        let statuses = await [world.jarvis.status("r-rename"), world.jarvis.status("r-moved")]
        let titles = await world.apple.titles("shared")
        let moved = await world.apple.reminders("local")
        XCTAssertEqual(statuses, ["conflict", "conflict"])
        XCTAssertEqual(titles, ["Milk"])
        XCTAssertEqual(moved.map(\.isCompleted), [false])
    }

    func testRevokedAccessOrAMissingListSendsNoItemsAndNeverMovesToAnotherList() async throws {
        let world = World()
        await world.apple.seed("shared", ["Milk"])
        try await world.linkShared()
        await world.jarvis.queue("add", title: "Eggs", requestId: "r-add")

        await world.apple.setAccess(.denied)
        _ = await world.bridge.sync(.checkIn)
        var sent = try await unwrap(world.jarvis.syncRequests.last)
        XCTAssertEqual(sent.status, .needsAccess)
        XCTAssertEqual(sent.items, [])

        await world.apple.setAccess(.fullAccess)
        await world.apple.removeList("shared")
        _ = await world.bridge.sync(.checkIn)

        sent = try await unwrap(world.jarvis.syncRequests.last)
        let status = await world.jarvis.status("r-add")
        let other = await world.apple.titles("local")
        let snapshot = await world.bridge.snapshot()
        XCTAssertEqual(sent.status, .missing)
        XCTAssertEqual(status, "pending")
        XCTAssertEqual(other, [])
        XCTAssertEqual(snapshot.link?.status, .missing)
        XCTAssertNil(snapshot.items)
    }

    func testARejectedKeyOrAnAuthFailureKeepsTheLinkAndAppliesNothing() async throws {
        let world = World()
        await world.apple.seed("shared", ["Milk"])
        try await world.linkShared()
        await world.jarvis.queue("add", title: "Eggs", requestId: "r-add")

        await world.jarvis.fail(.signInRequired)
        var outcome = await world.bridge.sync(.checkIn)
        var snapshot = await world.bridge.snapshot()
        XCTAssertEqual(outcome, .failed)
        XCTAssertEqual(snapshot.issue, .unreachable)
        XCTAssertNotNil(snapshot.link)

        await world.jarvis.replaceLink(with: "another-phone")
        outcome = await world.bridge.sync(.checkIn)
        snapshot = await world.bridge.snapshot()
        let titles = await world.apple.titles("shared")
        XCTAssertEqual(outcome, .failed)
        XCTAssertEqual(snapshot.issue, .rejected)
        XCTAssertNotNil(snapshot.link, "Flagged, not silently dropped")
        XCTAssertEqual(snapshot.serverLink?.id, "another-phone")
        XCTAssertEqual(titles, ["Milk"])
    }

    func testALostLinkReplyIsAcceptedOnlyOnceTheKeyVerifiesIt() async throws {
        for arrived in [true, false] {
            let world = World()
            await world.jarvis.fail(arrived ? .replyLost : .networkFailure)
            do {
                try await world.linkShared()
                XCTFail("The reply was lost")
            } catch {
                XCTAssertEqual(error as? JarvisGroceryLinkError, .unconfirmed)
            }
            var snapshot = await world.bridge.snapshot()
            XCTAssertNil(snapshot.link)
            XCTAssertTrue(snapshot.linkUnconfirmed)

            _ = await world.bridge.sync(.checkIn)

            snapshot = await world.bridge.snapshot()
            XCTAssertEqual(snapshot.link != nil, arrived)
            XCTAssertFalse(snapshot.linkUnconfirmed)
        }
    }

    func testAQueuedChangeWaitsForTheJarvisSessionAndAppliesOnceAfterSigningInAgain() async throws {
        let world = World()
        await world.apple.seed("shared", ["Milk"])
        try await world.linkShared()
        await world.jarvis.queue("add", title: "Eggs", requestId: "r-add")

        // Expired, or unreadable before the first unlock.
        await world.jarvis.setSignedIn(false)
        let held = await world.makeBridge().sync(.checkIn)
        var titles = await world.apple.titles("shared")
        let linked = await world.makeBridge().isLinked()
        XCTAssertEqual(held, .failed)
        XCTAssertEqual(titles, ["Milk"])
        XCTAssertTrue(linked)

        await world.jarvis.setSignedIn(true)
        _ = await world.makeBridge().sync(.checkIn)
        _ = await world.makeBridge().sync(.checkIn)
        titles = await world.apple.titles("shared")
        XCTAssertEqual(titles, ["Milk", "Eggs"])
    }

    func testSigningOutWhileAQueuedReadIsInFlightWritesNothing() async throws {
        let world = World()
        try await world.linkShared()
        await world.jarvis.queue("add", title: "Eggs", requestId: "r-add")
        let bridge = world.bridge
        let signOut = Box<Task<Bool, Never>?>(nil)
        await world.jarvis.beforeNextSyncReply {
            signOut.value = Task { await bridge.signOut() }
            while await bridge.isLinked() { await Task.yield() }
        }

        _ = await bridge.sync(.checkIn)
        let told = await signOut.value?.value

        let titles = await world.apple.titles("shared")
        let link = await world.jarvis.linkID
        XCTAssertEqual(titles, [])
        XCTAssertEqual(told, true)
        XCTAssertNil(link)
    }

    func testSigningOutDuringAQueuedWriteLeavesTheNextOneUnwritten() async throws {
        let world = World()
        try await world.linkShared()
        await world.jarvis.queue("add", title: "Eggs", requestId: "r-first")
        await world.jarvis.queue("add", title: "Salt", requestId: "r-second")
        let bridge = world.bridge
        let signOut = Box<Task<Bool, Never>?>(nil)
        await world.apple.beforeSave {
            signOut.value = Task { await bridge.signOut() }
            // Long enough for the sign-out to be waiting for this write to finish.
            try? await Task.sleep(for: .milliseconds(200))
        }

        _ = await bridge.sync(.checkIn)
        _ = await signOut.value?.value

        let titles = await world.apple.titles("shared")
        let linked = await bridge.isLinked()
        XCTAssertEqual(titles, ["Eggs"])
        XCTAssertFalse(linked)
    }

    func testGroceryRequestsCarryTheStoredJarvisSessionNotAnotherCachedSignIn() async throws {
        let transport = GroceryTransport(statuses: [200])
        let client = { (tokens: any TokenStore, provider: any AccessTokenProvider) in
            JarvisGroceryClient(client: try JarvisClient(
                configuration: .init(baseURL: URL(string: "https://jarvis.example")!),
                transport: transport, tokenStore: tokens, accessTokenProvider: provider
            ))
        }

        // A former account's Microsoft token is at hand, but the app's session is what is sent.
        _ = try await client(GroceryTokens(), FormerAccount()).state()
        // Signed out: the phone's background provider offers nothing, so nothing is sent.
        do {
            _ = try await client(SignedOut(), SignedOut()).state()
            XCTFail("Nothing may be sent without a Jarvis session")
        } catch {
            XCTAssertEqual(error as? JarvisClientError, .signInRequired)
        }

        let sent = await transport.requests
        XCTAssertEqual(sent.map { $0.headers["Authorization"] }, ["Bearer session.fixture.token"])
    }

    func testSignOutAndUnlinkLeaveAppleAloneAndRetryUntilJarvisKnows() async throws {
        let world = World()
        await world.apple.seed("shared", ["Milk"])
        try await world.linkShared()
        await world.jarvis.fail(.networkFailure)

        let told = await world.bridge.signOut()
        XCTAssertFalse(told)
        var snapshot = await world.bridge.snapshot()
        XCTAssertNil(snapshot.link)
        XCTAssertTrue(snapshot.unlinkPending)

        _ = await world.makeBridge().sync(.checkIn)
        snapshot = await world.bridge.snapshot()
        let link = await world.jarvis.linkID
        let titles = await world.apple.titles("shared")
        XCTAssertNil(link)
        XCTAssertEqual(titles, ["Milk"])
    }

    func testRepeatedLocalEditsBuildOnEachOtherAndAnOversizedListKeepsTheLastSync() async throws {
        let world = World()
        await world.apple.seed("shared", ["Milk"])
        try await world.linkShared()
        let row = try await unwrap(world.bridge.snapshot().items?.first)

        let checked = await world.bridge.edit(.setCompleted(itemId: row.id, expectedRevision: row.revision, completed: true))
        let revision = try unwrap(checked.revision)
        let reopened = await world.bridge.edit(.setCompleted(itemId: row.id, expectedRevision: revision, completed: false))
        let stale = await world.bridge.edit(.rename(itemId: row.id, expectedRevision: row.revision, title: "Soy milk"))
        XCTAssertEqual([checked.status, reopened.status, stale.status], [.confirmed, .confirmed, .conflict])

        let before = await world.bridge.snapshot().sentAt
        await world.jarvis.fail(.tooLarge)
        world.clock.value += 60
        _ = await world.bridge.sync(.checkIn)
        let snapshot = await world.bridge.snapshot()
        XCTAssertEqual(snapshot.issue, .tooLarge)
        XCTAssertEqual(snapshot.sentAt, before)
    }

    func testPhoneRoutesSendTheKeyAndExplicitNullAndReadConflicts() async throws {
        let transport = GroceryTransport(statuses: [200, 409, 413])
        let api = JarvisGroceryClient(client: try JarvisClient(
            configuration: .init(baseURL: URL(string: "https://jarvis.example")!),
            transport: transport, tokenStore: GroceryTokens(), accessTokenProvider: GroceryTokens()
        ))
        let request = JarvisGroceryLinkRequest(
            linkId: "a", previousLinkId: nil, name: "Groceries", items: [], apnsToken: nil
        )

        _ = try await api.link(request, key: "k")
        for expected in [JarvisGroceryAPIError.rejected, .tooLarge] {
            do {
                _ = try await api.link(request, key: "k")
                XCTFail("Expected \(expected)")
            } catch {
                XCTAssertEqual(error as? JarvisGroceryAPIError, expected)
            }
        }

        let sent = try await unwrap(transport.requests.first)
        XCTAssertEqual(sent.url.path, "/groceries/link")
        XCTAssertEqual(sent.headers["X-Grocery-Key"], "k")
        let body = String(decoding: sent.body ?? Data(), as: UTF8.self)
        XCTAssertTrue(body.contains(#""previousLinkId":null"#), body)
        XCTAssertFalse(body.contains("apnsToken"))
    }

    private func unwrap<Value>(_ value: Value?) throws -> Value {
        try XCTUnwrap(value)
    }
}

/// Apple, Jarvis and the phone's storage, all in memory.
private struct World {
    let apple = FakeReminders()
    let jarvis = FakeJarvis()
    let memory = MemoryState()
    let secrets = MemorySecrets()
    let clock = Box<TimeInterval>(1_000)
    let bridge: JarvisGroceryBridge

    init() {
        let apple = self.apple, jarvis = self.jarvis, memory = self.memory, secrets = self.secrets
        let clock = self.clock
        bridge = Self.make(apple: apple, jarvis: jarvis, memory: memory, secrets: secrets, clock: clock)
    }

    /// The same phone after the app was closed.
    func makeBridge() -> JarvisGroceryBridge {
        Self.make(apple: apple, jarvis: jarvis, memory: memory, secrets: secrets, clock: clock)
    }

    func linkShared() async throws {
        try await bridge.link(listID: "shared", sourceID: "icloud", replacing: nil)
    }

    private static func make(apple: FakeReminders, jarvis: FakeJarvis, memory: MemoryState, secrets: MemorySecrets,
                             clock: Box<TimeInterval>) -> JarvisGroceryBridge {
        JarvisGroceryBridge(
            reminders: apple, api: jarvis, store: memory, secrets: secrets,
            now: { Date(timeIntervalSince1970: clock.value) }
        )
    }
}

private final class Box<Value: Sendable>: @unchecked Sendable {
    private let lock = NSLock()
    private var stored: Value
    init(_ value: Value) { stored = value }
    var value: Value {
        get { lock.withLock { stored } }
        set { lock.withLock { stored = newValue } }
    }
}

private final class MemoryState: JarvisGroceryStateStore, @unchecked Sendable {
    private let box = Box<Data?>(nil)
    var data: Data? {
        get { box.value }
        set { box.value = newValue }
    }
    func load() throws -> Data? { data }
    func save(_ data: Data) throws { self.data = data }
}

private actor MemorySecrets: JarvisGrocerySecretStore {
    private var keys: [String: String] = [:]
    func read(linkId: String) -> String? { keys[linkId] }
    func write(_ key: String, linkId: String) { keys[linkId] = key }
    func delete(linkId: String) { keys[linkId] = nil }
}

/// Two lists that share a name: "local" on this phone and "shared" in iCloud.
private actor FakeReminders: JarvisAppleRemindersAccess {
    private var access = JarvisAppleRemindersAuthorization.fullAccess
    private var lists = [
        JarvisAppleReminderList(id: "local", sourceID: "local-source", title: "Groceries", sourceTitle: "iPhone"),
        JarvisAppleReminderList(id: "shared", sourceID: "icloud", title: "Groceries", sourceTitle: "iCloud"),
    ]
    private var items: [String: [JarvisAppleReminder]] = ["local": [], "shared": []]
    private var drafts: [String: String] = [:]
    private var time: TimeInterval = 100
    private var count = 0
    private var onSave: (@Sendable () async -> Void)?
    private var failsSave = false
    private(set) var readLists: [String] = []

    func setAccess(_ value: JarvisAppleRemindersAuthorization) { access = value }
    func beforeSave(_ action: @escaping @Sendable () async -> Void) { onSave = action }
    func failNextSave() { failsSave = true }
    func removeList(_ id: String) { lists.removeAll { $0.id == id } }
    func reminders(_ list: String) -> [JarvisAppleReminder] { items[list] ?? [] }
    func titles(_ list: String) -> [String] { reminders(list).map(\.title) }

    func seed(_ list: String, _ titles: [String]) {
        for title in titles { items[list, default: []].append(make(title)) }
    }

    func collaborator(_ list: String, title: String, rename: String) {
        guard let index = items[list]?.firstIndex(where: { $0.title == title }) else { return }
        items[list]?[index].title = rename
        items[list]?[index].modifiedAt = tick()
    }

    func move(_ title: String, from: String, to: String) {
        guard let index = items[from]?.firstIndex(where: { $0.title == title }),
              let item = items[from]?.remove(at: index) else { return }
        items[to, default: []].append(item)
    }

    func authorization() -> JarvisAppleRemindersAuthorization { access }
    func requestAccess() -> JarvisAppleRemindersAuthorization { access }
    func refreshSources() {}
    func editableLists() -> [JarvisAppleReminderList] { lists }
    func list(id: String, sourceID: String) -> JarvisAppleReminderList? {
        lists.first { $0.id == id && $0.sourceID == sourceID }
    }

    func reminders(listID: String) throws -> [JarvisAppleReminder] {
        guard access == .fullAccess else { throw JarvisAppleRemindersError.accessDenied }
        readLists.append(listID)
        return items[listID] ?? []
    }

    func draft(title: String, listID: String) -> String {
        count += 1
        let id = "new-\(count)"
        drafts[id] = title
        return id
    }

    func saveDraft(_ id: String, listID: String) async throws -> String {
        let hook = onSave
        onSave = nil
        await hook?()
        if failsSave {
            failsSave = false
            throw JarvisAppleRemindersError.readOnly
        }
        var reminder = make(drafts[id] ?? "")
        reminder.id = id
        items[listID, default: []].append(reminder)
        return id
    }

    func update(listID: String, expected: JarvisAppleReminder, title: String?, completed: Bool?) throws {
        guard let index = items[listID]?.firstIndex(where: { $0.id == expected.id }),
              var reminder = items[listID]?[index] else { throw JarvisAppleRemindersError.itemMissing }
        guard reminder == expected else { throw JarvisAppleRemindersError.changed }
        if let title { reminder.title = title }
        if let completed {
            reminder.isCompleted = completed
            reminder.completedAt = completed ? tick() : nil
        }
        reminder.modifiedAt = tick()
        items[listID]?[index] = reminder
    }

    private func make(_ title: String) -> JarvisAppleReminder {
        count += 1
        let now = tick()
        return JarvisAppleReminder(id: "item-\(count)", externalID: "external-\(count)", title: title,
                              createdAt: now, modifiedAt: now)
    }

    private func tick() -> Date {
        time += 1
        return Date(timeIntervalSince1970: time)
    }
}

/// The contract's server rules: one link and key, compare-and-set, receipts settle queued changes.
private actor FakeJarvis: JarvisGroceryAPI {
    enum Failure { case networkFailure, replyLost, signInRequired, tooLarge }

    private(set) var linkID: String?
    private var key: String?
    private var name = ""
    private var status = "linked"
    private(set) var items: [JarvisGroceryItem] = []
    private var changes: [JarvisGroceryChange] = []
    private(set) var linkRequests: [JarvisGroceryLinkRequest] = []
    private(set) var syncRequests: [JarvisGrocerySyncRequest] = []
    private var failure: Failure?
    private var receiptLoss: Bool?
    private var signedIn = true
    private var onSyncReply: (@Sendable () async -> Void)?

    func fail(_ next: Failure) { failure = next }
    func setSignedIn(_ value: Bool) { signedIn = value }
    /// Runs while the next sync's reply is still on its way to the phone.
    func beforeNextSyncReply(_ action: @escaping @Sendable () async -> Void) { onSyncReply = action }
    /// The next sync carrying receipts gets no reply; `delivered` says whether it reached Jarvis.
    func loseNextReceipt(delivered: Bool) { receiptLoss = delivered }
    func status(_ requestId: String) -> String? { changes.first { $0.requestId == requestId }?.status }
    func replaceLink(with id: String) {
        linkID = id
        key = "other-key"
    }

    func queue(_ kind: String, itemId: String? = nil, title: String? = nil, expected: String? = nil,
               after: String? = nil, requestId: String) {
        changes.append(JarvisGroceryChange(requestId: requestId, kind: kind, itemId: itemId, title: title,
                                           expectedRevision: expected, afterRequestId: after))
    }

    /// The server never heard the receipt.
    func reopenReceipt(_ requestId: String) { setStatus(requestId, "pending") }

    func state() throws -> JarvisGroceryState {
        try interrupt()
        return current()
    }

    func link(_ request: JarvisGroceryLinkRequest, key: String) throws -> JarvisGroceryState {
        let lost = failure == .replyLost
        if !lost { try interrupt() }
        guard request.previousLinkId == linkID else { throw JarvisGroceryAPIError.rejected }
        linkRequests.append(request)
        linkID = request.linkId
        self.key = key
        name = request.name
        items = request.items
        changes = []
        if lost {
            failure = nil
            throw JarvisClientError.networkFailure
        }
        return current()
    }

    func sync(_ request: JarvisGrocerySyncRequest, key: String) async throws -> JarvisGroceryState {
        try interrupt()
        guard request.linkId == linkID, key == self.key else { throw JarvisGroceryAPIError.rejected }
        syncRequests.append(request)
        let lost = request.receipts.isEmpty ? nil : receiptLoss
        if lost != nil { receiptLoss = nil }
        if lost == false { throw JarvisClientError.networkFailure }
        for receipt in request.receipts { setStatus(receipt.requestId, receipt.status.rawValue) }
        name = request.name
        status = request.status.rawValue
        items = request.items
        if lost == true { throw JarvisClientError.networkFailure }
        let reply = current()
        let hook = onSyncReply
        onSyncReply = nil
        await hook?()
        return reply
    }

    func unlink(linkId: String, key: String) throws {
        try interrupt()
        guard linkId == linkID, key == self.key else { throw JarvisGroceryAPIError.rejected }
        linkID = nil
        self.key = nil
        items = []
        changes = []
    }

    private func interrupt() throws {
        guard signedIn else { throw JarvisClientError.signInRequired }
        guard let next = failure else { return }
        failure = nil
        switch next {
        case .networkFailure, .replyLost: throw JarvisClientError.networkFailure
        case .signInRequired: throw JarvisClientError.signInRequired
        case .tooLarge: throw JarvisGroceryAPIError.tooLarge
        }
    }

    private func setStatus(_ requestId: String, _ value: String) {
        guard let index = changes.firstIndex(where: { $0.requestId == requestId }) else { return }
        let old = changes[index]
        changes[index] = JarvisGroceryChange(
            requestId: old.requestId, kind: old.kind, itemId: old.itemId, title: old.title,
            expectedRevision: old.expectedRevision, afterRequestId: old.afterRequestId, status: value
        )
    }

    private func current() -> JarvisGroceryState {
        guard let linkID else { return JarvisGroceryState(link: nil) }
        return JarvisGroceryState(
            link: JarvisGroceryServerLink(id: linkID, name: name, status: status), items: items, changes: changes
        )
    }
}

private actor GroceryTransport: HTTPTransport {
    private var statuses: [Int]
    private(set) var requests: [HTTPRequest] = []

    init(statuses: [Int]) { self.statuses = statuses }

    func send(_ request: HTTPRequest) async throws -> HTTPResponse {
        requests.append(request)
        let status = statuses.isEmpty ? 200 : statuses.removeFirst()
        return HTTPResponse(statusCode: status, body: Data(#"{"link":null,"items":[],"changes":[]}"#.utf8))
    }
}

private struct GroceryTokens: TokenStore, AccessTokenProvider {
    func read() async throws -> String? { "session.fixture.token" }
    func write(_ token: String) async throws {}
    func delete() async throws {}
    func currentToken(for request: HTTPRequest) async throws -> String { "entra.fixture.token" }
    func requestSignIn() async {}
}

private struct FormerAccount: AccessTokenProvider {
    func currentToken(for request: HTTPRequest) async throws -> String { "former.account.token" }
    func requestSignIn() async {}
}

/// No stored session, and the background provider the phone uses for groceries.
private struct SignedOut: TokenStore, AccessTokenProvider {
    func read() async throws -> String? { nil }
    func write(_ token: String) async throws {}
    func delete() async throws {}
    func currentToken(for request: HTTPRequest) async throws -> String { throw JarvisClientError.signInRequired }
    func requestSignIn() async {}
}
