import XCTest
@testable import JarvisCore

final class MarkdownListTests: XCTestCase {
    private func pressingReturn(_ source: String) -> String {
        let text = source as NSString
        let caret = text.range(of: "|")
        let plain = text.replacingCharacters(in: caret, with: "") as NSString
        let selection = NSRange(location: caret.location, length: 0)
        let edit = JarvisMarkdownList.returnEdit(in: plain as String, selection: selection)
        let range = edit?.range ?? selection
        let result = (edit?.replacement ?? "\n") + "|"
        return plain.replacingCharacters(in: range, with: result)
    }

    func testReturnContinuesThenExitsAllThreeListTypes() {
        for (original, next) in [("- item", "- "), ("9. item", "10. "), ("- [x] item", "- [ ] ")] {
            let continued = pressingReturn(original + "|")
            XCTAssertEqual(continued, original + "\n" + next + "|")
            XCTAssertEqual(pressingReturn(continued), original + "\n|")
            XCTAssertEqual(pressingReturn(original + "\n" + next + "|\nLater"), original + "\n|\nLater")
        }
    }

    func testReturnSplitsAtUnicodeCaretAndKeepsIndent() {
        XCTAssertEqual(pressingReturn("Intro\n  * 👋🏽|later\nEnd"), "Intro\n  * 👋🏽\n  * |later\nEnd")
        XCTAssertEqual(pressingReturn("  2) [X] review|"), "  2) [X] review\n  3) [ ] |")
    }

    func testTappingABoxChangesOnlyItsOwnCharacter() throws {
        func toggled(_ text: String, at index: Int) -> String? {
            JarvisMarkdownList.checkboxToggle(in: text, at: index).map {
                (text as NSString).replacingCharacters(in: $0.range, with: $0.replacement)
            }
        }
        let text = "Intro\n- [ ] one\n  * [X] two *[ ]*\n- three\n~~~\n- [ ] code\n~~~\n"
        XCTAssertEqual(toggled(text, at: 6), "Intro\n- [x] one\n  * [X] two *[ ]*\n- three\n~~~\n- [ ] code\n~~~\n")
        XCTAssertEqual(toggled(text, at: (text as NSString).range(of: "* [X]").location),
                       "Intro\n- [ ] one\n  * [ ] two *[ ]*\n- three\n~~~\n- [ ] code\n~~~\n")
        XCTAssertNil(toggled(text, at: (text as NSString).range(of: "- three").location))
        XCTAssertNil(toggled(text, at: (text as NSString).range(of: "- [ ] code").location))
        XCTAssertNil(toggled(text, at: 0))
    }

    func testOrdinaryReturnAndFencedMarkdown() {
        XCTAssertEqual(pressingReturn("Hello|"), "Hello\n|")
        XCTAssertEqual(pressingReturn("~~~md\n- example|\n~~~"), "~~~md\n- example\n|\n~~~")
        XCTAssertEqual(pressingReturn("~~~md\n~~~\n+ item|"), "~~~md\n~~~\n+ item\n+ |")
    }
}
