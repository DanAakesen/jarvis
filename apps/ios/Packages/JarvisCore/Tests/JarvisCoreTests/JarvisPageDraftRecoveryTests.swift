import XCTest
@testable import JarvisCore

final class JarvisPageDraftRecoveryTests: XCTestCase {
    private struct NewTask: Equatable {
        let title: String
        let due: String
        let scope: VaultTaskScope
    }

    @MainActor
    func testTemporaryLapseReturnsOnlyUnsentInputToTheSameOwnerOnce() async {
        let recovery = JarvisPageDraftRecovery<NewTask>()
        let task = NewTask(title: "Pack", due: "2027-01-02", scope: .personal)
        recovery.activate(ownerID: "one", epoch: 1)
        recovery.suspend(epoch: 1, home: "Ask about…", task: task, createUnconfirmed: false)
        // The covered shell may still render. A failed sign-in has not established another session.
        XCTAssertNil(recovery.take(for: 1))
        XCTAssertNil(recovery.take(for: 2))
        recovery.suspend(epoch: 1, home: "", task: nil, createUnconfirmed: false)
        recovery.activate(ownerID: "one", epoch: 2)
        XCTAssertNil(recovery.take(for: 1))
        let draft = recovery.take(for: 2)
        XCTAssertEqual(draft?.home, "Ask about…")
        XCTAssertEqual(draft?.task, task)
        XCTAssertEqual(draft?.createUnconfirmed, false)
        XCTAssertNil(recovery.take(for: 2))

        recovery.suspend(epoch: 2, home: "", task: task, createUnconfirmed: true)
        recovery.activate(ownerID: "one", epoch: 3)
        let afterAdd = recovery.take(for: 3)
        XCTAssertEqual(afterAdd?.task, task)
        XCTAssertTrue(afterAdd?.createUnconfirmed == true, "an uncertain create must not be sent twice")
    }

    @MainActor
    func testUnknownOwnerAccountChangeAndSignOutCannotRecoverDrafts() async {
        for owner in [nil, "", "two"] as [String?] {
            let recovery = JarvisPageDraftRecovery<String>()
            recovery.activate(ownerID: "one", epoch: 1)
            recovery.suspend(epoch: 1, home: "private", task: "private", createUnconfirmed: false)
            recovery.activate(ownerID: owner, epoch: 2)
            XCTAssertNil(recovery.take(for: 2))
            recovery.activate(ownerID: "one", epoch: 3)
            XCTAssertNil(recovery.take(for: 3))
        }
        let recovery = JarvisPageDraftRecovery<String>()
        recovery.activate(ownerID: nil, epoch: 0)
        recovery.suspend(epoch: 0, home: "legacy", task: "legacy", createUnconfirmed: false)
        recovery.activate(ownerID: "one", epoch: 1)
        XCTAssertNil(recovery.take(for: 1))
        recovery.suspend(epoch: 1, home: "private", task: "private", createUnconfirmed: false)
        recovery.clear()
        recovery.suspend(epoch: 1, home: "late", task: "late", createUnconfirmed: false)
        recovery.activate(ownerID: "one", epoch: 2)
        XCTAssertNil(recovery.take(for: 2))
    }

    /// The reviewed failure: the session is revoked elsewhere and Dan taps Add before any other read notices. The
    /// page is suspended from inside that request's own 401, while the Add still looks on its way.
    @MainActor
    func testAddRefusedByARevokedSessionReturnsReadyAndCreatesOneTask() async throws {
        for nextOwner in ["one", "two"] {
            let recovery = JarvisPageDraftRecovery<String>()
            let page = NewTaskPage("Pack passport")
            recovery.activate(ownerID: "one", epoch: 1)
            let server = TaskServer()
            let session = SessionStore("js.revoked")
            let notes = try makeNotes(server, session) { page.suspend(recovery, epoch: 1) }

            let sent = try XCTUnwrap(page.add(notes))
            guard case .refused = await page.finish(sent) else { return XCTFail("a 401 creates nothing") }
            try await session.write("js.current")
            recovery.activate(ownerID: nextOwner, epoch: 2)
            let drafts = recovery.take(for: 2)
            guard nextOwner == "one" else {
                XCTAssertNil(drafts)
                continue
            }

            XCTAssertEqual(drafts?.createUnconfirmed, false)
            let restored = NewTaskPage(try XCTUnwrap(drafts?.task))
            let adding = try XCTUnwrap(drafts?.adding)
            restored.card.resume(adding)
            _ = await restored.finish(adding)
            XCTAssertEqual(restored.title, "Pack passport")
            XCTAssertFalse(restored.card.isAdding)
            XCTAssertFalse(restored.card.isUnconfirmed)

            let retried = try XCTUnwrap(restored.add(notes))
            guard case .added = await restored.finish(retried) else { return XCTFail("the retry is accepted") }
            let created = await server.tasks.count
            XCTAssertEqual(created, 1)
        }
    }

