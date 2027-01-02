import Foundation
import JarvisCore
import XCTest
@testable import LivePeerPrototype

// The authenticated `/voice/live` client and the call composed over it, against an INJECTED socket (`FakeLiveSocket`).
// The host is SIMULATED from `live-entry.ts` at b02dbd236: these tests prove what the phone writes, in what order, under
// which token, and what it does with each thing the host can say or fail to say. They do not prove the real host answers
// this way; `LiveEntryLoopbackTests` runs the same client against the host's own code when it is given one.
// Media and the provider are fakes. Nothing here uses a network, a clock or a real credential.

@MainActor
final class LiveEntryTests: XCTestCase {
    /// Frames the phone may ever write on this socket. `oai-events` is not among them: it is inbound only.
    private static let allowedTypes: Set<String> = [
        "jarvis.live.offer", "jarvis.live.end", "jarvis.live.stop", "jarvis.live.share", "jarvis.live.hangup",
        "jarvis.voice.input_text",
    ]

    /// Lets frames already pushed reach the reader. There is nothing to wait for when a frame is dropped, so a short real
    /// pause is the honest way to know the reader has had its turn.
    private func drain() async { try? await Task.sleep(for: .milliseconds(25)) }

    private func keys(_ frame: [String: Any]) -> Set<String> { Set(frame.keys) }

    // MARK: The whole call

    func testTheWholeCallRunsOverOneAuthenticatedSocketAndOnlyWritesTheClosedFrames() async throws {
        let rig = EntryRig()
        let task = rig.start()
        let socket = await rig.untilSocket()
        await rig.untilSent(1, on: socket)

        let url = try XCTUnwrap(socket.connectedURL)
        let parts = try XCTUnwrap(URLComponents(url: url, resolvingAgainstBaseURL: false))
        XCTAssertEqual(parts.scheme, "wss")
        XCTAssertEqual(parts.path, "/voice/live")
        XCTAssertEqual(parts.queryItems?.map(\.name), ["scope"])
        XCTAssertEqual(parts.queryItems?.first?.value, "iphone")
        XCTAssertEqual(socket.subprotocols, ["jarvis.voice.v2", "jarvis.auth.\(EntryRig.token)"])
        XCTAssertFalse(url.absoluteString.contains(EntryRig.token), "the token travels only in the subprotocol")

        let offer = socket.sentObject(0)
        XCTAssertEqual(offer["type"] as? String, "jarvis.live.offer")
        XCTAssertEqual(keys(offer), ["type", "sdp"])
        XCTAssertEqual(offer["sdp"] as? String, rig.media.offers.first)

        socket.push(HostFrames.ready())
        await task.value
        XCTAssertEqual(rig.session.phase, .live)
        XCTAssertEqual(rig.media.appliedAnswers, [HostFrames.answerSDP])

        let id = try await rig.press("no flights before 9", on: socket)
        let typed = socket.sentObject(socket.sent.count - 1)
        XCTAssertEqual(typed["type"] as? String, "jarvis.voice.input_text")
        XCTAssertEqual(typed["clientMessageId"] as? String, id)
        XCTAssertEqual(typed["text"] as? String, "no flights before 9")
        XCTAssertEqual(keys(typed), ["type", "clientMessageId", "text"])
        XCTAssertEqual(rig.session.typedHolds.map(\.clientMessageID), [id], "sent is a held press until a receipt says otherwise")

        socket.push(HostFrames.receipt(id))
        await rig.until("the receipt settles the press") { rig.session.typedHolds.isEmpty }
        XCTAssertEqual(rig.session.draft, "")

        rig.session.cutSpeech()
        await rig.untilSent(socket.sent.count + 1, on: socket)
        let stop = socket.sentObject(socket.sent.count - 1)
        XCTAssertEqual(stop["type"] as? String, "jarvis.live.stop")
        XCTAssertEqual(stop["jarvisSessionId"] as? String, "js-1")
        XCTAssertEqual(stop["grantId"] as? String, "grant-1")
        XCTAssertEqual(stop["epoch"] as? Int, 1)
        XCTAssertNotNil(stop["requestId"] as? String, "a stop waits for its answer, so it carries a request id")

        rig.call.hangUp()
        await rig.until("End is written and the socket closed") { socket.closeCodes == [1000] }
        let hangup = socket.sentObject(socket.sent.count - 2)
        XCTAssertEqual(hangup["type"] as? String, "jarvis.live.hangup")
        XCTAssertEqual(hangup["grantId"] as? String, "grant-1")
        XCTAssertNil(hangup["requestId"], "a hangup carries no request id; the host accepts it without one")
        XCTAssertEqual(socket.sentTypes.last, "jarvis.live.end")

        XCTAssertTrue(Set(socket.sentTypes).isSubset(of: Self.allowedTypes), "\(socket.sentTypes)")
        XCTAssertFalse(socket.sent.contains { $0.contains(LiveHostInputs.eventChannelLabel) }, "oai-events is inbound only")
        XCTAssertEqual(rig.sockets.count, 1)
        XCTAssertEqual(rig.tokenReads, 1)
        XCTAssertEqual(rig.ends.map { $0.end.reason }, [.hangup])
    }

    // MARK: The hangup reaches the host before the peer goes

    func testThePeerAndTheSocketStayUpUntilTheHostAnswersTheHangup() async {
        let rig = await EntryRig.live()
        let socket = rig.sockets[0]
        rig.holdsHangupWait = true
        rig.call.hangUp()
        await rig.until("the hangup and End are written") { Array(socket.sentTypes.suffix(2)) == ["jarvis.live.hangup", "jarvis.live.end"] }
        XCTAssertTrue(rig.media.isAudioReleased, "the microphone never waits for the host")
        XCTAssertFalse(rig.media.isMicrophoneEnabled)
        XCTAssertFalse(rig.media.isClosed, "a peer closed first drops the provider's side channel under the host")
        XCTAssertTrue(socket.closeCodes.isEmpty)

        socket.push(HostFrames.ended("hangup", grant: "grant-other"))
        await drain()
        XCTAssertFalse(rig.media.isClosed, "another grant's end is not the answer")

        socket.push(HostFrames.ended("hangup"))
        await rig.until("the socket is closed") { socket.closeCodes == [1000] }
        XCTAssertTrue(rig.media.isClosed, "the peer goes before the socket does")
        rig.releaseHangupWait()
    }

    func testAHostThatNeverAnswersTheHangupIsWaitedForOnlyAShortWhile() async {
        let rig = await EntryRig.live()
        let socket = rig.sockets[0]
        rig.holdsHangupWait = true
        rig.call.hangUp()
        await rig.until("End is written") { socket.sentTypes.last == "jarvis.live.end" }
        XCTAssertFalse(rig.media.isClosed)
        XCTAssertTrue(socket.closeCodes.isEmpty)

        rig.releaseHangupWait()
        await rig.until("the socket is closed") { socket.closeCodes == [1000] }
        XCTAssertTrue(rig.media.isClosed)
    }

    // MARK: Authorization

    func testAFailingOrUnusableTokenNeverOpensASocketAndIsNeverNamed() async {
        let providers: [@Sendable () async throws -> String] = [
            { throw FakeLiveSocket.Dropped() },
            { "has a space" },
            { "" },
            { String(repeating: "a", count: 2_049) },
        ]
        for provide in providers {
            let rig = EntryRig()
            rig.token = provide
            await rig.start().value
            XCTAssertTrue(rig.sockets.isEmpty, "nothing is dialled without a usable token")
            XCTAssertEqual(rig.session.phase, .fellBack)
            XCTAssertEqual(rig.fellBackReasons, [.localFailure])
            XCTAssertTrue(rig.medias.allSatisfy { $0.isClosed })
            XCTAssertFalse(String(describing: rig.events).contains("has a space"))
        }
    }

    func testTheTokenIsReadOncePerSocketAndNeverShowsUpInWhatTheCallReports() async {
        let rig = await EntryRig.live()
        rig.call.hangUp()
        await rig.until("closed") { rig.sockets[0].closeCodes == [1000] }
        XCTAssertEqual(rig.tokenReads, 1)
        XCTAssertFalse(String(describing: rig.events).contains(EntryRig.token))
        XCTAssertFalse(rig.sockets[0].sent.contains { $0.contains(EntryRig.token) })
    }

    // MARK: End before ready

    func testAFirstOfferTheHostNeverAnswersIsEndedAndStartVoiceOpensAFreshCall() async {
        let rig = EntryRig()
        let task = rig.start()
        let socket = await rig.untilSocket()
        await rig.untilSent(1, on: socket)

        await rig.answerDeadline.expire()
        await task.value
        await rig.until("End written and closed") { socket.closeCodes == [1000] }
        XCTAssertEqual(socket.sentTypes, ["jarvis.live.offer", "jarvis.live.end"])
        XCTAssertEqual(rig.fellBackReasons, [.transportLost])
        XCTAssertTrue(rig.media.isClosed)

        let again = rig.start()
        let next = await rig.untilSocket(2)
        await rig.untilSent(1, on: next)
        next.push(HostFrames.ready())
        await again.value
        XCTAssertEqual(rig.session.phase, .live)
    }

    func testAnUnansweredReconnectOfferClosesWithoutEndSoTheHostKeepsTheCall() async {
        let rig = await EntryRig.live()
        let socket = rig.sockets[0]
        rig.session.transportLost()
        let task = rig.start()
        await rig.untilSent(2, on: socket)

        await rig.answerDeadline.expire()
        await task.value
        await rig.until("closed") { socket.closeCodes == [1000] }
        XCTAssertFalse(socket.sentTypes.contains("jarvis.live.end"))
        XCTAssertEqual(rig.session.resumableConversationID, "js-1")
    }

    func testEndBeforeReadySendsEndClosesAndASilentlyLateReadyChangesNothing() async throws {
        let rig = EntryRig()
        let task = rig.start()
        let socket = await rig.untilSocket()
        await rig.untilSent(1, on: socket)

        rig.call.hangUp()
        await task.value
        await rig.until("End written and closed") { socket.closeCodes == [1000] }
        XCTAssertEqual(socket.sentTypes, ["jarvis.live.offer", "jarvis.live.end"])
        XCTAssertEqual(socket.sentObject(1).keys.sorted(), ["type"])
        XCTAssertEqual(rig.ends.map { $0.end.reason }, [.hangup])
        XCTAssertEqual(rig.session.phase, .ended)

        socket.push(HostFrames.ready())
        await drain()
        XCTAssertEqual(rig.session.phase, .ended, "a ready that comes after End is not a call")
        XCTAssertEqual(rig.media.appliedAnswers, [])
        XCTAssertFalse(rig.media.microphoneCalls.contains(true), "capture was never enabled")
        XCTAssertEqual(rig.sockets.count, 1)
        XCTAssertEqual(rig.tokenReads, 1)
    }

    func testEndWhileTheSocketIsStillOpeningSendsNoOfferAndOnlyEnd() async {
        let rig = EntryRig()
        rig.nextSockets = [{ FakeLiveSocket(holdsConnect: true) }]
        let task = rig.start()
        let socket = await rig.untilSocket()
        await rig.until("the socket is opening") { socket.isConnecting }

        rig.call.hangUp()
        XCTAssertEqual(rig.session.phase, .ended)
        socket.releaseConnect()
        await task.value
        await rig.until("closed") { socket.closeCodes == [1000] }
        XCTAssertEqual(socket.sentTypes, ["jarvis.live.end"], "the offer was never written")
        XCTAssertEqual(rig.sockets.count, 1)
        XCTAssertFalse(rig.media.microphoneCalls.contains(true))
    }

    func testAStartRightAfterEndingWhileTheFirstSocketIsStillOpeningGetsItsOwnSocketAndTheOldOneOnlyEnds() async {
        let rig = EntryRig()
        rig.nextSockets = [{ FakeLiveSocket(holdsConnect: true) }]
        let first = rig.start()
        let stuck = await rig.untilSocket()
        await rig.until("the first socket is opening") { stuck.isConnecting }

        rig.call.hangUp()
        XCTAssertEqual(rig.session.phase, .ended)
        let task = rig.start()
        let socket = await rig.untilSocket(2)
        await rig.untilSent(1, on: socket)
        socket.push(HostFrames.ready())
        await task.value
        XCTAssertEqual(rig.session.phase, .live, "the retry is not held for a socket Dan already ended")

        stuck.releaseConnect()
        await first.value
        await rig.until("the abandoned socket ended and closed") { stuck.closeCodes == [1000] }
        XCTAssertEqual(stuck.sentTypes, ["jarvis.live.end"])
        XCTAssertEqual(socket.sentTypes, ["jarvis.live.offer"])
        XCTAssertEqual(rig.session.phase, .live, "the abandoned open changes nothing of the new call")
    }

    // MARK: Refusals

