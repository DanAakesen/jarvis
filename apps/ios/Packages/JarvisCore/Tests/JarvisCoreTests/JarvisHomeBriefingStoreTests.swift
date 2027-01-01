import Foundation
import XCTest
@testable import JarvisCore

@MainActor
final class JarvisHomeBriefingStoreTests: XCTestCase {
    private let start = Date(timeIntervalSince1970: 1_800_000_000)
    private let clock = TestClock(Date(timeIntervalSince1970: 1_800_000_000))

    private func item(
        _ id: String, revision: String = "r1", expires: TimeInterval = 600, feedback: JarvisHomeBriefingItem.Feedback? = nil,
        seen: Bool? = nil
    ) -> JarvisHomeBriefingItem {
        JarvisHomeBriefingItem(
            id: id, revision: revision, headline: "Leave at 14:10 for \(id)", body: "Traffic is heavy, so leave at 14:10 to arrive.",
            highlights: ["14:10"], expiresAt: start.addingTimeInterval(expires), feedback: feedback, seen: seen
        )
    }

    private func briefing(
        _ items: [JarvisHomeBriefingItem], state: JarvisHomeBriefing.State = .ready, generated: TimeInterval = -60
    ) -> JarvisHomeBriefing {
        JarvisHomeBriefing(state: state, generatedAt: start.addingTimeInterval(generated), items: items)
    }

    private func makeStore(_ reader: FakeBriefingReader, sleeper: ManualSleeper? = nil) -> JarvisHomeBriefingStore {
        let clock = clock
        let store = sleeper.map { sleeper in
            JarvisHomeBriefingStore(now: { clock.value }, sleep: { try await sleeper.sleep($0) })
        } ?? JarvisHomeBriefingStore(now: { clock.value })
        store.connect(reader)
        return store
    }

    /// Lets the tasks the store started run, without waiting for real time.
    private func settle(until condition: () -> Bool) async {
        for _ in 0..<2_000 where !condition() { await Task.yield() }
    }

    // MARK: Reading

    func testTheBadgeCountsUnseenMessagesOnceTheServerHasAnswered() async {
        let reader = FakeBriefingReader(reads: [
            .success(.briefing(briefing([item("a"), item("b"), item("c", seen: true)]))),
        ])
        let store = makeStore(reader)
        XCTAssertNil(store.unseenCount, "no answer yet is not zero")
        await store.reload()
        XCTAssertEqual(store.unseenCount, 2)
        store.markSeen(store.items[0].ref)
        await settle { store.unseenCount == 1 }
        XCTAssertEqual(store.unseenCount, 1)
        store.disconnect()
        XCTAssertNil(store.unseenCount)
        XCTAssertEqual(briefing([item("a"), item("b", seen: true), item("old", expires: -1)]).unseenCount(at: start), 1)
        XCTAssertNil(briefing([], state: .unavailable).unseenCount(at: start))
    }

    func testTheReadAfterAFinishedLookIsOneSharedReadAndWaitsForAReadInFlight() async {
        let reader = FakeBriefingReader(reads: [
            .success(.briefing(briefing([item("a")], generated: -60))),
            .success(.briefing(briefing([item("a"), item("b")], generated: -10))),
        ])
        let store = makeStore(reader)
        await store.reloadAfterLook()
        let first = await reader.readCount
        XCTAssertEqual(first, 1, "with no read in flight the look costs one read, which every surface shares")
        XCTAssertEqual(store.items.map(\.id), ["a"])

        let held = FakeBriefingReader(
            reads: [
                .success(.briefing(briefing([item("a")], generated: -60))),
                .success(.briefing(briefing([item("a"), item("b")], generated: -10))),
            ],
            holdsReads: true
        )
        let other = makeStore(held)
        let earlier = Task { await other.reload() }
        await settle { other.isLoading }
        let after = Task { await other.reloadAfterLook() }
        for _ in 0..<50 { await Task.yield() }
        await held.openReads()
        await earlier.value
        await after.value
        let reads = await held.readCount
        XCTAssertEqual(reads, 2, "a read that may predate the look is awaited, then read again")
        XCTAssertEqual(other.items.map(\.id), ["a", "b"])

        other.disconnect()
        await other.reloadAfterLook()
        let idle = await held.readCount
        XCTAssertEqual(idle, 2, "no account, no read")
    }

    func testAnAcceptedBriefingFollowsTheReadRules() async {
        let reader = FakeBriefingReader(reads: [.success(.briefing(briefing([item("a")], generated: -60)))])
        let store = makeStore(reader)
        await store.reload()
        store.accept(briefing([item("a"), item("b")], generated: -20))
        XCTAssertEqual(store.items.map(\.id), ["a", "b"], "a newer returned briefing is adopted")
        store.accept(briefing([item("old")], generated: -3_600))
        XCTAssertEqual(store.items.map(\.id), ["a", "b"], "an older one never replaces a newer one")

        store.disconnect()
        store.accept(briefing([item("other")], generated: 0))
        XCTAssertTrue(store.items.isEmpty, "another account is never fed from a late answer")
    }

    func testReadKeepsServerOrderAndDropsExpiredMessages() async {
        let reader = FakeBriefingReader(reads: [.success(.briefing(briefing([item("b"), item("gone", expires: -5), item("a")])))])
        let store = makeStore(reader)
        await store.reload()
        XCTAssertEqual(store.items.map(\.id), ["b", "a"])
        XCTAssertEqual(store.phase, .ready)
        XCTAssertEqual(store.selected?.id, "b")
    }

    func testAnOlderAnswerNeverReplacesANewerOne() async {
        let reader = FakeBriefingReader(reads: [
            .success(.briefing(briefing([item("new")], generated: -60))),
            .success(.briefing(briefing([item("old")], generated: -3_600))),
        ])
        let store = makeStore(reader)
        await store.reload()
        await store.reload()
        XCTAssertEqual(store.items.map(\.id), ["new"])
    }

    func testEnsureReadsOnlyWhenTheCopyIsOld() async {
        let reader = FakeBriefingReader(reads: Array(repeating: .success(.briefing(briefing([item("a", expires: 7_200)]))), count: 3))
        let store = makeStore(reader)
        await store.ensure()
        await store.ensure()
        clock.advance(JarvisHomeBriefingStore.freshWithItems - 1)
        await store.ensure()
        let fresh = await reader.readCount
        XCTAssertEqual(fresh, 1)
        clock.advance(2)
        await store.ensure()
        let old = await reader.readCount
        XCTAssertEqual(old, 2)
    }

    func testARefusedFollowUpReadsAYoungCopyAgainAndOffersNothingUntilAnswered() async {
        let reader = FakeBriefingReader(reads: [
            .success(.briefing(briefing([item("a", expires: 3_000)]))),
            .failure(JarvisClientError.networkFailure),
            .success(.briefing(briefing([item("a", revision: "r2", expires: 3_000)], generated: -10))),
        ])
        let store = makeStore(reader)
        await store.reload()
        XCTAssertTrue(store.canFollowUp(store.items[0]))
        await store.reloadAfterRefusal()
        var reads = await reader.readCount
        XCTAssertEqual(reads, 2, "a young copy is read again")
        XCTAssertFalse(store.canFollowUp(store.items[0]), "offline, the refused copy is not offered")
        clock.advance(JarvisHomeBriefingStore.freshAfterFailure + 1)
        await store.ensure()
        reads = await reader.readCount
        XCTAssertEqual(reads, 3)
        XCTAssertEqual(store.items.map(\.revision), ["r2"])
        XCTAssertTrue(store.canFollowUp(store.items[0]))

        let limited = FakeBriefingReader(
            reads: [.success(.briefing(briefing([item("a", expires: 3_000)])))],
            seeing: [.failure(JarvisClientError.rateLimited(retryAfter: .seconds(120)))]
        )
        let held = makeStore(limited)
        await held.reload()
        held.markSeen(.init(id: "a", revision: "r1"))
        await held.settleSeen()
        await held.reloadAfterRefusal()
        reads = await limited.readCount
        XCTAssertEqual(reads, 1, "a wait the server named is kept")
        XCTAssertFalse(held.canFollowUp(held.items[0]))
    }

    func testARefusalInChatReadsAgainOnlyWhileThatMessageIsHeldAndKeepsTheChosenOne() async {
        let reader = FakeBriefingReader(reads: [
            .success(.briefing(briefing([item("a"), item("b")]))),
            .success(.briefing(briefing([item("a", revision: "r2"), item("b")], generated: -10))),
            .success(.briefing(briefing([item("a", revision: "r2"), item("b")], generated: -5))),
        ])
        let store = makeStore(reader)
        await store.reload()
        store.select(id: "b")
        let refused = JarvisHomeBriefingRef(id: "a", revision: "r1")

        await store.reloadAfterRefusal(of: refused)
        var reads = await reader.readCount
        XCTAssertEqual(reads, 2)
        XCTAssertEqual(store.items.map(\.revision), ["r2", "r1"])
        XCTAssertEqual(store.selected?.id, "b", "a newer choice is kept")

        await store.reloadAfterRefusal(of: refused)
        reads = await reader.readCount
        XCTAssertEqual(reads, 2, "the copy has moved on, so a repeated refusal reads nothing")

        await store.reloadAfterRefusal(of: nil)
        reads = await reader.readCount
        XCTAssertEqual(reads, 3, "a followed reply names no message")
    }

    func testAMessageLostByACallRefreshesHomeOnce() {
        final class Count { var value = 0 }
        let refreshes = Count()
        var refusal = JarvisHomeBriefingRefusal { refreshes.value += 1 }
        refusal.report(lost: false)
        XCTAssertEqual(refreshes.value, 0, "a call that still has its message asks for nothing")
        refusal.report(lost: true)
        refusal.report(lost: true)
        XCTAssertEqual(refreshes.value, 1, "a notice that stays up does not refresh again")

        refusal = JarvisHomeBriefingRefusal { refreshes.value += 1 }
        refusal.report(lost: true)
        XCTAssertEqual(refreshes.value, 2, "the next call's message is its own")
    }

    func testUnavailableKeepsWhatIsStillTrueAndSaysSo() async {
        let reader = FakeBriefingReader(reads: [
            .success(.briefing(briefing([item("a", expires: 3_000)]))),
            .success(.briefing(briefing([], state: .unavailable, generated: 0))),
        ])
        let store = makeStore(reader)
        await store.reload()
        await store.reload()
        XCTAssertEqual(store.items.map(\.id), ["a"])
        XCTAssertEqual(store.failure, .error)
        XCTAssertTrue(store.isShowingOldItems)
    }

    func testEmptyUnavailableAndOlderServerStayDistinct() async {
        let empty = makeStore(FakeBriefingReader(reads: [.success(.briefing(briefing([], state: .empty)))]))
        await empty.reload()
        XCTAssertEqual(empty.phase, .empty)
        XCTAssertTrue(empty.isConfirmedEmpty)
        XCTAssertEqual(empty.widgetSection().value?.state, .empty)
        let unavailable = makeStore(FakeBriefingReader(reads: [.success(.briefing(briefing([], state: .unavailable)))]))
        await unavailable.reload()
        XCTAssertEqual(unavailable.phase, .unavailable)
        let older = makeStore(FakeBriefingReader(reads: [.success(.olderServer)]))
        await older.reload()
        XCTAssertEqual(older.phase, .failed(.olderServer))
        XCTAssertEqual(older.widgetSection().value?.state, .olderServer)
        XCTAssertEqual(makeStore(FakeBriefingReader()).phase, .loading)
    }

    func testAFailedReadKeepsOldMessagesAndNeverFakesAnEmptyBriefing() async {
        let reader = FakeBriefingReader(reads: [
            .success(.briefing(briefing([item("a", expires: 3_000)]))),
            .failure(JarvisClientError.networkFailure),
        ])
        let store = makeStore(reader)
        await store.reload()
        await store.reload()
        XCTAssertEqual(store.items.map(\.id), ["a"])
        XCTAssertEqual(store.failure, .offline)

        let cold = makeStore(FakeBriefingReader(reads: [.failure(JarvisClientError.responseDecodingFailure)]))
        await cold.reload()
        XCTAssertEqual(cold.phase, .failed(.error))
        XCTAssertEqual(cold.widgetSection().status, .error)
        XCTAssertNil(cold.widgetSection().value)
    }

    // MARK: Paging and the eye

    func testASwipedMessageStaysThroughAReorderAndOnlyItIsContinuedAndMarked() async throws {
        let reader = FakeBriefingReader(reads: [pair(-60, ["a", "b", "c"]), pair(-40, ["c", "a", "b"])])
        let store = store(reader, defaults: nil)
        await store.beginVisit()
        XCTAssertEqual(store.selected?.id, "a")
        store.select(id: "b")
        await store.reload()
        XCTAssertEqual(store.items.map(\.id), ["c", "a", "b"])
        XCTAssertEqual(store.selected?.id, "b")
        XCTAssertEqual(store.selectedIndex, 2)

        // Continue and Voice take what is selected, and so does the eye.
        let shown = try XCTUnwrap(store.selected)
        XCTAssertTrue(store.canFollowUp(shown))
        XCTAssertEqual(shown.ref, ref("b"))
        var publishes = 0
        store.onChange = { publishes += 1 }
        store.markSeen(shown.ref)
        await store.settleSeen()
        let seen = await reader.seen
        XCTAssertEqual(seen, [ref("b")])
        XCTAssertEqual(store.seenState(of: ref("b")), .seen)
        XCTAssertEqual(store.seenState(of: ref("a")), .unseen)
        XCTAssertEqual(store.selected?.id, "a", "the last one leaves for the one before it")
        XCTAssertEqual(store.pages.map(\.id), ["c", "a"])
        XCTAssertEqual(store.items.map(\.id), ["c", "a", "b"], "the server's list itself is untouched")
    }

