import JarvisCore
import SwiftUI

/// The Today card on Home (#2441, design A): what is next in large type and at most three dated rows. No prose and
/// nothing written by a model: `JarvisHomeTodayCard` picks the content from the calendar entries and open tasks
/// Home already loaded, and it is recomputed every minute so the countdown stays current without a fetch.
struct JarvisHomeTodayPanel<Accessory: View>: View {
    let calendarSection: JarvisTodaySection<[JarvisTodayCalendarEntry]>
    let taskSection: JarvisTodaySection<JarvisTodayTaskData>
    let subtitle: String?
    let language: JarvisAppLanguage
    let calendar: Calendar
    /// A fixed clock for the fixture run; nil follows the real minute.
    let fixedNow: Date?
    @ViewBuilder let accessory: () -> Accessory
    let onOpenEvent: (JarvisTodayCalendarEntry) -> Void
    let onOpenTask: (VaultTask) -> Void
    let onOpenTasks: () -> Void
    let onRetry: () -> Void
    let onRetryTasks: () -> Void

    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.dynamicTypeSize) private var typeSize

    private func copy(_ key: JarvisTodayLocalizationKey) -> String {
        JarvisTodayLocalization.string(key, language: language)
    }

    var body: some View {
        JarvisPanel(title: copy(.panelToday), subtitle: subtitle, accessory: accessory) {
            if let fixedNow {
                content(now: fixedNow)
            } else {
                TimelineView(.everyMinute) { context in content(now: context.date) }
            }
        }
        .accessibilityIdentifier("today.panel")
    }

    @ViewBuilder
    private func content(now: Date) -> some View {
        let calendarValue = calendarSection.value
        let tasks = taskSection.value?.tasks
        if calendarValue == nil, tasks == nil, !calendarSection.isLoading, !taskSection.isLoading,
           calendarSection.failure != .unavailable, taskSection.failure != .unavailable {
            JarvisFailureNotice(title: copy(.loadFailed), actionTitle: copy(.retry), action: onRetry)
                .accessibilityIdentifier("today.failed")
        } else {
            let card = JarvisHomeTodayCard(entries: calendarValue ?? [], tasks: tasks ?? [], now: now, calendar: calendar)
            VStack(alignment: .leading, spacing: theme.spacing.medium) {
                nextUpBlock(card.nextUp)
                rowsBlock(card, entriesLoaded: calendarValue != nil)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    // MARK: Next up

    @ViewBuilder
    private func nextUpBlock(_ next: JarvisHomeTodayCard.NextUp?) -> some View {
        if calendarSection.value != nil {
            Group {
                if let next {
                    JarvisRowButton(identifier: "today.next") { onOpenEvent(next.entry) } content: { nextUpRow(next) }
                        .accessibilityHint(copy(.openCalendar))
                } else {
                    Text(copy(.nothingNext))
                        .jarvisType(.bodySmall)
                        .foregroundStyle(design.palette.inkMuted)
                        .fixedSize(horizontal: false, vertical: true)
                        .accessibilityIdentifier("today.next.none")
                }
            }
            .jarvisStale(calendarSection.failure != nil)
        } else if calendarSection.isLoading {
            nextUpPlaceholder
        } else if calendarSection.failure == .unavailable {
            JarvisEmptyState(title: copy(.calendarUnavailable))
        } else {
            JarvisFailureNotice(title: copy(.loadFailed), message: copy(.calendarFailed), actionTitle: copy(.retry),
                                action: onRetry)
        }
    }

    private func nextUpRow(_ next: JarvisHomeTodayCard.NextUp) -> some View {
        let palette = design.palette
        let time = Text(JarvisTodayGreeting.timeText(next.entry.start, language: language, calendar: calendar))
            .jarvisType(.numLG)
            .foregroundStyle(palette.ink)
        let what = VStack(alignment: .leading, spacing: theme.spacing.xxSmall) {
            Text(next.entry.title)
                .jarvisType(.heading)
                .foregroundStyle(palette.ink)
                .lineLimit(1)
            if let place = next.entry.location?.trimmingCharacters(in: .whitespacesAndNewlines), !place.isEmpty {
                Text(place)
                    .jarvisType(.bodySmall)
                    .foregroundStyle(palette.inkMuted)
                    .lineLimit(1)
            }
        }
        let pill = JarvisInlineTag(title: pillText(next), isAccent: !next.isTomorrow)
            .fixedSize()
        return Group {
            if typeSize.isAccessibilitySize {
                VStack(alignment: .leading, spacing: theme.spacing.xSmall) {
                    time
                    what
                    pill
                }
            } else {
                HStack(alignment: .center, spacing: theme.spacing.medium) {
                    time
                    what.frame(maxWidth: .infinity, alignment: .leading)
                    pill
                }
            }
        }
        .padding(.vertical, theme.spacing.xxSmall)
    }

    private func pillText(_ next: JarvisHomeTodayCard.NextUp) -> String {
        if next.isInProgress {
            let end = JarvisTodayGreeting.timeText(next.entry.end, language: language, calendar: calendar)
            return JarvisTodayLocalization.string(.nowUntil, text: end, language: language)
        }
        if next.isTomorrow { return copy(.tomorrow) }
        return JarvisTodayLocalization.string(
            .inTime, text: JarvisHomeTodayCard.countdownText(minutes: next.minutesUntilStart), language: language
        )
    }

    private var nextUpPlaceholder: some View {
        HStack(alignment: .center, spacing: theme.spacing.medium) {
            JarvisSkeletonLine(width: theme.size.statMinimumWidth, height: theme.size.skeletonLineHeight * 2)
            VStack(alignment: .leading, spacing: theme.spacing.small) {
                JarvisSkeletonLine(width: JarvisHomeMetrics.skeletonShortWidth)
                JarvisSkeletonLine(width: JarvisHomeMetrics.skeletonShortWidth / 2)
            }
            Spacer(minLength: 0)
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(copy(.loading))
    }

    // MARK: Dated rows

    @ViewBuilder
    private func rowsBlock(_ card: JarvisHomeTodayCard, entriesLoaded: Bool) -> some View {
        if taskSection.value != nil || (taskSection.failure == .unavailable && entriesLoaded) {
            if !card.rows.isEmpty {
                let labels = card.rows.map(dateLabel)
                VStack(spacing: 0) {
                    ForEach(card.rows) { row in
                        JarvisDivider()
                        datedRow(row, labels: labels)
                    }
                    if card.moreCount > 0 {
                        JarvisDivider()
                        moreRow(card.moreCount)
                    }
                }
                .jarvisStale(taskSection.failure != nil && taskSection.failure != .unavailable)
            }
        } else if taskSection.isLoading {
            rowsPlaceholder
        } else if taskSection.failure != .unavailable {
            JarvisFailureNotice(title: copy(.loadFailed), message: copy(.tasksFailed), actionTitle: copy(.retry),
                                action: onRetryTasks)
        }
    }

    private func datedRow(_ row: JarvisHomeTodayCard.DatedRow, labels: [String]) -> some View {
        let palette = design.palette
        let label = dateLabel(row)
        let dateColor = row.day == .overdue ? palette.critical : row.isNearest ? palette.accentInk : palette.inkMuted
        return JarvisRowButton(identifier: "today.row." + row.id) { open(row) } content: {
            HStack(spacing: theme.spacing.small) {
                // Every visible label sits underneath, hidden, so the titles start on one line at any text size.
                ZStack(alignment: .leading) {
                    ForEach(labels, id: \.self) { Text($0).jarvisType(.numSM).hidden() }
                    Text(label).jarvisType(.numSM).foregroundStyle(dateColor)
                }
                .padding(.trailing, theme.spacing.xSmall)
                if row.isHighPriority {
                    JarvisStatusDot(tone: .bad)
                }
                Text(title(row.items.first))
                    .jarvisType(.body)
                    .foregroundStyle(palette.ink)
                    .lineLimit(1)
                    .frame(maxWidth: .infinity, alignment: .leading)
                if let meta = meta(row) {
                    Text(meta)
                        .jarvisType(.caption)
                        .monospacedDigit()
                        .foregroundStyle(palette.inkMuted)
                        .lineLimit(1)
                        .fixedSize()
                }
                JarvisIcon(.chevronRight)
                    .font(JarvisFont.font(.caption))
                    .foregroundStyle(palette.inkFaint)
                    .accessibilityHidden(true)
            }
        }
        .accessibilityLabel(accessibilityText(row, label: label))
        .accessibilityHint(hint(row))
    }

    private func hint(_ row: JarvisHomeTodayCard.DatedRow) -> String {
        if opensTasks(row) { return copy(.openTasks) }
        if let first = row.items.first, isTask(first) { return copy(.openTask) }
        return copy(.openCalendar)
    }

    private func moreRow(_ count: Int) -> some View {
        JarvisRowButton(identifier: "today.row.more", action: onOpenTasks) {
            HStack(spacing: theme.spacing.small) {
                Text(JarvisTodayLocalization.string(.moreItems, count: count, language: language))
                    .jarvisType(.body)
                    .foregroundStyle(design.palette.inkMuted)
                    .frame(maxWidth: .infinity, alignment: .leading)
                JarvisIcon(.chevronRight)
                    .font(JarvisFont.font(.caption))
                    .foregroundStyle(design.palette.inkFaint)
                    .accessibilityHidden(true)
            }
        }
        .accessibilityHint(copy(.openTasks))
    }

    private var rowsPlaceholder: some View {
        VStack(spacing: 0) {
            ForEach(0..<JarvisHomeTodayCard.maximumRows, id: \.self) { _ in
                JarvisDivider()
                HStack(spacing: theme.spacing.medium) {
                    JarvisSkeletonLine(width: theme.size.statMinimumWidth / 2)
                    JarvisSkeletonLine(width: nil)
                }
                .frame(minHeight: theme.size.touchTarget)
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(copy(.loading))
    }

    // MARK: Row content

    private func open(_ row: JarvisHomeTodayCard.DatedRow) {
        if opensTasks(row) { onOpenTasks(); return }
        switch row.items.first {
        case .task(let task): onOpenTask(task)
        case .event(let entry): onOpenEvent(entry)
        case nil: break
        }
    }

    /// One item opens itself; several open Tasks, unless they are all events, which open the first in Calendar.
    private func opensTasks(_ row: JarvisHomeTodayCard.DatedRow) -> Bool {
        row.count > 1 && row.items.contains(where: isTask)
    }

    private func isTask(_ item: JarvisHomeTodayCard.Item) -> Bool {
        if case .task = item { return true }
        return false
    }

    private func title(_ item: JarvisHomeTodayCard.Item?) -> String {
        switch item {
        case .task(let task): JarvisTaskTitle.plain(task.text)
        case .event(let entry): entry.title
        case nil: ""
        }
    }

    /// "3 · 13:30" when several share the date, the time alone for one timed item.
    private func meta(_ row: JarvisHomeTodayCard.DatedRow) -> String? {
        let parts = [row.count > 1 ? String(row.count) : nil, row.time].compactMap { $0 }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    private func dateLabel(_ row: JarvisHomeTodayCard.DatedRow) -> String {
        switch row.day {
        case .overdue:
            return copy(.overdue)
        case .day(let key):
            guard let date = JarvisHomeTodayCard.date(forDay: key, calendar: calendar) else { return key }
            let formatter = DateFormatter()
            formatter.locale = language.locale
            formatter.calendar = calendar
            formatter.timeZone = calendar.timeZone
            formatter.setLocalizedDateFormatFromTemplate("EEEd")
            return formatter.string(from: date).replacingOccurrences(of: ",", with: "")
                .replacingOccurrences(of: ".", with: "")
        }
    }

    private func accessibilityText(_ row: JarvisHomeTodayCard.DatedRow, label: String) -> String {
        var parts = [label, title(row.items.first)]
        if row.isHighPriority { parts.append(copy(.highPriority)) }
        if let meta = meta(row) { parts.append(meta) }
        return parts.joined(separator: ", ")
    }
}
