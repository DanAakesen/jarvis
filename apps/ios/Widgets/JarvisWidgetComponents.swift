import JarvisCore
import SwiftUI
import UIKit
import WidgetKit

/// Widgets share the design palette. Factory phases keep their status colours.
enum JarvisWidgetPalette {
    static var lift: Color { JarvisWidgetTone.data1 }
    static var run: Color { JarvisWidgetTone.data2 }
    static var secondaryAccent: Color { JarvisWidgetTone.data2 }
    static var secondaryText: Color { JarvisWidgetTone.ink }

    static func status(_ status: JarvisFactoryWidgetData.Status) -> Color {
        switch status {
        case .running: JarvisWidgetTone.factory(.working)
        case .awaiting: JarvisWidgetTone.factory(.decision)
        case .test: JarvisWidgetTone.factory(.test)
        case .review, .waiting: JarvisWidgetTone.inkFaint
        case .failed: JarvisWidgetTone.critical
        }
    }
}

/// What waits on Dan, drawn the same on every widget: the total takes the decision colour only for real decisions and
/// the test colour for tests alone, and its two parts stay named.
enum JarvisWidgetNeedsYou {
    static func colour(decisions: Int, tests: Int) -> Color {
        switch JarvisNeedsYouTone(decisions: decisions, tests: tests) {
        case .decision: JarvisWidgetTone.factory(.decision)
        case .test: JarvisWidgetTone.factory(.test)
        case .quiet: JarvisWidgetTone.ink
        }
    }

    static func breakdown(decisions: Int, tests: Int) -> Text {
        let awaiting = Text(verbatim: FactoryAwaitingTest.tests(tests))
            .foregroundStyle(tests > 0 ? JarvisWidgetTone.factory(.test) : JarvisWidgetTone.ink)
        let decided = Text(verbatim: FactoryAwaitingTest.decisions(decisions))
            .foregroundStyle(decisions > 0 ? JarvisWidgetTone.factory(.decision) : JarvisWidgetTone.ink)
        return Text("\(awaiting) \u{00b7} \(decided)")
    }

    /// "● 3 Needs you": one figure of a counts line.
    static func count(_ count: Int, _ label: String, dot: Color, number: Color = JarvisWidgetTone.ink) -> some View {
        HStack(spacing: 4) {
            Circle().fill(dot).frame(width: 7, height: 7)
                .accessibilityHidden(true)
            Text("\(count)")
                .font(JarvisWidgetType.text(13, .semibold))
                .foregroundStyle(number)
            Text(label)
                .font(JarvisWidgetType.text(11))
                .foregroundStyle(JarvisWidgetTone.ink)
                .lineLimit(1)
        }
        .accessibilityElement(children: .combine)
    }
}

/// Cached content keeps its full strength. Dimming it greyed every line on a dark surface, and on a tinted or clear
/// Home Screen the system keeps only the alpha, so a dimmed widget read as grey throughout (build 188).
private struct JarvisWidgetStaleAppearance: ViewModifier {
    let isStale: Bool

