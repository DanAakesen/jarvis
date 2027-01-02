import Foundation

/// One read of the delivery summary that Home and the Delivery widgets share (#2688).
public struct JarvisDeliveryLoad: Sendable {
    public let data: JarvisDeliveryWidgetData
    /// Set when a read failed, so part of the summary is an older copy and must not be shown as current.
    public let failure: (any Error)?

    public init(data: JarvisDeliveryWidgetData, failure: (any Error)? = nil) {
        self.data = data
        self.failure = failure
    }

    public var isLastAvailable: Bool { failure != nil }
}

public enum FactoryDeliveryReader {
    public static let maximumProjects = 3

    /// Reads the project list and then one overview per project. An overview that does not say what waits for a test
    /// needs the board's labels for it. A project without any copy of what it needs fails the whole read: counts over
    /// some of the projects, or tests counted as red decisions, would be wrong. `answered` takes out tests Dan has
    /// just answered, so an older report does not count them again.
    public static func load(
        now: Date,
        projects: @Sendable () async -> JarvisResolved<[FactoryProject]>,
        overview: @escaping @Sendable (String) async -> JarvisResolved<FactoryOverview>,
        board: @escaping @Sendable (String) async -> JarvisResolved<FactoryBoard>,
        answered: @escaping @Sendable (FactoryOverview) async -> FactoryOverview = { $0 }
    ) async throws -> JarvisDeliveryLoad {
        let list = try await read(projects)
        // Projects are independent. Keep the server's order for ties and failure reporting, even when
        // a later project answers first. Only older overviews need a second read for the test labels.
        typealias ProjectResult = (index: Int, overview: FactoryOverview, failure: (any Error)?)
        let results = try await withThrowingTaskGroup(of: ProjectResult.self) { group in
            for (index, project) in list.value.prefix(maximumProjects).enumerated() {
                group.addTask {
                    let result = try await read { await overview(project.id) }
                    guard !result.value.namesTests else {
                        return (index, await answered(result.value.separatingTests()), result.failure)
                    }
                    let labels = try await read { await board(project.id) }
                    let report = await answered(result.value.separatingTests(labels.value))
                    return (index, report, result.failure ?? labels.failure)
                }
            }
            var results = [ProjectResult]()
            // A transient error on one project must not mask withdrawn access to another.
            var failure: (any Error)?
            while let next = await group.nextResult() {
                switch next {
                case .success(let result): results.append(result)
                case .failure(let error):
                    if JarvisReadFailure.withdrawsValue(error) { throw error }
                    failure = failure ?? error
                }
            }
            if let failure { throw failure }
            return results.sorted { $0.index < $1.index }
        }
        try Task.checkCancellation()
        return JarvisDeliveryLoad(
            data: JarvisWidgetBuilder.delivery(now: now, overviews: results.map(\.overview), listed: list.value.count),
            failure: list.failure ?? results.compactMap(\.failure).first
        )
    }

    private static func read<Value: Sendable>(
        _ resolve: () async -> JarvisResolved<Value>
    ) async throws -> (value: Value, failure: (any Error)?) {
        try Task.checkCancellation()
        var resolved = await resolve()
        try Task.checkCancellation()
        // The entry changed while it was read; asking again reads the change.
        if resolved.superseded { resolved = await resolve() }
        if let error = resolved.error, JarvisReadFailure.withdrawsValue(error) { throw error }
        guard let value = resolved.value else { throw resolved.error ?? JarvisClientError.networkFailure }
        return (value, resolved.error ?? (resolved.superseded ? JarvisTodayDataError.unavailable : nil))
    }
}

/// What Home holds about delivery between reads. Only the newest read may answer, and `clear()` also drops a read that
/// is still running, so nothing of a signed-out session comes back.
public struct FactoryDeliveryHomeState: Sendable {
    /// The backend rechecks every 15 minutes; older figures were not rechecked on time.
    public static let overdueAfter: TimeInterval = 20 * 60

