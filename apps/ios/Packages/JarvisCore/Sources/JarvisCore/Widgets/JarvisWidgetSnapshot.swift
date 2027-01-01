import Foundation

/// The small, versioned snapshot the app writes into the App Group for the Gym, Factory, Notes and Home widgets.
/// It holds display data only: no tokens, secrets or identifiers beyond the opaque task and confirmation ids a
/// widget button needs. Each section is written and aged on its own, so a failed Factory refresh never hides Gym.
public struct JarvisWidgetSnapshot: Codable, Equatable, Sendable {
    public static let currentVersion = 1
    public static let appGroupIdentifier = "group.com.danaakesen.jarvis"
    public static let days = 7

    public var version: Int
    public var composition: Section<JarvisWidgetComposition>
    public var gym: Section<JarvisGymWidgetData>
    public var factory: Section<JarvisFactoryWidgetData>
    public var notes: Section<JarvisNotesWidgetData>
    public var home: Section<JarvisHomeWidgetData>
    public var agenda: Section<JarvisAgendaWidgetData>
    public var homeBriefing: Section<JarvisHomeBriefingWidgetData>
    public var delivery: Section<JarvisDeliveryWidgetData>
    public var releases: Section<JarvisReleaseWidgetData>

    public init(
        gym: Section<JarvisGymWidgetData> = .init(),
        factory: Section<JarvisFactoryWidgetData> = .init(),
        notes: Section<JarvisNotesWidgetData> = .init(),
        home: Section<JarvisHomeWidgetData> = .init(),
        agenda: Section<JarvisAgendaWidgetData> = .init(),
        homeBriefing: Section<JarvisHomeBriefingWidgetData> = .init(),
        delivery: Section<JarvisDeliveryWidgetData> = .init(),
        releases: Section<JarvisReleaseWidgetData> = .init()
    ) {
        composition = .init()
        version = Self.currentVersion
        self.gym = gym
        self.factory = factory
        self.notes = notes
        self.home = home
        self.agenda = agenda
        self.homeBriefing = homeBriefing
        self.delivery = delivery
        self.releases = releases
    }

    /// Older snapshots still decode. Sections added since they were written start in the loading state.
    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        version = try container.decode(Int.self, forKey: .version)
        composition = try container.decodeIfPresent(Section<JarvisWidgetComposition>.self, forKey: .composition) ?? .init()
        gym = try container.decode(Section<JarvisGymWidgetData>.self, forKey: .gym)
        factory = try container.decode(Section<JarvisFactoryWidgetData>.self, forKey: .factory)
        notes = try container.decodeIfPresent(Section<JarvisNotesWidgetData>.self, forKey: .notes) ?? .init()
        home = try container.decodeIfPresent(Section<JarvisHomeWidgetData>.self, forKey: .home) ?? .init()
        agenda = try container.decodeIfPresent(Section<JarvisAgendaWidgetData>.self, forKey: .agenda) ?? .init()
        homeBriefing = try container.decodeIfPresent(Section<JarvisHomeBriefingWidgetData>.self, forKey: .homeBriefing) ?? .init()
        delivery = try container.decodeIfPresent(Section<JarvisDeliveryWidgetData>.self, forKey: .delivery) ?? .init()
        releases = try container.decodeIfPresent(Section<JarvisReleaseWidgetData>.self, forKey: .releases) ?? .init()
    }

    /// What the app last knew about one widget topic. `value` is kept when a later refresh fails, so the widget
    /// shows the old numbers marked as stale instead of going blank.
    public struct Section<Value: Codable & Equatable & Sendable>: Codable, Equatable, Sendable {
        public enum Status: String, Codable, Sendable {
            case ok, loading, error, offline
        }

        public var status: Status
        public var value: Value?
        /// When the answer that removed the value was asked for, so an older one cannot bring it back.
        public var removedAt: Date?

        public init(status: Status = .loading, value: Value? = nil, removedAt: Date? = nil) {
            self.status = status
            self.value = value
            self.removedAt = removedAt
        }
    }
}

