import Combine
import JarvisCore
import SwiftUI
import UIKit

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

extension Notification.Name {
    /// A project's release timeline was read; its object is the timeline, which the release widgets take over, with
    /// when it was asked for under "askedAt".
    static let jarvisReleaseTimelineRead = Notification.Name("jarvis.releaseTimelineRead")
    /// The project list is refused or gone, learnt at "refusedAt"; its figures leave Home, the widgets and the icon.
    static let jarvisFactoryAccessWithdrawn = Notification.Name("jarvis.factoryAccessWithdrawn")
}

/// The task Dan asked to see, until the page has scrolled to its row or it is not coming.
struct FactoryTaskReveal: Equatable {
    let taskID: String
    let projectID: String
    /// Only a read made from this moment on can say the task is not there.
    let since: Date
}

struct FactoryRevealStatus: Equatable {
    let reveal: FactoryTaskReveal
    let row: FactoryTaskRowState
}

/// What is said about an item opened from a release when it cannot be shown where it is now.
struct FactoryRevealNote: Equatable {
    enum Kind: Equatable {
        /// Neither Overview nor the Board has it.
        case outside
        /// Nothing could be read to place it.
        case unread
        /// The row shown is from before; it could not be checked.
        case lastSeen
    }

    let projectID: String
    /// The release's repository, which its GitHub link opens.
    let repo: String
    let issue: Int
    let kind: Kind
}

/// The Factory's reads and where Dan is in it, kept for the session so a return shows what he left at once. A copy
/// asked for within `FactoryReadPolicy.freshFor` is not read again; an older one is read behind what is shown. One
/// read per project runs at a time; a new reason during it is met by one more read. Server events are paced and read
/// quietly, so a busy project never keeps the page reloading.
@MainActor
final class JarvisFactoryStore: ObservableObject {
    @Published private(set) var page = FactoryPageMemory()
    @Published var context = FactoryViewContext() {
        // Where Dan is; a slow lookup only moves him if he stayed there.
        didSet {
            guard context != oldValue else { return }
            placeRevision += 1
            unresolvedTaskID = nil
            // Going elsewhere or picking another task drops the row he was waiting for.
            if let reveal, context.projectID != reveal.projectID || context.segment != .tasks
                || context.expandedTaskID != reveal.taskID { self.reveal = nil }
            // Anything Dan changes drops an item still on its way from a release.
            if issueReveal != nil && !isPlacingReveal { issueReveal = nil }
            if context.projectID != oldValue.projectID || context.segment != oldValue.segment {
                revealNote = nil
                placeChanged()
            }
        }
    }
    @Published private(set) var projects: [FactoryProject] = []
    @Published private(set) var list = FactoryListReads()
    var isLoadingProjects: Bool { list.isLoading }
    var projectsFailed: Bool { list.failed }
    @Published private(set) var feeds: [String: FactoryProjectFeed] = [:]
    /// The network is gone: a read or the event stream could not reach the server.
    @Published private(set) var isOffline = false
    /// A task link whose project could not be found.
    @Published private(set) var unresolvedTaskID: String?
    @Published private(set) var reveal: FactoryTaskReveal?
    /// An item opened from a release, until its row is on Overview or cannot be.
    @Published private(set) var issueReveal: FactoryIssueReveal?
    @Published private(set) var revealNote: FactoryRevealNote?
    private var isPlacingReveal = false
    /// Rises when something may have moved a project's items, so an open release is read again.
    @Published private(set) var detailChanges: [String: Int] = [:]
    private var movedAt: [String: Date] = [:]
    private var ledgers: [String: FactoryTimelineLedgerMemo] = [:]
    /// Bumped when a paced event asks an open releases page to read again.
    @Published private(set) var releaseChanges: [String: Int] = [:]
    /// Rises with each widget tap that opens Releases, so a page on screen drops its History search.
    @Published private(set) var releaseOpenings = 0
    /// Releases by project, kept so a return shows them at once.
    @Published private(set) var releases: [String: FactoryReleaseFeed] = [:]
    /// The Releases timeline by project, and the points opened from it.
    @Published private(set) var timelines: [String: FactoryTimelineFeed] = [:]
    @Published private(set) var timelineDetails: [String: FactoryTimelineDetailFeed] = [:]
    /// Where each timeline was scrolled to; the page reads it when it comes back.
    var timelinePositions: [String: String] = [:]
    /// Reads beside the report that are running, by key.
    @Published private(set) var reading = Set<String>()
    /// Projects whose unlisted issues could not be read.
    @Published private(set) var issueFailures = Set<String>()
    private var sideReads: [String: (since: Date, task: Task<Void, Never>)] = [:]
    /// Projects whose Overview shows Board rows now, listed or searched.
    private var wantedIssues = Set<String>()
    private var issuesChangedAt: [String: Date] = [:]

    let verdicts: FactoryVerdictStore
    private var client: JarvisFactoryClient?
    private var loops: [String: Task<Void, Never>] = [:]
    private var generation = UUID()
    private var placeRevision = 0
    private var accessChanges: AnyCancellable?
    private var pacer = FactoryRefreshPacer()
    /// The newest server event of a project not yet read.
    private var eventAt: [String: Date] = [:]
    private var pacedReads: [String: Task<Void, Never>] = [:]
    /// The page has been on screen, so reports may settle answers. The launch warm-up only reads.
    private var isShown = false
    private var unreconciled = Set<String>()

