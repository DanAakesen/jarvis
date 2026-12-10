import XCTest
@testable import JarvisCore

final class VoiceOrbPresentationTests: XCTestCase {
    func testEverySessionStateMapsToTheDrawnOrbState() {
        let expected: [(VoiceSessionState, JarvisFilamentOrbState)] = [
            (.idle, .connecting), (.connecting, .connecting), (.listening, .listening), (.thinking, .thinking),
            (.speaking, .speaking), (.reconnecting(attempt: 2), .reconnecting), (.failed, .error), (.ended, .off),
        ]
        for (voiceState, orbState) in expected {
            XCTAssertEqual(VoiceOrbPresentation.orbState(for: voiceState), orbState, "\(voiceState)")
        }
    }

    func testARunningToolActsAndAHiddenOrBlockedScreenOverridesTheSession() {
        XCTAssertEqual(VoiceOrbPresentation.orbState(for: .thinking, isRunningTool: true), .acting)
        XCTAssertEqual(VoiceOrbPresentation.orbState(for: .speaking, isRunningTool: true), .speaking)
        XCTAssertEqual(VoiceOrbPresentation.orbState(for: .listening, isBlocked: true), .error)
        XCTAssertEqual(VoiceOrbPresentation.orbState(for: .listening, isHidden: true), .off)
    }

    func testTheOrbFollowsPlaybackWhileSpeakingAndTheMicrophoneWhileListening() {
        XCTAssertEqual(VoiceOrbPresentation.audioLevel(for: .speaking, isMuted: false, playback: 0.4, capture: 0.9), 0.4)
        XCTAssertEqual(VoiceOrbPresentation.audioLevel(for: .listening, isMuted: false, playback: 0.4, capture: 0.9), 0.9)
        XCTAssertNil(VoiceOrbPresentation.audioLevel(for: .listening, isMuted: true, playback: 0.4, capture: 0.9))
        XCTAssertNil(VoiceOrbPresentation.audioLevel(for: .thinking, isMuted: false, playback: 0.4, capture: 0.9))
        XCTAssertEqual(VoiceOrbPresentation.audioLevel(for: .speaking, isMuted: false, playback: 3, capture: 0), 1)
    }

    func testTheStageSizesFollowTheDesign() {
        let plain = VoiceStageLayout.make(hasWindow: false, captionsVisible: true)
        XCTAssertEqual(plain.orbDiameter, 320)
        XCTAssertEqual(plain.orbOpacity, 1)
        let behind = VoiceStageLayout.make(hasWindow: true, captionsVisible: true)
        XCTAssertEqual(behind.orbDiameter, 320)
        XCTAssertEqual(behind.orbOpacity, 0.16)
        XCTAssertEqual(behind.orbBlur, 1.5)
        XCTAssertEqual(VoiceStageLayout.make(hasWindow: false, captionsVisible: false).orbDiameter, 340)
        let small = VoiceStageLayout.make(hasWindow: true, captionsVisible: false)
        XCTAssertEqual(small.orbDiameter, 216)
        XCTAssertEqual(small.orbOpacity, 1)
        XCTAssertEqual(small.windowTop, 250)
    }

    func testReconnectCountsAreCappedAtThePolicyMaximum() {
        XCTAssertEqual(VoiceOrbPresentation.reconnectAttempt(.reconnecting(attempt: 2))?.attempt, 2)
        XCTAssertEqual(VoiceOrbPresentation.reconnectAttempt(.reconnecting(attempt: 2))?.maximum, 8)
        XCTAssertEqual(VoiceOrbPresentation.reconnectAttempt(.reconnecting(attempt: 12))?.attempt, 8)
        XCTAssertNil(VoiceOrbPresentation.reconnectAttempt(.listening))
    }

    func testOrbColoursComeFromTheTokens() {
        let tokens = JarvisDesignTokens.colors(theme: .orange, mode: .dark)
        let colors = JarvisFilamentOrbColors(tokens: tokens)
        XCTAssertEqual(colors.accent.red, tokens.accent.red)
        XCTAssertEqual(colors.critical.blue, tokens.critical.blue)
        XCTAssertTrue(colors.isDark)
    }
}
