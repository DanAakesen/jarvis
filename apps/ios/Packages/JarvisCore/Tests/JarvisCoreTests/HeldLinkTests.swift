import Foundation
import XCTest
@testable import JarvisCore

final class HeldLinkTests: XCTestCase {
    private let now = Date(timeIntervalSince1970: 1_000)
    private let health = URL(string: "jarvis-widget://health")!
    private let voice = URL(string: "jarvis-widget://voice")!

    func testOpensAtOnceWhenTheGateIsOpen() {
        var held = JarvisHeldLink<URL>()
        XCTAssertEqual(held.receive(voice, access: .open, now: now), .open(voice))
        XCTAssertNil(held.link)
    }

    func testHeldLinkOpensAfterTheAttemptInProgressSucceeds() {
        var held = JarvisHeldLink<URL>()
        XCTAssertEqual(held.receive(voice, access: .authenticating, now: now), .held)
        XCTAssertEqual(held.accessChanged(.authenticating, now: now), .nothing)
        XCTAssertEqual(held.accessChanged(.open, now: now.addingTimeInterval(5)), .open(voice))
        XCTAssertEqual(held.accessChanged(.open, now: now.addingTimeInterval(6)), .nothing)
    }

    // A refused unlock is already showing: the tap must not wait for a later Retry or passcode.
    func testLinkArrivingAfterARefusedUnlockIsDropped() {
        var held = JarvisHeldLink<URL>()
        XCTAssertEqual(held.receive(voice, access: .refused, now: now), .dropped(voice))
        XCTAssertEqual(held.authenticationFailed(), .nothing)
        XCTAssertEqual(held.accessChanged(.open, now: now), .nothing)
    }

    func testLinkArrivingWhileSignedOutIsDroppedAndNeverFiresAfterSignIn() {
        var held = JarvisHeldLink<URL>()
        XCTAssertEqual(held.receive(voice, access: .signedOut, now: now), .dropped(voice))
        XCTAssertEqual(held.accessChanged(.authenticating, now: now), .nothing)
        XCTAssertEqual(held.accessChanged(.open, now: now), .nothing)
    }

    func testHeldLinkIsDroppedWhenTheGateEndsSignedOutOrRefused() {
        for access in [JarvisLinkAccess.signedOut, .refused, .passcode] {
            var held = JarvisHeldLink<URL>()
            _ = held.receive(voice, access: .authenticating, now: now)
            XCTAssertEqual(held.accessChanged(access, now: now), .dropped(voice))
            XCTAssertEqual(held.accessChanged(.open, now: now), .nothing)
        }
    }

    // Failed again while the state stays failed: no state change reaches the gate, so the result itself drops it.
    func testEveryFailedAuthenticationDropsTheHeldLink() {
        var held = JarvisHeldLink<URL>()
        _ = held.receive(voice, access: .authenticating, now: now)
        XCTAssertEqual(held.authenticationFailed(), .dropped(voice))
        XCTAssertEqual(held.accessChanged(.open, now: now), .nothing)
    }

    func testBackgroundDropsTheHeldLink() {
        var held = JarvisHeldLink<URL>()
        _ = held.receive(voice, access: .authenticating, now: now)
        XCTAssertEqual(held.movedToBackground(), .dropped(voice))
        XCTAssertEqual(held.accessChanged(.open, now: now), .nothing)
    }

    func testHeldLinkExpiresAfterItsLifetime() {
        var held = JarvisHeldLink<URL>()
        _ = held.receive(voice, access: .authenticating, now: now)
        XCTAssertEqual(held.expire(now: now.addingTimeInterval(JarvisHeldLink<URL>.lifetime - 1)), .nothing)
        XCTAssertEqual(held.expire(now: now.addingTimeInterval(JarvisHeldLink<URL>.lifetime + 1)), .dropped(voice))

        _ = held.receive(voice, access: .authenticating, now: now)
        XCTAssertEqual(
            held.accessChanged(.open, now: now.addingTimeInterval(JarvisHeldLink<URL>.lifetime + 1)),
            .dropped(voice)
        )
    }

    func testLatestLinkReplacesTheHeldOne() {
        var held = JarvisHeldLink<URL>()
        _ = held.receive(voice, access: .authenticating, now: now)
        _ = held.receive(health, access: .authenticating, now: now)
        XCTAssertEqual(held.accessChanged(.open, now: now), .open(health))
    }

