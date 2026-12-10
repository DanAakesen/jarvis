import Foundation
import JarvisCore

enum JarvisTodayFailure: Equatable, Error {
    case unavailable
    case offline
    case failed
}

/// The outcome of saving a workout or max lift.
enum JarvisTrainingLogResult: Equatable {
    case saved
    /// Kept on the iPhone; `rejected` is true when the server refused it.
    case notSent(rejected: Bool)
    /// There is no connection to the server in this build, so nothing was kept.
    case unavailable
}

/// One block of Today: what was last loaded, whether a load is running and why the last one failed.
struct JarvisTodaySection<Value: Equatable>: Equatable {
    var value: Value?
    var isLoading = true
    var failure: JarvisTodayFailure?
}

struct JarvisTodayTaskData: Equatable {
    let tasks: [VaultTask]
    let today: String
    var lists: JarvisTodayTaskLists { JarvisTodayTaskLists(tasks: tasks, today: today) }
}

struct JarvisTodayDependencies {
    var calendar: any JarvisTodayCalendarSource = JarvisUnavailableCalendarSource()
    var steps: any JarvisTodayStepsSource = JarvisUnavailableStepsSource()
    var dailyActivity: any JarvisDailyActivitySource = JarvisUnavailableDailyActivitySource()
    var gym: any JarvisGymLogStore = JarvisUnavailableGymLogStore()
    var notes: JarvisNotesClient?
    var briefClient: JarvisHomeBriefClient?
    var healthClient: JarvisHealthClient?
    var now: () -> Date = { Date() }
    var fixture: JarvisTodayFixture?
}

@MainActor
final class JarvisTodayModel: ObservableObject {
    @Published private(set) var calendar = JarvisTodaySection<[JarvisTodayCalendarEntry]>()
    @Published private(set) var taskData = JarvisTodaySection<JarvisTodayTaskData>()
    @Published private(set) var notes = JarvisTodaySection<[VaultNoteSummary]>()
    @Published private(set) var steps = JarvisTodaySection<JarvisStepsSnapshot>()
    @Published private(set) var dailyActivity = JarvisTodaySection<JarvisDailyActivitySnapshot>()
    @Published private(set) var workouts = JarvisTodaySection<[JarvisGymLogEntry]>()
    @Published private(set) var brief = JarvisTodaySection<JarvisHomeBrief>()
    @Published private(set) var sleep = JarvisTodaySection<JarvisHomeSleep>()
    @Published private(set) var energy = JarvisTodaySection<JarvisTodayNutritionBudget>()
    @Published private(set) var lastLoadedAt: Date?
    private var briefGeneration = 0
    @Published private(set) var now: Date
    @Published var activity = JarvisTodayActivityState(range: .week)

    private let dependencies: JarvisTodayDependencies
    private let timeCalendar = JarvisHealthSyncWindow.calendar

    init(dependencies: JarvisTodayDependencies) {
        self.dependencies = dependencies
        now = dependencies.now()
    }

    var healthClient: JarvisHealthClient? { dependencies.healthClient }
    var notesClient: JarvisNotesClient? { dependencies.notes }
    var isFixture: Bool { dependencies.fixture != nil }
    private lazy var trainingOutbox: JarvisTrainingOutbox? = dependencies.healthClient.map {
        JarvisTrainingOutbox(sender: $0, storage: JarvisUserDefaultsTrainingStorage())
    }

    @Published private(set) var pinnedNotePaths: [String] = []
    @Published private(set) var pinnedNoteTitles: [String: String] = [:]
    private var pinRequest = UUID()

