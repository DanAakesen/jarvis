import Foundation
import JarvisCore
import SwiftUI

struct JarvisHealthMetricSeries {
    let metricName: String
    let title: JarvisHealthLocalizationKey
    let read: JarvisHealthRead
}

struct JarvisHealthDashboardData {
    let preset: JarvisHealthPeriodPreset
    var capabilities: JarvisHealthCapabilities?
    var workouts = JarvisHealthRead.loading
    /// Records of muscles trained. They are not workouts, so they are never among `workouts`.
    var muscleLogs: [JarvisGymLogEntry] = []
    var steps = JarvisHealthRead.loading
    var activeEnergy = JarvisHealthRead.loading
    var exerciseTime = JarvisHealthRead.loading
    var dailyActivity: JarvisDailyActivitySnapshot?
    var dailyActivityStale = false
    var activityNow = Date()
    var nutritionDays = JarvisHealthRead.loading
    var sleep = JarvisHealthRead.loading
    var metricCatalog = JarvisHealthRead.loading
    var sync = JarvisHealthRead.loading
    var bodyMetrics: [JarvisHealthMetricSeries] = []
    var trainingTargets: JarvisHealthTargets?
    var nutritionTargets: JarvisNutritionTargets?
    var todayBudget: JarvisTodayNutritionBudget?
    var budgetFailure: JarvisHealthFailure?
    /// This week (body composition, protein and goals), this month (budget on logged days) and the weekly lines.
    /// Optional extras: a failed read leaves its values empty rather than raising the page notice.
    var progress: JarvisHealthProgress?
    /// The last read of this week's progress failed, so `progress` may be older than the budget read.
    var progressFailed = false
    var monthProgress: JarvisHealthProgress?
    var weekly: JarvisHealthWeeklyAssessment?
    var trainingTargetFailure: JarvisHealthFailure?
    var nutritionTargetFailure: JarvisHealthFailure?
    /// The first pass of a load has not finished: no targets or budget yet. Cards then draw the shared placeholder.
    var loading = true
    var failure: JarvisHealthFailure?

    static let readKeyPaths: [WritableKeyPath<JarvisHealthDashboardData, JarvisHealthRead>] = [
        \.workouts, \.steps, \.activeEnergy, \.exerciseTime, \.nutritionDays, \.sleep, \.metricCatalog, \.sync,
    ]

    /// A new network pass starts: every row on screen is from the cache or an earlier load until this one replaces it.
    mutating func markAwaitingRefresh() {
        for keyPath in Self.readKeyPaths where !self[keyPath: keyPath].items.isEmpty {
            self[keyPath: keyPath].awaitingRefresh = true
        }
        bodyMetrics = bodyMetrics.map { series in
            var read = series.read
            if !read.items.isEmpty { read.awaitingRefresh = true }
            return JarvisHealthMetricSeries(metricName: series.metricName, title: series.title, read: read)
        }
    }

    var hasFailure: Bool {
        failure != nil || trainingTargetFailure != nil || nutritionTargetFailure != nil || budgetFailure != nil ||
            [workouts, steps, activeEnergy, exerciseTime, nutritionDays, sleep, metricCatalog, sync]
            .contains { $0.failure != nil } || bodyMetrics.contains { $0.read.failure != nil }
    }

    var isStale: Bool {
        failure != nil && capabilities != nil ||
            trainingTargetFailure != nil && trainingTargets != nil ||
            nutritionTargetFailure != nil && nutritionTargets != nil ||
            [workouts, steps, activeEnergy, exerciseTime, nutritionDays, sleep, metricCatalog, sync]
                .contains { $0.isStale } || bodyMetrics.contains { $0.read.isStale }
    }

    var isPartial: Bool {
        [workouts, steps, activeEnergy, exerciseTime, nutritionDays, sleep, metricCatalog, sync]
            .contains { $0.hasMore || $0.isShortHistory } || bodyMetrics.contains { $0.read.hasMore || $0.read.isShortHistory }
    }

    var latestUpdatedAt: String? {
        let values = [
            workouts.updatedAt, steps.updatedAt, nutritionDays.updatedAt,
            sleep.updatedAt, metricCatalog.updatedAt, sync.updatedAt,
        ] + bodyMetrics.map(\.read.updatedAt)
        return values.compactMap { $0 }.max()
    }
}

extension JSONValue {
    var objectValue: [String: JSONValue]? {
        guard case .object(let value) = self else { return nil }
        return value
    }

    var arrayValue: [JSONValue]? {
        guard case .array(let value) = self else { return nil }
        return value
    }

    var stringValue: String? {
        guard case .string(let value) = self else { return nil }
        return value
    }

    var numberValue: Double? {
        guard case .number(let value) = self, value.isFinite else { return nil }
        return value
    }

    var booleanValue: Bool? {
        guard case .bool(let value) = self else { return nil }
        return value
    }
}

struct JarvisHealthCopy {
    let language: JarvisAppLanguage

    func text(_ key: JarvisHealthLocalizationKey) -> String {
        JarvisHealthLocalization.string(key, language: language)
    }
}

/// A same-day return can draw the dashboard and the Training choices before any async read.
/// Only settled display data lives here. Edits, confirmations and sends stay with their owners.
@MainActor
final class JarvisHealthPageMemory {
    let scroll = JarvisPageScroll()
    var tab = JarvisHealthTab.overview
    var training = JarvisHealthTrainingState()
    var period: JarvisHealthPeriod?
    var dashboard: JarvisHealthDashboardData?
    var lifts: [[String: JSONValue]]?
    var meals: [JarvisMealLogPage.Meal]?
    var sleep: JarvisSharedSleepGoal?
}

struct JarvisHealthArea: View {
    private let memory: JarvisHealthPageMemory
    let client: JarvisHealthClient?
    let language: JarvisAppLanguage
    let observeRefreshEvents: Bool
    let onRetryConfiguration: () -> Void
    @State private var now: Date
    private let onSyncAppleHealth: (() async -> JarvisHealthSyncState?)?
    private let onSyncScale: ((JarvisHealthClient) async throws -> Bool)?
    private let onMealPhoto: ((Data) -> Void)?
    private let presentNewLiftAfterLoading: Bool
    /// The Home model, so the plus menu opens the very same log sheets as the Home tiles.
    private let gymModel: JarvisTodayModel?
    /// Counts uploads of today's energy made while the app is open.
    private let energyRevision: Int

    @State private var handledEnergyRevision: Int
    @State private var healthSyncState: JarvisHealthSyncState?
    @State private var scaleRefreshFailed = false
    @State private var isRefreshingFromPull = false
    @SceneStorage("health.span") private var span: JarvisHealthSpan = .month
    private let periodPreset: JarvisHealthPeriodPreset = .thirtyDays
    @State private var sleepTimeline = JarvisSleepTimeline(segments: [])
    @State private var goals = JarvisHealthGoals.load()
    @State private var sharedSleep: JarvisSharedSleepGoal?
    @State private var refreshVersion = 0
    /// Bumped to send what waits on this iPhone. Opening the page and a pull send too. `refreshVersion` also follows
    /// sends and server changes, so it only reads.
    @State private var sendVersion = 0
    @State private var loadedVersion = 0
    @State private var pendingRefresh = false
    @State private var returningFromBackground = false
    /// When the app went to the background with this page open.
    @State private var leftAt = Date.distantPast
    /// A quick return's reads. Leaving, a newer refresh or a change of account access ends them.
    @State private var quickReturn: Task<Void, Never>?
    @State private var pendingMeal: JarvisManualMeal?
    @State private var mealSheetPresented = false
    /// A quick action from Home (#2523) waiting for this page; cleared once acted on or when the page is left.
    @Binding private var quickAction: JarvisQuickAction?
    @State private var mealScan = JarvisMealScan()
    @State private var mealReceipt: Double?
    @State private var todayMeals: [JarvisMealLogPage.Meal] = []
    @State private var mealsDay: String?
    @State private var mealsLoading = true
    @State private var mealRead = UUID()
    @State private var mealsFailed = false
    /// A tab another page asked for; cleared once this page shows it.
    @Binding private var requestedTab: JarvisHealthTab?
    @State private var dashboard: JarvisHealthDashboardData?
    @State private var dashboardPeriod: JarvisHealthPeriod?
    @State private var dashboardLoadID: UUID?
    @State private var isLoading = false
    @State private var editedLift: JarvisEditableLift?
    @State private var deletingLiftID: String?
    @State private var liftWriteFailed = false
    @State private var newLiftPresented = false
    @State private var newWorkoutPresented = false
    @State private var lifts: [[String: JSONValue]] = []
    @State private var pendingTraining: [JarvisPendingTraining] = []
    @State private var editedWorkout: JarvisEditableWorkout?
    @State private var deletingWorkoutID: String?
    @State private var workoutWriteFailed = false
    @State private var deviceWorkouts: [JarvisGymLogEntry]?
    @State private var deviceWorkoutsFailed = false
    /// Saved workouts over Health's whole training window, which is longer than Home's 30 days.
    @State private var savedWorkouts: JarvisSavedWorkouts?
    @State private var workoutLoadID: UUID?
    @Environment(\.scenePhase) private var scenePhase
    @State private var deviceActivity: JarvisDailyActivitySnapshot?
    @State private var deviceActivityFailed = false
    @State private var deviceSteps: JarvisStepsSnapshot?
    @State private var liftCursor: JSONValue?
    @State private var liftsLoading = true
    @State private var liftsLoaded = false
    @State private var liftLoadID: UUID?
    @State private var liftFailure: JarvisHealthFailure?
    @State private var liftFailedMore = false
    @State private var previewSheetPresented = false

