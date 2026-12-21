import Foundation
import JarvisCore
import XCTest
@testable import LivePeerPrototype

// Replays the broker's shared, offline typed-handoff fixture (v2) against the Swift typed side: the real
// `VoiceTypedInput` inside `LivePeerSession`, behind the real JarvisCore encoder. The fixture's host is the oracle: the
// frames it says it would send are delivered here stamped with the epoch AND grant it lists (the host's stamp, never on
// the wire), and what this client does (frames written, what the draft holds, whether it is sending or in doubt, which
// message is told it got no reply) is compared with what the fixture's reference client does.
// The fixture is read where it lives and never copied into this package: set LIVE_TYPED_FIXTURE to a file, or have
// the checkout hold apps/backend/src/voice/live-typed-handoff.fixture.json. With neither, every test here skips. A
// REQUESTED fixture (the variable is set) that is missing, unreadable or not v2 fails every test here, loudly: a joined
// check never passes empty. LIVE_EXPECT_MICROPHONE_CLAIM=1 does the same for a JarvisCore without the claim.
// Everything is SIMULATED: no relay, no socket, no Live model. Where the fixture's reference client does something the
// phone must not (settling a message from History by its words, or treating "warn, then resend under a new id" as
// proof the first press was not saved), the replay does NOT follow it: the original press stays in doubt, and the
// difference is listed in `divergences` and printed. Differences are known, never silently passed.
// A receipt the fixture does not list for a saved message (a11, a12 list it only in `asked`) is synthesized from the
// message id `asked` names, the one thing the fixture says about it.

private let readyType = "jarvis.voice.input_text.ready"
private let receiptType = "jarvis.voice.input_text.receipt"

@MainActor
private final class Replay {
    typealias JSON = [String: Any]

    let label: String
    let rig: Rig
    private let defaultGrant: String
    private var current: (epoch: Int, grant: String)?
    private var bindings: [String: LiveBinding] = [:]
    private var ids: [String: String] = [:]
    private var messageIDs: [String: String] = [:]
    private var lastResult: String?
    private var lastSentID: String?
    private var lastSentText = ""
    private var historySkipped = false
    private var historyRows: [JSON] = []
    private var heldAtConfirm: [String]?
    private(set) var divergences: [String] = []
    private(set) var stepsRun = 0
    /// The signed-in session of the owner whose History a reconcile reads (the press scope's epoch).
    static let ownerEpoch = 7
    private let readsHistory: Bool

    /// `readsHistory` runs the fixture's History steps for real: the owner's rows are built from what the fixture's world
    /// holds, and a `reconcile` is answered by the session's join with the shared press matcher, not skipped.
    init(_ label: String, grant: String, readsHistory: Bool = false) {
        self.label = label
        defaultGrant = grant
        self.readsHistory = readsHistory
        rig = readsHistory ? Rig(typedOwner: "owner-1", typedOwnerEpoch: Self.ownerEpoch) : Rig()
    }

    private static func key(_ epoch: Int, _ grant: String) -> String { "\(epoch)/\(grant)" }

    private var callIsLive: Bool { rig.session.phase == .live || rig.session.phase == .degraded }

    // MARK: Running

    func run(_ steps: [JSON]) async {
        for step in steps {
            if let scopes = step["scopes"] as? [String], !scopes.contains("iphone") { continue }
            await run(step)
            stepsRun += 1
        }
        let wire = rig.typedPath.wire.joined()
        for key in ["windowsOrigin", "windowsTabGrant", "mailSelection"] {
            XCTAssertFalse(wire.contains(key), "\(label): an iPhone frame never carries \(key)")
        }
    }

