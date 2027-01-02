import Foundation
import HealthKit
import JarvisCore
import WidgetKit

/// Writes the small versioned snapshot the Gym, Factory, Notes and Home home screen widgets read, and runs the widgets' immediate
/// Factory actions. HealthKit data stays on the device; the snapshot holds display numbers only, never a token.
@MainActor
final class JarvisWidgetSnapshotPublisher {
    static let shared = JarvisWidgetSnapshotPublisher()

    private let store = JarvisWidgetSnapshotStore.appGroup()
    private var factoryClient: JarvisFactoryClient?
    private var approvalsClient: JarvisApprovalsClient?
    private var healthClient: JarvisHealthClient?
    private var notesClient: JarvisNotesClient?
    private var calendarSource: JarvisBackendCalendarSource?
    private var generation = UUID()
    private var refreshingGeneration: UUID?
    private var timelineReads: NSObjectProtocol?
    private var factoryWithdrawals: NSObjectProtocol?
    private var factoryRefusedAt = Date.distantPast

    /// The one Home briefing the Home card, the Lock Screen widget and the widget tap share. It writes the widget copy
    /// itself whenever it changes, so a dismissal, a replacement, an expiry or a sign-out reaches the Lock Screen at once.
    /// Its text for the next cold start stays in the app's cache folder: protected, not backed up, and wiped with it.
    let briefing = JarvisHomeBriefingStore(
        defaults: .standard,
        copies: JarvisFileCacheStorage(
            root: JarvisFileCacheStorage.defaultRoot().appendingPathComponent("home-briefing", isDirectory: true)
        )
    )

    private init() {
        briefing.onChange = { [weak self] in self?.publishBriefing() }
        briefing.onSeenNotRecorded = { JarvisWatchBridge.shared.homeSeenNotRecorded($0) }
        timelineReads = NotificationCenter.default.addObserver(
            forName: .jarvisReleaseTimelineRead, object: nil, queue: .main
        ) { [weak self] note in
            guard let timeline = note.object as? FactoryReleaseTimeline else { return }
            let askedAt = note.userInfo?["askedAt"] as? Date
            MainActor.assumeIsolated { self?.publishReleases(timeline, askedAt: askedAt) }
        }
        factoryWithdrawals = NotificationCenter.default.addObserver(
            forName: .jarvisFactoryAccessWithdrawn, object: nil, queue: .main
        ) { [weak self] note in
            guard let refusedAt = note.userInfo?["refusedAt"] as? Date else { return }
            MainActor.assumeIsolated { self?.withdrawFactory(refusedAt: refusedAt) }
        }
    }

    func invalidate() {
        generation = UUID()
        factoryClient = nil
        approvalsClient = nil
        healthClient = nil
        notesClient = nil
        calendarSource = nil
        briefing.disconnect()
        JarvisBadges.shared.disconnect()
        JarvisFactoryWidgetActions.handler = nil
        _ = JarvisFactoryWidgetActions.queue?.drain()
        JarvisFactoryWidgetActions.queue = nil
        store?.clear()
        WidgetCenter.shared.reloadAllTimelines()
    }

    func configure(client: JarvisClient) {
        guard !JarvisComposition.accountAccessSuspended else { return }
        guard factoryClient == nil else {
            // Unlocked again: the icon catches up with what changed while the app was locked.
            Task { await JarvisBadges.shared.reconcile() }
            return
        }
        factoryClient = JarvisFactoryClient(client: client)
        approvalsClient = JarvisApprovalsClient(client: client)
        healthClient = JarvisHealthClient(client: client)
        notesClient = JarvisNotesClient(client: client)
        calendarSource = JarvisBackendCalendarSource(client: client)
        JarvisBadges.shared.configure(client: client)
        briefing.connect(JarvisHomeBriefingClient(client: client))
        // At once, not behind the widget reads below: Home shows the briefing first.
        briefing.prefetch()
        JarvisFactoryWidgetActions.queue = store.map { JarvisFactoryWidgetActionQueue(directory: $0.directory) }
        JarvisFactoryWidgetActions.handler = { [weak self] action, id in
            guard let self else { throw JarvisFactoryWidgetActions.Failure.unavailable }
            let current = self.generation
            try await self.run(action, id: id)
            guard self.generation == current else { return }
            await JarvisAppCache.invalidateAll(.factory)
            await self.refresh()
        }
        Task { await refresh() }
    }

