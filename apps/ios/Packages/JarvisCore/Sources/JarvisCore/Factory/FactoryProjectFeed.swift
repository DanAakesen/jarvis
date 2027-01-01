import Foundation

/// What the Factory may say about the age of one project's figures.
public enum FactoryReadState: Equatable, Sendable {
    /// Nothing to show yet; a read is owed or running.
    case loading
    /// The read failed and there is no copy.
    case unavailable
    /// An older copy while a newer read is owed or running.
    case updating
    /// Read since the latest reason to read.
    case current
    /// Read since then, but the server could not recheck everything.
    case partial
    /// The newest read failed, so this is an older copy.
    case lastAvailable
}

/// Where the row of a task Dan asked to see stands.
public enum FactoryTaskRowState: Equatable, Sendable {
    case waiting
    case ready
    /// The read made for it answered without it, or failed.
    case gone
}

/// One project's delivery report and board, the newest reasons to read them and which copy is on screen. One read
/// runs at a time, an older answer never replaces a newer one, and only a reason Dan gave (opening, returning, pulling)
/// shows as updating; event-driven reads happen quietly behind what is shown.
public struct FactoryProjectFeed: Equatable, Sendable {
    public private(set) var overview: FactoryOverview?
    public private(set) var board: FactoryBoard?
    public private(set) var wantsBoard = false
    public private(set) var isReading = false
    private var failures = 0
    /// Counts stale answers in a row; one Dan asked for counts twice, so it shows at once.
    private var staleReads = 0
    private var hasRead = false
    private var requiredSince: Date?
    private var quietSince: Date?
    private var attemptedFor: Date?
    private var finishedFor: Date?
    private var confirmedFor: Date?
    private var revisitedSince: Date?
    /// The latest copy offered was built before the one shown.
    private var reportRejected = false
    private var boardRejected = false
    /// A check beside the page's own reads failed since the last read that succeeded.
    private var checkFailed = false
    /// The server last said this project changed then.
    private var changedAt: Date?
    /// The server's last report was an earlier reading; a fresh one follows.
    public private(set) var lastAnswerStale = false

    public init() {}

    /// Keep a temporary failure beside the usable parts of the page, but never retain data
    /// the server has withdrawn. The read ticket still has to finish as usual.
    public mutating func failedRead(_ error: any Error, boardOnly: Bool) {
        guard JarvisReadFailure.withdrawsValue(error) else { return }
        if !boardOnly { overview = nil }
        board = nil
        hasRead = false
    }

    /// A new reason to read: the Factory opened or came to the front, Dan acted, or (`quiet`) GitHub changed. `board`
    /// asks for the board too, only while it is on screen.
    public mutating func require(since date: Date, board: Bool = false, quiet: Bool = false) {
        if quiet {
            quietSince = quietSince.map { max($0, date) } ?? date
        } else if requiredSince.map({ date > $0 }) ?? true {
            requiredSince = date
            failures = 0
        }
        wantsBoard = board
    }

    /// Dan came back or opened the project: read what is older than `date` behind what is shown. A read that finds the
    /// kept copy recent enough asks the server nothing, and one that was dropped from the phone is fetched again. The
    /// same visit asking twice changes nothing. An earlier reading the server gave while busy (`stale`) is checked
    /// once more, in case its event was missed.
    public mutating func revisit(since date: Date, board: Bool = false, now: Date = Date()) {
        guard revisitedSince != date else {
            wantsBoard = board
            return
        }
        require(since: overview?.stale == true ? max(date, now) : date, board: board, quiet: true)
        if !isReading { attemptedFor = nil }
        revisitedSince = date
    }

    /// The board came on screen: read it for the current reasons without asking for the report again.
    public mutating func showBoard() {
        guard !wantsBoard else { return }
        wantsBoard = true
        attemptedFor = nil
        // Owed again, so a board that cannot be read says so instead of loading forever.
        confirmedFor = nil
    }

    public mutating func hideBoard() { wantsBoard = false }

