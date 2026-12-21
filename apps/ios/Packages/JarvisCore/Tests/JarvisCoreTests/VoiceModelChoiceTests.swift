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
        let v3 = model.map {
            #","voiceModel":"\#($0)","options":{"voiceModels":[{"id":"realtime","available":true},{"id":"live","available":\#(liveAvailable)}]}"#
        } ?? ""
        let json = """
        {"revision":"r1","voice":"cedar","turnDetectionEagerness":"auto","startupGreetingEnabled":true,
         "noiseReduction":"near_field","interruptResponse":true,"speed":1.0\(v3)}
        """
        return try JSONDecoder().decode(JarvisVoiceSettings.self, from: Data(json.utf8))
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
