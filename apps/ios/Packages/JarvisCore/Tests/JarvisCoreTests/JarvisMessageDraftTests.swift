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

    private func preview(live: Bool = true) throws -> JarvisMessageHandoff {
        var handoff = JarvisMessageHandoff()
        let draft = try XCTUnwrap(Draft(command: command(live: live), origin: origin, call: call))
        XCTAssertTrue(handoff.reserve(draft))
        XCTAssertFalse(handoff.reserve(draft))
        XCTAssertNil(handoff.accepted(draft.id, current: origin, call: call, available: true))
        return handoff
    }

    private func spoken(_ action: String, _ draft: Draft, _ extra: [String: JSONValue] = [:]) -> WorkspaceCommand {
        command(["action": .string(action), "revision": .string(draft.revision), "messageId": .string("24")]
            .merging(extra) { _, value in value })
    }

    func testTypedDraftSpokenRevisionAndCancellationStayInOneCall() throws {
        var handoff = try preview(live: false)
        let typed = try XCTUnwrap(handoff.presented)
        let revise = spoken("revise", typed, ["body": .string("Fifteen minutes.")])
        let replacement = WorkspaceConnectionOrigin(sessionGeneration: 2, streamGeneration: 2, sessionId: "phone")
        for stale in [other, Draft.Call(sessionID: "7", grantID: call.grantID, start: 5)] {
            XCTAssertNil(handoff.applyFollowUp(revise, current: origin, call: stale, visibleRevision: typed.revision))
        }
        XCTAssertNil(handoff.applyFollowUp(revise, current: replacement, call: call, visibleRevision: typed.revision))
        XCTAssertNil(handoff.applyFollowUp(revise, current: origin, call: call, visibleRevision: nil))
        XCTAssertNil(typed.change(for: spoken("cancel", typed, ["grantId": .string(other.grantID)])))
        XCTAssertEqual(handoff.applyFollowUp(revise, current: origin, call: call, visibleRevision: typed.revision), .changed)
        let revised = try XCTUnwrap(handoff.presented)
        XCTAssertEqual(revised.body, "Fifteen minutes.")
        XCTAssertNil(handoff.applyFollowUp(revise, current: origin, call: call, visibleRevision: revised.revision))
        let cancel = spoken("cancel", revised)
        XCTAssertEqual(handoff.applyFollowUp(cancel, current: origin, call: call, visibleRevision: revised.revision),
                       .cancelled(.init(commandId: typed.id, messageId: typed.messageID, outcome: .cancelled)))
        XCTAssertNil(handoff.presented)
        XCTAssertNil(handoff.applyFollowUp(cancel, current: origin, call: call, visibleRevision: revised.revision))
        let outsideCall = try XCTUnwrap(Draft(command: command(live: false), origin: origin, call: nil))
        XCTAssertNil(outsideCall.change(for: spoken("cancel", outsideCall)))
    }

    func testApprovalCommitsExactlyOnceBeforeDelayedOrLostAcknowledgement() throws {
        var handoff = try preview(live: false)
        let typed = try XCTUnwrap(handoff.presented)
        let mobile = try XCTUnwrap(Draft.Choice(name: "Alex Doe", label: "Mobile", number: "+12025550100"))
        let work = try XCTUnwrap(Draft.Choice(name: "Alex Doe", label: "Work", number: "+12025550101"))
        XCTAssertTrue(handoff.apply(.choose(mobile), to: typed.revision))
        let first = try XCTUnwrap(handoff.presented)
        let stale = spoken("approve", first)
        XCTAssertTrue(handoff.apply(.choose(work), to: first.revision))
        let visible = try XCTUnwrap(handoff.presented)
        XCTAssertNil(handoff.applyFollowUp(stale, current: origin, call: call, visibleRevision: visible.revision))
        XCTAssertNil(visible.change(for: spoken("approve", visible, ["grantId": .string(other.grantID)])))
        let approval = spoken("approve", visible)
        let beforeAck = handoff.applyFollowUp(approval, current: origin, call: call, visibleRevision: visible.revision)
        // A tap while /ack is pending must not change the approved person, number or text.
        XCTAssertFalse(handoff.apply(.choose(mobile), to: visible.revision))
        XCTAssertEqual(beforeAck, .changed)
        let editor = try XCTUnwrap(handoff.presented)
        XCTAssertTrue(editor.composing)
        XCTAssertEqual(editor.choice, work)
        XCTAssertFalse(handoff.apply(.revise(recipient: nil, body: "Changed"), to: editor.revision))
        XCTAssertNil(handoff.applyFollowUp(approval, current: origin, call: call, visibleRevision: visible.revision))
        XCTAssertNil(handoff.applyFollowUp(spoken("approve", editor), current: origin, call: call, visibleRevision: editor.revision))
        XCTAssertFalse(visible.matchesCall(nil, editorVisible: true))
        XCTAssertFalse(editor.matchesCall(nil, editorVisible: false))
        XCTAssertTrue(editor.matchesCall(nil, editorVisible: true))
        XCTAssertFalse(editor.matchesCall(other, editorVisible: true))
        XCTAssertEqual(handoff.finish(editor.id, outcome: .cancelled, session: 1, call: nil)?.outcome, .cancelled)
        XCTAssertNil(handoff.finish(editor.id, outcome: .submitted, session: 1, call: nil))
    }

    func testHistoryShowsOnlyTheRedactedOutcomeOnTheOriginalStep() throws {
        let cases: [(String, ChatToolStatus)] = [
            ("Draft prepared on iPhone. Sending unconfirmed.", .unconfirmed),
            ("Messages draft cancelled.", .refused), ("Accepted by Messages. Delivery unconfirmed.", .succeeded),
            ("Messages reported a send failure.", .failed), ("Messages unavailable. Nothing sent.", .failed),
            ("Messages outcome unconfirmed.", .unconfirmed)
        ]
        func saved(_ text: String) throws -> ChatHistoryToolCall {
            let json = #"{"id":"a","tool":"draft_message","outcome":"ok","itemNames":["\#(text)"]}"#
            return try JSONDecoder().decode(ChatHistoryToolCall.self, from: Data(json.utf8))
        }
        for (text, status) in cases {
            let call = try saved(text)
            let step = SynapseStep(saved: call)
            XCTAssertEqual(step.status, status)
            XCTAssertEqual(SynapseTurn(steps: [step]).notes, [text])
            XCTAssertEqual(step.names, [])
            let group = try XCTUnwrap(ChatToolActivityGroup.grouping([call]).first)
            XCTAssertEqual(group.status, status)
            XCTAssertEqual(group.calls.first?.receipt, text)
        }
        let unexpected = SynapseStep(saved: try saved("Alex +12025550100"))
        XCTAssertEqual(unexpected.note, Draft.Outcome.unknown.notice)
        XCTAssertEqual(unexpected.names, [])
        // The live step, before History knows what Dan did in the preview, is pending and never done.
        let live = SynapseStep(live: try JSONDecoder().decode(ChatToolActivity.self, from: Data(
            #"{"type":"tool-call-finished","source":"chat","activityId":"00000000-0000-4000-8000-000000000001","messageId":"23","toolName":"draft_message","outcome":"ok"}"#.utf8
        )), started: nil, finished: nil)
        XCTAssertEqual(live.status, .unconfirmed)
        XCTAssertEqual(live.note, "Passed to iPhone. Sending unconfirmed.")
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

    func testSelfIsTheWholeRecipientInDanishAndEnglish() {
        for phrase in ["mig selv", " Mig  Selv. ", "til mig selv", "mig", "mit eget nummer", "myself", "Me", "to myself", "my number"] {
            XCTAssertTrue(Draft.isSelf(phrase), phrase)
        }
        for other in ["Mig Hansen", "Mimi", "Call me Maybe", "me and Alex", "selvi", "my number two", "+12025550100", ""] {
            XCTAssertFalse(Draft.isSelf(other), other)
        }
    }

    func testDraftToSelfKeepsOneChosenNumberAcrossCorrections() throws {
        let request = command(["recipient": .string("mig selv")])
        var handoff = JarvisMessageHandoff()
        let draft = try XCTUnwrap(Draft(command: request, origin: origin, call: call))
        XCTAssertTrue(handoff.reserve(draft))
        XCTAssertNil(handoff.accepted(draft.id, current: origin, call: call, available: true))
        var shown = try XCTUnwrap(handoff.presented)
        func apply(_ change: Draft.Change, file: StaticString = #filePath, line: UInt = #line) throws {
            XCTAssertTrue(handoff.apply(change, to: shown.revision), file: file, line: line)
            shown = try XCTUnwrap(handoff.presented, file: file, line: line)
        }
        // No saved number: nothing is guessed and nothing can be approved.
        XCTAssertNil(shown.choice)
        XCTAssertNil(shown.change(for: spoken("approve", shown)))
        try apply(.ownNumber("+1 202"))
        try apply(.ownNumber("+1 202 555 0100 ext 4"))
        XCTAssertNil(shown.choice)
        try apply(.ownNumber("+1 202 555 0100"))
        XCTAssertEqual(shown.recipient, "mig selv")
        XCTAssertEqual(shown.choice?.number, "+12025550100")
        XCTAssertNil(shown.ownNumber, "A one-time number is not learned")
        for change in [Draft.Change.revise(recipient: nil, body: "Buy milk."), .revise(recipient: "myself", body: nil),
                       .pick(true), .pick(false)] { try apply(change) }
        XCTAssertEqual(shown.choice?.number, "+12025550100")
        XCTAssertEqual(shown.body, "Buy milk.")
        // Another recipient never becomes Dan's number, and he has to choose it again afterwards.
        try apply(.revise(recipient: "+1 202 555 0101", body: nil))
        XCTAssertFalse(handoff.apply(.ownNumber("+12025550100"), to: shown.revision))
        try apply(.revise(recipient: "mig selv", body: nil))
        XCTAssertNil(shown.choice)

        try apply(.ownNumber("+12025550100"))
        handoff.ownNumberChanged(to: "+12025550100", draft: "other")
        XCTAssertNil(handoff.presented?.ownNumber)
        handoff.ownNumberChanged(to: "+12025550100", draft: shown.id)
        XCTAssertEqual(handoff.presented?.revision, shown.revision, "Remembering changes nothing in the message")
        try apply(.revise(recipient: "Taylor", body: nil))
        try apply(.revise(recipient: "me", body: nil))
        XCTAssertEqual(shown.choice?.number, "+12025550100")
        handoff.ownNumberChanged(to: nil, draft: shown.id)
        XCTAssertNil(handoff.presented?.choice)
        XCTAssertNil(handoff.presented?.ownNumber)
        XCTAssertNotEqual(handoff.presented?.revision, shown.revision)
    }

    func testSavedNumberAddressesLaterDraftsAndPreviewSurvivesReconnect() throws {
        let request = command(["recipient": .string("Myself")], live: false)
        var handoff = JarvisMessageHandoff()
        let draft = try XCTUnwrap(Draft(command: request, origin: origin, call: nil, ownNumber: "+12025550100"))
        XCTAssertTrue(draft.canCompose)
        XCTAssertEqual(draft.choice, Draft.Choice(name: "Myself", label: "My number", number: "+12025550100"))
        let other = try XCTUnwrap(Draft(command: command(live: false), origin: origin, call: nil, ownNumber: "+12025550100"))
        XCTAssertNil(other.choice)
        XCTAssertTrue(handoff.reserve(draft))
        XCTAssertNil(handoff.accepted(draft.id, current: origin, call: nil, available: true))

        let replaced = WorkspaceConnectionOrigin(sessionGeneration: 1, streamGeneration: 3, sessionId: "phone-2")
        handoff.rebind(WorkspaceConnectionOrigin(sessionGeneration: 2, streamGeneration: 3, sessionId: "account"))
        XCTAssertEqual(handoff.presented?.origin, origin)
        handoff.rebind(replaced)
        let shown = try XCTUnwrap(handoff.presented)
        let later = command(["action": .string("revise"), "revision": .string(shown.revision), "messageId": .string("24"),
                             "body": .string("Later.")], live: false)
        XCTAssertNil(handoff.applyFollowUp(later, current: origin, call: nil, visibleRevision: shown.revision))
        XCTAssertEqual(handoff.applyFollowUp(later, current: replaced, call: nil, visibleRevision: shown.revision), .changed)
    }

    func testOwnNumberIsReadOnlyByTheOwnerWhoSavedIt() async throws {
        let storage = MemoryTokenStore()
        let store = JarvisOwnNumberStore(storage: storage)
        try await store.save("+1 202 555 0100", owner: "first")
        var saved = await store.read(owner: "first")
        XCTAssertEqual(saved, "+12025550100")
        saved = await store.read(owner: nil)
        XCTAssertNil(saved)
        saved = await store.read(owner: "first")
        XCTAssertEqual(saved, "+12025550100", "An unreadable session removes nothing")
        saved = await store.read(owner: "second")
        XCTAssertNil(saved)
        saved = await store.read(owner: "first")
        XCTAssertNil(saved, "Another account removed it")
        for (number, owner) in [("Alex", "first"), ("+12025550100", "")] {
            do {
                try await store.save(number, owner: owner)
                XCTFail("Saved \(number) for \(owner)")
            } catch {}
        }
        try await store.save("+12025550100", owner: "first")
        try await store.remove()
        saved = await store.read(owner: "first")
        XCTAssertNil(saved)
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

private actor MemoryTokenStore: TokenStore {
    private var value: String?
    func read() async throws -> String? { value }
    func write(_ token: String) async throws { value = token }
    func delete() async throws { value = nil }
}