/// A point's offset is a calendar day in the 30-day window, including unmeasured days.
public struct JarvisWidgetComposition: Codable, Equatable, Sendable {
    public struct Point: Codable, Equatable, Sendable {
        public let day: Int
        public let value: Double
        public init(day: Int, value: Double) {
            self.day = day
            self.value = value
        }
    }
    public let generatedAt: Date
    public let weight: [Point]
    public let leanMass: [Point]
    public let bodyFat: [Point]

    public init(generatedAt: Date, weight: [Point], leanMass: [Point], bodyFat: [Point]) {
        self.generatedAt = generatedAt
        self.weight = weight
        self.leanMass = leanMass
        self.bodyFat = bodyFat
    }
}

public struct JarvisGymWidgetData: Codable, Equatable, Sendable {
    public struct Week: Codable, Equatable, Sendable {
        public var weekNumber: Int
        public var lifts: Int
        public var runs: Int

        public init(weekNumber: Int, lifts: Int, runs: Int) {
            self.weekNumber = weekNumber
            self.lifts = max(lifts, 0)
            self.runs = max(runs, 0)
        }
    }

    public var generatedAt: Date
    /// Start of the day of the last (today's) bar and dot.
    public var lastDay: Date
    public struct DayActivity: Codable, Equatable, Sendable {
        public let steps: Int?
        public let workouts: Int
        public let workoutKcal: Int?
        public init(steps: Int?, workouts: Int, workoutKcal: Int?) {
            self.steps = steps
            self.workouts = workouts
            self.workoutKcal = workoutKcal
        }
    }
    public var dayActivity: DayActivity?

    struct ActivityDay: Codable, Equatable, Sendable {
        let steps: Int?
        let workouts: Int
        let workoutKcal: Double?
    }

    /// Old snapshots do not have measured daily workout totals. Their weekly targets cover a different period.
    var activityDays: [ActivityDay]?

    public struct RollingActivity: Equatable, Sendable {
        public let dailySteps: [Int?]
        public let workouts: Int?
        public let workoutKcal: Int?

        public init(dailySteps: [Int?], workouts: Int?, workoutKcal: Int?) {
            self.dailySteps = dailySteps
            self.workouts = workouts
            self.workoutKcal = workoutKcal
        }
    }

    func rollingActivity(at date: Date, calendar: Calendar) -> RollingActivity? {
        let count = JarvisWidgetSnapshot.days
        guard lastDay == calendar.startOfDay(for: lastDay),
              let elapsed = calendar.dateComponents([.day], from: lastDay, to: calendar.startOfDay(for: date)).day,
              (0..<count).contains(elapsed) else { return nil }
        let unmeasured = Array<Int?>(repeating: nil, count: elapsed)
        if let activityDays, activityDays.count == count {
            let observed = activityDays.dropFirst(elapsed)
            let energy = observed.compactMap(\.workoutKcal)
            return RollingActivity(
                dailySteps: observed.map(\.steps) + unmeasured,
                workouts: observed.reduce(0) { $0 + $1.workouts },
                workoutKcal: energy.count == observed.count ? Int(energy.reduce(0, +).rounded()) : nil
            )
        }
        // Earlier step arrays filled missing readings with zero. Only the optional daily reading distinguishes them.
        guard dailySteps.count == count else { return nil }
        var known = dailySteps.map { $0 > 0 ? $0 : nil }
        if let dayActivity { known[count - 1] = dayActivity.steps }
        return RollingActivity(dailySteps: Array(known.dropFirst(elapsed)) + unmeasured, workouts: nil, workoutKcal: nil)
    }
    public var stepGoal: Int
    /// Steps for the last seven days, oldest first; the last value is today.
    public var dailySteps: [Int]
    public var liftsDone: Int
    public var liftsTarget: Int
    public var runsDone: Int
    public var runsTarget: Int
    /// Whether a workout was logged on each of the last seven days, oldest first.
    public var trainedDays: [Bool]
    public var kilometers: Double
    public var calories: Int
    /// The last seven weeks, oldest first; the last is the current week.
    public var weeks: [Week]

