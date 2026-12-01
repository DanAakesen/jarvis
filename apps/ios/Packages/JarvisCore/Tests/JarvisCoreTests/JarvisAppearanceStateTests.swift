import Foundation
import XCTest
@testable import JarvisCore

final class JarvisAppearanceStateTests: XCTestCase {
    func testRemoteReadAndLateWriteReceiptPreserveOnlyOutstandingLocalEdits() throws {
        var state = JarvisAppearanceState()
        state.receive(["theme": .string("light"), "frost": .integer(20)])
        state.edit(["theme": .string("dark"), "accent": .string("#ABCDEF")])
        let first = state.pending
        state.edit(["theme": .string("system")])
        state.receive(["theme": .string("dark"), "accent": .string("#ABCDEF"), "frost": .integer(70)],
                      acknowledging: first)
        XCTAssertEqual(state.pending, ["theme": .string("system")])
        XCTAssertEqual(state.rendered["theme"], .string("system"))
        XCTAssertEqual(state.rendered["frost"], .integer(70))
        let restored = try JSONDecoder().decode(JarvisAppearanceState.self, from: JSONEncoder().encode(state))
        XCTAssertEqual(restored, state)
    }

    func testUsesServerDefaultsAndKeepsMissingOverridesDistinctForMigration() throws {
        let data = Data(##"{"appearance":{"theme":"dark"},"effective":{"theme":"dark","background-motion":true,"accent":"#001122"},"options":{}}"##.utf8)
        var state = JarvisAppearanceState()
        state.receive(try JSONDecoder().decode(JarvisAppearanceConfiguration.self, from: data))
        XCTAssertNil(state.server?["background-motion"])
        XCTAssertEqual(state.rendered["background-motion"], .boolean(true))
        state.edit(["accent": .null])
        XCTAssertEqual(state.rendered["accent"], .string("#001122"))
        XCTAssertEqual(state.pending["accent"], .null)
    }

    func testNewFieldsValidateTheirWireTypes() throws {
        for (key, value): (String, JarvisSettingsValue) in [
            ("opening-screen", .boolean(false)), ("background-motion", .boolean(true)), ("app-icon", .string("red"))
        ] {
            XCTAssertNoThrow(try JarvisSettingsLogic.validateSettingsPatch(.init(area: "appearance", key: key, value: value)))
            XCTAssertThrowsError(try JarvisSettingsLogic.validateSettingsPatch(.init(area: "appearance", key: key, value: .integer(1))))
        }
    }
}
