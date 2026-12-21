import Foundation

/// What the Watch glance says: the steps so far today, the tasks still open, and a short briefing. Worked out from
/// the health and dashboard snapshots the iPhone already sends and nothing else, so no part is invented: a part the
/// snapshots do not carry (or carry for another day, or after a sign-out) is nil and the screen leaves it out or
/// shows a dash. Pure values, so the wording and the freshness rules are testable without a screen.
///
/// The time, the date and the Watch's own battery are local to the Watch and are not part of this value.
public struct WatchGlance: Equatable, Sendable {
    /// Today's steps, with the hourly count added up from midnight for the graph.
    public struct Steps: Equatable, Sendable {
        public let count: Int
        /// Running total at the end of each hour that has been measured, at most 24 values.
        public let cumulative: [Int]
        public let goal: Int?
        /// When the count was measured.
        public let asOf: Date
        /// False once the count is older than `WatchHealthSnapshot.stepsFreshness`.
        public let isCurrent: Bool
        /// A line needs two points; with fewer the screen shows the number only.
        public var hasGraph: Bool { cumulative.count >= 2 }

        public struct Point: Equatable, Sendable {
            public let x: Double
            public let y: Double
        }

        /// The graph in a unit square: x runs over the hours measured so far (first hour 0, latest hour 1), y from no
        /// steps (0) to the count so far (1). The line therefore always fills its width and ends on the latest hour,
        /// as the approved picture does. Empty when there is no graph.
        public var graphPoints: [Point] {
            guard hasGraph else { return [] }
            let ceiling = Double(max(cumulative.max() ?? 0, 1))
            let last = Double(cumulative.count - 1)
            return cumulative.enumerated().map { Point(x: Double($0.offset) / last, y: Double(max(0, $0.element)) / ceiling) }
        }
    }

    /// The open tasks that are due today or overdue, counted by the iPhone from the vault as its own Today list is
    /// (tasks with a later date or none are not in it). A completed-today count is not in the iPhone's snapshots, so
    /// the glance has no progress fraction to draw.
    public struct Tasks: Equatable, Sendable {
        public let open: Int
        public let isCurrent: Bool
    }

    public struct Briefing: Equatable, Sendable {
        public enum Next: Equatable, Sendable {
            case event(title: String, start: Date, end: Date)
            /// The agenda is in the snapshot and nothing is left today.
            case nothingPlanned
            /// The snapshot carries no agenda.
            case unavailable
        }

        /// The first sentence of the iPhone's Home brief.
        public let headline: String?
        /// The brief's highlighted terms that appear in `headline`.
        public let highlights: [String]
        /// When the brief was written, set only when it is older than `WatchBriefSummary.isCurrent` allows.
        public let headlineAsOf: Date?
        public let next: Next
        public let isCurrent: Bool

        /// "Design review · in 12 min", "Design review · Now" or "Nothing planned"; nil when the agenda is unknown.
        public func eventLine(at now: Date) -> String? {
            switch next {
            case .event(let title, let start, _):
                "\(title) · \(WatchHomeSummary.untilText(from: now, to: start))"
            case .nothingPlanned: "Nothing planned"
            case .unavailable: nil
            }
        }

        /// Nothing at all to say: no brief and no agenda.
        public var isEmpty: Bool { headline == nil && next == .unavailable }
    }

    public enum Session: Equatable, Sendable { case signedOut, signedIn }

    public let session: Session
    public let steps: Steps?
    public let tasks: Tasks?
    public let briefing: Briefing

    /// Something the glance shows is older than its freshness window, so the screen marks it.
    public var hasStaleData: Bool {
        guard session == .signedIn else { return false }
        if let steps, !steps.isCurrent { return true }
        if let tasks, !tasks.isCurrent { return true }
        return !briefing.isEmpty && !briefing.isCurrent
    }

