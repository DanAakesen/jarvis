import Foundation

/// One part of `GET /usage/azure` or `GET /usage/github` (#2300): data with when the server read it, a missing
/// setting or permission, or no answer from the provider. A part that cannot be read is a state, never an error. A
/// status this app does not know yet decodes as `unknown`, so a later server cannot break the page.
public enum JarvisUsagePart<Value: Decodable & Equatable & Sendable>: Decodable, Equatable, Sendable {
    case ok(Value, fetchedAt: String, stale: Bool, refreshError: String?)
    case notConnected(reason: String)
    case unavailable(reason: String)
    case unknown

    private enum Key: String, CodingKey { case status, fetchedAt, stale, refreshError, reason }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: Key.self)
        switch try container.decodeIfPresent(String.self, forKey: .status) {
        case "ok":
            self = .ok(
                try Value(from: decoder),
                fetchedAt: try container.decode(String.self, forKey: .fetchedAt),
                stale: try container.decodeIfPresent(Bool.self, forKey: .stale) ?? false,
                refreshError: try container.decodeIfPresent(String.self, forKey: .refreshError)
            )
        case "not_connected":
            self = .notConnected(reason: try container.decodeIfPresent(String.self, forKey: .reason) ?? "")
        case "unavailable":
            self = .unavailable(reason: try container.decodeIfPresent(String.self, forKey: .reason) ?? "")
        default:
            self = .unknown
        }
    }

    public var value: Value? {
        if case .ok(let value, _, _, _) = self { return value }
        return nil
    }
}

/// When a figure is shown as old: the server says so (`stale`, older than its cache lifetime while a refresh runs or
/// failed), or the page has been open so long that the figure is more than twice the cache lifetime old: Azure posts
/// cost hourly at best, so two hours; GitHub's counters move faster, so thirty minutes.
public enum JarvisUsageFreshness {
    public static let azureLifetime: TimeInterval = 60 * 60
    public static let githubLifetime: TimeInterval = 15 * 60

    public static func isOld(fetchedAt: String, stale: Bool, lifetime: TimeInterval, now: Date = Date()) -> Bool {
        if stale { return true }
        guard let fetched = JarvisUsageDates.instant(fetchedAt) else { return true }
        return now.timeIntervalSince(fetched) > lifetime * 2
    }
}

/// ISO 8601 with or without fractional seconds, for the parts' `fetchedAt`.
public enum JarvisUsageDates {
    public static func instant(_ value: String) -> Date? {
        let precise = ISO8601DateFormatter()
        precise.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return precise.date(from: value) ?? ISO8601DateFormatter().date(from: value)
    }
}

// MARK: Azure

public struct JarvisAzureUsage: Decodable, Equatable, Sendable {
    public let period: String
    public let groupBy: String
    public let timeZone: String
    public let today: String
    public let bill: JarvisUsagePart<JarvisAzureBill>
    public let budget: JarvisUsagePart<JarvisAzureBudget>
}

public struct JarvisAzureBill: Decodable, Equatable, Sendable {
    public struct Previous: Decodable, Equatable, Sendable {
        public let from: String
        public let to: String
        public let total: Double
    }

    public struct Group: Decodable, Equatable, Sendable, Identifiable {
        public let name: String
        public let cost: Double
        public let previousCost: Double?
        public var id: String { name }
    }

    public struct Day: Decodable, Equatable, Sendable, Identifiable {
        public let date: String
        public let complete: Bool
        public let total: Double
        public let costs: [Double]
        public var id: String { date }
    }

    /// Nil when the period has no cost.
    public let currency: String?
    public let from: String
    public let to: String
    public let days: Int
    public let billedThrough: String?
    public let total: Double
    public let previous: Previous?
    public let groups: [Group]
    public let groupCount: Int
    public let series: [String]
    public let daily: [Day]

    /// The change against the same number of days just before, as a fraction; nil when there was nothing before.
    public var change: Double? {
        guard let before = previous?.total, before > 0 else { return nil }
        return (total - before) / before
    }
}

public struct JarvisAzureBudget: Decodable, Equatable, Sendable {
    public enum Alert: Equatable, Sendable {
        case none, forecastOver, thresholdReached, overBudget, other(String)
    }

    public enum Forecast: Decodable, Equatable, Sendable {
        case ok(total: Double, reachedOn: String?)
        case missing(reason: String)

