import Foundation
import XCTest
@testable import JarvisCore

final class JarvisNoteDetailsTests: XCTestCase {
    func testANoteReadsItsTagsTheWayTheVaultCountsThem() {
        let content = """
        ---
        tags: [planning, Q1]
        ---
        # Planning #notATag
        Agenda for #Planning and #team/offsite, not #2026.
        `#inline` stays code, and so does
        ```
        #fenced
        ```
            #indented
        > #quoted
        Mail me@example.invalid#anchor
        """

        XCTAssertEqual(JarvisNoteTags.tags(in: content), ["planning", "Q1", "team/offsite"])
    }

    func testTheNoteReadGivesDetailsAndAnUnknownCreatedDateStaysUnknown() throws {
        let body = #"{"path":"Work/Planning agenda.md","content":"Hi","sha":"\#(String(repeating: "a", count: 40))","#
            + #""url":"https://github.com/example/vault/blob/main/Work/Planning%20agenda.md","createdAt":null,"#
            + #""updatedAt":"2026-12-12T09:41:00.000Z","size":2}"#
        let note = try JSONDecoder().decode(VaultNote.self, from: Data(body.utf8))

        XCTAssertNil(note.createdAt)
        XCTAssertEqual(note.updatedAt, "2026-12-12T09:41:00.000Z")
        XCTAssertEqual(note.size, 2)
        let tags = try JSONDecoder().decode(
            VaultNoteTagList.self, from: Data(#"{"tags":[{"name":"planning","count":12}],"truncated":false}"#.utf8)
        )
        XCTAssertEqual(tags.tags, [VaultNoteTag(name: "planning", count: 12)])
        // The files a note shows are its image and PDF embeds, as the note writes them.
        let embeds = JarvisNoteAttachmentRules.embeddedFiles(
            in: "![[Whiteboard.jpg]] ![[Q1 goals]] ![|300](Papers/Budget%20draft.pdf) ![[Whiteboard.jpg|200]] ![](https://x.invalid/a.png)"
        )
        XCTAssertEqual(embeds, ["Whiteboard.jpg", "Papers/Budget draft.pdf"])
    }
}
