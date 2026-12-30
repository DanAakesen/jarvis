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
/// again. One read per project runs at a time; a new reason during it is met by one more read. Server events are paced
/// and read quietly, so a busy project never keeps the page reloading.
@MainActor
final class JarvisFactoryStore: ObservableObject {
    @Published var context = FactoryViewContext() {
        // Where Dan is; a slow lookup only moves him if he stayed there.
        didSet {
            guard context != oldValue else { return }
            placeRevision += 1
            unresolvedTaskID = nil
            if context.projectID != oldValue.projectID || context.segment != oldValue.segment { placeChanged() }
        }
    }
    @Published private(set) var projects: [FactoryProject] = []
    @Published private(set) var isLoadingProjects = true
    @Published private(set) var projectsFailed = false
    @Published private(set) var feeds: [String: FactoryProjectFeed] = [:]
    /// The network is gone: a read or the event stream could not reach the server.
    @Published private(set) var isOffline = false
    /// A task link whose project could not be found.
    @Published private(set) var unresolvedTaskID: String?
    /// Bumped when a paced event asks an open releases page to read again.
    @Published private(set) var releaseChanges: [String: Int] = [:]

    let verdicts: FactoryVerdictStore
    private var client: JarvisFactoryClient?
    private var loops: [String: Task<Void, Never>] = [:]
    private var generation = UUID()
    private var projectsRequest = UUID()
    private var placeRevision = 0
    private var accessChanges: AnyCancellable?
    private var pacer = FactoryRefreshPacer()
    /// The newest server event of a project not yet read.
    private var eventAt: [String: Date] = [:]
    private var pacedReads: [String: Task<Void, Never>] = [:]
    /// A report read this recently is enough when Dan opens a project.
    private static let recent: TimeInterval = 30

    init(verdicts: FactoryVerdictStore = JarvisFactoryVerdicts.shared) {
        self.verdicts = verdicts
        accessChanges = NotificationCenter.default.publisher(for: .jarvisAccountAccessChanged)
            .sink { [weak self] _ in MainActor.assumeIsolated { self?.clear() } }
        // What the server says about that project changed; the answer itself never waits for this read.
        verdicts.onAnswer = { [weak self] projectID, since, reached in
            if reached { self?.isOffline = false }
            self?.require(projectID, since: since, quiet: true)
        }
    }