    /// Another read's 401 suspends the page while the Add is still waiting; only the Add's own answer decides.
    @MainActor
    func testUnansweredAddStaysBusyThenNeedsACheckedListBeforeASecondSend() async throws {
        let recovery = JarvisPageDraftRecovery<String>()
        let page = NewTaskPage("Pack passport")
        recovery.activate(ownerID: "one", epoch: 1)
        let server = TaskServer(losesAnswer: true)
        let session = SessionStore("js.current")
        let notes = try makeNotes(server, session) {}

        let sent = try XCTUnwrap(page.add(notes))
        page.suspend(recovery, epoch: 1)
        recovery.activate(ownerID: "one", epoch: 2)
        let drafts = recovery.take(for: 2)
        XCTAssertEqual(drafts?.createUnconfirmed, false)
        var card = JarvisTaskAddCard()
        card.resume(try XCTUnwrap(drafts?.adding))
        XCTAssertNil(card.start { XCTFail("a second Add while the first is on its way") })

        await server.answer()
        let outcome = await sent.value
        XCTAssertTrue(card.finish(sent, outcome))
        guard case .unconfirmed = outcome else { return XCTFail("a lost answer proves nothing") }
        XCTAssertNil(card.start { XCTFail("sent before the list was read again") })
        let created = await server.tasks.count
        XCTAssertEqual(created, 1)
    }

    /// The reviewed duplicate: Add is answered 500 after the task was saved, and the next list read fails.
    @MainActor
    func testAddAgainNeedsTheFreshListOnScreen() async throws {
        let server = TaskServer(addFails: true)
        let notes = try makeNotes(server, SessionStore("js.current")) {}
        let page = NewTaskPage("Send report", scope: .work)
        page.filter = .personal
        page.visible = VaultTaskList(
            items: [], readAt: "2027-01-01T09:00:00.000Z", today: "2027-01-01", total: 0, truncated: false
        )
        let stale = page.visible
        _ = await page.finish(try XCTUnwrap(page.add(notes)))

        await server.failNextRead()
        let failure = await page.checkList(notes)
        XCTAssertNotNil(failure)
        XCTAssertFalse(page.canAddAgain)
        XCTAssertNil(page.addAgain(notes))
        XCTAssertEqual(page.visible, stale)

        let retried = await page.checkList(notes)
        XCTAssertNil(retried)
        XCTAssertEqual(page.filter, .all)
        XCTAssertEqual(page.shownTitles, ["Send report"])
        XCTAssertTrue(page.canAddAgain)
        var tasks = await server.tasks.count
        XCTAssertEqual(tasks, 1, "checking never sends")

        let checked = try XCTUnwrap(page.visible)
        let cutShort = VaultTaskList(
            items: checked.items, readAt: checked.readAt, today: checked.today, total: 501, truncated: true
        )
        for (list, filter) in [(stale, JarvisTaskScopeFilter.all), (nil, .all), (cutShort, .all), (checked, .personal)] {
            XCTAssertFalse(page.card.canAddAgain(showing: list, filter: filter))
        }

        // Only Dan's tap sends again, and that Add needs its own check if it is unclear too.
        _ = await page.finish(try XCTUnwrap(page.addAgain(notes)))
        tasks = await server.tasks.count
        XCTAssertEqual(tasks, 2)
        XCTAssertFalse(page.canAddAgain)
    }

