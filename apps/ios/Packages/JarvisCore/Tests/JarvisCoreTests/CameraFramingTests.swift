import Foundation
import XCTest
@testable import JarvisCore

final class CameraFramingTests: XCTestCase {
    private func zooms(_ camera: CameraZoom) -> [Double] { camera.steps.map(\.zoom) }

    /// A three-lens Pro Max: ultra-wide, wide at factor 2 and a 5× telephoto at factor 10.
    private let pro = CameraZoom(minimumFactor: 1, maximumFactor: 123, multiplier: 0.5, switchOverFactors: [2, 10])

    func testAProMaxOffersItsLensesAndTheTwoTimesCrop() {
        XCTAssertEqual(zooms(pro), [0.5, 1, 2, 5])
        XCTAssertEqual(pro.steps.map(\.isLens), [true, true, false, true])
        XCTAssertEqual(pro.maximum, 10)
        // 1× on the screen is the wide lens, factor 2 on the device.
        XCTAssertEqual(pro.factor(for: 1), 2)
        XCTAssertEqual(pro.factor(for: pro.clamped(0.1)), 1)
        XCTAssertEqual(pro.factor(for: pro.clamped(40)), 20)
        XCTAssertEqual(pro.zoom(forFactor: 10), 5)
    }

    func testOtherPhonesOfferOnlyWhatTheirLensesCanCarry() {
        // Three times telephoto: it is a choice of its own, and 5× is a modest crop of it.
        let fifteenPro = CameraZoom(minimumFactor: 1, maximumFactor: 100, multiplier: 0.5, switchOverFactors: [2, 6])
        XCTAssertEqual(zooms(fifteenPro), [0.5, 1, 2, 3, 5])
        // Ultra-wide and wide only: 5× would be five times a crop, so it is not offered.
        let dualWide = CameraZoom(minimumFactor: 1, maximumFactor: 100, multiplier: 0.5, switchOverFactors: [2])
        XCTAssertEqual(zooms(dualWide), [0.5, 1, 2])
        XCTAssertEqual(dualWide.maximum, 6)
        // One lens, as the front camera has: no .5, and 2× is a crop.
        let front = CameraZoom(minimumFactor: 1, maximumFactor: 16, multiplier: 1, switchOverFactors: [])
        XCTAssertEqual(zooms(front), [1, 2])
        XCTAssertEqual(front.steps.map(\.isLens), [true, false])
        // A format that cannot zoom offers one framing, so no selector.
        let fixed = CameraZoom(minimumFactor: 1, maximumFactor: 1, multiplier: 1, switchOverFactors: [])
        XCTAssertEqual(zooms(fixed), [1])
    }

    func testTheLabelAndSelectionFollowWhatIsFramed() {
        XCTAssertEqual(CameraZoom.label(0.5), ".5")
        XCTAssertEqual(CameraZoom.label(1), "1")
        XCTAssertEqual(CameraZoom.label(1.96), "1.9")
        XCTAssertEqual(CameraZoom.label(4.999999), "5")
        // Between steps the reached one stays chosen and reads the current zoom, never the next step early.
        XCTAssertEqual(pro.selectedStep(at: 1.96)?.zoom, 1)
        XCTAssertEqual(pro.selectedStep(at: 1.999999)?.zoom, 2)
        XCTAssertEqual(pro.selectedStep(at: 0.7)?.zoom, 0.5)
        XCTAssertEqual(pro.selectedStep(at: 8)?.zoom, 5)
        XCTAssertTrue(pro.isLensFraming(5))
        XCTAssertFalse(pro.isLensFraming(2))
        XCTAssertFalse(pro.isLensFraming(1.4))
        XCTAssertEqual(pro.step(after: 1)?.zoom, 2)
        XCTAssertEqual(pro.step(after: 1.4)?.zoom, 2)
        XCTAssertEqual(pro.step(after: 5)?.zoom, 0.5)
    }

