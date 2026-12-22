import JarvisCore
import XCTest

final class JarvisCornerFlowTests: XCTestCase {
    /// The card's controls on a 393 pt phone: a 321 pt text column with 128 pt of the corner reaching into it.
    private let corner = JarvisCornerFlow.Corner(width: 128, height: 32)

    /// Lines that start above the corner's bottom edge stop short of the controls; the first line below it, and every
    /// one after, runs the full width.
    func testLinesBesideTheCornerAreShorterAndLinesBelowItUseTheFullWidth() {
        for top in [0.0, 22.0, 31.9] {
            XCTAssertEqual(JarvisCornerFlow.room(top: top, containerWidth: 321, corner: corner, firstWord: 40), .width(193))
        }
        for top in [32.0, 54.0, 400.0] {
            XCTAssertEqual(JarvisCornerFlow.room(top: top, containerWidth: 321, corner: corner, firstWord: 40), .width(321))
        }
    }

    /// A long Danish compound that fits the column but not the room beside the controls moves below them whole.
    func testAWordTooWideForTheRoomBesideTheCornerStartsBelowIt() {
        XCTAssertEqual(JarvisCornerFlow.room(top: 0, containerWidth: 321, corner: corner, firstWord: 193), .width(193))
        XCTAssertEqual(JarvisCornerFlow.room(top: 0, containerWidth: 321, corner: corner, firstWord: 194), .below(32))
        XCTAssertEqual(JarvisCornerFlow.room(top: 22, containerWidth: 321, corner: corner, firstWord: 250), .below(32))
    }

    /// No corner changes nothing, and a corner as wide as the column leaves no room beside it.
    func testNoCornerKeepsTheFullWidthAndAColumnNoWiderThanTheCornerStartsBelowIt() {
        XCTAssertEqual(JarvisCornerFlow.room(top: 0, containerWidth: 321, corner: .none, firstWord: 300), .width(321))
        XCTAssertEqual(JarvisCornerFlow.room(top: 0, containerWidth: 120, corner: corner, firstWord: 0), .below(32))
    }
}