        private enum Key: String, CodingKey { case status, total, reachedOn, reason }

        public init(from decoder: Decoder) throws {
            let container = try decoder.container(keyedBy: Key.self)
            if try container.decodeIfPresent(String.self, forKey: .status) == "ok",
               let total = try container.decodeIfPresent(Double.self, forKey: .total) {
                self = .ok(total: total, reachedOn: try container.decodeIfPresent(String.self, forKey: .reachedOn))
            } else {
                self = .missing(reason: try container.decodeIfPresent(String.self, forKey: .reason) ?? "")
            }
        }
    }

    public let month: String
    public let currency: String?
    public let amount: Double
    public let spent: Double
    public let billedThrough: String?
    public let alertPercents: [Double]
    private let alertCode: String
    public let forecast: Forecast?

    private enum CodingKeys: String, CodingKey {
        case month, currency, amount, spent, billedThrough, alertPercents, forecast
        case alertCode = "alert"
    }

    public var alert: Alert {
        switch alertCode {
        case "none": .none
        case "forecast_over": .forecastOver
        case "threshold_reached": .thresholdReached
        case "over_budget": .overBudget
        default: .other(alertCode)
        }
    }
}

// MARK: GitHub

public struct JarvisGitHubUsage: Decodable, Equatable, Sendable {
    /// What a limit counts against. Nil when the amount is not known; the page then shows "used" without "of".
    public struct Included: Decodable, Equatable, Sendable {
        public let amount: Double
        public let source: String
        public let plan: String?
        public let checkedOn: String?

        public var isPublishedPlan: Bool { source == "published_plan" }
    }

    public struct PremiumRequests: Decodable, Equatable, Sendable {
        public struct Day: Decodable, Equatable, Sendable, Identifiable {
            public let date: String
            public let count: Double
            public var id: String { date }
        }

        public let used: Double
        public let included: Included?
        public let daily: [Day]
    }

    public struct ActionsMinutes: Decodable, Equatable, Sendable {
        public struct Runner: Decodable, Equatable, Sendable, Identifiable {
            public let runner: String
            public let minutes: Double
            public var id: String { runner }
        }

        public let used: Double
        public let byRunner: [Runner]
    }

    public struct ActionsCompute: Decodable, Equatable, Sendable {
        public let usedUsd: Double
        public let included: Included?
    }

    public struct Storage: Decodable, Equatable, Sendable {
        public let averageGb: Double?
        public let included: Included?
    }

    public let month: String
    public let resetsOn: String?
    public let plan: String?
    public let premiumRequests: PremiumRequests?
    public let actionsMinutes: ActionsMinutes?
    public let actionsCompute: ActionsCompute?
    public let storage: Storage?
    public let billedUsd: Double?
    public let includedNote: String?
}

/// A use against its limit: the share of the limit used, or nil when the limit is not known (no bar is drawn then).
public enum JarvisUsageLimit {
    public static func share(used: Double, of limit: Double?) -> Double? {
        guard let limit, limit > 0 else { return nil }
        return max(used, 0) / limit
    }
}

public extension JarvisUsageClient {
    static let azurePeriods: [JarvisUsagePeriod] = [.sevenDays, .thirtyDays, .currentMonth, .lastMonth, .ninetyDays]

    func azure(period: JarvisUsagePeriod, groupBy: String = "service") async throws -> JarvisAzureUsage {
        guard Self.azurePeriods.contains(period), ["service", "resource", "meter"].contains(groupBy) else {
            throw JarvisInsightsError.invalidResponse
        }
        let body = try await providerRead(["usage", "azure"], query: [
            URLQueryItem(name: "period", value: period.rawValue), URLQueryItem(name: "groupBy", value: groupBy),
        ])
        guard let usage = try? JSONDecoder().decode(JarvisAzureUsage.self, from: body) else {
            throw JarvisInsightsError.invalidResponse
        }
        return usage
    }

    func github() async throws -> JarvisUsagePart<JarvisGitHubUsage> {
        let body = try await providerRead(["usage", "github"], query: [])
        guard let part = try? JSONDecoder().decode(JarvisUsagePart<JarvisGitHubUsage>.self, from: body) else {
            throw JarvisInsightsError.invalidResponse
        }
        return part
    }
}
