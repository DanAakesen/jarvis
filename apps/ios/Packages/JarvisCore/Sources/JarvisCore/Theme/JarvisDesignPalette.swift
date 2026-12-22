#if canImport(SwiftUI)
import Foundation
import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

public extension JarvisRGBA {
    var color: Color { Color(.sRGB, red: red, green: green, blue: blue, opacity: alpha) }
}

/// The approved design's colour tokens as SwiftUI colours for one theme: each colour follows the view's dark or
/// light appearance. Read it from the environment (`\.jarvisDesign.palette` in the app) or `JarvisDesignPalette.current`
/// outside a view. Never write a colour value in a screen; pick the token by its role.
public struct JarvisDesignPalette: Equatable, Sendable {
    public let selection: JarvisThemeSelection
    public let dark: JarvisColorTokens
    public let light: JarvisColorTokens

    public init(_ selection: JarvisThemeSelection) {
        self.selection = selection
        dark = selection.colors(.dark)
        light = selection.colors(.light)
    }

    public static func == (lhs: Self, rhs: Self) -> Bool { lhs.selection == rhs.selection }

    /// The palette for the theme the user picked (the server's `theme-id`, `accent` and `accent-secondary`, mirrored
    /// into `JarvisPalette`). Reading it inside a view body follows later changes.
    public static var current: JarvisDesignPalette {
        cache.palette(JarvisPalette.shared.designSelection)
    }

    private static let cache = Cache()

    private final class Cache: @unchecked Sendable {
        private let lock = NSLock()
        private var last: JarvisDesignPalette?

        func palette(_ selection: JarvisThemeSelection) -> JarvisDesignPalette {
            lock.lock()
            defer { lock.unlock() }
            if let last, last.selection == selection { return last }
            let next = JarvisDesignPalette(selection)
            last = next
            return next
        }
    }

    public func tokens(_ scheme: ColorScheme) -> JarvisColorTokens { scheme == .dark ? dark : light }

    public func color(_ token: KeyPath<JarvisColorTokens, JarvisRGBA>) -> Color {
        JarvisDesignPalette.adaptive(dark: dark[keyPath: token], light: light[keyPath: token])
    }

    public static func adaptive(dark: JarvisRGBA, light: JarvisRGBA) -> Color {
        #if canImport(UIKit) && !os(watchOS)
        let darkColor = UIColor(red: dark.red, green: dark.green, blue: dark.blue, alpha: dark.alpha)
        let lightColor = UIColor(red: light.red, green: light.green, blue: light.blue, alpha: light.alpha)
        return Color(uiColor: UIColor { $0.userInterfaceStyle == .dark ? darkColor : lightColor })
        #else
        return dark.color
        #endif
    }

    public var page: Color { color(\.page) }
    public var surface: Color { color(\.surface) }
    public var surfaceRaised: Color { color(\.surfaceRaised) }
    public var surfaceSunken: Color { color(\.surfaceSunken) }
    public var ink: Color { color(\.ink) }
    public var inkMuted: Color { color(\.inkMuted) }
    public var inkFaint: Color { color(\.inkFaint) }
    public var line: Color { color(\.line) }
    public var lineStrong: Color { color(\.lineStrong) }
    public var grid: Color { color(\.grid) }
    public var accent: Color { color(\.accent) }
    public var accentInk: Color { color(\.accentInk) }
    public var onAccent: Color { color(\.onAccent) }
    public var accentSoft: Color { color(\.accentSoft) }
    public var accent2: Color { color(\.accent2) }
    public var accent2Ink: Color { color(\.accent2Ink) }
    public var onAccent2: Color { color(\.onAccent2) }
    public var accent2Soft: Color { color(\.accent2Soft) }
    public var fillControl: Color { color(\.fillControl) }
    public var fillSelected: Color { color(\.fillSelected) }
    public var fillField: Color { color(\.fillField) }
    public var data1: Color { color(\.data1) }
    public var data2: Color { color(\.data2) }
    public var data3: Color { color(\.data3) }
    public var data4: Color { color(\.data4) }
    public var data5: Color { color(\.data5) }
    public var data6: Color { color(\.data6) }
    public var track: Color { color(\.track) }
    public var positive: Color { color(\.positive) }
    public var caution: Color { color(\.caution) }
    public var critical: Color { color(\.critical) }
    public var info: Color {
        JarvisDesignPalette.adaptive(dark: JarvisDesignTokens.info(.dark), light: JarvisDesignTokens.info(.light))
    }
    public var focus: Color { color(\.focus) }
    /// Where the composer's two lights overlap: a pale tint of the accent, never a blend of the two accents
    /// (ink mixed 34% into the accent in dark, 26% in light).
    public var composerMix: Color {
        JarvisDesignPalette.adaptive(dark: dark.accent.mixed(with: dark.ink, amount: 0.34),
                                     light: light.accent.mixed(with: light.ink, amount: 0.26))
    }
    public var scrim: Color { color(\.scrim) }

    /// Chart series in the design's order: data-1, 2, 3, 5, 4, 6.
    public var series: [Color] {
        zip(dark.series, light.series).map { JarvisDesignPalette.adaptive(dark: $0, light: $1) }
    }

    public var shadowFloat: Color {
        JarvisDesignPalette.adaptive(dark: JarvisDesignTokens.shadowFloat(.dark).color,
                                     light: JarvisDesignTokens.shadowFloat(.light).color)
    }

    public var shadowCard: Color {
        JarvisDesignPalette.adaptive(dark: JarvisDesignTokens.shadowCard(.dark).color,
                                     light: JarvisDesignTokens.shadowCard(.light).color)
    }
}
#endif
