import CoreText
import JarvisCore
import SwiftUI

// The Watch app's design layer. Sizes, type roles and strengths come from `WatchDesignMetrics` and the colours from
// `JarvisDesignPalette`, the same JarvisCore source the iPhone reads, so the two cannot drift. A Watch screen never
// writes a colour, a font or a duration of its own. This file is for the Watch app only: the widget extension
// compiles `WatchDesign.swift` and `WatchComplicationViews.swift`, not this.

/// Geist and Geist Mono, bundled from `Jarvis/Fonts` as on the iPhone.
enum WatchFonts {
    private static let faces = [
        "Geist-Regular", "Geist-Medium", "Geist-SemiBold",
        "GeistMono-Regular", "GeistMono-Medium", "GeistMono-SemiBold",
    ]

    /// Registers the faces for this process. `UIAppFonts` in the Info.plist does it too; a second registration of a
    /// face is refused and ignored, so this is the safety net where the plist entry is not honoured.
    static func register() {
        for face in faces {
            guard let url = Bundle.main.url(forResource: face, withExtension: "ttf") else { continue }
            CTFontManagerRegisterFontsForURL(url as CFURL, .process, nil)
        }
    }

    static func font(_ role: WatchDesignMetrics.TextRole) -> Font {
        let style = role.style
        let font = Font.custom(style.weight.fontFaceName(mono: style.isMono), size: CGFloat(style.size),
                               relativeTo: textStyle(role))
        return style.isNumeral ? font.monospacedDigit() : font
    }

    /// The symbol size of a control: the small one inside a pill, the standard one inside a ring button.
    static func icon(small: Bool = false) -> Font {
        let size = small ? WatchDesignMetrics.iconSmall : WatchDesignMetrics.icon
        return Font.system(size: CGFloat(size), weight: .semibold)
    }

    private static func textStyle(_ role: WatchDesignMetrics.TextRole) -> Font.TextStyle {
        switch role {
        case .number, .glanceTime: .largeTitle
        case .glanceCount: .title
        case .headline, .rowTitle, .pill, .state, .body, .reply, .bubble: .body
        case .label, .time, .caption, .small: .caption
        }
    }
}

extension View {
    /// Text on the Watch type scale: Geist at the role's size and weight, its tracking, tabular figures for numbers.
    func watchType(_ role: WatchDesignMetrics.TextRole) -> some View {
        let style = role.style
        return font(WatchFonts.font(role))
            .tracking(CGFloat(style.size * style.tracking))
            .lineSpacing(CGFloat(max(0, style.lineHeight - style.size * 1.2)))
    }
}

/// The design's colours for the Watch, read from the current theme. The Watch is always dark. Read them in a view
/// body so a change of theme redraws the screen.
enum WatchColor {
    private static var palette: JarvisDesignPalette { .current }

    /// The Watch draws on black.
    static var ground: Color { .black }
    static var surfaceRaised: Color { palette.surfaceRaised }
    static var ink: Color { palette.ink }
    static var inkMuted: Color { palette.inkMuted }
    static var inkFaint: Color { palette.inkFaint }
    static var line: Color { palette.line }
    static var accent: Color { palette.accent }
    static var accentInk: Color { palette.accentInk }
    static var onAccent: Color { palette.onAccent }
    static var accentSoft: Color { palette.accentSoft }
    static var accent2: Color { palette.accent2 }
    static var fillControl: Color { palette.fillControl }
    static var track: Color { palette.track }
    static var positive: Color { palette.positive }
    static var caution: Color { palette.caution }
    static var critical: Color { palette.critical }
    static var composerMix: Color { palette.composerMix }
    static var data1: Color { palette.data1 }
    static var data2: Color { palette.data2 }
    static var data3: Color { palette.data3 }
    static var data4: Color { palette.data4 }
    /// The "Now" card: the accent as a tint over black.
    static var nowCard: Color { palette.accent.opacity(WatchDesignMetrics.accentTint) }
    /// End and the not-sent mark: the critical colour as a tint over black.
    static var criticalSoft: Color { palette.critical.opacity(WatchDesignMetrics.criticalTint) }

    /// The orb's four colours, from the same tokens (dark, since the Watch is dark).
    static var orb: JarvisFilamentOrbColors { JarvisFilamentOrbColors(tokens: JarvisDesignPalette.current.dark) }
}

/// The design's one curve at 120, 200 and 420 ms, multiplied by Appearance > Motion. Reduce Motion always wins.
enum WatchMotion {
    enum Speed {
        case fast, base, slow

        var seconds: Double {
            switch self {
            case .fast: JarvisDesignTokens.Motion.fast
            case .base: JarvisDesignTokens.Motion.base
            case .slow: JarvisDesignTokens.Motion.slow
            }
        }
    }

    static func animation(_ speed: Speed, scale: Double, reduceMotion: Bool) -> Animation? {
        guard let duration = JarvisDesignTokens.Motion.duration(speed.seconds, scale: scale, reduceMotion: reduceMotion)
        else { return nil }
        let curve = JarvisDesignTokens.Motion.curve
        return .timingCurve(curve.0, curve.1, curve.2, curve.3, duration: duration)
    }

    /// Runs `changes` animated on the design's curve, or at once when nothing may move.
    static func animate(_ speed: Speed, scale: Double, reduceMotion: Bool, changes: () -> Void) {
        JarvisMotion.animate(animation(speed, scale: scale, reduceMotion: reduceMotion), profileScale: 1,
                             reduceMotion: false, changes: changes)
    }
}

private struct WatchAnimation<Value: Equatable>: ViewModifier {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.jarvisTheme) private var theme
    let speed: WatchMotion.Speed
    let value: Value

    func body(content: Content) -> some View {
        content.animation(WatchMotion.animation(speed, scale: theme.motion.scale, reduceMotion: reduceMotion),
                          value: value)
    }
}

extension View {
    /// Animates changes of `value` on the design's curve at `speed`, honouring Motion and Reduce Motion.
    func watchMotion<Value: Equatable>(_ speed: WatchMotion.Speed, value: Value) -> some View {
        modifier(WatchAnimation(speed: speed, value: value))
    }
}