    func testFramesAreHeldUntilTheChosenZoomIsReallyApplied() {
        var gate = CameraZoomGate()
        gate.request(5)
        XCTAssertFalse(gate.admits(factor: 2, at: 10))
        // The camera could not be configured: it still frames wider, so nothing goes and the choice stays.
        gate.applied(factor: nil, at: 20)
        XCTAssertTrue(gate.isHeld)
        XCTAssertFalse(gate.admits(factor: 2, at: 30))
        XCTAssertEqual(gate.requested, 5)
        gate.applied(factor: 10, at: 40)
        // A frame captured before the zoom took is still on its way.
        XCTAssertFalse(gate.admits(factor: 10, at: 40))
        XCTAssertTrue(gate.admits(factor: 10, at: 41))
        // A new choice holds again until it too is applied.
        gate.request(2)
        XCTAssertFalse(gate.admits(factor: 10, at: 50))
        gate.applied(factor: 4, at: 60)
        XCTAssertTrue(gate.admits(factor: 4, at: 61))
    }

    func testAChosenZoomTheCameraCannotFrameIsNeverSwappedForAWiderOne() {
        // 5× was chosen; reopened, or on another format, the camera reaches 2×.
        let limited = CameraZoom(minimumFactor: 1, maximumFactor: 4, multiplier: 0.5, switchOverFactors: [2])
        XCTAssertNil(limited.factor(for: 5))
        let held = CameraFraming(range: limited, zoom: 1, requested: 5)
        XCTAssertEqual(held.unavailable, 5)
        // Choosing one it offers, or the 5× coming back, ends it.
        XCTAssertNil(CameraFraming(range: limited, zoom: 2, requested: 2).unavailable)
        XCTAssertNil(CameraFraming(range: pro, zoom: 5, requested: 5).unavailable)
        XCTAssertEqual(pro.factor(for: 5), 10)
    }

    func testAFailedSwitchKeepsBothTheSideAndTheZoom() {
        var camera = CameraSelection(side: "rear")
        camera.choose(zoom: 5)
        camera.switching(to: "front")
        XCTAssertEqual(camera.target.side, "front")
        XCTAssertEqual(camera.target.zoom, 1)
        camera.failed()
        // A restart opens what was running, not the other side and not a wider rear view.
        XCTAssertEqual(camera.target.side, "rear")
        XCTAssertEqual(camera.target.zoom, 5)

        camera.switching(to: "front")
        camera.started()
        XCTAssertEqual(camera.running.side, "front")
        XCTAssertEqual(camera.running.zoom, 1)
    }

    func testACameraThatIsOnKeepsItsPictureAndStop() {
        // A switch that failed with the old camera still sending, and a lost connection.
        XCTAssertEqual(
            VoiceVideoMode.showing(isSharing: true, isHidden: false, isExpanded: false, isUnavailable: true), .small)
        XCTAssertEqual(
            VoiceVideoMode.showing(isSharing: true, isHidden: false, isExpanded: true, isRecovering: true), .expanded)
        XCTAssertEqual(
            VoiceVideoMode.showing(isSharing: true, isHidden: false, isExpanded: false, isStarting: true), .small)
        XCTAssertEqual(
            VoiceVideoMode.showing(isSharing: true, isHidden: true, isExpanded: true), VoiceVideoMode.none)
        // Only a camera that is off says it is unavailable.
        XCTAssertEqual(
            VoiceVideoMode.showing(isSharing: false, isHidden: false, isExpanded: false, isUnavailable: true),
            .unavailable)
    }

    func testAZoomTheCameraKeepsRefusingPausesVideoAndSaysSoUntilItRecoversOrDanActs() {
        let second = CameraZoomGate.stallAfter
        var gate = CameraZoomGate()
        gate.applied(factor: 2, at: 0)
        // A supported choice the camera cannot be configured for, asked again with every frame.
        gate.request(2)
        for time in [10, 10 + second / 2, 10 + second] {
            XCTAssertFalse(gate.admits(factor: 2, at: time))
            gate.applied(factor: nil, at: time)
        }
        // Quiet while it may still be ordinary setup, then told with the zoom that was chosen.
        XCTAssertNil(gate.stalled(at: 10 + second / 2))
        XCTAssertEqual(gate.stalled(at: 10 + second), 2)
        XCTAssertFalse(gate.admits(factor: 4, at: 20 + second))
        XCTAssertTrue(CameraFraming(range: pro, zoom: 1, requested: 2, stalled: 2).isPaused)

        var recovered = gate
        recovered.applied(factor: 4, at: 30 + second)
        XCTAssertNil(recovered.stalled(at: 40 + 2 * second))
        XCTAssertTrue(recovered.admits(factor: 4, at: 40 + second))

        var chosenAgain = gate
        chosenAgain.request(1)
        XCTAssertNil(chosenAgain.stalled(at: 40 + 2 * second))
        chosenAgain.applied(factor: nil, at: 40 + 2 * second)
        XCTAssertNil(chosenAgain.stalled(at: 41 + 2 * second))

        var interrupted = gate
        interrupted.hold()
        XCTAssertNil(interrupted.stalled(at: 40 + 2 * second))
    }

