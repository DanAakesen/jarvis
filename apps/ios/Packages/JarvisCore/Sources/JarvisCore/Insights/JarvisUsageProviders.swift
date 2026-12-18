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

    /// This part, or the last good one when this read got no answer. The held part keeps its own `fetchedAt`, so its
    /// age stays honest, and it is marked old with why the new read failed. A part the server says is not connected
    /// is a real answer and is never replaced. The caller passes only a part read for the same period and account.
    public func carryingLastGood(_ held: JarvisUsagePart?) -> JarvisUsagePart {
        let reason: String
        switch self {
        case .unavailable(let text): reason = text
        case .unknown: reason = ""
        case .ok, .notConnected: return self
        }
        guard case .ok(let value, let fetchedAt, _, _)? = held else { return self }
        return .ok(value, fetchedAt: fetchedAt, stale: true, refreshError: reason.isEmpty ? nil : reason)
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

/// `GET /usage/azure`. The resource-group bill (`bill`), the whole subscription (`subscription`, absent from older
/// servers) and the budget are three independent parts: one that cannot be read never hides the others.
public struct JarvisAzureUsage: Decodable, Equatable, Sendable {
    public let period: String
    public let groupBy: String
    public let timeZone: String
    public let today: String
    public let subscription: JarvisUsagePart<JarvisAzureTotal>?
    public let bill: JarvisUsagePart<JarvisAzureBill>
    public let budget: JarvisUsagePart<JarvisAzureBudget>
}

/// The whole subscription for the period, shown beside the resource-group bill and never added to it.
public struct JarvisAzureTotal: Decodable, Equatable, Sendable {
    public let from: String
    public let to: String
    public let currency: String?
    public let billedThrough: String?
    public let total: Double
    /// The period is not fully posted yet: it runs to today or Azure is behind.
    public let partial: Bool
    public let delayed: Bool
}

/// What the resource-group bill is made of by workload. A cost is signed: a credit or refund is negative.
public struct JarvisAzureBreakdown: Decodable, Equatable, Sendable {
    public struct Category: Decodable, Equatable, Sendable, Identifiable {
        public let key: String
        public let cost: Double
        public var id: String { key }
    }

    public let from: String
    public let to: String
    public let currency: String?
    public let billedThrough: String?
    public let categories: [Category]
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
    /// What the bill covers (`rg-jarvis`) and how it is priced (`ActualCost`). Absent from older servers.
    public let scope: String?
    public let basis: String?
    public let partial: Bool?
    public let delayed: Bool?
    public let breakdown: JarvisUsagePart<JarvisAzureBreakdown>?
    /// False when the comparison period could not be read: `previous` is then not "zero" but unknown.
    public let previousAvailable: Bool?

    /// Whether there is a period to compare with. Older servers send no flag and `previous` alone says it.
    public var hasComparison: Bool {
        previousAvailable ?? (previous != nil)
    }

    /// The change against the same number of days just before, as a fraction; nil when there was nothing before or
    /// the period before could not be read.
    public var change: Double? {
        guard hasComparison, let before = previous?.total, before > 0 else { return nil }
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

extension JarvisAzureUsage {
    /// What is held when a read cannot give a part: the last good one, read for the same period, grouping and month
    /// (`candidates` are what this account already holds). The part keeps its own `fetchedAt`, so its age is told
    /// honestly, and is marked stale with the reason the new read failed. A part the server says is not connected is
    /// a real answer and is never replaced. The bill, the subscription and the budget are carried one by one.
    /// When several held reads qualify, the newest one wins (never an arbitrary one), preferring the same grouping on a tie.
    public func carryingLastGood(from candidates: [JarvisAzureUsage]) -> JarvisAzureUsage {
        let comparable = candidates.filter { $0.covers(sameWindowAs: self) }
        func held<Value>(_ part: (JarvisAzureUsage) -> JarvisUsagePart<Value>?, where usable: (JarvisAzureUsage) -> Bool = { _ in true })
            -> JarvisUsagePart<Value>?
        {
            func readAt(_ candidate: JarvisAzureUsage) -> Date {
                guard case .ok(_, let fetchedAt, _, _)? = part(candidate) else { return .distantPast }
                return JarvisUsageDates.instant(fetchedAt) ?? .distantPast
            }
            return comparable
                .filter { usable($0) && part($0)?.value != nil }
                .max {
                    let (left, right) = (readAt($0), readAt($1))
                    return left == right ? ($0.groupBy != groupBy && $1.groupBy == groupBy) : left < right
                }
                .flatMap(part)
        }
        return JarvisAzureUsage(
            period: period, groupBy: groupBy, timeZone: timeZone, today: today,
            subscription: subscription.map { $0.carryingLastGood(held({ $0.subscription })) },
            bill: bill.carryingLastGood(held({ $0.bill }, where: { $0.groupBy == groupBy })),
            budget: budget.carryingLastGood(held({ $0.budget }))
        )
    }

    /// `2026-12` of the day the server answered on: a figure held from another month is a different figure.
    var month: String { String(today.prefix(7)) }

    /// A held read describes the same window: same period, time zone and month, and for a period that rolls with the
    /// day (today, 7d, 30d, 90d, all) the same day too, so a figure read yesterday never stands in for today's.
    func covers(sameWindowAs other: JarvisAzureUsage) -> Bool {
        guard period == other.period, timeZone == other.timeZone, month == other.month else { return false }
        return !rollsWithTheDay || today == other.today
    }

    private var rollsWithTheDay: Bool {
        guard let known = JarvisUsagePeriod(rawValue: period) else { return true }
        return known != .currentMonth && known != .lastMonth
    }

    /// Whether this read still describes the window that is current at `now` in the server's time zone. A figure
    /// that fails this is old news: a rolling period has moved on, or the month has changed.
    public func isCurrent(now: Date) -> Bool {
        guard let zone = TimeZone(identifier: timeZone) else { return false }
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = zone
        let parts = calendar.dateComponents([.year, .month, .day], from: now)
        guard let year = parts.year, let monthNumber = parts.month, let day = parts.day else { return false }
        let month = String(format: "%04d-%02d", year, monthNumber)
        return rollsWithTheDay ? today == month + String(format: "-%02d", day) : self.month == month
    }

    /// A part is held back by a provider failure. The page then waits before asking again.
    public var hasUnreadPart: Bool {
        func missing<Value>(_ part: JarvisUsagePart<Value>?) -> Bool {
            switch part {
            case .unavailable, .unknown: true
            default: false
            }
        }
        return missing(bill) || missing(budget) || missing(subscription)
    }

    /// A part is an old figure kept after a failed refresh.
    public var hasStalePart: Bool {
        func old<Value>(_ part: JarvisUsagePart<Value>?) -> Bool {
            if case .ok(_, _, let stale, _)? = part { return stale }
            return false
        }
        return old(bill) || old(budget) || old(subscription)
    }
}

/// When the Azure and GitHub parts are read again. Reads after a failure wait, so a throttled provider is not asked
/// over and over by tab switches and foreground returns; a tap on Refresh is the owner's own request and goes ahead
/// unless the provider asked us to wait.
public enum JarvisUsageReadPolicy {
    /// The server waits this long after a failed refresh before it asks the provider again.
    public static let failureCooldown: TimeInterval = 5 * 60
    /// The longest a provider's own wait is honoured: the server caps it at an hour too.
    public static let maximumThrottleWait: TimeInterval = 60 * 60

    public static func needsRead(
        hasValue: Bool, receivedAt: Date?, failedAt: Date?, throttledUntil: Date?,
        lifetime: TimeInterval, force: Bool, now: Date
    ) -> Bool {
        if let throttledUntil, now < throttledUntil { return false }
        if let failedAt, !force { return now.timeIntervalSince(failedAt) >= failureCooldown }
        if force { return true }
        guard hasValue, let receivedAt else { return true }
        return now.timeIntervalSince(receivedAt) > lifetime
    }

    /// When to stop asking after this failure: only a 429 sets a wait, and it is the provider's, bounded.
    public static func throttledUntil(after error: Error, now: Date) -> Date? {
        guard case .rateLimited(let retryAfter)? = error as? JarvisClientError else { return nil }
        let seconds = retryAfter.map { Double($0.components.seconds) } ?? failureCooldown
        return now.addingTimeInterval(min(max(seconds, failureCooldown), maximumThrottleWait))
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

    /// Whether this read is for the calendar month that is current at `now`. The server counts GitHub per UTC month
    /// (its cache is keyed to it), so a figure read before midnight UTC on the last day is old news after it.
    public func isCurrent(now: Date) -> Bool {
        month == Self.monthKey(for: now)
    }

    /// `yyyy-MM` of the UTC month `date` is in: the month GitHub's limits and the server's cache are keyed to.
    public static func monthKey(for date: Date) -> String {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(secondsFromGMT: 0) ?? .current
        let parts = calendar.dateComponents([.year, .month], from: date)
        return String(format: "%04d-%02d", parts.year ?? 0, parts.month ?? 0)
    }

    /// The first instant of the UTC month after the one `now` is in: when a figure read now stops being current.
    public static func nextMonthStart(after now: Date) -> Date {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(secondsFromGMT: 0) ?? .current
        let start = calendar.dateInterval(of: .month, for: now)?.start ?? now
        return calendar.date(byAdding: .month, value: 1, to: start) ?? now.addingTimeInterval(31 * 24 * 3600)
    }
}

public extension JarvisUsagePart where Value == JarvisGitHubUsage {
    /// A figure from a month that has ended is not current; a part without figures (not connected, unavailable) has no month.
    func isCurrent(now: Date) -> Bool {
        value?.isCurrent(now: now) ?? true
    }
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