    init(
        client: JarvisHealthClient?,
        language: JarvisAppLanguage,
        observeRefreshEvents: Bool,
        onRetryConfiguration: @escaping () -> Void = {},
        now: Date = Date(),
        presentNewLiftAfterLoading: Bool = false,
        gymModel: JarvisTodayModel? = nil,
        energyRevision: Int = 0,
        onSyncAppleHealth: (() async -> JarvisHealthSyncState?)? = nil,
        onSyncScale: ((JarvisHealthClient) async throws -> Bool)? = nil,
        onMealPhoto: ((Data) -> Void)? = nil,
        quickAction: Binding<JarvisQuickAction?> = .constant(nil),
        requestedTab: Binding<JarvisHealthTab?> = .constant(nil),
        memory: JarvisHealthPageMemory = JarvisHealthPageMemory()
    ) {
        self.memory = memory
        let current = JarvisHealthPeriod.make(.thirtyDays, now: now)
        if client != nil, memory.period == current, let kept = memory.dashboard {
            _dashboard = State(initialValue: kept)
            _dashboardPeriod = State(initialValue: current)
            _sharedSleep = State(initialValue: memory.sleep)
            if let lifts = memory.lifts {
                _lifts = State(initialValue: lifts)
                _liftsLoaded = State(initialValue: true)
            }
            if let meals = memory.meals {
                _todayMeals = State(initialValue: meals)
                _mealsDay = State(initialValue: current.endDate)
                _mealsLoading = State(initialValue: false)
            }
        }
        _quickAction = quickAction
        _requestedTab = requestedTab
        self.client = client
        self.language = language
        self.observeRefreshEvents = observeRefreshEvents
        self.onRetryConfiguration = onRetryConfiguration
        _now = State(initialValue: now)
        self.onSyncAppleHealth = onSyncAppleHealth
        self.onMealPhoto = onMealPhoto
        self.onSyncScale = onSyncScale
        self.presentNewLiftAfterLoading = presentNewLiftAfterLoading
        self.gymModel = gymModel
        self.energyRevision = energyRevision
        _handledEnergyRevision = State(initialValue: energyRevision)
    }

    private var liftsAvailable: Bool {
        dashboard?.capabilities?.availableSources.contains(JarvisHealthSource.lifts.rawValue) == true
    }
    private var period: JarvisHealthPeriod {
        JarvisHealthPeriod.make(periodPreset, now: now)
    }


    private var currentDashboard: JarvisHealthDashboardData {
        guard dashboardPeriod == period, let dashboard else {
            return JarvisHealthDashboardData(preset: periodPreset)
        }
        return dashboard
    }

    var body: some View {
        page
        .tint(JarvisPalette.shared.primaryColor)
        .onAppear { goals = JarvisHealthGoals.load() }
        // Log meal and Log muscles from Home open the same sheets as this page's buttons (#2523).
        .task(id: quickAction) {
            switch quickAction {
            case .logMeal?:
                quickAction = nil
                if client != nil { mealSheetPresented = true }
            case .logWorkout?:
                quickAction = nil
                if gymModel != nil { newWorkoutPresented = true }
            default:
                break
            }
        }
        .onDisappear { if quickAction == .scanMeal { quickAction = nil } }
        .environment(\.locale, language.locale)
        .task(id: "\(periodPreset.rawValue)-\(refreshVersion)") {
            let version = refreshVersion
            await loadDashboard(force: version != loadedVersion)
            if !Task.isCancelled, version == refreshVersion { loadedVersion = version }
        }
        // A commit can arrive halfway through a dashboard load. Check once after the last such event.
        .task(id: pendingRefresh && !isLoading && !isRefreshingFromPull) {
            guard pendingRefresh, !isLoading, !isRefreshingFromPull, !Task.isCancelled else { return }
            pendingRefresh = false
            refreshVersion += 1
        }
        // Waits for a load in flight, which may have read some values before the upload.
        .task(id: "\(energyRevision)-\(isLoading)") {
            guard handledEnergyRevision != energyRevision, !isLoading else { return }
            handledEnergyRevision = energyRevision
            await refreshEnergyReads()
        }
        .task(id: "\(dashboard?.capabilities != nil || dashboard?.failure != nil)-\(liftsAvailable)-\(refreshVersion)") {
            await loadLifts()
        }
        .task(id: sendVersion) { await loadPendingTraining(flush: true) }
        .task(id: refreshVersion) {
            await loadPendingTraining(flush: false)
            await loadDeviceWorkouts()
        }
        .task(id: refreshVersion) { await loadDeviceSteps() }
        .task(id: refreshVersion) {
#if targetEnvironment(simulator)
            if !observeRefreshEvents, ProcessInfo.processInfo.arguments.contains("--screenshot-health-card=sleep") {
                sleepTimeline = .init(segments: JarvisHealthPreview.nightStages)
                return
            }
#endif
            guard observeRefreshEvents else { return }
            let stages = try? await JarvisHealthKitReader().lastNightStages(now: now)
            if !Task.isCancelled { sleepTimeline = stages ?? .init(segments: []) }
        }
        .task(id: refreshVersion) { await loadDeviceActivity() }
        .task(id: scenePhase == .active && client != nil) {
            guard observeRefreshEvents, scenePhase == .active, let client, let onSyncScale else { return }
            do {
                let uploaded = try await onSyncScale(client)
                if uploaded { await JarvisAppCache.invalidateAll(.health) }
                guard !Task.isCancelled else { return }
                scaleRefreshFailed = false
                if uploaded {
                    now = Date()
                    refreshVersion += 1
                }
            } catch {
                if !Task.isCancelled { scaleRefreshFailed = true }
            }
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .background {
                returningFromBackground = true
                leftAt = Date()
                quickReturn?.cancel()
            }
            if phase == .active, observeRefreshEvents, returningFromBackground {
                returningFromBackground = false
                now = Date()
                sendVersion += 1
                if JarvisRepositoryKind.health.isOutdated(
                    leftAt: leftAt, now: now, calendar: JarvisHealthSyncWindow.calendar
                ) {
                    refreshVersion += 1
                } else {
                    quickReturn?.cancel()
                    quickReturn = Task { await readTodayAgain() }
                }
            }
        }
        .onChange(of: refreshVersion) { _, _ in quickReturn?.cancel() }
        .onReceive(NotificationCenter.default.publisher(for: .jarvisAccountAccessChanged)) { _ in
            quickReturn?.cancel()
        }
        .onDisappear {
            quickReturn?.cancel()
            memory.period = dashboardPeriod
            memory.dashboard = dashboard
            memory.sleep = sharedSleep
            memory.lifts = liftsLoaded ? lifts : nil
            memory.meals = mealsDay != nil && mealsDay == dashboardPeriod?.endDate ? todayMeals : nil
        }
        .task {
            guard observeRefreshEvents else { return }
            while !Task.isCancelled {
                do { try await Task.sleep(for: .seconds(60)) } catch { return }
                guard scenePhase == .active else { continue }
                let previous = JarvisHealthPeriod.make(.today, now: now).startDate
                now = Date()
                await loadDeviceActivity()
                if previous != JarvisHealthPeriod.make(.today, now: now).startDate {
                    refreshVersion += 1
                    sendVersion += 1
                }
            }
        }
        .sheet(item: $editedLift) { lift in
            JarvisLiftEditorSheet(lift: lift, language: language) { edit in
                try await saveLift(lift, edit: edit)
            }
        }
        .sheet(item: $editedWorkout) { workout in
            JarvisWorkoutEditorSheet(workout: workout) { edit in
                try await saveWorkout(workout, edit: edit)
            }
        }
        .sheet(isPresented: $newLiftPresented) {
            if let gymModel {
                JarvisTodayGymSheet(model: gymModel, language: language, kind: .lift, onSubmitted: trainingSubmitted)
            }
        }
        .sheet(isPresented: $newWorkoutPresented) {
            if let gymModel {
                JarvisTodayGymSheet(model: gymModel, language: language, kind: .workout, onSubmitted: trainingSubmitted)
            }
        }
        .sheet(isPresented: $mealSheetPresented) {
            if let client {
                JarvisManualMealSheet(client: client, pending: $pendingMeal) { meal in
                    await mealSaved(meal)
                }.jarvisSheetChrome(detents: [.medium, .large])
            }
        }
        .task(id: refreshVersion) {
            mealReceipt = nil
            await loadTodayMeals()
        }
        .task(id: scenePhase == .background) {
            guard scenePhase != .background, observeRefreshEvents, let client else { return }
            do {
                for try await _ in client.refreshEvents() {
                    guard !Task.isCancelled else { return }
                    pendingRefresh = true
                }
            } catch is CancellationError {
            } catch {
            }
        }
        .toolbar(.hidden, for: .navigationBar)
    }