    init(verdicts: FactoryVerdictStore = JarvisFactoryVerdicts.shared) {
        self.verdicts = verdicts
        accessChanges = NotificationCenter.default.publisher(for: .jarvisAccountAccessChanged)
            .sink { [weak self] _ in MainActor.assumeIsolated { self?.clear() } }
        // What the server says about that project changed; the answer itself never waits for this read.
        verdicts.onAnswer = { [weak self] projectID, since, reached in
            if reached { self?.isOffline = false }
            self?.timelines[projectID, default: FactoryTimelineFeed()].changed(at: since)
            self?.itemsMoved(projectID, at: since)
            self?.require(projectID, since: since, quiet: true)
        }
    }

    /// Signing out or another account: nothing of the session is kept.
    func clear() {
        dropServerData()
        page = FactoryPageMemory()
        verdicts.disconnect()
        timelinePositions = [:]
        context = FactoryViewContext()
        isShown = false
        unreconciled = []
    }

    /// The server refused or removed the project list without the account changing. What it said is hidden; the New
    /// task draft, filters, where Dan was and answers he has not sent stay with this session. A refused account also
    /// stops sending until the server lists the projects again, however the app is entered; a rejected sign-in until a
    /// page connects.
    private func withdraw(_ error: any Error) {
        dropServerData()
        let failure = error as? JarvisClientError
        if failure == .notOwner { verdicts.refuse() }
        if failure == .signInRequired { verdicts.disconnect() }
        list.unavailable()
    }

    private func dropServerData() {
        generation = UUID()
        loops.values.forEach { $0.cancel() }
        loops = [:]
        pacedReads.values.forEach { $0.cancel() }
        pacedReads = [:]
        eventAt = [:]
        pacer = FactoryRefreshPacer()
        releaseChanges = [:]
        releases = [:]
        timelines = [:]
        timelineDetails = [:]
        issueReveal = nil
        revealNote = nil
        detailChanges = [:]
        movedAt = [:]
        ledgers = [:]
        sideReads.values.forEach { $0.task.cancel() }
        sideReads = [:]
        reading = []
        issueFailures = []
        wantedIssues = []
        issuesChangedAt = [:]
        feeds = [:]
        projects = []
        list = FactoryListReads()
        isOffline = false
        unresolvedTaskID = nil
    }

    /// The Factory came on screen or to the front: what is kept shows at once and only older copies are read again,
    /// quietly. Events are not watched while Dan is elsewhere, so what was kept from before is checked once more, the
    /// list too, as it stops being fresh. Cancelling the caller (leaving, the background, another account) ends that.
    func visit(client: JarvisFactoryClient?) async {
        let enteredAt = Date()
        guard await present(client: client, since: FactoryReadPolicy.visitSince(enteredAt), quiet: true),
              let client else { return }
        let generation = generation
        guard let due = FactoryReadPolicy.catchUp(keptAt: await askedTimes(client), enteredAt: enteredAt),
              (try? await Task.sleep(for: .seconds(max(due.timeIntervalSinceNow, 0)))) != nil else { return }
        // A glance at Control Center only delays it.
        while UIApplication.shared.applicationState != .active {
            guard (try? await Task.sleep(for: .seconds(1))) != nil else { return }
        }
        guard !Task.isCancelled, generation == self.generation else { return }
        await check(since: enteredAt, client: client)
    }

    /// Retry and pull: the list and every project are read again and said to be updating.
    func open(client: JarvisFactoryClient?) async {
        await present(client: client, since: Date(), quiet: false)
    }

    /// Reads ahead while the app opens, sharing its requests with Home and the first visit (#2946). It shows the kept
    /// copies at once, then reads the list and the projects Home counts. Nothing is sent, recovered, reconciled or
    /// opened, and a page already on screen reads for itself.
    func prepareForDisplay(client: JarvisFactoryClient?) async {
        guard !isShown, !JarvisComposition.accountAccessSuspended, let client else { return }
        self.client = client
        let generation = generation
        await hydrate(client: client, generation: generation)
        guard !Task.isCancelled, generation == self.generation, !isShown else { return }
        let since = FactoryReadPolicy.visitSince(Date())
        await loadProjects(since: since, quiet: true, warming: true)
        for project in projects.prefix(FactoryReadPolicy.warmedProjects) where generation == self.generation {
            await waitForRead(project.id, since: since)
        }
    }

    /// The copies on the phone, without any request.
    private func hydrate(client: JarvisFactoryClient, generation: UUID) async {
        if projects.isEmpty {
            let cached = await projectsRepository(client).cachedValue()
            guard generation == self.generation else { return }
            if projects.isEmpty, let cached {
                projects = cached
                list.kept()
            }
        }
        for project in projects {
            let kept = await releaseRepository(project.id, client)
            if releases[project.id]?.view == nil, let cached = await kept.cachedValue() {
                let askedAt = await kept.cachedAskedAt()
                guard generation == self.generation else { return }
                releases[project.id, default: FactoryReleaseFeed()].accept(cached, askedAt: askedAt)
            }
            let timeline = await timelineRepository(project.id, client)
            if timelines[project.id]?.timeline == nil, let cached = await timeline.cachedValue() {
                let askedAt = await timeline.cachedAskedAt()
                guard generation == self.generation else { return }
                timelines[project.id, default: FactoryTimelineFeed()].accept(cached, askedAt: askedAt)
            }
            let cached = await overviewRepository(project.id, client).cachedValue()
            guard generation == self.generation else { return }
            guard let cached, feeds[project.id]?.overview == nil else { continue }
            var feed = feeds[project.id] ?? FactoryProjectFeed()
            feed.accept(cached)
            feeds[project.id] = feed
        }
    }