    func testATappedZoomIsAskedForExactlyAndOnlyAPinchStaysInRange() {
        // The 5× on screen is gone by the time the tap arrives: the camera now reaches 2×.
        let limited = CameraZoom(minimumFactor: 1, maximumFactor: 4, multiplier: 0.5, switchOverFactors: [2])
        XCTAssertEqual(CameraZoomChoice.step(5).zoom(in: limited, held: false), 5)
        XCTAssertEqual(CameraZoomChoice.step(5).zoom(in: limited, held: true), 5)
        XCTAssertEqual(CameraZoomChoice.pinch(5).zoom(in: limited, held: false), 2)
        // A pinch never ends a pause.
        XCTAssertNil(CameraZoomChoice.pinch(1.2).zoom(in: limited, held: true))
        let framing = CameraFraming(range: limited, zoom: 1, requested: 5)
        XCTAssertEqual(framing.unavailable, 5)
        XCTAssertEqual(framing.chosen, 5)
    }

    func testTheSmallPreviewNeverPicksAZoomInPlaceOfTheChosenOne() {
        // 5× was chosen and the camera now reaches 2×: the warning only opens the named choices.
        let limited = CameraZoom(minimumFactor: 1, maximumFactor: 4, multiplier: 0.5, switchOverFactors: [2])
        XCTAssertEqual(CameraFraming(range: limited, zoom: 1, requested: 5).compactTap, .showChoices)
        // A refused choice is asked for again as it was, not stepped on.
        XCTAssertEqual(CameraFraming(range: pro, zoom: 1, requested: 2, stalled: 2).compactTap, .select(2))
        XCTAssertEqual(CameraFraming(range: pro, zoom: 1, requested: 1).compactTap, .select(2))
        // A camera that only frames 1× still names it while it cannot frame the chosen zoom.
        let fixed = CameraZoom(minimumFactor: 1, maximumFactor: 1, multiplier: 1, switchOverFactors: [])
        XCTAssertTrue(CameraFraming(range: fixed, zoom: 1, requested: 2).hasZoomChoice)
        XCTAssertFalse(CameraFraming(range: fixed, zoom: 1, requested: 1).hasZoomChoice)
    }

    func testAKeptPictureNeverOutlivesTheFramingItWasTakenAt() {
        let old = Data([1])
        var gate = CameraZoomGate(requested: 5)
        gate.applied(factor: 10, at: 0)
        gate.keep(old, factor: 10)
        XCTAssertEqual(gate.picture(factor: 10)?.jpeg, old)

        // A frame finds the camera moved: the picture is gone for good, even once the framing is back.
        var moved = gate
        XCTAssertFalse(moved.admits(factor: 4, at: 1))
        XCTAssertNil(moved.picture(factor: 10))
        moved.applied(factor: 10, at: 2)
        XCTAssertNil(moved.picture(factor: 10))
        moved.keep(Data([2]), factor: 10)
        XCTAssertEqual(moved.picture(factor: 10)?.jpeg, Data([2]))

        // Moved with no frame to notice it, or while the next picture was being encoded.
        var unseen = gate
        XCTAssertNil(unseen.picture(factor: 4))
        XCTAssertTrue(unseen.isHeld)
        var encoding = gate
        encoding.keep(Data([2]), factor: 4)
        XCTAssertNil(encoding.picture(factor: 10))

        for hold in [
            { (gate: inout CameraZoomGate) in gate.hold() },
            { gate in gate.request(2) },
            { gate in gate.applied(factor: nil, at: 3) },
        ] {
            var held = gate
            hold(&held)
            XCTAssertNil(held.picture(factor: 10))
        }
        var stopped = gate
        XCTAssertNil(stopped.picture(factor: nil))
        XCTAssertNil(stopped.picture(factor: 10))
    }