    /// A quick return: today's figures and the iPhone's own readings are read again; histories still fresh are kept.
    @MainActor
    private func readTodayAgain() async {
        guard !JarvisComposition.accountAccessSuspended, !Task.isCancelled else { return }
        async let dashboard: Void = loadDashboardAfterRefresh()
        async let workouts: Void = loadDeviceWorkouts()
        async let steps: Void = loadDeviceSteps()
        async let activity: Void = loadDeviceActivity()
        async let meals: Void = loadTodayMeals()
        _ = await (dashboard, workouts, steps, activity, meals)
    }

    /// Never takes over a load under way: the forced one after a save or a pull has to keep the page.
    @MainActor
    private func loadDashboardAfterRefresh() async {
        while isLoading || isRefreshingFromPull {
            do { try await Task.sleep(for: .milliseconds(100)) } catch { return }
        }
        await loadDashboard()
    }

    @MainActor
    private func refreshFromPull() async {
        guard !isRefreshingFromPull else { return }
        isRefreshingFromPull = true
        defer { isRefreshingFromPull = false }
        quickReturn?.cancel()
        if observeRefreshEvents { now = Date() }
        healthSyncState = await onSyncAppleHealth?()
        scaleRefreshFailed = false
        guard !Task.isCancelled else { return }
        // Read all affected sources after the upload, not just the previously cached dashboard.
        async let dashboard: Void = loadDashboard(force: true)
        async let pending: Void = loadPendingTraining(flush: true)
        async let lifts: Void = loadLifts()
        async let workouts: Void = loadDeviceWorkouts()
        async let steps: Void = loadDeviceSteps()
        async let activity: Void = loadDeviceActivity()
        async let meals: Void = loadTodayMeals()
        _ = await (dashboard, pending, lifts, workouts, steps, activity, meals)
    }

    /// Scan meal from Home starts on the Nutrition tab, where its button is.
    private var page: some View {
        JarvisHealthPage(snapshot: snapshot, actions: actions,
                         tab: quickAction == .scanMeal ? .nutrition : requestedTab ?? memory.tab,
                         span: $span, requestedTab: requestedTab, memory: memory)
    }

    private var snapshot: JarvisHealthSnapshot {
        var shownGoals = goals
        shownGoals.sleepHours = sharedSleep?.hours
        var value = JarvisHealthSnapshot(
            data: withDeviceWorkouts(currentDashboard),
            today: period.endDate,
            now: now,
            goals: shownGoals,
            night: sleepTimeline,
            language: language
        )
        value.sleepGoalUnavailable = sharedSleep?.isUnavailable == true
        value.lifts = lifts
        value.liftsLoading = liftsLoading && !liftsLoaded
        value.liftsFailed = liftFailure != nil && liftFailure != .unavailable
        value.liftsHasMore = liftCursor != nil
        value.liftsPaging = liftsLoading
        value.liftsFailedOlderPage = liftFailedMore && liftFailure != nil && liftFailure != .unavailable
        value.pending = pendingTraining
        value.savedWorkoutsFrom = savedWorkoutsFrom
        value.deletingWorkoutID = deletingWorkoutID
        value.workoutWriteFailed = workoutWriteFailed
        value.meals = mealsDay == period.endDate ? todayMeals : []
        value.mealsLoading = mealsLoading
        value.mealsFailed = mealsFailed
        value.mealReceipt = mealReceipt
        value.mealScan = client == nil ? nil : mealScan
        value.scanRequested = quickAction == .scanMeal
        value.syncState = healthSyncState
        value.scaleRefreshFailed = scaleRefreshFailed
        value.liftWriteFailed = liftWriteFailed
        value.deletingLiftID = deletingLiftID
        value.canLog = gymModel != nil
        value.canLogMeal = client != nil
        value.client = client
        value.isRefreshing = isRefreshingFromPull
        return value
    }

    private var actions: JarvisHealthActions {
        var value = JarvisHealthActions()
        value.refresh = { await refreshFromPull() }
        value.retry = {
            if client == nil {
                onRetryConfiguration()
            } else {
                refreshVersion += 1
                sendVersion += 1
            }
        }
        value.logMeal = { if client != nil { mealSheetPresented = true } }
        value.mealSaved = mealSaved
        value.logLift = { if gymModel != nil { newLiftPresented = true } }
        value.logWorkout = { if gymModel != nil { newWorkoutPresented = true } }
        value.editLift = { editedLift = $0 }
        value.deleteLift = { lift in Task { await deleteLift(lift) } }
        value.editWorkout = { editedWorkout = $0 }
        value.deleteWorkout = { id in Task { await deleteWorkout(id) } }
        value.retryPending = { id in Task { await retryPending(id) } }
        value.discardPending = { id in Task { await discardPending(id) } }
        value.loadMoreLifts = {
            guard !liftsLoading, liftCursor != nil else { return }
            Task { await loadLifts(more: true) }
        }
        value.retryLifts = {
            guard !liftsLoading else { return }
            Task {
                if liftFailure != nil, liftFailure != .unavailable { await loadLifts(more: liftFailedMore) }
            }
        }
        value.requestedTabHandled = { requestedTab = nil }
        value.photo = onMealPhoto
        value.scanRequestHandled = { if quickAction == .scanMeal { quickAction = nil } }
        return value
    }

    @MainActor
    private func trainingSubmitted(saved: Bool) async {
        if saved {
            await JarvisAppCache.invalidateAll(.health)
            refreshVersion += 1
        } else {
            // A failed send is already queued. Closing its sheet must not immediately resend it.
            await loadPendingTraining(flush: false)
        }
    }

    @MainActor
    private func mealSaved(_ meal: JarvisManualMeal) async {
        mealReceipt = meal.energyKcal
        await JarvisAppCache.invalidateAll(.health)
        async let dashboard: Void = loadDashboard(force: true)
        await loadTodayMeals()
        await dashboard
    }

