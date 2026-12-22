import AppIntents
import JarvisCore
import SwiftUI
import WidgetKit

/// Colours for widget content. They come from the shared design palette, so a widget follows the theme chosen in the app.
/// Home Screen widget text is drawn in `ink` only: the muted and faint inks read as grey on the widget surface and on
/// the system glass of a tinted or clear Home Screen (build 188). Hierarchy is size and weight; colour stays for the
/// accent, the status and the up and down deltas.
/// The palette is read from the App Group each time, so a Live Activity that stays on screen picks up a new theme.
enum JarvisWidgetTone {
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

    private static let cache = Cache()

    static var palette: JarvisDesignPalette { palette(for: JarvisPalette.shared.persistedSelection) }

    /// The palette of a theme the activity carries itself, for the extension that has no App Group.
    static func palette(for selection: JarvisPaletteSelection) -> JarvisDesignPalette {
        cache.palette(JarvisThemeSelection(storedPrimary: selection.primaryHex, storedSecondary: selection.secondaryHex))
    }

    static var raised: Color { palette.surfaceRaised }
    static var ink: Color { palette.ink }
    static var inkMuted: Color { palette.inkMuted }
    static var inkFaint: Color { palette.inkFaint }
    static var line: Color { palette.line }
    static var lineStrong: Color { palette.lineStrong }
    static var accent: Color { palette.accent }
    static var onAccent: Color { palette.onAccent }
    static var fillControl: Color { palette.fillControl }
    static var positive: Color { palette.positive }
    static var critical: Color { palette.critical }
    static var caution: Color { palette.caution }
    static var info: Color { palette.info }
    static var data1: Color { palette.data1 }
    static var data2: Color { palette.data2 }

    /// The colour of a calendar's slot, as the Calendar page draws it. Without a slot every entry takes the one blue.
    static func calendar(slot: Int?) -> Color {
        switch slot {
        case 0: palette.data1
        case 2: palette.data3
        case 3: palette.data5
        case 4: palette.inkFaint
        default: palette.data2
        }
    }
    static var track: Color { palette.track }
}

/// Colours for the Dynamic Island, which is always black: the dark tokens, whatever the system appearance.
enum JarvisIslandTone {
    private static var dark: JarvisColorTokens { JarvisWidgetTone.palette.dark }

    static var ink: Color { dark.ink.color }
    static var inkMuted: Color { dark.inkMuted.color }
    static var accent: Color { dark.accent.color }
    static var critical: Color { dark.critical.color }
    static var track: Color { dark.ink.color.opacity(0.15) }
    static var fillControl: Color { dark.ink.color.opacity(0.11) }
}

/// Geist, the face of every Jarvis screen. A face that is not installed falls back to the system font.
enum JarvisWidgetType {
    enum Weight { case regular, medium, semibold }

    static func text(_ size: CGFloat, _ weight: Weight = .regular) -> Font {
        switch weight {
        case .regular: Font.custom("Geist-Regular", fixedSize: size)
        case .medium: Font.custom("Geist-Medium", fixedSize: size)
        case .semibold: Font.custom("Geist-SemiBold", fixedSize: size)
        }
    }

    static func mono(_ size: CGFloat, _ weight: Weight = .regular) -> Font {
        switch weight {
        case .regular: Font.custom("GeistMono-Regular", fixedSize: size)
        case .medium: Font.custom("GeistMono-Medium", fixedSize: size)
        case .semibold: Font.custom("GeistMono-SemiBold", fixedSize: size)
        }
    }
}

extension EnvironmentValues {
    /// How the system shows the Home Screen widget around this view; set once by the shared widget treatment.
    /// Live Activities and Lock Screen widgets never set it and stay `.standard`.
    @Entry var jarvisWidgetPresentation: JarvisWidgetPresentation = .standard
}

