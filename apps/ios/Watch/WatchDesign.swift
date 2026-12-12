import JarvisCore
import SwiftUI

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
/// Shared production artwork; the DEBUG screen shows it at circular accessory size.
struct WatchLogLiftComplicationView: View {
    var body: some View {
        WatchGlyph(kind: .logLift).padding(5).frame(maxWidth: .infinity, maxHeight: .infinity)
            .accessibilityElement(children: .ignore).accessibilityLabel("Log lift")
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
