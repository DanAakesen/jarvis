import JarvisCore
import SwiftUI

// One loading rule on iPhone (#2424, the owner's decision of 11 December, as on the desktop in #2461):
// 1. The first time a card or section opens, the missing part is drawn in the shape of what is coming and breathes
//    quietly (an opacity pulse of about 1.5 s); values already known show at once.
// 2. Every later refresh keeps the old data on screen, dimmed, with a thin accent line running along its top.
// 3. No "Loading…" text rows: text appears only after about 5 s ("Still loading…") or on failure, in the body.
// 5. Reduce Motion: no pulse and no running line; the placeholders and the dimmed state stay.

/// The quiet opacity pulse of a placeholder. Still with Reduce Motion, offscreen and in the background.
struct JarvisBreathing: ViewModifier {
    var forceStill = false
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.scenePhase) private var scenePhase
    @State private var visible = false

    func body(content: Content) -> some View {
        Group {
            if forceStill || reduceMotion || theme.motion.scale == 0 || !visible || scenePhase != .active {
                content
            } else {
                TimelineView(.animation(minimumInterval: 1.0 / 30)) { timeline in
                    let period = 1.5 / min(2, max(0.05, theme.motion.scale))
                    let phase = timeline.date.timeIntervalSinceReferenceDate
                        .truncatingRemainder(dividingBy: period) / period
                    content.opacity(0.7 + 0.3 * cos(phase * 2 * .pi))
                }
            }
        }
        .onAppear { visible = true }
        .onDisappear { visible = false }
    }
}

extension View {
    func jarvisBreathing(forceStill: Bool = false) -> some View {
        modifier(JarvisBreathing(forceStill: forceStill))
    }

    /// Rule 2: a refresh keeps what is shown, dimmed, with the thin accent line along its top while it fetches.
    func jarvisRefreshing(_ isRefreshing: Bool) -> some View {
        opacity(isRefreshing ? 0.7 : 1)
            .overlay(alignment: .top) {
                if isRefreshing { JarvisRefreshLine() }
            }
    }
}

/// The thin accent line of a refresh: a short segment running across, about 2 pt high. Hidden with Reduce Motion.
struct JarvisRefreshLine: View {
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.jarvisDesign) private var design
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    private let thickness: CGFloat = 2

    var body: some View {
        if !reduceMotion && theme.motion.scale > 0 {
            TimelineView(.animation(minimumInterval: 1.0 / 30)) { timeline in
                GeometryReader { geometry in
                    let period = 1.2 / min(2, max(0.05, theme.motion.scale))
                    let phase = timeline.date.timeIntervalSinceReferenceDate
                        .truncatingRemainder(dividingBy: period) / period
                    Capsule()
                        .fill(design.palette.accent)
                        .frame(width: geometry.size.width * 0.3, height: thickness)
                        .offset(x: geometry.size.width * (phase * 1.3 - 0.3))
                }
            }
            .frame(height: thickness)
            .clipped()
            .allowsHitTesting(false)
            .accessibilityHidden(true)
        }
    }
}

/// What is coming, drawn in its shape.
enum JarvisPlaceholderShape {
    /// List rows, each a dot and two bars.
    case rows(Int)
    /// A chart: gridlines and a line.
    case chart
    /// Stat tiles: a value and a label each.
    case tiles(Int)
    /// Lines of text, the last one shorter.
    case text(Int)
    /// One block, for a picture, a page or a graph.
    case block
}

