import Foundation
import XCTest
@testable import JarvisCore

final class PiRuntimeTests: XCTestCase {
    func testSoulAndAboutMeCanBeSavedAsBoundedProfileText() throws {
        let soul = JarvisSettingsPatch(area: "identity", key: "description", value: .string(String(repeating: "s", count: 3000)))
        let aboutMe = JarvisSettingsPatch(area: "aboutMe", key: "text", value: .string("Synthetic profile"))
        let tooLong = JarvisSettingsPatch(area: "aboutMe", key: "text", value: .string(String(repeating: "x", count: 3001)))
        try JarvisSettingsLogic.validateSettingsPatch(soul)
        try JarvisSettingsLogic.validateSettingsPatch(aboutMe)
        XCTAssertThrowsError(try JarvisSettingsLogic.validateSettingsPatch(tooLong))
    }

    @MainActor
    func testSharedMaterialDefaultsValidationAndPersistence() throws {
        let suite = "material-tests-" + UUID().uuidString
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let prefs = JarvisMaterialPreferences(defaults: defaults)
        let settings = JarvisMaterialSettings(["gradient": 0, "frost": 100, "glass": -1])
        prefs.apply(settings)
        XCTAssertEqual(JarvisMaterialPreferences(defaults: defaults).current, settings)
        XCTAssertEqual(settings[.gradient], 0)
        XCTAssertEqual(settings[.frost], 1)
        XCTAssertEqual(settings[.glass], JarvisMaterialSettings()[.glass])
        for control in JarvisMaterialControl.allCases {
            var draft = JarvisSettingsEditState(.object(["appearance": .object([:])]))
            for value in [0, 100] {
                draft.set(.integer(value), area: "appearance", key: control.rawValue)
                try JarvisSettingsLogic.validateSettingsPatch(XCTUnwrap(draft.changes))
            }
            draft.set(.integer(control.defaultPercent), area: "appearance", key: control.rawValue)
            XCTAssertFalse(draft.isDirty)
            for value: JarvisSettingsValue in [.integer(-1), .integer(101), .number(0.5), .string("10")] {
                XCTAssertThrowsError(try JarvisSettingsLogic.validateSettingsPatch(
                    JarvisSettingsPatch(area: "appearance", key: control.rawValue, value: value)))
            }
        }
    }

    func testCardGlowChoicesCanBeSavedFromAnExistingInstallation() throws {
        var draft = JarvisSettingsEditState(.object(["appearance": .object([:])]))
        draft.set(.string("primary"), area: "appearance", key: "card-glow")
        XCTAssertFalse(draft.isDirty)
        for mode in JarvisCardGlow.allCases {
            let patch = JarvisSettingsPatch(area: "appearance", key: "card-glow", value: .string(mode.rawValue))
            try JarvisSettingsLogic.validateSettingsPatch(patch)
        }
        XCTAssertThrowsError(try JarvisSettingsLogic.validateSettingsPatch(
            JarvisSettingsPatch(area: "appearance", key: "card-glow", value: .string("automatic"))))
    }

    func testAppearanceAcceptsBothAccentOverridesAndTheirReset() {
        for key in ["accent", "accent-secondary", "card-glow-color"] {
            for value: JarvisSettingsValue in [.string("#219AbC"), .null] {
                XCTAssertNoThrow(try JarvisSettingsLogic.validateSettingsPatch(
                    JarvisSettingsPatch(area: "appearance", key: key, value: value)
                ))
            }
            for value in ["", "#123", "#ff112233", "123456", "#12345G"] {
                XCTAssertThrowsError(try JarvisSettingsLogic.validateSettingsPatch(
                    JarvisSettingsPatch(area: "appearance", key: key, value: .string(value))
                ))
            }
        }
        var draft = JarvisSettingsEditState(.object(["appearance": .object(["theme": .string("dark")])]))
        draft.set(.string("#226644"), area: "appearance", key: "accent")
        XCTAssertTrue(draft.isDirty)
        draft.set(.null, area: "appearance", key: "accent")
        XCTAssertFalse(draft.isDirty)
    }

    func testMemorySettingsAreCheckedBeforeTheyAreSent() {
        let valid: [(String, JarvisSettingsValue)] = [
            ("automaticCapture", .boolean(false)), ("searchTopK", .integer(8)), ("similarityThreshold", .number(0.62))
        ]
        for (key, value) in valid {
            XCTAssertNoThrow(try JarvisSettingsLogic.validateSettingsPatch(
                JarvisSettingsPatch(area: "memory", key: key, value: value)))
        }
        let invalid: [(String, JarvisSettingsValue)] = [
            ("searchTopK", .integer(9)), ("searchTopK", .number(2.5)), ("similarityThreshold", .number(1.2)),
            ("captureHealthAndFinance", .string("yes"))
        ]
        for (key, value) in invalid {
            XCTAssertThrowsError(try JarvisSettingsLogic.validateSettingsPatch(
                JarvisSettingsPatch(area: "memory", key: key, value: value)))
        }
    }

    func testFaceIDLocksAfterThirtyMinutesInTheBackground() {
        let policy = JarvisGatePolicy()
        XCTAssertEqual(policy.lockInterval, 1_800)
    }

    func testDeviceLocationPatchKeepsPermissionAndObservationFreshness() throws {
        let observed = try XCTUnwrap(ISO8601DateFormatter().date(from: "2026-11-19T05:00:00Z"))
        let patch = try XCTUnwrap(DeviceLocationSettings.patch(
            city: " Copenhagen ",
            latitude: 55.6761,
            longitude: 12.5683,
            observedAt: observed
        ))
        let object = try XCTUnwrap(
            JSONSerialization.jsonObject(with: JSONEncoder().encode(patch)) as? [String: Any]
        )
        let location = try XCTUnwrap((object["settings"] as? [String: Any])?["location"] as? [String: Any])
        XCTAssertEqual(location["city"] as? String, "Copenhagen")
        XCTAssertEqual(location["permission"] as? String, "granted")
        XCTAssertEqual(location["observedAt"] as? String, "2026-11-19T05:00:00Z")
        XCTAssertEqual(location["latitude"] as? Double, 55.68)
        XCTAssertEqual(location["longitude"] as? Double, 12.57)
        XCTAssertNil(DeviceLocationSettings.permissionPatch("authorized_when_in_use"))
        for (key, value) in [("permission", "always"), ("observedAt", "yesterday")] {
            XCTAssertThrowsError(try JarvisSettingsLogic.validateSettingsPatch(
                JarvisSettingsPatch(area: "location", key: key, value: .string(value))
            ))
        }
    }

    func testBackgroundMovementRequiresExplicitOptInAndAlwaysForColdStart() {
        typealias Authorization = DeviceLocationSettings.Authorization

        XCTAssertFalse(DeviceLocationSettings.shouldMonitorSignificantChanges(
            authorization: .always, enabled: false, sourceEnabled: true
        ))
        XCTAssertFalse(DeviceLocationSettings.shouldMonitorSignificantChanges(
            authorization: .denied, enabled: true, sourceEnabled: true
        ))
        XCTAssertFalse(DeviceLocationSettings.shouldMonitorSignificantChanges(
            authorization: .notDetermined, enabled: true, sourceEnabled: true
        ))
        XCTAssertFalse(DeviceLocationSettings.shouldMonitorSignificantChanges(
            authorization: .always, enabled: true, sourceEnabled: false
        ))
        XCTAssertTrue(DeviceLocationSettings.shouldMonitorSignificantChanges(
            authorization: .whenInUse, enabled: true, sourceEnabled: true
        ))
        XCTAssertTrue(DeviceLocationSettings.shouldMonitorSignificantChanges(
            authorization: .always, enabled: true, sourceEnabled: true
        ))

        XCTAssertTrue(DeviceLocationSettings.shouldHoldBackgroundSession(authorization: .whenInUse, enabled: true))
        XCTAssertFalse(DeviceLocationSettings.shouldHoldBackgroundSession(authorization: .always, enabled: true))
        XCTAssertFalse(DeviceLocationSettings.shouldHoldBackgroundSession(authorization: .whenInUse, enabled: false))

        XCTAssertFalse(DeviceLocationSettings.canRelaunchForSignificantChanges(authorization: .whenInUse, enabled: true))
        XCTAssertTrue(DeviceLocationSettings.canRelaunchForSignificantChanges(authorization: .always, enabled: true))
        XCTAssertFalse(DeviceLocationSettings.canRelaunchForSignificantChanges(authorization: Authorization.always, enabled: false))
    }

