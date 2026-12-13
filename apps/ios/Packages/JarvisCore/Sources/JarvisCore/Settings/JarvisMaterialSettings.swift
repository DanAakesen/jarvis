import Foundation
import Observation

public enum JarvisMaterialControl: String, CaseIterable, Sendable {
    case gradient, frost, glass

    public var defaultPercent: Int {
        switch self {
        // The approved design's appearance defaults (gradient 85 %, frost 60 %, glass 48 %). The server's
        // `appearanceDefaults` still win when it sends them.
        case .gradient: 85
        case .frost: 60
        case .glass: 48
        }
    }
}

public enum JarvisCardGlow: String, CaseIterable, Sendable {
    case primary, secondary, custom
}

/// Appearance > Background, as on the desktop: `living-aurora` is the moving backdrop (on iPhone the drifting dot
/// grid), `daylight-studio` the even, neutral page.
public enum JarvisBackgroundStyle: String, CaseIterable, Sendable {
    case livingAurora = "living-aurora"
    case daylightStudio = "daylight-studio"
}

/// One set of normalized intensities for every app-owned glass surface.
public struct JarvisMaterialSettings: Equatable, Sendable {
    public let percentages: [String: Int]

    public let glow: JarvisCardGlow
    public let customHex: String
    /// Appearance > Glow, 0 to 1: scales the corner glow on cards. 1 is as designed.
    public let glowStrength: Double
    public let background: JarvisBackgroundStyle

    public init(_ saved: [String: Int] = [:], glow: JarvisCardGlow = .primary,
                customHex: String = JarvisPalette.defaultPrimaryHex, glowStrength: Double = 1,
                background: JarvisBackgroundStyle = .livingAurora) {
        self.glow = glow
        self.glowStrength = min(1, max(0, glowStrength.isFinite ? glowStrength : 1))
        self.background = background
        self.customHex = JarvisPaletteSelection(primaryHex: customHex, secondaryHex: JarvisPalette.defaultSecondaryHex)?.primaryHex
            ?? JarvisPalette.defaultPrimaryHex
        percentages = Dictionary(uniqueKeysWithValues: JarvisMaterialControl.allCases.map { control in
            let value = saved[control.rawValue].flatMap { (0...100).contains($0) ? $0 : nil }
            return (control.rawValue, value ?? control.defaultPercent)
        })
    }

    public subscript(_ control: JarvisMaterialControl) -> Double {
        Double(percentages[control.rawValue] ?? control.defaultPercent) / 100
    }

    /// The tint of something floating over the page, designed as `opacity` at the default Glass (48 %): more Glass lets
    /// more of the page through, less makes it solid. Never under `floor` (#2455): the setting tunes the look, but text
    /// and icons over any content stay readable.
    public static func floatingOpacity(_ opacity: Double, glass: Double, floor: Double) -> Double {
        let glass = glass.isFinite ? min(1, max(0, glass)) : JarvisDesignTokens.AppearanceDefault.glass
        return min(1, max(floor, opacity - (glass - JarvisDesignTokens.AppearanceDefault.glass) * 0.5))
    }

    /// A light that Appearance > Glow (0–1) tunes between `floor` and full strength, so it never disappears (#2455).
    public static func glowLevel(_ glow: Double, floor: Double) -> Double {
        let glow = glow.isFinite ? min(1, max(0, glow)) : 1
        return floor + (1 - floor) * glow
    }
}

@MainActor @Observable public final class JarvisMaterialPreferences {
    public static let shared = JarvisMaterialPreferences()
    private let defaults: UserDefaults
    private static let key = "appearance.material.v1"
    public private(set) var current: JarvisMaterialSettings

    init(defaults: UserDefaults = UserDefaults(suiteName: JarvisWidgetSnapshot.appGroupIdentifier) ?? .standard) {
        self.defaults = defaults
        current = JarvisMaterialSettings(defaults.dictionary(forKey: Self.key) as? [String: Int] ?? [:],
            glow: JarvisCardGlow(rawValue: defaults.string(forKey: "appearance.cardGlow") ?? "") ?? .primary,
            customHex: defaults.string(forKey: "appearance.customGlow") ?? JarvisPalette.defaultPrimaryHex,
            glowStrength: defaults.object(forKey: "appearance.glowStrength") as? Double ?? 1,
            background: JarvisBackgroundStyle(rawValue: defaults.string(forKey: "appearance.background") ?? "") ?? .livingAurora)
    }

    public func apply(_ settings: JarvisMaterialSettings) {
        guard current != settings else { return }
        current = settings
        defaults.set(settings.glow.rawValue, forKey: "appearance.cardGlow")
        defaults.set(settings.customHex, forKey: "appearance.customGlow")
        defaults.set(settings.glowStrength, forKey: "appearance.glowStrength")
        defaults.set(settings.background.rawValue, forKey: "appearance.background")
        defaults.set(settings.percentages, forKey: Self.key)
    }
}
