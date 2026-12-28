import XCTest
@testable import JarvisCore

/// The minimised call is drawn over the page, so the page must leave it room (#2915).
final class JarvisCallDockLayoutTests: XCTestCase {
    private let navigation = 52.0

    /// Where the pages' own bars and last rows end: the shell's home-indicator padding and navigation clearance, which
    /// both give way to a keyboard, plus the room left for the call.
    private func pageBottom(_ layout: JarvisCallDockLayout, safeArea: Double, keyboard: Bool) -> Double {
        (keyboard ? 0 : safeArea + navigation) + layout.pageClearance
    }

    func testPageBarsAndLastRowsStayAboveTheCallBar() {
        // Without and with a home indicator; the bar at its drawn height and grown by larger type.
        for safeArea in [0.0, 34] {
            for height in [50.0, 96] {
                for keyboard in [false, true] {
                    let layout = JarvisCallDockLayout(
                        height: height, safeAreaBottom: safeArea, navigationHeight: navigation,
                        isKeyboardVisible: keyboard, restingGap: 24, keyboardGap: 8
                    )
                    XCTAssertGreaterThanOrEqual(pageBottom(layout, safeArea: safeArea, keyboard: keyboard),
                                                layout.bottomPadding + height,
                                                "safe area \(safeArea), bar \(height), keyboard \(keyboard)")
                }
            }
        }
    }

    func testNoCallReservesNothingAndTheBarSitsOnTheKeyboard() {
        let idle = JarvisCallDockLayout(height: 0, safeAreaBottom: 34, navigationHeight: navigation,
                                        isKeyboardVisible: false, restingGap: 24, keyboardGap: 8)
        XCTAssertEqual(idle.pageClearance, 0)
        XCTAssertEqual(idle.bottomPadding, 110, "where the bar has always rested")

        let typing = JarvisCallDockLayout(height: 50, safeAreaBottom: 34, navigationHeight: navigation,
                                          isKeyboardVisible: true, restingGap: 24, keyboardGap: 8)
        XCTAssertEqual(typing.bottomPadding, 8)
        XCTAssertEqual(typing.pageClearance, 58)
    }
}