    /// False without access or a client, when nothing may follow.
    @discardableResult
    private func present(client: JarvisFactoryClient?, since: Date, quiet: Bool) async -> Bool {
        guard !JarvisComposition.accountAccessSuspended else {
            clear()
            return false
        }
        self.client = client
        guard let client else {
            list.unavailable()
            return false
        }
        isShown = true
        verdicts.connect(client)
        for projectID in unreconciled { reconcile(projectID) }
        unreconciled = []
        let generation = generation
        refresh(since: since, quiet: quiet)
        await loadProjects(since: since, quiet: quiet)
        return !Task.isCancelled && generation == self.generation
    }

    /// When each copy on screen was asked for.
    private func askedTimes(_ client: JarvisFactoryClient) async -> [Date] {
        var dates = [await projectsRepository(client).cachedAskedAt()]
        for project in projects { dates.append(await overviewRepository(project.id, client).cachedAskedAt()) }
        if let open = context.projectID, showsBoard(open) || showsIssues(open) {
            dates.append(await boardRepository(open, client).cachedAskedAt())
        }
        return dates.compactMap { $0 }
    }

    /// Reads every listed project, the open one with its board when that is on screen. Quietly, only copies older
    /// than `since` are fetched.
    func refresh(since: Date = Date(), quiet: Bool = false) {
        var ids = projects.map(\.id)
        if let open = context.projectID, !ids.contains(open) { ids.append(open) }
        for id in ids {
            if quiet { revisit(id, since: since) } else { require(id, since: since) }
        }
    }

    /// Dan opened or moved to a project: what is kept shows at once.
    func show(_ projectID: String) {
        revisit(projectID, since: FactoryReadPolicy.visitSince(Date()))
    }

    private func revisit(_ projectID: String, since: Date) {
        guard let client else { return }
        var feed = feeds[projectID] ?? FactoryProjectFeed()
        feed.revisit(since: since, board: showsBoard(projectID))
        feeds[projectID] = feed
        startLoop(projectID, client: client)
        if showsIssues(projectID) { loadIssues(projectID, since: since) }
    }

    /// Pull to refresh on one project: waits only for what that page shows.
    func refreshProject(_ projectID: String) async {
        verdicts.recover()
        let since = Date()
        itemsMoved(projectID, at: since)
        require(projectID, since: since)
        // Joins the read `require` began, so the pull also waits for the rows on screen.
        let issues = showsIssues(projectID) ? loadIssues(projectID, since: since) : nil
        await waitForRead(projectID, since: since)
        await issues?.value
    }

    func isReadingIssues(_ projectID: String) -> Bool { reading.contains("issues:\(projectID)") }

    /// The Overview on screen says whether it shows issues from the Board, asked for or searched (#2761). While it
    /// does, a pull and changes read them again with the report.
    func wantIssues(_ projectID: String, _ wanted: Bool) {
        if wanted {
            wantedIssues.insert(projectID)
            loadIssues(projectID)
        } else {
            wantedIssues.remove(projectID)
        }
    }

    private func showsIssues(_ projectID: String) -> Bool {
        wantedIssues.contains(projectID) && projectID == context.projectID && context.segment == .floor
    }

    /// Issues the report does not list, from the Board's own read: only when Dan asks or searches a cut list (#2761).
    /// A recent copy is shown without a request, unless something changed since it was asked for.
    @discardableResult
    func loadIssues(_ projectID: String, since: Date? = nil) -> Task<Void, Never>? {
        guard let client else { return nil }
        let since = max(since ?? FactoryReadPolicy.visitSince(Date()), issuesChangedAt[projectID] ?? .distantPast)
        issueFailures.remove(projectID)
        return readAside("issues:\(projectID)", since: since) { generation in
            let repository = await self.boardRepository(projectID, client)
            var read = false
            for await update in repository.updates(newerThan: { _ in since }, onlyIfRequired: true) {
                guard generation == self.generation else { return }
                switch update {
                case .cached(let value, let isStale):
                    self.feeds[projectID, default: FactoryProjectFeed()].acceptChecked(value)
                    if !isStale { read = true }
                case .fresh(let value):
                    self.feeds[projectID, default: FactoryProjectFeed()].acceptChecked(value)
                    read = true
                    self.isOffline = false
                case .failed(let error, _):
                    self.feeds[projectID]?.failedRead(error, boardOnly: true)
                    read = false
                case .refreshing: break
                }
            }
            // A newer read for this project answers instead.
            guard generation == self.generation, self.sideReads["issues:\(projectID)"]?.since == since else { return }
            if !read { self.issueFailures.insert(projectID) }
        }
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
        if showsIssues(projectID) { loadIssues(projectID, since: since) }
    }

    /// The server said a project changed. Pages that show it read it, paced; others read it when shown.
    func changed(_ projectID: String) {
        guard projects.contains(where: { $0.id == projectID }) else { return }
        let now = Date()
        eventAt[projectID] = now
        feeds[projectID]?.noteChange(at: now)
        issuesChangedAt[projectID] = now
        releases[projectID, default: FactoryReleaseFeed()].changed(at: now)
        timelines[projectID, default: FactoryTimelineFeed()].changed(at: now)
        itemsMoved(projectID, rereadsNow: false)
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
        show(projectID)
    }