    func testTheOfferDeclaresTheCameraOnlyWhenTheHostAdvertisedItAndAnOlderHostGetsNoShareKey() async {
        let rig = EntryRig()
        rig.nextSockets = [{ FakeLiveSocket(greeting: HostFrames.entry(shares: ["camera", "screen"])) }]
        let task = rig.start(offerVideo: true, declaring: .camera)
        let socket = await rig.untilSocket()
        await rig.untilSent(1, on: socket)
        XCTAssertEqual(socket.sentObject(0)["share"] as? String, "camera")
        XCTAssertTrue(rig.media.offers[0].contains("m=video"))
        socket.push(HostFrames.ready(video: true))
        await task.value
        XCTAssertEqual(rig.media.attached, .camera, "capture starts at ready")
        XCTAssertEqual(socket.sentTypes, ["jarvis.live.offer"], "no share frame: the host starts a declared share itself")

        // An entry without `shares` is a host from before the declaration: it would end the entry on the unknown key, so
        // nothing with a share is written, and the audio-only offer that follows goes on the same socket.
        let older = EntryRig()
        let olderTask = older.start(offerVideo: true, declaring: .camera)
        let olderSocket = await older.untilSocket()
        await older.untilSent(1, on: olderSocket)
        XCTAssertEqual(older.medias.count, 2)
        XCTAssertTrue(older.medias[0].offers[0].contains("m=video"))
        XCTAssertFalse(older.media.offers[0].contains("m=video"))
        XCTAssertNil(olderSocket.sentObject(0)["share"])
        olderSocket.push(HostFrames.ready())
        await olderTask.value
        XCTAssertEqual(older.session.phase, .live)
        XCTAssertNil(older.media.attached)
        XCTAssertEqual(olderSocket.sentTypes, ["jarvis.live.offer"])
        XCTAssertTrue(older.events.contains(.shareRefused(.camera, .videoNotPermitted)))
    }

    func testTheOfferNamesOnlyTheSourceDanChoseAndNothingWhenTheHostDidNotAdvertiseItOrHeChoseOff() async {
        // Screen, advertised: the offer carries `share: "screen"` and capture starts at ready for that source only.
        let screen = EntryRig()
        screen.nextSockets = [{ FakeLiveSocket(greeting: HostFrames.entry(shares: ["camera", "screen"])) }]
        let screenTask = screen.start(offerVideo: true, declaring: .screen)
        let screenSocket = await screen.untilSocket()
        await screen.untilSent(1, on: screenSocket)
        XCTAssertEqual(screenSocket.sentObject(0)["share"] as? String, "screen")
        XCTAssertTrue(screen.media.offers[0].contains("m=video"))
        screenSocket.push(HostFrames.ready(video: true))
        await screenTask.value
        XCTAssertEqual(screen.media.attached, .screen)
        XCTAssertEqual(screen.session.declaredShare, .screen)

        // The host takes the camera only: the screen is not swapped for it. Nothing with a share is written, the offer that
        // follows on the same socket is audio-only, and no capture of either kind starts.
        let cameraOnly = EntryRig()
        cameraOnly.nextSockets = [{ FakeLiveSocket(greeting: HostFrames.entry(shares: ["camera"])) }]
        let cameraOnlyTask = cameraOnly.start(offerVideo: true, declaring: .screen)
        let cameraOnlySocket = await cameraOnly.untilSocket()
        await cameraOnly.untilSent(1, on: cameraOnlySocket)
        XCTAssertNil(cameraOnlySocket.sentObject(0)["share"])
        XCTAssertFalse(cameraOnly.media.offers[0].contains("m=video"))
        cameraOnlySocket.push(HostFrames.ready())
        await cameraOnlyTask.value
        XCTAssertNil(cameraOnly.media.attached)
        XCTAssertNil(cameraOnly.session.declaredShare)
        XCTAssertTrue(cameraOnly.events.contains(.shareRefused(.screen, .videoNotPermitted)))
        cameraOnly.session.startShare(.camera)
        XCTAssertEqual(cameraOnlySocket.sentTypes, ["jarvis.live.offer"], "an audio-only call has no source to start")

        // Off: no video in the offer and no `share` key, even on a host that advertises both.
        let off = EntryRig()
        off.nextSockets = [{ FakeLiveSocket(greeting: HostFrames.entry(shares: ["camera", "screen"])) }]
        let offTask = off.start(offerVideo: false, declaring: .camera)
        let offSocket = await off.untilSocket()
        await off.untilSent(1, on: offSocket)
        XCTAssertNil(offSocket.sentObject(0)["share"])
        XCTAssertFalse(off.media.offers[0].contains("m=video"))
        offSocket.push(HostFrames.ready())
        await offTask.value
        XCTAssertNil(off.media.attached)
    }

    func testTheOfferReservesVideoOnlyWhenTheHostAdvertisedItAndASwitchIsWrittenAsStopThenStart() async {
        let rig = EntryRig()
        rig.nextSockets = [{ FakeLiveSocket(greeting: HostFrames.entry(shares: ["camera", "screen"], reserveVideo: true)) }]
        let task = rig.start(offerVideo: true, reserving: true)
        let socket = await rig.untilSocket()
        await rig.untilSent(1, on: socket)
        XCTAssertEqual(socket.sentObject(0)["reserveVideo"] as? Bool, true, "a JSON boolean, not a string")
        XCTAssertNil(socket.sentObject(0)["share"], "a reservation names no source and asks for no capture")
        XCTAssertTrue(rig.media.offers[0].contains("m=video"))
        socket.push(HostFrames.ready(video: true))
        await task.value
        XCTAssertNil(rig.media.attached, "nothing is captured until Dan chooses")
        XCTAssertEqual(socket.sentTypes, ["jarvis.live.offer"])
        XCTAssertTrue(rig.session.canStartShare(.camera))
        XCTAssertTrue(rig.session.canStartShare(.screen))

        rig.session.startShare(.camera)
        await rig.untilSent(2, on: socket)
        rig.session.startShare(.screen)
        await rig.untilSent(4, on: socket)
        let writes = (1...3).map { index -> String in
            let frame = socket.sentObject(index)
            return "\(frame["type"] as? String ?? "")/\(frame["source"] as? String ?? "")/\(frame["state"] as? String ?? "")"
        }
        XCTAssertEqual(writes, [
            "jarvis.live.share/camera/started", "jarvis.live.share/camera/stopped", "jarvis.live.share/screen/started",
        ])
        XCTAssertEqual(rig.session.phase, .live)
        XCTAssertEqual(rig.sockets.count, 1, "a switch is not a new call")

        // A host that does not advertise the reservation would end the entry on the unknown key: the offer keeps the
        // declared source and no reservation, and the other source stays unavailable on that call.
        let older = EntryRig()
        older.nextSockets = [{ FakeLiveSocket(greeting: HostFrames.entry(shares: ["camera", "screen"])) }]
        let olderTask = older.start(offerVideo: true, declaring: .camera, reserving: true)
        let olderSocket = await older.untilSocket()
        await older.untilSent(1, on: olderSocket)
        XCTAssertNil(olderSocket.sentObject(0)["reserveVideo"])
        XCTAssertEqual(olderSocket.sentObject(0)["share"] as? String, "camera")
        olderSocket.push(HostFrames.ready(video: true))
        await olderTask.value
        XCTAssertEqual(older.media.attached, .camera)
        XCTAssertFalse(older.session.canStartShare(.screen))

        // Nothing declared and nothing to reserve with: the host would deny a video section nobody may use, so it is not
        // sent. The audio-only offer follows on the same socket, silently, and no source can start on that call.
        let bare = EntryRig()
        bare.nextSockets = [{ FakeLiveSocket(greeting: HostFrames.entry(shares: ["camera", "screen"])) }]
        let bareTask = bare.start(offerVideo: true, reserving: true)
        let bareSocket = await bare.untilSocket()
        await bare.untilSent(1, on: bareSocket)
        XCTAssertEqual(bare.medias.count, 2)
        XCTAssertTrue(bare.medias[0].offers[0].contains("m=video"))
        XCTAssertFalse(bare.media.offers[0].contains("m=video"))
        XCTAssertNil(bareSocket.sentObject(0)["reserveVideo"])
        bareSocket.push(HostFrames.ready())
        await bareTask.value
        XCTAssertEqual(bare.session.phase, .live)
        XCTAssertFalse(bare.session.canStartShare(.camera))
        XCTAssertFalse(bare.session.canStartShare(.screen))
        XCTAssertFalse(bare.events.contains(.shareRefused(.camera, .videoNotPermitted)))
        XCTAssertFalse(bare.events.contains(.shareRefused(.screen, .videoNotPermitted)))
        XCTAssertEqual(bareSocket.sentTypes, ["jarvis.live.offer"])
    }