    /// Runs taps the widget could not run itself, then rewrites every section and reloads the timelines.
    func refresh() async {
        // Ahead of the guards below: a refresh already running, or no widget store, must not skip the badge. Reads the
        // two share are joined.
        Task { await JarvisBadges.shared.reconcile() }
        let current = generation
        guard let store, factoryClient != nil, !JarvisComposition.accountAccessSuspended,
              refreshingGeneration != current else { return }
        refreshingGeneration = current
        defer { if refreshingGeneration == current { refreshingGeneration = nil } }
        if let queue = JarvisFactoryWidgetActions.queue {
            // A batch of taps needs only one replacement read for the page and the widget.
            var changed = false
            for pending in queue.drain() {
                guard generation == current else { return }
                if (try? await run(pending.action, id: pending.id)) != nil { changed = true }
            }
            guard generation == current else { return }
            if changed { await JarvisAppCache.invalidateAll(.factory) }
        }
        var snapshot: JarvisWidgetSnapshot
        if case .snapshot(let previous) = store.load() { snapshot = previous } else { snapshot = JarvisWidgetSnapshot() }
        snapshot.version = JarvisWidgetSnapshot.currentVersion
        let now = Date()
        async let composition = loadComposition(now: now)
        async let gym = loadGym(now: now)
        async let factory = loadFactory()
        async let delivery = loadDelivery(now: now)
        async let releases = loadReleases(factoryClient)
        async let notes = loadNotes(now: now)
        async let agenda = loadAgenda(now: now)
        // Beside the widget reads, never behind them: the briefing is what Home and the Lock Screen show first.
        async let briefingRead: Void = briefing.ensure()
        let (gymResult, factoryResult, notesResult) = await (gym, factory, notes)
        await briefingRead
        apply(await composition, to: &snapshot.composition)
        apply(await agenda, to: &snapshot.agenda)
        applyDelivery(await delivery, to: &snapshot.delivery)
        apply(gymResult, to: &snapshot.gym)
        switch factoryResult {
        case .success(let read):
            snapshot.updateFactory(
                now: now, calendar: .current, language: .default, tasks: read.tasks, confirmations: read.confirmations
            )
        case .failure(let error):
            apply(.failure(error), to: &snapshot.factory)
            apply(.failure(error), to: &snapshot.home)
        }
        apply(notesResult, to: &snapshot.notes)
        let releaseReads = await releases
        guard generation == current else { return }
        // A read for the page may have stored newer release figures while this ran.
        if case .snapshot(let latest) = store.load() { snapshot.releases = latest.releases }
        for read in releaseReads {
            snapshot.releases = JarvisReleaseWidgetData.section(after: read, over: snapshot.releases)
        }
        // A refusal met while this ran: nothing read before it puts a Factory figure back.
        if factoryRefusedAt >= now { snapshot.withdrawFactory(refusedAt: factoryRefusedAt) }
        snapshot.homeBriefing = briefing.widgetSection()
        try? store.save(snapshot)
        WidgetCenter.shared.reloadAllTimelines()
        await JarvisWatchBridge.shared.publishSnapshotIfReachable()
    }

    /// The release widgets follow without the app on screen; iOS decides when this runs.
    func refreshReleasesInBackground(client: JarvisClient) async {
        // Without a sign-in that can be read (the phone is locked) the kept figures stay as they are.
        guard let store, !JarvisComposition.accountAccessSuspended, let session = try? KeychainTokenStore(),
              (try? await session.read()) != nil else { return }
        let current = generation
        let reads = await loadReleases(JarvisFactoryClient(client: client), project: shownReleaseProject) {
            // The client deletes the stored sign-in only when the server rejects it.
            do { return try await session.read() == nil } catch { return false }
        }
        guard generation == current else { return }
        saveReleases(reads)
    }