    /// The moment the next read must be at or after. Nil while one runs or nothing is owed; a failed read is only
    /// repeated for a new reason.
    public mutating func beginRead() -> Date? {
        guard !isReading, let required = [requiredSince, quietSince].compactMap({ $0 }).max(),
              attemptedFor.map({ $0 < required }) ?? true else { return nil }
        isReading = true
        attemptedFor = required
        reportRejected = false
        boardRejected = false
        return required
    }

    public mutating func finishRead(succeeded: Bool) {
        // Whether this is the read that answers something he asked for.
        let asked = isOwed && requiredSince.map { required in attemptedFor.map { $0 >= required } ?? false } == true
        // A read that only brought an older copy confirms nothing about what is shown.
        let succeeded = succeeded && !reportRejected && !(wantsBoard && boardRejected)
        isReading = false
        finishedFor = attemptedFor
        failures = succeeded ? 0 : failures + 1
        guard succeeded else { return }
        confirmedFor = attemptedFor
        hasRead = true
        checkFailed = false
        staleReads = isStale ? staleReads + (asked ? 2 : 1) : 0
    }

    /// The read covering a reason given at `date` has finished, whatever later changes still have to be read.
    public func hasAnswered(since date: Date) -> Bool { finishedFor.map { $0 >= date } ?? false }

    /// As `hasAnswered`, but only for a read that succeeded.
    public func hasSucceeded(since date: Date) -> Bool { confirmedFor.map { $0 >= date } ?? false }

    /// A read already running when he asked at `since` says nothing about the row; only one made for that moment does.
    public func taskRow(_ taskID: String, since: Date) -> FactoryTaskRowState {
        if board?.holds(taskID: taskID) == true { return .ready }
        return hasAnswered(since: since) ? .gone : .waiting
    }

    /// Whether the running read failing is worth saying: Dan asked for it, or the one before failed too.
    public var failureWouldShow: Bool { isOwed || failures > 0 }

    /// A read has answered at least once, so what is shown is a confirmed report and not only a kept copy.
    public var hasConfirmed: Bool { hasRead }

    /// The server said this project changed; the read for it may come later.
    public mutating func noteChange(at date: Date) { changedAt = changedAt.map { max($0, date) } ?? date }

    /// The report only while a read that succeeded covers every reason and change known. A kept copy, or one a change
    /// or a failed read has overtaken, is no proof of how things stand now.
    public var provenReport: FactoryOverview? {
        guard !checkFailed, let latest = [requiredSince, quietSince, changedAt].compactMap({ $0 }).max(),
              hasSucceeded(since: latest) else { return nil }
        return report
    }

    /// False when the value was built before the one already shown.
    @discardableResult
    public mutating func accept(_ value: FactoryOverview) -> Bool {
        lastAnswerStale = value.stale
        reportRejected = Self.isOlder(value.generatedAt, than: overview?.generatedAt)
        if reportRejected { return false }
        overview = value.keepingFeedback(of: overview)
        return true
    }

    @discardableResult
    public mutating func accept(_ value: FactoryBoard) -> Bool {
        boardRejected = Self.isOlder(value.fetchedAt, than: board?.fetchedAt)
        if boardRejected { return false }
        board = value
        return true
    }

    /// A copy from a read made beside the page's own, for what a visit kept: it is taken in and leaves the running or
    /// owed read alone. False when it is older than the one shown.
    @discardableResult
    public mutating func acceptChecked(_ value: FactoryOverview) -> Bool {
        guard !Self.isOlder(value.generatedAt, than: overview?.generatedAt) else { return false }
        overview = value.keepingFeedback(of: overview)
        return true
    }

    @discardableResult
    public mutating func acceptChecked(_ value: FactoryBoard) -> Bool {
        guard !Self.isOlder(value.fetchedAt, than: board?.fetchedAt) else { return false }
        board = value
        return true
    }

    /// Settles such a read once every part it needed has answered or failed; `succeeded` only when all answered. A
    /// part still missing keeps the failure, and so Retry, until it arrives.
    public mutating func finishCheck(succeeded: Bool) {
        checkFailed = !succeeded
        if (report == nil && board == nil) || (wantsBoard && board == nil) {
            if !succeeded { failures = max(failures, 1) }
            return
        }
        guard succeeded else { return }
        hasRead = true
        if !isOwed { failures = 0 }
    }

