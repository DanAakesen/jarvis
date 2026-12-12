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

    /// Too narrow for three letters a piece: the word is cut with an ellipsis and the title ends, never "M", "ar",
    /// "ke", "t" (#2455).
    func testANarrowBlockCutsTheWordInsteadOfOneOrTwoLettersALine() {
        XCTAssertEqual(JarvisNarrowTitle.lines("Market", maxLines: 4, fits: fits(2)), ["M\u{2026}"])
        XCTAssertEqual(JarvisNarrowTitle.lines("Swim class", maxLines: 3, fits: fits(3)), ["Sw\u{2026}"])
        XCTAssertEqual(JarvisNarrowTitle.lines("Market", maxLines: 4, fits: fits(3)), ["Mar", "ket"])
        XCTAssertEqual(JarvisNarrowTitle.lines("Go Market", maxLines: 4, fits: fits(2)), ["Go", "M\u{2026}"])
    }

    func testWordsStayWholeAndOnlyWholeLinesThatFitAreKept() {
        XCTAssertEqual(JarvisNarrowTitle.lines("Go to gym", maxLines: 3, fits: fits(5)), ["Go to", "gym"])
        XCTAssertEqual(JarvisNarrowTitle.lines("Team sync today", maxLines: 2, fits: fits(5)), ["Team", "sync"])
        XCTAssertEqual(JarvisNarrowTitle.lines("Team sync", maxLines: 0, fits: fits(5)), [])
    }
}
