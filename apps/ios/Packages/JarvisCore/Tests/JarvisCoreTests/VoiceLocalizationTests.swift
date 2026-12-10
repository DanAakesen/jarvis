import XCTest
@testable import JarvisCore

final class VoiceLocalizationTests: XCTestCase {
    func testEveryVoiceKeyHasAString() {
        for key in JarvisVoiceLocalizationKey.allCases {
            let text = JarvisVoiceLocalization.string(key, language: .en)
            XCTAssertFalse(text.isEmpty, "\(key)")
            XCTAssertNotEqual(text, "voice.\(key.rawValue)", "missing string for \(key)")
        }
    }
}