    private func run(_ step: JSON) async {
        let name = step["name"] as? String ?? "?"
        let expect = step["expect"] as? JSON ?? [:]
        let frames = expect["toClient"] as? [JSON] ?? []
        let epochs = expect["toClientEpochs"] as? [Any] ?? []
        let grants = expect["toClientGrants"] as? [Any] ?? []
        let wireBefore = rig.typedPath.wire.count
        let savedBefore = rig.typedSavedEvents.count
        let unansweredBefore = rig.session.typedUnanswered
        var delivered = Set<Int>()
        var settledByHistory = false
        var persisted = false
        var sent: [(fixtureID: String, text: String)] = []
        lastResult = nil
        heldAtConfirm = nil

        for op in Self.ops(step["do"]) {
            if let host = op["host"] as? String {
                switch host {
                case "ready":
                    let target = op["epoch"] as? Int ?? 0
                    let grant = op["grantId"] as? String ?? defaultGrant
                    await hostReady(target, grant: grant)
                    if let index = frames.firstIndex(where: { $0["type"] as? String == readyType }), !delivered.contains(index) {
                        delivered.insert(index)
                        deliver(frames[index], epoch: target, grant: grant)
                    }
                case "epoch_ended":
                    rig.session.transportLost()
                    current = nil
                case "receive", "lifecycle":
                    break // the host's own input: what it answers is in toClient
                default:
                    XCTFail("\(label) \(name): unknown host op \(host)")
                }
            } else if let client = op["client"] as? String {
                switch client {
                case "type":
                    rig.session.setDraft(op["text"] as? String ?? "")
                case "send":
                    await send(op)
                    if let id = op["id"] as? String, lastResult == "sent" { sent.append((id, lastSentText)) }
                case "confirm_not_saved":
                    // Warn first, send under a new id second. The words are the same, and the first press stays in doubt.
                    heldAtConfirm = rig.session.typedHolds.map(\.clientMessageID)
                    let pressed = await rig.sendTyped()
                    XCTAssertNil(pressed, "\(label) \(name): the first press of words that may be saved only warns")
                    XCTAssertEqual(rig.session.typed.notice, .mayBeSent, "\(label) \(name)")
                    note("\(name): the fixture takes Dan's \"not saved\" as the answer. Swift warns and sends the words under a fresh id, as it does, but the first press stays in doubt: a warning and a resend are not proof")
                case "receive":
                    for frame in op["frames"] as? [JSON] ?? [] { receive(frame) }
                case "reconcile" where readsHistory:
                    reconcileFromHistory(op, expect: expect, name: name)
                case "reconcile":
                    historySkipped = true
                    settledByHistory = expect["result"] as? String == "saved"
                    XCTAssertFalse(rig.session.typedHolds.isEmpty, "\(label) \(name): History by words settles nothing; only owner proof of the original id does")
                    note("\(name): the fixture settles an uncertain message from History by its words. Swift never does: it needs the storage owner's proof of the original id, so the press stays in doubt")
                default:
                    XCTFail("\(label) \(name): unknown client op \(client)")
                }
            } else if let world = op["world"] as? String {
                switch world {
                case "link":
                    if op["state"] as? String == "down", callIsLive { rig.voicePathDrops() }
                case "lose_next_frame":
                    rig.typedPath.behaviour = .lostBeforeTheRelay
                case "persist":
                    persisted = persisted || op["result"] as? String == "ok"
                    if readsHistory, op["stored"] as? String == "unbound" {
                        // Stored the way a typed Voice message is today: the words, and nothing that names the press.
                        historyRows.append(historyRow(["messageId": "unbound-\(historyRows.count)", "conversationId": "conversation-1", "text": lastSentText]))
                    }
                case "history" where readsHistory:
                    if let added = op["add"] as? JSON { historyRows.append(historyRow(added)) }
                case "reconnect", "busy", "answer", "ack":
                    break // the link coming back is a fresh `ready`; the rest happens inside the host
                default:
                    XCTFail("\(label) \(name): unknown world op \(world)")
                }
            }
        }

        var listed = frames
        var stamps = epochs
        var grantStamps = grants
        for press in sent where persisted && !frames.contains(where: { $0["type"] as? String == receiptType && $0["clientMessageId"] as? String == press.fixtureID }) {
            let asked = (expect["asked"] as? [JSON])?.first { $0["text"] as? String == press.text }
            guard let messageID = asked?["messageId"] as? String, let call = current else { continue }
            listed.append(["type": receiptType, "clientMessageId": press.fixtureID, "status": "accepted", "messageId": messageID])
            stamps.append(call.epoch)
            grantStamps.append(call.grant)
            note("\(name): the fixture lists no receipt for \(press.fixtureID); replayed from the message id `asked` names")
        }

        for (index, frame) in listed.enumerated() where !delivered.contains(index) {
            deliver(frame, epoch: index < stamps.count ? stamps[index] as? Int : nil, grant: index < grantStamps.count ? grantStamps[index] as? String : nil)
        }
        compare(
            name: name, expect: expect, wireBefore: wireBefore, savedBefore: savedBefore, unansweredBefore: unansweredBefore,
            settledByHistory: settledByHistory)
    }