/// The Jarvis mark, drawn from the approved logo. The image set switches with the appearance.
/// The filament is thin and mostly translucent, which reads as a glow on the agreed surface but nearly vanishes when
/// the system tints the widget. Tinted, the mark takes the accent from its own outline and is laid three times over,
/// so the same drawing shows at the strength of the text.
struct JarvisWidgetMark: View {
    var size: CGFloat
    @Environment(\.jarvisWidgetPresentation) private var presentation

    var body: some View {
        ZStack {
            ForEach(0..<(presentation.isTinted ? 3 : 1), id: \.self) { _ in
                Image("JarvisMark")
                    .resizable()
                    .widgetAccentedRenderingMode(
                        presentation.isTinted ? WidgetAccentedRenderingMode.accented : .accentedDesaturated
                    )
                    .scaledToFit()
            }
        }
        .frame(width: size, height: size)
        .widgetAccentable()
        .accessibilityHidden(true)
    }
}

/// The header row of a widget card: mark, title, and one short line on the right.
struct JarvisWidgetHeader: View {
    let title: String
    private let trailing: Text?
    private let trailingIsAccent: Bool

    init(title: String, trailing: String? = nil, trailingIsAccent: Bool = false) {
        self.init(title: title, trailingText: trailing.map { Text(verbatim: $0) }, trailingIsAccent: trailingIsAccent)
    }

    /// The right-hand line as a `Text`, for a date style that the system keeps current without a new entry.
    init(title: String, trailingText: Text?, trailingIsAccent: Bool = false) {
        self.title = title
        self.trailing = trailingText
        self.trailingIsAccent = trailingIsAccent
    }

    var body: some View {
        HStack(spacing: 0) {
            JarvisWidgetMark(size: 15)
            Text(title)
                .font(JarvisWidgetType.text(11.5, .semibold))
                .foregroundStyle(JarvisWidgetTone.ink)
                .lineLimit(1)
                .padding(.leading, 5)
            Spacer(minLength: 6)
            if let trailing {
                // The line on the right is the news; it always shows in full and the title gives way.
                trailing
                    .font(JarvisWidgetType.text(11.5))
                    .foregroundStyle(trailingIsAccent ? JarvisWidgetTone.accent : JarvisWidgetTone.ink)
                    .lineLimit(1)
                    .fixedSize(horizontal: true, vertical: false)
                    .layoutPriority(1)
                    .widgetAccentable(trailingIsAccent)
            }
        }
        .accessibilityElement(children: .combine)
    }
}

/// How what waits on Dan is drawn: red while a decision is among it, blue while it is only his tests.
enum JarvisWidgetNeeds {
    /// Nil while nothing waits, so each caller keeps its own quiet colour.
    static func colour(decisions: Int, tests: Int) -> Color? {
        decisions > 0 ? JarvisWidgetTone.critical : tests > 0 ? JarvisWidgetTone.info : nil
    }

    /// "2 awaiting test · 1 decision", each part in its colour. Nil without a test to tell apart.
    static func split(tests: Int, decisions: Int, language: JarvisAppLanguage) -> Text? {
        guard tests > 0 else { return nil }
        let testing = Text(verbatim: JarvisWidgetPhrase.awaitingTest(tests, language: language))
            .foregroundStyle(JarvisWidgetTone.info)
        guard decisions > 0 else { return testing }
        let deciding = Text(verbatim: JarvisWidgetPhrase.decisions(decisions, language: language))
            .foregroundStyle(JarvisWidgetTone.critical)
        return Text("\(testing) \u{00b7} \(deciding)")
    }

    /// The one "needs you" total, its split and, once it is not current, its age. Nil while nothing waits and the
    /// count is current.
    static func line(total: Int, tests: Int, asOf: String?, language: JarvisAppLanguage) -> Text? {
        guard total > 0 || asOf != nil else { return nil }
        var line = Text(verbatim: JarvisWidgetPhrase.needsYou(total, language: language))
            .foregroundStyle(colour(decisions: total - tests, tests: tests) ?? JarvisWidgetTone.ink)
        if let split = split(tests: tests, decisions: total - tests, language: language) {
            line = Text("\(line) \u{00b7} \(split)")
        }
        if let asOf { line = Text("\(line) \u{00b7} \(asOf)") }
        return line
    }
}

