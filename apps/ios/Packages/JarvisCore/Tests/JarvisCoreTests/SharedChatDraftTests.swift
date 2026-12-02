import XCTest
@testable import JarvisCore

final class SharedChatDraftTests: XCTestCase {
    func testOfflineTypingAndConcurrentWindowsEditRequireAChoice() throws {
        var state = SharedChatDraftState()
        state.observe(.init(text: "first", revision: 1))
        state.edit("on phone")
        var restored = try JSONDecoder().decode(SharedChatDraftState.self, from: JSONEncoder().encode(state))
        restored.observe(.init(text: "on Windows", revision: 2))
        XCTAssertEqual(restored.text, "on phone")
        XCTAssertEqual(restored.conflict?.text, "on Windows")
        restored.resolveConflict(useLocal: false)
        XCTAssertEqual(restored.text, "on Windows")
        XCTAssertNil(restored.pending)
    }

    func testRelaunchAfterAcceptedSendKeepsComposerEmptyWhileOffline() throws {
        var state = SharedChatDraftState()
        state.observe(.init(text: "ready", revision: 3))
        state.beginSubmission()
        state.acceptedSubmission(revision: 3)
        var restored = try JSONDecoder().decode(SharedChatDraftState.self, from: JSONEncoder().encode(state))
        XCTAssertEqual(restored.text, "")
        restored.edit("ready")
        restored.observe(.init(text: "", revision: 4))
        XCTAssertEqual(restored.pending, "ready")
    }

    func testSavingAnOlderKeystrokeKeepsTheNextOne() {
        var state = SharedChatDraftState()
        state.edit("a")
        state.edit("ab")
        state.acknowledgeWrite(.init(text: "a", revision: 1), submitted: "a")
        XCTAssertEqual(state.pending, "ab")
        XCTAssertEqual(state.base.revision, 1)
    }

    func testAcceptedMessagePreservesTheNewDraftAndDetectsARacedDesktopEdit() {
        for other in ["", "from desktop"] {
            var state = SharedChatDraftState()
            state.observe(.init(text: "ready", revision: 3))
            state.beginSubmission()
            state.edit("follow-up")
            state.acceptedSubmission(revision: 3)
            XCTAssertTrue(state.awaitingClear)
            state.observe(.init(text: other, revision: 4))
            XCTAssertEqual(state.text, "follow-up")
            XCTAssertEqual(state.conflict?.text, other.isEmpty ? nil : other)
            if !other.isEmpty {
                state.resolveConflict(useLocal: true)
            }
            XCTAssertEqual(state.base.revision, 4)
        }
    }
}