    public private(set) var data: JarvisDeliveryWidgetData?
    public private(set) var isLastAvailable = false
    public private(set) var couldNotLoad = false
    /// Home was opened and the read it asked for has not answered yet, so what shows is from before.
    public private(set) var isUpdating = false
    /// Once the server withdraws a contribution, only a new successful check can restore the total.
    public private(set) var requiresRevalidation = false
    private var request = 0

    public init() {}

    /// No work and no read yet mean no card; a first read that failed is said, so it does not look like no work, and
    /// so is a read that left projects out.
    public var isAvailable: Bool { couldNotLoad || data.map { !$0.isEmpty || $0.scope != nil } ?? false }

    public func isStale(at now: Date) -> Bool {
        guard let data else { return couldNotLoad }
        return isLastAvailable || data.isStale || now.timeIntervalSince(data.generatedAt) > Self.overdueAfter
    }

    public mutating func begin(opening: Bool = false) -> Int {
        request += 1
        if opening { isUpdating = true }
        return request
    }

    /// The copy on the phone, shown while the newer read runs. It replaces figures on screen only while Home opens and
    /// only when built no earlier, so a return after answering a test counts it at once and never goes back.
    public mutating func showCached(_ load: JarvisDeliveryLoad, for request: Int) {
        guard request == self.request, !requiresRevalidation,
              data.map({ isUpdating && load.data.generatedAt >= $0.generatedAt }) ?? true else { return }
        if let error = load.failure, JarvisReadFailure.withdrawsValue(error) { return withdraw() }
        data = load.data
        couldNotLoad = false
    }

    public mutating func finish(_ request: Int, _ result: Result<JarvisDeliveryLoad, any Error>) {
        guard request == self.request else { return }
        isUpdating = false
        switch result {
        case .success(let load):
            if let error = load.failure {
                if JarvisReadFailure.withdrawsValue(error) { return withdraw() }
                if requiresRevalidation { return }
            }
            requiresRevalidation = false
            // A server catching up with a burst of changes can answer with an older report; it never adds a test back.
            let addsBack = data.map {
                load.data.generatedAt < $0.generatedAt && (load.data.tests ?? 0) > ($0.tests ?? 0)
                    && load.data.projects?.map(\.id) == $0.projects?.map(\.id)
            } ?? false
            if !addsBack { data = load.data }
            isLastAvailable = load.isLastAvailable
            couldNotLoad = false
        case .failure(let error):
            if JarvisReadFailure.withdrawsValue(error) { return withdraw() }
            if data == nil { couldNotLoad = true } else { isLastAvailable = true }
        }
    }

    /// The Factory page met the refusal: the counts go at once, a read still running cannot bring them back and only a
    /// new complete check restores them.
    public mutating func refuse() {
        withdraw()
        request += 1
        isUpdating = false
    }

    private mutating func withdraw() {
        data = nil
        isLastAvailable = false
        couldNotLoad = true
        requiresRevalidation = true
    }

    public mutating func clear() {
        request += 1
        requiresRevalidation = false
        data = nil
        isLastAvailable = false
        couldNotLoad = false
        isUpdating = false
    }
}

/// Work Home asks the Factory to show: one project's decisions or tests, with the named issue first and open. No
/// project keeps the one the Factory has.
public struct FactoryWorkFocus: Equatable, Hashable, Sendable {
    public let projectID: String?
    public let tone: FactoryOverviewTone
    public let issue: Int?
    /// How many of the same kind wait in other projects, so one project's list is not read as all of them.
    public let elsewhere: Int

    public init(projectID: String?, tone: FactoryOverviewTone, issue: Int? = nil, elsewhere: Int = 0) {
        self.projectID = projectID
        self.tone = tone
        self.issue = issue
        self.elsewhere = elsewhere
    }

    /// Home named a project the loaded list does not have: it is reported, never swapped for another project.
    public func isUnlisted(in projectIDs: [String]) -> Bool {
        projectID.map { !projectIDs.contains($0) } ?? false
    }
}

