import XCTest
@testable import JarvisCore

final class JarvisDraftStoreTests: XCTestCase {
    private var directory: URL!

    override func setUp() {
        super.setUp()
        directory = FileManager.default.temporaryDirectory.appendingPathComponent("drafts-" + UUID().uuidString)
    }

    override func tearDown() {
        try? FileManager.default.removeItem(at: directory)
        super.tearDown()
    }

    private func noteRecord(_ content: String, base: String? = "v1", path: String = "Inbox/a.md",
                            isNew: Bool = false) throws -> JarvisDraftRecord {
        try JarvisDraftRecord(
            kind: .note, key: path, baseVersion: base, isNew: isNew,
            body: JarvisNoteDraftBody(path: path, content: content, baseContent: "old")
        )
    }

    func testDraftIsWrittenAndReadBackWithItsContentVersionAndKey() throws {
        let store = JarvisDraftStore(directory: directory, account: "a")
        let record = try noteRecord("Unsaved text")
        try store.write(record)

        let read = try XCTUnwrap(store.read(.note, key: "Inbox/a.md"))
        XCTAssertEqual(read.baseVersion, "v1")
        XCTAssertEqual(read.idempotencyKey, record.idempotencyKey)
        XCTAssertEqual(read.body(JarvisNoteDraftBody.self)?.content, "Unsaved text")
        XCTAssertEqual(store.all(.note).count, 1)
        XCTAssertNil(store.read(.event, key: "Inbox/a.md"))
    }

    func testEventDraftKeepsTheSeriesScopeAndTheOccurrenceItWasMadeFor() throws {
        let store = JarvisDraftStore(directory: directory, account: "a")
        let start = Date(timeIntervalSince1970: 1_797_238_800.25)
        var occurrence = CalendarEventDraft(start: start)
        occurrence.id = "s1_20261214T090000Z"
        occurrence.isNew = false
        occurrence.version = "\"occ\""
        occurrence.title = "Daily standup"
        let body = JarvisEventDraftBody(scope: .following, occurrence: occurrence, occurrenceBase: occurrence,
                                        series: occurrence, seriesBase: nil, seriesLoaded: false,
                                        repeatRule: JarvisCalendarRecurrenceDraft())
        try store.write(body.record(idempotencyKey: "k"))

        let read = try XCTUnwrap(store.read(.event, key: "s1_20261214T090000Z"))
        let restored = try XCTUnwrap(read.body(JarvisEventDraftBody.self))
        XCTAssertEqual(restored.scope, .following)
        XCTAssertEqual(restored.occurrence, occurrence)
        XCTAssertEqual(read.baseVersion, "\"occ\"")
    }

    func testAnOlderSendDoesNotRemoveANewerDraft() throws {
        let store = JarvisDraftStore(directory: directory, account: "a")
        let sent = try noteRecord("first")
        try store.write(sent)
        try store.write(try noteRecord("first and more"))

        XCTAssertFalse(store.removeIfUnchanged(sent))
        XCTAssertEqual(store.read(.note, key: "Inbox/a.md")?.body(JarvisNoteDraftBody.self)?.content, "first and more")
    }

    func testDraftStaysUntilTheServerConfirmsThenIsRemoved() async throws {
        let store = JarvisDraftStore(directory: directory, account: "a")
        let record = try noteRecord("Edited", base: "v1")
        try store.write(record)
        let server = FakeNotesServer(note: VaultNote(path: "Inbox/a.md", content: "old", sha: "v1", url: ""))
        let sender = JarvisNoteDraftSender(transport: server, store: store)

        await server.failNextSave()
        let failed = await sender.send(record)
        XCTAssertEqual(failed, .failed)
        XCTAssertNotNil(store.read(.note, key: "Inbox/a.md"))

        let confirmed = await sender.send(record)
        XCTAssertEqual(confirmed, .confirmed)
        XCTAssertNil(store.read(.note, key: "Inbox/a.md"))
        let saved = await server.note(at: "Inbox/a.md")
        XCTAssertEqual(saved?.content, "Edited")
    }