    private static func ops(_ value: Any?) -> [JSON] {
        if let list = value as? [JSON] { return list }
        if let one = value as? JSON { return [one] }
        return []
    }

    /// A new epoch, or the same epoch under another grant, is a new call. The same epoch and grant announcing again is
    /// the Voice socket coming back under the same call.
    private func hostReady(_ target: Int, grant: String) async {
        if callIsLive, let call = current, call.epoch == target, call.grant == grant { return }
        if callIsLive { rig.session.transportLost() }
        rig.broker.replies = [Rig.ready(epoch: target, grantId: grant)]
        await rig.session.start()
        guard callIsLive else { return XCTFail("\(label): the call for \(Self.key(target, grant)) did not go live") }
        current = (target, grant)
        bindings[Self.key(target, grant)] = rig.binding
    }

    private func send(_ op: JSON) async {
        if let capture = op["capture"] as? JSON {
            rig.session.setMuted(capture["muted"] as? Bool ?? false)
            rig.session.setAudioInterrupted(capture["suspended"] as? Bool ?? false)
        }
        lastSentText = rig.session.draft.trimmingCharacters(in: .whitespacesAndNewlines)
        let minted = await rig.sendTyped()
        rig.typedPath.behaviour = .delivers
        if let minted {
            lastResult = "sent"
            if let id = op["id"] as? String { ids[id] = minted }
        } else {
            lastResult = rig.session.typed.notice == .mayBeSent ? "uncertain" : "refused"
        }
    }

    // MARK: History

    /// The fixture's own History row, as the owner's History API serves it. The fixture's conversation names are mapped to
    /// the ones this call's broker uses, and a press id it names is the id the phone minted for that press.
    private func historyRow(_ added: JSON) -> JSON {
        let conversations = ["conversation-1": "js-1", "conversation-2": "js-2"]
        let conversation = added["conversationId"] as? String ?? "conversation-1"
        var row: JSON = [
            "id": added["messageId"] as? String ?? "?", "sessionId": conversations[conversation] ?? conversation,
            "channel": "voice", "language": "en", "role": "dan", "text": added["text"] as? String ?? "",
            "at": "2026-11-22T12:00:00Z", "interrupted": false, "toolCalls": [], "attachments": [],
        ]
        if let submission = added["submissionId"] as? String { row["submissionId"] = ids[submission] ?? submission }
        if let kind = added["submissionKind"] as? String { row["submissionKind"] = kind }
        if let source = added["sourceTurnId"] as? String { row["sourceTurnId"] = source }
        return row
    }

    /// Reads the owner's History for the held presses through the session's join with the shared matcher. Only a row that
    /// names the press fully settles it, and a settle is storage and nothing else: nothing is sent, nothing is injected,
    /// and nothing says it was spoken.
    private func reconcileFromHistory(_ op: JSON, expect: JSON, name: String) {
        #if JARVISCORE_PRESS_RECEIPT
        let owner = op["owner"] as? String ?? "owner-1"
        let attempts = rig.typedPath.attempts.count
        let held = rig.session.typedHolds.count
        let page: ChatHistoryPage
        do {
            page = try JSONDecoder().decode(ChatHistoryPage.self, from: JSONSerialization.data(withJSONObject: ["messages": historyRows]))
        } catch {
            return XCTFail("\(label) \(name): the page did not decode: \(error)")
        }
        let taken = rig.session.reconcileTyped(history: page, owner: owner, epoch: Self.ownerEpoch)
        let saved = expect["result"] as? String == "saved"
        XCTAssertEqual(taken, saved ? 1 : 0, "\(label) \(name): result \(expect["result"] ?? "?")")
        XCTAssertEqual(rig.session.typedHolds.count, saved ? held - 1 : held, "\(label) \(name): holds")
        XCTAssertEqual(rig.typedPath.attempts.count, attempts, "\(label) \(name): reading History sends nothing again")
        XCTAssertTrue(rig.reachedLiveEvents.isEmpty, "\(label) \(name): stored is not heard")
        #else
        XCTFail("\(label) \(name): this JarvisCore has no press matcher to read History with")
        #endif
    }

