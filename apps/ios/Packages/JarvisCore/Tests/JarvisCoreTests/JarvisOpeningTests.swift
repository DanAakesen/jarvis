import XCTest
@testable import JarvisCore

final class JarvisOpeningTests: XCTestCase {
    private let start = Date(timeIntervalSince1970: 1_800_000_000)
    private let motion = JarvisOpeningTiming.make(motionScale: 1.1, reduceMotion: false)
    private func at(_ seconds: Double) -> Date { start.addingTimeInterval(seconds) }

    private func unlocked(at unlock: Double = 0.5) -> JarvisOpeningRun {
        var run = JarvisOpeningRun()
        run.begin(at: start)
        run.unlock(at: at(unlock))
        return run
    }

    private func answer(_ run: inout JarvisOpeningRun, at time: Double,
                        health: JarvisOpeningStepStatus = .fresh, timing: JarvisOpeningTiming? = nil) {
        let timing = timing ?? motion
        run.report(.calendar, .fresh, count: 3, at: at(time), timing: timing)
        run.report(.tasks, .fresh, count: 2, at: at(time), timing: timing)
        run.report(.health, health, count: 9006, at: at(time), timing: timing)
        run.report(.briefing, .fresh, at: at(time), timing: timing)
    }

    func testReadyBurstAndFinishFollowTheReferenceWhenEverythingAnswersEarly() {
        var run = unlocked()
        XCTAssertEqual(run.status(of: .unlocked), .fresh)
        XCTAssertNil(run.plan(motion).ready, "nothing has answered yet")
        answer(&run, at: 1.2)
        let plan = run.plan(motion)
        XCTAssertEqual(plan.ready!, 3.15, accuracy: 0.001)
        XCTAssertEqual(plan.burst!, 3.85, accuracy: 0.001)
        XCTAssertEqual(plan.finish!, 4.7, accuracy: 0.001)
    }

    func testNothingIsPlannedBeforeUnlockEvenWithEveryAnswer() {
        var run = JarvisOpeningRun()
        run.begin(at: start)
        answer(&run, at: 0.2)
        XCTAssertEqual(run.plan(motion), .waiting)
        run.end(.skipped, at: at(0.3))
        XCTAssertEqual(run.plan(motion), .waiting, "a tap before Face ID does nothing")
        run.unlock(at: at(5))
        XCTAssertEqual(run.plan(motion).ready!, 7.25, accuracy: 0.001)
    }

    // MARK: Face ID

    /// Launched in front; the Face ID prompt has made the app inactive. Success and the return then come in either order.
    private func askingFaceID() -> (JarvisPrivacyCover, JarvisOpeningRun) {
        var cover = JarvisPrivacyCover()
        cover.observe(isSceneActive: true)
        cover.authenticationStarted()
        cover.left()
        var run = JarvisOpeningRun()
        run.begin(at: start)
        return (cover, run)
    }

    /// Seen unlocked at `unlock`: Ready waits for the sources, every one flies in, and eight seconds still bound it.
    private func assertPlaysInFull(_ run: JarvisOpeningRun, from unlock: Double,
                                   file: StaticString = #filePath, line: UInt = #line) {
        let plan = run.plan(motion)
        XCTAssertEqual(plan.ready ?? 0, unlock + 2.25, accuracy: 0.001, file: file, line: line)
        XCTAssertLessThanOrEqual(plan.finish ?? .infinity, unlock + JarvisOpeningTiming.dataWait, file: file, line: line)
        var field = JarvisGravityField()
        let frame = run.frame(at: at(unlock), timing: motion)
        for source in JarvisOpeningSource.allCases {
            field.add(source, at: frame.time, latestBreak: frame.burst.map { $0 - 0.2 })
        }
        XCTAssertEqual(field.cards.count, JarvisOpeningSource.allCases.count, file: file, line: line)
    }

    func testSlowFaceIDSuccessBeforeTheReturnKeepsTheSpiralAndSpendsNothingUnseen() {
        var (cover, run) = askingFaceID()
        answer(&run, at: 1)
        XCTAssertFalse(cover.unlockFinished(now: at(5), policy: JarvisGatePolicy()))
        run.unlock(at: at(5), isCovered: cover.isVisible)
        XCTAssertNil(run.unlockedAt, "no sources, name or counts while covered")
        XCTAssertEqual(run.plan(motion), .waiting, "no timer runs while the app is not in front")
        XCTAssertFalse(run.isHidden(behindCover: cover.isVisible), "the spiral stays through Face ID")
        run.end(.skipped, at: at(5.1))
        XCTAssertEqual(run.plan(motion), .waiting, "no skip before it is seen unlocked")

        XCTAssertFalse(cover.returned(isUnlocked: true, now: at(5.4), policy: JarvisGatePolicy()))
        run.unlock(at: at(5.4), isCovered: cover.isVisible)
        assertPlaysInFull(run, from: 5.4)
    }

