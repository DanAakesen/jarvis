import XCTest
@testable import JarvisCore

final class JarvisOrbTests: XCTestCase {
    func testReducedMotionKeepsStateWithoutAudioOrSurge() {
        var motion = JarvisOrbMotion()
        let frame = motion.step(delta: 1, JarvisOrbMotionInput(
            awake: 1, state: .listening, playback: 1, input: 1, reducedMotion: true
        ))
        XCTAssertEqual(frame.listen, 1)
        XCTAssertEqual(frame.input, 0)
        XCTAssertEqual(frame.speech, 0)
        XCTAssertEqual(frame.surge, 0)
        XCTAssertEqual(frame.waveStrength, 0)
    }

    func testStateChangesCanReverseWithoutRestartingMotion() {
        var motion = JarvisOrbMotion()
        let listening = motion.step(delta: 0.1, JarvisOrbMotionInput(awake: 1, state: .listening))
        let thinking = motion.step(delta: 0.1, JarvisOrbMotionInput(awake: 1, state: .thinking))
        XCTAssertGreaterThan(thinking.listen, 0)
        XCTAssertLessThan(thinking.listen, listening.listen)
        XCTAssertGreaterThan(thinking.think, 0)
    }

    func testReducedMotionDrawsOneStillPose() {
        var first = JarvisOrbAnimator(), second = JarvisOrbAnimator()
        let a = first.advance(to: 0.5, activity: .thinking, reducedMotion: true)
        let b = second.advance(to: 9, activity: .thinking, reducedMotion: true)
        XCTAssertEqual(a, b)
        let sceneA = JarvisLatticeScene.make(frame: a), sceneB = JarvisLatticeScene.make(frame: b)
        XCTAssertEqual(sceneA.edges.count, sceneB.edges.count)
        XCTAssertEqual(sceneA.heart.x, sceneB.heart.x)
    }

    // MARK: Filament orb

    /// Runs `seconds` of 60 fps frames and returns the last one.
    private func run(_ animator: inout JarvisFilamentOrbAnimator, _ input: JarvisFilamentOrbInput,
                     seconds: Double) -> JarvisFilamentOrbFrame {
        var frame = animator.advance(by: 1.0 / 60, input)
        for _ in 0..<Int(seconds * 60) { frame = animator.advance(by: 1.0 / 60, input) }
        return frame
    }

    func testFilamentOrbBlendsBetweenStatesWithoutACut() {
        var animator = JarvisFilamentOrbAnimator()
        let listening = run(&animator, .init(state: .listening), seconds: 2)
        XCTAssertEqual(listening.weights.listen, 1, accuracy: 0.01)
        let speaking = JarvisFilamentOrbInput(state: .speaking)
        let next = animator.advance(by: 1.0 / 60, speaking)
        // One frame later both effects show: the change has started and nothing has cut.
        XCTAssertGreaterThan(next.weights.speak, 0)
        XCTAssertGreaterThan(next.weights.listen, 0.9)
        XCTAssertGreaterThan(next.shape.order, listening.shape.order)
        XCTAssertLessThan(next.shape.order, JarvisFilamentOrbShape.target(for: .speaking).order)
        // About a third of a second carries it most of the way; the clock never jumps back.
        let third = run(&animator, speaking, seconds: 1.0 / 3)
        let progress = (third.shape.order - listening.shape.order)
            / (JarvisFilamentOrbShape.target(for: .speaking).order - listening.shape.order)
        XCTAssertGreaterThan(progress, 0.5)
        XCTAssertLessThan(progress, 0.8)
        XCTAssertGreaterThan(third.time, next.time)
    }