    /// A timeline the Releases page just read reaches the widgets as it is, without another request.
    private func publishReleases(_ timeline: FactoryReleaseTimeline, askedAt: Date?) {
        guard factoryClient != nil, !JarvisComposition.accountAccessSuspended,
              shownReleaseProject == timeline.project.id else { return }
        saveReleases([.reading(JarvisReleaseWidgetData(timeline: timeline, askedAt: askedAt))])
    }

    /// The project list is refused or gone, so no widget or icon keeps showing figures read from it.
    private func withdrawFactory(refusedAt: Date) {
        guard factoryClient != nil, !JarvisComposition.accountAccessSuspended else { return }
        factoryRefusedAt = refusedAt
        JarvisBadges.shared.figures.withdraw(\.factory, for: JarvisBadges.shared.figures.account)
        guard let store else { return }
        var snapshot: JarvisWidgetSnapshot
        if case .snapshot(let previous) = store.load() { snapshot = previous } else { snapshot = JarvisWidgetSnapshot() }
        let before = snapshot
        snapshot.withdrawFactory(refusedAt: refusedAt)
        guard snapshot != before else { return }
        snapshot.version = JarvisWidgetSnapshot.currentVersion
        try? store.save(snapshot)
        WidgetCenter.shared.reloadAllTimelines()
    }

    private var shownReleaseProject: String? {
        guard let store, case .snapshot(let snapshot) = store.load() else { return nil }
        return snapshot.releases.value?.projectID
    }

    private func saveReleases(_ reads: [JarvisReleaseWidgetData.Read]) {
        guard let store, !reads.isEmpty else { return }
        var snapshot: JarvisWidgetSnapshot
        if case .snapshot(let previous) = store.load() { snapshot = previous } else { snapshot = JarvisWidgetSnapshot() }
        let before = snapshot.releases
        for read in reads {
            snapshot.releases = JarvisReleaseWidgetData.section(after: read, over: snapshot.releases)
        }
        guard snapshot.releases != before else { return }
        snapshot.version = JarvisWidgetSnapshot.currentVersion
        try? store.save(snapshot)
        // A newer removal time alone changes nothing drawn.
        if snapshot.releases.status != before.status || snapshot.releases.value != before.value {
            WidgetCenter.shared.reloadAllTimelines()
        }
    }

    /// The release widgets show the first listed project, read through the same cached copy as the Releases page.
    /// `project` skips the list when the widgets already name one; `isRevoked` says the server rejected the sign-in.
    private func loadReleases(
        _ client: JarvisFactoryClient?, project: String? = nil, isRevoked: () async -> Bool = { false }
    ) async -> [JarvisReleaseWidgetData.Read] {
        guard let client else { return [] }
        let began = Date()
        func failure(_ error: any Error, _ projectID: String?, _ repo: String?) async -> [JarvisReleaseWidgetData.Read] {
            let read = await JarvisReleaseWidgetData.Read.failure(
                error, projectID: projectID, repo: repo, askedAt: began, isOffline: Self.isOffline(error),
                isRevoked: isRevoked())
            return read.map { [$0] } ?? []
        }
        var projectID = project
        var repo: String?
        if projectID == nil {
            let list = await FactoryDeliveryLoader.projects(client: client)
            guard !list.superseded else { return [] }
            if list.value == nil, let error = list.error { return await failure(error, shownReleaseProject, nil) }
            guard let projects = list.value else { return [] }
            projectID = projects.first?.id
            repo = projects.first?.repo
        }
        guard let projectID else { return [.unavailable(askedAt: began)] }
        let repository: JarvisRepository<FactoryReleaseTimeline> = await JarvisAppCache.repository(
            .factory, scope: JarvisFactoryClient.releaseTimelineCacheScope(projectID),
            refreshTimeout: JarvisFactoryClient.readTimeout
        ) { _ in .modified(try await client.releaseTimeline(projectId: projectID), validator: nil) }
        var read = await repository.resolve()
        // A kept copy of a repository the list no longer names is read again, and never shown.
        if let repo, let kept = read.value, kept.project.repo != repo { read = await repository.resolve(force: true) }
        guard !read.superseded else { return [] }
        var reads: [JarvisReleaseWidgetData.Read] = []
        if let timeline = read.value, repo == nil || timeline.project.repo == repo {
            // The value's own request time: a concurrent read may already have replaced the kept copy.
            reads.append(.reading(JarvisReleaseWidgetData(timeline: timeline, askedAt: read.askedAt ?? began)))
        }
        if let error = read.error { reads += await failure(error, projectID, repo) }
        return reads
    }

