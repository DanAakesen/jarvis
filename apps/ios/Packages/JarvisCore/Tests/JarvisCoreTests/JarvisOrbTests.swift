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
