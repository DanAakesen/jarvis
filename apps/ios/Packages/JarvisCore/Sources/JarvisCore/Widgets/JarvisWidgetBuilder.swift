import Foundation

/// A logged workout with optional measured active energy.
public struct JarvisWidgetWorkout: Equatable, Sendable {
    public enum Kind: Sendable {
        case lift, run, other
    }

    public let date: Date
    public let kind: Kind
    public let kilometers: Double
    public let calories: Double?

    public init(date: Date, kind: Kind, kilometers: Double = 0, calories: Double? = nil) {
        self.date = date
        self.kind = kind
        self.kilometers = kilometers
        self.calories = calories
    }
}

/// Pure mapping from what the app knows (HealthKit, the Factory API) to the widget snapshot sections.
public enum JarvisWidgetBuilder {
    public static func gym(
        now: Date,
        calendar: Calendar,
        dailySteps: [Date: Int],
        workouts: [JarvisWidgetWorkout],
        stepGoal: Int,
        liftTarget: Int,
        runTarget: Int
    ) -> JarvisGymWidgetData {
        let today = calendar.startOfDay(for: now)
        let days = (0..<JarvisWidgetSnapshot.days).reversed().compactMap { calendar.date(byAdding: .day, value: -$0, to: today) }
        let weekStart = calendar.dateInterval(of: .weekOfYear, for: now)?.start ?? today
        let training = workouts.filter { $0.kind != .other }
        let thisWeek = training.filter { $0.date >= weekStart && $0.date <= now }
        let weeks: [JarvisGymWidgetData.Week] = (0..<JarvisWidgetSnapshot.days).reversed().compactMap { back in
            guard let start = calendar.date(byAdding: .weekOfYear, value: -back, to: weekStart),
                  let end = calendar.date(byAdding: .weekOfYear, value: 1, to: start) else { return nil }
            let inWeek = training.filter { $0.date >= start && $0.date < end }
            return .init(
                weekNumber: calendar.component(.weekOfYear, from: start),
                lifts: inWeek.filter { $0.kind == .lift }.count,
                runs: inWeek.filter { $0.kind == .run }.count
            )
        }
        var data = JarvisGymWidgetData(
            generatedAt: now,
            lastDay: today,
            stepGoal: stepGoal,
            dailySteps: days.map { dailySteps[$0] ?? 0 },
            liftsDone: thisWeek.filter { $0.kind == .lift }.count,
            liftsTarget: liftTarget,
            runsDone: thisWeek.filter { $0.kind == .run }.count,
            runsTarget: runTarget,
            trainedDays: days.map { day in training.contains { calendar.isDate($0.date, inSameDayAs: day) } },
            kilometers: thisWeek.reduce(0) { $0 + $1.kilometers },
            calories: Int(thisWeek.reduce(0) { $0 + ($1.calories ?? 0) }.rounded()),
            weeks: weeks
        )
        let recent = training.filter { $0.date >= (days.first ?? today) && $0.date <= now }
        let byDay = Dictionary(grouping: recent) { calendar.startOfDay(for: $0.date) }
        data.activityDays = days.map { day in
            let sessions = byDay[day] ?? []
            let energy = sessions.compactMap(\.calories)
            return .init(steps: dailySteps[day], workouts: sessions.count,
                         workoutKcal: energy.count == sessions.count ? energy.reduce(0, +) : nil)
        }
        if let current = data.activityDays?.last {
            data.dayActivity = .init(steps: current.steps, workouts: current.workouts,
                                     workoutKcal: current.workoutKcal.map { Int($0.rounded()) })
        }
        return data
    }