    /// Writes the Home briefing section on its own after the store changed, then reloads the widgets. The Watch glance
    /// gets the same copy, also when the store was disconnected, so a sign-out or account change clears it there too.
    private func publishBriefing() {
        JarvisBadges.shared.messagesChanged(briefing.unseenCount)
        JarvisWatchBridge.shared.homeBriefingChanged(briefing.watchBriefing(sentAt: Date()))
        guard let store, briefing.isConnected, !JarvisComposition.accountAccessSuspended else { return }
        var snapshot: JarvisWidgetSnapshot
        if case .snapshot(let previous) = store.load() { snapshot = previous } else { snapshot = JarvisWidgetSnapshot() }
        snapshot.version = JarvisWidgetSnapshot.currentVersion
        snapshot.homeBriefing = briefing.widgetSection()
        try? store.save(snapshot)
        WidgetCenter.shared.reloadAllTimelines()
    }

    private func run(_ action: JarvisFactoryWidgetData.Action, id: String) async throws {
        guard let factoryClient, let approvalsClient else { throw JarvisFactoryWidgetActions.Failure.unavailable }
        switch action {
        case .approve: try await approvalsClient.resolveConfirmation(id: id, decision: .approve)
        case .pause: _ = try await factoryClient.controlTask(.init(taskId: id, action: .pause))
        case .resume: _ = try await factoryClient.controlTask(.init(taskId: id, action: .resume))
        case .retry: _ = try await factoryClient.retryTask(id: id)
        }
    }

    /// A failed load keeps the last good value and records why, so the widget shows it stale.
    private func apply<Value>(
        _ result: Result<Value, Error>,
        to section: inout JarvisWidgetSnapshot.Section<Value>
    ) {
        switch result {
        case .success(let value):
            section = .init(status: .ok, value: value)
        case .failure(let error):
            section.status = Self.isOffline(error) ? .offline : .error
        }
    }

    private static func isOffline(_ error: Error) -> Bool {
        if let error = error as? JarvisTodayDataError, error == .offline { return true }
        if let error = error as? JarvisClientError, error == .networkFailure || error == .timedOut { return true }
        if let error = error as? URLError {
            return [.notConnectedToInternet, .networkConnectionLost, .dataNotAllowed].contains(error.code)
        }
        return false
    }

    private func loadGym(now: Date) async -> Result<JarvisGymWidgetData, Error> {
        do {
            let calendar = Calendar.current
            let weekStart = calendar.dateInterval(of: .weekOfYear, for: now)?.start ?? calendar.startOfDay(for: now)
            let since = calendar.date(byAdding: .weekOfYear, value: -(JarvisWidgetSnapshot.days - 1), to: weekStart) ?? weekStart
            let steps = try await JarvisHealthKitStepsSource().steps(now: now, days: JarvisWidgetSnapshot.days)
            let workouts = try await Self.workouts(since: since)
            let targets = await trainingTargets()?.targets
            return .success(JarvisWidgetBuilder.gym(
                now: now, calendar: calendar,
                dailySteps: steps.daily, workouts: workouts,
                stepGoal: Int(targets?.dailySteps ?? 0),
                liftTarget: Int(targets?.gymSessionsPerWeek ?? 0),
                runTarget: Int(targets?.runSessionsPerWeek ?? 0)
            ))
        } catch {
            return .failure(error)
        }
    }

