import JarvisCore
import SwiftUI
import WidgetKit

/// Small pure helpers the calendar and task widgets share: what to list, what is late, and the short lines.
enum JarvisWidgetAgenda {
    /// "2 need you" while a decision waits. Once the count is not current it shows at zero too, unless tests are what
    /// waits.
    static func needsYou(_ entry: JarvisWidgetEntry) -> String? {
        guard case .content(let data, _) = entry.home,
              data.approvals > 0 || (data.tests ?? 0) == 0 && decisionsAsOf(entry) != nil else {
            return nil
        }
        return JarvisWidgetPhrase.needsYou(data.approvals, language: entry.language)
    }

    /// Red while a decision waits, blue while only tests do, else the view's own colour.
    static func needsYouColour(_ entry: JarvisWidgetEntry) -> Color? {
        guard case .content(let data, _) = entry.home, data.needsYouTotal > 0 else { return nil }
        return JarvisWidgetNeedsYou.colour(decisions: data.approvals, tests: data.tests ?? 0)
    }

    /// "As of 12:00" once the decision count is not current, and its scope when it covers only some projects.
    static func decisionsAsOf(_ entry: JarvisWidgetEntry) -> String? {
        guard case .content(let data, let stale) = entry.home else { return nil }
        return JarvisWidgetPhrase.asOf(
            data.generatedAt, scope: data.scope, isStale: stale, now: entry.date, language: entry.language)
    }

    /// The figure a header leads with: decisions, else tests, else zero once the count is not current.
    static func headerLine(_ entry: JarvisWidgetEntry) -> String? {
        guard case .content(let data, _) = entry.home else { return nil }
        return JarvisWidgetPhrase.lead(
            decisions: data.approvals, tests: data.tests ?? 0, language: entry.language
        ) ?? needsYou(entry)
    }

    /// What needs Dan, then what waits for a test and the age, as one line. `leadOnly` leaves the tests out beside
    /// decisions where space is tight.
    static func needsLine(_ entry: JarvisWidgetEntry, leadOnly: Bool = false) -> Text? {
        guard case .content(let data, _) = entry.home else { return nil }
        let tests = data.tests ?? 0
        var parts: [Text] = []
        if let decisions = needsYou(entry) {
            parts.append(Text(verbatim: decisions).foregroundStyle(
                data.approvals > 0 ? JarvisWidgetTone.factory(.decision) : JarvisWidgetTone.ink))
        }
        if tests > 0, !(leadOnly && data.approvals > 0) {
            parts.append(Text(verbatim: FactoryAwaitingTest.tests(tests))
                .foregroundStyle(JarvisWidgetTone.factory(.test)))
        }
        guard var line = parts.first else { return nil }
        for part in parts.dropFirst() { line = Text("\(line) \u{00b7} \(part)") }
        if let age = decisionsAsOf(entry) { line = Text("\(line) \u{00b7} \(Text(verbatim: age))") }
        return line
    }

    /// Today's timed entries, keeping one finished entry for context and the ones that are still to come.
    static func visibleEvents(
        _ data: JarvisAgendaWidgetData, at date: Date, limit: Int, calendar: Calendar = .current
    ) -> [JarvisAgendaWidgetData.Event] {
        let all = data.timed(on: date, calendar: calendar)
        let firstOpen = all.firstIndex { $0.end > date } ?? all.count
        let start = max(0, min(firstOpen - 1, all.count - limit))
        return Array(all[start..<min(all.count, start + limit)])
    }

    /// The open tasks for today, as the app wrote them.
    static func openTasks(_ entry: JarvisWidgetEntry) -> [JarvisNotesWidgetData.Task] {
        guard case .content(let notes, _) = entry.notes else { return [] }
        return notes.tasks
    }

    /// Tasks still to come this week beyond the `shown` rows, for the "2 more this week" line.
    static func moreThisWeek(_ entry: JarvisWidgetEntry, shown: Int) -> Int {
        guard case .content(let notes, _) = entry.notes else { return 0 }
        return notes.moreThisWeek(shown: shown, at: entry.date, calendar: .current)
    }

    /// "Mon 7".
    static func shortDay(_ date: Date, language: JarvisAppLanguage) -> String {
        date.formatted(Date.FormatStyle().weekday(.abbreviated).day().locale(language.locale))
    }

    /// "Monday 7 December".
    static func longDay(_ date: Date, language: JarvisAppLanguage) -> String {
        date.formatted(Date.FormatStyle().weekday(.wide).day().month(.wide).locale(language.locale))
    }