struct JarvisWidgetDivider: View {
    var body: some View {
        Rectangle().fill(JarvisWidgetTone.line).frame(height: 1)
            .accessibilityHidden(true)
    }
}

struct JarvisWidgetFooter: View {
    private let content: Text

    init(text: String) { content = Text(verbatim: text) }

    /// A line with coloured parts.
    init(content: Text) { self.content = content }

    var body: some View {
        content
            .font(JarvisWidgetType.text(11.5))
            .foregroundStyle(JarvisWidgetTone.ink)
            .lineLimit(1)
            .minimumScaleFactor(0.85)
    }
}

/// A calendar entry: time, a colour bar and the title. Entries that are over are dimmed.
struct JarvisWidgetEventRow: View {
    let time: String
    let title: String
    var detail: String?
    var past = false
    var slot: Int?

    var body: some View {
        HStack(spacing: 7) {
            Text(time)
                .font(JarvisWidgetType.text(12))
                .monospacedDigit()
                .foregroundStyle(JarvisWidgetTone.ink)
                .frame(width: 36, alignment: .leading)
            Capsule().fill(JarvisWidgetTone.calendar(slot: slot)).frame(width: 3, height: 14)
                .accessibilityHidden(true)
            Text(detail.map { "\(title) \u{00b7} \($0)" } ?? title)
                .font(JarvisWidgetType.text(12))
                .foregroundStyle(JarvisWidgetTone.ink)
                .lineLimit(1)
            Spacer(minLength: 0)
        }
        .opacity(past ? 0.5 : 1)
        .accessibilityElement(children: .combine)
    }
}

/// An open task: an empty ring, the title and the time it is due. A task past its time reads in the critical colour.
struct JarvisWidgetTaskRow: View {
    let title: String
    var trailing: String?
    var late = false

    var body: some View {
        HStack(spacing: 7) {
            Circle().strokeBorder(JarvisWidgetTone.inkFaint, lineWidth: 1.5).frame(width: 15, height: 15)
                .accessibilityHidden(true)
            Text(title)
                .font(JarvisWidgetType.text(12))
                .foregroundStyle(JarvisWidgetTone.ink)
                .lineLimit(1)
            Spacer(minLength: 4)
            if let trailing {
                Text(trailing)
                    .font(JarvisWidgetType.text(11))
                    .monospacedDigit()
                    .foregroundStyle(late ? JarvisWidgetTone.critical : JarvisWidgetTone.ink)
                    .lineLimit(1)
            }
        }
        .accessibilityElement(children: .combine)
    }
}

/// The label of a pill button inside a widget: icon and text on the accent, or a quiet control fill.
extension JarvisWidgetTopic {
    /// The launcher glyph (`launcherSymbol`) as a Jarvis icon, for the widgets and controls that start Voice or Dictate.
    var launcherIcon: JarvisIconName {
        launcherSymbol.flatMap(JarvisIconName.init(rawValue:)) ?? .waveform
    }

    /// The launcher word (`launcherTitle`) in English, as the controls and Lock Screen circles draw it.
    var launcherText: String {
        launcherTitle?.text(language: .default) ?? ""
    }
}

struct JarvisWidgetPill: View {
    let icon: JarvisIconName?
    let title: String?
    var isPrimary = false
    @Environment(\.jarvisWidgetPresentation) private var presentation

    var body: some View {
        let tone = JarvisWidgetControlTone(isPrimary: isPrimary, presentation: presentation)
        HStack(spacing: 6) {
            if let icon { JarvisIcon(icon).font(JarvisWidgetType.text(14, .semibold)) }
            if let title { Text(title).font(JarvisWidgetType.text(13.5, .semibold)) }
        }
        .foregroundStyle(tone.label)
        .frame(maxWidth: title == nil ? 38 : .infinity)
        .frame(height: 34)
        .background(tone.fill, in: Capsule())
        .widgetAccentable(isPrimary)
    }
}