    /// The training targets from Settings, shared with Health; the last read is kept while offline. Zero means unset.
    private func trainingTargets() async -> JarvisHealthTargets? {
        guard let healthClient else { return nil }
        let repository: JarvisRepository<JarvisHealthTargets> = await JarvisAppCache.repository(
            .health, scope: "training-targets"
        ) { try await healthClient.fetchTrainingTargets(validator: $0) }
        return await repository.resolve().value
    }

    /// Use the same metric catalogue and scale history as Health, including imported weight aliases.
    private func loadComposition(now: Date) async -> Result<JarvisWidgetComposition, Error> {
        guard let healthClient else { return .failure(JarvisTodayDataError.unavailable) }
        let period = JarvisHealthPeriod.make(.thirtyDays, now: now)

        func rows(_ source: JarvisHealthSource, metric: String? = nil) async throws -> [[String: JSONValue]] {
            let query = try JarvisHealthQuery(source: source, period: period, metric: metric, limit: 500)
            let scope = ["read", source.rawValue, period.startDate, period.endDate, metric ?? "-"].joined(separator: ":")
            let repository: JarvisRepository<JarvisHealthStoredRead> = await JarvisAppCache.repository(.health, scope: scope) { _ in
                let result = try await healthClient.queryAll(query)
                guard result.status == "available" || result.status == "empty" else { throw JarvisTodayDataError.unavailable }
                return .modified(JarvisHealthStoredRead(result), validator: nil)
            }
            let result = await repository.resolve()
            if let error = result.error { throw error }
            guard let stored = result.value, !stored.hasMore else { throw JarvisTodayDataError.unavailable }
            return stored.items
        }

        do {
            let catalog = try await rows(.metricCatalog)
            func points(_ kind: JarvisHealthLogic.BodyMetric) async throws -> [JarvisWidgetComposition.Point] {
                guard let name = JarvisHealthLogic.latestBodyMetric(in: catalog, matching: kind) else { return [] }
                let items = try await rows(.metrics, metric: name)
                return JarvisWidgetBuilder.bodyPoints(items, period: period, metric: kind)
            }
            let weight = try await points(.weight)
            let lean = try await points(.leanMass)
            let fat = try await points(.fatPercent)
            return .success(.init(generatedAt: now, weight: weight, leanMass: lean, bodyFat: fat))
        } catch {
            return .failure(error)
        }
    }

    private func loadFactory() async -> Result<(tasks: [FactoryTaskRecord], confirmations: [PendingConfirmation]), Error> {
        guard let factoryClient, let approvalsClient else { return .failure(JarvisTodayDataError.unavailable) }
        let current = generation
        do {
            var read = await FactoryDeliveryLoader.projects(client: factoryClient)
            if read.superseded, !Task.isCancelled { read = await FactoryDeliveryLoader.projects(client: factoryClient) }
            if let error = read.error {
                // The widgets' own read of the list met the refusal before the Factory page did.
                if generation == current, JarvisReadFailure.confirmsLoss(error) {
                    withdrawFactory(refusedAt: Date())
                }
                throw error
            }
            guard let list = read.value, !read.superseded else { throw JarvisTodayDataError.unavailable }
            async let approvals = approvalsClient.pendingConfirmations()
            var tasks: [FactoryTaskRecord] = []
            for project in list.prefix(3) {
                try Task.checkCancellation()
                tasks += try await factoryClient.tasks(projectId: project.id, limit: 100).tasks
            }
            let confirmations = try await approvals.confirmations
            return .success((tasks, confirmations))
        } catch {
            return .failure(error)
        }
    }

    /// The delivery summary the Delivery widgets show, loaded the same way as the Home card (`FactoryDeliveryLoader`).
    private func loadDelivery(now: Date) async -> Result<JarvisDeliveryLoad, Error> {
        guard let factoryClient else { return .failure(JarvisTodayDataError.unavailable) }
        do {
            return .success(try await FactoryDeliveryLoader.load(client: factoryClient, now: now))
        } catch {
            return .failure(error)
        }
    }