    func testTheHomeMessageRidesTheFirstOfferAndItsAudioOnlyRetryByIdAndRevisionOnlyAndNeverAReconnect() async throws {
        let ref = JarvisHomeBriefingRef(id: "brief-1", revision: "r7")
        let rig = EntryRig()
        rig.nextSockets = [{ FakeLiveSocket(greeting: HostFrames.entry(shares: ["camera"], homeBriefing: 1)) }]
        let task = rig.start(offerVideo: true, declaring: .camera, homeBriefing: ref)
        let socket = await rig.untilSocket()
        await rig.untilSent(1, on: socket)
        XCTAssertEqual(socket.sentObject(0)["homeBriefingRef"] as? [String: String], ["id": "brief-1", "revision": "r7"])
        XCTAssertEqual(Set(socket.sentObject(0).keys), ["type", "sdp", "share", "homeBriefingRef"], "a reference, never the card's text")

        // The same first offer, audio only: the same message, not a plain call.
        socket.push(HostFrames.refused("denied", "video_not_permitted"))
        await rig.untilSent(2, on: socket)
        XCTAssertEqual(socket.sentObject(1)["homeBriefingRef"] as? [String: String], ["id": "brief-1", "revision": "r7"])
        socket.push(HostFrames.ready())
        await task.value
        XCTAssertEqual(rig.session.homeBriefing, ref)

        // A later offer on a socket that already carries a call is a reconnect, which may repeat the message or leave it out.
        // The phone leaves it out, and the conversation keeps owing Dan the notice if the first ask finds it spent.
        rig.session.transportLost()
        let reconnect = rig.start()
        await rig.untilSent(3, on: socket)
        XCTAssertNil(socket.sentObject(2)["homeBriefingRef"])
        socket.push(HostFrames.ready(epoch: 2))
        await reconnect.value
        XCTAssertEqual(rig.session.phase, .live)
        XCTAssertEqual(rig.session.homeBriefing, ref)
        socket.push(#"{"type":"jarvis.voice.home_briefing","status":"stale"}"#)
        await rig.until("the notice") { rig.session.homeBriefingStatus == .stale }
        XCTAssertEqual(rig.events.filter { $0 == .homeBriefing(.stale) }.count, 1)

        // A message added to a reconnect would end the entry on the host: it is refused here and nothing is written.
        rig.session.transportLost()
        rig.start(homeBriefing: ref)
        await rig.until("refused") { rig.ends.last?.end.reason == .briefingUnavailable }
        XCTAssertEqual(socket.sentTypes.filter { $0 == "jarvis.live.offer" }.count, 3)
    }

    func testAHomeMessageTheHostCannotTakeIsRefusedVisiblyAndNothingIsOfferedOrRetriedWithoutIt() async {
        let valid = JarvisHomeBriefingRef(id: "brief-1", revision: "r7")
        let cases: [(host: String, ref: JarvisHomeBriefingRef, why: String)] = [
            (HostFrames.entry(), valid, "a host that did not advertise it would end the entry on the unknown key"),
            (HostFrames.entry(homeBriefing: 2), valid, "a version this phone does not speak"),
            (HostFrames.entry(homeBriefing: 1), JarvisHomeBriefingRef(id: " brief-1", revision: "r7"), "an id the host would trim"),
            (HostFrames.entry(homeBriefing: 1), JarvisHomeBriefingRef(id: "brief-1", revision: String(repeating: "r", count: 129)), "too long"),
            (HostFrames.entry(homeBriefing: 1), JarvisHomeBriefingRef(id: "brief\n1", revision: "r7"), "a control character"),
            (HostFrames.entry(homeBriefing: 1), JarvisHomeBriefingRef(id: "", revision: "r7"), "empty"),
        ]
        for scenario in cases {
            let rig = EntryRig()
            rig.nextSockets = [{ FakeLiveSocket(greeting: scenario.host) }]
            let task = rig.start(homeBriefing: scenario.ref)
            let socket = await rig.untilSocket()
            await task.value
            XCTAssertEqual(rig.ends.map { $0.end.reason }, [.briefingUnavailable], scenario.why)
            XCTAssertEqual(rig.ends.map { $0.end.reconnectable }, [false], scenario.why)
            XCTAssertFalse(socket.sentTypes.contains("jarvis.live.offer"), scenario.why)
            XCTAssertEqual(rig.medias.count, 1, "\(scenario.why): no plain call follows")
            XCTAssertEqual(rig.sockets.count, 1, scenario.why)
        }
    }

    func testAStaleMessageRefusalEndsTheStartWithItsReasonAndNeverRetriesWithoutOrWithANewerMessage() async {
        let rig = EntryRig()
        rig.nextSockets = [{ FakeLiveSocket(greeting: HostFrames.entry(homeBriefing: 1)) }]
        let task = rig.start(homeBriefing: JarvisHomeBriefingRef(id: "brief-1", revision: "r7"))
        let socket = await rig.untilSocket()
        await rig.untilSent(1, on: socket)

        socket.push(HostFrames.refused("denied", "stale_briefing"))
        await task.value
        XCTAssertEqual(rig.session.phase, .ended)
        XCTAssertEqual(rig.ends.map { $0.end.reason }, [.staleBriefing])
        XCTAssertEqual(rig.ends.map { $0.end.reconnectable }, [false])
        XCTAssertEqual(socket.sentTypes.filter { $0 == "jarvis.live.offer" }.count, 1, "no second offer")
        XCTAssertEqual(rig.medias.count, 1)
        XCTAssertEqual(rig.sockets.count, 1)
        XCTAssertNil(rig.session.homeBriefing)
    }

    func testTheFirstAskNoticeIsReadOnceFromACallThatCarriedAMessageAndFromNoOtherCall() async {
        let ref = JarvisHomeBriefingRef(id: "brief-1", revision: "r7")
        let spent = #"{"type":"jarvis.voice.home_briefing","status":"unavailable"}"#
        let bound = #"{"type":"jarvis.voice.home_briefing","status":"bound"}"#
        let rig = await Rig.live(homeBriefing: ref)
        XCTAssertNil(rig.session.homeBriefingStatus)
        rig.deliverTyped(spent)
        rig.deliverTyped(bound)
        XCTAssertEqual(rig.session.homeBriefingStatus, .unavailable, "the first word counts and a second only repeats it")
        XCTAssertEqual(rig.events.filter { if case .homeBriefing = $0 { true } else { false } }, [.homeBriefing(.unavailable)])

        let plain = await Rig.live()
        plain.deliverTyped(bound)
        XCTAssertNil(plain.session.homeBriefingStatus, "a call that carried no message has nothing to bind")
        XCTAssertFalse(plain.events.contains { if case .homeBriefing = $0 { true } else { false } })
    }

    private func briefingFrame(_ status: String) -> String {
        #"{"type":"jarvis.voice.home_briefing","status":"\#(status)"}"#
    }

    private func briefingEvents(_ rig: Rig) -> [LivePeerEvent] {
        rig.events.filter {
            switch $0 {
            case .homeBriefing, .homeBriefingInterrupted: true
            default: false
            }
        }
    }

    /// `losses` is how many times the connection was lost and resumed: each reports a resumable end and the call goes on.
    private func callStaysOpen(_ rig: Rig, _ why: String, losses: Int = 0) {
        XCTAssertEqual(rig.session.phase, .live, why)
        XCTAssertEqual(rig.events.filter { if case .ended = $0 { true } else { false } }.count, losses, why)
        XCTAssertFalse(rig.events.contains { if case .fellBack = $0 { true } else { false } }, why)
    }

    func testAMessageThatGoesAfterTheAskWasSentIsToldOnceAsInterruptedAndTheCallStaysOpen() async {
        let ref = JarvisHomeBriefingRef(id: "brief-1", revision: "r7")
        for late: VoiceHomeBriefingStatus in [.stale, .unavailable] {
            let name = late.rawValue
            let other: VoiceHomeBriefingStatus = late == .stale ? .unavailable : .stale
            let rig = await Rig.live(homeBriefing: ref)
            rig.deliverTyped(briefingFrame("bound"))
            XCTAssertEqual(rig.session.homeBriefingStatus, .bound, name)
            XCTAssertEqual(rig.session.homeBriefing, ref, "\(name): bound is not final, the host may still say more")

            rig.deliverTyped(briefingFrame(name))
            XCTAssertEqual(rig.session.homeBriefingStatus, late, name)
            XCTAssertNil(rig.session.homeBriefing, "\(name): the message is spent")

            // Duplicates, the other loss and a later bound all repeat or contradict the first terminal word: none is told.
            rig.deliverTyped(briefingFrame(name))
            rig.deliverTyped(briefingFrame(other.rawValue))
            rig.deliverTyped(briefingFrame("bound"))
            XCTAssertEqual(rig.session.homeBriefingStatus, late, "\(name): the first terminal word stands")
            XCTAssertEqual(briefingEvents(rig), [.homeBriefing(.bound), .homeBriefingInterrupted(late)], name)
            callStaysOpen(rig, name)
            XCTAssertEqual(rig.broker.briefings.count, 1, "\(name): nothing is offered again")
        }
    }

    func testAMessageThatGoesAfterTheAskWasSentIsToldOnceEvenWhenTheCallWasResumedInBetween() async {
        let ref = JarvisHomeBriefingRef(id: "brief-1", revision: "r7")
        for late: VoiceHomeBriefingStatus in [.stale, .unavailable] {
            let name = late.rawValue
            let rig = await Rig.live(homeBriefing: ref)
            let before = rig.binding
            rig.deliverTyped(briefingFrame("bound"))
            rig.session.transportLost()
            rig.broker.replies = [Rig.ready(epoch: 2)]
            await rig.session.start()
            XCTAssertEqual(rig.broker.briefings.count, 2, name)
            XCTAssertNil(rig.broker.briefings[1], "\(name): the resumed offer carries no message, never a replay or another")
            XCTAssertEqual(rig.session.homeBriefing, ref, name)
            XCTAssertEqual(rig.session.homeBriefingStatus, .bound, name)

            // The word of the connection that was lost is not the resumed call's.
            rig.deliverTyped(briefingFrame(name), binding: before)
            XCTAssertEqual(rig.session.homeBriefingStatus, .bound, name)

            rig.deliverTyped(briefingFrame(name))
            rig.deliverTyped(briefingFrame(name))
            XCTAssertEqual(rig.session.homeBriefingStatus, late, name)
            XCTAssertNil(rig.session.homeBriefing, name)
            XCTAssertEqual(briefingEvents(rig), [.homeBriefing(.bound), .homeBriefingInterrupted(late)], name)
            callStaysOpen(rig, name, losses: 1)

            // A call resumed after the loss was told carries no message and owes nothing: a later word is not told again.
            rig.session.transportLost()
            rig.broker.replies = [Rig.ready(epoch: 3)]
            await rig.session.start()
            rig.deliverTyped(briefingFrame(name))
            rig.deliverTyped(briefingFrame("bound"))
            XCTAssertEqual(rig.session.homeBriefingStatus, late, "\(name): the first terminal word stands across resumes")
            XCTAssertNil(rig.session.homeBriefing, name)
            XCTAssertEqual(briefingEvents(rig), [.homeBriefing(.bound), .homeBriefingInterrupted(late)], name)
            callStaysOpen(rig, name, losses: 2)
        }
    }

    func testAMessageTheHostWithheldBeforeTheAskIsNeverToldAsInterrupted() async {
        let ref = JarvisHomeBriefingRef(id: "brief-1", revision: "r7")
        for late: VoiceHomeBriefingStatus in [.stale, .unavailable] {
            let rig = await Rig.live(homeBriefing: ref)
            rig.deliverTyped(briefingFrame(late.rawValue))
            rig.deliverTyped(briefingFrame("bound"))
            rig.deliverTyped(briefingFrame(late.rawValue))
            XCTAssertEqual(briefingEvents(rig), [.homeBriefing(late)], "\(late): not sent, and told once")
            XCTAssertEqual(rig.session.homeBriefingStatus, late)
            XCTAssertNil(rig.session.homeBriefing)
            callStaysOpen(rig, late.rawValue)
        }
    }

    func testStoppingTheChosenSourceWritesTheStoppedFrameForThatSourceAndOnlyThatSourceCanStartAgain() async throws {
        let rig = EntryRig()
        rig.nextSockets = [{ FakeLiveSocket(greeting: HostFrames.entry(shares: ["camera", "screen"])) }]
        let task = rig.start(offerVideo: true, declaring: .screen)
        let socket = await rig.untilSocket()
        await rig.untilSent(1, on: socket)
        socket.push(HostFrames.ready(session: "js-9", grant: "grant-9", epoch: 4, video: true))
        await task.value
        XCTAssertEqual(rig.media.attached, .screen)

        rig.session.stopShare(.screen)
        XCTAssertNil(rig.media.attached, "capture stops before the host is told")
        await rig.untilSent(2, on: socket)
        let stopped = socket.sentObject(1)
        XCTAssertEqual(stopped["type"] as? String, "jarvis.live.share")
        XCTAssertEqual(stopped["source"] as? String, "screen")
        XCTAssertEqual(stopped["state"] as? String, "stopped")
        XCTAssertEqual(stopped["jarvisSessionId"] as? String, "js-9")
        XCTAssertEqual(stopped["grantId"] as? String, "grant-9")
        XCTAssertEqual(stopped["epoch"] as? Int, 4)
        XCTAssertEqual(rig.session.phase, .live, "ending a share leaves the call")

        // The camera was never declared on this call: refused here, never written. The screen resumes in the same epoch.
        rig.session.startShare(.camera)
        XCTAssertEqual(rig.events.last, .shareRefused(.camera, .videoNotPermitted))
        rig.session.startShare(.screen)
        await rig.untilSent(3, on: socket)
        XCTAssertEqual(socket.sentTypes, ["jarvis.live.offer", "jarvis.live.share", "jarvis.live.share"])
        let resumed = socket.sentObject(2)
        XCTAssertEqual(resumed["source"] as? String, "screen")
        XCTAssertEqual(resumed["state"] as? String, "started")
        XCTAssertEqual(resumed["epoch"] as? Int, 4)
    }

    func testADeniedVideoOfferIsRetriedAudioOnlyOnTheSameSocketAndTheSameToken() async {
        let rig = EntryRig()
        let task = rig.start(offerVideo: true)
        let socket = await rig.untilSocket()
        await rig.untilSent(1, on: socket)
        XCTAssertTrue(rig.media.offers[0].contains("m=video"))

        socket.push(HostFrames.refused("denied", "video_not_permitted"))
        await rig.untilSent(2, on: socket)
        XCTAssertEqual(rig.medias.count, 2)
        XCTAssertFalse(rig.media.offers[0].contains("m=video"))
        socket.push(HostFrames.ready())
        await task.value
        XCTAssertEqual(rig.session.phase, .live)
        XCTAssertEqual(socket.sentTypes, ["jarvis.live.offer", "jarvis.live.offer"])
        XCTAssertEqual(rig.sockets.count, 1)
        XCTAssertEqual(rig.tokenReads, 1)
    }

    func testAFallbackRefusalClosesTheSocketAndTheRealtimePathTakesOver() async {
        let rig = EntryRig()
        let task = rig.start()
        let socket = await rig.untilSocket()
        await rig.untilSent(1, on: socket)

        socket.push(HostFrames.refused("fallback", "create_failed"))
        await task.value
        await rig.until("closed") { socket.closeCodes == [1000] }
        XCTAssertEqual(rig.session.phase, .fellBack)
        XCTAssertEqual(rig.fellBackReasons, ["create_failed"])
        XCTAssertEqual(socket.sentTypes, ["jarvis.live.offer"], "nothing more is written to a socket the host finished")
        XCTAssertTrue(rig.media.isClosed)
        XCTAssertEqual(rig.sockets.count, 1, "no automatic second attempt")
    }

    func testARevokedRefusalEndsTheCallForGoodAndClosesTheSocket() async {
        let rig = EntryRig()
        let task = rig.start()
        let socket = await rig.untilSocket()
        await rig.untilSent(1, on: socket)

        socket.push(HostFrames.refused("denied", "revoked"))
        await task.value
        await rig.until("closed") { socket.closeCodes == [1000] }
        XCTAssertEqual(rig.session.phase, .ended)
        XCTAssertEqual(rig.ends.map { $0.end.reason }, [.revoked])
        XCTAssertEqual(rig.ends.map { $0.end.reconnectable }, [false])
        XCTAssertEqual(rig.sockets.count, 1)
    }

    func testASocketThatCannotBeOpenedFallsBackOnceAndADeliberateRetryUsesANewSocket() async {
        let rig = EntryRig()
        rig.nextSockets = [{ FakeLiveSocket(greeting: nil, connectError: FakeLiveSocket.Dropped()) }]
        await rig.start().value
        XCTAssertEqual(rig.session.phase, .fellBack)
        XCTAssertEqual(rig.fellBackReasons, [.transportLost])
        await drain()
        XCTAssertEqual(rig.sockets.count, 1, "nothing retries on its own")

        let task = rig.start()
        let socket = await rig.untilSocket(2)
        await rig.untilSent(1, on: socket)
        socket.push(HostFrames.ready())
        await task.value
        XCTAssertEqual(rig.session.phase, .live)
        XCTAssertEqual(rig.tokenReads, 2)
    }

    // MARK: The host ends the call

    func testARevokedEndOffersUnsentWordsAndUncertainPressesOnceAndNothingReopens() async throws {
        let rig = await EntryRig.live()
        let socket = rig.sockets[0]
        let id = try await rig.press("keep it under 100 kr", on: socket)
        rig.session.setDraft("and a window seat")

        socket.push(HostFrames.ended("revoked"))
        await rig.until("the call ended") { rig.session.phase == .ended }
        let end = try XCTUnwrap(rig.ends.last)
        XCTAssertEqual(end.end.reason, .revoked)
        XCTAssertFalse(end.end.reconnectable)
        let offer = try XCTUnwrap(end.offer, "the words and the uncertain press go to their own Chat")
        XCTAssertEqual(offer.conversationID, "js-1")
        XCTAssertEqual(offer.holds.map(\.clientMessageID), [id])
        XCTAssertTrue(rig.media.isClosed)

        await drain()
        XCTAssertEqual(rig.ends.count, 1)
        XCTAssertEqual(rig.sockets.count, 1, "a revoked call is never reopened")
        XCTAssertEqual(rig.medias.count, 1)
        XCTAssertFalse(socket.sentTypes.contains("jarvis.live.end"), "the host already closed the call: no End is sent after it")
    }

    /// The service's stop as the phone can meet it: the host's frame, or only its close when that frame was lost.
    private func stopService(_ socket: FakeLiveSocket, framed: Bool) {
        if framed { socket.push(HostFrames.ended("shutdown")) } else { socket.hostStops() }
    }

    func testAHostShutdownOffersTheWordsOnceAndTheNextStartAsksToReturn() async throws {
        for framed in [true, false] {
            let rig = await EntryRig.live()
            let id = try await rig.press("no flights before 9", on: rig.sockets[0])
            rig.session.setDraft("and an aisle seat")
            stopService(rig.sockets[0], framed: framed)
            await rig.until("ended") { rig.session.phase == .ended }

            let end = try XCTUnwrap(rig.ends.last)
            XCTAssertEqual(end.end.reason, "shutdown", "framed \(framed)")
            XCTAssertFalse(end.end.reconnectable, "the host has dropped that call session")
            XCTAssertEqual(end.offer?.conversationID, "js-1")
            XCTAssertEqual(end.offer?.holds.map(\.clientMessageID), [id])
            XCTAssertEqual(end.offer?.handoff.text, "and an aisle seat")
            XCTAssertEqual(rig.session.draft, "and an aisle seat", "kept until Chat has it")
            XCTAssertNil(rig.session.resumableConversationID)
            XCTAssertEqual(rig.session.continuableConversationID, "js-1")
            await drain()
            XCTAssertEqual(rig.sockets.count, 1, "nothing starts by itself")
            XCTAssertEqual(rig.medias.count, 1)

            _ = rig.start()
            let second = await rig.untilSocket(2)
            await rig.untilSent(1, on: second)
            XCTAssertEqual(second.sentObject(0)["jarvisSessionId"] as? String, "js-1", "a return never takes over a call")
            XCTAssertNil(second.sentObject(0)["onlyIfIdle"])
            XCTAssertEqual(second.sentTypes, ["jarvis.live.offer"], "the press is not sent again")
            XCTAssertFalse(rig.events.contains { if case .typedHandoff = $0 { true } else { false } }, "offered once")
            rig.call.hangUp()
        }
    }

    // MARK: One Start that never takes over another call

    /// A live, muted call with words and an unconfirmed press that was then lost: by a dropped socket, or a stopping
    /// service.
    private func lost(checksIdle: Bool, stopped: Bool = false) async throws -> (EntryRig, String) {
        let rig = EntryRig()
        rig.checksIdle = checksIdle
        let task = rig.start()
        let socket = await rig.untilSocket()
        await rig.untilSent(1, on: socket)
        socket.push(HostFrames.ready())
        await task.value
        rig.session.setMuted(true)
        let id = try await rig.press("no flights before 9", on: socket)
        rig.session.setDraft("and an aisle seat")
        if stopped { stopService(socket, framed: true) } else { socket.drop() }
        await rig.until("ended") { rig.session.phase == .ended }
        return (rig, id)
    }

    /// Dan's Start after a loss, up to the host's word that it no longer holds that call.
    private func refusedReturn(_ rig: EntryRig) async -> (FakeLiveSocket, Task<Void, Never>) {
        let before = rig.sockets.count
        let task = rig.start()
        let socket = await rig.untilSocket(before + 1)
        await rig.untilSent(1, on: socket)
        socket.push(HostFrames.refused("denied", "conversation_unavailable"))
        return (socket, task)
    }

    private func checkedSocket(_ rig: EntryRig, after returning: FakeLiveSocket) async -> FakeLiveSocket {
        let socket = await rig.untilSocket((rig.sockets.firstIndex { $0 === returning } ?? 0) + 2)
        await rig.untilSent(1, on: socket)
        return socket
    }

    /// Every offer of words to Chat, whether it came with the end or after it.
    private func offered(_ rig: EntryRig) -> [LiveTypedHandoffOffer] {
        rig.events.compactMap {
            if case let .typedHandoff(offer) = $0 { return offer }
            if case let .ended(_, offer) = $0 { return offer }
            return nil
        }
    }

    // MARK: The app closed or crashed during a call

    /// What the app keeps on the phone, in a suite of its own.
    private func saved() -> VoiceLiveRecovery {
        let suite = "LiveEntryTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        addTeardownBlock { defaults.removePersistentDomain(forName: suite) }
        return VoiceLiveRecovery(defaults: defaults)
    }

    /// The app is opened again while the earlier process's call was live: nothing but `recovery` is carried over.
    private func relaunchAfterALiveCall(_ recovery: VoiceLiveRecovery, checksIdle: Bool) async -> (EntryRig, EntryRig) {
        let before = EntryRig(recovery: recovery)
        let task = before.start()
        let socket = await before.untilSocket()
        await before.untilSent(1, on: socket)
        socket.push(HostFrames.ready())
        await task.value
        XCTAssertEqual(recovery.conversationID, "js-1", "kept as soon as the call is live")
        let after = EntryRig(recovery: recovery)
        after.checksIdle = checksIdle
        return (before, after)
    }

    private enum RelaunchOutcome: CaseIterable {
        case retained, idle, occupied, unknown, replaced, olderHost, noNetwork, dropped
    }

    func testARelaunchedAppReturnsToTheSavedConversationAndNeverReplacesACall() async throws {
        for outcome in RelaunchOutcome.allCases {
            let recovery = saved()
            let (before, rig) = await relaunchAfterALiveCall(recovery, checksIdle: outcome != .olderHost)
            XCTAssertEqual(rig.sockets.count, 0, "nothing starts by itself")
            if outcome == .noNetwork {
                rig.nextSockets = [{ FakeLiveSocket(greeting: nil, connectError: FakeLiveSocket.Dropped()) }]
            }

            let task = rig.start()
            await rig.start().value
            if outcome != .noNetwork {
                let first = await rig.untilSocket()
                await rig.untilSent(1, on: first)
                XCTAssertEqual(first.sentObject(0)["jarvisSessionId"] as? String, "js-1", "\(outcome)")
                XCTAssertNil(first.sentObject(0)["onlyIfIdle"], "\(outcome)")
                switch outcome {
                case .retained: first.push(HostFrames.ready(grant: "grant-2"))
                case .replaced: first.push(HostFrames.refused("denied", "replaced"))
                case .dropped: first.drop()
                default: first.push(HostFrames.refused("denied", "conversation_unavailable"))
                }
                if outcome == .idle || outcome == .occupied || outcome == .unknown {
                    let checked = await checkedSocket(rig, after: first)
                    XCTAssertEqual(checked.sentObject(0)["jarvisSessionId"] as? String, "js-1", "\(outcome)")
                    XCTAssertEqual(checked.sentObject(0)["onlyIfIdle"] as? Bool, true, "\(outcome)")
                    switch outcome {
                    case .idle: checked.push(HostFrames.ready(grant: "grant-2"))
                    case .occupied: checked.push(HostFrames.refused("denied", "call_active"))
                    default: checked.push(HostFrames.refused("denied", "call_state_unknown"))
                    }
                }
            }
            await task.value
            await drain()

            let live = outcome == .retained || outcome == .idle
            XCTAssertEqual(rig.session.phase, live ? .live : .ended, "\(outcome)")
            XCTAssertEqual(recovery.conversationID, "js-1", "\(outcome)")
            XCTAssertEqual(rig.sockets.count, outcome == .idle || outcome == .occupied || outcome == .unknown ? 2 : 1, "\(outcome)")
            if live {
                XCTAssertFalse(rig.sockets.flatMap(\.sentTypes).contains("jarvis.voice.input_text"), "nothing is sent again")
            } else {
                XCTAssertEqual(rig.session.resumableConversationID ?? rig.session.continuableConversationID, "js-1", "\(outcome)")
                let count = rig.sockets.count
                _ = rig.start()
                let next = await rig.untilSocket(count + 1)
                await rig.untilSent(1, on: next)
                XCTAssertEqual(next.sentObject(0)["jarvisSessionId"] as? String, "js-1", "the next press is a return: \(outcome)")
            }
            rig.call.hangUp()
            await drain()
            XCTAssertNil(recovery.conversationID, "Dan's End: \(outcome)")
            before.call.hangUp()
            await drain()
        }
    }

    func testOnlyAnEndThatLetsTheNextStartBeANewCallForgetsTheSavedConversation() async throws {
        for (reason, kept) in [("session_lost", true), ("failed", true), ("shutdown", true), ("socket", true),
                               ("replaced", true), ("revoked", false), ("content", false), ("end", false)] {
            let recovery = saved()
            let rig = EntryRig(recovery: recovery)
            let task = rig.start()
            let socket = await rig.untilSocket()
            await rig.untilSent(1, on: socket)
            socket.push(HostFrames.ready())
            await task.value
            if reason == "socket" { socket.drop() } else { socket.push(HostFrames.ended(reason)) }
            await rig.until("ended") { rig.session.phase == .ended }
            XCTAssertEqual(recovery.conversationID, kept ? "js-1" : nil, reason)
            // Dan's End on the ended call gives up a conversation that was still kept.
            rig.call.abandonResumption()
            XCTAssertNil(recovery.conversationID, reason)
        }

        // The host says the checked conversation cannot be continued: the next press is an ordinary call.
        let recovery = saved()
        let (before, rig) = await relaunchAfterALiveCall(recovery, checksIdle: true)
        let (returning, task) = await refusedReturn(rig)
        let checked = await checkedSocket(rig, after: returning)
        checked.push(HostFrames.refused("denied", "conversation_unavailable"))
        await task.value
        XCTAssertNil(recovery.conversationID)
        _ = rig.start()
        let next = await rig.untilSocket(3)
        await rig.untilSent(1, on: next)
        XCTAssertNil(next.sentObject(0)["jarvisSessionId"])
        rig.call.hangUp()
        before.call.hangUp()
        await drain()
    }

    func testAHomeStartAfterARelaunchOpensItsOwnConversationAndAFailedOneKeepsTheSavedOne() async throws {
        let recovery = saved()
        let (before, rig) = await relaunchAfterALiveCall(recovery, checksIdle: true)
        let advertising = { FakeLiveSocket(greeting: HostFrames.entry(homeBriefing: 1, onlyIfIdle: true)) }
        rig.nextSockets = [advertising]
        let ref = JarvisHomeBriefingRef(id: "brief-1", revision: "r7")

        let stale = rig.start(homeBriefing: ref)
        let first = await rig.untilSocket()
        await rig.untilSent(1, on: first)
        XCTAssertNil(first.sentObject(0)["jarvisSessionId"], "a Home message is its own conversation")
        first.push(HostFrames.refused("denied", "stale_briefing"))
        await stale.value
        XCTAssertEqual(recovery.conversationID, "js-1", "nothing was created")

        _ = rig.start()
        let second = await rig.untilSocket(2)
        await rig.untilSent(1, on: second)
        XCTAssertEqual(second.sentObject(0)["jarvisSessionId"] as? String, "js-1")
        rig.call.hangUp()
        await drain()

        recovery.save("js-1")
        let home = EntryRig(recovery: recovery)
        home.nextSockets = [advertising]
        let opened = home.start(homeBriefing: ref)
        let third = await home.untilSocket()
        await home.untilSent(1, on: third)
        third.push(HostFrames.ready(session: "js-2", grant: "grant-2"))
        await opened.value
        XCTAssertEqual(recovery.conversationID, "js-2", "the new call is the one to return to")
        home.call.hangUp()
        before.call.hangUp()
        await drain()
    }

    /// The app's shut-down for lost access (`LiveVoiceCall.leave`): the call ends, the saved conversation is left alone.
    private func leave(_ rig: EntryRig) {
        rig.call.stopSavingConversation()
        rig.call.hangUp()
        rig.call.abandonResumption()
    }

    func testLosingAccessShutsTheCallDownAndKeepsTheSavedConversation() async throws {
        for state in ["live", "dropped", "returning"] {
            let recovery = saved()
            let (before, rig) = await relaunchAfterALiveCall(recovery, checksIdle: false)
            let task = rig.start()
            let socket = await rig.untilSocket()
            await rig.untilSent(1, on: socket)
            if state != "returning" {
                socket.push(HostFrames.ready(grant: "grant-2"))
                await task.value
            }
            if state == "dropped" {
                socket.drop()
                await rig.until("ended") { rig.session.phase == .ended }
            }

            leave(rig)
            await drain()
            XCTAssertNotEqual(rig.session.phase, .live, state)
            XCTAssertEqual(recovery.conversationID, "js-1", state)

            // A sign-out then forgets it, and nothing the shut-down call still hears brings it back.
            recovery.save(nil)
            socket.push(HostFrames.ready(grant: "grant-3"))
            socket.push(HostFrames.ended("shutdown"))
            await drain()
            await task.value
            XCTAssertNil(recovery.conversationID, state)
            before.call.hangUp()
            await drain()
        }
    }

    func testOneStartAfterALossContinuesTheSameConversationThroughTheIdleCheck() async throws {
        for stopped in [false, true] {
            let (rig, id) = try await lost(checksIdle: true, stopped: stopped)
            XCTAssertEqual(rig.sockets.count, 1, "nothing starts by itself")

            let (returning, task) = await refusedReturn(rig)
            XCTAssertEqual(returning.sentObject(0)["jarvisSessionId"] as? String, "js-1")
            XCTAssertNil(returning.sentObject(0)["onlyIfIdle"], "the first ask is an ordinary return")
            let checked = await checkedSocket(rig, after: returning)
            XCTAssertEqual(checked.sentObject(0)["jarvisSessionId"] as? String, "js-1")
            XCTAssertEqual(checked.sentObject(0)["onlyIfIdle"] as? Bool, true)
            XCTAssertFalse(returning.sentTypes.contains("jarvis.live.end"), "nothing is ended on the way")
            checked.push(HostFrames.ready(grant: "grant-2"))
            await task.value
            await drain()

            XCTAssertEqual(rig.session.phase, .live, "stopped \(stopped)")
            XCTAssertEqual(rig.session.binding?.sessionId, "js-1")
            XCTAssertEqual(rig.session.callGrantID, "grant-2")
            XCTAssertTrue(rig.session.isMuted)
            XCTAssertFalse(rig.media.microphoneCalls.contains(true))
            XCTAssertEqual(rig.session.draft, "and an aisle seat", "the words stay where Dan can see them or in Chat")
            XCTAssertEqual(checked.sentTypes, ["jarvis.live.offer"], "the press \(id) is not sent again")
            XCTAssertEqual(offered(rig).count, stopped ? 1 : 0)
            XCTAssertEqual(rig.sockets.count, 3)
            rig.call.hangUp()
            await drain()
        }
    }

    func testAHostThatFindsAnotherCallOrCannotCheckStartsNothingAndTheNextStartOnlyAsksAgain() async throws {
        for reason in ["call_active", "call_state_unknown"] {
            let (rig, id) = try await lost(checksIdle: true)
            let (returning, task) = await refusedReturn(rig)
            let checked = await checkedSocket(rig, after: returning)
            checked.push(HostFrames.refused("denied", reason))
            await task.value
            await drain()

            XCTAssertEqual(rig.session.phase, .ended, reason)
            XCTAssertEqual(rig.ends.last?.end.reason, LiveCode(rawValue: reason))
            XCTAssertEqual(rig.session.continuableConversationID, "js-1")
            XCTAssertEqual(rig.session.typedHolds.map(\.clientMessageID), [id])
            XCTAssertEqual(rig.session.draft, "and an aisle seat")
            XCTAssertTrue(rig.session.isMuted)
            XCTAssertEqual(checked.sentTypes, ["jarvis.live.offer"], "nothing there is ended")
            XCTAssertEqual(rig.sockets.count, 3, "no automatic retry")

            let (again, second) = await refusedReturn(rig)
            XCTAssertEqual(again.sentObject(0)["jarvisSessionId"] as? String, "js-1")
            let checkedAgain = await checkedSocket(rig, after: again)
            XCTAssertEqual(checkedAgain.sentObject(0)["onlyIfIdle"] as? Bool, true)
            checkedAgain.push(HostFrames.ready(grant: "grant-2"))
            await second.value
            XCTAssertEqual(rig.session.phase, .live)
            let laterOffers = rig.sockets.dropFirst().flatMap(\.sent).filter { $0.contains("jarvis.live.offer") }
            XCTAssertTrue(laterOffers.allSatisfy { $0.contains("jarvisSessionId") }, "no offer can replace a call")
            rig.call.hangUp()
            await drain()
        }
    }

    func testAConversationThatCannotBeContinuedEndsForGoodAndOnlyAFurtherStartIsANewCall() async throws {
        let (rig, id) = try await lost(checksIdle: true)
        let (returning, task) = await refusedReturn(rig)
        let checked = await checkedSocket(rig, after: returning)
        checked.push(HostFrames.refused("denied", "conversation_unavailable"))
        await task.value
        await drain()

        XCTAssertEqual(rig.ends.last?.end.reason, .conversationUnavailable)
        XCTAssertEqual(rig.ends.last?.end.reconnectable, false)
        XCTAssertEqual(rig.ends.last?.offer?.holds.map(\.clientMessageID), [id])
        XCTAssertNil(rig.session.continuableConversationID)
        XCTAssertEqual(rig.sockets.count, 3, "no new call by itself")

        _ = rig.start()
        let fourth = await rig.untilSocket(4)
        await rig.untilSent(1, on: fourth)
        XCTAssertNil(fourth.sentObject(0)["jarvisSessionId"])
        XCTAssertNil(fourth.sentObject(0)["onlyIfIdle"])
        rig.call.hangUp()
    }

    func testAnOlderHostIsNeverSentTheFlagAndNoFurtherStartCanReplaceACall() async throws {
        let (rig, id) = try await lost(checksIdle: false)
        var (returning, task) = await refusedReturn(rig)
        await task.value

        XCTAssertEqual(rig.ends.last?.end.reason, .conversationUnavailable)
        XCTAssertEqual(rig.ends.last?.offer?.holds.map(\.clientMessageID), [id])
        XCTAssertNil(rig.session.resumableConversationID)
        XCTAssertEqual(rig.session.continuableConversationID, "js-1")
        rig.session.confirmTypedHandoff(try XCTUnwrap(rig.ends.last?.offer).id)

        for _ in 1...2 {
            (returning, task) = await refusedReturn(rig)
            await task.value
            XCTAssertEqual(returning.sentObject(0)["jarvisSessionId"] as? String, "js-1")
            XCTAssertNil(returning.sentObject(0)["onlyIfIdle"], "an older host ends an entry that sends it")
        }
        XCTAssertEqual(offered(rig).count, 1, "the words moved once")
        XCTAssertEqual(rig.sockets.count, 4)

        // Dan's End is the way out: only after it is the next Start a new call.
        rig.call.abandonResumption()
        XCTAssertNil(rig.session.continuableConversationID)
        _ = rig.start()
        let fifth = await rig.untilSocket(5)
        await rig.untilSent(1, on: fifth)
        XCTAssertNil(fifth.sentObject(0)["jarvisSessionId"])
        rig.call.hangUp()
    }

    func testAHostThatStoppedCheckingIsSentNothingAndTheStartStaysAReturn() async throws {
        let (rig, _) = try await lost(checksIdle: true)
        rig.nextSockets = [
            { FakeLiveSocket(greeting: HostFrames.entry(onlyIfIdle: true)) },
            { FakeLiveSocket(greeting: HostFrames.entry()) },
        ]
        let (_, task) = await refusedReturn(rig)
        await task.value

        XCTAssertEqual(rig.sockets.count, 3)
        XCTAssertEqual(rig.sockets[2].sent, [], "the flag is never sent where it is not advertised")
        XCTAssertEqual(rig.ends.last?.end.reason, .idleCheckUnsupported)
        XCTAssertEqual(rig.session.continuableConversationID, "js-1")
    }

    func testASecondStartOrAnEndDuringTheIdleCheckSendsNothingMore() async throws {
        let (rig, _) = try await lost(checksIdle: true)
        let (returning, task) = await refusedReturn(rig)
        let checked = await checkedSocket(rig, after: returning)

        await rig.start().value
        await drain()
        XCTAssertEqual(rig.sockets.count, 3, "a second tap changes nothing")
        XCTAssertEqual(checked.sent.count, 1)

        rig.call.hangUp()
        await task.value
        checked.push(HostFrames.ready(grant: "grant-2"))
        await drain()
        XCTAssertEqual(rig.session.phase, .ended)
        XCTAssertEqual(checked.sentTypes, ["jarvis.live.offer", "jarvis.live.end"])
        XCTAssertNil(rig.session.continuableConversationID, "Dan ended it")
        XCTAssertEqual(rig.sockets.count, 3)
    }

    func testAProviderFailureOnTheIdleCheckStaysAReturn() async throws {
        let (rig, _) = try await lost(checksIdle: true)
        let (returning, task) = await refusedReturn(rig)
        let checked = await checkedSocket(rig, after: returning)
        checked.push(HostFrames.refused("fallback", "provider_unavailable"))
        await task.value

        XCTAssertEqual(rig.session.resumableConversationID, "js-1")
        XCTAssertEqual(rig.sockets.count, 3)
    }

    func testAReturnAnotherCallTookThePlaceOfStaysAReturn() async throws {
        let (rig, _) = try await lost(checksIdle: false)
        let task = rig.start()
        let second = await rig.untilSocket(2)
        await rig.untilSent(1, on: second)
        second.push(HostFrames.refused("denied", "replaced"))
        await task.value

        XCTAssertEqual(rig.session.continuableConversationID, "js-1")
        XCTAssertEqual(rig.sockets.count, 2)
    }

    /// Everything that can happen to the checked offer before the call is established.
    private enum CheckedOutcome: CaseIterable {
        case occupied, unknown, replacedRefusal, replacedEnd, replacedWhileAnswering, providerFallback, sessionLost,
             stopping, stoppingClose, droppedBeforeReady, cannotConnect, olderHost, answerFails
    }

    func testNoFailureOfTheCheckedStartLetsTheNextStartReplaceACall() async throws {
        for outcome in CheckedOutcome.allCases {
            let (rig, id) = try await lost(checksIdle: true)
            let advertising = { FakeLiveSocket(greeting: HostFrames.entry(onlyIfIdle: true)) }
            switch outcome {
            case .cannotConnect:
                rig.nextSockets = [advertising, { FakeLiveSocket(greeting: nil, connectError: FakeLiveSocket.Dropped()) }]
            case .olderHost: rig.nextSockets = [advertising, { FakeLiveSocket(greeting: HostFrames.entry()) }]
            case .answerFails: rig.failsApply = true
            case .replacedWhileAnswering: rig.holdsApply = true
            default: break
            }
            let (returning, task) = await refusedReturn(rig)
            if outcome != .cannotConnect, outcome != .olderHost {
                let checked = await checkedSocket(rig, after: returning)
                switch outcome {
                case .occupied: checked.push(HostFrames.refused("denied", "call_active"))
                case .unknown: checked.push(HostFrames.refused("denied", "call_state_unknown"))
                case .replacedRefusal: checked.push(HostFrames.refused("denied", "replaced"))
                case .replacedEnd: checked.push(HostFrames.ended("replaced", session: nil, grant: nil))
                case .replacedWhileAnswering:
                    checked.push(HostFrames.ready(grant: "grant-2"))
                    await rig.until("the answer is being applied") { rig.media.isApplyPending }
                    checked.push(HostFrames.ended("replaced", grant: "grant-2"))
                    await drain()
                    rig.media.releaseApply()
                case .providerFallback: checked.push(HostFrames.refused("fallback", "provider_unavailable"))
                case .sessionLost: checked.push(HostFrames.ended("session_lost", session: nil, grant: nil))
                case .stopping: checked.push(HostFrames.ended("shutdown", session: nil, grant: nil))
                case .stoppingClose: checked.hostStops()
                case .droppedBeforeReady: checked.drop()
                case .answerFails: checked.push(HostFrames.ready(grant: "grant-2"))
                case .cannotConnect, .olderHost: break
                }
            }
            await task.value
            await drain()

            XCTAssertNotEqual(rig.session.phase, .live, "\(outcome)")
            XCTAssertEqual(rig.session.continuableConversationID, "js-1", "\(outcome)")
            XCTAssertEqual(rig.sockets.count, 3, "nothing starts by itself: \(outcome)")
            let typed = rig.sockets.flatMap(\.sentTypes).filter { $0 == "jarvis.voice.input_text" }
            XCTAssertEqual(typed.count, 1, "the press is sent once: \(outcome)")
            // The words are still with the call, or moved to Chat once.
            let moved = offered(rig)
            XCTAssertLessThanOrEqual(moved.count, 1, "\(outcome)")
            XCTAssertEqual(moved.first?.holds.map(\.clientMessageID) ?? rig.session.typedHolds.map(\.clientMessageID), [id], "\(outcome)")
            XCTAssertEqual(rig.session.draft, "and an aisle seat", "\(outcome)")

            moved.first.map { rig.session.confirmTypedHandoff($0.id) }
            rig.failsApply = false
            rig.holdsApply = false
            _ = rig.start()
            let next = await rig.untilSocket(4)
            await rig.untilSent(1, on: next)
            XCTAssertEqual(next.sentObject(0)["jarvisSessionId"] as? String, "js-1", "the next press is a return: \(outcome)")
            XCTAssertNil(next.sentObject(0)["onlyIfIdle"], "\(outcome)")
            rig.call.hangUp()
            await drain()
        }
    }

    func testOnlyAnEndDanMadeLetsTheNextStartBeANewCall() async throws {
        for (reason, continues) in [("session_lost", true), ("failed", true), ("shutdown", true), ("replaced", true),
                                    ("revoked", false), ("content", false), ("end", false)] {
            let rig = await EntryRig.live()
            rig.sockets[0].push(HostFrames.ended(reason))
            await rig.until("ended") { rig.session.phase == .ended }
            XCTAssertEqual(rig.session.continuableConversationID, continues ? "js-1" : nil, reason)

            _ = rig.start()
            let second = await rig.untilSocket(2)
            await rig.untilSent(1, on: second)
            XCTAssertEqual(second.sentObject(0)["jarvisSessionId"] as? String, continues ? "js-1" : nil, reason)
            rig.call.hangUp()
            await drain()
        }
        let rig = await EntryRig.live()
        rig.call.hangUp()
        XCTAssertNil(rig.session.continuableConversationID, "Dan's own End")
        await drain()
    }

    func testAHostShutdownAfterAMediaDropEndsTheWaitToReturnButALostSessionDoesNot() async {
        for (reason, framed) in [("session_lost", true), ("shutdown", true), ("shutdown", false), ("socket", false)] {
            let rig = await EntryRig.live()
            rig.session.setDraft("keep these words")
            rig.session.transportLost()
            switch reason {
            case "shutdown": stopService(rig.sockets[0], framed: framed)
            case "socket": rig.sockets[0].drop()
            default: rig.sockets[0].push(HostFrames.ended("session_lost"))
            }
            await drain()
            let final = reason == "shutdown"
            XCTAssertEqual(rig.session.resumableConversationID, final ? nil : "js-1", reason)
            XCTAssertEqual(rig.session.continuableConversationID, "js-1", reason)
            XCTAssertEqual(rig.events.filter { if case .typedHandoff = $0 { true } else { false } }.count, final ? 1 : 0, reason)
            XCTAssertEqual(rig.session.draft, "keep these words", reason)
            XCTAssertEqual(rig.sockets.count, 1, reason)
        }
    }

    func testAHostShutdownAnsweringAReturnEndsItForGood() async {
        for framed in [true, false] {
            let rig = await EntryRig.live()
            rig.session.setDraft("keep these words")
            rig.sockets[0].drop()
            await rig.until("ended") { rig.session.phase == .ended }

            let back = rig.start()
            let second = await rig.untilSocket(2)
            await rig.untilSent(1, on: second)
            stopService(second, framed: framed)
            await back.value

            XCTAssertEqual(rig.ends.last?.end.reconnectable, false, "framed \(framed)")
            XCTAssertEqual(rig.ends.last?.offer?.conversationID, "js-1")
            XCTAssertEqual(rig.ends.last?.offer?.handoff.text, "keep these words")
            XCTAssertNil(rig.session.resumableConversationID)
            XCTAssertEqual(rig.session.continuableConversationID, "js-1")
        }
    }

    func testAReturnThatOpensIntoAStoppingServiceEndsItForGood() async {
        let rig = await EntryRig.live()
        rig.session.setDraft("keep these words")
        rig.sockets[0].drop()
        await rig.until("ended") { rig.session.phase == .ended }
        rig.nextSockets = [{ FakeLiveSocket(greeting: nil, connectError: LiveHostStopping()) }]

        await rig.start().value

        XCTAssertEqual(rig.ends.last?.end.reason, "shutdown")
        XCTAssertEqual(rig.ends.last?.offer?.handoff.text, "keep these words")
        XCTAssertNil(rig.session.resumableConversationID)
        XCTAssertEqual(rig.session.continuableConversationID, "js-1")
    }

    func testAStoppingServiceHeardOnAnOldSocketLeavesALaterCallAlone() async {
        let rig = await EntryRig.live()
        // The first call's socket is still read while its hang-up is unanswered.
        rig.holdsHangupWait = true
        rig.call.hangUp()
        let task = rig.start()
        let second = await rig.untilSocket(2)
        await rig.untilSent(1, on: second)
        second.push(HostFrames.ready(session: "js-2", grant: "grant-2"))
        await task.value
        second.drop()
        await rig.until("dropped") { rig.session.phase == .ended }

        rig.sockets[0].push(HostFrames.ended("shutdown"))
        rig.sockets[0].hostStops()
        await drain()

        XCTAssertEqual(rig.session.resumableConversationID, "js-2", "the later call can still be returned to")
        XCTAssertFalse(rig.events.contains { if case .typedHandoff = $0 { true } else { false } })
        rig.releaseHangupWait()
    }

    func testAReplacedCallNeverReopensByItselfAndDansNextStartOnlyReturns() async {
        let rig = await EntryRig.live()
        rig.sockets[0].push(HostFrames.ended("replaced"))
        await rig.until("ended") { rig.session.phase == .ended }
        XCTAssertEqual(rig.ends.last?.end.reason, "replaced")
        XCTAssertEqual(rig.ends.last?.end.reconnectable, false)
        XCTAssertTrue(rig.media.isClosed)
        await drain()
        XCTAssertEqual(rig.sockets.count, 1, "a replaced call is never reopened")
        XCTAssertEqual(rig.medias.count, 1)

        // Dan's Start asks for the same conversation only while no call runs; the other call is never replaced.
        rig.checksIdle = true
        let (returning, task) = await refusedReturn(rig)
        XCTAssertEqual(returning.sentObject(0)["jarvisSessionId"] as? String, "js-1")
        let checked = await checkedSocket(rig, after: returning)
        XCTAssertEqual(checked.sentObject(0)["onlyIfIdle"] as? Bool, true)
        checked.push(HostFrames.refused("denied", "call_active"))
        await task.value
        XCTAssertEqual(rig.session.continuableConversationID, "js-1")
        XCTAssertEqual(rig.sockets.count, 3)

        // A new call replaced before it opened has no conversation to return to.
        let fresh = EntryRig()
        let starting = fresh.start()
        let socket = await fresh.untilSocket()
        await fresh.untilSent(1, on: socket)
        socket.push(HostFrames.refused("denied", "replaced"))
        await starting.value
        XCTAssertNil(fresh.session.continuableConversationID)
    }

    func testAnEndNamingAnotherGrantIsNotThisCallsEnd() async {
        let rig = await EntryRig.live()
        rig.sockets[0].push(HostFrames.ended("revoked", session: "js-0", grant: "grant-0"))
        await drain()
        XCTAssertEqual(rig.session.phase, .live)
        XCTAssertTrue(rig.ends.isEmpty)
    }

    // MARK: The socket drops

    func testASocketDropAfterSendKeepsThePressHeldAndOpensNothingAndCapturesNothing() async throws {
        let rig = await EntryRig.live()
        let socket = rig.sockets[0]
        let id = try await rig.press("no flights before 9", on: socket)
        let calls = rig.media.microphoneCalls

        socket.drop()
        await rig.until("the call ended") { rig.session.phase == .ended }
        let end = try XCTUnwrap(rig.ends.last)
        XCTAssertEqual(end.end.reason, .transportLost)
        XCTAssertTrue(end.end.reconnectable)
        XCTAssertNil(end.offer)
        XCTAssertEqual(rig.session.typedHolds.map(\.clientMessageID), [id], "no receipt: the press is still unresolved")
        XCTAssertEqual(rig.session.draft, "no flights before 9")

        await drain()
        XCTAssertEqual(rig.sockets.count, 1)
        XCTAssertEqual(rig.tokenReads, 1)
        XCTAssertEqual(rig.medias.count, 1, "no peer is made without Dan's own start")
        XCTAssertTrue(rig.media.isClosed)
        XCTAssertEqual(rig.media.microphoneCalls, calls, "a drop never touches capture again")
    }

    func testStartAgainAfterADropReturnsToTheSameConversationOnANewSocketAndKeepsThePress() async throws {
        let rig = await EntryRig.live()
        let first = rig.sockets[0]
        XCTAssertNil(first.sentObject(0)["jarvisSessionId"], "a new call names nothing")
        let id = try await rig.press("no flights before 9", on: first)
        first.drop()
        await rig.until("ended") { rig.session.phase == .ended }

        let task = rig.start()
        let second = await rig.untilSocket(2)
        await rig.untilSent(1, on: second)
        XCTAssertEqual(second.sentObject(0)["jarvisSessionId"] as? String, "js-1")
        XCTAssertEqual(second.subprotocols, ["jarvis.voice.v2", "jarvis.auth.\(EntryRig.token)"], "the token is read again")
        second.push(HostFrames.ready(grant: "grant-2"))
        await task.value

        XCTAssertEqual(rig.tokenReads, 2)
        XCTAssertEqual(rig.session.phase, .live)
        XCTAssertEqual(rig.session.binding?.sessionId, "js-1")
        XCTAssertEqual(rig.session.callGrantID, "grant-2")
        XCTAssertEqual(rig.session.typedHolds.map(\.clientMessageID), [id], "still unresolved, never sent again")
        XCTAssertEqual(rig.session.draft, "no flights before 9")
        XCTAssertEqual(second.sentTypes, ["jarvis.live.offer"])
        XCTAssertFalse(rig.events.contains { if case .typedHandoff = $0 { true } else { false } })

        second.push(HostFrames.broker("state", #""state":"listening""#))
        await rig.until("the earlier grant's frame is dropped") { rig.call.client.staleFrames == 1 }
        XCTAssertEqual(rig.session.phase, .live)
    }

    func testAReturnTheHostRefusesEndsTheSocketAndOffersThePressOnce() async throws {
        let rig = await EntryRig.live()
        let id = try await rig.press("no flights before 9", on: rig.sockets[0])
        rig.sockets[0].drop()
        await rig.until("ended") { rig.session.phase == .ended }

        let back = rig.start()
        let second = await rig.untilSocket(2)
        await rig.untilSent(1, on: second)
        second.push(HostFrames.refused("denied", "conversation_unavailable"))
        await back.value

        XCTAssertEqual(rig.ends.last?.end.reason, .conversationUnavailable)
        XCTAssertEqual(rig.ends.last?.end.reconnectable, false)
        XCTAssertEqual(rig.ends.last?.offer?.conversationID, "js-1")
        XCTAssertEqual(rig.ends.last?.offer?.holds.map(\.clientMessageID), [id])
        await rig.until("End and close") { second.closeCodes == [1000] }
        XCTAssertEqual(second.sentTypes, ["jarvis.live.offer", "jarvis.live.end"])
    }

    func testAReturnWhoseAnswerCannotBeAppliedDropsTheSocketWithoutEndSoTheHostKeepsIt() async {
        let rig = await EntryRig.live()
        rig.sockets[0].drop()
        await rig.until("ended") { rig.session.phase == .ended }

        rig.failsApply = true
        let back = rig.start()
        let second = await rig.untilSocket(2)
        await rig.untilSent(1, on: second)
        second.push(HostFrames.ready(grant: "grant-2"))
        await back.value

        await rig.until("closed") { second.closeCodes == [1000] }
        XCTAssertEqual(second.sentTypes, ["jarvis.live.offer"], "neither a hang-up nor End")
        XCTAssertEqual(rig.session.resumableConversationID, "js-1")
    }

    func testAPeerLossThenStartOnTheSameSocketIsAReconnectWithTheSameGrantAndANewEpoch() async throws {
        let rig = await EntryRig.live()
        let socket = rig.sockets[0]
        rig.session.transportLost()
        XCTAssertEqual(rig.ends.last?.end.reason, .transportLost)
        XCTAssertTrue(socket.isOpen, "a resumable end keeps the socket for Dan's own next call on it")
        XCTAssertTrue(socket.closeCodes.isEmpty)

        let task = rig.start()
        await rig.untilSent(2, on: socket)
        XCTAssertEqual(socket.sentTypes, ["jarvis.live.offer", "jarvis.live.offer"])
        socket.push(HostFrames.ready(epoch: 2))
        await task.value
        XCTAssertEqual(rig.session.phase, .live)
        XCTAssertEqual(rig.session.binding?.epoch, 2)
        XCTAssertEqual(rig.sockets.count, 1)
        XCTAssertEqual(rig.tokenReads, 1)

        rig.session.cutSpeech()
        await rig.untilSent(3, on: socket)
        XCTAssertEqual(socket.sentObject(2)["epoch"] as? Int, 2)
        XCTAssertEqual(socket.sentObject(2)["grantId"] as? String, "grant-1")
    }

    func testCancellingAReconnectSendsNoEndAndALateReadyIsHungUpUnderItsOwnEpoch() async {
        let rig = await EntryRig.live()
        let socket = rig.sockets[0]
        rig.session.transportLost()
        let task = rig.start()
        await rig.untilSent(2, on: socket)

        rig.call.hangUp()
        XCTAssertEqual(rig.session.phase, .ended)
        XCTAssertFalse(socket.sentTypes.contains("jarvis.live.end"), "End would end the call the host still keeps")
        XCTAssertTrue(socket.isOpen)

        // The offer stays unanswered until the host replies, so the connect only returns then.
        socket.push(HostFrames.ready(epoch: 2))
        await task.value
        await rig.untilSent(3, on: socket)
        let hangup = socket.sentObject(2)
        XCTAssertEqual(hangup["type"] as? String, "jarvis.live.hangup")
        XCTAssertEqual(hangup["epoch"] as? Int, 2)
        XCTAssertNil(hangup["requestId"])
        XCTAssertEqual(rig.session.phase, .ended)
        XCTAssertEqual(rig.medias.count, 2)
        XCTAssertTrue(rig.media.isClosed)
        XCTAssertFalse(rig.media.microphoneCalls.contains(true))
    }

    func testAbandoningAResumableEndClosesTheSocketWithEndAndOffersTheWordsButNeverWhileACallRuns() async {
        let rig = await EntryRig.live()
        let socket = rig.sockets[0]
        rig.session.setDraft("keep these words")
        rig.call.abandonResumption()
        await drain()
        XCTAssertTrue(socket.closeCodes.isEmpty, "a running call is not abandoned")

        rig.session.transportLost()
        XCTAssertTrue(rig.events.allSatisfy { if case .typedHandoff = $0 { false } else { true } })
        rig.call.abandonResumption()
        await rig.until("End and close") { socket.closeCodes == [1000] }
        XCTAssertEqual(socket.sentTypes.last, "jarvis.live.end")
        XCTAssertEqual(rig.events.filter { if case .typedHandoff = $0 { true } else { false } }.count, 1)
    }

    // MARK: Frames the phone must not trust

    func testFramesOfAnotherGrantAreDroppedAndCounted() async {
        let rig = await EntryRig.live()
        rig.sockets[0].push(HostFrames.broker("state", #""state":"listening""#, grant: "grant-old"))
        await rig.until("the stale frame is counted") { rig.call.client.staleFrames == 1 }
        XCTAssertEqual(rig.session.phase, .live)
    }

    func testAFrameTheHostWouldNeverSendClosesTheSocketAsLost() async {
        let rig = await EntryRig.live()
        rig.sockets[0].push("not json")
        await rig.until("the call ended") { rig.session.phase == .ended }
        XCTAssertEqual(rig.ends.last?.end.reason, .transportLost)
        await rig.until("the socket is closed") { rig.sockets[0].closeCodes == [1000] }
    }

    func testAnUnknownFrameTypeIsSkippedAndTheCallCarriesOn() async {
        let rig = await EntryRig.live()
        rig.sockets[0].push(#"{"type":"jarvis.live.something.new","x":1}"#)
        rig.sockets[0].push(#"{"type":"jarvis.voice.something.else"}"#)
        await drain()
        XCTAssertEqual(rig.session.phase, .live)
    }

    // MARK: Typed text and the apply window

    func testTypedFramesThatArriveWhileTheAnswerIsBeingAppliedAreKeptForThatCallOnly() async {
        let rig = EntryRig()
        rig.holdsApply = true
        let task = rig.start()
        let socket = await rig.untilSocket()
        await rig.untilSent(1, on: socket)
        socket.push(HostFrames.ready())
        await rig.until("the answer is being applied") { rig.media.isApplyPending }

        socket.push(HostFrames.typedReady())
        await drain()
        XCTAssertEqual(rig.session.phase, .connecting)
        XCTAssertFalse(rig.session.typed.isAvailable)

        rig.media.releaseApply()
        await task.value
        XCTAssertEqual(rig.session.phase, .live)
        XCTAssertTrue(rig.session.typed.isAvailable, "the announcement made during apply is delivered once the call is live")
    }

    func testMoreThanSixtyFourTypedFramesBeforeTheAnswerIsAppliedAreAllKeptAndDeliveredOnceLive() async {
        let rig = EntryRig()
        rig.holdsApply = true
        let task = rig.start()
        let socket = await rig.untilSocket()
        await rig.untilSent(1, on: socket)
        socket.push(HostFrames.ready())
        await rig.until("the answer is being applied") { rig.media.isApplyPending }

        // The announcement is the 101st typed frame the call is given while its answer is still being applied.
        for n in 0..<100 { socket.push(HostFrames.receipt("not-a-press-\(n)", "m\(n)")) }
        socket.push(HostFrames.typedReady())
        socket.push(HostFrames.broker("state", #""state":"listening""#, grant: "grant-old"))
        await rig.until("the reader has taken every frame") { rig.call.client.staleFrames == 1 }
        XCTAssertEqual(rig.session.phase, .connecting)
        XCTAssertFalse(rig.session.typed.isAvailable)

        rig.media.releaseApply()
        await task.value
        XCTAssertEqual(rig.session.phase, .live)
        XCTAssertTrue(rig.session.typed.isAvailable, "a late answer does not discard the frames that came before it")
        XCTAssertTrue(rig.session.typedHolds.isEmpty)
    }

    func testMoreThanSixtyFourBrokerFramesBeforeTheAnswerIsAppliedAreAllReadOnceLiveIncludingALateStopReceipt() async {
        let rig = EntryRig()
        rig.holdsApply = true
        let task = rig.start()
        let socket = await rig.untilSocket()
        await rig.untilSent(1, on: socket)
        socket.push(HostFrames.ready())
        await rig.until("the answer is being applied") { rig.media.isApplyPending }

        socket.push(HostFrames.broker("work.started", #""delegationId":"d1","callId":"c1","tool":"control_windows""#))
        for n in 0..<80 {
            socket.push(HostFrames.broker("work.started", #""delegationId":"f\#(n)","callId":"cf\#(n)","tool":"ask_jarvis""#))
        }
        socket.push(HostFrames.broker("work.effect", #""delegationId":"d1","callId":"c1","effect":"device_stopped","receiptId":"rcpt-1""#))
        socket.push(HostFrames.broker("state", #""state":"listening""#, grant: "grant-old"))
        await rig.until("the reader has taken every frame") { rig.call.client.staleFrames == 1 }
        XCTAssertTrue(rig.session.work.isEmpty, "nothing is read until the call is live")

        rig.media.releaseApply()
        await task.value
        XCTAssertEqual(rig.session.phase, .live)
        XCTAssertEqual(rig.session.work.count, 81)
        let windows = LiveWork(delegationId: "d1", callId: "c1", tool: "control_windows", epoch: 1)
        XCTAssertEqual(rig.session.deviceStopReceipt(of: windows), "rcpt-1", "the device's stop receipt was the 82nd frame")
    }

    func testATypedFrameStampedForAnotherGrantOrEpochIsNeverTakenByThisCallBeforeOrAfterItIsLive() async throws {
        let rig = EntryRig()
        rig.holdsApply = true
        let task = rig.start()
        let socket = await rig.untilSocket()
        await rig.untilSent(1, on: socket)
        socket.push(HostFrames.ready())
        await rig.until("the answer is being applied") { rig.media.isApplyPending }
        guard case let .typed(announcement) = try LiveEntryWire.decode(HostFrames.typedReady()) else { return XCTFail("not typed") }
        let strangers = [
            LiveEntryStamp(jarvisSessionId: "js-1", grantId: "grant-other", epoch: 1),
            LiveEntryStamp(jarvisSessionId: "js-1", grantId: "grant-1", epoch: 2),
            LiveEntryStamp(jarvisSessionId: "js-other", grantId: "grant-1", epoch: 1),
        ]

        for stranger in strangers { rig.call.client.onEvent?(.typed(announcement, stranger)) }
        rig.media.releaseApply()
        await task.value
        XCTAssertEqual(rig.session.phase, .live)
        XCTAssertFalse(rig.session.typed.isAvailable, "kept while connecting, and still refused once live")

        for stranger in strangers { rig.call.client.onEvent?(.typed(announcement, stranger)) }
        XCTAssertFalse(rig.session.typed.isAvailable)

        socket.push(HostFrames.typedReady())
        await rig.until("the host's own announcement") { rig.session.typed.isAvailable }
    }

    func testASocketLostWhileTheAnswerIsBeingAppliedEndsTheCallAsSoonAsItIsLive() async {
        let rig = EntryRig()
        rig.holdsApply = true
        let task = rig.start()
        let socket = await rig.untilSocket()
        await rig.untilSent(1, on: socket)
        socket.push(HostFrames.ready())
        await rig.until("the answer is being applied") { rig.media.isApplyPending }

        socket.drop()
        await drain()
        rig.media.releaseApply()
        await task.value
        XCTAssertEqual(rig.session.phase, .ended)
        XCTAssertEqual(rig.ends.map { $0.end.reason }, [.transportLost])
        XCTAssertTrue(rig.media.isClosed)
    }

    func testTypingBeforeTheHostAnnouncedItWritesNothing() async {
        let rig = await EntryRig.live()
        rig.session.setDraft("hello")
        XCTAssertNil(rig.session.sendTyped())
        await drain()
        XCTAssertEqual(rig.sockets[0].sentTypes, ["jarvis.live.offer"])
    }

    // MARK: Typed presses across calls

    private func handoffs(_ rig: EntryRig) -> [LiveTypedHandoffOffer] {
        rig.events.compactMap { if case let .typedHandoff(offer) = $0 { offer } else { nil } }
    }

    func testAReceiptDuringASameSocketReofferLeavesThePressUnresolvedUnderItsOwnConversationAndNothingIsResent() async throws {
        let rig = await EntryRig.live()
        let socket = rig.sockets[0]
        let id = try await rig.press("book the 9:05", on: socket)
        rig.session.transportLost()
        rig.session.setDraft("and a window seat")

        let task = rig.start()
        await rig.untilSent(3, on: socket)
        XCTAssertEqual(socket.sentTypes, ["jarvis.live.offer", "jarvis.voice.input_text", "jarvis.live.offer"])

        // The call that took the press is over: its receipt in the re-offer window is not read by the call being answered.
        socket.push(HostFrames.receipt(id, "m-1"))
        socket.push(HostFrames.broker("state", #""state":"listening""#, grant: "grant-old"))
        await rig.until("the reader has taken both frames") { rig.call.client.staleFrames == 1 }
        socket.push(HostFrames.ready(epoch: 2))
        await task.value
        socket.push(HostFrames.typedReady())
        await rig.until("typing announced on the new epoch") { rig.session.typed.isAvailable }
        socket.push(HostFrames.receipt(id, "m-1"))
        socket.push(HostFrames.broker("state", #""state":"listening""#, grant: "grant-old"))
        await rig.until("the reader has taken both frames again") { rig.call.client.staleFrames == 2 }

        XCTAssertEqual(rig.session.binding?.epoch, 2)
        XCTAssertEqual(rig.session.typedHolds.map(\.clientMessageID), [id], "the press stays held under the call that made it")
        XCTAssertEqual(rig.session.typedHolds.first?.conversationID, "js-1")
        XCTAssertEqual(rig.session.draft, "and a window seat")
        XCTAssertTrue(rig.typedSaved.isEmpty, "a receipt nobody read is not a save")
        XCTAssertEqual(socket.sentTypes, ["jarvis.live.offer", "jarvis.voice.input_text", "jarvis.live.offer"], "nothing was resent")

        // Only the owner's History, with the root the server stored it under, settles that press. Newer words stay.
        let proof = LiveTypedProof(
            owner: "owner-1", conversationID: "js-1", clientMessageID: id, messageID: "m-9", sourceTurnID: "turn-9", epoch: 7)
        XCTAssertTrue(rig.session.reconcileTyped(proof))
        XCTAssertTrue(rig.session.typedHolds.isEmpty)
        XCTAssertEqual(rig.typedSaved.count, 1)
        XCTAssertEqual(rig.session.draft, "and a window seat", "the newer edit is not the press that was stored")

        let next = try XCTUnwrap(rig.session.sendTyped())
        XCTAssertNotEqual(next, id)
        await rig.untilSent(4, on: socket)
        XCTAssertEqual(socket.sentObject(3)["clientMessageId"] as? String, next)
        XCTAssertEqual(socket.sentTypes.filter { $0 == "jarvis.voice.input_text" }.count, 2, "one frame per press, never a resend")
    }

    func testAFinalTransportLossKeepsTheNewDraftAndTheUncertainPressAndOffersThemOnceOnlyWhenDanLeaves() async throws {
        let rig = await EntryRig.live()
        let socket = rig.sockets[0]
        let id = try await rig.press("book the 9:05", on: socket)
        rig.session.setDraft("and a window seat")

        socket.drop()
        await rig.until("the call ended") { rig.session.phase == .ended }
        XCTAssertEqual(rig.ends.last?.end.reason, .transportLost)
        XCTAssertNil(rig.ends.last?.offer, "a resumable loss offers nothing yet")
        XCTAssertEqual(rig.session.typedHolds.map(\.clientMessageID), [id])
        XCTAssertEqual(rig.session.draft, "and a window seat")
        XCTAssertTrue(handoffs(rig).isEmpty)

        rig.call.abandonResumption()
        let offer = try XCTUnwrap(handoffs(rig).first)
        XCTAssertEqual(handoffs(rig).count, 1)
        XCTAssertEqual(offer.conversationID, "js-1", "the press goes to the conversation it was made in")
        XCTAssertEqual(offer.holds.map(\.clientMessageID), [id])
        XCTAssertEqual(offer.handoff.text, "and a window seat", "the newer words are the box's; the press travels as its own")

        rig.call.abandonResumption()
        await drain()
        XCTAssertEqual(handoffs(rig).count, 1, "abandoning twice offers nothing twice")
        XCTAssertEqual(rig.sockets.count, 1, "a final loss never reopens on its own")
        XCTAssertEqual(rig.tokenReads, 1)
        XCTAssertEqual(socket.sentTypes.filter { $0 == "jarvis.live.offer" }.count, 1)
        XCTAssertEqual(socket.sentTypes.filter { $0 == "jarvis.voice.input_text" }.count, 1, "no automatic resend")
    }

    func testARevokedGrantIsNotCarriedIntoTheNextCallWhichIsANewSocketANewConversationAndANewGrant() async throws {
        let rig = await EntryRig.live()
        let first = rig.sockets[0]
        XCTAssertEqual(rig.session.callGrantID, "grant-1")

        first.push(HostFrames.ended("revoked"))
        await rig.until("the call ended") { rig.session.phase == .ended }
        XCTAssertNil(rig.session.callGrantID, "a revoked grant is not kept")

        let task = rig.start()
        let second = await rig.untilSocket(2)
        await rig.untilSent(1, on: second)
        second.push(HostFrames.ready(session: "js-2", grant: "grant-2"))
        await task.value
        XCTAssertEqual(rig.tokenReads, 2)
        XCTAssertEqual(rig.session.callGrantID, "grant-2")
        XCTAssertEqual(rig.session.binding?.sessionId, "js-2")

        rig.session.cutSpeech()
        await rig.untilSent(2, on: second)
        XCTAssertEqual(second.sentObject(1)["grantId"] as? String, "grant-2")
        XCTAssertEqual(second.sentObject(1)["jarvisSessionId"] as? String, "js-2")

        second.push(HostFrames.broker("state", #""state":"listening""#, session: "js-1", grant: "grant-1"))
        await rig.until("the revoked grant's frame is dropped") { rig.call.client.staleFrames == 1 }
        XCTAssertEqual(rig.session.phase, .live)
        XCTAssertTrue(first.sentTypes.allSatisfy { $0 != "jarvis.live.stop" }, "nothing more went out on the revoked call's socket")
    }

    func testAnotherAccountsCallStartsCleanOnItsOwnSocketAndTokenAndTheFirstAccountsWordsGoToTheirOwnChat() async throws {
        let old = await EntryRig.live()
        let oldSocket = old.sockets[0]
        let id = try await old.press("book the 9:05", on: oldSocket)
        old.session.setDraft("and a window seat")
        old.call.hangUp()
        await old.until("the first call is closed") { oldSocket.closeCodes == [1000] }
        let offer = try XCTUnwrap(old.ends.last?.offer ?? handoffs(old).last)
        XCTAssertEqual(offer.conversationID, "js-1")
        XCTAssertEqual(offer.holds.map(\.clientMessageID), [id])

        let fresh = EntryRig(owner: "owner-2", epoch: 8)
        fresh.token = { "other-owner-token.Qq4-1" }
        let task = fresh.start()
        let socket = await fresh.untilSocket()
        await fresh.untilSent(1, on: socket)
        XCTAssertEqual(socket.subprotocols, ["jarvis.voice.v2", "jarvis.auth.other-owner-token.Qq4-1"])
        socket.push(HostFrames.ready(session: "js-9", grant: "grant-9"))
        await task.value

        XCTAssertEqual(fresh.session.phase, .live)
        XCTAssertEqual(fresh.session.draft, "", "the first account's words never reach the second account's box")
        XCTAssertTrue(fresh.session.typedHolds.isEmpty)
        let proof = LiveTypedProof(
            owner: "owner-1", conversationID: "js-1", clientMessageID: id, messageID: "m-9", sourceTurnID: "turn-9", epoch: 7)
        XCTAssertFalse(fresh.session.reconcileTyped(proof), "another account's proof settles nothing here")
        XCTAssertEqual(old.sockets.count, 1)
    }

    func testAnAcceptanceOfAnEarlierPressNeitherSettlesNorEndsTheTimerOfTheNewerOne() async throws {
        let rig = await EntryRig.live()
        let socket = rig.sockets[0]
        let a = try await rig.press("book the 9:05", on: socket)
        rig.session.typedReceiptTimedOut(a)
        let b = try await rig.press("and a window seat", on: socket)
        XCTAssertNotEqual(a, b)
        XCTAssertEqual(rig.session.typedPendingMessageID, b)

        socket.push(HostFrames.receipt(a, "m-a"))
        await rig.until("the earlier press is stored") { rig.session.typedHolds.map(\.clientMessageID) == [b] }
        XCTAssertEqual(rig.session.typedPendingMessageID, b, "the host's timer belongs to the newer press")
        XCTAssertEqual(rig.session.draft, "and a window seat", "the newer words stay")
        XCTAssertEqual(rig.typedSaved.count, 1)

        socket.push(HostFrames.receipt(b, "m-b"))
        await rig.until("the newer press is stored") { rig.session.typedHolds.isEmpty }
        XCTAssertNil(rig.session.typedPendingMessageID)
        XCTAssertEqual(rig.session.draft, "")
        XCTAssertEqual(rig.session.typedSpeech(messageID: "m-b"), .unknown, "stored says nothing of speech")
    }

    #if JARVISCORE_MICROPHONE_CLAIM
    func testTheMicrophoneClaimIsWrittenOnlyWhenTheHostAdvertisedItAndCaptureIsHeld() async throws {
        let rig = await EntryRig.live()
        let socket = rig.sockets[0]
        // One press waits for its receipt at a time, so each is answered before the next.
        func settle(_ id: String, _ messageID: String) async {
            socket.push(HostFrames.receipt(id, messageID))
            await rig.until("the receipt settles the press") { rig.session.typedHolds.isEmpty }
        }
        socket.push(HostFrames.typedReady(acceptsMicrophoneSuspended: false))
        await rig.until("typing announced") { rig.session.typed.isAvailable }
        rig.session.setAudioInterrupted(true)
        await settle(try await rig.press("held but not advertised", on: socket), "m1")
        XCTAssertNil(socket.sentObject(socket.sent.count - 1)["microphoneSuspended"])

        socket.push(HostFrames.typedReady(acceptsMicrophoneSuspended: true))
        await drain()
        rig.session.setAudioInterrupted(false)
        await settle(try await rig.press("advertised, capture running", on: socket), "m2")
        XCTAssertNil(socket.sentObject(socket.sent.count - 1)["microphoneSuspended"])
        rig.session.setAudioInterrupted(true)
        _ = try await rig.press("advertised and held", on: socket)
        XCTAssertEqual(socket.sentObject(socket.sent.count - 1)["microphoneSuspended"] as? Bool, true)
    }
    #endif

    // MARK: The client on its own

    func testAnOfferOverTheHostsOwnCapOrASecondConnectIsRefusedLocallyAndNothingIsWritten() async {
        let socket = FakeLiveSocket(greeting: HostFrames.entry(max: 100))
        let client = LiveEntryClient(baseURL: EntryRig.base, token: { EntryRig.token }, transport: { socket })

        let tooBig = await client.connect(offerSDP: String(repeating: "a", count: 101))
        XCTAssertEqual(tooBig, .denied(.invalidOffer))
        XCTAssertTrue(socket.sent.isEmpty)

        let first = Task { await client.connect(offerSDP: "v=0") }
        await eventually("the offer is written") { socket.sent.count == 1 }
        let second = await client.connect(offerSDP: "v=0")
        XCTAssertEqual(second, .denied(.invalidOffer), "the next offer waits until the last one was answered")
        XCTAssertEqual(socket.sent.count, 1)

        socket.push(HostFrames.refused("denied", "invalid_offer"))
        let answered = await first.value
        XCTAssertEqual(answered, .denied(.invalidOffer))
        XCTAssertTrue(socket.closeCodes.isEmpty, "a denial leaves the entry open for a corrected offer")
        client.release()
    }

    // MARK: The opening handshake

    /// The host speaks first, so its entry frame can arrive before the pong, and URLSession hands a pong over only while a
    /// receive is outstanding, which that frame has just spent. The socket is open all the same, and the reader still gets
    /// the frame that proved it.
    func testTheSocketIsOpenOnTheHostsFirstFrameEvenWhenThePongNeverComes() async throws {
        let first = Task<String, any Error> { "entry" }
        try await LiveOpenProof.wait(firstFrame: first, ping: { _ in }, timeout: .seconds(5))
        let entry = try await first.value
        XCTAssertEqual(entry, "entry")
    }

    func testTheSocketIsOpenOnThePongWhenTheHostIsSilentAndNotOpenWhenItFailed() async throws {
        let silent = Task<String, any Error> {
            try await Task.sleep(for: .seconds(60))
            return "late"
        }
        defer { silent.cancel() }
        try await LiveOpenProof.wait(firstFrame: silent, ping: { pong in pong(nil) }, timeout: .seconds(5))

        struct Refused: Error {}
        let broken = Task<String, any Error> { throw Refused() }
        do {
            try await LiveOpenProof.wait(firstFrame: broken, ping: { _ in }, timeout: .seconds(5))
            XCTFail("a socket that failed is not open")
        } catch is Refused {}
    }

    // MARK: What the phone reads

    func testTheHostsOwnFramesDecodeAndAnythingElseIsIgnoredNotTrusted() throws {
        XCTAssertEqual(
            try LiveEntryWire.decode(HostFrames.entry()),
            .entry(scope: "iphone", maxSdpChars: 65_536, shares: [], reservesVideo: false))
        XCTAssertEqual(
            try LiveEntryWire.decode(HostFrames.entry(shares: ["camera", "screen", "mic"])),
            .entry(scope: "iphone", maxSdpChars: 65_536, shares: [.camera, .screen], reservesVideo: false),
            "a source this build does not know is not one it can declare")
        XCTAssertEqual(
            try LiveEntryWire.decode(HostFrames.entry(shares: ["camera", "screen"], reserveVideo: true)),
            .entry(scope: "iphone", maxSdpChars: 65_536, shares: [.camera, .screen], reservesVideo: true))
        XCTAssertEqual(
            try LiveEntryWire.decode(HostFrames.entry(shares: ["camera", "screen"], reserveVideo: false)),
            .entry(scope: "iphone", maxSdpChars: 65_536, shares: [.camera, .screen], reservesVideo: false),
            "only an advertised reservation is offered")
        XCTAssertEqual(try LiveEntryWire.decode(HostFrames.refused("fallback", "create_failed")), .refused(.fallback, reason: "create_failed"))
        XCTAssertEqual(
            try LiveEntryWire.decode(HostFrames.entry(homeBriefing: 1)),
            .entry(scope: "iphone", maxSdpChars: 65_536, shares: [], reservesVideo: false, homeBriefing: true))
        for version in [0, 2] {
            XCTAssertEqual(
                try LiveEntryWire.decode(HostFrames.entry(homeBriefing: version)),
                .entry(scope: "iphone", maxSdpChars: 65_536, shares: [], reservesVideo: false, homeBriefing: false),
                "only version 1 is a contract this phone speaks")
        }
        XCTAssertEqual(
            try LiveEntryWire.decode(#"{"type":"jarvis.voice.home_briefing","status":"stale"}"#), .typed(.homeBriefing(.stale)))
        XCTAssertEqual(
            try LiveEntryWire.decode(#"{"type":"jarvis.voice.home_briefing","status":"later"}"#),
            .ignored(type: "jarvis.voice.home_briefing"), "a status this phone does not know is not rendered as a notice")
        XCTAssertEqual(
            try LiveEntryWire.decode(HostFrames.ended("end", session: nil, grant: nil)),
            .ended(reason: "end", jarvisSessionId: nil, grantId: nil))
        XCTAssertEqual(
            try LiveEntryWire.decode(HostFrames.ended("revoked")),
            .ended(reason: .revoked, jarvisSessionId: "js-1", grantId: "grant-1"))
        guard case let .ready(ready) = try LiveEntryWire.decode(HostFrames.ready(video: true)) else { return XCTFail("not ready") }
        XCTAssertEqual(ready.grantId, "grant-1")
        XCTAssertTrue(ready.video)
        guard case let .typed(message) = try LiveEntryWire.decode(HostFrames.receipt("c1")) else { return XCTFail("not typed") }
        XCTAssertEqual(message.typedReadyMaxChars, nil)
        XCTAssertEqual(try LiveEntryWire.decode(#"{"type":"jarvis.live.future"}"#), .ignored(type: "jarvis.live.future"))
        XCTAssertEqual(try LiveEntryWire.decode(#"{"type":"oai.event"}"#), .ignored(type: "oai.event"))
        // A broker frame with no grant is never trusted.
        XCTAssertEqual(try LiveEntryWire.decode(#"{"type":"jarvis.live.state","state":"x"}"#), .ignored(type: "jarvis.live.state"))

        for bad in [
            "", "not json", "[]", #"{"type":3}"#,
            #"{"type":"jarvis.live.entry","experimental":false,"scope":"iphone","maxSdpChars":10}"#,
            #"{"type":"jarvis.live.entry","experimental":true,"scope":"iphone","maxSdpChars":0}"#,
            #"{"type":"jarvis.live.ready","jarvisSessionId":"js-1","epoch":1}"#,
            String(repeating: "a", count: LiveEntryWire.maxInboundBytes + 1),
        ] {
            XCTAssertThrowsError(try LiveEntryWire.decode(bad), "\(bad.prefix(40))")
        }
    }

    func testTheEndpointIsVoicesOwnWithLiveAppendedAndTheTokenGrammarIsVoicesOwn() throws {
        XCTAssertEqual(
            try LiveEntryEndpoint.url(baseURL: URL(string: "http://127.0.0.1:8080")!).absoluteString,
            "ws://127.0.0.1:8080/voice/live?scope=iphone")
        XCTAssertThrowsError(try LiveEntryEndpoint.url(baseURL: URL(string: "https://jarvis.example.test/?token=x")!))
        XCTAssertThrowsError(try LiveEntryEndpoint.url(baseURL: URL(string: "ftp://jarvis.example.test")!))
        XCTAssertEqual(try LiveEntryEndpoint.subprotocols(token: "js.abc-_~123"), ["jarvis.voice.v2", "jarvis.auth.js.abc-_~123"])
        for bad in ["", "a b", "a,b", "a;b", "é", "a\nb", String(repeating: "x", count: 2_049)] {
            XCTAssertThrowsError(try LiveEntryEndpoint.subprotocols(token: bad))
        }
        XCTAssertEqual(LiveHostInputs.eventChannelLabel, "oai-events")
    }
}