    func testReturningBeforeASlowFaceIDSuccessStartsTheUnlockedPartAtOnce() {
        var (cover, run) = askingFaceID()
        answer(&run, at: 1)
        XCTAssertFalse(cover.returned(isUnlocked: false, now: at(4.8), policy: JarvisGatePolicy()))
        XCTAssertFalse(run.isHidden(behindCover: cover.isVisible))
        XCTAssertFalse(cover.unlockFinished(now: at(5), policy: JarvisGatePolicy()))
        run.unlock(at: at(5), isCovered: cover.isVisible)
        assertPlaysInFull(run, from: 5)
    }

    func testLeavingAfterTheOpeningWasSeenUnlockedHidesIt() {
        var (cover, run) = askingFaceID()
        XCTAssertFalse(cover.returned(isUnlocked: false, now: at(1), policy: JarvisGatePolicy()))
        XCTAssertFalse(cover.unlockFinished(now: at(1), policy: JarvisGatePolicy()))
        run.unlock(at: at(1), isCovered: cover.isVisible)
        cover.left()
        XCTAssertTrue(run.isHidden(behindCover: cover.isVisible))
    }

    func testASlowReadHoldsWithoutReadyAndEndsWithinEightSecondsOfUnlock() {
        var run = unlocked()
        run.report(.calendar, .fresh, at: at(1), timing: motion)
        let plan = run.plan(motion)
        XCTAssertNil(plan.ready)
        XCTAssertEqual(plan.finish!, 8.5, accuracy: 0.001)

        answer(&run, at: 5)
        XCTAssertEqual(run.plan(motion).ready!, 5, accuracy: 0.001)
        XCTAssertEqual(run.plan(motion).finish!, 6.55, accuracy: 0.001)

        var late = unlocked()
        answer(&late, at: 7.9)
        XCTAssertNil(late.plan(motion).ready, "too late to show Ready")
        XCTAssertEqual(late.plan(motion).finish!, 8.5, accuracy: 0.001)
    }

    func testAFailedReadNeverShowsReadyAndUnavailableOrHiddenDoesNotHoldIt() {
        var failed = unlocked()
        answer(&failed, at: 1, health: .failed)
        XCTAssertNil(failed.plan(motion).ready)
        XCTAssertEqual(failed.plan(motion).burst!, 3.85, accuracy: 0.001)
        XCTAssertNil(failed.summary.steps, "a failed read gives no count")

        for status in [JarvisOpeningStepStatus.unavailable, .disabled] {
            var other = unlocked()
            answer(&other, at: 1, health: status)
            XCTAssertNotNil(other.plan(motion).ready)
            XCTAssertNil(other.summary.steps)
        }
    }

    func testALateAnswerCannotChangeWhatIsAlreadyShown() {
        var run = unlocked()
        answer(&run, at: 1)
        let plan = run.plan(motion)
        run.report(.tasks, .failed, at: at(3.3), timing: motion)
        XCTAssertEqual(run.plan(motion), plan, "Ready is on screen")

        var slow = unlocked()
        slow.commitBurst(timing: motion)
        answer(&slow, at: 2)
        XCTAssertEqual(slow.status(of: .calendar), .pending, "the burst has started")

        var pending = unlocked()
        pending.report(.calendar, .pending, at: at(1), timing: motion)
        pending.report(.unlocked, .failed, at: at(1), timing: motion)
        XCTAssertEqual(pending.status(of: .unlocked), .fresh)
        XCTAssertEqual(pending.status(of: .calendar), .pending)
    }

