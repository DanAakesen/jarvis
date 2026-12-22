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
    /// some of the projects, or tests counted as red decisions, would be wrong.
    public static func load(
        now: Date,
        projects: @Sendable () async -> JarvisResolved<[FactoryProject]>,
        overview: @Sendable (String) async -> JarvisResolved<FactoryOverview>,
        board: @Sendable (String) async -> JarvisResolved<FactoryBoard>
    ) async throws -> JarvisDeliveryLoad {
        let list = try await read(projects)
        var failure = list.failure
        var overviews: [FactoryOverview] = []
        for project in list.value.prefix(maximumProjects) {
            let result = try await read { await overview(project.id) }
            failure = failure ?? result.failure
            var labels: FactoryBoard?
            if !result.value.namesTests {
                let older = try await read { await board(project.id) }
                labels = older.value
                failure = failure ?? older.failure
            }
            overviews.append(result.value.separatingTests(labels))
        }
        return JarvisDeliveryLoad(data: JarvisWidgetBuilder.delivery(now: now, overviews: overviews), failure: failure)
    }

    private static func read<Value: Sendable>(
        _ resolve: () async -> JarvisResolved<Value>
    ) async throws -> (value: Value, failure: (any Error)?) {
        var resolved = await resolve()
        // The entry changed while it was read; asking again reads the change.
        if resolved.superseded { resolved = await resolve() }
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
    private var request = 0

    public init() {}

    /// No work and no read yet mean no card; a first read that failed is said, so it does not look like no work.
    public var isAvailable: Bool { couldNotLoad || data.map { !$0.isEmpty } ?? false }

    public func isStale(at now: Date) -> Bool {
        guard let data else { return couldNotLoad }
        return isLastAvailable || data.isStale || now.timeIntervalSince(data.generatedAt) > Self.overdueAfter
    }

    public mutating func begin() -> Int {
        request += 1
        return request
    }

    public mutating func finish(_ request: Int, _ result: Result<JarvisDeliveryLoad, any Error>) {
        guard request == self.request else { return }
        switch result {
        case .success(let load):
            data = load.data
            isLastAvailable = load.isLastAvailable
            couldNotLoad = false
        case .failure:
            if data == nil { couldNotLoad = true } else { isLastAvailable = true }
        }
    }

    public mutating func clear() {
        request += 1
        data = nil
        isLastAvailable = false
        couldNotLoad = false
    }
}

public extension FactoryOverviewCopy {
    /// The line under the delivery figures: an old copy, an incomplete check and a current one read differently.
    static func freshness(isLastAvailable: Bool, isStale: Bool, checked: String) -> String {
        if isLastAvailable { return "Last available, checked \(checked)" }
        return isStale ? "Not fully checked, as of \(checked)" : "Checked \(checked)"
    }
}
