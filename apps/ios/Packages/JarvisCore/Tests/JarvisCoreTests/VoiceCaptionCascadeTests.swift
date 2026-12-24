import XCTest
@testable import JarvisCore

final class VoiceCaptionCascadeTests: XCTestCase {
    /// Ten points a character, so the widths are easy to read.
    private func wrap(_ text: String, width: Double) -> [VoiceCaptionLines.Line] {
        VoiceCaptionLines.wrap(text, maximumWidth: width) { Double($0.count) * 10 }
    }

    private func entry(_ text: String, id: String = "a", speaker: ConversationRole = .jarvis) -> VoiceCaptionEntry {
        VoiceCaptionEntry(id: id, speaker: speaker, text: text)
    }

    func testALongDanishCaptionWrapsIntoLinesThatKeepEveryWord() {
        let text = "Jeg kan se dine sko mod den sorte baggrund, og en speciallægeundersøgelsesrapport ligger på bordet."
        let lines = wrap(text, width: 220)

        XCTAssertEqual(lines.map(\.text).joined(separator: " "), text)
        XCTAssertTrue(lines.allSatisfy { $0.text.count <= 22 || !$0.text.contains(" ") })
        XCTAssertTrue(lines.contains { $0.text == "speciallægeundersøgelsesrapport" })
        XCTAssertEqual(lines.first?.words.lowerBound, 0)
        XCTAssertEqual(lines.last?.words.upperBound, text.split(separator: " ").count)
        XCTAssertEqual(zip(lines, lines.dropFirst()).filter { $0.words.upperBound != $1.words.lowerBound }.count, 0)
    }

    func testLineBreaksInTheTranscriptStayLineBreaks() {
        XCTAssertEqual(wrap("første\nanden tredje\n\n", width: 500).map(\.text), ["første", "anden tredje"])
        XCTAssertTrue(wrap("   ", width: 100).isEmpty)
    }

    func testNewLinesDropInOneAfterAnother() {
        var cascade = VoiceCaptionCascade()
        let lines = wrap("aaaa bbbb cccc dddd eeee", width: 90)
        XCTAssertEqual(lines.count, 3)

        let delays = lines.map { cascade.show(entry("aaaa bbbb cccc dddd eeee"), line: $0, now: 100) }

        XCTAssertEqual(delays[0], 0)
        XCTAssertEqual(delays[1] ?? -1, 0.46, accuracy: 0.0001)
        XCTAssertEqual(delays[2] ?? -1, 0.92, accuracy: 0.0001)
    }

    func testAPartialUpdateNeverPlaysAShownLineAgain() {
        var cascade = VoiceCaptionCascade()
        let first = wrap("Jeg kan", width: 120)
        XCTAssertNotNil(cascade.show(entry("Jeg kan"), line: first[0], now: 0))

        let grown = "Jeg kan se dine sko mod"
        let lines = wrap(grown, width: 120)
        XCTAssertNil(cascade.show(entry(grown), line: lines[0], now: 5))
        XCTAssertEqual(cascade.show(entry(grown), line: lines[1], now: 5), 0)
    }

    func testAnotherWidthOrTheFullScreenDoesNotReplayTheSameWords() {
        var cascade = VoiceCaptionCascade()
        let text = "en to tre fire fem seks"
        for line in wrap(text, width: 70) { _ = cascade.show(entry(text), line: line, now: 0) }

        for line in wrap(text, width: 200) {
            XCTAssertTrue(cascade.isShown(entry(text), line: line))
            XCTAssertNil(cascade.show(entry(text), line: line, now: 9))
        }
    }

    func testAnotherSpeakersCaptionAndCaptionsBackOnDropInAgain() {
        var cascade = VoiceCaptionCascade()
        let line = wrap("hej", width: 100)[0]
        _ = cascade.show(entry("hej", speaker: .dan), line: line, now: 0)

        XCTAssertNotNil(cascade.show(entry("hej", speaker: .jarvis), line: line, now: 10))

        cascade.reset()
        XCTAssertEqual(cascade.show(entry("hej", speaker: .dan), line: line, now: 20), 0)
    }

    func testTheWaitNeverGrowsPastTheCap() {
        var cascade = VoiceCaptionCascade()
        let text = String(repeating: "abcd ", count: 20)
        let delays = wrap(text, width: 40).compactMap { cascade.show(entry(text), line: $0, now: 0) }

        XCTAssertEqual(delays.max() ?? -1, VoiceCaptionCascade.maximumDelay, accuracy: 0.0001)
    }
}

final class VoiceStageUnderPreviewTests: XCTestCase {
    /// The preview's lower edge as the screen lays it out (6 pt from the top, 3:4 of 156 pt wide).
    private let previewBottom = 6 + 156.0 * 4 / 3

    func testAnUprightCameraPictureStillLeavesRoomOnASmallPhone() {
        let available = 487.0
        let layout = VoiceStageLayout.underPreview(
            previewBottom: 6 + 156.0 * 16 / 9, availableHeight: available, maximumOrbDiameter: 343
        )
        let used = layout.orbTopMargin + layout.orbDiameter + VoiceStageLayout.columnGap + VoiceStageLayout.stateHeight
            + VoiceStageLayout.stateToCaptionsGap + VoiceStageLayout.compactCaptionsMinHeight

        XCTAssertLessThanOrEqual(used, available + 0.001)
    }

    func testTheOrbStartsUnderThePreviewAndTakesTheRoomLeft() {
        let layout = VoiceStageLayout.underPreview(
            previewBottom: previewBottom, availableHeight: 603, maximumOrbDiameter: 361
        )

        XCTAssertEqual(VoiceStageLayout.columnTopInset + layout.orbTopMargin, previewBottom + 6, accuracy: 0.001)
        XCTAssertEqual(layout.orbDiameter, 243)
        XCTAssertEqual(layout.orbOpacity, 1)
        XCTAssertTrue(layout.showsCaptions)
    }

    func testASmallPhoneShrinksTheOrbSoTheStateAndCaptionsStayAboveTheControls() {
        let available = 487.0
        let layout = VoiceStageLayout.underPreview(
            previewBottom: previewBottom, availableHeight: available, maximumOrbDiameter: 343, stateLineHeight: 34
        )
        let used = layout.orbTopMargin + layout.orbDiameter + VoiceStageLayout.columnGap + 34
            + VoiceStageLayout.stateToCaptionsGap + VoiceStageLayout.compactCaptionsMinHeight

        XCTAssertLessThan(layout.orbDiameter, 243)
        XCTAssertGreaterThanOrEqual(layout.orbDiameter, VoiceStageLayout.minimumOrbDiameterWithWindow)
        XCTAssertLessThanOrEqual(used, available + 0.001)
    }

    func testLargeTextKeepsTheSmallestOrb() {
        let layout = VoiceStageLayout.underPreview(
            previewBottom: previewBottom, availableHeight: 450, maximumOrbDiameter: 343, stateLineHeight: 60,
            compactCaptionsMinimumHeight: 180
        )

        XCTAssertEqual(layout.orbDiameter, VoiceStageLayout.minimumOrbDiameterWithWindow)
    }
}