    func testNothingButTheEyeMarksAMessageSeen() async {
        let reader = FakeBriefingReader(reads: [pair(), pair(), pair()])
        let store = store(reader, defaults: nil)
        await store.beginVisit()
        store.select(id: "b")
        store.step(1)
        await store.focus(ref("b"))
        clock.advance(60)
        _ = store.widgetSection()
        _ = store.watchBriefing(sentAt: start)
        await store.beginVisit()
        await store.refreshAfterSeen()
        await store.settleSeen()
        let seen = await reader.seen
        XCTAssertEqual(seen, [])
        XCTAssertEqual(store.seenState(of: ref("b")), .unseen)
    }

    func testAProactiveFindingMarkedSeenNeverMarksAHomeMessageWithTheSameID() async throws {
        let body = #"{"state":"ready","generatedAt":"2027-01-15T07:00:00Z","items":[{"id":"a","revision":"r1","headline":"Leave at 14:10","body":"Leave at 14:10 now.","highlights":["14:10"],"expiresAt":"2030-01-01T00:00:00Z","feedback":null,"seen":false}]}"#
        let transport = RecordingTransport(body: body)
        let client = try apiClient(transport)
        let clock = clock
        let store = JarvisHomeBriefingStore(now: { clock.value })
        store.connect(JarvisHomeBriefingClient(client: client))
        await store.reload()
        // The finding has its own read state on its own route. This answer is not a finding, so only the request counts.
        _ = try? await JarvisProactiveClient(client: client).apply(.seen, to: "a")
        await store.refreshAfterSeen()
        XCTAssertEqual(store.seenState(of: ref("a")), .unseen)
        let sent = await transport.sent
        XCTAssertEqual(sent.map(\.url.path), ["/api/home/briefing", "/api/proactive/items/a/feedback"])
    }

    func testTheEyeConfirmsOnlyOnSuccessAndAFailureCanBeRetried() async {
        let reader = FakeBriefingReader(
            reads: [pair()],
            seeing: [.failure(JarvisClientError.networkFailure), .failure(JarvisClientError.notOwner)])
        let store = store(reader, defaults: nil)
        await store.reload()
        store.markSeen(ref("a"))
        XCTAssertEqual(store.seenState(of: ref("a")), .saving, "not confirmed before the server answers")
        await store.settleSeen()
        XCTAssertEqual(store.seenState(of: ref("a")), .failed)
        XCTAssertEqual(store.notice, .saveFailed)

        store.markSeen(ref("a"))
        XCTAssertNil(store.notice)
        await store.settleSeen()
        XCTAssertEqual(store.seenState(of: ref("a")), .failed, "refused for good, and the eye can still try")

        store.markSeen(ref("a"))
        await store.settleSeen()
        XCTAssertEqual(store.seenState(of: ref("a")), .seen)
        XCTAssertNil(store.notice)
        store.markSeen(ref("a"))
        await store.settleSeen()
        let seen = await reader.seen
        XCTAssertEqual(seen.count, 3, "a confirmed message is not sent again")
    }

    func testAnAnswerWithoutTheSeenFieldTakesNothingBack() async {
        let (defaults, suite) = seenDefaults()
        defer { defaults.removePersistentDomain(forName: suite) }
        let elsewhere = briefing([item("a", expires: 3_000, seen: true), item("b", expires: 3_000, seen: false)])
        let reader = FakeBriefingReader(reads: [.success(.briefing(elsewhere)), pair(-10, ["a", "c"])])
        let first = store(reader, defaults: defaults)
        await first.reload()
        XCTAssertEqual(first.seenState(of: ref("a")), .seen, "another device marked it")

        // The answer to "look again" carries no seen field.
        first.accept(briefing([item("a", expires: 3_000), item("c", expires: 3_000)], generated: -20))
        XCTAssertEqual(first.seenState(of: ref("a")), .seen)
        XCTAssertEqual(first.seenState(of: ref("a", "r2")), .unseen, "a replacement starts unseen")
        await first.ensure()
        let reads = await reader.readCount
        XCTAssertEqual(reads, 2, "what the new message is read with the next read")
        XCTAssertEqual(first.seenState(of: ref("a")), .seen)

        // Kept across a restart, for this sign-in only.
        let back = store(FakeBriefingReader(), defaults: defaults)
        XCTAssertEqual(back.seenState(of: ref("a")), .seen)
        back.signOut()
        back.connect(FakeBriefingReader())
        XCTAssertEqual(back.seenState(of: ref("a")), .unseen)
    }

    func testTheLastSeenLeavesACaughtUpCardThatNeverRepeatsItThroughReopening() async throws {
        let (defaults, suite) = seenDefaults()
        defer { defaults.removePersistentDomain(forName: suite) }
        let one = briefing([item("a", expires: 3_000, seen: false)])
        let read = Result<JarvisHomeBriefingClient.Reading, Error>.success(.briefing(one))
        let reader = FakeBriefingReader(reads: [read, read, read])
        let first = store(reader, defaults: defaults)
        await first.beginVisit()
        first.markSeen(ref("a"))
        await first.settleSeen()
        XCTAssertEqual(first.phase, .caughtUp)
        XCTAssertNil(first.selected, "nothing to eye, continue or speak about")
        await first.beginVisit()
        await first.reload()
        XCTAssertEqual(first.phase, .caughtUp)

        let section = first.widgetSection()
        XCTAssertEqual(JarvisHomeBriefingWidgetData.resolve(section, now: start), .empty)
        XCTAssertEqual(JarvisBriefingSlide.at(start, section: section, rotation: nil).content, .empty)
        let watch = first.watchBriefing(sentAt: start)
        XCTAssertEqual(watch.messages(at: start), [])
        XCTAssertEqual(watch.page(opened: nil, now: start), .allSeen)
        guard case .current(let opened) = watch.page(opened: ref("a"), now: start) else {
            return XCTFail("A page opened on it is never told it is gone")
        }
        XCTAssertTrue(opened.isSeen)

        // Reopening the app: the server still sends it, now flagged.
        let again = FakeBriefingReader(reads: [.success(.briefing(briefing([item("a", expires: 3_000, seen: true)])))])
        let second = store(again, defaults: defaults)
        await second.reload()
        XCTAssertEqual(second.phase, .caughtUp)
    }

    func testAMessagePIRevisesIsUnreadAgain() async {
        let revised = briefing([item("a", revision: "r2", expires: 3_000, seen: false)], generated: -20)
        let reader = FakeBriefingReader(reads: [pair(-60, ["a"]), .success(.briefing(revised))])
        let store = store(reader, defaults: nil)
        await store.reload()
        store.markSeen(ref("a"))
        await store.settleSeen()
        XCTAssertEqual(store.phase, .caughtUp)
        await store.reload()
        XCTAssertEqual(store.phase, .ready)
        XCTAssertEqual(store.selected?.ref, ref("a", "r2"))
        XCTAssertEqual(store.seenState(of: ref("a", "r2")), .unseen)
    }

    func testAFailedWriteKeepsTheMessageAndAReceiptAfterASwipeKeepsHisPlace() async {
        let reader = FakeBriefingReader(
            reads: [pair(-60, ["a", "b", "c"])], seeing: [.failure(JarvisClientError.networkFailure)])
        let store = store(reader, defaults: nil)
        await store.reload()
        store.markSeen(ref("a"))
        await store.settleSeen()
        XCTAssertEqual(store.selected?.id, "a")
        XCTAssertEqual(store.pages.map(\.id), ["a", "b", "c"])
        XCTAssertEqual(store.seenState(of: ref("a")), .failed)

        // He swipes on while the retry is on its way.
        await reader.beforeNextAnswer { store.select(id: "c") }
        store.markSeen(ref("a"))
        await store.settleSeen()
        XCTAssertEqual(store.selected?.id, "c")
        XCTAssertEqual(store.pages.map(\.id), ["b", "c"])
    }

    func testATapOnASeenMessageOpensThatExactOneUntilItsEyeOrLeaving() async {
        let marked = briefing([item("a", expires: 3_000, seen: true), item("b", expires: 3_000, seen: false)])
        let read = Result<JarvisHomeBriefingClient.Reading, Error>.success(.briefing(marked))
        let reader = FakeBriefingReader(reads: [read, read, read, read])
        let store = store(reader, defaults: nil)
        await store.reload()
        XCTAssertEqual(store.pages.map(\.id), ["b"])

        await store.focus(ref("a"))
        XCTAssertEqual(store.selected?.ref, ref("a"))
        XCTAssertNil(store.notice, "never reported gone")
        XCTAssertEqual(store.seenState(of: ref("a")), .seen)
        XCTAssertTrue(store.selected.map(store.canFollowUp) ?? false)
        store.markSeen(ref("a"))
        XCTAssertEqual(store.selected?.id, "b")
        XCTAssertEqual(store.pages.map(\.id), ["b"])

        await store.focus(ref("a"))
        store.endVisit()
        XCTAssertEqual(store.pages.map(\.id), ["b"])
        await store.focus(ref("dismissed"))
        XCTAssertEqual(store.selected?.id, "b", "a message that is gone never opens a seen one")
        XCTAssertEqual(store.notice, .gone)
        await store.settleSeen()
        let seen = await reader.seen
        XCTAssertEqual(seen, [], "opening and leaving send nothing")
    }

    /// A recorded Seen moves every surface on to what Dan has not seen.
    func testTheEyeMovesHomeTheWidgetAndTheWatchOnToTheNextUnread() async {
        let reader = FakeBriefingReader(reads: [pair()])
        let store = store(reader, defaults: nil)
        await store.beginVisit()
        store.markSeen(ref("a"))
        await store.settleSeen()
        XCTAssertEqual(store.selected?.id, "b")
        guard case .content(let widget, _) = JarvisHomeBriefingWidgetData.resolve(store.widgetSection(), now: start) else {
            return XCTFail("Expected the unread message")
        }
        XCTAssertEqual(widget.entries.map(\.id), ["b"])
        XCTAssertEqual(store.watchBriefing(sentAt: start).messages(at: start).map(\.ref.id), ["b"])
    }

    /// The card's swipe rule, with one message and with several.
    func testASwipeTurnsPastAQuarterOrWithAFlickAndSpringsBackWhereNothingFollows() {
        typealias Paging = JarvisHomeBriefingPaging
        func travel(_ translation: Double, count: Int, scale: Double = 1, reduceMotion: Bool = false) -> Double {
            Paging.travel(translation, index: 0, count: count, motionScale: scale, reduceMotion: reduceMotion)
        }
        for translation in [-200.0, 200] {
            XCTAssertEqual(travel(translation, count: 1), translation / Paging.endResistance)
            XCTAssertNil(Paging.turn(translation, velocity: translation * 10, width: 320, index: 0, count: 1))
        }
        XCTAssertEqual(travel(-90, count: 3), -90)
        XCTAssertEqual(travel(90, count: 3), 30, "nothing before the first")
        XCTAssertEqual(travel(-90, count: 3, scale: 0), 0, "Jarvis Motion off")
        XCTAssertEqual(travel(-90, count: 3, reduceMotion: true), 0)
        XCTAssertEqual(Paging.turn(-90, velocity: 0, width: 320, index: 0, count: 3), 1)
        XCTAssertEqual(Paging.turn(90, velocity: 0, width: 320, index: 1, count: 3), 0)
        XCTAssertEqual(Paging.turn(-20, velocity: -900, width: 320, index: 0, count: 3), 1, "a flick")
        XCTAssertNil(Paging.turn(-70, velocity: -100, width: 320, index: 0, count: 3), "short and slow")
        XCTAssertNil(Paging.turn(-200, velocity: 900, width: 320, index: 0, count: 3), "flicked back")
        XCTAssertNil(Paging.turn(90, velocity: 0, width: 320, index: 0, count: 3), "no wrap")
        XCTAssertNil(Paging.turn(-90, velocity: 0, width: 320, index: 2, count: 3), "no wrap")
    }

    // MARK: Expiry and selection

    func testExpiryDropsMessagesInOrderAndPublishes() async {
        let reader = FakeBriefingReader(reads: [.success(.briefing(briefing([item("a", expires: 300), item("b", expires: 900)])))])
        let store = makeStore(reader)
        var publishes = 0
        store.onChange = { publishes += 1 }
        await store.reload()
        let afterRead = publishes
        clock.advance(301)
        store.expire()
        XCTAssertEqual(store.items.map(\.id), ["b"])
        XCTAssertEqual(store.selected?.id, "b")
        XCTAssertGreaterThan(publishes, afterRead)
        clock.advance(700)
        store.expire()
        XCTAssertEqual(store.items, [])
        XCTAssertFalse(store.isConfirmedEmpty, "messages that ran out are not an empty answer of the server")
        XCTAssertEqual(store.phase, .unconfirmed, "the card never says \"nothing for Home\" before the server has")
        XCTAssertEqual(store.widgetSection().value?.state, .ready)
        XCTAssertEqual(store.widgetSection().value?.entries, [])
        XCTAssertTrue(store.isReadAfterLastExpiryScheduled)
        store.disconnect()
        XCTAssertFalse(store.isReadAfterLastExpiryScheduled)
    }

    func testTheLastExpiryAllowsOneSharedReadThatConfirmsTheBriefing() async {
        let reader = FakeBriefingReader(reads: [
            .success(.briefing(briefing([item("a", expires: 300)]))), .success(.briefing(briefing([], state: .empty, generated: 0))),
        ])
        let store = makeStore(reader)
        await store.reload()
        clock.advance(301)
        store.expire()
        XCTAssertEqual(store.readAfterLastExpiryDelay(), 0.005, accuracy: 0.001, "the freshness window is already over")
        async let first: Void = store.ensure()
        async let second: Void = store.ensure()
        _ = await (first, second)
        let reads = await reader.readCount
        XCTAssertEqual(reads, 2, "one more read, shared")
        XCTAssertTrue(store.isConfirmedEmpty)
        XCTAssertEqual(store.widgetSection().value?.state, .empty)
        let seen = await reader.seen
        XCTAssertTrue(seen.isEmpty, "nothing is generated or sent")
    }

