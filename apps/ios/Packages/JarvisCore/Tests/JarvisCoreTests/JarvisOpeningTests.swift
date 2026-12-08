import XCTest
@testable import JarvisCore

final class JarvisOpeningTests: XCTestCase {
    func testProgressNeverInventsAFraction() {
        XCTAssertNil(JarvisOpeningProgress.indeterminate.fraction)
        XCTAssertNil(JarvisOpeningProgress.indeterminate.percent)
        XCTAssertEqual(JarvisOpeningProgress.measured(0.426).percent, 43)
        XCTAssertEqual(JarvisOpeningProgress.measured(7).fraction, 1)
        XCTAssertEqual(JarvisOpeningProgress.measured(-1).fraction, 0)
        XCTAssertEqual(JarvisOpeningProgress.measured(.nan).fraction, 0)
    }

    func testOpeningIsColdStartOnlyAndEndsWhenReadyOrCapped() {
        typealias P = JarvisOpeningPolicy
        func visible(_ stage: P.Stage, cold: Bool = true, enabled: Bool = true, data: Bool = false, after: TimeInterval = 0) -> Bool {
            P.isVisible(enabled: enabled, coldStart: cold, stage: stage, dataReady: data, unlockedFor: after)
        }
        XCTAssertTrue(visible(.resolving))
        XCTAssertTrue(visible(.authenticating))
        XCTAssertTrue(visible(.unlocked))
        XCTAssertFalse(visible(.unlocked, data: true))
        XCTAssertTrue(visible(.unlocked, after: P.dataWait - 0.1))
        XCTAssertFalse(visible(.unlocked, after: P.dataWait))
        XCTAssertFalse(visible(.needsAttention), "sign-in and failures use the gate's own screens")
        XCTAssertFalse(visible(.resolving, cold: false), "a warm resume never shows it")
        XCTAssertFalse(visible(.unlocked, enabled: false), "the off switch wins")
    }
}