    // MARK: Frames in

    private func deliver(_ frame: JSON, epoch stamped: Int?, grant: String? = nil) {
        let binding: LiveBinding
        if let stamped {
            binding = bindings[Self.key(stamped, grant ?? defaultGrant)] ?? LiveBinding(sessionId: "js-1", epoch: stamped, call: 0)
        } else {
            binding = rig.session.binding ?? LiveBinding(sessionId: "js-1", epoch: 0, call: 0)
        }
        if frame["type"] as? String == readyType, callIsLive, binding == rig.session.binding {
            rig.typedPath.advertisesMicrophoneSuspended = frame["acceptsMicrophoneSuspended"] as? Bool == true
        }
        if frame["type"] as? String == receiptType, frame["status"] as? String == "accepted",
           let id = frame["clientMessageId"] as? String, let messageID = frame["messageId"] as? String {
            messageIDs[id] = messageID
        }
        rig.session.receiveTyped(VoiceServerMessage.decode(Self.string(mapped(frame))), binding: binding)
    }

    private func receive(_ frame: JSON) {
        let type = frame["type"] as? String ?? ""
        if type.hasPrefix("jarvis.live.") {
            guard let live = try? JSONDecoder().decode(LiveServerFrame.self, from: Data(Self.string(frame).utf8)) else {
                return XCTFail("\(label): \(type) is not a frame the prototype can read")
            }
            rig.session.receive(live)
        } else {
            deliver(frame, epoch: nil)
        }
    }

    private func mapped(_ frame: JSON) -> JSON {
        var copy = frame
        if let id = frame["clientMessageId"] as? String, let minted = ids[id] { copy["clientMessageId"] = minted }
        return copy
    }