    func testTheReadAfterTheLastExpiryWaitsForTheServersRetryAfter() async {
        let reader = FakeBriefingReader(reads: [
            .success(.briefing(briefing([item("a", expires: 30)]))),
            .failure(JarvisClientError.rateLimited(retryAfter: .seconds(120))),
            .success(.briefing(briefing([], state: .empty, generated: 0))),
        ])
        let store = makeStore(reader)
        await store.reload()
        clock.advance(10)
        await store.reload()
        XCTAssertTrue(store.isHeld)
        clock.advance(21)
        store.expire()
        XCTAssertEqual(store.readAfterLastExpiryDelay(), 99.005, accuracy: 0.001, "waits until the named wait is over")
        await store.ensure()
        await store.reload()
        var reads = await reader.readCount
        XCTAssertEqual(reads, 2, "no read while the server asks the app to wait, the owner's retry included")
        XCTAssertFalse(store.isConfirmedEmpty)
        XCTAssertEqual(store.phase, .unconfirmed)
        clock.advance(100)
        await store.ensure()
        reads = await reader.readCount
        XCTAssertEqual(reads, 3)
        XCTAssertTrue(store.isConfirmedEmpty)
        XCTAssertEqual(store.phase, .empty)
    }

    func testTheScheduledReadAfterTheLastExpiryRunsOnceAndOnlyAfterItsDelay() async {
        let sleeper = ManualSleeper()
        let reader = FakeBriefingReader(reads: [
            .success(.briefing(briefing([item("a", expires: 30)]))), .success(.briefing(briefing([], state: .empty, generated: 0))),
        ])
        let store = makeStore(reader, sleeper: sleeper)
        await store.reload()
        await settle { sleeper.waits.count == 1 }
        XCTAssertEqual(sleeper.waits, [30], "the expiry timer of the one message")
        clock.advance(31)
        store.expire()
        await settle { sleeper.waits.count == 2 }
        XCTAssertEqual(sleeper.waits.last ?? 0, 29.005, accuracy: 0.001, "the read after the last expiry waits out the quiet minute")
        XCTAssertEqual(store.phase, .unconfirmed)

        // Woken before the quiet minute is over, the read waits for what is left instead of going out.
        sleeper.fire(1)
        await settle { sleeper.waits.count == 3 }
        XCTAssertEqual(sleeper.waits.last ?? 0, 29.005, accuracy: 0.001)
        var reads = await reader.readCount
        XCTAssertEqual(reads, 1)

        clock.advance(30)
        sleeper.fire(2)
        await settle { store.phase == .empty && sleeper.waits.count >= 4 }
        reads = await reader.readCount
        XCTAssertEqual(reads, 2)
        XCTAssertEqual(store.phase, .empty)
        XCTAssertFalse(store.isReadAfterLastExpiryScheduled)
        XCTAssertEqual(sleeper.waits.count, 4, "no polling: the only new timer is the one that ends the empty answer")
        XCTAssertEqual(sleeper.waits.last ?? 0, JarvisWidgetPolicy.staleAfter(.briefing) + 0.005, accuracy: 0.001)
    }

    func testARetryAfterThatArrivesWhileWaitingMovesTheScheduledRead() async {
        let sleeper = ManualSleeper()
        let reader = FakeBriefingReader(reads: [
            .success(.briefing(briefing([item("a", expires: 30)]))),
            .failure(JarvisClientError.rateLimited(retryAfter: .seconds(300))),
            .success(.briefing(briefing([], state: .empty, generated: 0))),
        ])
        let store = makeStore(reader, sleeper: sleeper)
        await store.reload()
        await settle { sleeper.waits.count == 1 }
        clock.advance(31)
        store.expire()
        await settle { sleeper.waits.count == 2 }
        let first = 1
        clock.advance(40)
        await store.reload()
        XCTAssertTrue(store.isHeld)
        XCTAssertEqual(store.phase, .failed(.error))
        await settle { sleeper.waits.count == 4 }
        sleeper.fire(first)
        await Task.yield()
        var reads = await reader.readCount
        XCTAssertEqual(reads, 2, "the earlier timer was replaced and sends nothing")
        clock.advance(301)
        sleeper.fireAll()
        await settle { store.phase == .empty && store.holdUntil == nil }
        reads = await reader.readCount
        XCTAssertEqual(reads, 3)
        XCTAssertFalse(store.isHeld)
        XCTAssertNil(store.holdUntil)
    }

    func testRetryStaysOffUnderARetryAfterAndTheCardRecoversOnceWhenItEnds() async {
        let sleeper = ManualSleeper()
        let reader = FakeBriefingReader(reads: [
            .failure(JarvisClientError.rateLimited(retryAfter: .seconds(120))),
            .success(.briefing(briefing([], state: .empty, generated: 0))),
        ])
        let store = makeStore(reader, sleeper: sleeper)
        await store.reload()
        XCTAssertEqual(store.phase, .failed(.error))
        XCTAssertTrue(store.isHeld, "the card disables Retry and says why")
        XCTAssertEqual(store.holdUntil, start.addingTimeInterval(120))
        XCTAssertTrue(store.isHoldReleaseScheduled)
        XCTAssertTrue(store.isReadAfterLastExpiryScheduled)
        await store.reload()
        await store.ensure()
        var reads = await reader.readCount
        XCTAssertEqual(reads, 1, "nothing is sent during the wait")
        await settle { sleeper.waits.count == 2 }

        clock.advance(121)
        sleeper.fireAll()
        await settle { store.phase == .empty && store.holdUntil == nil }
        reads = await reader.readCount
        XCTAssertEqual(reads, 2, "one read when the wait is over")
        XCTAssertFalse(store.isHeld)
        XCTAssertNil(store.holdUntil)
        XCTAssertFalse(store.isHoldReleaseScheduled)
    }

    func testSigningOutCancelsTheWaitAndTheScheduledRead() async {
        let sleeper = ManualSleeper()
        let reader = FakeBriefingReader(reads: [.failure(JarvisClientError.rateLimited(retryAfter: .seconds(120)))])
        let store = makeStore(reader, sleeper: sleeper)
        await store.reload()
        await settle { sleeper.waits.count == 2 }
        store.disconnect()
        XCTAssertFalse(store.isHoldReleaseScheduled)
        XCTAssertFalse(store.isReadAfterLastExpiryScheduled)
        XCTAssertNil(store.holdUntil)
        clock.advance(200)
        sleeper.fireAll()
        await Task.yield()
        let reads = await reader.readCount
        XCTAssertEqual(reads, 1, "a timer of the old account never reads for the next one")
    }

    func testARateLimitOnTheAutomaticReadExtendsTheWaitButNeverArmsAnotherRead() async {
        let sleeper = ManualSleeper()
        let reader = FakeBriefingReader(reads: [
            .success(.briefing(briefing([item("a", expires: 30)]))),
            .failure(JarvisClientError.rateLimited(retryAfter: .seconds(90))),
            .success(.briefing(briefing([], state: .empty, generated: 0))),
        ])
        let store = makeStore(reader, sleeper: sleeper)
        await store.reload()
        await settle { sleeper.waits.count == 1 }
        clock.advance(31)
        store.expire()
        await settle { sleeper.waits.count == 2 }
        XCTAssertTrue(store.isReadAfterLastExpiryScheduled)

        clock.advance(30)
        sleeper.fire(1)
        await settle { store.isHeld }
        var reads = await reader.readCount
        XCTAssertEqual(reads, 2, "the one automatic read went out")
        XCTAssertEqual(store.holdUntil, start.addingTimeInterval(61 + 90), "the named wait is kept")
        XCTAssertEqual(store.phase, .failed(.error))
        XCTAssertFalse(store.isReadAfterLastExpiryScheduled, "a 429 on the automatic read arms no other read")
        await settle { sleeper.waits.count == 3 }
        XCTAssertEqual(sleeper.waits.last ?? 0, 90.005, accuracy: 0.001, "only the release of Retry is timed")

        clock.advance(91)
        sleeper.fire(2)
        await settle { !store.isHeld && store.holdUntil == nil }
        reads = await reader.readCount
        XCTAssertEqual(reads, 2, "nothing is read when the wait ends")
        XCTAssertEqual(sleeper.waits.count, 3, "no loop: nothing else was scheduled")
        XCTAssertFalse(store.isHoldReleaseScheduled)
        XCTAssertFalse(store.isReadAfterLastExpiryScheduled)

        await store.reload()
        reads = await reader.readCount
        XCTAssertEqual(reads, 3, "Retry works again once the wait is over")
        XCTAssertEqual(store.phase, .empty)
    }

    func testTheLastMessageRunningOutDuringAWaitIsUnconfirmedOnTheTimerPathAndAFailedRecoveryIsAFailure() async {
        let sleeper = ManualSleeper()
        let reader = FakeBriefingReader(reads: [
            .success(.briefing(briefing([item("a", expires: 30)]))),
            .failure(JarvisClientError.rateLimited(retryAfter: .seconds(120))),
            .failure(JarvisClientError.rateLimited(retryAfter: .seconds(60))),
        ])
        let store = makeStore(reader, sleeper: sleeper)
        await store.reload()
        await settle { sleeper.waits.count == 1 }
        clock.advance(10)
        await store.reload()
        XCTAssertEqual(store.phase, .ready, "the old message is still true and is shown with the issue line")
        XCTAssertEqual(store.failure, .error)
        await settle { sleeper.waits.count == 3 }
        // The expiry and Retry timers run in separate tasks and can register in either order.
        let waits = sleeper.waits
        XCTAssertEqual(waits.count, 3)
        guard let expiry = waits.indices.dropFirst().first(where: { abs(waits[$0] - 20) <= 0.001 }) else {
            return XCTFail("Expected the message expiry timer after 20 seconds, got \(waits)")
        }
        XCTAssertTrue(waits.contains { abs($0 - 120.005) <= 0.001 }, "Retry stays held for the full wait")

        clock.advance(21)
        sleeper.fire(expiry)
        await settle { store.items.isEmpty }
        XCTAssertEqual(store.phase, .unconfirmed, "nothing is left that the earlier failure could be about")
        XCTAssertEqual(store.failure, .error, "the failure itself is kept")
        XCTAssertTrue(store.isHeld, "Retry stays off and the card says why")
        XCTAssertEqual(store.holdUntil, start.addingTimeInterval(130))
        await settle { sleeper.waits.count == 4 }
        var reads = await reader.readCount
        XCTAssertEqual(reads, 2)

        // The one automatic read is itself refused: that is a failure again, and it arms nothing.
        clock.advance(120)
        sleeper.fire(3)
        await settle { store.phase == .failed(.error) }
        reads = await reader.readCount
        XCTAssertEqual(reads, 3)
        XCTAssertFalse(store.isReadAfterLastExpiryScheduled)
        XCTAssertTrue(store.isHeld)
    }

    func testAnOfflineFailureKeepsItsOwnReportWhenTheLastMessageRunsOut() async {
        let reader = FakeBriefingReader(reads: [
            .success(.briefing(briefing([item("a", expires: 30)]))), .failure(JarvisClientError.networkFailure),
        ])
        let store = makeStore(reader)
        await store.reload()
        clock.advance(10)
        await store.reload()
        XCTAssertFalse(store.isHeld)
        clock.advance(21)
        store.expire()
        XCTAssertEqual(store.phase, .failed(.offline), "no wait was asked for, so the offline report stays")
    }

    func testAConfirmedEmptyAnswerLapsesOnceWithoutReadingAndANewAnswerStartsItAgain() async {
        let sleeper = ManualSleeper()
        let reader = FakeBriefingReader(reads: [
            .success(.briefing(briefing([], state: .empty))), .success(.briefing(briefing([], state: .empty, generated: 0))),
        ])
        let store = makeStore(reader, sleeper: sleeper)
        var changes = 0
        store.onChange = { changes += 1 }
        let limit = JarvisWidgetPolicy.staleAfter(.briefing)
        await store.reload()
        await settle { sleeper.waits.count == 1 }
        XCTAssertEqual(store.phase, .empty)
        XCTAssertEqual(sleeper.waits.first ?? 0, limit + 0.005, accuracy: 0.001)
        XCTAssertTrue(store.isConfirmationLapseScheduled)
        let published = changes

        // Woken early, the timer waits for what is left; the card is not invalidated before the limit.
        clock.advance(1_000)
        sleeper.fire(0)
        await settle { sleeper.waits.count == 2 }
        XCTAssertEqual(sleeper.waits.last ?? 0, limit - 1_000 + 0.005, accuracy: 0.001)
        XCTAssertEqual(store.phase, .empty)
        XCTAssertEqual(changes, published)

        clock.advance(801)
        sleeper.fire(1)
        await settle { store.confirmationLapsed }
        XCTAssertEqual(store.phase, .unconfirmed, "the old empty answer is no longer drawn as empty")
        XCTAssertEqual(changes, published + 1, "the invalidation is published once")
        XCTAssertFalse(store.isConfirmationLapseScheduled)
        var reads = await reader.readCount
        XCTAssertEqual(reads, 1, "ending the empty answer reads nothing")
        XCTAssertEqual(sleeper.waits.count, 2, "no polling")

        await store.reload()
        reads = await reader.readCount
        XCTAssertEqual(reads, 2)
        XCTAssertEqual(store.phase, .empty, "a new answer of the server confirms it again")
        XCTAssertTrue(store.isConfirmationLapseScheduled)
    }

