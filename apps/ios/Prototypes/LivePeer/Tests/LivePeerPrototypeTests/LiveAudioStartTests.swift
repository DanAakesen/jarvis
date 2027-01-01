import XCTest
@testable import LivePeerPrototype

/// The audio start the native adapter feeds: activation, the statistics it reads and the data channel's events.
final class LiveAudioStartTests: XCTestCase {
    private let origin = ContinuousClock.now

    private func at(_ milliseconds: Int) -> ContinuousClock.Instant { origin + .milliseconds(milliseconds) }

    private func microphone(_ seconds: Double) -> LiveStatsRecord {
        .init(type: "media-source", kind: "audio", numbers: ["totalSamplesDuration": seconds])
    }

    private func jarvisAudio(packets: Double, played: Double) -> LiveStatsRecord {
        .init(type: "inbound-rtp", kind: "audio", numbers: ["packetsReceived": packets, "jitterBufferEmittedCount": played])
    }

    func testTheOutputIsCheckedOnceAudioProvesTheUnitRunsAndOnlyAnEarpieceIsMoved() {
        var start = LiveAudioStart(at: origin)
        start.mark(.sessionActive, at: at(100))
        // Activation, video and an idle microphone say nothing about the unit.
        XCTAssertFalse(start.read([], output: .earpiece, at: at(200)))
        XCTAssertFalse(start.read(
            [.init(type: "media-source", kind: "video", numbers: ["frames": 30]), microphone(0)],
            output: .earpiece, at: at(300)))
        XCTAssertNil(start.times[.voiceRunning])
        XCTAssertTrue(start.read([microphone(0.02)], output: .earpiece, at: at(400)))
        XCTAssertFalse(start.read([microphone(0.4)], output: .earpiece, at: at(600)))
        XCTAssertEqual(start.outputAtVoiceRunning, .earpiece)

        for output in [LiveAudioOutput.bluetooth, .wired, .loudspeaker, .other] {
            var other = LiveAudioStart(at: origin)
            XCTAssertFalse(other.read([microphone(0.02)], output: output, at: at(400)))
            XCTAssertEqual(other.times[.voiceRunning], .milliseconds(400))
        }
    }

    func testAnEarlyReplyIsTimedApartFromItsCaptionsAndItsPlayback() {
        var start = LiveAudioStart(at: origin)
        // Packets that arrive before the unit pulls them were not played.
        XCTAssertFalse(start.read([jarvisAudio(packets: 40, played: 0)], output: .loudspeaker, at: at(1_000)))
        start.providerEvent(Data(#"{"type":"session.input_transcript.delta","delta":"private question"}"#.utf8), at: at(1_100))
        start.providerEvent(Data(#"{"type":"session.output_transcript.delta","delta":"private answer"}"#.utf8), at: at(1_200))
        XCTAssertNil(start.times[.firstPlayback])
        XCTAssertFalse(start.isSettled)

        _ = start.read([jarvisAudio(packets: 400, played: 960)], output: .loudspeaker, at: at(8_200))
        XCTAssertEqual(start.times[.firstPacket], .milliseconds(1_000))
        XCTAssertEqual(start.times[.firstCaption], .milliseconds(1_200))
        XCTAssertEqual(start.times[.firstPlayback], .milliseconds(8_200))
        XCTAssertTrue(start.isSettled)
        XCTAssertEqual(
            start.summary,
            "firstPacket=1000 voiceRunning=8200 firstCaption=1200 firstPlayback=8200 "
                + "outputAtVoiceRunning=loudspeaker outputAtFirstPlayback=loudspeaker")
    }

    func testAfterAnInterruptionOnlyNewAudioChecksTheOutputAgain() {
        var start = LiveAudioStart(at: origin)
        _ = start.read([microphone(1), jarvisAudio(packets: 1, played: 960)], output: .loudspeaker, at: at(1_000))
        XCTAssertTrue(start.isSettled)

        start.interruptionEnded()
        XCTAssertFalse(start.isSettled)
        // Audio from before the interruption is in the totals, but the unit has not restarted.
        let old = [microphone(30), jarvisAudio(packets: 9, played: 9_600)]
        XCTAssertFalse(start.read(old, output: .earpiece, at: at(40_000)))
        XCTAssertFalse(start.read(old, output: .earpiece, at: at(40_200)))
        XCTAssertTrue(start.read([microphone(30.2), old[1]], output: .earpiece, at: at(40_400)))
        XCTAssertTrue(start.isSettled)
        XCTAssertEqual(start.outputAtVoiceRunning, .loudspeaker)
    }
}