    @MainActor
    func testALateCheckCannotReplaceTheListOrAnswerForAnotherCard() async throws {
        let server = TaskServer(addFails: true)
        let notes = try makeNotes(server, SessionStore("js.current")) {}
        let page = NewTaskPage("Send report", scope: .work)
        _ = await page.finish(try XCTUnwrap(page.add(notes)))

        await server.holdNextRead()
        let older = Task { await page.checkList(notes) }
        await server.readIsWaiting()
        let second = await page.checkList(notes)
        XCTAssertNil(second, "one check at a time for a card")
        XCTAssertNil(page.visible)

        // Dan closes that card and writes another, which is unclear too.
        page.card = JarvisTaskAddCard()
        _ = await page.finish(try XCTUnwrap(page.add(notes)))
        _ = await page.checkList(notes)
        let newest = page.visible
        XCTAssertEqual(newest?.items.count, 2)
        XCTAssertTrue(page.canAddAgain)

        await server.releaseRead()
        _ = await older.value
        XCTAssertEqual(page.visible, newest)
        XCTAssertTrue(page.canAddAgain)

        // A new session's card starts unchecked, whatever the old page's check still brings back.
        let recovery = JarvisPageDraftRecovery<String>()
        recovery.activate(ownerID: "one", epoch: 1)
        page.card = JarvisTaskAddCard()
        _ = await page.finish(try XCTUnwrap(page.add(notes)))
        await server.holdNextRead()
        let beforeLapse = Task { await page.checkList(notes) }
        await server.readIsWaiting()
        page.suspend(recovery, epoch: 1)
        recovery.activate(ownerID: "one", epoch: 2)
        let drafts = try XCTUnwrap(recovery.take(for: 2))
        let restored = NewTaskPage(try XCTUnwrap(drafts.task), scope: .work)
        restored.card = JarvisTaskAddCard(unconfirmed: drafts.createUnconfirmed)
        await server.releaseRead()
        _ = await beforeLapse.value
        XCTAssertTrue(restored.card.isUnconfirmed)
        XCTAssertFalse(restored.card.isChecking)
        XCTAssertFalse(restored.card.canAddAgain(showing: page.visible, filter: .all))
    }

    func testOnlyAnAnswerThatProvesNothingWasCreatedAllowsAnImmediateRetry() {
        let refused: [any Error] = [
            JarvisClientError.signInRequired, JarvisClientError.notOwner, JarvisClientError.httpStatus(400),
            JarvisClientError.rateLimited(retryAfter: nil), JarvisNotesClientError.taskConflict,
        ]
        let unknown: [any Error] = [
            JarvisNotesClientError.writeOutcomeUnknown, JarvisClientError.httpStatus(500),
            JarvisClientError.httpStatus(502), CancellationError(),
        ]
        for error in refused {
            guard case .refused = JarvisTaskAddOutcome(failure: error) else { XCTFail("\(error)"); continue }
        }
        for error in unknown {
            guard case .unconfirmed = JarvisTaskAddOutcome(failure: error) else { XCTFail("\(error)"); continue }
        }
    }

    private func makeNotes(
        _ server: TaskServer, _ session: SessionStore, lapse: @escaping @MainActor @Sendable () -> Void
    ) throws -> JarvisNotesClient {
        JarvisNotesClient(client: try JarvisClient(
            configuration: JarvisClientConfiguration(
                baseURL: try XCTUnwrap(URL(string: "https://jarvis.invalid/api"))
            ),
            transport: server, tokenStore: session, accessTokenProvider: GateAccess(lapse: lapse)
        ))
    }
}

/// The new task form as the app drives it.
@MainActor
private final class NewTaskPage {
    let title: String
    let scope: VaultTaskScope
    var card = JarvisTaskAddCard()
    var filter = JarvisTaskScopeFilter.all
    var visible: VaultTaskList?

    init(_ title: String, scope: VaultTaskScope = .personal) {
        self.title = title
        self.scope = scope
    }

    func add(_ notes: JarvisNotesClient) -> JarvisTaskAddCard.Attempt? {
        let title = title, scope = scope
        return card.start { _ = try await notes.createTask(text: title, scope: scope) }
    }

    func finish(_ attempt: JarvisTaskAddCard.Attempt) async -> JarvisTaskAddOutcome {
        let outcome = await attempt.value
        XCTAssertTrue(card.finish(attempt, outcome))
        return outcome
    }

    func checkList(_ notes: JarvisNotesClient) async -> (any Error)? {
        await JarvisTaskAddCard.check(\.card, of: self, notes: notes) { fresh in
            filter = .all
            visible = fresh
        }
    }

    var canAddAgain: Bool { card.canAddAgain(showing: visible, filter: filter) }