    // A Watch complication tap lands before the iPhone has confirmed the sign-in. Unknown (not checked, or the check
    // failed) is never open: the link waits, then is dropped, and nothing opens or starts.
    func testWatchLinkOpensOnlyOnAConfirmedSignIn() {
        XCTAssertEqual(WatchLinkGate.access(isSignedOut: true, isSessionConfirmed: false), .signedOut)
        XCTAssertEqual(WatchLinkGate.access(isSignedOut: true, isSessionConfirmed: true), .signedOut)
        XCTAssertEqual(WatchLinkGate.access(isSignedOut: false, isSessionConfirmed: false), .authenticating)
        XCTAssertEqual(WatchLinkGate.access(isSignedOut: false, isSessionConfirmed: true), .open)
        let unknown = WatchLinkGate.access(isSignedOut: false, isSessionConfirmed: false)

        var held = JarvisHeldLink<WatchAppLink>()
        XCTAssertEqual(held.receive(.dictate, access: unknown, now: now), .held)
        XCTAssertEqual(held.accessChanged(unknown, now: now.addingTimeInterval(20)), .nothing)
        XCTAssertEqual(held.expire(now: now.addingTimeInterval(JarvisHeldLink<WatchAppLink>.lifetime + 1)), .dropped(.dictate))
        XCTAssertEqual(held.accessChanged(.open, now: now.addingTimeInterval(70)), .nothing)

        XCTAssertEqual(held.receive(.health, access: unknown, now: now), .held)
        XCTAssertEqual(held.accessChanged(WatchLinkGate.access(isSignedOut: false, isSessionConfirmed: true), now: now), .open(.health))

        XCTAssertEqual(held.receive(.voice, access: unknown, now: now), .held)
        XCTAssertEqual(held.accessChanged(WatchLinkGate.access(isSignedOut: true, isSessionConfirmed: false), now: now), .dropped(.voice))
        XCTAssertEqual(held.receive(.logLift, access: WatchLinkGate.access(isSignedOut: true, isSessionConfirmed: true), now: now), .dropped(.logLift))
        XCTAssertEqual(held.receive(.today, access: unknown, now: now), .held)
        XCTAssertEqual(held.movedToBackground(), .dropped(.today))
        XCTAssertFalse(WatchLinkGate.needsGate(.endVoice))
        XCTAssertTrue(WatchLinkGate.needsGate(.voice))
        XCTAssertTrue(WatchLinkGate.needsGate(.today))
    }

    // MARK: Tapped notifications share the slot and the rules of links.

    private let itemID = "9a400b82-bb18-45a6-bb35-e6da757a3d27"
    private var proactive: JarvisGateItem {
        .notification(JarvisNotificationTarget(proactiveItemID: itemID)!)
    }

    func testReminderOnlySurvivesItsOwnUnlockOnce() throws {
        let identifier = JarvisReminderAction.Decision.done.identifier
        let info = ["reminderActionID": UUID().uuidString, "proactiveItemID": itemID]
        func tap(_ fields: [String: String], category: String = "jarvis.reminder") -> JarvisReminderAction? {
            JarvisReminderAction(category: category, identifier: identifier, userInfo: fields)
        }
        XCTAssertNil(tap(["ownerReminderID": itemID, "proactiveItemID": itemID]))
        XCTAssertNil(tap(info, category: "jarvis.proactive"))
        XCTAssertNil(tap(info.merging(["calendarEventID": "meeting"]) { _, new in new }))
        let item = JarvisGateItem.reminder(try XCTUnwrap(tap(info)))
        var gate = JarvisHeldLink<JarvisGateItem>()
        let start = Date()
        XCTAssertEqual(gate.receive(item, access: .authenticating, now: start), .held)
        XCTAssertEqual(gate.accessChanged(.open, now: start), .open(item))
        XCTAssertEqual(gate.accessChanged(.open, now: start), .nothing)
        for access in [JarvisLinkAccess.refused, .signedOut] {
            XCTAssertEqual(gate.receive(item, access: .authenticating, now: start), .held)
            XCTAssertEqual(gate.accessChanged(access, now: start), .dropped(item))
            XCTAssertEqual(gate.accessChanged(.open, now: start), .nothing)
        }
        XCTAssertEqual(gate.receive(item, access: .authenticating, now: start), .held)
        XCTAssertEqual(gate.movedToBackground(), .dropped(item))
        XCTAssertEqual(gate.receive(item, access: .authenticating, now: start), .held)
        XCTAssertEqual(gate.accessChanged(.open, now: start.addingTimeInterval(61)), .dropped(item))
    }
    private var reply: JarvisGateItem {
        .notification(.reply(JarvisReplyNotificationTarget(sessionID: "41", messageID: "42")!))
    }

