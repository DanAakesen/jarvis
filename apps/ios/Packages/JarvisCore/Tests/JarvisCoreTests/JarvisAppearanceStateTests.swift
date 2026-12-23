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

    private func theme(_ id: String, _ name: String = "Mine", accent: String, secondary: String = "#00AA55",
                       extra: [String: JarvisSettingsValue] = [:]) -> JarvisSettingsValue {
        var values: [String: JarvisSettingsValue] = ["accent": .string(accent), "accent-secondary": .string(secondary)]
        values.merge(extra) { _, new in new }
        return .object(["id": .string(id), "name": .string(name), "values": .object(values)])
    }

    func testThemeIsAppliedByIdNotGuessedFromItsColour() throws {
        // A saved theme whose primary is Orange's own colour stays the owner's theme with its own second colour.
        let custom = JarvisThemeLibrary.selection(themeID: "theme-1", primary: "#FFB45C", secondary: "#00AA55")
        XCTAssertEqual(custom.id, .custom)
        XCTAssertEqual(custom.secondaryHex, "#00AA55")
        XCTAssertEqual(JarvisThemeLibrary.selection(themeID: "teal", primary: "#14CBA5", secondary: "#F0B24F").id, .teal)
        // Without a theme id (older data) the colours still decide.
        XCTAssertEqual(JarvisThemeLibrary.selection(themeID: nil, primary: "#F66E5D", secondary: nil).id, .red)

        let themes = JarvisThemeLibrary.themes(.array([theme("theme-1", accent: "#334455", extra: ["gradient": .integer(30)])]))
        let fields = try XCTUnwrap(JarvisThemeLibrary.selectionFields("theme-1", themes: themes))
        XCTAssertEqual(fields["theme-id"], .string("theme-1"))
        XCTAssertEqual(fields["accent"], .string("#334455"))
        XCTAssertEqual(fields["accent-secondary"], .string("#00AA55"))
        XCTAssertEqual(fields["gradient"], .integer(30))
        let blue = try XCTUnwrap(JarvisThemeLibrary.selectionFields("blue", themes: []))
        XCTAssertEqual(blue, ["theme-id": .string("blue"), "accent": .string("#629DFD"),
                              "accent-secondary": .string("#FFB45C")])
        XCTAssertNil(JarvisThemeLibrary.selectionFields("missing", themes: themes))
    }

    func testEditedBuiltInOverridesItsColoursAndResetsToTheOriginal() throws {
        let themes = JarvisThemeLibrary.themes(.array([theme("red", "My red", accent: "#AA2222", secondary: "#5F9FF9")]))
        XCTAssertEqual(themes.first?.builtIn, .red)
        XCTAssertTrue(JarvisThemeLibrary.customThemes(themes).isEmpty)
        let fields = try XCTUnwrap(JarvisThemeLibrary.selectionFields("red", themes: themes))
        XCTAssertEqual(fields["accent"], .string("#AA2222"))
        XCTAssertEqual(fields["theme-id"], .string("red"))
        XCTAssertEqual(JarvisThemeLibrary.selection(themeID: "red", primary: "#AA2222", secondary: "#5F9FF9").id, .custom)
        XCTAssertEqual(JarvisThemeLibrary.selectedID(themeID: "red", primary: "#AA2222", secondary: nil, themes: themes), "red")
        let original = JarvisThemeLibrary.removing("RED", from: themes)
        XCTAssertEqual(JarvisThemeLibrary.selectionFields("red", themes: original)?["accent"], .string("#F66E5D"))
    }

    func testSavedThemeIconIsKeptButNeverApplied() throws {
        // One app icon: a theme saved by an older build keeps its `app-icon` in the list, and selecting it writes none.
        let themes = JarvisThemeLibrary.themes(.array([theme("theme-1", accent: "#334455", extra: ["app-icon": .string("violet")])]))
        XCTAssertEqual(themes.first?.values["app-icon"], .string("violet"))
        let fields = try XCTUnwrap(JarvisThemeLibrary.selectionFields("theme-1", themes: themes))
        XCTAssertNil(fields["app-icon"])
        XCTAssertEqual(fields["accent"], .string("#334455"))
        for (key, value): (String, JarvisSettingsValue) in [
            ("app-icon", .string("blue")), ("density", .string("spacious")), ("glow", .number(0.4)),
            ("background", .string("daylight-studio")), ("theme-id", .string("orange")), ("theme-id", .null),
        ] {
            XCTAssertNoThrow(try JarvisSettingsLogic.validateSettingsPatch(.init(area: "appearance", key: key, value: value)))
        }
    }

    func testSavedThemeListKeepsTheContractLimits() throws {
        let many = (1...30).map { theme("theme-\($0)", accent: "#334455") }
        let read = JarvisThemeLibrary.themes(.array(many + [theme("THEME-1", accent: "#000000"), .string("broken")]))
        XCTAssertEqual(read.count, JarvisSavedTheme.maximumCount)
        XCTAssertNil(JarvisThemeLibrary.saving(JarvisSavedTheme(id: "extra", name: "Extra", values: [:]), in: read))
        XCTAssertEqual(JarvisThemeLibrary.saving(JarvisSavedTheme(id: "Theme-2", name: "Renamed", values: [:]), in: read)?.count, 24)
        let fresh = JarvisThemeLibrary.newID(existing: read)
        XCTAssertTrue(fresh.hasPrefix("theme-") && fresh.count == 14 && JarvisSavedTheme.isValidID(fresh))
        XCTAssertEqual(JarvisSavedTheme.cleanName("\tNight\nshift " + String(repeating: "é", count: 50)).unicodeScalars.count, 40)
        XCTAssertEqual(JarvisSavedTheme(id: "a", name: String(repeating: "n", count: 60), values: ["surface-card": .string("#FFFFFF")]).values, [:])

        let valid = JarvisThemeLibrary.encode(Array(read.prefix(3)))
        XCTAssertNoThrow(try JarvisSettingsLogic.validateSettingsPatch(.init(area: "appearance", key: "themes", value: valid)))
        for invalid in [JarvisSettingsValue.array(many), .array([theme("a", accent: "#111111"), theme("A", accent: "#222222")]),
                        .array([theme("a", accent: "#111111", extra: ["surface-card": .string("#FFFFFF")])])] {
            XCTAssertThrowsError(try JarvisSettingsLogic.validateSettingsPatch(.init(area: "appearance", key: "themes", value: invalid)))
        }
    }

    func testThemeEditsApplyToTheLatestServerListAndKeepADesktopTheme() throws {
        var state = JarvisAppearanceState()
        state.receive(["themes": .array([theme("theme-a", accent: "#334455")])])
        state.editThemes([.upsert(JarvisSavedTheme(id: "theme-b", name: "Phone", values: ["accent": .string("#445566")])),
                          .remove("theme-a")])
        // The desktop saved theme-x before the phone's save went out.
        state.receive(["themes": .array([theme("theme-a", accent: "#334455"), theme("theme-x", accent: "#556677")])])
        let ids = JarvisThemeLibrary.themes(state.submission["themes"]).map(\.id)
        XCTAssertEqual(ids, ["theme-x", "theme-b"])
        let restored = try JSONDecoder().decode(JarvisAppearanceState.self, from: JSONEncoder().encode(state))
        XCTAssertEqual(restored.themeOperations, state.themeOperations)
        state.receive(["themes": .array([theme("theme-x", accent: "#556677"), theme("theme-b", accent: "#445566")])],
                      themeOperations: 2)
        XCTAssertFalse(state.hasUnsavedEdits)
    }

    func testRefusedSaveIsDroppedAndLaterChangesStillSave() throws {
        var state = JarvisAppearanceState()
        state.receive(["theme-id": .string("orange")])
        state.edit(["theme-id": .string("theme-gone"), "accent": .string("#334455")])
        state.editThemes([.remove("theme-gone")])
        let refused = state.submission
        state.edit(["frost": .integer(20)])
        state.discard(refused, themeOperations: 1)
        XCTAssertEqual(state.pending, ["frost": .integer(20)])
        XCTAssertTrue(state.themeOperations.isEmpty)
        XCTAssertEqual(state.rendered["theme-id"], .string("orange"))
        let next = state.submission
        state.receive(["theme-id": .string("orange"), "frost": .integer(20)], acknowledging: next)
        XCTAssertFalse(state.hasUnsavedEdits)
        XCTAssertTrue(JarvisSettingsClientError.httpStatus(422).isRefusal)
        XCTAssertFalse(JarvisSettingsClientError.httpStatus(503).isRefusal)
        XCTAssertFalse(JarvisSettingsClientError.offline.isRefusal)
    }

    /// #2688: Factory colours are ordinary shared Appearance fields, so offline edits, edits from another device and a
    /// reset merge field by field and never touch the accent.
    func testFactoryColoursSyncPerFieldAndResetOnlyThemselves() throws {
        func colours(_ state: JarvisAppearanceState) -> JarvisFactoryColors { JarvisFactoryColors(values: state.rendered) }
        var state = JarvisAppearanceState()
        state.receive(["accent": .string("#334455")])
        XCTAssertEqual(colours(state), .standard)

        state.edit(["factory-decision": .string("#aa0000")])
        state.receive(["accent": .string("#445566"), "factory-test": .string("#00AA00")])
        XCTAssertEqual(state.submission, ["factory-decision": .string("#aa0000")])
        XCTAssertEqual(colours(state).hex(.decision), "#AA0000")
        XCTAssertEqual(colours(state).hex(.test), "#00AA00")
        XCTAssertEqual(colours(state).hex(.working), JarvisFactoryColorRole.working.defaultHex)
        XCTAssertEqual(state.rendered["accent"], .string("#445566"))

        state.edit(JarvisFactoryColors.resetFields)
        XCTAssertEqual(colours(state), .standard)
        XCTAssertEqual(Set(state.submission.keys),
                       Set(["factory-decision", "factory-test", "factory-working", "factory-queued", "factory-done"]))
        XCTAssertNoThrow(try JarvisSettingsLogic.validateSettingsPatch(.init(areas: ["appearance": state.submission])))
        XCTAssertThrowsError(try JarvisSettingsLogic.validateSettingsPatch(
            .init(area: "appearance", key: "factory-done", value: .string("green"))
        ))
        state.receive(["accent": .string("#445566")], acknowledging: state.submission)
        XCTAssertFalse(state.hasUnsavedEdits)

        // Changed, then reset, on the other device.
        state.receive(["accent": .string("#445566"), "factory-queued": .string("#123456")])
        XCTAssertEqual(colours(state).hex(.queued), "#123456")
        state.receive(["accent": .string("#445566")])
        XCTAssertEqual(colours(state), .standard)
    }

    /// #2455: Glass and Glow tune what floats over the page (the bottom backdrop, the bars, the More wheel and its
    /// light), but never below a legibility floor, whatever the saved value.
    func testGlassAndGlowTuneFloatingLayersOnlyAboveTheirFloors() {
        XCTAssertEqual(JarvisMaterialSettings.floatingOpacity(0.88, glass: 0.48, floor: 0.8), 0.88, accuracy: 0.0001)
        XCTAssertEqual(JarvisMaterialSettings.floatingOpacity(0.88, glass: 1, floor: 0.8), 0.8, accuracy: 0.0001)
        XCTAssertEqual(JarvisMaterialSettings.floatingOpacity(0.88, glass: 0, floor: 0.8), 1, accuracy: 0.0001)
        XCTAssertEqual(JarvisMaterialSettings.floatingOpacity(0.88, glass: .nan, floor: 0.8), 0.88, accuracy: 0.0001)
        XCTAssertEqual(JarvisMaterialSettings.glowLevel(0, floor: 0.6), 0.6, accuracy: 0.0001)
        XCTAssertEqual(JarvisMaterialSettings.glowLevel(-2, floor: 0.6), 0.6, accuracy: 0.0001)
        XCTAssertEqual(JarvisMaterialSettings.glowLevel(1, floor: 0.6), 1, accuracy: 0.0001)
    }

    /// Only the Calendar grid's roles go under the 12 pt floor, and they keep their order (#2455).
    func testOnlyTheCalendarGridIsUnderTheReadableFloor() {
        let watch: Set<JarvisDesignTokens.TypeRole> = [.watchNum, .watchTitle, .watchBody, .watchCaption, .watchSmall]
        for role in JarvisDesignTokens.TypeRole.allCases where !watch.contains(role) {
            let size = JarvisDesignTokens.typeStyle(role).size
            if JarvisDesignTokens.denseGridRoles.contains(role) {
                XCTAssertLessThan(size, JarvisDesignTokens.minimumReadableSize, "\(role)")
            } else {
                XCTAssertGreaterThanOrEqual(size, JarvisDesignTokens.minimumReadableSize, "\(role)")
            }
        }
        XCTAssertGreaterThan(JarvisDesignTokens.typeStyle(.event).size, JarvisDesignTokens.typeStyle(.gridLabel).size)
    }
}
