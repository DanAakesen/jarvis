import XCTest
@testable import JarvisCore

/// Page panels stay above the navigation and the minimised call, or the stopped-call notice, stacks above them (#2994).
final class JarvisCallDockLayoutTests: XCTestCase {
    /// A phone at rest: the screen's bottom at 900, a 34 pt home indicator and the 52 pt navigation, so it starts at 814.
    private let shellBottom = 900.0, safeArea = 34.0, navigation = 52.0, gap = 8.0
    private let navigationTop = 814.0

    private func layout(height: Double = 50, keyboard: Bool = false, shellBottom: Double? = nil,
                        panelTops: [Double] = []) -> JarvisCallDockLayout {
        JarvisCallDockLayout(height: height, shellBottom: shellBottom ?? self.shellBottom, safeAreaBottom: safeArea,
                             navigationHeight: navigation, isKeyboardVisible: keyboard, panelTops: panelTops, gap: gap)
    }

    private func dockBottom(_ layout: JarvisCallDockLayout) -> Double { shellBottom - layout.bottomPadding }

    func testWithoutPanelsTheDockSitsJustAboveTheNavigation() {
        let dock = layout()
        XCTAssertEqual(dockBottom(dock), navigationTop - gap, "16 pt lower than the former 24 pt gap")
        XCTAssertEqual(dock.top, navigationTop - gap - 50)
        XCTAssertEqual(dock.stackHeight, gap + 50)
    }

    func testTheDockStacksAboveThePagesPanelAndEveryFloatingButton() {
        // A floating bar starting 60 pt above the navigation, and a plus button reaching higher still.
        for tops in [[navigationTop - 60], [navigationTop - 60, navigationTop - 112]] {
            for height in [50.0, 96] {
                let dock = layout(height: height, panelTops: tops)
                XCTAssertEqual(dockBottom(dock), tops.min()! - gap, "\(tops), \(height)")
                XCTAssertEqual(dock.top, tops.min()! - gap - height)
                // Content ending at the panel leaves exactly the dock's room above it, never a second one.
                XCTAssertEqual(JarvisCallDockLayout.room(below: navigationTop - 60, dockTop: dock.top),
                               navigationTop - 60 - (tops.min()! - gap - height))
            }
        }
        XCTAssertEqual(JarvisCallDockLayout.room(below: navigationTop - 60, dockTop: layout(panelTops: [754]).top),
                       50 + gap, "the dock and its gap")
    }

    func testAPanelBelowTheNavigationChangesNothing() {
        XCTAssertEqual(layout(panelTops: [880]), layout())
    }

    func testWithTheKeyboardTheDockStacksOnItOrOnTheBarAboveIt() {
        // The shell ends at the keyboard, and the navigation is behind it.
        XCTAssertEqual(layout(keyboard: true, shellBottom: 560).bottomPadding, gap)
        let searching = layout(keyboard: true, shellBottom: 560, panelTops: [500])
        XCTAssertEqual(560 - searching.bottomPadding, 500 - gap)
    }

    func testNothingShownReservesNothingAndStillSaysHowHighThePanelsReach() {
        let dock = layout(height: 0, panelTops: [navigationTop - 60])
        XCTAssertNil(dock.top)
        XCTAssertEqual(dock.stackHeight, 60)
        XCTAssertEqual(JarvisCallDockLayout.room(below: navigationTop, dockTop: dock.top), 0)
    }

    func testSearchOverHomeOrChatHandsTheCallRowsToTheShellUntilItCloses() {
        for destination in [JarvisDestination.today, .chat] {
            for (isMinimized, hasNotice) in [(true, false), (false, true)] {
                let closed = JarvisCallDockOwnership(destination: destination, isSearchPresented: false,
                                                     isMinimized: isMinimized, hasNotice: hasNotice)
                XCTAssertFalse(closed.showsBar || closed.showsNotice, "the composer owns them: \(destination)")
                let searching = JarvisCallDockOwnership(destination: destination, isSearchPresented: true,
                                                        isMinimized: isMinimized, hasNotice: hasNotice)
                XCTAssertEqual(searching.showsBar, isMinimized)
                XCTAssertEqual(searching.showsNotice, hasNotice)
                XCTAssertTrue(searching.isTakenOver)
            }
        }
    }

    func testOtherPagesKeepTheCallRowsInTheShellAndVoiceShowsNoNotice() {
        for isSearchPresented in [false, true] {
            let calendar = JarvisCallDockOwnership(destination: .calendar, isSearchPresented: isSearchPresented,
                                                   isMinimized: true, hasNotice: true)
            XCTAssertTrue(calendar.showsBar && calendar.showsNotice)
            XCTAssertFalse(calendar.isTakenOver)
            XCTAssertFalse(JarvisCallDockOwnership(destination: .voice, isSearchPresented: isSearchPresented,
                                                   isMinimized: false, hasNotice: true).showsNotice)
        }
    }

    func testAnUnmeasuredShellMovesNothing() {
        let dock = layout(shellBottom: 0, panelTops: [754])
        XCTAssertNil(dock.top)
        XCTAssertEqual(dock.stackHeight, 0)
    }
}