    func testANewAnswerOrSigningOutCancelsTheTimerOfTheOldEmptyAnswer() async {
        let sleeper = ManualSleeper()
        let reader = FakeBriefingReader(reads: [
            .success(.briefing(briefing([], state: .empty))), .success(.briefing(briefing([], state: .empty, generated: 0))),
        ])
        let store = makeStore(reader, sleeper: sleeper)
        await store.reload()
        await settle { sleeper.waits.count == 1 }
        clock.advance(100)
        await store.reload()
        await settle { sleeper.waits.count == 2 }

        clock.advance(1_750)
        sleeper.fire(0)
        await Task.yield()
        XCTAssertFalse(store.confirmationLapsed, "the replaced timer does not end the newer answer")
        XCTAssertEqual(store.phase, .empty)
        sleeper.fire(1)
        await settle { sleeper.waits.count == 3 }
        XCTAssertFalse(store.confirmationLapsed, "woken early, the live timer waits for what is left")

        store.disconnect()
        XCTAssertFalse(store.isConfirmationLapseScheduled)
        clock.advance(500)
        sleeper.fireAll()
        await Task.yield()
        XCTAssertFalse(store.confirmationLapsed)
        let reads = await reader.readCount
        XCTAssertEqual(reads, 2)
    }

    func testEmptyIsOnlyAFreshConfirmedAnswerAndAnEmptiedBriefingIsConfirmedByTheServer() async {
        let reader = FakeBriefingReader(reads: [
            .success(.briefing(briefing([], state: .empty))),
            .success(.briefing(briefing([item("a", expires: 4_000)], generated: -10))),
            .success(.briefing(briefing([], state: .empty, generated: -5))),
        ])
        let store = makeStore(reader)
        await store.reload()
        XCTAssertEqual(store.phase, .empty)
        clock.advance(JarvisWidgetPolicy.staleAfter(.briefing) + 1)
        XCTAssertEqual(store.phase, .unconfirmed, "an old confirmation is not drawn as empty, like the widget")

        await store.reload()
        XCTAssertEqual(store.phase, .ready)
        await store.reload()
        XCTAssertEqual(store.phase, .empty, "the server's own answer left nothing to show")
        XCTAssertEqual(store.widgetSection().value?.state, .empty)
    }

    func testStepStopsAtTheEndsAndSelectionSurvivesAReplacement() async {
        let reader = FakeBriefingReader(reads: [
            .success(.briefing(briefing([item("a"), item("b"), item("c")], generated: -60))),
            .success(.briefing(briefing([item("x"), item("c"), item("b")], generated: -30))),
        ])
        let store = makeStore(reader)
        await store.reload()
        store.step(-1)
        XCTAssertEqual(store.selected?.id, "a")
        store.step(1)
        store.step(1)
        store.step(1)
        XCTAssertEqual(store.selected?.id, "c")
        store.select(id: "b")
        await store.reload()
        XCTAssertEqual(store.selected?.id, "b")
        XCTAssertEqual(JarvisHomeBriefingSelection.step(from: 0, by: -1, count: 3), 2)
        XCTAssertEqual(JarvisHomeBriefingSelection.reselect([item("a")], id: "zzz", index: 5), "a")
        XCTAssertNil(JarvisHomeBriefingSelection.reselect([], id: nil, index: 0))
    }

    func testAccentsAreTwoAtMostHeadlineFirst() {
        let value = JarvisHomeBriefingItem(
            id: "a", revision: "r", headline: "Leave at 14:10", body: "Then 15:00 and 16:00 follow, 14:10 again.",
            highlights: ["14:10", "15:00", "16:00"], expiresAt: start
        )
        let runs = JarvisHomeBriefingSelection.accents(for: value)
        XCTAssertEqual(runs.headline.filter(\.isAccent).map(\.text), ["14:10"])
        XCTAssertEqual(runs.body.filter(\.isAccent).map(\.text), ["15:00"])
        XCTAssertEqual((runs.headline + runs.body).map(\.text).joined(), value.headline + value.body)
    }

    // MARK: Start (#2690)

    func testTheFirstReadSentAsTheAccountConnectsIsTheOneLaterAsksShare() async {
        let reader = FakeBriefingReader(reads: [pair()], holdsReads: true)
        let store = makeStore(reader)
        store.prefetch()
        XCTAssertTrue(store.isLoading, "on its way before any surface asks")
        let first = Task { await store.ensure() }
        let second = Task { await store.reload() }
        for _ in 0..<50 { await Task.yield() }
        await reader.openReads()
        await first.value
        await second.value
        let reads = await reader.readCount
        XCTAssertEqual(reads, 1)
        XCTAssertEqual(store.items.map(\.id), ["a", "b"])
        clock.advance(1)
        await store.ensure()
        let later = await reader.readCount
        XCTAssertEqual(later, 1, "an answer that just arrived serves Home's opening")
    }

    func testAFailedOrUnavailableConnectReadIsSentOnceMoreAndEveryoneWaitingGetsThatAnswer() async {
        let unusable: [Result<JarvisHomeBriefingClient.Reading, Error>] = [
            .failure(JarvisClientError.networkFailure), .success(.briefing(briefing([], state: .unavailable))),
        ]
        for first in unusable {
            let reader = FakeBriefingReader(reads: [first, pair()], holdsReads: true)
            let store = makeStore(reader)
            store.prefetch()
            let waiting = Task {
                await store.reload()
                return store.items.map(\.id)
            }
            for _ in 0..<50 { await Task.yield() }
            await reader.openReads()
            let seenByTheWaiter = await waiting.value
            XCTAssertEqual(seenByTheWaiter, ["a", "b"], "never the failure in between")
            let reads = await reader.readCount
            XCTAssertEqual(reads, 2)
        }

        let left = FakeBriefingReader(holdsReads: true)
        let store = makeStore(left)
        store.prefetch()
        for _ in 0..<50 { await Task.yield() }
        store.disconnect()
        await left.openReads()
        for _ in 0..<200 { await Task.yield() }
        let reads = await left.readCount
        XCTAssertEqual(reads, 1, "an ended sign-in's read is not sent again")
    }

    /// The real client over a fake transport, launched as the app launches it.
    private func launched(
        _ transport: RecordingTransport, sleeper: ManualSleeper = ManualSleeper()
    ) throws -> JarvisHomeBriefingStore {
        let clock = clock
        let store = JarvisHomeBriefingStore(now: { clock.value }, sleep: { try await sleeper.sleep($0) })
        store.connect(JarvisHomeBriefingClient(client: try apiClient(transport)))
        store.prefetch()
        return store
    }

    private let launchAnswer = #"{"state":"ready","generatedAt":"2027-01-01T10:00:00Z","items":[{"id":"a","revision":"r1","headline":"Leave at 14:10","body":"Leave at 14:10 now.","highlights":["14:10"],"expiresAt":"2027-02-01T00:00:00Z","feedback":null}]}"#

    func testAtLaunchABusyServerGetsTwoRequestsAtMostAndOneFailureStillEndsInTheMessage() async throws {
        let down = RecordingTransport(status: 503)
        var store = try launched(down)
        let opening = Task { [store] in await store.ensure() }
        await store.beginVisit()
        await opening.value
        await store.ensure()
        var sent = await down.sent.count
        XCTAssertEqual(sent, 2)
        XCTAssertEqual(store.failure, .error)
        await store.reload()
        sent = await down.sent.count
        XCTAssertEqual(sent, 5, "his own retry keeps the transport's retries")
        store.disconnect()

        let once = RecordingTransport(body: launchAnswer, first: [HTTPResponse(statusCode: 503)])
        store = try launched(once)
        await store.ensure()
        sent = await once.sent.count
        XCTAssertEqual(sent, 2)
        XCTAssertEqual(store.items.map(\.id), ["a"])
        XCTAssertNil(store.failure)
        store.disconnect()
    }

    func testAtLaunchANamedWaitIsKeptAndAPermanentAnswerIsNotAskedAgain() async throws {
        let busy = HTTPResponse(statusCode: 503, headers: ["Retry-After": "5"])
        for leaves in [false, true] {
            let transport = RecordingTransport(body: launchAnswer, first: [busy])
            let sleeper = ManualSleeper()
            let store = try launched(transport, sleeper: sleeper)
            for _ in 0..<10_000 where sleeper.waits.isEmpty { await Task.yield() }
            XCTAssertEqual(sleeper.waits, [5])
            var sent = await transport.sent.count
            XCTAssertEqual(sent, 1, "nothing more until the server's wait is over")
            if leaves { store.disconnect() } else { sleeper.fire(0) }
            await store.ensure()
            for _ in 0..<200 { await Task.yield() }
            sent = await transport.sent.count
            XCTAssertEqual(sent, leaves ? 1 : 2)
            XCTAssertEqual(store.items.map(\.id), leaves ? [] : ["a"])
            store.disconnect()
            if leaves {
                let next = RecordingTransport(body: launchAnswer)
                store.connect(JarvisHomeBriefingClient(client: try apiClient(next)))
                XCTAssertFalse(store.isHeld, "the left sign-in's wait is not the next one's")
                await store.reload()
                sent = await next.sent.count
                XCTAssertEqual(sent, 1)
                store.disconnect()
            }
        }

        let limited = RecordingTransport(first: [HTTPResponse(statusCode: 429, headers: ["Retry-After": "1"])])
        var store = try launched(limited)
        await store.ensure()
        await store.reload()
        var sent = await limited.sent.count
        XCTAssertEqual(sent, 1)
        XCTAssertTrue(store.isHeld)
        store.disconnect()

        for status in [400, 401, 403, 404] {
            let refused = RecordingTransport(status: status)
            store = try launched(refused)
            await store.ensure()
            sent = await refused.sent.count
            XCTAssertEqual(sent, 1, "\(status)")
            store.disconnect()
        }
    }

    func testA503ThatEndsTheLaunchReadHoldsEveryLaterReadUntilItsWaitIsOver() async throws {
        func busy(_ seconds: Int) -> HTTPResponse {
            HTTPResponse(statusCode: 503, headers: ["Retry-After": "\(seconds)"])
        }
        // A wait too long for the launch read, and a fresh one named on its second attempt.
        for (replies, attempts) in [([busy(60)], 1), ([busy(5), busy(60)], 2)] {
            let transport = RecordingTransport(body: launchAnswer, first: replies)
            let sleeper = ManualSleeper()
            let store = try launched(transport, sleeper: sleeper)
            if attempts == 2 {
                for _ in 0..<10_000 where sleeper.waits.isEmpty { await Task.yield() }
                sleeper.fire(0)
            }
            await store.ensure()
            XCTAssertTrue(store.isHeld)
            XCTAssertEqual(store.failure, .error)
            XCTAssertFalse(store.isReadAfterLastExpiryScheduled, "the launch read was the only automatic retry")
            await store.reload()
            clock.advance(59)
            await store.reload()
            await store.ensure()
            var sent = await transport.sent.count
            XCTAssertEqual(sent, attempts, "neither Try again nor a refresh overrules the wait")
            clock.advance(1)
            await store.reload()
            sent = await transport.sent.count
            XCTAssertEqual(sent, attempts + 1)
            XCTAssertEqual(store.items.map(\.id), ["a"])
            store.disconnect()
        }

        // Chat refused a message meanwhile, so the answer is dropped; the server's wait is not.
        let dropped = RecordingTransport(body: launchAnswer, first: [busy(60)])
        let store = try launched(dropped)
        await store.reloadAfterRefusal()
        let sent = await dropped.sent.count
        XCTAssertEqual(sent, 1)
        XCTAssertTrue(store.isHeld)
        store.disconnect()
    }

    func testAFractionalWaitIsWaitedAndHeldInFull() async {
        for wait in [0.5, 1.5] {
            let named = Duration.milliseconds(Int(wait * 1_000))
            // A 503: waited before the launch read's second attempt, then held for manual reads.
            let busy = JarvisHomeBriefingBusy(retryAfter: named)
            let reader = FakeBriefingReader(reads: [.failure(busy), .failure(busy), pair()])
            let sleeper = ManualSleeper()
            let store = makeStore(reader, sleeper: sleeper)
            store.prefetch()
            await settle { !sleeper.waits.isEmpty }
            XCTAssertEqual(sleeper.waits, [wait])
            sleeper.fire(0)
            await store.ensure()
            clock.advance(wait - 0.25)
            await store.reload()
            var reads = await reader.readCount
            XCTAssertEqual(reads, 2, "503 held for \(wait) s")
            clock.advance(0.25)
            await store.reload()
            reads = await reader.readCount
            XCTAssertEqual(reads, 3)
            store.disconnect()

            let limited = FakeBriefingReader(
                reads: [.failure(JarvisClientError.rateLimited(retryAfter: named)), pair()])
            let other = makeStore(limited, sleeper: ManualSleeper())
            await other.reload()
            clock.advance(wait - 0.25)
            await other.reload()
            reads = await limited.readCount
            XCTAssertEqual(reads, 1, "429 held for \(wait) s")
            clock.advance(0.25)
            await other.reload()
            reads = await limited.readCount
            XCTAssertEqual(reads, 2)
            other.disconnect()
        }
    }

    func testARetryAfterDateIsNeverRoundedDown() {
        let named = "Fri, 15 Jan 2027 08:00:05 GMT" // `start` + 5 s
        func wait(at offset: TimeInterval) -> Duration? {
            JarvisClient.parseRetryAfter(named, now: start.addingTimeInterval(offset))
        }
        XCTAssertEqual(wait(at: 3.7655), .milliseconds(1_235))
        XCTAssertEqual(wait(at: 4.9996), .milliseconds(1))
        XCTAssertEqual(wait(at: 6), .zero)
    }

