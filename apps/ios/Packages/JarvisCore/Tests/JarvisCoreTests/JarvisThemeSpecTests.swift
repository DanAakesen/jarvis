import XCTest
@testable import JarvisCore

final class JarvisThemeSpecTests: XCTestCase {
    func testProfileKeepsTouchTargetsAndFallsBackOnNonFiniteMotionAndColours() {
        let spec = JarvisThemeSpec(
            spacing: .init(xSmall: 4, small: 8, medium: 12, large: 16, xLarge: 24, xxLarge: 32, xxxLarge: 48),
            radius: .init(control: 10, card: 16, surface: 24, pill: 999),
            size: .init(touchTarget: 30, icon: 20),
            typography: .init(caption: 13, small: 14, body: 16, subsection: 17, lead: 18, subheading: 22, title: 32),
            motion: .init(short: 0.2, standard: 0.3, long: 0.5),
            material: .init(darkFillOpacity: 0.36, lightFillOpacity: 0.44,
                            darkSolidFallback: .init(red: 0, green: 0, blue: 0),
                            lightSolidFallback: .init(red: 1, green: 1, blue: 1)),
            colors: .init(
                pageDark: .init(red: 0, green: 0, blue: 0), pageLight: .init(red: 1, green: 1, blue: 1),
                primaryAccentDark: .init(red: 1, green: 0.7, blue: 0.3),
                secondaryAccentDark: .init(red: 0.3, green: 0.8, blue: 1),
                textDark: .init(red: 1, green: 1, blue: 1), textLight: .init(red: 0, green: 0, blue: 0)
            )
        )
        let compact = JarvisResolvedTheme(spec: spec, profile: .init(density: .compact, radius: -12, motionScale: 3))
        XCTAssertEqual(compact.size.touchTarget, 44)

        let nonFinite = JarvisResolvedTheme(spec: spec, profile: .init(radius: 80, motionScale: .nan))
        XCTAssertEqual(nonFinite.motion.standard, 0.3)
        XCTAssertEqual(JarvisThemeSpec.RGB(red: .infinity, green: -0.5, blue: 2), .init(red: 0, green: 0, blue: 1))
    }

    func testSharedProfileCodableRoundTripAndDecodeClamps() throws {
        let profile = JarvisThemeProfile(density: .spacious, radius: 12, motionScale: 0.5)
        let data = try JSONEncoder().encode(profile)
        XCTAssertEqual(try JSONDecoder().decode(JarvisThemeProfile.self, from: data), profile)

        let outOfRange = Data("{\"density\":\"compact\",\"radius\":90,\"motionScale\":4}".utf8)
        let decoded = try JSONDecoder().decode(JarvisThemeProfile.self, from: outOfRange)
        XCTAssertEqual(decoded.radius, 48)
        XCTAssertEqual(decoded.motionScale, 2)
    }

    func testCornersSettingScalesEveryRadiusLinearlyAndKeepsThePill() {
        for (setting, factor) in [(0.0, 0.0), (24, 1), (48, 2)] {
            let radius = JarvisResolvedTheme(spec: .baseline, profile: .init(radius: setting)).radius
            XCTAssertEqual([radius.tiny, radius.control, radius.card, radius.surface], [3, 6, 10, 12].map { $0 * factor })
            XCTAssertEqual(radius.pill, 999)
        }
        XCTAssertEqual(JarvisResolvedTheme(spec: .baseline, profile: .init(radius: 36)).radius.surface, 18)
        XCTAssertEqual(JarvisThemeProfile(radius: 80).radius, 48)
    }

    func testStoredAccentsSelectTheThemeAndDropTheOldCyanSecondary() {
        let legacy = JarvisThemeSelection(storedPrimary: "#FFB45C", storedSecondary: "#52DCFA")
        XCTAssertEqual(legacy.id, .orange)
        XCTAssertEqual(legacy.colors(.dark).accent2.hex, "#5F9FF9")
        XCTAssertEqual(JarvisThemeSelection(storedPrimary: "#ff0000", storedSecondary: nil).id, .red)
        XCTAssertEqual(JarvisThemeSelection(storedPrimary: "#069B7D", storedSecondary: nil).colors(.light).accent.hex, "#069B7D")
        XCTAssertEqual(JarvisThemeSelection(storedPrimary: "not a colour", storedSecondary: nil), .standard)
        let custom = JarvisThemeSelection(storedPrimary: "#E0B341", storedSecondary: "#4C8DF6")
        XCTAssertEqual(custom.id, .custom)
        XCTAssertEqual(custom.secondaryHex, "#4C8DF6")
    }

    func testCustomThemeKeepsTheHueAndReachesReadableContrast() {
        for mode in JarvisThemeMode.allCases {
            let base = JarvisDesignTokens.colors(theme: .orange, mode: mode)
            let ground = mode == .dark ? base.surfaceRaised : base.surfaceSunken
            // A near-white and a near-black pick: both too weak to read as they are.
            for picked in ["#FFF4D6", "#1A1408"] {
                let colors = JarvisThemeSelection(customPrimary: picked, secondary: "#4C8DF6").colors(mode)
                XCTAssertGreaterThanOrEqual(JarvisThemeDerivation.contrast(colors.accent, ground), 3, "\(picked) \(mode)")
                XCTAssertGreaterThanOrEqual(JarvisThemeDerivation.contrast(colors.accentInk, ground), 4.5, "\(picked) \(mode)")
                XCTAssertEqual(OKLCH(colors.accent).h, OKLCH(JarvisRGBA(hex: picked)!).h, accuracy: 0.05, "\(picked) \(mode)")
                XCTAssertEqual(colors.page, base.page)
                XCTAssertEqual(colors.positive, base.positive)
            }
        }
    }

    func testBuiltInThemesHaveNoPurpleOrCyan() {
        for theme in JarvisThemeID.allCases where theme != .custom {
            for mode in JarvisThemeMode.allCases {
                let colors = JarvisDesignTokens.colors(theme: theme, mode: mode)
                for color in [colors.accent, colors.accent2, colors.data1, colors.data2, colors.data3, colors.data5] {
                    let degrees = hue(color)
                    XCTAssertFalse((175...200).contains(degrees), "cyan \(color.hex) in \(theme) \(mode)")
                    XCTAssertFalse((255...335).contains(degrees), "purple \(color.hex) in \(theme) \(mode)")
                }
            }
        }
    }

    /// Every view that reads the design holds these by value (TestFlight 309 to 315: stack overflow).
    func testBothColourSetsStayBehindOneReference() {
        let selection = JarvisThemeSelection(id: .orange)
        let modes = JarvisColorModes(selection)
        XCTAssertEqual(MemoryLayout<JarvisColorModes>.size, MemoryLayout<AnyObject>.size)
        XCTAssertEqual(modes.dark, selection.colors(.dark))
        XCTAssertEqual(modes.light, selection.colors(.light))
    }

    private func hue(_ color: JarvisRGBA) -> Double {
        let high = max(color.red, color.green, color.blue), low = min(color.red, color.green, color.blue)
        guard high > low else { return 0 }
        let delta = high - low
        let sector: Double
        if high == color.red {
            sector = (color.green - color.blue) / delta
        } else if high == color.green {
            sector = (color.blue - color.red) / delta + 2
        } else {
            sector = (color.red - color.green) / delta + 4
        }
        let degrees = sector * 60
        return degrees < 0 ? degrees + 360 : degrees
    }
}