    func testASkipRouteOrGateEndsTheOpening() {
        var skipped = unlocked()
        skipped.end(.skipped, at: at(1))
        XCTAssertEqual(skipped.plan(motion).finish!, 1.2, accuracy: 0.001)
        XCTAssertEqual(skipped.frame(at: at(1.2), timing: motion).opacity, 0, accuracy: 0.001)

        var routed = JarvisOpeningRun()
        routed.begin(at: start)
        routed.routeAway(at: at(0.1))
        XCTAssertEqual(routed.plan(motion), .waiting, "the target still waits for Face ID")
        routed.unlock(at: at(2))
        XCTAssertEqual(routed.plan(motion).ending, .routed)
        XCTAssertEqual(routed.plan(motion).finish!, 2.2, accuracy: 0.001)

        var refused = JarvisOpeningRun()
        refused.begin(at: start)
        refused.end(.attention, at: at(1))
        XCTAssertEqual(refused.plan(motion).finish!, 1.6, accuracy: 0.001)
        XCTAssertGreaterThan(refused.frame(at: at(1.4), timing: motion).zoom, 1, "disperses to the gate")
    }

    // MARK: Layers

    /// The opacities the view draws, from the production frame: whole layer, cards, still orb, status and ticks.
    // MARK: Progress marks

    /// Dan's start at 14:10: unlocked, Health and the briefing had answered, which lit bars 1, 4 and 5.
    func testTheProgressMarksFillFromTheLeftWhicheverReadsAnswerFirst() {
        var run = unlocked()
        run.report(.health, .fresh, count: 9006, at: at(1), timing: motion)
        run.report(.briefing, .fresh, at: at(1.1), timing: motion)
        XCTAssertEqual(run.progressMarks, [.fresh, .fresh, .fresh, .pending, .pending])
        run.report(.tasks, .failed, at: at(1.2), timing: motion)
        XCTAssertEqual(run.progressMarks, [.fresh, .fresh, .fresh, .failed, .pending])
        run.report(.calendar, .fresh, count: 3, at: at(1.3), timing: motion)
        XCTAssertEqual(run.progressMarks, [.fresh, .fresh, .fresh, .fresh, .failed])
    }

    func testFailedAndEmptyReadsStandBetweenTheAnswersAndTheOnesStillWaitedFor() {
        var run = unlocked()
        run.report(.calendar, .disabled, at: at(1), timing: motion)
        run.report(.tasks, .unavailable, at: at(1.1), timing: motion)
        run.report(.briefing, .failed, at: at(1.2), timing: motion)
        XCTAssertEqual(run.progressMarks, [.fresh, .failed, .disabled, .unavailable, .pending])
        XCTAssertEqual(run.status(of: .health), .pending, "only the order of the marks changes")
    }

    private func layers(_ run: JarvisOpeningRun, at time: Double) -> [Double] {
        let frame = run.frame(at: at(time), timing: motion)
        return [frame.opacity, frame.cardsOpacity, frame.stillOpacity, frame.statusOpacity, frame.ticksOpacity]
    }

    private func assertLayers(_ run: JarvisOpeningRun, at time: Double, _ expected: [Double],
                              file: StaticString = #filePath, line: UInt = #line) {
        for (value, wanted) in zip(layers(run, at: time), expected) {
            XCTAssertEqual(value, wanted, accuracy: 0.001, "at \(time)", file: file, line: line)
        }
    }

    func testNothingFadesBeforeItIsScheduled() {
        var waiting = JarvisOpeningRun()
        waiting.begin(at: start)
        answer(&waiting, at: 0.5)
        var covered = waiting
        covered.unlock(at: at(1), isCovered: true)
        var failed = unlocked()
        answer(&failed, at: 1, health: .failed)
        for run in [waiting, covered, failed] {
            assertLayers(run, at: 1.5, [1, 1, 1, 1, 1])
        }
    }

    func testScheduledFadesKeepTheirTimings() {
        var run = unlocked()
        answer(&run, at: 1)
        assertLayers(run, at: 3.05, [1, 1, 1, 1, 0.5])
        assertLayers(run, at: 3.875, [1, 0.5, 0.9167, 0.5, 0])
    }

