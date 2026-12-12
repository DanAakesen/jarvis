import Charts
import Foundation
import JarvisCore
import SwiftUI

enum JarvisHealthFailure: Error, Equatable {
    case offline
    case denied
    case unavailable
    case failed

    init(_ error: Error) {
        if let failure = error as? JarvisHealthFailure {
            self = failure
        } else if let error = error as? JarvisClientError {
            switch error {
            case .networkFailure, .timedOut, .serviceUnavailable, .rateLimited:
                self = .offline
            case .notOwner:
                self = .denied
            case .httpStatus(404):
                self = .unavailable
            default:
                self = .failed
            }
        } else {
            self = .failed
        }
    }

    func title(language: JarvisAppLanguage) -> String {
        switch self {
        case .offline: JarvisHealthLocalization.string(.offline, language: language)
        case .denied: JarvisHealthLocalization.string(.accessDenied, language: language)
        case .unavailable: JarvisHealthLocalization.string(.unavailable, language: language)
        case .failed: JarvisHealthLocalization.string(.loadFailed, language: language)
        }
    }
}

enum JarvisHealthReadState: Equatable {
    case loading
    case available
    case empty
    case notServed
    case offline
    case failed
}

/// How one dashboard pass reads: `cacheOnly` paints cached data without any request, `force` refreshes everything.
struct JarvisHealthLoadMode {
    var cacheOnly = false
    var force = false
}

struct JarvisHealthRead {
    var state: JarvisHealthReadState
    var items: [[String: JSONValue]] = []
    var hasMore = false
    var failure: JarvisHealthFailure?
    var updatedAt: String?
    var isStale = false

    static var loading: Self { Self(state: .loading) }
    static var notServed: Self { Self(state: .notServed) }

    init(_ stored: JarvisHealthStoredRead) {
        items = stored.items
        hasMore = stored.hasMore
        updatedAt = Self.latestTimestamp(stored.freshness)
        state = items.isEmpty ? .empty : .available
    }

    init(error: Error, previous: JarvisHealthRead?) {
        let failure = JarvisHealthFailure(error)
        if let previous, previous.state == .available || previous.state == .empty {
            state = previous.state
            items = previous.items
            hasMore = previous.hasMore
            updatedAt = previous.updatedAt
            isStale = true
        } else {
            state = failure == .offline ? .offline : .failed
        }
        self.failure = failure
    }

    /// A read that holds the given rows; the debug fixtures build their data with it.
    init(items: [[String: JSONValue]], hasMore: Bool = false, updatedAt: String? = nil) {
        self.items = items
        self.hasMore = hasMore
        self.updatedAt = updatedAt
        state = items.isEmpty ? .empty : .available
    }

    private init(state: JarvisHealthReadState) {
        self.state = state
    }

    /// One read made of two adjacent periods, the newest first, so a history served oldest first never loses its
    /// latest rows to the page limit. The rows are joined oldest first; the state is the best either part reached.
    static func joined(newest: Self, older: Self) -> Self {
        var read = Self(state: .empty)
        read.items = older.items + newest.items
        read.hasMore = newest.hasMore || older.hasMore
        read.failure = newest.failure ?? older.failure
        read.updatedAt = [newest.updatedAt, older.updatedAt].compactMap { $0 }.max()
        read.isStale = newest.isStale || older.isStale
        let failed: Set<JarvisHealthReadState> = [.failed, .offline]
        if !read.items.isEmpty {
            read.state = .available
        } else if newest.state == .loading || older.state == .loading {
            read.state = .loading
        } else if failed.contains(newest.state) {
            read.state = newest.state
        } else if failed.contains(older.state) {
            read.state = older.state
        } else if newest.state == .notServed, older.state == .notServed {
            read.state = .notServed
        }
        return read
    }

    private static func latestTimestamp(_ values: [String: JSONValue]?) -> String? {
        guard let values else { return nil }
        return [
            values["latestReturnedRecordUpdatedAt"]?.stringValue,
            values["sourceProcessedCommittedAt"]?.stringValue,
            values["observedAt"]?.stringValue,
        ]
        .compactMap { $0 }
        .max()
    }
}

struct JarvisHealthMetricSeries {
    let metricName: String
    let title: JarvisHealthLocalizationKey
    let read: JarvisHealthRead
}

