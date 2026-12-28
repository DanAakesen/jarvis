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
    /// Labelled for a test the delivery overview does not offer: deferred, blocked or not deployed.
    public let isHeldTest: Bool
    /// What a delivery report at least as new as the board says about the issue; it outranks the labels.
    public let reportTone: FactoryOverviewTone?

    public init(
        column: FactoryBoardColumnID, card: FactoryBoardCard, heldTests: Set<Int> = [],
        reportTone: FactoryOverviewTone? = nil
    ) {
        self.column = column
        self.card = card
        self.reportTone = reportTone
        isHeldTest = reportTone == nil && heldTests.contains(card.issue.number) && FactoryAwaitingTest.marks(card.issue)
    }

    public var id: Int { card.issue.number }
    /// Waiting for the owner's test (blue), as opposed to a decision (red).
    public var isAwaitingTest: Bool {
        if let reportTone { return reportTone == .test }
        return !isHeldTest && FactoryAwaitingTest.marks(card.issue)
    }
    public var needsYou: Bool {
        if let reportTone { return reportTone == .needsDan || reportTone == .test }
        return !isHeldTest && (column == .needsDan || isAwaitingTest)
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

    /// Whether the card is on the line: in progress or in review. The Floor's "On the line" figure and its
    /// Running list both use this one rule.
    public var isOnTheLine: Bool { !isAwaitingTest && (column == .inProgress || column == .inReview) }
}

/// The four figures on the Floor, derived from the board the app already has. Cost and token totals and the
/// number of deployments are not on the board, so they are not part of it.
public struct FactoryFloorSummary: Equatable, Sendable {
    public let running: Int
    public let coding: Int
    /// Decisions and tests together: everything that waits for the owner.
    public let needsYou: Int
    public let failing: Int
    public let mergedToday: Int
    /// The part of `needsYou` that waits for a test rather than a decision.
    public var tests = 0

    public var decisions: Int { needsYou - tests }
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

    /// Every card in the board's column order, for the Board.
    public static func boardRows(
        from board: FactoryBoard,
        search: String = "",
        agent: FactoryAgent? = nil,
        state: FactoryTaskState? = nil
    ) -> [FactoryFloorRow] {
        filtered(board, search: search, agent: agent, state: state)
    }
    /// Cards that need the owner first, then the ones in progress or review, furthest along first.
    public static func floorRows(
        from board: FactoryBoard,
        search: String = "",
        agent: FactoryAgent? = nil,
        state: FactoryTaskState? = nil,
        heldTests: Set<Int> = []
    ) -> (needsYou: [FactoryFloorRow], running: [FactoryFloorRow]) {
        let rows = filtered(board, search: search, agent: agent, state: state, heldTests: heldTests)
        let needs = rows.filter(\.needsYou)
        let running = rows.filter(\.isOnTheLine)
        return (needs, running.sorted(by: furtherAlong))
    }

    /// Every card that has a task behind it, needs-you first, then by progress.
    public static func taskRows(
        from board: FactoryBoard,
        search: String = "",
        agent: FactoryAgent? = nil,
        state: FactoryTaskState? = nil
    ) -> [FactoryFloorRow] {
        let rows = filtered(board, search: search, agent: agent, state: state).filter { $0.card.task != nil }
        let needs = rows.filter(\.needsYou)
        let rest = rows.filter { !$0.needsYou }.sorted(by: furtherAlong)
        return needs + rest
    }

    public static func summary(
        from board: FactoryBoard, now: Date = Date(), calendar: Calendar = .current, heldTests: Set<Int> = []
    ) -> FactoryFloorSummary {
        let rows = board.columns.flatMap { column in
            column.cards.map { FactoryFloorRow(column: column.id, card: $0, heldTests: heldTests) }
        }
        let running = rows.filter(\.isOnTheLine)
        let needs = rows.filter(\.needsYou)
        // Counted over every open card: a technical failure that needs no decision is still failing, also on a card
        // waiting for a test. A crash counts only while the task is stopped on it, so a restarted task does not, and
        // is history once the card waits for a test.
        let failing = rows.filter {
            guard $0.column != .done, $0.card.task?.state != .cancelled else { return false }
            return $0.checks == .failed || (!FactoryAwaitingTest.marks($0.card.issue) && $0.card.task?.state == .needsAttention
                && $0.card.task?.latestSessionEndReason == FactorySessionEndReason.crashed.rawValue)
        }
        // The board carries no merged flag, so a done card counts only when a pull request is linked to it and
        // its task was not cancelled; an issue closed by hand does not.
        let merged = rows.filter {
            $0.column == .done && $0.card.pr != nil && $0.card.task?.state != .cancelled
                && closedToday($0.card.issue.closedAt, now: now, calendar: calendar)
        }
        return FactoryFloorSummary(
            running: running.count,
            coding: running.filter { $0.card.pr == nil }.count,
            needsYou: needs.count,
            failing: failing.count,
            mergedToday: merged.count,
            tests: needs.filter(\.isAwaitingTest).count
        )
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

    /// The number of cards in each board column, in the board's order, for the count strip.
    public static func columnCounts(_ board: FactoryBoard) -> [(column: FactoryBoardColumnID, count: Int)] {
        let rows = filtered(board, search: "", agent: nil, state: nil)
        return JarvisFactoryPresentation.boardColumnOrder.map { id in
            (id, rows.filter { $0.column == id }.count)
        }
    }

    private static func filtered(
        _ board: FactoryBoard, search: String, agent: FactoryAgent?, state: FactoryTaskState?,
        heldTests: Set<Int> = []
    ) -> [FactoryFloorRow] {
        JarvisFactoryPresentation.cards(from: board, segment: .floor, search: search, agent: agent, state: state)
            .map { FactoryFloorRow(column: $0.column, card: $0.card, heldTests: heldTests) }
    }

    private static func furtherAlong(_ left: FactoryFloorRow, _ right: FactoryFloorRow) -> Bool {
        left.progress != right.progress ? left.progress > right.progress : left.id < right.id
    }

    private static func closedToday(_ value: String?, now: Date, calendar: Calendar) -> Bool {
        guard let value else { return false }
        let plain = ISO8601DateFormatter()
        let fractional = ISO8601DateFormatter()
        fractional.formatOptions.insert(.withFractionalSeconds)
        guard let date = plain.date(from: value) ?? fractional.date(from: value) else { return false }
        return calendar.isDate(date, inSameDayAs: now)
    }
}