    func testASkipKeepsWhatIsOnScreenAndNeverOutlastsTheFinish() {
        // Gathering, the ticks handing over to Ready, Ready, and the burst.
        for tap in [1.0, 3.05, 3.5, 3.9, 4.65] {
            var run = unlocked()
            answer(&run, at: 1)
            let before = layers(run, at: tap)
            run.end(.skipped, at: at(tap))
            assertLayers(run, at: tap, before)
            XCTAssertLessThanOrEqual(run.plan(motion).finish!, 4.7 + 0.001, "at \(tap)")
        }

        // A tap 7.95 s after unlock ends on the eight-second bound, still fading from full.
        var late = unlocked()
        late.end(.skipped, at: at(8.45))
        XCTAssertEqual(late.plan(motion).finish!, 8.5, accuracy: 0.001)
        XCTAssertEqual(late.frame(at: at(8.45), timing: motion).opacity, 1, accuracy: 0.001)
        XCTAssertEqual(late.frame(at: at(8.475), timing: motion).opacity, 0.5, accuracy: 0.001)
        XCTAssertEqual(late.frame(at: at(8.5), timing: motion).opacity, 0, accuracy: 0.001)

        var routed = unlocked()
        routed.routeAway(at: at(1))
        routed.end(.skipped, at: at(1.1))
        XCTAssertEqual(routed.plan(motion).ending, .routed, "a route is already ending it")
        XCTAssertEqual(routed.plan(motion).finish!, 1.2, accuracy: 0.001)
    }

    func testARouteAndASkipNeverChangeEachOthersPlanInEitherOrder() {
        for timing in [motion, JarvisOpeningTiming.make(motionScale: 1.1, reduceMotion: true)] {
            // A skip just before the eight-second bound, and one during Ready, then the link.
            var late = unlocked()
            late.end(.skipped, at: at(8.45))
            XCTAssertEqual(late.plan(timing).finish!, 8.5, accuracy: 0.001)
            var ready = unlocked()
            answer(&ready, at: 1, timing: timing)
            let tap = ready.plan(timing).ready! + 0.3
            ready.end(.skipped, at: at(tap))
            for (skipped, link) in [(late, 8.475), (ready, tap + 0.05)] {
                var run = skipped
                run.routeAway(at: at(link))
                XCTAssertEqual(run.plan(timing), skipped.plan(timing))
                XCTAssertEqual(run.frame(at: at(link), timing: timing), skipped.frame(at: at(link), timing: timing))
            }

            var routed = unlocked()
            routed.routeAway(at: at(8.45))
            let plan = routed.plan(timing)
            routed.end(.skipped, at: at(8.475))
            XCTAssertEqual(routed.plan(timing), plan)
        }
    }

    func testMotionSettingScalesTheClockAndReduceMotionUsesStillTimings() {
        XCTAssertEqual(motion.factor, 1, accuracy: 0.001)
        XCTAssertGreaterThan(JarvisOpeningTiming.make(motionScale: 0.6, reduceMotion: false).factor, 1.4)
        for still in [JarvisOpeningTiming.make(motionScale: 1.1, reduceMotion: true),
                      JarvisOpeningTiming.make(motionScale: 0, reduceMotion: false)] {
            XCTAssertTrue(still.isStill)
            var run = unlocked()
            answer(&run, at: 0.6, timing: still)
            XCTAssertEqual(run.plan(still).ready!, 2, accuracy: 0.001)
            XCTAssertEqual(run.plan(still).finish!, 3.6, accuracy: 0.001)
        }
    }

    func testBriefingStatusComesFromTheSharedStoreAlone() {
        typealias S = JarvisOpeningStepStatus
        XCTAssertEqual(S.briefing(server: nil, failure: nil, isShown: true), .pending)
        XCTAssertEqual(S.briefing(server: .empty, failure: nil, isShown: true), .fresh)
        XCTAssertEqual(S.briefing(server: .unavailable, failure: nil, isShown: true), .unavailable)
        XCTAssertEqual(S.briefing(server: nil, failure: .olderServer, isShown: true), .unavailable)
        XCTAssertEqual(S.briefing(server: .ready, failure: .offline, isShown: true), .failed)
        XCTAssertEqual(S.briefing(server: nil, failure: .error, isShown: false), .disabled)
    }

    func testReadyLineNamesOnlyWhatIsKnown() {
        XCTAssertEqual(JarvisOpeningSummary().title(language: .en), "Ready")
        XCTAssertNil(JarvisOpeningSummary().details(language: .en))
        let full = JarvisOpeningSummary(ownerName: "Dan", events: 3, tasksDue: 1, steps: 9006)
        XCTAssertEqual(full.title(language: .en), "Ready, Dan")
        XCTAssertEqual(full.details(language: .en), "3 events \u{00b7} 1 task due \u{00b7} 9,006 steps")
        XCTAssertEqual(JarvisOpeningSummary(events: 0, steps: 0).details(language: .en), "No events")
        XCTAssertEqual(JarvisOpeningSummary.givenName("Dan Aakesen"), "Dan")
        XCTAssertEqual(JarvisOpeningSummary.givenName("Aakesen, Dan"), "Dan")
        XCTAssertNil(JarvisOpeningSummary.givenName(" "))
    }

