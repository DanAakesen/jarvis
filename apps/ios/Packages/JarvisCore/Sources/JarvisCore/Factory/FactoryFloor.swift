import Foundation

/// The result of a pull request's checks as the Factory screens show it.
public enum FactoryChecksOutcome: Equatable, Sendable {
    case none, pending, passed, failed

    public init(_ raw: String?) {
        switch raw?.lowercased() {
        case "success", "successful", "passed", "passing", "completed": self = .passed
        case "failure", "failed", "failing", "error": self = .failed
        case "none", nil: self = .none
        default: self = .pending
        }
    }
}

/// What a Floor row says is happening now, in the order the Floor cares about it.
public enum FactoryRowNote: Equatable, Sendable {
    case checksFailed
    case checksPassed
    case checksPending
    case sessionCrashed
    case sessionExpired
    case noPullRequest
    /// A pull request exists but reports no checks yet.
    case pullRequestOpen
    /// The agent's own words from the task.
    case activity(String)
    case needsYou
    case awaitingTest
}

public struct FactoryFloorRow: Identifiable, Equatable, Sendable {
    public let column: FactoryBoardColumnID
    public let card: FactoryBoardCard
    /// What a delivery report built after the issue last changed says about it; it outranks the labels.
    public let reportTone: FactoryOverviewTone?

    public init(column: FactoryBoardColumnID, card: FactoryBoardCard, reportTone: FactoryOverviewTone? = nil) {
        self.column = column
        self.card = card
        self.reportTone = reportTone
    }

    public var id: Int { card.issue.number }
    /// Waiting for the owner's test (blue), as opposed to a decision (red).
    public var isAwaitingTest: Bool { reportTone.map { $0 == .test } ?? FactoryAwaitingTest.marks(card.issue) }
    public var needsYou: Bool {
        reportTone.map { $0 == .needsDan || $0 == .test } ?? (column == .needsDan || isAwaitingTest)
    }
    public var needsDecision: Bool { needsYou && !isAwaitingTest }
    public var checks: FactoryChecksOutcome { FactoryChecksOutcome(card.pr?.checks) }

    /// How far a task has got: review beats progress, then no pull request, an open one, running checks and
    /// passing checks. A larger number is further along.
    public var progress: Int {
        var value = column == .inReview ? 10 : 0
        guard let pr = card.pr else { return value }
        value += pr.draft ? 1 : 2
        switch checks {
        case .none: break
        case .failed: value += 1
        case .pending: value += 2
        case .passed: value += 3
        }
        return value
    }

    public var note: FactoryRowNote {
        if isAwaitingTest { return checks == .failed ? .checksFailed : .awaitingTest }
        let activity = card.task?.activity?.trimmingCharacters(in: .whitespacesAndNewlines)
        if needsYou {
            if checks == .failed { return .checksFailed }
            let ended = card.task?.latestSessionEndReason ?? ""
            if ended == FactorySessionEndReason.crashed.rawValue { return .sessionCrashed }
            if ended == FactorySessionEndReason.idleExpired.rawValue { return .sessionExpired }
            if let activity, !activity.isEmpty { return .activity(activity) }
            return .needsYou
        }
        if card.pr == nil {
            if let activity, !activity.isEmpty { return .activity(activity) }
            return .noPullRequest
        }
        switch checks {
        case .passed: return .checksPassed
        case .failed: return .checksFailed
        case .pending:
            if let activity, !activity.isEmpty { return .activity(activity) }
            return .checksPending
        case .none:
            if let activity, !activity.isEmpty { return .activity(activity) }
            return .pullRequestOpen
        }
    }
}

/// Which project a New task draft starts in when the card opens. A kept draft never silently stays on a project
/// the owner has since left in the menu: it moves to the selected project and the card says so.
public enum FactoryDraftProject {
    public static func resolve(
        draftProjectID: String,
        selectedProjectID: String,
        availableIDs: [String],
        hasWords: Bool
    ) -> (projectID: String, wasReset: Bool) {
        let draftIsValid = availableIDs.contains(draftProjectID)
        guard availableIDs.contains(selectedProjectID) else {
            return (draftIsValid ? draftProjectID : availableIDs.first ?? "", false)
        }
        if draftProjectID == selectedProjectID { return (draftProjectID, false) }
        return (selectedProjectID, draftIsValid && hasWords)
    }
}

/// The Board's named sections. Decisions and tests are apart, so no count mixes them.
public enum FactoryBoardSectionID: String, CaseIterable, Sendable {
    case decisions, tests, inProgress, inReview, ready, backlog, done
}