    public static func bodyPoints(_ rows: [[String: JSONValue]], period: JarvisHealthPeriod,
                                  metric: JarvisHealthLogic.BodyMetric) -> [JarvisWidgetComposition.Point] {
        let normalized: [[String: JSONValue]] = rows.compactMap { row in
            guard case .string(let unit) = row["unit"],
                  case .number(let raw) = row["value"] ?? row["avg_value"] else { return nil }
            let value: Double
            switch (metric, unit.lowercased()) {
            case (.fatPercent, "fraction"), (.fatPercent, "1"): value = raw * 100
            case (.fatPercent, "%"), (.fatPercent, "percent"), (.weight, "kg"), (.leanMass, "kg"): value = raw
            case (.weight, "lb"), (.leanMass, "lb"), (.weight, "lbs"), (.leanMass, "lbs"): value = raw * 0.45359237
            default: return nil
            }
            guard value.isFinite, value > 0, metric != .fatPercent || value <= 100 else { return nil }
            var record = row
            record["value"] = .number(value)
            record["unit"] = .string(metric == .fatPercent ? "%" : "kg")
            return record
        }
        let trend = JarvisBodyTrend(rows: normalized, period: period)
        let formatter = ISO8601DateFormatter()
        guard let start = formatter.date(from: period.startDate + "T00:00:00Z") else { return [] }
        var days: [Int: Double] = [:]
        for reading in trend.readings {
            let day = Int(reading.date.timeIntervalSince(start) / 86400)
            days[day] = reading.value
        }
        return days.keys.sorted().compactMap { day in days[day].map { .init(day: day, value: $0) } }
    }

