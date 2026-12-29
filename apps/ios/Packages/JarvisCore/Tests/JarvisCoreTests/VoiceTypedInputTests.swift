import Foundation
import XCTest
@testable import JarvisCore

/// The relay validates `clientMessageId` as a UUID and closes the call with 1008 for anything else.
private let wireID = "71fd9b5b-bcd2-4507-8cb9-55515eb30d5c"

/// Typing into a live call (#2498): what goes on the wire, and what the phone owes the owner after each answer.
final class VoiceTypedInputTests: XCTestCase {
    private let ready = VoiceServerMessage.inputTextReady(maxChars: 4_000, interruptResponse: true)

    private func receipt(_ id: String, _ status: VoiceTypedInputReceiptStatus) -> VoiceServerMessage {
        .inputTextReceipt(clientMessageID: id, status: status)
    }

    private func created(_ id: String) -> VoiceServerMessage {
        .responseCreated(responseID: id, delegationID: nil)
    }

    private func typing(interrupts: Bool = true) -> VoiceTypedInput {
        var input = VoiceTypedInput()
        input.receive(.inputTextReady(maxChars: 4_000, interruptResponse: interrupts))
        return input
    }

    // MARK: Layout

    func testControlRowKeepsOnlyItsGapAboveTheComposerAndOtherwiseItsSafeAreaMargin() {
        func margin(composer: Bool, inset: Double) -> Double {
            VoiceFooterLayout.controlRowBottomMargin(
                hasComposerBelow: composer, gapToComposer: 12, bottomMargin: 38, bottomInset: inset
            )
        }
        // The composer supplies the page's bottom margin, with the home indicator or the keyboard up.
        XCTAssertEqual(margin(composer: true, inset: 34), 12)
        XCTAssertEqual(margin(composer: true, inset: 336), 12)
        // Without typing the row is the bottom of the screen; a keyboard-sized inset never makes a negative margin.
        XCTAssertEqual(margin(composer: false, inset: 34), 4)
        XCTAssertEqual(margin(composer: false, inset: 0), 38)
        XCTAssertEqual(margin(composer: false, inset: 336), 0)
    }

    func testTheStageWithTheKeyboardUpNeverExceedsTheSpaceAboveTheComposer() {
        for available in stride(from: 0.0, through: 700.0, by: 7.0) {
            for captions in [true, false] {
                let stage = VoiceStageLayout.compact(
                    captionsVisible: captions, availableHeight: available, maximumOrbDiameter: 361
                )
                let captionsBlock = stage.showsCaptions
                    ? VoiceStageLayout.stateToCaptionsGap + VoiceStageLayout.compactCaptionsMinHeight : 0
                let used = stage.orbDiameter + VoiceStageLayout.columnGap + VoiceStageLayout.stateHeight + captionsBlock
                // Nothing is laid out taller than the space, unless the state line alone is already taller.
                if available >= VoiceStageLayout.columnGap + VoiceStageLayout.stateHeight {
                    XCTAssertLessThanOrEqual(used, available, "captions \(captions), available \(available)")
                }
                XCTAssertGreaterThanOrEqual(stage.orbDiameter, 0)
                XCTAssertEqual(stage.windowHeight, 0)
                XCTAssertTrue(captions || !stage.showsCaptions)
            }
        }
        // Room left over is not used for anything bigger than the design orb, and the captions give way to the orb
        // when only one of them fits.
        XCTAssertEqual(
            VoiceStageLayout.compact(captionsVisible: true, availableHeight: 900, maximumOrbDiameter: 361).orbDiameter,
            VoiceStageLayout.make(hasWindow: false, captionsVisible: true).orbDiameter
        )
        let tight = VoiceStageLayout.compact(captionsVisible: true, availableHeight: 150, maximumOrbDiameter: 361)
        XCTAssertFalse(tight.showsCaptions)
        XCTAssertGreaterThanOrEqual(tight.orbDiameter, VoiceStageLayout.minimumOrbDiameterWithWindow)
    }

    func testTheFooterRisesByTheOverlapWithTheKeyboardAndOtherwiseStaysPut() {
        XCTAssertEqual(VoiceKeyboardLayout.footerLift(footerBottom: 852, keyboardTop: 536), 316)
        XCTAssertEqual(VoiceKeyboardLayout.footerLift(footerBottom: 536, keyboardTop: 536), 0)
        XCTAssertEqual(VoiceKeyboardLayout.footerLift(footerBottom: 500, keyboardTop: 536), 0)
        XCTAssertEqual(VoiceKeyboardLayout.footerLift(footerBottom: 852, keyboardTop: nil), 0)
        // A keyboard that is down has its frame at the bottom of the screen, so it is no keyboard.
        XCTAssertNil(VoiceKeyboardLayout.keyboardTop(endFrameMinY: 852, screenHeight: 852))
        XCTAssertEqual(VoiceKeyboardLayout.keyboardTop(endFrameMinY: 536, screenHeight: 852), 536)
    }

    // MARK: Wire

