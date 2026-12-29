import XCTest
@testable import JarvisCore

final class WatchChatLayoutTests: XCTestCase {
    func testClearanceCoversComposerSafeAreaAndGap() {
        XCTAssertEqual(WatchChatLayout.endClearance(composerHeight: 52, safeAreaBottom: 8), 68)
        // With a status row the composer is taller and the newest message must still clear it.
        XCTAssertGreaterThan(WatchChatLayout.endClearance(composerHeight: 100, safeAreaBottom: 8),
                             WatchChatLayout.endClearance(composerHeight: 52, safeAreaBottom: 8))
        XCTAssertEqual(WatchChatLayout.endClearance(composerHeight: .nan, safeAreaBottom: 8), WatchChatLayout.endGap)
        XCTAssertEqual(WatchChatLayout.endClearance(composerHeight: -5, safeAreaBottom: -5), WatchChatLayout.endGap)
    }
}
