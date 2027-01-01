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
    /// Open tasks in the Vault, which can be more than `tasks` when the server cut the list.
    let total: Int

    init(tasks: [VaultTask], today: String, total: Int? = nil) {
        self.tasks = tasks
        self.today = today
        self.total = total ?? tasks.filter { !$0.done }.count
    }

    /// The list once a task has been completed here, until the next read.
    func removing(_ id: String) -> Self {
        let kept = tasks.filter { $0.id != id }
        return Self(tasks: kept, today: today, total: total - (tasks.count - kept.count))
    }
}

struct JarvisTodayDependencies {
    var steps: any JarvisTodayStepsSource = JarvisUnavailableStepsSource()
    var dailyActivity: any JarvisDailyActivitySource = JarvisUnavailableDailyActivitySource()
    var gym: any JarvisGymLogStore = JarvisUnavailableGymLogStore()
    var notes: JarvisNotesClient?
    /// Set only when no gate has connected the shared Home briefing (injected client in tests).
    var briefingReader: (any JarvisHomeBriefingReading)?
    /// A fixture or preview build: the card reads its own fixture briefing, never the shared store.
    var usesFixtureBriefing = false
    var healthClient: JarvisHealthClient?
    var now: () -> Date = { Date() }
    var fixture: JarvisTodayFixture?
}

@MainActor
final class JarvisTodayModel: ObservableObject {
    @Published private(set) var taskData = JarvisTodaySection<JarvisTodayTaskData>()
    @Published private(set) var steps = JarvisTodaySection<JarvisStepsSnapshot>()
    @Published private(set) var dailyActivity = JarvisTodaySection<JarvisDailyActivitySnapshot>()
    @Published private(set) var workouts = JarvisTodaySection<[JarvisGymLogEntry]>()
    @Published private(set) var sleep = JarvisTodaySection<JarvisHomeSleep>()
    @Published private(set) var energy = JarvisTodaySection<JarvisTodayNutritionBudget>()
    @Published private(set) var progress = JarvisTodaySection<JarvisHealthProgress>()
    /// The shared sleep goal. nil until the server has answered, which is not the same as no goal set.
    @Published private(set) var sleepGoal: JarvisSharedSleepGoal?
    @Published private(set) var lastLoadedAt: Date?
    @Published private(set) var now: Date
    @Published var activity = JarvisTodayActivityState(range: .week)

    private let dependencies: JarvisTodayDependencies
    private let timeCalendar = JarvisHealthSyncWindow.calendar

    /// The one Home briefing: the shared store the Lock Screen widget also reads, or a local fixture one.
    let briefing: JarvisHomeBriefingStore

    init(dependencies: JarvisTodayDependencies) {
        self.dependencies = dependencies
        now = dependencies.now()
        if dependencies.usesFixtureBriefing {
            let fixed = dependencies.fixture?.now
            let local = fixed.map { date in JarvisHomeBriefingStore(now: { date }) } ?? JarvisHomeBriefingStore()
            local.connect(JarvisHomeBriefingFixtureReader(now: fixed ?? Date()))
            briefing = local
        } else {
            briefing = JarvisWidgetSnapshotPublisher.shared.briefing
            if let reader = dependencies.briefingReader { briefing.connect(reader) }
        }
    }