    public init(health: WatchHealthSnapshot?, dashboard: WatchDashboardSnapshot?, isSignedOut: Bool,
                now: Date, calendar: Calendar = .current) {
        guard !isSignedOut else {
            session = .signedOut
            steps = nil
            tasks = nil
            briefing = Briefing(headline: nil, highlights: [], headlineAsOf: nil, next: .unavailable, isCurrent: false)
            return
        }
        session = .signedIn
        steps = Self.makeSteps(health, now: now, calendar: calendar)
        tasks = Self.makeTasks(health: health, dashboard: dashboard, now: now, calendar: calendar)
        briefing = Self.makeBriefing(dashboard, now: now, calendar: calendar)
    }

    // MARK: Steps

    private static func makeSteps(_ health: WatchHealthSnapshot?, now: Date, calendar: Calendar) -> Steps? {
        // Yesterday's count is not today's steps: before the first reading of the day they are unavailable.
        guard let health, let count = health.steps, count >= 0, calendar.isDate(now, inSameDayAs: health.dayStart)
        else { return nil }
        return Steps(count: count, cumulative: Array(health.cumulativeSteps.prefix(24)),
                     goal: health.stepGoal.flatMap { $0 > 0 ? $0 : nil }, asOf: health.stepsAsOf,
                     isCurrent: health.stepsAreCurrent(at: now, calendar: calendar))
    }

    // MARK: Tasks

    private static func makeTasks(health: WatchHealthSnapshot?, dashboard: WatchDashboardSnapshot?, now: Date,
                                  calendar: Calendar) -> Tasks? {
        // Both snapshots carry the same count (the iPhone's Today list, read in full), read at different times. The
        // newest reading is the truest one, so completing a task shows as soon as either snapshot has refreshed.
        var candidates: [(open: Int, asOf: Date, current: Bool)] = []
        if let dashboard, let list = dashboard.todayTasks {
            candidates.append((list.totalCount, dashboard.generatedAt, dashboard.isCurrent(at: now)))
        }
        if let health, let count = health.tasksToday {
            candidates.append((max(0, count), health.generatedAt, health.isCurrent(at: now, calendar: calendar)))
        }
        func newest(_ readings: [(open: Int, asOf: Date, current: Bool)]) -> (open: Int, asOf: Date, current: Bool)? {
            readings.max { $0.asOf < $1.asOf }
        }
        guard let pick = newest(candidates.filter(\.current)) ?? newest(candidates) else { return nil }
        return Tasks(open: pick.open, isCurrent: pick.current)
    }

    // MARK: Briefing

    private static func makeBriefing(_ dashboard: WatchDashboardSnapshot?, now: Date, calendar: Calendar) -> Briefing {
        let summary = WatchHomeSummary(dashboard: dashboard, now: now, calendar: calendar)
        let next: Briefing.Next
        if let event = summary.next {
            next = .event(title: event.title, start: event.start, end: event.end)
        } else {
            next = dashboard?.agenda != nil ? .nothingPlanned : .unavailable
        }

        var headline: String?
        var highlights: [String] = []
        var asOf: Date?
        // An older day's brief says nothing about today, and one dated ahead of the clock cannot be trusted
        // (`WatchBriefSummary.isCurrent` already treats it so).
        if let brief = dashboard?.brief, brief.state == "generated",
           brief.generatedAt <= now, calendar.isDate(brief.generatedAt, inSameDayAs: now),
           let sentence = firstSentence(of: brief.text) {
            headline = sentence
            highlights = brief.highlights.filter { !$0.isEmpty && sentence.contains($0) }
            asOf = brief.isCurrent(at: now) ? nil : brief.generatedAt
        }
        return Briefing(headline: headline, highlights: highlights, headlineAsOf: asOf, next: next,
                        isCurrent: dashboard?.isCurrent(at: now) ?? false)
    }

    /// The first sentence of `text`, whole. The screen limits it to its lines and ends it with an ellipsis, so no
    /// character count is chosen here.
    public static func firstSentence(of text: String) -> String? {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        var end = trimmed.endIndex
        var index = trimmed.startIndex
        while index < trimmed.endIndex {
            let next = trimmed.index(after: index)
            if ".!?。！？".contains(trimmed[index]), next == trimmed.endIndex || trimmed[next].isWhitespace {
                end = next
                break
            }
            index = next
        }
        return String(trimmed[..<end])
    }
}

