import XCTest
@testable import JarvisCore

final class JarvisSettingsRowPlacementTests: XCTestCase {
    private func isBeside(label: CGFloat, control: CGFloat, row: CGFloat, stacksAlways: Bool = false) -> Bool {
        JarvisSettingsRowPlacement.isBeside(labelWidth: label, controlWidth: control, rowWidth: row,
                                            spacing: 12, glyphWidth: 44, stacksAlways: stacksAlways)
    }

    func testControlMovesBelowInsteadOfSqueezingWhenItDoesNotFit() {
        // #2685: a long note beside four choices left only the first one visible.
        XCTAssertFalse(isBeside(label: 150, control: 220, row: 326))
        XCTAssertTrue(isBeside(label: 90, control: 220, row: 326))
        XCTAssertTrue(isBeside(label: 94.3, control: 220, row: 326))
        XCTAssertFalse(isBeside(label: 50, control: 44.5, row: 100))
    }

    func testAGlyphStaysBesideAWrappingLabelUnlessTheRowAlwaysStacks() {
        XCTAssertTrue(isBeside(label: 500, control: 44, row: 326))
        XCTAssertFalse(isBeside(label: 500, control: 44, row: 326, stacksAlways: true))
        XCTAssertFalse(isBeside(label: 10, control: 10, row: 326, stacksAlways: true))
    }
}
