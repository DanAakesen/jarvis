import XCTest
@testable import JarvisCore

final class JarvisColourChoiceTests: XCTestCase {
    func testEveryStoredColourSurvivesThePickerUnchanged() {
        var wrong: [String] = []
        let levels = Array(stride(from: 0, through: 255, by: 5)) + [1, 254]
        func check(_ red: Int, _ green: Int, _ blue: Int) {
            let hex = String(format: "#%02X%02X%02X", red, green, blue)
            if JarvisHSB(hex: hex)?.hex != hex { wrong.append(hex) }
        }
        for red in levels { for green in levels { for blue in levels { check(red, green, blue) } } }
        for grey in 0...255 { check(grey, grey, grey) }
        XCTAssertEqual(wrong.prefix(5).joined(separator: " "), "")
    }

    func testTheWholeRangeIsReachableWithoutAFloor() {
        XCTAssertEqual(JarvisHSB(hue: 200, saturation: 100, brightness: 0).hex, "#000000")
        XCTAssertEqual(JarvisHSB(hue: 200, saturation: 0, brightness: 100).hex, "#FFFFFF")
        XCTAssertEqual(JarvisHSB(hue: 200, saturation: 0, brightness: 20).hex, "#333333")
        XCTAssertEqual(JarvisHSB(hue: 360, saturation: 100, brightness: 100).hex, "#FF0000")
        for swatch in JarvisColourChoice.neutrals + JarvisColourChoice.colours {
            XCTAssertEqual(JarvisHSB(hex: swatch.hex)?.hex, swatch.hex)
        }
    }

    func testTypedColoursAreExactlySixDigits() {
        XCTAssertEqual(JarvisColourChoice.normalised(" 0a0b0c "), "#0A0B0C")
        XCTAssertEqual(JarvisColourChoice.normalised("#ffffff"), "#FFFFFF")
        for text in ["", "#FFF", "#FFFFFF00", "##000000", "#GGGGGG", "black"] {
            XCTAssertNil(JarvisColourChoice.normalised(text), text)
        }
    }

    func testFactoryPreviewShowsTheDrawnColourAndKeepsAReadableOne() {
        XCTAssertNotEqual(JarvisFactoryColors.shownHex("#FFFFFF", mode: .light), "#FFFFFF")
        XCTAssertEqual(JarvisFactoryColors.shownHex("#FFFFFF", mode: .dark), "#FFFFFF")
        XCTAssertNotEqual(JarvisFactoryColors.shownHex("#000000", mode: .dark), "#000000")
        XCTAssertEqual(JarvisFactoryColors.shownHex("#000000", mode: .light), "#000000")
    }
}