    func testALateAnswerFromAnEarlierSignInRecordsNothing() throws {
        let defaults = try XCTUnwrap(UserDefaults(suiteName: "opening-tests-\(UUID().uuidString)"))
        let memory = JarvisOpeningMemory(defaults: defaults)
        let first = memory.account
        XCTAssertEqual(memory.account, first, "one scope until a sign-in or sign-out")
        XCTAssertTrue(memory.record(.mail, connected: true, account: first))
        memory.record(.calendar, connected: true, account: first)
        memory.record(.github, connected: true, account: first)
        memory.record(.mail, connected: false, account: first)
        XCTAssertTrue(memory.setOwnerName("Dan", account: first))
        XCTAssertEqual(memory.sources, [.calendar, .github])

        memory.startAccount()
        XCTAssertEqual(memory.sources, [])
        XCTAssertNil(memory.ownerName)
        XCTAssertFalse(memory.record(.mail, connected: true, account: first))
        XCTAssertFalse(memory.setOwnerName("Dan", account: first))
        XCTAssertEqual(memory.sources, [])
        XCTAssertNil(memory.ownerName)
    }

    /// A development build kept sources and the name without an account; whatever is read first must not show them.
    func testEvidenceKeptWithoutAnAccountIsDroppedWhateverIsReadFirst() throws {
        func seeded(account: String? = nil) throws -> (JarvisOpeningMemory, UserDefaults) {
            let defaults = try XCTUnwrap(UserDefaults(suiteName: "opening-tests-\(UUID().uuidString)"))
            defaults.set(["memory", "github"], forKey: JarvisOpeningMemory.sourcesKey)
            defaults.set("Synthetic", forKey: JarvisOpeningMemory.nameKey)
            if let account { defaults.set(account, forKey: JarvisOpeningMemory.accountKey) }
            return (JarvisOpeningMemory(defaults: defaults), defaults)
        }

        let (reveal, _) = try seeded()
        XCTAssertEqual(reveal.sources, [], "the reveal reads sources before any read has taken the account")
        XCTAssertNil(reveal.ownerName)

        let (name, _) = try seeded()
        XCTAssertNil(name.ownerName)
        XCTAssertEqual(name.sources, [])

        let (read, defaults) = try seeded()
        XCTAssertTrue(read.record(.calendar, connected: true, account: read.account))
        XCTAssertEqual(read.sources, [.calendar])
        XCTAssertNil(defaults.string(forKey: JarvisOpeningMemory.nameKey))

        let (scoped, _) = try seeded(account: "signed-in")
        XCTAssertEqual(scoped.sources, [.memory, .github])
        XCTAssertEqual(scoped.ownerName, "Synthetic")
        XCTAssertEqual(scoped.account, "signed-in")
    }

    func testCalendarIsNeverReadyWithoutItsPermissionOrAFullRead() {
        typealias S = JarvisOpeningStepStatus
        XCTAssertNil(S.calendar(read: nil, allHidden: false, mainCalendarOnly: true))
        XCTAssertEqual(S.calendar(read: true, allHidden: false, mainCalendarOnly: false), .fresh)
        XCTAssertEqual(S.calendar(read: true, allHidden: false, mainCalendarOnly: true), .failed)
        XCTAssertEqual(S.calendar(read: false, allHidden: false, mainCalendarOnly: false), .failed)
        XCTAssertEqual(S.calendar(read: nil, allHidden: true, mainCalendarOnly: false), .disabled)

        var run = unlocked()
        answer(&run, at: 1)
        var missing = unlocked()
        missing.report(.calendar, S.calendar(read: true, allHidden: false, mainCalendarOnly: true)!, count: 0,
                       at: at(1), timing: motion)
        missing.report(.tasks, .fresh, at: at(1), timing: motion)
        missing.report(.health, .fresh, at: at(1), timing: motion)
        missing.report(.briefing, .fresh, at: at(1), timing: motion)
        XCTAssertNotNil(run.plan(motion).ready)
        XCTAssertNil(missing.plan(motion).ready)
        XCTAssertNil(missing.summary.details(language: .en), "no \"No events\" from a partial calendar")
    }

