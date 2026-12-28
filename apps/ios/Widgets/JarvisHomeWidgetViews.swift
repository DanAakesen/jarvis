import JarvisCore
import SwiftUI
import WidgetKit

/// Jarvis (small): the mark, a Voice button and a chat button. The header says when a decision waits, the line under
/// the mark what waits for a test.
struct JarvisHomeSmallWidgetView: View {
    let entry: JarvisWidgetEntry

    var body: some View {
        let language = entry.language
        let age = JarvisWidgetAgenda.decisionsAsOf(entry)
        VStack(spacing: 0) {
            JarvisWidgetHeader(
                title: "Jarvis",
                trailing: JarvisWidgetAgenda.needsYou(entry),
                trailingColour: JarvisWidgetAgenda.needsYouColour(entry)
            )
            Spacer(minLength: 0)
            // The mark gives up height to the tests and the age.
            JarvisWidgetMark(size: tests == 0 ? 44 : (age == nil ? 38 : 28))
            if tests > 0 {
                Text(verbatim: FactoryAwaitingTest.tests(tests))
                    .font(JarvisWidgetType.text(11.5))
                    .foregroundStyle(JarvisWidgetTone.factory(.test))
                    .lineLimit(1)
                    .padding(.top, 3)
            }
            if let age {
                JarvisWidgetAgeLine(text: age)
                    .padding(.top, 2)
            }
            Spacer(minLength: 0)
            HStack(spacing: 6) {
                JarvisWidgetOpenButton(topic: .voice) {
                    JarvisWidgetPill(icon: JarvisWidgetTopic.voice.launcherIcon,
                                     title: JarvisWidgetTopic.voice.launcherTitle?.text(language: language), isPrimary: true)
                }
                JarvisWidgetOpenButton(topic: .chat) {
                    JarvisWidgetPill(icon: .ellipsisBubble, title: nil)
                }
                .accessibilityLabel(JarvisWidgetCopy.chat.text(language: language))
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .jarvisWidgetSurface()
    }

    private var tests: Int {
        guard case .content(let data, _) = entry.home else { return 0 }
        return data.tests ?? 0
    }
}

/// Dictate (small): one button. A tap opens Home already listening; Jarvis files what was said as a task, a note or
/// an order (#2301). It draws nothing from the snapshot.
struct JarvisDictateWidgetView: View {
    var body: some View {
        let language = JarvisAppLanguage.default
        VStack(alignment: .leading, spacing: 0) {
            JarvisWidgetHeader(title: "Jarvis")
            Spacer(minLength: 0)
            Text(JarvisWidgetCopy.dictateHint.text(language: language))
                .font(JarvisWidgetType.text(12))
                .foregroundStyle(JarvisWidgetTone.ink)
                .lineLimit(2)
            Spacer(minLength: 0)
            JarvisWidgetOpenButton(topic: .dictate) {
                JarvisWidgetPill(icon: JarvisWidgetTopic.dictate.launcherIcon,
                                 title: JarvisWidgetTopic.dictate.launcherTitle?.text(language: language), isPrimary: true)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
        .jarvisWidgetSurface()
    }
}

/// The agenda part of Today and Day: the entries, or one line that says why there are none. The tasks, approvals and
/// health line around it show from what is cached and never wait on the calendar.
private struct JarvisAgendaSection<Content: View>: View {
    let state: JarvisWidgetViewState<JarvisAgendaWidgetData>
    let language: JarvisAppLanguage
    @ViewBuilder let content: (JarvisAgendaWidgetData) -> Content

    var body: some View {
        switch state {
        case .content(let data, let stale):
            content(data).jarvisWidgetStaleAppearance(stale)
        case .empty:
            line(.nothingMoreToday)
        case .loading:
            line(.loading)
        case .error:
            line(.error)
        case .offline:
            line(.offline)
        }
    }

    private func line(_ copy: JarvisWidgetCopy) -> some View {
        Text(copy.text(language: language))
            .font(JarvisWidgetType.text(12))
            .foregroundStyle(JarvisWidgetTone.ink)
            .frame(maxWidth: .infinity, alignment: .topLeading)
    }
}

/// Today (medium): the entries still to come on the left, the open tasks on the right.
struct JarvisHomeMediumWidgetView: View {
    let entry: JarvisWidgetEntry

    var body: some View {
        let language = entry.language
        VStack(alignment: .leading, spacing: 9) {
            JarvisWidgetHeader(
                title: "\(JarvisWidgetCopy.today.text(language: language)) \u{00b7} \(JarvisWidgetAgenda.shortDay(entry.date, language: language))",
                trailing: tasksText(language: language)
            )
            HStack(alignment: .top, spacing: 14) {
                JarvisAgendaSection(state: entry.agenda, language: language) { data in
                    events(data, language: language)
                }
                .privacySensitive()
                tasks(language: language)
                    .privacySensitive()
            }
            .frame(maxHeight: .infinity, alignment: .top)
            if let line = JarvisWidgetAgenda.needsLine(entry),
               let short = JarvisWidgetAgenda.needsLine(entry, leadOnly: true) {
                ViewThatFits(in: .horizontal) {
                    line
                    short
                }
                .font(JarvisWidgetType.text(11.5))
                .foregroundStyle(JarvisWidgetTone.ink)
                .lineLimit(1)
                .minimumScaleFactor(0.75)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .jarvisWidgetSurface()
    }

    private func tasksText(language: JarvisAppLanguage) -> String? {
        let count = JarvisWidgetAgenda.openTasks(entry).count
        return count > 0 ? JarvisWidgetPhrase.tasksToday(count, language: language) : nil
    }

    private func events(_ data: JarvisAgendaWidgetData, language: JarvisAppLanguage) -> some View {
        let rows = JarvisWidgetAgenda.visibleEvents(data, at: entry.date, limit: 4)
        return VStack(alignment: .leading, spacing: 5) {
            if rows.isEmpty {
                Text(JarvisWidgetCopy.nothingMoreToday.text(language: language))
                    .font(JarvisWidgetType.text(12))
                    .foregroundStyle(JarvisWidgetTone.ink)
            }
            ForEach(rows, id: \.id) { event in
                JarvisWidgetEventRow(
                    time: JarvisWidgetPhrase.time(event.start, language: language),
                    title: event.title,
                    past: event.end <= entry.date,
                    slot: event.colourSlot
                )
            }
            Spacer(minLength: 0)
        }
        .frame(maxWidth: .infinity, alignment: .topLeading)
    }

    private func tasks(language: JarvisAppLanguage) -> some View {
        let open = JarvisWidgetAgenda.openTasks(entry)
        let rows = Array(open.prefix(3))
        let more = JarvisWidgetAgenda.moreThisWeek(entry, shown: rows.count)
        return VStack(alignment: .leading, spacing: 5) {
            if rows.isEmpty {
                Text(JarvisWidgetCopy.emptyTasks.text(language: language))
                    .font(JarvisWidgetType.text(12))
                    .foregroundStyle(JarvisWidgetTone.ink)
            }
            ForEach(rows, id: \.id) { task in
                JarvisWidgetTaskRow(
                    title: task.title,
                    trailing: JarvisWidgetAgenda.trailing(task, now: entry.date, language: language),
                    late: JarvisWidgetAgenda.isLate(task, now: entry.date)
                )
            }
            Spacer(minLength: 0)
            if more > 0 {
                JarvisWidgetFooter(text: JarvisWidgetCopy.moreThisWeek.formatted(String(more), language: language))
            }
        }
        .frame(maxWidth: .infinity, alignment: .topLeading)
    }
}

/// Day (large): the date and what waits on the user, the entries with their length and place, the open tasks and one
/// line of movement.
struct JarvisHomeLargeWidgetView: View {
    let entry: JarvisWidgetEntry

    var body: some View {
        let language = entry.language
        VStack(alignment: .leading, spacing: 9) {
            JarvisWidgetHeader(
                title: JarvisWidgetAgenda.longDay(entry.date, language: language),
                trailing: JarvisWidgetAgenda.headerLine(entry),
                trailingColour: JarvisWidgetAgenda.needsYouColour(entry)
            )
            if let line = underHeader() {
                line
                    .font(JarvisWidgetType.text(11.5))
                    .foregroundStyle(JarvisWidgetTone.ink)
                    .lineLimit(1)
                    .minimumScaleFactor(0.75)
                    .frame(maxWidth: .infinity, alignment: .trailing)
            }
            JarvisWidgetDivider()
            JarvisAgendaSection(state: entry.agenda, language: language) { data in
                events(data, language: language)
            }
            .privacySensitive()
            JarvisWidgetDivider()
            tasks(language: language)
                .privacySensitive()
            Spacer(minLength: 0)
            if let line = JarvisWidgetAgenda.healthLine(entry) {
                JarvisWidgetFooter(text: line)
                    .privacySensitive()
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .jarvisWidgetSurface()
    }

    /// The tests beside the decisions in the header, and the age, which would not fit beside it.
    private func underHeader() -> Text? {
        guard case .content(let data, _) = entry.home else { return nil }
        let age = JarvisWidgetAgenda.decisionsAsOf(entry).map { Text(verbatim: $0) }
        guard data.approvals > 0, let tests = data.tests, tests > 0 else { return age }
        let line = Text(verbatim: FactoryAwaitingTest.tests(tests)).foregroundStyle(JarvisWidgetTone.factory(.test))
        return age.map { Text("\(line) \u{00b7} \($0)") } ?? line
    }

    private func events(_ data: JarvisAgendaWidgetData, language: JarvisAppLanguage) -> some View {
        let rows = JarvisWidgetAgenda.visibleEvents(data, at: entry.date, limit: 5)
        return VStack(alignment: .leading, spacing: 8) {
            if rows.isEmpty {
                Text(JarvisWidgetCopy.nothingMoreToday.text(language: language))
                    .font(JarvisWidgetType.text(12))
                    .foregroundStyle(JarvisWidgetTone.ink)
            }
            ForEach(rows, id: \.id) { event in
                JarvisWidgetEventRow(
                    time: JarvisWidgetPhrase.time(event.start, language: language),
                    title: event.title,
                    detail: JarvisWidgetAgenda.detail(event, language: language),
                    past: event.end <= entry.date,
                    slot: event.colourSlot
                )
            }
        }
    }

    private func tasks(language: JarvisAppLanguage) -> some View {
        let rows = Array(JarvisWidgetAgenda.openTasks(entry).prefix(4))
        return VStack(alignment: .leading, spacing: 8) {
            if rows.isEmpty {
                Text(JarvisWidgetCopy.emptyTasks.text(language: language))
                    .font(JarvisWidgetType.text(12))
                    .foregroundStyle(JarvisWidgetTone.ink)
            }
            ForEach(rows, id: \.id) { task in
                JarvisWidgetTaskRow(
                    title: task.title,
                    trailing: JarvisWidgetAgenda.trailing(task, now: entry.date, language: language),
                    late: JarvisWidgetAgenda.isLate(task, now: entry.date)
                )
            }
        }
    }
}