    func clear() {
        generation = UUID()
        verdicts.disconnect()
        loops.values.forEach { $0.cancel() }
        loops = [:]
        pacedReads.values.forEach { $0.cancel() }
        pacedReads = [:]
        eventAt = [:]
        pacer = FactoryRefreshPacer()
        releaseChanges = [:]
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

    /// Reads every listed project again, the open one with its board when that is on screen.
    func refresh(since: Date = Date()) {
        for project in projects { require(project.id, since: since) }
        if let open = context.projectID { require(open, since: since) }
    }

    /// Pull to refresh on one project: waits only for what that page shows.
    func refreshProject(_ projectID: String) async {
        verdicts.recover()
        let since = Date()
        require(projectID, since: since)
        await waitForRead(projectID, since: since)
    }

    /// Pull to refresh on the list of projects.
    func refreshAll(client: JarvisFactoryClient?) async {
        let since = Date()
        await open(client: client)
        for project in projects { await waitForRead(project.id, since: since) }
    }

    /// Ends with the read that covers the pull; reads that later changes cause are not waited for.
    private func waitForRead(_ projectID: String, since: Date) async {
        while loops[projectID] != nil, feeds[projectID]?.hasAnswered(since: since) != true {
            guard (try? await Task.sleep(for: .milliseconds(100))) != nil else { return }
        }
    }

    func require(_ projectID: String, since: Date = Date(), quiet: Bool = false) {
        guard let client else { return }
        var feed = feeds[projectID] ?? FactoryProjectFeed()
        feed.require(since: since, board: showsBoard(projectID), quiet: quiet)
        feeds[projectID] = feed
        startLoop(projectID, client: client)
    }

    /// The server said a project changed. Pages that show it read it, paced; others read it when shown.
    func changed(_ projectID: String) {
        guard projects.contains(where: { $0.id == projectID }) else { return }
        eventAt[projectID] = Date()
        schedulePacedRead(projectID)
    }

    /// The event stream lost the network.
    func streamLostNetwork() { isOffline = true }

    /// The stream is back. It proves the network only, never that figures are current. A reply lost on the way is asked
    /// about again after any reconnect, whether or not the phone had been marked offline.
    func streamConnected(reconnected: Bool) {
        if reconnected || isOffline { verdicts.reconnected() }
        guard isOffline else { return }
        isOffline = false
        for project in projects { changed(project.id) }
    }

    func openProject(_ projectID: String) {
        context.open(projectID)
        require(projectID, since: Date().addingTimeInterval(-Self.recent))
    }

    func apply(_ focus: FactoryWorkFocus) {
        context.apply(focus, listed: projects.map(\.id))
        if let projectID = context.projectID { require(projectID, since: Date().addingTimeInterval(-Self.recent)) }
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
        require(projectID, since: Date().addingTimeInterval(-Self.recent))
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
            case .cached(let value, _): listed(value, since: since)
            case .fresh(let value):
                listed(value, since: since)
                isOffline = false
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

    private func showsBoard(_ projectID: String) -> Bool {
        projectID == context.projectID && (context.segment == .board || context.segment == .tasks)
    }

    private func startLoop(_ projectID: String, client: JarvisFactoryClient) {
        guard loops[projectID] == nil else { return }
        let generation = generation
        loops[projectID] = Task { await self.drive(projectID, client: client, generation: generation) }
    }

    /// The board is read when it comes on screen, and events held for a page are read once it shows.
    private func placeChanged() {
        if let open = context.projectID, let client, feeds[open] != nil {
            if showsBoard(open) { feeds[open]?.showBoard() } else { feeds[open]?.hideBoard() }
            startLoop(open, client: client)
        }
        for projectID in Array(eventAt.keys) { schedulePacedRead(projectID) }
    }

    private func schedulePacedRead(_ projectID: String) {
        guard context.projectID == nil || context.projectID == projectID, eventAt[projectID] != nil,
              let delay = pacer.delay(for: projectID, now: Date()) else { return }
        let generation = generation
        pacedReads[projectID] = Task { [weak self] in
            guard (try? await Task.sleep(for: .seconds(delay))) != nil else { return }
            guard let self, generation == self.generation else { return }
            self.pacer.fired(projectID)
            // Left the page meanwhile: kept for when it shows again.
            guard self.context.projectID == nil || self.context.projectID == projectID,
                  let since = self.eventAt.removeValue(forKey: projectID) else { return }
            self.releaseChanges[projectID, default: 0] += 1
            self.require(projectID, since: since, quiet: true)
        }
    }

    private func drive(_ projectID: String, client: JarvisFactoryClient, generation: UUID) async {
        while generation == self.generation, let since = feeds[projectID]?.beginRead() {
            pacer.startedRead(projectID, at: Date())
            let succeeded = await read(projectID, client: client, since: since, generation: generation)
            guard generation == self.generation else { return }
            pacer.finishedRead(projectID, succeeded: succeeded)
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
            .factory, scope: JarvisFactoryClient.overviewCacheScope(projectID),
            refreshTimeout: JarvisFactoryClient.readTimeout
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
                if feeds[projectID]?.accept(value) == true { verdicts.reconcile(value) }
                succeeded = true
                isOffline = false
            case .failed(let error, _):
                succeeded = false
                // One quiet read that fails is not a lost network; one he asked for, or a second, is.
                if !JarvisFactoryConnectionPolicy.isNetworkFailure(error) {
                    isOffline = false
                } else if feeds[projectID]?.failureWouldShow == true {
                    isOffline = true
                }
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
            .factory, scope: projectID, refreshTimeout: JarvisFactoryClient.readTimeout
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
            // Only the report says offline: a board that failed beside a good report is not a lost network.
            case .failed: succeeded = false
            case .refreshing: break
            }
        }
        return succeeded
    }
}
