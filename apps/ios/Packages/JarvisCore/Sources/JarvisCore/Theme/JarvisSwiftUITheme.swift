#if canImport(SwiftUI)
import SwiftUI

/// SwiftUI-facing values derived from the platform-independent specification.
public struct JarvisSwiftUITheme: Sendable {
    public struct Spacing: Sendable {
        public let xSmall: CGFloat
        public let xxSmall: CGFloat
        public let compact: CGFloat
        public let small: CGFloat
        public let medium: CGFloat
        public let large: CGFloat
        public let xLarge: CGFloat
        public let xxLarge: CGFloat
        public let xxxLarge: CGFloat
        public let listRowVertical: CGFloat
        public let watchCardInset: CGFloat
    }

    public struct Radius: Sendable {
        public let tiny: CGFloat
        public let control: CGFloat
        public let card: CGFloat
        public let surface: CGFloat
        public let pill: CGFloat
    }

    public struct Size: Sendable {
        public let touchTarget: CGFloat
        public let icon: CGFloat
        public let statMinimumWidth: CGFloat
        public let skeletonLineHeight: CGFloat
        public let skeletonHeroHeight: CGFloat
        public let compactChartHeight: CGFloat
    }

    public struct Typography: Sendable {
        public let caption: CGFloat
        public let small: CGFloat
        public let body: CGFloat
        public let subsection: CGFloat
        public let lead: CGFloat
        public let subheading: CGFloat
        public let title: CGFloat
    }

    public struct Motion: Sendable {
        public let short: TimeInterval
        public let standard: TimeInterval
        public let long: TimeInterval
        public let scale: Double
    }

    public struct Material: Sendable {
        public let darkFillOpacity: Double
        public let lightFillOpacity: Double
        public let darkSolidFallback: Color
        public let lightSolidFallback: Color
        public let watchSolidFallback: Color
    }

    public struct Colors: Sendable {
        public let pageDark: Color
        public let pageLight: Color
        public let primaryAccentDark: Color
        public let secondaryAccentDark: Color
        public let textDark: Color
        public let textLight: Color
    }

    public let spacing: Spacing
    public let radius: Radius
    public let size: Size
    public let typography: Typography
    public let motion: Motion
    public let material: Material
    public let colors: Colors
    public let densityScale: CGFloat
    public let radiusScale: CGFloat

    public static let baseline = JarvisSwiftUITheme(spec: .baseline)

    public init(spec: JarvisThemeSpec = .baseline, profile: JarvisThemeProfile = .init()) {
        self.init(resolved: JarvisResolvedTheme(spec: spec, profile: profile))
    }

    public init(resolved spec: JarvisResolvedTheme) {
        densityScale = CGFloat(spec.densityScale)
        radiusScale = CGFloat(spec.radiusScale)
        spacing = .init(
            xSmall: CGFloat(spec.spacing.xSmall), xxSmall: CGFloat(spec.spacing.xxSmall), compact: CGFloat(spec.spacing.compact),
            small: CGFloat(spec.spacing.small), medium: CGFloat(spec.spacing.medium),
            large: CGFloat(spec.spacing.large), xLarge: CGFloat(spec.spacing.xLarge), xxLarge: CGFloat(spec.spacing.xxLarge),
            xxxLarge: CGFloat(spec.spacing.xxxLarge), listRowVertical: CGFloat(spec.spacing.listRowVertical),
            watchCardInset: CGFloat(spec.spacing.watchCardInset)
        )
        radius = .init(tiny: CGFloat(spec.radius.tiny), control: CGFloat(spec.radius.control), card: CGFloat(spec.radius.card),
                       surface: CGFloat(spec.radius.surface), pill: CGFloat(spec.radius.pill))
        size = .init(touchTarget: CGFloat(spec.size.touchTarget), icon: CGFloat(spec.size.icon),
                     statMinimumWidth: CGFloat(spec.size.statMinimumWidth),
                     skeletonLineHeight: CGFloat(spec.size.skeletonLineHeight),
                     skeletonHeroHeight: CGFloat(spec.size.skeletonHeroHeight),
                     compactChartHeight: CGFloat(spec.size.compactChartHeight))
        typography = .init(caption: CGFloat(spec.typography.caption), small: CGFloat(spec.typography.small),
                           body: CGFloat(spec.typography.body), subsection: CGFloat(spec.typography.subsection),
                           lead: CGFloat(spec.typography.lead), subheading: CGFloat(spec.typography.subheading),
                           title: CGFloat(spec.typography.title))
        motion = .init(short: spec.motion.short, standard: spec.motion.standard,
                       long: spec.motion.long, scale: spec.motion.scale)
        material = .init(darkFillOpacity: spec.material.darkFillOpacity,
                         lightFillOpacity: spec.material.lightFillOpacity,
                         darkSolidFallback: spec.material.darkSolidFallback.color,
                         lightSolidFallback: spec.material.lightSolidFallback.color,
                         watchSolidFallback: spec.material.watchSolidFallback.color)
        colors = .init(pageDark: spec.colors.pageDark.color, pageLight: spec.colors.pageLight.color,
                       primaryAccentDark: spec.colors.primaryAccentDark.color,
                       secondaryAccentDark: spec.colors.secondaryAccentDark.color,
                       textDark: spec.colors.textDark.color, textLight: spec.colors.textLight.color)
    }
}

