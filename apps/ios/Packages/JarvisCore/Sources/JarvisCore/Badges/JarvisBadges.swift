import Foundation
import Observation

/// What waits for Dan, as the Home Screen icon and the Chat and Mail marks show it (#2992). A part is nil until it has
/// been read for this sign-in. A read that fails changes nothing, so the last figure stands.
public struct JarvisBadgeCounts: Codable, Equatable, Sendable {
    /// Jarvis's Chat replies not read on this iPhone, the figure the Chat tab shows.
    public var chat: Int?
    /// Home messages from Jarvis not yet marked seen.
    public var messages: Int?
    /// The Gmail Inbox's unread messages, the figure Mail's own heading shows.
    public var mail: Int?
    /// Open personal and work tasks that are overdue or due today.
    public var tasks: Int?
    /// What needs Dan in the Factory, decisions and tests, across projects.
    public var factory: Int?

    public init(messages: Int? = nil, mail: Int? = nil, tasks: Int? = nil, factory: Int? = nil, chat: Int? = nil) {
        self.messages = messages
        self.mail = mail
        self.tasks = tasks
        self.factory = factory
        self.chat = chat
    }

    public var total: Int { [chat, messages, mail, tasks, factory].compactMap { $0 }.reduce(0, +) }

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

/// One read of a figure, taken before it starts.
public struct JarvisBadgeRead {
    let part: WritableKeyPath<JarvisBadgeCounts, Int?>
    let account: String
    let stamp: Int
}

/// Holds the figures of one sign-in, keeps them across launches and hands each new total to the Home Screen icon. The
/// newest answer about a figure wins: one that set out before a later read or a change is dropped, whatever it says.
@MainActor
@Observable
public final class JarvisBadgeStore {
    public static let key = "jarvis.badges.v1"

    public private(set) var counts = JarvisBadgeCounts()
    public private(set) var account: String
    /// The Gmail account whose unread is counted.
    public private(set) var mailbox: String?
    @ObservationIgnored private let defaults: UserDefaults
    @ObservationIgnored private let show: @MainActor (Int) -> Void
    @ObservationIgnored private var shown: Int?
    @ObservationIgnored private var stamps: [PartialKeyPath<JarvisBadgeCounts>: Int] = [:]
    @ObservationIgnored private var chat = JarvisChatUnread()
    @ObservationIgnored private var arrivals: [String: Task<Void, Never>] = [:]

    private struct Saved: Codable {
        var account: String
        var mailbox: String?
        var counts: JarvisBadgeCounts
        var chat: JarvisChatUnread?
    }

    public init(account: String, defaults: UserDefaults = .standard, show: @escaping @MainActor (Int) -> Void) {
        self.account = account
        self.defaults = defaults
        self.show = show
        guard let data = defaults.data(forKey: Self.key),
              let saved = try? JSONDecoder().decode(Saved.self, from: data) else { return }
        if saved.account == account {
            counts = saved.counts
            mailbox = saved.mailbox
            chat = saved.chat ?? JarvisChatUnread()
        }
        reapply()
    }

    /// Writes the icon again: iOS ignores a figure set before notifications were allowed.
    public func reapply() {
        shown = counts.total
        show(counts.total)
    }

    /// Another sign-in, or signing out, starts from zero.
    public func use(account: String) {
        guard account != self.account else { return }
        self.account = account
        mailbox = nil
        shown = nil
        chat = JarvisChatUnread()
        arrivals = [:]
        apply(JarvisBadgeCounts())
    }

    /// A latest History page read with this sign-in; `arrived` is a reply an alert named.
    public func observeChat(_ page: ChatHistoryPage, arrived: String? = nil, for account: String) {
        updateChat(for: account) { $0.observe(page, arrived: arrived) }
    }

    /// Chat showed these on screen.
    public func readChat(through messageID: String, for account: String) {
        guard let id = Int64(messageID) else { return }
        updateChat(for: account) { $0.read(through: id) }
    }

    /// An alert named a reply. It counts once History, read with this sign-in, holds it; the background wake, the
    /// foreground alert and the tap of one alert share that read, and a reply already counted or read asks for nothing.
    public func chatArrived(
        _ messageID: String, read: @escaping @MainActor @Sendable () async -> ChatHistoryPage?
    ) async {
        if let running = arrivals[messageID] { return await running.value }
        guard let id = Int64(messageID), !chat.knows(id) else { return }
        let account = account
        let task = Task { [weak self] in
            if let page = await read() { self?.observeChat(page, arrived: messageID, for: account) }
        }
        arrivals[messageID] = task
        await task.value
        if arrivals[messageID] == task { arrivals[messageID] = nil }
    }

    private func updateChat(for account: String, _ change: (inout JarvisChatUnread) -> Void) {
        guard account == self.account else { return }
        var next = chat
        change(&next)
        guard next != chat else { return }
        chat = next
        var figures = counts
        figures.chat = next.count
        apply(figures)
    }

    /// Another Gmail account, or none connected, drops the unread of the one before at once.
    public func use(mailbox: String?, for account: String) {
        guard account == self.account, mailbox != self.mailbox || (mailbox == nil && counts.mail != nil) else { return }
        self.mailbox = mailbox
        outdate(\.mail)
        var next = counts
        next.mail = nil
        apply(next)
    }

