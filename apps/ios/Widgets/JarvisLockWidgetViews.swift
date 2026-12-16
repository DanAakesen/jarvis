import AppIntents
import JarvisCore
import SwiftUI
import WidgetKit

/// The Lock Screen widgets: the next entry, the tasks left today, the Factory, Talk and Dictate. They draw in the system's
/// vibrant style, so colour carries no meaning here; every line reads on its own.
private enum JarvisLockCopy {
    /// "Planning · 13:00".
    static func headline(_ event: JarvisAgendaWidgetData.Event, language: JarvisAppLanguage) -> String {
        "\(event.title) \u{00b7} \(JarvisWidgetPhrase.time(event.start, language: language))"
    }
}

/// Up next, rectangular or as the line above the clock.
struct JarvisLockUpNextWidgetView: View {
    @Environment(\.widgetFamily) private var environmentFamily
    let entry: JarvisWidgetEntry
    /// The debug previews draw outside a widget, where the environment has no family.
    var familyOverride: WidgetFamily?

    private var family: WidgetFamily { familyOverride ?? environmentFamily }
    var body: some View {
        let language = entry.language
        Group {
            if case .content(let data, _) = entry.agenda {
                content(data, language: language)
            } else {
                message(JarvisWidgetCopy.nothingPlanned.text(language: language))
            }
        }
        // Event titles, times and places are redacted while the device is locked.
        .privacySensitive()
        .containerBackground(for: .widget) { Color.clear }
    }

    @ViewBuilder
    private func content(_ data: JarvisAgendaWidgetData, language: JarvisAppLanguage) -> some View {
        let upcoming = data.upcoming(at: entry.date)
        if let next = upcoming.first {
            if family == .accessoryInline {
                Label {
                    Text(JarvisWidgetPhrase.inlineUpNext(next, language: language))
                } icon: {
                    JarvisIcon(.calendar)
                }
            } else {
                VStack(alignment: .leading, spacing: 1) {
                    Text(JarvisLockCopy.headline(next, language: language))
                        .font(JarvisWidgetType.text(13.5, .semibold))
                        .lineLimit(1)
                    Text(JarvisWidgetAgenda.detail(next, language: language))
                        .font(JarvisWidgetType.text(12))
                        .lineLimit(1)
                    if let following = upcoming.dropFirst().first {
                        Text(JarvisWidgetCopy.then.formatted(
                            following.title, JarvisWidgetPhrase.time(following.start, language: language), language: language
                        ))
                        .font(JarvisWidgetType.text(12))
                        .lineLimit(1)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
        } else {
            message(JarvisWidgetCopy.nothingMoreToday.text(language: language))
        }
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

/// The Factory: how many run, how many wait for you, and the pull request that is ready.
struct JarvisLockFactoryWidgetView: View {
    let entry: JarvisWidgetEntry

    var body: some View {
        let language = entry.language
        Group {
            if case .content(let data, _) = entry.factory {
                VStack(alignment: .leading, spacing: 1) {
                    Text(title(data, language: language))
                        .font(JarvisWidgetType.text(13.5, .semibold))
                        .lineLimit(1)
                    Text(second(data, language: language))
                        .font(JarvisWidgetType.text(12))
                        .lineLimit(1)
                    if let third = data.tasks.first(where: { $0.status == .review })?.detail {
                        Text(third)
                            .font(JarvisWidgetType.text(12))
                            .lineLimit(1)
                            .privacySensitive()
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

    private func second(_ data: JarvisFactoryWidgetData, language: JarvisAppLanguage) -> String {
        let waiting = data.count(.awaiting)
        guard waiting > 0 else { return JarvisWidgetCopy.allQuiet.text(language: language) }
        return JarvisWidgetCopy.needsYouCount.formatted(String(waiting), language: language)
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
