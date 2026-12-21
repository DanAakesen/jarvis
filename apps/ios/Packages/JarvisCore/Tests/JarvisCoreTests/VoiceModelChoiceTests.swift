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

    func testLiveIsOnlyReportedMissingWhenTheServerNamedTheVoicesWithoutIt() throws {
        func options(_ json: String) throws -> VoiceModelOptions {
            let value = try JSONDecoder().decode(JarvisSettingsValue.self, from: Data(json.utf8))
            return VoiceModelOptions(options: value)
        }
        XCTAssertTrue(VoiceModelOptions(options: nil).offersLive)
        XCTAssertTrue(try options(#"{"timezones":["UTC"]}"#).offersLive)
        XCTAssertTrue(try options(#"{"voiceModels":[]}"#).offersLive)
        XCTAssertTrue(try options(#"{"voiceModels":["realtime","live"]}"#).offersLive)
        XCTAssertTrue(try options(#"{"voiceModels":[{"id":"live","available":true}]}"#).offersLive)
        XCTAssertFalse(try options(#"{"voiceModels":["realtime"]}"#).offersLive)
        XCTAssertFalse(try options(#"{"voiceModels":[{"id":"realtime"},{"id":"live","available":false}]}"#).offersLive)
        XCTAssertFalse(try options(#"{"voiceModels":{"realtime":true,"live":false}}"#).offersLive)
    }
}