    var healthClient: JarvisHealthClient? { dependencies.healthClient }
    var notesClient: JarvisNotesClient? { dependencies.notes }
    var isFixture: Bool { dependencies.fixture != nil }
    private lazy var trainingOutbox: JarvisTrainingOutbox? = dependencies.healthClient.map {
        // Nothing goes out while account access is suspended: a lapsed session, or a sign-out under way.
        JarvisTrainingOutbox(sender: $0, storage: JarvisUserDefaultsTrainingStorage(),
                             mayDispatch: { @MainActor in !JarvisComposition.accountAccessSuspended })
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

    @Published private(set) var trainingTargets: JarvisHealthTargets?
    var periodWorkoutTarget: Double? {
        if let fixture = dependencies.fixture {
            return JarvisHealthLogic.sessionTarget(fixture.weeklyTrainingTarget, days: activity.range.dayCount)
        }
        guard let targets = trainingTargets?.targets,
              let gym = targets.gymSessionsPerWeek, let run = targets.runSessionsPerWeek else { return nil }
        return JarvisHealthLogic.sessionTarget(gym + run, days: activity.range.dayCount)
    }
    var periodWorkouts: [JarvisGymLogEntry] {
        JarvisTodayActivity.countedEntriesInRange(workouts.value ?? [], range: activity.range, now: now, calendar: timeCalendar)
            .sorted { $0.performedAt > $1.performedAt }
    }

    // MARK: Derived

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

    /// True when a block failed because the phone is offline but still shows what it loaded earlier.
    var isShowingOfflineCopy: Bool {
        (taskData.failure == .offline && taskData.value != nil)
            || (steps.failure == .offline && steps.value != nil)
            || (workouts.failure == .offline && workouts.value != nil)
    }

    // MARK: Loading

    /// Reads through the repositories: cached cards show at once and only stale ones refresh. `force` (retry)
    /// refreshes every card; under the opening the briefing keeps its usable, fresh read. `opening` hears what the
    /// tasks, steps and their counts answered.
    func refresh(force: Bool = false, opening: JarvisOpeningReporter? = nil) async {
        now = dependencies.now()
        if let fixture = dependencies.fixture {
            apply(fixture)
            reportTasks(to: opening, account: nil)
            reportSteps(to: opening, account: nil)
            await (force ? briefing.reload() : briefing.ensure())
            return
        }
        // Taken before the reads, so an answer after sign-out or another sign-in records nothing.
        let account = JarvisOpeningEvidence.account
        async let loadedSleepGoal: Void = loadSleepGoal()
        async let loadedTasks: Void = loadTasks(force: force, reportingTo: opening, account: account)
        async let loadedSteps: Void = loadSteps(reportingTo: opening, account: account)
        async let loadedWorkouts: Void = flushAndLoadWorkouts()
        async let loadedSleep: Void = loadSleep()
        async let loadedEnergy: Void = refreshEnergy()
        async let loadedBriefing: Void = loadBriefing(force: force, atOpening: opening != nil)
        let targets = try? await dependencies.healthClient?.trainingTargets()
        if !Task.isCancelled { trainingTargets = targets }
        _ = await (loadedTasks, loadedSteps, loadedWorkouts, loadedSleep, loadedEnergy, loadedSleepGoal)
        // The briefing card says its own freshness, so a slow or failing briefing read does not hold back the time.
        if !Task.isCancelled { lastLoadedAt = dependencies.now() }
        await loadedBriefing
    }

    private func loadBriefing(force: Bool, atOpening: Bool) async {
        if atOpening {
            await briefing.ensureUsable()
        } else if force {
            await briefing.reload()
        } else {
            await briefing.ensure()
        }
    }

    private func loadTasks(force: Bool, reportingTo opening: JarvisOpeningReporter?, account: String) async {
        await loadTasks(force: force)
        if !Task.isCancelled { reportTasks(to: opening, account: account) }
    }

    private func loadSteps(reportingTo opening: JarvisOpeningReporter?, account: String) async {
        await loadSteps()
        if !Task.isCancelled { reportSteps(to: opening, account: account) }
    }

    /// The tasks tick and due count; a list the server cut short gives no count. A nil `account` records no source.
    private func reportTasks(to opening: JarvisOpeningReporter?, account: String?) {
        guard let status = Self.openingStatus(taskData) else { return }
        if let account, status == .fresh || status == .unavailable {
            JarvisOpeningEvidence.record(.tasks, connected: status == .fresh, account: account)
            JarvisOpeningEvidence.record(.vault, connected: status == .fresh, account: account)
        }
        var due: Int?
        if let data = taskData.value, data.total <= data.tasks.count {
            let groups = JarvisNotesLogic.taskGroups(data.tasks, today: data.today)
            due = groups.overdue.count + groups.today.count
        }
        opening?.step(.tasks, status, count: due)
    }

    /// The Health tick and today's steps. Zero steps says nothing: HealthKit answers that when reading is refused.
    private func reportSteps(to opening: JarvisOpeningReporter?, account: String?) {
        guard let status = Self.openingStatus(steps) else { return }
        let today = steps.value.map { $0.daily[timeCalendar.startOfDay(for: now)] ?? $0.hourly.reduce(0, +) }
        if let account {
            if let today, today > 0, status == .fresh {
                JarvisOpeningEvidence.record(.health, connected: true, account: account)
            }
            if status == .unavailable {
                JarvisOpeningEvidence.record(.health, connected: false, account: account)
            }
        }
        opening?.step(.health, status, count: today)
    }

    /// What a block's last read answered; nil while it has not answered yet.
    private static func openingStatus<Value: Equatable>(
        _ section: JarvisTodaySection<Value>
    ) -> JarvisOpeningStepStatus? {
        guard !section.isLoading else { return nil }
        return switch section.failure {
        case nil: section.value == nil ? nil : .fresh
        case .unavailable?: .unavailable
        case .offline?, .failed?: .failed
        }
    }

    private func loadSleepGoal() async {
        let cached = await JarvisAppCache.sleepTarget(client: dependencies.healthClient, cacheOnly: true)
        sleepGoal = JarvisSharedSleepGoal.updated(sleepGoal, with: cached)
        let shared = await JarvisAppCache.sleepTarget(client: dependencies.healthClient)
        sleepGoal = JarvisSharedSleepGoal.updated(sleepGoal, with: shared)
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

    /// Reads the open tasks; the copy at hand is used unless it predates `newerThan` or disagrees with a pin change.
    /// With `onlyIfRequired` its age does not count.
    func refreshTasks(newerThan: Date? = nil, onlyIfRequired: Bool = false) async {
        guard !isFixture else { return }
        await loadTasks(force: false, newerThan: newerThan, onlyIfRequired: onlyIfRequired)
    }

    func complete(_ task: VaultTask) async throws {
        if isFixture {
            guard let data = taskData.value else { throw JarvisTodayFailure.unavailable }
            taskData.value = data.removing(task.id)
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
        // Invalidate first, so a read that was already running cannot bring the task or its count back.
        await JarvisAppCache.invalidateAll(.tasks)
        if let data = taskData.value { taskData.value = data.removing(task.id) }
        await loadTasks(force: true)
    }

    /// Saves a workout or max lift through the on-device outbox: the entry is stored first, so it is never lost and
    /// never counted as saved before the server has accepted it.
    func logTraining(_ payload: JarvisPendingTraining.Payload) async -> JarvisTrainingLogResult {
        if isFixture {
            if case let .workout(groups, _, startedAt) = payload {
                let entry = JarvisGymLogEntry(
                    performedAt: startedAt, session: .strength, muscleGroups: groups,
                    manualWorkoutID: UUID().uuidString
                )
                workouts.value = (workouts.value ?? []) + [entry]
            }
            return .saved
        }
        guard let outbox = trainingOutbox else { return .unavailable }
        switch await outbox.submit(payload) {
        case .saved:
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
        taskData = JarvisTodaySection(value: fixture.tasks, isLoading: false)
        steps = JarvisTodaySection(value: fixture.steps, isLoading: false)
        workouts = JarvisTodaySection(value: fixture.gymEntries, isLoading: false)
        dailyActivity = JarvisTodaySection(value: fixture.dailyActivity, isLoading: false)
        sleep = JarvisTodaySection(value: fixture.sleep, isLoading: false)
        energy = JarvisTodaySection(value: fixture.energy, isLoading: false)
        progress = JarvisTodaySection(value: fixture.progress, isLoading: false)
        sleepGoal = JarvisSharedSleepGoal(hours: fixture.sleepGoalHours)
        lastLoadedAt = now
    }

    /// Last night and the night before from the health query. No client or no recorded night is "unavailable".
    private func loadSleep() async {
        guard let client = dependencies.healthClient else {
            sleep = Self.merged(sleep, .failure(.unavailable))
            return
        }
        let now = self.now
        let result: Result<JarvisHomeSleep, JarvisTodayFailure>? = await fetch {
            let period = JarvisHealthPeriod.make(.sevenDays, now: now, timeZone: self.timeCalendar.timeZone)
            let query = try JarvisHealthQuery(source: .sleep, period: period, limit: 50)
            let nights = JarvisHealthSleepNight.nights(from: try await client.query(query).items)
            let recorded = nights.values.filter { $0.total != nil }.sorted { $0.date > $1.date }
            guard let last = recorded.first else { throw JarvisTodayDataError.unavailable }
            return JarvisHomeSleep(last: last)
        }
        sleep = Self.merged(sleep, result)
    }

    private var energyRead = UUID()

    private func loadEnergy(_ read: UUID) async {
        guard let client = dependencies.healthClient else {
            energy = Self.merged(energy, .failure(.unavailable))
            return
        }
        do {
            let response = try await client.fetchTodayNutritionBudget(validator: nil)
            guard energyRead == read, !Task.isCancelled else { return }
            switch response {
            case .modified(let budget, _): energy = Self.merged(energy, .success(budget))
            case .notModified: break
            }
        } catch {
            if energyRead == read { energy = Self.merged(energy, Self.result(for: error)) }
        }
    }

    private func loadProgress(_ read: UUID) async {
        guard let client = dependencies.healthClient else {
            progress = Self.merged(progress, .failure(.unavailable))
            return
        }
        do {
            let response = try await client.fetchHealthProgress(period: "day", validator: nil)
            guard energyRead == read, !Task.isCancelled else { return }
            switch response {
            case .modified(let value, _): progress = Self.merged(progress, .success(value))
            case .notModified: break
            }
        } catch {
            if energyRead == read { progress = Self.merged(progress, Self.result(for: error)) }
        }
    }

    private func loadTasks(force: Bool, newerThan: Date? = nil, onlyIfRequired: Bool = false) async {
        guard let client = dependencies.notes else {
            taskData = Self.merged(taskData, .failure(.unavailable))
            return
        }
        let repository: JarvisRepository<VaultTaskList> = await JarvisAppCache.repository(.tasks, scope: "open") {
            try await client.fetchOpenTasks(validator: $0)
        }
        // Pins loaded on this phone also decide whether the cached tasks are new enough.
        await JarvisSharedNotes.shared.prepare()
        let requirement = JarvisSharedNotes.shared.taskRequirement(since: newerThan)
        for await update in repository.updates(force: force, newerThan: requirement, onlyIfRequired: onlyIfRequired) {
            if Task.isCancelled { return }
            switch update {
            case .cached(let value, _), .fresh(let value):
                let data = JarvisTodayTaskData(tasks: value.items, today: JarvisTodayTaskLists.dayKey(dependencies.now()),
                                               total: value.total)
                taskData = Self.merged(taskData, .success(data))
            case .refreshing:
                break
            case .failed(let error, _):
                if JarvisReadFailure.withdrawsValue(error) { taskData.value = nil }
                taskData = Self.merged(taskData, Self.result(for: error))
            }
        }
    }

    func refreshActivity() async {
        guard !isFixture else { return }
        now = dependencies.now()
        await loadActivity()
    }

    /// The burned figures and calorie budget, read again after today's energy totals were uploaded.
    func refreshEnergy() async {
        guard !isFixture else { return }
        now = dependencies.now()
        let read = UUID()
        energyRead = read
        async let loadedEnergy: Void = loadEnergy(read)
        async let loadedProgress: Void = loadProgress(read)
        _ = await (loadedEnergy, loadedProgress)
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
        let result = await fetch { try await self.dependencies.steps.steps(now: now, days: 1) }
        steps = Self.merged(steps, result)
    }

    /// Home's refresh sends what is waiting, then reads. Every other workout read only reads.
    private func flushAndLoadWorkouts() async {
        await trainingOutbox?.flush(readsCount: false)
        await loadWorkouts()
    }

    private func loadWorkouts() async {
        let today = timeCalendar.startOfDay(for: now)
        let since = timeCalendar.date(byAdding: .day, value: -29, to: today) ?? today
        let result = await fetch { try await self.dependencies.gym.entries(since: since) }
        workouts = Self.merged(workouts, result)
    }

    /// One read's outcome, or nil when it was cancelled: a cancelled read is not an answer and changes nothing.
    private func fetch<Value>(_ operation: () async throws -> Value) async -> Result<Value, JarvisTodayFailure>? {
        do {
            let value = try await operation()
            try Task.checkCancellation()
            return .success(value)
        } catch {
            return Self.result(for: error)
        }
    }

    /// The failure an error means, or nil when the read was cancelled (a newer read, a page that closed). Home and
    /// Health share these sections, so a cancelled read must never leave a failure on them.
    private static func result<Value>(for error: Error) -> Result<Value, JarvisTodayFailure>? {
        if error is CancellationError || Task.isCancelled { return nil }
        return .failure(failure(for: error))
    }

    private static func merged<Value: Equatable>(
        _ section: JarvisTodaySection<Value>,
        _ result: Result<Value, JarvisTodayFailure>?
    ) -> JarvisTodaySection<Value> {
        guard let result else { return section }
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
