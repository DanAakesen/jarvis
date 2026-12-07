import XCTest
#if canImport(SwiftUI)
import SwiftUI
#endif
@testable import JarvisCore

final class JarvisThemeSpecTests: XCTestCase {
    func testBaselinePreservesCurrentSharedGeometryAndTypeRamp() {
        let theme = JarvisResolvedTheme()
        XCTAssertEqual(theme.spacing, .init(xSmall: 4, small: 8, medium: 12, large: 16, xLarge: 24, xxLarge: 32, xxxLarge: 48))
        XCTAssertEqual(theme.spacing.listRowVertical, 10)
        XCTAssertEqual(theme.spacing.watchCardInset, 9)
        XCTAssertEqual(theme.radius, .init(control: 10, card: 16, surface: 24, pill: 999))
        XCTAssertEqual(theme.size, .init(touchTarget: 44, icon: 20))
        XCTAssertEqual(theme.size.statMinimumWidth, 72)
        XCTAssertEqual(theme.size.skeletonLineHeight, 18)
        XCTAssertEqual(theme.size.skeletonHeroHeight, 156)
        XCTAssertEqual(theme.size.compactChartHeight, 96)
        XCTAssertEqual(theme.typography, .init(caption: 13, small: 14, body: 16, subsection: 17, lead: 18, subheading: 22, title: 32))
        XCTAssertEqual(theme.motion, .init(short: 0.18, standard: 0.3, long: 0.55, scale: 1))
        XCTAssertEqual(theme.densityScale, 1)
        XCTAssertEqual(theme.radiusScale, 1)
        XCTAssertEqual(theme.material.darkFillOpacity, 0.36)
        XCTAssertEqual(theme.material.darkSolidFallback, .init(red: 22.0 / 255, green: 28.0 / 255, blue: 36.0 / 255))
        XCTAssertEqual(theme.colors.pageDark, .init(red: 7.0 / 255, green: 9.0 / 255, blue: 15.0 / 255))
        XCTAssertEqual(theme.colors.primaryAccentDark, .init(red: 1, green: 180.0 / 255, blue: 92.0 / 255))
    }

    func testProfileScalesDensityMotionAndClampsRadiusAndTouchTargets() {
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
        XCTAssertEqual(compact.spacing.medium, 9.6, accuracy: 0.0001)
        XCTAssertEqual(compact.spacing.watchCardInset, 7.2, accuracy: 0.0001)
        XCTAssertEqual(compact.radius.surface, 0)
        XCTAssertEqual(compact.size.touchTarget, 44)
        XCTAssertEqual(compact.motion.long, 1)
        XCTAssertEqual(compact.densityScale, 0.8)
        XCTAssertEqual(compact.radiusScale, 0)

        let largeRadius = JarvisResolvedTheme(spec: spec, profile: .init(radius: 80, motionScale: .nan))
        XCTAssertEqual(largeRadius.radius.surface, 24)
        XCTAssertEqual(largeRadius.radiusScale, 1)
        XCTAssertEqual(largeRadius.radius.card, 16)
        XCTAssertEqual(JarvisResolvedTheme(profile: .init(radius: 12)).radius.card, 8)
        XCTAssertEqual(largeRadius.motion.standard, 0.3)
        XCTAssertEqual(JarvisThemeSpec.RGB(red: .infinity, green: -0.5, blue: 2), .init(red: 0, green: 0, blue: 1))
    }

    func testSharedProfileCodableRoundTripAndDecodeClamps() throws {
        let profile = JarvisThemeProfile(density: .spacious, radius: 12, motionScale: 0.5)
        let data = try JSONEncoder().encode(profile)
        XCTAssertEqual(try JSONDecoder().decode(JarvisThemeProfile.self, from: data), profile)

        let outOfRange = Data("{\"density\":\"compact\",\"radius\":90,\"motionScale\":4}".utf8)
        let decoded = try JSONDecoder().decode(JarvisThemeProfile.self, from: outOfRange)
        XCTAssertEqual(decoded.radius, 24)
        XCTAssertEqual(decoded.motionScale, 2)
    }

    #if canImport(SwiftUI)
    @MainActor
    func testEnvironmentUpdatesAndRestoresTheResolvedProfile() {
        var environment = EnvironmentValues()
        let defaultProfile = JarvisThemeProfile()
        let compact = JarvisThemeProfile(density: .compact, radius: 0, motionScale: 0)
        XCTAssertEqual(environment.jarvisThemeProfile, defaultProfile)
        XCTAssertEqual(environment.jarvisTheme.radius.surface, 24)

        environment.jarvisThemeProfile = compact
        XCTAssertEqual(environment.jarvisThemeProfile, compact)
        XCTAssertEqual(environment.jarvisTheme.spacing.large, 12.8, accuracy: 0.0001)
        XCTAssertEqual(environment.jarvisTheme.radius.surface, 0)
        XCTAssertEqual(environment.jarvisTheme.motion.scale, 0)
        XCTAssertEqual(environment.jarvisTheme.size.touchTarget, 44)

        environment.jarvisThemeProfile = defaultProfile
        XCTAssertEqual(environment.jarvisTheme.spacing.large, 16)
        XCTAssertEqual(environment.jarvisTheme.radius.surface, 24)
        XCTAssertEqual(environment.jarvisTheme.motion.scale, 1)
    }
    #endif
}