    /// A release widget's tap: that project's Releases, at the top where Now is, without a History search over it.
    func openReleases(_ projectID: String?) {
        guard let projectID = projectID ?? context.projectID ?? projects.first?.id else { return }
        context.open(projectID)
        context.segment = .releases
        timelinePositions[projectID] = nil
        page.searchText = ""
        page.searching = false
        releaseOpenings += 1
        show(projectID)
    }

    func apply(_ focus: FactoryWorkFocus) {
        context.apply(focus, listed: projects.map(\.id))
        if let projectID = context.projectID { show(projectID) }
    }

    /// A task link opens the project that holds the task. A slow lookup never moves Dan after he went elsewhere or the
    /// account changed, and an unknown project is said, never guessed.
    func showTask(_ taskID: String, client: JarvisFactoryClient?) async {
        unresolvedTaskID = nil
        let generation = generation
        let place = placeRevision
        var projectID = feeds.first { entry in entry.value.board?.holds(taskID: taskID) == true }?.key
        if projectID == nil, let client {
            projectID = try? await client.task(id: taskID, eventLimit: 1).task.projectId
        }
        guard !Task.isCancelled, generation == self.generation, place == placeRevision else { return }
        guard let projectID else {
            unresolvedTaskID = taskID
            return
        }
        revealTask(taskID, projectID: projectID)
    }

    /// Opens a task Dan asked for on Tasks. A kept Board without it is read now rather than left to a later look, and
    /// `reveal` waits for its row however long the reads take.
    func revealTask(_ taskID: String, projectID: String? = nil) {
        context.showTask(taskID, projectID: projectID)
        guard let open = context.projectID, client != nil else { return }
        let since = Date()
        if feeds[open]?.board?.holds(taskID: taskID) == true { show(open) } else {
            require(open, since: since, quiet: true)
        }
        reveal = FactoryTaskReveal(taskID: taskID, projectID: open, since: since)
    }

    var revealStatus: FactoryRevealStatus? {
        reveal.map { reveal in
            FactoryRevealStatus(
                reveal: reveal,
                row: feeds[reveal.projectID]?.taskRow(reveal.taskID, since: reveal.since) ?? .waiting)
        }
    }

    /// The page scrolled to it, or it is not coming; a later request is left alone.
    func endReveal(_ ended: FactoryTaskReveal) {
        if reveal == ended { reveal = nil }
    }

    /// He started doing something else.
    func cancelReveal() {
        reveal = nil
        issueReveal = nil
    }

    /// An item opened from a release: shown at once from what is kept, then placed by reads made from now on.
    func revealIssue(
        _ issue: Int, place: FactoryTimelinePlace?, repo: String, report: FactoryOverview?, projectID: String
    ) {
        revealNote = nil
        context.showInOverview(
            issue, place: place, report: report?.project.repo == repo ? report : nil, projectID: projectID)
        show(projectID)
        let since = Date()
        require(projectID, since: since, quiet: true)
        issueReveal = FactoryIssueReveal(projectID: projectID, repo: repo, issue: issue, since: since)
    }

    /// The Board, for an item the report does not list.
    func readBoard(for reveal: FactoryIssueReveal) {
        guard issueReveal == reveal else { return }
        guard let read = loadIssues(reveal.projectID, since: reveal.since) else {
            issueReveal?.boardRead = false
            return
        }
        Task {
            await read.value
            guard issueReveal?.since == reveal.since else { return }
            issueReveal?.boardRead = !issueFailures.contains(reveal.projectID)
        }
    }

    /// Opens the row once it is known, and says when there is none or it could not be checked.
    func placeReveal(
        _ status: FactoryIssueReveal.Status, for reveal: FactoryIssueReveal, report: FactoryOverview?
    ) {
        guard issueReveal?.since == reveal.since, let row = status.row else { return }
        var kind: FactoryRevealNote.Kind?
        switch row {
        case .outside: kind = .outside
        case .unread: kind = .unread
        case .listed, .beyond:
            isPlacingReveal = true
            context.show(row, issue: reveal.issue, report: report, projectID: reveal.projectID)
            isPlacingReveal = false
            if status.isSettled && !status.isConfirmed { kind = .lastSeen }
        }
        revealNote = kind.map {
            FactoryRevealNote(projectID: reveal.projectID, repo: reveal.repo, issue: reveal.issue, kind: $0)
        }
    }

    /// Nothing more can change where the item is; a later request is left alone.
    func endIssueReveal(_ ended: FactoryIssueReveal) {
        if issueReveal == ended { issueReveal = nil }
    }

    /// A saved choice shows at once. The kept list is dropped first, so no earlier read can bring the old one back.
    func update(_ project: FactoryProject) async {
        let generation = generation
        await JarvisAppCache.invalidate(.factory, scope: "projects")
        guard generation == self.generation else { return }
        projects = projects.map { $0.id == project.id ? project : $0 }
    }

    func isReadingReleases(_ projectID: String) -> Bool { reading.contains("releases:\(projectID)") }

    /// The Releases tab or the read ahead of it: the kept copy stays on screen and only an old or changed one is read.
    func showReleases(_ projectID: String) {
        readReleases(projectID, since: (releases[projectID] ?? FactoryReleaseFeed()).required(now: Date()))
    }