/// The native text hierarchy applied consistently over Jarvis surfaces.
public enum JarvisTextTone {
    case primary, secondary, tertiary

    /// Secondary text used for low emphasis chart markers, preserving the existing half-opacity treatment.
    public static var mutedSecondary: Color { Color.secondary.opacity(0.5) }

    public var style: HierarchicalShapeStyle {
        switch self {
        case .primary: .primary
        case .secondary: .secondary
        case .tertiary: .tertiary
        }
    }
}

/// Shared palette and area fill for generated charts in Chat and Workspaces.
public enum JarvisChartStyle {
    public static let areaOpacity = 0.16

    public static var seriesColors: [Color] {
        let selection = JarvisPalette.shared.selection
        return [selection.primaryColor, selection.secondaryColor, .green, .pink, .purple]
    }
}

/// Native semantic status treatments across Apple surfaces.
public enum JarvisStatusRole {
    case running, attention, success, failure
    case destructive, overdue, highPriority, disconnected

    public var color: Color {
        switch self {
        case .running: .orange
        case .attention: .yellow
        case .success: .green
        case .failure: .red
        case .destructive, .overdue, .highPriority: .red
        case .disconnected: .orange
        }
    }
}

private extension JarvisThemeSpec.RGB {
    var color: Color { Color(red: red, green: green, blue: blue) }
}

private struct JarvisThemeProfileKey: EnvironmentKey {
    struct Value: Sendable, Equatable {
        let profile: JarvisThemeProfile
        let theme: JarvisSwiftUITheme

        init(profile: JarvisThemeProfile) {
            self.profile = profile
            theme = profile == JarvisThemeProfile() ? .baseline : JarvisSwiftUITheme(profile: profile)
        }

        static func == (lhs: Self, rhs: Self) -> Bool {
            lhs.profile == rhs.profile
        }
    }

    static let defaultValue = Value(profile: JarvisThemeProfile())
}

public extension EnvironmentValues {
    var jarvisThemeProfile: JarvisThemeProfile {
        get { self[JarvisThemeProfileKey.self].profile }
        set { self[JarvisThemeProfileKey.self] = .init(profile: newValue) }
    }

    var jarvisTheme: JarvisSwiftUITheme {
        self[JarvisThemeProfileKey.self].theme
    }
}

public enum JarvisSpacingRole: Sendable {
    case xxSmall, xSmall, compact, small, medium, large, xLarge, xxLarge, xxxLarge, listRowVertical

    func resolve(_ spacing: JarvisSwiftUITheme.Spacing) -> CGFloat {
        switch self {
        case .xxSmall: spacing.xxSmall
        case .xSmall: spacing.xSmall
        case .compact: spacing.compact
        case .small: spacing.small
        case .medium: spacing.medium
        case .large: spacing.large
        case .xLarge: spacing.xLarge
        case .xxLarge: spacing.xxLarge
        case .xxxLarge: spacing.xxxLarge
        case .listRowVertical: spacing.listRowVertical
        }
    }
}

public struct JarvisThemeVStack<Content: View>: View {
    @Environment(\.jarvisTheme) private var theme
    private let alignment: HorizontalAlignment
    private let spacing: JarvisSpacingRole?
    private let content: Content