    /// A task whose time of day has passed.
    static func isLate(_ task: JarvisNotesWidgetData.Task, now: Date, calendar: Calendar = .current) -> Bool {
        guard let time = task.time else { return false }
        let parts = time.split(separator: ":")
        guard parts.count == 2, let hour = Int(parts[0]), let minute = Int(parts[1]) else { return false }
        let current = calendar.dateComponents([.hour, .minute], from: now)
        return hour * 60 + minute < (current.hour ?? 0) * 60 + (current.minute ?? 0)
    }

    /// The right-hand text of a task row: "Late" once the time has passed, otherwise the time.
    static func trailing(_ task: JarvisNotesWidgetData.Task, now: Date, language: JarvisAppLanguage) -> String? {
        isLate(task, now: now) ? JarvisWidgetCopy.late.text(language: language) : task.time
    }

    /// "1 h · Office": how long the entry runs and where.
    static func detail(_ event: JarvisAgendaWidgetData.Event, language: JarvisAppLanguage) -> String {
        [JarvisWidgetPhrase.duration(from: event.start, to: event.end, language: language), event.location]
            .compactMap { $0 }
            .filter { !$0.isEmpty }
            .joined(separator: " \u{00b7} ")
    }

    /// "6.2k steps · Workouts 4 of 5": what the Day widget says about health, from data the app already writes.
    static func healthLine(_ entry: JarvisWidgetEntry) -> String? {
        guard case .content(let gym, _) = entry.gym else { return nil }
        let steps = "\(JarvisWidgetFormat.count(gym.stepsToday, language: entry.language)) "
            + JarvisWidgetCopy.steps.text(language: entry.language).lowercased()
        guard gym.workoutsTarget > 0 else { return steps }
        let workouts = JarvisWidgetCopy.workoutsOfTarget.formatted(
            String(gym.workoutsDone), String(gym.workoutsTarget), language: entry.language
        )
        return "\(steps) \u{00b7} \(workouts)"
    }
}

/// Up next (small): the next entry that has not ended, with its time, length, place and the one after it.
struct JarvisAgendaSmallWidgetView: View {
    let entry: JarvisWidgetEntry

    var body: some View {
        let language = entry.language
        JarvisWidgetStateView(state: entry.agenda, language: language, emptyCopy: .nothingPlanned, skeletonRows: 3) { data, stale in
            let upcoming = data.upcoming(at: entry.date)
            Group {
                if let next = upcoming.first {
                    card(next, following: upcoming.dropFirst().first, language: language)
                } else {
                    empty(language: language)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            .privacySensitive()
            .jarvisWidgetStaleAppearance(stale)
        }
        .jarvisWidgetSurface()
    }

    /// "Tomorrow", "Now", or a relative date the system keeps counting without a new timeline entry.
    private func headerTrailing(_ next: JarvisAgendaWidgetData.Event, language: JarvisAppLanguage) -> Text {
        guard Calendar.current.isDate(next.start, inSameDayAs: entry.date) else {
            return Text(verbatim: JarvisWidgetCopy.tomorrow.text(language: language))
        }
        guard next.start > entry.date else {
            return Text(verbatim: JarvisWidgetCopy.now.text(language: language))
        }
        return Text(next.start, style: .relative)
    }

    private func card(
        _ next: JarvisAgendaWidgetData.Event, following: JarvisAgendaWidgetData.Event?, language: JarvisAppLanguage
    ) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            JarvisWidgetHeader(
                title: JarvisWidgetCopy.upNext.text(language: language),
                trailingText: headerTrailing(next, language: language)
            )
            Spacer(minLength: 4)
            Text(JarvisWidgetPhrase.time(next.start, language: language))
                .font(JarvisWidgetType.text(30, .semibold))
                .tracking(-0.6)
                .monospacedDigit()
                .foregroundStyle(JarvisWidgetTone.ink)
            Text(next.title)
                .font(JarvisWidgetType.text(14, .semibold))
                .foregroundStyle(JarvisWidgetTone.ink)
                .lineLimit(2)
            Text(JarvisWidgetAgenda.detail(next, language: language))
                .font(JarvisWidgetType.text(12))
                .foregroundStyle(JarvisWidgetTone.ink)
                .lineLimit(1)
            Spacer(minLength: 4)
            if let following {
                JarvisWidgetFooter(text: JarvisWidgetCopy.then.formatted(
                    following.title, JarvisWidgetPhrase.time(following.start, language: language), language: language
                ))
            }
        }
    }

    private func empty(language: JarvisAppLanguage) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            JarvisWidgetHeader(title: JarvisWidgetCopy.upNext.text(language: language))
            Spacer(minLength: 0)
            Text(JarvisWidgetCopy.nothingMoreToday.text(language: language))
                .font(JarvisWidgetType.text(14, .semibold))
                .foregroundStyle(JarvisWidgetTone.ink)
            Spacer(minLength: 0)
        }
    }
}
