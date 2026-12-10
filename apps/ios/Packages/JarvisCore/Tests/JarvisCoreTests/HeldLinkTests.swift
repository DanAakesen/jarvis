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
        for access in [JarvisLinkAccess.signedOut, .refused] {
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

    // A Watch complication tap lands before the Watch knows whether the iPhone is signed in.
    func testWatchLinkWaitsForTheSignInCheckAndNeverActsSignedOut() {
        XCTAssertEqual(WatchLinkGate.access(isSignedOut: true, isResolving: true), .signedOut)
        XCTAssertEqual(WatchLinkGate.access(isSignedOut: false, isResolving: true), .authenticating)
        XCTAssertEqual(WatchLinkGate.access(isSignedOut: false, isResolving: false), .open)

        var held = JarvisHeldLink<WatchAppLink>()
        XCTAssertEqual(held.receive(.dictate, access: WatchLinkGate.access(isSignedOut: false, isResolving: true), now: now), .held)
        XCTAssertEqual(held.accessChanged(WatchLinkGate.access(isSignedOut: true, isResolving: false), now: now), .dropped(.dictate))

        XCTAssertEqual(held.receive(.logLift, access: WatchLinkGate.access(isSignedOut: true, isResolving: false), now: now), .dropped(.logLift))
        XCTAssertFalse(WatchLinkGate.needsGate(.endVoice))
        XCTAssertTrue(WatchLinkGate.needsGate(.voice))
    }
}