    func testLocationWriteOrderRejectsOlderFixesAndAlreadyPersistedObservations() {
        XCTAssertFalse(DeviceLocationSettings.shouldWriteLatestObservation(
            observedAt: 100, newestRequestedAt: 101, latestPersistedAt: 99
        ))
        XCTAssertTrue(DeviceLocationSettings.shouldWriteLatestObservation(
            observedAt: 101, newestRequestedAt: 101, latestPersistedAt: 99
        ))
        XCTAssertFalse(DeviceLocationSettings.shouldWriteLatestObservation(
            observedAt: 100, newestRequestedAt: 101, latestPersistedAt: 101
        ))
    }

    func testBackgroundLocationWriteRequiresCurrentOwnerSourceConfirmation() {
        XCTAssertTrue(DeviceLocationSettings.allowsBackgroundWrite(sourceEnabled: true))
        XCTAssertFalse(DeviceLocationSettings.allowsBackgroundWrite(sourceEnabled: false))
        XCTAssertFalse(DeviceLocationSettings.allowsBackgroundWrite(sourceEnabled: nil))
    }

    func testBackgroundInstructionsUseTheSavedRevisionAndSurviveRebase() throws {
        let initial = JarvisProactiveConfig(brainInstructions: "Default procedure")
        var editor = JarvisProactiveSettingsEditor(settings: initial)
        XCTAssertNil(editor.beginSave())
        editor.draft.brainInstructions = " "
        XCTAssertFalse(editor.canConfirm)
        editor.draft.brainInstructions = "Read my calendar.\nFlag conflicts."
        let newer = JarvisProactiveConfig(monthlyBudgetDkk: 60, brainInstructions: "Default procedure", revision: String(repeating: "b", count: 64))
        editor.rebase(onto: newer)
        let patch = try XCTUnwrap(editor.beginSave())
        XCTAssertEqual(patch.expectedRevision, newer.revision)
        XCTAssertEqual(patch.brainInstructions, "Read my calendar.\nFlag conflicts.")
        XCTAssertNil(patch.monthlyBudgetDkk)
    }

    func testProactiveEditorPatchesTheCombinedBackgroundTurnAllowance() throws {
        let config = JarvisProactiveConfig(monthlyBudgetDkk: 100)
        XCTAssertEqual(config.backgroundTurnsPerDay, 12)
        XCTAssertEqual(JarvisProactiveLimits.backgroundTurnsRange, 1...30)
        XCTAssertTrue(JarvisProactiveConfig(backgroundTurnsPerDay: 30).isValid)
        XCTAssertFalse(JarvisProactiveConfig(backgroundTurnsPerDay: 31).isValid)
        var editor = JarvisProactiveSettingsEditor(settings: config)
        editor.draft.backgroundTurnsPerDay = 30
        let patch = try XCTUnwrap(editor.beginSave())
        XCTAssertEqual(patch.backgroundTurnsPerDay, 30)
        XCTAssertNil(patch.monthlyBudgetDkk)
        XCTAssertFalse(patch.isEmpty)
    }

    func testProactiveRetryPreservesOtherDeviceEdits() throws {
        var editor = JarvisProactiveSettingsEditor(settings: JarvisProactiveConfig(monthlyBudgetDkk: 100))
        editor.draft.backgroundTurnsPerDay = 15
        _ = try XCTUnwrap(editor.beginSave())
        editor.rebase(onto: JarvisProactiveConfig(monthlyBudgetDkk: 50))
        let retry = try XCTUnwrap(editor.draft.patch(from: editor.saved))
        XCTAssertEqual(editor.draft.budget, 50)
        XCTAssertNil(retry.monthlyBudgetDkk)
        XCTAssertEqual(retry.backgroundTurnsPerDay, 15)
    }

    func testVoiceEndpointAlwaysUsesTheSinglePiRouteAndNamesTheIphoneScope() throws {
        let base = try XCTUnwrap(URL(string: "https://example.invalid/api"))
        // The scope is declared so a renamed phone is still the iPhone; it is the only query the server accepts.
        XCTAssertEqual(try VoiceEndpoint.url(baseURL: base).absoluteString, "wss://example.invalid/api/voice?scope=iphone")
        let withQuery = try XCTUnwrap(URL(string: "https://example.invalid/api?scope=windows"))
        XCTAssertThrowsError(try VoiceEndpoint.url(baseURL: withQuery))
    }

    func testVoiceSessionConnectsOnlyToThePiRoute() async throws {
        let base = try XCTUnwrap(URL(string: "https://example.invalid/api"))
        let socket = VoiceRecordingSocket()
        try await VoiceSessionClient(baseURL: base, transport: socket).start(accessToken: "a.b.c")
        let urls = await socket.connectedURLs()
        XCTAssertEqual(urls.map(\.absoluteString), ["wss://example.invalid/api/voice?scope=iphone"])
    }

    func testReconnectKeepsTheCallSettingsAndANewCallReadsTheSavedOnes() async throws {
        let base = try XCTUnwrap(URL(string: "https://example.invalid/api"))
        let started = #"{"voice":"cedar","speed":1.2,"turnDetectionEagerness":"low","startupGreetingEnabled":false,"noiseReduction":"far_field","interruptResponse":false,"englishStyle":"natural"}"#
        let edited = #"{"voice":"marin","speed":1,"turnDetectionEagerness":"high","startupGreetingEnabled":true,"noiseReduction":"near_field","interruptResponse":true,"englishStyle":"natural"}"#
        func values(_ json: String?) throws -> [String: JSONValue] {
            try JSONDecoder().decode([String: JSONValue].self, from: Data(XCTUnwrap(json).utf8))
        }
        func carried(_ url: URL) -> String? {
            URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first { $0.name == "callSettings" }?.value
        }
        let relay = VoiceSettingsRelay(saved: started, offersReconnect: true)
        let noDelay = VoiceReconnectPolicy(maximumAttempts: 1, initialDelay: .zero, maximumDelay: .zero)
        let client = VoiceSessionClient(baseURL: base, transport: relay, reconnectPolicy: noDelay)
        try await client.start(accessToken: "a.b.c")
        try await relay.waitForReadyHandled(connections: 1)

        await relay.save(edited)
        for connection in 2...3 {
            await relay.drop()
            try await relay.waitForReadyHandled(connections: connection)
        }
        var urls = await relay.urls
        XCTAssertNil(carried(urls[0]))
        for url in urls.dropFirst() {
            XCTAssertEqual(try values(carried(url)), try values(started))
            XCTAssertEqual(URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.map(\.name), ["scope", "callSettings"])
        }
        try await client.end()

        // A Retry that opens a new client (CarPlay, the phone) hands over what the call's `ready` reported.
        guard case .sessionReady(_, let kept) = VoiceServerMessage.decode(await relay.firstReady) else {
            return XCTFail("Expected a ready event")
        }
        let retry = VoiceSessionClient(baseURL: base, transport: relay, callSettings: try XCTUnwrap(kept))
        try await retry.start(accessToken: "a.b.c")
        try await relay.waitForReadyHandled(connections: 4)
        urls = await relay.urls
        XCTAssertEqual(try values(carried(urls[3])), try values(started))
        try await retry.end()

        let next = VoiceSessionClient(baseURL: base, transport: relay)
        try await next.start(accessToken: "a.b.c")
        try await relay.waitForReadyHandled(connections: 5)
        urls = await relay.urls
        XCTAssertNil(carried(urls[4]))
        let ran = await relay.ran
        XCTAssertEqual(try values(ran[4]), try values(edited))
        try await next.end()

        // Without the capability the parameter is never sent: that backend would refuse it.
        let older = VoiceSettingsRelay(saved: started, offersReconnect: false)
        let olderClient = VoiceSessionClient(baseURL: base, transport: older, reconnectPolicy: noDelay)
        try await olderClient.start(accessToken: "a.b.c")
        try await older.waitForReadyHandled(connections: 1)
        await older.drop()
        try await older.waitForReadyHandled(connections: 2)
        urls = await older.urls
        XCTAssertEqual(urls.map(carried), [nil, nil])
        try await olderClient.end()
    }

