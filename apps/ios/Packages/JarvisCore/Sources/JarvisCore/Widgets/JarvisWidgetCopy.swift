import Foundation

/// Every string the Gym, Factory, Notes and Home widgets draw. Task titles and status lines inside the
/// snapshot are written by the app.
public enum JarvisWidgetCopy: String, CaseIterable, Sendable {
    case steps, workouts, ofGoal, thisWeek, lift, run, kilometers, calories, average
    case factory, softwareFactory, running, awaiting, review, failed, done, waiting, paused
    case approve, pause, resume, retry
    case loading, emptyGym, emptyFactory, emptyTasks, error, offline, noTasks
    case displayNameGym, displayNameFactory
    case expiresAt, sessionEnded, checksRunning, checksPassed, checksFailed, pullRequest
    case upcoming, upToDate, anyTime
    case displayNameNotes, displayNameHome, notes, tasks, approvals, health
    case taskTodayOne, taskTodayMany, noTasksTodayAccent, noTasksTodayRest, latestNote, latestNotes, edited, emptyNotes
    case runOne, runMany, allQuiet
    case workoutsOfTarget, goalReached, toGo
    case upNext, today, nothingPlanned, nothingMoreToday, now, talk, voice, chat, dictate, dictateHint
    case inMinutes, inHoursMinutes, inHours, tomorrow, moreThisWeek, needsYou, openApp
    case minutesShort, hoursShort, hoursMinutesShort, factoryCounts, tasksCaption, late, needsYouCount, then, healthPeriod, healthAt
    case displayNameHomeBriefing, noBriefing
    case delivery, working, queued, doneTitle, emptyDelivery, deliveryNeedsYou, deliveryAsOf, deliveryNothingOpen
    case awaitingTest
    case releases, factoryToday, emptyReleases
    public func text(language: JarvisAppLanguage) -> String {
        Self.table[self] ?? ""
    }

    private static let table: [JarvisWidgetCopy: String] = [
        .steps: "Steps",
        .workouts: "Workouts",
        .ofGoal: "of %@",
        .thisWeek: "this week",
        .lift: "Lifts",
        .run: "Runs",
        .kilometers: "Kilometres",
        .calories: "Calories",
        .average: "Avg.",
        .factory: "Factory",
        .softwareFactory: "Software Factory",
        .running: "Running",
        .awaiting: "Needs you",
        .review: "In review",
        .failed: "Failed",
        .done: "done",
        .waiting: "Waiting",
        .paused: "Paused",
        .approve: "Approve",
        .pause: "Pause",
        .resume: "Resume",
        .retry: "Retry",
        .loading: "Loading…",
        .emptyGym: "No training data yet",
        .emptyFactory: "No tasks",
        .emptyTasks: "No tasks today",
        .error: "Couldn't load data",
        .offline: "Offline",
        .noTasks: "No active tasks",
        .displayNameGym: "Gym",
        .displayNameFactory: "Factory",
        .expiresAt: "Expires at %@",
        .sessionEnded: "Session ended unexpectedly",
        .checksRunning: "checks running",
        .checksPassed: "checks passed",
        .checksFailed: "checks failed",
        .pullRequest: "PR %@",
        .displayNameNotes: "Notes",
        .displayNameHome: "Home",
        .notes: "Notes",
        .tasks: "Tasks",
        .upcoming: "Upcoming",
        .upToDate: "You\u{2019}re up to date",
        .anyTime: "Any time",
        .approvals: "Approvals",
        .health: "Health",
        .taskTodayOne: "task today",
        .taskTodayMany: "tasks today",
        .noTasksTodayAccent: "No tasks",
        .noTasksTodayRest: "today",
        .latestNote: "Latest note: %@",
        .latestNotes: "Latest notes",
        .edited: "Edited %@",
        .emptyNotes: "No tasks or notes",
        .runOne: "run in progress",
        .runMany: "runs in progress",
        .allQuiet: "All quiet",
        .workoutsOfTarget: "Workouts %@ of %@",
        .goalReached: "Goal reached",
        .toGo: "%@ to go",
        .upNext: "Up next",
        .today: "Today",
        .nothingPlanned: "Nothing planned",
        .nothingMoreToday: "Nothing more today",
        .now: "Now",
        .talk: "Talk",
        .voice: "Voice",
        .chat: "Chat",
        .dictate: "Dictate",
        .dictateHint: "Say one thing. Jarvis files it.",
        .inMinutes: "in %@ min",
        .inHoursMinutes: "in %@ h %@ min",
        .inHours: "in %@ h",
        .tomorrow: "Tomorrow",
        .moreThisWeek: "%@ more this week",
        .needsYou: "Needs you",
        .openApp: "Open Jarvis",
        .minutesShort: "%@ min",
        .hoursShort: "%@ h",
        .hoursMinutesShort: "%@ h %@ min",
        .factoryCounts: "%d running \u{00b7} %d review \u{00b7} %d failed",
        .tasksCaption: "tasks",
        .late: "Late",
        .needsYouCount: "%@ needs you",
        .then: "Then %@ %@",
        .healthPeriod: "Health \u{00b7} 30 days",
        .healthAt: "Apple Health %@",
        .displayNameHomeBriefing: "Home briefing",
        .noBriefing: "No briefing right now",
        .delivery: "Factory",
        .working: "Working",
        .queued: "Queued",
        .doneTitle: "Done",
        .emptyDelivery: "No Factory items",
        .deliveryNeedsYou: "%@ need you",
        .deliveryAsOf: "As of %@",
        .deliveryNothingOpen: "Nothing open",
        .awaitingTest: "Awaiting test",
        .releases: "Releases",
        .factoryToday: "Factory today",
        .emptyReleases: "No releases yet",
    ]

