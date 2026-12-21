import Foundation
import JarvisCore
import XCTest
@testable import LivePeerPrototype

// Replays the broker's shared, offline typed-handoff fixture against the Swift typed side: the real `VoiceTypedInput`
// inside `LivePeerSession`, behind the real JarvisCore encoder. The fixture's host is the oracle: the frames it says
// it would send are delivered here stamped with the epoch it lists, and what this client does (frames written, what
// the draft holds, whether it is sending or in doubt) is compared with what the fixture's reference client does.
// The fixture is read where it lives and never copied into this package: set LIVE_TYPED_FIXTURE to a file, or have
// the checkout hold apps/backend/src/voice/live-typed-handoff.fixture.json. Without it every test here skips.
// Everything is SIMULATED: no relay, no socket, no Live model. Differences the Swift side cannot match are listed in
// `divergences` and printed; they are known, never silently passed.

private let readyType = "jarvis.voice.input_text.ready"

@MainActor
private final class Replay {
    typealias JSON = [String: Any]

    let label: String
    let rig = Rig()
    private var epoch: Int?
    private var bindings: [Int: LiveBinding] = [:]
    private var ids: [String: String] = [:]
    private var lastResult: String?
    private var historySkipped = false
    private(set) var divergences: [String] = []
    private(set) var stepsRun = 0

    init(_ label: String) { self.label = label }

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
        let wireBefore = rig.typedPath.wire.count
        let savedBefore = rig.typedSavedEvents.count
        var delivered = Set<Int>()
        var settledByHistory = false
        lastResult = nil

        for op in Self.ops(step["do"]) {
            if let host = op["host"] as? String {
                switch host {
                case "ready":
                    let target = op["epoch"] as? Int ?? 0
                    await hostReady(target)
                    if let index = frames.firstIndex(where: { $0["type"] as? String == readyType }), !delivered.contains(index) {
                        delivered.insert(index)
                        deliver(frames[index], epoch: target)
                    }
                case "epoch_ended":
                    rig.session.transportLost()
                    epoch = nil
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
                case "confirm_not_saved":
                    // Swift has no History to ask; the deliberate second press is the same decision, so this is the first press.
                    let pressed = await rig.sendTyped()
                    XCTAssertNil(pressed, "\(label) \(name): the first press of words that may be saved only warns")
                    XCTAssertEqual(rig.session.typed.notice, .mayBeSent, "\(label) \(name)")
                case "receive":
                    for frame in op["frames"] as? [JSON] ?? [] { receive(frame) }
                case "reconcile":
                    historySkipped = true
                    settledByHistory = expect["result"] as? String == "saved"
                    note("\(name): no History reconcile on the iPhone side (warn, then a deliberate second press)")
                default:
                    XCTFail("\(label) \(name): unknown client op \(client)")
                }
            } else if let world = op["world"] as? String {
                switch world {
                case "link":
                    if op["state"] as? String == "down", callIsLive { rig.voicePathDrops() }
                case "lose_next_frame":
                    rig.typedPath.behaviour = .lostBeforeTheRelay
                case "reconnect", "persist", "busy", "answer", "ack":
                    break // the link coming back is a fresh `ready`; the rest happens inside the host
                default:
                    XCTFail("\(label) \(name): unknown world op \(world)")
                }
            }
        }

