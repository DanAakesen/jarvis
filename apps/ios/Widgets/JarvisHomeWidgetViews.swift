import JarvisCore
import SwiftUI
import WidgetKit

/// Jarvis (small): the mark, a Talk button and a chat button. The header says when something waits on the user.
struct JarvisHomeSmallWidgetView: View {
    let entry: JarvisWidgetEntry

    var body: some View {
        let language = entry.language
        VStack(spacing: 0) {
            JarvisWidgetHeader(
                title: "Jarvis",
                trailing: JarvisWidgetAgenda.needsYou(entry),
                trailingIsAccent: true
            )
            Spacer(minLength: 0)
            JarvisWidgetMark(size: 44)
            Spacer(minLength: 0)
            HStack(spacing: 6) {
                JarvisWidgetOpenButton(topic: .voice) {
                    JarvisWidgetPill(icon: .micFill, title: JarvisWidgetCopy.talk.text(language: language), isPrimary: true)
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
}

/// Today (medium): the entries still to come on the left, the open tasks on the right.
struct JarvisHomeMediumWidgetView: View {
    let entry: JarvisWidgetEntry

    var body: some View {
        let language = entry.language
        JarvisWidgetStateView(state: entry.agenda, language: language, emptyCopy: .nothingPlanned, skeletonRows: 3) { data, stale in
            VStack(alignment: .leading, spacing: 9) {
                JarvisWidgetHeader(
                    title: "\(JarvisWidgetCopy.today.text(language: language)) \u{00b7} \(JarvisWidgetAgenda.shortDay(entry.date, language: language))",
                    trailing: tasksText(language: language)
                )
                HStack(alignment: .top, spacing: 14) {
                    events(data, language: language)
                    tasks(language: language)
                }
                .frame(maxHeight: .infinity, alignment: .top)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            .jarvisWidgetStaleAppearance(stale)
        }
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
                    .foregroundStyle(JarvisWidgetTone.inkMuted)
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
                    .foregroundStyle(JarvisWidgetTone.inkMuted)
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
        JarvisWidgetStateView(state: entry.agenda, language: language, emptyCopy: .nothingPlanned, skeletonRows: 4) { data, stale in
            VStack(alignment: .leading, spacing: 9) {
                JarvisWidgetHeader(
                    title: JarvisWidgetAgenda.longDay(entry.date, language: language),
                    trailing: JarvisWidgetAgenda.needsYou(entry),
                    trailingIsAccent: true
                )
                JarvisWidgetDivider()
                events(data, language: language)
                JarvisWidgetDivider()
                tasks(language: language)
                Spacer(minLength: 0)
                if let line = JarvisWidgetAgenda.healthLine(entry) {
                    JarvisWidgetFooter(text: line)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            .jarvisWidgetStaleAppearance(stale)
        }
        .jarvisWidgetSurface()
    }

    private func events(_ data: JarvisAgendaWidgetData, language: JarvisAppLanguage) -> some View {
        let rows = JarvisWidgetAgenda.visibleEvents(data, at: entry.date, limit: 5)
        return VStack(alignment: .leading, spacing: 8) {
            if rows.isEmpty {
                Text(JarvisWidgetCopy.nothingMoreToday.text(language: language))
                    .font(JarvisWidgetType.text(12))
                    .foregroundStyle(JarvisWidgetTone.inkMuted)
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
                    .foregroundStyle(JarvisWidgetTone.inkMuted)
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