    public init(alignment: HorizontalAlignment = .center, spacing: JarvisSpacingRole? = nil,
         @ViewBuilder content: () -> Content) {
        self.alignment = alignment
        self.spacing = spacing
        self.content = content()
    }

    public var body: some View {
        VStack(alignment: alignment, spacing: spacing.map { $0.resolve(theme.spacing) }) { content }
    }
}

public struct JarvisThemeHStack<Content: View>: View {
    @Environment(\.jarvisTheme) private var theme
    private let alignment: VerticalAlignment
    private let spacing: JarvisSpacingRole?
    private let content: Content

    public init(alignment: VerticalAlignment = .center, spacing: JarvisSpacingRole? = nil,
         @ViewBuilder content: () -> Content) {
        self.alignment = alignment
        self.spacing = spacing
        self.content = content()
    }

    public var body: some View {
        HStack(alignment: alignment, spacing: spacing.map { $0.resolve(theme.spacing) }) { content }
    }
}

private struct JarvisThemePadding: ViewModifier {
    @Environment(\.jarvisTheme) private var theme
    let edges: Edge.Set
    let role: JarvisSpacingRole

    func body(content: Content) -> some View {
        content.padding(edges, role.resolve(theme.spacing))
    }
}

public extension View {
    func jarvisPadding(_ role: JarvisSpacingRole) -> some View {
        modifier(JarvisThemePadding(edges: .all, role: role))
    }

    func jarvisPadding(_ edges: Edge.Set, _ role: JarvisSpacingRole) -> some View {
        modifier(JarvisThemePadding(edges: edges, role: role))
    }

    /// Scales a feature-local inset with the shared density preference.
    func jarvisThemePadding(_ edges: Edge.Set = .all, points: CGFloat) -> some View {
        modifier(JarvisThemeMetricPadding(edges: edges, points: points))
    }

    func jarvisThemePadding(_ points: CGFloat) -> some View {
        modifier(JarvisThemeMetricPadding(edges: .all, points: points))
    }

    func jarvisThemePadding(_ edges: Edge.Set, _ points: CGFloat) -> some View {
        modifier(JarvisThemeMetricPadding(edges: edges, points: points))
    }

    /// Scales feature-local fixed geometry with the shared density preference.
    func jarvisThemeFrame(
        width: CGFloat? = nil,
        height: CGFloat? = nil,
        minWidth: CGFloat? = nil,
        maxWidth: CGFloat? = nil,
        minHeight: CGFloat? = nil,
        maxHeight: CGFloat? = nil,
        alignment: Alignment = .center
    ) -> some View {
        modifier(JarvisThemeMetricFrame(width: width, height: height, minWidth: minWidth,
                                        maxWidth: maxWidth, minHeight: minHeight,
                                        maxHeight: maxHeight, alignment: alignment))
    }

    /// Keeps existing compact labels legible while allowing Dynamic Type to enlarge them.
    func jarvisThemeFont(
        points: CGFloat,
        weight: Font.Weight = .regular,
        design: Font.Design = .default,
        relativeTo style: Font.TextStyle = .body
    ) -> some View {
        modifier(JarvisThemeFont(points: points, weight: weight, design: design, relativeTo: style))
    }
}

private struct JarvisThemeFont: ViewModifier {
    @ScaledMetric private var points: CGFloat
    let weight: Font.Weight
    let design: Font.Design

    init(points: CGFloat, weight: Font.Weight, design: Font.Design, relativeTo style: Font.TextStyle) {
        _points = ScaledMetric(wrappedValue: points, relativeTo: style)
        self.weight = weight
        self.design = design
    }

    func body(content: Content) -> some View {
        content.font(.system(size: points, weight: weight, design: design))
    }
}

private struct JarvisThemeMetricPadding: ViewModifier {
    @Environment(\.jarvisTheme) private var theme
    let edges: Edge.Set
    let points: CGFloat

    func body(content: Content) -> some View {
        content.padding(edges, points * theme.densityScale)
    }
}

private struct JarvisThemeMetricFrame: ViewModifier {
    @Environment(\.jarvisTheme) private var theme
    let width: CGFloat?
    let height: CGFloat?
    let minWidth: CGFloat?
    let maxWidth: CGFloat?
    let minHeight: CGFloat?
    let maxHeight: CGFloat?
    let alignment: Alignment

