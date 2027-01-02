import Foundation

/// An item opened from a release (#3005), kept until the Overview or the Board can show its row.
public struct FactoryIssueReveal: Equatable, Sendable {
    public enum Row: Equatable, Sendable {
        /// The Overview lists it in this group, and under Queued in this part of it.
        case listed(FactoryOverviewTone, queue: FactoryQueueSection? = nil)
        /// Only the Board has it: closed before the report's window, or left out of a long list.
        case beyond(FactoryFloorRow)
        /// Neither has it.
        case outside
        /// The Board could not be read, so it cannot be looked up.
        case unread
    }

    public struct Status: Equatable, Sendable {
        /// Nil while there is nothing to show yet.
        public let row: Row?
        /// A read made since the item was opened placed the row; otherwise it is only where it was last seen.
        public let isConfirmed: Bool
        /// The Board has to be read before the row is certain.
        public let needsBoard: Bool
        /// Nothing more is coming.
        public let isSettled: Bool
    }

    public let projectID: String
    /// The release's repository; the same number in another one is another issue.
    public let repo: String
    public let issue: Int
    /// Reads asked for from then on answer it.
    public let since: Date
    /// Nil until a Board read for it ended; false when it failed.
    public var boardRead: Bool?

    public init(projectID: String, repo: String, issue: Int, since: Date) {
        self.projectID = projectID
        self.repo = repo
        self.issue = issue
        self.since = since
    }

    /// `answered`: a report read made since the item was opened has finished; `confirmed`: it succeeded. A kept copy
    /// is shown meanwhile, and a failed read places nothing as current.
    public func status(report: FactoryOverview?, board: FactoryBoard?, answered: Bool, confirmed: Bool) -> Status {
        let report = report.flatMap { $0.project.repo == repo ? $0 : nil }
        let isCurrent = confirmed && report?.stale == false
        if let item = report?.items.first(where: { $0.issue.number == issue }) {
            return Status(
                row: .listed(item.tone, queue: item.queueGroup), isConfirmed: isCurrent, needsBoard: false,
                isSettled: answered)
        }
        guard let report else {
            return Status(row: answered ? .unread : nil, isConfirmed: false, needsBoard: false, isSettled: answered)
        }
        let board = board.flatMap { $0.project.repo == repo ? $0 : nil }
        let found = board.flatMap { board -> FactoryFloorRow? in
            let parts = board.beyond(report)
            return (parts.open + parts.done).first { $0.id == issue }
        }
        let isSettled = answered && boardRead != nil
        let isBoardCurrent = boardRead == true && board?.stale == false
        let missing: Row? = isSettled ? (isCurrent && isBoardCurrent ? .outside : .unread) : nil
        return Status(
            row: found.map(Row.beyond) ?? missing, isConfirmed: found != nil && isBoardCurrent,
            needsBoard: answered && boardRead == nil, isSettled: isSettled)
    }
}

public extension FactoryViewContext {
    /// From a release's item to Overview: the group Overview lists it in now, else the one the release's observation
    /// had it in, until `show` places the row. `report` is nil when none of the release's repository is shown.
    mutating func showInOverview(
        _ issue: Int, place: FactoryTimelinePlace?, report: FactoryOverview?, projectID: String
    ) {
        if let listed = report?.items.first(where: { $0.issue.number == issue }) {
            show(.listed(listed.tone), issue: issue, report: report, projectID: projectID)
        } else {
            reveal(issue, in: projectID)
            if report == nil {
                // Another repository's row with this number is never opened.
                expandedIssue = nil
                revealedIssue = nil
            }
            expandedGroups.insert(place?.tone ?? .done)
        }
    }

    /// Opens whatever holds the revealed row, and the row itself.
    mutating func show(_ row: FactoryIssueReveal.Row, issue: Int, report: FactoryOverview?, projectID: String) {
        switch row {
        case .listed(let tone, _):
            apply(FactoryWorkFocus(projectID: projectID, tone: tone, issue: issue), listed: [projectID])
        case .beyond(let found):
            reveal(issue, in: projectID)
            if found.column == .done {
                expandedGroups.insert(.done)
                showsEarlier = true
            } else if report?.truncated == true {
                showsUnlisted = true
            }
            expandedTaskID = found.card.task?.id
        case .outside, .unread:
            break
        }
    }
}
