import XCTest
@testable import JarvisCore

final class JarvisNeuralTests: XCTestCase {
    private func run(
        _ activity: JarvisOrbActivity, effects: JarvisNeuralEffects, seconds: Double, reducedMotion: Bool = false
    ) -> [JarvisNeuralFrame] {
        var animator = JarvisNeuralAnimator()
        return stride(from: 0.0, through: seconds, by: 1.0 / 30).map {
            animator.advance(to: $0, activity: activity, effects: effects, reducedMotion: reducedMotion)
        }
    }

    func testStillAndReducedMotionFireNothingAndNeverMove() {
        for frames in [
            run(.thinking, effects: .still, seconds: 5),
            run(.speaking, effects: .full, seconds: 5, reducedMotion: true),
        ] {
            XCTAssertTrue(frames.allSatisfy { $0.volleys.isEmpty })
            XCTAssertEqual(Set(frames.map(\.time)).count, 1, "a still pose has one fixed time")
            let scene = JarvisNeuralScene.make(layout: JarvisNeuralLayout(width: 393, height: 852), frame: frames[0])
            XCTAssertTrue(scene.pulses.isEmpty && scene.flares.isEmpty)
        }
    }
}