/// What stands in for project content once the Factory has read the project list.
public enum FactoryProjectsNotice: Equatable, Sendable {
    /// Home named a project the list does not have. Another one is offered only when there is one.
    case unlisted(offersAnother: Bool)
    case empty

    public init?(focus: FactoryWorkFocus?, listed: [String]) {
        if focus?.isUnlisted(in: listed) == true {
            self = .unlisted(offersAnother: !listed.isEmpty)
        } else if listed.isEmpty {
            self = .empty
        } else {
            return nil
        }
    }
}

/// The two things the Home delivery card asks of Dan, from the figures the Delivery widgets show. `needsDan` there
/// already holds decisions only, so the tests are not taken from it again.
public struct JarvisHomeDelivery: Equatable, Sendable {
    public let decisions: Int
    public let tests: Int
    /// The work to open first: a decision, else a test.
    public let next: JarvisDeliveryWidgetData.Item?
    private let projects: [JarvisDeliveryWidgetData.ProjectCounts]
    private let testProjectID, decisionProjectID: String?

    public init(_ data: JarvisDeliveryWidgetData) {
        decisions = data.count(.needsDan)
        tests = data.count(.test)
        next = data.items.first { $0.tone == .needsDan || $0.tone == .test }
        projects = data.projects ?? []
        // A long list can leave out every test or decision a project holds; its counts still say which one to open.
        testProjectID = data.testIssues?.first.flatMap { $0.split(separator: "#").first.map(String.init) }
            ?? projects.first { $0.tests > 0 }?.id
        decisionProjectID = data.items.first { $0.tone == .needsDan }?.projectId
            ?? projects.first { $0.decisions > 0 }?.id
    }

    /// Where a count or the next item leads: that kind of work in the project it names, else the first that holds some.
    public func focus(on tone: FactoryOverviewTone, projectID: String? = nil, issue: Int? = nil) -> FactoryWorkFocus {
        let projectID = projectID ?? (tone == .test ? testProjectID : decisionProjectID)
        let here = projects.first { $0.id == projectID }.map { tone == .test ? $0.tests : $0.decisions }
        let elsewhere = here.map { max((tone == .test ? tests : decisions) - $0, 0) }
        return FactoryWorkFocus(projectID: projectID, tone: tone, issue: issue, elsewhere: elsewhere ?? 0)
    }

    /// The issue's own title as a headline, without issue numbers.
    public static func headline(_ title: String) -> String {
        let cleaned = title
            .replacingOccurrences(
                of: #"\s*[\(\[]#\d+[\)\]]|^\s*#?\d{2,}(?::|\s+[-–—])\s*|#\d+\s*"#, with: "", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        return cleaned.isEmpty ? title : cleaned
    }
}

public extension FactoryOverview {
    /// The items of one tone, the named issue first.
    func items(focusedOn focus: FactoryWorkFocus) -> [FactoryOverviewItem] {
        let matching = items(in: focus.tone)
        return matching.filter { $0.issue.number == focus.issue } + matching.filter { $0.issue.number != focus.issue }
    }

    /// The count of one kind of work, which also covers items a long list left out.
    func count(of tone: FactoryOverviewTone) -> Int {
        switch tone {
        case .needsDan: counts.needsDan
        case .test: counts.tests ?? 0
        case .working: counts.working
        case .queued: counts.queued
        case .done: counts.done
        }
    }

    /// How much of one kind of work the list leaves out: none listed is not the same as none waiting.
    func unlisted(of tone: FactoryOverviewTone) -> Int {
        max(count(of: tone) - items(in: tone).count, 0)
    }
}

public extension FactoryOverviewCopy {
    /// The line under the delivery figures: an old copy, an incomplete check and a current one read differently.
    static func freshness(isLastAvailable: Bool, isStale: Bool, checked: String) -> String {
        if isLastAvailable { return "Last available, checked \(checked)" }
        return isStale ? "Not fully checked, as of \(checked)" : "Checked \(checked)"
    }
}