    func refreshPinnedNotes(force: Bool = false) async {
        let request = UUID()
        pinRequest = request
        await JarvisAppCache.bindIfNeeded()
        await JarvisSharedNotes.shared.prepare()
        let paths = JarvisSharedNotes.shared.current.pinnedNotePaths
        guard pinRequest == request, !Task.isCancelled else { return }
        let changed = Set(paths) != Set(pinnedNotePaths)
        pinnedNotePaths = paths
        guard !paths.isEmpty, let client = notesClient else { pinnedNoteTitles = [:]; return }
        let repository = await JarvisAppCache.pinnedSummaries(paths: Set(paths), client: client)
        for await update in repository.updates(force: force || changed) {
            guard pinRequest == request, !Task.isCancelled else { return }
            switch update {
            case .cached(let notes, _), .fresh(let notes):
                pinnedNoteTitles = Dictionary(notes.map { ($0.path, $0.title) }, uniquingKeysWith: { first, _ in first })
            case .failed, .refreshing: break // Paths remain usable when summaries are unavailable.
            }
        }
    }

    @Published private var trainingTargets: JarvisHealthTargets?
    var periodWorkoutTarget: Double? {
        if let fixture = dependencies.fixture {
            return JarvisHealthLogic.sessionTarget(fixture.weeklyTrainingTarget, days: activity.range.dayCount)
        }
        guard let targets = trainingTargets?.targets,
              let gym = targets.gymSessionsPerWeek, let run = targets.runSessionsPerWeek else { return nil }
        return JarvisHealthLogic.sessionTarget(gym + run, days: activity.range.dayCount)
    }
    var periodWorkouts: [JarvisGymLogEntry] {
        JarvisTodayActivity.entriesInRange(workouts.value ?? [], range: activity.range, now: now, calendar: timeCalendar)
            .sorted { $0.performedAt > $1.performedAt }
    }

    // MARK: Derived

    func greeting(language: JarvisAppLanguage) -> JarvisTodayGreeting {
        if let fixture = dependencies.fixture { return fixture.brief().greeting }
        if let value = brief.value,
           JarvisHealthLogic.day(value.generatedAt) == JarvisHealthPeriod.make(.today, now: now).startDate {
            if brief.failure != nil, value.state == "generated" {
                return .brief(text: JarvisTodayLocalization.string(.briefStale, language: language) + value.text,
                    highlights: value.highlights ?? [])
            }
            return value.greeting
        }
        if brief.isLoading {
            return .brief(text: JarvisTodayLocalization.string(.briefLoading, language: language), highlights: [])
        }
        return .brief(text: JarvisTodayLocalization.string(.briefUnavailable, language: language), highlights: [])
    }

    var briefMaxVisibleLines: Int {
        if let fixture = dependencies.fixture { return fixture.maxBriefLines }
        return brief.value?.maxVisibleLines ?? 3
    }

    func refreshBrief(force: Bool = false) async {
        if let fixture = dependencies.fixture {
            brief = JarvisTodaySection(value: fixture.brief(), isLoading: false)
            return
        }
        guard let client = dependencies.briefClient else {
            brief = Self.merged(brief, .failure(.unavailable))
            return
        }
        briefGeneration += 1
        let generation = briefGeneration
        do {
            let value = try await client.fetch(refresh: force)
            guard !Task.isCancelled, generation == briefGeneration else { return }
            brief = JarvisTodaySection(value: value, isLoading: false,
                failure: value.state == "generated" ? nil : .unavailable)
        } catch {
            guard !Task.isCancelled, generation == briefGeneration else { return }
            brief = Self.merged(brief, .failure(Self.failure(for: error)))
        }
    }

    func display(language: JarvisAppLanguage) -> JarvisTodayActivityDisplay {
        JarvisTodayActivityDisplay(
            state: activity,
            workouts: workouts.value ?? [],
            steps: steps.value ?? .empty,
            dailyActivity: dailyActivity.value,
            activityIsStale: dailyActivity.failure != nil,
            now: now,
            language: language,
            calendar: timeCalendar
        )
    }

    func correlatedNotes(for entry: JarvisTodayCalendarEntry) -> [VaultNoteSummary] {
        JarvisTodayCorrelation.notes(for: entry, in: notes.value ?? [])
    }

