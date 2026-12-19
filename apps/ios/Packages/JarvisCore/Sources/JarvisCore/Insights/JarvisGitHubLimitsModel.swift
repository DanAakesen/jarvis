import Foundation

/// What the GitHub panel shows, decided apart from the drawing so it can be checked offline.
///
/// The server's Actions compute is the list price of every minute on the account before discounts, and its storage
/// is the account's average over the month, so both include public repositories that cost nothing. Weighed against a
/// plan's included amount they read as an overage that was never billed. They are therefore shown as usage, with no
/// bar and no allowance. What GitHub charges is `billedUsd`, after included usage and discounts across all products,
/// and it comes first. A figure the server did not send is told as not reported, never as zero.
public struct JarvisGitHubLimitsModel: Equatable, Sendable {
    public enum NetBilled: Equatable, Sendable {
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

    public let netBilled: NetBilled
    public let rows: [Row]

    public init(_ usage: JarvisGitHubUsage) {
        netBilled = usage.billedUsd.map(NetBilled.amount) ?? .notReported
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