    public func formatted(_ argument: String, language: JarvisAppLanguage) -> String {
        String(format: text(language: language), argument)
    }

    public func formatted(_ first: String, _ second: String, language: JarvisAppLanguage) -> String {
        String(format: text(language: language), first, second)
    }
}

public enum JarvisWidgetFormat {
    /// "af 8,0k" / "of 8.0k".
    public static func ofGoal(_ goal: Int, language: JarvisAppLanguage) -> String {
        JarvisWidgetCopy.ofGoal.formatted(JarvisNumberFormat.compactOneDecimal(goal, language: language), language: language)
    }

    /// "3/4", or just the count when no target is set.
    public static func progress(_ done: Int, of target: Int) -> String {
        target > 0 ? "\(done)/\(target)" : "\(done)"
    }

    /// Steps in full below 1,000 and with k above: "6,4k" / "6.4k".
    public static func count(_ value: Int, language: JarvisAppLanguage) -> String {
        JarvisNumberFormat.compactOneDecimal(value, language: language)
    }

    /// One letter per day, oldest first, ending on `lastDay`: "M T O T F L S" in Danish, "M T W T F S S" in English.
    public static func dayLetters(endingOn lastDay: Date, language: JarvisAppLanguage, calendar: Calendar = .current) -> [String] {
        var calendar = calendar
        calendar.locale = language.locale
        let symbols = calendar.veryShortStandaloneWeekdaySymbols
        return (0..<JarvisWidgetSnapshot.days).reversed().map { offset in
            let day = calendar.date(byAdding: .day, value: -offset, to: lastDay) ?? lastDay
            return symbols[calendar.component(.weekday, from: day) - 1]
        }
    }
}

extension JarvisWidgetFormat {
    /// Kilometres with at most one decimal: "5,2" / "5.2".
    public static func kilometers(_ value: Double, language: JarvisAppLanguage) -> String {
        let formatter = NumberFormatter()
        formatter.locale = language.locale
        formatter.numberStyle = .decimal
        formatter.usesGroupingSeparator = false
        formatter.maximumFractionDigits = 1
        return formatter.string(from: NSNumber(value: value)) ?? "0"
    }
}

/// The one-line phrases of the Notes and Home widgets. Pure, so the package tests cover every wording.
public enum JarvisWidgetPhrase {
    /// "1 task today" / "3 tasks today".
    public static func tasksToday(_ count: Int, language: JarvisAppLanguage) -> String {
        "\(count) \(label(count, one: .taskTodayOne, many: .taskTodayMany, language: language))"
    }

    /// The label under the count, without the number.
    public static func label(_ count: Int, one: JarvisWidgetCopy, many: JarvisWidgetCopy, language: JarvisAppLanguage) -> String {
        (count == 1 ? one : many).text(language: language)
    }

    /// "3 tasks today. Latest note: TITLE." With no tasks the count reads "No tasks today"; with no notes the second
    /// sentence is left out.
    public static func notes(_ data: JarvisNotesWidgetData, language: JarvisAppLanguage) -> String {
        let first = data.tasksToday == 0
            ? noTasksToday(language: language)
            : tasksToday(data.tasksToday, language: language)
        guard let note = data.notes.first else { return first + "." }
        return "\(first). \(JarvisWidgetCopy.latestNote.formatted(note.title, language: language))."
    }

