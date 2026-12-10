import XCTest
@testable import JarvisCore

/// The same cases as the Windows app's `composer-lights.test.mjs`, so both platforms move the lights alike.
final class ComposerLightsTests: XCTestCase {
    private let geo = ComposerLights.measure(width: 600, height: 52, radius: 12)

    private func run(_ e: inout ComposerLights.State, _ mode: ComposerLights.Mode, _ caret: ComposerLights.Place,
                     seconds: Double, tempo: Double = 0) -> ComposerLights.Drawn {
        var drawn = ComposerLights.drawn(e)
        for _ in 0..<Int(seconds * 60) {
            drawn = ComposerLights.step(&e, mode: mode, caret: caret, tempo: tempo, dt: 1.0 / 60)
        }
        return drawn
    }

    func testLightsLapTheWholeEdgeWhenIdleAndWhileWorkingWithoutJumping() {
        var e = ComposerLights.State()
        var seen = Set<Int>(), last = e.pa
        for _ in 0..<(22 * 60) {
            let d = ComposerLights.step(&e, mode: .idle, caret: ComposerLights.edge(geo, x: 48), tempo: 0, dt: 1.0 / 60)
            XCTAssertLessThan(abs(ComposerLights.near(d.pa - last)), 1, "idle moves smoothly")
            last = d.pa
            seen.insert(Int(d.pa / 10))
            XCTAssertEqual(abs(ComposerLights.near(d.pb - d.pa)), 50, accuracy: 1e-6, "the two lights stay opposite")
        }
        XCTAssertEqual(seen.count, 10, "one idle lap covers every part of the edge")

        // Working: both lights cover the whole edge; they join into one band with a short core, then split apart.
        var a = Set<Int>(), b = Set<Int>(), core = 0.0, apart = 0.0
        for i in 0..<(12 * 60) {
            let d = ComposerLights.step(&e, mode: .working, caret: ComposerLights.edge(geo, x: 48), tempo: 0, dt: 1.0 / 60)
            guard i > 60 else { continue }
            a.insert(Int(d.pa / 10)); b.insert(Int(d.pb / 10))
            core = max(core, d.lm); apart = max(apart, abs(ComposerLights.near(d.pa - d.pb)))
        }
        XCTAssertEqual(a.count, 10)
        XCTAssertEqual(b.count, 10)
        XCTAssertTrue(core > 2 && core < 10, "the pale core is short: \(core)")
        XCTAssertGreaterThan(apart, 40, "the band splits to opposite sides")
    }

    func testLightsFollowTheCaretReturnLeftOnANewLineAndRestWithMotionOff() {
        var e = ComposerLights.State()
        let right = ComposerLights.edge(geo, x: 500), left = ComposerLights.edge(geo, x: 60)
        var d = run(&e, .caret, right, seconds: 2)
        // The accent is under the caret on the bottom edge, the second accent over it on the top edge.
        XCTAssertLessThan(abs(ComposerLights.near(d.pa - right.bottom)), 0.1)
        XCTAssertLessThan(abs(ComposerLights.near(d.pb - right.top)), 0.1)
        XCTAssertGreaterThan(run(&e, .caret, right, seconds: 0.2, tempo: 1).la, d.la, "fast typing widens the lights")
        // A new line puts the caret at the left: both lights travel back along their own edge, not round the corners.
        let first = ComposerLights.step(&e, mode: .caret, caret: left, tempo: 0, dt: 1.0 / 60)
        XCTAssertLessThan(ComposerLights.near(first.pb - right.top), 0, "the top light runs left")
        XCTAssertGreaterThan(ComposerLights.near(first.pa - right.bottom), 0, "the bottom light runs left")
        d = run(&e, .caret, left, seconds: 2)
        XCTAssertLessThan(abs(ComposerLights.near(d.pa - left.bottom)), 0.1)
        XCTAssertLessThan(abs(ComposerLights.near(d.pb - left.top)), 0.1)

        var one = ComposerLights.State(), two = ComposerLights.State()
        let fixed = ComposerLights.still(&one, mode: .working, geo: geo, width: 600, caretX: 48)
        XCTAssertEqual(fixed, ComposerLights.still(&two, mode: .working, geo: geo, width: 600, caretX: 48))
        XCTAssertTrue(fixed.lm > 0 && fixed.o == 1, "motion off: one still band names the working state")
    }

    func testRippleFadesInAndOutAlongItsRun() throws {
        let ripple = ComposerRipple(side: .bottom, from: 100, by: 50, start: 1, duration: 0.5)
        XCTAssertNil(ripple.sample(at: 0.9))
        XCTAssertNil(ripple.sample(at: 1.6))
        let end = try XCTUnwrap(ripple.sample(at: 1.5))
        XCTAssertEqual(end.x, 150, accuracy: 0.01)
        XCTAssertEqual(end.opacity, 0, accuracy: 0.01)
        let early = try XCTUnwrap(ripple.sample(at: 1.05))
        XCTAssertTrue(early.x > 100 && early.x < 150 && early.opacity > 0.5, "it runs out bright and fades")
    }
}
