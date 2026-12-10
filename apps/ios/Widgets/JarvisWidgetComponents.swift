import JarvisCore
import SwiftUI
import UIKit
import WidgetKit

/// Widgets share the design palette. Factory phases keep their status colours.
enum JarvisWidgetPalette {
    static var lift: Color { JarvisWidgetTone.data1 }
    static var run: Color { JarvisWidgetTone.data2 }
    static var secondaryAccent: Color { JarvisWidgetTone.data2 }
    static var secondaryText: Color { JarvisWidgetTone.inkMuted }

    static func status(_ status: JarvisFactoryWidgetData.Status) -> Color {
        switch status {
        case .running: JarvisWidgetTone.data2
        case .awaiting: JarvisWidgetTone.accent
        case .review: JarvisWidgetTone.inkFaint
        case .failed: JarvisWidgetTone.critical
        }
    }
}

private struct JarvisWidgetStaleAppearance: ViewModifier {
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.widgetRenderingMode) private var renderingMode
    let isStale: Bool

    func body(content: Content) -> some View {
        // Keep cached content legible on a light widget surface.
        content.opacity(isStale && (colorScheme == .dark || renderingMode != .fullColor) ? 0.55 : 1)
    }
}

/// Loading, empty, error and offline: a bare symbol and one line, never a spinner.
struct JarvisWidgetMessage: View {
    let symbol: String
    let text: String

    var body: some View {
        JarvisThemeVStack(spacing: .compact) {
            JarvisIcon(systemName: symbol)
                .font(JarvisWidgetType.text(18))
                .foregroundStyle(JarvisWidgetPalette.secondaryText)
                .accessibilityHidden(true)
            Text(text)
                .font(JarvisWidgetType.text(12))
                .foregroundStyle(JarvisWidgetPalette.secondaryText)
                .multilineTextAlignment(.center)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .accessibilityElement(children: .combine)
    }
}

/// Draws the non-content states of one topic, or the content closure for data.
struct JarvisWidgetStateView<Value: Equatable & Sendable, Content: View>: View {
    let state: JarvisWidgetViewState<Value>
    let language: JarvisAppLanguage
    let emptyCopy: JarvisWidgetCopy
    /// Loading draws this many skeleton rows instead of the message line; zero keeps the message.
    var skeletonRows = 0
    @ViewBuilder let content: (Value, Bool) -> Content

    var body: some View {
        switch state {
        case .loading:
            if skeletonRows > 0 {
                JarvisWidgetSkeleton(rows: skeletonRows, language: language)
            } else {
                JarvisWidgetMessage(symbol: "ellipsis", text: JarvisWidgetCopy.loading.text(language: language))
            }
        case .empty:
            JarvisWidgetMessage(symbol: "tray", text: emptyCopy.text(language: language))
        case .error:
            JarvisWidgetMessage(symbol: "exclamationmark.triangle", text: JarvisWidgetCopy.error.text(language: language))
        case .offline:
            JarvisWidgetMessage(symbol: "wifi.slash", text: JarvisWidgetCopy.offline.text(language: language))
        case .content(let value, let isStale):
            content(value, isStale)
        }
    }
}

/// Loading skeleton: rows of muted bars. Static, so Reduce Motion needs no special case.
struct JarvisWidgetSkeleton: View {
    let rows: Int
    let language: JarvisAppLanguage

    var body: some View {
        VStack(alignment: .leading, spacing: 9) {
            ForEach(0..<rows, id: \.self) { index in
                bar(fraction: index.isMultiple(of: 2) ? 0.92 : 0.66, height: 10)
            }
            Spacer(minLength: 0)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(JarvisWidgetCopy.loading.text(language: language))
    }

    private func bar(fraction: Double, height: CGFloat) -> some View {
        GeometryReader { proxy in
            RoundedRectangle(cornerRadius: height / 2)
                .fill(JarvisWidgetTone.fillControl)
                .frame(width: proxy.size.width * fraction)
        }
        .frame(height: height)
    }
}

/// A vertical bar chart with day (or week) labels under the bars, an optional dashed target line and the last bar
/// highlighted. It fills the space it is given.
struct JarvisWidgetBarChart: View {
    let values: [Int]
    let labels: [String]
    var target: Int?
    var accessibilityText: String

    var body: some View {
        VStack(spacing: 3) {
            GeometryReader { proxy in
                let ceiling = Double(max(values.max() ?? 0, target ?? 0, 1))
                ZStack(alignment: .bottom) {
                    JarvisThemeHStack(alignment: .bottom, spacing: .xSmall) {
                        ForEach(values.indices, id: \.self) { index in
                            RoundedRectangle(cornerRadius: 2)
                                .fill(index == values.count - 1 ? JarvisWidgetTone.accent : JarvisWidgetTone.accent.opacity(0.4))
                                .frame(height: max(2, proxy.size.height * Double(values[index]) / ceiling))
                                .widgetAccentable(index == values.count - 1)
                        }
                    }
                    if let target, target > 0 {
                        JarvisWidgetTargetLine(fraction: Double(target) / ceiling)
                    }
                }
            }
            JarvisWidgetLabels(labels: labels)
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(accessibilityText)
    }
}

/// Lifts (primary) at the bottom and runs (secondary) on top, per week, with a dashed weekly target and the current week
/// highlighted.
struct JarvisWidgetStackedChart: View {
    let weeks: [JarvisGymWidgetData.Week]
    let target: Int
    var accessibilityText: String