    func testNewerServerVersionIsAConflictAndNothingIsWritten() async throws {
        let store = JarvisDraftStore(directory: directory, account: "a")
        let record = try noteRecord("My edit", base: "v1")
        try store.write(record)
        let server = FakeNotesServer(note: VaultNote(path: "Inbox/a.md", content: "Changed elsewhere", sha: "v2", url: ""))

        let outcome = await JarvisNoteDraftSender(transport: server, store: store).send(record)

        guard case .conflict(let latest) = outcome else { return XCTFail("Expected a conflict, got \(outcome)") }
        XCTAssertEqual(latest.sha, "v2")
        let writes = await server.saveCount
        XCTAssertEqual(writes, 0)
        XCTAssertNotNil(store.read(.note, key: "Inbox/a.md"))
    }

    func testRetryOfACreateWhoseAnswerWasLostDoesNotMakeASecondNote() async throws {
        let store = JarvisDraftStore(directory: directory, account: "a")
        let record = try JarvisDraftRecord(
            kind: .note, key: "new-1", baseVersion: nil, isNew: true,
            body: JarvisNoteDraftBody(path: "Inbox/Idea.md", folder: "Inbox", title: "Idea", content: "Body")
        )
        try store.write(record)
        let server = FakeNotesServer(note: nil)
        let sender = JarvisNoteDraftSender(transport: server, store: store)

        await server.loseNextCreateAnswer()
        let first = await sender.send(record)
        XCTAssertEqual(first, .confirmed)
        XCTAssertNil(store.read(.note, key: "new-1"))

        try store.write(record)
        let retry = await sender.send(record)
        XCTAssertEqual(retry, .confirmed)
        let notes = await server.paths
        XCTAssertEqual(notes, ["Inbox/Idea.md"])
        let creates = await server.createCount
        XCTAssertEqual(creates, 1)
    }

    func testARefusedDraftStaysHeldThroughAReopenAndIsSentOnlyOnceEditedOrRetried() async throws {
        // #2530: the server refused a note's text. The draft keeps the refused text, so a page that opens it again, a
        // restart and the background resend all leave it alone; an edit sends it once, with its photo once.
        let refusedText = "# A\n\nRefused text\n\n![[photo.jpg]]"
        let store = JarvisDraftStore(directory: directory, account: "a")
        try store.write(try noteRecord(refusedText))
        let server = FakeNotesServer(note: VaultNote(path: "Inbox/a.md", content: "old", sha: "v1", url: ""))
        await server.refuse("Refused text")
        let resender = JarvisNoteDraftResender(transport: server, store: store)

        let first = await resender.resendAll()
        let stored = try XCTUnwrap(store.read(.note, key: "Inbox/a.md"))
        let body = try XCTUnwrap(stored.body(JarvisNoteDraftBody.self))
        XCTAssertEqual(first, 0)
        XCTAssertTrue(stored.needsOwner)
        XCTAssertTrue(body.isHeld(isNew: false))
        XCTAssertEqual(body.content, refusedText)

        // A page opens the draft and stores it again unchanged: the hold and the owner mark stay.
        let reopened = JarvisNoteDraftBody(path: "Inbox/a.md", content: refusedText, baseContent: "old")
            .holding(body.refused, isNew: false)
        try store.write(try JarvisDraftRecord(kind: .note, key: "Inbox/a.md", baseVersion: "v1", isNew: false,
                                              body: reopened, needsOwner: reopened.isHeld(isNew: false)))
        let afterReopen = await resender.resendAll()
        XCTAssertEqual(afterReopen, 0)
        let refusals = await server.refusedCount
        XCTAssertEqual(refusals, 1)
        let held = try XCTUnwrap(body.refused)
        XCTAssertTrue(held.holdsBack(reopened.text(isNew: false), ownerRetry: false))
        XCTAssertFalse(held.holdsBack(reopened.text(isNew: false), ownerRetry: true))

        // The owner edits it: the hold is dropped and the edit is sent once.
        let edited = refusedText.replacingOccurrences(of: "Refused text", with: "Changed text")
        let editedBody = JarvisNoteDraftBody(path: "Inbox/a.md", content: edited, baseContent: "old")
            .holding(body.refused, isNew: false)
        XCTAssertNil(editedBody.refused)
        try store.write(try JarvisDraftRecord(kind: .note, key: "Inbox/a.md", baseVersion: "v1", isNew: false,
                                              body: editedBody, needsOwner: editedBody.isHeld(isNew: false)))
        let sent = await resender.resendAll()
        XCTAssertEqual(sent, 1)
        XCTAssertNil(store.read(.note, key: "Inbox/a.md"))
        let savedNote = await server.note(at: "Inbox/a.md")
        let saved = try XCTUnwrap(savedNote)
        XCTAssertEqual(saved.content, edited)
        XCTAssertEqual(saved.content.components(separatedBy: "![[photo.jpg]]").count, 2)
        let writes = await server.saveCount
        XCTAssertEqual(writes, 1)
    }