    @MainActor
    private func loadTodayMeals() async {
        guard let client else {
            mealsLoading = false
            return
        }
        let request = UUID()
        mealRead = request
        let day = JarvisHealthPeriod.make(.today, now: now)
        mealsLoading = mealsDay != day.endDate
        defer { if mealRead == request { mealsLoading = false } }
        do {
            let page = try await client.mealLog(period: day, before: nil)
            try Task.checkCancellation()
            guard mealRead == request, period.endDate == day.endDate else { return }
            mealsDay = day.endDate
            todayMeals = page.items
            mealsFailed = false
        } catch is CancellationError {
        } catch {
            if mealRead == request, !Task.isCancelled {
                if JarvisReadFailure.withdrawsValue(error) {
                    todayMeals = []
                    mealsDay = nil
                }
                mealsFailed = true
            }
        }
    }

    @MainActor
    private func saveLift(_ lift: JarvisEditableLift, edit: JarvisLiftEdit) async throws {
        do {
            guard let client else { throw JarvisClientError.invalidRequest }
            try await client.updateLift(id: lift.id, edit: edit)
            liftWriteFailed = false
            await JarvisAppCache.invalidateAll(.health)
            refreshVersion += 1
        } catch {
            liftWriteFailed = true
            throw error
        }
    }

    @MainActor
    private func deleteLift(_ lift: JarvisEditableLift) async {
        guard deletingLiftID == nil else { return }
        deletingLiftID = lift.id
        defer { deletingLiftID = nil }
        do {
            guard let client else { throw JarvisClientError.invalidRequest }
            try await client.deleteLift(id: lift.id)
            lifts.removeAll { $0["id"]?.stringValue == lift.id }
            liftWriteFailed = false
            await JarvisAppCache.invalidateAll(.health)
        } catch { liftWriteFailed = true }
        refreshVersion += 1
    }

    @MainActor
    private func saveWorkout(_ workout: JarvisEditableWorkout, edit: JarvisWorkoutEdit) async throws {
        do {
            guard let client else { throw JarvisClientError.invalidRequest }
            try await client.updateWorkout(id: workout.id, edit: edit)
            workoutWriteFailed = false
            await JarvisAppCache.invalidateAll(.health)
            refreshVersion += 1
        } catch {
            workoutWriteFailed = true
            throw error
        }
    }

    @MainActor
    private func deleteWorkout(_ id: String) async {
        guard deletingWorkoutID == nil else { return }
        deletingWorkoutID = id
        defer { deletingWorkoutID = nil }
        do {
            guard let client else { throw JarvisClientError.invalidRequest }
            try await client.deleteWorkout(id: id)
            workoutWriteFailed = false
            await JarvisAppCache.invalidateAll(.health)
        } catch { workoutWriteFailed = true }
        refreshVersion += 1
    }

    /// Entries saved on this iPhone that the server has not accepted yet. A flush sends them once, with their own keys.
    @MainActor
    private func loadPendingTraining(flush: Bool) async {
        guard let gymModel else { return }
        // Shown before the flush, which may wait for a send that another read started.
        if flush { pendingTraining = await gymModel.pendingTraining() }
        if flush, await gymModel.flushTrainingOutbox() > 0 {
            await JarvisAppCache.invalidateAll(.health)
            // This runs beside the session load, which may have read before the send finished.
            async let sessions: Void = loadDeviceWorkouts()
            await loadLifts()
            await sessions
        }
        guard !Task.isCancelled else { return }
        pendingTraining = await gymModel.pendingTraining()
    }

    @MainActor
    private func retryPending(_ id: UUID) async {
        guard let gymModel else { return }
        await gymModel.retryPendingTraining(id)
        await JarvisAppCache.invalidateAll(.health)
        pendingTraining = await gymModel.pendingTraining()
        refreshVersion += 1
    }

    @MainActor
    private func discardPending(_ id: UUID) async {
        guard let gymModel else { return }
        await gymModel.discardPendingTraining(id)
        pendingTraining = await gymModel.pendingTraining()
    }

    @MainActor
    private func loadDeviceWorkouts() async {
        guard observeRefreshEvents, let gymModel else { return }
        let loadID = UUID()
        workoutLoadID = loadID
        async let saved = gymModel.savedWorkouts(since: trainingWindowStart)
        await gymModel.refreshWorkouts()
        let savedRead = await saved
        // A newer load (after a send, or a pull) owns the result; an older read must not overwrite it.
        guard !Task.isCancelled, workoutLoadID == loadID else { return }
        deviceWorkouts = gymModel.workouts.value
        deviceWorkoutsFailed = gymModel.workouts.failure != nil
        // A failed read keeps the last good list, and the coverage note then stays on what that read covered.
        if let savedRead { savedWorkouts = savedRead }
    }

    /// Include January 1 even on December 31 of a leap year. The saved log reports its own coverage cut.
    private var trainingWindowStart: Date {
        let calendar = JarvisHealthSyncWindow.calendar
        let year = calendar.dateInterval(of: .year, for: now)?.start ?? now
        let recent = calendar.date(byAdding: .day, value: -363, to: calendar.startOfDay(for: now)) ?? now
        return min(year, recent)
    }

    /// The first day from which saved workouts (their muscle groups, edit and delete) are all here, or nil when the
    /// whole window is. A server that cannot return the full window, or has more than one page, cuts it; the read
    /// that failed or has not come yet counts as Home's 30 days.
    private var savedWorkoutsFrom: String? {
        guard gymModel != nil, deviceWorkouts != nil else { return nil }
        let calendar = JarvisHealthSyncWindow.calendar
        if let savedWorkouts {
            guard let oldest = savedWorkouts.completeFrom else { return nil }
            let next = calendar.date(byAdding: .day, value: 1, to: calendar.startOfDay(for: oldest)) ?? oldest
            return JarvisHealthPeriod.make(.today, now: next).endDate
        }
        let start = calendar.date(byAdding: .day, value: -29, to: calendar.startOfDay(for: now)) ?? now
        return JarvisHealthPeriod.make(.today, now: start).endDate
    }

    @MainActor
    private func loadDeviceSteps() async {
        guard observeRefreshEvents else { return }
        do {
            let snapshot = try await JarvisHealthKitStepsSource(calendar: JarvisHealthSyncWindow.calendar)
                .steps(now: now, days: 30)
            try Task.checkCancellation()
            if !snapshot.daily.isEmpty { deviceSteps = snapshot }
        } catch {
            // Retained server data and its freshness remain visible if the phone cannot provide a reading.
        }
    }

    @MainActor
    private func loadDeviceActivity() async {
        guard observeRefreshEvents else { return }
        if let gymModel {
            await gymModel.refreshActivity()
            guard !Task.isCancelled else { return }
            deviceActivity = gymModel.dailyActivity.value
            deviceActivityFailed = gymModel.dailyActivity.failure != nil
        } else {
            do {
                let activity = try await JarvisHealthKitActivitySource().activity(now: now, days: 30)
                try Task.checkCancellation()
                deviceActivity = activity
                deviceActivityFailed = false
            } catch is CancellationError {
            } catch { deviceActivityFailed = true }
        }
    }

