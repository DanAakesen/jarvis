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
        XCTAssertEqual(run.plan(motion).ready!, 5, accuracy: 0.001)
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

    func testRememberedSourcesShowOnlyWhatLastAnsweredAsConnected() throws {
        let defaults = try XCTUnwrap(UserDefaults(suiteName: "opening-tests-\(UUID().uuidString)"))
        let memory = JarvisOpeningMemory(defaults: defaults)
        XCTAssertEqual(memory.sources, [])
        memory.record(.mail, connected: true)
        memory.record(.calendar, connected: true)
        memory.record(.github, connected: true)
        memory.record(.mail, connected: false)
        memory.ownerName = "Dan"
        XCTAssertEqual(memory.sources, [.calendar, .github])
        memory.clear()
        XCTAssertEqual(memory.sources, [])
        XCTAssertNil(memory.ownerName)
    }
}

final class JarvisGravityTests: XCTestCase {
    private let field = JarvisGravityField(sources: [.calendar, .mail, .health])

    private func distance(_ p: JarvisGravityField.Point) -> Double {
        hypot(p.x - JarvisGravityField.centreX, p.y - JarvisGravityField.centreY)
    }

    func testTheSpiralWindsIntoTheOrbWithoutJumping() {
        XCTAssertEqual(field.particles.count, JarvisGravityField.particleCount)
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
        XCTAssertTrue(JarvisGravityField(sources: []).particles.allSatisfy { $0.born == 0 })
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