    func addAgain(_ notes: JarvisNotesClient) -> JarvisTaskAddCard.Attempt? {
        card.allowAnotherAdd(showing: visible, filter: filter)
        return add(notes)
    }

    var shownTitles: [String] {
        JarvisNotesLogic.taskSections(
            visible?.items ?? [], today: "2027-01-01", sort: .due, scope: filter, pinned: []
        ).flatMap(\.tasks).map(\.text)
    }

    func suspend(_ recovery: JarvisPageDraftRecovery<String>, epoch: Int) {
        recovery.suspend(
            epoch: epoch, home: "", task: title, createUnconfirmed: card.isUnconfirmed, adding: card.attempt
        )
    }
}

/// Accepts only the current session and saves every task it is sent. `losesAnswer` then drops the connection when
/// told to, and `addFails` answers 500 although the task is saved.
private actor TaskServer: HTTPTransport {
    private(set) var tasks: [VaultTask] = []
    private let losesAnswer: Bool
    private let addFails: Bool
    private var held: CheckedContinuation<Void, Never>?
    private var released = false
    private var reads = 0
    private var readFails = false
    private var readHolds = false
    private var heldRead: CheckedContinuation<Void, Never>?
    private var readArrived: CheckedContinuation<Void, Never>?

    init(losesAnswer: Bool = false, addFails: Bool = false) {
        self.losesAnswer = losesAnswer
        self.addFails = addFails
    }

    func send(_ request: HTTPRequest) async throws -> HTTPResponse {
        guard request.headers["Authorization"]?.hasSuffix(" js.current") == true else {
            return HTTPResponse(statusCode: 401)
        }
        return request.method == .get ? try await list() : try await add(request.body)
    }

    private func add(_ body: Data?) async throws -> HTTPResponse {
        let sent = try XCTUnwrap(JSONSerialization.jsonObject(with: try XCTUnwrap(body)) as? [String: Any])
        let number = tasks.count + 1
        let fingerprint = String(repeating: String(number), count: 64)
        tasks.append(VaultTask(
            id: fingerprint, text: try XCTUnwrap(sent["text"] as? String), done: false, dueDate: nil, dueTime: nil,
            dueAt: nil, priority: .normal, path: "Tasks", line: number, heading: nil, version: fingerprint,
            scope: (sent["scope"] as? String).flatMap(VaultTaskScope.init(rawValue:))
        ))
        if addFails { return HTTPResponse(statusCode: 500) }
        if losesAnswer {
            if !released { await withCheckedContinuation { held = $0 } }
            throw HTTPTransportFailure.timedOut
        }
        return HTTPResponse(statusCode: 200, body: Data(
            #"{"id":"\#(fingerprint)","version":"\#(fingerprint)","path":"Tasks","line":1,"done":false}"#.utf8
        ))
    }

    /// The answer holds what was saved when the read arrived, however late it is delivered.
    private func list() async throws -> HTTPResponse {
        if readFails {
            readFails = false
            return HTTPResponse(statusCode: 500)
        }
        reads += 1
        let body = try JSONEncoder().encode(VaultTaskList(
            items: tasks, readAt: "2027-01-01T10:00:0\(reads).000Z", today: "2027-01-01",
            total: tasks.count, truncated: false
        ))
        if readHolds {
            readHolds = false
            await withCheckedContinuation { continuation in
                heldRead = continuation
                readArrived?.resume()
                readArrived = nil
            }
        }
        return HTTPResponse(statusCode: 200, body: body)
    }

    func answer() {
        released = true
        held?.resume()
        held = nil
    }

    func failNextRead() { readFails = true }
    func holdNextRead() { readHolds = true }

    func readIsWaiting() async {
        if heldRead == nil { await withCheckedContinuation { readArrived = $0 } }
    }

    func releaseRead() {
        heldRead?.resume()
        heldRead = nil
    }
}

private actor SessionStore: TokenStore {
    private var token: String?
    init(_ token: String) { self.token = token }
    func read() async throws -> String? { token }
    func write(_ token: String) async throws { self.token = token }
    func delete() async throws { token = nil }
}

private struct GateAccess: AccessTokenProvider {
    let lapse: @MainActor @Sendable () -> Void
    func currentToken(for request: HTTPRequest) async throws -> String { throw JarvisClientError.signInRequired }
    func requestSignIn() async { await lapse() }
}