    public static func noTasksToday(language: JarvisAppLanguage) -> String {
        "\(JarvisWidgetCopy.noTasksTodayAccent.text(language: language)) \(JarvisWidgetCopy.noTasksTodayRest.text(language: language))"
    }

    /// "1 needs you" / "2 need you", for decisions only; a test is never part of it (#2761).
    public static func needsYou(_ count: Int, language: JarvisAppLanguage) -> String {
        (count == 1 ? JarvisWidgetCopy.needsYouCount : .deliveryNeedsYou).formatted(String(count), language: language)
    }

    /// What leads where space is tight: the decisions that need him, else the tests. Never their sum.
    public static func lead(decisions: Int, tests: Int, language: JarvisAppLanguage) -> String? {
        if decisions > 0 { return needsYou(decisions, language: language) }
        return tests > 0 ? FactoryAwaitingTest.tests(tests) : nil
    }

    /// The lead figure as a line of its own. Zero is left unsaid only while the count is current; with an `asOf` it
    /// shows, so an old "nothing" never reads as quiet.
    public static func decisionLine(
        _ decisions: Int, tests: Int = 0, asOf: String?, language: JarvisAppLanguage
    ) -> String? {
        let lead = lead(decisions: decisions, tests: tests, language: language)
        guard let asOf else { return lead }
        return "\(lead ?? needsYou(0, language: language)) \u{00b7} \(asOf)"
    }

    /// The Factory's figures on the Lock Screen: the decisions, else the tests, with failed tasks beside them, else
    /// paused or stuck ones when nothing waits for Dan. Nil when there is none of these.
    public static func factoryAttention(_ data: JarvisFactoryWidgetData, language: JarvisAppLanguage) -> String? {
        let lead = lead(decisions: data.count(.awaiting), tests: data.count(.test), language: language)
        let failed = data.count(.failed), waiting = data.count(.waiting)
        var parts = lead.map { [$0] } ?? []
        if failed > 0 {
            parts.append("\(failed) \(JarvisWidgetCopy.failed.text(language: language).lowercased())")
        } else if lead == nil, waiting > 0 {
            parts.append("\(waiting) \(JarvisWidgetCopy.waiting.text(language: language).lowercased())")
        }
        return parts.isEmpty ? nil : parts.joined(separator: " \u{00b7} ")
    }

    /// The two lines under the Lock Screen Factory title. An old or partial read takes the second one for its age and
    /// scope, so a long first line never cuts them off. "All quiet" is only said of a current, complete read.
    public static func factoryLockLines(
        _ data: JarvisFactoryWidgetData, asOf: String?, language: JarvisAppLanguage
    ) -> (first: String, second: String?) {
        let attention = factoryAttention(data, language: language)
        if let asOf { return (attention ?? needsYou(0, language: language), asOf) }
        return (attention ?? JarvisWidgetCopy.allQuiet.text(language: language), factoryLockDetail(data))
    }

    /// The tests beside the decisions that lead, or with nothing for Dan the pull request with failed checks or in
    /// review. A failed row with Retry is a crashed session, not a pull request.
    public static func factoryLockDetail(_ data: JarvisFactoryWidgetData) -> String? {
        guard data.needsYouTotal == 0 else {
            let tests = data.count(.test)
            return data.count(.awaiting) > 0 && tests > 0 ? FactoryAwaitingTest.tests(tests) : nil
        }
        let failed = data.tasks.first { $0.status == .failed && $0.action != .retry }
        return (failed ?? data.tasks.first { $0.status == .review })?.detail
    }

    /// The Home "Now" phrase: decisions, else tests, then runs in progress, otherwise "All quiet".
    public static func now(_ data: JarvisHomeWidgetData, language: JarvisAppLanguage) -> String {
        if let lead = lead(decisions: data.approvals, tests: data.tests ?? 0, language: language) { return lead }
        if data.running > 0 {
            return "\(data.running) \(label(data.running, one: .runOne, many: .runMany, language: language))"
        }
        return JarvisWidgetCopy.allQuiet.text(language: language)
    }