/// The Watch's own battery, read on the Watch (`WKInterfaceDevice`). It is not in any shared snapshot.
public struct WatchBatteryStatus: Equatable, Sendable {
    public let percent: Int
    public let isCharging: Bool

    /// Nil while the system does not know the level (`batteryLevel` is -1, as in the Simulator).
    public init?(level: Float, isCharging: Bool) {
        guard level.isFinite, level >= 0 else { return nil }
        percent = Int((min(1, level) * 100).rounded())
        self.isCharging = isCharging
    }

    /// The SF Symbol for the level, drawn in quarters; charging has its own.
    public var symbolName: String {
        if isCharging { return "battery.100.bolt" }
        switch percent {
        case 88...: return "battery.100"
        case 63..<88: return "battery.75"
        case 38..<63: return "battery.50"
        case 13..<38: return "battery.25"
        default: return "battery.0"
        }
    }

    public var spokenDescription: String { "Battery \(percent) percent" + (isCharging ? ", charging" : "") }
}

/// When the glance's orb moves. Only the system's own states decide it: the Watch is in use (active, not dimmed),
/// the glance is in view, and neither Reduce Motion nor Low Power Mode is on. How fast it moves is the person's
/// Appearance > Motion setting, read by the orb itself, so the glance adds no speed or charge limit of its own.
public enum WatchGlanceMotion {
    public enum Orb: Equatable, Sendable { case live, still }

    public static func orb(isSceneActive: Bool, isOnScreen: Bool, isLuminanceReduced: Bool, reduceMotion: Bool,
                           isLowPowerMode: Bool) -> Orb {
        isSceneActive && isOnScreen && !isLuminanceReduced && !reduceMotion && !isLowPowerMode ? .live : .still
    }
}

/// What the glance shows while the Watch is dimmed (Always On). Personal text is hidden; bare counts stay.
public enum WatchGlancePrivacy {
    public struct Visibility: Equatable, Sendable {
        /// The brief sentence and the next event's title.
        public let showsBriefing: Bool
        /// The step count and its graph, and the task count.
        public let showsCounts: Bool
    }

    public static func visibility(isLuminanceReduced: Bool) -> Visibility {
        Visibility(showsBriefing: !isLuminanceReduced, showsCounts: true)
    }
}

/// Where each part of the glance leads. The default is a proposal; a host changes the values and nothing else.
public struct WatchGlanceConfiguration: Equatable, Sendable {
    public enum Destination: Equatable, Sendable {
        /// The chat button's destination: the running conversation when Voice is active, otherwise the chooser.
        case chat
        case health
        case tasks
        case agenda
        case brief
        /// The part is not tappable.
        case off
    }

    public var orb: Destination
    public var steps: Destination
    public var tasks: Destination
    public var briefing: Destination

    public init(orb: Destination, steps: Destination, tasks: Destination, briefing: Destination) {
        self.orb = orb; self.steps = steps; self.tasks = tasks; self.briefing = briefing
    }

    /// The orb opens chat, the steps Health, the tasks Tasks, and the briefing the full Home brief.
    public static let proposal = WatchGlanceConfiguration(orb: .chat, steps: .health, tasks: .tasks, briefing: .brief)
}

/// A Watch page a glance part can open. The Watch app maps each to its own route.
public enum WatchGlanceRoute: Equatable, Sendable {
    case chat, startChat, health, tasks, agenda, brief
}

extension WatchGlanceConfiguration.Destination {
    /// The page this destination opens, or nil when the part is not tappable. Chat resumes the running conversation
    /// when Voice is active and otherwise opens the chooser, as the round chat button on Home does.
    public func route(voiceActive: Bool) -> WatchGlanceRoute? {
        switch self {
        case .chat: voiceActive ? .chat : .startChat
        case .health: .health
        case .tasks: .tasks
        case .agenda: .agenda
        case .brief: .brief
        case .off: nil
        }
    }
}