    @MainActor
    func testMailNeedsAStatusReadNotJustASavedInbox() async {
        struct Saved: JarvisMailSnapshotKeeping {
            func load() async -> JarvisMailSnapshot? {
                JarvisMailSnapshot(accountId: "account", savedAt: Date(), rows: [])
            }
            func save(_ value: JarvisMailSnapshot) async {}
        }
        struct NoSends: JarvisMailPendingSendStore, JarvisMailFollowedSendKeeping {
            func load() -> [JarvisMailPendingSend] { [] }
            func save(_ sends: [JarvisMailPendingSend]) {}
            func load() -> [String: String] { [:] }
            func save(_ sends: [String: String]) {}
        }
        func backend(_ status: @escaping @Sendable () async throws -> JarvisMailStatus) -> JarvisMailBackend {
            JarvisMailBackend(status: status, adapter: { _ in fatalError("never connected") },
                              pendingSends: NoSends(), followedSends: NoSends())
        }
        let offline = JarvisMailStore(
            backend: backend { throw JarvisMailError(.network, message: "-") }, snapshots: Saved())
        await offline.prepareForDisplay()
        XCTAssertNil(offline.openingConnection)

        let gone = JarvisMailStore(backend: backend {
            let none = ["read", "modify", "labels", "drafts", "send", "attachments", "assist"]
                .map { "\"\($0)\":false" }.joined(separator: ",")
            return try JSONDecoder().decode(JarvisMailStatus.self, from: Data(
                "{\"state\":\"not_connected\",\"undoSeconds\":10,\"capabilities\":{\(none)}}".utf8))
        })
        await gone.prepareForDisplay()
        XCTAssertEqual(gone.openingConnection, false)
    }

    func testGitHubNeedsACurrentDeliveryReport() {
        let now = Date()
        let data = JarvisDeliveryWidgetData(
            generatedAt: now, needsDan: 1, working: 0, queued: 0, done: 0,
            items: [.init(id: 1, title: "Synthetic", tone: .needsDan, line: "Synthetic")])
        var state = FactoryDeliveryHomeState()
        let request = state.begin()
        state.finish(request, .failure(CancellationError()))
        XCTAssertTrue(state.isAvailable, "Home says it could not load")
        XCTAssertFalse(state.provesGitHub(at: now))

        let next = state.begin(opening: true)
        state.showCached(JarvisDeliveryLoad(data: data), for: next)
        XCTAssertFalse(state.provesGitHub(at: now), "the phone's copy")
        state.finish(next, .success(JarvisDeliveryLoad(data: data, failure: CancellationError())))
        XCTAssertFalse(state.provesGitHub(at: now), "an older copy")
        state.finish(state.begin(), .success(JarvisDeliveryLoad(data: data)))
        XCTAssertTrue(state.provesGitHub(at: now))
    }
}

final class JarvisGravityTests: XCTestCase {
    private var field: JarvisGravityField {
        var field = JarvisGravityField()
        for source in [JarvisOpeningSource.calendar, .mail, .health] { field.add(source, at: 0) }
        return field
    }

    private func distance(_ p: JarvisGravityField.Point) -> Double {
        hypot(p.x - JarvisGravityField.centreX, p.y - JarvisGravityField.centreY)
    }

    func testTheSpiralWindsIntoTheOrbWithoutJumping() {
        XCTAssertEqual(JarvisGravityField().particles.count, JarvisGravityField.particleCount)
        let outside = field.particles.filter {
            distance(JarvisGravityField.position($0, at: max($0.born, 0.05))) > JarvisGravityField.radius
        }.count
        XCTAssertGreaterThan(outside, field.particles.count / 2, "it starts as a wide spiral")
        for particle in field.particles {
            XCTAssertLessThan(distance(JarvisGravityField.position(particle, at: 4)), JarvisGravityField.radius * 1.4)
            // From when they are clearly visible; before that the reference throws them in from far outside the screen.
            var previous = JarvisGravityField.position(particle, at: max(particle.born, 0.3))
            for step in 1...222 {
                let t = max(particle.born, 0.3) + Double(step) / 60
                let next = JarvisGravityField.position(particle, at: t)
                XCTAssertLessThan(hypot(next.x - previous.x, next.y - previous.y), 90, "jump at \(t)")
                previous = next
            }
        }
    }

