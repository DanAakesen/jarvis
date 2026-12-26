import Foundation

// The approved design's tokens (`.agents/skills/jarvis-design/reference/project/tokens.json`) as platform-independent
// values. The SwiftUI layer in the app turns them into colours and fonts; nothing here imports SwiftUI, so the
// table and the Custom theme derivation build and test on Linux.

/// The five themes. Each is two colours, primary and secondary; every other colour is derived from them.
public enum JarvisThemeID: String, CaseIterable, Codable, Sendable {
    case orange, red, teal, blue, custom

    public var title: String {
        switch self {
        case .orange: "Orange"
        case .red: "Red"
        case .teal: "Teal"
        case .blue: "Blue"
        case .custom: "Custom"
        }
    }

    /// The pair stored in the `accent` and `accent-secondary` settings for a built-in theme: its dark accents.
    public var storedPair: (primary: String, secondary: String)? {
        switch self {
        case .orange: ("#FFB45C", "#5F9FF9")
        case .red: ("#F66E5D", "#5F9FF9")
        case .teal: ("#14CBA5", "#F0B24F")
        case .blue: ("#629DFD", "#FFB45C")
        case .custom: nil
        }
    }

    /// The fixed swatch shown in the theme picker (`theme-orange` and the rest). Custom has no swatch.
    public var swatchHex: String? {
        switch self {
        case .orange: "#FFB45C"
        case .red: "#FF0000"
        case .teal: "#14CBA5"
        case .blue: "#4C8DF6"
        case .custom: nil
        }
    }

    /// Primary colours that mean this theme: its accents, its swatch and the values earlier builds stored.
    fileprivate var knownPrimaries: Set<String> {
        switch self {
        case .orange: ["FFB45C", "BA7406"]
        case .red: ["F66E5D", "E24A3B", "FF0000"]
        case .teal: ["14CBA5", "069B7D"]
        case .blue: ["629DFD", "3E82F0", "4C8DF6"]
        case .custom: []
        }
    }
}

public enum JarvisThemeMode: String, CaseIterable, Codable, Sendable {
    case dark, light
}

/// An sRGB colour with alpha, read from `#rrggbb` or `#rrggbbaa`.
public struct JarvisRGBA: Hashable, Sendable {
    public let red: Double
    public let green: Double
    public let blue: Double
    public let alpha: Double

    public init(red: Double, green: Double, blue: Double, alpha: Double = 1) {
        func clamp(_ value: Double) -> Double { min(1, max(0, value.isFinite ? value : 0)) }
        self.red = clamp(red)
        self.green = clamp(green)
        self.blue = clamp(blue)
        self.alpha = clamp(alpha)
    }

    public init?(hex: String) {
        let digits = hex.trimmingCharacters(in: .whitespaces).drop(while: { $0 == "#" })
        guard digits.count == 6 || digits.count == 8, digits.allSatisfy(\.isHexDigit),
              let value = UInt64(digits, radix: 16) else { return nil }
        let rgb = digits.count == 8 ? value >> 8 : value
        let alpha = digits.count == 8 ? Double(value & 0xFF) / 255 : 1
        self.init(red: Double((rgb >> 16) & 0xFF) / 255, green: Double((rgb >> 8) & 0xFF) / 255,
                  blue: Double(rgb & 0xFF) / 255, alpha: alpha)
    }

    /// `#RRGGBB`, without alpha.
    public var hex: String {
        String(format: "#%02X%02X%02X", Int((red * 255).rounded()), Int((green * 255).rounded()), Int((blue * 255).rounded()))
    }

    public func opacity(_ alpha: Double) -> JarvisRGBA {
        JarvisRGBA(red: red, green: green, blue: blue, alpha: alpha)
    }

    /// CSS `color-mix(in oklab, other amount, self)`: `amount` (0 to 1) of `other` mixed into this colour.
    public func mixed(with other: JarvisRGBA, amount: Double) -> JarvisRGBA {
        let a = oklab, b = other.oklab, t = min(1, max(0, amount))
        return JarvisRGBA(oklab: (a.0 + (b.0 - a.0) * t, a.1 + (b.1 - a.1) * t, a.2 + (b.2 - a.2) * t),
                          alpha: alpha + (other.alpha - alpha) * t)
    }