        for (index, frame) in frames.enumerated() where !delivered.contains(index) {
            deliver(frame, epoch: index < epochs.count ? epochs[index] as? Int : nil)
        }
        compare(name: name, expect: expect, wireBefore: wireBefore, savedBefore: savedBefore, settledByHistory: settledByHistory)
    }

    private static func ops(_ value: Any?) -> [JSON] {
        if let list = value as? [JSON] { return list }
        if let one = value as? JSON { return [one] }
        return []
    }

    /// A new epoch is a new call. The same epoch announcing again is the Voice socket coming back under the same call.
    private func hostReady(_ target: Int) async {
        if callIsLive, epoch == target { return }
        if callIsLive { rig.session.transportLost() }
        rig.broker.replies = [Rig.ready(epoch: target)]
        await rig.session.start()
        guard callIsLive else { return XCTFail("\(label): the call for epoch \(target) did not go live") }
        epoch = target
        bindings[target] = rig.binding
    }

    private func send(_ op: JSON) async {
        if let capture = op["capture"] as? JSON {
            rig.session.setMuted(capture["muted"] as? Bool ?? false)
            rig.session.setAudioInterrupted(capture["suspended"] as? Bool ?? false)
        }
        let minted = await rig.sendTyped()
        rig.typedPath.behaviour = .delivers
        if let minted {
            lastResult = "sent"
            if let id = op["id"] as? String { ids[id] = minted }
        } else {
            lastResult = rig.session.typed.notice == .mayBeSent ? "uncertain" : "refused"
        }
    }

    // MARK: Frames in

    private func deliver(_ frame: JSON, epoch stamped: Int?) {
        let binding = stamped.flatMap { bindings[$0] } ?? rig.session.binding ?? LiveBinding(sessionId: "js-1", epoch: stamped ?? 0, call: 0)
        if frame["type"] as? String == readyType, callIsLive, binding == rig.session.binding {
            rig.typedPath.advertisesMicrophoneSuspended = frame["acceptsMicrophoneSuspended"] as? Bool == true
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

    private func compare(name: String, expect: JSON, wireBefore: Int, savedBefore: Int, settledByHistory: Bool) {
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

        guard let draft = expect["draft"] as? JSON else { return }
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

    private func note(_ text: String) {
        if !divergences.contains(text) { divergences.append(text) }
    }
}

@MainActor
final class TypedFixtureReplayTests: XCTestCase {
    private typealias JSON = [String: Any]

    private func loadFixture() throws -> JSON {
        var url = URL(fileURLWithPath: #filePath)
        if let path = ProcessInfo.processInfo.environment["LIVE_TYPED_FIXTURE"], !path.isEmpty {
            url = URL(fileURLWithPath: path)
        } else {
            for _ in 0..<6 { url.deleteLastPathComponent() } // up to the apps directory
            url.appendPathComponent("backend/src/voice/live-typed-handoff.fixture.json")
        }
        guard var data = try? Data(contentsOf: url) else {
            throw XCTSkip("The shared typed-handoff fixture is not in this checkout (set LIVE_TYPED_FIXTURE).")
        }
        if data.starts(with: [0xEF, 0xBB, 0xBF]) { data.removeFirst(3) }
        return try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? JSON)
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
        let replay = Replay("steps")
        await replay.run(try XCTUnwrap(fixture["steps"] as? [JSON]))
        report(replay)
        XCTAssertGreaterThan(replay.stepsRun, 20)
    }

    func testAReceiptForACallThatIsGoneIsStaleAndTheNewCallDoesNotInheritIt() async throws {
        let fixture = try loadFixture()
        let replay = Replay("binding")
        await replay.run(try sequence("binding", in: fixture))
        report(replay)
        XCTAssertEqual(replay.rig.session.draft, "No red-eyes.", "the old call's receipt moved nothing")
        XCTAssertTrue(replay.rig.typedSavedEvents.isEmpty)
        XCTAssertNotNil(replay.rig.session.typed.uncertaintyNotice, "still in doubt: only History would settle it, and the receipt must not")
    }

    func testTheMicrophoneClaimFollowsTheAdvertisedCapabilityAndNeverTheMute() async throws {
        let fixture = try loadFixture()
        #if JARVISCORE_MICROPHONE_CLAIM
        let replay = Replay("capture")
        await replay.run(try sequence("capture", in: fixture))
        report(replay)
        XCTAssertTrue(replay.rig.typedPath.wire.contains { $0.contains("\"microphoneSuspended\":true") })
        #else
        throw XCTSkip("This JarvisCore has no microphoneSuspended claim (it arrives with 00ff77641).")
        #endif
    }

    func testWithoutTheAdvertisedCapabilityTheClaimIsNeverSent() async throws {
        let fixture = try loadFixture()
        let replay = Replay("capture_not_advertised")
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