    /// The report with tests told apart from decisions. An older server needs the board's labels, so without them
    /// nothing is counted rather than a test being counted as a decision.
    public var report: FactoryOverview? {
        guard let overview, overview.namesTests || board != nil else { return nil }
        return overview.separatingTests(board)
    }

    /// One failed or stale background read changes nothing Dan sees; one he asked for, or two in a row, does.
    public var state: FactoryReadState {
        guard report != nil || board != nil else { return failures > 0 && !isReading ? .unavailable : .loading }
        // A copy never confirmed here, or a board that never came, says at once that reading failed.
        if failures > 0 && !isReading && (!hasRead || (wantsBoard && board == nil)) { return .lastAvailable }
        if isOwed { return failures > 0 ? .lastAvailable : .updating }
        if failures > 1 { return .lastAvailable }
        return isStale && staleReads > 1 ? .partial : .current
    }

    private var isOwed: Bool {
        requiredSince.map { required in confirmedFor.map { $0 < required } ?? true } ?? false
    }

    /// A board read while the project was open says nothing about its card afterwards.
    private var isStale: Bool { report?.stale == true || (wantsBoard && board?.stale == true) }

    /// When the figures on screen were checked: the older of the copies being kept current.
    public var checkedAt: Date? {
        [overview?.generatedAt, wantsBoard || overview == nil ? board?.fetchedAt : nil]
            .compactMap { $0.flatMap(FactoryOverviewTime.date) }.min()
    }

    private static func isOlder(_ value: String, than current: String?) -> Bool {
        guard let new = FactoryOverviewTime.date(value),
              let old = current.flatMap(FactoryOverviewTime.date) else { return false }
        return new < old
    }
}

public extension FactoryOverview {
    /// The copy kept on disk has no feedback; the same report already read keeps it.
    func keepingFeedback(of current: FactoryOverview?) -> FactoryOverview {
        guard let current, current.generatedAt == generatedAt else { return self }
        var result = self
        for index in result.items.indices where result.items[index].feedbackWithheld == true {
            let number = result.items[index].issue.number
            if let known = current.items.first(where: { $0.issue.number == number })?.testFeedback {
                result.items[index].testFeedback = known
            }
        }
        return result
    }

    /// A kept copy that left feedback out; asking the server gives it back.
    var withholdsFeedback: Bool { items.contains { $0.feedbackWithheld == true && $0.testFeedback == nil } }
}

/// Where Dan is in the Factory, kept while he is elsewhere so a return finds the same project, tab and open rows.
public struct FactoryViewContext: Equatable, Sendable {
    /// Nil shows every project.
    public private(set) var projectID: String?
    public var segment: FactorySegment = .floor
    public var expandedGroups: Set<FactoryOverviewTone> = Self.attentionGroups
    /// Which queued sections are open; the single Queued group is open when any is.
    public var expandedQueue: Set<FactoryQueueSection> = []
    /// Dan asked under Done for closed work older than the report's window.
    public var showsEarlier = false
    /// Dan asked for the issues a long list left out.
    public var showsUnlisted = false
    /// Release days Dan opened or closed, against the newest one being open.
    public var toggledDays: Set<String> = []
    /// The releases, commits, pull requests and runs under the timeline.
    public var showsHistory = false
    public var expandedIssue: Int?
    public var expandedTaskID: String?
    /// The device chip picked under To test.
    public var testDevice: FactoryDevice?
    /// What Home or a widget asked for, until another project is opened.
    public private(set) var focus: FactoryWorkFocus?
    /// An item from a release that only the Board lists; its row leads the part that holds it.
    public var revealedIssue: Int?

    private static let attentionGroups: Set<FactoryOverviewTone> = [.needsDan, .test]

    public init() {}

    public mutating func open(_ projectID: String) {
        guard projectID != self.projectID else { return }
        self = FactoryViewContext()
        self.projectID = projectID
    }

    public mutating func showProjects() {
        self = FactoryViewContext()
    }