    func testFilamentOrbMotionScaleStretchesDurationsAndReduceMotionWins() {
        func blendProgress(motionScale: Double) -> Double {
            var animator = JarvisFilamentOrbAnimator()
            _ = run(&animator, .init(state: .idle, motionScale: motionScale), seconds: 2)
            let frame = run(&animator, .init(state: .thinking, motionScale: motionScale), seconds: 0.2)
            return frame.weights.think
        }
        XCTAssertLessThan(blendProgress(motionScale: 2), blendProgress(motionScale: 1))
        XCTAssertGreaterThan(blendProgress(motionScale: 0.5), blendProgress(motionScale: 1))
        // Loops go the other way: a higher motionScale runs the ambient clock faster.
        func clockAdvance(motionScale: Double) -> Double {
            var animator = JarvisFilamentOrbAnimator()
            let start = animator.advance(by: 0, .init(state: .idle, motionScale: motionScale))
            return run(&animator, .init(state: .idle, motionScale: motionScale), seconds: 1).time - start.time
        }
        XCTAssertGreaterThan(clockAdvance(motionScale: 1.5), clockAdvance(motionScale: 1))

        // Reduce Motion beats any motion setting, and motion 0 is the same still picture: the state at once.
        var animator = JarvisFilamentOrbAnimator()
        _ = run(&animator, .init(state: .idle), seconds: 1)
        let reduced = animator.advance(by: 1.0 / 60, .init(state: .error, motionScale: 2, reduceMotion: true))
        let stillAgain = animator.advance(by: 5, .init(state: .error, motionScale: 0))
        XCTAssertTrue(reduced.isStill)
        XCTAssertEqual(reduced, stillAgain)
        XCTAssertEqual(reduced.weights, .target(for: .error))
        XCTAssertEqual(reduced.time, JarvisFilamentOrbAnimator.stillTime)
    }

    func testFilamentOrbListeningPhaseNeverJumpsWhenTheLevelMoves() {
        var animator = JarvisFilamentOrbAnimator()
        var phase = run(&animator, .init(state: .listening, audioLevel: 0), seconds: 1).listenPhase
        let start = phase
        for step in 0..<240 {
            let frame = animator.advance(by: 1.0 / 60, .init(state: .listening, audioLevel: step % 20 < 10 ? 1 : 0))
            XCTAssertGreaterThan(frame.listenPhase, phase)
            // Each step adds at most one frame of the fastest speed; total time times the level cannot show up.
            XCTAssertLessThanOrEqual(frame.listenPhase - phase, (2.2 + 2.5) / 60 + 1e-9)
            phase = frame.listenPhase
        }
        XCTAssertGreaterThan(phase - start, 2.2 * 4)
        XCTAssertLessThan(phase - start, 4.7 * 4)

        // At a steady level the phase runs at 2.2 + 2.5 × level per second, as before the fix.
        var steady = JarvisFilamentOrbAnimator()
        let settled = run(&steady, .init(state: .listening, audioLevel: 0.5), seconds: 3)
        let next = steady.advance(by: 1.0 / 60, .init(state: .listening, audioLevel: 0.5))
        XCTAssertEqual(next.listenPhase - settled.listenPhase, (2.2 + 2.5 * 0.5) / 60, accuracy: 1e-4)
        XCTAssertEqual(JarvisFilamentOrbAnimator.still(.init(state: .listening)).listenPhase,
                       JarvisFilamentOrbAnimator.stillTime * (2.2 + 2.5 * JarvisFilamentOrbAnimator.stillLevel),
                       accuracy: 1e-9)
    }

    func testFilamentOrbMuteOnlyStopsFollowingTheMicrophone() {
        var animator = JarvisFilamentOrbAnimator()
        let muted = run(&animator, .init(state: .listening, audioLevel: 1, isMicMuted: true), seconds: 1)
        XCTAssertEqual(muted.level, 0)
        XCTAssertEqual(muted.weights, .target(for: .listening))
        let speaking = run(&animator, .init(state: .speaking, audioLevel: 1, isMicMuted: true), seconds: 1)
        XCTAssertGreaterThan(speaking.level, 0.9)
    }

    func testLiveActivityAndWatchStatusMapToOrbActivities() {
        XCTAssertEqual(JarvisOrbActivity(livePhase: .muted), .muted)
        XCTAssertEqual(JarvisOrbActivity(livePhase: .connecting), .calm)
        XCTAssertEqual(JarvisOrbActivity(livePhase: .thinking).state, .thinking)
        XCTAssertEqual(JarvisOrbActivity(watchVoiceStatus: "Listening", isMuted: false), .listening)
        XCTAssertEqual(JarvisOrbActivity(watchVoiceStatus: "Listening", isMuted: true), .muted)
        XCTAssertEqual(JarvisOrbActivity(watchVoiceStatus: "Speaking", isMuted: false), .speaking)
        XCTAssertEqual(JarvisOrbActivity(watchVoiceStatus: "Thinking", isMuted: false), .thinking)
        XCTAssertEqual(JarvisOrbActivity(watchVoiceStatus: "Reconnecting", isMuted: false), .reconnecting)
        XCTAssertEqual(JarvisOrbActivity(watchVoiceStatus: "Connecting", isMuted: false), .calm)
        XCTAssertEqual(JarvisOrbActivity(watchVoiceStatus: "Disconnected", isMuted: true), .offline)
    }
}