    private func scaled(_ value: CGFloat?, keepsTouchTarget: Bool = false) -> CGFloat? {
        value.map { points in
            let scaledPoints = points * theme.densityScale
            return keepsTouchTarget && points >= theme.size.touchTarget
                ? max(theme.size.touchTarget, scaledPoints)
                : scaledPoints
        }
    }

    func body(content: Content) -> some View {
        let exactWidth = scaled(width, keepsTouchTarget: true)
        let exactHeight = scaled(height, keepsTouchTarget: true)
        return content.frame(
            minWidth: exactWidth ?? scaled(minWidth, keepsTouchTarget: true),
            idealWidth: exactWidth,
            maxWidth: exactWidth ?? scaled(maxWidth),
            minHeight: exactHeight ?? scaled(minHeight, keepsTouchTarget: true),
            idealHeight: exactHeight,
            maxHeight: exactHeight ?? scaled(maxHeight),
            alignment: alignment
        )
    }
}

public struct JarvisThemeRoundedRectangle: InsettableShape {
    @Environment(\.jarvisTheme) private var theme
    private var radius: CGFloat
    private var insetAmount: CGFloat = 0
    private let style: RoundedCornerStyle

    public init(cornerRadius: CGFloat, style: RoundedCornerStyle = .continuous) {
        radius = cornerRadius
        self.style = style
    }

    public var animatableData: CGFloat {
        get { radius }
        set { radius = newValue }
    }

    public func inset(by amount: CGFloat) -> some InsettableShape {
        var copy = self
        copy.insetAmount += amount
        return copy
    }

    public func path(in rect: CGRect) -> Path {
        RoundedRectangle(cornerRadius: radius * theme.radiusScale, style: style)
            .inset(by: insetAmount)
            .path(in: rect)
    }
}

public extension View {
    /// Loads the latest profile from the shared App Group for extension and widget entry roots.
    func jarvisSharedThemeProfile() -> some View {
        environment(\.jarvisThemeProfile, JarvisSharedThemeProfile.load())
    }

    func jarvisHaptics<T: Equatable>(_ feedback: SensoryFeedback, trigger: T) -> some View {
        sensoryFeedback(feedback, trigger: trigger)
    }

    func jarvisHaptics<T: Equatable>(_ feedback: SensoryFeedback, trigger: T,
                                     condition: @escaping (T, T) -> Bool) -> some View {
        sensoryFeedback(feedback, trigger: trigger, condition: condition)
    }

    func jarvisAnimation<Value: Equatable>(_ animation: Animation?, value: Value) -> some View {
        modifier(JarvisMotionAnimation(animation: animation, value: value))
    }
}

private struct JarvisMotionAnimation<Value: Equatable>: ViewModifier {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.jarvisTheme) private var theme
    let animation: Animation?
    let value: Value

    func body(content: Content) -> some View {
        content.animation(JarvisMotion.resolved(animation, profileScale: theme.motion.scale,
                                                reduceMotion: reduceMotion), value: value)
    }
}

public enum JarvisMotion {
    public static func resolved(_ animation: Animation?, profileScale: Double, reduceMotion: Bool) -> Animation? {
        guard let animation, let scale = duration(1, profileScale: profileScale, reduceMotion: reduceMotion) else {
            return nil
        }
        return scale == 1 ? animation : animation.speed(1 / scale)
    }

    public static func duration(_ base: TimeInterval, profileScale: Double, reduceMotion: Bool) -> TimeInterval? {
        guard !reduceMotion, profileScale > 0 else { return nil }
        return base * min(2, max(0, profileScale.isFinite ? profileScale : 1))
    }

    public static func animate(_ animation: Animation?, profileScale: Double, reduceMotion: Bool,
                               changes: () -> Void) {
        withAnimation(resolved(animation, profileScale: profileScale, reduceMotion: reduceMotion), changes)
    }
}

public extension JarvisSwiftUITheme.Motion {
    /// OS Reduce Motion always disables optional animation. A zero profile scale does the same.
    func duration(_ base: TimeInterval, reduceMotion: Bool) -> TimeInterval? {
        guard !reduceMotion, scale > 0 else { return nil }
        return base * scale
    }
}
#endif