    /// Reads Releases ahead once the project's report is on screen, so the tab opens on it and never slows it. A
    /// server without the timeline gets the releases list read ahead as before.
    func warmReleases(_ projectID: String) async {
        let generation = generation
        while feeds[projectID]?.report == nil && loops[projectID] != nil {
            guard (try? await Task.sleep(for: .milliseconds(100))) != nil else { return }
        }
        guard !Task.isCancelled, generation == self.generation else { return }
        await showTimeline(projectID)?.value
        guard !Task.isCancelled, generation == self.generation else { return }
        if timelines[projectID]?.display != .timeline { showReleases(projectID) }
    }

    /// Releases on screen, or read ahead of it: the kept timeline stays and only an old or changed one is read. A
    /// server without it is asked again only by a pull.
    @discardableResult
    func showTimeline(_ projectID: String) -> Task<Void, Never>? {
        guard timelines[projectID]?.isUnsupported != true else { return nil }
        return readTimeline(projectID, since: (timelines[projectID] ?? FactoryTimelineFeed()).required(now: Date()))
    }

    func refreshTimeline(_ projectID: String) async {
        itemsMoved(projectID)
        await readTimeline(projectID, since: Date(), asked: true)?.value
    }

    /// The prepared ledger of the timeline on screen.
    func ledger(_ projectID: String, uploading: [Int], now: Date, locale: Locale) -> FactoryTimelineLedger? {
        guard let timeline = timelines[projectID]?.timeline else { return nil }
        return ledgers[projectID, default: FactoryTimelineLedgerMemo()]
            .ledger(for: timeline, uploading: uploading, now: now, locale: locale)
    }

    /// Something may have moved a project's items, so what an opened release says about them is old.
    private func itemsMoved(_ projectID: String, at date: Date = Date(), rereadsNow: Bool = true) {
        movedAt[projectID] = max(movedAt[projectID] ?? .distantPast, date)
        if rereadsNow { detailChanges[projectID, default: 0] += 1 }
    }

    func isDetailOutdated(_ projectID: String, pointID: String) -> Bool {
        timelineDetails[Self.detailKey(projectID, pointID)]?.isOutdated(changedAt: movedAt[projectID]) == true
    }

    func isReadingTimeline(_ projectID: String) -> Bool { reading.contains("timeline:\(projectID)") }

    func isReadingEarlier(_ projectID: String) -> Bool { reading.contains("timeline-earlier:\(projectID)") }

    /// The releases before the oldest loaded one, only when Dan asks.
    func loadEarlierReleases(_ projectID: String) {
        guard let client, let cursor = timelines[projectID]?.timeline?.nextBefore else { return }
        timelines[projectID]?.retryEarlier()
        readAside("timeline-earlier:\(projectID)", since: .distantPast) { generation in
            do {
                let page = try await client.releaseTimeline(projectId: projectID, before: cursor)
                guard generation == self.generation else { return }
                if let repo = self.timelines[projectID]?.timeline?.project.repo, page.project.repo != repo {
                    self.timelines[projectID]?.dropPages(at: Date())
                    self.showTimeline(projectID)
                    return
                }
                self.timelines[projectID]?.append(page, before: cursor)
            } catch {
                guard generation == self.generation else { return }
                // The oldest loaded release is no longer known, so the list is read anew.
                if error as? JarvisClientError == .httpStatus(404) {
                    self.timelines[projectID]?.dropPages(at: Date())
                    self.showTimeline(projectID)
                } else {
                    self.timelines[projectID]?.failEarlier()
                }
            }
        }
    }

    static func detailKey(_ projectID: String, _ pointID: String) -> String { "\(projectID)/\(pointID)" }

    func isReadingDetail(_ key: String) -> Bool { reading.contains("detail:\(key)") }

    /// Pages of items read for one opened point; more says so in the sheet.
    private static let detailPages = 20

    /// A point opened from the timeline; a detail read recently, and since its items last moved, is not read again.
    /// Items past the first page follow.
    func loadTimelineDetail(_ projectID: String, pointID: String, again: Bool = false) {
        guard let client else { return }
        let key = Self.detailKey(projectID, pointID)
        let moved = movedAt[projectID] ?? .distantPast
        // An id the server dropped is not asked for again; a tap on it offers to read the releases anew.
        if timelineDetails[key]?.failure == .expired { return }
        if !again, let asked = timelineDetails[key]?.askedAt,
           asked >= max(FactoryReadPolicy.visitSince(Date()), moved),
           timelineDetails[key]?.detail?.itemsPage?.nextOffset == nil { return }
        timelineDetails[key, default: FactoryTimelineDetailFeed()].retry()
        readAside("detail:\(key)", since: moved) { generation in
            let began = Date()
            do {
                var page = try await client.releaseTimelineDetail(projectId: projectID, pointId: pointID)
                guard generation == self.generation else { return }
                // Another repository than the list's means the list is out of date.
                if let repo = self.timelines[projectID]?.timeline?.project.repo, page.project.repo != repo {
                    self.failDetail(key, of: projectID, .expired, askedAt: began)
                    return
                }
                self.timelineDetails[key, default: FactoryTimelineDetailFeed()]
                    .accept(page, pointID: pointID, askedAt: began)
                var pages = 1
                while let offset = page.itemsPage?.nextOffset, offset > page.itemsPage?.offset ?? 0,
                      pages < Self.detailPages {
                    page = try await client.releaseTimelineDetail(
                        projectId: projectID, pointId: pointID, offset: offset)
                    guard generation == self.generation else { return }
                    self.timelineDetails[key]?.appendItems(page, askedAt: began)
                    pages += 1
                }
            } catch {
                guard generation == self.generation else { return }
                let status = error as? JarvisClientError
                let isGone = status == .httpStatus(404) || status == .httpStatus(410)
                self.failDetail(
                    key, of: projectID, isGone ? .expired : status == .httpStatus(413) ? .tooLarge : .failed,
                    askedAt: began)
            }
        }
    }