    /// A decision is a pending approval or an issue labelled `needs-decision` (the delivery overview), the same rule
    /// the board uses. An `awaiting-test` issue is a test instead, counted apart. A paused or stopped task with neither
    /// waits for a technical reason.
    public static func factory(
        now: Date,
        calendar: Calendar,
        language: JarvisAppLanguage,
        tasks: [FactoryTaskRecord],
        confirmations: [PendingConfirmation],
        decisions: JarvisDeliveryWidgetData
    ) -> JarvisFactoryWidgetData {
        func text(_ key: JarvisWidgetCopy) -> String { key.text(language: language) }
        func agentName(_ agent: FactoryAgent) -> String { agent == .codex ? "Codex" : "Copilot" }

        var rows: [JarvisFactoryWidgetData.Task] = []
        var running = 0, awaiting = 0, review = 0, failed = 0, waiting = 0

        for confirmation in confirmations {
            awaiting += 1
            let detail = parseDate(confirmation.expiresAt).map {
                JarvisWidgetCopy.expiresAt.formatted(clock($0, language: language, calendar: calendar), language: language)
            } ?? text(.awaiting)
            rows.append(.init(id: confirmation.id, title: confirmation.summary, detail: detail, status: .awaiting, action: .approve))
        }
        awaiting += decisions.needsDan
        for (offset, item) in decisions.items.filter({ $0.tone == .needsDan }).enumerated() {
            rows.append(.init(id: "decision-\(offset)", title: "#\(item.id) \(item.title)", detail: item.line, status: .awaiting))
        }
        for (offset, item) in decisions.items.filter({ $0.tone == .test }).enumerated() {
            rows.append(.init(id: "test-\(offset)", title: "#\(item.id) \(item.title)", detail: item.line, status: .test))
        }
        let decisionIssues = Set(decisions.items.filter { $0.tone == .needsDan }.map(\.id))
        let testIssues = Set(decisions.testIssues ?? [])
        let heldIssues = Set(decisions.heldIssues ?? [])
        var failingTests = Set(decisions.failingTests ?? [])
        func pullRequestLine(_ number: Int, _ checks: JarvisWidgetCopy?) -> String {
            let name = JarvisWidgetCopy.pullRequest.formatted(String(number), language: language)
            return checks.map { "\(name) · \(text($0))" } ?? name
        }
        /// A pull request that is still open and has failed checks; closed, merged or finished work no longer counts.
        func failingPullRequest(_ task: FactoryTaskRecord) -> FactoryTaskPullRequest? {
            guard task.checkConclusion == "failure", let pullRequest = task.pullRequest,
                  task.state != .done, task.state != .cancelled,
                  pullRequest.state != "closed", pullRequest.state != "merged" else { return nil }
            return pullRequest
        }
        for task in tasks {
            // Work waiting for a test is drawn from the delivery copy; a task still claimed for it is not running or
            // stuck, but failed checks stay a failure. The task's own labels cover an issue the copy left out.
            let key = task.issueNumber.map { "\(task.projectId)#\($0)" }
            let isListedTest = key.map(testIssues.contains) ?? false
            let isHeld = key.map(heldIssues.contains) ?? false
            if isListedTest || (!isHeld && FactoryAwaitingTest.marks(labels: task.issueLabels)) {
                // The task speaks for its issue here; a cancelled one is not failing, as on the Floor.
                if let number = task.issueNumber, task.state == .cancelled || failingPullRequest(task) != nil {
                    failingTests.remove("\(task.projectId)#\(number)")
                }
                if let pullRequest = failingPullRequest(task) {
                    failed += 1
                    let shown = decisions.items.contains {
                        $0.tone == .test && $0.id == task.issueNumber
                            && $0.line.hasPrefix(FactoryAwaitingTest.failedChecks)
                    }
                    if !shown {
                        rows.append(.init(
                            id: task.id, title: task.title, detail: pullRequestLine(pullRequest.number, .checksFailed),
                            status: .failed
                        ))
                    }
                }
                continue
            }
            let listedAsDecision = task.issueNumber.map(decisionIssues.contains) ?? false
            let stopped = task.state == .paused || task.state == .needsAttention
            let crashed = task.state == .needsAttention && task.latestSessionEndReason == .crashed
            // As on the Floor, failed checks on a pull request that is still open make the task failed, whether it
            // runs or is stopped. A crashed task is already counted below.
            if let pullRequest = failingPullRequest(task), !crashed {
                failed += 1
                if !(stopped && listedAsDecision) {
                    rows.append(.init(
                        id: task.id, title: task.title, detail: pullRequestLine(pullRequest.number, .checksFailed),
                        status: .failed, action: task.state == .paused ? .resume : nil
                    ))
                }
                continue
            }
            switch task.state {
            case .needsAttention where task.latestSessionEndReason == .crashed:
                failed += 1
                rows.append(.init(
                    id: task.id, title: task.title,
                    detail: "\(text(.failed)) · \(text(.sessionEnded))", status: .failed, action: .retry
                ))
            case .needsAttention where listedAsDecision, .paused where listedAsDecision:
                // Its decision row already shows it, with what Dan has to do.
                break
            case .needsAttention:
                waiting += 1
                rows.append(.init(id: task.id, title: task.title, detail: task.activity ?? text(.waiting), status: .waiting))
            case .paused:
                waiting += 1
                rows.append(.init(id: task.id, title: task.title, detail: task.activity ?? text(.paused), status: .waiting, action: .resume))
            case .running, .pauseRequested, .ready:
                if let pullRequest = task.pullRequest {
                    review += 1
                    let checks: JarvisWidgetCopy? = switch task.checkConclusion {
                    // Only a closed or merged pull request gets here with failed checks; they no longer count.
                    case "failure": nil
                    case "success": .checksPassed
                    default: .checksRunning
                    }
                    rows.append(.init(
                        id: task.id, title: task.title,
                        detail: pullRequestLine(pullRequest.number, checks),
                        status: .review
                    ))
                } else if task.state != .ready {
                    running += 1
                    let detail = [agentName(task.agent), task.activity].compactMap { $0 }.joined(separator: " · ")
                    rows.append(.init(
                        id: task.id, title: task.title, detail: detail, status: .running,
                        action: task.state == .running ? .pause : nil
                    ))
                }
            case .done, .cancelled:
                break
            }
        }
        failed += failingTests.count

        let today = calendar.startOfDay(for: now)
        let days = (0..<JarvisWidgetSnapshot.days).reversed().compactMap { calendar.date(byAdding: .day, value: -$0, to: today) }
        let finished = tasks.filter { $0.state == .done }.compactMap { $0.finishedAt.flatMap(parseDate) }
        let order: [JarvisFactoryWidgetData.Status: Int] = [
            .awaiting: 0, .failed: 1, .test: 2, .waiting: 3, .running: 4, .review: 5,
        ]
        return JarvisFactoryWidgetData(
            generatedAt: decisions.generatedAt,
            isStale: decisions.isStale,
            lastDay: today,
            running: running,
            awaiting: awaiting,
            review: review,
            failed: failed,
            waiting: waiting,
            doneLast7Days: days.map { day in finished.filter { calendar.isDate($0, inSameDayAs: day) }.count },
            tasks: rows.enumerated().sorted {
                let (left, right) = (order[$0.element.status] ?? 9, order[$1.element.status] ?? 9)
                return left == right ? $0.offset < $1.offset : left < right
            }.map(\.element),
            tests: decisions.count(.test),
            scope: decisions.scope
        )
    }

