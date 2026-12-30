import Combine
import JarvisCore
import SwiftUI

/// One outbox for the app, so a lapsed session pauses it and sign-out clears it wherever the Factory is.
@MainActor
enum JarvisFactoryVerdicts {
    static let shared = FactoryVerdictStore(storage: storage)

    private static var storage: any FactoryVerdictStorage {
        #if DEBUG
        if ProcessInfo.processInfo.arguments.contains("--ui-test-navigation") { return FactoryMemoryVerdictStorage() }
        #endif
        return FactoryFileVerdictStorage()
    }
}

/// The Factory's reads and where Dan is in it, kept for the session so a return shows what he left while it is read
/// again. One read per project runs at a time; a new reason during it is met by one more read.
@MainActor
final class JarvisFactoryStore: ObservableObject {
    @Published var context = FactoryViewContext() {
        // Where Dan is; a slow lookup only moves him if he stayed there.
        didSet {
            guard context != oldValue else { return }
            placeRevision += 1
            unresolvedTaskID = nil
        }
    }
    @Published private(set) var projects: [FactoryProject] = []
    @Published private(set) var isLoadingProjects = true
    @Published private(set) var projectsFailed = false
    @Published private(set) var feeds: [String: FactoryProjectFeed] = [:]
    /// The latest read could not reach the server.
    @Published private(set) var isOffline = false
    /// A task link whose project could not be found.
    @Published private(set) var unresolvedTaskID: String?

    let verdicts: FactoryVerdictStore
    private var client: JarvisFactoryClient?
    private var loops: [String: Task<Void, Never>] = [:]
    private var generation = UUID()
    private var projectsRequest = UUID()
    private var placeRevision = 0
    private var accessChanges: AnyCancellable?

    init(verdicts: FactoryVerdictStore = JarvisFactoryVerdicts.shared) {
        self.verdicts = verdicts
        accessChanges = NotificationCenter.default.publisher(for: .jarvisAccountAccessChanged)
            .sink { [weak self] _ in MainActor.assumeIsolated { self?.clear() } }
        // A confirmed or refused verdict changes what the server says about that project.
        verdicts.onAnswer = { [weak self] projectID in
            Task {
                await JarvisAppCache.invalidate(.factory, scope: JarvisFactoryClient.overviewCacheScope(projectID))
                self?.require(projectID)
            }
        }
    }

    func clear() {
        generation = UUID()
        verdicts.disconnect()
        loops.values.forEach { $0.cancel() }
        loops = [:]
        feeds = [:]
        projects = []
        context = FactoryViewContext()
        isLoadingProjects = true
        projectsFailed = false
        isOffline = false
        unresolvedTaskID = nil
    }

    /// The Factory opened or came to the front: the list and every project must be read again.
    func open(client: JarvisFactoryClient?) async {
        guard !JarvisComposition.accountAccessSuspended else {
            clear()
            return
        }
        self.client = client
        guard let client else {
            isLoadingProjects = false
            projectsFailed = true
            return
        }
        verdicts.connect(client)
        let since = Date()
        refresh(since: since)
        await loadProjects(since: since)
    }

    /// Reads every listed project again, the open one with its board.
    func refresh(since: Date = Date()) {
        for project in projects { require(project.id, since: since) }
        if let open = context.projectID { require(open, since: since) }
    }

    func require(_ projectID: String, since: Date = Date()) {
        guard let client else { return }
        var feed = feeds[projectID] ?? FactoryProjectFeed()
        feed.require(since: since, board: projectID == context.projectID)
        feeds[projectID] = feed
        guard loops[projectID] == nil else { return }
        let generation = generation
        loops[projectID] = Task { await self.drive(projectID, client: client, generation: generation) }
    }

    func waitForReads() async {
        for task in Array(loops.values) { await task.value }
    }

    func openProject(_ projectID: String) {
        context.open(projectID)
        require(projectID)
    }

    func apply(_ focus: FactoryWorkFocus) {
        context.apply(focus, listed: projects.map(\.id))
        if let projectID = context.projectID { require(projectID) }
    }

    /// A task link opens the project that holds the task. A slow lookup never moves Dan after he went elsewhere or the
    /// account changed, and an unknown project is said, never guessed. True when the task was opened.
    func showTask(_ taskID: String, client: JarvisFactoryClient?) async -> Bool {
        unresolvedTaskID = nil
        let generation = generation
        let place = placeRevision
        var projectID = feeds.first { entry in
            entry.value.board?.columns.contains { column in column.cards.contains { $0.task?.id == taskID } } == true
        }?.key
        if projectID == nil, let client {
            projectID = try? await client.task(id: taskID, eventLimit: 1).task.projectId
        }
        guard !Task.isCancelled, generation == self.generation, place == placeRevision else { return false }
        guard let projectID else {
            unresolvedTaskID = taskID
            return false
        }
        context.showTask(taskID, projectID: projectID)
        require(projectID)
        return true
    }

