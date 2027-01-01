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

public extension JarvisBadgeCounts {
    /// The page each figure is acted on. Every part belongs to exactly one, so the pages' figures add up to the icon's.
    func count(on destination: JarvisDestination) -> Int {
        switch destination {
        case .today: messages ?? 0
        case .chat: chat ?? 0
        case .mail: mail ?? 0
        case .notes: tasks ?? 0
        case .softwareFactory: factory ?? 0
        default: 0
        }
    }

    /// Several pages together, such as those More lists.
    func count(on destinations: [JarvisDestination]) -> Int {
        destinations.reduce(0) { $0 + count(on: $1) }
    }

    /// What VoiceOver says after a page's name, in full; nil when nothing waits there.
    func spoken(on destination: JarvisDestination) -> String? {
        let count = count(on: destination)
        guard count > 0 else { return nil }
        let isOne = count == 1
        return switch destination {
        case .today: "\(count) new \(isOne ? "message" : "messages")"
        case .chat: "\(count) unread \(isOne ? "reply" : "replies")"
        case .mail: "\(count) unread"
        case .notes: "\(count) \(isOne ? "task" : "tasks") due or overdue"
        case .softwareFactory: "\(count) \(isOne ? "needs" : "need") you"
        default: nil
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
    /// The sign-in whose gaps and named replies are being read.
    @ObservationIgnored private var filling: String?

    /// How much one pass may read beyond the latest page: older pages of 100, then single replies by ID.
    public static let chatCatchUpPages = 4
    public static let chatLookups = 10

    private struct Saved: Codable {
        var account: String
        var mailbox: String?
        var counts: JarvisBadgeCounts
        var unreadChat: JarvisChatUnread?
        /// Build 459's Chat state, read once and never written. Remove when no phone runs that build.
        var chat: JarvisChatUnread.Build459?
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
            chat = saved.unreadChat ?? saved.chat.map(JarvisChatUnread.init) ?? JarvisChatUnread()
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
        chat = JarvisChatUnread(since: Date())
        arrivals = [:]
        apply(JarvisBadgeCounts())
    }

    /// A latest History page read with this sign-in. What it does not hold is read afterwards, a bounded amount at a
    /// time; the rest waits for the next read.
    public func observeChat(
        _ latest: ChatHistoryPage, for account: String, from source: JarvisChatHistorySource
    ) async {
        guard account == self.account else { return }
        if !chat.askedAlerts {
            let waiting = await source.waitingAlerts()
            guard account == self.account else { return }
            updateChat(for: account) { chat in
                for reply in waiting where chat.since.map({ reply.deliveredAt >= $0 }) ?? true {
                    chat.name(reply.target)
                }
            }
        }
        updateChat(for: account) { $0.observeLatest(latest) }
        await fillChat(for: account, from: source)
    }

    /// Gaps, then named replies one by one. One pass runs at a time, and each step is saved, so the next read or a
    /// restart goes on from there. A failed read never holds up the ones behind it.
    private func fillChat(for account: String, from source: JarvisChatHistorySource) async {
        guard filling != account else { return }
        filling = account
        defer { if filling == account { filling = nil } }
        var pages = 0
        var failed = Set<Int64>()
        while pages < Self.chatCatchUpPages, let gap = chat.gaps.first(where: { !failed.contains($0.floor) }) {
            let page = await source.page(100, gap.cursor, nil)
            guard account == self.account else { return }
            pages += 1
            if let page {
                updateChat(for: account) { $0.observeOlder(page, in: gap) }
            } else {
                failed.insert(gap.floor)
                updateChat(for: account) { $0.postpone(gap) }
            }
        }
        var failures = 0
        for (id, sessionID) in chat.lookups(Self.chatLookups) {
            guard failures < 3 else { break }
            guard chat.named[id] != nil, let before = StoredMessageID.cursorIncluding(String(id)) else { continue }
            // Saved before the answer, so a read cut short goes on past it next time.
            updateChat(for: account) { $0.asked(id) }
            let page = await source.page(1, before, sessionID.isEmpty ? nil : sessionID)
            guard account == self.account else { return }
            guard let page else {
                failures += 1
                continue
            }
            updateChat(for: account) { $0.found(id, in: page) }
        }
    }

    /// Chat had these rows on screen.
    public func readChat(_ messageIDs: Set<String>, for account: String) {
        updateChat(for: account) { $0.show(Set(messageIDs.compactMap { Int64($0) })) }
    }

    /// An alert named a reply. The name is kept before History is asked, so a read already under way counts it too.
    /// The background wake, the foreground alert and the tap of one alert share one read, and a reply already counted
    /// or shown asks for nothing.
    public func chatArrived(_ target: JarvisReplyNotificationTarget, from source: JarvisChatHistorySource) async {
        let messageID = target.messageID
        if let running = arrivals[messageID] { return await running.value }
        guard let id = Int64(messageID), !chat.knows(id) else { return }
        let account = account
        updateChat(for: account) { $0.name(target) }
        let task = Task { [weak self] in
            if let page = await source.page(50, nil, nil) {
                await self?.observeChat(page, for: account, from: source)
            }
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
            try? JSONEncoder().encode(Saved(account: account, mailbox: mailbox, counts: next, unreadChat: chat)),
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