    /// Today's open tasks (due today, in the app's order) and the latest notes, from lists the app already loaded.
    public static func notes(
        now: Date,
        calendar: Calendar,
        tasks: VaultTaskList,
        notes: [VaultNoteSummary]
    ) -> JarvisNotesWidgetData {
        let dayFormatter = DateFormatter()
        dayFormatter.locale = Locale(identifier: "en_US_POSIX")
        dayFormatter.calendar = calendar
        dayFormatter.timeZone = calendar.timeZone
        dayFormatter.dateFormat = "yyyy-MM-dd"
        let groups = JarvisNotesLogic.taskGroups(tasks.items, today: dayFormatter.string(from: now))
        // Within each date, show timed tasks first, then the flexible ones.
        func scheduledOrder(_ lhs: VaultTask, _ rhs: VaultTask) -> Bool {
            if lhs.dueDate != rhs.dueDate { return (lhs.dueDate ?? "") < (rhs.dueDate ?? "") }
            return (lhs.dueTime ?? "24:00") < (rhs.dueTime ?? "24:00")
        }
        func row(_ task: VaultTask) -> JarvisNotesWidgetData.Task {
            .init(id: task.id, title: task.text, time: task.dueTime, dueDate: task.dueDate.flatMap(dayFormatter.date(from:)))
        }
        let latest: [JarvisNotesWidgetData.Note] = notes
            .compactMap { note in
                parseDate(note.updatedAt).map { JarvisNotesWidgetData.Note(id: note.path, title: note.title, editedAt: $0) }
            }
            .sorted { $0.editedAt > $1.editedAt }
        return JarvisNotesWidgetData(
            generatedAt: now,
            tasksToday: groups.today.count,
            tasks: groups.today.sorted(by: scheduledOrder).prefix(JarvisNotesWidgetData.maxTasks).map(row),
            notes: latest,
            futureTasks: groups.upcoming.sorted(by: scheduledOrder).map(row)
        )
    }

    /// What needs the user (approvals and decisions) and what is running, taken from the Factory numbers so both always agree.
    public static func home(factory: JarvisFactoryWidgetData) -> JarvisHomeWidgetData {
        JarvisHomeWidgetData(generatedAt: factory.generatedAt, isStale: factory.isStale == true,
                             approvals: factory.awaiting, running: factory.running, tests: factory.tests,
                             scope: factory.scope)
    }