public extension FactoryBoard {
    /// Cards the delivery report does not list: closed ones older than its window, and those a long list left out
    /// (#2761). Matched by issue number within the report's project; the report stays the authority on counts.
    func beyond(_ report: FactoryOverview, search: String = "") -> (open: [FactoryFloorRow], done: [FactoryFloorRow]) {
        guard project.id == report.project.id else { return ([], []) }
        var seen = Set(report.items.map(\.issue.number))
        let rows = FactoryFloor.rows(from: self, report: nil, search: search).filter { seen.insert($0.id).inserted }
        let done = rows.filter { $0.column == .done }
            .sorted { ($0.card.issue.closedAt ?? "") > ($1.card.issue.closedAt ?? "") }
        return (rows.filter { $0.column != .done }, done)
    }
}

public extension FactoryOverviewCopy {
    /// The groups with work, and Done always, so earlier closed work stays reachable.
    static func shownGroups(_ report: FactoryOverview) -> [FactoryOverviewTone] {
        groups.filter { $0 == .done || report.count(of: $0) > 0 }
    }
}

public enum FactoryFloor {
    /// Every card, with what waits for Dan placed by the delivery report when it was built after the issue last
    /// changed, so a decision answered since an older board is not still drawn as one and a held test is not counted.
    /// An issue changed since the report keeps what its labels say.
    public static func rows(
        from board: FactoryBoard, report: FactoryOverview?,
        search: String = "", agent: FactoryAgent? = nil, state: FactoryTaskState? = nil
    ) -> [FactoryFloorRow] {
        let checked = report.flatMap { FactoryOverviewTime.date($0.generatedAt) }
        let tones = Dictionary(
            (report?.items ?? []).map { ($0.issue.number, $0.tone) }, uniquingKeysWith: { first, _ in first })
        return filtered(board, search: search, agent: agent, state: nil).map { row in
            guard let tone = tones[row.id], let checked,
                  let changed = FactoryOverviewTime.date(row.card.issue.updatedAt), checked >= changed,
                  tone == .needsDan || tone == .test || row.column == .needsDan else { return row }
            return FactoryFloorRow(column: column(row.column, reported: tone), card: row.card, reportTone: tone)
        }
        .filter { row in
            state.map { !row.isAwaitingTest && row.card.task?.state == $0 } ?? true
        }
    }

    /// The non-empty sections in order. A held test waits in Backlog: it is neither a decision nor a test.
    public static func sections(_ rows: [FactoryFloorRow]) -> [(id: FactoryBoardSectionID, rows: [FactoryFloorRow])] {
        let grouped = Dictionary(grouping: rows) { row -> FactoryBoardSectionID in
            switch row.column {
            case .needsDan: row.isAwaitingTest ? .tests : row.needsDecision ? .decisions : .backlog
            case .inProgress: .inProgress
            case .inReview: .inReview
            case .ready: .ready
            case .backlog: .backlog
            case .done: .done
            }
        }
        return FactoryBoardSectionID.allCases.compactMap { id in grouped[id].map { (id, $0) } }
    }

    private static func column(
        _ column: FactoryBoardColumnID, reported tone: FactoryOverviewTone
    ) -> FactoryBoardColumnID {
        switch tone {
        case .needsDan, .test: .needsDan
        case .working: column == .inReview || column == .done ? column : .inProgress
        case .queued: column == .needsDan ? .backlog : column
        case .done: .done
        }
    }

    /// Every card that has a task behind it, needs-you first, then by progress.
    public static func taskRows(
        from board: FactoryBoard,
        report: FactoryOverview? = nil,
        search: String = "",
        agent: FactoryAgent? = nil,
        state: FactoryTaskState? = nil
    ) -> [FactoryFloorRow] {
        let rows = rows(from: board, report: report, search: search, agent: agent, state: state)
            .filter { $0.card.task != nil }
        // Decisions before tests, then the rest by progress.
        let needs = rows.filter(\.needsDecision) + rows.filter(\.isAwaitingTest)
        let rest = rows.filter { !$0.needsYou }.sorted(by: furtherAlong)
        return needs + rest
    }

    /// How many of the rows each agent has, for the agent chips.
    public static func agentCounts(_ rows: [FactoryFloorRow]) -> [(agent: FactoryAgent, count: Int)] {
        FactoryAgent.allCases.map { agent in
            (agent, rows.filter { agentOf($0.card) == agent }.count)
        }
    }

    public static func agentOf(_ card: FactoryBoardCard) -> FactoryAgent? {
        card.task?.agent ?? FactoryAgent(rawValue: card.issue.worker?.lowercased() ?? "")
    }

    private static func filtered(
        _ board: FactoryBoard, search: String, agent: FactoryAgent?, state: FactoryTaskState?
    ) -> [FactoryFloorRow] {
        JarvisFactoryPresentation.cards(from: board, segment: .floor, search: search, agent: agent, state: state)
            .map { FactoryFloorRow(column: $0.column, card: $0.card) }
    }

    private static func furtherAlong(_ left: FactoryFloorRow, _ right: FactoryFloorRow) -> Bool {
        left.progress != right.progress ? left.progress > right.progress : left.id < right.id
    }
}
