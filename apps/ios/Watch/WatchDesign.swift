import JarvisCore
import SwiftUI

/// Neutral dark smoked glass for floating Watch controls. Reduce Transparency swaps the blur for a solid fill.
struct WatchGlass<S: Shape>: ViewModifier {
    var shape: S
    @Environment(\.jarvisTheme) private var theme

    func body(content: Content) -> some View {
        content.background {
            JarvisMaterialSurface(in: shape, style: .control, tint: .black.opacity(0.40), solid: theme.material.watchSolidFallback)
        }
    }
}
extension View {
    func watchGlass<S: Shape>(in shape: S) -> some View { modifier(WatchGlass(shape: shape)) }
}
/// Round glass icon button with an accent symbol and a native-size hit target.
struct WatchIconButton: View {
    @Environment(\.jarvisTheme) private var theme
    var systemName: String
    var label: String
    var action: () -> Void
    var body: some View {
        Button(action: action) {
            JarvisIcon(systemName: systemName).font(.system(size: theme.typography.subsection, weight: .semibold))
                .foregroundStyle(JarvisPalette.shared.primaryDarkColor)
                .frame(width: theme.size.touchTarget, height: theme.size.touchTarget).watchGlass(in: Circle()).contentShape(Circle())
        }.buttonStyle(.plain).accessibilityLabel(label)
    }
}
/// Glass capsule button with an icon and a label; the label drops out at accessibility text sizes so the icon keeps a native hit target.
struct WatchLabelledButton: View {
    var title: String
    var systemName: String
    var tint: Color?
    var action: () -> Void
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.jarvisTheme) private var theme
    var body: some View {
        Button(action: action) {
            HStack(spacing: 5) {
                JarvisIcon(systemName: systemName).font(.system(size: theme.typography.body, weight: .semibold))
                if !typeSize.isAccessibilitySize {
                    Text(title).font(.system(.footnote, design: .rounded, weight: .semibold)).lineLimit(1).minimumScaleFactor(0.8)
                }
            }
            .foregroundStyle(tint ?? JarvisPalette.shared.primaryDarkColor)
            .frame(maxWidth: .infinity, minHeight: theme.size.touchTarget).watchGlass(in: Capsule()).contentShape(Capsule())
        }.buttonStyle(.plain).accessibilityLabel(title)
    }
}
/// Soft black scrim that keeps floating controls readable over scrolling text; solid when transparency is reduced.
struct WatchEdgeFade: View {
    var edge: VerticalEdge
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    var body: some View {
        LinearGradient(colors: [.black.opacity(reduceTransparency ? 1 : 0), .black.opacity(reduceTransparency ? 1 : 0.88)],
                       startPoint: edge == .bottom ? .top : .bottom, endPoint: edge == .bottom ? .bottom : .top)
            .allowsHitTesting(false).accessibilityHidden(true)
    }
}
struct WatchSurface: ViewModifier {
    @Environment(\.jarvisTheme) private var theme
    var radius: CGFloat? = nil
    func body(content: Content) -> some View {
        content.background {
            let scaledRadius = radius.map { $0 * theme.radius.surface / JarvisSwiftUITheme.baseline.radius.surface }
                ?? theme.radius.card
            JarvisMaterialSurface(in: RoundedRectangle(cornerRadius: scaledRadius, style: .continuous),
                                  style: .card, tint: theme.material.watchSolidFallback,
                                  solid: theme.material.watchSolidFallback)
        }
    }
}
/// The Jarvis orb on the Watch: the shared cognitive lattice from JarvisCore. Still unless a voice session is live,
/// so a glyph in a list or complication costs no animation.
struct WatchOrb: View {
    var activity: JarvisOrbActivity = .calm
    var isAnimated = false
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        JarvisLatticeOrbView(activity: activity, isStatic: !isAnimated || theme.motion.scale == 0)
            .aspectRatio(1, contentMode: .fit)
            .clipShape(Circle())
            .accessibilityHidden(true)
    }
}
struct WatchGlyph: View {
    enum Kind { case voice, dictate, chat, tasks, factory, logLift }
    var kind: Kind
    var body: some View {
        Group {
            switch kind {
            case .voice: WatchOrb()
            case .dictate:
                JarvisThemeHStack(spacing: .xxSmall) {
                    WatchMiniWave()
                    JarvisIconName.micFill.image.resizable().scaledToFit().frame(width: 12)
                    WatchMiniWave()
                }
            case .chat: JarvisIconName.ellipsisBubble.image.resizable().scaledToFit()
            case .tasks: JarvisIconName.checklist.image.resizable().scaledToFit()
            case .factory: JarvisIconName.chevronLeftForwardslashChevronRight.image.resizable().scaledToFit()
            case .logLift:
                JarvisThemeVStack(spacing: .xxSmall) {
                    JarvisIcon(.plus).font(.system(size: 12, weight: .semibold))
                    JarvisIcon(.dumbbellFill).font(.system(size: 18, weight: .semibold))
                }.frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }.foregroundStyle(JarvisPalette.shared.primaryDarkColor).accessibilityHidden(true)
    }
}
struct JarvisWatchAction: View {
    @Environment(\.jarvisTheme) private var theme
    var title: String
    var kind: WatchGlyph.Kind
    var action: () -> Void
    var body: some View {
        Button(action: action) {
            JarvisThemeHStack(spacing: .medium) {
                WatchGlyph(kind: kind).frame(width: 34, height: 26)
                Text(title).font(.system(.body, design: .rounded, weight: .semibold))
                Spacer(minLength: 0)
            }.padding(.horizontal, 14).frame(minHeight: theme.size.touchTarget).modifier(WatchSurface())
        }.buttonStyle(.plain).accessibilityLabel(title)
    }
}

/// Shared production artwork; the DEBUG screen shows it at circular accessory size.
struct WatchLogLiftComplicationView: View {
    var body: some View {
        WatchGlyph(kind: .logLift).padding(5).frame(maxWidth: .infinity, maxHeight: .infinity)
            .accessibilityElement(children: .ignore).accessibilityLabel("Log lift")
    }
}

struct WatchPrimaryAction: View {
    @Environment(\.jarvisTheme) private var theme
    var title: String
    var action: () -> Void
    var body: some View {
        Button(action: action) {
            Text(title).font(.system(.body, design: .rounded, weight: .semibold))
                .frame(maxWidth: .infinity, minHeight: theme.size.touchTarget)
        }.buttonStyle(.borderedProminent).tint(JarvisPalette.shared.primaryDarkColor).foregroundStyle(.black)
    }
}

private struct WatchMiniWave: View {
    private let heights: [CGFloat] = [3, 8, 14, 8, 3]
    var body: some View {
        HStack(spacing: 1) {
            ForEach(heights.indices, id: \.self) { i in Capsule().frame(width: 1, height: heights[i]) }
        }.frame(width: 9, height: 14)
    }
}