    func testARefusedNewNoteIsHeldWithItsTitleAndMakesOneNoteOnlyAfterAnEdit() async throws {
        // #2530: a refused new note keeps its title and text held; a draft for a gone note waits too but is not refused.
        let store = JarvisDraftStore(directory: directory, account: "a")
        let draft = JarvisNoteDraftBody(path: nil, folder: "Inbox", title: "Idea", content: "Refused text")
        try store.write(try JarvisDraftRecord(kind: .note, key: "new-1", baseVersion: nil, isNew: true, body: draft))
        let server = FakeNotesServer(note: nil)
        await server.refuse("Refused text")
        let resender = JarvisNoteDraftResender(transport: server, store: store)

        let first = await resender.resendAll()
        let second = await resender.resendAll()
        XCTAssertEqual([first, second], [0, 0])
        let body = try XCTUnwrap(store.read(.note, key: "new-1")?.body(JarvisNoteDraftBody.self))
        XCTAssertEqual(body.refused, JarvisNoteHeldText(isNew: true, title: "Idea", content: "Refused text"))
        XCTAssertTrue(body.isHeld(isNew: true))
        let retitled = JarvisNoteDraftBody(path: nil, folder: "Inbox", title: "Other", content: "Refused text")
        XCTAssertNil(retitled.holding(body.refused, isNew: true).refused)
        let refusals = await server.refusedCount
        XCTAssertEqual(refusals, 1)
        let nothing = await server.paths
        XCTAssertEqual(nothing, [])

        // A gone note's draft also waits for the owner, but it holds no refused text.
        try store.write(try noteRecord("Text of a gone note", path: "Inbox/gone.md"))
        let gone = await resender.resendAll()
        XCTAssertEqual(gone, 0)
        let goneRecord = try XCTUnwrap(store.read(.note, key: "Inbox/gone.md"))
        XCTAssertTrue(goneRecord.needsOwner)
        XCTAssertEqual(goneRecord.body(JarvisNoteDraftBody.self)?.isHeld(isNew: false), false)
        store.remove(.note, key: "Inbox/gone.md")

        var edited = body
        edited.content = "Changed text"
        edited = edited.holding(body.refused, isNew: true)
        try store.write(try JarvisDraftRecord(kind: .note, key: "new-1", baseVersion: nil, isNew: true, body: edited))
        let sent = await resender.resendAll()
        XCTAssertEqual(sent, 1)
        let creates = await server.createCount
        XCTAssertEqual(creates, 1)
        let paths = await server.paths
        XCTAssertEqual(paths.count, 1)
    }

    func testResendSkipsADraftAnOpenPageHolds() async throws {
        let store = JarvisDraftStore(directory: directory, account: "a")
        try store.write(try noteRecord("Held", path: "Inbox/held.md"))
        try store.write(try noteRecord("Free", path: "Inbox/free.md"))
        store.claim(.note, key: "Inbox/held.md")
        let server = FakeNotesServer(notes: [
            VaultNote(path: "Inbox/held.md", content: "old", sha: "v1", url: ""),
            VaultNote(path: "Inbox/free.md", content: "old", sha: "v1", url: ""),
        ])

        let sent = await JarvisNoteDraftResender(transport: server, store: store).resendAll()

        XCTAssertEqual(sent, 1)
        XCTAssertNotNil(store.read(.note, key: "Inbox/held.md"))
        XCTAssertNil(store.read(.note, key: "Inbox/free.md"))
    }

