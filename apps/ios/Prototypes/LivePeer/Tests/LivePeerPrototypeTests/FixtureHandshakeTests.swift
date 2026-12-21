import Foundation
import XCTest
@testable import LivePeerPrototype

// The device end of the broker's shared 14-step handshake fixture (apps/backend/src/voice/live-handshake.fixture.json at
// 595ec3317; Fixtures/live-handshake.fixture.json here is a byte-identical copy, SHA-256 3fcde96c...4563). The
// broker's own test replays the same file against the real broker; this one feeds every `toDevice` frame to the device
// session and compares every frame the device sends with the fixture's `do.frame`, so the two ends are checked against
// one script. The fixture is hand-written (assumptions A1 to A11), not captured: this proves the two ends agree on
// the script, not that a real Foundry session behaves like it.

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

    // MARK: Drift

    func testTheFixtureIsTheScriptThisDeviceWasWrittenAgainst() throws {
        XCTAssertTrue((fixture["contract"] as? String ?? "").hasPrefix("jarvis.live handshake, synthetic, offline, v0"))
        XCTAssertEqual(steps.count, 14)
        for (index, item) in steps.enumerated() {
            XCTAssertTrue((item["name"] as? String ?? "").hasPrefix("\(index + 1) "), "steps are numbered in order")
        }
        let ids = try XCTUnwrap(fixture["ids"] as? [String: String])
        XCTAssertEqual(ids["jarvisSessionId"], "js-1")
        XCTAssertEqual(ids["grantId"], "grant-1")
        // Every frame the broker stamps carries all three identity keys, which is what the device filters on.
        for number in 1...14 {
            for frame in try expectation(number)["toDevice"] as? [[String: Any]] ?? [] {
                XCTAssertEqual(frame["jarvisSessionId"] as? String, "js-1", "step \(number)")
                XCTAssertEqual(frame["grantId"] as? String, "grant-1", "step \(number)")
                XCTAssertNotNil(frame["epoch"] as? Int, "step \(number)")
            }
        }
    }

    // MARK: Replay

    func testTheDeviceFollowsTheWholeFixtureAndSendsTheFramesItNames() async throws {
        let rig = Rig(requestIDs: ["req-1", "req-3"])

        // 1 connect. The result has no grantId (H1): the device learns the grant from the first stamped frame.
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

        // 13 only the host's receipt says the motion stopped.
        try deliver(13, to: rig)
        XCTAssertEqual(rig.events.last, .workEffect(work("d3", "c-act", "control_windows", epoch: 2), effect: "device_stopped", receiptId: "rcpt-1"))

        // 14 the broker forwards nothing for a repeated receipt. Were a broker to forward one, the first report still wins.
        XCTAssertTrue(try frames(14).isEmpty)
        let reported = rig.events.count
        rig.receive("work.effect", #""delegationId":"d3","callId":"c-act","effect":"device_not_stopped","receiptId":"rcpt-2""#, epoch: 2)
        XCTAssertEqual(rig.events.count, reported)

        XCTAssertEqual(rig.broker.sent.count, 2, "the device sent exactly the fixture's two frames, req-1 and req-3")
        XCTAssertEqual(rig.session.phase, .live)
    }

    func testTheSameWalkWorksWhenTheBrokerAlsoPutsTheGrantInTheConnectResult() async throws {
        // The H1 ask, if the broker owner takes it: a `grantId` in `ready`, so a control never has to wait for a frame.
        let rig = Rig(requestIDs: ["req-1"])
        guard case let .ready(withoutGrant) = try ready(1) else { return XCTFail("step 1 is a ready result") }
        rig.broker.replies = [.ready(LiveReady(
            jarvisSessionId: withoutGrant.jarvisSessionId, grantId: "grant-1", epoch: withoutGrant.epoch,
            sdpAnswer: withoutGrant.sdpAnswer, video: withoutGrant.video))]
        await rig.session.start()
        rig.session.cutSpeech()
        try assertSent(rig.broker.sent.last, matchesStep: 5)
    }
}