    public init(
        generatedAt: Date,
        lastDay: Date,
        stepGoal: Int,
        dailySteps: [Int],
        liftsDone: Int,
        liftsTarget: Int,
        runsDone: Int,
        runsTarget: Int,
        trainedDays: [Bool],
        kilometers: Double,
        calories: Int,
        weeks: [Week]
    ) {
        let days = JarvisWidgetSnapshot.days
        self.generatedAt = generatedAt
        self.lastDay = lastDay
        self.stepGoal = max(stepGoal, 0)
        self.dailySteps = Self.fitted(dailySteps.map { max($0, 0) }, to: days, filler: 0)
        self.liftsDone = max(liftsDone, 0)
        self.liftsTarget = max(liftsTarget, 0)
        self.runsDone = max(runsDone, 0)
        self.runsTarget = max(runsTarget, 0)
        self.trainedDays = Self.fitted(trainedDays, to: days, filler: false)
        self.kilometers = kilometers.isFinite ? max(kilometers, 0) : 0
        self.calories = max(calories, 0)
        self.weeks = Array(weeks.suffix(days))
    }

    private static func fitted<Element>(_ values: [Element], to count: Int, filler: Element) -> [Element] {
        let tail = Array(values.suffix(count))
        return Array(repeating: filler, count: count - tail.count) + tail
    }

    /// The step goal from Settings; nil when none is set.
    public var stepTarget: Int? { stepGoal > 0 ? stepGoal : nil }
    public var stepsToday: Int { dailySteps.last ?? 0 }
    public var averageSteps: Int { dailySteps.isEmpty ? 0 : dailySteps.reduce(0, +) / dailySteps.count }
    public var workoutsDone: Int { liftsDone + runsDone }
    public var workoutsTarget: Int { liftsTarget + runsTarget }
    public var isEmpty: Bool {
        dailySteps.allSatisfy { $0 == 0 } && workoutsDone == 0 && weeks.allSatisfy { $0.lifts + $0.runs == 0 }
    }
}

public struct JarvisFactoryWidgetData: Codable, Equatable, Sendable {
    public enum Status: String, Codable, Sendable {
        case running, awaiting, review, failed
        /// Paused or stopped for a technical reason: it is not waiting for a decision, so it is never counted as one.
        case waiting
        /// Work waiting for Dan's test: never a decision, running work or a failure.
        case test
    }

    /// An immediate action a widget button may perform. Anything needing details or a dialog is not listed here.
    public enum Action: String, Codable, Sendable {
        case approve, pause, resume, retry
    }

    public struct Task: Codable, Equatable, Identifiable, Sendable {
        public var id: String
        public var title: String
        public var detail: String
        public var status: Status
        public var action: Action?

        public init(id: String, title: String, detail: String, status: Status, action: Action? = nil) {
            self.id = id
            self.title = title
            self.detail = detail
            self.status = status
            self.action = action
        }
    }

    /// When the decisions behind the figures were checked, not when the phone wrote them.
    public var generatedAt: Date
    /// The backend could not recheck those decisions. Absent in snapshots written before it was stored.
    public var isStale: Bool?
    /// Start of the day of the last bar of `doneLast7Days`.
    public var lastDay: Date
    public var running: Int
    public var awaiting: Int
    public var review: Int
    public var failed: Int
    /// Every paused or technically stopped task, also beyond the stored rows. Absent in snapshots written before it
    /// was stored; those only have the rows to count.
    public var waiting: Int?
    /// Work waiting for Dan's test, also beyond the stored rows. Absent in snapshots written before it was stored.
    public var tests: Int?
    /// Present when the decisions cover only some projects.
    public var scope: JarvisProjectScope?
    /// Tasks finished on each of the last seven days, oldest first.
    public var doneLast7Days: [Int]
    public var tasks: [Task]