    /// Like `apply`, but a summary built partly from older copies is shown as stale.
    private func applyDelivery(
        _ result: Result<JarvisDeliveryLoad, Error>,
        to section: inout JarvisWidgetSnapshot.Section<JarvisDeliveryWidgetData>
    ) {
        if case .success(let load) = result, let failure = load.failure {
            section = .init(status: Self.isOffline(failure) ? .offline : .error, value: load.data)
        } else {
            apply(result.map(\.data), to: &section)
        }
    }

    /// Today's and tomorrow's calendar entries for Up next and the Today widget.
    private func loadAgenda(now: Date) async -> Result<JarvisAgendaWidgetData, Error> {
        guard let calendarSource else { return .failure(JarvisTodayDataError.unavailable) }
        let calendar = Calendar.current
        let start = calendar.startOfDay(for: now)
        let end = calendar.date(byAdding: .day, value: 2, to: start) ?? start.addingTimeInterval(2 * 86_400)
        do {
            async let metadata = try? calendarSource.calendars()
            let entries = try await calendarSource.entries(from: start, to: end)
            let calendars = await metadata?.calendars ?? []
            return .success(JarvisWidgetBuilder.agenda(now: now, calendar: calendar, entries: entries, calendars: calendars))
        } catch {
            return .failure(error)
        }
    }

    /// Dated open tasks from the Home/Tasks cache. Task widgets do not need a Notes request.
    private func loadNotes(now: Date) async -> Result<JarvisNotesWidgetData, Error> {
        guard let notesClient else { return .failure(JarvisTodayDataError.unavailable) }
        let repository: JarvisRepository<VaultTaskList> = await JarvisAppCache.repository(.tasks, scope: "open") {
            try await notesClient.fetchOpenTasks(validator: $0)
        }
        var tasks = await repository.resolve()
        if tasks.superseded, !Task.isCancelled { tasks = await repository.resolve() }
        guard let list = tasks.value, !tasks.superseded else { return .failure(tasks.error ?? JarvisClientError.networkFailure) }
        return .success(JarvisWidgetBuilder.notes(now: now, calendar: .current, tasks: list, notes: []))
    }

    /// Weekly lift and run goals and the rolling workout footer count only gym (strength) and running workouts.
    private static func workouts(since: Date) async throws -> [JarvisWidgetWorkout] {
        let store = HKHealthStore()
        return try await withCheckedThrowingContinuation { continuation in
            let query = HKSampleQuery(
                sampleType: HKObjectType.workoutType(),
                predicate: HKQuery.predicateForSamples(withStart: since, end: nil),
                limit: HKObjectQueryNoLimit,
                sortDescriptors: nil
            ) { _, samples, error in
                if error != nil {
                    continuation.resume(throwing: JarvisTodayDataError.failed)
                    return
                }
                let workouts = (samples as? [HKWorkout] ?? []).map { workout -> JarvisWidgetWorkout in
                    let kind: JarvisWidgetWorkout.Kind
                    switch workout.workoutActivityType {
                    case .running: kind = .run
                    case .traditionalStrengthTraining: kind = .lift
                    default: kind = .other
                    }
                    let kilometers = HKQuantityType.quantityType(forIdentifier: .distanceWalkingRunning)
                        .flatMap { workout.statistics(for: $0)?.sumQuantity() }
                        .map { $0.doubleValue(for: .meterUnit(with: .kilo)) } ?? 0
                    let calories = HKQuantityType.quantityType(forIdentifier: .activeEnergyBurned)
                        .flatMap { workout.statistics(for: $0)?.sumQuantity() }
                        .map { $0.doubleValue(for: .kilocalorie()) }
                    return JarvisWidgetWorkout(date: workout.startDate, kind: kind, kilometers: kilometers, calories: calories)
                }
                continuation.resume(returning: workouts)
            }
            store.execute(query)
        }
    }
}