    /// A cold start over the same preferences and saved copy, once the copy has been read.
    private func coldStart(
        _ defaults: UserDefaults, _ copies: any JarvisCacheStorage, _ reader: FakeBriefingReader = FakeBriefingReader()
    ) async -> JarvisHomeBriefingStore {
        let started = store(reader, defaults: defaults, copies: copies)
        await started.settleCopies()
        return started
    }

    /// An earlier run that read one answer and saved it.
    private func earlierRun(
        _ defaults: UserDefaults, _ copies: any JarvisCacheStorage
    ) async -> JarvisHomeBriefingStore {
        let earlier = store(FakeBriefingReader(reads: [pair(), .success(.olderServer)]), defaults: defaults, copies: copies)
        await earlier.reload()
        await earlier.settleCopies()
        return earlier
    }

    func testAColdStartOverTheFileCacheShowsItsOwnLastAnswerThroughATimeoutAndBack() async {
        let (defaults, suite) = seenDefaults()
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(suite, isDirectory: true)
        defer {
            defaults.removePersistentDomain(forName: suite)
            try? FileManager.default.removeItem(at: root)
        }
        let copies = JarvisFileCacheStorage(root: root)
        _ = await earlierRun(defaults, copies)
        let preferences = defaults.persistentDomain(forName: suite) ?? [:]
        XCTAssertFalse(preferences.isEmpty)
        for value in preferences.values {
            let text = (value as? Data).map { String(decoding: $0, as: UTF8.self) } ?? "\(value)"
            XCTAssertFalse(text.contains("Traffic"), "no message text in the preferences, which are backed up")
        }
        clock.advance(600)

        let reader = FakeBriefingReader(
            reads: [
                .failure(JarvisClientError.timedOut), .failure(JarvisClientError.timedOut), pair(-10, ["c", "a"]),
            ], holdsReads: true)
        let cold = store(reader, defaults: defaults, copies: copies)
        cold.prefetch()
        await cold.settleCopies()
        XCTAssertEqual(cold.items.map(\.id), ["a", "b"], "every message, to swipe before the server answers")
        XCTAssertEqual(cold.phase, .ready)
        XCTAssertNil(cold.server, "not an answer of this start, so the opening does not tick it")
        XCTAssertFalse(cold.isShowingOldItems, "quietly while the read runs")
        XCTAssertFalse(cold.canFollowUp(cold.items[0]), "nothing is followed up before the server answers")
        XCTAssertEqual(cold.widgetSection().value?.generatedAt, start, "the copy keeps its own age")
        cold.step(1)
        XCTAssertEqual(cold.selected?.id, "b")

        await reader.openReads()
        await cold.ensure()
        XCTAssertEqual(cold.items.map(\.id), ["a", "b"])
        XCTAssertEqual(cold.failure, .offline)
        XCTAssertTrue(cold.isShowingOldItems)
        XCTAssertFalse(cold.canFollowUp(cold.items[1]))

        clock.advance(JarvisHomeBriefingStore.freshAfterFailure + 1)
        await cold.ensure()
        XCTAssertEqual(cold.items.map(\.id), ["c", "a"])
        XCTAssertNil(cold.failure)
        XCTAssertTrue(cold.canFollowUp(cold.items[0]))
        await cold.settleCopies()

        let next = await coldStart(defaults, copies)
        XCTAssertEqual(next.items.map(\.id), ["c", "a"], "the next start shows what that answer said")
    }

    func testAServiceThatKeepsFailingKeepsTheSavedMessagesMarkedAsOld() async {
        let (defaults, suite) = seenDefaults()
        defer { defaults.removePersistentDomain(forName: suite) }
        let copies = JarvisInMemoryCacheStorage()
        _ = await earlierRun(defaults, copies)

        for failure in [JarvisClientError.serviceUnavailable, .timedOut] {
            clock.advance(60)
            let relaunched = await coldStart(defaults, copies, FakeBriefingReader(reads: [.failure(failure)]))
            await relaunched.reload()
            XCTAssertEqual(relaunched.items.map(\.id), ["a", "b"], "\(failure)")
            XCTAssertEqual(relaunched.phase, .ready)
            XCTAssertTrue(relaunched.isShowingOldItems)
            XCTAssertEqual(relaunched.failure, failure == .timedOut ? .offline : .error)
            XCTAssertFalse(relaunched.canFollowUp(relaunched.items[0]))
        }
    }

    func testASlowCopyReadDelaysNoServerReadAndNeverReplacesItsAnswerOrSurvivesSignOut() async {
        let (defaults, suite) = seenDefaults()
        defer { defaults.removePersistentDomain(forName: suite) }
        let copies = JarvisInMemoryCacheStorage()
        _ = await earlierRun(defaults, copies)

        let slow = HeldCacheStorage(copies)
        let cold = store(FakeBriefingReader(reads: [pair(-10, ["c"])]), defaults: defaults, copies: slow)
        cold.prefetch()
        await settle { cold.server != nil }
        XCTAssertEqual(cold.items.map(\.id), ["c"], "the server's read did not wait for the copy")
        await slow.release()
        await cold.settleCopies()
        XCTAssertEqual(cold.items.map(\.id), ["c"], "the late copy is history")

        let again = HeldCacheStorage(copies)
        let leaving = store(FakeBriefingReader(), defaults: defaults, copies: again)
        let account = leaving.account ?? ""
        leaving.signOut()
        await again.release()
        await leaving.settleCopies()
        XCTAssertTrue(leaving.items.isEmpty, "a copy read after sign-out shows nothing")
        let left = await copies.read(account: account, key: JarvisHomeBriefingStore.copyKey)
        XCTAssertNil(left)
    }

    func testTheSavedAnswerNeverBringsBackWhatEndedWasSeenOrTurnedOld() async {
        let (defaults, suite) = seenDefaults()
        defer { defaults.removePersistentDomain(forName: suite) }
        let copies = JarvisInMemoryCacheStorage()
        let answer = briefing([
            item("ending", expires: 400), item("elsewhere", expires: 3_000, seen: true), item("marked", expires: 3_000),
            item("owed", expires: 3_000), item("live", expires: 3_000),
        ])
        let earlier = store(
            FakeBriefingReader(
                reads: [.success(.briefing(answer))],
                seeing: [.success(.recorded), .failure(JarvisClientError.networkFailure)]),
            defaults: defaults, copies: copies)
        await earlier.reload()
        earlier.markSeen(ref("marked"))
        await earlier.settleSeen()
        earlier.markSeen(ref("owed"))
        await earlier.settleSeen()
        await earlier.settleCopies()

        clock.advance(500)
        let soon = await coldStart(defaults, copies)
        XCTAssertEqual(soon.items.map(\.id), ["live"])
        clock.advance(JarvisWidgetPolicy.staleAfter(.briefing) - 500)
        let overdue = await coldStart(defaults, copies)
        XCTAssertTrue(overdue.items.isEmpty, "an answer this old is not shown again")
        XCTAssertEqual(overdue.phase, .loading)

        let emptied = store(
            FakeBriefingReader(reads: [pair(), .success(.briefing(briefing([], state: .empty, generated: -10)))]),
            defaults: defaults, copies: copies)
        await emptied.reload()
        await emptied.reload()
        await emptied.settleCopies()
        let next = await coldStart(defaults, copies)
        XCTAssertTrue(next.items.isEmpty, "the server said there is nothing")
    }

    func testTheSavedAnswerBelongsToItsSignInOnly() async {
        for end in ["sign out", "lapse", "older server", "another sign-in"] {
            let (defaults, suite) = seenDefaults()
            defer { defaults.removePersistentDomain(forName: suite) }
            let copies = JarvisInMemoryCacheStorage()
            let earlier = await earlierRun(defaults, copies)
            let account = earlier.account ?? ""
            switch end {
            case "sign out": earlier.signOut()
            case "lapse": earlier.disconnect()
            case "older server": await earlier.reload()
            default: defaults.removeObject(forKey: JarvisHomeBriefingStore.seenKey)
            }
            await earlier.settleCopies()
            let left = await copies.read(account: account, key: JarvisHomeBriefingStore.copyKey)
            XCTAssertEqual(left == nil, end != "another sign-in", end)
            let next = await coldStart(defaults, copies)
            XCTAssertTrue(next.items.isEmpty, end)
            XCTAssertEqual(next.phase, .loading, end)
        }
    }

    // MARK: Lock Screen tap

    func testFocusSelectsExactlyTheMessageTheWidgetDrew() async {
        let reader = FakeBriefingReader(reads: Array(repeating: .success(.briefing(briefing([item("a"), item("b", revision: "r2")]))), count: 4))
        let store = makeStore(reader)
        await store.focus(.init(id: "b", revision: "r2"))
        XCTAssertEqual(store.selected?.id, "b")
        XCTAssertNil(store.notice)
        await store.focus(.init(id: "b", revision: "r1"))
        XCTAssertEqual(store.selected?.id, "b")
        XCTAssertEqual(store.notice, .latest)
        store.clearNotice()
        await store.focus(.init(id: "dismissed", revision: "r1"))
        XCTAssertEqual(store.selected?.id, "a")
        XCTAssertEqual(store.notice, .gone)
    }

    func testFocusAfterAFailedReadClaimsNothingIsNew() async {
        let reader = FakeBriefingReader(reads: [
            .success(.briefing(briefing([item("a"), item("b")]))), .failure(JarvisClientError.networkFailure),
        ])
        let store = makeStore(reader)
        await store.reload()
        await store.focus(.init(id: "b", revision: "r1"))
        XCTAssertEqual(store.selected?.id, "b")
        XCTAssertNil(store.notice)
        XCTAssertTrue(store.isShowingOldItems)
        XCTAssertFalse(store.isCurrent(store.items[1]))
    }

    func testATapNeverResolvesAgainstAnotherAccount() async {
        let reader = FakeBriefingReader(reads: [.success(.briefing(briefing([item("a")])))], holdsReads: true)
        let store = makeStore(reader)
        let tap = Task { await store.focus(.init(id: "a", revision: "r1")) }
        await settle { store.isLoading }
        store.disconnect()
        store.connect(FakeBriefingReader(reads: [.success(.briefing(briefing([item("other")])))]))
        await reader.openReads()
        await tap.value
        XCTAssertNil(store.notice)
        XCTAssertNil(store.selectedID)
        XCTAssertTrue(store.items.isEmpty)
    }

    func testATapBeforeAnAccountIsConnectedWaitsForItsFirstRead() async {
        let clock = clock
        let store = JarvisHomeBriefingStore(now: { clock.value })
        await store.focus(.init(id: "b", revision: "r1"))
        XCTAssertTrue(store.items.isEmpty)
        let reader = FakeBriefingReader(reads: [.success(.briefing(briefing([item("a"), item("b")])))])
        store.connect(reader)
        await settle { store.selectedID == "b" }
        XCTAssertEqual(store.selected?.id, "b")
        XCTAssertNil(store.notice)

        let late = JarvisHomeBriefingStore(now: { clock.value })
        await late.focus(.init(id: "b", revision: "r1"))
        clock.advance(JarvisHomeBriefingStore.deferredFocusWindow + 1)
        let lateReader = FakeBriefingReader(reads: [.success(.briefing(briefing([item("b")])))])
        late.connect(lateReader)
        for _ in 0..<50 { await Task.yield() }
        let reads = await lateReader.readCount
        XCTAssertEqual(reads, 0, "an old tap is not applied to a later account")
    }

    // MARK: Widget copy, account and logout

    func testTheWidgetCopyFollowsTheStoreAndIsClearedOnDisconnect() async {
        let reader = FakeBriefingReader(reads: [.success(.briefing(briefing([item("a")])))])
        let store = makeStore(reader)
        XCTAssertNil(store.widgetSection().value, "nothing is published before the first read")
        await store.reload()
        let section = store.widgetSection()
        XCTAssertEqual(section.status, .ok)
        XCTAssertEqual(section.value?.entries.map(\.id), ["a"])
        XCTAssertEqual(section.value?.generatedAt, start)

        var publishes = 0
        store.onChange = { publishes += 1 }
        store.disconnect()
        XCTAssertEqual(publishes, 1)
        XCTAssertTrue(store.items.isEmpty)
        XCTAssertFalse(store.isConnected)
        XCTAssertNil(store.widgetSection().value)
        XCTAssertEqual(store.widgetSection().status, .loading)
    }

    func testTheWatchCopyCarriesTheTextOfEachMessageTheWidgetCopyCarriesAndIsClearedOnDisconnect() async {
        let other = JarvisHomeBriefingItem(
            id: "b", revision: "r1", headline: "Rain from 16:00", body: "Rain starts at 16:00, so take a coat.",
            highlights: ["16:00"], expiresAt: start.addingTimeInterval(600), feedback: nil
        )
        let reader = FakeBriefingReader(reads: [.success(.briefing(briefing([item("a"), other])))])
        let store = makeStore(reader)
        await store.reload()
        let watch = store.watchBriefing(sentAt: start)
        XCTAssertEqual(watch.section, store.widgetSection(), "the glance follows the same copy the Lock Screen does")
        XCTAssertEqual(watch.bodies, [
            .init(id: "a", revision: "r1", text: "Traffic is heavy, so leave at 14:10 to arrive."),
            .init(id: "b", revision: "r1", text: "Rain starts at 16:00, so take a coat."),
        ])
        guard case .current(let shown) = watch.page(opened: .init(id: "b", revision: "r1"), now: start) else {
            return XCTFail("Expected the second message")
        }
        XCTAssertEqual(shown.body, "Rain starts at 16:00, so take a coat.")

        store.disconnect()
        let cleared = store.watchBriefing(sentAt: start.addingTimeInterval(1))
        XCTAssertTrue(cleared.bodies.isEmpty, "no text of the last account stays on the Watch")
        XCTAssertNil(cleared.section.value)
        XCTAssertEqual(cleared.page(opened: nil, now: start), .notCurrent)
    }

