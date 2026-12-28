import Foundation
import XCTest
@testable import JarvisCore

/// The no-send Messages proof (#2910), driven the way iOS drives it: the app leaves and returns, `openURL` completes
/// late or not at all, and Shortcuts opens a callback Jarvis gave it with `result` or `errorMessage` appended.
final class JarvisMessagesProofTests: XCTestCase {
    private let now = Date(timeIntervalSince1970: 1_800_000_000)
    private let call = JarvisMessagesProof.Origin(session: 1, call: 4)

    private func parameters(_ url: URL) -> [String: String] {
        let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
        return Dictionary(uniqueKeysWithValues: items.map { ($0.name, $0.value ?? "") })
    }

    private func callback(_ name: String, of request: URL, appending query: String = "") throws -> URL {
        try XCTUnwrap(URL(string: try XCTUnwrap(parameters(request)[name]) + query))
    }

    private func open(
        _ proof: inout JarvisMessagesProof, _ url: URL, current: JarvisMessagesProof.Origin? = nil,
        after seconds: TimeInterval = 0
    ) -> JarvisMessagesProof.LinkEffect {
        proof.open(url, linkID: UUID(), current: current ?? call, now: now.addingTimeInterval(seconds))
    }

    private func outcome(_ effect: JarvisMessagesProof.LinkEffect) -> JarvisMessagesProof.Outcome? {
        if case .report(let report) = effect { return report.outcome }
        return nil
    }

    func testMessagesOpensEmptyAndTheReturnIsReportedOnceToTheSameCall() {
        var proof = JarvisMessagesProof()
        XCTAssertEqual(proof.start(.messages, from: call, now: now).absoluteString, "sms:")
        XCTAssertNil(proof.returned(current: call), "Control Center is not a return from Messages")

        proof.leftApp()
        let report = proof.returned(current: call)
        XCTAssertEqual(report?.outcome, .returned)
        XCTAssertEqual(report?.startedInCall, true)
        XCTAssertNil(proof.returned(current: call))

        let noCall = JarvisMessagesProof.Origin(session: 1, call: nil)
        _ = proof.start(.messages, from: noCall, now: now)
        proof.leftApp()
        XCTAssertEqual(proof.returned(current: noCall)?.startedInCall, false)
    }

    func testAnEndedOrNewCallIsUnconfirmedAndAnotherSignInHearsNothing() {
        for later in [nil, 5] as [Int?] {
            var proof = JarvisMessagesProof()
            _ = proof.start(.messages, from: call, now: now)
            proof.leftApp()
            XCTAssertEqual(proof.returned(current: .init(session: 1, call: later))?.outcome, .unconfirmed)
            XCTAssertNil(proof.returned(current: call), "the old call hears nothing afterwards")
        }

        var proof = JarvisMessagesProof()
        _ = proof.start(.messages, from: call, now: now)
        proof.leftApp()
        XCTAssertNil(proof.returned(current: .init(session: 2, call: 4)))
    }

    func testALateCompletionOfAnEarlierHandOffChangesNothing() throws {
        var proof = JarvisMessagesProof()
        let earlier = UUID()
        _ = proof.start(.shortcut, from: call, now: now, id: earlier)
        let current = UUID()
        let request = proof.start(.shortcut, from: call, now: now, id: current)

        XCTAssertNil(proof.didOpen(earlier, accepted: false, current: call))
        XCTAssertNil(proof.didOpen(current, accepted: true, current: call))
        let answer = try callback("x-success", of: request, appending: "?result=Proof%20Kim%20home")
        XCTAssertEqual(outcome(open(&proof, answer)), .chosen("Proof Kim home"))

        let failing = UUID()
        _ = proof.start(.messages, from: call, now: now, id: failing)
        XCTAssertEqual(proof.didOpen(failing, accepted: false, current: call)?.outcome, .notOpened)
        XCTAssertNil(proof.didOpen(failing, accepted: false, current: call))
        proof.leftApp()
        XCTAssertNil(proof.returned(current: call))
    }

