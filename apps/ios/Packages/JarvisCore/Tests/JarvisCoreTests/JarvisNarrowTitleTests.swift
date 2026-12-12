import JarvisCore
import XCTest

final class JarvisNarrowTitleTests: XCTestCase {
    /// A line that holds `count` characters.
    private func fits(_ count: Int) -> (String) -> Bool { { $0.count <= count } }

    func testLongWordBreaksInFewestPiecesWithoutAnOrphanLetter() {
        XCTAssertEqual(JarvisNarrowTitle.lines("Market", maxLines: 4, fits: fits(4)), ["Mark", "et"])
        XCTAssertEqual(JarvisNarrowTitle.lines("Market", maxLines: 4, fits: fits(5)), ["Mark", "et"])
        XCTAssertEqual(JarvisNarrowTitle.lines("Market review", maxLines: 4, fits: fits(5)), ["Mark", "et", "revi", "ew"])
    }

    func testWordsStayWholeAndOnlyWholeLinesThatFitAreKept() {
        XCTAssertEqual(JarvisNarrowTitle.lines("Go to gym", maxLines: 3, fits: fits(5)), ["Go to", "gym"])
        XCTAssertEqual(JarvisNarrowTitle.lines("Team sync today", maxLines: 2, fits: fits(5)), ["Team", "sync"])
        XCTAssertEqual(JarvisNarrowTitle.lines("Team sync", maxLines: 0, fits: fits(5)), [])
    }
}
