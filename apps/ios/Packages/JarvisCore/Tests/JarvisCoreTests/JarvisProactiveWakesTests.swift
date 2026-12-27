import Foundation
import XCTest
@testable import JarvisCore

final class JarvisProactiveWakesTests: XCTestCase {
    func testSuggestionKeepsWorkAndCopenhagenDeadlineAfterStateChange() throws {
        let body = #"{"id":"a","title":"Review","body":"","urgency":"normal","state":"new","createdAt":"2026-07-01T10:00:00Z","suggestionScope":"work","dueAt":"2026-07-01T22:15:00Z"}"#
        let item = try JSONDecoder().decode(JarvisProactiveItem.self, from: Data(body.utf8))
        let draft = JarvisProactiveLogic.taskDraft(for: item.with(state: .seen))
        XCTAssertEqual(draft.scope, .work)
        XCTAssertEqual(draft.due, "2026-07-02")
        XCTAssertEqual(draft.time, "00:15")
        let other = JarvisProactiveItem(id: "b", title: "Call", body: "", createdAt: item.createdAt)
        let undated = JarvisProactiveLogic.taskDraft(for: other)
        XCTAssertEqual(undated.scope, .personal)
        XCTAssertNil(undated.due)
        XCTAssertNil(undated.time)
    }

    func testWakesDecodeWithUnknownCodesAsNeutralLinesAndABadRowLeftOut() throws {
        let body = #"{"wakes":["#
            + #"{"id":"w2","at":"2026-12-13T08:05:00.000Z","trigger":"calendar_change","eventCount":3,"outcomes":["#
            + #"{"code":"running","line":"Still working","count":1},"#
            + #"{"code":"quiet","line":"Nothing worth telling you","count":2,"reason":"duplicate"},"#
            + #"{"code":"teleported","line":"Moved a meeting to the moon","count":1},"#
            + #"{"code":"calendar","line":"","count":1}],"messages":[{"id":"m1","text":"Your 9:00 moved."}]},"#
            + #"{"id":"bad"},"#
            + #"{"id":"w1","at":"2026-12-13T07:00:00Z","trigger":"morning","eventCount":0,"outcomes":[],"messages":[]}"#
            + #"]}"#
        let envelope = try JSONDecoder().decode(WakesEnvelope.self, from: Data(body.utf8))
        let wakes = envelope.wakes.elements
        XCTAssertEqual(wakes.map(\.id), ["w2", "w1"])

        let wake = wakes[0]
        XCTAssertTrue(wake.isRunning)
        XCTAssertEqual(wake.triggerTitle, "Calendar change")
        XCTAssertEqual(wake.outcomes.map(\.kind), [.running, .quiet, .other, .done])
        XCTAssertEqual(wake.outcomes.map { JarvisProactiveWake.text(for: $0) },
                       ["Still working", "Nothing worth telling you ×2", "Moved a meeting to the moon", "calendar"])
        XCTAssertEqual(wake.outcomes[1].reason, "duplicate")
        XCTAssertEqual(wake.messages.first?.text, "Your 9:00 moved.")
        XCTAssertNotNil(wake.date)

        XCTAssertFalse(wakes[1].isRunning)
        XCTAssertEqual(wakes[1].triggerTitle, "Morning")
    }