    func testSendCarriesOnlyTheIdAndTheText() throws {
        let json = try VoiceClientMessage.inputText(clientMessageID: wireID, text: "Hello").jsonString()
        let object = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(json.utf8)) as? [String: String])
        XCTAssertEqual(object, ["type": "jarvis.voice.input_text", "clientMessageId": wireID, "text": "Hello"])
    }

    func testTheSuspensionFieldIsOnTheWireOnlyWhenTrueAndTheCapabilityOnlyWhenExactlyTrue() throws {
        XCTAssertEqual(
            try VoiceClientMessage.inputText(clientMessageID: wireID, text: "Hello", microphoneSuspended: true).jsonString(),
            #"{"clientMessageId":"71fd9b5b-bcd2-4507-8cb9-55515eb30d5c","microphoneSuspended":true,"text":"Hello","type":"jarvis.voice.input_text"}"#
        )
        XCTAssertEqual(
            try VoiceClientMessage.inputText(clientMessageID: wireID, text: "Hello", microphoneSuspended: false).jsonString(),
            #"{"clientMessageId":"71fd9b5b-bcd2-4507-8cb9-55515eb30d5c","text":"Hello","type":"jarvis.voice.input_text"}"#
        )

        func ready(_ field: String) -> VoiceServerMessage {
            VoiceServerMessage.decode(#"{"type":"jarvis.voice.input_text.ready","maxChars":4000"# + field + "}")
        }
        XCTAssertEqual(
            ready(#","acceptsMicrophoneSuspended":true"#),
            .inputTextReady(maxChars: 4_000, interruptResponse: false, acceptsMicrophoneSuspended: true)
        )
        // Absent, false or malformed never grants the capability and never turns typing off.
        for field in ["", #","acceptsMicrophoneSuspended":false"#, #","acceptsMicrophoneSuspended":"true""#,
                      #","acceptsMicrophoneSuspended":1"#, #","acceptsMicrophoneSuspended":null"#] {
            XCTAssertEqual(ready(field), .inputTextReady(maxChars: 4_000, interruptResponse: false), field)
        }
    }
    func testServerMessagesDecodeAndMalformedOnesAreIgnored() {
        XCTAssertEqual(
            VoiceServerMessage.decode(#"{"type":"jarvis.voice.input_text.ready","maxChars":4000,"interruptResponse":true}"#),
            .inputTextReady(maxChars: 4_000, interruptResponse: true)
        )
        XCTAssertEqual(
            VoiceServerMessage.decode(#"{"type":"jarvis.voice.input_text.ready","maxChars":4000}"#),
            .inputTextReady(maxChars: 4_000, interruptResponse: false)
        )
        XCTAssertEqual(
            VoiceServerMessage.decode(#"{"type":"jarvis.voice.input_text.receipt","clientMessageId":"a","status":"accepted","messageId":"m1"}"#),
            .inputTextReceipt(clientMessageID: "a", status: .accepted(messageID: "m1"))
        )
        XCTAssertEqual(
            VoiceServerMessage.decode(#"{"type":"jarvis.voice.input_text.receipt","clientMessageId":"a","status":"rejected","reason":"busy"}"#),
            .inputTextReceipt(clientMessageID: "a", status: .rejected(.busy))
        )
        XCTAssertEqual(
            VoiceServerMessage.decode(#"{"type":"jarvis.voice.reply.unavailable","messageId":"m1","reason":"timeout"}"#),
            .replyUnavailable(messageID: "m1", reason: .timeout)
        )
        let accepted = #"{"type":"jarvis.voice.input_text.receipt","clientMessageId":"a","status":"accepted"}"#
        XCTAssertEqual(VoiceServerMessage.decode(accepted), .unknown(type: "jarvis.voice.input_text.receipt", raw: accepted))
        let unknownReason = #"{"type":"jarvis.voice.input_text.receipt","clientMessageId":"a","status":"rejected","reason":"x"}"#
        XCTAssertEqual(VoiceServerMessage.decode(unknownReason), .unknown(type: "jarvis.voice.input_text.receipt", raw: unknownReason))
    }

    func testTheClientSendsOnlyAfterThisConnectionAnnouncedTyping() async throws {
        let socket = TypedInputSocket()
        let client = VoiceSessionClient(
            baseURL: try XCTUnwrap(URL(string: "https://example.invalid/api")),
            transport: socket
        )
        try await client.start(accessToken: "a.b.c")
        await socket.emit(#"{"type":"jarvis.session.ready","sessionId":"42"}"#)
        let deadline = ContinuousClock.now.advanced(by: .seconds(2))
        while await client.state() == .connecting, ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(1))
        }

        // An older server never announces typing: nothing is written.
        do {
            try await client.sendInputText(clientMessageID: wireID, text: "Hello")
            XCTFail("A call that did not announce typing must refuse the send")
        } catch {
            XCTAssertEqual(error as? VoiceProtocolError, .invalidState)
        }
        let before = await socket.sentTexts()
        XCTAssertFalse(before.contains { $0.contains("input_text") })

        await socket.emit(#"{"type":"jarvis.voice.input_text.ready","maxChars":4000}"#)
        var sent = false
        while !sent, ContinuousClock.now < deadline {
            do {
                try await client.sendInputText(clientMessageID: wireID, text: "Hello")
                sent = true
            } catch {
                try await Task.sleep(for: .milliseconds(1))
            }
        }
        XCTAssertTrue(sent)
        let frames = await socket.sentTexts().filter { $0.contains("input_text") }
        XCTAssertEqual(frames, [try VoiceClientMessage.inputText(clientMessageID: wireID, text: "Hello").jsonString()])
        await socket.emit(#"{"type":"jarvis.session.ended"}"#)
    }

    func testMutingNeverBlocksTypedSendAndMutedSpeechNeverReachesTheRelay() async throws {
        let socket = TypedInputSocket()
        let client = VoiceSessionClient(
            baseURL: try XCTUnwrap(URL(string: "https://example.invalid/api")),
            transport: socket
        )
        try await client.start(accessToken: "a.b.c")
        await socket.emit(#"{"type":"jarvis.session.ready","sessionId":"42"}"#)
        await socket.emit(#"{"type":"jarvis.voice.input_text.ready","maxChars":4000}"#)
        let deadline = ContinuousClock.now.advanced(by: .seconds(2))
        while await client.state() == .connecting, ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(1))
        }
        while ContinuousClock.now < deadline {
            if await socket.sentTexts().contains(where: { $0.contains("jarvis.microphone.") }) { break }
            try await Task.sleep(for: .milliseconds(1))
        }

        try await client.setMuted(true)
        try await client.sendAudio(Data(repeating: 1, count: 640))
        var sent = false
        while !sent, ContinuousClock.now < deadline {
            do {
                try await client.sendInputText(clientMessageID: wireID, text: "Hello")
                sent = true
            } catch {
                try await Task.sleep(for: .milliseconds(1))
            }
        }
        XCTAssertTrue(sent, "Dan's mute is about his microphone and never holds a typed message")

        var frames = await socket.sentTexts()
        XCTAssertFalse(frames.contains { $0.contains("input_audio") }, "A muted microphone sends no speech")

        try await client.setMuted(false)
        try await client.sendAudio(Data(repeating: 1, count: 640))
        frames = await socket.sentTexts()
        XCTAssertEqual(frames.filter { $0.contains("input_audio") }.count, 1)
        await socket.emit(#"{"type":"jarvis.session.ended"}"#)
    }

    // MARK: Suspension on the wire

    private func connect(
        _ socket: TypedInputSocket, capability: Bool, policy: VoiceReconnectPolicy = VoiceReconnectPolicy()
    ) async throws -> VoiceSessionClient {
        let client = VoiceSessionClient(
            baseURL: try XCTUnwrap(URL(string: "https://example.invalid/api")),
            transport: socket,
            reconnectPolicy: policy
        )
        try await client.start(accessToken: "a.b.c")
        await socket.emit(#"{"type":"jarvis.session.ready","sessionId":"42"}"#)
        await socket.emit(readyFrame(capability: capability))
        return client
    }

    private func readyFrame(capability: Bool?) -> String {
        let field = capability.map { #","acceptsMicrophoneSuspended":\#($0)"# } ?? ""
        return #"{"type":"jarvis.voice.input_text.ready","maxChars":4000"# + field + "}"
    }

    /// Sends once the connection announced typing; the announcement follows `session.ready` on the socket.
    private func sendWhenReady(
        _ client: VoiceSessionClient, id: String = wireID, suspended: Bool
    ) async throws {
        let deadline = ContinuousClock.now.advanced(by: .seconds(2))
        while true {
            do {
                try await client.sendInputText(clientMessageID: id, text: "Hello", captureSuspended: suspended)
                return
            } catch {
                guard ContinuousClock.now < deadline else { throw error }
                try await Task.sleep(for: .milliseconds(1))
            }
        }
    }

    private func typedFrames(_ socket: TypedInputSocket) async -> [String] {
        await socket.sentTexts().filter { $0.contains("jarvis.voice.input_text\"") }
    }

    private func frame(id: String = wireID, suspended: Bool) throws -> String {
        try VoiceClientMessage.inputText(clientMessageID: id, text: "Hello", microphoneSuspended: suspended).jsonString()
    }

    func testSendRightAfterCaptureStopsCarriesTheFlagOnlyWithTheCapabilityAndNotMuted() async throws {
        // t < 3 s: the frame stream just stopped and the relay has not yet timed it out.
        let socket = TypedInputSocket()
        let client = try await connect(socket, capability: true)
        try await sendWhenReady(client, id: "a", suspended: false)
        try await client.sendAudio(Data(repeating: 1, count: 640))
        try await client.sendInputText(clientMessageID: "b", text: "Hello", captureSuspended: true)
        // Silence alone is not a suspension: the caller's live reading decides, and it says no.
        try await client.sendInputText(clientMessageID: "c", text: "Hello", captureSuspended: false)
        // Manual mute wins over a suspension and the mute itself is left exactly as Dan set it.
        try await client.setMuted(true)
        try await client.sendInputText(clientMessageID: "d", text: "Hello", captureSuspended: true)
        try await client.setMuted(false)
        try await client.sendInputText(clientMessageID: "e", text: "Hello", captureSuspended: true)

        let sent = await socket.sentTexts()
        let typed = await typedFrames(socket)
        XCTAssertEqual(typed, [
            try frame(id: "a", suspended: false), try frame(id: "b", suspended: true),
            try frame(id: "c", suspended: false), try frame(id: "d", suspended: false),
            try frame(id: "e", suspended: true),
        ])
        XCTAssertEqual(sent.filter { $0.contains("jarvis.microphone.muted") }.count, 1, "Suspension never sends a mute")
        XCTAssertEqual(
            sent.filter { $0.contains("jarvis.microphone.active") }.count, 2,
            "The ready handshake and Dan's own unmute; a suspension never sends active"
        )
        await socket.emit(#"{"type":"jarvis.session.ended"}"#)
    }

    func testWithoutTheCapabilityASuspendedSendKeepsTheOldFrame() async throws {
        for capability in [false, nil] as [Bool?] {
            let socket = TypedInputSocket()
            let client = VoiceSessionClient(
                baseURL: try XCTUnwrap(URL(string: "https://example.invalid/api")), transport: socket
            )
            try await client.start(accessToken: "a.b.c")
            await socket.emit(#"{"type":"jarvis.session.ready","sessionId":"42"}"#)
            await socket.emit(readyFrame(capability: capability))
            try await sendWhenReady(client, suspended: true)
            let frames = await typedFrames(socket)
            XCTAssertEqual(frames, [try frame(suspended: false)])
            XCTAssertFalse(frames.joined().contains("microphoneSuspended"))
            await socket.emit(#"{"type":"jarvis.session.ended"}"#)
        }
    }

    func testTheFlagFollowsEachSendsLiveReadingAcrossOverlappingPausesAndResume() async throws {
        let socket = TypedInputSocket()
        let client = try await connect(socket, capability: true)
        // Interruption and Maps overlap, then one ends, then both: each press reads the state as it is.
        let readings: [(interrupted: Bool, maps: Bool)] = [(true, true), (true, false), (false, true), (false, false)]
        for (index, reading) in readings.enumerated() {
            let suspended = VoiceCaptureGate.isCaptureSuspended(
                isInterrupted: reading.interrupted, appleMapsIsSpeaking: reading.maps
            )
            if index == 0 {
                try await sendWhenReady(client, id: "same", suspended: suspended)
            } else {
                try await client.sendInputText(clientMessageID: "same", text: "Hello", captureSuspended: suspended)
            }
        }
        let typed = await typedFrames(socket)
        XCTAssertEqual(typed, [
            try frame(id: "same", suspended: true), try frame(id: "same", suspended: true),
            try frame(id: "same", suspended: true), try frame(id: "same", suspended: false),
        ], "A press after resume carries no flag, and a same-id retry changes only that field")
        await socket.emit(#"{"type":"jarvis.session.ended"}"#)
    }

    func testAReconnectToAnOlderRelayClearsTheCapabilityAndASuspendedSendOmitsTheFlag() async throws {
        let socket = TypedInputSocket()
        let client = try await connect(
            socket, capability: true,
            policy: VoiceReconnectPolicy(maximumAttempts: 1, initialDelay: .zero, maximumDelay: .zero)
        )
        try await sendWhenReady(client, id: "first", suspended: true)

        await socket.drop()
        let deadline = ContinuousClock.now.advanced(by: .seconds(2))
        while ContinuousClock.now < deadline {
            if case .reconnecting = await client.state() { break }
            try await Task.sleep(for: .milliseconds(1))
        }
        do {
            try await client.sendInputText(clientMessageID: "gap", text: "Hello", captureSuspended: true)
            XCTFail("Typing is off from the drop until the new connection announces it")
        } catch {
            XCTAssertEqual(error as? VoiceProtocolError, .invalidState)
        }

        await socket.emit(#"{"type":"jarvis.session.ready","sessionId":"43"}"#)
        await socket.emit(readyFrame(capability: nil))
        try await sendWhenReady(client, id: "second", suspended: true)
        let typed = await typedFrames(socket)
        XCTAssertEqual(typed, [
            try frame(id: "first", suspended: true), try frame(id: "second", suspended: false),
        ])
        await socket.emit(#"{"type":"jarvis.session.ended"}"#)
    }

    func testARefusalWhilePausedKeepsTheDraftSendsNothingMoreAndTheNextPressIsTheOnlyRetry() async throws {
        let socket = TypedInputSocket()
        let client = try await connect(socket, capability: true)
        var input = typing()
        let draft = ComposerDraft(text: "Hello")

        let first = try XCTUnwrap(input.submit(draft: draft.text))
        try await sendWhenReady(client, id: first.clientMessageID, suspended: true)
        XCTAssertEqual(input.receive(receipt(first.clientMessageID, .rejected(.busy))), .rejected)
        XCTAssertEqual(draft.text, "Hello", "A refusal never touches the draft")
        XCTAssertFalse(input.isSending)
        XCTAssertNil(input.pendingMessageID, "A refusal leaves nothing to resend by itself")
        let afterRefusal = await typedFrames(socket)
        XCTAssertEqual(afterRefusal.count, 1)

        // Dan presses Send again: a new message with its own id, read live (capture has resumed by now).
        let second = try XCTUnwrap(input.submit(draft: draft.text))
        XCTAssertNotEqual(second.clientMessageID, first.clientMessageID)
        try await client.sendInputText(clientMessageID: second.clientMessageID, text: "Hello", captureSuspended: false)
        XCTAssertEqual(input.receive(receipt(second.clientMessageID, .accepted(messageID: "m1"))), .accepted(text: "Hello"))
        XCTAssertEqual(input.receive(receipt(second.clientMessageID, .accepted(messageID: "m1"))), .ignored, "One receipt, one message")
        let finalFrames = await typedFrames(socket)
        XCTAssertEqual(finalFrames.count, 2)
        await socket.emit(#"{"type":"jarvis.session.ended"}"#)
    }

    /// The exact frames of the relay contract (`voice-typed-input`), through the real encoder, decoder and client.
    func testTheLatestRelayAndAnOlderOneGetTheirExactFramesAndOnlyTheMatchingReceiptSettlesTheDraft() async throws {
        let latest = #"{"type":"jarvis.voice.input_text.ready","maxChars":4000,"interruptResponse":true,"acceptsMicrophoneSuspended":true}"#
        let older = #"{"type":"jarvis.voice.input_text.ready","maxChars":4000,"interruptResponse":true}"#
        let withFlag = #"{"clientMessageId":"71fd9b5b-bcd2-4507-8cb9-55515eb30d5c","microphoneSuspended":true,"text":"Hello","type":"jarvis.voice.input_text"}"#
        let plain = #"{"clientMessageId":"71fd9b5b-bcd2-4507-8cb9-55515eb30d5c","text":"Hello","type":"jarvis.voice.input_text"}"#
        let matching = #"{"type":"jarvis.voice.input_text.receipt","clientMessageId":"71fd9b5b-bcd2-4507-8cb9-55515eb30d5c","status":"accepted","messageId":"m1"}"#
        let another = matching.replacingOccurrences(of: wireID, with: "0b9d7b3e-5c1a-4f0e-9d3a-6a1f2c4e8b70")

        for (announcement, expected) in [(latest, withFlag), (older, plain)] {
            let socket = TypedInputSocket()
            let client = VoiceSessionClient(
                baseURL: try XCTUnwrap(URL(string: "https://example.invalid/api")), transport: socket
            )
            try await client.start(accessToken: "a.b.c")
            await socket.emit(#"{"type":"jarvis.session.ready","sessionId":"42"}"#)
            await socket.emit(announcement)

            var input = VoiceTypedInput()
            input.receive(VoiceServerMessage.decode(announcement))
            let submission = try XCTUnwrap(input.submit(draft: "Hello", makeID: { wireID }))
            XCTAssertEqual(submission.clientMessageID, wireID)
            try await sendWhenReady(client, id: submission.clientMessageID, suspended: true)
            let typed = await typedFrames(socket)
            XCTAssertEqual(typed, [expected])

            XCTAssertEqual(input.receive(VoiceServerMessage.decode(another)), .ignored, "Another message's receipt is not this one's")
            XCTAssertTrue(input.isSending)
            XCTAssertEqual(input.receive(VoiceServerMessage.decode(matching)), .accepted(text: "Hello"))
            XCTAssertFalse(input.isSending)
            await socket.emit(#"{"type":"jarvis.session.ended"}"#)
        }
    }
    // MARK: Capture gate

    func testCaptureFramesLeaveOnlyWhenNothingHoldsThem() {
        func allowed(
            _ state: VoiceSessionState, muted: Bool = false, interrupted: Bool = false, maps: Bool = false
        ) -> Bool {
            VoiceCaptureGate.allowsRelayFrame(state, isMuted: muted, isInterrupted: interrupted, appleMapsIsSpeaking: maps)
        }
        for state in [VoiceSessionState.thinking, .listening, .speaking] {
            XCTAssertTrue(allowed(state))
            XCTAssertFalse(allowed(state, muted: true), "A muted microphone must never put a frame on the wire")
            XCTAssertFalse(allowed(state, interrupted: true))
            XCTAssertFalse(allowed(state, maps: true))
        }
        for state in [VoiceSessionState.idle, .connecting, .reconnecting(attempt: 0), .ended, .failed] {
            XCTAssertFalse(allowed(state))
        }
    }

    func testOverlappingSuspensionsResumeOnlyWhenBothHaveEndedAndMuteStaysDans() {
        func allowed(muted: Bool, interrupted: Bool, maps: Bool) -> Bool {
            VoiceCaptureGate.allowsRelayFrame(
                .listening, isMuted: muted, isInterrupted: interrupted, appleMapsIsSpeaking: maps
            )
        }
        // Maps starts, a call interrupts, Maps ends first, then the interruption ends.
        XCTAssertFalse(allowed(muted: false, interrupted: false, maps: true))
        XCTAssertFalse(allowed(muted: false, interrupted: true, maps: true))
        XCTAssertFalse(allowed(muted: false, interrupted: true, maps: false), "Maps ending must not reopen capture")
        XCTAssertTrue(allowed(muted: false, interrupted: false, maps: false))

        // Dan's mute is a separate input: no suspension beginning or ending reopens a muted microphone.
        for (interrupted, maps) in [(false, false), (true, false), (true, true), (false, true)] {
            XCTAssertFalse(allowed(muted: true, interrupted: interrupted, maps: maps))
        }
        XCTAssertFalse(allowed(muted: false, interrupted: true, maps: false), "Unmuting during an interruption stays held")
    }

    func testAnInterruptionThatOutlivesAReconnectKeepsCaptureHeldAndNeverRestartsItAlone() {
        var machine = VoiceAudioInterruptionStateMachine()
        machine.apply(.sessionStarted)
        XCTAssertEqual(machine.apply(.interruptionBegan), .pauseAndStartTimeout)
        XCTAssertFalse(
            VoiceCaptureGate.allowsRelayFrame(
                .listening, isMuted: false, isInterrupted: machine.isInterrupted, appleMapsIsSpeaking: false
            ),
            "The call came back while the interruption was still open"
        )
        // A second begin or a Maps change never counts as a resume; only the interruption ending does.
        XCTAssertEqual(machine.apply(.interruptionBegan), .none)
        XCTAssertTrue(machine.isInterrupted)
        XCTAssertEqual(machine.apply(.interruptionEnded(shouldResume: true)), .resume(reactivateSession: true))
        XCTAssertEqual(machine.apply(.interruptionEnded(shouldResume: true)), .none, "One end resumes capture once")
        XCTAssertTrue(
            VoiceCaptureGate.allowsRelayFrame(
                .listening, isMuted: false, isInterrupted: machine.isInterrupted, appleMapsIsSpeaking: false
            )
        )
    }
    // MARK: Accepted, rejected, changed

    func testAcceptedReportsTheSavedTextOnceSoACallerCanKeepAChangedDraft() throws {
        var input = typing()
        let submission = try XCTUnwrap(input.submit(draft: "  Hello  "))
        XCTAssertEqual(submission.text, "Hello")
        XCTAssertEqual(submission.clientMessageID, submission.clientMessageID.lowercased())
        XCTAssertTrue(input.isSending)

        let outcome = input.receive(receipt(submission.clientMessageID, .accepted(messageID: "m1")))
        XCTAssertEqual(outcome, .accepted(text: "Hello"))
        XCTAssertFalse(input.isSending)
        // A repeat of the same receipt changes nothing.
        XCTAssertEqual(input.receive(receipt(submission.clientMessageID, .accepted(messageID: "m1"))), .ignored)
    }

    func testAnEmptyDraftSendsNothingAndAnOverlongOneIsRefusedWithoutSending() {
        var input = typing()
        XCTAssertNil(input.submit(draft: "  \n "))
        XCTAssertNil(input.notice)
        input.receive(.inputTextReady(maxChars: 5, interruptResponse: true))
        XCTAssertNil(input.submit(draft: "123456"))
        XCTAssertEqual(input.notice, .tooLong)
        XCTAssertFalse(input.isSending)
        XCTAssertNotNil(input.submit(draft: "12345"))
    }

    func testARejectionKeepsTheDraftShowsWhyAndTheNextSendWorks() throws {
        var input = typing()
        let first = try XCTUnwrap(input.submit(draft: "One"))
        XCTAssertEqual(input.receive(receipt(first.clientMessageID, .rejected(.busy))), .rejected)
        XCTAssertEqual(input.notice, .rejected(.busy))
        XCTAssertFalse(input.isSending)

        let second = try XCTUnwrap(input.submit(draft: "One"))
        XCTAssertNil(input.notice)
        XCTAssertNotEqual(second.clientMessageID, first.clientMessageID)
        XCTAssertEqual(input.receive(receipt(second.clientMessageID, .accepted(messageID: "m2"))), .accepted(text: "One"))
    }

    func testEveryRejectionHasItsOwnPlainNotice() {
        let reasons: [VoiceTypedInputRejection] = [.invalid, .notReady, .busy, .unavailable, .conflict]
        let keys = reasons.map { VoiceTypedInput.Notice.rejected($0).localizationKey }
        XCTAssertEqual(Set(keys).count, reasons.count)
        XCTAssertEqual(VoiceTypedInput.Notice.rejected(.notReady).localizationKey, VoiceTypedInput.Notice.notReady.localizationKey)
    }

    func testAnOldServerNeverOffersTyping() {
        var input = VoiceTypedInput()
        XCTAssertFalse(input.isAvailable)
        XCTAssertNil(input.submit(draft: "Hello"))
        XCTAssertEqual(input.notice, .notReady)
        XCTAssertFalse(input.isSending)
    }

    // MARK: Duplicate Send

    func testASecondSendWhileOneAwaitsItsReceiptIsRefusedNotDuplicated() throws {
        var input = typing()
        let first = try XCTUnwrap(input.submit(draft: "Hello"))
        XCTAssertNil(input.submit(draft: "Hello"))
        XCTAssertEqual(input.notice, .confirming)
        XCTAssertNil(input.submit(draft: "Something else"))

        XCTAssertEqual(
            input.receive(receipt(first.clientMessageID, .accepted(messageID: "m1"))),
            .accepted(text: "Hello")
        )
        XCTAssertNil(input.notice)
    }

    // MARK: Stale audio

    func testOnlyRepliesThatExistedAtSendFallSilentAndOnlyOnceAcceptedWithInterruptionOn() throws {
        var input = typing()
        input.receive(created("old"))
        let submission = try XCTUnwrap(input.submit(draft: "Stop"))
        // Typing and sending do not silence anything by themselves.
        XCTAssertFalse(input.isSilenced(responseID: "old"))
        // The receipt can arrive after the new reply's first events.
        input.receive(created("new"))
        input.receive(receipt(submission.clientMessageID, .accepted(messageID: "m1")))
        XCTAssertTrue(input.isSilenced(responseID: "old"))
        XCTAssertFalse(input.isSilenced(responseID: "new"))
    }

    /// What the screen does on a receipt: take exactly the silenced responses out of playback, wherever the new
    /// reply is by then (not started, started, or received in full).
    func testTheReceiptRemovesOnlyTheEarlierRepliesWhateverStateTheNewReplyIsIn() throws {
        for newReplyFinished in [false, true] {
            var input = typing()
            var ledger = VoicePlaybackLedger()
            input.receive(created("old"))
            ledger.bufferScheduled(responseID: "old")
            let submission = try XCTUnwrap(input.submit(draft: "Stop"))
            input.receive(created("answer"))
            let answer = ledger.bufferScheduled(responseID: "answer")
            if newReplyFinished { _ = ledger.responseFinished(responseID: "answer") }

            input.receive(receipt(submission.clientMessageID, .accepted(messageID: "m1")))
            let retirement = ledger.retire(responseIDs: input.silencedResponses)
            XCTAssertEqual(retirement.keptSequences, [answer])
            XCTAssertEqual(retirement.receipts.map(\.responseID), ["old"])
        }
    }

    func testARejectionSilencesNothing() throws {
        var input = typing()
        input.receive(created("old"))
        let submission = try XCTUnwrap(input.submit(draft: "Stop"))
        input.receive(receipt(submission.clientMessageID, .rejected(.busy)))
        XCTAssertFalse(input.isSilenced(responseID: "old"))
    }

    func testWithInterruptionDisabledTheCurrentReplyFinishesAndTheNextSendWorks() throws {
        var input = typing(interrupts: false)
        input.receive(created("old"))
        let first = try XCTUnwrap(input.submit(draft: "Hello"))
        input.receive(receipt(first.clientMessageID, .accepted(messageID: "m1")))
        XCTAssertFalse(input.isSilenced(responseID: "old"))

        input.receive(created("next"))
        let second = try XCTUnwrap(input.submit(draft: "Again"))
        XCTAssertEqual(
            input.receive(receipt(second.clientMessageID, .accepted(messageID: "m2"))),
            .accepted(text: "Again")
        )
        XCTAssertFalse(input.isSilenced(responseID: "next"))
    }

    // MARK: Unanswered

    func testTheUnansweredNoticeFollowsOnlyTheMessageThisCallAccepted() throws {
        var input = typing()
        input.receive(.replyUnavailable(messageID: "m1", reason: .timeout))
        XCTAssertNil(input.notice, "A notice for a message this call never accepted stays silent")

        let submission = try XCTUnwrap(input.submit(draft: "Hello"))
        input.receive(receipt(submission.clientMessageID, .accepted(messageID: "m1")))
        input.receive(.replyUnavailable(messageID: "m1", reason: .ambiguous))
        XCTAssertEqual(input.notice, .unanswered)

        // The next Send is a new message and clears the notice.
        XCTAssertNotNil(input.submit(draft: "Hello again"))
        XCTAssertNil(input.notice)
    }

    // MARK: Disconnect uncertainty

    func testASilentSocketLeavesTheOutcomeUnknownAndNeverResendsOnItsOwn() throws {
        var input = typing()
        let first = try XCTUnwrap(input.submit(draft: "Hello"))
        input.outcomeUnknown(first.clientMessageID)
        XCTAssertEqual(input.notice, .unconfirmed)
        XCTAssertFalse(input.isSending)

        // Pressing Send again with the same text on this connection reuses the id: the relay answers from its record.
        let again = try XCTUnwrap(input.submit(draft: "Hello"))
        XCTAssertEqual(again.clientMessageID, first.clientMessageID)
        // Other text is a new message with its own id.
        input.outcomeUnknown(again.clientMessageID)
        let other = try XCTUnwrap(input.submit(draft: "Different"))
        XCTAssertNotEqual(other.clientMessageID, first.clientMessageID)
    }

    /// The screen's timeout runs while a message is pending; it may end only when that message is answered.
    func testALateReceiptForAnEarlierMessageLeavesTheNewPendingOneAlone() throws {
        var input = typing()
        let a = try XCTUnwrap(input.submit(draft: "A"))
        input.outcomeUnknown(a.clientMessageID)
        let b = try XCTUnwrap(input.submit(draft: "B"))
        XCTAssertEqual(input.pendingMessageID, b.clientMessageID)

        XCTAssertEqual(input.receive(receipt(a.clientMessageID, .accepted(messageID: "ma"))), .accepted(text: "A"))
        XCTAssertEqual(input.pendingMessageID, b.clientMessageID, "A's receipt does not answer B")
        XCTAssertTrue(input.isSending)
        XCTAssertEqual(input.receive(receipt("unknown-id", .accepted(messageID: "mx"))), .ignored)
        XCTAssertEqual(input.pendingMessageID, b.clientMessageID)

        XCTAssertEqual(input.receive(receipt(b.clientMessageID, .accepted(messageID: "mb"))), .accepted(text: "B"))
        XCTAssertNil(input.pendingMessageID)
    }

    func testALateRefusalOfAnEarlierMessageDoesNotSpeakForTheNewPendingOne() throws {
        var input = typing()
        let a = try XCTUnwrap(input.submit(draft: "A"))
        input.outcomeUnknown(a.clientMessageID)
        let b = try XCTUnwrap(input.submit(draft: "B"))

        XCTAssertEqual(input.receive(receipt(a.clientMessageID, .rejected(.busy))), .rejected)
        XCTAssertNil(input.notice, "B is still waiting; A's refusal is not B's status")
        XCTAssertEqual(input.pendingMessageID, b.clientMessageID)

        input.receive(receipt(b.clientMessageID, .rejected(.busy)))
        XCTAssertEqual(input.notice, .rejected(.busy), "B's own refusal is shown, and the draft can be sent again")
        XCTAssertNotNil(input.submit(draft: "B"))
    }

    func testALateAcceptanceDoesNotClearTheWaitingNoticeOfTheMessageStillPending() throws {
        var input = typing()
        let a = try XCTUnwrap(input.submit(draft: "A"))
        input.outcomeUnknown(a.clientMessageID)
        _ = try XCTUnwrap(input.submit(draft: "B"))
        XCTAssertNil(input.submit(draft: "C"))
        XCTAssertEqual(input.notice, .confirming)
        input.receive(receipt(a.clientMessageID, .accepted(messageID: "ma")))
        XCTAssertEqual(input.notice, .confirming)
    }

    func testALateReceiptSettlesAnUnconfirmedMessage() throws {
        var input = typing()
        let first = try XCTUnwrap(input.submit(draft: "Hello"))
        input.outcomeUnknown(first.clientMessageID)
        let outcome = input.receive(receipt(first.clientMessageID, .accepted(messageID: "m1")))
        XCTAssertEqual(outcome, .accepted(text: "Hello"))
        XCTAssertNil(input.notice)
    }

    func testADroppedConnectionNeedsAFreshAnnouncementAndANewIdBeforeTheNextSend() throws {
        var input = typing()
        input.receive(created("old"))
        let first = try XCTUnwrap(input.submit(draft: "Hello"))
        input.connectionLost()
        XCTAssertEqual(input.notice, .unconfirmed)
        XCTAssertFalse(input.isAvailable)
        XCTAssertFalse(input.isSending)
        XCTAssertNil(input.submit(draft: "Hello"), "Nothing goes out until the new connection announces typing")

        input.receive(ready)
        XCTAssertNil(input.submit(draft: "Hello"), "The first press after a drop only warns; the relay may already have it")
        XCTAssertEqual(input.notice, .mayBeSent)
        let second = try XCTUnwrap(input.submit(draft: "Hello"), "The second, deliberate press sends it")
        XCTAssertNotEqual(second.clientMessageID, first.clientMessageID, "An id is never resent on another connection")
        // Audio of the old connection is not carried over.
        XCTAssertFalse(input.isSilenced(responseID: "old"))
    }

    func testADifferentTextAfterADropSendsAtOnceAndEditingBackStillWarns() throws {
        var input = typing()
        _ = try XCTUnwrap(input.submit(draft: "Hello"))
        input.connectionLost()
        input.receive(ready)
        XCTAssertNil(input.submit(draft: "Hello"))
        let other = try XCTUnwrap(input.submit(draft: "Something else"))
        input.receive(receipt(other.clientMessageID, .rejected(.busy)))
        XCTAssertNil(input.submit(draft: "Hello"), "Returning to the dropped text warns again")
        XCTAssertEqual(input.notice, .mayBeSent)
    }

    func testDismissingTheWarningDoesNotLetTheNextPressThrough() throws {
        var input = typing()
        _ = try XCTUnwrap(input.submit(draft: "Hello"))
        input.connectionLost()
        input.receive(ready)
        XCTAssertNil(input.submit(draft: "Hello"))
        input.dismissNotice()
        XCTAssertNil(input.submit(draft: "Hello"))
        XCTAssertNotNil(input.submit(draft: "Hello"))
    }

    func testADropTurnsInterruptionOffAndOnlyTheNextReadyAnnouncementDecidesItAgain() throws {
        var input = typing(interrupts: true)
        XCTAssertTrue(input.interruptsResponse)
        input.connectionLost()
        XCTAssertFalse(input.interruptsResponse, "Nothing may interrupt a reply on a connection that has not announced typing")
        XCTAssertFalse(input.isAvailable)

        input.receive(.inputTextReady(maxChars: 4_000, interruptResponse: false))
        XCTAssertFalse(input.interruptsResponse)
        input.receive(ready)
        XCTAssertTrue(input.interruptsResponse)
    }

    func testAReconnectClearsAStaleRefusalButKeepsTheUnknownDeliveryWarning() throws {
        for reason in [VoiceTypedInputRejection.busy, .notReady] {
            var input = typing()
            let sent = try XCTUnwrap(input.submit(draft: "Hello"))
            input.receive(receipt(sent.clientMessageID, .rejected(reason)))
            XCTAssertEqual(input.notice, .rejected(reason))
            input.connectionLost()
            XCTAssertNil(input.notice, "A refusal belongs to the connection that gave it")
        }

        var input = typing()
        _ = try XCTUnwrap(input.submit(draft: "Hello"))
        XCTAssertNil(input.submit(draft: "Hello"))
        XCTAssertEqual(input.notice, .confirming)
        input.connectionLost()
        XCTAssertEqual(input.notice, .unconfirmed, "A message with an unknown outcome is still warned about")
        input.receive(ready)
        XCTAssertNil(input.submit(draft: "Hello"))
        XCTAssertEqual(input.notice, .mayBeSent)
    }

    func testARetryOfAnUnconfirmedMessageKeepsTheRepliesFromTheFirstPress() throws {
        var input = typing()
        input.receive(created("old"))
        let first = try XCTUnwrap(input.submit(draft: "Stop"))
        input.outcomeUnknown(first.clientMessageID)
        // A reply that started after the first press, then the retry of the same text under the same id.
        input.receive(created("answer"))
        let retry = try XCTUnwrap(input.submit(draft: "Stop"))
        XCTAssertEqual(retry.clientMessageID, first.clientMessageID)
        input.receive(receipt(retry.clientMessageID, .accepted(messageID: "m1")))
        XCTAssertTrue(input.isSilenced(responseID: "old"))
        XCTAssertFalse(input.isSilenced(responseID: "answer"), "The retry must not silence the answer to the message")
    }

    /// A retry the call refuses before writing says nothing about the first Send, which left the phone and may be saved.
    func testARefusedRetryKeepsTheUnconfirmedPressWithItsChatAndHandsItOverOnce() throws {
        var input = typing()
        let chat = VoiceHeldPress.LaunchOrigin(epoch: 1, chatSessionID: "7")
        let composer = ComposerDraft(text: "Book it")
        let a = try XCTUnwrap(input.submit(draft: "Book it", scope: scope(), launchOrigin: chat))
        input.outcomeUnknown(a.clientMessageID)
        let other = try XCTUnwrap(input.submit(draft: "Call mum", scope: scope()))
        input.outcomeUnknown(other.clientMessageID)

        // Send again from the untouched draft, refused before anything is written.
        let retry = try XCTUnwrap(input.submit(
            draft: "Book it", scope: scope(),
            origin: .init(composer: composer, claim: VoicePressClaim(clientMessageID: a.clientMessageID, composer: composer))
        ))
        XCTAssertEqual(retry.clientMessageID, a.clientMessageID)
        input.sendRefused(a.clientMessageID)
        XCTAssertEqual(input.notice, .unconfirmed)
        XCTAssertEqual(input.uncertainPresses.map(\.clientMessageID), [a.clientMessageID, other.clientMessageID])
        XCTAssertEqual(input.uncertainPresses.first?.heldPress, a.heldPress, "same id, conversation and Chat")

        // A first Send that is refused never left the phone and holds nothing.
        let fresh = try XCTUnwrap(input.submit(draft: "Never written", scope: scope()))
        input.sendRefused(fresh.clientMessageID)
        XCTAssertEqual(input.notice, .notReady)
        XCTAssertFalse(input.uncertainPresses.contains { $0.clientMessageID == fresh.clientMessageID })

        // Dan ends the call: the press reaches its source Chat once, and nothing is sent again.
        var inbox = VoiceTypedHandoffInbox(epoch: 1)
        let handoff = try XCTUnwrap(VoiceTypedHandoff(
            draft: "", presses: input.uncertainPresses.map { VoiceTypedHandoff.Press($0) },
            notice: input.uncertaintyNotice))
        inbox.deposit(handoff, epoch: 1)
        let taken = try XCTUnwrap(inbox.take(epoch: 1))
        XCTAssertEqual(taken.presses.filter { $0.held?.clientMessageID == a.clientMessageID }.count, 1)
        XCTAssertEqual(taken.presses.first?.held?.originChatSessionID(epoch: 1), "7")
        XCTAssertEqual(taken.notice, .unconfirmed)
        XCTAssertNil(inbox.take(epoch: 1))

        // A late receipt still settles exactly the retried press.
        input.receive(receipt(a.clientMessageID, .accepted(messageID: "m1")))
        XCTAssertEqual(input.uncertainPresses.map(\.clientMessageID), [other.clientMessageID])
    }

    func testARetryKeepsTheCallsChatWhileANewCallTakesOnlyItsOwnStagedOne() {
        let chat = VoiceHeldPress.LaunchOrigin(epoch: 1, chatSessionID: "7")
        let other = VoiceHeldPress.LaunchOrigin(epoch: 1, chatSessionID: "9")
        func origin(
            retry: Bool, carPlay: Bool = false, epoch: Int? = 1,
            staged: VoiceHeldPress.LaunchOrigin? = nil, call: VoiceHeldPress.LaunchOrigin? = nil
        ) -> VoiceHeldPress.LaunchOrigin? {
            .forConnection(isRetry: retry, fromCarPlay: carPlay, epoch: epoch, staged: staged, call: call)
        }
        XCTAssertEqual(origin(retry: false, staged: chat), chat)
        XCTAssertEqual(origin(retry: true, call: chat), chat)
        XCTAssertEqual(origin(retry: true, staged: other, call: chat), chat, "a Chat opened since does not take the call")
        XCTAssertNil(origin(retry: false, call: chat), "a new call from Home takes no earlier call's Chat")
        XCTAssertNil(origin(retry: true), "an originless call stays originless")
        XCTAssertNil(origin(retry: true, carPlay: true, call: chat))
        XCTAssertNil(origin(retry: true, epoch: 2, call: chat), "another sign-in never inherits it")
        XCTAssertNil(origin(retry: true, epoch: nil, call: chat))
    }

    /// Send again is one press's retry only from the composer that press left untouched. The words never decide it.
    func testAnUntouchedDraftRetriesItsOwnPressWhileAnEditedAndRetypedOneIsANewMessageThatLeavesTheFirstRecoverable() throws {
        var input = typing()
        input.receive(created("old"))
        var composer = ComposerDraft(text: "Stop")
        let a = try XCTUnwrap(input.submit(draft: composer.text, scope: scope(), origin: .init(composer: composer, claim: nil)))
        let claimA = VoicePressClaim(clientMessageID: a.clientMessageID, composer: composer)
        input.outcomeUnknown(a.clientMessageID)
        input.receive(created("answer"))

        // Exactly as the press left it: the same press, its own id and the replies that existed at its first press.
        XCTAssertEqual(VoiceTypedInput.DraftOrigin(composer: composer, claim: claimA), .untouched(pressID: a.clientMessageID))
        let retry = try XCTUnwrap(
            input.submit(draft: composer.text, scope: scope(), origin: .init(composer: composer, claim: claimA))
        )
        XCTAssertEqual(retry, a)
        input.outcomeUnknown(retry.clientMessageID)

        // Edited away and back to the same words: a new message under a new id, and the first press is not forgotten.
        composer.replace(with: "Stop!")
        composer.replace(with: "Stop")
        XCTAssertEqual(composer.text, "Stop")
        let origin = VoiceTypedInput.DraftOrigin(composer: composer, claim: claimA)
        XCTAssertEqual(origin, .edited)
        let b = try XCTUnwrap(input.submit(draft: composer.text, scope: scope(), origin: origin))
        XCTAssertNotEqual(b.clientMessageID, a.clientMessageID)
        XCTAssertEqual(input.pendingMessageID, b.clientMessageID)
        input.outcomeUnknown(b.clientMessageID)

        // Neither was confirmed before the call dropped. The owner's History names each by its own id.
        input.connectionLost()
        input.receive(ready)
        XCTAssertEqual(input.uncertainSessionIDs(epoch: 1), ["12"])
        let onlyA = try history([stored("88", voiceEcho(a.clientMessageID, source: "88"))])
        XCTAssertEqual(input.settle(history: onlyA, epoch: 1).map(\.clientMessageID), [a.clientMessageID])
        XCTAssertEqual(input.uncertaintyNotice, .unconfirmed, "B is still unknown")
        let onlyB = try history([stored("90", voiceEcho(b.clientMessageID, source: "90"))])
        XCTAssertEqual(input.settle(history: onlyB, epoch: 1).map(\.clientMessageID), [b.clientMessageID])
        XCTAssertNil(input.uncertaintyNotice)

        // A consumed or replaced composer owns no press: the claim never names a draft started after it.
        _ = composer.consume()
        composer.replace(with: "Stop")
        XCTAssertEqual(VoiceTypedInput.DraftOrigin(composer: composer, claim: claimA), .edited)
        XCTAssertEqual(VoiceTypedInput.DraftOrigin(composer: composer, claim: nil), .edited)
    }

    func testTheSameWordsInAnotherConversationAreANewPressAndTheFirstStaysInItsOwn() throws {
        var input = typing()
        let composer = ComposerDraft(text: "Hello")
        let a = try XCTUnwrap(input.submit(draft: "Hello", scope: scope("12"), origin: .init(composer: composer, claim: nil)))
        let claimA = VoicePressClaim(clientMessageID: a.clientMessageID, composer: composer)
        input.outcomeUnknown(a.clientMessageID)

        // The composer is untouched, but the press would go to another conversation: it is not a retry of A.
        let b = try XCTUnwrap(
            input.submit(draft: "Hello", scope: scope("13"), origin: .init(composer: composer, claim: claimA))
        )
        XCTAssertNotEqual(b.clientMessageID, a.clientMessageID)
        XCTAssertEqual(b.scope, scope("13"))
        XCTAssertEqual(a.scope, scope("12"))
        input.outcomeUnknown(b.clientMessageID)

        input.connectionLost()
        input.receive(ready)
        XCTAssertEqual(input.uncertainSessionIDs(epoch: 1), ["12", "13"])
        let inTheOtherConversation = try history([stored("88", session: "13", voiceEcho(a.clientMessageID, source: "88"))])
        XCTAssertTrue(input.settle(history: inTheOtherConversation, epoch: 1).isEmpty, "A was made for conversation 12")
        let own = try history([stored("88", session: "12", voiceEcho(a.clientMessageID, source: "88"))])
        XCTAssertEqual(input.settle(history: own, epoch: 1).map(\.clientMessageID), [a.clientMessageID])
        XCTAssertEqual(input.uncertainSessionIDs(epoch: 1), ["13"])
    }

    /// The screen cancels the pending message's timeout only while nothing is pending, and clears the composer only for
    /// the press that owns it. A late answer to A is neither.
    func testALateAnswerToAnEarlierPressNeitherEndsTheNewPressesTimeoutNorClearsItsRetypedWords() throws {
        for lateAccepted in [true, false] {
            var input = typing()
            var composer = ComposerDraft(text: "Stop")
            let a = try XCTUnwrap(input.submit(draft: "Stop", scope: scope(), origin: .edited))
            let claimA = VoicePressClaim(clientMessageID: a.clientMessageID, composer: composer)
            input.outcomeUnknown(a.clientMessageID)
            composer.replace(with: "Stop?")
            composer.replace(with: "Stop")
            let b = try XCTUnwrap(
                input.submit(draft: "Stop", scope: scope(), origin: .init(composer: composer, claim: claimA))
            )
            let claimB = VoicePressClaim(clientMessageID: b.clientMessageID, composer: composer)
            XCTAssertNotEqual(b.clientMessageID, a.clientMessageID)

            let late: VoiceTypedInputReceiptStatus = lateAccepted ? .accepted(messageID: "ma") : .rejected(.busy)
            let outcome = input.receive(receipt(a.clientMessageID, late))
            XCTAssertEqual(outcome, lateAccepted ? .accepted(text: "Stop") : .rejected)
            XCTAssertTrue(input.isSending, "B is still waiting, so its timeout is not cancelled")
            XCTAssertEqual(input.pendingMessageID, b.clientMessageID)
            XCTAssertNil(input.notice, "A's answer is not B's status")
            XCTAssertFalse(claimB.holds(clientMessageID: a.clientMessageID, composer: composer), "A does not own B's words")
            XCTAssertEqual(composer.text, "Stop")

            XCTAssertTrue(claimB.holds(clientMessageID: b.clientMessageID, composer: composer))
            XCTAssertEqual(input.receive(receipt(b.clientMessageID, .accepted(messageID: "mb"))), .accepted(text: "Stop"))
            XCTAssertFalse(input.isSending)
        }
    }

    func testStoredResponseIDsAreBounded() throws {
        var input = typing()
        for index in 0..<500 { input.receive(created("r\(index)")) }
        let submission = try XCTUnwrap(input.submit(draft: "Stop"))
        input.receive(receipt(submission.clientMessageID, .accepted(messageID: "m1")))
        XCTAssertLessThanOrEqual(input.silencedResponses.count, 64)
        XCTAssertTrue(input.isSilenced(responseID: "r499"), "The newest replies are the ones still playing")
        XCTAssertFalse(input.isSilenced(responseID: "r0"))
        for round in 0..<40 {
            for index in 0..<10 { input.receive(created("x\(round)-\(index)")) }
            let next = try XCTUnwrap(input.submit(draft: "Again \(round)"))
            input.receive(receipt(next.clientMessageID, .accepted(messageID: "m\(round)")))
        }
        XCTAssertLessThanOrEqual(input.silencedResponses.count, 64)
    }

    func testUnconfirmedMessagesAndDroppedTextsAreBounded() throws {
        var input = typing()
        for index in 0..<40 {
            let submission = try XCTUnwrap(input.submit(draft: "Message \(index)"))
            input.outcomeUnknown(submission.clientMessageID)
        }
        input.connectionLost()
        input.receive(ready)
        // The oldest were forgotten and send at once; the newest still warn.
        XCTAssertNotNil(input.submit(draft: "Message 0"))
        input.connectionLost()
        input.receive(ready)
        XCTAssertNil(input.submit(draft: "Message 39"))
        XCTAssertNotNil(input.submit(draft: "Message 24"), "Message 24 was forgotten with the oldest")
    }

    func testTheNoticeAtTheEndOfACallNamesOnlyWhatIsUncertain() throws {
        var input = typing()
        XCTAssertNil(input.uncertaintyNotice)
        let sent = try XCTUnwrap(input.submit(draft: "Hello"))
        XCTAssertEqual(input.uncertaintyNotice, .unconfirmed, "A message still waiting for its receipt is uncertain")
        input.receive(receipt(sent.clientMessageID, .accepted(messageID: "m1")))
        XCTAssertNil(input.uncertaintyNotice)
    }

    func testTheDropWarningSurvivesDismissEndAndADifferentAcceptedSend() throws {
        var input = typing()
        let lost = try XCTUnwrap(input.submit(draft: "Hello", scope: scope()))
        input.connectionLost()
        XCTAssertEqual(input.uncertaintyNotice, .unconfirmed, "A drop with no confirmation is still uncertain")

        input.receive(ready)
        XCTAssertNil(input.submit(draft: "Hello"))
        input.dismissNotice()
        XCTAssertNotNil(input.uncertaintyNotice, "Dismissing the notice does not settle the message")

        let other = try XCTUnwrap(input.submit(draft: "Something else"))
        input.receive(receipt(other.clientMessageID, .accepted(messageID: "m1")))
        XCTAssertNil(input.notice)
        XCTAssertNotNil(input.uncertaintyNotice, "Another accepted message does not confirm the dropped one")

        XCTAssertNil(input.submit(draft: "Hello"), "Dismissing cleared the warning, so the text warns once more")
        let again = try XCTUnwrap(input.submit(draft: "Hello"))
        XCTAssertNotEqual(again.clientMessageID, lost.clientMessageID)
        input.receive(receipt(again.clientMessageID, .accepted(messageID: "m2")))
        XCTAssertNotNil(input.uncertaintyNotice, "A deliberate repeat that was accepted is not the dropped message's confirmation")
        XCTAssertEqual(input.settle(try receipt(lost.clientMessageID), epoch: 1)?.text, "Hello")
        XCTAssertNil(input.uncertaintyNotice, "Only the message's own confirmation settles it")
        XCTAssertNil(input.notice)
    }

    // MARK: Handoff to Chat

    func testTheHandoffCarriesTheWordsAndOnlyAnUncertaintyNotice() {
        XCTAssertNil(VoiceTypedHandoff(draft: "  ", notice: .tooLong))
        XCTAssertEqual(VoiceTypedHandoff(draft: " Hello ", notice: .rejected(.busy))?.notice, nil)
        XCTAssertEqual(VoiceTypedHandoff(draft: "Hello", notice: .unconfirmed)?.notice, .unconfirmed)
        XCTAssertEqual(VoiceTypedHandoff(draft: "", notice: .mayBeSent)?.text, "")
    }

    func testChatKeepsItsOwnDraftAndTheHandoffJoinsAfterIt() throws {
        let handoff = try XCTUnwrap(VoiceTypedHandoff(draft: "From voice", notice: nil))
        XCTAssertEqual(handoff.merged(into: ComposerDraft()).text, "From voice")

        var existing = ComposerDraft()
        existing.replace(with: "Already writing")
        XCTAssertEqual(handoff.merged(into: existing).text, "Already writing\nFrom voice")

        existing.replace(with: "From voice")
        XCTAssertEqual(handoff.merged(into: existing).text, "From voice", "The same words are not added twice")

        let noticeOnly = try XCTUnwrap(VoiceTypedHandoff(draft: "", notice: .unconfirmed))
        existing.replace(with: "Mine")
        XCTAssertEqual(noticeOnly.merged(into: existing).text, "Mine")
    }

    func testTheInboxDeliversOnceToTheEpochItWasMadeFor() throws {
        var inbox = VoiceTypedHandoffInbox(epoch: 3)
        let handoff = try XCTUnwrap(VoiceTypedHandoff(draft: "Words", notice: .unconfirmed))
        let before = inbox.revision
        XCTAssertTrue(inbox.deposit(handoff, epoch: 3))
        XCTAssertGreaterThan(inbox.revision, before, "A Chat that is already visible can see a new handoff arrive")
        XCTAssertNil(inbox.take(epoch: 2), "A Chat of another epoch takes nothing and leaves it")
        XCTAssertEqual(inbox.take(epoch: 3), handoff)
        XCTAssertNil(inbox.take(epoch: 3), "Delivered exactly once")
    }

    func testSuccessiveHandoffsBeforeChatLooksAreDeliveredOnceInOrderWithTheStrongerWarning() throws {
        var inbox = VoiceTypedHandoffInbox(epoch: 1)
        let first = try XCTUnwrap(VoiceTypedHandoff(draft: "First", notice: .unconfirmed))
        let second = try XCTUnwrap(VoiceTypedHandoff(draft: "Second", notice: .mayBeSent))
        let third = try XCTUnwrap(VoiceTypedHandoff(draft: "", notice: .unconfirmed))
        inbox.deposit(first, epoch: 1)
        inbox.deposit(second, epoch: 1)
        inbox.deposit(third, epoch: 1)
        let taken = try XCTUnwrap(inbox.take(epoch: 1))
        XCTAssertEqual(taken.text, "First\nSecond")
        XCTAssertEqual(taken.notice, .mayBeSent)
        XCTAssertNil(inbox.take(epoch: 1))
    }

    func testASessionChangeDropsWhatWaitsAndRefusesLateHandoffs() throws {
        var inbox = VoiceTypedHandoffInbox(epoch: 1)
        let handoff = try XCTUnwrap(VoiceTypedHandoff(draft: "Old account", notice: .unconfirmed))
        inbox.deposit(handoff, epoch: 1)

        inbox.invalidate()
        XCTAssertNil(inbox.currentEpoch)
        XCTAssertNil(inbox.take(epoch: 1), "Sign-out drops it before anything can adopt it")
        XCTAssertFalse(inbox.deposit(handoff, epoch: 1), "A late end or failure of the old call is refused")

        inbox.activate(epoch: 2)
        XCTAssertEqual(inbox.currentEpoch, 2)
        XCTAssertFalse(inbox.deposit(handoff, epoch: 1), "A call that started in the old epoch stays refused")
        XCTAssertNil(inbox.take(epoch: 2), "The new account's Chat finds nothing from the old one")
        XCTAssertTrue(inbox.deposit(handoff, epoch: 2))
    }

    func testActivatingANewEpochDropsAWaitingHandoffEvenWithoutAnInvalidate() throws {
        var inbox = VoiceTypedHandoffInbox(epoch: 1)
        inbox.deposit(try XCTUnwrap(VoiceTypedHandoff(draft: "Old", notice: nil)), epoch: 1)
        inbox.activate(epoch: 2)
        XCTAssertNil(inbox.take(epoch: 2))
        XCTAssertNil(inbox.take(epoch: 1))
    }

    /// What the call hands to Chat is decided by the owner's History through the press's own id, and the draft it owns
    /// only while it is exactly as that press left it. Words, another device and another account decide nothing.
    func testWhatTheCallHandsToChatFollowsTheOwnersHistoryByIDAndKeepsLaterEdits() throws {
        func uncertainPress() throws -> (VoiceTypedInput, VoiceTypedInput.Submission, VoicePressClaim, ComposerDraft) {
            var input = typing()
            let composer = ComposerDraft(text: "Hello")
            let sent = try XCTUnwrap(input.submit(draft: composer.text, scope: scope(), origin: .edited))
            let claim = VoicePressClaim(clientMessageID: sent.clientMessageID, composer: composer)
            input.outcomeUnknown(sent.clientMessageID)
            input.connectionLost()
            input.receive(ready)
            return (input, sent, claim, composer)
        }
        // What the screen hands to Chat when the call ends (`VoiceScreenModel.resetTypedInput`): each unknown press as its
        // own request, and the draft only when no press owns it.
        func handoff(_ input: VoiceTypedInput, _ claim: VoicePressClaim, _ composer: ComposerDraft) -> VoiceTypedHandoff? {
            let uncertain = input.uncertainPresses
            let isAPress = uncertain.contains { claim.holds(clientMessageID: $0.clientMessageID, composer: composer) }
            return VoiceTypedHandoff(
                draft: isAPress ? "" : composer.text, pressTexts: uncertain.map(\.text), notice: input.uncertaintyNotice
            )
        }
        // The screen's rule when History names a stored press: clear the composer only while it is that press's own.
        func settled(
            _ input: inout VoiceTypedInput, _ claim: VoicePressClaim, _ composer: inout ComposerDraft,
            _ page: ChatHistoryPage, epoch: Int = 1
        ) throws {
            for press in input.settle(history: page, epoch: epoch)
            where claim.holds(clientMessageID: press.clientMessageID, composer: composer) { _ = composer.consume() }
        }

        // An old server, another device's identical words and another account's proof all leave it uncertain, with its
        // words and its warning going to Chat, never resent and never cleared by matching words.
        var (input, sent, claim, composer) = try uncertainPress()
        let nothing = try history([
            stored("89", text: "Hello"),
            stored("90", text: "Hello", voiceEcho(UUID().uuidString.lowercased(), source: "90")),
        ])
        try settled(&input, claim, &composer, nothing)
        let own = try history([stored("88", voiceEcho(sent.clientMessageID, source: "88"))])
        try settled(&input, claim, &composer, own, epoch: 2)
        XCTAssertEqual(composer.text, "Hello")
        XCTAssertEqual(
            handoff(input, claim, composer),
            VoiceTypedHandoff(draft: "", pressTexts: ["Hello"], notice: .unconfirmed),
            "The press goes to Chat as a request of its own, not as the unsent draft that syncs"
        )

        // The owner's own History names the press: the untouched draft is its own and leaves, with the warning.
        try settled(&input, claim, &composer, own)
        XCTAssertEqual(composer.text, "")
        XCTAssertNil(handoff(input, claim, composer))

        // Edited after the press, the draft is newer than it: it stays whole and goes on as ordinary words, while the
        // warning ends because that press is accounted for.
        (input, sent, claim, composer) = try uncertainPress()
        composer.replace(with: "Hello, and one more thing")
        XCTAssertEqual(
            handoff(input, claim, composer),
            VoiceTypedHandoff(draft: "Hello, and one more thing", pressTexts: ["Hello"], notice: .unconfirmed),
            "The press and the later edit are two things, and neither takes the other's place"
        )
        try settled(&input, claim, &composer, try history([stored("88", voiceEcho(sent.clientMessageID, source: "88"))]))
        XCTAssertEqual(composer.text, "Hello, and one more thing")
        XCTAssertEqual(
            handoff(input, claim, composer),
            VoiceTypedHandoff(draft: "Hello, and one more thing", notice: nil)
        )
    }

    func testTwoUnknownPressesWithTheSameWordsAreTwoRequestsAndSeveralHandoffsKeepEveryOne() throws {
        var input = typing()
        var composer = ComposerDraft(text: "Stop")
        let a = try XCTUnwrap(input.submit(draft: "Stop", scope: scope(), origin: .edited))
        let claimA = VoicePressClaim(clientMessageID: a.clientMessageID, composer: composer)
        input.outcomeUnknown(a.clientMessageID)
        composer.replace(with: "Stop!")
        composer.replace(with: "Stop")
        let b = try XCTUnwrap(
            input.submit(draft: "Stop", scope: scope(), origin: .init(composer: composer, claim: claimA))
        )
        XCTAssertEqual(input.uncertainPresses.map(\.clientMessageID), [a.clientMessageID, b.clientMessageID])
        input.connectionLost()
        XCTAssertEqual(input.uncertainPresses.map(\.clientMessageID), [a.clientMessageID, b.clientMessageID])

        let first = try XCTUnwrap(
            VoiceTypedHandoff(draft: "", pressTexts: input.uncertainPresses.map(\.text), notice: input.uncertaintyNotice)
        )
        XCTAssertEqual(first.pressTexts, ["Stop", "Stop"], "Two deliberate sends of the same words are two messages")

        // Another call ends before Chat looks: every request stays, in order, and ordinary words join once.
        var inbox = VoiceTypedHandoffInbox(epoch: 1)
        XCTAssertTrue(inbox.deposit(first, epoch: 1))
        let later = try XCTUnwrap(VoiceTypedHandoff(draft: "More", pressTexts: ["Later"], notice: .mayBeSent))
        XCTAssertTrue(inbox.deposit(later, epoch: 1))
        XCTAssertEqual(
            inbox.take(epoch: 1),
            VoiceTypedHandoff(draft: "More", pressTexts: ["Stop", "Stop", "Later"], notice: .mayBeSent)
        )
        XCTAssertNil(inbox.take(epoch: 1), "Delivered once")

        // A handoff made without an unknown press still reads as before.
        XCTAssertEqual(VoiceTypedHandoff(draft: " Hi ", notice: nil)?.text, "Hi")
        XCTAssertEqual(VoiceTypedHandoff(draft: " Hi ", notice: nil)?.pressTexts, [])
        XCTAssertNil(VoiceTypedHandoff(draft: "", pressTexts: ["  "], notice: .rejected(.busy)))
    }

    func testANewCallStartsClean() throws {
        var input = typing()
        _ = input.submit(draft: "Hello")
        input.connectionLost()
        input.reset()
        XCTAssertEqual(input, VoiceTypedInput())
    }

    // MARK: History proof of a typed press

    private func stored(
        _ id: String, session: String = "12", role: String = "dan", text: String = "Hello", _ echo: [String: Any] = [:]
    ) -> [String: Any] {
        var fields: [String: Any] = [
            "id": id, "sessionId": session, "channel": "voice", "language": "en", "role": role, "text": text,
            "at": "2026-11-22T12:00:00Z", "interrupted": false, "toolCalls": [], "attachments": [],
        ]
        fields.merge(echo) { $1 }
        return fields
    }

    private func voiceEcho(_ id: String, kind: String = "voice", source: String) -> [String: Any] {
        ["submissionId": id, "submissionKind": kind, "sourceTurnId": source]
    }

    private func history(_ rows: [[String: Any]], next: String? = nil) throws -> ChatHistoryPage {
        var body: [String: Any] = ["messages": rows]
        if let next { body["nextCursor"] = next }
        return try JSONDecoder().decode(ChatHistoryPage.self, from: JSONSerialization.data(withJSONObject: body))
    }

    private func scope(_ session: String = "12", epoch: Int = 1) -> VoiceHeldPress.Scope? {
        VoiceHeldPress.Scope(epoch: epoch, sessionID: session)
    }

    func testAStoredTypedVoiceMessageNamesItsPressByTheIDItWasSentUnderAndNothingMore() throws {
        var input = typing()
        let sent = try XCTUnwrap(input.submit(draft: "Hello", scope: scope()))
        XCTAssertEqual(sent.clientMessageID, sent.clientMessageID.lowercased(), "The phone sends a lowercase UUID")
        let press = sent.heldPress

        for echoed in [sent.clientMessageID, sent.clientMessageID.uppercased()] {
            let id = try XCTUnwrap(ChatSubmissionID(echoed))
            // A standalone press is its own root; a correction that joined a running press names that press.
            XCTAssertEqual(
                press.receipt(in: try history([stored("88", voiceEcho(echoed, source: "88"))]), epoch: 1),
                VoicePressReceipt(submissionID: id, sessionID: "12", messageID: "88", sourceTurnID: "88")
            )
            XCTAssertEqual(
                press.receipt(in: try history([stored("91", voiceEcho(echoed, source: "70"))]), epoch: 1)?.sourceTurnID,
                "70"
            )
        }

        let rooted = VoiceHeldPress(clientMessageID: sent.clientMessageID, scope: scope(), knownRoot: "70")
        XCTAssertNotNil(rooted.receipt(in: try history([stored("91", voiceEcho(sent.clientMessageID, source: "70"))]), epoch: 1))
        XCTAssertNil(
            rooted.receipt(in: try history([stored("91", voiceEcho(sent.clientMessageID, source: "71"))]), epoch: 1),
            "A root that contradicts the one the press knows is not proof"
        )

        // A kind a newer server adds still decodes and never hides the page.
        let future = try history([stored("88", voiceEcho(sent.clientMessageID, kind: "later", source: "88"))])
        XCTAssertEqual(future.messages.first?.submissionKind, .other("later"))
    }

    func testNothingButTheOwnVoiceRowInTheOriginalConversationIsProofAndAnOldServerLeavesThePressRecoverable() throws {
        var input = typing()
        let sent = try XCTUnwrap(input.submit(draft: "Hello", scope: scope()))
        let id = sent.clientMessageID
        let another = UUID().uuidString.lowercased()
        input.outcomeUnknown(id)

        let nothing: [[String: Any]] = [
            stored("89", voiceEcho(another, source: "89")),
            stored("88"),
            stored("88", session: "99", voiceEcho(id, source: "88")),
            stored("88", role: "jarvis", voiceEcho(id, source: "88")),
            stored("88", voiceEcho(id, kind: "turn", source: "88")),
            stored("88", voiceEcho(id, kind: "steer", source: "70")),
            stored("88", voiceEcho(id, kind: "later", source: "88")),
            stored("88", ["submissionId": id, "sourceTurnId": "88"]),
            stored("88", ["submissionId": id, "submissionKind": "voice"]),
            stored("88", voiceEcho(id, source: "")),
            stored("88", voiceEcho("not-an-id", source: "88")),
        ]
        for row in nothing {
            let page = try history([row])
            var probe = input
            XCTAssertNil(sent.heldPress.receipt(in: page, epoch: 1), "\(row)")
            XCTAssertTrue(probe.settle(history: page, epoch: 1).isEmpty, "\(row)")
            XCTAssertEqual(probe.uncertaintyNotice, .unconfirmed, "\(row)")
        }

        let own = try history([stored("88", voiceEcho(id, source: "88"))])
        XCTAssertNil(sent.heldPress.receipt(in: own, epoch: 2), "Another signed-in session")
        let unscoped = VoiceHeldPress(clientMessageID: id, scope: nil)
        XCTAssertNil(unscoped.receipt(in: own, epoch: 1), "A press made before a conversation was confirmed")
    }

    func testAMatchSettlesThatPressOnceAndNeverImpliesAnAnswerOrReplaysAnything() throws {
        var input = typing()
        input.receive(created("old"))
        let first = try XCTUnwrap(input.submit(draft: "Hello", scope: scope()))
        input.outcomeUnknown(first.clientMessageID)
        let second = try XCTUnwrap(input.submit(draft: "Other", scope: scope()))
        input.outcomeUnknown(second.clientMessageID)
        input.connectionLost()
        input.receive(ready)
        XCTAssertEqual(input.uncertainSessionIDs(epoch: 1), ["12"])

        let firstPage = try history([stored("88", voiceEcho(first.clientMessageID.uppercased(), source: "88"))])
        XCTAssertEqual(
            input.settle(history: firstPage, epoch: 1),
            [.init(clientMessageID: first.clientMessageID, text: "Hello", messageID: "88")]
        )
        XCTAssertTrue(input.settle(history: firstPage, epoch: 1).isEmpty, "A press settles once")
        XCTAssertEqual(input.uncertaintyNotice, .unconfirmed, "The other press is still unknown")
        XCTAssertEqual(input.notice, .unconfirmed)

        // Storage only: nothing is marked accepted, silenced or unanswered.
        XCTAssertTrue(input.silencedResponses.isEmpty)
        input.receive(.replyUnavailable(messageID: "88", reason: .timeout))
        XCTAssertEqual(input.notice, .unconfirmed)

        let secondPage = try history([stored("90", text: "Other", voiceEcho(second.clientMessageID, source: "90"))])
        XCTAssertEqual(input.settle(history: secondPage, epoch: 1).map(\.text), ["Other"])
        XCTAssertNil(input.notice)
        XCTAssertNil(input.uncertaintyNotice)

        // The same words typed again are a new intent with their own id, sent at once.
        let again = try XCTUnwrap(input.submit(draft: "Hello", scope: scope()))
        XCTAssertNotEqual(again.clientMessageID, first.clientMessageID)
        XCTAssertNil(input.notice)
    }

    func testAnotherDevicesIdenticalWordsAreNotAMatchAndNothingIsResentByItself() throws {
        var input = typing()
        let lost = try XCTUnwrap(input.submit(draft: "Hello", scope: scope()))
        input.connectionLost()
        input.receive(ready)

        let windows = try history([
            stored("89", text: "Hello"),
            stored("90", text: "Hello", voiceEcho(UUID().uuidString.lowercased(), source: "90")),
        ])
        XCTAssertTrue(input.settle(history: windows, epoch: 1).isEmpty)
        XCTAssertEqual(input.uncertaintyNotice, .unconfirmed)
        XCTAssertNil(input.submit(draft: "Hello", scope: scope()), "The first press only warns; nothing is resent")
        XCTAssertEqual(input.notice, .mayBeSent)
        let deliberate = try XCTUnwrap(input.submit(draft: "Hello", scope: scope()))
        XCTAssertNotEqual(deliberate.clientMessageID, lost.clientMessageID, "A deliberate repeat has its own id")
    }

    func testAPressIsOnlySettledInTheConversationAndSessionItWasMadeIn() throws {
        var input = typing()
        let sent = try XCTUnwrap(input.submit(draft: "Hello", scope: scope("12", epoch: 1)))
        input.outcomeUnknown(sent.clientMessageID)
        // An explicit retry on the same connection is the same press, whatever the call says now.
        let retry = try XCTUnwrap(input.submit(draft: "Hello", scope: scope("13", epoch: 2)))
        XCTAssertEqual(retry, sent)
        input.outcomeUnknown(retry.clientMessageID)
        let nobody = try XCTUnwrap(input.submit(draft: "Nobody", scope: nil))
        input.outcomeUnknown(nobody.clientMessageID)
        input.connectionLost()
        input.receive(ready)

        XCTAssertEqual(input.uncertainSessionIDs(epoch: 1), ["12"])
        XCTAssertEqual(input.uncertainSessionIDs(epoch: 2), [])

        let own = stored("88", voiceEcho(sent.clientMessageID, source: "88"))
        let reconnected = stored("88", session: "13", voiceEcho(sent.clientMessageID, source: "88"))
        XCTAssertTrue(input.settle(history: try history([reconnected]), epoch: 1).isEmpty)
        XCTAssertTrue(input.settle(history: try history([own]), epoch: 2).isEmpty, "Another account")
        XCTAssertEqual(input.settle(history: try history([own]), epoch: 1).map(\.text), ["Hello"])
        XCTAssertEqual(input.uncertaintyNotice, .unconfirmed, "A press without a conversation stays with its owner")
    }

    // MARK: A receipt handed over by whoever owns the stored messages

    private func receipt(
        _ id: String, session: String = "12", message: String = "88", root: String = "88"
    ) throws -> VoicePressReceipt {
        VoicePressReceipt(
            submissionID: try XCTUnwrap(ChatSubmissionID(id)), sessionID: session, messageID: message, sourceTurnID: root
        )
    }

    func testAReceiptSettlesOnlyItsOwnPressAndItsWarningSoTheSameWordsCanBeSentDeliberately() throws {
        var input = typing()
        let lost = try XCTUnwrap(input.submit(draft: "Hello", scope: scope()))
        input.outcomeUnknown(lost.clientMessageID)
        let other = try XCTUnwrap(input.submit(draft: "Other", scope: scope()))
        input.outcomeUnknown(other.clientMessageID)
        input.connectionLost()
        input.receive(ready)
        XCTAssertNil(input.submit(draft: "Hello", scope: scope()))
        XCTAssertEqual(input.notice, .mayBeSent)

        XCTAssertEqual(
            input.settle(try receipt(lost.clientMessageID.uppercased()), epoch: 1),
            .init(clientMessageID: lost.clientMessageID, text: "Hello", messageID: "88")
        )
        XCTAssertEqual(input.notice, .unconfirmed, "The warning for those words is gone; the other press is still unknown")
        XCTAssertEqual(input.uncertaintyNotice, .unconfirmed)
        XCTAssertNil(input.settle(try receipt(lost.clientMessageID), epoch: 1), "A press settles once")

        // Storage only: nothing is accepted, silenced or unanswered, and nothing was resent.
        XCTAssertTrue(input.silencedResponses.isEmpty)
        input.receive(.replyUnavailable(messageID: "88", reason: .timeout))
        XCTAssertEqual(input.notice, .unconfirmed)
        XCTAssertFalse(input.isSending)

        let deliberate = try XCTUnwrap(input.submit(draft: "Hello", scope: scope()), "The same words go out at once")
        XCTAssertNotEqual(deliberate.clientMessageID, lost.clientMessageID)
        XCTAssertEqual(input.uncertainSessionIDs(epoch: 1), ["12"], "The other press still waits for its own proof")
        XCTAssertEqual(input.settle(try receipt(other.clientMessageID, message: "89", root: "89"), epoch: 1)?.text, "Other")
        XCTAssertEqual(input.uncertainSessionIDs(epoch: 1), [], "Only the press in flight is left, and it waits for its own receipt")
    }

    func testAnIdenticalPressSentAndAcceptedLaterLeavesTheLostOneRecoverableUntilItsOwnReceipt() throws {
        var input = typing()
        let lost = try XCTUnwrap(input.submit(draft: "Hello", scope: scope("12")))
        input.connectionLost()
        input.receive(ready)
        XCTAssertNil(input.submit(draft: "Hello", scope: scope("13")))
        XCTAssertEqual(input.notice, .mayBeSent)

        // The new connection reports another conversation; the deliberate repeat is made there under its own id.
        let repeated = try XCTUnwrap(input.submit(draft: "Hello", scope: scope("13")))
        XCTAssertNotEqual(repeated.clientMessageID, lost.clientMessageID)
        XCTAssertNil(input.submit(draft: "Hello", scope: scope("13")))
        XCTAssertEqual(input.notice, .confirming)
        XCTAssertEqual(input.receive(receipt(repeated.clientMessageID, .accepted(messageID: "m2"))), .accepted(text: "Hello"))
        XCTAssertEqual(input.notice, .unconfirmed, "The accepted repeat leaves the first press's notice standing")
        XCTAssertEqual(input.uncertaintyNotice, .unconfirmed, "The accepted repeat does not confirm the first press")
        XCTAssertEqual(input.uncertainSessionIDs(epoch: 1), ["12"], "The first press is still read in its own conversation")

        // The same words again do not warn about a press the owner already pressed through.
        var typedAgain = input
        XCTAssertNotNil(typedAgain.submit(draft: "Hello", scope: scope("13")))

        // Only the exact owner, conversation and id settle it; the accepted repeat is not a way in.
        let before = input
        for wrong in [
            try receipt(repeated.clientMessageID),
            try receipt(repeated.clientMessageID, session: "13"),
            try receipt(lost.clientMessageID, session: "13"),
            try receipt(UUID().uuidString),
            try receipt(lost.clientMessageID, root: ""),
        ] {
            var probe = input
            XCTAssertNil(probe.settle(wrong, epoch: 1), "\(wrong)")
            XCTAssertEqual(probe, before, "\(wrong)")
        }
        var otherAccount = input
        XCTAssertNil(otherAccount.settle(try receipt(lost.clientMessageID), epoch: 2))
        XCTAssertEqual(otherAccount, before)

        XCTAssertEqual(input.settle(try receipt(lost.clientMessageID.uppercased()), epoch: 1)?.text, "Hello")
        XCTAssertNil(input.uncertaintyNotice)
        XCTAssertNil(input.settle(try receipt(lost.clientMessageID), epoch: 1), "A press settles once")
    }

    func testTwoLostPressesWithTheSameWordsAreSettledOneByOneByTheirOwnProof() throws {
        var input = typing()
        let first = try XCTUnwrap(input.submit(draft: "Hello", scope: scope()))
        input.connectionLost()
        input.receive(ready)
        XCTAssertNil(input.submit(draft: "Hello", scope: scope()))
        let second = try XCTUnwrap(input.submit(draft: "Hello", scope: scope()), "The deliberate repeat has its own id")
        XCTAssertNotEqual(second.clientMessageID, first.clientMessageID)
        input.outcomeUnknown(second.clientMessageID)
        input.connectionLost()
        input.receive(ready)
        XCTAssertNil(input.submit(draft: "Hello", scope: scope()), "The second press is a lost press nobody warned about yet")
        XCTAssertEqual(input.notice, .mayBeSent)

        // The owner's History holds the second press only. The first one, and the owner's say over it, stay.
        let page = try history([stored("90", voiceEcho(second.clientMessageID, source: "90"))])
        XCTAssertEqual(input.settle(history: page, epoch: 1).map(\.clientMessageID), [second.clientMessageID])
        XCTAssertEqual(input.notice, .unconfirmed, "The warning is gone with the press it was for")
        XCTAssertEqual(input.uncertainSessionIDs(epoch: 1), ["12"])

        let firstPage = try history([stored("88", voiceEcho(first.clientMessageID, source: "88"))])
        XCTAssertEqual(input.settle(history: firstPage, epoch: 1).map(\.clientMessageID), [first.clientMessageID])
        XCTAssertNil(input.notice)
        XCTAssertNil(input.uncertaintyNotice)
        XCTAssertNotNil(input.submit(draft: "Hello", scope: scope()), "Nothing is left to warn about")
    }

    func testAPressAwaitingItsOwnReceiptAndOneWithoutAConversationAreLeftAlone() throws {
        var input = typing()
        let waiting = try XCTUnwrap(input.submit(draft: "Hello", scope: scope()))
        let before = input
        XCTAssertNil(input.settle(try receipt(waiting.clientMessageID), epoch: 1))
        XCTAssertEqual(input, before)
        input.outcomeUnknown(waiting.clientMessageID)
        let nobody = try XCTUnwrap(input.submit(draft: "Nobody", scope: nil))
        input.outcomeUnknown(nobody.clientMessageID)
        XCTAssertNil(input.settle(try receipt(nobody.clientMessageID), epoch: 1))
        XCTAssertEqual(input.settle(try receipt(waiting.clientMessageID), epoch: 1)?.text, "Hello")
        XCTAssertEqual(input.uncertaintyNotice, .unconfirmed, "A press without a conversation stays with its owner")
    }

    func testAStoredPressClearsTheDraftOnlyWhileItIsExactlyAsThePressLeftIt() {
        var draft = ComposerDraft(text: "Hello")
        let claim = VoicePressClaim(clientMessageID: "a", composer: draft)
        XCTAssertTrue(claim.holds(clientMessageID: "a", composer: draft))
        XCTAssertFalse(claim.holds(clientMessageID: "b", composer: draft), "Another press never owns this draft")

        draft.replace(with: "Hello!")
        draft.replace(with: "Hello")
        XCTAssertEqual(draft.text, "Hello")
        XCTAssertFalse(claim.holds(clientMessageID: "a", composer: draft), "The same words typed again are a newer draft")

        let sent = VoicePressClaim(clientMessageID: "a", composer: draft)
        _ = draft.consume()
        draft.replace(with: "Hello")
        XCTAssertFalse(sent.holds(clientMessageID: "a", composer: draft), "A draft started after the press is not its own")
    }

    // MARK: The identity a lost press keeps on the way to Chat, and what History can add

    private let neverHandedOff: [String: Any] = ["submissionDispatch": "undispatched"]

    func testTheNeverHandedToTheModelRecordBelongsOnlyToTheExactStoredVoicePress() throws {
        var input = typing()
        let sent = try XCTUnwrap(input.submit(draft: "Hello", scope: scope()))
        let id = sent.clientMessageID
        let own = voiceEcho(id, source: "88").merging(neverHandedOff) { $1 }

        XCTAssertEqual(sent.heldPress.receipt(in: try history([stored("88", own)]), epoch: 1)?.dispatch, .undispatched)
        XCTAssertEqual(
            sent.heldPress.receipt(in: try history([stored("88", own)]), epoch: 1)?.sourceTurnID, "88",
            "The mark rides with the storage proof and does not change it"
        )

        // Missing or a value this build does not know stays unknown, and storage is still proven.
        for echo in [voiceEcho(id, source: "88"), voiceEcho(id, source: "88").merging(["submissionDispatch": "later"]) { $1 }] {
            let receipt = try XCTUnwrap(sent.heldPress.receipt(in: try history([stored("88", echo)]), epoch: 1))
            XCTAssertNil(receipt.dispatch, "\(echo)")
        }

        // Another press's mark, a Chat row, another conversation or another session says nothing about this press.
        let other = UUID().uuidString.lowercased()
        let plain = stored("88", voiceEcho(id, source: "88"))
        let chat: [String: Any] = ["channel": "chat"]
        let foreign: [[String: Any]] = [
            stored("89", voiceEcho(other, source: "89").merging(neverHandedOff) { $1 }),
            stored("90", chat.merging(own) { $1 }),
            stored("91", session: "99", own),
        ]
        XCTAssertNil(sent.heldPress.receipt(in: try history(foreign), epoch: 1))
        XCTAssertNil(sent.heldPress.receipt(in: try history(foreign + [plain]), epoch: 1)?.dispatch)
        XCTAssertNil(sent.heldPress.receipt(in: try history([stored("88", own)]), epoch: 2))

        // Two rows that claim the press and disagree prove storage but never the mark.
        let disagreeing = try history([stored("88", own), plain])
        XCTAssertNotNil(sent.heldPress.receipt(in: disagreeing, epoch: 1))
        XCTAssertNil(sent.heldPress.receipt(in: disagreeing, epoch: 1)?.dispatch)
    }

    func testAPressTheServerSavedButNeverHandedToTheModelStaysWithItsOwnerAndAPlainReceiptStillSettlesIt() throws {
        var input = typing()
        let lost = try XCTUnwrap(input.submit(draft: "Hello", scope: scope()))
        input.outcomeUnknown(lost.clientMessageID)
        let other = try XCTUnwrap(input.submit(draft: "Other", scope: scope()))
        input.outcomeUnknown(other.clientMessageID)
        let marked = try history([
            stored("88", voiceEcho(lost.clientMessageID, source: "88").merging(neverHandedOff) { $1 }),
        ])

        XCTAssertTrue(input.settle(history: marked, epoch: 1).isEmpty)
        XCTAssertNil(input.settle(try XCTUnwrap(lost.heldPress.receipt(in: marked, epoch: 1)), epoch: 1))
        XCTAssertEqual(input.uncertainPresses.map(\.clientMessageID), [lost.clientMessageID, other.clientMessageID])
        XCTAssertEqual(input.uncertaintyNotice, .unconfirmed)

        let plain = try history([stored("88", voiceEcho(lost.clientMessageID, source: "88"))])
        XCTAssertEqual(input.settle(history: plain, epoch: 1).map(\.text), ["Hello"])
        XCTAssertEqual(input.uncertainPresses.map(\.clientMessageID), [other.clientMessageID])
    }

    func testTheHistoryCheckCoversEveryUncertainPressOfTheSessionAndNothingStillWaitingOrUnscoped() throws {
        var input = typing()
        var lost: [VoiceTypedInput.Submission] = []
        for session in ["1", "2", "3", "4", "5"] {
            let press = try XCTUnwrap(input.submit(draft: "Hello \(session)", scope: scope(session)))
            input.outcomeUnknown(press.clientMessageID)
            lost.append(press)
        }
        let nobody = try XCTUnwrap(input.submit(draft: "Nobody", scope: nil))
        input.outcomeUnknown(nobody.clientMessageID)
        let elsewhere = try XCTUnwrap(input.submit(draft: "Elsewhere", scope: scope("6", epoch: 2)))
        input.outcomeUnknown(elsewhere.clientMessageID)
        let waiting = try XCTUnwrap(input.submit(draft: "Waiting", scope: scope("7")))
        XCTAssertEqual(waiting.text, "Waiting")

        XCTAssertEqual(input.uncertainSessionIDs(epoch: 1), ["1", "2", "3", "4", "5"], "No cap on conversations")
        XCTAssertEqual(input.historyPresses(epoch: 1), lost.map(\.heldPress))
        XCTAssertEqual(input.historyPresses(epoch: 2).map(\.clientMessageID), [elsewhere.clientMessageID])
    }

    func testTheHandoffKeepsEachPressIdentityAndOnlyTheSameIDIsTheSamePress() throws {
        var input = typing()
        var composer = ComposerDraft(text: "Stop")
        let a = try XCTUnwrap(input.submit(draft: "Stop", scope: scope("12"), origin: .edited))
        let claimA = VoicePressClaim(clientMessageID: a.clientMessageID, composer: composer)
        input.outcomeUnknown(a.clientMessageID)
        composer.replace(with: "Stop!")
        composer.replace(with: "Stop")
        let b = try XCTUnwrap(
            input.submit(draft: "Stop", scope: scope("12"), origin: .init(composer: composer, claim: claimA))
        )
        input.connectionLost()

        let first = try XCTUnwrap(
            VoiceTypedHandoff(draft: "", presses: input.uncertainPresses.map { .init($0) }, notice: input.uncertaintyNotice)
        )
        XCTAssertEqual(first.presses.map { $0.held?.clientMessageID }, [a.clientMessageID, b.clientMessageID])
        XCTAssertEqual(first.presses.map { $0.held?.scope }, [scope("12"), scope("12")], "Epoch and conversation travel along")
        XCTAssertEqual(first.pressTexts, ["Stop", "Stop"])

        // The same call handing over twice never doubles a press; a later press with the same words is its own.
        var inbox = VoiceTypedHandoffInbox(epoch: 1)
        XCTAssertTrue(inbox.deposit(first, epoch: 1))
        var otherCall = typing()
        let c = try XCTUnwrap(otherCall.submit(draft: "Stop", scope: scope("12")))
        XCTAssertTrue(inbox.deposit(first, epoch: 1))
        let later = try XCTUnwrap(
            VoiceTypedHandoff(draft: "", presses: [.init(c), .init(text: "Stop")], notice: .unconfirmed)
        )
        XCTAssertTrue(inbox.deposit(later, epoch: 1))
        let delivered = try XCTUnwrap(inbox.take(epoch: 1))
        XCTAssertEqual(
            delivered.presses.map { $0.held?.clientMessageID },
            [a.clientMessageID, b.clientMessageID, c.clientMessageID, nil]
        )
        XCTAssertEqual(delivered.pressTexts, ["Stop", "Stop", "Stop", "Stop"])

        // Trimming keeps the identity, and a press with no words is dropped with it.
        let trimmed = try XCTUnwrap(
            VoiceTypedHandoff(draft: "", presses: [.init(text: "  Stop ", held: a.heldPress), .init(text: " ", held: b.heldPress)], notice: nil)
        )
        XCTAssertEqual(trimmed.presses, [.init(text: "Stop", held: a.heldPress)])
    }

    func testAHistorySearchReadsPastTheFirstPageThroughTheServersCursorAndStopsOnEveryBound() async throws {
        var input = typing()
        let a = try XCTUnwrap(input.submit(draft: "A", scope: scope()))
        input.outcomeUnknown(a.clientMessageID)
        let b = try XCTUnwrap(input.submit(draft: "B", scope: scope()))
        input.outcomeUnknown(b.clientMessageID)
        let aRow = stored("88", voiceEcho(a.clientMessageID, source: "88").merging(neverHandedOff) { $1 })
        let bRow = stored("90", voiceEcho(b.clientMessageID, source: "90"))
        let noise = stored("70", role: "jarvis")

        func reader(_ pages: [String: ChatHistoryPage], _ log: PageLog) -> @Sendable (String?) async -> ChatHistoryPage? {
            { before in
                await log.record(before)
                return pages[before ?? ""]
            }
        }
        let presses = input.historyPresses(epoch: 1)

        // Found on the third page: every cursor is the server's own, and the sweep ends once both are found.
        var log = PageLog()
        var found = await VoicePressHistorySearch.receipts(
            for: presses, epoch: 1,
            readPage: reader(["": try history([noise], next: "c1"), "c1": try history([aRow], next: "c2"), "c2": try history([bRow])], log)
        )
        XCTAssertEqual(found[a.clientMessageID]?.dispatch, .undispatched)
        XCTAssertEqual(found[b.clientMessageID]?.messageID, "90")
        XCTAssertNil(found[b.clientMessageID]?.dispatch, "The mark is the exact press's own")
        var reads = await log.cursors
        XCTAssertEqual(reads, [nil, "c1", "c2"])

        // Nothing is read once nothing is left to find.
        log = PageLog()
        found = await VoicePressHistorySearch.receipts(
            for: [presses[0]], epoch: 1,
            readPage: reader(["": try history([aRow], next: "c1"), "c1": try history([bRow])], log)
        )
        XCTAssertEqual(Array(found.keys), [a.clientMessageID])
        reads = await log.cursors
        XCTAssertEqual(reads, [nil])

        // A deep history is bounded, an unreadable page or a repeated cursor ends the sweep, and what was not reached stays unknown.
        var deep: [String: ChatHistoryPage] = ["": try history([noise], next: "c1")]
        for index in 1...6 { deep["c\(index)"] = try history([noise], next: "c\(index + 1)") }
        log = PageLog()
        found = await VoicePressHistorySearch.receipts(for: presses, epoch: 1, readPage: reader(deep, log))
        XCTAssertTrue(found.isEmpty)
        reads = await log.cursors
        XCTAssertEqual(reads.count, VoicePressHistorySearch.maxPages)

        log = PageLog()
        found = await VoicePressHistorySearch.receipts(
            for: presses, epoch: 1, readPage: reader(["": try history([aRow], next: "c1")], log)
        )
        XCTAssertEqual(Array(found.keys), [a.clientMessageID], "An unreadable page keeps what was already proven")
        reads = await log.cursors
        XCTAssertEqual(reads, [nil, "c1"])

        log = PageLog()
        found = await VoicePressHistorySearch.receipts(
            for: presses, epoch: 1,
            readPage: reader(["": try history([noise], next: "loop"), "loop": try history([noise], next: "loop")], log)
        )
        XCTAssertTrue(found.isEmpty)
        reads = await log.cursors
        XCTAssertEqual(reads, [nil, "loop"])

        // Another signed-in session or an older server (no ids on the rows) finds nothing.
        let older = stored("88", text: "A")
        log = PageLog()
        found = await VoicePressHistorySearch.receipts(
            for: presses, epoch: 2, readPage: reader(["": try history([aRow, bRow])], log)
        )
        XCTAssertTrue(found.isEmpty)
        found = await VoicePressHistorySearch.receipts(
            for: presses, epoch: 1, readPage: reader(["": try history([older])], log)
        )
        XCTAssertTrue(found.isEmpty)
    }

    // MARK: Exact lookup of a typed press

    private func voicePress(
        _ id: String = ChatSubmissionID.mint().rawValue, session: String = "12", epoch: Int = 1,
        root: String? = nil, chat: String? = "7"
    ) -> VoiceHeldPress {
        VoiceHeldPress(
            clientMessageID: id, scope: scope(session, epoch: epoch), knownRoot: root,
            launchOrigin: VoiceHeldPress.LaunchOrigin(epoch: epoch, chatSessionID: chat)
        )
    }

    private func storedSubmission(
        _ press: VoiceHeldPress, session: String = "12", message: String = "88", source: String = "88",
        answer: String? = nil, dispatch: ChatStoredSubmissionDispatch? = nil
    ) throws -> StoredSubmission {
        StoredSubmission(
            submissionID: try XCTUnwrap(ChatSubmissionID(press.clientMessageID)), kind: .voice, channel: .voice,
            sessionID: session, messageID: message, sourceTurnID: source, answerMessageID: answer, dispatch: dispatch
        )
    }

    private func lookupBody(
        _ press: VoiceHeldPress, id: String? = nil, session: String = "12", kind: String = "voice",
        channel: String = "voice", message: String = "88", source: String? = "88", extra: [String: Any] = [:]
    ) throws -> Data {
        var body: [String: Any] = [
            "submissionId": id ?? press.clientMessageID, "kind": kind, "channel": channel,
            "sessionId": session, "messageId": message,
        ]
        if let source { body["sourceTurnId"] = source }
        body.merge(extra) { $1 }
        return try JSONSerialization.data(withJSONObject: body)
    }

    private func check(
        _ presses: [VoiceHeldPress], _ log: LookupLog, epoch: Int = 1,
        lookup: @escaping @Sendable (StoredSubmissionExpectation) -> StoredSubmissionLookup,
        pages: [String: ChatHistoryPage] = [:], messages: [String: ChatHistoryMessage] = [:]
    ) async -> [String: VoicePressOutcome] {
        await VoicePressCheck.outcomes(
            for: presses, epoch: epoch,
            lookup: { expectation in
                await log.record(lookup: expectation)
                return lookup(expectation)
            },
            readPage: { _, before in
                await log.record(page: before)
                return pages[before ?? ""]
            },
            readMessage: { _, id in
                await log.record(message: id)
                return messages[id]
            }
        )
    }

    func testALookupNamesTheOriginalVoiceConversationAndTheChatTheCallStartedFromIsKeptApart() throws {
        let press = voicePress(chat: "7")
        let expectation = try XCTUnwrap(StoredSubmissionExpectation(voice: press, epoch: 1))
        XCTAssertEqual(expectation.sessionID, "12", "The Voice conversation, never the Chat the call began in")
        XCTAssertEqual(expectation.channel, .voice)
        XCTAssertEqual(expectation.kind, .voice)
        XCTAssertNil(expectation.sourceTurnID)
        XCTAssertEqual(
            expectation.queryItems.map { "\($0.name)=\($0.value ?? "")" },
            ["sessionId=12", "channel=voice", "kind=voice"]
        )
        let rooted = try XCTUnwrap(StoredSubmissionExpectation(voice: voicePress(root: "70"), epoch: 1))
        XCTAssertEqual(rooted.queryItems.last.map { "\($0.name)=\($0.value ?? "")" }, "sourceTurnId=70")

        // The Chat the call began in is kept for the owner, only under the sign-in that named it. Nothing is inferred.
        XCTAssertEqual(press.originChatSessionID(epoch: 1), "7")
        XCTAssertNil(press.originChatSessionID(epoch: 2), "Another sign-in names no Chat")
        XCTAssertNil(voicePress(chat: nil).originChatSessionID(epoch: 1), "Home and Intents have no originating Chat")
        XCTAssertNil(VoiceHeldPress.LaunchOrigin(epoch: 1, chatSessionID: "not-a-chat"))
        XCTAssertNil(VoiceHeldPress.LaunchOrigin(epoch: nil, chatSessionID: "7"))

        // Nothing is asked for a press made under another sign-in, with no conversation or with no usable id.
        XCTAssertNil(StoredSubmissionExpectation(voice: press, epoch: 2))
        XCTAssertNil(StoredSubmissionExpectation(voice: VoiceHeldPress(clientMessageID: press.clientMessageID, scope: nil), epoch: 1))
        XCTAssertNil(StoredSubmissionExpectation(voice: VoiceHeldPress(clientMessageID: "88", scope: scope()), epoch: 1))
    }

    func testAPressCarriesTheChatItStartedFromAndARetryKeepsTheEarlierPressOrigin() throws {
        var input = typing()
        let composer = ComposerDraft(text: "Stop")
        let first = VoiceHeldPress.LaunchOrigin(epoch: 1, chatSessionID: "7")
        let a = try XCTUnwrap(input.submit(
            draft: "Stop", scope: scope(), launchOrigin: first, origin: .init(composer: composer, claim: nil)
        ))
        XCTAssertEqual(a.heldPress.originChatSessionID(epoch: 1), "7")
        input.outcomeUnknown(a.clientMessageID)

        let claim = VoicePressClaim(clientMessageID: a.clientMessageID, composer: composer)
        let retry = try XCTUnwrap(input.submit(
            draft: "Stop", scope: scope(), launchOrigin: VoiceHeldPress.LaunchOrigin(epoch: 1, chatSessionID: "9"),
            origin: .init(composer: composer, claim: claim)
        ))
        XCTAssertEqual(retry.clientMessageID, a.clientMessageID)
        XCTAssertEqual(retry.heldPress.originChatSessionID(epoch: 1), "7", "A retry repeats the press, origin included")

        // A call from Home names no Chat.
        var home = typing()
        let b = try XCTUnwrap(home.submit(draft: "Hello", scope: scope()))
        XCTAssertNil(b.heldPress.originChatSessionID(epoch: 1))
    }

    func testALookupReplyIsReadOnlyWhenItNamesExactlyThisPressAndEveryContradictionSaysNothing() throws {
        let press = voicePress()
        let expectation = try XCTUnwrap(StoredSubmissionExpectation(voice: press, epoch: 1))
        func read(_ data: Data, _ expecting: StoredSubmissionExpectation? = nil) -> StoredSubmission? {
            StoredSubmissionLookup.parse(data, expecting: expecting ?? expectation)
        }

        // A root names itself and the id reads in any letter case. Stored with nothing more is an unknown outcome.
        let alone = try XCTUnwrap(read(try lookupBody(press, id: press.clientMessageID.uppercased())))
        XCTAssertEqual([alone.messageID, alone.sourceTurnID], ["88", "88"])
        XCTAssertNil(alone.answerMessageID)
        XCTAssertNil(alone.dispatch)
        XCTAssertFalse(VoicePressOutcome.stored(alone.voiceReceipt, answerMessageID: nil).permitsSendingAgain)

        // A correction joins another root and has no answer of its own.
        XCTAssertEqual(try XCTUnwrap(read(try lookupBody(press, message: "91", source: "70"))).sourceTurnID, "70")
        XCTAssertNil(read(try lookupBody(press, message: "91", source: "70", extra: ["answerMessageId": "92"])))

        // An answer wins over a mark that cannot stand beside it; the mark alone is the only evidence of no dispatch.
        let answered = try XCTUnwrap(read(try lookupBody(press, extra: ["answerMessageId": "89", "dispatch": "undispatched"])))
        XCTAssertEqual(answered.answerMessageID, "89")
        XCTAssertNil(answered.dispatch)
        XCTAssertEqual(try XCTUnwrap(read(try lookupBody(press, extra: ["dispatch": "undispatched"]))).dispatch, .undispatched)
        XCTAssertNil(try XCTUnwrap(read(try lookupBody(press, extra: ["dispatch": "later"]))).dispatch)
        XCTAssertNil(try XCTUnwrap(read(try lookupBody(press, extra: ["answerMessageId": NSNull()]))).answerMessageID)

        // Anything that is not exactly this press is nothing.
        let contradictions: [Data] = [
            try lookupBody(press, id: ChatSubmissionID.mint().rawValue),
            try lookupBody(press, session: "13"),
            try lookupBody(press, kind: "turn"),
            try lookupBody(press, channel: "chat"),
            try lookupBody(press, source: nil),
            try lookupBody(press, message: "0"),
            try lookupBody(press, message: "1.5"),
            try lookupBody(press, source: "9223372036854775808"),
            try lookupBody(press, extra: ["answerMessageId": 89]),
            try lookupBody(press, extra: ["answerMessageId": "x"]),
            Data("[]".utf8),
            Data(),
            Data(String(repeating: " ", count: 17 * 1024).utf8) + (try lookupBody(press)),
        ]
        for (index, data) in contradictions.enumerated() { XCTAssertNil(read(data), "reply \(index)") }
        let rooted = try XCTUnwrap(StoredSubmissionExpectation(voice: voicePress(press.clientMessageID, root: "70"), epoch: 1))
        XCTAssertNil(read(try lookupBody(press), rooted), "A root the press knows must agree")
        XCTAssertNotNil(read(try lookupBody(press, message: "91", source: "70"), rooted))

        // The message and conversation ids that move as integers never overflow or go through a float.
        XCTAssertEqual(StoredMessageID.cursorIncluding("88"), "89")
        XCTAssertEqual(StoredMessageID.cursorIncluding("9223372036854775806"), "9223372036854775807")
        for bad in ["9223372036854775807", "9223372036854775808", "0", "-1", "08", "8.0", "", "1e3"] {
            XCTAssertNil(StoredMessageID.cursorIncluding(bad), bad)
        }
    }

    func testAnExactLookupFindsAPressHoweverFarBackWithoutReadingAnyHistory() async throws {
        let press = voicePress(chat: "7")
        let found = try storedSubmission(press)
        let log = LookupLog()
        let outcomes = await check([press], log, lookup: { _ in .stored(found) })
        XCTAssertEqual(outcomes[press.clientMessageID], .stored(found.voiceReceipt, answerMessageID: nil))
        let asked = await log.lookups
        XCTAssertEqual(asked.map(\.sessionID), ["12"], "The Voice conversation, never the Chat the call began in or the one open now")
        XCTAssertEqual(asked.map(\.channel), [.voice])
        let reads = await log.pages
        XCTAssertTrue(reads.isEmpty, "A press hundreds of rows back needs no History page")
    }

    func testWhenTheLookupCannotAnswerTheBoundedHistoryMayFindAPressAndNeverProvesItAbsent() async throws {
        let press = voicePress()
        let row = stored("88", voiceEcho(press.clientMessageID, source: "88"))
        let found = ["": try history([stored("70", role: "jarvis")], next: "c1"),
                     "c1": try history([stored("71", role: "jarvis")], next: "c2"), "c2": try history([row])]
        var deep: [String: ChatHistoryPage] = ["": try history([stored("70", role: "jarvis")], next: "c1")]
        for index in 1...6 { deep["c\(index)"] = try history([stored("7\(index)", role: "jarvis")], next: "c\(index + 1)") }

        let unanswered: [StoredSubmissionLookup.Reason] = [.notFound, .unavailable, .refused, .unreadable, .failed]
        for reason in unanswered {
            let log = LookupLog()
            let outcomes = await check([press], log, lookup: { _ in .unknown(reason) }, pages: found)
            XCTAssertEqual(outcomes[press.clientMessageID]?.receipt?.messageID, "88", "\(reason)")
            XCTAssertFalse(outcomes[press.clientMessageID]?.permitsSendingAgain ?? false)
            let reads = await log.pages
            XCTAssertEqual(reads, [nil, "c1", "c2"])

            // Four pages of other rows is not an absence: the press has no outcome and stays whole with its owner.
            let deepLog = LookupLog()
            let none = await check([press], deepLog, lookup: { _ in .unknown(reason) }, pages: deep)
            XCTAssertTrue(none.isEmpty, "\(reason)")
            let deepReads = await deepLog.pages
            XCTAssertEqual(deepReads.count, VoicePressHistorySearch.maxPages)
        }

        // A conflict is final: the server said the id is another press, and no scan may overrule it.
        let log = LookupLog()
        let conflict = await check([press], log, lookup: { _ in .unknown(.conflict) }, pages: found)
        XCTAssertTrue(conflict.isEmpty)
        let reads = await log.pages
        XCTAssertTrue(reads.isEmpty)
    }

    func testALinkedAnswerIsOnlyLocatedByItsExactIDAndNeverProvesTheRequestWasCarriedOut() async throws {
        let press = voicePress()
        let found = try storedSubmission(press, answer: "89")
        func row(_ id: String, session: String = "12", role: String = "jarvis") throws -> ChatHistoryMessage {
            try history([stored(id, session: session, role: role, text: "Done")]).messages[0]
        }

        let log = LookupLog()
        let located = await check([press], log, lookup: { _ in .stored(found) }, messages: ["89": try row("89")])
        let outcome = try XCTUnwrap(located[press.clientMessageID])
        XCTAssertEqual(outcome, .stored(found.voiceReceipt, answerMessageID: "89"))
        XCTAssertFalse(outcome.permitsSendingAgain, "A stored answer says where it is, not that anything was done")
        let asked = await log.messages
        XCTAssertEqual(asked, ["89"])
        let paged = await log.pages
        XCTAssertTrue(paged.isEmpty, "The cursor reads the one message; no paging back")

        // A row that is not exactly that Jarvis message in that conversation, or none, is storage only. Neither is a reply
        // the service marked cut off: it shows as partial in Chat and is never counted as the answer.
        let cutOff = try history([stored("89", role: "jarvis", text: "Done", ["interrupted": true])]).messages[0]
        for other in [try row("90"), try row("89", role: "dan"), try row("89", session: "13"), cutOff] {
            let outcomes = await check([press], LookupLog(), lookup: { _ in .stored(found) }, messages: ["89": other])
            XCTAssertEqual(outcomes[press.clientMessageID], .stored(found.voiceReceipt, answerMessageID: nil))
        }
        let missing = await check([press], LookupLog(), lookup: { _ in .stored(found) })
        XCTAssertEqual(missing[press.clientMessageID], .stored(found.voiceReceipt, answerMessageID: nil))
    }

    func testOnlyTheServersOwnNeverHandedToTheModelRecordOpensSendingAgain() async throws {
        let press = voicePress()
        let marked = try storedSubmission(press, dispatch: .undispatched)
        let plain = try storedSubmission(press)
        let log = LookupLog()
        let never = await check([press], log, lookup: { _ in .stored(marked) })
        XCTAssertEqual(never[press.clientMessageID], .neverHandedToModel(marked.voiceReceipt))
        XCTAssertEqual(never[press.clientMessageID]?.permitsSendingAgain, true)
        let stored = await check([press], log, lookup: { _ in .stored(plain) })
        XCTAssertEqual(stored[press.clientMessageID]?.permitsSendingAgain, false)

        // The same record read from History is the same evidence; a saved row without it is not.
        let markedPage = try history([self.stored("88", voiceEcho(press.clientMessageID, source: "88").merging(neverHandedOff) { $1 })])
        let viaHistory = await check([press], LookupLog(), lookup: { _ in .unknown(.notFound) }, pages: ["": markedPage])
        XCTAssertEqual(viaHistory[press.clientMessageID]?.permitsSendingAgain, true)
        let unmarked = try history([self.stored("88", voiceEcho(press.clientMessageID, source: "88"))])
        let plainHistory = await check([press], LookupLog(), lookup: { _ in .unknown(.notFound) }, pages: ["": unmarked])
        XCTAssertEqual(plainHistory[press.clientMessageID]?.permitsSendingAgain, false)
    }

    func testALookupIsNeverMadeForAnotherSignInAndAReplyForAnotherPressIsNotApplied() async throws {
        let press = voicePress()
        let found = try storedSubmission(press)
        let log = LookupLog()
        let otherAccount = await check([press], log, epoch: 2, lookup: { _ in .stored(found) })
        XCTAssertTrue(otherAccount.isEmpty)
        let asked = await log.lookups
        XCTAssertTrue(asked.isEmpty, "A press from another sign-in is never looked up")

        // A stored reply for another conversation, or another id, is not this press's proof.
        let elsewhere = try storedSubmission(press, session: "13")
        let stranger = StoredSubmission(
            submissionID: ChatSubmissionID.mint(), kind: .voice, channel: .voice, sessionID: "12", messageID: "88",
            sourceTurnID: "88", answerMessageID: nil, dispatch: nil
        )
        for wrong in [elsewhere, stranger] {
            let outcomes = await check([press], LookupLog(), lookup: { _ in .stored(wrong) })
            XCTAssertTrue(outcomes.isEmpty)
        }

        // Two presses with the same words are two presses: each is settled by its own id and no other.
        let a = voicePress()
        let b = voicePress()
        let storedA = try storedSubmission(a)
        let both = await check([a, b], LookupLog(), lookup: { expectation in
            expectation.submissionID.matches(a.clientMessageID) ? .stored(storedA) : .unknown(.notFound)
        })
        XCTAssertEqual(Array(both.keys), [a.clientMessageID])
    }

    func testAnIdentifiedPressTheChatCannotKeepIsNeverMergedIntoTheDraftOrDropped() throws {
        let held = voicePress()
        let handoff = try XCTUnwrap(VoiceTypedHandoff(
            draft: "Later", presses: [.init(text: "Stop", held: held), .init(text: "Plain")], notice: .unconfirmed
        ))
        let none = handoff.placement(keeping: { _ in false })
        XCTAssertEqual(none.ordinaryText, "Later\nPlain", "Only a press nothing can name falls back to text")
        XCTAssertEqual(none.unkept, [.init(text: "Stop", held: held)])

        let all = handoff.placement(keeping: { _ in true })
        XCTAssertEqual(all.ordinaryText, "Later")
        XCTAssertTrue(all.unkept.isEmpty)
        let identified = handoff.placement(keeping: { $0.held != nil })
        XCTAssertEqual(identified.ordinaryText, "Later\nPlain")
        XCTAssertTrue(identified.unkept.isEmpty)
    }

    // MARK: Stopping one lookup

    private func pair(_ number: Int) -> VoiceWorkRef {
        VoiceWorkRef(callID: "call_\(number)", responseID: "resp_\(number)")!
    }

    private let controlReady = #"{"type":"jarvis.voice.control.ready","workStop":true}"#

    private func activeFrame(_ numbers: [Int]) -> String {
        let items = numbers.map { #"{"callId":"call_\#($0)","responseId":"resp_\#($0)"}"# }.joined(separator: ",")
        return #"{"type":"jarvis.voice.work.active","work":["# + items + "]}"
    }

    private func workResult(_ status: String, reason: String? = nil, _ number: Int) -> String {
        let why = reason.map { #","reason":"\#($0)""# } ?? ""
        return #"{"type":"jarvis.voice.work.stop.result","status":"\#(status)""# + why
            + #","callId":"call_\#(number)","responseId":"resp_\#(number)"}"#
    }

    private func workClient(
        _ socket: TypedInputSocket, advertise: Bool = true, clock: any ChatClock = ContinuousChatClock(),
        policy: VoiceReconnectPolicy = VoiceReconnectPolicy()
    ) async throws -> VoiceSessionClient {
        let client = VoiceSessionClient(
            baseURL: try XCTUnwrap(URL(string: "https://example.invalid/api")),
            transport: socket,
            clock: clock,
            reconnectPolicy: policy
        )
        try await client.start(accessToken: "a.b.c")
        await socket.emit(#"{"type":"jarvis.session.ready","sessionId":"42"}"#)
        await socket.emit(readyFrame(capability: nil))
        if advertise { await socket.emit(controlReady) }
        return client
    }

    /// Frames are read in order, so a state that appears after a later frame proves the earlier ones were already read.
    private func settle(_ client: VoiceSessionClient, until reached: (VoiceWorkControl) -> Bool) async throws -> VoiceWorkControl {
        let deadline = ContinuousClock.now.advanced(by: .seconds(2))
        while ContinuousClock.now < deadline {
            let state = await client.workState()
            if reached(state) { return state }
            try await Task.sleep(for: .milliseconds(1))
        }
        let state = await client.workState()
        XCTAssertTrue(reached(state), "The expected work state never appeared")
        return state
    }

    private func stopFrames(_ socket: TypedInputSocket) async throws -> [[String: String]] {
        try await socket.sentTexts().filter { $0.contains("jarvis.voice.work.stop") }.map {
            try XCTUnwrap(JSONSerialization.jsonObject(with: Data($0.utf8)) as? [String: String])
        }
    }

    private func stopFrame(_ number: Int) -> [String: String] {
        ["type": "jarvis.voice.work.stop", "callId": "call_\(number)", "responseId": "resp_\(number)"]
    }

    private func assertRefused(_ client: VoiceSessionClient, _ ref: VoiceWorkRef, _ message: String) async {
        do {
            try await client.stopWork(ref)
            XCTFail(message)
        } catch {
            XCTAssertEqual(error as? VoiceProtocolError, .invalidState, message)
        }
    }

    private func isUnknown(_ raw: String) -> Bool {
        if case .unknown = VoiceServerMessage.decode(raw) { return true }
        return false
    }

    func testTheWorkFramesAreReadStrictlyAndLiveAndNoWireFrameCarriesTheNeverHandedMark() throws {
        XCTAssertEqual(VoiceServerMessage.decode(controlReady), .workStopReady)
        // `joins` is never advertised or used: it is read past, and only a `workStop` that is exactly true enables stopping.
        XCTAssertEqual(
            VoiceServerMessage.decode(#"{"type":"jarvis.voice.control.ready","workStop":true,"joins":true}"#), .workStopReady
        )
        for bad in [
            #"{"type":"jarvis.voice.control.ready"}"#,
            #"{"type":"jarvis.voice.control.ready","workStop":false}"#,
            #"{"type":"jarvis.voice.control.ready","workStop":1}"#,
            #"{"type":"jarvis.voice.control.ready","workStop":"true"}"#,
            #"{"type":"jarvis.voice.control.ready","workStop":true,"joins":false}"#,
            #"{"type":"jarvis.voice.control.ready","workStop":true,"live":true}"#,
        ] {
            XCTAssertTrue(isUnknown(bad), bad)
        }
        // The capability is its own frame: `input_text.ready` never turns stopping on.
        XCTAssertEqual(
            VoiceServerMessage.decode(#"{"type":"jarvis.voice.input_text.ready","maxChars":4000,"workStop":true}"#),
            .inputTextReady(maxChars: 4_000, interruptResponse: false)
        )

        XCTAssertEqual(VoiceServerMessage.decode(activeFrame([1, 2])), .workActive([pair(1), pair(2)]))
        XCTAssertEqual(VoiceServerMessage.decode(activeFrame([])), .workActive([]))
        let longID = String(repeating: "a", count: 129)
        for bad in [
            #"{"type":"jarvis.voice.work.active"}"#,
            #"{"type":"jarvis.voice.work.active","work":[],"extra":1}"#,
            #"{"type":"jarvis.voice.work.active","work":[{"callId":"c1"}]}"#,
            #"{"type":"jarvis.voice.work.active","work":[{"callId":"c1","responseId":"r1","x":1}]}"#,
            #"{"type":"jarvis.voice.work.active","work":[{"callId":"c 1","responseId":"r1"}]}"#,
            #"{"type":"jarvis.voice.work.active","work":[{"callId":"c1\n","responseId":"r1"}]}"#,
            #"{"type":"jarvis.voice.work.active","work":[{"callId":"","responseId":"r1"}]}"#,
            #"{"type":"jarvis.voice.work.active","work":[{"callId":"\#(longID)","responseId":"r1"}]}"#,
            // One bad item voids the whole frame, so a half-read set never replaces the real one.
            #"{"type":"jarvis.voice.work.active","work":[{"callId":"c1","responseId":"r1"},{"callId":"c2"}]}"#,
        ] {
            XCTAssertTrue(isUnknown(bad), bad)
        }

        XCTAssertEqual(
            VoiceServerMessage.decode(workResult("stopped", 1)), .workStopResult(.stopped(callID: "call_1", responseID: "resp_1"))
        )
        XCTAssertEqual(
            VoiceServerMessage.decode(workResult("not_running", 1)),
            .workStopResult(.notRunning(callID: "call_1", responseID: "resp_1"))
        )
        XCTAssertEqual(
            VoiceServerMessage.decode(workResult("rejected", reason: "not_ready", 1)),
            .workStopResult(.notReady(callID: "call_1", responseID: "resp_1"))
        )
        XCTAssertEqual(
            VoiceServerMessage.decode(#"{"type":"jarvis.voice.work.stop.result","status":"rejected","reason":"invalid"}"#),
            .workStopResult(.invalid)
        )
        for bad in [
            #"{"type":"jarvis.voice.work.stop.result","status":"rejected","reason":"invalid","callId":"c1"}"#,
            #"{"type":"jarvis.voice.work.stop.result","status":"rejected","reason":"not_ready"}"#,
            #"{"type":"jarvis.voice.work.stop.result","status":"rejected","reason":"later","callId":"c1"}"#,
            #"{"type":"jarvis.voice.work.stop.result","status":"stopped"}"#,
            #"{"type":"jarvis.voice.work.stop.result","status":"done","callId":"c1"}"#,
            #"{"type":"jarvis.voice.work.stop.result","status":"stopped","callId":"c1","responseId":"r 1"}"#,
            #"{"type":"jarvis.voice.work.stop.result","status":"stopped","callId":"c1","extra":true}"#,
        ] {
            XCTAssertTrue(isUnknown(bad), bad)
        }

        // Live is negotiated on its own: nothing here reads a `jarvis.live.*` frame, and nothing writes one.
        for live in [
            #"{"type":"jarvis.live.control.ready","workStop":true}"#,
            #"{"type":"jarvis.live.work.active","work":[]}"#,
            #"{"type":"jarvis.live.work.stop.result","status":"stopped","callId":"c1","responseId":"r1"}"#,
        ] {
            XCTAssertTrue(isUnknown(live), live)
        }

        // The never-handed-to-the-model mark is read from the owner's stored History only. It is not a wire field: a receipt
        // that carries it is the same receipt, and so is a saved one.
        let plain = #"{"type":"jarvis.voice.input_text.receipt","clientMessageId":"a","status":"accepted","messageId":"m1"}"#
        let marked = #"{"type":"jarvis.voice.input_text.receipt","clientMessageId":"a","status":"accepted","messageId":"m1","dispatch":"undispatched","submissionDispatch":"undispatched"}"#
        XCTAssertEqual(VoiceServerMessage.decode(marked), VoiceServerMessage.decode(plain))
    }

    func testNoStopFrameIsSentUntilThisConnectionAdvertisedStoppingAndNeverWithJoins() async throws {
        let socket = TypedInputSocket()
        // An older relay, or an opt-in briefing call: it never sends the capability, so nothing is listed or written.
        let client = try await workClient(socket, advertise: false)
        await socket.emit(activeFrame([2]))
        await socket.emit(workResult("stopped", 2))
        await assertRefused(client, pair(2), "Without the capability nothing may be sent")
        await socket.emit(controlReady)
        var state = try await settle(client) { $0.isAdvertised }
        XCTAssertTrue(state.rows.isEmpty, "What the relay said before it advertised is not a list")
        await assertRefused(client, pair(2), "A lookup listed before the advertisement is not stoppable")
        await socket.emit(activeFrame([1]))
        state = try await settle(client) { $0.rows.count == 1 }
        XCTAssertEqual(state.rows.map(\.outcome), [nil])
        let before = try await stopFrames(socket)
        XCTAssertTrue(before.isEmpty)

        await assertRefused(client, pair(2), "Only a lookup the relay listed on this connection can be stopped")
        try await client.stopWork(pair(1))
        let frames = try await stopFrames(socket)
        XCTAssertEqual(frames, [stopFrame(1)], "The exact advertised pair, with no joins and no other field")
        let sent = await socket.sentTexts()
        XCTAssertFalse(sent.contains { $0.contains("joins") })

        // The call ends: nothing is listed or advertised any more.
        await socket.emit(#"{"type":"jarvis.session.ended"}"#)
        state = try await settle(client) { $0.rows.isEmpty }
        XCTAssertFalse(state.isAdvertised)
        await assertRefused(client, pair(1), "A finished call cannot stop anything")
    }

    func testTwoLookupsStopIndependentlyAndALateResultSettlesOnlyItsExactPair() async throws {
        let socket = TypedInputSocket()
        let client = try await workClient(socket)
        await socket.emit(activeFrame([1, 2]))
        var state = try await settle(client) { $0.rows.count == 2 }
        XCTAssertEqual(state.rows.map(\.number), [1, 2])
        XCTAssertTrue(state.rows.allSatisfy { $0.isRunning && $0.canStop && $0.outcome == nil })

        try await client.stopWork(pair(1))
        var frames = try await stopFrames(socket)
        XCTAssertEqual(frames, [stopFrame(1)])
        state = await client.workState()
        XCTAssertEqual(state.rows.map(\.outcome), [.waiting, nil])
        XCTAssertEqual(state.rows.map(\.canStop), [false, true], "The other lookup stays stoppable on its own")

        await assertRefused(client, pair(1), "A second tap on a stop that is under way sends nothing")
        frames = try await stopFrames(socket)
        XCTAssertEqual(frames.count, 1)

        // The relay's list no longer holds lookup 1; the answer for it still arrives, and one for lookup 2 (never asked)
        // settles nothing.
        await socket.emit(activeFrame([2]))
        _ = try await settle(client) { $0.rows.first?.isRunning == false }
        await socket.emit(workResult("stopped", 2))
        await socket.emit(workResult("stopped", 1))
        state = try await settle(client) { $0.rows.first?.outcome == .stopped }
        XCTAssertEqual(state.rows.map(\.outcome), [.stopped, nil])
        XCTAssertEqual(state.rows.map(\.isRunning), [false, true])

        await client.dismissWork(pair(1))
        state = await client.workState()
        XCTAssertEqual(state.rows.map(\.number), [2])
        try await client.stopWork(pair(2))
        frames = try await stopFrames(socket)
        XCTAssertEqual(frames, [stopFrame(1), stopFrame(2)])

        // `[]` clears the list but not an answer still owed; an invalid or id-less answer establishes nothing.
        await socket.emit(activeFrame([]))
        await socket.emit(#"{"type":"jarvis.voice.work.stop.result","status":"rejected","reason":"invalid"}"#)
        await socket.emit(#"{"type":"jarvis.voice.work.stop.result","status":"stopped","callId":"call_2"}"#)
        await socket.emit(workResult("not_running", 2))
        state = try await settle(client) { $0.rows.first?.outcome == .notRunning }
        XCTAssertEqual(state.rows.map(\.isRunning), [false])
        XCTAssertFalse(state.rows.contains { $0.canStop })

        // A refusal is not a stop: the lookup can be tried again, by Dan, once.
        await socket.emit(activeFrame([3]))
        _ = try await settle(client) { $0.rows.contains { $0.number == 3 } }
        try await client.stopWork(pair(3))
        await socket.emit(workResult("rejected", reason: "not_ready", 3))
        state = try await settle(client) { $0.rows.last?.outcome == .notReady }
        XCTAssertEqual(state.rows.last?.canStop, true)
        try await client.stopWork(pair(3))
        frames = try await stopFrames(socket)
        XCTAssertEqual(frames.count, 4, "Each explicit tap is one frame; nothing is sent by itself")
    }

    func testNothingCarriesToAFreshConnectionAndNoStopIsSentIntoIt() async throws {
        let socket = TypedInputSocket()
        let client = try await workClient(
            socket, policy: VoiceReconnectPolicy(maximumAttempts: 1, initialDelay: .zero, maximumDelay: .zero)
        )
        await socket.emit(activeFrame([1]))
        _ = try await settle(client) { $0.rows.count == 1 }
        try await client.stopWork(pair(1))

        await socket.drop()
        var state = try await settle(client) { $0.rows.first?.outcome == .unconfirmed }
        XCTAssertEqual(state.rows.map(\.isRunning), [false], "The lookup list belonged to the lost connection")
        XCTAssertFalse(state.isAdvertised)
        await assertRefused(client, pair(1), "Nothing is stopped on a connection that is gone")

        // The new connection is an older relay that never advertises: what it says about lookups is ignored, and a late
        // answer for the earlier connection's frame cannot make that stop look successful.
        await socket.emit(#"{"type":"jarvis.session.ready","sessionId":"43"}"#)
        await socket.emit(readyFrame(capability: nil))
        await socket.emit(activeFrame([1]))
        await socket.emit(workResult("stopped", 1))
        await socket.emit(controlReady)
        await socket.emit(activeFrame([2]))
        state = try await settle(client) { $0.isAdvertised && $0.rows.count == 2 }
        XCTAssertEqual(state.rows.map(\.number), [1, 2])
        XCTAssertEqual(state.rows.map(\.isRunning), [false, true])
        XCTAssertEqual(state.rows.map(\.outcome), [.unconfirmed, nil])
        let frames = try await stopFrames(socket)
        XCTAssertEqual(frames, [stopFrame(1)], "Nothing is sent again into the fresh connection by itself")

        try await client.stopWork(pair(2))
        let after = try await stopFrames(socket)
        XCTAssertEqual(after, [stopFrame(1), stopFrame(2)])
        await socket.emit(#"{"type":"jarvis.session.ended"}"#)
    }

    func testAStopNobodyAnswersEndsUnconfirmedAndALateAnswerStillSettlesIt() async throws {
        let socket = TypedInputSocket()
        let clock = GatedChatClock()
        let client = try await workClient(socket, clock: clock)
        await socket.emit(activeFrame([1, 2]))
        _ = try await settle(client) { $0.rows.count == 2 }
        try await client.stopWork(pair(1))
        try await client.stopWork(pair(2))
        await socket.emit(workResult("stopped", 1))
        _ = try await settle(client) { $0.rows.first?.outcome == .stopped }

        // The wait runs out: the answered stop keeps its answer, the unanswered one is only "not confirmed".
        await clock.release()
        var state = try await settle(client) { $0.rows.last?.outcome == .unconfirmed }
        XCTAssertEqual(state.rows.map(\.outcome), [.stopped, .unconfirmed])
        XCTAssertEqual(state.rows.map(\.canStop), [false, true], "Dan may press Stop once more; nothing retries by itself")
        let frames = try await stopFrames(socket)
        XCTAssertEqual(frames.count, 2)

        await socket.emit(workResult("stopped", 2))
        state = try await settle(client) { $0.rows.last?.outcome == .stopped }
        XCTAssertEqual(state.rows.map(\.outcome), [.stopped, .stopped])
        await socket.emit(#"{"type":"jarvis.session.ended"}"#)
    }

    func testAStopThatCannotBeWrittenReachesTheCallerAndIsNeverASuccess() async throws {
        let socket = TypedInputSocket()
        let client = try await workClient(socket)
        await socket.emit(activeFrame([3]))
        _ = try await settle(client) { $0.rows.count == 1 }
        await socket.failWorkStops()
        do {
            try await client.stopWork(pair(3))
            XCTFail("A write error must reach the caller")
        } catch {
            XCTAssertNotEqual(error as? VoiceProtocolError, .invalidState)
        }
        let state = await client.workState()
        XCTAssertEqual(state.rows.map(\.outcome), [.unconfirmed], "The wait had not run out: only the failed write says so")
        XCTAssertEqual(state.rows.map(\.canStop), [true])
        let frames = try await stopFrames(socket)
        XCTAssertTrue(frames.isEmpty)
        await socket.emit(#"{"type":"jarvis.session.ended"}"#)
    }

    func testAnAudioInterruptionAndAStopAreSeparateActionsOnTheSameCall() async throws {
        let socket = TypedInputSocket()
        let client = try await workClient(socket)
        await socket.emit(activeFrame([1, 2]))
        let listed = try await settle(client) { $0.rows.count == 2 }

        // Cutting what is being said neither lists nor ends a lookup.
        try await client.playbackCompleted(responseID: "resp_1", audible: false)
        let afterInterruption = await client.workState()
        XCTAssertEqual(afterInterruption, listed)
        let interruptionFrames = try await stopFrames(socket)
        XCTAssertTrue(interruptionFrames.isEmpty)

        // Stopping one lookup writes only the stop: no audio, playback, scroll or conversation field.
        try await client.stopWork(pair(1))
        let all = await socket.sentTexts()
        let stop = try XCTUnwrap(all.last { $0.contains("jarvis.voice.work.stop") })
        XCTAssertEqual(stop, try VoiceClientMessage.workStop(callID: "call_1", responseID: "resp_1").jsonString())
        XCTAssertEqual(
            try XCTUnwrap(JSONSerialization.jsonObject(with: Data(stop.utf8)) as? [String: Any]).keys.sorted(),
            ["callId", "responseId", "type"]
        )
        XCTAssertEqual(all.filter { $0.contains("playback.completed") }.count, 1)
        await socket.emit(#"{"type":"jarvis.session.ended"}"#)
    }
}

/// A clock whose sleeps end only when the test says so.
private actor GatedChatClock: ChatClock {
    private var waiting: [CheckedContinuation<Void, any Error>] = []
    private var isOpen = false

    func now() async -> Duration { .zero }

    func sleep(for duration: Duration) async throws {
        if isOpen { return }
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, any Error>) in
            waiting.append(continuation)
        }
    }

    func release() {
        isOpen = true
        for continuation in waiting { continuation.resume() }
        waiting = []
    }
}

private actor LookupLog {
    private(set) var lookups: [StoredSubmissionExpectation] = []
    private(set) var pages: [String?] = []
    private(set) var messages: [String] = []

    func record(lookup: StoredSubmissionExpectation) { lookups.append(lookup) }
    func record(page: String?) { pages.append(page) }
    func record(message: String) { messages.append(message) }
}

private actor PageLog {
    private(set) var cursors: [String?] = []

    func record(_ cursor: String?) {
        cursors.append(cursor)
    }
}

private actor TypedInputSocket: WebSocketTransport {
    private var continuation: AsyncThrowingStream<String, any Error>.Continuation?
    private var pending: [String] = []
    private var sent: [String] = []
    private var failsWorkStops = false

    func connect(url: URL, subprotocols: [String]) async throws {}

    func send(text: String) async throws {
        if failsWorkStops, text.contains("jarvis.voice.work.stop") { throw URLError(.networkConnectionLost) }
        sent.append(text)
    }

    /// From now on a work-stop frame cannot be written.
    func failWorkStops() { failsWorkStops = true }

    func receive() async -> AsyncThrowingStream<String, any Error> {
        AsyncThrowingStream { continuation in
            self.continuation = continuation
            for text in self.pending { continuation.yield(text) }
            self.pending.removeAll()
        }
    }

    func close(code: UInt16) async {}

    /// Ends the current stream with an error, as a lost connection does; later frames wait for the next `receive()`.
    func drop() {
        continuation?.finish(throwing: URLError(.networkConnectionLost))
        continuation = nil
    }

    func emit(_ text: String) {
        if let continuation {
            continuation.yield(text)
        } else {
            pending.append(text)
        }
    }

    func sentTexts() -> [String] { sent }
}
