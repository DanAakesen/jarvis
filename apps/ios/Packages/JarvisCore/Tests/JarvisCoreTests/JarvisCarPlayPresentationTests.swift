import XCTest
@testable import JarvisCore

final class JarvisCarPlayPresentationTests: XCTestCase {
    private func indicator(_ state: VoiceSessionState, connection: VoiceConnectionPresentationState = .connected,
                           starting: Bool = false, muted: Bool = false, audioReady: Bool = true) -> String {
        JarvisCarPlayPresentation.indicator(state: state, connection: connection, starting: starting,
            muted: muted, audioReady: audioReady, signInRequired: false, microphoneDenied: false)
    }

    func testStartingAgainAfterEndAndExhaustedReconnect() {
        XCTAssertEqual(indicator(.ended, starting: true), "Connecting")
        XCTAssertEqual(indicator(.ended), "Ended")
        XCTAssertEqual(indicator(.reconnecting(attempt: 3), connection: .lost), "Voice unavailable")
        XCTAssertEqual(indicator(.connecting, connection: .retrying), "Reconnecting")
    }

    func testLiveSessionReflectsCaptureAndPlayback() {
        XCTAssertEqual(indicator(.listening, audioReady: false), "Connecting")
        XCTAssertEqual(indicator(.listening), "Listening")
        XCTAssertEqual(indicator(.thinking), "Thinking")
        XCTAssertEqual(indicator(.speaking), "Speaking")
        XCTAssertEqual(indicator(.listening, muted: true), "Muted")
    }

    func testDeadlineUsesVaultDateIncludingAcrossYearBoundary() {
        let today = "2027-01-01"
        XCTAssertEqual(JarvisCarPlayPresentation.taskDeadline(date: "2026-12-31", time: "15:00", today: today), "Overdue · 31 Dec 2026 · 15:00")
        XCTAssertEqual(JarvisCarPlayPresentation.taskDeadline(date: today, time: nil, today: today), "Due today")
        XCTAssertEqual(JarvisCarPlayPresentation.taskDeadline(date: "2027-01-02", time: "", today: today), "Due tomorrow")
        XCTAssertNil(JarvisCarPlayPresentation.taskDeadline(date: nil, time: nil, today: today))
    }

    func testNoteExpansionSkipsVaultMetadataAndWrapsItsBody() {
        let text = "---\nprivate: metadata\n---\n# Workshop\nBring the board and the drawings to the workshop. Check the measurements."
        let lines = JarvisCarPlayPresentation.noteExcerpt(text)
        XCTAssertGreaterThan(lines.count, 1)
        XCTAssertEqual(lines.joined(separator: " "), "Bring the board and the drawings to the workshop. Check the measurements.")
        XCTAssertEqual(JarvisCarPlayPresentation.noteExcerpt(""), ["Empty note"])
        let table = "# Workshop\n\n## **Parts**\n\n| Part | Qty |\n| --- | --- |\n| Bolt | 3 |"
        XCTAssertEqual(JarvisCarPlayPresentation.noteExcerpt(table).joined(separator: " "), "Parts Part · Qty Bolt · 3")
    }
}
