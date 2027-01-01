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
            let created = await server.tasksCreated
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
        card.allowAnotherAdd()
        XCTAssertTrue(card.isUnconfirmed)
        card.listChecked()
        card.allowAnotherAdd()
        XCTAssertNotNil(card.start {})
        XCTAssertFalse(card.finish(sent, .added), "a late answer no longer concerns the card")
        let created = await server.tasksCreated
        XCTAssertEqual(created, 1)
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
    var card = JarvisTaskAddCard()

    init(_ title: String) { self.title = title }

    func add(_ notes: JarvisNotesClient) -> JarvisTaskAddCard.Attempt? {
        let title = title
        return card.start { _ = try await notes.createTask(text: title, scope: .personal) }
    }

    func finish(_ attempt: JarvisTaskAddCard.Attempt) async -> JarvisTaskAddOutcome {
        let outcome = await attempt.value
        XCTAssertTrue(card.finish(attempt, outcome))
        return outcome
    }

    func suspend(_ recovery: JarvisPageDraftRecovery<String>, epoch: Int) {
        recovery.suspend(
            epoch: epoch, home: "", task: title, createUnconfirmed: card.isUnconfirmed, adding: card.attempt
        )
    }
}

/// Accepts only the current session. `losesAnswer` creates the task, then drops the connection when told to.
private actor TaskServer: HTTPTransport {
    private(set) var tasksCreated = 0
    private let losesAnswer: Bool
    private var held: CheckedContinuation<Void, Never>?
    private var released = false

    init(losesAnswer: Bool = false) { self.losesAnswer = losesAnswer }

    func send(_ request: HTTPRequest) async throws -> HTTPResponse {
        guard request.headers["Authorization"]?.hasSuffix(" js.current") == true else {
            return HTTPResponse(statusCode: 401)
        }
        tasksCreated += 1
        if losesAnswer {
            if !released { await withCheckedContinuation { held = $0 } }
            throw HTTPTransportFailure.timedOut
        }
        let fingerprint = String(repeating: "a", count: 64)
        return HTTPResponse(statusCode: 200, body: Data(
            #"{"id":"\#(fingerprint)","version":"\#(fingerprint)","path":"Tasks","line":1,"done":false}"#.utf8
        ))
    }

    func answer() {
        released = true
        held?.resume()
        held = nil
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