    /// Overview of a project with one item asked for from a release, whichever part turns out to hold it.
    public mutating func reveal(_ issue: Int, in projectID: String) {
        open(projectID)
        segment = .floor
        focus = nil
        testDevice = nil
        expandedIssue = issue
        revealedIssue = issue
    }

    /// Opens the requested group of one project, with the named item first and open. Without a project it keeps the
    /// open one, else takes the first listed.
    public mutating func apply(_ focus: FactoryWorkFocus, listed: [String]) {
        guard let project = focus.projectID ?? projectID ?? listed.first else { return }
        open(project)
        segment = .floor
        self.focus = focus
        revealedIssue = nil
        expandedGroups = [focus.tone]
        expandedQueue = focus.tone == .queued ? Set(FactoryQueueSection.allCases) : []
        expandedIssue = focus.issue
        testDevice = nil
    }

    /// Opens or folds one queued section, or with nil the single Queued group.
    public mutating func toggleQueue(_ section: FactoryQueueSection?) {
        if let section {
            expandedQueue.formSymmetricDifference([section])
        } else {
            expandedQueue = expandedQueue.isEmpty ? Set(FactoryQueueSection.allCases) : []
        }
    }

    /// A card's device line or newest test: that project's Overview with To test open, filtered and on the item.
    public mutating func openTests(_ projectID: String, device: FactoryDevice? = nil, issue: Int? = nil) {
        open(projectID)
        segment = .floor
        testDevice = device
        expandedGroups.insert(.test)
        expandedIssue = issue
    }

    public mutating func showTask(_ taskID: String, projectID: String?) {
        if let projectID { open(projectID) }
        segment = .tasks
        expandedTaskID = taskID
    }

    /// A project that is gone closes itself; one Home or a widget asked for is reported instead of swapped.
    public mutating func reconcile(listed: [String]) {
        if let projectID, focus == nil, !listed.contains(projectID) { showProjects() }
    }
}

public extension FactoryOverviewItem {
    /// The same search as the board: "#12" names an issue, anything else is part of the title or the device.
    func matches(_ search: String) -> Bool {
        let text = search.trimmingCharacters(in: .whitespacesAndNewlines)
        if text.isEmpty { return true }
        if text.hasPrefix("#") { return Int(text.dropFirst()) == issue.number }
        return issue.title.localizedCaseInsensitiveContains(text)
            || devices.contains { $0.label.localizedCaseInsensitiveContains(text) }
    }
}

public extension FactoryOverviewCopy {
    /// The kinds of work of one project, in the order the Factory shows them.
    static let groups: [FactoryOverviewTone] = [.needsDan, .test, .working, .queued, .done]

    static func group(_ tone: FactoryOverviewTone) -> String {
        tone == .working ? "In progress" : Self.tone(tone)
    }

    /// One project as VoiceOver says it: each kind with its count, never one combined total.
    static func spokenProject(
        _ name: String, report: FactoryOverview?, state: FactoryReadState, checked: String?
    ) -> String {
        var parts = [name]
        if let report {
            parts += [
                "\(report.count(of: .needsDan)) need you", "\(report.count(of: .test)) awaiting test",
                "\(report.count(of: .working)) in progress", "\(report.count(of: .queued)) queued",
            ]
        }
        if let status = Self.status(state, checked: checked) { parts.append(status) }
        return parts.joined(separator: ", ")
    }

    /// The words for a figure's age. A current figure names its check time only.
    static func status(_ state: FactoryReadState, checked: String?) -> String? {
        switch state {
        case .loading, .updating: "Updating"
        case .unavailable: "Unavailable"
        case .current: checked.map { "Checked \($0)" }
        case .partial: checked.map { "Not fully checked, \($0)" } ?? "Not fully checked"
        case .lastAvailable: checked.map { "Last available, \($0)" } ?? "Last available"
        }
    }

    /// The age of several projects at once: the least certain one decides.
    static func combined(_ states: [FactoryReadState]) -> FactoryReadState {
        let order: [FactoryReadState] = [.loading, .updating, .unavailable, .lastAvailable, .partial, .current]
        return order.first(where: states.contains) ?? .loading
    }
}
