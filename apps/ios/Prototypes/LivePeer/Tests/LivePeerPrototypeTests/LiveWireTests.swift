import Foundation
import XCTest
@testable import LivePeerPrototype

/// The JSON below follows the broker's own shapes in apps/backend/src/voice/live-webrtc.ts at 595ec3317, rechecked against
/// the shared fixture at fc93067a5 (`toClient`, `result`, `fromClient`, `connect`). It was read from the source, not
/// captured from a live Foundry session.
final class LiveWireTests: XCTestCase {
    private func json(_ frame: LiveControlFrame) throws -> String {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        return String(decoding: try encoder.encode(frame), as: UTF8.self)
    }

    private func decode<T: Decodable>(_ text: String, as type: T.Type = T.self) throws -> T {
        try JSONDecoder().decode(type, from: Data(text.utf8))
    }

    func testControlsEncodeAsTheClosedAllowlistTheBrokerReads() throws {
        func frame(_ control: LiveControl) -> LiveControlFrame {
            LiveControlFrame(jarvisSessionId: "js-1", grantId: "grant-1", epoch: 2, requestId: "r1", control: control)
        }
        let head = #"{"epoch":2,"grantId":"grant-1","jarvisSessionId":"js-1","requestId":"r1""#
        XCTAssertEqual(try json(frame(.hangup)), head + #","type":"jarvis.live.hangup"}"#)
        XCTAssertEqual(
            try json(LiveControlFrame(jarvisSessionId: "js-1", grantId: "grant-1", epoch: 2, requestId: nil, control: .hangup)),
            #"{"epoch":2,"grantId":"grant-1","jarvisSessionId":"js-1","type":"jarvis.live.hangup"}"#,
            "a hangup without a request id has no `requestId` key, as in the shared fixture")
        XCTAssertEqual(try json(frame(.stop(.speech))), head + #","target":{"kind":"speech"},"type":"jarvis.live.stop"}"#)
        XCTAssertEqual(try json(frame(.stop(.allWork))), head + #","target":{"kind":"all_work"},"type":"jarvis.live.stop"}"#)
        XCTAssertEqual(
            try json(frame(.stop(.work(delegationId: "d_watch")))),
            head + #","target":{"delegationId":"d_watch","kind":"work"},"type":"jarvis.live.stop"}"#)
        XCTAssertEqual(
            try json(frame(.stop(.retainedWork(epoch: 1, callId: "c-ask")))),
            head + #","target":{"callId":"c-ask","epoch":1,"kind":"retained_work"},"type":"jarvis.live.stop"}"#)
        XCTAssertEqual(
            try json(frame(.share(.camera, started: true))),
            head + #","source":"camera","state":"started","type":"jarvis.live.share"}"#)
        XCTAssertEqual(
            try json(frame(.share(.screen, started: false))),
            head + #","source":"screen","state":"stopped","type":"jarvis.live.share"}"#)
    }

    func testEveryServerFrameDecodesAndAnUnknownOneDoesNotBreakTheDevice() throws {
        let head = #""jarvisSessionId":"js-1","grantId":"grant-1","epoch":3"#
        func event(_ fields: String) throws -> LiveServerEvent {
            let frame: LiveServerFrame = try decode("{\(fields),\(head)}")
            XCTAssertEqual(frame.jarvisSessionId, "js-1")
            XCTAssertEqual(frame.grantId, "grant-1")
            XCTAssertEqual(frame.epoch, 3)
            return frame.event
        }
        XCTAssertEqual(try event(#""type":"jarvis.live.state","state":"degraded""#), .state(.degraded))
        XCTAssertEqual(
            try event(#""type":"jarvis.live.work.started","delegationId":"d_quick","callId":"c_quick","tool":"ask_jarvis""#),
            .workStarted(delegationId: "d_quick", callId: "c_quick", tool: "ask_jarvis"))
        XCTAssertEqual(
            try event(#""type":"jarvis.live.work.finished","delegationId":"d_quick","callId":"c_quick","outcome":"share_ended""#),
            .workFinished(delegationId: "d_quick", callId: "c_quick", outcome: "share_ended"))
        XCTAssertEqual(
            try event(#""type":"jarvis.live.work.effect","delegationId":"d3","callId":"c-act","effect":"device_stopped","receiptId":"rcpt-1""#),
            .workEffect(delegationId: "d3", callId: "c-act", effect: "device_stopped", receiptId: "rcpt-1"))
        XCTAssertEqual(try event(#""type":"jarvis.live.share.revoke","source":"screen","reason":"revoked""#), .shareRevoke(.screen, reason: .revoked))
        XCTAssertEqual(
            try event(#""type":"jarvis.live.session.ended","reason":"share_not_released","reconnectable":true"#),
            .sessionEnded(reason: "share_not_released", reconnectable: true, retainedCallIds: []))
        XCTAssertEqual(
            try event(#""type":"jarvis.live.session.ended","reason":"peer_lost","reconnectable":true,"retainedCallIds":["c-ask"]"#),
            .sessionEnded(reason: "peer_lost", reconnectable: true, retainedCallIds: ["c-ask"]))
        XCTAssertEqual(
            try event(#""type":"jarvis.live.session.resumed","retained":[{"epoch":1,"callId":"c-ask","delegationId":"d1","tool":"ask_jarvis","state":"running"}]"#),
            .sessionResumed(retained: [LiveRetainedCall(epoch: 1, callId: "c-ask", delegationId: "d1", tool: "ask_jarvis", state: "running")]))
        XCTAssertEqual(
            try event(#""type":"jarvis.live.control.result","for":"jarvis.live.stop","requestId":"r4","result":{"status":"applied","stoppedCallIds":["c_quick"]}"#),
            .controlResult(for: "jarvis.live.stop", requestId: "r4", result: .applied(stoppedCallIds: ["c_quick"])))
        XCTAssertEqual(
            try event(#""type":"jarvis.live.control.result","for":"jarvis.live.stop","result":{"status":"rejected","reason":"unknown_work"}"#),
            .controlResult(for: "jarvis.live.stop", requestId: nil, result: .rejected("unknown_work")))
        XCTAssertEqual(try event(#""type":"jarvis.live.something_new""#), .unrecognised(type: "jarvis.live.something_new"))
    }

    func testAStopReceiptDecodesAndAnUnknownReceiptShapeDoesNotHideTheResult() throws {
        let receipt = #"{"scope":"work","workTouched":true,"calls":[{"epoch":2,"callId":"c-act","delegationId":"d3","tool":"control_windows","effect":"unconfirmed"}]}"#
        XCTAssertEqual(
            try decode(#"{"status":"applied","stoppedCallIds":["c-act"],"receipt":\#(receipt)}"#, as: LiveControlResult.self),
            .applied(
                stoppedCallIds: ["c-act"],
                receipt: LiveStopReceipt(
                    scope: .work, workTouched: true,
                    calls: [.init(epoch: 2, callId: "c-act", delegationId: "d3", tool: "control_windows", effect: "unconfirmed")])))
        XCTAssertEqual(
            try decode(#"{"status":"applied","stoppedCallIds":["c-act"],"receipt":{"scope":7}}"#, as: LiveControlResult.self),
            .applied(stoppedCallIds: ["c-act"], receipt: nil))
    }

    func testAHostLookupHasNoDelegationIdAndNothingElseMayLackOne() throws {
        let head = #""jarvisSessionId":"js-1","grantId":"grant-1","epoch":3"#
        func event(_ fields: String) throws -> LiveServerEvent { try decode("{\(fields),\(head)}", as: LiveServerFrame.self).event }

        XCTAssertEqual(
            try event(#""type":"jarvis.live.work.started","callId":"typed_m-7","tool":"ask_jarvis""#),
            .workStarted(delegationId: nil, callId: "typed_m-7", tool: "ask_jarvis"))
        XCTAssertEqual(
            try event(#""type":"jarvis.live.work.finished","callId":"typed_m-7","outcome":"failed""#),
            .workFinished(delegationId: nil, callId: "typed_m-7", outcome: .failed))
        XCTAssertEqual(
            try event(#""type":"jarvis.live.work.started","delegationId":"d1","callId":"typed_m-7","tool":"ask_jarvis""#),
            .workStarted(delegationId: "d1", callId: "typed_m-7", tool: "ask_jarvis"),
            "a delegation id on a typed_ call id still makes it provider work: the id never decides")

        let malformed = [
            #""type":"jarvis.live.work.started","callId":"c-ask","tool":"ask_jarvis""#,
            #""type":"jarvis.live.work.started","callId":"typed_","tool":"ask_jarvis""#,
            #""type":"jarvis.live.work.started","delegationId":null,"callId":"typed_m-7","tool":"ask_jarvis""#,
            #""type":"jarvis.live.work.started","delegationId":7,"callId":"typed_m-7","tool":"ask_jarvis""#,
            #""type":"jarvis.live.work.finished","delegationId":"","callId":"typed_m-7","outcome":"answered""#,
            #""type":"jarvis.live.work.effect","callId":"typed_m-7","effect":"unconfirmed""#,
        ]
        for fields in malformed {
            XCTAssertThrowsError(try event(fields), fields)
        }
    }

    func testAProviderCallAndALookupSharingAnEpochAndCallIdStayTwoCallsEverywhere() throws {
        let provider = #"{"epoch":2,"callId":"typed_m-7","delegationId":"d3","tool":"control_windows""#
        let lookup = #"{"epoch":2,"callId":"typed_m-7","tool":"ask_jarvis""#
        let head = #""jarvisSessionId":"js-1","grantId":"grant-1","epoch":3,"type":"jarvis.live.session.resumed""#

        let resumed = try decode(#"{\#(head),"retained":[\#(provider),"state":"running"},\#(lookup),"state":"running"},{"epoch":2,"callId":"c-x","tool":"t","state":"running"}]}"#, as: LiveServerFrame.self)
        guard case let .sessionResumed(retained) = resumed.event else { return XCTFail("not a resume") }
        XCTAssertEqual(retained.map(\.delegationId), ["d3", nil], "both are kept; the unreadable third entry is left out")

        let twice = try decode(#"{\#(head),"retained":[\#(lookup),"state":"running"},\#(lookup),"state":"running"}]}"#, as: LiveServerFrame.self)
        guard case let .sessionResumed(none) = twice.event else { return XCTFail("not a resume") }
        XCTAssertTrue(none.isEmpty, "a call named twice is unconfirmed, never guessed")

        // The broker dedupes `stoppedCallIds` by call id and keeps both calls in the receipt.
        let result = try decode(
            #"{"status":"applied","stoppedCallIds":["typed_m-7"],"receipt":{"scope":"all_work","workTouched":true,"calls":[\#(provider),"effect":"unconfirmed"},\#(lookup),"effect":"never_started"}]}}"#,
            as: LiveControlResult.self)
        guard case let .applied(ids, receipt?) = result else { return XCTFail("no receipt") }
        XCTAssertEqual(ids, ["typed_m-7"])
        XCTAssertEqual(receipt.calls.map(\.delegationId), ["d3", nil])
        XCTAssertEqual(receipt.line(for: LiveWork(delegationId: "d3", callId: "typed_m-7", tool: "control_windows", epoch: 2))?.effect, .unconfirmed)
        XCTAssertEqual(receipt.line(for: LiveWork(delegationId: nil, callId: "typed_m-7", tool: "ask_jarvis", epoch: 2))?.effect, .neverStarted)

        let doubled = try decode(
            #"{"status":"applied","stoppedCallIds":["typed_m-7"],"receipt":{"scope":"all_work","workTouched":true,"calls":[\#(lookup),"effect":"never_started"},\#(lookup),"effect":"unconfirmed"}]}}"#,
            as: LiveControlResult.self)
        XCTAssertEqual(doubled, .applied(stoppedCallIds: ["typed_m-7"], receipt: nil), "two lines for one call: the receipt is not read, the stop is still told")
    }

    func testAFrameWithoutIdentityIsNeverTrusted() {
        XCTAssertThrowsError(try decode(#"{"type":"jarvis.live.state","state":"live","grantId":"grant-1","epoch":1}"#, as: LiveServerFrame.self))
        XCTAssertThrowsError(try decode(#"{"type":"jarvis.live.state","state":"live","grantId":"grant-1","jarvisSessionId":"js-1"}"#, as: LiveServerFrame.self))
        XCTAssertThrowsError(try decode(#"{"type":"jarvis.live.state","state":"live","jarvisSessionId":"js-1","epoch":1}"#, as: LiveServerFrame.self))
    }

    func testConnectOutcomesDecode() throws {
        XCTAssertEqual(
            try decode(#"{"status":"ready","jarvisSessionId":"js-1","epoch":1,"sdpAnswer":"v=0","video":false}"#, as: LiveConnectOutcome.self),
            .ready(LiveReady(jarvisSessionId: "js-1", grantId: nil, epoch: 1, sdpAnswer: "v=0", video: false)))
        XCTAssertEqual(
            try decode(#"{"status":"ready","jarvisSessionId":"js-1","grantId":"grant-1","epoch":1,"sdpAnswer":"v=0","video":false}"#, as: LiveConnectOutcome.self),
            .ready(LiveReady(jarvisSessionId: "js-1", grantId: "grant-1", epoch: 1, sdpAnswer: "v=0", video: false)))
        XCTAssertEqual(try decode(#"{"status":"denied","reason":"video_not_permitted"}"#, as: LiveConnectOutcome.self), .denied(.videoNotPermitted))
        XCTAssertEqual(try decode(#"{"status":"fallback","reason":"live_unavailable"}"#, as: LiveConnectOutcome.self), .fallback("live_unavailable"))
    }

    func testOfferShapeFollowsTheBrokersRules() {
        let head = "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n"
        let audio = "m=audio 9 UDP/TLS/RTP/SAVPF 111\r\n"
        let video = "m=video 9 UDP/TLS/RTP/SAVPF 96\r\n"
        let data = "m=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n"
        XCTAssertNil(LiveOfferShape.check(head + audio))
        XCTAssertNil(LiveOfferShape.check(head + audio + video + data))
        XCTAssertNil(LiveOfferShape.check(head + audio + "m=video 0 UDP/TLS/RTP/SAVPF 96\r\n"))
        XCTAssertEqual(LiveOfferShape.check(head + audio + audio), .invalidOffer)
        XCTAssertEqual(LiveOfferShape.check(head + video), .invalidOffer)
        XCTAssertEqual(LiveOfferShape.check(head + "m=audio 0 UDP/TLS/RTP/SAVPF 111\r\n"), .invalidOffer)
        XCTAssertEqual(LiveOfferShape.check(head + audio + data + data), .invalidOffer)
        XCTAssertEqual(LiveOfferShape.check(head + audio + "m=text 9 RTP/AVP 100\r\n"), .invalidOffer)
        XCTAssertEqual(LiveOfferShape.check("o=- 1 1\r\n" + audio), .invalidOffer)
        XCTAssertEqual(LiveOfferShape.check(head + audio + String(repeating: "a", count: LiveOfferShape.maxCharacters)), .invalidOffer)
    }
}