    func update(_ project: FactoryProject) {
        projects = projects.map { $0.id == project.id ? project : $0 }
    }

    private func loadProjects(since: Date) async {
        guard let client else { return }
        let request = UUID()
        projectsRequest = request
        let generation = generation
        isLoadingProjects = true
        projectsFailed = false
        let repository: JarvisRepository<[FactoryProject]> = await JarvisAppCache.repository(
            .factory, scope: "projects"
        ) { try await client.fetchProjects(validator: $0) }
        for await update in repository.updates(newerThan: { _ in since }) {
            guard !Task.isCancelled, generation == self.generation, request == projectsRequest else { return }
            switch update {
            case .cached(let value, _), .fresh(let value): listed(value, since: since)
            case .failed: projectsFailed = true
            case .refreshing: break
            }
        }
        guard generation == self.generation, request == projectsRequest else { return }
        isLoadingProjects = false
    }

    private func listed(_ value: [FactoryProject], since: Date) {
        projects = value
        context.reconcile(listed: value.map(\.id))
        refresh(since: since)
    }

    private func drive(_ projectID: String, client: JarvisFactoryClient, generation: UUID) async {
        while generation == self.generation, let since = feeds[projectID]?.beginRead() {
            let succeeded = await read(projectID, client: client, since: since, generation: generation)
            guard generation == self.generation else { return }
            feeds[projectID]?.finishRead(succeeded: succeeded)
        }
        if generation == self.generation { loops[projectID] = nil }
    }

    private func read(_ projectID: String, client: JarvisFactoryClient, since: Date, generation: UUID) async -> Bool {
        let wantsBoard = feeds[projectID]?.wantsBoard == true
        async let report = readOverview(projectID, client: client, since: since, generation: generation)
        async let board = readBoard(
            wanted: wantsBoard, projectID, client: client, since: since, generation: generation)
        let reportRead = await report
        let boardRead = await board
        var succeeded = reportRead && boardRead
        // An older server does not say which of Needs Dan waits for a test; the board's labels do.
        if !wantsBoard, feeds[projectID]?.overview?.namesTests == false {
            let labelsRead = await readBoard(
                wanted: true, projectID, client: client, since: since, generation: generation)
            succeeded = succeeded && labelsRead
        }
        return succeeded
    }

    private func readOverview(
        _ projectID: String, client: JarvisFactoryClient, since: Date, generation: UUID
    ) async -> Bool {
        let repository: JarvisRepository<FactoryOverview> = await JarvisAppCache.repository(
            .factory, scope: JarvisFactoryClient.overviewCacheScope(projectID)
        ) { try await client.fetchOverview(projectId: projectID, validator: $0) }
        var succeeded = false
        // A kept copy leaves Dan's feedback out, so it is asked for again.
        for await update in repository.updates(newerThan: { $0.withholdsFeedback ? .distantFuture : since }) {
            guard generation == self.generation else { return false }
            switch update {
            case .cached(let value, let isStale):
                feeds[projectID]?.accept(value)
                succeeded = !isStale
            case .fresh(let value):
                feeds[projectID]?.accept(value)
                verdicts.reconcile(value)
                succeeded = true
                isOffline = false
            case .failed(let error, _):
                succeeded = false
                isOffline = JarvisFactoryConnectionPolicy.isNetworkFailure(error)
            case .refreshing: break
            }
        }
        return succeeded
    }

    private func readBoard(
        wanted: Bool, _ projectID: String, client: JarvisFactoryClient, since: Date, generation: UUID
    ) async -> Bool {
        guard wanted else { return true }
        let repository: JarvisRepository<FactoryBoard> = await JarvisAppCache.repository(
            .factory, scope: projectID
        ) { try await client.fetchBoard(projectId: projectID, validator: $0) }
        var succeeded = false
        for await update in repository.updates(newerThan: { _ in since }) {
            guard generation == self.generation else { return false }
            switch update {
            case .cached(let value, let isStale):
                feeds[projectID]?.accept(value)
                succeeded = !isStale
            case .fresh(let value):
                feeds[projectID]?.accept(value)
                succeeded = true
                isOffline = false
            case .failed(let error, _):
                succeeded = false
                isOffline = JarvisFactoryConnectionPolicy.isNetworkFailure(error)
            case .refreshing: break
            }
        }
        return succeeded
    }
}
