import Foundation
import XCTest
@testable import JarvisCore

/// The no-send Messages proof (#2910), driven the way Shortcuts answers: it opens a callback Jarvis gave it and
/// appends `result` or `errorMessage`.
final class JarvisMessagesProofTests: XCTestCase {
    private let now = Date(timeIntervalSince1970: 1_800_000_000)

    private func parameters(_ url: URL) -> [String: String] {
        let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
        return Dictionary(uniqueKeysWithValues: items.map { ($0.name, $0.value ?? "") })
    }

    private func callback(_ name: String, of request: URL, appending query: String = "") throws -> URL {
        try XCTUnwrap(URL(string: try XCTUnwrap(parameters(request)[name]) + query))
    }

    func testOnlyTheFixedShortcutRunsAndItsAnswerConfirmsTheChoice() throws {
        var proof = JarvisMessagesProof()
        let request = proof.start(conversationID: "call-1", now: now)

        XCTAssertTrue(request.absoluteString.hasPrefix("shortcuts://x-callback-url/run-shortcut?"))
        XCTAssertEqual(parameters(request)["name"], "Jarvis Messages Proof")
        XCTAssertEqual(parameters(request)["text"], "Proof Kim home\nProof Kim work")
        XCTAssertEqual(proof.outcome, .waiting)
        XCTAssertEqual(proof.conversationID, "call-1")

        let answer = try callback("x-success", of: request, appending: "?result=Proof%20Kim%20work")
        XCTAssertNil(JarvisWidgetLink.destination(for: answer), "the answer must leave Dan on the page he was on")
        XCTAssertTrue(proof.open(answer, now: now.addingTimeInterval(20)))
        XCTAssertEqual(proof.outcome, .chosen("Proof Kim work"))

        proof.didOpenMessages(accepted: true)
        XCTAssertEqual(proof.openedMessages, true)

        let again = proof.start(conversationID: nil, now: now)
        XCTAssertNil(proof.openedMessages)
        XCTAssertTrue(proof.open(try callback("x-success", of: again, appending: "?result=Proof+Kim+home"), now: now))
        XCTAssertEqual(proof.outcome, .chosen("Proof Kim home"))
    }

    func testAnAnswerThatIsNotOneClearChoiceNeverPicksOne() throws {
        let answers: [(String, JarvisMessagesProof.Outcome)] = [
            ("?result=Proof%20Kim%20home%0AProof%20Kim%20work", .severalChosen),
            ("?result=Somebody%20Else", .unsupportedAnswer),
            ("?result=Proof%20Kim%20home%0ASomebody%20Else", .unsupportedAnswer),
            ("?result=", .nothingChosen),
            ("", .nothingChosen),
        ]
        for (query, expected) in answers {
            var proof = JarvisMessagesProof()
            let request = proof.start(conversationID: nil, now: now)
            XCTAssertTrue(proof.open(try callback("x-success", of: request, appending: query), now: now))
            XCTAssertEqual(proof.outcome, expected, query)
            proof.didOpenMessages(accepted: true)
            XCTAssertNil(proof.openedMessages, "Messages follows only a confirmed single choice")
        }
    }

    func testCancelErrorAndAShortcutThatNeverAnswersConfirmNothing() throws {
        var proof = JarvisMessagesProof()
        var request = proof.start(conversationID: nil, now: now)
        XCTAssertTrue(proof.open(try callback("x-cancel", of: request), now: now))
        XCTAssertEqual(proof.outcome, .cancelled)

        request = proof.start(conversationID: nil, now: now)
        let long = String(repeating: "x", count: 300)
        let error = try callback("x-error", of: request, appending: "?errorMessage=Not%20allowed%0A\(long)")
        XCTAssertTrue(proof.open(error, now: now))
        XCTAssertEqual(proof.outcome, .failed("Not allowed " + String(repeating: "x", count: 148)))

        // A missing shortcut sends no callback Apple documents: the request just stays unconfirmed.
        request = proof.start(conversationID: nil, now: now)
        XCTAssertTrue(proof.open(try XCTUnwrap(URL(string: "jarvis-widget://messages-proof")), now: now))
        XCTAssertEqual(proof.outcome, .waiting)

        proof.shortcutsDidNotOpen()
        XCTAssertEqual(proof.outcome, .shortcutsUnavailable)
        XCTAssertFalse(proof.open(try callback("x-success", of: request, appending: "?result=Proof%20Kim%20home"), now: now))
        XCTAssertEqual(proof.outcome, .shortcutsUnavailable)
    }

    func testOnlyTheFirstAnswerToTheCurrentRequestCounts() throws {
        var proof = JarvisMessagesProof()
        let older = proof.start(conversationID: nil, now: now)
        let current = proof.start(conversationID: nil, now: now)

        XCTAssertFalse(proof.open(try callback("x-success", of: older, appending: "?result=Proof%20Kim%20home"), now: now))
        XCTAssertEqual(proof.outcome, .waiting)

        let first = try callback("x-success", of: current, appending: "?result=Proof%20Kim%20work")
        XCTAssertTrue(proof.open(first, now: now))
        XCTAssertFalse(proof.open(first, now: now), "a repeated callback does nothing")
        XCTAssertFalse(proof.open(try callback("x-cancel", of: current), now: now))
        XCTAssertEqual(proof.outcome, .chosen("Proof Kim work"))

        let late = proof.start(conversationID: nil, now: now)
        XCTAssertTrue(proof.open(
            try callback("x-success", of: late, appending: "?result=Proof%20Kim%20home"),
            now: now.addingTimeInterval(JarvisMessagesProof.answerWindow + 1)
        ))
        XCTAssertEqual(proof.outcome, .tooLate)

        var restarted = JarvisMessagesProof()
        XCTAssertTrue(restarted.open(first, now: now))
        XCTAssertEqual(restarted.outcome, .unmatched)
    }

    func testOtherLinksAreLeftAlone() throws {
        let id = UUID().uuidString
        var proof = JarvisMessagesProof()
        for link in [
            "jarvis-widget://chat",
            "https://messages-proof/success/\(id)",
            "jarvis-widget://messages-proof/success/not-a-request",
            "jarvis-widget://messages-proof/send/\(id)",
            "jarvis-widget://messages-proof/success/\(id)/extra",
        ] {
            XCTAssertFalse(proof.open(try XCTUnwrap(URL(string: link)), now: now), link)
        }
        XCTAssertNil(proof.outcome)
    }
}