    /// True when a block failed because the phone is offline but still shows what it loaded earlier.
    var isShowingOfflineCopy: Bool {
        (calendar.failure == .offline && calendar.value != nil)
            || (taskData.failure == .offline && taskData.value != nil)
            || (steps.failure == .offline && steps.value != nil)
            || (workouts.failure == .offline && workouts.value != nil)
    }

    // MARK: Loading

    /// Reads through the repositories: cached cards show at once and only stale ones refresh. `force` (retry)
    /// refreshes every card.
    func refresh(force: Bool = false) async {
        now = dependencies.now()
        if let fixture = dependencies.fixture {
            apply(fixture)
            return
        }
        async let loadedCalendar: Void = loadCalendar(force: force)
        async let loadedTasks: Void = loadTasks(force: force)
        async let loadedSteps: Void = loadSteps()
        async let loadedWorkouts: Void = loadWorkouts()
        async let loadedActivity: Void = loadActivity()
        async let loadedSleep: Void = loadSleep()
        async let loadedEnergy: Void = loadEnergy()
        async let loadedBrief: Void = refreshBrief(force: false)
        trainingTargets = try? await dependencies.healthClient?.trainingTargets()
        _ = await (loadedCalendar, loadedTasks, loadedSteps, loadedWorkouts, loadedActivity, loadedSleep, loadedEnergy,
                   loadedBrief)
        lastLoadedAt = dependencies.now()
    }

    func refreshWorkouts() async {
        guard !isFixture else { return }
        now = dependencies.now()
        await loadWorkouts()
    }

    /// The saved workouts since `since` for Health's longer window, which Home's 30 days do not cover. nil when
    /// there is no connection to read them or the read failed.
    func savedWorkouts(since: Date) async -> JarvisSavedWorkouts? {
        guard !isFixture, let client = dependencies.healthClient else { return nil }
        return try? await JarvisManualWorkoutSource(client: client).saved(since: since)
    }

    func refreshTasks() async {
        guard !isFixture else { return }
        await loadTasks(force: false)
    }

    func complete(_ task: VaultTask) async throws {
        if isFixture {
            guard let data = taskData.value else { throw JarvisTodayFailure.unavailable }
            taskData.value = JarvisTodayTaskData(tasks: data.tasks.filter { $0.id != task.id }, today: data.today)
            return
        }
        guard let client = dependencies.notes else { throw JarvisTodayFailure.unavailable }
        do {
            _ = try await client.setTaskDone(task, done: true)
            await JarvisSharedNotes.shared.change(.init(.unpinTask, id: task.pinKey), client: client)
        } catch {
            // A conflict or uncertain write needs fresh versions before another attempt.
            await JarvisAppCache.invalidateAll(.tasks)
            await loadTasks(force: true)
            throw error
        }
        if let data = taskData.value {
            taskData.value = JarvisTodayTaskData(tasks: data.tasks.filter { $0.id != task.id }, today: data.today)
        }
        await JarvisAppCache.invalidateAll(.tasks)
        await loadTasks(force: true)
    }

    /// Saves a workout or max lift through the on-device outbox: the entry is stored first, so it is never lost and
    /// never counted as saved before the server has accepted it.
    func logTraining(_ payload: JarvisPendingTraining.Payload) async -> JarvisTrainingLogResult {
        if isFixture {
            if case let .workout(groups, minutes, startedAt) = payload {
                let entry = JarvisGymLogEntry(
                    performedAt: startedAt, session: .strength, muscleGroups: groups, durationMinutes: Double(minutes ?? 0)
                )
                workouts.value = (workouts.value ?? []) + [entry]
            }
            return .saved
        }
        guard let outbox = trainingOutbox else { return .unavailable }
        switch await outbox.submit(payload) {
        case .saved:
            await loadWorkouts()
            return .saved
        case .notSent(let rejected):
            return .notSent(rejected: rejected)
        }
    }