    func testTheRepeatedCameraFrameStopsWhileHeldAndResumesWithAFreshOne() async {
        final class Camera: @unchecked Sendable {
            var gate = CameraZoomGate()
            var factor = 10.0
            var ticks = 0
            var posted: [Data] = []
        }
        let camera = Camera()
        camera.gate.applied(factor: 10, at: 0)
        camera.gate.keep(Data([1]), factor: 10)
        _ = await LiveFrameStreamer(
            source: .camera,
            capture: { camera.gate.picture(factor: camera.factor)?.jpeg },
            post: {
                camera.posted.append($0)
                return .accepted
            },
            sleep: { _ in
                camera.ticks += 1
                switch camera.ticks {
                case 2: camera.factor = 4
                case 4:
                    camera.factor = 10
                    camera.gate.applied(factor: 10, at: 1)
                case 6: camera.gate.keep(Data([2]), factor: 10)
                case 8: throw CancellationError()
                default: break
                }
            }
        ).run()
        XCTAssertEqual(camera.posted, [Data([1]), Data([1]), Data([2]), Data([2])])
    }

    func testAZoomIsReadAndSetUnderOneLockAndNothingElsePassesForIt() {
        let lens = FakeLens()
        XCTAssertEqual(lens.applyZoom(5), 10)
        XCTAssertFalse(lens.isLocked)

        // 5× was on screen; the camera narrows while its configuration is being taken.
        let narrowed = FakeLens()
        narrowed.whenLocked = { [unowned narrowed] in narrowed.maxAvailableVideoZoomFactor = 4 }
        XCTAssertNil(narrowed.applyZoom(5))
        XCTAssertEqual(narrowed.videoZoomFactor, 2)
        XCTAssertFalse(narrowed.isLocked)

        // The device itself settles on less than it was given.
        let capped = FakeLens()
        capped.settles = { min($0, 4) }
        XCTAssertNil(capped.applyZoom(5))
        XCTAssertFalse(capped.isLocked)

        let busy = FakeLens()
        busy.isBusy = true
        XCTAssertNil(busy.applyZoom(5))
        XCTAssertEqual(busy.videoZoomFactor, 2)
    }

    func testAQuestionsPictureIsNeitherSentNorUsedOnceItsFramingWasHeld() async throws {
        let undisturbed = try await ask()
        XCTAssertEqual(undisturbed.sent, 1)
        XCTAssertEqual(undisturbed.frame?.frameId, "frame-1")

        // While the sign-in token is read: held and back at the same zoom, a lost frame's zoom, or Stop.
        for change in [
            { (camera: SharedCamera) in camera.holdAndReturn() },
            { camera in
                _ = camera.gate.admits(factor: 4, at: 1)
                camera.gate.applied(factor: 10, at: 2)
            },
            { camera in camera.gate.hold() },
        ] {
            let dropped = try await ask(whileSigningIn: change)
            XCTAssertEqual(dropped.sent, 0)
            XCTAssertNil(dropped.frame)
        }

        // Already on its way: it cannot be recalled, but its answer is not used.
        let late = try await ask(whileAnswering: { camera in camera.holdAndReturn() })
        XCTAssertEqual(late.sent, 1)
        XCTAssertNil(late.frame)
    }

    func testAPictureGivenOutBeforeCaptureStoppedStaysWithdrawnAndTheSameZoomRecovers() throws {
        let camera = SharedCamera()
        let picture = try XCTUnwrap(camera.gate.picture(factor: camera.factor))
        // Capture stops with no interruption notice, and returns at the same zoom.
        XCTAssertNil(camera.gate.picture(factor: nil))
        XCTAssertTrue(camera.gate.isHeld)
        // The next frame asks for the zoom again, and only frames after that count. Nothing is reported as stuck.
        XCTAssertFalse(camera.gate.admits(factor: camera.factor, at: 5))
        camera.gate.applied(factor: camera.factor, at: 10)
        XCTAssertNil(camera.gate.stalled(at: 10 + 2 * CameraZoomGate.stallAfter))
        XCTAssertTrue(camera.gate.admits(factor: camera.factor, at: 11))
        camera.gate.keep(Data([0xff, 0xd8, 2, 0xff, 0xd9]), factor: camera.factor)
        XCTAssertFalse(camera.shares(picture))
        let fresh = try XCTUnwrap(camera.gate.picture(factor: camera.factor))
        XCTAssertTrue(camera.shares(fresh))
    }