    private static func string(_ object: JSON) -> String {
        let data = try! JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])
        return String(decoding: data, as: UTF8.self)
    }

    // MARK: Comparing

    private func compare(
        name: String, expect: JSON, wireBefore: Int, savedBefore: Int, unansweredBefore: [String], settledByHistory: Bool
    ) {
        let context = "\(label) \(name)"
        let written = rig.typedPath.wire[wireBefore...].map { try! JSONSerialization.jsonObject(with: Data($0.utf8)) as! JSON }

        if let expected = expect["clientSent"] as? [JSON] {
            XCTAssertEqual(written.count, expected.count, "\(context): frames written")
            for (actual, wanted) in zip(written, expected) {
                XCTAssertEqual(Self.string(actual), Self.string(mapped(wanted)), "\(context): the frame written")
            }
        }
        if !callIsLive {
            XCTAssertTrue(written.isEmpty, "\(context): with no live call nothing leaves the phone")
            if let rejection = (expect["toClient"] as? [JSON])?.first, rejection["reason"] as? String == "not_ready" {
                note("\(name): the fixture's client sends with no media and is refused not_ready; Swift never writes, keeps the draft and says typing is not ready")
            }
        }

        if let result = expect["result"] as? String {
            if result == "sent" || result == "uncertain" { XCTAssertEqual(lastResult, result, "\(context): result") }
        } else if expect["result"] is [String] {
            XCTAssertEqual(rig.typedSavedEvents.count, savedBefore, "\(context): ignored, duplicate and stale frames save nothing")
        }
        if let outcomes = expect["delivered"] as? [String], !outcomes.contains("applied") {
            XCTAssertEqual(rig.typedSavedEvents.count, savedBefore, "\(context): \(outcomes) frames save nothing")
            XCTAssertEqual(rig.session.typedUnanswered, unansweredBefore, "\(context): \(outcomes) frames tell no message it got no reply")
        }
        if let before = heldAtConfirm {
            let now = rig.session.typedHolds.map(\.clientMessageID)
            XCTAssertTrue(before.allSatisfy(now.contains), "\(context): a resend under a fresh id releases no earlier press")
        }
        compareSpeech(expect, context: context, name: name)

        guard let draft = expect["draft"] as? JSON else { return }
        if let unanswered = draft["unanswered"] as? [String] {
            XCTAssertEqual(rig.session.typedUnanswered, unanswered, "\(context): the messages told they got no reply")
        }
        if settledByHistory { return }
        let typed = rig.session.typed
        if let ready = draft["ready"] as? Bool { XCTAssertEqual(typed.isAvailable, ready, "\(context): ready") }
        if let composer = draft["composer"] as? String { XCTAssertEqual(rig.session.draft, composer, "\(context): composer") }
        if let phase = draft["phase"] as? String {
            let actual = typed.isSending ? "sending" : (typed.uncertaintyNotice != nil ? "uncertain" : "editing")
            if historySkipped, phase == "editing", actual == "uncertain" {
                note("\(name): still in doubt about a message the fixture's History already settled")
            } else {
                XCTAssertEqual(actual, phase, "\(context): phase")
            }
        }
        if let saved = draft["saved"] as? [JSON] {
            let wanted = saved.map { ($0["messageId"] as? String ?? "", $0["text"] as? String ?? "") }
            let actual = rig.typedSavedEvents.compactMap { event -> (String, String)? in
                if case let .typedSaved(text, messageID) = event { return (messageID, text) } else { return nil }
            }
            if historySkipped {
                var rest = wanted[...]
                for entry in actual {
                    guard let at = rest.firstIndex(where: { $0 == entry }) else { return XCTFail("\(context): saved \(entry) is not in the fixture's list") }
                    rest = rest[(at + 1)...]
                }
            } else {
                XCTAssertTrue(actual.elementsEqual(wanted, by: { $0 == $1 }), "\(context): saved \(actual) vs \(wanted)")
            }
        }
        if let rejection = draft["lastRejection"] as? JSON, callIsLive, let reason = rejection["reason"] as? String {
            XCTAssertEqual(typed.notice, VoiceTypedInputRejection(rawValue: reason).map { VoiceTypedInput.Notice.rejected($0) }, "\(context): last rejection")
        }
    }

    /// The host's `speech` is its own knowledge. The phone says "no speech" only after the host's real timeout frame and
    /// otherwise stays at unknown, even where the host knows better.
    private func compareSpeech(_ expect: JSON, context: String, name: String) {
        let turns = (expect["host"] as? JSON)?["turns"] as? [JSON] ?? []
        for turn in turns {
            guard let id = turn["clientMessageId"] as? String, let messageID = messageIDs[id],
                  let heard = rig.session.typedSpeech(messageID: messageID) else { continue }
            let told = turn["noReplyFrame"] as? String == "sent"
            XCTAssertEqual(heard, told ? LiveTypedSpeech.none : .unknown, "\(context): what the phone says about the speech of \(messageID)")
            if !told, turn["speech"] as? String == "none" {
                note("\(name): the host knows nothing was voiced for \(messageID) but sends no frame; the phone says unknown")
            }
        }
    }

    private func note(_ text: String) {
        if !divergences.contains(text) { divergences.append(text) }
    }
}

@MainActor
final class TypedFixtureReplayTests: XCTestCase {
    private typealias JSON = [String: Any]

    private struct FixtureProblem: Error, CustomStringConvertible {
        let description: String
    }

    private func requested() -> String? {
        ProcessInfo.processInfo.environment["LIVE_TYPED_FIXTURE"].flatMap { $0.isEmpty ? nil : $0 }
    }

    /// A requested fixture that cannot be used fails, clearly; only a checkout that holds none and was asked for none skips.
    private func fail(_ reason: String) -> FixtureProblem {
        XCTFail(reason)
        return FixtureProblem(description: reason)
    }

