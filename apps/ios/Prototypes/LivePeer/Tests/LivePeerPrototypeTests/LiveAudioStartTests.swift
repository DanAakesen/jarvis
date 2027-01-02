import XCTest
@testable import LivePeerPrototype

/// The audio start the native adapter feeds: activation, the statistics it reads and the data channel's events.
final class LiveAudioStartTests: XCTestCase {
    private let origin = ContinuousClock.now

    private func at(_ milliseconds: Int) -> ContinuousClock.Instant { origin + .milliseconds(milliseconds) }

    private func microphone(_ seconds: Double) -> LiveStatsRecord {
        .init(type: "media-source", kind: "audio", numbers: ["totalSamplesDuration": seconds])
    }

    /// Jarvis's audio as received: packets, samples pulled for playback, and the level of what was pulled.
    private func jarvisAudio(packets: Double, played: Double, energy: Double = 0, seconds: Double = 0) -> LiveStatsRecord {
        .init(type: "inbound-rtp", kind: "audio", numbers: [
            "packetsReceived": packets, "jitterBufferEmittedCount": played,
            "totalAudioEnergy": energy, "totalSamplesDuration": seconds,
        ])
    }

    func testTheOutputIsCheckedOnceAudioProvesTheUnitRuns() {
        var start = LiveAudioStart(at: origin)
        start.mark(.sessionActive, at: at(100))
        // Activation, video and an idle microphone say nothing about the unit.
        XCTAssertFalse(start.read([], output: .bluetooth, at: at(200)))
        XCTAssertFalse(start.read(
            [.init(type: "media-source", kind: "video", numbers: ["frames": 30]), microphone(0)],
            output: .bluetooth, at: at(300)))
        XCTAssertNil(start.times[.voiceRunning])
        XCTAssertTrue(start.read([microphone(0.02)], output: .earpiece, at: at(400)))
        XCTAssertFalse(start.read([microphone(0.4)], output: .earpiece, at: at(600)))
        XCTAssertEqual(start.times[.voiceRunning], .milliseconds(400))
    }

    func testSilentPacketsAndCaptionsAreNotTheFirstSoundAndTheRouteChangesAreKept() {
        var start = LiveAudioStart(at: origin)
        start.route(.bluetooth, at: at(100))
        start.route(.bluetooth, at: at(150))
        start.route(.earpiece, at: at(300))
        start.providerEvent(Data(#"{"type":"session.input_transcript.delta","delta":"private question"}"#.utf8), at: at(900))
        // Silence arrives and is played: packets and pulled samples, but no sound.
        _ = start.read([jarvisAudio(packets: 40, played: 9_600, energy: 0.000001, seconds: 1)], output: .loudspeaker, at: at(1_000))
        start.providerEvent(Data(#"{"type":"session.output_transcript.delta","delta":"private answer"}"#.utf8), at: at(1_200))
        XCTAssertNil(start.times[.firstSound])
        XCTAssertFalse(start.isSettled)

        _ = start.read([jarvisAudio(packets: 400, played: 96_000, energy: 0.05, seconds: 8)], output: .bluetooth, at: at(8_200))
        XCTAssertEqual(start.times[.firstSound], .milliseconds(8_200))
        XCTAssertTrue(start.isSettled)
        XCTAssertEqual(
            start.summary,
            "firstPacket=1000 voiceRunning=1000 firstCaption=1200 firstSound=8200 "
                + "routes=bluetooth@100,earpiece@300,loudspeaker@1000,bluetooth@8200")
    }

    func testAfterAnInterruptionOnlyNewAudioChecksTheOutputAgain() {
        var start = LiveAudioStart(at: origin)
        _ = start.read(
            [microphone(1), jarvisAudio(packets: 1, played: 960, energy: 0.1, seconds: 1)],
            output: .loudspeaker, at: at(1_000))
        XCTAssertTrue(start.isSettled)

        start.interruptionEnded()
        XCTAssertFalse(start.isSettled)
        // Audio from before the interruption is in the totals, but the unit has not restarted.
        let old = [microphone(30), jarvisAudio(packets: 9, played: 9_600)]
        XCTAssertFalse(start.read(old, output: .earpiece, at: at(40_000)))
        XCTAssertFalse(start.read(old, output: .earpiece, at: at(40_200)))
        XCTAssertTrue(start.read([microphone(30.2), old[1]], output: .earpiece, at: at(40_400)))
        XCTAssertTrue(start.isSettled)
        XCTAssertEqual(start.times[.voiceRunning], .milliseconds(1_000))
    }

    func testOnlyAudioPacketsLeavingOverAConnectionCount() {
        func records(_ type: String, _ kind: String, _ key: String, _ value: Double) -> [LiveStatsRecord] {
            [LiveStatsRecord(type: type, kind: kind, numbers: [key: value])]
        }
        var readiness = LiveSendReadiness()
        readiness.read(records("outbound-rtp", "audio", "packetsSent", 5))
        XCTAssertFalse(readiness.isSending, "nothing leaves before the transport is up")
        readiness.connection(up: true)
        readiness.read(
            records("media-source", "audio", "totalSamplesDuration", 3)
                + records("outbound-rtp", "audio", "packetsSent", 0))
        XCTAssertFalse(readiness.isSending, "capturing with nothing sent is not being heard")
        readiness.read(
            records("outbound-rtp", "video", "packetsSent", 100)
                + records("inbound-rtp", "audio", "packetsReceived", 20)
                + records("candidate-pair", "audio", "packetsSent", 9))
        XCTAssertFalse(readiness.isSending, "the camera, Jarvis's audio and the connection's own checks do not count")
        readiness.read([])
        XCTAssertFalse(readiness.isSending, "statistics that say nothing prove nothing")
        readiness.read(records("outbound-rtp", "audio", "packetsSent", 2))
        XCTAssertTrue(readiness.isSending)
    }

    @MainActor
    func testAReadingAskedBeforeTheLastResetCountsForNothing() {
        var readiness = LiveSendReadiness()
        readiness.connection(up: true)
        readiness.awaitAudio()
        let asked = readiness.generation
        // A second reset leaves everything else as it was.
        readiness.awaitAudio()
        readiness.read(FakeMedia.sentAudio(501), generation: asked)
        readiness.read(FakeMedia.sentAudio(510))
        XCTAssertFalse(readiness.isSending, "501 was read before the reset, so 510 only sets the mark")
        readiness.read(FakeMedia.sentAudio(511))
        XCTAssertTrue(readiness.isSending)
    }

    @MainActor
    func testAReadingWithoutTheAudioRecordSetsNoMark() {
        var readiness = LiveSendReadiness()
        readiness.connection(up: true)
        readiness.awaitAudio()
        readiness.read([])
        readiness.read([LiveStatsRecord(type: "media-source", kind: "audio", numbers: ["totalSamplesDuration": 9])])
        readiness.read(FakeMedia.sentAudio(510))
        XCTAssertFalse(readiness.isSending, "the first audio record is the mark, not zero")
        readiness.read(FakeMedia.sentAudio(511))
        XCTAssertTrue(readiness.isSending)
    }
}