    func testOnlyTheFixedShortcutRunsAndOnlyOneClearResultIsAChoice() throws {
        let answers: [(String, JarvisMessagesProof.Outcome)] = [
            ("?result=Proof%20Kim%20work", .chosen("Proof Kim work")),
            ("?result=Proof+Kim+home", .chosen("Proof Kim home")),
            ("?result=Proof%20Kim%20work&result=Proof%20Kim%20home", .unsupportedAnswer),
            ("?result=Proof%20Kim%20work&result=Proof%20Kim%20work", .unsupportedAnswer),
            ("?result=Proof%20Kim%20home%0AProof%20Kim%20work", .severalChosen),
            ("?result=Somebody%20Else", .unsupportedAnswer),
            ("?result=Proof%20Kim%20home%0ASomebody%20Else", .unsupportedAnswer),
            ("?result=", .nothingChosen),
            ("", .nothingChosen),
        ]
        for (query, expected) in answers {
            var proof = JarvisMessagesProof()
            let request = proof.start(.shortcut, from: call, now: now)
            XCTAssertTrue(request.absoluteString.hasPrefix("shortcuts://x-callback-url/run-shortcut?"))
            XCTAssertEqual(parameters(request)["name"], "Jarvis Messages Proof")
            XCTAssertEqual(parameters(request)["text"], "Proof Kim home\nProof Kim work")
            let answer = try callback("x-success", of: request, appending: query)
            XCTAssertNil(JarvisWidgetLink.destination(for: answer), "the answer leaves Dan on his page")
            XCTAssertEqual(outcome(open(&proof, answer)), expected, query)
        }
    }

    func testCancelErrorLateAndMovedOnAnswersPickNothing() throws {
        var proof = JarvisMessagesProof()
        var request = proof.start(.shortcut, from: call, now: now)
        XCTAssertEqual(outcome(open(&proof, try callback("x-cancel", of: request))), .cancelled)

        request = proof.start(.shortcut, from: call, now: now)
        let long = String(repeating: "x", count: 300)
        let error = try callback("x-error", of: request, appending: "?errorMessage=Not%20allowed%0A\(long)")
        XCTAssertEqual(outcome(open(&proof, error)), .failed("Not allowed " + String(repeating: "x", count: 68)))

        // A missing shortcut sends no callback Apple documents: the hand-off stays unconfirmed.
        request = proof.start(.shortcut, from: call, now: now)
        proof.leftApp()
        XCTAssertNil(proof.returned(current: call))
        XCTAssertTrue(proof.isAwaitingShortcut)

        let success = try callback("x-success", of: request, appending: "?result=Proof%20Kim%20home")
        XCTAssertEqual(
            outcome(open(&proof, success, after: JarvisMessagesProof.answerWindow + 1)), .unconfirmed
        )
        XCTAssertEqual(open(&proof, success), .ignore, "a hand-off reports once")

        request = proof.start(.shortcut, from: call, now: now)
        let moved = try callback("x-success", of: request, appending: "?result=Proof%20Kim%20home")
        XCTAssertEqual(outcome(open(&proof, moved, current: .init(session: 1, call: 5))), .unconfirmed)
    }

    func testLinksOpenTheHarnessOnceAndNeverStartAHandOff() throws {
        var proof = JarvisMessagesProof()
        let bare = try XCTUnwrap(URL(string: "jarvis-widget://messages-proof"))
        let first = UUID()
        XCTAssertEqual(proof.open(bare, linkID: first, current: call, now: now), .show(chooser: false))
        XCTAssertEqual(proof.open(bare, linkID: first, current: call, now: now), .ignore)
        XCTAssertEqual(open(&proof, bare), .show(chooser: false))
        let chooser = try XCTUnwrap(URL(string: "jarvis-widget://messages-proof/chooser"))
        XCTAssertEqual(open(&proof, chooser), .show(chooser: true))

        let id = UUID().uuidString
        for link in [
            "jarvis-widget://chat",
            "https://messages-proof",
            "jarvis-widget://messages-proof/open",
            "jarvis-widget://messages-proof/send/\(id)",
            "jarvis-widget://messages-proof/success/\(id)",
        ] {
            XCTAssertEqual(open(&proof, try XCTUnwrap(URL(string: link))), .ignore, link)
        }
        proof.leftApp()
        XCTAssertNil(proof.returned(current: call))
        XCTAssertFalse(proof.isAwaitingShortcut)

        // A callback cannot answer a Messages hand-off, and a relaunched app has nothing to answer.
        let messages = UUID()
        _ = proof.start(.messages, from: call, now: now, id: messages)
        let forged = try XCTUnwrap(URL(string: "jarvis-widget://messages-proof/cancel/\(messages.uuidString)"))
        XCTAssertEqual(open(&proof, forged), .ignore)
        var relaunched = JarvisMessagesProof()
        XCTAssertEqual(open(&relaunched, forged), .ignore)
    }
}