    private func withDeviceWorkouts(_ original: JarvisHealthDashboardData) -> JarvisHealthDashboardData {
        var data = original
        data.activityNow = now
        if let deviceActivity {
            // Home and Health use the same root-owned snapshot, including retained/missing states.
            data.dailyActivity = deviceActivity
            data.dailyActivityStale = deviceActivityFailed
        }
        let formatter = ISO8601DateFormatter()
        if let deviceSteps, !deviceSteps.daily.isEmpty {
            let hadRetainedDays = !data.steps.items.isEmpty
            data.steps.items = JarvisHealthStepDays.merging(retained: data.steps.items, local: deviceSteps.daily)
            data.steps.state = .available
            // Retained days keep their source freshness; a partial phone snapshot cannot refresh the whole series.
            if !hadRetainedDays {
                data.steps.failure = nil
                data.steps.isStale = false
                data.steps.updatedAt = formatter.string(from: now)
            }
        }
        if deviceWorkoutsFailed {
            data.workouts.failure = .failed
            if data.workouts.items.isEmpty { data.workouts.state = .failed }
        }
        guard let deviceWorkouts else { return data }
        // Home's 30 days come merged with the device's own workouts; older saved ones join them here.
        let merged = Set(deviceWorkouts.compactMap(\.manualWorkoutID))
        let older = (savedWorkouts?.entries ?? []).filter { entry in
            guard let id = entry.manualWorkoutID else { return false }
            return !merged.contains(id)
        }
        let all = deviceWorkouts + older
        data.muscleLogs = all.filter(\.isMuscleLog).sorted { $0.performedAt > $1.performedAt }
        let workouts = all.filter { !$0.isMuscleLog }
        func instant(_ raw: String?) -> Date? {
            raw.flatMap(JarvisInsightsDates.parse)
        }
        var identities = data.workouts.items.map { row -> JarvisHealthWorkoutIdentity? in
            guard let start = instant(row["start_at"]?.stringValue) else { return nil }
            let kind = JarvisHealthLogic.workoutKind(row: row)
            let healthKitID = row["healthkit_id"]?.stringValue
                ?? (row["manual_workout_id"] == nil ? row["id"]?.stringValue : nil)
            return JarvisHealthWorkoutIdentity(
                id: row["id"]?.stringValue,
                start: start,
                kind: kind,
                source: row["manual_workout_id"] == nil ? .healthKit : .manual,
                healthKitID: healthKitID
            )
        }
        var indexByHealthID: [String: Int] = [:]
        for (index, found) in identities.enumerated() {
            if let key = found?.healthKitID?.lowercased(), indexByHealthID[key] == nil { indexByHealthID[key] = index }
        }
        for entry in workouts {
            let raw = entry.workoutType
            let identity = JarvisHealthWorkoutIdentity(
                id: entry.healthKitID ?? entry.manualWorkoutID,
                start: entry.performedAt,
                kind: entry.workoutKind,
                source: entry.manualWorkoutID == nil ? .healthKit : .manual,
                healthKitID: entry.healthKitID
            )
            let matchedIndex: Int?
            if let hkID = entry.healthKitID?.lowercased(), let exact = indexByHealthID[hkID] {
                matchedIndex = exact
            } else {
                let candidates = identities.indices.filter { index in
                    guard let existing = identities[index], existing.matches(identity) else { return false }
                    if entry.manualWorkoutID != nil, data.workouts.items[index]["manual_workout_id"] != nil { return false }
                    return true
                }
                matchedIndex = candidates.min {
                    abs((identities[$0]?.start ?? .distantPast).timeIntervalSince(entry.performedAt))
                        < abs((identities[$1]?.start ?? .distantPast).timeIntervalSince(entry.performedAt))
                }
            }
            if let index = matchedIndex {
                if let id = entry.healthKitID { data.workouts.items[index]["healthkit_id"] = .string(id) }
                // The device knows the Apple activity behind a saved row that only carries a generic label.
                if let activity = entry.healthActivity,
                   JarvisHealthLogic.isUnverifiedStrength(row: data.workouts.items[index]) {
                    data.workouts.items[index]["workout_type"] = .string(activity)
                }
                if data.workouts.items[index]["duration_seconds"]?.numberValue == nil, entry.durationMinutes > 0 {
                    data.workouts.items[index]["duration_seconds"] = .number(entry.durationMinutes * 60)
                }
                if data.workouts.items[index]["active_energy_value"]?.numberValue == nil, entry.activeKilocalories > 0 {
                    data.workouts.items[index]["active_energy_value"] = .number(entry.activeKilocalories)
                    data.workouts.items[index]["active_energy_unit"] = .string("kcal")
                }
                if entry.session != .other, data.workouts.items[index]["session"] == nil {
                    data.workouts.items[index]["session"] = .string(entry.session.rawValue.capitalized)
                }
                if let identifier = entry.healthActivityIdentifier,
                   data.workouts.items[index]["activity_identifier"] == nil {
                    data.workouts.items[index]["activity_identifier"] = .string(identifier)
                }
                Self.attachManualDetails(entry, to: &data.workouts.items[index])
                continue
            }
            let stamp = formatter.string(from: entry.performedAt)
            var row: [String: JSONValue] = ["workout_type": .string(raw), "start_at": .string(stamp),
                "workout_date": .string(JarvisHealthPeriod.make(.today, now: entry.performedAt).endDate), "device_only": .bool(true)]
            if let id = entry.healthKitID ?? entry.manualWorkoutID { row["id"] = .string(id) }
            row["session"] = .string(entry.session.rawValue.capitalized)
            if let id = entry.healthKitID { row["healthkit_id"] = .string(id) }
            if let identifier = entry.healthActivityIdentifier { row["activity_identifier"] = .string(identifier) }
            if entry.activeKilocalories > 0 {
                row["active_energy_value"] = .number(entry.activeKilocalories)
                row["active_energy_unit"] = .string("kcal")
            }
            if entry.durationMinutes > 0 { row["duration_seconds"] = .number(entry.durationMinutes * 60) }
            Self.attachManualDetails(entry, to: &row)
            data.workouts.items.append(row)
            if let key = identity.healthKitID?.lowercased() { indexByHealthID[key] = identities.count }
            identities.append(identity)
        }
        let muscles = JarvisMuscleDays(data.muscleLogs)
        for index in data.workouts.items.indices
        where JarvisHealthLogic.workoutKind(row: data.workouts.items[index]) == .gym {
            let row = data.workouts.items[index]
            guard let day = instant(row["start_at"]?.stringValue).map(JarvisMuscleDays.day)
                ?? row["workout_date"]?.stringValue else { continue }
            let groups = muscles.groups(on: day)
            data.workouts.items[index]["muscle_groups"] = groups.isEmpty
                ? nil : .array(groups.map { .string($0.rawValue) })
        }
        data.workouts.state = data.workouts.items.isEmpty ? (deviceWorkoutsFailed ? .failed : .empty) : .available
        if deviceWorkoutsFailed { data.workouts.isStale = true }
        return data
    }

    /// A saved workout carries its muscle groups and its own id, which edit and delete use instead of any display value.
    private static func attachManualDetails(_ entry: JarvisGymLogEntry, to row: inout [String: JSONValue]) {
        guard let manualID = entry.manualWorkoutID else { return }
        row["manual_workout_id"] = .string(manualID)
        // A joined run may cross midnight; as on Home and the server, it counts on the log's day.
        row["workout_date"] = .string(JarvisHealthPeriod.make(.today, now: entry.performedAt).endDate)
        row["muscle_groups"] = .array(entry.muscleGroups.map { .string($0.rawValue) })
        if let title = entry.title?.trimmingCharacters(in: .whitespacesAndNewlines), !title.isEmpty,
           row["title"] == nil {
            row["title"] = .string(title)
        }
        // The row's own saved minutes, which differ from the device's when the two workouts were merged.
        if let minutes = entry.manualDurationMinutes { row["manual_workout_minutes"] = .number(Double(minutes)) }
    }

    @MainActor
    private func loadLifts(more: Bool = false) async {
        guard !more || !liftsLoading else { return }
        guard dashboard?.capabilities != nil || dashboard?.failure != nil else { return }
        let loadID = UUID()
        liftLoadID = loadID
        guard let client, liftsAvailable else {
            liftsLoading = false
            lifts = []
            liftCursor = nil
            liftsLoaded = false
            liftFailure = .unavailable
            return
        }
        liftsLoading = true
        await loadLiftHistory(client, more: more, loadID: loadID)
        if !more, liftLoadID == loadID, !Task.isCancelled, liftFailure == nil,
           presentNewLiftAfterLoading, !previewSheetPresented {
            previewSheetPresented = true
            newLiftPresented = true
        }
    }

    @MainActor
    private func loadLiftHistory(_ client: JarvisHealthClient, more: Bool, loadID: UUID) async {
        defer { if liftLoadID == loadID { liftsLoading = false } }
        do {
            let history = try await client.query(JarvisHealthQuery(
                source: .lifts, limit: 100, cursor: more ? liftCursor : nil
            ))
            try Task.checkCancellation()
            guard liftLoadID == loadID else { return }
            lifts = more ? lifts + history.items : history.items
            liftsLoaded = true
            liftCursor = history.coverage.next
            liftFailure = nil
        } catch is CancellationError {
        } catch {
            if liftLoadID == loadID {
                if JarvisReadFailure.withdrawsValue(error) {
                    lifts = []
                    liftCursor = nil
                    liftsLoaded = false
                }
                liftFailure = JarvisHealthFailure(error)
                liftFailedMore = more
            }
        }
    }

