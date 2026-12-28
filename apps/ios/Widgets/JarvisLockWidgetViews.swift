import AppIntents
import JarvisCore
import SwiftUI
import WidgetKit

/// The Lock Screen widgets: the Home briefing, the tasks left today, the Factory, Talk and Dictate. They draw in the system's
/// vibrant style, so colour carries no meaning here; every line reads on its own.

/// The Home briefing's current message, rectangular or as the line above the clock. Same item as the Home briefing page on
/// Windows, in the room of three lines. A tap opens the full message.
struct JarvisLockUpNextWidgetView: View {
    @Environment(\.widgetFamily) private var environmentFamily
    @Environment(\.dynamicTypeSize) private var typeSize
    let entry: JarvisWidgetEntry
    /// The debug previews draw outside a widget, where the environment has no family.
    var familyOverride: WidgetFamily?

    private var family: WidgetFamily { familyOverride ?? environmentFamily }
    var body: some View {
        let language = entry.language
        Group {
            switch entry.briefingGlance {
            case .current(let current): content(current, language: language)
            case .empty: message(JarvisWidgetCopy.noBriefing.text(language: language))
            case .notCurrent: message(JarvisWidgetCopy.openApp.text(language: language))
            }
        }
        // The message is redacted while the device is locked.
        .privacySensitive()
        .containerBackground(for: .widget) { Color.clear }
    }