    // Under the cover nothing opens; after the unlock it opens exactly once.
    func testNotificationWaitsUnderTheCoverAndOpensOnceAfterUnlock() {
        var held = JarvisHeldLink<JarvisGateItem>()
        XCTAssertEqual(held.receive(proactive, access: .authenticating, now: now), .held)
        XCTAssertEqual(held.accessChanged(.authenticating, now: now), .nothing)
        XCTAssertEqual(held.link, proactive)
        XCTAssertEqual(held.accessChanged(.open, now: now.addingTimeInterval(3)), .open(proactive))
        XCTAssertEqual(held.accessChanged(.open, now: now.addingTimeInterval(4)), .nothing)
        XCTAssertNil(held.link)
    }

    func testUnlockedTapOpensAtOnceAndNeverAgain() {
        var held = JarvisHeldLink<JarvisGateItem>()
        XCTAssertEqual(held.receive(reply, access: .open, now: now), .open(reply))
        XCTAssertEqual(held.accessChanged(.open, now: now), .nothing)
        XCTAssertEqual(held.expire(now: now.addingTimeInterval(500)), .nothing)
    }

    // A newer item of either kind replaces the older one, which must not open later.
    func testNewerItemReplacesTheHeldOneAcrossKinds() {
        let link = JarvisGateItem.link(voice)
        let pairs: [(JarvisGateItem, JarvisGateItem)] = [(proactive, reply), (reply, proactive), (link, proactive), (proactive, link)]
        for (older, newer) in pairs {
            var held = JarvisHeldLink<JarvisGateItem>()
            _ = held.receive(older, access: .authenticating, now: now)
            _ = held.receive(newer, access: .authenticating, now: now)
            XCTAssertEqual(held.accessChanged(.open, now: now), .open(newer))
            XCTAssertEqual(held.accessChanged(.open, now: now), .nothing)
        }
    }

    // An empty or malformed ID is not a notification, so it can never replace a held cold-start link.
    func testMalformedNotificationIsNotATargetAndLeavesTheHeldLink() {
        XCTAssertNil(JarvisNotificationTarget(proactiveItemID: ""))
        XCTAssertNil(JarvisNotificationTarget(proactiveItemID: "not-a-uuid"))
        var held = JarvisHeldLink<JarvisGateItem>()
        _ = held.receive(.link(voice), access: .authenticating, now: now)
        if let target = JarvisNotificationTarget(proactiveItemID: "") {
            _ = held.receive(.notification(target), access: .authenticating, now: now)
        }
        XCTAssertEqual(held.accessChanged(.open, now: now), .open(.link(voice)))
    }

    // Older builds left tapped targets in UserDefaults; they are removed, never acted on.
    func testLegacyStoredTargetsAreDiscarded() throws {
        let suiteName = "HeldLinkTests.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suiteName))
        defer { defaults.removePersistentDomain(forName: suiteName) }
        defaults.set("", forKey: JarvisNotificationTarget.legacyProactiveDefaultsKey)
        JarvisReplyNotificationTarget(sessionID: "41", messageID: "42")?.store(in: defaults)
        JarvisNotificationTarget.discardLegacyStoredTargets(in: defaults)
        XCTAssertNil(defaults.object(forKey: JarvisNotificationTarget.legacyProactiveDefaultsKey))
        XCTAssertNil(JarvisReplyNotificationTarget.pending(in: defaults))
    }

    func testNotificationIsDroppedBySignOutRefusalBackgroundAndExpiry() {
        for access in [JarvisLinkAccess.signedOut, .refused] {
            var held = JarvisHeldLink<JarvisGateItem>()
            _ = held.receive(proactive, access: .authenticating, now: now)
            XCTAssertEqual(held.accessChanged(access, now: now), .dropped(proactive))
            XCTAssertEqual(held.accessChanged(.open, now: now), .nothing)
        }
        var held = JarvisHeldLink<JarvisGateItem>()
        _ = held.receive(reply, access: .authenticating, now: now)
        XCTAssertEqual(held.movedToBackground(), .dropped(reply))
        XCTAssertEqual(held.accessChanged(.open, now: now), .nothing)

        _ = held.receive(reply, access: .authenticating, now: now)
        XCTAssertEqual(
            held.accessChanged(.open, now: now.addingTimeInterval(JarvisHeldLink<JarvisGateItem>.lifetime + 1)),
            .dropped(reply)
        )
    }

    // Face ID unavailable or set aside: the passcode of the same attempt still opens the notification.
    func testPasscodeOfTheSameAttemptOpensTheNotification() {
        var held = JarvisHeldLink<JarvisGateItem>()
        _ = held.receive(proactive, access: .authenticating, now: now)
        held.fellBackToPasscode()
        XCTAssertEqual(held.accessChanged(.passcode, now: now), .nothing)
        XCTAssertEqual(held.accessChanged(.passcode, now: now.addingTimeInterval(8)), .nothing)
        XCTAssertEqual(held.accessChanged(.open, now: now.addingTimeInterval(9)), .open(proactive))
    }

