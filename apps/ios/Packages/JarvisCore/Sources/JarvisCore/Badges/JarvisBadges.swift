import Foundation
import Observation

/// What waits for Dan, as the Home Screen icon and the Mail mark show it (#2992). A part is nil until it has been read
/// for this sign-in. A read that fails changes nothing, so the last figure stands.
public struct JarvisBadgeCounts: Codable, Equatable, Sendable {
    /// Home messages from Jarvis not yet marked seen.
    public var messages: Int?
    /// The Gmail Inbox's unread messages, the figure Mail's own heading shows.
    public var mail: Int?
    /// Open personal and work tasks that are overdue or due today.
    public var tasks: Int?
    /// What needs Dan in the Factory, decisions and tests, across projects.
    public var factory: Int?

    public init(messages: Int? = nil, mail: Int? = nil, tasks: Int? = nil, factory: Int? = nil) {
        self.messages = messages
        self.mail = mail
        self.tasks = tasks
        self.factory = factory
    }

    public var total: Int { [messages, mail, tasks, factory].compactMap { $0 }.reduce(0, +) }

    /// What fits a small mark. The spoken label and the Home Screen icon give the figure in full.
    public static func compact(_ count: Int) -> String { count > 99 ? "99+" : String(count) }

    /// Nil when the server cut the list short, as Home's Tasks card then gives no count either.
    public static func tasksDue(_ list: VaultTaskList, at date: Date, calendar: Calendar) -> Int? {
        guard !list.truncated else { return nil }
        let day = calendar.dateComponents([.year, .month, .day], from: date)
        let today = String(format: "%04d-%02d-%02d", day.year ?? 0, day.month ?? 0, day.day ?? 0)
        let groups = JarvisNotesLogic.taskGroups(list.items, today: today)
        return Set((groups.overdue + groups.today).map(\.id)).count
    }

    /// Decisions and tests, from reports with Dan's saved answers already taken out. Two projects of one repository
    /// count once.
    public static func needsDan(_ reports: [FactoryOverview]) -> Int {
        var repositories = Set<String>()
        return reports.reduce(0) { total, report in
            guard repositories.insert(report.project.repo.lowercased()).inserted else { return total }
            let split = report.separatingTests()
            return total + split.counts.needsDan + (split.counts.tests ?? 0)
        }
    }
}

/// Holds the figures of one sign-in, keeps them across launches and hands each new total to the Home Screen icon.
@MainActor
@Observable
public final class JarvisBadgeStore {
    public static let key = "jarvis.badges.v1"

    public private(set) var counts = JarvisBadgeCounts()
    public private(set) var account: String
    @ObservationIgnored private let defaults: UserDefaults
    @ObservationIgnored private let show: @MainActor (Int) -> Void

    private struct Saved: Codable {
        var account: String
        var counts: JarvisBadgeCounts
    }

    public init(account: String, defaults: UserDefaults = .standard, show: @escaping @MainActor (Int) -> Void) {
        self.account = account
        self.defaults = defaults
        self.show = show
        guard let data = defaults.data(forKey: Self.key),
              let saved = try? JSONDecoder().decode(Saved.self, from: data) else { return }
        if saved.account == account { counts = saved.counts }
        show(counts.total)
    }

    /// Another sign-in, or signing out, starts from zero.
    public func use(account: String) {
        guard account != self.account else { return }
        self.account = account
        apply(JarvisBadgeCounts())
    }

    /// Nil, a read that gave no figure, keeps the last one. An answer asked for another sign-in is dropped.
    public func set(_ part: WritableKeyPath<JarvisBadgeCounts, Int?>, to value: Int?, for account: String) {
        guard account == self.account, let value else { return }
        var next = counts
        next[keyPath: part] = max(0, value)
        if next != counts { apply(next) }
    }

    private func apply(_ next: JarvisBadgeCounts) {
        counts = next
        defaults.set(try? JSONEncoder().encode(Saved(account: account, counts: next)), forKey: Self.key)
        show(next.total)
    }

    /// A failed, dropped or cut-short read keeps the last figure.
    public func countTasks(
        calendar: Calendar, now: Date = Date(), read: @MainActor () async -> JarvisResolved<VaultTaskList>
    ) async {
        let asked = account
        let result = await read()
        guard !result.superseded, let list = result.value else { return }
        set(\.tasks, to: JarvisBadgeCounts.tasksDue(list, at: now, calendar: calendar), for: asked)
    }

    /// Every listed project counts. One without any report keeps the last figure, so a failed read never lowers it.
    public func countFactory(
        projects: @MainActor () async -> JarvisResolved<[FactoryProject]>,
        report: @MainActor (String) async -> JarvisResolved<FactoryOverview>,
        answering: @MainActor (FactoryOverview) -> FactoryOverview
    ) async {
        let asked = account
        let listed = await projects()
        guard !listed.superseded, let projects = listed.value else { return }
        var reports: [FactoryOverview] = []
        for project in projects {
            let read = await report(project.id)
            guard !read.superseded, let value = read.value else { return }
            reports.append(answering(value.separatingTests()))
        }
        set(\.factory, to: JarvisBadgeCounts.needsDan(reports), for: asked)
    }
}

public extension JarvisRepository {
    /// The copy on the phone as it is; a request is made only when a write has dropped it or none was ever read.
    func cachedOrResolved() async -> JarvisResolved<Value> {
        if let value = await cachedValue() { return JarvisResolved(value: value, error: nil) }
        return await resolve()
    }
}
