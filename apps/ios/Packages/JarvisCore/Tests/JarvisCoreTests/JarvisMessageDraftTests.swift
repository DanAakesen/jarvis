import Foundation
import XCTest
@testable import JarvisCore

final class JarvisMessageDraftTests: XCTestCase {
    typealias Draft = JarvisMessageDraft
    let origin = WorkspaceConnectionOrigin(sessionGeneration: 1, streamGeneration: 2, sessionId: "phone")
    let call = Draft.Call(sessionID: "7", grantID: "call-a", start: 3)
    let other = Draft.Call(sessionID: "7", grantID: "call-b", start: 4)

    private func command(_ extra: [String: JSONValue] = [:], live: Bool = true) -> WorkspaceCommand {
        var fields: [String: JSONValue] = ["target": .string("phone"), "sessionId": .string("7"), "messageId": .string("23")]
        if live { fields["grantId"] = .string(call.grantID) }
        if extra["action"] == nil {
            fields["recipient"] = .string("Alex")
            fields["body"] = .string("I’ll be ten minutes late.\nSee you soon!")
        }
        fields.merge(extra) { _, value in value }
        return WorkspaceCommand(commandId: UUID().uuidString, operation: "message-draft", fields: fields)
    }

    private func preview() throws -> JarvisMessageHandoff {
        var handoff = JarvisMessageHandoff()
        let draft = try XCTUnwrap(Draft(command: command(), origin: origin, call: call))
        XCTAssertTrue(handoff.reserve(draft))
        XCTAssertFalse(handoff.reserve(draft))
        XCTAssertNil(handoff.accepted(draft.id, current: origin, call: call, available: true))
        return handoff
    }

    func testRecipientInputsAndExactMatching() throws {
        XCTAssertEqual(Draft.phoneNumber(" +1 (202) 555-0101 "), "+12025550101")
        for value in ["", "+", "123;456", "2025550101,2025550102", "+1 202 555 0100 ext 4", "Alex", "sms:123"] {
            XCTAssertNil(Draft.phoneNumber(value))
        }
        XCTAssertFalse(Draft.matches("Alex", aliases: ["Alexandra", "Alex Smith"]))
        XCTAssertTrue(Draft.matches("  aLex Smith ", aliases: ["Alex", "Alex  Smith"]))
        let direct = try XCTUnwrap(Draft(command: command(["recipient": .string("+1 202 555 0101")], live: false),
                                         origin: origin, call: nil))
        XCTAssertTrue(direct.canCompose)
        XCTAssertEqual(direct.choice?.number, "+12025550101")
        XCTAssertEqual(direct.body, "I’ll be ten minutes late.\nSee you soon!")
    }

    func testAmbiguityRequiresSelectionEvenWhenOneNumberIsUnusable() throws {
        let mobile = try XCTUnwrap(Draft.Choice(name: "Alex Doe", label: "Mobile", number: "+12025550100"))
        let work = try XCTUnwrap(Draft.Choice(name: "Alex Doe", label: "Work", number: "+12025550101"))
        XCTAssertEqual(Draft.Matches(choices: [mobile], contactCount: 1, numberCount: 1).unique, mobile)
        XCTAssertNil(Draft.Matches(choices: [mobile], contactCount: 2, numberCount: 1).unique)
        XCTAssertNil(Draft.Matches(choices: [mobile], contactCount: 1, numberCount: 2).unique)
        let choices = Draft.Matches(choices: [mobile, work, mobile], contactCount: 1, numberCount: 3)
        XCTAssertNil(choices.unique)
        XCTAssertEqual(choices.choices, [mobile, work])
        XCTAssertNil(Draft.Matches().unique)
    }

    func testRevisionsBindExactPersonNumberTextCallAndUserAction() throws {
        var handoff = try preview()
        let original = try XCTUnwrap(handoff.presented)
        func change(_ draft: Draft, _ action: String, extra: [String: JSONValue] = [:]) -> WorkspaceCommand {
            command(["action": .string(action), "revision": .string(draft.revision), "messageId": .string("24")]
                .merging(extra) { _, value in value })
        }
        XCTAssertNil(original.change(for: change(original, "approve")))
        let first = try XCTUnwrap(Draft.Choice(name: "Alex Doe", label: "Mobile", number: "+12025550100"))
        let second = try XCTUnwrap(Draft.Choice(name: "Alex Doe", label: "Work", number: "+12025550101"))
        XCTAssertTrue(handoff.apply(.choose(first), to: original.revision))
        let selected = try XCTUnwrap(handoff.presented)
        let stale = change(selected, "approve")
        XCTAssertTrue(handoff.apply(.pick(true), to: selected.revision))
        let picking = try XCTUnwrap(handoff.presented)
        XCTAssertFalse(picking.canCompose)
        XCTAssertNil(picking.change(for: change(picking, "approve")))
        XCTAssertFalse(handoff.apply(.choose(first), to: original.revision))
        XCTAssertTrue(handoff.apply(.choose(second), to: picking.revision))
        let number = try XCTUnwrap(handoff.presented)
        XCTAssertNil(number.change(for: stale))
        let edit = try XCTUnwrap(number.change(for: change(number, "revise", extra: ["body": .string("Fifteen minutes.")])))
        XCTAssertTrue(handoff.apply(edit, to: number.revision))
        let revised = try XCTUnwrap(handoff.presented)
        XCTAssertEqual(revised.choice, second)
        XCTAssertEqual(revised.body, "Fifteen minutes.")
        XCTAssertNil(revised.change(for: change(number, "approve")))
        XCTAssertNil(revised.change(for: change(revised, "approve", extra: ["body": .string("Other")])))
        XCTAssertNil(revised.change(for: change(revised, "approve", extra: ["grantId": .string(other.grantID)])))
        XCTAssertNil(revised.change(for: change(revised, "approve", extra: ["sessionId": .string("8")])))
        XCTAssertNil(revised.change(for: change(revised, "send")))
        XCTAssertEqual(revised.change(for: change(revised, "cancel")), .cancel)
        let approval = try XCTUnwrap(revised.change(for: change(revised, "approve")))
        XCTAssertTrue(handoff.apply(approval, to: revised.revision))
        XCTAssertFalse(handoff.apply(approval, to: revised.revision))
        XCTAssertTrue(handoff.presented?.composing == true)
        XCTAssertNil(handoff.presented?.change(for: change(revised, "cancel")))
        XCTAssertEqual(handoff.presented?.messageID, original.messageID)
    }

