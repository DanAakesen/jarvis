import Foundation

/// The five Factory states the owner colours under Settings, Appearance, Factory. They are shared with the other
/// devices as `appearance.factory-*` and do not follow the app's accent or theme.
public enum JarvisFactoryColorRole: String, CaseIterable, Sendable {
    case decision, test, working, queued, done

    public var settingKey: String { "factory-\(rawValue)" }

    public var defaultHex: String {
        switch self {
        case .decision: "#EF5356"
        case .test: "#59A6F8"
        case .working: "#E4B21A"
        case .queued: "#9099A6"
        case .done: "#21AD73"
        }
    }
}

/// One colour per Factory state, as "#RRGGBB". A missing, cleared or unreadable value is the default.
public struct JarvisFactoryColors: Equatable, Sendable {
    /// Only the colours that differ from their default.
    public private(set) var chosen: [JarvisFactoryColorRole: String] = [:]

    public static let standard = JarvisFactoryColors(hexByRole: [:])

    init(hexByRole: [JarvisFactoryColorRole: String]) {
        for (role, value) in hexByRole {
            guard let tone = PaletteTone(hex: value) else { continue }
            let hex = "#" + tone.hex
            if hex != role.defaultHex { chosen[role] = hex }
        }
    }

    /// Reads the shared Appearance values `factory-decision` to `factory-done`.
    public init(values: [String: JarvisSettingsValue]) {
        self.init(hexByRole: JarvisFactoryColorRole.allCases.reduce(into: [:]) { result, role in
            result[role] = values[role.settingKey]?.stringValue
        })
    }

    public func hex(_ role: JarvisFactoryColorRole) -> String { chosen[role] ?? role.defaultHex }

    /// What the app draws for a stored colour in `mode`; the stored value itself does not change.
    public static func shownHex(_ hex: String, mode: JarvisThemeMode) -> String {
        guard let tone = PaletteTone(hex: hex) else { return hex }
        let rgb = mode == .light ? tone.light : tone.dark
        return JarvisRGBA(red: rgb.r, green: rgb.g, blue: rgb.b).hex
    }

    /// The nulls that put these five, and nothing else, back to their defaults.
    public static var resetFields: [String: JarvisSettingsValue] {
        Dictionary(uniqueKeysWithValues: JarvisFactoryColorRole.allCases.map { ($0.settingKey, .null) })
    }
}

#if canImport(SwiftUI)
import SwiftUI

public extension JarvisFactoryColors {
    /// Lightened on dark surfaces and darkened on light ones where needed, like the accent, so a choice stays readable.
    func color(_ role: JarvisFactoryColorRole) -> Color { tone(role).adaptiveColor }

    /// For surfaces that are always black, such as the Dynamic Island.
    func darkColor(_ role: JarvisFactoryColorRole) -> Color { tone(role).darkColor }

    private func tone(_ role: JarvisFactoryColorRole) -> PaletteTone {
        PaletteTone(hex: hex(role)) ?? PaletteTone(rgb: 0x9099A6)
    }
}
#endif