    private func failDetail(
        _ key: String, of projectID: String, _ reason: FactoryTimelineDetailFeed.Failure, askedAt: Date
    ) {
        timelineDetails[key, default: FactoryTimelineDetailFeed()].fail(reason, askedAt: askedAt)
        // The list is read anew, once; this id is not asked for again. Loaded days, and so the position in them, stay
        // while the new page still connects to them.
        if reason == .expired {
            timelines[projectID, default: FactoryTimelineFeed()].changed(at: Date())
            showTimeline(projectID)
        }
    }

    /// A project moved to another repository keeps nothing opened from the old one.
    private func acceptTimeline(_ value: FactoryReleaseTimeline, askedAt: Date?, for projectID: String) {
        let repo = timelines[projectID]?.timeline?.project.repo
        timelines[projectID, default: FactoryTimelineFeed()].accept(value, askedAt: askedAt)
        guard let repo, timelines[projectID]?.timeline?.project.repo != repo else { return }
        timelineDetails = timelineDetails.filter { !$0.key.hasPrefix("\(projectID)/") }
        timelinePositions[projectID] = nil
    }

    /// The projects as the server lists them now; nil when it could not say.
    private func listedNow(_ client: JarvisFactoryClient) async -> [FactoryProject]? {
        let repository = await projectsRepository(client)
        let read = await repository.resolve(newerThan: Date())
        return read.error == nil && !read.superseded ? read.value : nil
    }

    @discardableResult
    private func readTimeline(_ projectID: String, since: Date, asked: Bool = false) -> Task<Void, Never>? {
        guard let client else { return nil }
        return readAside("timeline:\(projectID)", since: since) { generation in
            let repository = await self.timelineRepository(projectID, client)
            for await (update, askedAt) in repository.datedUpdates(newerThan: { _ in since }, onlyIfRequired: true) {
                guard generation == self.generation else { return }
                switch update {
                case .cached(let value, _):
                    self.acceptTimeline(value, askedAt: askedAt, for: projectID)
                case .fresh(let value):
                    self.acceptTimeline(value, askedAt: askedAt, for: projectID)
                    NotificationCenter.default.post(
                        name: .jarvisReleaseTimelineRead, object: value,
                        userInfo: askedAt.map { ["askedAt": $0] })
                    self.isOffline = false
                case .failed(let error, _):
                    if error as? JarvisClientError == .httpStatus(404) {
                        // An older server and an unknown project answer alike; only a list read now that still names
                        // the project means the server is older.
                        let listed = await self.listedNow(client)
                        guard generation == self.generation else { return }
                        guard let listed else {
                            self.timelines[projectID, default: FactoryTimelineFeed()].fail(asked: since)
                            continue
                        }
                        await repository.invalidate()
                        await self.loadProjects(since: since, quiet: true)
                        guard generation == self.generation else { return }
                        if listed.contains(where: { $0.id == projectID }) {
                            self.timelines[projectID, default: FactoryTimelineFeed()].markUnsupported()
                        } else {
                            self.timelines[projectID] = nil
                        }
                    } else {
                        self.timelines[projectID, default: FactoryTimelineFeed()].fail(asked: since)
                        if asked && JarvisFactoryConnectionPolicy.isNetworkFailure(error) { self.isOffline = true }
                    }
                case .refreshing: break
                }
            }
        }
    }

    /// Pull or Retry on Releases asks now and ends with that answer.
    func refreshReleases(_ projectID: String) async {
        await readReleases(projectID, since: Date(), asked: true)?.value
    }

    /// The commit history a deferred answer left out, asked for once when something on screen needs it.
    func finishReleaseHistory(_ projectID: String) {
        guard releases[projectID]?.view?.historyPending == true else { return }
        readReleaseHistory(projectID)
    }

    /// Retry on Commits, also after an answer that could not read the history. Nothing asks again by itself.
    func retryReleaseHistory(_ projectID: String) {
        guard !isReadingHistory(projectID) else { return }
        readReleaseHistory(projectID)
    }

    func isReadingHistory(_ projectID: String) -> Bool { reading.contains("release-history:\(projectID)") }

    private func readReleaseHistory(_ projectID: String) {
        guard let client else { return }
        releases[projectID]?.retryHistory()
        let since = Date()
        readAside("release-history:\(projectID)", since: since) { generation in
            let repository = await self.releaseRepository(projectID, client, deferringHistory: false)
            for await (update, askedAt) in repository.datedUpdates(newerThan: { _ in since }, onlyIfRequired: true) {
                guard generation == self.generation else { return }
                switch update {
                case .fresh(let value):
                    self.releases[projectID, default: FactoryReleaseFeed()].accept(value, askedAt: askedAt, complete: true)
                case .failed(let error, _):
                    if JarvisReadFailure.withdrawsValue(error) {
                        self.releases[projectID]?.fail(asked: since, error: error)
                    } else {
                        self.releases[projectID]?.failHistory()
                    }
                case .cached, .refreshing: break
                }
            }
        }
    }

