import XCTest
@testable import JarvisCore

final class VoiceModelChoiceTests: XCTestCase {
    private func store() -> UserDefaults {
        let suite = "voice-model-\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defaults.removePersistentDomain(forName: suite)
        return defaults
    }

    func testRealtimeIsTheDefaultAndALaterBuildsValueIsNeverLive() {
        let defaults = store()
        XCTAssertEqual(VoiceModelPreference.load(from: defaults), .realtime)
        defaults.set("live-2", forKey: VoiceModelPreference.key)
        XCTAssertEqual(VoiceModelPreference.load(from: defaults), .realtime)
    }

    func testTheChoiceIsKeptOnTheDeviceAndSwitchesBack() {
        let defaults = store()
        VoiceModelPreference.save(.live, to: defaults)
        XCTAssertEqual(VoiceModelPreference.load(from: defaults), .live)
        VoiceModelPreference.save(.realtime, to: defaults)
        XCTAssertEqual(VoiceModelPreference.load(from: defaults), .realtime)
    }

    private func settings(model: String?, liveAvailable: Bool = true) throws -> JarvisVoiceSettings {
        try JSONDecoder().decode(
            JarvisVoiceSettings.self,
            from: VoiceSettingsWire.settings(revision: VoiceSettingsWire.r1, model: model, liveAvailable: liveAvailable)
        )
    }

    @MainActor
    func testTheServersChoiceDecidesEachCallAndAChangeAppliesOnTheNextOne() async throws {
        let resolver = VoiceStartResolver()
        var held = try settings(model: "realtime")
        var reads = 0
        func tap() async -> VoiceStartRoute? {
            await resolver.resolve(read: { reads += 1; return held }, legacyChoice: { .live })
        }
        let first = await tap()
        XCTAssertEqual(first, .realtime, "Realtime 2.1 is the default and starts at /voice")
        held = try settings(model: "live")
        let second = await tap()
        XCTAssertEqual(second, .live, "the change applies to the next call, which reads the setting again")
        held = try settings(model: "realtime")
        let third = await tap()
        XCTAssertEqual(third, .realtime, "switching back applies the same way")
        XCTAssertEqual(reads, 3)
    }

    @MainActor
    func testNothingStartsOrFallsBackWhenLiveIsUnavailableOrTheSettingCannotBeRead() async throws {
        let resolver = VoiceStartResolver()
        let stored = try settings(model: "live", liveAvailable: false)
        XCTAssertEqual(stored.voiceModel, .live, "a stored Live stays Live while it is unavailable")
        let refused = await resolver.resolve(read: { stored }, legacyChoice: { .realtime })
        XCTAssertEqual(refused, .refused(.liveUnavailable))
        struct Offline: Error {}
        let unreadable = await resolver.resolve(read: { throw Offline() }, legacyChoice: { .live })
        XCTAssertEqual(unreadable, .refused(.settingsUnreadable), "a failed read starts no provider, not even the local choice")
        XCTAssertFalse(resolver.isResolving)
    }

    @MainActor
    func testAnOldServerLeavesTheChoiceToThisDevice() throws {
        let legacy = try settings(model: nil)
        XCTAssertEqual(VoiceStartRouting.route(for: legacy, legacyChoice: { .live }), .live)
        XCTAssertEqual(VoiceStartRouting.route(for: legacy, legacyChoice: { .realtime }), .realtime)
        let defaults = store()
        VoiceModelPreference.save(.live, to: defaults)
        XCTAssertEqual(VoiceStartRouting.route(for: legacy, legacyChoice: { VoiceModelPreference.load(from: defaults) }), .live, "a saved Live is tried, never swapped for Realtime")
        XCTAssertEqual(VoiceModelPreference.load(from: defaults), .live, "starting a call never rewrites the saved choice")
        let current = try settings(model: "realtime")
        XCTAssertEqual(VoiceStartRouting.route(for: current, legacyChoice: { .live }), .realtime, "a server that knows the model is the only authority")
    }