    private var oklab: (Double, Double, Double) {
        func linear(_ c: Double) -> Double { c <= 0.04045 ? c / 12.92 : pow((c + 0.055) / 1.055, 2.4) }
        let r = linear(red), g = linear(green), b = linear(blue)
        let l = cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b)
        let m = cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b)
        let s = cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b)
        return (0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s,
                1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s,
                0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s)
    }

    private init(oklab: (Double, Double, Double), alpha: Double) {
        let l = pow(oklab.0 + 0.3963377774 * oklab.1 + 0.2158037573 * oklab.2, 3)
        let m = pow(oklab.0 - 0.1055613458 * oklab.1 - 0.0638541728 * oklab.2, 3)
        let s = pow(oklab.0 - 0.0894841775 * oklab.1 - 1.2914855480 * oklab.2, 3)
        func gamma(_ c: Double) -> Double { c <= 0.0031308 ? 12.92 * c : 1.055 * pow(c, 1 / 2.4) - 0.055 }
        self.init(red: gamma(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
                  green: gamma(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
                  blue: gamma(-0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s), alpha: alpha)
    }
}

/// Every colour role of the design for one theme in one mode. Names follow `tokens.json`.
public struct JarvisColorTokens: Equatable, Sendable {
    public var page, surface, surfaceRaised, surfaceSunken: JarvisRGBA
    public var ink, inkMuted, inkFaint, line, lineStrong, grid: JarvisRGBA
    public var accent, accentInk, onAccent, accentSoft: JarvisRGBA
    public var accent2, accent2Ink, onAccent2, accent2Soft: JarvisRGBA
    public var fillControl, fillSelected, fillField: JarvisRGBA
    public var data1, data2, data3, data4, data5, data6, track: JarvisRGBA
    public var positive, caution, critical, focus, scrim: JarvisRGBA
    /// The fixed status blue for things waiting on a test. It does not follow the theme, so it never reads as red.
    public var info: JarvisRGBA

    /// The chart series in their fixed order: `data-1`, `data-2`, `data-3`, `data-5`, then the neutrals.
    public var series: [JarvisRGBA] { [data1, data2, data3, data5, data4, data6] }

    init(_ values: [String: String]) {
        func color(_ name: String) -> JarvisRGBA {
            values[name].flatMap(JarvisRGBA.init(hex:)) ?? JarvisRGBA(red: 1, green: 0, blue: 0)
        }
        page = color("page"); surface = color("surface"); surfaceRaised = color("surface-raised")
        surfaceSunken = color("surface-sunken"); ink = color("ink"); inkMuted = color("ink-muted")
        inkFaint = color("ink-faint"); line = color("line"); lineStrong = color("line-strong"); grid = color("grid")
        accent = color("accent"); accentInk = color("accent-ink"); onAccent = color("on-accent")
        accentSoft = color("accent-soft"); accent2 = color("accent-2"); accent2Ink = color("accent-2-ink")
        onAccent2 = color("on-accent-2"); accent2Soft = color("accent-2-soft"); fillControl = color("fill-control")
        fillSelected = color("fill-selected"); fillField = color("fill-field"); data1 = color("data-1")
        data2 = color("data-2"); data3 = color("data-3"); data4 = color("data-4"); data5 = color("data-5")
        data6 = color("data-6"); track = color("track"); positive = color("positive"); caution = color("caution")
        critical = color("critical"); focus = color("focus"); scrim = color("scrim"); info = color("info")
    }
}

/// A theme's dark and light colours behind one reference. A view that reads the design holds the palette by value,
/// and with both sets inline that took over 2 KB of stack in each view, down to every status tag.
struct JarvisColorModes: Sendable {
    private final class Storage: Sendable {
        let dark, light: JarvisColorTokens

        init(dark: JarvisColorTokens, light: JarvisColorTokens) {
            self.dark = dark
            self.light = light
        }
    }

    private let storage: Storage

    var dark: JarvisColorTokens { storage.dark }
    var light: JarvisColorTokens { storage.light }

    init(_ selection: JarvisThemeSelection) {
        storage = Storage(dark: selection.colors(.dark), light: selection.colors(.light))
    }
}

/// The theme in use: which theme, and the two stored colours it came from.
public struct JarvisThemeSelection: Hashable, Codable, Sendable {
    public let id: JarvisThemeID
    /// `#RRGGBB` primary and secondary. For a built-in theme this is its stored pair.
    public let primaryHex: String
    public let secondaryHex: String

    public static let standard = JarvisThemeSelection(id: .orange)

    /// A built-in theme. Custom needs its two colours (`init(customPrimary:secondary:)`), so it falls back to Orange.
    public init(id: JarvisThemeID) {
        let pair = id.storedPair ?? (primary: "#FFB45C", secondary: "#5F9FF9")
        self.id = id == .custom ? .orange : id
        primaryHex = pair.primary
        secondaryHex = pair.secondary
    }

    /// Two picked colours. Invalid hex falls back to Orange.
    public init(customPrimary: String, secondary: String) {
        if let primary = JarvisRGBA(hex: customPrimary), let second = JarvisRGBA(hex: secondary) {
            id = .custom
            primaryHex = primary.hex
            secondaryHex = second.hex
        } else {
            id = .orange
            primaryHex = "#FFB45C"
            secondaryHex = "#5F9FF9"
        }
    }

    /// Reads the stored `accent` and `accent-secondary` settings. A primary that belongs to a built-in theme selects
    /// that theme with its own secondary (earlier builds stored a cyan secondary, which the design removed); any other
    /// valid primary is Custom. Missing or invalid values fall back to Orange.
    public init(storedPrimary: String?, storedSecondary: String?) {
        guard let primary = storedPrimary.flatMap(JarvisRGBA.init(hex:)) else {
            self = JarvisThemeSelection(id: .orange)
            return
        }
        let key = String(primary.hex.dropFirst())
        if let theme = JarvisThemeID.allCases.first(where: { $0.knownPrimaries.contains(key) }) {
            self = JarvisThemeSelection(id: theme)
        } else {
            let secondary = storedSecondary.flatMap(JarvisRGBA.init(hex:))?.hex ?? "#5F9FF9"
            self = JarvisThemeSelection(customPrimary: primary.hex, secondary: secondary)
        }
    }

    public func colors(_ mode: JarvisThemeMode) -> JarvisColorTokens {
        let base = JarvisDesignTokens.colors(theme: id == .custom ? .orange : id, mode: mode)
        guard id == .custom else { return base }
        return JarvisThemeDerivation.custom(primaryHex: primaryHex, secondaryHex: secondaryHex, base: base, mode: mode)
    }
}

/// A drop shadow: colour, blur radius and offset, in points. SwiftUI has no spread, so the design's spread is folded
/// into a smaller radius.
public struct JarvisShadowToken: Equatable, Sendable {
    public let color: JarvisRGBA
    public let radius: Double
    public let x: Double
    public let y: Double
}

public enum JarvisFontWeight: Int, Sendable {
    case regular = 400, medium = 500, semibold = 600

    /// The PostScript name of the bundled Geist (or Geist Mono) face for this weight, shared by iPhone and Watch.
    public func fontFaceName(mono: Bool = false) -> String {
        let family = mono ? "GeistMono" : "Geist"
        switch self {
        case .regular: return family + "-Regular"
        case .medium: return family + "-Medium"
        case .semibold: return family + "-SemiBold"
        }
    }
}

/// One text style of the type scale. Sizes are points; tracking is in em.
public struct JarvisTypeStyle: Equatable, Sendable {
    public let size: Double
    public let lineHeight: Double
    public let weight: JarvisFontWeight
    public let tracking: Double
    public let isMono: Bool
    /// Figures are tabular wherever numbers line up.
    public let isNumeral: Bool
}

public enum JarvisDesignTokens {
    public static func colors(theme: JarvisThemeID, mode: JarvisThemeMode) -> JarvisColorTokens {
        let id = (theme == .custom ? JarvisThemeID.orange : theme).rawValue + "-" + mode.rawValue
        var values = table[id] ?? table["orange-dark"] ?? [:]
        values["info"] = mode == .dark ? "#5f9ff9" : "#286bc6"
        return JarvisColorTokens(values)
    }

    // MARK: Type (Geist and Geist Mono)

    public static let fontFamily = "Geist"
    public static let monoFontFamily = "Geist Mono"

    public enum TypeRole: String, CaseIterable, Sendable {
        case numXL, numLG, numMD, numSM, title, heading, section, subheading, body, bodySmall, caption, tag, micro, event
        case gridLabel, code
        case watchNum, watchTitle, watchBody, watchCaption, watchSmall
    }

    /// The iPhone scale, one step above the design's first ramp (#2436): section headings above lists and cards,
    /// body and secondary text and pills read one size larger, and nothing on iPhone is smaller than
    /// `minimumReadableSize` at the default text size. Density changes spacing only, never these sizes; Dynamic Type
    /// scales them all. The Watch keeps its own roles.
    public static func typeStyle(_ role: TypeRole) -> JarvisTypeStyle {
        switch role {
        case .numXL: .init(size: 32, lineHeight: 36, weight: .semibold, tracking: -0.02, isMono: false, isNumeral: true)
        case .numLG: .init(size: 24, lineHeight: 28, weight: .semibold, tracking: -0.015, isMono: false, isNumeral: true)
        case .numMD: .init(size: 19, lineHeight: 24, weight: .semibold, tracking: -0.01, isMono: false, isNumeral: true)
        case .numSM: .init(size: 14, lineHeight: 19, weight: .semibold, tracking: 0, isMono: false, isNumeral: true)
        case .title: .init(size: 22, lineHeight: 28, weight: .semibold, tracking: -0.01, isMono: false, isNumeral: false)
        case .heading: .init(size: 17, lineHeight: 22, weight: .semibold, tracking: 0, isMono: false, isNumeral: false)
        // The one heading above a list or a group of cards (Needs you, Running, a Settings group): heavier and larger
        // than a row label, in ink.
        case .section: .init(size: 16, lineHeight: 21, weight: .semibold, tracking: 0, isMono: false, isNumeral: false)
        case .subheading: .init(size: 15, lineHeight: 20, weight: .semibold, tracking: 0, isMono: false, isNumeral: false)
        case .body: .init(size: 15, lineHeight: 21, weight: .regular, tracking: 0, isMono: false, isNumeral: false)
        case .bodySmall: .init(size: 14, lineHeight: 19, weight: .regular, tracking: 0, isMono: false, isNumeral: false)
        case .caption: .init(size: 13, lineHeight: 17, weight: .medium, tracking: 0, isMono: false, isNumeral: false)
        // Text in a pill, tag, chip or count.
        case .tag: .init(size: 13, lineHeight: 17, weight: .medium, tracking: 0, isMono: false, isNumeral: false)
        case .micro: .init(size: 12, lineHeight: 15, weight: .medium, tracking: 0.01, isMono: false, isNumeral: false)
        // The Calendar grid is a dense data surface and the one exception below `minimumReadableSize` (#2455): an
        // event block's title and time at 11 pt, and the grid's own labels (hour labels, the all-day label, the time
        // shown while dragging) one step smaller. Both scale with Dynamic Type on one curve, so they keep their
        // proportion at every text size. Regular weight, no added tracking, so more of a title fits a narrow block.
        case .event: .init(size: 11, lineHeight: 13, weight: .regular, tracking: 0, isMono: false, isNumeral: false)
        case .gridLabel: .init(size: 10, lineHeight: 12, weight: .regular, tracking: 0, isMono: false, isNumeral: false)
        case .code: .init(size: 13, lineHeight: 18, weight: .regular, tracking: 0, isMono: true, isNumeral: true)
        case .watchNum: .init(size: 34, lineHeight: 36, weight: .semibold, tracking: -0.02, isMono: false, isNumeral: true)
        case .watchTitle: .init(size: 16, lineHeight: 20, weight: .semibold, tracking: 0, isMono: false, isNumeral: false)
        case .watchBody: .init(size: 14, lineHeight: 18, weight: .medium, tracking: 0, isMono: false, isNumeral: false)
        case .watchCaption: .init(size: 12, lineHeight: 14, weight: .medium, tracking: 0, isMono: false, isNumeral: true)
        case .watchSmall: .init(size: 11, lineHeight: 14, weight: .medium, tracking: 0.01, isMono: false, isNumeral: false)
        }
    }

    /// The least size of iPhone text at the default text size (#2436).
    public static let minimumReadableSize: Double = 12

    /// The roles allowed under `minimumReadableSize`: the Calendar grid's event text and labels (#2455).
    public static let denseGridRoles: Set<TypeRole> = [.event, .gridLabel]

    /// A size written as a number instead of a role, moved onto the iPhone scale: one step up for the small sizes
    /// (below 18 pt), never under `minimumReadableSize`. Larger sizes (figures, the More wheel) stay as drawn. Every
    /// `JarvisFont.font(size:)` call goes through this, so a fixed size in a screen follows the scale too.
    public static func readableSize(_ size: Double) -> Double {
        guard size.isFinite, size > 0 else { return minimumReadableSize }
        guard size < 18 else { return size }
        return max(minimumReadableSize, size + 1)
    }

    // MARK: Spacing, radius, size, blur

    public enum Space {
        public static let half: Double = 2
        public static let s1: Double = 4
        public static let s2: Double = 8
        public static let s3: Double = 12
        public static let s4: Double = 16
        /// Page gutter on iPhone.
        public static let s5: Double = 20
        public static let s6: Double = 24
        public static let s7: Double = 32
        public static let s8: Double = 48
    }

    /// Radii at the default Corners setting (24). The Radius setting scales all four; the pill never changes.
    public enum Radius {
        public static let tiny: Double = 3
        public static let control: Double = 6
        public static let card: Double = 10
        public static let surface: Double = 12
        public static let pill: Double = 999
        /// The Corners setting that leaves every radius as drawn.
        public static let referenceSetting: Double = 24
        /// The top of the Corners setting: twice the radii as drawn.
        public static let maximumSetting: Double = 48
    }

    public enum Size {
        public static let control: Double = 32
        public static let controlSmall: Double = 26
        public static let touch: Double = 44
        public static let icon: Double = 16
        public static let iconSmall: Double = 14
        public static let row: Double = 32
        /// The one icon button (#2436): the floating plus, Search in the Home and Chat headers, the Chat bell, the
        /// back button and every other `JarvisIconButton` draw at this size inside the 44 pt touch target.
        public static let iconButton: Double = 40
        /// The glyph inside `iconButton`.
        public static let iconButtonGlyph: Double = 20
    }

    /// Backdrop blur of floating layers at Frost 100%.
    public static let blurFrost: Double = 24

    public static func shadowCard(_ mode: JarvisThemeMode) -> JarvisShadowToken {
        mode == .dark
            ? .init(color: JarvisRGBA(hex: "#00000033")!, radius: 1, x: 0, y: 1)
            : .init(color: JarvisRGBA(hex: "#1A14100D")!, radius: 1, x: 0, y: 1)
    }

    /// The float shadow's soft part; the 1pt ring that goes with it is drawn as a hairline by the component.
    public static func shadowFloat(_ mode: JarvisThemeMode) -> JarvisShadowToken {
        mode == .dark
            ? .init(color: JarvisRGBA(hex: "#000000B3")!, radius: 12, x: 0, y: 12)
            : .init(color: JarvisRGBA(hex: "#1A141038")!, radius: 11, x: 0, y: 12)
    }

    public static func floatRing(_ mode: JarvisThemeMode) -> JarvisRGBA {
        mode == .dark ? JarvisRGBA(hex: "#FFFFFF14")! : JarvisRGBA(hex: "#1A141014")!
    }

    // MARK: Motion

    public enum Motion {
        /// Hover, press, a switch.
        public static let fast: Double = 0.12
        /// A menu, a row opening, a fade.
        public static let base: Double = 0.2
        /// A panel or a screen.
        public static let slow: Double = 0.42
        /// The one curve, `cubic-bezier(.2, .8, .2, 1)`.
        public static let curve: (Double, Double, Double, Double) = (0.2, 0.8, 0.2, 1)
        /// The `motionScale` setting when nothing is stored.
        public static let defaultScale: Double = 1.1

        /// Appearance > Motion as a `motionScale`: Full keeps the design's timing, Calm is slower and Reduced (0)
        /// moves nothing, as the iOS Reduce Motion setting does.
        public static let calmScale: Double = 0.6

        /// How much longer a transition takes at `scale`. A scale below 1 is Calm: transitions take `1 / scale` as
        /// long, while loops that divide their period by the scale run slower too. Above 1 the scale is the factor.
        public static func durationFactor(scale: Double) -> Double {
            guard scale.isFinite, scale > 0 else { return 0 }
            return min(2, scale < 1 ? 1 / scale : scale)
        }

        /// Ambient drift (the dot grid) runs only at Full motion; Calm and Reduced hold it still.
        public static func allowsAmbient(scale: Double) -> Bool { scale.isFinite && scale >= 1 }

        /// A duration scaled by `motionScale`, or nil when nothing may move (Reduce Motion, or a scale of 0).
        public static func duration(_ base: Double, scale: Double, reduceMotion: Bool) -> Double? {
            guard !reduceMotion, scale.isFinite, scale > 0 else { return nil }
            return base * durationFactor(scale: scale)
        }
    }

    // MARK: Appearance defaults

    public enum AppearanceDefault {
        public static let gradient: Double = 0.85
        public static let glass: Double = 0.48
        public static let frost: Double = 0.6
        /// Density factors: compact, cosy (the default), standard and spacious.
        public static let densityCompact: Double = 0.8
        public static let densityCosy: Double = 0.9
        public static let densityStandard: Double = 1
        public static let densitySpacious: Double = 1.15
    }
}

/// The Custom theme: the accent tokens derived from two picked colours, as the theme picker preview derives them
/// (`JV.custom` in `ThemePicker/preview.html`). A colour is never refused; when it is too light or too dark to read,
/// its lightness shifts in OKLCH until it reaches the contrast it needs, and its hue stays.
public enum JarvisThemeDerivation {
    public static func custom(primaryHex: String, secondaryHex: String, base: JarvisColorTokens,
                              mode: JarvisThemeMode) -> JarvisColorTokens {
        guard let primary = JarvisRGBA(hex: primaryHex), let secondary = JarvisRGBA(hex: secondaryHex) else { return base }
        let dark = mode == .dark
        let ground = dark ? base.surfaceRaised : base.surfaceSunken
        let step = dark ? 0.01 : -0.005
        var result = base

        func derive(_ picked: JarvisRGBA, chromaCap: Double, seriesIndex: Int)
            -> (accent: JarvisRGBA, ink: JarvisRGBA, on: JarvisRGBA, soft: JarvisRGBA, data: JarvisRGBA) {
            let lch = OKLCH(picked)
            let lightness = dark ? max(lch.l, 0.7) : min(lch.l, 0.62)
            let chroma = min(lch.c, chromaCap)
            let accent = ensure(lightness, chroma, lch.h, ground: ground, target: 3, step: step)
            let a = OKLCH(accent)
            let ink = ensure(a.l, a.c, a.h, ground: ground, target: 4.5, step: step)
            let darkInk = OKLCH.color(l: 0.16, c: 0.01, h: lch.h)
            let white = JarvisRGBA(red: 1, green: 1, blue: 1)
            let on = contrast(darkInk, accent) >= contrast(white, accent) ? darkInk : white
            let soft = accent.opacity(dark ? 0x29 / 255.0 : 0x1F / 255.0)
            let seriesLightness = dark ? min(a.l, seriesIndex == 1 ? 0.695 : 0.66) : min(a.l, seriesIndex == 1 ? 0.62 : 0.56)
            let data = ensure(seriesLightness, max(a.c, 0.105), a.h, ground: ground, target: 3, step: step)
            return (accent, ink, on, soft, data)
        }

        let first = derive(primary, chromaCap: 0.17, seriesIndex: 1)
        result.accent = first.accent
        result.accentInk = first.ink
        result.onAccent = first.on
        result.accentSoft = first.soft
        result.focus = first.ink
        result.data1 = first.data
        let second = derive(secondary, chromaCap: 0.15, seriesIndex: 2)
        result.accent2 = second.accent
        result.accent2Ink = second.ink
        result.onAccent2 = second.on
        result.accent2Soft = second.soft
        result.data2 = second.data
        return result
    }

    /// WCAG contrast ratio between two opaque colours.
    public static func contrast(_ a: JarvisRGBA, _ b: JarvisRGBA) -> Double {
        let x = luminance(a), y = luminance(b)
        return (max(x, y) + 0.05) / (min(x, y) + 0.05)
    }

    static func luminance(_ c: JarvisRGBA) -> Double {
        0.2126 * OKLCH.linear(c.red) + 0.7152 * OKLCH.linear(c.green) + 0.0722 * OKLCH.linear(c.blue)
    }

    private static func ensure(_ lightness: Double, _ chroma: Double, _ hue: Double, ground: JarvisRGBA,
                               target: Double, step: Double) -> JarvisRGBA {
        var l = lightness
        for _ in 0..<200 {
            let candidate = OKLCH.color(l: l, c: chroma, h: hue)
            if contrast(candidate, ground) >= target { return candidate }
            l += step
            if l <= 0 || l >= 1 { break }
        }
        return OKLCH.color(l: l, c: chroma, h: hue)
    }
}

/// OKLCH conversions, as in the preview's reference code.
struct OKLCH {
    let l: Double
    let c: Double
    let h: Double

    init(_ color: JarvisRGBA) {
        let r = Self.linear(color.red), g = Self.linear(color.green), b = Self.linear(color.blue)
        let lc = cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b)
        let mc = cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b)
        let sc = cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b)
        let lightness = 0.2104542553 * lc + 0.793617785 * mc - 0.0040720468 * sc
        let a = 1.9779984951 * lc - 2.428592205 * mc + 0.4505937099 * sc
        let bb = 0.0259040371 * lc + 0.7827717662 * mc - 0.808675766 * sc
        l = lightness
        c = (a * a + bb * bb).squareRoot()
        h = atan2(bb, a)
    }

    static func linear(_ v: Double) -> Double { v <= 0.04045 ? v / 12.92 : pow((v + 0.055) / 1.055, 2.4) }
    static func gamma(_ v: Double) -> Double { v <= 0.0031308 ? 12.92 * v : 1.055 * pow(v, 1 / 2.4) - 0.055 }

    private static func raw(l: Double, c: Double, h: Double) -> [Double] {
        let a = c * cos(h), b = c * sin(h)
        let lc = pow(l + 0.3963377774 * a + 0.2158037573 * b, 3)
        let mc = pow(l - 0.1055613458 * a - 0.0638541728 * b, 3)
        let sc = pow(l - 0.0894841775 * a - 1.291485548 * b, 3)
        return [4.0767416621 * lc - 3.3077115913 * mc + 0.2309699292 * sc,
                -1.2684380046 * lc + 2.6097574011 * mc - 0.3413193965 * sc,
                -0.0041960863 * lc - 0.7034186147 * mc + 1.707614701 * sc]
    }

    /// The colour at this lightness and hue with as much of the chroma as sRGB can show.
    static func color(l: Double, c: Double, h: Double) -> JarvisRGBA {
        let lightness = min(1, max(0, l))
        var chroma = c
        while chroma > 0 {
            if raw(l: lightness, c: chroma, h: h).allSatisfy({ $0 >= -0.0005 && $0 <= 1.0005 }) { break }
            chroma -= 0.004
        }
        let values = raw(l: lightness, c: max(chroma, 0), h: h).map { gamma(min(1, max(0, $0))) }
        return JarvisRGBA(red: values[0], green: values[1], blue: values[2])
    }
}

