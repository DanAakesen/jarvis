import JarvisCore
import SwiftUI
import WidgetKit

/// Upcoming tasks: a header, then open tasks as rings with their time, and the next task of a coming day under a line.
struct JarvisUpcomingWidgetView: View {
    let entry: JarvisWidgetEntry
    let family: WidgetFamily

    private var rowLimit: Int {
        switch family {
        case .systemSmall: 3
        case .systemLarge: 7
        default: 3
        }
    }

    var body: some View {
        Group {
            if case .empty = entry.notes {
                layout(nil)
            } else {
                JarvisWidgetStateView(state: entry.notes, language: entry.language, emptyCopy: .upToDate, skeletonRows: rowLimit) { data, stale in
                    layout(data)
                        .jarvisWidgetStaleAppearance(stale)
                }
            }
        }
        .jarvisWidgetSurface()
    }

    private func layout(_ data: JarvisNotesWidgetData?) -> some View {
        let language = entry.language
        let count = data?.tasksToday ?? 0
        return VStack(alignment: .leading, spacing: 8) {
            JarvisWidgetHeader(
                title: JarvisWidgetCopy.upcoming.text(language: language),
                trailing: count > 0 ? String(count) : nil
            )
            if let data, !data.tasks.isEmpty {
                ForEach(data.tasks.prefix(rowLimit)) { task in row(task, future: false) }
            } else {
                Text(JarvisWidgetCopy.upToDate.text(language: language))
                    .font(JarvisWidgetType.text(14, .semibold))
                    .foregroundStyle(JarvisWidgetTone.ink)
            }
            // Coming days fill the rows today leaves free, so a quiet day reads as a list, not one row in empty space.
            if family != .systemSmall, let future = data?.futureTasks, !future.isEmpty {
                JarvisWidgetDivider()
                ForEach(future.prefix(futureLimit(today: data?.tasks.count ?? 0))) { task in row(task, future: true) }
            }
            Spacer(minLength: 0)
            if family == .systemSmall, let data {
                let more = data.moreThisWeek(shown: min(data.tasks.count, rowLimit), at: entry.date, calendar: .current)
                if more > 0 {
                    JarvisWidgetFooter(text: JarvisWidgetCopy.moreThisWeek.formatted(String(more), language: language))
                }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }

    /// At least the next one; more when today shows fewer than the widget's rows.
    private func futureLimit(today: Int) -> Int {
        max(1, rowLimit - min(today, rowLimit))
    }

    private func row(_ task: JarvisNotesWidgetData.Task, future: Bool) -> some View {
        let language = entry.language
        return JarvisWidgetTaskRow(
            title: JarvisTaskTitle.plain(task.title),
            trailing: future
                ? JarvisWidgetPhrase.due(task, future: true, language: language)
                : JarvisWidgetAgenda.trailing(task, now: entry.date, language: language),
            late: !future && JarvisWidgetAgenda.isLate(task, now: entry.date)
        )
        .privacySensitive()
        .accessibilityIdentifier("widget.tasks.row.\(task.id)")
    }
}