    func testAPhotoGoesOnlyToTheSessionItWasTakenFor() async throws {
        let photo = Data([0xff, 0xd8, 1, 0xff, 0xd9])
        // Replaced while the token is read, while the upload is answered, or while the picture is being handed over.
        for moment in ["none", "token", "answer", "handover"] {
            let relay = RenumberingRelay()
            let session = try await connected(relay)
            let signIn = SlowSignIn()
            let uploads = Uploads()
            let replace: @Sendable () async throws -> Void = {
                await relay.drop()
                try await relay.waitForReady(2)
            }
            if moment == "token" { signIn.meanwhile = replace }
            if moment == "answer" { uploads.meanwhile = replace }
            if moment == "handover" { await relay.beforeVisual(replace) }
            let delivered = try await client(signIn: signIn, uploads: uploads).sendVoicePhoto(
                photo, question: "Describe this photo.", itemID: "photo_1", sessionID: "1", to: session)
            XCTAssertEqual(delivered, moment == "none", moment)
            XCTAssertEqual(uploads.bodies.count, moment == "token" ? 0 : 1, moment)
            let written = await relay.visualMessages
            XCTAssertEqual(written, moment == "none" || moment == "handover" ? 1 : 0, moment)
            try await session.end()
        }

        // A failure is thrown only to the session it happened in.
        let relay = RenumberingRelay()
        let session = try await connected(relay)
        let uploads = Uploads()
        uploads.status = 500
        let api = try client(signIn: SlowSignIn(), uploads: uploads)
        do {
            _ = try await api.sendVoicePhoto(
                photo, question: "Describe this photo.", itemID: "photo_1", sessionID: "1", to: session)
            XCTFail("The open session was not told its upload failed")
        } catch {}
        uploads.meanwhile = {
            await relay.drop()
            try await relay.waitForReady(2)
        }
        let delivered = try await api.sendVoicePhoto(
            photo, question: "Describe this photo.", itemID: "photo_2", sessionID: "1", to: session)
        XCTAssertFalse(delivered)
        try await session.end()
    }

    func testAnInterruptedPhotoIsNeverLeftSendingOrMarkedSentOverANewerOne() {
        var slot = VoicePhotoSlot()
        slot.begin(Data([1]), id: "first", sessionID: "7")
        slot.sessionReady("7")
        XCTAssertEqual(slot.delivery, .sending)
        // The call comes back as another session: the photo stops waiting, and a late receipt does not mark it sent.
        slot.sessionReady("8")
        XCTAssertEqual(slot.delivery, .interrupted)
        slot.delivered("first")
        XCTAssertEqual(slot.delivery, .interrupted)

        // The earlier one's late outcomes leave a newer photo alone.
        slot.begin(Data([2]), id: "second", sessionID: "8")
        slot.delivered("first")
        slot.interrupted("first")
        slot.failed("first")
        XCTAssertEqual(slot.photo, Data([2]))
        XCTAssertEqual(slot.delivery, .sending)
        slot.delivered("second")
        // One already delivered keeps its receipt.
        slot.sessionReady("9")
        XCTAssertEqual(slot.delivery, .sent)
        slot.close()
        XCTAssertNil(slot.photo)
        XCTAssertNil(slot.delivery)
    }

    private func connected(_ relay: RenumberingRelay) async throws -> VoiceSessionClient {
        let session = VoiceSessionClient(
            baseURL: URL(string: "https://example.invalid/api")!, transport: relay,
            reconnectPolicy: VoiceReconnectPolicy(maximumAttempts: 1, initialDelay: .zero, maximumDelay: .zero))
        try await session.start(accessToken: "a.b.c")
        try await relay.waitForReady(1)
        return session
    }