    func testEachShownSourceBreaksIntoParticlesAndNoOther() {
        XCTAssertEqual(field.cards.map(\.source), [.calendar, .mail, .health])
        XCTAssertEqual(field.particles.filter { $0.born > 0 }.count, 3 * 24)
        XCTAssertTrue(field.particles.allSatisfy { $0.band > 0 || $0.born == 0 })
        XCTAssertNil(JarvisGravityField.pose(field.cards[0], at: 0.1, width: 140), "not yet flying")
        let pose = JarvisGravityField.pose(field.cards[0], at: 0.6, width: 140)!
        XCTAssertGreaterThanOrEqual(pose.x - 70 * pose.scale, 0, "held inside the screen")
        XCTAssertNil(JarvisGravityField.pose(field.cards[0], at: 1.2, width: 140), "broken up")
        XCTAssertTrue(JarvisGravityField().particles.allSatisfy { $0.born == 0 })
    }

    func testSourcesLearnedAfterUnlockJoinWithoutDisturbingTheSpiral() {
        var field = JarvisGravityField()
        let spiral = field.particles.map { JarvisGravityField.position($0, at: 1.5).x }
        field.add(.calendar, at: 1.2, latestBreak: 3.65)
        field.add(.tasks, at: 1.2, latestBreak: 3.65)
        field.add(.calendar, at: 2, latestBreak: 3.65)
        XCTAssertEqual(field.cards.map(\.source), [.calendar, .tasks], "once each")
        XCTAssertEqual(field.cards[0].from, 1.2, accuracy: 0.001)
        XCTAssertEqual(field.cards[1].from, 1.34, accuracy: 0.001)
        XCTAssertEqual(field.particles.prefix(spiral.count).map { JarvisGravityField.position($0, at: 1.5).x }, spiral)
        XCTAssertTrue(field.particles.filter { $0.source == .tasks }.allSatisfy { $0.born == field.cards[1].breaks })

        field.add(.mail, at: 3.4, latestBreak: 3.65)
        XCTAssertFalse(field.cards.contains { $0.source == .mail }, "too late to arrive before the burst")
        field.remove(.tasks, at: 1.5)
        XCTAssertEqual(field.cards.map(\.source), [.calendar])
        XCTAssertFalse(field.particles.contains { $0.source == .tasks })
        field.remove(.calendar, at: 3)
        XCTAssertEqual(field.cards.map(\.source), [.calendar], "already part of the orb")
    }

    func testTheBurstEndsOnHomeOutlinesAndTheLayoutRoundTrips() {
        let card = CGRect(x: 16, y: 116, width: 358, height: 182)
        let targets = JarvisGravityField.homeTargets([card])
        XCTAssertEqual(targets.count, JarvisGravityField.particleCount)
        for target in targets {
            let onEdge = abs(target.x - 16) < 0.01 || abs(target.x - 374) < 0.01
                || abs(target.y - 116) < 0.01 || abs(target.y - 298) < 0.01
            XCTAssertTrue(onEdge)
        }
        let particle = field.particles[0]
        let flown = JarvisGravityField.burst(JarvisGravityField.position(particle, at: 6), particle,
                                             to: targets[0], at: 6, start: 4)
        XCTAssertEqual(flown.x, targets[0].x, accuracy: 0.1)
        XCTAssertEqual(flown.y, targets[0].y, accuracy: 0.1)
        XCTAssertEqual(JarvisGravityField.homeTargets([]).count, JarvisGravityField.particleCount)

        let layout = JarvisGravityLayout(size: CGSize(width: 430, height: 932))
        let screen = layout.point(16, 116)
        let back = layout.logical(CGRect(x: screen.x, y: screen.y, width: 358 * layout.scale, height: 10))
        XCTAssertEqual(back.minX, 16, accuracy: 0.001)
        XCTAssertEqual(back.minY, 116, accuracy: 0.001)
        XCTAssertEqual(back.width, 358, accuracy: 0.001)
    }

    func testTheCoreFlashesOnReadyAndLeavesWithTheBurst() {
        let before = JarvisGravityField.coreLight(at: 3.1, ready: 3.15, burst: 3.85)
        XCTAssertGreaterThan(JarvisGravityField.coreLight(at: 3.16, ready: 3.15, burst: 3.85), before * 2)
        XCTAssertEqual(JarvisGravityField.coreLight(at: 4.4, ready: 3.15, burst: 3.85), 0, accuracy: 0.001)
    }
}