/// The label and fill of a widget control. In full colour: the label on the accent, or ink on the quiet control fill.
/// Tinted, the system draws a control's fill and label in one tint, so a solid fill would hide the label: the label
/// stays opaque ink and the fill becomes a translucent ink, stronger for the main action.
struct JarvisWidgetControlTone {
    let label: Color
    let fill: Color

    init(isPrimary: Bool, presentation: JarvisWidgetPresentation) {
        if presentation.isTinted {
            label = JarvisWidgetTone.ink
            fill = JarvisWidgetTone.ink.opacity(isPrimary ? 0.3 : 0.16)
        } else {
            label = isPrimary ? JarvisWidgetTone.onAccent : JarvisWidgetTone.ink
            fill = isPrimary ? JarvisWidgetTone.accent : JarvisWidgetTone.fillControl
        }
    }
}

/// A round control button of 30 pt: the quiet fill, or the accent for the main action.
struct JarvisWidgetRoundIcon: View {
    let icon: JarvisIconName
    var isPrimary = false
    var size: CGFloat = 30
    @Environment(\.jarvisWidgetPresentation) private var presentation

    var body: some View {
        let tone = JarvisWidgetControlTone(isPrimary: isPrimary, presentation: presentation)
        JarvisIcon(icon)
            .font(JarvisWidgetType.text(size * 0.42, .semibold))
            .foregroundStyle(tone.label)
            .frame(width: size, height: size)
            .background(tone.fill, in: Circle())
            .widgetAccentable(isPrimary)
    }
}

/// A progress ring: the track in a strong line, the value in ink, round ends.
struct JarvisWidgetRing: View {
    let fraction: Double
    var lineWidth: CGFloat = 4
    var color: Color = JarvisWidgetTone.ink

    var body: some View {
        ZStack {
            Circle().stroke(JarvisWidgetTone.lineStrong, lineWidth: lineWidth)
            Circle()
                .trim(from: 0, to: min(max(fraction, 0), 1))
                .stroke(color, style: StrokeStyle(lineWidth: lineWidth, lineCap: .round))
                .rotationEffect(.degrees(-90))
                .widgetAccentable()
        }
        .accessibilityHidden(true)
    }
}

/// A thin trend line for the health tiles, 80 by 20.
struct JarvisWidgetSparkline: View {
    let values: [Double]
    var color: Color = JarvisWidgetTone.data1

    var body: some View {
        GeometryReader { proxy in
            Path { path in
                guard values.count > 1, let low = values.min(), let high = values.max() else { return }
                let span = max(high - low, 0.0001)
                for (index, value) in values.enumerated() {
                    let x = proxy.size.width * CGFloat(index) / CGFloat(values.count - 1)
                    let y = proxy.size.height * (1 - CGFloat((value - low) / span))
                    if index == 0 {
                        path.move(to: CGPoint(x: x, y: y))
                    } else {
                        path.addLine(to: CGPoint(x: x, y: y))
                    }
                }
            }
            .stroke(color, style: StrokeStyle(lineWidth: 1.5, lineCap: .round, lineJoin: .round))
        }
        .frame(height: 20)
        .accessibilityHidden(true)
    }
}

/// The widget's own deep link: a target that opens one app page and does nothing else. A `Link`, as Apple documents
/// for several targets in a small or larger widget; the app gets the URL in `onOpenURL` like the widget's own tap.
/// (A `Button` with `OpenURLIntent` did nothing on a device, build 188: that intent opens only universal links.)
struct JarvisWidgetOpenButton<Label: View>: View {
    let topic: JarvisWidgetTopic
    @ViewBuilder let label: Label

    var body: some View {
        Link(destination: JarvisWidgetLink.url(for: topic)) { label }
    }
}