    func body(content: Content) -> some View {
        content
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
    var colour: Color?
    var accessibilityText: String

    var body: some View {
        VStack(spacing: 3) {
            GeometryReader { proxy in
                let ceiling = Double(max(values.max() ?? 0, target ?? 0, 1))
                ZStack(alignment: .bottom) {
                    JarvisThemeHStack(alignment: .bottom, spacing: .xSmall) {
                        ForEach(values.indices, id: \.self) { index in
                            let fill = colour ?? JarvisWidgetTone.accent
                            RoundedRectangle(cornerRadius: 2)
                                .fill(index == values.count - 1 ? fill : fill.opacity(0.4))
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
                    .foregroundStyle(JarvisWidgetTone.ink)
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

    /// One shared widget surface, given to the system as the container background. When the system removes it, the
    /// shared treatment (`jarvisWidgetPresentation`) brings the surface back or tints the widget.
    func jarvisWidgetSurface() -> some View {
        containerBackground(for: .widget) { JarvisWidgetTone.raised }
    }

    /// The one place that decides how every Home Screen widget looks in each system rendering (#2455). Apply it
    /// outside the content inset so the surface it may draw fills the whole widget. `override` is for the debug
    /// previews, which run in the app where the system values are always full colour with a background.
    func jarvisWidgetPresentation(_ override: JarvisWidgetPresentation? = nil) -> some View {
        modifier(JarvisWidgetPresentationStyle(override: override))
    }
}

/// - Full colour with the container background: drawn as designed.
/// - Full colour without it (StandBy, a Home Screen style that puts its own glass behind widgets): the agreed surface
///   is drawn behind the content in the widget's own shape, so the text hierarchy keeps the contrast it was built
///   for instead of sitting on a translucent grey.
/// - Tinted, clear, accented or vibrant: the system recolours everything and draws no surface of ours. The colours
///   resolve in the dark scheme (light ink, so nothing depends on dark text) and the whole widget is one accented
///   group, so the system shows primary text, values and the mark at full strength rather than in its dimmed default
///   group. Hierarchy stays in size and weight; the mark is drawn at full strength (`JarvisWidgetMark`), and a control
///   keeps its label opaque on a translucent fill (`JarvisWidgetControlTone`), since one tint would hide it.
private struct JarvisWidgetPresentationStyle: ViewModifier {
    @Environment(\.widgetRenderingMode) private var renderingMode
    @Environment(\.showsWidgetContainerBackground) private var showsBackground
    let override: JarvisWidgetPresentation?

    @ViewBuilder
    func body(content: Content) -> some View {
        let presentation = override ?? JarvisWidgetPresentation(
            fullColor: renderingMode == .fullColor, showsContainerBackground: showsBackground
        )
        switch presentation {
        case .standard:
            content.environment(\.jarvisWidgetPresentation, presentation)
        case .backgroundRemoved:
            content
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background { ContainerRelativeShape().fill(JarvisWidgetTone.raised) }
                .environment(\.jarvisWidgetPresentation, presentation)
        case .tinted:
            content
                .widgetAccentable()
                .environment(\.colorScheme, .dark)
                .environment(\.jarvisWidgetPresentation, presentation)
        }
    }
}

#if DEBUG
/// Debug builds only: a widget's size, inset and surface drawn inside the app, for the simulator captures that cannot
/// reach the Home Screen. `family` sets the system's own inset (13 on small, 14 on the others). `presentation` runs
/// the shared treatment as if the system had removed the background or tinted the widget; the app cannot get the
/// system's own rendering, so a removed background shows a translucent stand-in for the system glass behind it, and
/// tinted shows every element in the light ink by its own opacity, which is how the system's tint treats one accent
/// group. Neither is the system's exact picture.
struct JarvisWidgetPreviewCard<Content: View>: View {
    let family: WidgetFamily
    var presentation: JarvisWidgetPresentation = .standard
    @ViewBuilder let content: Content

    private var size: CGSize {
        switch family {
        case .systemSmall: CGSize(width: 158, height: 158)
        case .systemLarge: CGSize(width: 338, height: 354)
        default: CGSize(width: 338, height: 158)
        }
    }

    private var shape: RoundedRectangle { RoundedRectangle(cornerRadius: 22, style: .continuous) }

    private var widget: some View {
        content
            .padding(family == .systemSmall ? 13 : 14)
            .frame(width: size.width, height: size.height)
            .jarvisWidgetPresentation(presentation)
            .frame(width: size.width, height: size.height)
    }

    var body: some View {
        Group {
            switch presentation {
            case .standard:
                widget.background(JarvisWidgetTone.raised, in: shape)
            case .backgroundRemoved:
                widget.clipShape(shape).background(JarvisIslandTone.ink.opacity(0.16), in: shape)
            case .tinted:
                Rectangle().fill(JarvisIslandTone.ink)
                    .frame(width: size.width, height: size.height)
                    .mask { widget }
                    .background(JarvisIslandTone.ink.opacity(0.16), in: shape)
            }
        }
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
            .allowsHitTesting(false)
    }
}
#endif
