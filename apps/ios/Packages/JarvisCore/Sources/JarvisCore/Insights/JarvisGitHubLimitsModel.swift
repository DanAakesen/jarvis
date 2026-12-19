import Foundation

/// What the GitHub panel shows, decided apart from the drawing so it can be checked offline.
///
/// The server's Actions compute is the list price of every minute on the account before discounts, and its storage
/// is the account's average over the month, so both include public repositories that cost nothing. Weighed against a
/// plan's included amount they read as an overage that was never billed. They are therefore shown as usage, with no
/// bar and no allowance, and never subtracted from or compared with the billable figure. That figure is `billedUsd`,
/// the month's metered usage after included amounts and discounts across all products (the usage report holds no
/// subscriptions). It is billable exposure so far, not a payment status or a forecast of the invoice, and it comes
/// first. A figure the server did not send is told as not reported, never as zero.
public struct JarvisGitHubLimitsModel: Equatable, Sendable {
    public enum BillableUsage: Equatable, Sendable {
        case amount(Double)
        case notReported
    }

    public enum Row: Equatable, Sendable, Identifiable {
        /// Copilot premium requests against a limit that is only known when the server was given it.
        case premiumRequests(used: Double, included: JarvisGitHubUsage.Included?)
        /// Actions at list price before discounts and the minutes behind it; either may be missing, never both.
        case actions(beforeDiscountsUsd: Double?, minutes: Double?)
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
            rows.append(.premiumRequests(used: premium.used, included: premium.included))
        }
        let compute = usage.actionsCompute?.usedUsd
        let minutes = usage.actionsMinutes?.used
        if compute != nil || minutes != nil {
            rows.append(.actions(beforeDiscountsUsd: compute, minutes: minutes))
        }
        if let storage = usage.storage {
            rows.append(.storage(averageGb: storage.averageGb))
        }
        self.rows = rows
    }

    /// Whether a row counts usage across every repository, public ones included, and so needs the note that it is not
    /// what is charged.
    public var hasAggregateUsage: Bool {
        rows.contains {
            switch $0 {
            case .actions, .storage: true
            case .premiumRequests: false
            }
        }
    }
}
