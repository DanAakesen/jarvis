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

/// One project's delivery report and board, the newest reason to read them and which copy is on screen. One read
/// runs at a time, an older answer never replaces a newer one and a copy from before the latest reason to read is
/// never called current.
public struct FactoryProjectFeed: Equatable, Sendable {
    public private(set) var overview: FactoryOverview?
    public private(set) var board: FactoryBoard?
    public private(set) var wantsBoard = false
    public private(set) var isReading = false
    private var failed = false
    private var requiredSince: Date?
    private var attemptedFor: Date?
    private var confirmedFor: Date?

    public init() {}

    /// A new reason to read: the Factory opened or came to the front, Dan acted or GitHub changed. `board` asks for
    /// the board too, for the open project only.
    public mutating func require(since date: Date, board: Bool = false) {
        requiredSince = requiredSince.map { max($0, date) } ?? date
        wantsBoard = board
    }

    /// The moment the next read must be at or after. Nil while one runs or nothing is owed; a failed read is only
    /// repeated for a new reason.
    public mutating func beginRead() -> Date? {
        guard !isReading, let required = requiredSince, attemptedFor.map({ $0 < required }) ?? true else { return nil }
        isReading = true
        attemptedFor = required
        return required
    }

    public mutating func finishRead(succeeded: Bool) {
        isReading = false
        failed = !succeeded
        if succeeded { confirmedFor = attemptedFor }
    }

    public mutating func accept(_ value: FactoryOverview) {
        if Self.isOlder(value.generatedAt, than: overview?.generatedAt) { return }
        overview = value
    }

    public mutating func accept(_ value: FactoryBoard) {
        if Self.isOlder(value.fetchedAt, than: board?.fetchedAt) { return }
        board = value
    }

    /// The report with tests told apart from decisions. An older server needs the board's labels, so without them
    /// nothing is counted rather than a test being counted as a decision.
    public var report: FactoryOverview? {
        guard let overview, overview.namesTests || board != nil else { return nil }
        return overview.separatingTests(board)
    }

    public var state: FactoryReadState {
        guard report != nil || board != nil else { return failed && !isReading ? .unavailable : .loading }
        if failed && !isReading { return .lastAvailable }
        if requiredSince != confirmedFor { return .updating }
        // A board read while the project was open says nothing about its card afterwards.
        return report?.stale == true || (wantsBoard && board?.stale == true) ? .partial : .current
    }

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

/// Where Dan is in the Factory, kept while he is elsewhere so a return finds the same project, tab and open rows.
public struct FactoryViewContext: Equatable, Sendable {
    /// Nil shows every project.
    public private(set) var projectID: String?
    public var segment: FactorySegment = .floor
    public var expandedGroups: Set<FactoryOverviewTone> = Self.attentionGroups
    public var expandedSections: Set<FactoryBoardSectionID> = Self.attentionSections
    public var expandedIssue: Int?
    public var expandedTaskID: String?
    /// What Home or a widget asked for, until another project is opened.
    public private(set) var focus: FactoryWorkFocus?

    private static let attentionGroups: Set<FactoryOverviewTone> = [.needsDan, .test]
    private static let attentionSections: Set<FactoryBoardSectionID> = [.decisions, .tests]

    public init() {}

    public mutating func open(_ projectID: String) {
        guard projectID != self.projectID else { return }
        self = FactoryViewContext()
        self.projectID = projectID
    }

    public mutating func showProjects() {
        self = FactoryViewContext()
    }

    /// Opens the requested group of one project, with the named item first and open. Without a project it keeps the
    /// open one, else takes the first listed.
    public mutating func apply(_ focus: FactoryWorkFocus, listed: [String]) {
        guard let project = focus.projectID ?? projectID ?? listed.first else { return }
        open(project)
        segment = .floor
        self.focus = focus
        expandedGroups = [focus.tone]
        expandedIssue = focus.issue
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
    /// The same search as the board: "#12" names an issue, anything else is part of the title.
    func matches(_ search: String) -> Bool {
        let text = search.trimmingCharacters(in: .whitespacesAndNewlines)
        if text.isEmpty { return true }
        if text.hasPrefix("#") { return Int(text.dropFirst()) == issue.number }
        return issue.title.localizedCaseInsensitiveContains(text)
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
