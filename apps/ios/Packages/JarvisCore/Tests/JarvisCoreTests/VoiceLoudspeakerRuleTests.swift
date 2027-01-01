import XCTest
@testable import JarvisCore

final class VoiceLoudspeakerRuleTests: XCTestCase {
    private func moves(_ rule: VoiceLoudspeakerRule, onEarpiece: Bool = true, inputs: [String]?) -> Bool {
        rule.movesToLoudspeaker(onEarpiece: onEarpiece, inputs: inputs, builtInMicrophone: "mic")
    }

    func testOnlyAnEarpieceWithNothingButTheBuiltInMicrophoneMoves() {
        let rule = VoiceLoudspeakerRule()
        XCTAssertTrue(moves(rule, inputs: ["mic"]))
        // AirPods or a headset that the call has not reached yet.
        XCTAssertFalse(moves(rule, inputs: ["mic", "bluetooth"]))
        XCTAssertFalse(moves(rule, inputs: ["headset"]))
        // Inputs that cannot be read are not a bare iPhone.
        XCTAssertFalse(moves(rule, inputs: nil))
        XCTAssertFalse(moves(rule, inputs: []))
        XCTAssertFalse(moves(rule, onEarpiece: false, inputs: ["mic"]))
    }

    func testAnEarpieceChosenDuringTheCallStaysThroughAnInterruptionUntilADeviceChanges() {
        var rule = VoiceLoudspeakerRule()
        // The system moving the route while audio starts is not a choice.
        rule.routeChanged(overridden: true, deviceChanged: false, onEarpiece: true)
        XCTAssertTrue(moves(rule, inputs: ["mic"]))

        rule.audioStarted()
        // Other route changes are not choices either.
        rule.routeChanged(overridden: false, deviceChanged: false, onEarpiece: true)
        XCTAssertTrue(moves(rule, inputs: ["mic"]))
        rule.routeChanged(overridden: true, deviceChanged: false, onEarpiece: true)
        XCTAssertFalse(moves(rule, inputs: ["mic"]))

        rule.audioInterrupted()
        rule.routeChanged(overridden: true, deviceChanged: false, onEarpiece: false)
        rule.audioStarted()
        XCTAssertFalse(moves(rule, inputs: ["mic"]))

        rule.routeChanged(overridden: false, deviceChanged: true, onEarpiece: true)
        XCTAssertTrue(moves(rule, inputs: ["mic"]))
    }

    func testChoosingTheLoudspeakerAgainDropsTheEarpieceChoice() {
        var rule = VoiceLoudspeakerRule()
        rule.audioStarted()
        rule.routeChanged(overridden: true, deviceChanged: false, onEarpiece: true)
        rule.routeChanged(overridden: true, deviceChanged: false, onEarpiece: false)
        XCTAssertTrue(moves(rule, inputs: ["mic"]))
    }
}
