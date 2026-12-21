import Foundation
import XCTest
@testable import LivePeerPrototype

// The device end of the broker's shared 25-step handshake fixture (apps/backend/src/voice/live-handshake.fixture.json at
// fc93067a5; Fixtures/live-handshake.fixture.json here is a byte-identical copy, SHA-256 be00d743...d696). The broker's
// own test replays the same file against the real broker; this one feeds every `toDevice` frame to the device session
// and compares every frame the device sends with the fixture's `do.frame`, so the two ends are checked against one
// script. The fixture is hand-written (assumptions A1 to A13, provider assumptions P1 to P8), not captured: this proves
// the two ends agree on the script, not that a real Foundry session behaves like it.

@MainActor
final class FixtureHandshakeTests: XCTestCase {
    private var steps: [[String: Any]] = []
    private var fixture: [String: Any] = [:]

    override func setUp() async throws {
        let url = try XCTUnwrap(Bundle.module.url(forResource: "live-handshake.fixture", withExtension: "json", subdirectory: "Fixtures"))
        fixture = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any])
        steps = try XCTUnwrap(fixture["steps"] as? [[String: Any]])
    }

    private func step(_ number: Int) throws -> [String: Any] {
        let found = try XCTUnwrap(steps.first { ($0["name"] as? String)?.hasPrefix("\(number) ") == true }, "step \(number)")
        return found
    }

    private func expectation(_ number: Int) throws -> [String: Any] {
        try XCTUnwrap(try step(number)["expect"] as? [String: Any])
    }

    private func frames(_ number: Int) throws -> [LiveServerFrame] {
        try (expectation(number)["toDevice"] as? [[String: Any]] ?? []).map {
            try JSONDecoder().decode(LiveServerFrame.self, from: JSONSerialization.data(withJSONObject: $0))
        }
    }

    private func ready(_ number: Int) throws -> LiveConnectOutcome {
        var result = try XCTUnwrap(try expectation(number)["result"] as? [String: Any])
        // The fixture leaves the broker's opaque answer out; the device needs one to apply.
        result["sdpAnswer"] = "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n"
        return try JSONDecoder().decode(LiveConnectOutcome.self, from: JSONSerialization.data(withJSONObject: result))
    }

    /// The frame the device sent, compared key for key with the fixture's `do.frame`.
    private func assertSent(_ frame: LiveControlFrame?, matchesStep number: Int, file: StaticString = #filePath, line: UInt = #line) throws {
        let action = try XCTUnwrap(try step(number)["do"] as? [String: Any])
        let expected = try XCTUnwrap(action["frame"] as? [String: Any])
        let sent = try XCTUnwrap(frame, file: file, line: line)
        let actual = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(sent)) as? [String: Any])
        XCTAssertEqual(NSDictionary(dictionary: actual), NSDictionary(dictionary: expected), "step \(number)", file: file, line: line)
    }

    private func deliver(_ number: Int, to rig: Rig) throws {
        try frames(number).forEach(rig.session.receive)
    }

    private func work(_ delegationId: String, _ callId: String, _ tool: String, epoch: Int) -> LiveWork {
        LiveWork(delegationId: delegationId, callId: callId, tool: tool, epoch: epoch)
    }

    private func endCount(_ rig: Rig) -> Int {
        rig.events.filter { if case .ended = $0 { true } else { false } }.count
    }

    private func hostInputs(_ name: String) throws -> [String: Any] {
        let host = try XCTUnwrap(fixture["hostInputs"] as? [String: Any])
        return try XCTUnwrap(host[name] as? [String: Any], name)
    }

    // MARK: Drift

    func testTheFixtureIsTheScriptThisDeviceWasWrittenAgainst() async throws {
        XCTAssertTrue((fixture["contract"] as? String ?? "").hasPrefix("jarvis.live handshake, synthetic, offline, v0"))
        XCTAssertEqual(steps.count, 25)
        for (index, item) in steps.enumerated() {
            XCTAssertTrue((item["name"] as? String ?? "").hasPrefix("\(index + 1) "), "steps are numbered in order")
        }
        let ids = try XCTUnwrap(fixture["ids"] as? [String: String])
        XCTAssertEqual(ids["jarvisSessionId"], "js-1")
        XCTAssertEqual(ids["grantId"], "grant-1")
        for number in 1...25 {
            // Every frame the broker stamps carries all three identity keys, which is what the device filters on. No frame
            // says typed words reached Live or were heard: the contract has none, and none is invented.
            for frame in try expectation(number)["toDevice"] as? [[String: Any]] ?? [] {
                XCTAssertEqual(frame["jarvisSessionId"] as? String, "js-1", "step \(number)")
                XCTAssertEqual(frame["grantId"] as? String, "grant-1", "step \(number)")
                XCTAssertNotNil(frame["epoch"] as? Int, "step \(number)")
                let type = frame["type"] as? String ?? ""
                XCTAssertTrue(type.hasPrefix("jarvis.live."), "step \(number)")
                for word in ["typed", "handoff", "heard", "spoke", "played"] { XCTAssertFalse(type.contains(word), "step \(number)") }
            }
            // A connect result names the session, grant and epoch, so a control needs no frame first.
            if (try step(number)["do"] as? [String: Any])?["device"] as? String == "connect" {
                let result = try XCTUnwrap(try expectation(number)["result"] as? [String: Any])
                XCTAssertEqual(result["status"] as? String, "ready", "step \(number)")
                XCTAssertEqual(result["jarvisSessionId"] as? String, "js-1", "step \(number)")
                XCTAssertEqual(result["grantId"] as? String, "grant-1", "step \(number)")
                XCTAssertNotNil(result["epoch"] as? Int, "step \(number)")
            }
        }
    }

    func testTheHostInputsTheFixtureSettlesAreWhatThePeerIsBuiltWith() async throws {
        let channel = try hostInputs("dataChannel")
        XCTAssertEqual(channel["label"] as? String, LiveHostInputs.eventChannelLabel)
        XCTAssertEqual(channel["count"] as? Int, 1)
        XCTAssertEqual(channel["needed"] as? Bool, true)
        XCTAssertEqual(channel["enforcedByBroker"] as? Bool, false, "a wrong label is not caught by the broker")

        let ice = try hostInputs("iceConfiguration")
        XCTAssertTrue((ice["source"] as? String ?? "").hasPrefix("None from the server"))
        XCTAssertTrue((ice["gathering"] as? String ?? "").hasPrefix("Non-trickle"))

        let media = try hostInputs("mediaDirections")
        XCTAssertTrue((media["audio"] as? String ?? "").hasPrefix("sendrecv"))
        XCTAssertTrue((media["video"] as? String ?? "").hasPrefix("sendonly"))

        let controls = try hostInputs("controls")
        XCTAssertEqual(controls["neverOn"] as? [String], ["the oai-events data channel", "the Foundry sideband"])
        XCTAssertEqual(controls["deviceNeverSends"] as? [String], ["response.*", "session.*"])
    }

    /// The adapter compiled for the Simulator and has not run, so its offer is checked against the fixture as text: a wrong
    /// direction or an ICE server list would not be caught by the broker (provider assumptions P2 and P3).
    func testTheNativeAdapterSourceOffersWhatTheFixtureSettlesAndSendsNothingOnTheEventChannel() async throws {
        let package = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        let source = package.appendingPathComponent("NativeAdapter/Sources/LivePeerNativeAdapter/LiveNativeMedia.swift")
        XCTAssertTrue(FileManager.default.fileExists(atPath: source.path), "the adapter source is not where this check expects it: \(source.path)")
        let text = try String(contentsOf: source, encoding: .utf8)
        XCTAssertTrue(text.contains("audioInit.direction = .sendRecv"))
        XCTAssertTrue(text.contains("videoInit.direction = .sendOnly"))
        XCTAssertTrue(text.contains("continualGatheringPolicy = .gatherOnce"))
        XCTAssertTrue(text.contains("iceServers: [LiveIceServer] = []"), "no server-issued ICE by default")
        XCTAssertFalse(text.contains("sendData"), "the device sends nothing on the event channel")
    }

    // MARK: Replay

    func testTheDeviceFollowsTheWholeFixtureAndSendsTheFramesItNames() async throws {
        // req-2 is the fixture's own refusal case (step 7) and is never sent by this device; req-4 and req-5 follow.
        let rig = Rig(requestIDs: ["req-1", "req-3", "req-4", "req-5"])

        // 1 connect. The result already carries the grant: nothing waits for a frame.
        rig.broker.replies = [try ready(1)]
        await rig.session.start()
        XCTAssertEqual(rig.session.phase, .live)
        XCTAssertEqual(rig.session.binding?.sessionId, "js-1")
        XCTAssertEqual(rig.session.binding?.epoch, 1)
        XCTAssertTrue(rig.broker.sent.isEmpty)

        // 2 and 3 a lookup, then a control beside it. 4 the control finishes while the lookup is busy.
        try deliver(2, to: rig)
        try deliver(3, to: rig)
        try deliver(4, to: rig)
        XCTAssertEqual(rig.session.work["d1"], work("d1", "c-ask", "ask_jarvis", epoch: 1))
        XCTAssertNil(rig.session.work["d2"])
        XCTAssertTrue(rig.events.contains(.workFinished(work("d2", "c-ctl", "control_windows", epoch: 1), outcome: "answered")))

        // 5 Dan cuts the voice: playback goes quiet, the lookup is untouched and the broker says no work was touched.
        rig.session.cutSpeech()
        try assertSent(rig.broker.sent.last, matchesStep: 5)
        XCTAssertFalse(rig.media.isPlaybackEnabled)
        try deliver(5, to: rig)
        XCTAssertEqual(
            rig.events.last,
            .stopResult(.speech, .applied(stoppedCallIds: [], receipt: LiveStopReceipt(scope: .playback, workTouched: false, calls: []))))
        XCTAssertEqual(Array(rig.session.work.keys), ["d1"])

        // 6 the recorded answer to the same request comes again: the device has already settled it.
        let settled = rig.events.count
        try deliver(6, to: rig)
        XCTAssertEqual(rig.events.count, settled)

        // 7 a refusal for a request this device never made stops nothing and ends nothing.
        try deliver(7, to: rig)
        XCTAssertEqual(rig.events.count, settled)
        XCTAssertEqual(rig.session.phase, .live)
        XCTAssertEqual(Array(rig.session.work.keys), ["d1"])

        // 8 the media link is lost: the lookup is kept, not finished and not stopped.
        try deliver(8, to: rig)
        XCTAssertEqual(rig.session.phase, .ended)
        XCTAssertTrue(rig.events.contains(.workDetached(work("d1", "c-ask", "ask_jarvis", epoch: 1))))
        XCTAssertFalse(rig.events.contains(.workFinished(work("d1", "c-ask", "ask_jarvis", epoch: 1), outcome: .sessionEnded)))
        XCTAssertEqual(rig.session.retainedWork, [work("d1", "c-ask", "ask_jarvis", epoch: 1)])

        // 9 reconnect. The broker sends `session.resumed` before the connect result returns, so it arrives while connecting.
        rig.broker.holdsReplies = true
        let reconnect = Task { await rig.session.start() }
        await rig.settle { rig.broker.waitingCount == 1 }
        try deliver(9, to: rig)
        XCTAssertEqual(rig.session.phase, .connecting)
        rig.broker.reply(try ready(9))
        await reconnect.value
        XCTAssertEqual(rig.session.phase, .live)
        XCTAssertEqual(rig.session.binding?.epoch, 2)
        XCTAssertEqual(rig.session.retainedWork, [work("d1", "c-ask", "ask_jarvis", epoch: 1)])

        // 10 the kept lookup finishes under its OLD epoch; a naive epoch filter would drop it.
        try deliver(10, to: rig)
        XCTAssertTrue(rig.events.contains(.workFinished(work("d1", "c-ask", "ask_jarvis", epoch: 1), outcome: "detached_done")))
        XCTAssertTrue(rig.session.retainedWork.isEmpty)
        XCTAssertEqual(rig.events.filter { $0 == .workStarted(work("d1", "c-ask", "ask_jarvis", epoch: 1)) }.count, 1, "no replay")

        // 11 a device action starts in the new session. 12 Dan stops it by name: acknowledged, not yet confirmed.
        try deliver(11, to: rig)
        XCTAssertEqual(rig.session.work["d3"], work("d3", "c-act", "control_windows", epoch: 2))
        rig.session.stopWork(delegationId: "d3")
        try assertSent(rig.broker.sent.last, matchesStep: 12)
        try deliver(12, to: rig)
        XCTAssertNil(rig.session.work["d3"])
        guard case let .stopResult(_, .applied(_, receipt?))? = rig.events.last else { return XCTFail("step 12 result") }
        XCTAssertEqual(receipt.scope, .work)
        XCTAssertEqual(receipt.calls.map(\.effect), ["unconfirmed"])
        XCTAssertFalse(rig.events.contains { if case .workEffect = $0 { true } else { false } }, "an acknowledged stop is not a stopped motion")
        XCTAssertNil(rig.session.deviceStopReceipt(of: work("d3", "c-act", "control_windows", epoch: 2)))

        // 13 only the host's receipt says the motion stopped.
        try deliver(13, to: rig)
        XCTAssertEqual(rig.events.last, .workEffect(work("d3", "c-act", "control_windows", epoch: 2), effect: "device_stopped", receiptId: "rcpt-1"))
        XCTAssertEqual(rig.session.deviceStopReceipt(of: work("d3", "c-act", "control_windows", epoch: 2)), "rcpt-1", "the start had settled at step 12")

        // 14 the broker forwards nothing for a repeated receipt. Were a broker to forward one, the first report still wins.
        XCTAssertTrue(try frames(14).isEmpty)
        let reported = rig.events.count
        rig.receive("work.effect", #""delegationId":"d3","callId":"c-act","effect":"device_not_stopped","receiptId":"rcpt-2""#, epoch: 2)
        XCTAssertEqual(rig.events.count, reported)
        XCTAssertEqual(rig.session.deviceStopReceipt(of: work("d3", "c-act", "control_windows", epoch: 2)), "rcpt-1")

        // 15 a new lookup starts in session 2.
        try deliver(15, to: rig)
        XCTAssertEqual(rig.session.work["d4"], work("d4", "c-ask2", "ask_jarvis", epoch: 2))

        // 17 (sent before 16) Dan stops all work as the link drops. The frame is stamped with the epoch the device holds, 2,
        // which is the fixture's stale frame, and the media then fails before any answer.
        rig.session.stopAllWork()
        try assertSent(rig.broker.sent.last, matchesStep: 17)
        rig.session.transportLost()
        XCTAssertEqual(rig.session.retainedWork, [work("d4", "c-ask2", "ask_jarvis", epoch: 2)])

        // 16 reconnect while session 2 is still live at the broker: epoch 3 replaces it. The old session's `ended` (replaced,
        // epoch 2) arrives with the new session's `resumed`, while connecting, and must not end the new call.
        let endsBefore = endCount(rig)
        rig.broker.holdsReplies = true
        let replace = Task { await rig.session.start() }
        await rig.settle { rig.broker.waitingCount == 1 }
        try deliver(16, to: rig)
        XCTAssertEqual(rig.session.phase, .connecting)
        rig.broker.reply(try ready(16))
        await replace.value
        XCTAssertEqual(rig.session.phase, .live)
        XCTAssertEqual(rig.session.binding?.epoch, 3)
        XCTAssertEqual(endCount(rig), endsBefore, "the replaced session's end is not this call's end")
        XCTAssertEqual(rig.session.retainedWork, [work("d4", "c-ask2", "ask_jarvis", epoch: 2)], "kept work keeps its own epoch")

        // 17 the late refusal of that stop arrives stamped with the current epoch. The request was made by the call before
        // the loss, so it settles nothing and the new call goes on.
        let refused = rig.events.count
        try deliver(17, to: rig)
        XCTAssertEqual(rig.events.count, refused)
        XCTAssertEqual(rig.session.phase, .live)
        XCTAssertEqual(rig.session.retainedWork, [work("d4", "c-ask2", "ask_jarvis", epoch: 2)], "a refused stop stopped nothing")

        // 18 a refusal for a hangup naming another session carries no request id: nothing changes.
        try deliver(18, to: rig)
        XCTAssertEqual(rig.events.count, refused)
        XCTAssertEqual(rig.session.phase, .live)

        // 19 Dan stops the kept lookup. The frame is stamped with the live epoch 3 and names the lookup by its original epoch
        // 2 and call id; its finish and receipt come back under that original identity.
        rig.session.stopRetainedWork(work("d4", "c-ask2", "ask_jarvis", epoch: 2))
        try assertSent(rig.broker.sent.last, matchesStep: 19)
        try deliver(19, to: rig)
        XCTAssertTrue(rig.events.contains(.workFinished(work("d4", "c-ask2", "ask_jarvis", epoch: 2), outcome: "stopped")))
        XCTAssertTrue(rig.session.retainedWork.isEmpty)
        guard case let .stopResult(target, .applied(stopped, receipt?))? = rig.events.last else { return XCTFail("step 19 result") }
        XCTAssertEqual(target, .retainedWork(epoch: 2, callId: "c-ask2"))
        XCTAssertEqual(stopped, ["c-ask2"])
        XCTAssertEqual(receipt.calls.map(\.epoch), [2])
        XCTAssertEqual(receipt.calls.map(\.effect), ["unconfirmed"])
        XCTAssertFalse(
            rig.events.contains { if case let .workEffect(stoppedWork, _, _) = $0 { stoppedWork.callId == "c-ask2" } else { false } },
            "an unconfirmed stop is not a stopped motion")
        XCTAssertNil(rig.session.deviceStopReceipt(of: work("d4", "c-ask2", "ask_jarvis", epoch: 2)))

        // 20 Dan hangs up session 3. The hangup has no request id, and what the broker says afterwards is not heard.
        rig.session.hangUp()
        try assertSent(rig.broker.sent.last, matchesStep: 20)
        XCTAssertEqual(rig.events.last, .ended(LiveEnd(reason: .hangup, reconnectable: false), handoff: nil))
        let hungUp = rig.events.count
        try deliver(20, to: rig)
        XCTAssertEqual(rig.events.count, hungUp)

        // 21 a fresh connect opens with no frame at all. 22 the device hangs up at once, from the connect result alone.
        rig.broker.holdsReplies = false
        rig.broker.replies = [try ready(21)]
        await rig.session.start()
        XCTAssertEqual(rig.session.phase, .live)
        XCTAssertEqual(rig.session.binding?.epoch, 4)
        XCTAssertTrue(try frames(21).isEmpty)
        let sentBefore = rig.broker.sent.count
        rig.session.hangUp()
        XCTAssertEqual(rig.broker.sent.count, sentBefore + 1)
        try assertSent(rig.broker.sent.last, matchesStep: 22)
        XCTAssertEqual(rig.session.phase, .ended)
        try deliver(22, to: rig)
        XCTAssertEqual(rig.session.phase, .ended)

        // 23 another connect with no frame. 24 a refusal of a wrong grant, before any stamped frame, changes nothing, and a
        // frame under that grant is not this call's.
        rig.broker.replies = [try ready(23)]
        await rig.session.start()
        XCTAssertEqual(rig.session.binding?.epoch, 5)
        let early = rig.events.count
        try deliver(24, to: rig)
        rig.receive("work.started", #""delegationId":"d_x","callId":"c_x","tool":"ask_jarvis""#, epoch: 5, grant: "grant-0")
        XCTAssertEqual(rig.events.count, early)
        XCTAssertEqual(rig.session.phase, .live)
        XCTAssertTrue(rig.session.work.isEmpty)

        // 25 the hangup under the grant from the connect result ends the call.
        rig.session.hangUp()
        try assertSent(rig.broker.sent.last, matchesStep: 25)
        XCTAssertEqual(rig.session.phase, .ended)

        // Every frame the device sent is one the fixture names. The fixture's other device frames (6, 7, 18, 24) are the
        // broker's refusal cases: a repeat, an old grant, another session and a wrong grant are never made by this device.
        XCTAssertEqual(rig.broker.sent.map(\.requestId), ["req-1", "req-3", "req-4", "req-5", nil, nil, nil])
    }

    // MARK: Refusals of requests this call made

    func testAnAnswerThatSaysStaleEpochOrStaleGrantToARequestThisCallMadeEndsItResumablyAndKeepsKeptWork() async throws {
        for number in [17, 24] {
            let rig = await Rig.live()
            rig.workStarted("d1", callId: "c1")
            rig.session.stopAllWork()
            let result = try XCTUnwrap(try expectation(number)["result"] as? [String: Any])
            rig.answerLastControl(String(decoding: try JSONSerialization.data(withJSONObject: result), as: UTF8.self))
            XCTAssertEqual(rig.events.last, .ended(LiveEnd(reason: .desynchronised, reconnectable: true), handoff: nil), "step \(number)")
            XCTAssertEqual(rig.session.retainedWork, [work("d1", "c1", "ask_jarvis", epoch: 1)], "step \(number): the work is not claimed stopped")
        }
    }
}