    /// Sends what is waiting on this iPhone and reloads the workouts when something went through.
    @discardableResult
    func flushTrainingOutbox() async -> Int {
        guard let outbox = trainingOutbox else { return 0 }
        let saved = await outbox.flush()
        if saved > 0 { await loadWorkouts() }
        return saved
    }

    func pendingTraining() async -> [JarvisPendingTraining] { await trainingOutbox?.entries ?? [] }

    func retryPendingTraining(_ id: UUID) async {
        guard let outbox = trainingOutbox else { return }
        if await outbox.retry(id) == .saved { await loadWorkouts() }
    }

    func discardPendingTraining(_ id: UUID) async { await trainingOutbox?.discard(id) }

    // MARK: Private

    private func apply(_ fixture: JarvisTodayFixture) {
        calendar = JarvisTodaySection(value: fixture.entries.sorted { $0.start < $1.start }, isLoading: false)
        taskData = JarvisTodaySection(value: fixture.tasks, isLoading: false)
        notes = JarvisTodaySection(value: fixture.notes, isLoading: false)
        steps = JarvisTodaySection(value: fixture.steps, isLoading: false)
        workouts = JarvisTodaySection(value: fixture.gymEntries, isLoading: false)
        dailyActivity = JarvisTodaySection(value: fixture.dailyActivity, isLoading: false)
        sleep = JarvisTodaySection(value: fixture.sleep, isLoading: false)
        energy = JarvisTodaySection(value: fixture.energy, isLoading: false)
        brief = JarvisTodaySection(value: fixture.brief(), isLoading: false)
        lastLoadedAt = now
    }

    /// Last night and the night before from the health query. No client or no recorded night is "unavailable".
    private func loadSleep() async {
        guard let client = dependencies.healthClient else {
            sleep = Self.merged(sleep, .failure(.unavailable))
            return
        }
        let now = self.now
        let result: Result<JarvisHomeSleep, JarvisTodayFailure> = await fetch {
            let period = JarvisHealthPeriod.make(.sevenDays, now: now, timeZone: self.timeCalendar.timeZone)
            let query = try JarvisHealthQuery(source: .sleep, period: period, limit: 50)
            let nights = JarvisHealthSleepNight.nights(from: try await client.query(query).items)
            let recorded = nights.values.filter { $0.total != nil }.sorted { $0.date > $1.date }
            guard let last = recorded.first else { throw JarvisTodayDataError.unavailable }
            return JarvisHomeSleep(last: last, previousTotal: recorded.dropFirst().first?.total)
        }
        sleep = Self.merged(sleep, result)
    }

    private func loadEnergy() async {
        guard let client = dependencies.healthClient else {
            energy = Self.merged(energy, .failure(.unavailable))
            return
        }
        do {
            switch try await client.fetchTodayNutritionBudget(validator: nil) {
            case .modified(let budget, _): energy = Self.merged(energy, .success(budget))
            case .notModified: break
            }
        } catch {
            energy = Self.merged(energy, .failure(Self.failure(for: error)))
        }
    }

    private func loadCalendar(force: Bool) async {
        let start = timeCalendar.startOfDay(for: now)
        let end = timeCalendar.date(byAdding: .day, value: 30, to: start) ?? start
        let source = dependencies.calendar
        await load(
            .calendar, scope: "month-" + String(Int(start.timeIntervalSince1970)), force: force, into: \.calendar,
            fetch: { _ in .modified(try await source.entries(from: start, to: end), validator: nil) },
            map: { $0.sorted { $0.start < $1.start } }
        )
        guard let client = dependencies.notes else { return }
        await load(
            .notes, scope: "home", force: force, into: \.notes,
            fetch: { try await client.fetchNotes(validator: $0) },
            map: { (page: VaultNotePage) in page.notes }
        )
    }

