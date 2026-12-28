import Foundation
import XCTest
@testable import JarvisCore

final class VoiceScreenBroadcastTests: XCTestCase {
    @MainActor
    func testOnlyANegotiatedMatchingTranscriptCanStartCapture() throws {
        let broadcast = VoiceScreenBroadcast(shareID: "one")
        let old = try XCTUnwrap(VoiceCallSettings(ready: Data(#"{"callSettingsReconnect":true,"voiceSettings":{}}"#.utf8)))
        let current = try XCTUnwrap(VoiceCallSettings(ready: Data(
            #"{"callSettingsReconnect":true,"voiceSettings":{},"screenShareState":true}"#.utf8)))
        XCTAssertFalse(broadcast.matches(transcriptShareID: nil, settings: old))
        XCTAssertFalse(broadcast.matches(transcriptShareID: "one", settings: old))
        XCTAssertFalse(broadcast.matches(transcriptShareID: nil, settings: current))
        XCTAssertFalse(broadcast.matches(transcriptShareID: "two", settings: current))
        XCTAssertTrue(broadcast.matches(transcriptShareID: "one", settings: current))
        broadcast.invalidate()
        XCTAssertFalse(broadcast.matches(transcriptShareID: "one", settings: current))
    }

    @MainActor
    func testReplyCarriesBothIDsOnTheWireIncludingCaptureAndInspectionFailure() async throws {
        let transcript = VoiceServerMessage.decode(
            #"{"type":"jarvis.voice.input_transcript.completed","itemId":"input_a","shareId":"one","transcript":"Which shape?"}"#
        )
        guard case let .transcriptionCompleted(_, itemID, shareID) = transcript else { return XCTFail("Missing transcript") }
        let broadcast = VoiceScreenBroadcast(shareID: try XCTUnwrap(shareID))
        let frame = (jpeg: Data([1]), shareID: "one")
        let success = await broadcast.reply(itemID: itemID, frame: frame, marker: { "one" }) { jpeg, id in
            XCTAssertEqual(jpeg, frame.jpeg)
            XCTAssertEqual(id, "input_a")
            return VoiceScreenInspection(description: "Blue square", capturedAt: "2026-01-01T10:00:00Z", question: nil, turnId: id)
        }
        let missing = await broadcast.reply(itemID: "input_b", frame: nil, marker: { "one" }) { _, _ in
            XCTFail("No frame to inspect")
            throw JarvisClientError.invalidRequest
        }
        let failed = await broadcast.reply(itemID: "input_c", frame: frame, marker: { "one" }) { _, _ in
            throw JarvisClientError.timedOut
        }
        XCTAssertEqual(try success?.jsonString(),
            #"{"capturedAt":"2026-01-01T10:00:00Z","description":"Blue square","itemId":"input_a","shareId":"one","source":"screen","type":"jarvis.screen.context"}"#)
        XCTAssertEqual(try missing?.jsonString(),
            #"{"itemId":"input_b","reason":"capture_failed","shareId":"one","type":"jarvis.screen.context.unavailable"}"#)
        XCTAssertEqual(try failed?.jsonString(),
            #"{"itemId":"input_c","reason":"vision_failed","shareId":"one","type":"jarvis.screen.context.unavailable"}"#)
        XCTAssertEqual(try VoiceClientMessage.screenState(shareID: nil).jsonString(), #"{"type":"jarvis.screen.state"}"#)
    }

    @MainActor
    func testAFailedCallStopsOnlyTheBroadcastItWatched() {
        var share = VoiceCallScreenShare()
        XCTAssertNil(share.takeBroadcastToStop(running: "chat"), "a call that never watched it leaves it running")

        share.watch("one")
        share.watch(nil) // A reconnect or Retry hides the broadcast without forgetting it.
        XCTAssertEqual(share.takeBroadcastToStop(running: "one"), "one")
        XCTAssertNil(share.takeBroadcastToStop(running: "one"), "stopped once")

        share.watch("one")
        XCTAssertNil(share.takeBroadcastToStop(running: "two"), "a broadcast started since is not the call's")
        share.watch("one")
        XCTAssertNil(share.takeBroadcastToStop(running: nil), "nothing runs, so nothing is stopped")

        share.watch("one")
        share.watch("two") // Dan restarted sharing during the call: the newer one is the call's.
        XCTAssertEqual(share.takeBroadcastToStop(running: "two"), "two")
    }

    @MainActor
    func testStopDuringCaptureDoesNotPostTheLastSample() async {
        let sampler = LiveFrameStreamer(source: .screen, capture: {
            withUnsafeCurrentTask { $0?.cancel() }
            return Data([1])
        }, post: { _ in
            XCTFail("Cancelled sampler posted a frame")
            return .stop
        })
        let stoppedByServer = await Task { await sampler.run() }.value
        XCTAssertFalse(stoppedByServer)
    }

    @MainActor
    func testStopReplacementAndMarkerLossSuppressBothLateOutcomes() async {
        for markerAfter in ["one", "two", nil] {
            for fails in [false, true] {
                var marker: String? = "one"
                let broadcast = VoiceScreenBroadcast(shareID: "one")
                let result = await broadcast.reply(itemID: "input_a", frame: (Data([1]), "one"), marker: { marker }) { _, id in
                    await Task.yield()
                    marker = markerAfter
                    if marker == "one" { broadcast.invalidate() } // Stop while the heartbeat still looks live.
                    if fails { throw JarvisClientError.timedOut }
                    return VoiceScreenInspection(description: "Old frame", capturedAt: "2026-01-01T10:00:00Z", question: nil, turnId: id)
                }
                XCTAssertNil(result)
            }
        }
        let broadcast = VoiceScreenBroadcast(shareID: "one")
        for marker in ["two", nil] {
            let result = await broadcast.reply(itemID: "input_b", frame: (Data([1]), "one"), marker: { marker }) { _, _ in
                XCTFail("No verified broadcast")
                throw JarvisClientError.invalidRequest
            }
            XCTAssertNil(result)
        }
    }
}