    public init(
        generatedAt: Date,
        isStale: Bool = false,
        lastDay: Date,
        running: Int,
        awaiting: Int,
        review: Int,
        failed: Int,
        waiting: Int? = nil,
        doneLast7Days: [Int],
        tasks: [Task],
        tests: Int? = nil,
        scope: JarvisProjectScope? = nil
    ) {
        let days = JarvisWidgetSnapshot.days
        self.scope = scope
        self.generatedAt = generatedAt
        self.isStale = isStale
        self.lastDay = lastDay
        self.running = max(running, 0)
        self.awaiting = max(awaiting, 0)
        self.review = max(review, 0)
        self.failed = max(failed, 0)
        self.waiting = waiting.map { max($0, 0) }
        self.tests = tests.map { max($0, 0) }
        let tail = Array(doneLast7Days.map { max($0, 0) }.suffix(days))
        self.doneLast7Days = Array(repeating: 0, count: days - tail.count) + tail
        self.tasks = Array(tasks.prefix(5))
    }

    public var doneTotal: Int { doneLast7Days.reduce(0, +) }
    /// Decisions and tests together.
    public var needsYouTotal: Int { awaiting + count(.test) }
    public var isEmpty: Bool {
        running + review + failed + needsYouTotal == 0 && doneTotal == 0 && tasks.isEmpty
    }

    public func count(_ status: Status) -> Int {
        switch status {
        case .running: running
        case .awaiting: awaiting
        case .review: review
        case .failed: failed
        case .waiting: waiting ?? tasks.filter { $0.status == .waiting }.count
        case .test: tests ?? 0
        }
    }
}

/// What the Notes widgets show: today's open tasks and the latest notes, as display text and dates only.
public struct JarvisNotesWidgetData: Codable, Equatable, Sendable {
    public struct Task: Codable, Equatable, Identifiable, Sendable {
        public var id: String
        public var title: String
        /// "HH:mm" when the task has a time of day.
        public var time: String?
        public var dueDate: Date?

        public init(id: String, title: String, time: String? = nil, dueDate: Date? = nil) {
            self.id = id
            self.title = title
            self.time = time
            self.dueDate = dueDate
        }
    }

    public struct Note: Codable, Equatable, Identifiable, Sendable {
        public var id: String
        public var title: String
        public var editedAt: Date

        public init(id: String, title: String, editedAt: Date) {
            self.id = id
            self.title = title
            self.editedAt = editedAt
        }
    }

    public static let maxTasks = 5
    public static let maxNotes = 3

    public var generatedAt: Date
    /// How many tasks are due today; `tasks` holds the first few.
    public var tasksToday: Int
    public var tasks: [Task]
    /// Sorted, open tasks due after the snapshot day. Older snapshots contain only the current day.
    public var futureTasks: [Task]?
    public var notes: [Note]

    public init(generatedAt: Date, tasksToday: Int, tasks: [Task], notes: [Note], futureTasks: [Task]? = nil) {
        self.generatedAt = generatedAt
        self.tasksToday = max(tasksToday, tasks.count, 0)
        self.tasks = Array(tasks.prefix(Self.maxTasks))
        self.notes = Array(notes.prefix(Self.maxNotes))
        self.futureTasks = futureTasks
    }

    func relative(to date: Date, calendar: Calendar) -> Self {
        let day = calendar.startOfDay(for: date)
        guard day > calendar.startOfDay(for: generatedAt) else { return self }
        let future = futureTasks ?? []
        let today = future.filter { $0.dueDate.map { calendar.isDate($0, inSameDayAs: day) } == true }
        return Self(generatedAt: generatedAt, tasksToday: today.count, tasks: today, notes: notes,
                    futureTasks: future.filter { $0.dueDate.map { $0 > day } == true })
    }

    public var isEmpty: Bool { tasksToday == 0 && notes.isEmpty && (futureTasks ?? []).isEmpty }

    /// Tasks still to come this week beyond the `shown` rows: the rest of today's, then those due in the next seven days.
    public func moreThisWeek(shown: Int, at date: Date, calendar: Calendar) -> Int {
        let end = calendar.date(byAdding: .day, value: 7, to: calendar.startOfDay(for: date)) ?? date
        let later = (futureTasks ?? []).filter { $0.dueDate.map { $0 < end } == true }.count
        return max(tasksToday - shown, 0) + later
    }
}