    func testAQuietWakeSaysWhyOnlyWhenNothingElseDoesAndNothingWasDelivered() throws {
        let quiet = #"[{"code":"quiet","line":"Nothing worth telling you","count":1}]"#
        func wake(_ outcomes: String, _ extra: String) throws -> JarvisProactiveWake {
            let json = """
            {"id":"w","at":"2026-12-13T08:00:00Z","trigger":"morning","eventCount":1,"outcomes":\(outcomes)\(extra)}
            """
            return try JSONDecoder().decode(JarvisProactiveWake.self, from: Data(json.utf8))
        }
        XCTAssertEqual(try wake(quiet, #","quietReason":"budget""#).quietReasonText, "Held back by the budget")
        XCTAssertEqual(try wake("[]", #","quietReason":"no_new_evidence""#).quietReasonText, "No new evidence")
        XCTAssertNil(try wake(quiet, #","quietReason":"budget","deliveryConfirmed":true"#).quietReasonText)
        XCTAssertNil(try wake(quiet, #","quietReason":"intentional_silence""#).quietReasonText)
        XCTAssertNil(try wake(quiet, #","quietReason":"a_code_from_the_future""#).quietReasonText)
        XCTAssertNil(try wake(quiet, "").quietReasonText)
        XCTAssertNil(
            try wake(#"[{"code":"quiet","line":"x","count":1,"reason":"duplicate"}]"#, #","quietReason":"budget""#).quietReasonText,
            "an outcome line that already gives a reason is not repeated"
        )
        XCTAssertNil(try wake(#"[{"code":"acted","line":"x","count":1}]"#, #","quietReason":"budget""#).quietReasonText)
    }

    @MainActor
    func testInboxClosedListIsReadOnlyScopedAndDroppedWhenTheScopeChanges() async throws {
        let open = JarvisInboxItem(id: "11111111", path: "Inbox/Open.md", title: "Open", excerpt: "", closed: false)
        let closed = JarvisInboxItem(
            id: "22222222", path: "Inbox/Closed/Done.md", title: "Done", excerpt: "", closed: true, lastFeedback: .up
        )
        let older = JarvisInboxItem(
            id: "55555555", path: "Inbox/Closed/Older.md", title: "Older", excerpt: "", closed: true, createdAt: "2026-12-01T09:00:00Z"
        )
        let newer = JarvisInboxItem(
            id: "66666666", path: "Inbox/Closed/Newer.md", title: "Newer", excerpt: "", closed: true, createdAt: "2026-12-10T09:00:00Z"
        )
        let gate = AsyncGate()
        await gate.hold()
        let model = JarvisProactiveInboxModel(
            undoDuration: .milliseconds(10),
            loadItems: { _ in [open] },
            loadClosedItems: { scope in
                if scope == nil { return [open, older, closed, newer] }
                await gate.enter()
                return [closed]
            },
            loadDetail: { _ in throw JarvisClientError.networkFailure },
            closeItem: { _, _ in throw JarvisClientError.networkFailure },
            sendFeedback: { _, _, _ in throw JarvisClientError.networkFailure },
            sleep: { _ in }
        )
        await model.loadClosedItems()
        XCTAssertEqual(
            model.closedItems.map(\.id), ["66666666", "55555555", "22222222"],
            "only closed rows, newest first, undated last"
        )
        XCTAssertTrue(model.closedLoaded)

        model.scope = .work
        XCTAssertTrue(model.closedItems.isEmpty)
        XCTAssertFalse(model.closedLoaded)
        let slow = Task { @MainActor in await model.loadClosedItems() }
        await gate.waitForEntry(1)
        model.scope = .personal
        await gate.release()
        await slow.value
        XCTAssertFalse(model.closedLoaded, "a read for the old scope must not fill the new scope's list")
        XCTAssertTrue(model.closedItems.isEmpty)
    }

    @MainActor
    func testInboxSearchFiltersLoadedNotesAndFlagsAFullPage() async throws {
        let bills = JarvisInboxItem(id: "77777777", path: "Inbox/Bills.md", title: "Electric Bill", excerpt: "Due Friday")
        let trip = JarvisInboxItem(id: "88888888", path: "Inbox/Trips/Oslo.md", title: "Weekend", excerpt: "Train tickets")
        let model = JarvisProactiveInboxModel(
            undoDuration: .milliseconds(10),
            loadItems: { _ in [bills, trip] },
            loadClosedItems: { _ in [] },
            loadDetail: { _ in throw JarvisClientError.networkFailure },
            closeItem: { _, _ in throw JarvisClientError.networkFailure },
            sendFeedback: { _, _, _ in throw JarvisClientError.networkFailure },
            sleep: { _ in }
        )
        await model.loadItems()
        XCTAssertFalse(model.isSearching)
        XCTAssertEqual(model.searchedOpenItems.count, 2)
        model.searchText = "  ELECTRIC "
        XCTAssertEqual(model.searchedOpenItems.map(\.id), ["77777777"], "title, case-insensitive and trimmed")
        model.searchText = "tickets"
        XCTAssertEqual(model.searchedOpenItems.map(\.id), ["88888888"], "excerpt")
        model.searchText = "oslo"
        XCTAssertEqual(model.searchedOpenItems.map(\.id), ["88888888"], "path")
        model.searchText = "nothing"
        XCTAssertTrue(model.searchedOpenItems.isEmpty)
        XCTAssertFalse(model.openListMayBeTruncated)
    }

    @MainActor
    func testInboxCombinedReadCutShortIsSaidEvenWithNoClosedNote() async throws {
        let open = JarvisInboxItem(id: "99999999", path: "Inbox/Open.md", title: "Open", excerpt: "")
        let model = JarvisProactiveInboxModel(
            undoDuration: .milliseconds(10),
            loadItems: { _ in [open] },
            loadItemsPage: { _ in JarvisInboxPage(items: [open], truncated: false) },
            loadClosedPage: { _ in JarvisInboxPage(items: [open], truncated: true) },
            loadDetail: { _ in throw JarvisClientError.networkFailure },
            closeItem: { _, _ in throw JarvisClientError.networkFailure },
            sendFeedback: { _, _, _ in throw JarvisClientError.networkFailure },
            sleep: { _ in }
        )
        await model.loadItems()
        await model.loadClosedItems()
        XCTAssertTrue(model.closedItems.isEmpty, "the open notes filled the page, so no closed note is loaded")
        XCTAssertTrue(model.showsTruncationNote(closed: true), "the server's flag is said without a search")
        XCTAssertFalse(model.showsTruncationNote(closed: false))
        model.scope = .work
        XCTAssertFalse(model.showsTruncationNote(closed: true), "a new scope forgets the old flag")
    }

    @MainActor
    func testInboxNotesThatShareAnIDAreNeverRatedOrClosed() async throws {
        let sha = String(repeating: "a", count: 40)
        let first = JarvisInboxItem(id: "33333333", path: "Inbox/One.md", title: "One", excerpt: "")
        let twin = JarvisInboxItem(id: "33333333", path: "Inbox/Two.md", title: "Two", excerpt: "")
        let single = JarvisInboxItem(id: "44444444", path: "Inbox/Solo.md", title: "Solo", excerpt: "")
        let writes = InboxWriteCounter()
        let model = JarvisProactiveInboxModel(
            undoDuration: .milliseconds(10),
            loadItems: { _ in [first, twin, single] },
            loadDetail: { id in
                JarvisInboxItemDetail(summary: id == single.id ? single : first, sha: sha, content: "Body")
            },
            closeItem: { _, _ in
                await writes.record()
                throw JarvisClientError.networkFailure
            },
            sendFeedback: { _, _, _ in
                await writes.record()
                throw JarvisClientError.networkFailure
            },
            sleep: { _ in }
        )
        await model.loadItems()
        XCTAssertTrue(model.isAmbiguous(first.id))
        XCTAssertFalse(model.isAmbiguous(single.id))
        model.openDetail(for: first)
        model.openDetail(for: single)
        await model.settle()
        XCTAssertFalse(model.canClose(first))
        let rated = await model.sendFeedback(.up, for: first)
        XCTAssertFalse(rated)
        XCTAssertTrue(model.canClose(single), "a note with its own ID is unaffected")
        let count = await writes.count
        XCTAssertEqual(count, 0, "nothing was sent for the shared ID")
    }

    func testOpeningProactiveSettingsProducesNoAutomaticSaveWhenOffOrPaused() {
        let sources = JarvisProactiveSourceID.allCases.map {
            JarvisProactiveToggle(id: $0, enabled: $0 != .x && $0 != .location)
        }
        let config = JarvisProactiveConfig(
            paused: true,
            monthlyBudgetDkk: 50,
            backgroundTurnsPerDay: 12,
            sources: sources,
            newsFeeds: [],
            brainInstructions: nil
        )
        var editor = JarvisProactiveSettingsEditor(settings: config)
        XCTAssertFalse(editor.isDirty)
        XCTAssertFalse(editor.canConfirm)
        XCTAssertNil(editor.beginSave(), "Opening Proactive Settings must never produce an automatic PATCH")
        XCTAssertEqual(editor.state, .idle)

        // Reloading with newer server revision still emits no save when untouched.
        let reloaded = JarvisProactiveConfig(
            paused: true,
            monthlyBudgetDkk: 50,
            backgroundTurnsPerDay: 12,
            sources: sources,
            revision: String(repeating: "b", count: 64)
        )
        editor.rebase(onto: reloaded)
        XCTAssertFalse(editor.isDirty)
        XCTAssertNil(editor.beginSave())
    }

    func testRankedNewsFeedPrioritiesSaveAsNewsFeedItemsAndSurviveRebase() throws {
        let rev1 = String(repeating: "1", count: 64)
        let rev2 = String(repeating: "2", count: 64)
        let a = "https://a.example.com/feed"
        let b = "https://b.example.com/feed"
        func ranked(_ revision: String, _ items: [JarvisNewsFeedItem]) -> JarvisProactiveConfig {
            JarvisProactiveConfig(
                paused: false, monthlyBudgetDkk: 50, backgroundTurnsPerDay: 12,
                sources: [], newsFeeds: items.map(\.url), newsFeedItems: items,
                brainInstructions: nil, revision: revision
            )
        }
        var editor = JarvisProactiveSettingsEditor(settings: ranked(rev1, [.init(url: a, priority: .normal), .init(url: b, priority: .high)]))
        XCTAssertTrue(editor.draft.ranksFeeds)
        XCTAssertEqual(editor.draft.feedPriority(for: b), .high)
        XCTAssertFalse(editor.isDirty)

        editor.draft.setFeedPriority(.critical, for: a)
        XCTAssertTrue(editor.isDirty)
        let patch = try XCTUnwrap(editor.beginSave())
        XCTAssertNil(patch.newsFeeds, "the server rejects newsFeeds together with newsFeedItems")
        XCTAssertEqual(patch.newsFeedItems, [.init(url: a, priority: .critical), .init(url: b, priority: .high)])

        editor.draft.setFeedPriority(.normal, for: b)
        editor.saveSucceeded(ranked(rev2, [.init(url: a, priority: .critical), .init(url: b, priority: .high)]))
        XCTAssertEqual(editor.draft.feedPriority(for: a), .critical)
        XCTAssertEqual(editor.draft.feedPriority(for: b), .normal, "an edit made while saving is kept")

        editor.draft.removeFeed(at: 1)
        XCTAssertEqual(editor.draft.feedPriorities[b], nil)
        XCTAssertEqual(editor.draft.feeds, [a])
    }

    func testNewsFeedPrioritiesAreIgnoredWhenTheServerListDoesNotMatch() throws {
        let json = #"{"paused":false,"monthlyBudgetDkk":50,"backgroundTurnsPerDay":10,"sources":[],"categories":[],"suggestionScope":"personal","newsFeeds":["https://a.example.com/feed"],"newsFeedItems":[{"url":"https://other.example.com/feed","priority":"high"}],"preferences":[],"revision":"\#(String(repeating: "1", count: 64))"}"#
        let config = try JSONDecoder().decode(JarvisProactiveConfig.self, from: Data(json.utf8))
        XCTAssertNil(config.newsFeedItems)
        var draft = JarvisProactiveSettingsDraft(config)
        XCTAssertFalse(draft.ranksFeeds)
        draft.setFeedPriority(.high, for: "https://a.example.com/feed")
        XCTAssertEqual(draft.feedPriority(for: "https://a.example.com/feed"), .normal)
        draft.addFeed("https://c.example.com/feed")
        let patch = draft.patch(from: config)
        XCTAssertEqual(patch?.newsFeeds, ["https://a.example.com/feed", "https://c.example.com/feed"])
        XCTAssertNil(patch?.newsFeedItems)
    }

    func testFeedSpellingsOfOneAddressShareAPriorityAndRepeatsCollapseInTheRankedPatch() throws {
        let plain = "https://a.example.com/feed"
        let spelled = "HTTPS://A.Example.com/feed#top"
        let root = "https://b.example.com"
        let rootSlash = "https://b.example.com/"
        func ranked(_ feeds: [JarvisNewsFeedItem]) -> JarvisProactiveConfig {
            JarvisProactiveConfig(
                paused: false, monthlyBudgetDkk: 50, backgroundTurnsPerDay: 12,
                sources: [], newsFeeds: feeds.map(\.url), newsFeedItems: feeds,
                brainInstructions: nil, revision: String(repeating: "1", count: 64)
            )
        }
        XCTAssertEqual(JarvisProactiveSettingsDraft.feedKey(spelled), JarvisProactiveSettingsDraft.feedKey(plain))
        XCTAssertEqual(JarvisProactiveSettingsDraft.feedKey(root), JarvisProactiveSettingsDraft.feedKey(rootSlash))

        let server = ranked([.init(url: plain, priority: .high), .init(url: root, priority: .critical)])
        var draft = JarvisProactiveSettingsDraft(server)
        XCTAssertEqual(draft.feedPriority(for: spelled), .high, "another spelling reads the same priority")
        XCTAssertEqual(draft.feedPriority(for: rootSlash), .critical)
        XCTAssertEqual(draft.patch(from: server)?.isEmpty, true, "nothing was edited")

        draft.addFeed(spelled)
        draft.setFeedPriority(.critical, for: spelled)
        let patch = try XCTUnwrap(draft.patch(from: server))
        XCTAssertEqual(
            patch.newsFeedItems?.map(\.url), [plain, root],
            "the repeat is left out, the first spelling is kept, and the others keep their rank"
        )
        XCTAssertEqual(patch.newsFeedItems?.map(\.priority), [.critical, .critical])

        draft.removeFeed(at: 2)
        XCTAssertEqual(draft.feedPriority(for: plain), .critical, "the address is still listed, so its priority stays")
        draft.removeFeed(at: 0)
        XCTAssertEqual(draft.feedPriority(for: plain), .normal, "the last spelling went, so the priority went with it")
    }

    func testAServerListThatRepeatsAnAddressIsNotReadAsAnEdit() throws {
        let a = "https://a.example.com/feed"
        let server = JarvisProactiveConfig(
            paused: false, monthlyBudgetDkk: 50, backgroundTurnsPerDay: 12,
            sources: [], newsFeeds: [a, a], newsFeedItems: [.init(url: a, priority: .high), .init(url: a, priority: .high)],
            brainInstructions: nil, revision: String(repeating: "1", count: 64)
        )
        let draft = JarvisProactiveSettingsDraft(server)
        XCTAssertEqual(draft.patch(from: server)?.isEmpty, true)
    }

    @MainActor
    func testRateLimitedManualCheckIsReportedAsLimitNotAsFailure() async {
        let model = JarvisProactiveSettingsModel(checkNow: { throw JarvisClientError.rateLimited(retryAfter: nil) })
        model.checkNow()
        for _ in 0..<200 where model.checking { await Task.yield() }
        XCTAssertFalse(model.checking)
        XCTAssertTrue(model.checkLimited)
        XCTAssertFalse(model.checkFailed)
    }

    @MainActor
    func testManualCheckHoldsOnlyForAWaitTheServerNamedAndNeverReplays() async {
        final class Box: @unchecked Sendable {
            private let lock = NSLock()
            private var calls = 0
            private var time = Date(timeIntervalSince1970: 1_000)
            var count: Int { lock.lock(); defer { lock.unlock() }; return calls }
            var now: Date { lock.lock(); defer { lock.unlock() }; return time }
            func call() { lock.lock(); calls += 1; lock.unlock() }
            func advance(_ seconds: TimeInterval) { lock.lock(); time = time.addingTimeInterval(seconds); lock.unlock() }
        }
        func settle(_ model: JarvisProactiveSettingsModel) async {
            for _ in 0..<200 where model.checking { await Task.yield() }
        }

        // A 429 without Retry-After: no wait is invented, the owner may tap again at once.
        let plain = Box()
        let open = JarvisProactiveSettingsModel(checkNow: { plain.call(); throw JarvisClientError.rateLimited(retryAfter: nil) })
        open.checkNow()
        await settle(open)
        open.checkNow()
        await settle(open)
        XCTAssertEqual(plain.count, 2)
        XCTAssertTrue(open.checkLimited)

        // A 429 that names a wait: nothing is sent until it has passed.
        let named = Box()
        let held = JarvisProactiveSettingsModel(checkNow: { named.call(); throw JarvisClientError.rateLimited(retryAfter: .seconds(90)) })
        held.clock = { named.now }
        held.checkNow()
        await settle(held)
        held.checkNow()
        await settle(held)
        XCTAssertEqual(named.count, 1, "the second tap inside the named wait sends nothing")
        XCTAssertTrue(held.checkLimited)
        named.advance(91)
        held.checkNow()
        await settle(held)
        XCTAssertEqual(named.count, 2)
    }

    func testEditorSaveSucceededRebasesOnlyEditsAfterSentSnapshot() throws {
        let rev1 = String(repeating: "1", count: 64)
        let rev2 = String(repeating: "2", count: 64)
        let initial = makeConfig(revision: rev1, enabledSources: [])
        var editor = JarvisProactiveSettingsEditor(settings: initial)

        // Toggle A (x = true) and start save #1.
        setSource(&editor.draft, .x, enabled: true)
        let firstPatch = try XCTUnwrap(editor.beginSave())
        XCTAssertEqual(firstPatch.expectedRevision, rev1)
        XCTAssertEqual(firstPatch.sources?.first { $0.id == .x }?.enabled, true)

        // While save #1 is in flight, flip A back to false and turn B (news) on.
        setSource(&editor.draft, .x, enabled: false)
        setSource(&editor.draft, .news, enabled: true)

        // Server responds to save #1 with A = true, B = false at rev2.
        let afterFirst = makeConfig(revision: rev2, enabledSources: [.x])
        editor.saveSucceeded(afterFirst)

        XCTAssertEqual(editor.saved.revision, rev2)
        XCTAssertEqual(editor.state, .idle)
        XCTAssertTrue(editor.isDirty)
        XCTAssertEqual(editor.draft.sources.first { $0.id == .x }?.enabled, false)
        XCTAssertEqual(editor.draft.sources.first { $0.id == .news }?.enabled, true)

        let secondPatch = try XCTUnwrap(editor.beginSave())
        XCTAssertEqual(secondPatch.expectedRevision, rev2)
        XCTAssertEqual(secondPatch.sources?.first { $0.id == .x }?.enabled, false)
        XCTAssertEqual(secondPatch.sources?.first { $0.id == .news }?.enabled, true)
    }

    @MainActor
    func testLateEditDuringInFlightSaveSurvivesFlushAndDrainsWithNewRevision() async throws {
        let rev1 = String(repeating: "a", count: 64)
        let server = FakeProactiveSettingsServer(config: makeConfig(revision: rev1, enabledSources: []))
        let model = JarvisProactiveSettingsModel(
            debounceDuration: .zero,
            loadSettings: { try await server.load() },
            saveSettings: { try await server.save($0) },
            sleep: { _ in }
        )

        await model.load()
        XCTAssertEqual(model.editor?.saved.revision, rev1)
        let initialCount = await server.patches.count
        XCTAssertEqual(initialCount, 0)

        await server.hold()
        // Toggle A (x) and start save #1.
        model.edit { setProactiveSource(&$0, .x, enabled: true) }
        model.flush()
        await server.waitForSave(1)

        // While save #1 is in flight, toggle B (news) and leave Proactive (flush).
        model.edit { setProactiveSource(&$0, .news, enabled: true) }
        model.flush()

        // Immediately reopening Proactive > Settings must show the live local edits, not stale rev1.
        await model.load(force: false)
        XCTAssertEqual(model.draft?.sources.first { $0.id == .x }?.enabled, true)
        XCTAssertEqual(model.draft?.sources.first { $0.id == .news }?.enabled, true)
        XCTAssertTrue(model.isSaving)

        await server.release()
        await model.settle()

        let patches = await server.patches
        XCTAssertEqual(patches.count, 2)
        XCTAssertEqual(patches[0].expectedRevision, rev1)
        XCTAssertEqual(patches[0].sources?.map { "\($0.id.rawValue)=\($0.enabled)" }, ["x=true"])
        let rev2 = await server.revisionHistory[1]
        let rev3 = await server.revisionHistory[2]
        XCTAssertEqual(patches[1].expectedRevision, rev2)
        XCTAssertEqual(patches[1].sources?.map { "\($0.id.rawValue)=\($0.enabled)" }, ["news=true"])

        XCTAssertEqual(model.editor?.saved.revision, rev3)
        XCTAssertEqual(model.editor?.state, .saved)
        XCTAssertEqual(model.editor?.isDirty, false)
        XCTAssertEqual(model.draft?.sources.first { $0.id == .x }?.enabled, true)
        XCTAssertEqual(model.draft?.sources.first { $0.id == .news }?.enabled, true)
    }

    @MainActor
    func testStaleReloadStartedBeforeSaveIsDiscarded() async {
        let rev1 = String(repeating: "a", count: 64)
        let staleConfig = makeConfig(revision: rev1, enabledSources: [])
        let server = FakeProactiveSettingsServer(config: staleConfig)
        let model = JarvisProactiveSettingsModel(
            debounceDuration: .zero,
            loadSettings: { try await server.load() },
            saveSettings: { try await server.save($0) },
            sleep: { _ in }
        )

        await model.load()
        let staleTicket = model.beginRead()

        model.edit { setProactiveSource(&$0, .x, enabled: true) }
        model.flush()
        await model.settle()

        let latestRevision = model.editor?.saved.revision
        XCTAssertNotEqual(latestRevision, rev1)

        // Late read from before the save must be rejected.
        let accepted = model.receiveSettings(staleConfig, since: staleTicket)
        XCTAssertFalse(accepted)
        XCTAssertEqual(model.editor?.saved.revision, latestRevision)
        XCTAssertEqual(model.draft?.sources.first { $0.id == .x }?.enabled, true)
    }

    @MainActor
    func testRejectedSaveDoesNotRetryInfinitelyAndRecoversOnExplicitRetry() async {
        let rev1 = String(repeating: "a", count: 64)
        let server = FakeProactiveSettingsServer(config: makeConfig(revision: rev1, enabledSources: []))
        let failures = ErrorBox()
        let model = JarvisProactiveSettingsModel(
            debounceDuration: .zero,
            loadSettings: { try await server.load() },
            saveSettings: { try await server.save($0) },
            sleep: { _ in },
            onFailure: { failures.append($0) }
        )

        await model.load()
        await server.failNextSave(JarvisClientError.httpStatus(400))

        model.edit { setProactiveSource(&$0, .x, enabled: true) }
        model.flush()
        await model.settle()

        var patchCount = await server.patches.count
        XCTAssertEqual(patchCount, 1, "Rejected save must not auto-retry")
        XCTAssertEqual(model.editor?.state, .failed(.failed))
        XCTAssertEqual(model.editor?.canRetry, true)
        XCTAssertEqual(failures.errors.count, 1)

        // Leaving/switching tabs must not retry a rejected save.
        model.flush()
        await model.settle()
        patchCount = await server.patches.count
        XCTAssertEqual(patchCount, 1)

        // Explicit user retry sends once and succeeds.
        model.retry()
        await model.settle()
        patchCount = await server.patches.count
        XCTAssertEqual(patchCount, 2)
        XCTAssertEqual(model.editor?.state, .saved)
        XCTAssertEqual(model.draft?.sources.first { $0.id == .x }?.enabled, true)
    }

    @MainActor
    func testConflictRebasesOntoLatestRevisionAndRetriesOnceOnExplicitAction() async {
        let rev1 = String(repeating: "a", count: 64)
        let revOther = String(repeating: "c", count: 64)
        let server = FakeProactiveSettingsServer(config: makeConfig(revision: rev1, enabledSources: []))
        let model = JarvisProactiveSettingsModel(
            debounceDuration: .zero,
            loadSettings: { try await server.load() },
            saveSettings: { try await server.save($0) },
            sleep: { _ in }
        )

        await model.load()
        // Another device updated monthly budget to 80 at revOther.
        await server.setServerConfig(makeConfig(revision: revOther, monthlyBudgetDkk: 80, enabledSources: []))

        model.edit { setProactiveSource(&$0, .x, enabled: true) }
        model.flush()
        await model.settle()

        var patches = await server.patches
        XCTAssertEqual(patches.count, 1)
        XCTAssertEqual(model.editor?.state, .failed(.conflict))
        XCTAssertEqual(model.editor?.saved.revision, revOther)
        XCTAssertEqual(model.draft?.budget, 80)
        XCTAssertEqual(model.draft?.sources.first { $0.id == .x }?.enabled, true)

        model.retry()
        await model.settle()
        patches = await server.patches
        XCTAssertEqual(patches.count, 2)
        XCTAssertEqual(patches[1].expectedRevision, revOther)
        XCTAssertNil(patches[1].monthlyBudgetDkk)
        XCTAssertEqual(patches[1].sources?.first { $0.id == .x }?.enabled, true)
        XCTAssertEqual(model.editor?.state, .saved)
    }

    @MainActor
    func testForbiddenAndSignInErrorsLockReadOnlyAndSurfaceWithoutSwallowing() async {
        let rev1 = String(repeating: "a", count: 64)
        let server = FakeProactiveSettingsServer(config: makeConfig(revision: rev1, enabledSources: []))
        let captured = ErrorBox()
        let model = JarvisProactiveSettingsModel(
            debounceDuration: .zero,
            loadSettings: { try await server.load() },
            saveSettings: { try await server.save($0) },
            sleep: { _ in },
            onFailure: { captured.append($0) }
        )

        await model.load()
        await server.failNextSave(JarvisClientError.notOwner)
        model.edit { setProactiveSource(&$0, .x, enabled: true) }
        model.flush()
        await model.settle()

        XCTAssertTrue(model.readOnly)
        XCTAssertEqual(model.accessFailure, .forbidden)
        XCTAssertFalse(model.canEdit)
        XCTAssertEqual(captured.errors.count, 1)

        // Further edits and retries are blocked while read-only.
        model.edit { setProactiveSource(&$0, .news, enabled: true) }
        model.retry()
        await model.settle()
        let patchCount = await server.patches.count
        XCTAssertEqual(patchCount, 1)

        // Sign-in required on initial load surfaces cleanly without hiding X path.
        let signInErrors = ErrorBox()
        let signInModel = JarvisProactiveSettingsModel(
            debounceDuration: .zero,
            loadSettings: { throw JarvisClientError.signInRequired },
            saveSettings: { _ in throw JarvisClientError.signInRequired },
            sleep: { _ in },
            onFailure: { signInErrors.append($0) }
        )
        await signInModel.load()
        XCTAssertTrue(signInModel.readOnly)
        XCTAssertEqual(signInModel.accessFailure, .signInRequired)
        XCTAssertEqual(signInModel.loadState, .failed(.signInRequired))
        XCTAssertEqual(signInErrors.errors.count, 1)
    }

    @MainActor
    func testOpeningAndLeavingWithoutEditsNeverWrites() async {
        let rev1 = String(repeating: "a", count: 64)
        let server = FakeProactiveSettingsServer(config: makeConfig(revision: rev1, enabledSources: []))
        let model = JarvisProactiveSettingsModel(
            debounceDuration: .zero,
            loadSettings: { try await server.load() },
            saveSettings: { try await server.save($0) },
            sleep: { _ in }
        )

        await model.load()
        model.flush()
        await model.settle()

        let patches = await server.patches
        XCTAssertTrue(patches.isEmpty)
        XCTAssertEqual(model.editor?.state, .idle)
    }

    @MainActor
    func testLateEditAndFlushDuringPostSaveCallbackDrainsOnceWithNewRevisionAndDoesNotRetryFailure() async {
        let rev1 = String(repeating: "a", count: 64)
        let server = FakeProactiveSettingsServer(config: makeConfig(revision: rev1, enabledSources: []))
        let callbackGate = AsyncGate()
        let model = JarvisProactiveSettingsModel(
            debounceDuration: .zero,
            loadSettings: { try await server.load() },
            saveSettings: { try await server.save($0) },
            sleep: { _ in },
            onSettingsChanged: { await callbackGate.enter() }
        )

        await model.load()
        await callbackGate.hold()

        // Toggle A (x) and flush; save A completes and drain() suspends inside onSettingsChanged.
        model.edit { setProactiveSource(&$0, .x, enabled: true) }
        model.flush()
        await callbackGate.waitForEntry(1)

        // While onSettingsChanged is held, toggle B (news) and switch tabs / leave (flush).
        model.edit { setProactiveSource(&$0, .news, enabled: true) }
        model.flush()
        await model.load(force: false)
        XCTAssertEqual(model.draft?.sources.first { $0.id == .x }?.enabled, true)
        XCTAssertEqual(model.draft?.sources.first { $0.id == .news }?.enabled, true)

        await callbackGate.release()
        await model.settle()

        var patches = await server.patches
        let rev2 = await server.revisionHistory[1]
        let rev3 = await server.revisionHistory[2]
        XCTAssertEqual(patches.count, 2)
        XCTAssertEqual(patches[0].expectedRevision, rev1)
        XCTAssertEqual(patches[0].sources?.map { "\($0.id.rawValue)=\($0.enabled)" }, ["x=true"])
        XCTAssertEqual(patches[1].expectedRevision, rev2)
        XCTAssertEqual(patches[1].sources?.map { "\($0.id.rawValue)=\($0.enabled)" }, ["news=true"])
        XCTAssertEqual(model.editor?.saved.revision, rev3)
        XCTAssertEqual(model.editor?.state, .saved)
        XCTAssertEqual(model.editor?.isDirty, false)

        // Now verify a late edit during onSettingsChanged whose save fails is sent once and never auto-retried.
        await callbackGate.hold()
        model.edit { setProactiveSource(&$0, .mail, enabled: true) }
        model.flush()
        await callbackGate.waitForEntry(3)

        await server.failNextSave(JarvisClientError.httpStatus(400))
        model.edit { setProactiveSource(&$0, .calendar, enabled: true) }
        model.flush()

        await callbackGate.release()
        await model.settle()

        patches = await server.patches
        let rev4 = await server.revisionHistory[3]
        XCTAssertEqual(patches.count, 4)
        XCTAssertEqual(patches[3].expectedRevision, rev4)
        XCTAssertEqual(patches[3].sources?.map { "\($0.id.rawValue)=\($0.enabled)" }, ["calendar=true"])
        XCTAssertEqual(model.editor?.state, .failed(.failed))

        // Leaving again must not retry the rejected save.
        model.flush()
        await model.settle()
        let finalCount = await server.patches.count
        XCTAssertEqual(finalCount, 4)
    }

    @MainActor
    func testSessionResetPreventsEarlierDrainCleanupFromClearingNewSession() async {
        let rev1 = String(repeating: "a", count: 64)
        let revNew = String(repeating: "e", count: 64)
        let server = FakeProactiveSettingsServer(config: makeConfig(revision: rev1, enabledSources: []))
        let model = JarvisProactiveSettingsModel(
            debounceDuration: .zero,
            loadSettings: { try await server.load() },
            saveSettings: { try await server.save($0) },
            sleep: { _ in }
        )

        await model.load()
        await server.hold()
        model.edit { setProactiveSource(&$0, .x, enabled: true) }
        model.flush()
        await server.waitForSave(1)

        // Reset session while old drain is suspended, then start a new save in the new session.
        model.resetSession()
        await server.setServerConfig(makeConfig(revision: revNew, enabledSources: []))
        await model.load()
        model.edit { setProactiveSource(&$0, .news, enabled: true) }
        model.flush()
        await server.waitForSave(2)

        // Release only the earlier cancelled save first and let its defer unwind; it must not clear the new session's saving state.
        await server.releaseFirst()
        await Task.yield()
        await Task.yield()
        XCTAssertTrue(model.isSaving)

        // Now release the new session's save and verify it completes cleanly.
        await server.release()
        await model.settle()

        let patches = await server.patches
        XCTAssertEqual(patches.count, 2)
        XCTAssertEqual(patches[1].expectedRevision, revNew)
        XCTAssertEqual(patches[1].sources?.map { "\($0.id.rawValue)=\($0.enabled)" }, ["news=true"])
        XCTAssertEqual(model.editor?.state, .saved)
        XCTAssertEqual(model.draft?.sources.first { $0.id == .news }?.enabled, true)
    }

    @MainActor
    func testNormalizedUnchangedBudgetAndFeedsSettleWithoutSavingOrTimerLoopAndAllowLaterSave() async {
        let rev1 = String(repeating: "a", count: 64)
        let initialFeed = "https://example.com/rss"
        let server = FakeProactiveSettingsServer(
            config: makeConfig(revision: rev1, monthlyBudgetDkk: 50, enabledSources: [], newsFeeds: [initialFeed])
        )
        let sleepCounter = SleepCounter(limit: 5)
        let callbackGate = AsyncGate()
        let model = JarvisProactiveSettingsModel(
            debounceDuration: .zero,
            loadSettings: { try await server.load() },
            saveSettings: { try await server.save($0) },
            sleep: { _ in try await sleepCounter.tick() },
            onSettingsChanged: { await callbackGate.enter() }
        )

        await model.load()

        // Variant 1: budget equal to saved value with trailing whitespace or leading zero.
        model.edit { $0.budgetText = "50 " }
        await model.settle()
        XCTAssertFalse(model.isSaving)
        XCTAssertEqual(model.editor?.canConfirm, false)
        XCTAssertEqual(model.editor?.state, .idle)

        model.edit { $0.budgetText = "050" }
        model.flush()
        await model.settle()
        XCTAssertFalse(model.isSaving)
        XCTAssertEqual(model.editor?.canConfirm, false)
        XCTAssertEqual(model.editor?.state, .idle)

        // Variant 2: unchanged feeds with extra blank lines and spaces.
        model.edit { $0.feedsText = "\(initialFeed)\n\n  \n" }
        model.flush()
        await model.settle()
        XCTAssertFalse(model.isSaving)
        XCTAssertEqual(model.editor?.canConfirm, false)
        XCTAssertEqual(model.editor?.state, .idle)

        var patches = await server.patches
        var sleepCount = await sleepCounter.count
        XCTAssertTrue(patches.isEmpty)
        XCTAssertEqual(sleepCount, 0)

        // No-op raw text edit + flush during a held post-save callback must also settle cleanly without looping.
        await callbackGate.hold()
        model.edit({ setProactiveSource(&$0, .x, enabled: true) }, immediate: true)
        await callbackGate.waitForEntry(1)
        model.edit {
            $0.budgetText = " 050 "
            $0.feedsText = "\n\(initialFeed)\n\n"
        }
        model.flush()
        await callbackGate.release()
        await model.settle()

        patches = await server.patches
        sleepCount = await sleepCounter.count
        XCTAssertEqual(patches.count, 1)
        XCTAssertFalse(model.isSaving)
        XCTAssertEqual(model.editor?.isFailed, false)
        XCTAssertEqual(sleepCount, 0)

        // Invalid input must remain invalid and unconfirmed (not masked).
        model.edit { $0.budgetText = "101" }
        XCTAssertEqual(model.draft?.isValid, false)
        XCTAssertEqual(model.draft?.issues.contains(.budgetOutOfRange), true)
        XCTAssertEqual(model.editor?.canConfirm, false)
        model.flush()
        await model.settle()
        let countAfterInvalid = await server.patches.count
        XCTAssertEqual(countAfterInvalid, 1)

        // A later real change saves normally.
        let addedFeed = "https://example.org/feed"
        model.edit {
            $0.budgetText = "75"
            $0.feedsText = "\(initialFeed)\n\(addedFeed)"
        }
        model.flush()
        await model.settle()

        patches = await server.patches
        XCTAssertEqual(patches.count, 2)
        XCTAssertEqual(patches[1].monthlyBudgetDkk, 75)
        XCTAssertEqual(patches[1].newsFeeds, [initialFeed, addedFeed])
        XCTAssertEqual(model.editor?.state, .saved)
        XCTAssertFalse(model.isSaving)
    }

    @MainActor
    func testConsumedFlushDoesNotSaveTypingAfterTextRefocusBeforeBlur() async {
        let rev1 = String(repeating: "a", count: 64)
        let server = FakeProactiveSettingsServer(config: makeConfig(revision: rev1, enabledSources: []))
        let model = JarvisProactiveSettingsModel(
            debounceDuration: .zero,
            loadSettings: { try await server.load() },
            saveSettings: { try await server.save($0) },
            sleep: { _ in }
        )

        await model.load()
        await server.hold()

        model.edit { setProactiveSource(&$0, .x, enabled: true) }
        model.flush()
        await server.waitForSave(1)

        // Queue a second edit with flushRequested = true, then let save 1 finish so save 2 consumes the flush.
        model.edit { setProactiveSource(&$0, .news, enabled: true) }
        model.flush()
        await server.releaseFirst()
        await server.waitForSave(2)

        // While save 2 (which consumed the flush) is in flight, refocus the text field and start typing.
        model.setTextFocused(true)
        model.edit { $0.brainInstructions = "Half" }

        await server.release()
        await model.settle()

        var patches = await server.patches
        XCTAssertEqual(patches.count, 2)
        XCTAssertEqual(model.draft?.brainInstructions, "Half")
        XCTAssertFalse(model.isSaving)

        // Finishing the edit and blurring flushes once against the new revision.
        model.edit { $0.brainInstructions = "Halfway done" }
        model.setTextFocused(false)
        await model.settle()

        patches = await server.patches
        let rev3 = await server.revisionHistory[2]
        XCTAssertEqual(patches.count, 3)
        XCTAssertEqual(patches[2].expectedRevision, rev3)
        XCTAssertEqual(patches[2].brainInstructions, "Halfway done")
        XCTAssertEqual(model.editor?.state, .saved)
    }

    @MainActor
    func testStagedBudgetNeverAutoSavesOnPauseInvalidClearBlurOrStaleRevision() async throws {
        let rev1 = String(repeating: "1", count: 64)
        let server = FakeProactiveSettingsServer(
            config: makeConfig(revision: rev1, monthlyBudgetDkk: 50, monthlyBudgetMaxDkk: 1000, enabledSources: [.mail])
        )
        let model = JarvisProactiveSettingsModel(
            debounceDuration: .milliseconds(10),
            loadSettings: { try await server.load() },
            saveSettings: { try await server.save($0) },
            sleep: { _ in }
        )

        await model.load(force: true)
        XCTAssertEqual(model.monthlyBudgetMaxDkk, 1000)
        XCTAssertEqual(model.displayedBudgetText, "50")

        // Prefix typing, out-of-range, empty, non-numeric, and blur/flush never auto-write.
        for candidate in ["2", "25", "1500", "", "25a", "250"] {
            model.stageBudgetText(candidate)
            await model.settle()
        }
        model.setTextFocused(false)
        model.flush()
        await model.settle()
        var patches = await server.patches
        XCTAssertEqual(patches.count, 0)
        XCTAssertEqual(model.displayedBudgetText, "250")
        XCTAssertTrue(model.canCommitStagedBudget)

        // If the server revision advances elsewhere, staged budget becomes stale and commit is blocked.
        let rev2 = String(repeating: "2", count: 64)
        await server.setServerConfig(
            makeConfig(revision: rev2, monthlyBudgetDkk: 80, monthlyBudgetMaxDkk: 1000, enabledSources: [.mail])
        )
        await model.load(force: true)
        XCTAssertTrue(model.isBudgetStale)
        XCTAssertFalse(model.canCommitStagedBudget)
        XCTAssertEqual(model.commitStagedBudget(), .staleRevision)
        await model.settle()
        patches = await server.patches
        XCTAssertEqual(patches.count, 0)

        // Discarding resets to the latest server value; explicit commit then writes exact integer once.
        model.discardStagedBudget()
        XCTAssertFalse(model.isBudgetStale)
        XCTAssertEqual(model.displayedBudgetText, "80")

        model.stageBudgetText("275")
        XCTAssertEqual(model.commitStagedBudget(), .submitted(275))
        await model.settle()
        patches = await server.patches
        XCTAssertEqual(patches.count, 1)
        XCTAssertEqual(patches[0].monthlyBudgetDkk, 275)
        XCTAssertEqual(patches[0].expectedRevision, rev2)
        XCTAssertNil(model.stagedBudgetText)
        XCTAssertEqual(model.editor?.saved.monthlyBudgetDkk, 275)
    }

    @MainActor
    func testASavedBudgetIsNotReportedAsChangedElsewhereWhenTheFieldWritesItBack() async throws {
        let server = FakeProactiveSettingsServer(config: makeConfig(
            revision: String(repeating: "1", count: 64), monthlyBudgetDkk: 150, monthlyBudgetMaxDkk: 1000,
            enabledSources: [.mail]))
        let model = JarvisProactiveSettingsModel(
            loadSettings: { try await server.load() }, saveSettings: { try await server.save($0) }, sleep: { _ in })
        await model.load(force: true)
        await server.hold()

        model.stageBudgetText("170")
        XCTAssertEqual(model.commitStagedBudget(), .submitted(170))
        // The text field writes its text back as Save takes its focus, and may do so again after the reply.
        model.stageBudgetText("170")
        await server.waitForSave(1)
        await server.release()
        await model.settle()
        XCTAssertFalse(model.isBudgetStale)
        model.stageBudgetText("170")

        XCTAssertFalse(model.isBudgetStale)
        XCTAssertNil(model.stagedBudgetText)
        XCTAssertEqual(model.displayedBudgetText, "170")
        let patches = await server.patches
        XCTAssertEqual(patches.count, 1)
    }

    @MainActor
    func testABudgetTypedDuringASaveStaysEditableAndOnlyADifferentLimitElsewhereStalesIt() async throws {
        let server = FakeProactiveSettingsServer(config: makeConfig(
            revision: String(repeating: "1", count: 64), monthlyBudgetDkk: 150, monthlyBudgetMaxDkk: 1000,
            enabledSources: [.mail]))
        let model = JarvisProactiveSettingsModel(
            loadSettings: { try await server.load() }, saveSettings: { try await server.save($0) }, sleep: { _ in })
        await model.load(force: true)
        await server.hold()

        model.stageBudgetText("170")
        XCTAssertEqual(model.commitStagedBudget(), .submitted(170))
        model.stageBudgetText("180")
        await server.waitForSave(1)
        await server.release()
        await model.settle()
        XCTAssertFalse(model.isBudgetStale, "our own save is not a change elsewhere")
        XCTAssertEqual(model.displayedBudgetText, "180")
        XCTAssertTrue(model.canCommitStagedBudget)

        await server.setServerConfig(makeConfig(
            revision: String(repeating: "3", count: 64), monthlyBudgetDkk: 200, monthlyBudgetMaxDkk: 1000,
            enabledSources: [.mail]))
        await model.load(force: true)
        XCTAssertTrue(model.isBudgetStale)
        XCTAssertEqual(model.commitStagedBudget(), .staleRevision)
        XCTAssertEqual(model.displayedBudgetText, "180")

        await server.setServerConfig(makeConfig(
            revision: String(repeating: "4", count: 64), monthlyBudgetDkk: 180, monthlyBudgetMaxDkk: 1000,
            enabledSources: [.mail]))
        await model.load(force: true)
        XCTAssertFalse(model.isBudgetStale)
        XCTAssertNil(model.stagedBudgetText)
        XCTAssertEqual(model.displayedBudgetText, "180")
        let patches = await server.patches
        XCTAssertEqual(patches.count, 1)
    }

    @MainActor
    func testBudgetBoundsHonorLegacyDefault100Advertised1000AndZeroMax() async throws {
        XCTAssertEqual(JarvisProactiveSettingsDraft.parseWholeBudget("73", max: 100), 73)
        XCTAssertNil(JarvisProactiveSettingsDraft.parseWholeBudget("101", max: 100))
        XCTAssertNil(JarvisProactiveSettingsDraft.parseWholeBudget("50.5", max: 100))
        XCTAssertEqual(JarvisProactiveSettingsDraft.parseWholeBudget("0", max: 0), 0)
        XCTAssertNil(JarvisProactiveSettingsDraft.parseWholeBudget("1", max: 0))

        // Legacy server omits monthlyBudgetMaxDkk -> stays capped at 100.
        let legacyRev = String(repeating: "3", count: 64)
        let legacyServer = FakeProactiveSettingsServer(
            config: makeConfig(revision: legacyRev, monthlyBudgetDkk: 40, enabledSources: [.mail])
        )
        let legacyModel = JarvisProactiveSettingsModel(
            loadSettings: { try await legacyServer.load() },
            saveSettings: { try await legacyServer.save($0) },
            sleep: { _ in }
        )
        await legacyModel.load(force: true)
        XCTAssertEqual(legacyModel.monthlyBudgetMaxDkk, 100)
        legacyModel.stageBudgetText("101")
        XCTAssertEqual(legacyModel.commitStagedBudget(), .invalid)

        // Advertised max=0 allows only 0 and rejects positive values.
        let zeroRev = String(repeating: "4", count: 64)
        let zeroServer = FakeProactiveSettingsServer(
            config: makeConfig(revision: zeroRev, monthlyBudgetDkk: 0, monthlyBudgetMaxDkk: 0, enabledSources: [.mail])
        )
        let zeroModel = JarvisProactiveSettingsModel(
            loadSettings: { try await zeroServer.load() },
            saveSettings: { try await zeroServer.save($0) },
            sleep: { _ in }
        )
        await zeroModel.load(force: true)
        XCTAssertEqual(zeroModel.monthlyBudgetMaxDkk, 0)
        zeroModel.stageBudgetText("1")
        XCTAssertEqual(zeroModel.commitStagedBudget(), .invalid)
        zeroModel.stageBudgetText("0")
        XCTAssertEqual(zeroModel.commitStagedBudget(), .unchanged)
        let zeroPatches = await zeroServer.patches
        XCTAssertEqual(zeroPatches.count, 0)
    }

    @MainActor
    func testProactiveInboxCloseRequiresReviewedDetailExactShaAndPreventsStaleOrDuplicateMutations() async throws {
        let shaA = String(repeating: "a", count: 40)
        let shaB = String(repeating: "b", count: 40)
        let item1 = JarvisInboxItem(
            id: "11111111", path: "Inbox/2026-04-20 Item 1.md", title: "First item", excerpt: "Summary",
            closed: false, createdAt: "2026-04-20T08:00:00Z"
        )
        let item2 = JarvisInboxItem(
            id: "22222222", path: "Inbox/item-2.md", title: "Second item", excerpt: "Summary 2",
            closed: false, createdAt: "2026-04-20T09:00:00Z"
        )
        let detail1A = JarvisInboxItemDetail(summary: item1, sha: shaA, content: "Body A")
        let item1Closed = JarvisInboxItem(
            id: item1.id, path: item1.path, title: item1.title, excerpt: item1.excerpt,
            closed: true, createdAt: item1.createdAt
        )
        let detail1Closed = JarvisInboxItemDetail(summary: item1Closed, sha: shaA, content: "Body A")
        let item2WrongPath = JarvisInboxItem(
            id: item2.id, path: "Inbox/other-path.md", title: item2.title, excerpt: item2.excerpt,
            closed: false, createdAt: item2.createdAt
        )
        let detail2MismatchedPath = JarvisInboxItemDetail(summary: item2WrongPath, sha: shaB, content: "Body B")

        let sleepGate = AsyncGate()
        let closeGate = AsyncGate()
        let recorder = InboxCallRecorder(
            openItems: [item1, item2],
            details: [item1.id: detail1A, item2.id: detail2MismatchedPath]
        )

        let model = JarvisProactiveInboxModel(
            undoDuration: .milliseconds(10),
            loadItems: { _ in try await recorder.fetchOpenItems() },
            loadDetail: { id in try await recorder.fetchDetail(id: id) },
            closeItem: { id, sha in
                await closeGate.enter()
                return try await recorder.close(id: id, expectedSha: sha)
            },
            sendFeedback: { id, rating, sha in
                try await recorder.feedback(id: id, rating: rating, expectedSha: sha)
            },
            sleep: { _ in
                await sleepGate.enter()
                try Task.checkCancellation()
            }
        )

        await model.loadItems()
        XCTAssertEqual(model.visibleOpenItems.map(\.id), [item2.id, item1.id], "newest first, as on Windows")

        // Closing before opening detail is rejected; no refetch happens.
        XCTAssertFalse(model.canClose(item1))
        XCTAssertFalse(model.stageClose(for: item1))
        let detailCallsBeforeOpen = await recorder.detailCallCount
        XCTAssertEqual(detailCallsBeforeOpen, 0)

        // Open item 2 with mismatched path -> rejected, refreshes list once (no infinite loop), retains visible error.
        model.openDetail(for: item2)
        await model.settle()
        XCTAssertFalse(model.canClose(item2))
        XCTAssertFalse(model.stageClose(for: item2))
        XCTAssertNil(model.details[item2.id])
        XCTAssertNotNil(model.detailErrors[item2.id])
        let detailCallsAfterMismatch = await recorder.detailCallCount
        XCTAssertEqual(detailCallsAfterMismatch, 2) // initial mismatch + 1 post-refresh check, never infinite

        // Open item 1 -> exact shaA loaded and canClose becomes true.
        model.openDetail(for: item1)
        await model.settle()
        XCTAssertTrue(model.canClose(item1))

        // Stage close, verify hidden, and Undo before send cancels cleanly with 0 closes.
        await sleepGate.hold()
        XCTAssertTrue(model.stageClose(for: item1))
        XCTAssertEqual(model.visibleOpenItems.map(\.id), [item2.id])
        XCTAssertFalse(model.stageClose(for: item1)) // duplicate close guarded
        model.undoPendingClose()
        await sleepGate.release()
        await model.settle()
        XCTAssertEqual(model.visibleOpenItems.map(\.id), [item2.id, item1.id])
        let closesAfterUndo = await recorder.closeCalls
        XCTAssertTrue(closesAfterUndo.isEmpty)

        // Reopen fresh detail, stage close, let timer expire (commitPendingIfMatching), and hold close RPC:
        // item stays hidden + noninteractive while in flight, duplicate close and feedback are rejected,
        // settle() tracks the timer-promoted close until closeGate releases, and moved Inbox/Closed path
        // succeeds with actionError == nil and no extra detail refetch.
        model.openDetail(for: item1)
        await model.settle()
        let detailCallsAfterOpen = await recorder.detailCallCount
        await closeGate.hold()
        XCTAssertTrue(model.stageClose(for: item1))
        await closeGate.waitForEntry(1)
        XCTAssertTrue(model.inFlightCloseIDs.contains(item1.id))
        XCTAssertFalse(model.visibleOpenItems.contains(where: { $0.id == item1.id }))
        XCTAssertFalse(model.stageClose(for: item1))
        let feedbackAccepted = await model.sendFeedback(.up, for: item1)
        XCTAssertFalse(feedbackAccepted)
        let feedbackWhileClosing = await recorder.feedbackCallCount
        XCTAssertEqual(feedbackWhileClosing, 0)

        let settleDone = AsyncGate()
        let settleTask = Task {
            await model.settle()
            await settleDone.enter()
        }
        await Task.yield()
        let finishedBeforeRelease = await settleDone.entryCount
        XCTAssertEqual(finishedBeforeRelease, 0) // settle() must wait for timer-triggered in-flight close

        await closeGate.release()
        await settleTask.value
        XCTAssertNil(model.actionError)
        XCTAssertEqual(model.items.first(where: { $0.id == item1.id })?.closed, true)
        XCTAssertEqual(model.items.first(where: { $0.id == item1.id })?.path, "Inbox/Closed/2026-04-20 Item 1.md")
        let closeCalls = await recorder.closeCalls
        XCTAssertEqual(closeCalls.count, 1)
        XCTAssertEqual(closeCalls[0].id, item1.id)
        XCTAssertEqual(closeCalls[0].expectedSha, shaA)
        let detailCallsAfterClose = await recorder.detailCallCount
        XCTAssertEqual(detailCallsAfterClose, detailCallsAfterOpen) // never refetched to authorize close

        // Numbered collision closed path (Inbox/Closed/... 2.md) also succeeds with actionError == nil.
        await recorder.setOpenItems([item1])
        await recorder.setDetail(id: item1.id, detail: detail1A)
        await recorder.setCloseCopy(2)
        await model.loadItems()
        model.openDetail(for: item1)
        await model.settle()
        XCTAssertTrue(model.stageClose(for: item1))
        await model.settle()
        XCTAssertNil(model.actionError)
        XCTAssertEqual(model.items.first(where: { $0.id == item1.id })?.path, "Inbox/Closed/2026-04-20 Item 1 2.md")

        // Receipt consistency: bind closed filename to reviewed Inbox/<stem>.md (plus " <n>" for n >= 2).
        XCTAssertTrue(JarvisInboxItem.isClosedPath("Inbox/Closed/2026-04-20 Item 1.md", forLivePath: item1.path))
        XCTAssertTrue(JarvisInboxItem.isClosedPath("Inbox/Closed/2026-04-20 Item 1 2.md", forLivePath: item1.path))
        XCTAssertTrue(JarvisInboxItem.isClosedPath("Inbox/Closed/2026-04-20 Item 1 12.md", forLivePath: item1.path))
        XCTAssertFalse(JarvisInboxItem.isClosedPath("Inbox/Closed/2026-04-20 Item 1 1.md", forLivePath: item1.path))
        XCTAssertFalse(JarvisInboxItem.isClosedPath("Inbox/Closed/2026-04-20 Item 1 02.md", forLivePath: item1.path))
        XCTAssertFalse(JarvisInboxItem.isClosedPath("Inbox/Closed/Other Note.md", forLivePath: item1.path))
        XCTAssertFalse(JarvisInboxItem.isClosedPath(item1.path, forLivePath: item1.path))

        // Unexpected closed filename with same ID reconciles via list without sending a second close.
        let closesBeforeUnexpected = (await recorder.closeCalls).count
        await recorder.setCloseCopy(1)
        await recorder.setOpenItems([item1])
        await recorder.setDetail(id: item1.id, detail: detail1A)
        await recorder.setNextCloseOverridePath("Inbox/Closed/Other Note.md")
        await model.loadItems()
        model.openDetail(for: item1)
        await model.settle()
        XCTAssertTrue(model.stageClose(for: item1))
        await model.settle()
        XCTAssertNotNil(model.actionError)
        XCTAssertTrue(model.visibleOpenItems.isEmpty)
        let closesAfterUnexpected = (await recorder.closeCalls).count
        XCTAssertEqual(closesAfterUnexpected, closesBeforeUnexpected + 1)

        // Already-closed detail is rejected.
        await recorder.setOpenItems([item1])
        await recorder.setDetail(id: item1.id, detail: detail1Closed)
        await model.loadItems()
        model.openDetail(for: item1)
        await model.settle()
        XCTAssertFalse(model.canClose(item1))
        XCTAssertFalse(model.stageClose(for: item1))

        // Stale async detail from an earlier epoch cannot overwrite a refreshed open detail.
        let staleDetailGate = AsyncGate()
        await staleDetailGate.hold()
        await recorder.setNextDetailHold(detail: detail1A, gate: staleDetailGate)
        model.openDetail(for: item1) // starts stale detail fetch #1 (captures detail1A and blocks)
        await staleDetailGate.waitForEntry(1)
        let detail1B = JarvisInboxItemDetail(summary: item1, sha: shaB, content: "Body B")
        await recorder.setDetail(id: item1.id, detail: detail1B)
        await model.loadItems() // refreshes list and loads detail1B immediately
        XCTAssertEqual(model.details[item1.id]?.sha, shaB)
        await staleDetailGate.release() // stale fetch #1 now returns detail1A after detail1B landed
        await model.settle()
        XCTAssertEqual(model.details[item1.id]?.sha, shaB)
    }

    @MainActor
    func testProactiveInboxFeedbackRecoveryAndStaleListInterleavings() async {
        let shaA = String(repeating: "a", count: 40)
        let shaB = String(repeating: "b", count: 40)
        let shaC = String(repeating: "c", count: 40)
        let work1 = JarvisInboxItem(
            id: "1111aaaa", path: "Inbox/2026-04-20 Work 1.md", title: "Work 1",
            excerpt: "Excerpt 1", scope: .work, date: "2026-04-20", closed: false
        )
        let work2 = JarvisInboxItem(
            id: "2222bbbb", path: "Inbox/2026-04-20 Work 2.md", title: "Work 2",
            excerpt: "Excerpt 2", scope: .work, date: "2026-04-20", closed: false
        )
        let personal1 = JarvisInboxItem(
            id: "3333cccc", path: "Inbox/2026-04-20 Personal 1.md", title: "Personal 1",
            excerpt: "Personal excerpt", scope: .personal, date: "2026-04-20", closed: false
        )
        let detailWork1A = JarvisInboxItemDetail(summary: work1, sha: shaA, content: "Work 1 A")
        let detailWork1B = JarvisInboxItemDetail(
            summary: JarvisInboxItem(
                id: work1.id, path: work1.path, title: work1.title, excerpt: work1.excerpt,
                scope: .work, date: work1.date, closed: false, lastFeedback: .up,
                lastFeedbackAt: "2026-04-20T10:00:00Z"
            ),
            sha: shaB, content: "Work 1 B"
        )
        let detailWork1C = JarvisInboxItemDetail(summary: work1, sha: shaC, content: "Work 1 C")
        let detailWork2A = JarvisInboxItemDetail(summary: work2, sha: shaA, content: "Work 2 A")
        let detailPersonal1 = JarvisInboxItemDetail(summary: personal1, sha: shaA, content: "Personal 1")

        let recorder = InboxCallRecorder(
            openItems: [work1, work2],
            details: [work1.id: detailWork1A, work2.id: detailWork2A, personal1.id: detailPersonal1]
        )
        let model = JarvisProactiveInboxModel(
            undoDuration: .milliseconds(10),
            loadItems: { scope in try await recorder.fetchOpenItems(scope: scope) },
            loadDetail: { id in try await recorder.fetchDetail(id: id) },
            closeItem: { id, sha in try await recorder.close(id: id, expectedSha: sha) },
            sendFeedback: { id, rating, sha in try await recorder.feedback(id: id, rating: rating, expectedSha: sha) },
            sleep: { _ in }
        )

        // 1. Missing SHA on feedback success releases feedbackInFlightIDs before fetchDetail so fresh detail lands.
        await model.loadItems()
        model.openDetail(for: work1)
        await model.settle()
        await recorder.setDetail(id: work1.id, detail: detailWork1B)
        await recorder.setNextFeedbackBehavior(.successMissingSha(detailWork1B.summary))
        let missingShaOK = await model.sendFeedback(.up, for: work1)
        XCTAssertTrue(missingShaOK)
        XCTAssertFalse(model.feedbackInFlightIDs.contains(work1.id))
        XCTAssertEqual(model.details[work1.id]?.sha, shaB)
        XCTAssertNil(model.detailErrors[work1.id])

        // 2. Feedback 409 conflict releases in-flight guard before recovery and lands fresh detail.
        await recorder.setDetail(id: work1.id, detail: detailWork1C)
        await recorder.setNextFeedbackBehavior(.conflict)
        let conflictOK = await model.sendFeedback(.down, for: work1)
        XCTAssertFalse(conflictOK)
        XCTAssertFalse(model.feedbackInFlightIDs.contains(work1.id))
        XCTAssertEqual(model.details[work1.id]?.sha, shaC)
        XCTAssertEqual(model.detailErrors[work1.id], "This Inbox item changed elsewhere. Refreshed so you can try again.")

        // 3. Feedback 409 conflict when refresh fails does NOT claim "Refreshed" and leaves Retry available.
        await recorder.setNextFeedbackBehavior(.conflict)
        await recorder.setNextListFailure(JarvisClientError.networkFailure)
        _ = await model.sendFeedback(.up, for: work1)
        XCTAssertNil(model.details[work1.id])
        XCTAssertNotNil(model.detailErrors[work1.id])
        XCTAssertFalse(model.detailErrors[work1.id]?.contains("Refreshed") ?? true)

        // Retry after failed conflict refresh recovers fresh detail.
        await model.fetchDetail(id: work1.id)
        XCTAssertEqual(model.details[work1.id]?.sha, shaC)

        // 4. Feedback path mismatch releases in-flight guard before recovery and loads the moved open item.
        let work1Moved = JarvisInboxItem(
            id: work1.id, path: "Inbox/2026-04-20 Work 1 Moved.md", title: work1.title,
            excerpt: work1.excerpt, scope: .work, date: work1.date, closed: false
        )
        let detailWork1Moved = JarvisInboxItemDetail(summary: work1Moved, sha: shaA, content: "Moved body")
        await recorder.setOpenItems([work1Moved, work2])
        await recorder.setDetail(id: work1.id, detail: detailWork1Moved)
        await recorder.setNextFeedbackBehavior(.pathMismatch(work1Moved))
        let mismatchOK = await model.sendFeedback(.up, for: work1)
        XCTAssertFalse(mismatchOK)
        XCTAssertFalse(model.feedbackInFlightIDs.contains(work1.id))
        XCTAssertEqual(model.details[work1.id]?.path, work1Moved.path)

        // 5. Stale list response started before close cannot resurrect closed item or leave expanded card blank.
        model.openDetail(for: work2)
        await model.settle()
        XCTAssertEqual(model.details[work1Moved.id]?.sha, shaA)
        XCTAssertEqual(model.details[work2.id]?.sha, shaA)

        let closeGate = AsyncGate()
        await closeGate.hold()
        await recorder.setNextCloseGate(closeGate)
        XCTAssertTrue(model.stageClose(for: work1Moved))
        await closeGate.waitForEntry(1)
        XCTAssertEqual(model.expandedID, work2.id)

        let staleCloseListGate = AsyncGate()
        await staleCloseListGate.hold()
        await recorder.setNextListHold(items: [work1Moved, work2], gate: staleCloseListGate)
        let staleCloseListTask = Task { await model.loadItems() }
        await staleCloseListGate.waitForEntry(1)

        // Close finishes while stale list load is in flight.
        await closeGate.release()
        await model.settle()
        XCTAssertNil(model.actionError)
        XCTAssertEqual(model.visibleOpenItems.map(\.id), [work2.id])

        // Stale list returns [work1Moved (open), work2] -> must NOT resurrect work1Moved and must NOT leave work2 blank.
        await staleCloseListGate.release()
        await staleCloseListTask.value
        XCTAssertEqual(model.visibleOpenItems.map(\.id), [work2.id])
        XCTAssertEqual(model.expandedID, work2.id)
        XCTAssertEqual(model.details[work2.id]?.sha, shaA)

        // 6. Stale list response started before feedback cannot overwrite rating or leave expanded card blank.
        let staleFeedbackListGate = AsyncGate()
        await staleFeedbackListGate.hold()
        let feedbackGate = AsyncGate()
        await feedbackGate.hold()
        await recorder.setNextFeedbackGate(feedbackGate)
        let feedbackTask = Task { await model.sendFeedback(.up, for: work2) }
        await feedbackGate.waitForEntry(1)

        await recorder.setNextListHold(items: [work2], gate: staleFeedbackListGate)
        let staleFeedbackListTask = Task { await model.loadItems() }
        await staleFeedbackListGate.waitForEntry(1)

        await feedbackGate.release()
        let feedbackSucceeded = await feedbackTask.value
        XCTAssertTrue(feedbackSucceeded)
        XCTAssertEqual(model.items.first(where: { $0.id == work2.id })?.lastFeedback, .up)

        await staleFeedbackListGate.release()
        await staleFeedbackListTask.value
        XCTAssertEqual(model.items.first(where: { $0.id == work2.id })?.lastFeedback, .up)
        XCTAssertEqual(model.details[work2.id]?.lastFeedback, .up)

        // 7. Cross-scope stale list response cannot overwrite newly selected scope.
        model.scope = .work
        let staleScopeGate = AsyncGate()
        await staleScopeGate.hold()
        await recorder.setNextListHold(items: [work2], gate: staleScopeGate)
        let staleWorkLoad = Task { await model.loadItems() }
        await staleScopeGate.waitForEntry(1)

        model.scope = .personal
        await recorder.setOpenItems([personal1])
        await model.loadItems()
        XCTAssertEqual(model.visibleOpenItems.map(\.id), [personal1.id])

        await staleScopeGate.release()
        await staleWorkLoad.value
        XCTAssertEqual(model.visibleOpenItems.map(\.id), [personal1.id])

        // 8. Scope switch Work -> All superseded by in-flight close recovers with 1 fresh read (no false empty, no resend).
        await recorder.setOpenItems([work1, work2, personal1])
        await recorder.setDetail(id: work1.id, detail: detailWork1A)
        await recorder.setDetail(id: work2.id, detail: detailWork2A)
        model.scope = .work
        await model.loadItems()
        model.openDetail(for: work1)
        await model.settle()

        let closesBeforeScopeSwitch = (await recorder.closeCalls).count
        let switchCloseGate = AsyncGate()
        await switchCloseGate.hold()
        await recorder.setNextCloseGate(switchCloseGate)
        XCTAssertTrue(model.stageClose(for: work1))
        await switchCloseGate.waitForEntry(1)

        model.scope = nil // Work -> All resets populated state immediately
        XCTAssertFalse(model.loaded)
        XCTAssertTrue(model.items.isEmpty)

        let staleAllGate = AsyncGate()
        await staleAllGate.hold()
        await recorder.setNextListHold(items: [work1, work2, personal1], gate: staleAllGate)
        let allLoadTask = Task { await model.loadItems() }
        await staleAllGate.waitForEntry(1)

        await switchCloseGate.release()
        await model.settle() // close commits while All load is in flight

        await staleAllGate.release() // stale All response discarded -> single fresh recovery read succeeds
        await allLoadTask.value
        XCTAssertTrue(model.loaded)
        XCTAssertNil(model.loadError)
        XCTAssertEqual(model.visibleOpenItems.map(\.id), [work2.id, personal1.id])
        let closesAfterScopeSwitch = (await recorder.closeCalls).count
        XCTAssertEqual(closesAfterScopeSwitch, closesBeforeScopeSwitch + 1)

        // 9. Scope switch All -> Work with repeated supersession stops after 1 recovery read and shows visible retry.
        await recorder.setOpenItems([work1, work2, personal1])
        await recorder.setDetail(id: work1.id, detail: detailWork1A)
        await recorder.setDetail(id: work2.id, detail: detailWork2A)
        await model.loadItems()
        model.openDetail(for: work1)
        await model.settle()
        model.openDetail(for: work2)
        await model.settle()

        let closesBeforeRepeat = (await recorder.closeCalls).count
        let feedbackBeforeRepeat = await recorder.feedbackCallCount
        let repeatCloseGate = AsyncGate()
        await repeatCloseGate.hold()
        await recorder.setNextCloseGate(repeatCloseGate)
        XCTAssertTrue(model.stageClose(for: work1))
        await repeatCloseGate.waitForEntry(1)

        let repeatFeedbackGate = AsyncGate()
        await repeatFeedbackGate.hold()
        await recorder.setNextFeedbackGate(repeatFeedbackGate)
        let repeatFeedbackTask = Task { await model.sendFeedback(.down, for: work2) }
        await repeatFeedbackGate.waitForEntry(1)

        model.scope = .work // All -> Work resets populated state
        XCTAssertFalse(model.loaded)

        let listCallsBeforeRepeat = await recorder.listCallCount
        let attempt0Gate = AsyncGate()
        let attempt1Gate = AsyncGate()
        await attempt0Gate.hold()
        await attempt1Gate.hold()
        await recorder.setNextListHold(items: [work1, work2], gate: attempt0Gate)
        await recorder.setNextListHold(items: [work2], gate: attempt1Gate)
        let repeatWorkLoad = Task { await model.loadItems() }
        await attempt0Gate.waitForEntry(1)

        await repeatCloseGate.release()
        await model.settle()
        await attempt0Gate.release() // attempt 0 superseded by close -> enters attempt 1
        await attempt1Gate.waitForEntry(1)

        await repeatFeedbackGate.release()
        _ = await repeatFeedbackTask.value
        await attempt1Gate.release() // attempt 1 superseded by feedback -> stops with visible retry, no 3rd call
        await repeatWorkLoad.value

        XCTAssertFalse(model.loaded)
        XCTAssertNotNil(model.loadError)
        XCTAssertTrue(model.visibleOpenItems.isEmpty)
        let listCallsAfterRepeat = await recorder.listCallCount
        XCTAssertEqual(listCallsAfterRepeat, listCallsBeforeRepeat + 2)
        let closesAfterRepeat = (await recorder.closeCalls).count
        let feedbackAfterRepeat = await recorder.feedbackCallCount
        XCTAssertEqual(closesAfterRepeat, closesBeforeRepeat + 1)
        XCTAssertEqual(feedbackAfterRepeat, feedbackBeforeRepeat + 1)

        // Manual retry populates Work cleanly.
        await model.loadItems()
        XCTAssertTrue(model.loaded)
        XCTAssertNil(model.loadError)
        XCTAssertEqual(model.visibleOpenItems.map(\.id), [work2.id])
    }

    func testOrdinarySaveResponseNeverOverwritesTheManagedXAllowanceAndNoWriteCarriesPriority() throws {
        let rev1 = String(repeating: "1", count: 64)
        let rev2 = String(repeating: "2", count: 64)
        // The server may still send a priority field; it is accepted and ignored.
        let json = #"{"paused":false,"monthlyBudgetDkk":50,"backgroundTurnsPerDay":10,"sources":[],"categories":[],"suggestionScope":"personal","newsFeeds":[],"preferences":[],"revision":"\#(rev1)","xDailyPostCap":10,"eventPriority":{"text":"Family first","version":3}}"#
        let before = try JSONDecoder().decode(JarvisProactiveConfig.self, from: Data(json.utf8))
        XCTAssertEqual(before.xDailyPostCap, 10)

        var editor = JarvisProactiveSettingsEditor(settings: before)
        editor.draft.budgetText = "60"
        let patch = try XCTUnwrap(editor.beginSave())
        XCTAssertEqual(patch.monthlyBudgetDkk, 60)
        let body = String(decoding: try JSONEncoder().encode(patch), as: UTF8.self)
        XCTAssertFalse(body.lowercased().contains("priority"), "an ordinary write never sends a priority")

        // An allowance save finishes while the ordinary save is in flight; the ordinary response omits the X fields.
        editor.adoptGuarded(xCap: 20)
        editor.saveSucceeded(JarvisProactiveConfig(monthlyBudgetDkk: 60, revision: rev2))

        XCTAssertEqual(editor.saved.revision, rev2)
        XCTAssertEqual(editor.saved.xDailyPostCap, 20, "the response carries no allowance, so the newer one stays")
        XCTAssertEqual(editor.state, .saved)
    }

    @MainActor
    func testRefreshDuringDebounceWithTheSameLimitChangedElsewhereStopsTheSaveAndAsksFirst() async throws {
        let rev1 = String(repeating: "a", count: 64)
        let rev2 = String(repeating: "b", count: 64)
        let server = FakeProactiveSettingsServer(config: makeConfig(revision: rev1, enabledSources: []))
        let model = JarvisProactiveSettingsModel(
            debounceDuration: .zero,
            loadSettings: { try await server.load() },
            saveSettings: { try await server.save($0) },
            sleep: { _ in }
        )
        await model.load()

        // Mine: budget 70 and the X source on. Elsewhere: budget 80 (same limit) and news on (independent).
        model.edit { $0.budgetText = "70" }
        model.edit { setProactiveSource(&$0, .x, enabled: true) }
        let remote = makeConfig(revision: rev2, monthlyBudgetDkk: 80, enabledSources: [.news])
        XCTAssertTrue(model.receiveSettings(remote, since: model.beginRead()))
        await model.settle()

        let patches = await server.patches
        XCTAssertTrue(patches.isEmpty, "the pending save must be stopped, not rebased silently")
        XCTAssertEqual(model.conflict?.fields, [.budget])
        XCTAssertEqual(model.draft?.budget, 70, "the draft is kept")
        XCTAssertEqual(model.draft?.sources.first { $0.id == .x }?.enabled, true)
        XCTAssertEqual(model.editor?.saved.revision, rev1, "nothing is adopted until the owner chooses")
    }

    @MainActor
    func testKeepMineSavesTheDraftAndUseLatestTakesTheNewerValueButKeepsIndependentEdits() async throws {
        let rev1 = String(repeating: "a", count: 64)
        let rev2 = String(repeating: "b", count: 64)
        for keepMine in [true, false] {
            let server = FakeProactiveSettingsServer(config: makeConfig(revision: rev1, enabledSources: []))
            let model = JarvisProactiveSettingsModel(
                debounceDuration: .zero,
                loadSettings: { try await server.load() },
                saveSettings: { try await server.save($0) },
                sleep: { _ in }
            )
            await model.load()
            model.edit { $0.budgetText = "70" }
            model.edit { setProactiveSource(&$0, .x, enabled: true) }
            let remote = makeConfig(revision: rev2, monthlyBudgetDkk: 80, enabledSources: [.news])
            XCTAssertTrue(model.receiveSettings(remote, since: model.beginRead()))
            XCTAssertEqual(model.conflict?.fields, [.budget])
            // Only now (awaiting earlier would let the debounce send) does the server hold the other device's state.
            await server.setServerConfig(remote)

            if keepMine { model.keepMine() } else { model.useLatest() }
            await model.settle()

            XCTAssertNil(model.conflict)
            let patches = await server.patches
            XCTAssertEqual(patches.count, 1)
            XCTAssertEqual(patches[0].expectedRevision, rev2)
            XCTAssertEqual(patches[0].sources?.map { "\($0.id.rawValue)=\($0.enabled)" }, ["x=true"], "the independent edit is saved")
            XCTAssertEqual(patches[0].monthlyBudgetDkk, keepMine ? 70 : nil)
            XCTAssertEqual(model.draft?.budget, keepMine ? 70 : 80)
            XCTAssertEqual(model.draft?.sources.first { $0.id == .news }?.enabled, true, "the other device's change is adopted")
        }
    }

    @MainActor
    func testAConflictingSaveRejectionOffersTheChoiceInsteadOfRebasingSilently() async throws {
        let rev1 = String(repeating: "a", count: 64)
        let rev2 = String(repeating: "c", count: 64)
        let server = FakeProactiveSettingsServer(config: makeConfig(revision: rev1, enabledSources: []))
        let model = JarvisProactiveSettingsModel(
            debounceDuration: .zero,
            loadSettings: { try await server.load() },
            saveSettings: { try await server.save($0) },
            sleep: { _ in }
        )
        await model.load()
        await server.setServerConfig(makeConfig(revision: rev2, monthlyBudgetDkk: 80, enabledSources: []))

        model.edit { $0.budgetText = "70" }
        await model.settle()

        var patches = await server.patches
        XCTAssertEqual(patches.count, 1)
        XCTAssertEqual(model.conflict?.fields, [.budget])
        XCTAssertEqual(model.draft?.budget, 70)
        model.retry()
        await model.settle()
        patches = await server.patches
        XCTAssertEqual(patches.count, 1, "nothing is sent until the owner chooses")

        model.useLatest()
        await model.settle()
        patches = await server.patches
        XCTAssertEqual(patches.count, 1)
        XCTAssertEqual(model.draft?.budget, 80)
        XCTAssertNil(model.conflict)
    }

    @MainActor
    func testAnAllowanceConflictRefreshNeverLetsAStagedLimitBeWrittenOverANewerRevisionSilently() async throws {
        let rev1 = String(repeating: "a", count: 64)
        let rev2 = String(repeating: "b", count: 64)
        for overlap in [true, false] {
            let first = JarvisProactiveConfig(revision: rev1, dailyOutreachLimit: 4, xDailyPostCap: 10)
            let server = FakeProactiveSettingsServer(config: first)
            let model = JarvisProactiveSettingsModel(
                debounceDuration: .seconds(3600),
                loadSettings: { try await server.load() },
                saveSettings: { try await server.save($0) },
                saveXAllowance: { _, _ in .conflict(currentCap: 12) },
                sleep: { _ in try await Task.sleep(for: .seconds(3600)) }
            )
            await model.load()

            // Mine: daily limit 4 -> 5, still waiting for its pause. Elsewhere: the limit (overlap) or only the news
            // feeds (disjoint) changed, and the allowance went to 12.
            model.edit { $0.dailyOutreachLimit = 5 }
            let remote = JarvisProactiveConfig(
                newsFeeds: overlap ? [] : ["https://example.com/feed"], revision: rev2,
                dailyOutreachLimit: overlap ? 6 : 4, xDailyPostCap: 12
            )
            await server.setServerConfig(remote)
            XCTAssertTrue(model.editXCap(15, timing: .staged))
            model.xCapField.commit()
            await model.xCapField.settle()

            let patches = await server.patches
            XCTAssertTrue(patches.isEmpty, "the staged limit is never sent by the allowance refresh")
            XCTAssertEqual(model.draft?.dailyOutreachLimit, 5, "the draft is kept")
            XCTAssertEqual(model.editor?.saved.xDailyPostCap, 12)
            if overlap {
                XCTAssertEqual(model.conflict?.fields, [.outreachLimit], "the same limit changed elsewhere: ask")
                XCTAssertEqual(model.editor?.saved.revision, rev1, "nothing is rebased until the owner chooses")
                await model.settle()
                let after = await server.patches
                XCTAssertTrue(after.isEmpty, "the pending save was stopped")
                model.keepMine()
                await model.settle()
                let sent = await server.patches
                XCTAssertEqual(sent.count, 1)
                XCTAssertEqual(sent.first?.expectedRevision, rev2)
                XCTAssertEqual(sent.first?.dailyOutreachLimit, 5)
            } else {
                XCTAssertNil(model.conflict, "a disjoint change merges")
                XCTAssertEqual(model.editor?.saved.revision, rev2)
                XCTAssertEqual(model.draft?.dailyOutreachLimit, 5)
                XCTAssertEqual(model.draft?.feedsText.contains("example.com"), true, "the other device's change is adopted")
            }
            model.resetSession()
        }
    }

    func testBriefingTimesMustBeStrictlyOrderedAndTheDraftSaysSo() {
        let schedule = JarvisProactiveSchedule(
            briefingTimes: .init(morning: "07:00", evening: "18:00"), digestTimes: ["09:00"]
        )
        let settings = JarvisProactiveConfig(schedule: schedule)
        var draft = JarvisProactiveSettingsDraft(settings)
        XCTAssertTrue(draft.isValid)
        draft.briefingMorning = "19:00"
        XCTAssertEqual(draft.issues, [.briefingOrder])
        XCTAssertNil(draft.patch(from: settings))
        draft.briefingMorning = "18:00"
        XCTAssertEqual(draft.issues, [.briefingOrder], "equal times are refused too")
        draft.briefingMorning = "06:30"
        XCTAssertTrue(draft.isValid)
        XCTAssertEqual(draft.patch(from: settings)?.schedule?.briefingTimes?.morning, "06:30")
        XCTAssertFalse(JarvisProactiveSchedule.isValidBriefingOrder(morning: "19:00", evening: "18:00"))
    }

    private func makeConfig(
        revision: String,
        monthlyBudgetDkk: Int = 50,
        monthlyBudgetMaxDkk: Int? = nil,
        enabledSources: Set<JarvisProactiveSourceID>,
        newsFeeds: [String] = []
    ) -> JarvisProactiveConfig {
        JarvisProactiveConfig(
            paused: false,
            monthlyBudgetDkk: monthlyBudgetDkk,
            monthlyBudgetMaxDkk: monthlyBudgetMaxDkk ?? JarvisProactiveLimits.defaultMonthlyBudgetMaxDkk,
            backgroundTurnsPerDay: 12,
            sources: JarvisProactiveSourceID.allCases.map {
                JarvisProactiveToggle(id: $0, enabled: enabledSources.contains($0))
            },
            newsFeeds: newsFeeds,
            brainInstructions: nil,
            revision: revision
        )
    }

    private func setSource(_ draft: inout JarvisProactiveSettingsDraft, _ id: JarvisProactiveSourceID, enabled: Bool) {
        setProactiveSource(&draft, id, enabled: enabled)
    }
}

private func setProactiveSource(
    _ draft: inout JarvisProactiveSettingsDraft,
    _ id: JarvisProactiveSourceID,
    enabled: Bool
) {
    if let index = draft.sources.firstIndex(where: { $0.id == id }) {
        draft.sources[index].enabled = enabled
    }
}

@MainActor
private final class ErrorBox {
    private(set) var errors: [Error] = []
    func append(_ error: Error) { errors.append(error) }
}

private actor SleepCounter {
    private(set) var count = 0
    private let limit: Int

    init(limit: Int = 5) {
        self.limit = limit
    }

    func tick() throws {
        try Task.checkCancellation()
        count += 1
        if count > limit { throw CancellationError() }
    }
}

private actor InboxWriteCounter {
    private(set) var count = 0
    func record() { count += 1 }
}

private actor AsyncGate {
    private var holding = false
    private var entries = 0
    private var waiters: [CheckedContinuation<Void, Never>] = []
    private var entryWaiters: [(target: Int, continuation: CheckedContinuation<Void, Never>)] = []

    var entryCount: Int { entries }

    func hold() { holding = true }

    func release() {
        holding = false
        let pending = waiters
        waiters = []
        pending.forEach { $0.resume() }
    }

    func waitForEntry(_ count: Int) async {
        while entries < count {
            await withCheckedContinuation { entryWaiters.append((count, $0)) }
        }
    }

    func enter() async {
        entries += 1
        var remaining: [(target: Int, continuation: CheckedContinuation<Void, Never>)] = []
        for waiter in entryWaiters {
            if entries >= waiter.target {
                waiter.continuation.resume()
            } else {
                remaining.append(waiter)
            }
        }
        entryWaiters = remaining
        if holding {
            await withCheckedContinuation { waiters.append($0) }
        }
    }
}

private actor FakeProactiveSettingsServer {
    private var config: JarvisProactiveConfig
    private(set) var patches: [JarvisProactiveSettingsPatch] = []
    private(set) var revisionHistory: [String]
    private var holding = false
    private var nextSaveFailure: (any Error)?
    private var gates: [CheckedContinuation<Void, Never>] = []
    private var arrivals: [CheckedContinuation<Void, Never>] = []

    init(config: JarvisProactiveConfig) {
        self.config = config
        self.revisionHistory = [config.revision]
    }

    func hold() { holding = true }

    func failNextSave(_ error: any Error) { nextSaveFailure = error }

    func setServerConfig(_ updated: JarvisProactiveConfig) {
        config = updated
        revisionHistory.append(updated.revision)
    }

    func releaseFirst() {
        guard !gates.isEmpty else { return }
        let first = gates.removeFirst()
        first.resume()
    }

    func release() {
        holding = false
        gates.forEach { $0.resume() }
        gates = []
    }

    func waitForSave(_ count: Int) async {
        while patches.count < count {
            await withCheckedContinuation { arrivals.append($0) }
        }
    }

    func load() async throws -> JarvisProactiveConfig {
        config
    }

    func save(_ patch: JarvisProactiveSettingsPatch) async throws -> JarvisProactiveConfig {
        patches.append(patch)
        arrivals.forEach { $0.resume() }
        arrivals = []
        if holding {
            await withCheckedContinuation { gates.append($0) }
            try Task.checkCancellation()
        }
        if let failure = nextSaveFailure {
            nextSaveFailure = nil
            throw failure
        }
        if patch.expectedRevision != config.revision {
            throw JarvisClientError.httpStatus(409)
        }
        var nextSources = config.sources
        if let patchedSources = patch.sources {
            for toggle in patchedSources {
                if let index = nextSources.firstIndex(where: { $0.id == toggle.id }) {
                    nextSources[index].enabled = toggle.enabled
                }
            }
        }
        var nextCategories = config.categories
        if let patchedCategories = patch.categories {
            for toggle in patchedCategories {
                if let index = nextCategories.firstIndex(where: { $0.id == toggle.id }) {
                    nextCategories[index].enabled = toggle.enabled
                }
            }
        }
        let hex = String(revisionHistory.count + 1, radix: 16)
        let nextRev = String(repeating: "0", count: max(0, 64 - hex.count)) + hex
        config = JarvisProactiveConfig(
            paused: patch.paused ?? config.paused,
            monthlyBudgetDkk: patch.monthlyBudgetDkk ?? config.monthlyBudgetDkk,
            monthlyBudgetMaxDkk: config.monthlyBudgetMaxDkk,
            backgroundTurnsPerDay: patch.backgroundTurnsPerDay ?? config.backgroundTurnsPerDay,
            sources: nextSources,
            categories: nextCategories,
            suggestionScope: patch.suggestionScope ?? config.suggestionScope,
            newsFeeds: patch.newsFeeds ?? config.newsFeeds,
            brainInstructions: patch.brainInstructions ?? config.brainInstructions,
            revision: nextRev
        )
        revisionHistory.append(nextRev)
        return config
    }
}

private actor InboxCallRecorder {
    struct CloseCall: Equatable {
        let id: String
        let expectedSha: String
    }

    enum FeedbackBehavior {
        case successMissingSha(JarvisInboxItem)
        case conflict
        case pathMismatch(JarvisInboxItem)
    }

    private var openItems: [JarvisInboxItem]
    private var details: [String: JarvisInboxItemDetail]
    private var closeCopy = 1
    private var nextCloseOverridePath: String?
    private var nextCloseGate: AsyncGate?
    private var nextDetailHold: (detail: JarvisInboxItemDetail, gate: AsyncGate)?
    private var listHolds: [(items: [JarvisInboxItem], gate: AsyncGate)] = []
    private var nextListFailure: JarvisClientError?
    private var nextFeedbackBehavior: FeedbackBehavior?
    private var nextFeedbackGate: AsyncGate?
    private(set) var listCallCount = 0
    private(set) var detailCallCount = 0
    private(set) var closeCalls: [CloseCall] = []
    private(set) var feedbackCallCount = 0

    init(openItems: [JarvisInboxItem], details: [String: JarvisInboxItemDetail]) {
        self.openItems = openItems
        self.details = details
    }

    func setOpenItems(_ items: [JarvisInboxItem]) { openItems = items }
    func setDetail(id: String, detail: JarvisInboxItemDetail) { details[id] = detail }
    func setCloseCopy(_ copy: Int) { closeCopy = copy }
    func setNextCloseOverridePath(_ path: String?) { nextCloseOverridePath = path }
    func setNextCloseGate(_ gate: AsyncGate?) { nextCloseGate = gate }
    func setNextDetailHold(detail: JarvisInboxItemDetail, gate: AsyncGate) {
        nextDetailHold = (detail, gate)
    }
    func setNextListHold(items: [JarvisInboxItem], gate: AsyncGate) {
        listHolds.append((items, gate))
    }
    func setNextListFailure(_ error: JarvisClientError) { nextListFailure = error }
    func setNextFeedbackBehavior(_ behavior: FeedbackBehavior?) { nextFeedbackBehavior = behavior }
    func setNextFeedbackGate(_ gate: AsyncGate?) { nextFeedbackGate = gate }

    func fetchOpenItems(scope: JarvisInboxScope? = nil) async throws -> [JarvisInboxItem] {
        listCallCount += 1
        if !listHolds.isEmpty {
            let held = listHolds.removeFirst()
            await held.gate.enter()
            return held.items
        }
        if let failure = nextListFailure {
            nextListFailure = nil
            throw failure
        }
        guard let scope else { return openItems }
        return openItems.filter { $0.scope == scope }
    }

    func fetchDetail(id: String) async throws -> JarvisInboxItemDetail {
        detailCallCount += 1
        if let held = nextDetailHold {
            nextDetailHold = nil
            await held.gate.enter()
            return held.detail
        }
        guard let detail = details[id] else {
            throw JarvisNotesClientError.invalidResponse
        }
        return detail
    }

    func close(id: String, expectedSha: String) async throws -> JarvisInboxItemUpdate {
        if let gate = nextCloseGate {
            nextCloseGate = nil
            await gate.enter()
        }
        closeCalls.append(CloseCall(id: id, expectedSha: expectedSha))
        openItems.removeAll { $0.id == id }
        guard let current = details[id] else {
            throw JarvisNotesClientError.invalidResponse
        }
        let targetPath: String
        if let overridePath = nextCloseOverridePath {
            nextCloseOverridePath = nil
            targetPath = overridePath
        } else {
            let fileName = String(current.path.dropFirst("Inbox/".count))
            let stem = String(fileName.dropLast(".md".count))
            targetPath = "Inbox/Closed/\(stem)\(closeCopy > 1 ? " \(closeCopy)" : "").md"
        }
        let closedSummary = JarvisInboxItem(
            id: current.id, path: targetPath, title: current.title, excerpt: current.excerpt,
            scope: current.scope, date: current.date, closed: true, createdAt: current.createdAt,
            lastNudgedAt: current.lastNudgedAt, lastFeedback: current.lastFeedback,
            lastFeedbackAt: current.lastFeedbackAt
        )
        details[id] = JarvisInboxItemDetail(summary: closedSummary, sha: expectedSha, content: current.content)
        return JarvisInboxItemUpdate(item: closedSummary, sha: expectedSha, content: current.content)
    }

    func feedback(id: String, rating: JarvisInboxFeedback, expectedSha: String) async throws -> JarvisInboxItemUpdate {
        if let gate = nextFeedbackGate {
            nextFeedbackGate = nil
            await gate.enter()
        }
        feedbackCallCount += 1
        if let behavior = nextFeedbackBehavior {
            nextFeedbackBehavior = nil
            switch behavior {
            case .successMissingSha(let summary):
                if let index = openItems.firstIndex(where: { $0.id == id }) {
                    openItems[index] = summary
                }
                return JarvisInboxItemUpdate(item: summary, sha: nil, content: nil)
            case .conflict:
                throw JarvisNotesClientError.inboxConflict
            case .pathMismatch(let mismatched):
                return JarvisInboxItemUpdate(item: mismatched, sha: expectedSha, content: "Moved")
            }
        }
        guard let current = details[id] else {
            throw JarvisNotesClientError.invalidResponse
        }
        let updatedSummary = JarvisInboxItem(
            id: current.id, path: current.path, title: current.title, excerpt: current.excerpt,
            scope: current.scope, date: current.date, closed: current.closed, createdAt: current.createdAt,
            lastNudgedAt: current.lastNudgedAt, lastFeedback: rating, lastFeedbackAt: "2026-04-20T10:00:00Z"
        )
        if let index = openItems.firstIndex(where: { $0.id == id }) {
            openItems[index] = updatedSummary
        }
        details[id] = JarvisInboxItemDetail(summary: updatedSummary, sha: expectedSha, content: current.content)
        return JarvisInboxItemUpdate(item: updatedSummary, sha: expectedSha, content: current.content)
    }
}