    func testAnotherAccountNeverSeesOrSendsADraft() async throws {
        let store = JarvisDraftStore(directory: directory, account: "a")
        try store.write(try noteRecord("Mine"))
        let server = FakeNotesServer(note: VaultNote(path: "Inbox/a.md", content: "old", sha: "v1", url: ""))

        store.bind(account: "b")
        XCTAssertTrue(store.all(.note).isEmpty)
        XCTAssertNil(store.read(.note, key: "Inbox/a.md"))
        let sentAsB = await JarvisNoteDraftResender(transport: server, store: store).resendAll()
        XCTAssertEqual(sentAsB, 0)

        store.bind(account: nil)
        XCTAssertTrue(store.all(.note).isEmpty)
        XCTAssertThrowsError(try store.write(try noteRecord("Nowhere")))
        let sentUnbound = await JarvisNoteDraftResender(transport: server, store: store).resendAll()
        XCTAssertEqual(sentUnbound, 0)
        let writes = await server.saveCount
        XCTAssertEqual(writes, 0)

        store.bind(account: "a")
        XCTAssertEqual(store.read(.note, key: "Inbox/a.md")?.body(JarvisNoteDraftBody.self)?.content, "Mine")
    }

    func testADraftDiscardedWhileItIsBeingSentIsNotSent() async throws {
        let store = JarvisDraftStore(directory: directory, account: "a")
        let record = try noteRecord("Discard me", base: "v1")
        try store.write(record)
        let server = FakeNotesServer(note: VaultNote(path: "Inbox/a.md", content: "old", sha: "v1", url: ""))
        await server.onRead { store.remove(.note, key: "Inbox/a.md") }

        let outcome = await JarvisNoteDraftSender(transport: server, store: store).send(record)

        XCTAssertEqual(outcome, .changed)
        let writes = await server.saveCount
        XCTAssertEqual(writes, 0)
        XCTAssertNil(store.read(.note, key: "Inbox/a.md"))
    }
}

private actor FakeNotesServer: JarvisNoteDraftTransport {
    private var notes: [String: VaultNote]
    private var failSave = false
    private var loseCreate = false
    private var readHook: (@Sendable () -> Void)?
    private var refused: Set<String> = []
    private(set) var refusedCount = 0
    private(set) var saveCount = 0
    private(set) var createCount = 0

    init(note: VaultNote?) {
        notes = note.map { [$0.path: $0] } ?? [:]
    }

    init(notes list: [VaultNote]) {
        notes = Dictionary(uniqueKeysWithValues: list.map { ($0.path, $0) })
    }

    var paths: [String] { notes.keys.sorted() }

    func failNextSave() { failSave = true }
    func refuse(_ content: String) { refused.insert(content) }
    func onRead(_ hook: @escaping @Sendable () -> Void) { readHook = hook }
    func loseNextCreateAnswer() { loseCreate = true }
    func note(at path: String) -> VaultNote? { notes[path] }

    func readNote(path: String) async throws -> VaultNote {
        readHook?()
        guard let note = notes[path] else { throw JarvisNotesClientError.noteNotFound }
        return note
    }

    func createDraftNote(path: String, content: String) async throws {
        if refused.contains(where: content.contains) {
            refusedCount += 1
            throw JarvisNotesClientError.writeRefused
        }
        if notes[path] != nil { throw JarvisNotesClientError.destinationExists }
        createCount += 1
        notes[path] = VaultNote(path: path, content: content, sha: "c\(createCount)", url: "")
        if loseCreate {
            loseCreate = false
            throw JarvisNotesClientError.writeOutcomeUnknown
        }
    }

    func saveDraftNote(path: String, content: String, sha: String) async throws {
        if failSave {
            failSave = false
            throw JarvisClientError.networkFailure
        }
        if refused.contains(where: content.contains) {
            refusedCount += 1
            throw JarvisNotesClientError.writeRefused
        }
        guard let current = notes[path] else { throw JarvisNotesClientError.noteNotFound }
        guard current.sha == sha else {
            throw JarvisNotesClientError.noteConflict(currentSha: current.sha, content: current.content)
        }
        saveCount += 1
        notes[path] = VaultNote(path: path, content: content, sha: "s\(saveCount)", url: "")
    }
}