    func testNameCorrectionDropsNumberAndOldSearch() throws {
        var handoff = try preview()
        let original = try XCTUnwrap(handoff.presented)
        XCTAssertTrue(handoff.apply(.revise(recipient: "+1 202 555 0101", body: nil), to: original.revision))
        let first = try XCTUnwrap(handoff.presented)
        XCTAssertTrue(first.canCompose)
        XCTAssertTrue(handoff.apply(.revise(recipient: "Taylor", body: nil), to: first.revision))
        XCTAssertNotEqual(handoff.presented?.searchID, original.searchID)
        XCTAssertNil(handoff.presented?.choice)
        XCTAssertFalse(handoff.apply(.approve, to: first.revision))
    }

    func testReplayedCommandLockAndStreamReplacement() throws {
        var phone = WorkspacePhoneCommandCoordinator()
        let request = command()
        func begin() -> WorkspacePhoneCommandCoordinator.DispatchAction {
            phone.begin(command: request, expiresAtMilliseconds: 10, nowMilliseconds: 1, isAppActive: true)
        }
        guard case .startLookup = begin() else { return XCTFail("Expected initial dispatch") }
        XCTAssertEqual(begin(), .ignore)
        XCTAssertNotNil(phone.claimForAcknowledgement(commandId: request.commandId))
        phone.finishAcknowledgement(commandId: request.commandId)
        XCTAssertEqual(begin(), .ignore)
        let revision = UUID().uuidString
        XCTAssertEqual(phone.deviceCapabilities(messageDraftRevision: revision).messageDraftRevision, revision)
        let inactive = phone.deviceCapabilities(isAppActive: false, messageDraftRevision: revision)
        XCTAssertNil(inactive.messageDraft)
        XCTAssertNil(inactive.messageDraftRevision)
        var handoff = JarvisMessageHandoff()
        let draft = try XCTUnwrap(Draft(command: request, origin: origin, call: call))
        XCTAssertNil(Draft(command: request, origin: origin, call: other))
        XCTAssertNil(Draft(command: request, origin: origin, call: nil))
        XCTAssertNil(Draft(command: command(["send": .bool(true)]), origin: origin, call: call))
        for (now, current, available) in [(origin, call, false), (origin, other, true),
            (WorkspaceConnectionOrigin(sessionGeneration: 1, streamGeneration: 3, sessionId: "other"), call, true)] {
            XCTAssertTrue(handoff.reserve(draft))
            XCTAssertEqual(handoff.accepted(draft.id, current: now, call: current, available: available)?.outcome, .unavailable)
            XCTAssertNil(handoff.presented)
        }
    }

    func testSinglePrivateReceiptWithNoDeliveryAssertion() throws {
        for outcome: Draft.Outcome in [.cancelled, .failed, .submitted, .unknown, .unavailable] {
            var handoff = try preview()
            let draft = try XCTUnwrap(handoff.presented)
            XCTAssertNil(handoff.finish("other", outcome: outcome, session: 1, call: call))
            let receipt = try XCTUnwrap(handoff.finish(draft.id, outcome: outcome, session: 1, call: call))
            XCTAssertEqual(receipt.outcome, outcome)
            XCTAssertNil(handoff.finish(draft.id, outcome: .cancelled, session: 1, call: call))
            let data = try JSONEncoder().encode(receipt)
            XCTAssertEqual(try JSONDecoder().decode([String: String].self, from: data),
                           ["commandId": draft.id, "messageId": "23", "outcome": outcome.rawValue])
        }
        XCTAssertNil(Draft.Outcome(rawValue: "delivered"))
        var handoff = try preview()
        let first = try XCTUnwrap(handoff.presented)
        XCTAssertEqual(handoff.finish(first.id, outcome: .submitted, session: 1, call: other)?.outcome, .unknown)
        handoff = try preview()
        let second = try XCTUnwrap(handoff.presented)
        XCTAssertNil(handoff.finish(second.id, outcome: .cancelled, session: 2, call: call))
    }
}