    func testAReadThatFinishesAfterDisconnectIsDropped() async {
        let reader = FakeBriefingReader(reads: [.success(.briefing(briefing([item("a")])))], holdsReads: true)
        let store = makeStore(reader)
        let pending = Task { await store.reload() }
        await settle { store.isLoading }
        store.disconnect()
        await reader.openReads()
        await pending.value
        XCTAssertTrue(store.items.isEmpty)
        XCTAssertNil(store.widgetSection().value)
    }

    func testOnlyTheReadAndTheSeenPostAreRequestedAndTheReadAsksWhatWasSeen() async throws {
        let transport = RecordingTransport()
        let client = JarvisHomeBriefingClient(client: try apiClient(transport))
        _ = try await client.read()
        _ = try await client.markSeen(id: "a.b_c~1-2", expectedRevision: "r1")
        for bad in ["", "../x", "a/b", "a?b", "a b", "é", String(repeating: "x", count: 129)] {
            do {
                _ = try await client.markSeen(id: bad, expectedRevision: "r1")
                XCTFail("\(bad) must not become a path")
            } catch {
                XCTAssertEqual(error as? JarvisClientError, .invalidRequest)
            }
        }
        let sent = await transport.sent
        XCTAssertEqual(sent.map(\.url.path), ["/api/home/briefing", "/api/home/briefing/a.b_c~1-2/seen"])
        XCTAssertEqual(sent.map(\.method), [.get, .post])
        XCTAssertNil(sent[0].url.query, "the server refuses any query")
        XCTAssertEqual(sent.map { $0.headers["X-Jarvis-Home-Seen"] }, ["1", nil])
    }

    func testAServerWithoutTheHeaderAnswersInOneReadWithoutSeenFields() async throws {
        let older = #"{"state":"ready","generatedAt":"2026-05-01T10:00:00Z","items":[{"id":"a","revision":"r1","headline":"Leave at 14:10","body":"Leave at 14:10 now.","highlights":["14:10"],"expiresAt":"2026-05-01T12:00:00Z","feedback":null}]}"#
        let transport = RecordingTransport(body: older)
        let client = JarvisHomeBriefingClient(client: try apiClient(transport))
        guard case .briefing(let value) = try await client.read() else { return XCTFail("Expected a briefing") }
        XCTAssertNil(value.items.first?.seen)
        let sent = await transport.sent
        XCTAssertEqual(sent.count, 1, "one request, whatever the server knows")
    }

    // MARK: Seen (#2690)

    private func seenDefaults() -> (UserDefaults, String) {
        let suite = "home.briefing.seen." + UUID().uuidString
        return (UserDefaults(suiteName: suite)!, suite)
    }

    private func store(
        _ reader: FakeBriefingReader, defaults: UserDefaults?, sleeper: ManualSleeper? = nil,
        copies: (any JarvisCacheStorage)? = nil
    ) -> JarvisHomeBriefingStore {
        let clock = clock
        let store = JarvisHomeBriefingStore(
            now: { clock.value },
            sleep: { seconds in
                if let sleeper { try await sleeper.sleep(seconds) } else { try await Task.sleep(for: .seconds(3_600)) }
            },
            defaults: defaults, copies: copies)
        store.connect(reader)
        return store
    }

    private func ref(_ id: String, _ revision: String = "r1") -> JarvisHomeBriefingRef {
        JarvisHomeBriefingRef(id: id, revision: revision)
    }

    private func pair(_ generated: TimeInterval = -60, _ ids: [String] = ["a", "b"]) -> Result<JarvisHomeBriefingClient.Reading, Error> {
        .success(.briefing(briefing(ids.map { item($0, expires: 3_000) }, generated: generated)))
    }

    func testAReceiptThatCannotBeSentWaitsAcrossARestartAndNeverCrossesSignIns() async {
        let (defaults, suite) = seenDefaults()
        defer { defaults.removePersistentDomain(forName: suite) }
        let offline = FakeBriefingReader(reads: [pair()], seeing: [.failure(JarvisClientError.networkFailure)])
        let first = store(offline, defaults: defaults)
        await first.reload()
        first.markSeen(ref("a"))
        await first.settleSeen()
        let tried = await offline.seen
        XCTAssertEqual(tried, [ref("a")])

        // The app starts again: the same sign-in, and the receipt goes after the first read.
        let back = FakeBriefingReader(reads: [pair()])
        let restarted = store(back, defaults: defaults)
        XCTAssertEqual(restarted.account, first.account)
        await restarted.reload()
        await restarted.settleSeen()
        var sent = await back.seen
        XCTAssertEqual(sent, [ref("a")])

        // Sign-out forgets the sign-in and whatever waited.
        let account = restarted.account
        let failing = FakeBriefingReader(reads: [pair()], seeing: [.failure(JarvisClientError.timedOut)])
        restarted.signOut()
        restarted.connect(failing)
        await restarted.reload()
        restarted.markSeen(ref("b"))
        await restarted.settleSeen()
        restarted.signOut()
        let next = FakeBriefingReader(reads: [pair()])
        restarted.connect(next)
        XCTAssertNotEqual(restarted.account, account)
        await restarted.reload()
        await restarted.settleSeen()
        sent = await next.seen
        XCTAssertEqual(sent, [])
    }

    /// What the app's lapsed sign-in does before the request that found it out throws: it disconnects the store.
    private func lapse(_ store: JarvisHomeBriefingStore) -> @MainActor @Sendable () -> Void {
        { [store] in store.disconnect() }
    }

    func testALapseKeepsWhatIsOwedWhoeverFoundItAndAcrossARelaunch() async throws {
        for foundByTheReceipt in [false, true] {
            let (defaults, suite) = seenDefaults()
            defer { defaults.removePersistentDomain(forName: suite) }
            let failure: JarvisClientError = foundByTheReceipt ? .signInRequired : .networkFailure
            let reader = FakeBriefingReader(reads: [pair()], seeing: [.failure(failure)])
            let first = store(reader, defaults: defaults)
            await first.reload()
            let account = try XCTUnwrap(first.account)
            if foundByTheReceipt { await reader.beforeNextAnswer(lapse(first)) }
            first.markSeen(ref("a"))
            await first.settleSeen()
            // Another page's request, a calendar read say, found it.
            if !foundByTheReceipt { first.disconnect() }
            XCTAssertNil(first.signedInAccount, "signed out while lapsed")
            XCTAssertTrue(first.items.isEmpty, "nothing shows while suspended")

            // The app starts again without a session, and the Watch still delivers what it queued.
            let relaunched = JarvisHomeBriefingStore(now: { [clock] in clock.value }, defaults: defaults)
            relaunched.disconnect()
            XCTAssertNil(relaunched.signedInAccount)
            await relaunched.receive(JarvisHomeSeenReceipt(account: account, ref: ref("b")))
            await relaunched.receive(JarvisHomeSeenReceipt(account: "someone else", ref: ref("c")))

            let back = FakeBriefingReader(reads: [pair()])
            relaunched.connect(back)
            XCTAssertEqual(relaunched.account, account)
            await relaunched.reload()
            await relaunched.settleSeen()
            let sent = await back.seen
            XCTAssertEqual(sent, [ref("a"), ref("b")], "found by the receipt: \(foundByTheReceipt)")
        }
    }

    func testAnExplicitSignOutDiscardsWhatIsOwedAlsoAfterALapse() async throws {
        for relaunched in [false, true] {
            let (defaults, suite) = seenDefaults()
            defer { defaults.removePersistentDomain(forName: suite) }
            let reader = FakeBriefingReader(reads: [pair()], seeing: [.failure(JarvisClientError.networkFailure)])
            var current = store(reader, defaults: defaults)
            await current.reload()
            let account = try XCTUnwrap(current.account)
            current.markSeen(ref("a"))
            await current.settleSeen()
            current.disconnect()
            if relaunched { current = JarvisHomeBriefingStore(now: { [clock] in clock.value }, defaults: defaults) }

            // The gate is already suspended; only the sign-out itself reaches the store.
            current.signOut()
            await current.receive(JarvisHomeSeenReceipt(account: account, ref: ref("b")))
            let next = FakeBriefingReader(reads: [pair()])
            current.connect(next)
            XCTAssertNotEqual(current.account, account)
            await current.reload()
            await current.settleSeen()
            let sent = await next.seen
            XCTAssertEqual(sent, [], "relaunched: \(relaunched)")
        }
    }

    func testAnAnswerFromAnEndedSessionChangesNothingForTheNextOne() async {
        let answers: [Result<JarvisHomeBriefingClient.Seeing, Error>] =
            [.success(.recorded), .success(.stale), .failure(JarvisClientError.signInRequired)]
        for (answer, signsOut) in answers.flatMap({ [($0, false), ($0, true)] }) {
            let (defaults, suite) = seenDefaults()
            defer { defaults.removePersistentDomain(forName: suite) }
            let old = FakeBriefingReader(reads: [pair()], seeing: [answer])
            let new = FakeBriefingReader(reads: [pair()], seeing: [.failure(JarvisClientError.networkFailure)])
            let store = store(old, defaults: defaults)
            await store.reload()
            // The session ends, and a newer one starts, before the old receipt is answered.
            await old.beforeNextAnswer {
                if signsOut { store.signOut() } else { store.disconnect() }
                store.connect(new)
            }
            store.markSeen(ref("a"))
            await store.settleSeen()
            XCTAssertNotEqual(store.seenState(of: ref("a")), .seen, "the old answer confirms nothing")
            XCTAssertNil(store.notice)
            await store.reload()
            await store.settleSeen()
            let sent = await new.seen
            XCTAssertEqual(sent, signsOut ? [] : [ref("a")], "after a sign-out: \(signsOut)")
        }
    }

    func testARefusedSignInRetriesAfterAReadAndARefusalForGoodWaitsForTheEye() async {
        let required = Result<JarvisHomeBriefingClient.Seeing, Error>.failure(JarvisClientError.signInRequired)
        let reader = FakeBriefingReader(
            reads: [pair(), pair(), pair(), pair()],
            seeing: [required, required, .failure(JarvisClientError.notOwner)])
        let store = store(reader, defaults: nil)
        await store.reload()
        store.markSeen(ref("a"))
        await store.settleSeen()
        for _ in 0..<3 {
            await store.reload()
            await store.settleSeen()
        }
        var seen = await reader.seen
        XCTAssertEqual(seen, [ref("a"), ref("a"), ref("a")], "not owner: not repeated by itself")
        XCTAssertEqual(store.seenState(of: ref("a")), .failed)
        store.markSeen(ref("a"))
        await store.settleSeen()
        seen = await reader.seen
        XCTAssertEqual(seen.count, 4)
        XCTAssertEqual(store.seenState(of: ref("a")), .seen)
    }

    func testAWatchReceiptCountsOnlyForTheSignInThatShowedItEvenWhileTheAppStarts() async throws {
        let (defaults, suite) = seenDefaults()
        defer { defaults.removePersistentDomain(forName: suite) }
        let earlier = store(FakeBriefingReader(reads: [pair()]), defaults: defaults)
        await earlier.reload()
        let watch = earlier.watchBriefing(sentAt: start)
        let receipt = try XCTUnwrap(watch.receipt(for: ref("b")))
        let queued = try XCTUnwrap(JarvisHomeSeenReceipt(userInfo: receipt.userInfo))
        XCTAssertEqual(queued, receipt)

        // It arrives before the app has connected, and one from another sign-in too.
        let reader = FakeBriefingReader(reads: [pair(), pair(-60, ["b", "a"])])
        let starting = JarvisHomeBriefingStore(now: { [clock] in clock.value }, defaults: defaults)
        await starting.receive(JarvisHomeSeenReceipt(account: "someone else", ref: ref("a")))
        await starting.receive(queued)
        starting.connect(reader)
        await starting.reload()
        await starting.settleSeen()
        var seen = await reader.seen
        XCTAssertEqual(seen, [ref("b")])

        // Connected, an opened message is recorded and read again, so the next one gets its turn on the Watch.
        await starting.receive(JarvisHomeSeenReceipt(account: "someone else", ref: ref("a")))
        await starting.receive(try XCTUnwrap(starting.watchBriefing(sentAt: start).receipt(for: ref("a"))))
        seen = await reader.seen
        XCTAssertEqual(seen, [ref("b"), ref("a")])
        XCTAssertEqual(starting.watchBriefing(sentAt: start).section.value?.entries.map(\.id), ["b", "a"])

        XCTAssertNil(WatchHomeBriefing(section: .init(), sentAt: start).receipt(for: ref("a")))
    }

    /// The Watch's end of the two queued transfers: its press to the iPhone, and the iPhone's answer when it gives the
    /// receipt up.
    @MainActor private final class Wrist {
        var marks = WatchSeenMarks()
        var givenUp: [JarvisHomeSeenReceipt] = []
        private let phone: JarvisHomeBriefingStore

        init(_ phone: JarvisHomeBriefingStore) {
            self.phone = phone
            phone.onSeenNotRecorded = { [unowned self] receipt in
                guard let answer = JarvisHomeSeenReceipt(notRecordedUserInfo: receipt.notRecordedUserInfo) else { return }
                givenUp.append(answer)
                marks.notRecorded(answer)
            }
        }

        func press(_ receipt: JarvisHomeSeenReceipt) async throws {
            marks.press(receipt)
            await phone.receive(try XCTUnwrap(JarvisHomeSeenReceipt(userInfo: receipt.userInfo)))
            await phone.settleSeen()
        }
    }