    var body: some View {
        VStack(spacing: 3) {
            GeometryReader { proxy in
                let ceiling = Double(max(weeks.map { $0.lifts + $0.runs }.max() ?? 0, target, 1))
                ZStack(alignment: .bottom) {
                    JarvisThemeHStack(alignment: .bottom, spacing: .xSmall) {
                        ForEach(weeks.indices, id: \.self) { index in
                            let current = index == weeks.count - 1
                            VStack(spacing: 1) {
                                Spacer(minLength: 0)
                                if weeks[index].runs > 0 {
                                    RoundedRectangle(cornerRadius: 2)
                                        .fill(JarvisWidgetPalette.run.opacity(current ? 1 : 0.45))
                                        .frame(height: proxy.size.height * Double(weeks[index].runs) / ceiling)
                                }
                                if weeks[index].lifts > 0 {
                                    RoundedRectangle(cornerRadius: 2)
                                        .fill(JarvisWidgetPalette.lift.opacity(current ? 1 : 0.45))
                                        .frame(height: proxy.size.height * Double(weeks[index].lifts) / ceiling)
                                }
                            }
                        }
                    }
                    if target > 0 {
                        JarvisWidgetTargetLine(fraction: Double(target) / ceiling)
                    }
                }
            }
            JarvisWidgetLabels(labels: weeks.map { String($0.weekNumber) })
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(accessibilityText)
    }
}

private struct JarvisWidgetTargetLine: View {
    let fraction: Double

    var body: some View {
        GeometryReader { proxy in
            Path { path in
                let y = proxy.size.height * (1 - min(fraction, 1))
                path.move(to: CGPoint(x: 0, y: y))
                path.addLine(to: CGPoint(x: proxy.size.width, y: y))
            }
            .stroke(JarvisWidgetTone.inkFaint, style: StrokeStyle(lineWidth: 1, dash: [3, 3]))
        }
        .allowsHitTesting(false)
    }
}

private struct JarvisWidgetLabels: View {
    let labels: [String]

    var body: some View {
        JarvisThemeHStack(spacing: .xSmall) {
            ForEach(labels.indices, id: \.self) { index in
                Text(labels[index])
                    .font(JarvisWidgetType.text(9.5, index == labels.count - 1 ? .semibold : .regular))
                    .foregroundStyle(index == labels.count - 1 ? JarvisWidgetTone.ink : JarvisWidgetTone.inkMuted)
                    .frame(maxWidth: .infinity)
                    .lineLimit(1)
                    .minimumScaleFactor(0.7)
            }
        }
    }
}

/// Seven dots for the week: filled when trained, today's one ringed.
struct JarvisWidgetWeekDots: View {
    let trained: [Bool]
    let labels: [String]
    var accessibilityText: String

    var body: some View {
        VStack(spacing: 3) {
            JarvisThemeHStack(spacing: .xSmall) {
                ForEach(trained.indices, id: \.self) { index in
                    Circle()
                        .fill(trained[index] ? JarvisWidgetTone.data1 : Color.clear)
                        .overlay { Circle().strokeBorder(trained[index] ? Color.clear : JarvisWidgetTone.lineStrong, lineWidth: 1.5) }
                        .frame(width: 13, height: 13)
                        .overlay {
                            if index == trained.count - 1 {
                                Circle().strokeBorder(JarvisWidgetTone.ink, lineWidth: 1.5).padding(-3)
                            }
                        }
                        .widgetAccentable(trained[index])
                        .frame(maxWidth: .infinity)
                }
            }
            JarvisWidgetLabels(labels: labels)
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(accessibilityText)
    }
}

extension View {
    func jarvisWidgetStaleAppearance(_ isStale: Bool) -> some View {
        modifier(JarvisWidgetStaleAppearance(isStale: isStale))
    }

    /// One shared widget surface: the system background in full colour, removed by Liquid Glass and tinted modes.
    func jarvisWidgetSurface() -> some View {
        containerBackground(for: .widget) { JarvisWidgetTone.raised }
    }
}

#if DEBUG
/// Debug builds only: a widget's size, inset and surface drawn inside the app, for the simulator captures that cannot
/// reach the Home Screen. `family` sets the system's own inset (13 on small, 14 on the others).
struct JarvisWidgetPreviewCard<Content: View>: View {
    let family: WidgetFamily
    @ViewBuilder let content: Content

    private var size: CGSize {
        switch family {
        case .systemSmall: CGSize(width: 158, height: 158)
        case .systemLarge: CGSize(width: 338, height: 354)
        default: CGSize(width: 338, height: 158)
        }
    }

    var body: some View {
        content
            .padding(family == .systemSmall ? 13 : 14)
            .frame(width: size.width, height: size.height)
            .background(JarvisWidgetTone.raised, in: RoundedRectangle(cornerRadius: 22, style: .continuous))
            .allowsHitTesting(false)
    }
}

/// Debug builds only: a Lock Screen widget on a dark stand-in for the wallpaper.
struct JarvisLockPreviewCard<Content: View>: View {
    let family: WidgetFamily
    @ViewBuilder let content: Content

    var body: some View {
        content
            .foregroundStyle(JarvisIslandTone.ink)
            .padding(family == .accessoryRectangular ? 10 : 0)
            .frame(width: family == .accessoryCircular ? 76 : 172, height: family == .accessoryInline ? 22 : 76)
            .background(
                JarvisIslandTone.fillControl,
                in: family == .accessoryCircular
                    ? AnyShape(Circle())
                    : AnyShape(RoundedRectangle(cornerRadius: family == .accessoryInline ? 6 : 14, style: .continuous))
            )
            .environment(\.widgetFamily, family)
            .allowsHitTesting(false)
    }
}
#endif