    /// A figure its own source holds now. It outdates every read under way; nil gives no figure and keeps the last.
    public func set(_ part: WritableKeyPath<JarvisBadgeCounts, Int?>, to value: Int?, for account: String) {
        guard account == self.account else { return }
        outdate(part)
        write(part, value)
    }

    /// A figure whose source is refused or gone is dropped at once, and reads under way no longer count.
    public func withdraw(_ part: WritableKeyPath<JarvisBadgeCounts, Int?>, for account: String) {
        guard account == self.account else { return }
        outdate(part)
        var next = counts
        next[keyPath: part] = nil
        if next != counts { apply(next) }
    }

    /// Starts a read. One that asks the server outdates the reads before it; a count of the phone's copy does not.
    public func begin(_ part: WritableKeyPath<JarvisBadgeCounts, Int?>, fetching: Bool = true) -> JarvisBadgeRead {
        if fetching { outdate(part) }
        return JarvisBadgeRead(part: part, account: account, stamp: stamps[part] ?? 0)
    }

    public func isCurrent(_ read: JarvisBadgeRead) -> Bool {
        read.account == account && read.stamp == stamps[read.part] ?? 0
    }

    /// Nil, a read that gave no figure, keeps the last one. An outdated answer is dropped.
    public func finish(_ read: JarvisBadgeRead, with value: Int?) {
        if isCurrent(read) { write(read.part, value) }
    }

    /// A Gmail read: whose mail it is, nil when none is connected, and its unread when the counts were read.
    public func finishMail(_ read: JarvisBadgeRead, mailbox: String?, unread: Int?) {
        guard isCurrent(read) else { return }
        use(mailbox: mailbox, for: read.account)
        if mailbox != nil { write(\.mail, unread) }
    }

    /// Back in front: whatever was asked before, in the background or earlier, no longer counts.
    public func outdate() {
        for part in [\JarvisBadgeCounts.messages, \.mail, \.tasks, \.factory] { outdate(part) }
    }

    private func outdate(_ part: PartialKeyPath<JarvisBadgeCounts>) { stamps[part, default: 0] += 1 }

    private func write(_ part: WritableKeyPath<JarvisBadgeCounts, Int?>, _ value: Int?) {
        guard let value else { return }
        var next = counts
        next[keyPath: part] = max(0, value)
        if next != counts { apply(next) }
    }

    private func apply(_ next: JarvisBadgeCounts) {
        counts = next
        defaults.set(
            try? JSONEncoder().encode(Saved(account: account, mailbox: mailbox, counts: next, chat: chat)),
            forKey: Self.key)
        if next.total != shown { reapply() }
    }

    /// A failed, dropped or cut-short read keeps the last figure.
    public func countTasks(
        calendar: Calendar, now: Date = Date(), fetching: Bool = true,
        read: @MainActor () async -> JarvisResolved<VaultTaskList>
    ) async {
        let ticket = begin(\.tasks, fetching: fetching)
        let result = await read()
        guard !result.superseded, let list = result.value else { return }
        finish(ticket, with: JarvisBadgeCounts.tasksDue(list, at: now, calendar: calendar))
    }

    /// Every listed project counts. One without any report keeps the last figure, so a failed read never lowers it.
    /// Saved verdicts are taken out once every report is in, so one saved while they loaded counts too.
    public func countFactory(
        fetching: Bool = true,
        projects: @MainActor () async -> JarvisResolved<[FactoryProject]>,
        report: @MainActor (String) async -> JarvisResolved<FactoryOverview>,
        answering: @MainActor (FactoryOverview) -> FactoryOverview
    ) async {
        let ticket = begin(\.factory, fetching: fetching)
        let listed = await projects()
        guard !listed.superseded else { return }
        guard let projects = listed.value else {
            if isCurrent(ticket), let error = listed.error, JarvisReadFailure.confirmsLoss(error) {
                withdraw(\.factory, for: ticket.account)
            }
            return
        }
        var reports: [FactoryOverview] = []
        for project in projects {
            let read = await report(project.id)
            guard !read.superseded, let value = read.value else { return }
            reports.append(value)
        }
        finish(ticket, with: JarvisBadgeCounts.needsDan(reports.map { answering($0.separatingTests()) }))
    }
}

/// Writes the Home Screen icon's figure one write at a time, so an older figure never lands after a newer one. A write
/// iPhone refuses is noted; the next change or return writes again.
@MainActor
public final class JarvisBadgeIcon {
    public private(set) var failed = false
    private let write: @MainActor (Int) async -> Bool
    private var next: Int?
    private var writing: Task<Void, Never>?

    public init(write: @escaping @MainActor (Int) async -> Bool) {
        self.write = write
    }

    public func show(_ total: Int) {
        next = total
        guard writing == nil else { return }
        writing = Task {
            while let total = next {
                next = nil
                failed = !(await write(total))
            }
            writing = nil
        }
    }

    /// Returns once nothing is left to write, so a background wake does not end before its figure is written.
    public func settle() async {
        await writing?.value
    }
}

public extension JarvisRepository {
    /// The copy on the phone as it is; a request is made only when a write has dropped it or none was ever read.
    func cachedOrResolved() async -> JarvisResolved<Value> {
        if let value = await cachedValue() { return JarvisResolved(value: value, error: nil) }
        return await resolve()
    }
}
