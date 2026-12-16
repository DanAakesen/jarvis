import XCTest
@testable import JarvisCore

/// A picture in a note (#2530): a line that holds only a picture embed is its own block and saves back unchanged.
final class NotePictureBlockTests: XCTestCase {
    func testPictureLinesBecomeBlocksAndTheNoteSavesUnchanged() {
        let source = "Intro\n![[Photo 1.jpg]]\n- ![[Folder/Photo%202.png|300]]\n![](Scan.webp)\n"
            + "See ![[Inline.jpg]] here\n![[Report.pdf]]\n![[Other note]]\n![](https://example.invalid/a.png)\n"
            + "```\n![[Code.jpg]]\n```\nEnd"
        for note in [source, source.replacingOccurrences(of: "\n", with: "\r\n")] {
            let blocks = JarvisMarkdownBlock.parse(note)
            XCTAssertEqual(blocks.compactMap(\.picture), ["Photo 1.jpg", "Folder/Photo 2.png", "Scan.webp"])
            XCTAssertEqual(blocks.first { $0.picture == "Folder/Photo 2.png" }?.text, "- ![[Folder/Photo%202.png|300]]")
            XCTAssertEqual(Array(JarvisMarkdownBlock.document(blocks).utf8), Array(note.utf8))
        }
    }

    func testTextTypedBesideAPictureGoesOnItsOwnLine() {
        var blocks = JarvisMarkdownBlock.parse("![[a.jpg]]")
        blocks[0].text = "Above"
        blocks[blocks.count - 1].text = "Hello"
        let saved = JarvisMarkdownBlock.document(blocks)
        XCTAssertEqual(saved, "Above\n![[a.jpg]]\nHello")
        XCTAssertEqual(JarvisMarkdownBlock.parse(saved).compactMap(\.picture), ["a.jpg"])
    }

    func testAPictureAttachedBeforeAListItemsTextLeavesTheItemWhole() throws {
        for line in ["2026. Budget", "- Budget"] {
            let caret = try XCTUnwrap(line.range(of: "Budget")).lowerBound
            let inserted = JarvisMarkdownBlock.insertingPicture(
                "![[x.jpg]]", into: [JarvisMarkdownBlock(text: line)], at: 0, replacing: caret..<caret
            )
            XCTAssertEqual(JarvisMarkdownBlock.document(inserted.blocks), "![[x.jpg]]\n" + line)
            let picture = try XCTUnwrap(inserted.picture)
            let removed = JarvisMarkdownBlock.removingPicture(inserted.blocks[picture].id, from: inserted.blocks)
            XCTAssertEqual(JarvisMarkdownBlock.document(removed), line)
        }
    }

    func testAnAttachedPictureGetsItsOwnLineAndRemovingItLeavesTheTextAsItWas() throws {
        let text = "Before after"
        let caret = try XCTUnwrap(text.range(of: " after")).lowerBound
        let inserted = JarvisMarkdownBlock.insertingPicture(
            "![[Photo.jpg]]", into: [JarvisMarkdownBlock(text: text)], at: 0, replacing: caret..<caret
        )
        XCTAssertEqual(JarvisMarkdownBlock.document(inserted.blocks), "Before\n![[Photo.jpg]]\n after")
        let picture = try XCTUnwrap(inserted.picture)
        XCTAssertEqual(inserted.blocks[picture].picture, "Photo.jpg")

        let removed = JarvisMarkdownBlock.removingPicture(inserted.blocks[picture].id, from: inserted.blocks)
        XCTAssertEqual(JarvisMarkdownBlock.document(removed), "Before\n after")
        XCTAssertTrue(removed.allSatisfy(\.isText))

        // On an empty bullet the embed takes the line as it is.
        let bullet = "- "
        let onBullet = JarvisMarkdownBlock.insertingPicture(
            "![[Photo.jpg]]", into: [JarvisMarkdownBlock(text: bullet)], at: 0, replacing: bullet.endIndex..<bullet.endIndex
        )
        XCTAssertEqual(JarvisMarkdownBlock.document(onBullet.blocks), "- ![[Photo.jpg]]")
        XCTAssertNotNil(onBullet.picture)

        // The last line of a note leaves no empty line behind.
        let last = JarvisMarkdownBlock.parse("Text\n![[Photo.jpg]]")
        let picked = try XCTUnwrap(last.first { $0.picture != nil })
        XCTAssertEqual(JarvisMarkdownBlock.document(JarvisMarkdownBlock.removingPicture(picked.id, from: last)), "Text")
    }
}