    /// Reads through the repositories. A cache-only pass paints the cached dashboard at once (no request), then the
    /// normal pass reads the shared goals again and refreshes the histories that are stale. `force` (pull to refresh,
    /// a return after the reads went stale, a saved workout, a sync event) refreshes everything.
    @MainActor
    private func loadDashboard(force: Bool = false) async {
        if observeRefreshEvents { now = Date() }
        let selectedPeriod = period
        let loadID = UUID()
        dashboardLoadID = loadID
        isLoading = true
        defer {
            if dashboardLoadID == loadID { isLoading = false }
        }
        if dashboardPeriod != selectedPeriod || dashboard == nil {
            dashboardPeriod = selectedPeriod
            dashboard = JarvisHealthDashboardData(preset: periodPreset)
            if !force {
                await buildDashboard(mode: JarvisHealthLoadMode(cacheOnly: true), period: selectedPeriod, loadID: loadID)
            }
        }
        guard ownsDashboardLoad(loadID, period: selectedPeriod) else { return }
        await buildDashboard(mode: JarvisHealthLoadMode(force: force), period: selectedPeriod, loadID: loadID)
    }

    /// Today's energy upload can land after this page has read. Only the reads it changes are asked again.
    @MainActor
    private func refreshEnergyReads() async {
        guard let client, let loadID = dashboardLoadID, dashboard?.capabilities != nil else { return }
        let selectedPeriod = period
        let mode = JarvisHealthLoadMode(force: true)
        async let budget: Void = loadTodayBudget(client: client, mode: mode, period: selectedPeriod, loadID: loadID)
        async let progress: Void = loadProgress(client: client, mode: mode, period: selectedPeriod, loadID: loadID)
        async let energy = publishRead(
            \.activeEnergy, source: .metrics, queryPeriod: selectedPeriod, metric: "active_energy_burned", limit: 100,
            client: client, mode: mode, period: selectedPeriod, loadID: loadID
        )
        _ = await (budget, progress, energy)
    }

    private func ownsDashboardLoad(_ loadID: UUID, period selectedPeriod: JarvisHealthPeriod) -> Bool {
        !Task.isCancelled && dashboardLoadID == loadID && period == selectedPeriod
    }

    /// One pass. The targets and today's budget come first and end the first-paint placeholder; the reads run beside
    /// them, each history showing its short range before its year (see `publishHistory`).
    @MainActor
    private func buildDashboard(mode: JarvisHealthLoadMode, period selectedPeriod: JarvisHealthPeriod, loadID: UUID) async {
        guard let client else {
            dashboard?.failure = .unavailable
            finishUnavailableReads(.unavailable)
            dashboard?.loading = false
            return
        }

        async let reads: Void = loadDashboardReads(client: client, mode: mode, period: selectedPeriod, loadID: loadID)
        async let sleepGoal: Void = loadSleepGoal(client: client, mode: mode)
        let goals = mode.forSharedGoals
        async let training: Void = loadTrainingTargets(client: client, mode: goals, period: selectedPeriod, loadID: loadID)
        async let nutrition: Void = loadNutritionTargets(client: client, mode: goals, period: selectedPeriod, loadID: loadID)
        async let budget: Void = loadTodayBudget(client: client, mode: goals, period: selectedPeriod, loadID: loadID)
        async let progress: Void = loadProgress(client: client, mode: goals, period: selectedPeriod, loadID: loadID)
        _ = await (training, nutrition, budget)
        // A complete cached answer also ends the placeholder, including during a slow first check.
        if ownsDashboardLoad(loadID, period: selectedPeriod),
           !mode.cacheOnly || (dashboard?.trainingTargets != nil && dashboard?.nutritionTargets != nil && dashboard?.todayBudget != nil) {
            dashboard?.loading = false
        }
        _ = await (reads, progress, sleepGoal)
    }

    @MainActor
    private func loadSleepGoal(client: JarvisHealthClient, mode: JarvisHealthLoadMode) async {
        let value = await JarvisAppCache.sleepTarget(client: client, cacheOnly: mode.cacheOnly)
        if !Task.isCancelled { sharedSleep = JarvisSharedSleepGoal.updated(sharedSleep, with: value) }
    }

    @MainActor
    private func loadProgress(
        client: JarvisHealthClient, mode: JarvisHealthLoadMode, period selectedPeriod: JarvisHealthPeriod, loadID: UUID
    ) async {
        let day = selectedPeriod.endDate
        async let week: (value: JarvisHealthProgress?, failure: JarvisHealthFailure?) = resolved(
            .health, scope: "progress:week:\(day)", mode: mode
        ) { try await client.fetchHealthProgress(period: "week", validator: $0) }
        async let month: (value: JarvisHealthProgress?, failure: JarvisHealthFailure?) = resolved(
            .health, scope: "progress:month:\(day)", mode: mode
        ) { try await client.fetchHealthProgress(period: "month", validator: $0) }
        async let weekly: (value: JarvisHealthWeeklyAssessment?, failure: JarvisHealthFailure?) = resolved(
            .health, scope: "progress:weekly:\(day)", mode: mode
        ) { try await client.fetchWeeklyAssessment(validator: $0) }
        let results = await (week, month, weekly)
        guard ownsDashboardLoad(loadID, period: selectedPeriod) else { return }
        if results.0.failure == .denied || results.0.failure == .unavailable { dashboard?.progress = nil }
        if results.1.failure == .denied || results.1.failure == .unavailable { dashboard?.monthProgress = nil }
        if results.2.failure == .denied || results.2.failure == .unavailable { dashboard?.weekly = nil }
        if let value = results.0.value, value.date == day { dashboard?.progress = value }
        dashboard?.progressFailed = results.0.failure != nil
        if let value = results.1.value, value.date == day { dashboard?.monthProgress = value }
        if let value = results.2.value { dashboard?.weekly = value }
    }

    @MainActor
    private func loadDashboardReads(
        client: JarvisHealthClient, mode: JarvisHealthLoadMode, period selectedPeriod: JarvisHealthPeriod, loadID: UUID
    ) async {
        let capabilitiesRead: (value: JarvisHealthCapabilities?, failure: JarvisHealthFailure?) = await resolved(
            .health, scope: "capabilities", mode: mode
        ) { try await client.fetchCapabilities(validator: $0) }
        guard ownsDashboardLoad(loadID, period: selectedPeriod) else { return }
        dashboard?.failure = capabilitiesRead.failure
        if capabilitiesRead.failure == .denied || capabilitiesRead.failure == .unavailable {
            dashboard = JarvisHealthDashboardData(preset: periodPreset)
            dashboard?.failure = capabilitiesRead.failure
            lifts = []
            liftsLoaded = false
            liftCursor = nil
        }
        guard let capabilities = capabilitiesRead.value ?? dashboard?.capabilities else {
            if mode.cacheOnly { return }
            dashboard?.failure = capabilitiesRead.failure ?? .failed
            finishUnavailableReads(capabilitiesRead.failure ?? .failed)
            return
        }
        dashboard?.capabilities = capabilities
        if !mode.cacheOnly { dashboard?.markAwaitingRefresh() }

        async let workouts: Void = publishWorkouts(client: client, mode: mode, period: selectedPeriod, loadID: loadID)
        async let steps: Void = publishHistory(
            \.steps, source: .metrics, metric: "step_count", limit: 500,
            client: client, mode: mode, period: selectedPeriod, loadID: loadID
        )
        async let energy = publishRead(
            \.activeEnergy, source: .metrics, queryPeriod: selectedPeriod, metric: "active_energy_burned", limit: 100,
            client: client, mode: mode, period: selectedPeriod, loadID: loadID
        )
        async let exercise = publishRead(
            \.exerciseTime, source: .metrics, queryPeriod: selectedPeriod, metric: "apple_exercise_time", limit: 100,
            client: client, mode: mode, period: selectedPeriod, loadID: loadID
        )
        async let nutrition: Void = publishHistory(
            \.nutritionDays, source: .nutritionDays, limit: 400,
            client: client, mode: mode, period: selectedPeriod, loadID: loadID
        )
        async let sleep: Void = publishHistory(
            \.sleep, source: .sleep, limit: 500,
            client: client, mode: mode, period: selectedPeriod, loadID: loadID
        )
        async let catalog: Void = publishHistory(
            \.metricCatalog, source: .metricCatalog, limit: 500,
            client: client, mode: mode, period: selectedPeriod, loadID: loadID
        )
        async let sync = publishRead(
            \.sync, source: .sync, queryPeriod: nil, limit: nil,
            client: client, mode: mode, period: selectedPeriod, loadID: loadID
        )
        _ = await (workouts, steps, energy, exercise, nutrition, sleep, catalog, sync)
    }