    /// The second message as the Watch now draws it, with what its eye says.
    private func eye(
        _ wrist: Wrist, _ phone: JarvisHomeBriefingStore
    ) throws -> (state: WatchSeenState, receipt: JarvisHomeSeenReceipt) {
        let watch = phone.watchBriefing(sentAt: start)
        let message = try XCTUnwrap(shownMessage(watch, ref("b")))
        let receipt = try XCTUnwrap(watch.receipt(for: message.ref))
        return (wrist.marks.state(of: message, receipt: receipt), receipt)
    }

    func testAWatchEyeThePhoneGivesUpIsOfferedAgainAndCanSucceed() async throws {
        let answers: [Result<JarvisHomeBriefingClient.Seeing, Error>] =
            [.success(.olderServer), .failure(JarvisClientError.notOwner), .success(.stale)]
        for answer in answers {
            let reader = FakeBriefingReader(reads: [pair(), pair(-30), pair(-20), pair(-10)], seeing: [answer])
            let phone = store(reader, defaults: nil)
            await phone.reload()
            let wrist = Wrist(phone)
            let receipt = try eye(wrist, phone).receipt
            XCTAssertNil(JarvisHomeSeenReceipt(userInfo: receipt.notRecordedUserInfo), "an answer is never a press")

            try await wrist.press(receipt)
            XCTAssertEqual(try eye(wrist, phone).state, .failed, "\(answer)")
            XCTAssertEqual(wrist.givenUp, [receipt], "\(answer)")

            try await wrist.press(receipt)
            XCTAssertEqual(try eye(wrist, phone).state, .seen, "\(answer)")
            XCTAssertTrue(phone.canMarkSeen)

            // A press on a copy that is behind gets the confirmed one again, without another request.
            var published = 0
            phone.onChange = { published += 1 }
            try await wrist.press(receipt)
            XCTAssertEqual(published, 1, "\(answer)")
            let sent = await reader.seen
            XCTAssertEqual(sent, [receipt.ref, receipt.ref], "\(answer)")
        }
    }

    func testAWatchEyeThatIsOnlyDelayedKeepsWaitingAndArrives() async throws {
        let failures: [JarvisClientError] =
            [.networkFailure, .serviceUnavailable, .rateLimited(retryAfter: nil), .signInRequired]
        for failure in failures {
            let reader = FakeBriefingReader(reads: [pair(), pair(-30), pair(-20)], seeing: [.failure(failure)])
            let phone = store(reader, defaults: nil)
            await phone.reload()
            let wrist = Wrist(phone)
            try await wrist.press(try eye(wrist, phone).receipt)
            XCTAssertEqual(try eye(wrist, phone).state, .waiting, "\(failure)")

            await phone.reload()
            await phone.settleSeen()
            XCTAssertEqual(try eye(wrist, phone).state, .seen, "\(failure)")
            XCTAssertEqual(wrist.givenUp, [], "\(failure)")
        }

        // Parked while the app is not signed in yet.
        let (defaults, suite) = seenDefaults()
        defer { defaults.removePersistentDomain(forName: suite) }
        let phone = store(FakeBriefingReader(reads: [pair()]), defaults: defaults)
        await phone.reload()
        let wrist = Wrist(phone)
        let receipt = try eye(wrist, phone).receipt
        phone.disconnect()
        try await wrist.press(receipt)
        XCTAssertEqual(wrist.givenUp, [])
        let back = FakeBriefingReader(reads: [pair()])
        phone.connect(back)
        await phone.reload()
        await phone.settleSeen()
        let sent = await back.seen
        XCTAssertEqual(sent, [receipt.ref])
        XCTAssertEqual(try eye(wrist, phone).state, .seen)
    }

    func testAReceiptPushedOutOfAFullQueueIsGivenUp() async {
        let reader = FakeBriefingReader(
            reads: [pair()], seeing: [.failure(JarvisClientError.rateLimited(retryAfter: .seconds(60)))])
        let phone = store(reader, defaults: nil)
        await phone.reload()
        let wrist = Wrist(phone)
        for index in 0...JarvisHomeBriefingStore.maxUnsentSeen {
            phone.markSeen(ref("\(index)"))
            await phone.settleSeen()
        }
        XCTAssertEqual(wrist.givenUp.map(\.id), ["0"])
    }

    func testAWatchEyeFromAnEndedSignInIsGivenUpAndNeverSent() async throws {
        let (defaults, suite) = seenDefaults()
        defer { defaults.removePersistentDomain(forName: suite) }
        let phone = store(FakeBriefingReader(reads: [pair()]), defaults: defaults)
        await phone.reload()
        let wrist = Wrist(phone)
        let old = try eye(wrist, phone).receipt
        phone.signOut()
        try await wrist.press(old)
        XCTAssertEqual(wrist.givenUp, [old], "signed out")

        let next = FakeBriefingReader(reads: [pair(), pair(-30)])
        phone.connect(next)
        await phone.reload()
        try await wrist.press(old)
        XCTAssertEqual(wrist.givenUp, [old, old], "another sign-in")
        XCTAssertEqual(try eye(wrist, phone).state, .unmarked, "nothing is inherited")
        let sent = await next.seen
        XCTAssertEqual(sent, [])
    }

    func testTheWatchEyeSendsTheDisplayedRevisionOnceAndBrowsingSendsNothing() async throws {
        let reader = FakeBriefingReader(reads: [pair()])
        let phone = store(reader, defaults: nil)
        await phone.reload()
        let watch = phone.watchBriefing(sentAt: start)
        // Dan swipes to the second message and opens its page: the Watch has nothing to queue for that.
        let shown = watch.messages(at: start)[1]
        XCTAssertEqual(watch.page(opened: shown.ref, now: start), .current(shown))
        // Then its eye. A second press, say after the Watch app restarted, is the same receipt.
        for _ in 0..<2 {
            let receipt = try XCTUnwrap(watch.receipt(for: shown.ref))
            await phone.receive(try XCTUnwrap(JarvisHomeSeenReceipt(userInfo: receipt.userInfo)))
        }
        await phone.settleSeen()
        let seen = await reader.seen
        XCTAssertEqual(seen, [ref("b")])
    }

    /// What a Watch page opened on `ref` draws, seen or not.
    private func shownMessage(_ watch: WatchHomeBriefing, _ ref: JarvisHomeBriefingRef) -> WatchHomeMessage? {
        if case .current(let message) = watch.page(opened: ref, now: start) { message } else { nil }
    }

    /// What the Watch is handed at every change the store publishes, as the bridge does. `pressed` are the eyes pressed
    /// on that Watch.
    private func watchCopies(
        of store: JarvisHomeBriefingStore, pressed: [JarvisHomeBriefingRef] = []
    ) -> () -> [[WatchSeenState]] {
        var copies: [[WatchSeenState]] = []
        store.onChange = { [unowned self, unowned store, start] in
            let watch = store.watchBriefing(sentAt: start)
            var marks = WatchSeenMarks()
            for receipt in pressed.compactMap({ watch.receipt(for: $0) }) { marks.press(receipt) }
            // Every message the Watch holds, seen ones too, as a page opened on each draws it.
            copies.append((watch.section.value?.entries ?? []).compactMap { entry in
                guard let message = shownMessage(watch, entry.ref) else { return nil }
                return watch.receipt(for: message.ref).map { marks.state(of: message, receipt: $0) }
            })
        }
        return { copies }
    }

    func testTheWatchEyeIsConfirmedByTheServersAnswerAloneAndNotBefore() async throws {
        // The read after the receipt fails, so only the 204 itself can publish the confirmation.
        let reader = FakeBriefingReader(reads: [pair()])
        let phone = store(reader, defaults: nil)
        await phone.reload()
        let receipt = try XCTUnwrap(phone.watchBriefing(sentAt: start).receipt(for: ref("b")))
        let copies = watchCopies(of: phone, pressed: [ref("b")])
        var whileSending: [Bool] = []
        await reader.beforeNextAnswer { [start] in
            whileSending = phone.watchBriefing(sentAt: start).messages(at: start).map(\.isSeen)
        }
        await phone.receive(receipt)
        XCTAssertEqual(whileSending, [false, false], "not confirmed before the 204")
        XCTAssertEqual(copies().first, [.unmarked, .seen], "the 204 alone publishes it")
    }

    func testAConflictNeverConfirmsAndTheReplacementReachesTheWatchUnmarked() async {
        let replaced = briefing([item("a", expires: 3_000), item("b", revision: "r2", expires: 3_000)], generated: -30)
        let reader = FakeBriefingReader(reads: [pair(), .success(.briefing(replaced))], seeing: [.success(.stale)])
        let phone = store(reader, defaults: nil)
        await phone.reload()
        let copies = watchCopies(of: phone, pressed: [ref("b")])
        phone.markSeen(ref("b"))
        await phone.settleSeen()
        XCTAssertFalse(copies().joined().contains(.seen))
        XCTAssertEqual(copies().last, [.unmarked, .unmarked])
    }

    func testARemoteAcknowledgementReachesTheWatchAndAnEarlierReadNeverTakesOneBack() async {
        let elsewhere = briefing(
            [item("a", expires: 3_000, seen: true), item("b", expires: 3_000, seen: false)], generated: -60)
        let behind = briefing(
            [item("a", expires: 3_000, seen: false), item("b", expires: 3_000, seen: false)], generated: -60)
        let reader = FakeBriefingReader(reads: [.success(.briefing(elsewhere)), .success(.briefing(behind))])
        let phone = store(reader, defaults: nil)
        let copies = watchCopies(of: phone)
        await phone.reload()
        XCTAssertEqual(copies().last, [.seen, .unmarked], "marked on another device")

        // A read sent before the 204 answers after it.
        await reader.holdReads()
        let earlier = Task { await phone.reload() }
        await settle { phone.isLoading }
        phone.markSeen(ref("b"))
        await phone.settleSeen()
        XCTAssertEqual(copies().last, [.seen, .seen])
        await reader.openReads()
        await earlier.value
        XCTAssertEqual(copies().last, [.seen, .seen])

        // Another owner starts with nothing.
        phone.signOut()
        phone.connect(FakeBriefingReader(reads: [pair()]))
        await phone.reload()
        XCTAssertEqual(copies().last, [.unmarked, .unmarked])
    }

    func testAStaleReceiptReadsTheReplacementAndIsNeverMovedToIt() async {
        let replaced = Result<JarvisHomeBriefingClient.Reading, Error>.success(.briefing(briefing(
            [item("a", revision: "r2", expires: 3_000), item("b", expires: 3_000)], generated: -30)))
        let reader = FakeBriefingReader(
            reads: [pair(), replaced], seeing: [.success(.stale), .success(.olderServer)])
        let store = store(reader, defaults: nil)
        await store.reload()
        store.markSeen(ref("a"))
        await store.settleSeen()
        XCTAssertEqual(store.selected?.ref, ref("a", "r2"), "read again, on the same message")
        XCTAssertEqual(store.notice, .changed)
        XCTAssertEqual(store.seenState(of: ref("a", "r2")), .unseen, "the replacement waits for its own press")

        XCTAssertTrue(store.canMarkSeen)
        store.markSeen(ref("b"))
        await store.settleSeen()
        XCTAssertFalse(store.canMarkSeen, "a server that cannot record it hides the eye")
        store.markSeen(ref("a", "r2"))
        await store.settleSeen()
        let seen = await reader.seen
        XCTAssertEqual(seen, [ref("a"), ref("b")])
    }

    func testANewOrderKeepsTheMessageBeingReadAndUpdatesTheCopiesWhenTheTimeIsUnchanged() async {
        let reader = FakeBriefingReader(reads: [pair(), pair(-60, ["b", "a"])])
        let store = store(reader, defaults: nil)
        await store.reload()
        var published: [[String]] = []
        store.onChange = { [unowned store] in published.append(store.widgetSection().value?.entries.map(\.id) ?? []) }
        await store.reload()
        XCTAssertEqual(store.selected?.id, "a")
        XCTAssertEqual(store.items.map(\.id), ["b", "a"])
        XCTAssertEqual(published.last, ["b", "a"])
        XCTAssertEqual(store.watchBriefing(sentAt: start).section.value?.entries.map(\.id), ["b", "a"])
    }

    func testAVisitStartsAtTheServersFirstAndALateReadNeverChangesTheSubject() async {
        let reader = FakeBriefingReader(reads: [pair(), pair(-60, ["b", "a"]), pair(), pair(-60, ["b", "a"])])
        let store = store(reader, defaults: nil)
        await store.beginVisit()
        XCTAssertEqual(store.selected?.id, "a")
        await store.reload()
        XCTAssertEqual(store.selected?.id, "a", "a refresh while reading keeps it")
        await store.beginVisit()
        XCTAssertEqual(store.selected?.id, "b", "the next visit opens on the new first")

        // A read that answers long after arriving keeps what is on screen; so does a touch.
        for touched in [false, true] {
            await reader.holdReads()
            clock.advance(JarvisHomeBriefingStore.freshOnVisit)
            let visit = Task { await store.beginVisit() }
            await settle { store.isLoading }
            let shown = store.selected?.id
            if touched { store.readerHolds() } else { clock.advance(5) }
            await reader.openReads()
            await visit.value
            XCTAssertEqual(store.selected?.id, shown)
        }
    }

    func testAnOlderTapOpensItsOwnMessageAndMarksNothing() async {
        let reader = FakeBriefingReader(reads: [pair(-60, ["b", "a"]), pair(-60, ["b", "a"])])
        let store = store(reader, defaults: nil)
        await store.focus(ref("a"))
        XCTAssertEqual(store.selected?.id, "a")
        await store.beginVisit()
        XCTAssertEqual(store.selected?.id, "a", "a tap's message is not replaced by the visit")
        await store.settleSeen()
        let seen = await reader.seen
        XCTAssertEqual(seen, [])
    }

