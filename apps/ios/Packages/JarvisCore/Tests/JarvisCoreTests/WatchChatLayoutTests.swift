import XCTest
@testable import JarvisCore

final class WatchChatLayoutTests: XCTestCase {
    func testNewestMessageEndsTheGapAboveTheBottomAnchoredComposer() {
        // The stack already puts 6 under the newest message, so only the rest of the gap is added: no safe area twice.
        XCTAssertEqual(WatchChatLayout.endClearance(composerHeight: 58, stackSpacing: 6), 60)
        XCTAssertEqual(WatchChatLayout.endClearance(composerHeight: 58, stackSpacing: 0), 58 + WatchChatLayout.endGap)
        // A taller draft still ends below the newest message, and a wide spacing never pulls it under the composer.
        XCTAssertEqual(WatchChatLayout.endClearance(composerHeight: 92, stackSpacing: 12), 92)
        XCTAssertEqual(WatchChatLayout.endClearance(composerHeight: .nan, stackSpacing: 6), WatchChatLayout.endGap)
        XCTAssertEqual(WatchChatLayout.endClearance(composerHeight: -5, stackSpacing: -5), WatchChatLayout.endGap)
    }
}
