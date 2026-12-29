import Foundation
import XCTest
@testable import JarvisCore

@MainActor
final class JarvisHomeBriefingStoreTests: XCTestCase {
    private let start = Date(timeIntervalSince1970: 1_800_000_000)
    private let clock = TestClock(Date(timeIntervalSince1970: 1_800_000_000))

    private func item(
        _ id: String, revision: String = "r1", expires: TimeInterval = 600, feedback: JarvisHomeBriefingItem.Feedback? = nil
    ) -> JarvisHomeBriefingItem {
        JarvisHomeBriefingItem(
            id: id, revision: revision, headline: "Leave at 14:10 for \(id)", body: "Traffic is heavy, so leave at 14:10 to arrive.",
            highlights: ["14:10"], expiresAt: start.addingTimeInterval(expires), feedback: feedback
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

    func testAnAcceptedBriefingFollowsTheReadRulesAndWaitsForAVote() async {
        let reader = FakeBriefingReader(
            reads: [.success(.briefing(briefing([item("a")], generated: -60)))],
            writes: [.success(.briefing(briefing([item("a", revision: "r2", feedback: .up)], generated: -5)))],
            holdsWrites: true
        )
        let store = makeStore(reader)
        await store.reload()
        store.accept(briefing([item("a"), item("b")], generated: -20))
        XCTAssertEqual(store.items.map(\.id), ["a", "b"], "a newer returned briefing is adopted")
        store.accept(briefing([item("old")], generated: -3_600))
        XCTAssertEqual(store.items.map(\.id), ["a", "b"], "an older one never replaces a newer one")

        let vote = Task { await store.act(.up, on: "a") }
        await settle { !store.pending.isEmpty }
        store.accept(briefing([item("late")], generated: -10))
        XCTAssertEqual(store.items.map(\.id), ["a", "b"], "while a vote is on its way its answer decides")
        await reader.openWrites()
        await vote.value
        XCTAssertEqual(store.items.map(\.id), ["a"])
        XCTAssertEqual(store.items[0].feedback, .up)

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
            writes: [.failure(JarvisClientError.rateLimited(retryAfter: .seconds(120)))]
        )
        let held = makeStore(limited)
        await held.reload()
        await held.act(.up, on: "a")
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

    // MARK: Turning

    /// Starts one reading time of a short message and returns its wait, once the store sleeps on it.
    private func startTurn(_ store: JarvisHomeBriefingStore, _ sleeper: ManualSleeper) async -> (Task<Void, Never>, Int) {
        let reading = { sleeper.waits.filter { $0 == 18 }.count }
        let before = reading()
        let turn = Task { await store.turnAfterDwell() }
        await settle { reading() > before }
        return (turn, sleeper.waits.lastIndex(of: 18) ?? 0)
    }

    private func turnOnce(_ store: JarvisHomeBriefingStore, _ sleeper: ManualSleeper) async {
        let (turn, wait) = await startTurn(store, sleeper)
        sleeper.fire(wait)
        await turn.value
    }

    func testTheMessageTurnsAfterItsReadingTimeWithoutReadingOrRepublishing() async {
        let sleeper = ManualSleeper()
        let reader = FakeBriefingReader(reads: [
            .success(.briefing(briefing([item("a", expires: 3_000), item("b", expires: 3_000)]))),
        ])
        let store = makeStore(reader, sleeper: sleeper)
        await store.reload()
        var publishes = 0
        store.onChange = { publishes += 1 }
        for expected in ["b", "a"] {
            await turnOnce(store, sleeper)
            XCTAssertEqual(store.selected?.id, expected)
        }
        XCTAssertEqual(publishes, 0, "a turn never rewrites the Lock Screen or Watch copy")
        let reads = await reader.readCount
        XCTAssertEqual(reads, 1)

        let single = makeStore(
            FakeBriefingReader(reads: [.success(.briefing(briefing([item("a", expires: 3_000)])))]), sleeper: sleeper)
        await single.reload()
        await single.turnAfterDwell()
        XCTAssertFalse(sleeper.waits.dropFirst(3).contains(18), "one message has no reading timer")
    }

    func testReadingTimeGrowsWithTheTextBetweenEighteenAndTwentyFiveSeconds() {
        func dwell(_ length: Int) -> TimeInterval {
            JarvisHomeBriefingSelection.dwell(for: JarvisHomeBriefingItem(
                id: "a", revision: "r", headline: String(repeating: "x", count: length), body: "", highlights: [],
                expiresAt: start
            ))
        }
        XCTAssertEqual(dwell(10), 18)
        XCTAssertEqual(dwell(100), 20, accuracy: 0.001)
        XCTAssertEqual(dwell(400), 25)
    }

    func testAHeldOrOvertakenTurnKeepsWhatIsShownAndStaleMessagesStillTurn() async {
        let sleeper = ManualSleeper()
        let reader = FakeBriefingReader(reads: [
            .success(.briefing(briefing([item("a", expires: 3_000), item("b", expires: 3_000)]))),
            .success(.briefing(briefing([item("c", expires: 3_000), item("a", revision: "r2", expires: 3_000)], generated: -30))),
            .failure(JarvisClientError.networkFailure),
        ])
        let store = makeStore(reader, sleeper: sleeper)
        await store.reload()

        let (held, _) = await startTurn(store, sleeper)
        held.cancel()
        await held.value
        XCTAssertEqual(store.selected?.id, "a", "a hold keeps the message")

        let (overtaken, wait) = await startTurn(store, sleeper)
        await store.reload()
        XCTAssertEqual(store.selected?.ref, JarvisHomeBriefingRef(id: "a", revision: "r2"), "the read message survives")
        sleeper.fire(wait)
        await overtaken.value
        XCTAssertEqual(store.selected?.id, "a", "the old reading time never turns the new revision")

        await store.reload()
        XCTAssertTrue(store.isShowingOldItems)
        await turnOnce(store, sleeper)
        XCTAssertEqual(store.selected?.id, "c", "a failed refresh does not stop the messages still true")
    }

    func testAPressRightAfterATurnActsOnTheMessageBeingRead() async {
        let sleeper = ManualSleeper()
        let after = briefing(
            [item("a", revision: "r2", expires: 3_000, feedback: .up), item("b", expires: 3_000)], generated: -5)
        let reader = FakeBriefingReader(
            reads: [.success(.briefing(briefing([item("a", expires: 3_000), item("b", expires: 3_000)])))],
            writes: [.success(.briefing(after))], holdsWrites: true
        )
        let store = makeStore(reader, sleeper: sleeper)
        await store.reload()
        await turnOnce(store, sleeper)
        clock.advance(0.4)
        XCTAssertTrue(store.settleRecentTurn())
        XCTAssertEqual(store.selected?.ref, JarvisHomeBriefingRef(id: "a", revision: "r1"))

        let (saving, wait) = await startTurn(store, sleeper)
        let vote = Task { await store.act(.up, on: "a") }
        await settle { !store.pending.isEmpty }
        sleeper.fire(wait)
        await saving.value
        XCTAssertEqual(store.selected?.id, "a", "nothing turns while a vote is being saved")
        await reader.openWrites()
        await vote.value
        let sent = await reader.sent
        XCTAssertEqual(sent, [FakeBriefingReader.Sent(action: .up, id: "a", revision: "r1")])

        await turnOnce(store, sleeper)
        clock.advance(JarvisHomeBriefingStore.settleWindow + 1)
        XCTAssertFalse(store.settleRecentTurn(), "read long enough, the press is for what is shown")
        XCTAssertEqual(store.selected?.id, "b")
        await turnOnce(store, sleeper)
        store.step(1)
        XCTAssertFalse(store.settleRecentTurn(), "his own step is what he reads")
        XCTAssertEqual(store.selected?.id, "b")
    }

    func testWithMotionOffNothingTurnsUntilDanStartsItAndHisChoiceIsKept() {
        let store = makeStore(FakeBriefingReader())
        XCTAssertTrue(store.wantsTurns(motionOff: false))
        XCTAssertFalse(store.wantsTurns(motionOff: true))
        store.setTurns(true)
        XCTAssertTrue(store.wantsTurns(motionOff: true))
        store.setTurns(false)
        XCTAssertFalse(store.wantsTurns(motionOff: false))
        store.disconnect()
        XCTAssertTrue(store.wantsTurns(motionOff: false), "another account starts fresh")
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
        let sent = await reader.sent
        XCTAssertTrue(sent.isEmpty, "nothing is generated or sent")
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

    func testEmptyIsOnlyAFreshConfirmedAnswerAndAnEmptiedBriefingIsConfirmedByTheServer() async {        let reader = FakeBriefingReader(
            reads: [
                .success(.briefing(briefing([], state: .empty))), .success(.briefing(briefing([item("a", expires: 4_000)], generated: -10))),
            ],
            writes: [.success(.briefing(briefing([], state: .ready, generated: -5)))]
        )
        let store = makeStore(reader)
        await store.reload()
        XCTAssertEqual(store.phase, .empty)
        clock.advance(JarvisWidgetPolicy.staleAfter(.briefing) + 1)
        XCTAssertEqual(store.phase, .unconfirmed, "an old confirmation is not drawn as empty, like the widget")

        await store.reload()
        XCTAssertEqual(store.phase, .ready)
        await store.act(.dismiss, on: "a")
        XCTAssertEqual(store.phase, .empty, "the server's own answer to the dismissal left nothing to show")
        XCTAssertEqual(store.widgetSection().value?.state, .empty)
    }

    func testStepWrapsAndSelectionSurvivesAReplacement() async {
        let reader = FakeBriefingReader(reads: [
            .success(.briefing(briefing([item("a"), item("b"), item("c")], generated: -60))),
            .success(.briefing(briefing([item("x"), item("c"), item("b")], generated: -30))),
        ])
        let store = makeStore(reader)
        await store.reload()
        store.step(-1)
        XCTAssertEqual(store.selected?.id, "c")
        store.step(1)
        XCTAssertEqual(store.selected?.id, "a")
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

    // MARK: Feedback

    func testAVoteSendsTheRevisionAndAdoptsTheServersAnswer() async {
        let reader = FakeBriefingReader(
            reads: [.success(.briefing(briefing([item("a"), item("b")])))],
            writes: [.success(.briefing(briefing([item("a", revision: "r2", feedback: .up), item("b")], generated: -30)))]
        )
        let store = makeStore(reader)
        await store.reload()
        await store.act(.up, on: "a")
        let sent = await reader.sent
        XCTAssertEqual(sent, [.init(action: .up, id: "a", revision: "r1")])
        XCTAssertEqual(store.items[0].revision, "r2")
        XCTAssertEqual(store.items[0].feedback, .up)
        XCTAssertTrue(store.pending.isEmpty)
        await store.act(.up, on: "a")
        let again = await reader.sent.count
        XCTAssertEqual(again, 1, "repeating the same vote sends nothing")
    }

    func testADismissedMessageStaysGoneEvenIfALaterReadStillHasIt() async {
        let reader = FakeBriefingReader(
            reads: [
                .success(.briefing(briefing([item("a"), item("b")]))),
                .success(.briefing(briefing([item("a"), item("b")], generated: -10))),
            ],
            writes: [.success(.briefing(briefing([item("b")], generated: -30)))]
        )
        let store = makeStore(reader)
        await store.reload()
        await store.act(.dismiss, on: "a")
        XCTAssertEqual(store.items.map(\.id), ["b"])
        await store.reload()
        XCTAssertEqual(store.items.map(\.id), ["b"])
    }

    func testAStaleRefusalShowsTheLatestAndSaysSo() async {
        let reader = FakeBriefingReader(
            reads: [.success(.briefing(briefing([item("a")])))],
            writes: [.success(.stale(current: briefing([item("a", revision: "r9")], generated: -20)))]
        )
        let store = makeStore(reader)
        await store.reload()
        await store.act(.down, on: "a")
        XCTAssertEqual(store.notice, .changed)
        XCTAssertEqual(store.items[0].revision, "r9")

        let bare = FakeBriefingReader(
            reads: [.success(.briefing(briefing([item("a")]))), .success(.briefing(briefing([item("a", revision: "r3")], generated: -5)))],
            writes: [.success(.stale(current: nil))]
        )
        let other = makeStore(bare)
        await other.reload()
        await other.act(.dismiss, on: "a")
        XCTAssertEqual(other.notice, .changed)
        XCTAssertEqual(other.items[0].revision, "r3", "without a usable answer the briefing is read again")
    }

    func testFailedWritesSayWhyAndChangeNothing() async {
        let reader = FakeBriefingReader(
            reads: [.success(.briefing(briefing([item("a")])))],
            writes: [.failure(JarvisClientError.rateLimited(retryAfter: nil)), .failure(JarvisClientError.networkFailure)]
        )
        let store = makeStore(reader)
        await store.reload()
        await store.act(.up, on: "a")
        XCTAssertEqual(store.notice, .busy)
        await store.act(.up, on: "a")
        XCTAssertEqual(store.notice, .saveFailed)
        XCTAssertEqual(store.items.map(\.revision), ["r1"])
        XCTAssertNil(store.items[0].feedback)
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

    func testATapDuringAVoteWaitsForTheServersAnswerAndSaysOnlyThatTheLatestIsShown() async {
        let reader = FakeBriefingReader(
            reads: [
                .success(.briefing(briefing([item("a"), item("b")]))),
                .success(.briefing(briefing([item("a", revision: "r2", feedback: .up), item("b")], generated: -10))),
            ],
            writes: [.success(.briefing(briefing([item("a", revision: "r2", feedback: .up), item("b")], generated: -30)))],
            holdsWrites: true
        )
        let store = makeStore(reader)
        await store.reload()
        let vote = Task { await store.act(.up, on: "a") }
        await settle { store.pending.contains("a") }
        XCTAssertTrue(store.pending.contains("a"))
        let tap = Task { await store.focus(.init(id: "a", revision: "r1")) }
        for _ in 0..<50 { await Task.yield() }
        var reads = await reader.readCount
        XCTAssertEqual(reads, 1, "the tap reads nothing while the vote has no answer")
        XCTAssertNil(store.notice)

        await reader.openWrites()
        await vote.value
        await tap.value
        reads = await reader.readCount
        XCTAssertEqual(reads, 2, "then one read that arrived after the tap decides")
        XCTAssertTrue(store.pending.isEmpty)
        XCTAssertEqual(store.selected?.id, "a")
        XCTAssertEqual(store.items[0].revision, "r2")
        XCTAssertEqual(store.notice, .latest, "a vote changes the revision, so this must not claim new content")
        let sent = await reader.sent
        XCTAssertEqual(sent.count, 1)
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

    func testOnlyTheReadAndTheFeedbackPathsAreEverRequested() async throws {
        let transport = RecordingTransport()
        let client = JarvisHomeBriefingClient(client: try JarvisClient(
            configuration: JarvisClientConfiguration(baseURL: URL(string: "https://api.example.invalid/api")!),
            transport: transport, tokenStore: StoreTokenStore(), accessTokenProvider: StoreTokenProvider()
        ))
        _ = try await client.read()
        _ = try await client.send(.down, id: "a.b_c~1-2", expectedRevision: "r1")
        _ = try await client.send(.dismiss, id: "a", expectedRevision: "r1")
        for bad in ["", "../x", "a/b", "a?b", "a b", "é", String(repeating: "x", count: 129)] {
            do {
                _ = try await client.send(.up, id: bad, expectedRevision: "r1")
                XCTFail("\(bad) must not become a path")
            } catch {
                XCTAssertEqual(error as? JarvisClientError, .invalidRequest)
            }
        }
        let sent = await transport.sent
        XCTAssertEqual(sent.map(\.url.path), ["/api/home/briefing", "/api/home/briefing/a.b_c~1-2/feedback", "/api/home/briefing/a/feedback"])
        XCTAssertEqual(sent.map(\.method), [.get, .post, .post])
        let body = try XCTUnwrap(sent[1].body)
        XCTAssertEqual(try JSONSerialization.jsonObject(with: body) as? [String: String], ["expectedRevision": "r1", "action": "down"])
    }

    func testAFeedbackConflictCarriesTheServersCurrentBriefing() async throws {
        let current = #"{"state":"ready","generatedAt":"2026-05-01T10:00:00Z","items":[{"id":"a","revision":"r2","headline":"Leave at 14:10","body":"Leave at 14:10 now.","highlights":["14:10"],"expiresAt":"2026-05-01T12:00:00Z","feedback":null}]}"#
        let transport = RecordingTransport(status: 409, body: #"{"error":"stale_briefing","current":\#(current)}"#)
        let client = JarvisHomeBriefingClient(client: try JarvisClient(
            configuration: JarvisClientConfiguration(baseURL: URL(string: "https://api.example.invalid/api")!),
            transport: transport, tokenStore: StoreTokenStore(), accessTokenProvider: StoreTokenProvider()
        ))
        guard case .stale(let latest) = try await client.send(.up, id: "a", expectedRevision: "r1") else { return XCTFail("Expected a conflict") }
        XCTAssertEqual(latest?.items.first?.revision, "r2")
    }

    // MARK: Seen (#2690)

    private func seenDefaults() -> (UserDefaults, String) {
        let suite = "home.briefing.seen." + UUID().uuidString
        return (UserDefaults(suiteName: suite)!, suite)
    }

    private func store(_ reader: FakeBriefingReader, defaults: UserDefaults?, sleeper: ManualSleeper? = nil) -> JarvisHomeBriefingStore {
        let clock = clock
        let store = JarvisHomeBriefingStore(
            now: { clock.value },
            sleep: { seconds in
                if let sleeper { try await sleeper.sleep(seconds) } else { try await Task.sleep(for: .seconds(3_600)) }
            },
            defaults: defaults)
        store.connect(reader)
        return store
    }

    /// Starts one reading time of the selected message and returns once the store waits for it.
    private func startReading(_ store: JarvisHomeBriefingStore, _ sleeper: ManualSleeper) async -> Task<Void, Never> {
        let waits = { sleeper.waits.filter { $0 == 18 }.count }
        let before = waits()
        let reading = Task { await store.readSelected() }
        await settle { waits() > before }
        return reading
    }

    private func ref(_ id: String, _ revision: String = "r1") -> JarvisHomeBriefingRef {
        JarvisHomeBriefingRef(id: id, revision: revision)
    }

    private func pair(_ generated: TimeInterval = -60, _ ids: [String] = ["a", "b"]) -> Result<JarvisHomeBriefingClient.Reading, Error> {
        .success(.briefing(briefing(ids.map { item($0, expires: 3_000) }, generated: generated)))
    }

    func testAMessageIsSeenOnlyAfterItsReadingTimeInViewNeverForAReadADrawOrAQuickTurn() async {
        let sleeper = ManualSleeper()
        let reader = FakeBriefingReader(reads: [pair()])
        let store = store(reader, defaults: nil, sleeper: sleeper)
        await store.reload()
        XCTAssertEqual(store.selectedID, "a", "selected before any reading time")
        _ = store.widgetSection()
        _ = store.watchBriefing(sentAt: start)
        // Out of view before the reading time is over, and quick steps past it.
        let skimmed = await startReading(store, sleeper)
        skimmed.cancel()
        await skimmed.value
        store.step(1)
        store.step(1)
        await store.settleSeen()
        var seen = await reader.seen
        XCTAssertEqual(seen, [])

        for _ in 0..<2 {
            let reading = await startReading(store, sleeper)
            sleeper.fire(sleeper.waits.lastIndex(of: 18) ?? 0)
            await reading.value
            await store.settleSeen()
        }
        // The turning card records each message it kept for its whole reading time, once.
        for _ in 0..<3 {
            let turn = Task { await store.turnAfterDwell() }
            let waits = sleeper.waits.count
            await settle { sleeper.waits.count > waits }
            sleeper.fire(sleeper.waits.lastIndex(of: 18) ?? 0)
            await turn.value
            await store.settleSeen()
        }
        seen = await reader.seen
        XCTAssertEqual(seen, [ref("a"), ref("b")])
        let reads = await reader.readCount
        XCTAssertEqual(reads, 1, "a receipt alone reads nothing while the card is on screen")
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
        restarted.disconnect()
        restarted.connect(failing)
        await restarted.reload()
        restarted.markSeen(ref("b"))
        await restarted.settleSeen()
        restarted.disconnect()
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

    func testALapseFoundByTheStoresOwnRequestKeepsReceiptsForTheSameSignIn() async throws {
        for foundByARead in [false, true] {
            let (defaults, suite) = seenDefaults()
            defer { defaults.removePersistentDomain(forName: suite) }
            let required = JarvisClientError.signInRequired
            let reader = FakeBriefingReader(
                reads: [pair(), .failure(required)],
                seeing: foundByARead ? [.failure(JarvisClientError.networkFailure)] : [.failure(required)])
            let store = store(reader, defaults: defaults)
            await store.reload()
            let account = store.account
            if foundByARead {
                store.markSeen(ref("a"))
                await store.settleSeen()
                await reader.beforeNextAnswer(lapse(store))
                await store.reload()
            } else {
                await reader.beforeNextAnswer(lapse(store))
                store.markSeen(ref("a"))
                await store.settleSeen()
                await settle { !store.isConnected }
                for _ in 0..<50 { await Task.yield() }
            }
            XCTAssertNil(store.signedInAccount, "signed out while lapsed")

            // The app can start again without a session, and the Watch can still deliver what it queued.
            store.disconnect()
            let receipt = try XCTUnwrap(account.map { JarvisHomeSeenReceipt(account: $0, ref: ref("b")) })
            await store.receive(receipt)

            let back = FakeBriefingReader(reads: [pair()])
            store.connect(back)
            XCTAssertEqual(store.account, account)
            await store.reload()
            await store.settleSeen()
            let sent = await back.seen
            XCTAssertEqual(sent, [ref("a"), ref("b")], "found by a read: \(foundByARead)")
        }
    }

    func testASignOutDiscardsWhatALapseOrAnEarlierOwnerLeft() async {
        let (defaults, suite) = seenDefaults()
        defer { defaults.removePersistentDomain(forName: suite) }
        let reader = FakeBriefingReader(reads: [pair()], seeing: [.failure(JarvisClientError.signInRequired)])
        let store = store(reader, defaults: defaults)
        await store.reload()
        await reader.beforeNextAnswer(lapse(store))
        store.markSeen(ref("a"))
        await settle { !store.isConnected }
        for _ in 0..<50 { await Task.yield() }

        // Back in, then signed out before anything could be sent: nothing waits for the next sign-in.
        let offline = FakeBriefingReader(reads: [pair()], seeing: [.failure(JarvisClientError.networkFailure)])
        store.connect(offline)
        let account = store.account
        await store.reload()
        await store.settleSeen()
        store.disconnect()
        let next = FakeBriefingReader(reads: [pair()])
        store.connect(next)
        XCTAssertNotEqual(store.account, account)
        await store.reload()
        await store.settleSeen()
        let sent = await next.seen
        XCTAssertEqual(sent, [])
    }

    func testARefusedSignInKeepsTheReceiptWithoutRepeatingAndAnotherOwnerDropsIt() async {
        let required = Result<JarvisHomeBriefingClient.Seeing, Error>.failure(JarvisClientError.signInRequired)
        let reader = FakeBriefingReader(
            reads: [pair(), pair(), pair()],
            seeing: [required, required, .failure(JarvisClientError.notOwner)])
        let store = store(reader, defaults: nil)
        await store.reload()
        store.markSeen(ref("a"))
        await store.settleSeen()
        store.markSeen(ref("a"))
        await store.settleSeen()
        var seen = await reader.seen
        XCTAssertEqual(seen.count, 1, "kept, and not repeated until a read succeeds")

        for _ in 0..<2 {
            await store.reload()
            await store.settleSeen()
        }
        seen = await reader.seen
        XCTAssertEqual(seen, [ref("a"), ref("a"), ref("a")])
        await store.reload()
        store.markSeen(ref("a"))
        await store.settleSeen()
        seen = await reader.seen
        XCTAssertEqual(seen.count, 3, "not the owner: dropped for good")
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

    func testAStaleOrUnknownReceiptIsNotRepeatedOrMovedToAReplacement() async {
        let replaced = Result<JarvisHomeBriefingClient.Reading, Error>.success(.briefing(briefing(
            [item("a", revision: "r2", expires: 3_000), item("b", expires: 3_000)], generated: -30)))
        let reader = FakeBriefingReader(
            reads: [pair(), replaced], seeing: [.success(.stale), .success(.olderServer)])
        let store = store(reader, defaults: nil)
        await store.reload()
        store.markSeen(ref("a"))
        await store.settleSeen()
        XCTAssertEqual(store.items.map(\.revision), ["r1", "r1"], "nothing moves under him")
        // The next usual refresh reads the change.
        await store.ensure()
        XCTAssertEqual(store.selected?.ref, ref("a", "r2"))
        store.markSeen(ref("b"))
        await store.settleSeen()
        store.markSeen(ref("a"))
        store.markSeen(ref("b"))
        await store.settleSeen()
        let seen = await reader.seen
        XCTAssertEqual(seen, [ref("a"), ref("b")])
    }

    func testANewOrderKeepsTheMessageBeingReadAndUpdatesTheCopiesWhenTheTimeIsUnchanged() async {
        let sleeper = ManualSleeper()
        let reader = FakeBriefingReader(reads: [pair(), pair(-60, ["b", "a"])])
        let store = store(reader, defaults: nil, sleeper: sleeper)
        await store.reload()
        var published: [[String]] = []
        store.onChange = { [unowned store] in published.append(store.widgetSection().value?.entries.map(\.id) ?? []) }
        await store.reload()
        XCTAssertEqual(store.selected?.id, "a")
        XCTAssertEqual(store.items.map(\.id), ["b", "a"])
        XCTAssertEqual(published.last, ["b", "a"])
        XCTAssertEqual(store.watchBriefing(sentAt: start).section.value?.entries.map(\.id), ["b", "a"])

        // Turning still moves through the new order.
        let turn = Task { await store.turnAfterDwell() }
        await settle { sleeper.waits.contains(18) }
        sleeper.fire(sleeper.waits.lastIndex(of: 18) ?? 0)
        await turn.value
        XCTAssertEqual(store.selected?.id, "b")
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

    func testAnOlderTapOpensItsOwnMessageAndCountsAsSeen() async {
        let reader = FakeBriefingReader(reads: [pair(-60, ["b", "a"]), pair(-60, ["b", "a"])])
        let store = store(reader, defaults: nil)
        await store.focus(ref("a"))
        XCTAssertEqual(store.selected?.id, "a")
        await store.beginVisit()
        XCTAssertEqual(store.selected?.id, "a", "a tap's message is not replaced by the visit")
        await store.settleSeen()
        var seen = await reader.seen
        XCTAssertEqual(seen, [ref("a")])

        clock.advance(JarvisHomeBriefingStore.freshOnVisit)
        await store.focus(nil)
        await store.settleSeen()
        seen = await reader.seen
        XCTAssertEqual(seen, [ref("a")], "a tap that named no message records nothing")
    }

    func testAVoteStaysOnTheRevisionShownAndAVanishedMessageTakesNoAction() async {
        let voted = briefing([item("a", revision: "r2", expires: 3_000, feedback: .up), item("b", expires: 3_000)], generated: -5)
        let reader = FakeBriefingReader(
            reads: [pair(), pair(-4, ["b"])], writes: [.success(.briefing(voted))])
        let store = store(reader, defaults: nil)
        await store.reload()
        await store.act(.up, on: "a", revision: "r0")
        XCTAssertEqual(store.notice, .changed)
        var sent = await reader.sent
        XCTAssertEqual(sent, [])
        await store.act(.up, on: "a", revision: "r1")
        await store.settleSeen()
        let seen = await reader.seen
        XCTAssertEqual(seen, [ref("a", "r2")], "voting is using the message, under its new revision")

        await store.reload()
        XCTAssertEqual(store.selected?.id, "b")
        await store.act(.dismiss, on: "a", revision: "r2")
        sent = await reader.sent
        XCTAssertEqual(sent.map(\.id), ["a"], "nothing is moved to the message now shown")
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
        first.disconnect()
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
        guard case .briefing(let voted) = try await reader.send(.up, id: "fixture-leave", expectedRevision: first.items[0].revision) else {
            return XCTFail("Expected a briefing")
        }
        XCTAssertEqual(voted.items[0].feedback, .up)
        XCTAssertNotEqual(voted.items[0].revision, first.items[0].revision)
        guard case .stale = try await reader.send(.up, id: "fixture-leave", expectedRevision: first.items[0].revision) else {
            return XCTFail("Expected a conflict for the old revision")
        }
        guard case .briefing(let rest) = try await reader.send(.dismiss, id: "fixture-leave", expectedRevision: voted.items[0].revision) else {
            return XCTFail("Expected a briefing")
        }
        XCTAssertEqual(rest.items.map(\.id), ["fixture-invoice", "fixture-sleep"])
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
    struct Sent: Equatable, Sendable {
        let action: JarvisHomeBriefingAction
        let id: String
        let revision: String
    }

    private var reads: [Result<JarvisHomeBriefingClient.Reading, Error>]
    private var writes: [Result<JarvisHomeBriefingClient.Writing, Error>]
    private var readsOpen: Bool
    private var writesOpen: Bool
    private var readGate: [CheckedContinuation<Void, Never>] = []
    private var writeGate: [CheckedContinuation<Void, Never>] = []
    private(set) var readCount = 0
    private(set) var sent: [Sent] = []
    private var seeing: [Result<JarvisHomeBriefingClient.Seeing, Error>]
    private(set) var seen: [JarvisHomeBriefingRef] = []

    /// `holdsReads` and `holdsWrites` keep an answer back until the test opens the gate, so the order of events is
    /// the test's and no real time is involved. Without a scripted answer a receipt is recorded.
    init(
        reads: [Result<JarvisHomeBriefingClient.Reading, Error>] = [],
        writes: [Result<JarvisHomeBriefingClient.Writing, Error>] = [],
        seeing: [Result<JarvisHomeBriefingClient.Seeing, Error>] = [],
        holdsReads: Bool = false,
        holdsWrites: Bool = false
    ) {
        self.reads = reads
        self.writes = writes
        self.seeing = seeing
        readsOpen = !holdsReads
        writesOpen = !holdsWrites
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

    func openWrites() {
        writesOpen = true
        writeGate.forEach { $0.resume() }
        writeGate = []
    }

    func read() async throws -> JarvisHomeBriefingClient.Reading {
        readCount += 1
        await runBeforeAnswer()
        if !readsOpen { await withCheckedContinuation { readGate.append($0) } }
        guard !reads.isEmpty else { throw JarvisClientError.networkFailure }
        return try reads.removeFirst().get()
    }

    func send(
        _ action: JarvisHomeBriefingAction, id: String, expectedRevision: String
    ) async throws -> JarvisHomeBriefingClient.Writing {
        sent.append(Sent(action: action, id: id, revision: expectedRevision))
        if !writesOpen { await withCheckedContinuation { writeGate.append($0) } }
        guard !writes.isEmpty else { throw JarvisClientError.networkFailure }
        return try writes.removeFirst().get()
    }
}

private actor RecordingTransport: HTTPTransport {
    private let status: Int
    private let body: String
    private(set) var sent: [HTTPRequest] = []

    init(status: Int = 200, body: String? = nil) {
        self.status = status
        self.body = body ?? #"{"state":"empty","generatedAt":null,"items":[]}"#
    }

    func send(_ request: HTTPRequest) async throws -> HTTPResponse {
        sent.append(request)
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