    private func loadTasks(force: Bool) async {
        guard let client = dependencies.notes else {
            taskData = Self.merged(taskData, .failure(.unavailable))
            return
        }
        await load(
            .tasks, scope: "open", force: force, into: \.taskData,
            fetch: { try await client.fetchOpenTasks(validator: $0) },
            map: { (list: VaultTaskList) in
                JarvisTodayTaskData(tasks: list.items, today: JarvisTodayTaskLists.dayKey(self.dependencies.now()))
            }
        )
    }

    /// Cached value first, then a quiet refresh when it is stale; a failed refresh keeps the value on the card.
    private func load<Value: Codable & Sendable & Equatable, Output: Equatable>(
        _ kind: JarvisRepositoryKind,
        scope: String,
        force: Bool,
        into section: ReferenceWritableKeyPath<JarvisTodayModel, JarvisTodaySection<Output>>,
        fetch: @escaping JarvisRepository<Value>.Fetch,
        map: (Value) -> Output
    ) async {
        let repository = await JarvisAppCache.repository(kind, scope: scope, fetch: fetch)
        for await update in repository.updates(force: force) {
            if Task.isCancelled { return }
            switch update {
            case .cached(let value, _), .fresh(let value):
                self[keyPath: section] = Self.merged(self[keyPath: section], .success(map(value)))
            case .refreshing:
                break
            case .failed(let error, _):
                self[keyPath: section] = Self.merged(self[keyPath: section], .failure(Self.failure(for: error)))
            }
        }
    }

    func refreshActivity() async {
        guard !isFixture else { return }
        now = dependencies.now()
        await loadActivity()
    }

    private func loadActivity() async {
        let now = self.now
        let localSource = dependencies.dailyActivity
        let serverClient = dependencies.healthClient
        let result = await fetch {
            async let localRead = try? localSource.activity(now: now, days: 30)
            async let serverRead = try? serverClient?.dailyActivity(now: now, days: 30)
            let (local, retained) = await (localRead, serverRead)
            if let retained, let local { return retained.merging(local: local) }
            if let local { return local }
            if let retained {
                return retained.merging(local: JarvisDailyActivitySnapshot(days: [:], fetchedAt: now))
            }
            throw JarvisTodayDataError.unavailable
        }
        dailyActivity = Self.merged(dailyActivity, result)
    }

    private func loadSteps() async {
        let now = self.now
        let result = await fetch { try await self.dependencies.steps.steps(now: now, days: 30) }
        steps = Self.merged(steps, result)
    }

    private func loadWorkouts() async {
        await trainingOutbox?.flush()
        let today = timeCalendar.startOfDay(for: now)
        let since = timeCalendar.date(byAdding: .day, value: -29, to: today) ?? today
        let result = await fetch { try await self.dependencies.gym.entries(since: since) }
        workouts = Self.merged(workouts, result)
    }

    private func fetch<Value>(_ operation: () async throws -> Value) async -> Result<Value, JarvisTodayFailure> {
        do {
            return .success(try await operation())
        } catch {
            return .failure(Self.failure(for: error))
        }
    }

    private static func merged<Value: Equatable>(
        _ section: JarvisTodaySection<Value>,
        _ result: Result<Value, JarvisTodayFailure>
    ) -> JarvisTodaySection<Value> {
        switch result {
        case .success(let value):
            return JarvisTodaySection(value: value, isLoading: false, failure: nil)
        case .failure(let failure):
            return JarvisTodaySection(value: section.value, isLoading: false, failure: failure)
        }
    }

    private static func failure(for error: Error) -> JarvisTodayFailure {
        if let error = error as? JarvisTodayDataError {
            switch error {
            case .unavailable, .notAuthorized: return .unavailable
            case .offline: return .offline
            case .failed: return .failed
            }
        }
        if let error = error as? JarvisGymLogError, error == .unavailable { return .unavailable }
        if let error = error as? JarvisClientError, error == .networkFailure || error == .timedOut {
            return .offline
        }
        if let error = error as? URLError,
           [.notConnectedToInternet, .networkConnectionLost, .dataNotAllowed].contains(error.code) {
            return .offline
        }
        return .failed
    }
}