    @ViewBuilder
    private func content(_ current: JarvisHomeBriefingWidgetData.Entry, language: JarvisAppLanguage) -> some View {
        Group {
            if family == .accessoryInline {
                Label {
                    Text(JarvisHomeBriefingGlance.inline(current))
                } icon: {
                    JarvisIcon(.docText)
                }
            } else {
                // Three lines at most: a headline of two lines and, only when the headline leaves a highlight unsaid,
                // one line of it. Without that line, or at the largest text sizes, the headline gets the third line.
                let secondary = JarvisHomeBriefingGlance.highlightsLine(current)
                let showsSecondary = typeSize < .xxxLarge && !secondary.isEmpty
                VStack(alignment: .leading, spacing: 1) {
                    Text(current.headline)
                        .font(JarvisWidgetType.text(13.5, .semibold))
                        .lineLimit(showsSecondary ? 2 : 3)
                        .minimumScaleFactor(0.85)
                    if showsSecondary {
                        Text(secondary)
                            .font(JarvisWidgetType.text(12))
                            .lineLimit(1)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(JarvisHomeBriefingGlance.accessibilityLabel(current, language: language))
    }

    @ViewBuilder
    private func message(_ text: String) -> some View {
        if family == .accessoryInline {
            Text(text)
        } else {
            Text(text)
                .font(JarvisWidgetType.text(13.5, .semibold))
                .frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}

/// Tasks left today: the count and one word under it.
struct JarvisLockTasksWidgetView: View {
    let entry: JarvisWidgetEntry

    var body: some View {
        VStack(spacing: 0) {
            if case .content(let data, _) = entry.notes {
                Text(String(data.tasksToday))
                    .font(JarvisWidgetType.text(22, .semibold))
                    .monospacedDigit()
                Text(JarvisWidgetCopy.tasksCaption.text(language: entry.language))
                    .font(JarvisWidgetType.text(10))
            } else {
                Text("\u{2013}")
                    .font(JarvisWidgetType.text(22, .semibold))
                Text(JarvisWidgetCopy.tasksCaption.text(language: entry.language))
                    .font(JarvisWidgetType.text(10))
            }
        }
        .minimumScaleFactor(0.7)
        .containerBackground(for: .widget) { AccessoryWidgetBackground() }
        .accessibilityElement(children: .combine)
    }
}

/// The Factory: how many run, what needs attention, and either how that splits or the pull request that failed or
/// is in review. The Lock Screen is drawn in one colour, so the words carry the difference.
struct JarvisLockFactoryWidgetView: View {
    let entry: JarvisWidgetEntry

    var body: some View {
        let language = entry.language
        Group {
            if case .content(let data, let stale) = entry.factory {
                VStack(alignment: .leading, spacing: 1) {
                    Text(title(data, language: language))
                        .font(JarvisWidgetType.text(13.5, .semibold))
                        .lineLimit(1)
                    Text(second(data, stale: stale))
                        .font(JarvisWidgetType.text(12))
                        .lineLimit(1)
                        .minimumScaleFactor(0.8)
                    if let third = JarvisWidgetPhrase.factoryLockDetail(data) {
                        // The split of what needs Dan is counts only; a pull request line is redacted when locked.
                        Text(third)
                            .font(JarvisWidgetType.text(12))
                            .lineLimit(1)
                            .minimumScaleFactor(0.8)
                            .privacySensitive(data.needsYouTotal == 0)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            } else {
                Text(JarvisWidgetCopy.factory.text(language: language))
                    .font(JarvisWidgetType.text(13.5, .semibold))
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .containerBackground(for: .widget) { Color.clear }
    }

    private func title(_ data: JarvisFactoryWidgetData, language: JarvisAppLanguage) -> String {
        let running = JarvisWidgetCopy.running.text(language: language).lowercased()
        return "\(JarvisWidgetCopy.factory.text(language: language)) \u{00b7} \(data.count(.running)) \(running)"
    }

    /// "All quiet" only while the figures are current and nothing waits, failed or is stuck.
    private func second(_ data: JarvisFactoryWidgetData, stale: Bool) -> String {
        let age = JarvisWidgetPhrase.asOf(
            data.generatedAt, scope: data.scope, isStale: stale, now: entry.date, language: entry.language)
        return JarvisWidgetPhrase.factoryAttention(data, asOf: age, language: entry.language)
            ?? JarvisWidgetCopy.allQuiet.text(language: entry.language)
    }
}

/// Voice: the mark; a tap opens the app's voice page.
struct JarvisLockTalkWidgetView: View {
    var body: some View {
        JarvisWidgetMark(size: 30)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(JarvisWidgetTopic.voice.launcherText)
            .containerBackground(for: .widget) { AccessoryWidgetBackground() }
    }
}

/// Dictate: one glyph; a tap opens Home already listening for one capture.
struct JarvisLockDictateWidgetView: View {
    var body: some View {
        JarvisIcon(JarvisWidgetTopic.dictate.launcherIcon)
            .font(JarvisWidgetType.text(22, .semibold))
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(JarvisWidgetTopic.dictate.launcherText)
            .containerBackground(for: .widget) { AccessoryWidgetBackground() }
    }
}

/// The Control Centre control that opens Home already listening for one Dictate capture (#2301).
struct JarvisDictateControl: ControlWidget {
    var body: some ControlWidgetConfiguration {
        StaticControlConfiguration(kind: "jarvis.control.dictate") {
            ControlWidgetButton(action: OpenJarvisPageIntent(.dictate)) {
                Label(JarvisWidgetTopic.dictate.launcherText,
                      systemImage: JarvisWidgetTopic.dictate.launcherIcon.rawValue)
            }
        }
        .displayName(LocalizedStringResource(stringLiteral: JarvisWidgetTopic.dictate.launcherText))
    }
}

/// The Control Centre control that opens the voice page. Its kind keeps the old "talk" name so a control already
/// placed stays; it draws Voice and the composer's waveform.
struct JarvisTalkControl: ControlWidget {
    var body: some ControlWidgetConfiguration {
        StaticControlConfiguration(kind: "jarvis.control.talk") {
            ControlWidgetButton(action: OpenJarvisPageIntent(.voice)) {
                Label(JarvisWidgetTopic.voice.launcherText, systemImage: JarvisWidgetTopic.voice.launcherIcon.rawValue)
            }
        }
        .displayName(LocalizedStringResource(stringLiteral: JarvisWidgetTopic.voice.launcherText))
    }
}