struct JarvisHealthDashboardData {
    let preset: JarvisHealthPeriodPreset
    var capabilities: JarvisHealthCapabilities?
    var workouts = JarvisHealthRead.loading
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
    var trainingTargetFailure: JarvisHealthFailure?
    var nutritionTargetFailure: JarvisHealthFailure?
    var loading = true
    var failure: JarvisHealthFailure?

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
            .contains { $0.hasMore } || bodyMetrics.contains { $0.read.hasMore }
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

    func period(_ preset: JarvisHealthPeriodPreset) -> String {
        switch preset {
        case .today: text(.today)
        case .yesterday: text(.yesterday)
        case .sevenDays: text(.sevenDays)
        case .fourteenDays: text(.fourteenDays)
        case .thirtyDays: text(.thirtyDays)
        }
    }
}

struct JarvisHealthArea: View {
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

    @State private var healthSyncState: JarvisHealthSyncState?
    @State private var scaleRefreshFailed = false
    @State private var isRefreshingFromPull = false
    private let periodPreset: JarvisHealthPeriodPreset = .thirtyDays
    @State private var sleepTimeline = JarvisSleepTimeline(segments: [])
    @State private var goals = JarvisHealthGoals.load()
    @State private var refreshVersion = 0
    @State private var pendingMeal: JarvisManualMeal?
    @State private var mealSheetPresented = false
    @State private var mealReceipt: Double?
    @State private var todayMeals: [JarvisMealLogPage.Meal] = []
    @State private var mealsLoading = true
    @State private var mealsFailed = false
    @State private var bodyAll: [[String: JSONValue]]?
    @State private var bodyAllLoading = false
    @State private var bodyAllFailed = false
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
        onSyncAppleHealth: (() async -> JarvisHealthSyncState?)? = nil,
        onSyncScale: ((JarvisHealthClient) async throws -> Bool)? = nil,
        onMealPhoto: ((Data) -> Void)? = nil
    ) {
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
        .environment(\.locale, language.locale)
        .task(id: "\(periodPreset.rawValue)-\(refreshVersion)") {
            await loadDashboard(force: refreshVersion > 0)
        }
        .task(id: "\(dashboard?.capabilities != nil || dashboard?.failure != nil)-\(liftsAvailable)-\(refreshVersion)") {
            await loadLifts()
        }
        .task(id: refreshVersion) { await loadPendingTraining(flush: true) }
        .task(id: refreshVersion) { await loadDeviceWorkouts() }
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
            if phase == .active, observeRefreshEvents { refreshVersion += 1 }
        }
        .task {
            guard observeRefreshEvents else { return }
            while !Task.isCancelled {
                do { try await Task.sleep(for: .seconds(60)) } catch { return }
                guard scenePhase == .active else { continue }
                let previous = JarvisHealthPeriod.make(.today, now: now).startDate
                now = Date()
                await loadDeviceActivity()
                if previous != JarvisHealthPeriod.make(.today, now: now).startDate { refreshVersion += 1 }
            }
        }
        .sheet(item: $editedLift, onDismiss: { refreshVersion += 1 }) { lift in
            JarvisLiftEditorSheet(lift: lift, language: language) { edit in
                try await saveLift(lift, edit: edit)
            }
        }
        .sheet(item: $editedWorkout, onDismiss: { refreshVersion += 1 }) { workout in
            JarvisWorkoutEditorSheet(workout: workout) { edit in
                try await saveWorkout(workout, edit: edit)
            }
        }
        .sheet(isPresented: $newLiftPresented, onDismiss: { refreshVersion += 1 }) {
            if let gymModel {
                JarvisTodayGymSheet(model: gymModel, language: language, kind: .lift)
            }
        }
        .sheet(isPresented: $newWorkoutPresented, onDismiss: { refreshVersion += 1 }) {
            if let gymModel {
                JarvisTodayGymSheet(model: gymModel, language: language, kind: .workout)
            }
        }
        .sheet(isPresented: $mealSheetPresented) {
            if let client {
                JarvisManualMealSheet(client: client, pending: $pendingMeal) { meal in
                    mealReceipt = meal.energyKcal
                    await JarvisAppCache.invalidateAll(.health)
                    await loadDashboard(force: true)
                    await loadTodayMeals()
                }.jarvisSheetChrome(detents: [.medium, .large])
            }
        }
        .task(id: refreshVersion) {
            mealReceipt = nil
            await loadTodayMeals()
        }
        .task {
            guard observeRefreshEvents, let client else { return }
            do {
                for try await _ in client.refreshEvents() {
                    guard !Task.isCancelled, !isLoading, !isRefreshingFromPull else { continue }
                    refreshVersion += 1
                }
            } catch is CancellationError {
            } catch {
            }
        }
        .toolbar(.hidden, for: .navigationBar)
    }

    @MainActor
    private func refreshFromPull() async {
        guard !isRefreshingFromPull else { return }
        isRefreshingFromPull = true
        defer { isRefreshingFromPull = false }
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

    private var page: some View {
        JarvisHealthPage(snapshot: snapshot, actions: actions)
    }

    private var snapshot: JarvisHealthSnapshot {
        var value = JarvisHealthSnapshot(
            data: withDeviceWorkouts(currentDashboard),
            today: period.endDate,
            now: now,
            goals: goals,
            night: sleepTimeline,
            language: language
        )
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
        value.meals = todayMeals
        value.mealsLoading = mealsLoading
        value.mealsFailed = mealsFailed
        value.mealReceipt = mealReceipt
        value.syncState = healthSyncState
        value.scaleRefreshFailed = scaleRefreshFailed
        value.liftWriteFailed = liftWriteFailed
        value.deletingLiftID = deletingLiftID
        value.canLog = gymModel != nil
        value.canLogMeal = client != nil
        value.bodyAll = bodyAll
        value.bodyAllLoading = bodyAllLoading
        value.bodyAllFailed = bodyAllFailed
        value.client = client
        value.dashboardLoadID = dashboardLoadID
        value.isRefreshing = isRefreshingFromPull
        return value
    }

    private var actions: JarvisHealthActions {
        var value = JarvisHealthActions()
        value.refresh = { await refreshFromPull() }
        value.retry = {
            if client == nil { onRetryConfiguration() } else { refreshVersion += 1 }
        }
        value.logMeal = { if client != nil { mealSheetPresented = true } }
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
        value.loadAllBody = { await loadAllBody() }
        value.photo = onMealPhoto
        return value
    }

    @MainActor
    private func loadTodayMeals() async {
        guard let client else {
            mealsLoading = false
            return
        }
        mealsLoading = true
        defer { mealsLoading = false }
        do {
            let page = try await client.mealLog(period: JarvisHealthPeriod.make(.today, now: now), before: nil)
            try Task.checkCancellation()
            todayMeals = page.items
            mealsFailed = false
        } catch is CancellationError {
        } catch {
            mealsFailed = true
        }
    }

    @MainActor
    private func loadAllBody() async {
        guard let client, !bodyAllLoading else { return }
        bodyAllLoading = true
        defer { bodyAllLoading = false }
        do {
            let history = try await client.bodyHistory(matching: nil)
            try Task.checkCancellation()
            bodyAll = history
            bodyAllFailed = false
        } catch is CancellationError {
        } catch {
            bodyAllFailed = true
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

    /// The first day any session of the Training tab's longest period (52 calendar weeks) can have: 51 weeks before
    /// the current one starts, and that is at most 363 days back, which one `days=365` read covers.
    private var trainingWindowStart: Date {
        let calendar = JarvisHealthSyncWindow.calendar
        return calendar.date(byAdding: .day, value: -363, to: calendar.startOfDay(for: now)) ?? now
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
        let workouts = deviceWorkouts + older
        func instant(_ raw: String?) -> Date? {
            guard let raw else { return nil }
            formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
            if let value = formatter.date(from: raw) { return value }
            formatter.formatOptions = [.withInternetDateTime]
            return formatter.date(from: raw)
        }
        var identities = data.workouts.items.map { row -> JarvisHealthWorkoutIdentity? in
            guard let start = instant(row["start_at"]?.stringValue) else { return nil }
            return JarvisHealthWorkoutIdentity(id: row["id"]?.stringValue, start: start,
                kind: JarvisHealthLogic.workoutKind(row["workout_type"]?.stringValue))
        }
        for entry in workouts {
            let raw = entry.workoutType
            let identity = JarvisHealthWorkoutIdentity(id: entry.healthKitID ?? entry.manualWorkoutID, start: entry.performedAt,
                kind: JarvisHealthLogic.workoutKind(raw), source: entry.manualWorkoutID == nil ? .healthKit : .manual)
            if let index = identities.firstIndex(where: { $0?.matches(identity) == true }) {
                if let id = entry.healthKitID { data.workouts.items[index]["healthkit_id"] = .string(id) }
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
                Self.attachManualDetails(entry, to: &data.workouts.items[index])
                continue
            }
            formatter.formatOptions = [.withInternetDateTime]
            let stamp = formatter.string(from: entry.performedAt)
            var row: [String: JSONValue] = ["workout_type": .string(raw), "start_at": .string(stamp),
                "workout_date": .string(JarvisHealthPeriod.make(.today, now: entry.performedAt).endDate), "device_only": .bool(true)]
            if let id = entry.healthKitID ?? entry.manualWorkoutID { row["id"] = .string(id) }
            row["session"] = .string(entry.session.rawValue.capitalized)
            if let id = entry.healthKitID { row["healthkit_id"] = .string(id) }
            if entry.activeKilocalories > 0 {
                row["active_energy_value"] = .number(entry.activeKilocalories)
                row["active_energy_unit"] = .string("kcal")
            }
            if entry.durationMinutes > 0 { row["duration_seconds"] = .number(entry.durationMinutes * 60) }
            Self.attachManualDetails(entry, to: &row)
            data.workouts.items.append(row)
            identities.append(identity)
        }
        data.workouts.state = data.workouts.items.isEmpty ? (deviceWorkoutsFailed ? .failed : .empty) : .available
        if deviceWorkoutsFailed { data.workouts.isStale = true }
        return data
    }

    /// A saved workout carries its muscle groups and its own id, which edit and delete use instead of any display value.
    private static func attachManualDetails(_ entry: JarvisGymLogEntry, to row: inout [String: JSONValue]) {
        guard let manualID = entry.manualWorkoutID else { return }
        row["manual_workout_id"] = .string(manualID)
        row["muscle_groups"] = .array(entry.muscleGroups.map { .string($0.rawValue) })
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
                liftFailure = JarvisHealthFailure(error)
                liftFailedMore = more
            }
        }
    }

    /// Reads through the repositories. A cache-only pass paints the cached dashboard at once (no request), then the
    /// normal pass refreshes only what is stale. `force` (pull to refresh, a saved workout, a sync event) refreshes
    /// everything.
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

    private func ownsDashboardLoad(_ loadID: UUID, period selectedPeriod: JarvisHealthPeriod) -> Bool {
        !Task.isCancelled && dashboardLoadID == loadID && period == selectedPeriod
    }

    @MainActor
    private func buildDashboard(mode: JarvisHealthLoadMode, period selectedPeriod: JarvisHealthPeriod, loadID: UUID) async {
        guard let client else {
            dashboard?.failure = .unavailable
            finishUnavailableReads(.unavailable)
            dashboard?.loading = false
            return
        }

        async let training: Void = loadTrainingTargets(client: client, mode: mode, period: selectedPeriod, loadID: loadID)
        async let nutrition: Void = loadNutritionTargets(client: client, mode: mode, period: selectedPeriod, loadID: loadID)
        async let budget: Void = loadTodayBudget(client: client, mode: mode, period: selectedPeriod, loadID: loadID)
        await loadDashboardReads(client: client, mode: mode, period: selectedPeriod, loadID: loadID)
        _ = await (training, nutrition, budget)
        guard ownsDashboardLoad(loadID, period: selectedPeriod) else { return }
        dashboard?.loading = false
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
        guard let capabilities = capabilitiesRead.value ?? dashboard?.capabilities else {
            if mode.cacheOnly { return }
            dashboard?.failure = capabilitiesRead.failure ?? .failed
            finishUnavailableReads(capabilitiesRead.failure ?? .failed)
            return
        }
        dashboard?.capabilities = capabilities

        async let workouts: Void = publishWorkouts(client: client, mode: mode, period: selectedPeriod, loadID: loadID)
        async let steps: Void = publishRead(
            \.steps, source: .metrics, queryPeriod: historyPeriod, metric: "step_count", limit: 500,
            client: client, mode: mode, period: selectedPeriod, loadID: loadID
        )
        async let energy: Void = publishRead(
            \.activeEnergy, source: .metrics, queryPeriod: selectedPeriod, metric: "active_energy_burned", limit: 100,
            client: client, mode: mode, period: selectedPeriod, loadID: loadID
        )
        async let exercise: Void = publishRead(
            \.exerciseTime, source: .metrics, queryPeriod: selectedPeriod, metric: "apple_exercise_time", limit: 100,
            client: client, mode: mode, period: selectedPeriod, loadID: loadID
        )
        async let nutrition: Void = publishRead(
            \.nutritionDays, source: .nutritionDays, queryPeriod: historyPeriod, limit: 400,
            client: client, mode: mode, period: selectedPeriod, loadID: loadID
        )
        async let sleep: Void = publishRead(
            \.sleep, source: .sleep, queryPeriod: historyPeriod, limit: 500,
            client: client, mode: mode, period: selectedPeriod, loadID: loadID
        )
        async let catalog: Void = publishRead(
            \.metricCatalog, source: .metricCatalog, queryPeriod: historyPeriod, limit: 500,
            client: client, mode: mode, period: selectedPeriod, loadID: loadID
        )
        async let sync: Void = publishRead(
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
        dashboard?.trainingTargets = result.value ?? dashboard?.trainingTargets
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
        dashboard?.nutritionTargets = result.value ?? dashboard?.nutritionTargets
        dashboard?.nutritionTargetFailure = result.failure
    }

    @MainActor
    private func publishRead(
        _ keyPath: WritableKeyPath<JarvisHealthDashboardData, JarvisHealthRead>,
        source: JarvisHealthSource, queryPeriod: JarvisHealthPeriod?, metric: String? = nil, limit: Int?,
        client: JarvisHealthClient, mode: JarvisHealthLoadMode, period selectedPeriod: JarvisHealthPeriod, loadID: UUID
    ) async {
        guard ownsDashboardLoad(loadID, period: selectedPeriod) else { return }
        let result = await read(
            source, period: queryPeriod, metric: metric, limit: limit,
            capabilities: dashboard?.capabilities, previous: dashboard?[keyPath: keyPath], client: client, mode: mode
        )
        guard ownsDashboardLoad(loadID, period: selectedPeriod) else { return }
        dashboard?[keyPath: keyPath] = result
        if source == .metrics, metric == "active_energy_burned" || metric == "apple_exercise_time",
           var data = dashboard {
            data.activityNow = now
            data.dailyActivity = .server(rows: data.activeEnergy.items + data.exerciseTime.items, fetchedAt: now)
            data.dailyActivityStale = data.activeEnergy.isStale || data.exerciseTime.isStale
                || data.activeEnergy.failure != nil || data.exerciseTime.failure != nil
            dashboard = data
        }
        if source == .metricCatalog {
            await loadBodyMetrics(
                catalog: result, period: historyPeriod, capabilities: dashboard?.capabilities,
                client: client, mode: mode, selectedPeriod: selectedPeriod, loadID: loadID
            )
        }
    }

    /// How many recent days of workouts are read on their own, ahead of the rest of the year.
    private static let recentWorkoutDays = 35

    /// Workout history is served oldest first, one page per read, so a single year-long read could stop before the
    /// newest sessions. The recent weeks and the rest of the year are read separately, each with its own page, and
    /// joined. A part that cannot be read leaves the other in place, marked stale.
    @MainActor
    private func publishWorkouts(
        client: JarvisHealthClient, mode: JarvisHealthLoadMode, period selectedPeriod: JarvisHealthPeriod, loadID: UUID
    ) async {
        let history = historyPeriod
        guard let recentStart = JarvisHealthDays.adding(-(Self.recentWorkoutDays - 1), to: history.endDate),
              recentStart > history.startDate,
              let olderEnd = JarvisHealthDays.adding(-1, to: recentStart),
              let recent = JarvisHealthPeriod(startDate: recentStart, endDate: history.endDate),
              let older = JarvisHealthPeriod(startDate: history.startDate, endDate: olderEnd) else {
            await publishRead(
                \.workouts, source: .workouts, queryPeriod: history, limit: 500,
                client: client, mode: mode, period: selectedPeriod, loadID: loadID
            )
            return
        }
        guard ownsDashboardLoad(loadID, period: selectedPeriod) else { return }
        let previous = dashboard?.workouts
        let capabilities = dashboard?.capabilities
        async let newestRead = read(
            .workouts, period: recent, limit: 500, capabilities: capabilities, previous: nil, client: client, mode: mode
        )
        async let olderRead = read(
            .workouts, period: older, limit: 500, capabilities: capabilities, previous: nil, client: client, mode: mode
        )
        var result = JarvisHealthRead.joined(newest: await newestRead, older: await olderRead)
        guard ownsDashboardLoad(loadID, period: selectedPeriod) else { return }
        if result.items.isEmpty, let previous, !previous.items.isEmpty {
            if result.state == .loading { return }
            if let failure = result.failure {
                result = previous
                result.failure = failure
                result.isStale = true
            }
        }
        dashboard?.workouts = result
    }

    private func finishUnavailableReads(_ failure: JarvisHealthFailure) {
        let keyPaths: [WritableKeyPath<JarvisHealthDashboardData, JarvisHealthRead>] = [
            \.workouts, \.steps, \.activeEnergy, \.exerciseTime, \.nutritionDays, \.sleep, \.metricCatalog, \.sync,
        ]
        for keyPath in keyPaths where dashboard?[keyPath: keyPath].state == .loading {
            dashboard?[keyPath: keyPath] = JarvisHealthRead(error: failure, previous: nil)
        }
    }

    /// One cached read: the value (cached or fresh) and, when the refresh failed, the failure beside it. A
    /// cache-only pass never reports a failure.
    private func resolved<Value: Codable & Sendable & Equatable>(
        _ kind: JarvisRepositoryKind,
        scope: String,
        mode: JarvisHealthLoadMode,
        fetch: @escaping JarvisRepository<Value>.Fetch
    ) async -> (value: Value?, failure: JarvisHealthFailure?) {
        let repository = await JarvisAppCache.repository(kind, scope: scope, fetch: fetch)
        let result = await repository.resolve(cacheOnly: mode.cacheOnly, force: mode.force)
        if let error = result.error, !(error is CancellationError) {
            return (result.value, JarvisHealthFailure(error))
        }
        return (result.value, nil)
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
        do {
            let query = try JarvisHealthQuery(
                source: source,
                period: period,
                metric: metric,
                limit: limit
            )
            let scope = [
                "read", source.rawValue, period?.startDate ?? "-", period?.endDate ?? "-", metric ?? "-",
            ].joined(separator: ":")
            let repository: JarvisRepository<JarvisHealthStoredRead> = await JarvisAppCache.repository(
                .health, scope: scope
            ) { _ in try await client.fetchStoredRead(query) }
            let result = await repository.resolve(cacheOnly: mode.cacheOnly, force: mode.force)
            if Task.isCancelled { return previous ?? .loading }
            if let stored = result.value {
                var read = JarvisHealthRead(stored)
                if let error = result.error {
                    read.failure = JarvisHealthFailure(error)
                    read.isStale = true
                }
                return read
            }
            if mode.cacheOnly { return previous ?? .loading }
            return JarvisHealthRead(error: result.error ?? JarvisClientError.networkFailure, previous: previous)
        } catch is CancellationError {
            return previous ?? .loading
        } catch {
            return JarvisHealthRead(error: error, previous: previous)
        }
    }

    @MainActor
    private func loadBodyMetrics(
        catalog: JarvisHealthRead,
        period: JarvisHealthPeriod,
        capabilities: JarvisHealthCapabilities?,
        client: JarvisHealthClient,
        mode: JarvisHealthLoadMode,
        selectedPeriod: JarvisHealthPeriod,
        loadID: UUID
    ) async {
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
        guard ownsDashboardLoad(loadID, period: selectedPeriod) else { return }
        if catalog.state == .loading || (catalog.failure != nil && catalog.items.isEmpty) { return }
        dashboard?.bodyMetrics = metrics
        await withTaskGroup(of: Void.self) { group in
            for metric in metrics {
                let name = metric.metricName
                group.addTask { @MainActor [self] in
                    let result = await read(
                        .metrics, period: period, metric: name, limit: 500,
                        capabilities: capabilities,
                        previous: dashboard?.bodyMetrics.first { $0.metricName == name }?.read,
                        client: client, mode: mode
                    )
                    guard ownsDashboardLoad(loadID, period: selectedPeriod),
                          let index = dashboard?.bodyMetrics.firstIndex(where: { $0.metricName == name }) else { return }
                    dashboard?.bodyMetrics[index] = JarvisHealthMetricSeries(metricName: name, title: metric.title, read: result)
                }
            }
        }
    }

    /// Every tab's period menu reaches back a year (365 days, today included; `/health/query` allows 366), so the
    /// workouts, steps, sleep, nutrition and body reads cover that whatever the dashboard period.
    private var historyPeriod: JarvisHealthPeriod {
        let end = period.endDate
        guard let start = JarvisHealthDays.adding(-364, to: end),
              let window = JarvisHealthPeriod(startDate: start, endDate: end) else { return period }
        return window
    }



}