    func testAQuestionNeitherUploadsNorAnswersIntoAReplacementSession() async throws {
        let relay = RenumberingRelay()
        let session = try await connected(relay)
        XCTAssertTrue(session.isCurrentSession("1"))

        let camera = SharedCamera()
        let signIn = SlowSignIn()
        let uploads = Uploads()
        let api = try client(signIn: signIn, uploads: uploads)
        let picture = try XCTUnwrap(camera.gate.picture(factor: camera.factor))
        func ask(_ sessionID: String) async throws -> VoiceScreenFrame? {
            try await api.uploadVoiceFrame(
                sessionId: sessionID, jpeg: picture.jpeg, question: "What is this?", turnId: "turn-1",
                whileShared: { camera.shares(picture) && session.isCurrentSession(sessionID) })
        }

        // The line drops and comes back while the token is read: the camera is untouched, only the session ID changes.
        signIn.meanwhile = {
            await relay.drop()
            try await relay.waitForReady(2)
        }
        let stale = try await ask("1")
        XCTAssertNil(stale)
        XCTAssertTrue(uploads.bodies.isEmpty)

        // Neither an answer nor a failure of the old question is written into the new session.
        let context = try VoiceScreenContext(
            source: .camera, capturedAt: "2026-01-01T10:00:00Z", question: "What is this?", frameId: "frame-1",
            itemId: "item_1")
        let answered = try await session.sendScreenContext(context, sessionID: "1")
        XCTAssertFalse(answered)
        try await session.sendScreenContextUnavailable(itemID: "item_1", reason: .visionFailed, sessionID: "1")
        var written = await relay.visualMessages
        XCTAssertEqual(written, 0)

        // The new session's own question goes through with the same camera.
        signIn.meanwhile = {}
        let asked = try await ask("2")
        XCTAssertNotNil(asked)
        let delivered = try await session.sendScreenContext(context, sessionID: "2")
        XCTAssertTrue(delivered)
        written = await relay.visualMessages
        XCTAssertEqual(written, 1)
        try await session.end()
        XCTAssertFalse(session.isCurrentSession("2"))
    }

    func testARepeatedFrameHeldWhileSigningInNeverLeaves() async throws {
        let camera = SharedCamera()
        let signIn = SlowSignIn()
        let uploads = Uploads()
        let watch = VisionWatchClient(client: try client(signIn: signIn, uploads: uploads))
        signIn.meanwhile = { if camera.ticks == 0 { camera.holdAndReturn(keeping: Data([0xff, 0xd8, 2, 0xff, 0xd9])) } }

        _ = await LiveFrameStreamer(
            source: .camera,
            shared: { camera.frame() },
            post: {
                try await watch.post(sessionId: "7", source: .camera, jpeg: $0, feedId: UUID().uuidString)
            },
            sleep: { _ in
                camera.ticks += 1
                if camera.ticks == 2 { throw CancellationError() }
            }
        ).run()

        // Only the frame taken after the hold left.
        XCTAssertEqual(uploads.bodies.count, 1)
        let sent = Data([0xff, 0xd8, 2, 0xff, 0xd9]).base64EncodedString()
        XCTAssertTrue(uploads.bodies.first?.contains(sent.replacingOccurrences(of: "/", with: "\\/")) == true)
    }

    private func ask(
        whileSigningIn: ((SharedCamera) -> Void)? = nil, whileAnswering: ((SharedCamera) -> Void)? = nil
    ) async throws -> (sent: Int, frame: VoiceScreenFrame?) {
        let camera = SharedCamera()
        let signIn = SlowSignIn()
        let uploads = Uploads()
        signIn.meanwhile = { whileSigningIn?(camera) }
        uploads.meanwhile = { whileAnswering?(camera) }
        let picture = try XCTUnwrap(camera.gate.picture(factor: camera.factor))
        let frame = try await client(signIn: signIn, uploads: uploads).uploadVoiceFrame(
            sessionId: "7", jpeg: picture.jpeg, question: "What is this?", turnId: "turn-1",
            whileShared: { camera.shares(picture) })
        return (uploads.bodies.count, frame)
    }