    /// Board events are not replayed after the background, so the next look reads releases and listed issues again.
    func releasesChanged() {
        for project in projects {
            releases[project.id, default: FactoryReleaseFeed()].changed(at: Date())
            timelines[project.id, default: FactoryTimelineFeed()].changed(at: Date())
            issuesChangedAt[project.id] = Date()
            itemsMoved(project.id)
        }
    }

    @discardableResult
    private func readReleases(_ projectID: String, since: Date, asked: Bool = false) -> Task<Void, Never>? {
        guard let client else { return nil }
        return readAside("releases:\(projectID)", since: since) { generation in
            let repository = await self.releaseRepository(projectID, client)
            for await (update, askedAt) in repository.datedUpdates(newerThan: { _ in since }, onlyIfRequired: true) {
                guard generation == self.generation else { return }
                switch update {
                case .cached(let value, _):
                    self.releases[projectID, default: FactoryReleaseFeed()].accept(value, askedAt: askedAt)
                case .fresh(let value):
                    self.releases[projectID, default: FactoryReleaseFeed()].accept(value, askedAt: askedAt)
                    self.isOffline = false
                case .failed(let error, _):
                    self.releases[projectID, default: FactoryReleaseFeed()].fail(asked: since, error: error)
                    // Only a pull says the network is gone; a read behind the page never does.
                    if asked && JarvisFactoryConnectionPolicy.isNetworkFailure(error) { self.isOffline = true }
                case .refreshing: break
                }
            }
        }
    }

    /// One read per key at a time: a running one that asks no earlier covers a new request.
    private func readAside(
        _ key: String, since: Date, _ read: @escaping @MainActor (UUID) async -> Void
    ) -> Task<Void, Never> {
        if let running = sideReads[key], running.since >= since { return running.task }
        let generation = generation
        let task = Task {
            await read(generation)
            guard generation == self.generation, self.sideReads[key]?.since == since else { return }
            self.sideReads[key] = nil
            self.reading.remove(key)
        }
        sideReads[key] = (since, task)
        reading.insert(key)
        return task
    }

    private func releaseRepository(
        _ projectID: String, _ client: JarvisFactoryClient, deferringHistory: Bool = true
    ) async -> JarvisRepository<FactoryReleaseView> {
        await JarvisAppCache.repository(.factory, scope: "releases:\(projectID)") { _ in
            .modified(
                try await client.releases(projectId: projectID, deferringHistory: deferringHistory), validator: nil)
        }
    }

    private func timelineRepository(
        _ projectID: String, _ client: JarvisFactoryClient
    ) async -> JarvisRepository<FactoryReleaseTimeline> {
        await JarvisAppCache.repository(
            .factory, scope: JarvisFactoryClient.releaseTimelineCacheScope(projectID),
            refreshTimeout: JarvisFactoryClient.readTimeout
        ) { _ in .modified(try await client.releaseTimeline(projectId: projectID), validator: nil) }
    }

    private func projectsRepository(_ client: JarvisFactoryClient) async -> JarvisRepository<[FactoryProject]> {
        await JarvisAppCache.repository(.factory, scope: "projects") { try await client.fetchProjects(validator: $0) }
    }

    private func overviewRepository(
        _ projectID: String, _ client: JarvisFactoryClient
    ) async -> JarvisRepository<FactoryOverview> {
        await JarvisAppCache.repository(
            .factory, scope: JarvisFactoryClient.overviewCacheScope(projectID),
            refreshTimeout: JarvisFactoryClient.readTimeout
        ) { try await client.fetchOverview(projectId: projectID, validator: $0) }
    }

    private func boardRepository(
        _ projectID: String, _ client: JarvisFactoryClient
    ) async -> JarvisRepository<FactoryBoard> {
        await JarvisAppCache.repository(
            .factory, scope: projectID, refreshTimeout: JarvisFactoryClient.readTimeout
        ) { try await client.fetchBoard(projectId: projectID, validator: $0) }
    }

    /// One quiet read, inside the caller's task, of what a visit kept from before, the list first so a new project is
    /// found. Cancelling ends it with no follow-up, while a request Home, a pull or a page shares goes on.
    private func check(since: Date, client: JarvisFactoryClient) async {
        await loadProjects(since: since, quiet: true, behind: true)
        guard !Task.isCancelled else { return }
        let ids = projects.map(\.id)
        await withTaskGroup(of: Void.self) { group in
            for id in ids { group.addTask { await self.check(project: id, since: since, client: client) } }
        }
    }

    private func check(project projectID: String, since: Date, client: JarvisFactoryClient) async {
        let generation = generation
        let reports = await overviewRepository(projectID, client)
        let required = FactoryReadPolicy.requirement(since: since, shown: feeds[projectID]?.overview)
        var succeeded = false
        for await update in reports.updates(newerThan: required, onlyIfRequired: true) {
            guard !Task.isCancelled, generation == self.generation else { return }
            switch update {
            case .cached(let value, false), .fresh(let value):
                succeeded = feeds[projectID, default: FactoryProjectFeed()].acceptChecked(value)
                if succeeded { reconcile(projectID) }
            case .failed(let error, _):
                feeds[projectID]?.failedRead(error, boardOnly: false)
                succeeded = false
            case .cached, .refreshing: break
            }
        }
        if showsBoard(projectID) || feeds[projectID]?.overview?.namesTests == false {
            var boardRead = false
            let boards = await boardRepository(projectID, client)
            for await update in boards.updates(newerThan: { _ in since }, onlyIfRequired: true) {
                guard !Task.isCancelled, generation == self.generation else { return }
                switch update {
                case .cached(let value, false), .fresh(let value):
                    boardRead = feeds[projectID, default: FactoryProjectFeed()].acceptChecked(value)
                case .failed(let error, _):
                    feeds[projectID]?.failedRead(error, boardOnly: true)
                    boardRead = false
                case .cached, .refreshing: break
                }
            }
            succeeded = succeeded && boardRead
        }
        guard !Task.isCancelled, generation == self.generation else { return }
        feeds[projectID, default: FactoryProjectFeed()].finishCheck(succeeded: succeeded)
        // Listed issues carry their own failure, so they never hold the report's check back.
        if showsIssues(projectID) { loadIssues(projectID, since: since) }
    }

