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
        XCTAssertEqual(decoded.radius, 24)
        XCTAssertEqual(decoded.motionScale, 2)
    }
}