    func testARetryConnectionAnnouncesTheCallsMuteAndRunningCameraAtReady() async throws {
        let base = try XCTUnwrap(URL(string: "https://jarvis.example"))
        let ready = #"{"type":"jarvis.session.ready","sessionId":7}"#
        let typed = #"{"type":"jarvis.voice.input_text.ready","maxChars":4000,"interruptResponse":true,"acceptsMicrophoneSuspended":true}"#
        func sent(startsMuted: Bool, cameraOn: Bool) async throws -> [String] {
            let socket = VoiceEndSocket()
            let client = VoiceSessionClient(
                baseURL: base, transport: socket, startsMuted: startsMuted, cameraOn: cameraOn)
            try await client.start(accessToken: "a.b.c")
            await socket.emit(ready)
            await socket.emit(typed)
            let announced = cameraOn ? #"{"on":true,"type":"jarvis.camera.state"}"# : #"{"type":"jarvis.microphone.active"}"#
            var seen = await socket.waitForText(announced, timeout: .seconds(5))
            XCTAssertTrue(seen)
            let deadline = ContinuousClock.now.advanced(by: .seconds(5))
            seen = false
            while !seen, ContinuousClock.now < deadline {
                do {
                    try await client.sendInputText(clientMessageID: "retry-1", text: "Hi", captureSuspended: true)
                    seen = true
                } catch { try await Task.sleep(for: .milliseconds(5)) }
            }
            XCTAssertTrue(seen)
            return await socket.sentTexts()
        }

        let kept = try await sent(startsMuted: true, cameraOn: true)
        XCTAssertTrue(kept.contains(#"{"type":"jarvis.microphone.muted"}"#))
        XCTAssertFalse(kept.contains(#"{"type":"jarvis.microphone.active"}"#), "a muted call is never announced open")
        XCTAssertTrue(kept.contains(#"{"on":true,"type":"jarvis.camera.state"}"#))
        XCTAssertFalse(try XCTUnwrap(kept.last).contains("microphoneSuspended"), "Dan's mute is not a suspension")

        let fresh = try await sent(startsMuted: false, cameraOn: false)
        XCTAssertFalse(fresh.contains { $0.contains("jarvis.camera.state") }, "a stopped camera is never announced")
        XCTAssertTrue(try XCTUnwrap(fresh.last).contains("microphoneSuspended"))
    }

    func testVoiceTerminalStateTableNeverResurrectsAFailedSession() {
        struct Row {
            let events: [VoiceSessionEvent]
            let expected: VoiceSessionState
        }
        let rows = [
            Row(
                events: [.start, .connected, .sessionReady, .endRequested, .sessionEnded],
                expected: .ended
            ),
            Row(
                events: [.start, .connected, .sessionReady, .endRequested, .failed, .sessionEnded],
                expected: .failed
            ),
            Row(
                events: [.endRequested, .sessionEnded],
                expected: .idle
            ),
            Row(
                events: [.start, .connected, .sessionReady, .sessionEnded, .failed],
                expected: .ended
            ),
            Row(
                events: [.start, .connectionDropped, .reconnectAttempt(1), .endRequested, .failed],
                expected: .failed
            ),
        ]

        for row in rows {
            var machine = VoiceSessionStateMachine()
            for event in row.events { machine.apply(event) }
            XCTAssertEqual(machine.state, row.expected)
        }
    }

    func testVoiceStateFollowsAuthoritativeActivityAndPlaybackIds() {
        var machine = VoiceSessionStateMachine()
        machine.apply(.start)
        XCTAssertEqual(machine.state, .connecting)
        machine.apply(.connected)
        XCTAssertEqual(machine.state, .connecting)
        machine.apply(.sessionReady)
        XCTAssertEqual(machine.state, .listening)
        machine.apply(.activity(.thinking))
        XCTAssertEqual(machine.state, .thinking)
        machine.apply(.responseCreated(id: "response-1"))
        XCTAssertEqual(machine.state, .thinking)
        machine.apply(.audioDelta(responseID: "response-1"))
        XCTAssertEqual(machine.state, .speaking)
        machine.apply(.responseFinished(responseID: "response-1"))
        XCTAssertEqual(machine.state, .speaking)
        machine.apply(.activity(.listening))
        XCTAssertEqual(machine.state, .speaking)
        machine.apply(.playbackFinished(responseID: "response-1"))
        XCTAssertEqual(machine.state, .listening)
    }

    func testVoiceReconnectStaysVisibleUntilAProviderReadyEvent() {
        var machine = VoiceSessionStateMachine()
        for event in [VoiceSessionEvent.start, .connected, .sessionReady, .connectionDropped] {
            machine.apply(event)
        }
        XCTAssertEqual(machine.state, .reconnecting(attempt: 0))
        machine.apply(.reconnectAttempt(3))
        XCTAssertEqual(machine.state, .reconnecting(attempt: 3))
        machine.apply(.reconnected)
        XCTAssertEqual(machine.state, .reconnecting(attempt: 3))
        machine.apply(.playbackFinished(responseID: "late-response"))
        XCTAssertEqual(machine.state, .reconnecting(attempt: 3))
        machine.apply(.sessionReady)
        XCTAssertEqual(machine.state, .listening)
    }

    func testVoiceStaleCompletionCannotEndANewerSpeakingResponse() {
        var machine = VoiceSessionStateMachine()
        machine.apply(.start)
        machine.apply(.connected)
        machine.apply(.sessionReady)
        machine.apply(.responseCreated(id: "old"))
        machine.apply(.audioDelta(responseID: "old"))
        machine.apply(.responseCreated(id: "new"))
        machine.apply(.audioDelta(responseID: "new"))
        machine.apply(.responseFinished(responseID: "old"))
        machine.apply(.playbackFinished(responseID: "old"))
        XCTAssertEqual(machine.state, .speaking)
        machine.apply(.responseFinished(responseID: "new"))
        machine.apply(.playbackFinished(responseID: "new"))
        XCTAssertEqual(machine.state, .listening)
    }

    func testVoiceOlderPlaybackCannotHideANewerPendingResponse() {
        var machine = VoiceSessionStateMachine()
        machine.apply(.start)
        machine.apply(.connected)
        machine.apply(.sessionReady)
        machine.apply(.responseCreated(id: "old"))
        machine.apply(.audioDelta(responseID: "old"))
        machine.apply(.responseCreated(id: "new"))
        machine.apply(.responseFinished(responseID: "old"))
        machine.apply(.playbackFinished(responseID: "old"))
        XCTAssertEqual(machine.state, .thinking)
        machine.apply(.responseFinished(responseID: "new"))
        XCTAssertEqual(machine.state, .listening)
    }

    func testVoiceWaitsForWorkAfterAnAcknowledgementAndReturnsToListeningAfterTheAnswer() {
        var machine = VoiceSessionStateMachine()
        machine.apply(.start)
        machine.apply(.sessionReady)
        let replay: [(VoiceSessionEvent, VoiceSessionState)] = [
            (.activity(.listening), .listening),
            (.activity(.thinking), .thinking),
            (.responseCreated(id: "ack"), .thinking),
            (.audioDelta(responseID: "ack"), .speaking),
            (.activity(.speaking), .speaking),
            (.activity(.thinking), .speaking),
            (.responseFinished(responseID: "ack"), .speaking),
            (.playbackFinished(responseID: "ack"), .thinking),
            (.playbackFinished(responseID: "ack"), .thinking),
            (.responseCreated(id: "answer"), .thinking),
            (.audioDelta(responseID: "answer"), .speaking),
            (.activity(.speaking), .speaking),
            (.activity(.listening), .speaking),
            (.responseFinished(responseID: "answer"), .speaking),
            (.playbackFinished(responseID: "answer"), .listening),
        ]
        for (event, expected) in replay {
            machine.apply(event)
            XCTAssertEqual(machine.state, expected, "\(event)")
        }
    }

    func testCancelledAudioAndRelaySpeakingCannotBringBackAnOldResponse() {
        var machine = VoiceSessionStateMachine()
        for event in [VoiceSessionEvent.start, .sessionReady, .responseCreated(id: "old"),
                      .audioDelta(responseID: "old"), .responseCancelled(responseID: "old"),
                      .audioDelta(responseID: "old"), .activity(.speaking)] {
            machine.apply(event)
        }
        XCTAssertEqual(machine.state, .listening)
        machine.apply(.activity(.thinking))
        machine.apply(.responseFinished(responseID: "old"))
        machine.apply(.playbackFinished(responseID: "old"))
        XCTAssertEqual(machine.state, .thinking)
    }

    func testWatchAudioWaitsForTheRelayToOpenTheMicrophone() async throws {
        let socket = VoiceEndSocket()
        let client = VoiceSessionClient(
            baseURL: try XCTUnwrap(URL(string: "https://example.invalid/api")),
            transport: socket
        )
        let audio = Data([1, 0])
        try await client.start(accessToken: "a.b.c")
        try await client.sendAudio(audio)
        let connectingFrames = await socket.sentTexts()
        XCTAssertTrue(connectingFrames.isEmpty)

        await socket.emit(#"{"type":"jarvis.session.ready","sessionId":"42"}"#)
        let deadline = ContinuousClock.now.advanced(by: .seconds(2))
        while await client.state() == .connecting, ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(1))
        }
        try await client.sendAudio(audio)
        let frames = await socket.sentTexts()
        XCTAssertEqual(frames, [
            try VoiceClientMessage.microphoneActive.jsonString(),
            try VoiceClientMessage.appendAudio(VoiceAudioCodec.encodePCM16(audio)).jsonString()
        ])
        await socket.emit(#"{"type":"jarvis.session.ended"}"#)
    }

    func testVoiceEndWaitsForTheServerTerminalBeforeClosing() async throws {
        let socket = VoiceEndSocket()
        let client = VoiceSessionClient(
            baseURL: try XCTUnwrap(URL(string: "https://example.invalid/api")),
            transport: socket,
            endAcknowledgementTimeout: .seconds(2)
        )
        try await client.start(accessToken: "a.b.c")
        await socket.emit(#"{"type":"jarvis.session.ready","sessionId":"42"}"#)
        let ending = Task { try await VoiceCallEnd.end(client) }
        let sentEnd = await socket.waitForText(
            #"{"type":"jarvis.session.end"}"#,
            timeout: .seconds(1)
        )
        XCTAssertTrue(sentEnd)
        let closedBeforeAcknowledgement = await socket.wasClosed()
        let stateBeforeAcknowledgement = await client.state()
        XCTAssertFalse(closedBeforeAcknowledgement)
        XCTAssertNotEqual(stateBeforeAcknowledgement, .ended)
        // Dan's End and a lost-access stop can both reach one call: it hangs up once.
        let endingAgain = Task { try await VoiceCallEnd.end(client) }

        await socket.emit(#"{"type":"jarvis.session.ended"}"#)
        try await ending.value
        try await endingAgain.value
        let hangUps = await socket.sentTexts().filter { $0 == #"{"type":"jarvis.session.end"}"# }
        XCTAssertEqual(hangUps.count, 1)
        let endedState = await client.state()
        let closedAfterAcknowledgement = await socket.wasClosed()
        XCTAssertEqual(endedState, .ended)
        XCTAssertTrue(closedAfterAcknowledgement)
        let closeCodes = await socket.closeCodes()
        XCTAssertTrue(closeCodes.allSatisfy { $0 == 1000 })
    }

    func testVoiceEndTimesOutInsteadOfClaimingAnUnacknowledgedEnd() async throws {
        let socket = VoiceEndSocket()
        let client = VoiceSessionClient(
            baseURL: try XCTUnwrap(URL(string: "https://example.invalid/api")),
            transport: socket,
            endAcknowledgementTimeout: .milliseconds(20)
        )
        try await client.start(accessToken: "a.b.c")
        do {
            try await client.end()
            XCTFail("Expected the missing terminal acknowledgement to time out")
        } catch {
            XCTAssertEqual(error as? VoiceProtocolError, .endTimedOut)
        }
        let closed = await socket.wasClosed()
        XCTAssertTrue(closed)
        let state = await client.state()
        let closeCodes = await socket.closeCodes()
        XCTAssertEqual(state, .failed)
        XCTAssertEqual(closeCodes, [1011])
    }

    func testVoiceEndBeforeConnectionCannotClaimSuccess() async throws {
        let socket = VoiceEndSocket()
        let client = VoiceSessionClient(
            baseURL: try XCTUnwrap(URL(string: "https://example.invalid/api")),
            transport: socket
        )
        do {
            try await client.end()
            XCTFail("Expected a pre-connect End to fail")
        } catch {
            XCTAssertEqual(error as? VoiceProtocolError, .endFailed)
        }
        do {
            try await client.end()
            XCTFail("Expected a repeated pre-connect End to retain its failure")
        } catch {
            XCTAssertEqual(error as? VoiceProtocolError, .endFailed)
        }
        let state = await client.state()
        let closeCodes = await socket.closeCodes()
        XCTAssertEqual(state, .failed)
        XCTAssertEqual(closeCodes, [1011])
        // Access can be lost before the pending start reaches the socket: it then never connects.
        do {
            try await client.start(accessToken: "a.b.c")
            XCTFail("Expected a stopped client to refuse to start")
        } catch {
            XCTAssertEqual(error as? VoiceProtocolError, .invalidState)
        }
        let connected = await socket.wasConnected()
        XCTAssertFalse(connected)
    }

    func testVoiceEndSendFailureCannotClaimSuccessOrCloseCleanly() async throws {
        let socket = VoiceEndSocket(failSessionEnd: true)
        let client = VoiceSessionClient(
            baseURL: try XCTUnwrap(URL(string: "https://example.invalid/api")),
            transport: socket
        )
        try await client.start(accessToken: "a.b.c")
        do {
            try await VoiceCallEnd.end(client)
            XCTFail("Expected the End send to fail")
        } catch {
            XCTAssertEqual(error as? VoiceProtocolError, .endFailed)
        }
        let state = await client.state()
        let closeCodes = await socket.closeCodes()
        XCTAssertEqual(state, .failed)
        XCTAssertEqual(closeCodes, [1011])
    }

    func testVoiceEndDuringConnectionFailsTheStartAndCannotCloseCleanly() async throws {
        let socket = VoiceConnectingSocket()
        let client = VoiceSessionClient(
            baseURL: try XCTUnwrap(URL(string: "https://example.invalid/api")),
            transport: socket
        )
        let starting = Task { try await client.start(accessToken: "a.b.c") }
        await socket.waitUntilConnecting()

        do {
            try await VoiceCallEnd.end(client)
            XCTFail("Expected End during connection to fail")
        } catch {
            XCTAssertEqual(error as? VoiceProtocolError, .endFailed)
        }
        await socket.releaseConnection()
        do {
            try await starting.value
            XCTFail("Expected the interrupted Start to fail")
        } catch {
            XCTAssertEqual(error as? VoiceProtocolError, .endFailed)
        }
        let state = await client.state()
        let closeCodes = await socket.closeCodes()
        XCTAssertEqual(state, .failed)
        XCTAssertEqual(closeCodes, [1011, 1011])
    }

    /// The idle screen after a sign-in, and the screen after a failed start or a failed End, hold no call. End there
    /// reported `endFailed` every time, so Dan could not leave Voice.
    func testVoiceEndWithNoCallLeavesInsteadOfFailing() async throws {
        try await VoiceCallEnd.end(nil)
    }

    func testWarmThrottleAllowsOneAttemptPerInterval() {
        var throttle = PiWarmThrottle(interval: 300)
        let start = Date(timeIntervalSince1970: 1_000)
        XCTAssertTrue(throttle.shouldWarm(now: start))
        XCTAssertFalse(throttle.shouldWarm(now: start.addingTimeInterval(299)))
        XCTAssertTrue(throttle.shouldWarm(now: start.addingTimeInterval(300)))
    }

    func testTurnBodyNeverCarriesAnEngineSelector() async throws {
        let transport = RecordingTransport([])
        let chat = JarvisChatClient(client: try makeClient(transport: transport))

        _ = try await chat.sendTurn(sessionId: "12", text: "Hello")

        let requests = await transport.recordedRequests()
        XCTAssertEqual(requests.count, 1)
        let bodies = try requests.map {
            try XCTUnwrap(JSONSerialization.jsonObject(with: try XCTUnwrap($0.body)) as? [String: Any])
        }
        XCTAssertEqual(requests.map(\.url.path), ["/api/conversation/sessions/12/turns"])
        XCTAssertNil(bodies[0]["engine"])
        XCTAssertEqual(bodies[0]["text"] as? String, "Hello")
    }

    func testPiWarmPostsEmptyObjectAndSurfacesServerFailure() async throws {
        let transport = RecordingTransport([
            HTTPResponse(statusCode: 200, body: Data(#"{"state":"warm","alreadyWarm":false,"ms":1800}"#.utf8)),
            HTTPResponse(statusCode: 503, body: Data(#"{"error":"PI is not configured.","code":"pi_not_configured"}"#.utf8)),
        ])
        let chat = JarvisChatClient(client: try makeClient(transport: transport))

        let result = try await chat.piWarm()
        XCTAssertEqual(result, PiWarmResult(state: "warm", alreadyWarm: false, ms: 1800, skipped: nil))
        let skipped = try JSONDecoder().decode(
            PiWarmResult.self,
            from: Data(#"{"state":"cold","alreadyWarm":false,"ms":0,"skipped":"budget_exhausted"}"#.utf8)
        )
        XCTAssertEqual(skipped.skipped, "budget_exhausted")
        do {
            _ = try await chat.piWarm()
            XCTFail("Expected a PI failure")
        } catch {
            XCTAssertEqual(
                error as? JarvisChatClientError,
                .serverEvent(code: "pi_not_configured", message: "PI is not configured.")
            )
        }

        let requests = await transport.recordedRequests()
        XCTAssertEqual(requests.map(\.method), [.post, .post])
        XCTAssertEqual(requests.map(\.url.path), ["/api/pi/warm", "/api/pi/warm"])
        XCTAssertEqual(requests.first?.body, Data("{}".utf8))
    }

    private func brainResponse(enabled: Bool, paused: Bool = false, available: Bool = true) -> HTTPResponse {
        let body = #"""
        {"available":\#(available),"enabled":\#(enabled),"updatedAt":"2026-11-16T10:00:00.000Z","paused":\#(paused),
         "budget":{"limitDkk":100,"spentDkk":82.5,"state":"warn"},
         "month":{"wakes":14,"costDkk":1.9},"today":{"messages":2,"usedTurns":3,"allowedTurns":12},
         "lastWake":{"at":"2026-11-16T10:00:00.000Z","totalMs":4100,"inputTokens":12000,"cachedTokens":9000,"outputTokens":300,"costDkk":0.09,"outcome":"ok"},
         "lastOutreach":{"at":"2026-11-16T10:00:00.000Z","outcome":"held","reason":"The source evidence could not be verified."},
         "logPending":1,"nextDueAt":"2026-11-16T10:30:00.000Z",
         "slots":{"used":3,"allowed":12,"remaining":9,"lastAt":"2026-11-16T10:00:00.000Z","nextAllowedAt":null,"quiet":false,
                  "queue":{"pending":0,"leased":0,"retrying":0}},
         "situation":{"revision":2,"asOf":"2026-11-16T09:55:00.000Z","updatedAt":"2026-11-16T10:00:00.000Z",
                      "staleSources":[],"missingSources":["weather"],"disabledSources":[]},
         "cost":{"coldSweepMinDkk":0.14,"coldSweepMaxDkk":0.28,"representativeToolTurnDkk":0.17,"preflightWorstCaseDkk":0.79,
                 "estimatedDayMinDkk":1.68,"estimatedDayMaxDkk":3.36,"estimatedThirtyDayMinDkk":50.4,"estimatedThirtyDayMaxDkk":100}}
        """#
        return HTTPResponse(statusCode: 200, body: Data(body.utf8))
    }

    private func proactiveConfigResponse(paused: Bool, legacyGuidance: String? = nil) throws -> HTTPResponse {
        var config: [String: Any] = [
            "paused": paused, "monthlyBudgetDkk": 50, "backgroundTurnsPerDay": 12,
            "sources": JarvisProactiveSourceID.allCases.map { ["id": $0.rawValue, "enabled": true] as [String: Any] },
            "categories": JarvisProactiveCategory.allCases.map { ["id": $0.rawValue, "enabled": true] as [String: Any] },
            "suggestionScope": "all", "newsFeeds": [], "preferences": [],
            "revision": String(repeating: "a", count: 64),
        ]
        if let legacyGuidance { config["guidance"] = legacyGuidance }
        return HTTPResponse(statusCode: 200, body: try JSONSerialization.data(withJSONObject: config))
    }

    func testProactiveSettingsDecodeAcrossServerVersions() async throws {
        let transport = RecordingTransport([
            try proactiveConfigResponse(paused: false, legacyGuidance: "A previous preference"),
            try proactiveConfigResponse(paused: false)
        ])
        let client = JarvisProactiveClient(client: try makeClient(transport: transport))
        let olderServer = try await client.settings()
        let newerServer = try await client.settings()
        XCTAssertEqual(olderServer, newerServer)
        XCTAssertEqual(newerServer.backgroundTurnsPerDay, 12)
    }

    func testProactiveListsDropOneBadElementAndKeepTheRest() async throws {
        let items = #"""
        {"items":[
          {"id":"a1","kind":"finding","title":"Kept","body":"b","category":"suggestion","urgency":"fyi",
           "evidence":[{"source":"notes","label":"n","observedAt":"2026-11-16T09:00:00.000Z"},{"source":"notes"}],
           "state":"new","createdAt":"2026-11-16T09:00:00.000Z"},
          {"id":"a2","title":"Unknown urgency","body":"b","urgency":"later","state":"new","createdAt":"2026-11-16T09:00:00.000Z"},
          {"id":"a3","title":"Bad date","body":"b","urgency":"normal","state":"new","createdAt":"yesterday"}
        ]}
        """#
        let runs = #"""
        {"runs":[
          {"id":"r1","trigger":"manual","slot":null,"status":"done","reason":"background_outreach:sent",
           "startedAt":"2026-11-16T09:00:00.000Z","finishedAt":null,"findingCount":0},
          {"id":"r2","trigger":"manual","slot":null,"status":"paused","startedAt":"2026-11-16T09:00:00.000Z","findingCount":0}
        ]}
        """#
        let transport = RecordingTransport([
            HTTPResponse(statusCode: 200, body: Data(items.utf8)),
            HTTPResponse(statusCode: 200, body: Data(runs.utf8)),
        ])
        let client = JarvisProactiveClient(client: try makeClient(transport: transport))
        let loadedItems = try await client.items(all: false)
        XCTAssertEqual(loadedItems.map(\.id), ["a1"])
        XCTAssertEqual(loadedItems.first?.evidence.count, 1)
        let loadedRuns = try await client.runs()
        XCTAssertEqual(loadedRuns.map(\.id), ["r1"])
    }

    func testProactiveOffWritesOnlyTheBrainFlagAndReopensOff() async throws {
        let transport = RecordingTransport([
            brainResponse(enabled: true),
            brainResponse(enabled: false),
            brainResponse(enabled: false),
        ])
        let appClient = try makeClient(transport: transport)
        let proactive = JarvisProactiveClient(client: appClient)

        let status = try await proactive.backgroundStatus()
        XCTAssertTrue(status.allowsProactiveWakes)
        XCTAssertEqual(status.budget, PiBrainStatus.Budget(limitDkk: 100, spentDkk: 82.5, state: "warn"))
        XCTAssertEqual(status.month.wakes, 14)
        XCTAssertEqual(status.today.messages, 2)
        XCTAssertEqual(status.today.usedTurns, 3)
        XCTAssertEqual(status.slots.remaining, 9)
        XCTAssertEqual(status.situation.revision, 2)
        XCTAssertEqual(status.lastWake?.cachedTokens, 9000)
        XCTAssertEqual(status.lastOutreach?.outcome, "held")
        XCTAssertEqual(status.lastOutreach?.reason, "The source evidence could not be verified.")
        XCTAssertEqual(status.nextDueAt, "2026-11-16T10:30:00.000Z")
        XCTAssertEqual(status.logPending, 1)

        let changed = try await proactive.setBackgroundEnabled(false)
        XCTAssertFalse(changed.allowsProactiveWakes)
        let reopened = try await JarvisProactiveClient(client: appClient).backgroundStatus()
        XCTAssertFalse(reopened.allowsProactiveWakes)
        let requests = await transport.recordedRequests()
        XCTAssertEqual(requests.map(\.method), [.get, .put, .get])
        XCTAssertEqual(requests.map(\.url.path), Array(repeating: "/api/pi/brain", count: 3))
        let sent = try XCTUnwrap(JSONSerialization.jsonObject(with: try XCTUnwrap(requests[1].body)) as? [String: Any])
        XCTAssertEqual(sent["enabled"] as? Bool, false)
        XCTAssertEqual(sent.count, 1)
    }

    func testProactiveOnResumesAnExistingPauseBeforeEnablingWakes() async throws {
        let transport = RecordingTransport([
            brainResponse(enabled: true, paused: true),
            try proactiveConfigResponse(paused: true),
            try proactiveConfigResponse(paused: false),
            brainResponse(enabled: true),
        ])
        let proactive = JarvisProactiveClient(client: try makeClient(transport: transport))
        let changed = try await proactive.setBackgroundEnabled(true)
        XCTAssertTrue(changed.allowsProactiveWakes)
        let requests = await transport.recordedRequests()
        XCTAssertEqual(requests.map(\.method), [.get, .get, .patch, .put])
        XCTAssertEqual(requests.map(\.url.path), [
            "/api/pi/brain", "/api/proactive/settings", "/api/proactive/settings", "/api/pi/brain",
        ])
        let revisionPatch = try XCTUnwrap(JSONSerialization.jsonObject(with: try XCTUnwrap(requests[2].body)) as? [String: Any])
        XCTAssertEqual(revisionPatch["paused"] as? Bool, false)
        XCTAssertEqual(revisionPatch["expectedRevision"] as? String, String(repeating: "a", count: 64))
        XCTAssertEqual(revisionPatch.count, 2)
        let switchWrite = try XCTUnwrap(JSONSerialization.jsonObject(with: try XCTUnwrap(requests[3].body)) as? [String: Any])
        XCTAssertEqual(switchWrite["enabled"] as? Bool, true)
        XCTAssertEqual(switchWrite.count, 1)
    }

    func testProactiveOnDoesNotWriteTheBrainFlagAfterAPauseConflict() async throws {
        let paused = brainResponse(enabled: true, paused: true)
        let transport = RecordingTransport([
            paused, paused,
            try proactiveConfigResponse(paused: true),
            HTTPResponse(statusCode: 409),
        ])
        let proactive = JarvisProactiveClient(client: try makeClient(transport: transport))
        let status = try await proactive.backgroundStatus()
        XCTAssertFalse(status.allowsProactiveWakes)
        do {
            _ = try await proactive.setBackgroundEnabled(true)
            XCTFail("A conflicting resume must not report success")
        } catch {
            let requests = await transport.recordedRequests()
            XCTAssertEqual(requests.map(\.method), [.get, .get, .get, .patch])
        }
    }

    func testProactivePageUsesTheSameOffStateAsTheSettingsSwitch() throws {
        let fixtures = [
            (brainResponse(enabled: false), JarvisProactiveStatusLine.off),
            (brainResponse(enabled: true, paused: true), .off),
            (brainResponse(enabled: false, available: false), .unavailable),
            (brainResponse(enabled: true), .none),
        ]
        for (response, expected) in fixtures {
            let background = try JSONDecoder().decode(PiBrainStatus.self, from: response.body)
            let status = JarvisProactiveStatus(
                paused: background.paused, quietNow: true, nextSlotAt: nil, lastRun: nil,
                budget: JarvisProactiveBudget(month: "2026-11", monthlyLimitDkk: 100, estimatedSpendDkk: 0, state: .ok),
                sources: [], background: background
            )
            XCTAssertEqual(JarvisProactiveLogic.statusLine(status), expected)
            if expected == .off {
                XCTAssertFalse(background.allowsProactiveWakes)
                let phrase = JarvisProactivePagePhrase.make(status: status, openItems: 0, language: .en)
                XCTAssertEqual(phrase.plainText, "Dan, proactive suggestions are off.")
            }
        }
        let omittedQuietNowJSON = Data(#"{"paused":false,"nextSlotAt":null,"lastRun":null,"budget":{"month":"2026-11","monthlyLimitDkk":250,"estimatedSpendDkk":10,"state":"ok"},"sources":[]}"#.utf8)
        let decodedStatus = try JSONDecoder().decode(JarvisProactiveStatus.self, from: omittedQuietNowJSON)
        XCTAssertFalse(decodedStatus.quietNow)
        XCTAssertEqual(JarvisProactiveLogic.statusLine(decodedStatus), .unavailable)
    }

    func testProactiveMonthlyBudgetRespectsServerMaximumAndLegacyFallback() throws {
        let legacyBody = try proactiveConfigResponse(paused: false).body
        let legacyConfig = try JSONDecoder().decode(JarvisProactiveConfig.self, from: legacyBody)
        XCTAssertEqual(legacyConfig.monthlyBudgetMaxDkk, 100)
        XCTAssertEqual(legacyConfig.monthlyBudgetDkk, 50)
        XCTAssertTrue(legacyConfig.isValid)
        var legacyDraft = JarvisProactiveSettingsDraft(legacyConfig)
        legacyDraft.budgetText = "101"
        XCTAssertNil(legacyDraft.budget)

        let raisedPayload: [String: Any] = [
            "paused": false,
            "monthlyBudgetDkk": 50,
            "monthlyBudgetMaxDkk": 1000,
            "backgroundTurnsPerDay": 12,
            "sources": JarvisProactiveSourceID.allCases.map { ["id": $0.rawValue, "enabled": true] as [String: Any] },
            "categories": JarvisProactiveCategory.allCases.map { ["id": $0.rawValue, "enabled": true] as [String: Any] },
            "suggestionScope": "all",
            "newsFeeds": [],
            "preferences": [],
            "revision": String(repeating: "b", count: 64),
        ]
        let raisedData = try JSONSerialization.data(withJSONObject: raisedPayload)
        let raisedConfig = try JSONDecoder().decode(JarvisProactiveConfig.self, from: raisedData)
        XCTAssertEqual(raisedConfig.monthlyBudgetMaxDkk, 1000)
        XCTAssertEqual(raisedConfig.monthlyBudgetDkk, 50)
        XCTAssertTrue(raisedConfig.isValid)

        var editor = JarvisProactiveSettingsEditor(settings: raisedConfig)
        XCTAssertNil(editor.beginSave())
        editor.draft.budgetText = "1001"
        XCTAssertNil(editor.draft.budget)
        XCTAssertFalse(editor.canConfirm)

        editor.draft.budgetText = "250"
        XCTAssertEqual(editor.draft.budget, 250)
        let patch = try XCTUnwrap(editor.beginSave())
        XCTAssertEqual(patch.monthlyBudgetDkk, 250)
        XCTAssertEqual(patch.expectedRevision, raisedConfig.revision)
    }

    func testPiBrainStatusAndMemoryReadsRemainRetryableAfterUnavailableResponses() async throws {
        let memoryBody = #"""
        {"items":[{"id":"1","type":"memory","title":"Fixture memory","folder":"General","content":"A retained memory"}],
         "count":1,"limit":50,"offset":0,"hasMore":false}
        """#
        let transport = RecordingTransport([
            HTTPResponse(statusCode: 503),
            brainResponse(enabled: false),
            HTTPResponse(statusCode: 503),
            HTTPResponse(statusCode: 200, body: Data(memoryBody.utf8)),
        ])
        let client = try makeClient(
            transport: transport,
            retryPolicy: RetryPolicy(maximumRetries: 0)
        )
        let proactive = JarvisProactiveClient(client: client)
        do {
            _ = try await proactive.backgroundStatus()
            XCTFail("Expected the first Proactive read to fail")
        } catch {
            XCTAssertEqual(error as? JarvisClientError, .serviceUnavailable)
        }
        let brain = try await proactive.backgroundStatus()
        XCTAssertFalse(brain.enabled)

        let settings = JarvisSettingsClient(client: client)
        do {
            _ = try await settings.loadMemory()
            XCTFail("Expected the first Memory read to fail")
        } catch {
            XCTAssertEqual(error as? JarvisSettingsClientError, .unavailable)
        }
        let memory = try await settings.loadMemory()
        XCTAssertEqual(memory.items.map(\.title), ["Fixture memory"])
    }

    func testMemoryClientAdvancesByRawCountWhenLegacyVaultItemsAreFiltered() async throws {
        let memoryBody = #"""
        {"items":[
          {"id":"vault_UGVvc29uYWwvUHJlZmVyZW5jZXMubWQ","type":"vault_note","title":"Legacy note","folder":"Personal","content":"A vault note"},
          {"id":"2","type":"memory","title":"Fixture memory","folder":"General","content":"A retained memory"}
         ],
         "count":2,"limit":50,"offset":0,"hasMore":true}
        """#
        let transport = RecordingTransport([
            HTTPResponse(statusCode: 200, body: Data(memoryBody.utf8)),
        ])
        let settings = JarvisSettingsClient(
            client: try makeClient(transport: transport, retryPolicy: RetryPolicy(maximumRetries: 0))
        )
        let page = try await settings.loadMemory()
        XCTAssertEqual(page.items.map(\.id), ["2"])
        XCTAssertEqual(page.count, 1)
        XCTAssertEqual(page.rawCount, 2)
        XCTAssertEqual(page.nextOffset, 2)
        XCTAssertTrue(page.hasMore)
    }

    func testMemoryClientCanAdvanceAcrossAnAllVaultLegacyPage() async throws {
        let raw = #"""
        {"items":[
          {"id":"vault_b25l","type":"vault_note","title":"One","folder":"Personal","content":"One"},
          {"id":"vault_dHdv","type":"vault_note","title":"Two","folder":"Personal","content":"Two"}
         ],
         "count":2,"limit":50,"offset":50,"hasMore":true}
        """#
        let transport = RecordingTransport([HTTPResponse(statusCode: 200, body: Data(raw.utf8))])
        let settings = JarvisSettingsClient(
            client: try makeClient(transport: transport, retryPolicy: RetryPolicy(maximumRetries: 0))
        )
        let page = try await settings.loadMemory(offset: 50)
        XCTAssertTrue(page.items.isEmpty)
        XCTAssertEqual(page.count, 0)
        XCTAssertEqual(page.rawCount, 2)
        XCTAssertEqual(page.nextOffset, 52)
        XCTAssertTrue(page.hasMore)
    }

    func testProactiveDayGroupsFilteringResurfacedSnoozeAndWrongFeedback() async throws {
        let now = try XCTUnwrap(JarvisInsightsDates.parse("2026-11-16T12:00:00Z"))
        let todayOpen = JarvisProactiveItem(
            id: "i1", kind: "finding", title: "Open today", body: "Body", category: .todo,
            urgency: .normal, evidence: [], state: .new, createdAt: "2026-11-16T09:15:00Z"
        )
        let yesterdaySnoozed = JarvisProactiveItem(
            id: "i2", kind: "finding", title: "Snoozed yesterday", body: "Body", category: .deadline,
            urgency: .fyi, evidence: [], state: .snoozed, snoozedUntil: "2026-11-17T07:00:00Z",
            createdAt: "2026-11-15T18:00:00Z"
        )
        let resurfacedSnooze = JarvisProactiveItem(
            id: "i4", kind: "finding", title: "Resurfaced snooze", body: "Body", category: .todo,
            urgency: .normal, evidence: [], state: .snoozed, snoozedUntil: "2026-11-16T08:00:00Z",
            createdAt: "2026-11-14T08:00:00Z"
        )
        let olderDismissed = JarvisProactiveItem(
            id: "i3", kind: "finding", title: "Dismissed older", body: "Body", category: .suggestion,
            urgency: .fyi, evidence: [], state: .dismissed, createdAt: "2026-11-10T10:00:00Z"
        )
        let items = JarvisProactiveLogic.merge(
            open: [todayOpen, resurfacedSnooze],
            all: [olderDismissed, todayOpen, yesterdaySnoozed]
        )
        XCTAssertEqual(items.map(\.id), ["i1", "i2", "i4", "i3"])
        XCTAssertEqual(JarvisProactiveLogic.todayCount(items, now: now, calendar: JarvisInsightsDates.calendar), 1)
        XCTAssertEqual(JarvisProactiveLogic.filter(items, by: .open, now: now).map(\.id), ["i1", "i4"])
        XCTAssertEqual(JarvisProactiveLogic.filter(items, by: .snoozed, now: now).map(\.id), ["i2"])
        XCTAssertEqual(JarvisProactiveLogic.filter(items, by: .dismissed, now: now).map(\.id), ["i3"])

        let groups = JarvisProactiveLogic.dayGroups(
            [olderDismissed, todayOpen, yesterdaySnoozed], now: now, language: .en, calendar: JarvisInsightsDates.calendar
        )
        XCTAssertEqual(groups.map(\.id), ["2026-11-16", "2026-11-15", "2026-11-10"])
        XCTAssertEqual(groups.prefix(2).map(\.title), ["Today", "Yesterday"])
        XCTAssertTrue(groups[2].title.contains("10") && groups[2].title.contains("Nov"), "Unexpected date title: \(groups[2].title)")
        XCTAssertEqual(groups.map { $0.items.map(\.id) }, [["i1"], ["i2"], ["i3"]])

        let twoHours = try XCTUnwrap(JarvisInsightsDates.parse(JarvisProactiveSnoozeOption.twoHours.timestamp(after: now)))
        XCTAssertEqual(twoHours.timeIntervalSince(now), 7_200, accuracy: 1)

        // Next week snooze must stay inside the backend's 7-day cap even between 00:00 and 07:00 Copenhagen time.
        let earlyMorning = try XCTUnwrap(JarvisInsightsDates.parse("2026-11-16T01:00:00Z")) // 02:00 CET
        let earlyNextWeek = try XCTUnwrap(
            JarvisInsightsDates.parse(JarvisProactiveSnoozeOption.nextWeek.timestamp(after: earlyMorning))
        )
        XCTAssertGreaterThan(earlyNextWeek.timeIntervalSince(earlyMorning), 5 * 86_400)
        XCTAssertLessThanOrEqual(earlyNextWeek.timeIntervalSince(earlyMorning), 7 * 86_400)
        XCTAssertEqual(JarvisInsightsDates.calendar.component(.hour, from: earlyNextWeek), 7)

        let middayNextWeek = try XCTUnwrap(
            JarvisInsightsDates.parse(JarvisProactiveSnoozeOption.nextWeek.timestamp(after: now))
        )
        XCTAssertGreaterThan(middayNextWeek.timeIntervalSince(now), 6 * 86_400)
        XCTAssertLessThanOrEqual(middayNextWeek.timeIntervalSince(now), 7 * 86_400)
        XCTAssertEqual(JarvisInsightsDates.calendar.component(.hour, from: middayNextWeek), 7)

        let updatedJSON = #"""
        {"id":"i1","kind":"finding","title":"Open today","body":"Body","category":"todo",
         "urgency":"normal","evidence":[],"state":"new","feedback":"wrong","createdAt":"2026-11-16T09:15:00Z"}
        """#
        let transport = RecordingTransport([HTTPResponse(statusCode: 200, body: Data(updatedJSON.utf8))])
        let client = JarvisProactiveClient(client: try makeClient(transport: transport))
        let updated = try await client.apply(.wrong, to: "i1")
        XCTAssertEqual(updated.feedback, "wrong")
        let requests = await transport.recordedRequests()
        let body = try XCTUnwrap(JSONSerialization.jsonObject(with: try XCTUnwrap(requests.first?.body)) as? [String: String])
        XCTAssertEqual(body["action"], "wrong")
    }

    func testAllInsightsLocalizationKeysResolveInEnglish() {
        for key in JarvisInsightsLocalizationKey.allCases {
            let value = JarvisInsightsLocalization.string(key, language: .en)
            XCTAssertFalse(value.isEmpty, "Empty localization for \(key.rawValue)")
            XCTAssertNotEqual(value, key.rawValue, "Missing English string for \(key.rawValue)")
        }
    }

    private func makeClient(
        transport: RecordingTransport,
        retryPolicy: RetryPolicy = RetryPolicy()
    ) throws -> JarvisClient {
        try JarvisClient(
            configuration: JarvisClientConfiguration(
                baseURL: URL(string: "https://api.example.invalid/api")!,
                retryPolicy: retryPolicy
            ),
            transport: transport,
            tokenStore: StaticTokenStore(),
            accessTokenProvider: StaticTokenProvider()
        )
    }
}

private actor VoiceRecordingSocket: WebSocketTransport {
    private var urls: [URL] = []

    func connect(url: URL, subprotocols: [String]) async throws { urls.append(url) }
    func send(text: String) async throws {}
    func receive() async -> AsyncThrowingStream<String, any Error> { AsyncThrowingStream { $0.finish() } }
    func close(code: UInt16) async {}

    func connectedURLs() -> [URL] { urls }
}

/// A relay as the reconnect contract describes it: a connection runs on the `callSettings` it was given, else on the
/// saved preferences, and reports them in `ready`.
private actor VoiceSettingsRelay: WebSocketTransport {
    private(set) var urls: [URL] = []
    private(set) var ran: [String] = []
    private(set) var firstReady = ""
    private var saved: String
    private let offersReconnect: Bool
    private var continuation: AsyncThrowingStream<String, any Error>.Continuation?
    private var readyHandled = 0

    init(saved: String, offersReconnect: Bool) {
        self.saved = saved
        self.offersReconnect = offersReconnect
    }

    func save(_ settings: String) { saved = settings }
    func drop() { continuation?.finish() }

    func connect(url: URL, subprotocols: [String]) async throws {
        urls.append(url)
        let query = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems
        ran.append(query?.first { $0.name == "callSettings" }?.value ?? saved)
    }

    func receive() async -> AsyncThrowingStream<String, any Error> {
        AsyncThrowingStream { continuation in
            self.continuation = continuation
            let ready = #"{"type":"jarvis.session.ready","sessionId":7,"callSettingsReconnect":\#(offersReconnect),"voiceSettings":\#(ran.last ?? saved)}"#
            if firstReady.isEmpty { firstReady = ready }
            continuation.yield(ready)
        }
    }

    func send(text: String) async throws {
        // The client answers each `ready` with its microphone state.
        if text.contains("jarvis.microphone.") { readyHandled += 1 }
        if text.contains("jarvis.session.end") { continuation?.yield(#"{"type":"jarvis.session.ended"}"#) }
    }

    func close(code: UInt16) async {}

    func waitForReadyHandled(connections: Int) async throws {
        let deadline = ContinuousClock.now.advanced(by: .seconds(5))
        while readyHandled < connections, ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(1))
        }
        XCTAssertEqual(readyHandled, connections)
    }
}

private actor VoiceEndSocket: WebSocketTransport {
    private let failSessionEnd: Bool
    private var continuation: AsyncThrowingStream<String, any Error>.Continuation?
    private var pending: [String] = []
    private var sent: [String] = []
    private var closes: [UInt16] = []
    private var connected = false

    init(failSessionEnd: Bool = false) {
        self.failSessionEnd = failSessionEnd
    }

    func connect(url: URL, subprotocols: [String]) async throws { connected = true }
    func wasConnected() -> Bool { connected }

    func send(text: String) async throws {
        if failSessionEnd && text == #"{"type":"jarvis.session.end"}"# {
            throw VoiceProtocolError.endFailed
        }
        sent.append(text)
    }

    func receive() async -> AsyncThrowingStream<String, any Error> {
        AsyncThrowingStream { continuation in
            self.continuation = continuation
            for text in self.pending { continuation.yield(text) }
            self.pending.removeAll()
        }
    }

    func close(code: UInt16) async {
        closes.append(code)
    }

    func emit(_ text: String) {
        if let continuation {
            continuation.yield(text)
        } else {
            pending.append(text)
        }
    }

    func sentTexts() -> [String] { sent }
    func waitForText(_ expected: String, timeout: Duration) async -> Bool {
        let deadline = ContinuousClock.now.advanced(by: timeout)
        while !sent.contains(expected), ContinuousClock.now < deadline {
            try? await Task.sleep(for: .milliseconds(1))
        }
        return sent.contains(expected)
    }
    func wasClosed() -> Bool { !closes.isEmpty }
    func closeCodes() -> [UInt16] { closes }
}

private actor VoiceConnectingSocket: WebSocketTransport {
    private var connection: CheckedContinuation<Void, Never>?
    private var connectWaiters: [CheckedContinuation<Void, Never>] = []
    private var closes: [UInt16] = []

    func connect(url: URL, subprotocols: [String]) async throws {
        await withCheckedContinuation {
            connection = $0
            let waiters = connectWaiters
            connectWaiters.removeAll()
            for waiter in waiters { waiter.resume() }
        }
    }

    func send(text: String) async throws {
        throw VoiceProtocolError.invalidState
    }

    func receive() async -> AsyncThrowingStream<String, any Error> {
        AsyncThrowingStream { $0.finish() }
    }

    func close(code: UInt16) async {
        closes.append(code)
    }

    func waitUntilConnecting() async {
        if connection != nil { return }
        await withCheckedContinuation { connectWaiters.append($0) }
    }

    func releaseConnection() {
        connection?.resume()
        connection = nil
    }

    func closeCodes() -> [UInt16] { closes }
}

private actor RecordingTransport: HTTPTransport {
    private var responses: [HTTPResponse]
    private var requests: [HTTPRequest] = []

    init(_ responses: [HTTPResponse]) {
        self.responses = responses
    }

    func send(_ request: HTTPRequest) async throws -> HTTPResponse {
        requests.append(request)
        return responses.isEmpty ? HTTPResponse(statusCode: 200) : responses.removeFirst()
    }

    func recordedRequests() -> [HTTPRequest] {
        requests
    }
}

private struct StaticTokenStore: TokenStore {
    func read() async throws -> String? { "session.fixture.token" }
    func write(_ token: String) async throws {}
    func delete() async throws {}
}

private struct StaticTokenProvider: AccessTokenProvider {
    func currentToken(for request: HTTPRequest) async throws -> String { "entra.fixture.token" }
    func requestSignIn() async {}
}