    @MainActor
    func testOneTapStartsOneCallAndALateOrCancelledAnswerStartsNone() async throws {
        let live = try settings(model: "live")
        let resolver = VoiceStartResolver()
        let gate = ReadGate()
        let tap = Task { @MainActor in await resolver.resolve(read: { try await gate.read() }) }
        while gate.reads == 0 { await Task.yield() }
        let second = await resolver.resolve(read: { try await gate.read() })
        XCTAssertNil(second, "a second tap while the first waits opens nothing")
        XCTAssertEqual(gate.reads, 1)
        gate.answer(live)
        let started = await tap.value
        XCTAssertEqual(started, .live)

        let late = ReadGate()
        let cancelledTap = Task { @MainActor in await resolver.resolve(read: { try await late.read() }) }
        while late.reads == 0 { await Task.yield() }
        XCTAssertTrue(resolver.cancel(), "End while the setting is being read cancels that start")
        let next = ReadGate()
        let nextTap = Task { @MainActor in await resolver.resolve(read: { try await next.read() }) }
        while next.reads == 0 { await Task.yield() }
        late.answer(live)
        let dropped = await cancelledTap.value
        XCTAssertNil(dropped, "an answer that arrives after End starts nothing")
        XCTAssertTrue(resolver.isResolving, "and does not release the start that came after it")
        next.answer(try settings(model: "realtime"))
        let afterwards = await nextTap.value
        XCTAssertEqual(afterwards, .realtime)
        XCTAssertFalse(resolver.isResolving)
    }
}

@MainActor
private final class ReadGate {
    private var waiting: CheckedContinuation<JarvisVoiceSettings, Error>?
    private(set) var reads = 0

    func read() async throws -> JarvisVoiceSettings {
        reads += 1
        return try await withCheckedThrowingContinuation { waiting = $0 }
    }

    func answer(_ settings: JarvisVoiceSettings) {
        waiting?.resume(returning: settings)
        waiting = nil
    }
}

/// Voice settings as the backend sends them (contract v3, `scope=iphone`): the same keys and `options` block, a
/// 64-hex revision, and the exact 409 and 422 bodies. The tests that decode these use the real wire shape, not a
/// shortened one that the server would never send.
enum VoiceSettingsWire {
    /// One revision is a single hash over every device's settings, so these are plain 64-character hex strings.
    static func revision(_ digit: Character) -> String { String(repeating: digit, count: 64) }
    static let r1 = revision("1")
    static let r2 = revision("2")
    static let r3 = revision("3")
    static let r4 = revision("4")
    static let liveRefusal = "Live 1.2 is not available on this backend. Your voice settings were not changed."

    /// `model` nil is an older server's answer (v1): no `voiceModel` and no `options.voiceModels`.
    static func settings(
        revision: String, greeting: Bool = true, model: String? = "realtime", liveAvailable: Bool = true,
        voice: String = "cedar", speed: Double = 1.0, scope: String = "iphone"
    ) -> Data {
        let offers = model == nil
            ? "" : #","voiceModels":[{"id":"realtime","available":true},{"id":"live","available":\#(liveAvailable)}]"#
        let chosen = model.map { #","voiceModel":"\#($0)""# } ?? ""
        return Data("""
        {"revision":"\(revision)","scope":"\(scope)","voice":"\(voice)","turnDetectionEagerness":"auto",
         "startupGreetingEnabled":\(greeting),"noiseReduction":"near_field","interruptResponse":true,"speed":\(speed),
         "options":{"voices":["cedar","marin","alloy","ash","ballad","coral","echo","sage","shimmer","verse"],
          "turnDetectionEagerness":["auto","low","medium","high"],"noiseReduction":["near_field","far_field","off"],
          "speed":{"min":0.25,"max":1.5,"step":0.05},"interruptResponse":true\(offers)},
         "appliesTo":"next_session"\(chosen)}
        """.utf8)
    }

    /// The 409 for a stale revision. `current` is the answer for the same scope, read again from the store.
    static func conflict(current: Data) -> Data {
        var body = Data(#"{"error":"voice_settings_changed","message":"Voice settings changed since you loaded them. Refresh and try again.","current":"#.utf8)
        body.append(current)
        body.append(Data("}".utf8))
        return body
    }

    /// The 422 for `voiceModel: "live"` while Live cannot start. Nothing was saved; `current` is unchanged.
    static func refusal(current: Data) -> Data {
        var body = Data(#"{"error":"voice_model_unavailable","model":"live","message":"\#(liveRefusal)","current":"#.utf8)
        body.append(current)
        body.append(Data("}".utf8))
        return body
    }
}