/// Rule 1 and 3 in one component: the shaped placeholder, "Still loading…" after about 5 s, and one announcement for
/// VoiceOver in place of the shapes.
struct JarvisLoadingPlaceholder: View {
    var shape: JarvisPlaceholderShape = .rows(3)
    /// What is loading, read by VoiceOver; never drawn.
    var label: String?
    /// Keeps the page margin when the placeholder stands in for a whole page or sheet body.
    var isInset = false
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.jarvisDesign) private var design
    @State private var isSlow = false
    private let hairline: CGFloat = 1

    var body: some View {
        JarvisThemeVStack(alignment: .leading, spacing: .medium) {
            shapeView.jarvisBreathing()
            if isSlow {
                Text("Still loading…")
                    .jarvisType(.caption)
                    .foregroundStyle(design.palette.inkMuted)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .jarvisPadding(isInset ? .all : [], .large)
        .allowsHitTesting(false)
        .task {
            try? await Task.sleep(for: .seconds(5))
            if !Task.isCancelled { isSlow = true }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(isSlow ? "Still loading" : (label ?? "Loading"))
        .accessibilityIdentifier("jarvis.loading")
    }

    @ViewBuilder
    private var shapeView: some View {
        let palette = design.palette
        let unit = theme.size.statMinimumWidth
        switch shape {
        case .rows(let count):
            JarvisThemeVStack(alignment: .leading, spacing: .medium) {
                ForEach(0..<max(1, count), id: \.self) { index in
                    HStack(alignment: .center, spacing: theme.spacing.small) {
                        Circle().fill(palette.track).frame(width: theme.spacing.small, height: theme.spacing.small)
                        JarvisThemeVStack(alignment: .leading, spacing: .xSmall) {
                            bar(width: index % 2 == 0 ? unit * 2.4 : unit * 1.9)
                            bar(width: unit * 1.3, height: theme.size.skeletonLineHeight * 0.75)
                        }
                    }
                }
            }
        case .chart:
            ZStack(alignment: .bottomLeading) {
                VStack(spacing: 0) {
                    ForEach(0..<3, id: \.self) { _ in
                        Spacer(minLength: 0)
                        Rectangle().fill(palette.track).frame(height: hairline)
                    }
                }
                ChartLinePlaceholder().stroke(palette.track, lineWidth: theme.spacing.xxSmall)
            }
            .frame(height: theme.size.skeletonHeroHeight)
        case .tiles(let count):
            HStack(alignment: .top, spacing: theme.spacing.medium) {
                ForEach(0..<max(1, count), id: \.self) { _ in
                    JarvisThemeVStack(alignment: .leading, spacing: .xSmall) {
                        bar(width: unit * 0.8, height: theme.size.skeletonLineHeight * 1.6)
                        bar(width: unit * 0.6, height: theme.size.skeletonLineHeight * 0.75)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
        case .text(let lines):
            JarvisThemeVStack(alignment: .leading, spacing: .small) {
                ForEach(0..<max(1, lines), id: \.self) { index in
                    if index == max(1, lines) - 1 {
                        bar(width: unit * 1.8)
                    } else {
                        bar(width: nil)
                    }
                }
            }
        case .block:
            RoundedRectangle(cornerRadius: theme.radius.card, style: .continuous)
                .fill(palette.track)
                .frame(maxWidth: .infinity)
                .frame(height: theme.size.skeletonHeroHeight)
        }
    }

    private func bar(width: CGFloat?, height: CGFloat? = nil) -> some View {
        RoundedRectangle(cornerRadius: theme.radius.tiny, style: .continuous)
            .fill(design.palette.track)
            .frame(width: width, height: height ?? theme.size.skeletonLineHeight)
            .frame(maxWidth: width == nil ? .infinity : nil, alignment: .leading)
    }
}

/// A gentle line across the chart placeholder.
private struct ChartLinePlaceholder: Shape {
    func path(in rect: CGRect) -> Path {
        let points: [CGFloat] = [0.62, 0.48, 0.55, 0.34, 0.42, 0.28, 0.36]
        var path = Path()
        for (index, value) in points.enumerated() {
            let point = CGPoint(
                x: rect.minX + rect.width * CGFloat(index) / CGFloat(points.count - 1),
                y: rect.minY + rect.height * value
            )
            if index == 0 { path.move(to: point) } else { path.addLine(to: point) }
        }
        return path
    }
}