    private func client(signIn: SlowSignIn, uploads: Uploads) throws -> JarvisClient {
        try JarvisClient(
            configuration: JarvisClientConfiguration(baseURL: URL(string: "https://api.example.invalid/api")!),
            transport: uploads, tokenStore: NoStoredSession(), accessTokenProvider: signIn)
    }

    func testAnInterruptionOrACameraThatMovedHoldsFramesUntilApplyingAgain() {
        var gate = CameraZoomGate(requested: 5)
        gate.applied(factor: 10, at: 0)
        gate.hold()
        // Resumed: the factor alone proves nothing until the request has been applied again.
        XCTAssertFalse(gate.admits(factor: 10, at: 100))
        gate.applied(factor: 10, at: 110)
        XCTAssertTrue(gate.admits(factor: 10, at: 120))
        // Restarted or reframed behind the gate's back: widest lens first.
        XCTAssertFalse(gate.admits(factor: 1, at: 130))
        XCTAssertFalse(gate.admits(factor: 10, at: 140))
        XCTAssertTrue(gate.isHeld)
        XCTAssertEqual(gate.requested, 5)
    }

    func testACameraOnlyOpensOnTheChosenSide() {
        var asked: [String] = []
        func open(_ side: String, accepting accepted: Set<String>) -> String? {
            CameraOpening.first(
                on: side,
                devices: { side in
                    asked.append(side)
                    return side == "front" ? ["front wide", "front depth"] : ["back triple"]
                },
                open: { accepted.contains($0) ? $0 : nil })
        }
        // The next camera on the same side is tried.
        XCTAssertEqual(open("front", accepting: ["front depth", "back triple"]), "front depth")
        // With none on that side, the other side is not opened in its place.
        XCTAssertNil(open("front", accepting: ["back triple"]))
        XCTAssertEqual(asked, ["front", "front"])
    }

    private func sensor(
        _ x: Double, _ y: Double, view: CGSize, fills: Bool, rotation: Int
    ) -> CGPoint? {
        CameraTap.sensorPoint(
            for: CGPoint(x: x, y: y), view: view, picture: CGSize(width: 720, height: 1280), fills: fills,
            rotation: rotation)
    }

    private func assert(_ point: CGPoint?, _ x: Double, _ y: Double, line: UInt = #line) {
        guard let point else { return XCTFail("No point", line: line) }
        XCTAssertEqual(point.x, x, accuracy: 0.001, line: line)
        XCTAssertEqual(point.y, y, accuracy: 0.001, line: line)
    }

    func testATapOnTheUprightPictureLandsOnTheSensorInEveryHolding() {
        let view = CGSize(width: 360, height: 640)
        // A quarter across and down: held upright the sensor lies on its side.
        assert(sensor(90, 160, view: view, fills: true, rotation: 90), 0.25, 0.75)
        assert(sensor(90, 160, view: view, fills: true, rotation: 0), 0.25, 0.25)
        assert(sensor(90, 160, view: view, fills: true, rotation: 180), 0.75, 0.75)
        assert(sensor(90, 160, view: view, fills: true, rotation: 270), 0.75, 0.25)
        XCTAssertNil(sensor(90, 160, view: view, fills: true, rotation: 45))
    }

    func testACroppedPictureAndALetterboxedPictureAreTakenIntoAccount() {
        // A square view that fills: the tall picture is cut at the top and bottom.
        let square = CGSize(width: 360, height: 360)
        assert(sensor(180, 0, view: square, fills: true, rotation: 0), 0.5, 0.21875)
        // The same view showing the whole picture has bars at the sides, where there is nothing to focus on.
        XCTAssertNil(sensor(10, 180, view: square, fills: false, rotation: 0))
        assert(sensor(180, 180, view: square, fills: false, rotation: 0), 0.5, 0.5)
        XCTAssertNil(sensor(0, 0, view: .zero, fills: true, rotation: 0))
    }
}

private final class FakeLens: CameraZoomDevice {
    var settles: (CGFloat) -> CGFloat = { $0 }
    var videoZoomFactor: CGFloat = 2 {
        didSet { videoZoomFactor = settles(videoZoomFactor) }
    }
    var minAvailableVideoZoomFactor: CGFloat = 1
    var maxAvailableVideoZoomFactor: CGFloat = 20
    let displayVideoZoomFactorMultiplier: CGFloat = 0.5
    let lensSwitchOverFactors: [Double] = [2, 10]
    var whenLocked: () -> Void = {}
    var isBusy = false
    private(set) var isLocked = false