    func testSeenIsAPostOfTheRevisionThatAnswersRecordedStaleOrOlderServer() async throws {
        for (status, expected) in [(204, JarvisHomeBriefingClient.Seeing.recorded), (409, .stale), (404, .olderServer)] {
            let transport = RecordingTransport(status: status, body: "")
            let client = JarvisHomeBriefingClient(client: try apiClient(transport))
            let result = try await client.markSeen(id: "a.b_c~1-2", expectedRevision: "r1")
            XCTAssertEqual(result, expected)
            let sent = await transport.sent
            XCTAssertEqual(sent.map(\.url.path), ["/api/home/briefing/a.b_c~1-2/seen"])
            XCTAssertEqual(sent.map(\.method), [.post])
            let body = try XCTUnwrap(sent.first?.body)
            XCTAssertEqual(try JSONSerialization.jsonObject(with: body) as? [String: String], ["expectedRevision": "r1"])
        }
        let client = JarvisHomeBriefingClient(client: try apiClient(RecordingTransport()))
        do {
            _ = try await client.markSeen(id: "a/b", expectedRevision: "r1")
            XCTFail("An id is a path segment")
        } catch {
            XCTAssertEqual(error as? JarvisClientError, .invalidRequest)
        }
    }

    func testAWatchFollowUpGoesWithItsExactMessageOrNotAtAll() async throws {
        let request = try WatchRequest.sendTurn("Yes, do that", about: ref("a"), account: "one")
        XCTAssertTrue(request.isValid)
        XCTAssertEqual(request.homeMessage, ref("a"))

        // An iPhone without follow-ups cannot read the request at all, so it can never send the words alone.
        enum EarlierAction: String, Decodable { case sendTurn }
        struct Earlier: Decodable { let action: EarlierAction }
        XCTAssertThrowsError(try JSONDecoder().decode(Earlier.self, from: WatchCodec.encode(request)))

        let signIn = SignIn("one")
        let accepted = RecordingTransport(body: "")
        try await watchSend(request, to: accepted, signIn: signIn)
        let requests = await accepted.sent
        let body = try XCTUnwrap(requests.first?.body)
        let turn = try XCTUnwrap(JSONSerialization.jsonObject(with: body) as? [String: Any])
        XCTAssertEqual(turn["text"] as? String, "Yes, do that")
        XCTAssertEqual(turn["homeBriefingRef"] as? [String: String], ["id": "a", "revision": "r1"])
        XCTAssertEqual(signIn.sessions, 1)

        // A replaced message: refused once, never retried as ordinary Chat.
        let replaced = RecordingTransport(status: 409, body: #"{"error":"stale_briefing"}"#)
        await assertRefused(.messageChanged, request, to: replaced, signIn: SignIn("one"), sent: 1)

        // Another sign-in or none: refused before a Chat session is asked for.
        for account in ["two", "", nil] {
            let other = SignIn(account)
            await assertRefused(.messageChanged, request, to: RecordingTransport(body: ""), signIn: other, sent: 0)
            XCTAssertEqual(other.sessions, 0)
        }
        // A sign-out while the session is made or while the token is read: nothing leaves.
        let duringSession = SignIn("one")
        duringSession.duringSession = { duringSession.account = "two" }
        await assertRefused(.messageChanged, request, to: RecordingTransport(body: ""), signIn: duringSession, sent: 0)
        let duringToken = SignIn("one")
        await assertRefused(
            .messageChanged, request, to: RecordingTransport(body: ""), signIn: duringToken, sent: 0,
            whileReadingToken: { duringToken.account = nil })
    }

    func testAWatchFollowUpWithoutASignInIsNeverBuiltOrSent() async throws {
        for account in [nil, ""] {
            XCTAssertThrowsError(try WatchRequest.sendTurn("Yes", about: ref("a"), account: account)) {
                XCTAssertEqual($0 as? WatchFailure, .messageChanged)
            }
        }
        // Built by hand, or by an earlier build, it is refused where it arrives.
        for data in [#"{"id":"a","revision":"r1"}"#, #"{"id":"a","revision":"r1","account":""}"#] {
            let request = WatchRequest(action: .sendHomeTurn, text: "Yes", data: Data(data.utf8))
            XCTAssertFalse(request.isValid)
            let signIn = SignIn("one")
            await assertRefused(.invalidRequest, request, to: RecordingTransport(body: ""), signIn: signIn, sent: 0)
            XCTAssertEqual(signIn.sessions, 0)
        }

        // Ordinary Chat names no message and needs no sign-in of a copy.
        let plain = RecordingTransport(body: "")
        try await watchSend(WatchRequest(action: .sendTurn, text: "Hi"), to: plain, signIn: SignIn(nil))
        let sent = await plain.sent
        let body = try XCTUnwrap(sent.first?.body)
        let turn = try XCTUnwrap(JSONSerialization.jsonObject(with: body) as? [String: Any])
        XCTAssertNil(turn["homeBriefingRef"])
    }

    func testTheSignInIsKnownBeforeTheAppConnectsAndGoneAfterSignOut() async {
        let (defaults, suite) = seenDefaults()
        defer { defaults.removePersistentDomain(forName: suite) }
        let first = store(FakeBriefingReader(), defaults: defaults)
        let starting = JarvisHomeBriefingStore(defaults: defaults)
        XCTAssertNotNil(first.account)
        XCTAssertEqual(starting.signedInAccount, first.account)
        first.signOut()
        XCTAssertNil(starting.signedInAccount)
        XCTAssertNil(first.signedInAccount)
    }

    /// The sign-in the iPhone holds, and how often a Chat session was asked for.
    @MainActor private final class SignIn {
        var account: String?
        var sessions = 0
        var duringSession: () -> Void = {}
        init(_ account: String?) { self.account = account }
    }

    private func watchSend(
        _ request: WatchRequest, to transport: RecordingTransport, signIn: SignIn,
        whileReadingToken: (@MainActor @Sendable () -> Void)? = nil
    ) async throws {
        let chat = JarvisChatClient(client: try apiClient(transport, whileReadingToken: whileReadingToken))
        _ = try await WatchChatTurn.send(request, through: chat, account: { signIn.account }, session: {
            signIn.sessions += 1
            signIn.duringSession()
            return "12"
        })
    }

    private func assertRefused(
        _ failure: WatchFailure, _ request: WatchRequest, to transport: RecordingTransport, signIn: SignIn, sent: Int,
        whileReadingToken: (@MainActor @Sendable () -> Void)? = nil, line: UInt = #line
    ) async {
        do {
            try await watchSend(request, to: transport, signIn: signIn, whileReadingToken: whileReadingToken)
            XCTFail("Expected a refusal", line: line)
        } catch {
            XCTAssertEqual(error as? WatchFailure, failure, line: line)
        }
        let count = await transport.sent.count
        XCTAssertEqual(count, sent, line: line)
    }

    private func apiClient(
        _ transport: RecordingTransport, whileReadingToken: (@MainActor @Sendable () -> Void)? = nil
    ) throws -> JarvisClient {
        try JarvisClient(
            configuration: JarvisClientConfiguration(baseURL: URL(string: "https://api.example.invalid/api")!),
            transport: transport, tokenStore: StoreTokenStore(whileReading: whileReadingToken),
            accessTokenProvider: StoreTokenProvider())
    }

    // MARK: Fixtures

    func testTheFixtureReaderAnswersLikeTheBackend() async throws {
        let reader = JarvisHomeBriefingFixtureReader(now: start)
        guard case .briefing(let first) = try await reader.read() else { return XCTFail("Expected a briefing") }
        XCTAssertEqual(first.items.count, 3)
        XCTAssertEqual(first.items.map(\.seen), [false, false, false])
        var result = try await reader.markSeen(id: "fixture-leave", expectedRevision: first.items[0].revision)
        XCTAssertEqual(result, .recorded)
        result = try await reader.markSeen(id: "fixture-leave", expectedRevision: "older")
        XCTAssertEqual(result, .stale)
    }
}

private final class TestClock: @unchecked Sendable {
    private let lock = NSLock()
    private var current: Date

    init(_ date: Date) { current = date }

    var value: Date { lock.withLock { current } }

    func advance(_ seconds: TimeInterval) { lock.withLock { current = current.addingTimeInterval(seconds) } }
}

/// Stands in for `Task.sleep`: every wait is recorded and ends only when the test fires it, or when its task is cancelled.
private final class ManualSleeper: @unchecked Sendable {
    private let lock = NSLock()
    private var entries: [(seconds: TimeInterval, continuation: CheckedContinuation<Void, Never>?, done: Bool)] = []

    var waits: [TimeInterval] { lock.withLock { entries.map(\.seconds) } }

    func sleep(_ seconds: TimeInterval) async throws {
        let index = lock.withLock { () -> Int in
            entries.append((seconds, nil, false))
            return entries.count - 1
        }
        await withTaskCancellationHandler {
            await withCheckedContinuation { continuation in
                let resume = lock.withLock { () -> Bool in
                    if entries[index].done { return true }
                    entries[index].continuation = continuation
                    return false
                }
                if resume { continuation.resume() }
            }
        } onCancel: {
            finish(index)
        }
        try Task.checkCancellation()
    }

    func fire(_ index: Int) { finish(index) }

    func fireAll() { for index in 0..<waits.count { finish(index) } }

    private func finish(_ index: Int) {
        let continuation = lock.withLock { () -> CheckedContinuation<Void, Never>? in
            guard index < entries.count, !entries[index].done else { return nil }
            entries[index].done = true
            defer { entries[index].continuation = nil }
            return entries[index].continuation
        }
        continuation?.resume()
    }
}

private actor FakeBriefingReader: JarvisHomeBriefingReading {
    private var reads: [Result<JarvisHomeBriefingClient.Reading, Error>]
    private var readsOpen: Bool
    private var readGate: [CheckedContinuation<Void, Never>] = []
    private(set) var readCount = 0
    private var seeing: [Result<JarvisHomeBriefingClient.Seeing, Error>]
    private(set) var seen: [JarvisHomeBriefingRef] = []

    /// `holdsReads` keeps an answer back until the test opens the gate, so the order of events is the test's and no
    /// real time is involved. Without a scripted answer a receipt is recorded.
    init(
        reads: [Result<JarvisHomeBriefingClient.Reading, Error>] = [],
        seeing: [Result<JarvisHomeBriefingClient.Seeing, Error>] = [],
        holdsReads: Bool = false
    ) {
        self.reads = reads
        self.seeing = seeing
        readsOpen = !holdsReads
    }

    func holdReads() { readsOpen = false }

    private var answering: (@MainActor @Sendable () -> Void)?

    func beforeNextAnswer(_ run: @escaping @MainActor @Sendable () -> Void) { answering = run }

    private func runBeforeAnswer() async {
        guard let run = answering else { return }
        answering = nil
        await run()
    }

    func markSeen(id: String, expectedRevision: String) async throws -> JarvisHomeBriefingClient.Seeing {
        seen.append(JarvisHomeBriefingRef(id: id, revision: expectedRevision))
        await runBeforeAnswer()
        return seeing.isEmpty ? .recorded : try seeing.removeFirst().get()
    }

    func openReads() {
        readsOpen = true
        readGate.forEach { $0.resume() }
        readGate = []
    }

    func read() async throws -> JarvisHomeBriefingClient.Reading {
        readCount += 1
        await runBeforeAnswer()
        if !readsOpen { await withCheckedContinuation { readGate.append($0) } }
        guard !reads.isEmpty else { throw JarvisClientError.networkFailure }
        return try reads.removeFirst().get()
    }
}

/// Holds reads of the saved copy until released, like a slow disk.
private actor HeldCacheStorage: JarvisCacheStorage {
    private let inner: any JarvisCacheStorage
    private var held = true
    private var gate: [CheckedContinuation<Void, Never>] = []

    init(_ inner: any JarvisCacheStorage) { self.inner = inner }

    func release() {
        held = false
        gate.forEach { $0.resume() }
        gate = []
    }

    func read(account: String, key: String) async -> JarvisCacheEntry? {
        if held { await withCheckedContinuation { gate.append($0) } }
        return await inner.read(account: account, key: key)
    }

    func write(_ entry: JarvisCacheEntry, account: String, key: String) async {
        await inner.write(entry, account: account, key: key)
    }

    func remove(account: String, key: String) async { await inner.remove(account: account, key: key) }

    func remove(account: String, keyPrefix: String) async { await inner.remove(account: account, keyPrefix: keyPrefix) }

    func removeAll() async { await inner.removeAll() }
}

private actor RecordingTransport: HTTPTransport {
    private let status: Int
    private let body: String
    private var first: [HTTPResponse]
    private(set) var sent: [HTTPRequest] = []

    /// `first` are answered before the standing `status` and `body`.
    init(status: Int = 200, body: String? = nil, first: [HTTPResponse] = []) {
        self.status = status
        self.body = body ?? #"{"state":"empty","generatedAt":null,"items":[]}"#
        self.first = first
    }

    func send(_ request: HTTPRequest) async throws -> HTTPResponse {
        sent.append(request)
        if !first.isEmpty { return first.removeFirst() }
        return HTTPResponse(statusCode: status, body: Data(body.utf8))
    }
}

private struct StoreTokenStore: TokenStore {
    var whileReading: (@MainActor @Sendable () -> Void)?
    func read() async throws -> String? {
        if let whileReading { await whileReading() }
        return "session.fixture.token"
    }
    func write(_ token: String) async throws {}
    func delete() async throws {}
}

private struct StoreTokenProvider: AccessTokenProvider {
    func currentToken(for request: HTTPRequest) async throws -> String { "entra.fixture.token" }
    func requestSignIn() async {}
}