    /// `behind` checks a list already confirmed this visit, so one failure changes nothing shown.
    private func loadProjects(since: Date, quiet: Bool, warming: Bool = false, behind: Bool = false) async {
        let missing = context.focus?.isUnlisted(in: projects.map(\.id)) == true
        guard let client, let read = list.begin(quiet: quiet, behind: behind, missing: missing) else { return }
        let generation = generation
        defer { if generation == self.generation { list.end(read, completed: !Task.isCancelled) } }
        let repository = await projectsRepository(client)
        for await (update, askedAt) in repository.datedUpdates(newerThan: { _ in since }, onlyIfRequired: true) {
            guard !Task.isCancelled, generation == self.generation, list.owns(read) else { return }
            switch update {
            case .cached(let value, _):
                list.received(askedAt: askedAt)
                listed(value, since: since, quiet: quiet, warming: warming, behind: behind)
            case .fresh(let value):
                list.received(askedAt: askedAt)
                listed(value, since: since, quiet: quiet, warming: warming, behind: behind)
                isOffline = false
                // Only the server's own answer lifts a refusal. The warm-up only reads, so it sends nothing itself.
                if verdicts.isRefused {
                    verdicts.allow()
                    if !warming { verdicts.connect(client) }
                }
            case .failed(let error, _):
                if JarvisReadFailure.withdrawsValue(error) {
                    withdraw(error)
                    // A refused or removed list takes its kept copies along; a sign-in that could not be read keeps
                    // them for the same owner.
                    if JarvisReadFailure.confirmsLoss(error) {
                        // The time now, not `since`, which is only the oldest copy accepted: a widget read made after
                        // it would outlive the refusal.
                        NotificationCenter.default.post(
                            name: .jarvisFactoryAccessWithdrawn, object: nil, userInfo: ["refusedAt": Date()])
                        await JarvisAppCache.invalidateAll(.factory)
                    }
                    return
                }
                list.fail(asked: since, behind: behind)
            case .refreshing: break
            }
        }
    }

    private func listed(_ value: [FactoryProject], since: Date, quiet: Bool, warming: Bool, behind: Bool) {
        projects = value
        guard warming else {
            context.reconcile(listed: value.map(\.id))
            // A check reads the reports itself, so nothing it starts outlives it.
            if !behind { refresh(since: since, quiet: quiet) }
            return
        }
        for project in value.prefix(FactoryReadPolicy.warmedProjects) { revisit(project.id, since: since) }
    }

    private func reconcile(_ projectID: String) {
        guard isShown else {
            unreconciled.insert(projectID)
            return
        }
        if let overview = feeds[projectID]?.overview { verdicts.reconcile(overview) }
    }

    private func showsBoard(_ projectID: String) -> Bool {
        projectID == context.projectID && context.segment == .tasks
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
            // An open release reads its items' positions again with the page.
            self.detailChanges[projectID, default: 0] += 1
            self.require(projectID, since: since, quiet: true)
        }
    }

    private func drive(_ projectID: String, client: JarvisFactoryClient, generation: UUID) async {
        while generation == self.generation, let since = feeds[projectID]?.beginRead() {
            pacer.startedRead(projectID, at: Date())
            let succeeded = await read(projectID, client: client, since: since, generation: generation)
            guard generation == self.generation else { return }
            pacer.finishedRead(
                projectID, succeeded: succeeded, stale: feeds[projectID]?.lastAnswerStale == true)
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
        let repository = await overviewRepository(projectID, client)
        var succeeded = false
        let required = FactoryReadPolicy.requirement(since: since, shown: feeds[projectID]?.overview)
        for await update in repository.updates(newerThan: required, onlyIfRequired: true) {
            guard generation == self.generation else { return false }
            switch update {
            case .cached(let value, let isStale):
                // A kept copy recent enough may be one Home or the warm-up read, so answers are checked against it.
                if feeds[projectID]?.accept(value) == true && !isStale { reconcile(projectID) }
                succeeded = !isStale
            case .fresh(let value):
                if feeds[projectID]?.accept(value) == true { reconcile(projectID) }
                succeeded = true
                isOffline = false
            case .failed(let error, _):
                succeeded = false
                feeds[projectID]?.failedRead(error, boardOnly: false)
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
        let repository = await boardRepository(projectID, client)
        var succeeded = false
        for await update in repository.updates(newerThan: { _ in since }, onlyIfRequired: true) {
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
            case .failed(let error, _):
                feeds[projectID]?.failedRead(error, boardOnly: true)
                succeeded = false
            case .refreshing: break
            }
        }
        return succeeded
    }
}