extension JarvisDesignTokens {
    /// Every colour token from `tokens.json`, per theme and mode, as `#rrggbb` or `#rrggbbaa`.
    /// Generated from `.agents/skills/jarvis-design/reference/project/tokens.json`; references such as `{line-strong}`
    /// are resolved. Regenerate rather than edit by hand.
    static let table: [String: [String: String]] = [
        "orange-dark": [
            "page": "#141211",
            "surface": "#1d1b19",
            "surface-raised": "#262421",
            "surface-sunken": "#0e0d0b",
            "ink": "#f4f1ef",
            "ink-muted": "#b5b0ac",
            "ink-faint": "#8f8b87",
            "line": "#f4f1ef1a",
            "line-strong": "#726e6a",
            "grid": "#f4f1ef12",
            "accent": "#ffb45c",
            "accent-ink": "#ffb45c",
            "on-accent": "#100d09",
            "accent-soft": "#ffb45c29",
            "accent-2": "#5f9ff9",
            "accent-2-ink": "#5f9ff9",
            "on-accent-2": "#100d09",
            "accent-2-soft": "#5f9ff929",
            "fill-control": "#f4f1ef0f",
            "fill-selected": "#f4f1ef1c",
            "fill-field": "#00000038",
            "data-1": "#d08829",
            "data-2": "#3170c6",
            "data-3": "#b6534e",
            "data-4": "#726e6a",
            "data-5": "#57b06e",
            "data-6": "#8f8b87",
            "track": "#f4f1ef17",
            "positive": "#67d283",
            "caution": "#f1bf4e",
            "critical": "#ff645f",
            "focus": "#ffb45c",
            "scrim": "#00000099",
        ],
        "orange-light": [
            "page": "#f7f5f4",
            "surface": "#ffffff",
            "surface-raised": "#ffffff",
            "surface-sunken": "#f0eeec",
            "ink": "#1d1a17",
            "ink-muted": "#56524d",
            "ink-faint": "#706b66",
            "line": "#1d1a171a",
            "line-strong": "#847f7a",
            "grid": "#1d1a1712",
            "accent": "#ba7406",
            "accent-ink": "#985f09",
            "on-accent": "#100d09",
            "accent-soft": "#ba74061f",
            "accent-2": "#4285e2",
            "accent-2-ink": "#286bc6",
            "on-accent-2": "#100d09",
            "accent-2-soft": "#4285e21f",
            "fill-control": "#1d1a170d",
            "fill-selected": "#1d1a171a",
            "fill-field": "#1d1a170a",
            "data-1": "#ba7406",
            "data-2": "#1053a8",
            "data-3": "#952d2c",
            "data-4": "#847f7a",
            "data-5": "#339852",
            "data-6": "#706b66",
            "track": "#1d1a1714",
            "positive": "#057836",
            "caution": "#926209",
            "critical": "#c2181d",
            "focus": "#985f09",
            "scrim": "#00000052",
        ],
        "red-dark": [
            "page": "#141212",
            "surface": "#1d1a1a",
            "surface-raised": "#272323",
            "surface-sunken": "#0f0d0c",
            "ink": "#f4f1f0",
            "ink-muted": "#b6afae",
            "ink-faint": "#918a89",
            "line": "#f4f1f01a",
            "line-strong": "#736d6c",
            "grid": "#f4f1f012",
            "accent": "#f66e5d",
            "accent-ink": "#f66e5d",
            "on-accent": "#110c0b",
            "accent-soft": "#f66e5d29",
            "accent-2": "#5f9ff9",
            "accent-2-ink": "#5f9ff9",
            "on-accent-2": "#110c0b",
            "accent-2-soft": "#5f9ff929",
            "fill-control": "#f4f1f00f",
            "fill-selected": "#f4f1f01c",
            "fill-field": "#00000038",
            "data-1": "#ec6d5d",
            "data-2": "#3170c6",
            "data-3": "#8f6b09",
            "data-4": "#736d6c",
            "data-5": "#52ab69",
            "data-6": "#918a89",
            "track": "#f4f1f017",
            "positive": "#67d283",
            "caution": "#f1bf4e",
            "critical": "#ff645f",
            "focus": "#f66e5d",
            "scrim": "#00000099",
        ],
        "red-light": [
            "page": "#f8f5f4",
            "surface": "#ffffff",
            "surface-raised": "#ffffff",
            "surface-sunken": "#f1eded",
            "ink": "#1e1918",
            "ink-muted": "#58514f",
            "ink-faint": "#716a68",
            "line": "#1e19181a",
            "line-strong": "#867e7d",
            "grid": "#1e191812",
            "accent": "#e24a3b",
            "accent-ink": "#ca3327",
            "on-accent": "#110c0b",
            "accent-soft": "#e24a3b1f",
            "accent-2": "#4285e2",
            "accent-2-ink": "#286bc6",
            "on-accent-2": "#110c0b",
            "accent-2-soft": "#4285e21f",
            "fill-control": "#1e19180d",
            "fill-selected": "#1e19181a",
            "fill-field": "#1e19180a",
            "data-1": "#d5594a",
            "data-2": "#1053a8",
            "data-3": "#886602",
            "data-4": "#867e7d",
            "data-5": "#339852",
            "data-6": "#716a68",
            "track": "#1e191814",
            "positive": "#057836",
            "caution": "#926209",
            "critical": "#c2181d",
            "focus": "#ca3327",
            "scrim": "#00000052",
        ],
        "teal-dark": [
            "page": "#111312",
            "surface": "#191c1b",
            "surface-raised": "#222524",
            "surface-sunken": "#0c0e0d",
            "ink": "#eff3f1",
            "ink-muted": "#acb3b0",
            "ink-faint": "#888e8b",
            "line": "#eff3f11a",
            "line-strong": "#6a706e",
            "grid": "#eff3f112",
            "accent": "#14cba5",
            "accent-ink": "#14cba5",
            "on-accent": "#090f0d",
            "accent-soft": "#14cba529",
            "accent-2": "#f0b24f",
            "accent-2-ink": "#f0b24f",
            "on-accent-2": "#090f0d",
            "accent-2-soft": "#f0b24f29",
            "fill-control": "#eff3f10f",
            "fill-selected": "#eff3f11c",
            "fill-field": "#00000038",
            "data-1": "#0cb391",
            "data-2": "#976702",
            "data-3": "#3772bb",
            "data-4": "#6a706e",
            "data-5": "#c5605a",
            "data-6": "#888e8b",
            "track": "#eff3f117",
            "positive": "#67d283",
            "caution": "#f1bf4e",
            "critical": "#ff645f",
            "focus": "#14cba5",
            "scrim": "#00000099",
        ],
        "teal-light": [
            "page": "#f4f6f5",
            "surface": "#ffffff",
            "surface-raised": "#ffffff",
            "surface-sunken": "#ecefee",
            "ink": "#171c1a",
            "ink-muted": "#4d5452",
            "ink-faint": "#666e6b",
            "line": "#171c1a1a",
            "line-strong": "#7b827f",
            "grid": "#171c1a12",
            "accent": "#069b7d",
            "accent-ink": "#0c7b63",
            "on-accent": "#090f0d",
            "accent-soft": "#069b7d1f",
            "accent-2": "#b27902",
            "accent-2-ink": "#916308",
            "on-accent-2": "#090f0d",
            "accent-2-soft": "#b279021f",
            "fill-control": "#171c1a0d",
            "fill-selected": "#171c1a1a",
            "fill-field": "#171c1a0a",
            "data-1": "#11977b",
            "data-2": "#8f6205",
            "data-3": "#0f55a2",
            "data-4": "#7b827f",
            "data-5": "#952d2c",
            "data-6": "#666e6b",
            "track": "#171c1a14",
            "positive": "#057836",
            "caution": "#926209",
            "critical": "#c2181d",
            "focus": "#0c7b63",
            "scrim": "#00000052",
        ],
        "blue-dark": [
            "page": "#121314",
            "surface": "#1a1b1d",
            "surface-raised": "#232527",
            "surface-sunken": "#0c0d0f",
            "ink": "#f0f2f4",
            "ink-muted": "#aeb1b6",
            "ink-faint": "#898c91",
            "line": "#f0f2f41a",
            "line-strong": "#6c6f73",
            "grid": "#f0f2f412",
            "accent": "#629dfd",
            "accent-ink": "#629dfd",
            "on-accent": "#0b0d12",
            "accent-soft": "#629dfd29",
            "accent-2": "#ffb45c",
            "accent-2-ink": "#ffb45c",
            "on-accent-2": "#0b0d12",
            "accent-2-soft": "#ffb45c29",
            "fill-control": "#f0f2f40f",
            "fill-selected": "#f0f2f41c",
            "fill-field": "#00000038",
            "data-1": "#5e99f8",
            "data-2": "#9e6203",
            "data-3": "#52ab69",
            "data-4": "#6c6f73",
            "data-5": "#b6534e",
            "data-6": "#898c91",
            "track": "#f0f2f417",
            "positive": "#67d283",
            "caution": "#f1bf4e",
            "critical": "#ff645f",
            "focus": "#629dfd",
            "scrim": "#00000099",
        ],
        "blue-light": [
            "page": "#f4f6f8",
            "surface": "#ffffff",
            "surface-raised": "#ffffff",
            "surface-sunken": "#edeef1",
            "ink": "#181b1e",
            "ink-muted": "#4f5358",
            "ink-faint": "#686c72",
            "line": "#181b1e1a",
            "line-strong": "#7d8086",
            "grid": "#181b1e12",
            "accent": "#3e82f0",
            "accent-ink": "#2367d3",
            "on-accent": "#0b0d12",
            "accent-soft": "#3e82f01f",
            "accent-2": "#ba7406",
            "accent-2-ink": "#985f09",
            "on-accent-2": "#0b0d12",
            "accent-2-soft": "#ba74061f",
            "fill-control": "#181b1e0d",
            "fill-selected": "#181b1e1a",
            "fill-field": "#181b1e0a",
            "data-1": "#4884e5",
            "data-2": "#855200",
            "data-3": "#d2645e",
            "data-4": "#7d8086",
            "data-5": "#03692e",
            "data-6": "#686c72",
            "track": "#181b1e14",
            "positive": "#057836",
            "caution": "#926209",
            "critical": "#c2181d",
            "focus": "#2367d3",
            "scrim": "#00000052",
        ],
    ]
}