    func testFallbackItemIsDroppedByAFailedPasscodeLeavingOrTimeOut() {
        var held = JarvisHeldLink<JarvisGateItem>()
        _ = held.receive(proactive, access: .authenticating, now: now)
        held.fellBackToPasscode()
        XCTAssertEqual(held.authenticationFailed(), .dropped(proactive))
        XCTAssertEqual(held.accessChanged(.open, now: now), .nothing)

        _ = held.receive(proactive, access: .authenticating, now: now)
        held.fellBackToPasscode()
        XCTAssertEqual(held.movedToBackground(), .dropped(proactive))
        XCTAssertEqual(held.accessChanged(.open, now: now), .nothing)

        _ = held.receive(proactive, access: .authenticating, now: now)
        held.fellBackToPasscode()
        XCTAssertEqual(held.accessChanged(.refused, now: now), .dropped(proactive))

        _ = held.receive(proactive, access: .authenticating, now: now)
        held.fellBackToPasscode()
        XCTAssertEqual(
            held.accessChanged(.open, now: now.addingTimeInterval(JarvisHeldLink<JarvisGateItem>.lifetime + 1)),
            .dropped(proactive)
        )
    }

    // A tap that arrives while the passcode button is already showing belongs to no attempt, and takes a held one with it.
    func testTapAtThePasscodeScreenIsDropped() {
        var held = JarvisHeldLink<JarvisGateItem>()
        XCTAssertEqual(held.receive(proactive, access: .passcode, now: now), .dropped(proactive))
        XCTAssertEqual(held.accessChanged(.open, now: now), .nothing)

        _ = held.receive(reply, access: .authenticating, now: now)
        held.fellBackToPasscode()
        XCTAssertEqual(held.receive(proactive, access: .passcode, now: now), .dropped(proactive))
        XCTAssertNil(held.link)
        XCTAssertEqual(held.accessChanged(.open, now: now), .nothing)
    }
}

final class JarvisPrivacyCoverTests: XCTestCase {
    private let policy = JarvisGatePolicy()
    private let now = Date(timeIntervalSince1970: 1_000)
    private var later: Date { now.addingTimeInterval(policy.lockInterval + 1) }

    /// Launched in front, Face ID asked and the unlock now suspended on its last read.
    private func unlocking() -> JarvisPrivacyCover {
        var cover = JarvisPrivacyCover()
        cover.observe(isSceneActive: true)
        cover.authenticationStarted()
        return cover
    }

    func testUnlockInFrontUncoversAtOnce() {
        var cover = unlocking()
        XCTAssertFalse(cover.unlockFinished(now: now, policy: policy))
        XCTAssertFalse(cover.isVisible)
    }

    func testUnlockFinishingAfterTheOwnerLeftStaysCoveredUntilHeReturns() {
        for backgroundedAt in [nil, now] {
            var cover = unlocking()
            cover.left()
            if let backgroundedAt { cover.left(backgroundedAt: backgroundedAt) }
            XCTAssertFalse(cover.unlockFinished(now: now, policy: policy))
            XCTAssertTrue(cover.isVisible, "no uncover behind his back")

            XCTAssertFalse(cover.returned(isUnlocked: true, now: now.addingTimeInterval(5), policy: policy))
            XCTAssertFalse(cover.isVisible)
        }
    }

    func testLongAbsenceDuringTheSuspendedUnlockAsksAgainWhicheverEventComesFirst() {
        // The unlock resumes while still away, then he returns.
        var cover = unlocking()
        cover.left(backgroundedAt: now)
        XCTAssertFalse(cover.unlockFinished(now: now, policy: policy))
        XCTAssertTrue(cover.returned(isUnlocked: true, now: later, policy: policy))
        XCTAssertTrue(cover.isVisible)

        // He returns first, then the unlock resumes.
        cover = unlocking()
        cover.left(backgroundedAt: now)
        cover.left()
        XCTAssertFalse(cover.returned(isUnlocked: false, now: later, policy: policy))
        XCTAssertTrue(cover.unlockFinished(now: later, policy: policy))

        // The new attempt does not count the old absence again.
        cover.authenticationStarted()
        cover.left()
        XCTAssertFalse(cover.unlockFinished(now: later, policy: policy))
        XCTAssertTrue(cover.isVisible, "Face ID's own inactive phase")
        XCTAssertFalse(cover.returned(isUnlocked: true, now: later, policy: policy))
        XCTAssertFalse(cover.isVisible)
    }

    func testAGateThatNeverSawTheSceneInFrontStaysCovered() {
        var cover = JarvisPrivacyCover()
        cover.observe(isSceneActive: false)
        XCTAssertFalse(cover.unlockFinished(now: now, policy: policy))
        XCTAssertTrue(cover.isVisible)
    }
}