    @MainActor
    private func loadTodayBudget(
        client: JarvisHealthClient, mode: JarvisHealthLoadMode, period selectedPeriod: JarvisHealthPeriod, loadID: UUID
    ) async {
        let result: (value: JarvisTodayNutritionBudget?, failure: JarvisHealthFailure?) = await resolved(
            .health, scope: "nutrition-budget:\(selectedPeriod.endDate)", mode: mode
        ) { try await client.fetchTodayNutritionBudget(validator: $0) }
        guard ownsDashboardLoad(loadID, period: selectedPeriod) else { return }
        dashboard?.budgetFailure = result.failure
        dashboard?.todayBudget = result.failure == nil && result.value?.localDate == selectedPeriod.endDate ? result.value : nil
    }

    @MainActor
    private func loadTrainingTargets(
        client: JarvisHealthClient, mode: JarvisHealthLoadMode, period selectedPeriod: JarvisHealthPeriod, loadID: UUID
    ) async {
        let result: (value: JarvisHealthTargets?, failure: JarvisHealthFailure?) = await resolved(
            .health, scope: "training-targets", mode: mode
        ) { try await client.fetchTrainingTargets(validator: $0) }
        guard ownsDashboardLoad(loadID, period: selectedPeriod) else { return }
        if result.failure == .denied || result.failure == .unavailable { dashboard?.trainingTargets = nil }
        else if let value = result.value { dashboard?.trainingTargets = value }
        dashboard?.trainingTargetFailure = result.failure
    }

    @MainActor
    private func loadNutritionTargets(
        client: JarvisHealthClient, mode: JarvisHealthLoadMode, period selectedPeriod: JarvisHealthPeriod, loadID: UUID
    ) async {
        let result: (value: JarvisNutritionTargets?, failure: JarvisHealthFailure?) = await resolved(
            .health, scope: "nutrition-targets", mode: mode
        ) { try await client.fetchNutritionTargets(validator: $0) }
        guard ownsDashboardLoad(loadID, period: selectedPeriod) else { return }
        if result.failure == .denied || result.failure == .unavailable { dashboard?.nutritionTargets = nil }
        else if let value = result.value { dashboard?.nutritionTargets = value }
        dashboard?.nutritionTargetFailure = result.failure
    }

    /// Reads one source over one period and shows the answer. Returns false when this load no longer owns the page.
    @MainActor
    @discardableResult
    private func publishRead(
        _ keyPath: WritableKeyPath<JarvisHealthDashboardData, JarvisHealthRead>,
        source: JarvisHealthSource, queryPeriod: JarvisHealthPeriod?, metric: String? = nil, limit: Int?,
        client: JarvisHealthClient, mode: JarvisHealthLoadMode, period selectedPeriod: JarvisHealthPeriod, loadID: UUID
    ) async -> Bool {
        guard ownsDashboardLoad(loadID, period: selectedPeriod) else { return false }
        let result = await read(
            source, period: queryPeriod, metric: metric, limit: limit,
            capabilities: dashboard?.capabilities, previous: dashboard?[keyPath: keyPath], client: client, mode: mode
        )
        guard ownsDashboardLoad(loadID, period: selectedPeriod) else { return false }
        dashboard?[keyPath: keyPath] = result
        if keyPath == \JarvisHealthDashboardData.activeEnergy || keyPath == \JarvisHealthDashboardData.exerciseTime,
           var data = dashboard {
            data.activityNow = now
            data.dailyActivity = .server(rows: data.activeEnergy.items + data.exerciseTime.items, fetchedAt: now)
            data.dailyActivityStale = data.activeEnergy.isStale || data.exerciseTime.isStale
                || data.activeEnergy.failure != nil || data.exerciseTime.failure != nil
            dashboard = data
        }
        return true
    }

    /// A year-long history in two steps, so the Overview is right before the year has arrived. When nothing is on
    /// screen yet, the short range (what the Overview and shorter periods show) is read and shown first; the year
    /// follows and replaces it. Cached rows already on screen stay, dimmed, until their year read lands. A year read
    /// that fails never removes short rows read in this load: they stay, current, and the read counts as partial.
    @MainActor
    private func publishHistory(
        _ keyPath: WritableKeyPath<JarvisHealthDashboardData, JarvisHealthRead>,
        source: JarvisHealthSource, metric: String? = nil, limit: Int,
        client: JarvisHealthClient, mode: JarvisHealthLoadMode, period selectedPeriod: JarvisHealthPeriod, loadID: UUID
    ) async {
        let isCatalog = keyPath == \JarvisHealthDashboardData.metricCatalog
        func publish(_ range: JarvisHealthPeriod) async -> Bool {
            guard await publishRead(
                keyPath, source: source, queryPeriod: range, metric: metric, limit: limit,
                client: client, mode: mode, period: selectedPeriod, loadID: loadID
            ) else { return false }
            // A short answer can arrive before the full history, including on a cache hit.
            if range == shortPeriod {
                dashboard?[keyPath: keyPath].isShortHistory = true
            }
            if isCatalog { await loadBodyMetrics(period: range, client: client, mode: mode, selectedPeriod: selectedPeriod, loadID: loadID) }
            return ownsDashboardLoad(loadID, period: selectedPeriod)
        }
        func onScreen() -> JarvisHealthRead? { dashboard?[keyPath: keyPath] }

        if mode.cacheOnly {
            // The cached year, else the cached short range: whatever the phone already holds, at once.
            guard await publish(historyPeriod) else { return }
            if onScreen()?.state == .loading { _ = await publish(shortPeriod) }
            return
        }
        var shortRows: [[String: JSONValue]]?
        if onScreen()?.state != .empty && onScreen()?.items.isEmpty != false {
            guard await publish(shortPeriod) else { return }
            if let read = onScreen(), read.failure == nil, !read.items.isEmpty { shortRows = read.items }
        }
        guard await publish(historyPeriod) else { return }
        if let shortRows, var read = onScreen(), read.failure != nil, read.items == shortRows {
            read.isStale = false
            dashboard?[keyPath: keyPath] = read
        }
    }