    func lockForConfiguration() throws {
        if isBusy { throw CancellationError() }
        isLocked = true
        whenLocked()
    }

    func unlockForConfiguration() { isLocked = false }
}

/// A camera sharing 5× with one kept picture.
private final class SharedCamera: @unchecked Sendable {
    var gate = CameraZoomGate(requested: 5)
    var factor = 10.0
    var ticks = 0

    init() {
        gate.applied(factor: factor, at: 0)
        gate.keep(Data([0xff, 0xd8, 1, 0xff, 0xd9]), factor: factor)
    }

    /// An interruption or a new choice and back again: the same zoom, and a new picture of it.
    func holdAndReturn(keeping jpeg: Data = Data([0xff, 0xd8, 2, 0xff, 0xd9])) {
        gate.hold()
        gate.applied(factor: factor, at: 1)
        gate.keep(jpeg, factor: factor)
    }

    func shares(_ picture: CameraPicture) -> Bool { gate.shares(picture, factor: factor) }

    func frame() -> SharedFrame? {
        gate.picture(factor: factor).map { picture in
            SharedFrame(jpeg: picture.jpeg) { self.shares(picture) }
        }
    }
}

private final class SlowSignIn: AccessTokenProvider, @unchecked Sendable {
    /// What Dan, the camera or the call does while the token is read.
    var meanwhile: () async throws -> Void = {}

    func currentToken(for request: HTTPRequest) async throws -> String {
        try await meanwhile()
        return "entra.fixture.token"
    }

    func requestSignIn() async {}
}

/// A relay whose every connection is a new session, numbered from 1.
private actor RenumberingRelay: WebSocketTransport {
    private var sent: [String] = []
    private var connections = 0
    private var ready = 0
    private var continuation: AsyncThrowingStream<String, any Error>.Continuation?
    private var whileWritingVisual: (@Sendable () async throws -> Void)?

    var visualMessages: Int { sent.filter { $0.contains("jarvis.screen.context") }.count }

    /// Runs `action` while the next picture message is being written.
    func beforeVisual(_ action: @escaping @Sendable () async throws -> Void) { whileWritingVisual = action }

    func drop() { continuation?.finish() }

    func connect(url: URL, subprotocols: [String]) async throws { connections += 1 }

    func receive() async -> AsyncThrowingStream<String, any Error> {
        AsyncThrowingStream { continuation in
            self.continuation = continuation
            continuation.yield(#"{"type":"jarvis.session.ready","sessionId":\#(connections)}"#)
        }
    }

    func send(text: String) async throws {
        sent.append(text)
        if text.contains("jarvis.screen.context"), let action = whileWritingVisual {
            whileWritingVisual = nil
            try await action()
        }
        // The client answers each `ready` with its microphone state.
        if text.contains("jarvis.microphone.") { ready += 1 }
        if text.contains("jarvis.session.end") { continuation?.yield(#"{"type":"jarvis.session.ended"}"#) }
    }

    func close(code: UInt16) async {}

    func waitForReady(_ count: Int) async throws {
        let deadline = ContinuousClock.now.advanced(by: .seconds(5))
        while ready < count, ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(1))
        }
        XCTAssertEqual(ready, count)
    }
}

private final class Uploads: HTTPTransport, @unchecked Sendable {
    var meanwhile: () async throws -> Void = {}
    var status = 200
    private(set) var bodies: [String] = []

    func send(_ request: HTTPRequest) async throws -> HTTPResponse {
        bodies.append(String(decoding: request.body ?? Data(), as: UTF8.self))
        try await meanwhile()
        return HTTPResponse(
            statusCode: status, body: Data(#"{"frameId":"frame-1","capturedAt":"2026-01-01T10:00:00Z"}"#.utf8))
    }
}

/// No stored session, so every request reads its token from the provider.
private struct NoStoredSession: TokenStore {
    func read() async throws -> String? { nil }
    func write(_ token: String) async throws {}
    func delete() async throws {}
}