    /// The calendar entries that touch today or tomorrow, from a list the app already loaded. With the calendars the
    /// entries carry the colour slot of their calendar; without them the entries stay uncoloured.
    public static func agenda(
        now: Date, calendar: Calendar, entries: [JarvisTodayCalendarEntry], calendars: [JarvisCalendarInfo] = []
    ) -> JarvisAgendaWidgetData {
        let start = calendar.startOfDay(for: now)
        let end = calendar.date(byAdding: .day, value: 2, to: start) ?? start
        func slot(_ entry: JarvisTodayCalendarEntry) -> Int? {
            let info = calendars.first { $0.id == entry.calendarId } ?? calendars.first(where: \.primary)
            guard let info else { return nil }
            return JarvisCalendarColour.slot(forHex: info.colour, fallbackIndex: calendars.firstIndex { $0.id == info.id } ?? 0)
        }
        let candidates = entries
            .filter { $0.end > start && $0.start < end }
            // All-day and multi-day entries are not rows on any widget; they must not use up the room for real ones.
            .filter { !($0.allDay ?? false) && $0.end.timeIntervalSince($0.start) < 86_400 }
            .map { JarvisAgendaWidgetData.Event(id: $0.id, title: $0.title, start: $0.start, end: $0.end,
                                                allDay: false, location: $0.location,
                                                colourSlot: slot($0)) }
            .sorted { ($0.start, $0.id) < ($1.start, $1.id) }
        // Keep the one entry that just ended, for context, and then the ones running or still to come: the limit
        // applies after this, so a busy morning does not push out the afternoon.
        let ahead = candidates.filter { $0.end > now }
        let context = candidates.last { $0.end <= now && calendar.isDate($0.start, inSameDayAs: now) }
        let events = (context.map { [$0] } ?? []) + Array(ahead.prefix(JarvisAgendaWidgetData.maxEvents - (context == nil ? 0 : 1)))
        return JarvisAgendaWidgetData(generatedAt: now, events: events)
    }

    private static func parseDate(_ value: String) -> Date? {
        let fractional = ISO8601DateFormatter()
        fractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return fractional.date(from: value) ?? ISO8601DateFormatter().date(from: value)
    }

    private static func clock(_ date: Date, language: JarvisAppLanguage, calendar: Calendar) -> String {
        let formatter = DateFormatter()
        formatter.locale = language.locale
        formatter.calendar = calendar
        formatter.timeZone = calendar.timeZone
        formatter.dateFormat = "HH:mm"
        return formatter.string(from: date)
    }
}

public extension JarvisWidgetSnapshot {
    /// Writes the Factory and Home sections after a successful task read. Decisions come from the delivery section,
    /// which must be written first: both sections are only as current as it is, and without any delivery copy the
    /// number waiting for a decision is unknown, so the last copies stay.
    mutating func updateFactory(
        now: Date,
        calendar: Calendar,
        language: JarvisAppLanguage,
        tasks: [FactoryTaskRecord],
        confirmations: [PendingConfirmation]
    ) {
        // Each section type has its own status type with the same cases.
        let factoryStatus = Section<JarvisFactoryWidgetData>.Status(rawValue: delivery.status.rawValue) ?? .error
        let homeStatus = Section<JarvisHomeWidgetData>.Status(rawValue: delivery.status.rawValue) ?? .error
        guard let decisions = delivery.value else {
            factory.status = factoryStatus
            home.status = homeStatus
            return
        }
        let value = JarvisWidgetBuilder.factory(
            now: now, calendar: calendar, language: language, tasks: tasks, confirmations: confirmations,
            decisions: decisions
        )
        factory = .init(status: factoryStatus, value: value)
        home = .init(status: homeStatus, value: JarvisWidgetBuilder.home(factory: value))
    }

    /// The project list is refused or gone: every figure read from it goes, so none shows as last known. `refusedAt` is
    /// when the refusal arrived, so a release read asked for before then cannot bring figures back.
    mutating func withdrawFactory(refusedAt: Date) {
        releases = JarvisReleaseWidgetData.section(after: .unavailable(askedAt: refusedAt), over: releases)
        delivery = .init(status: .error)
        factory = .init(status: .error)
        home = .init(status: .error)
    }
}