    /// Workout history is served oldest first, one page per read, so a single year-long read could stop before the
    /// newest sessions. The short range (the Overview's weeks) and the rest of the year are read separately, each with
    /// its own page, and joined. With nothing on screen the recent part comes first and shows at once. When the recent
    /// part fails, the rows already on screen stay, marked stale, or the read is a failure: never a year whose recent
    /// weeks look empty.
    @MainActor
    private func publishWorkouts(
        client: JarvisHealthClient, mode: JarvisHealthLoadMode, period selectedPeriod: JarvisHealthPeriod, loadID: UUID
    ) async {
        let history = historyPeriod
        let recent = shortPeriod
        guard recent.startDate > history.startDate,
              let olderEnd = JarvisHealthDays.adding(-1, to: recent.startDate),
              let older = JarvisHealthPeriod(startDate: history.startDate, endDate: olderEnd) else {
            await publishRead(
                \.workouts, source: .workouts, queryPeriod: history, limit: 500,
                client: client, mode: mode, period: selectedPeriod, loadID: loadID
            )
            return
        }
        guard ownsDashboardLoad(loadID, period: selectedPeriod) else { return }
        let shown = dashboard?.workouts
        let capabilities = dashboard?.capabilities
        func part(_ range: JarvisHealthPeriod) async -> JarvisHealthRead {
            await read(.workouts, period: range, limit: 500, capabilities: capabilities, previous: nil, client: client, mode: mode)
        }
        let newest: JarvisHealthRead
        let olderRead: JarvisHealthRead
        if shown?.items.isEmpty != false {
            newest = await part(recent)
            guard ownsDashboardLoad(loadID, period: selectedPeriod) else { return }
            if newest.state != .loading {
                dashboard?.workouts = JarvisHealthRead.joined(newest: newest, older: .loading, previous: shown)
            }
            olderRead = await part(older)
        } else {
            async let newestPart = read(
                .workouts, period: recent, limit: 500, capabilities: capabilities, previous: nil, client: client, mode: mode
            )
            async let olderPart = read(
                .workouts, period: older, limit: 500, capabilities: capabilities, previous: nil, client: client, mode: mode
            )
            let parts = await (newestPart, olderPart)
            newest = parts.0
            olderRead = parts.1
        }
        guard ownsDashboardLoad(loadID, period: selectedPeriod) else { return }
        let result = JarvisHealthRead.joined(newest: newest, older: olderRead, previous: shown)
        // Neither part answered (a cache-only pass that found nothing): what is on screen stays.
        if result.state == .loading, result.items.isEmpty { return }
        dashboard?.workouts = result
    }

    private func finishUnavailableReads(_ failure: JarvisHealthFailure) {
        for keyPath in JarvisHealthDashboardData.readKeyPaths where dashboard?[keyPath: keyPath].state == .loading {
            dashboard?[keyPath: keyPath] = JarvisHealthRead(error: failure, previous: nil)
        }
    }

    /// How often a read whose result the repository dropped is asked again.
    private static let answerAttempts = 3

    /// One repository read that tells a dropped result from a failure. A refresh whose cache entry was invalidated
    /// while it ran (an Apple Health or scale upload, a saved workout) is superseded: its result was dropped and any
    /// value is the one cached before the change, so it is asked again to read the changed data. A read that still
    /// has no answer after that keeps what is on screen (or stays loading): nothing failed. A cancelled read is never
    /// a failure. A cache-only pass never makes a request.
    private func answer<Value: Codable & Sendable & Equatable>(
        from repository: JarvisRepository<Value>, mode: JarvisHealthLoadMode
    ) async -> JarvisHealthAnswer<Value> {
        if mode.cacheOnly { return JarvisHealthAnswer(value: await repository.cachedValue(), error: nil) }
        var outcome = JarvisHealthAnswer<Value>.pending
        for attempt in 0..<Self.answerAttempts {
            // A save or pull may have replaced this read. Rejoin it once instead of replacing it again.
            let result = await repository.resolve(force: attempt == 0 && mode.force, revalidate: attempt == 0 && mode.revalidate)
            if Task.isCancelled { return .pending }
            outcome = JarvisHealthAnswer(value: result.value, error: result.error)
            if result.superseded { continue }
            if case .pending = outcome { continue }
            return outcome
        }
        return outcome
    }

    /// One cached read: the value (cached or fresh) and, when the refresh failed, the failure beside it. A
    /// cache-only pass and a cancelled read never report a failure.
    private func resolved<Value: Codable & Sendable & Equatable>(
        _ kind: JarvisRepositoryKind,
        scope: String,
        mode: JarvisHealthLoadMode,
        fetch: @escaping JarvisRepository<Value>.Fetch
    ) async -> (value: Value?, failure: JarvisHealthFailure?) {
        let repository = await JarvisAppCache.repository(kind, scope: scope, fetch: fetch)
        switch await answer(from: repository, mode: mode) {
        case .value(let value, let failure): return (value, failure)
        case .failed(let failure): return (nil, failure)
        case .pending: return (nil, nil)
        }
    }

    private func read(
        _ source: JarvisHealthSource,
        period: JarvisHealthPeriod?,
        metric: String? = nil,
        limit: Int?,
        capabilities: JarvisHealthCapabilities?,
        previous: JarvisHealthRead?,
        client: JarvisHealthClient,
        mode: JarvisHealthLoadMode
    ) async -> JarvisHealthRead {
        guard capabilities?.availableSources.contains(source.rawValue) == true else {
            return .notServed
        }
        let query: JarvisHealthQuery
        do {
            query = try JarvisHealthQuery(source: source, period: period, metric: metric, limit: limit)
        } catch {
            return JarvisHealthRead(error: error, previous: previous)
        }
        let repository: JarvisRepository<JarvisHealthStoredRead> = await JarvisAppCache.repository(
            .health, scope: query.historyScope
        ) { _ in try await client.fetchStoredRead(query) }
        let reply = await answer(from: repository, mode: mode)
        if Task.isCancelled { return .pending(previous: previous) }
        return JarvisHealthRead.answered(reply, previous: previous) ?? .pending(previous: previous)
    }

    /// The body series the catalogue lists, read over `period`. A series already on screen keeps its rows until its
    /// own read answers.
    @MainActor
    private func loadBodyMetrics(
        period: JarvisHealthPeriod,
        client: JarvisHealthClient,
        mode: JarvisHealthLoadMode,
        selectedPeriod: JarvisHealthPeriod,
        loadID: UUID
    ) async {
        guard ownsDashboardLoad(loadID, period: selectedPeriod), let catalog = dashboard?.metricCatalog else { return }
        if catalog.state == .loading || (catalog.failure != nil && catalog.items.isEmpty) { return }
        let capabilities = dashboard?.capabilities
        let definitions: [(JarvisHealthLogic.BodyMetric, JarvisHealthLocalizationKey)] = [
            (.weight, .weight), (.fatPercent, .bodyFat), (.leanMass, .leanMass),
        ]
        var metrics: [JarvisHealthMetricSeries] = []
        for (kind, title) in definitions {
            guard let metricName = JarvisHealthLogic.latestBodyMetric(in: catalog.items, matching: kind) else {
                continue
            }
            let old = dashboard?.bodyMetrics.first { $0.metricName == metricName }?.read
            metrics.append(JarvisHealthMetricSeries(metricName: metricName, title: title, read: old ?? .loading))
        }
        dashboard?.bodyMetrics = metrics
        await withTaskGroup(of: Void.self) { group in
            for metric in metrics {
                let name = metric.metricName
                group.addTask { @MainActor [self] in
                    var result = await read(
                        .metrics, period: period, metric: name, limit: 500,
                        capabilities: capabilities,
                        previous: dashboard?.bodyMetrics.first { $0.metricName == name }?.read,
                        client: client, mode: mode
                    )
                    guard ownsDashboardLoad(loadID, period: selectedPeriod),
                          let index = dashboard?.bodyMetrics.firstIndex(where: { $0.metricName == name }) else { return }
                    let shown = dashboard?.bodyMetrics[index].read
                    // A cache-only miss on the year must not hide the series' short rows.
                    if mode.cacheOnly, result.items.isEmpty, shown?.items.isEmpty == false { return }
                    if period == shortPeriod { result.isShortHistory = true }
                    dashboard?.bodyMetrics[index] = JarvisHealthMetricSeries(metricName: name, title: metric.title, read: result)
                }
            }
        }
    }

    /// Every tab's period menu reaches back a year (366 days including leap day; `/health/query` allows 366), so the
    /// workouts, steps, sleep, nutrition and body reads cover that whatever the dashboard period.
    private var historyPeriod: JarvisHealthPeriod {
        let end = period.endDate
        guard let start = JarvisHealthDays.adding(-365, to: end),
              let window = JarvisHealthPeriod(startDate: start, endDate: end) else { return period }
        return window
    }

    /// First paint covers Day, Week and Month. Year also needs the older history.
    private var shortPeriod: JarvisHealthPeriod {
        let end = period.endDate
        guard let start = JarvisHealthDays.adding(-90, to: end),
              let window = JarvisHealthPeriod(startDate: start, endDate: end) else { return period }
        return window
    }
}