    private func loadFixture() throws -> JSON {
        var url = URL(fileURLWithPath: #filePath)
        if let path = requested() {
            url = URL(fileURLWithPath: path)
        } else {
            for _ in 0..<6 { url.deleteLastPathComponent() } // up to the apps directory
            url.appendPathComponent("backend/src/voice/live-typed-handoff.fixture.json")
        }
        guard var data = try? Data(contentsOf: url) else {
            if let path = requested() { throw fail("LIVE_TYPED_FIXTURE names \(path), which cannot be read") }
            throw XCTSkip("The shared typed-handoff fixture is not in this checkout (set LIVE_TYPED_FIXTURE).")
        }
        if data.starts(with: [0xEF, 0xBB, 0xBF]) { data.removeFirst(3) }
        guard let fixture = (try? JSONSerialization.jsonObject(with: data)) as? JSON else {
            throw fail("\(url.lastPathComponent) is not a JSON object")
        }
        let names = (fixture["sequences"] as? [JSON])?.compactMap { $0["name"] as? String } ?? []
        let contract = fixture["contract"] as? String ?? ""
        guard contract.contains(", v2"), (fixture["steps"] as? [JSON])?.isEmpty == false,
              fixture["unsupported"] is JSON, (fixture["ids"] as? JSON)?["grantId"] is String,
              ["binding", "capture", "capture_not_advertised", "answered", "grant"].allSatisfy(names.contains) else {
            throw fail("\(url.lastPathComponent) is not the v2 typed-handoff fixture (contract v2, steps, the five sequences, unsupported, ids.grantId)")
        }
        return fixture
    }

    private func makeReplay(_ label: String, _ fixture: JSON, readsHistory: Bool = false) throws -> Replay {
        Replay(label, grant: try XCTUnwrap((fixture["ids"] as? JSON)?["grantId"] as? String), readsHistory: readsHistory)
    }

    private func sequence(_ name: String, in fixture: JSON) throws -> [JSON] {
        let all = try XCTUnwrap(fixture["sequences"] as? [JSON])
        let found = try XCTUnwrap(all.first { $0["name"] as? String == name }, "sequence \(name)")
        return try XCTUnwrap(found["steps"] as? [JSON])
    }

    private func report(_ replay: Replay) {
        print("[typed-fixture] \(replay.label): \(replay.stepsRun) steps replayed on the Swift typed side")
        replay.divergences.forEach { print("[typed-fixture]   difference: \($0)") }
    }

    func testTheWalkThroughOfSendReceiptReplayEditsAndReconnect() async throws {
        let fixture = try loadFixture()
        let replay = try makeReplay("steps", fixture)
        await replay.run(try XCTUnwrap(fixture["steps"] as? [JSON]))
        report(replay)
        XCTAssertGreaterThan(replay.stepsRun, 20)
    }

    func testAReceiptForACallThatIsGoneIsStaleAndTheNewCallDoesNotInheritIt() async throws {
        let fixture = try loadFixture()
        let replay = try makeReplay("binding", fixture)
        await replay.run(try sequence("binding", in: fixture))
        report(replay)
        XCTAssertEqual(replay.rig.session.draft, "No red-eyes.", "the old call's receipt moved nothing")
        XCTAssertTrue(replay.rig.typedSavedEvents.isEmpty)
        XCTAssertNotNil(replay.rig.session.typed.uncertaintyNotice, "still in doubt: only the owner's proof would settle it, and the receipt must not")
        XCTAssertEqual(replay.rig.session.typedHolds.map(\.text), ["No red-eyes."], "the press keeps its words")
    }

    func testAnotherGrantOnTheSameEpochIsANewCallAndTheOldGrantsDelayedReceiptSettlesNothing() async throws {
        let fixture = try loadFixture()
        let replay = try makeReplay("grant", fixture)
        await replay.run(try sequence("grant", in: fixture))
        report(replay)
        XCTAssertEqual(replay.rig.session.draft, "Use the second calendar.")
        XCTAssertTrue(replay.rig.typedSavedEvents.isEmpty)
        XCTAssertEqual(replay.rig.session.typedHolds.count, 1)
        XCTAssertTrue(replay.rig.session.typed.isAvailable, "the second grant's ready is the one in force")
    }

    func testAnAnsweredMessageIsSavedOnceAndOnlyTheNewestAcceptedOneGetsATimeoutNotice() async throws {
        let fixture = try loadFixture()
        let replay = try makeReplay("answered", fixture)
        await replay.run(try sequence("answered", in: fixture))
        report(replay)
        XCTAssertEqual(replay.rig.session.typedUnanswered, ["message-7"])
        XCTAssertEqual(replay.rig.session.typedSpeech(messageID: "message-7"), LiveTypedSpeech.none)
        XCTAssertEqual(replay.rig.session.typedSpeech(messageID: "message-4"), .unknown, "an answer stored and injected is not an answer heard")
        XCTAssertNil(replay.rig.session.typedSpeech(messageID: "message-1"), "a call that is gone makes no claim")
        XCTAssertEqual(replay.rig.session.typedHolds.count, 1, "the press the link dropped on stays in doubt")
        XCTAssertEqual(replay.rig.session.draft, "One more thing.")
    }

    func testTheMicrophoneClaimFollowsTheAdvertisedCapabilityAndNeverTheMute() async throws {
        #if JARVISCORE_MICROPHONE_CLAIM
        let fixture = try loadFixture()
        let replay = try makeReplay("capture", fixture)
        await replay.run(try sequence("capture", in: fixture))
        report(replay)
        XCTAssertTrue(replay.rig.typedPath.wire.contains { $0.contains("\"microphoneSuspended\":true") })
        #else
        if ProcessInfo.processInfo.environment["LIVE_EXPECT_MICROPHONE_CLAIM"] == "1" {
            XCTFail("LIVE_EXPECT_MICROPHONE_CLAIM=1: this JarvisCore has no microphoneSuspended claim, so the joined check did not run")
        } else {
            throw XCTSkip("This JarvisCore has no microphoneSuspended claim (it arrives with 00ff77641).")
        }
        #endif
    }

    func testHistoryOnlySettlesAPressByItsOwnStoredVoiceRowAndNothingElseIsProofOrAReasonToResend() async throws {
        #if JARVISCORE_PRESS_RECEIPT
        let fixture = try loadFixture()
        guard (fixture["sequences"] as? [JSON])?.contains(where: { $0["name"] as? String == "history_binding" }) == true else {
            throw XCTSkip("This typed-handoff fixture has no history_binding sequence (it arrives with a04ce632a).")
        }
        let replay = try makeReplay("history_binding", fixture, readsHistory: true)
        await replay.run(try sequence("history_binding", in: fixture))
        report(replay)
        XCTAssertEqual(replay.stepsRun, 13)
        XCTAssertTrue(replay.rig.session.typedHolds.isEmpty, "only the last, full binding settled the press")
        XCTAssertEqual(replay.rig.session.draft, "", "and its words, stored, left the box")
        XCTAssertEqual(replay.rig.typedPath.attempts.count, 1, "no read of History ever sent the words again")
        XCTAssertEqual(replay.rig.typedSavedEvents.count, 1)
        XCTAssertEqual(replay.rig.session.typedSpeech(messageID: "message-stored"), .unknown, "stored says nothing of speech")
        XCTAssertTrue(replay.rig.reachedLiveEvents.isEmpty)
        #else
        throw XCTSkip("This JarvisCore has no press receipt to read History with (it arrives with cc2865f52).")
        #endif
    }

    func testWithoutTheAdvertisedCapabilityTheClaimIsNeverSent() async throws {
        let fixture = try loadFixture()
        let replay = try makeReplay("capture_not_advertised", fixture)
        await replay.run(try sequence("capture_not_advertised", in: fixture))
        report(replay)
        XCTAssertEqual(replay.rig.typedPath.captureReadings, [true], "capture was held, and that alone is not offered")
        XCTAssertFalse(replay.rig.typedPath.wire.joined().contains("microphoneSuspended"))
    }

    func testWithoutTheTrialWiringThereIsNoSend() async throws {
        let fixture = try loadFixture()
        let unsupported = try XCTUnwrap(fixture["unsupported"] as? JSON)
        let frame = try XCTUnwrap(unsupported["frame"] as? JSON)
        let rig = await Rig.live()
        rig.session.setDraft(try XCTUnwrap(frame["text"] as? String))
        let sent = await rig.sendTyped()
        XCTAssertNil(sent, "no ready was ever announced")
        XCTAssertEqual(rig.session.typed.notice, .notReady)
        XCTAssertTrue(rig.typedPath.attempts.isEmpty)
        XCTAssertEqual(rig.session.draft, frame["text"] as? String, "the client keeps its draft")
    }
}
