import Foundation

/// What the GitHub panel shows, decided apart from the drawing so it can be checked offline.
///
/// Dan sees what GitHub can charge him and the activity he consumed, so a free Actions allowance never looks like a
/// bill. The one money figure is `billedUsd`, the month's metered usage after included amounts and discounts across
/// all products (the usage report holds no subscriptions). It is billable exposure so far, not a payment status or a
/// forecast of the invoice, and it comes first. Everything else is activity in its own unit: Copilot requests,
/// Actions minutes and average storage. The server's gross Actions price, its allowances and overage are not decoded
/// at all, so nothing here can show, subtract or compare them, and minutes are never worked out from a price. A
/// figure the server did not send is told as not reported, never as zero.
public struct JarvisGitHubLimitsModel: Equatable, Sendable {
    public enum BillableUsage: Equatable, Sendable {
        case amount(Double)
        case notReported
    }

    public enum Row: Equatable, Sendable, Identifiable {
        /// Copilot premium requests used so far this month.
        case premiumRequests(used: Double)
        /// Actions minutes as GitHub reports them.
        case actions(minutes: Double)
        /// The account's average storage over the month so far; nil when GitHub reported none.
        case storage(averageGb: Double?)

        public var id: String {
            switch self {
            case .premiumRequests: "premiumRequests"
            case .actions: "actions"
            case .storage: "storage"
            }
        }
    }

    /// The words for the billable figure, kept here so they are checked offline: usage so far this month after
    /// discounts, never "billed" or "paid", and with what the figure leaves out.
    public static let billableTitle = "Billable usage so far"
    public static let billableScope = "After discounts · excludes subscriptions"
    public static let billableNotReported = "GitHub did not report billable usage, so none is assumed."

    public let billableUsage: BillableUsage
    public let rows: [Row]

    public init(_ usage: JarvisGitHubUsage) {
        billableUsage = usage.billedUsd.map(BillableUsage.amount) ?? .notReported
        var rows: [Row] = []
        if let premium = usage.premiumRequests {
            rows.append(.premiumRequests(used: premium.used))
        }
        if let minutes = usage.actionsMinutes?.used {
            rows.append(.actions(minutes: minutes))
        }
        if let storage = usage.storage {
            rows.append(.storage(averageGb: storage.averageGb))
        }
        self.rows = rows
    }

    /// Whether a row counts activity across every repository, public ones included, and so needs the note that it is
    /// not what is charged.
    public var hasAggregateUsage: Bool {
        rows.contains {
            switch $0 {
            case .actions, .storage: true
            case .premiumRequests: false
            }
        }
    }
}