    /// "Workouts 2 of 4" with a short phrase: "Goal reached" or "2 to go". Without a target it is just the count.
    public static func gym(_ data: JarvisGymWidgetData, language: JarvisAppLanguage) -> (title: String, detail: String?) {
        let done = data.workoutsDone, target = data.workoutsTarget
        guard target > 0 else {
            return ("\(JarvisWidgetCopy.workouts.text(language: language)) \(done)", nil)
        }
        let detail = done >= target
            ? JarvisWidgetCopy.goalReached.text(language: language)
            : JarvisWidgetCopy.toGo.formatted(String(target - done), language: language)
        return (JarvisWidgetCopy.workoutsOfTarget.formatted(String(done), String(target), language: language), detail)
    }

    /// "14:00" in the 24-hour clock the widgets use everywhere.
    public static func time(_ date: Date, language: JarvisAppLanguage, calendar: Calendar = .current) -> String {
        clock(date, language: language, calendar: calendar)
    }

    /// "in 25 min", "in 2 h", "in 1 h 5 min"; an event that has started reads "Now".
    public static func countdown(from now: Date, to date: Date, language: JarvisAppLanguage) -> String {
        let minutes = Int((date.timeIntervalSince(now) / 60).rounded(.up))
        guard minutes > 0 else { return JarvisWidgetCopy.now.text(language: language) }
        guard minutes >= 60 else { return JarvisWidgetCopy.inMinutes.formatted(String(minutes), language: language) }
        let hours = String(minutes / 60)
        let rest = minutes % 60
        return rest == 0
            ? JarvisWidgetCopy.inHours.formatted(hours, language: language)
            : JarvisWidgetCopy.inHoursMinutes.formatted(hours, String(rest), language: language)
    }

    /// "30 min", "1 h", "1 h 15 min".
    public static func duration(from start: Date, to end: Date, language: JarvisAppLanguage) -> String {
        let minutes = max(Int((end.timeIntervalSince(start) / 60).rounded()), 0)
        guard minutes >= 60 else { return JarvisWidgetCopy.minutesShort.formatted(String(minutes), language: language) }
        let rest = minutes % 60
        return rest == 0
            ? JarvisWidgetCopy.hoursShort.formatted(String(minutes / 60), language: language)
            : JarvisWidgetCopy.hoursMinutesShort.formatted(String(minutes / 60), String(rest), language: language)
    }

    /// "2 running · 1 review · 0 failed"
    public static func factoryCounts(_ data: JarvisFactoryWidgetData, language: JarvisAppLanguage) -> String {
        String(
            format: JarvisWidgetCopy.factoryCounts.text(language: language),
            data.count(.running), data.count(.review), data.count(.failed)
        )
    }

    /// A task's time of day, or its date when it has none.
    public static func when(_ task: JarvisNotesWidgetData.Task, language: JarvisAppLanguage, calendar: Calendar = .current) -> String? {
        if let time = task.time { return time }
        guard let date = task.dueDate else { return nil }
        return shortDate(date, language: language, calendar: calendar)
    }

    public static func due(_ task: JarvisNotesWidgetData.Task, future: Bool, language: JarvisAppLanguage) -> String {
        guard future, let date = task.dueDate else { return task.time ?? JarvisWidgetCopy.anyTime.text(language: language) }
        let day = shortDate(date, language: language, calendar: .current)
        return [day, task.time].compactMap { $0 }.joined(separator: " \u{00b7} ")
    }

    /// When a note was last edited: the time today, the date otherwise.
    public static func edited(_ date: Date, now: Date, language: JarvisAppLanguage, calendar: Calendar = .current) -> String {
        let text = calendar.isDate(date, inSameDayAs: now)
            ? clock(date, language: language, calendar: calendar)
            : shortDate(date, language: language, calendar: calendar)
        return JarvisWidgetCopy.edited.formatted(text, language: language)
    }

    private static func clock(_ date: Date, language: JarvisAppLanguage, calendar: Calendar) -> String {
        let formatter = DateFormatter()
        formatter.locale = language.locale
        formatter.calendar = calendar
        formatter.timeZone = calendar.timeZone
        formatter.dateFormat = "HH:mm"
        return formatter.string(from: date)
    }

    static func shortDate(_ date: Date, language: JarvisAppLanguage, calendar: Calendar) -> String {
        let formatter = DateFormatter()
        formatter.locale = language.locale
        formatter.calendar = calendar
        formatter.timeZone = calendar.timeZone
        formatter.setLocalizedDateFormatFromTemplate("dMMM")
        return formatter.string(from: date)
    }
}