/// What the Home widgets add to the Gym, Factory and Notes data they also show: what needs the user, and what is running.
public struct JarvisHomeWidgetData: Codable, Equatable, Sendable {
    public var generatedAt: Date
    public var isStale: Bool?
    public var approvals: Int
    public var running: Int
    /// Work waiting for Dan's test, counted apart from `approvals`.
    public var tests: Int?
    /// Present when the decisions cover only some projects.
    public var scope: JarvisProjectScope?

    public init(
        generatedAt: Date, isStale: Bool = false, approvals: Int, running: Int, tests: Int? = nil,
        scope: JarvisProjectScope? = nil
    ) {
        self.generatedAt = generatedAt
        self.isStale = isStale
        self.approvals = max(approvals, 0)
        self.running = max(running, 0)
        self.tests = tests.map { max($0, 0) }
        self.scope = scope
    }

    /// Decisions and tests together.
    public var needsYouTotal: Int { approvals + (tests ?? 0) }
}

/// What the Up next and Today widgets show: the calendar entries of today and tomorrow, as display text and times only.
public struct JarvisAgendaWidgetData: Codable, Equatable, Sendable {
    public struct Event: Codable, Equatable, Identifiable, Sendable {
        public var id: String
        public var title: String
        public var start: Date
        public var end: Date
        public var allDay: Bool
        public var location: String?
        /// The calendar's design colour slot (`JarvisCalendarColour`). Nil when the calendars were not available.
        public var colourSlot: Int?

        public init(id: String, title: String, start: Date, end: Date, allDay: Bool = false, location: String? = nil,
                    colourSlot: Int? = nil) {
            self.id = id
            self.title = title
            self.start = start
            self.end = end
            self.allDay = allDay
            self.location = location
            self.colourSlot = colourSlot
        }
    }

    public static let maxEvents = 8

    public var generatedAt: Date
    /// Entries that touch today or tomorrow, earliest first.
    public var events: [Event]

    public init(generatedAt: Date, events: [Event]) {
        self.generatedAt = generatedAt
        self.events = Array(events.sorted { ($0.start, $0.id) < ($1.start, $1.id) }.prefix(Self.maxEvents))
    }

    /// Timed events that have not ended at `date`, earliest first: the one running now, then the ones to come.
    public func upcoming(at date: Date) -> [Event] {
        events.filter { !$0.allDay && $0.end > date }
    }

    /// Timed events on the calendar day of `date`, including the ones already over.
    public func timed(on date: Date, calendar: Calendar) -> [Event] {
        events.filter { !$0.allDay && calendar.isDate($0.start, inSameDayAs: date) }
    }
}

/// Reads and writes the snapshot as one JSON file in a shared directory (the App Group container in production).
/// A missing, unreadable, corrupt or newer-version file is reported, never guessed at.
public struct JarvisWidgetSnapshotStore: Sendable {
    public static let fileName = "widget-snapshot.json"

    public enum LoadResult: Equatable, Sendable {
        case missing
        case unreadable
        case snapshot(JarvisWidgetSnapshot)
    }

    public let directory: URL

    public init(directory: URL) {
        self.directory = directory
    }

    #if canImport(Darwin)
    public static func appGroup() -> JarvisWidgetSnapshotStore? {
        FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: JarvisWidgetSnapshot.appGroupIdentifier)
            .map(JarvisWidgetSnapshotStore.init(directory:))
    }
    #endif

    private var fileURL: URL { directory.appendingPathComponent(Self.fileName) }

    public func load() -> LoadResult {
        guard let data = try? Data(contentsOf: fileURL) else {
            return FileManager.default.fileExists(atPath: fileURL.path) ? .unreadable : .missing
        }
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        guard let snapshot = try? decoder.decode(JarvisWidgetSnapshot.self, from: data),
              snapshot.version == JarvisWidgetSnapshot.currentVersion else {
            return .unreadable
        }
        return .snapshot(snapshot)
    }

    public func clear() {
        try? FileManager.default.removeItem(at: fileURL)
    }

    public func save(_ snapshot: JarvisWidgetSnapshot) throws {
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .iso8601
        encoder.outputFormatting = [.sortedKeys]
        try encoder.encode(snapshot).write(to: fileURL, options: .atomic)
    }
}
