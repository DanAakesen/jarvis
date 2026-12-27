import Foundation

public enum JarvisUsagePeriod: String, CaseIterable, Identifiable, Sendable {
    case today
    case currentMonth = "current_month"
    case lastMonth = "last_month"
    case sevenDays = "7d"
    case thirtyDays = "30d"
    case ninetyDays = "90d"
    case all

    public static let selectablePeriods: [Self] = [.currentMonth, .lastMonth, .all]
    public static let designSelectablePeriods: [Self] = [.sevenDays, .thirtyDays, .currentMonth, .lastMonth, .ninetyDays, .all]
    public static let `default` = JarvisUsagePeriod.currentMonth

    public var id: String { rawValue }

    /// Days covered by a legacy rolling range.
    public var days: Int? {
        switch self {
        case .sevenDays: 7
        case .thirtyDays: 30
        case .ninetyDays: 90
        case .today, .currentMonth, .lastMonth, .all: nil
        }
    }

    public var bucketKind: JarvisUsageBucketKind {
        switch self {
        case .today, .currentMonth, .lastMonth, .sevenDays, .thirtyDays: .day
        case .ninetyDays: .week
        case .all: .month
        }
    }

    public var localizationKey: JarvisInsightsLocalizationKey {
        switch self {
        case .today: .usageRangeToday
        case .currentMonth: .usageRangeCurrentMonth
        case .lastMonth: .usageRangeLastMonth
        case .sevenDays: .usageRange7
        case .thirtyDays: .usageRange30
        case .ninetyDays: .usageRange90
        case .all: .usageRangeAll
        }
    }

    /// The cache key of the report for this period at `now`: a calendar month for the two month periods, and the exact
    /// day for a period that rolls with it (today, 7, 30 and 90 days), so yesterday's seven days never stand in for
    /// today's. "All" has no window to date.
    public func reportScope(now: Date) -> String {
        if self == .all { return "dated-all" }
        let day = String(now.ISO8601Format().prefix(10))
        switch self {
        case .currentMonth, .lastMonth: return "\(rawValue)-\(day.prefix(7))"
        default: return "\(rawValue)-\(day)"
        }
    }
}

public enum JarvisUsageBucketKind: Equatable, Sendable {
    case day
    case week
    case month
}

public enum JarvisUsageGroupBy: String, CaseIterable, Identifiable, Sendable {
    case project
    case agent
    case source

    public var id: String { rawValue }

    public var localizationKey: JarvisInsightsLocalizationKey {
        switch self {
        case .project: .usageGroupProject
        case .agent: .usageGroupAgent
        case .source: .usageGroupSource
        }
    }
}

public enum JarvisUsageCurrency: String, CaseIterable, Identifiable, Sendable {
    case dkk
    case usd

    public var id: String { rawValue }
    public var code: String { rawValue.uppercased() }
}

public enum JarvisUsageBreakdownTab: String, CaseIterable, Identifiable, Sendable {
    case feature
    case project
    case agent

    public var id: String { rawValue }

    public var localizationKey: JarvisInsightsLocalizationKey {
        switch self {
        case .feature: .usageBreakdownFeature
        case .project: .usageGroupProject
        case .agent: .usageGroupAgent
        }
    }

    public func title(language: JarvisAppLanguage) -> String {
        JarvisInsightsLocalization.string(localizationKey, language: language)
    }

    public var title: String {
        title(language: .en)
    }
}

public struct JarvisUsageEntry: Codable, Equatable, Sendable {
    public let taskId: String?
    public let taskTitle: String?
    public let projectId: String?
    public let projectName: String?
    public let agent: String
    public let source: String
    public let metric: String
    public let quantity: Double
    public let costUsd: Double?
    public let costDkk: Double?
    public let role: String?
    public let model: String?
    public let at: String
    public let estimated: Bool
    public let costStatus: String?

    public init(
        taskId: String? = nil,
        taskTitle: String? = nil,
        projectId: String? = nil,
        projectName: String? = nil,
        agent: String,
        source: String,
        metric: String,
        quantity: Double,
        costUsd: Double? = nil,
        costDkk: Double?,
        role: String? = nil,
        model: String? = nil,
        at: String,
        estimated: Bool = false,
        costStatus: String? = nil
    ) {
        self.taskId = taskId
        self.taskTitle = taskTitle
        self.projectId = projectId
        self.projectName = projectName
        self.agent = agent
        self.source = source
        self.metric = metric
        self.quantity = quantity
        self.costUsd = costUsd
        self.costDkk = costDkk
        self.role = role
        self.model = model
        self.at = at
        self.estimated = estimated
        self.costStatus = costStatus
    }
}

public struct JarvisUsageToolCount: Codable, Equatable, Sendable {
    public let tool: String
    public let count: String

    public init(tool: String, count: String) {
        self.tool = tool
        self.count = count
    }
}

public struct JarvisUsageDailyTools: Codable, Equatable, Sendable {
    public let date: String
    public let tools: [JarvisUsageToolCount]

    public init(date: String, tools: [JarvisUsageToolCount]) {
        self.date = date
        self.tools = tools
    }
}

public struct JarvisUsageCostTotal: Codable, Equatable, Sendable {
    public let period: String
    public let dkk: Double
    public let usd: Double?
    public let estimatedEntries: Int

    public init(period: String, dkk: Double, usd: Double? = nil, estimatedEntries: Int) {
        self.period = period
        self.dkk = dkk
        self.usd = usd
        self.estimatedEntries = estimatedEntries
    }
}

/// How the server priced the report (`pricing` on `GET /usage`). Every field is optional and kept as the server's own
/// word: an older server sends none, and a newer word is ignored rather than failing the whole report.
public struct JarvisUsagePricing: Codable, Equatable, Sendable {
    public static let estimateBasis = "estimate"
    public static let cachedInputCaveat = "may_include_full_rate_cached_input"
    /// The one `historicalEstimates` word that says no stored estimate counts cached input at the full rate. The
    /// server sends only the caveat today, so costs stay hidden until it sends this.
    public static let verifiedHistory = "none"

    public let basis: String?
    public let historicalEstimates: String?
    public let unverifiedCosts: String?

    public init(basis: String? = nil, historicalEstimates: String? = nil, unverifiedCosts: String? = nil) {
        self.basis = basis
        self.historicalEstimates = historicalEstimates
        self.unverifiedCosts = unverifiedCosts
    }

    /// Whether the server vouches for the stored costs. A missing statement, the cached-input caveat and any word
    /// not known here all leave the reliability unknown, so no money total may be drawn from them.
    public var vouchesForHistory: Bool { historicalEstimates == Self.verifiedHistory }

    private enum CodingKeys: String, CodingKey { case basis, historicalEstimates, unverifiedCosts }

    public init(from decoder: Decoder) throws {
        let container = try? decoder.container(keyedBy: CodingKeys.self)
        basis = (try? container?.decodeIfPresent(String.self, forKey: .basis)) ?? nil
        historicalEstimates = (try? container?.decodeIfPresent(String.self, forKey: .historicalEstimates)) ?? nil
        unverifiedCosts = (try? container?.decodeIfPresent(String.self, forKey: .unverifiedCosts)) ?? nil
    }
}

public struct JarvisUsageReport: Codable, Equatable, Sendable {
    public let period: String
    public let from: String?
    public let to: String
    public let codexToolCallsToday: [JarvisUsageToolCount]?
    public let entries: [JarvisUsageEntry]
    public let totalEntries: String
    public let truncated: Bool
    /// Legacy cache field. Current GET /usage sends period toolCalls and healthToolUsage separately.
    public let dailyToolUsage: JarvisUsageDailyTools?
    public let healthToolUsage: JarvisUsageDailyTools?
    public let toolCalls: [JarvisUsageToolCount]?
    public let healthCostTotals: [JarvisUsageCostTotal]?
    public let monthlyCostTotals: [JarvisUsageCostTotal]?
    public let pricing: JarvisUsagePricing?
    /// GPT-Live voice usage, kept apart from `entries`. Nil on a server that does not send it; `unreadable` when it
    /// was sent but cannot be read, which never fails the rest of the report.
    public let liveUsage: JarvisLiveUsageSection?
    /// The server's top-level `liveUsageUnavailable`: it could not query Live usage for this request. Nil from a
    /// server that does not send it. Read the outcome through `liveSection`.
    public let liveUsageUnavailable: JarvisLiveUsageFlag?

    public init(
        period: String,
        from: String?,
        to: String,
        codexToolCallsToday: [JarvisUsageToolCount]? = nil,
        entries: [JarvisUsageEntry],
        totalEntries: String,
        truncated: Bool = false,
        dailyToolUsage: JarvisUsageDailyTools? = nil,
        healthToolUsage: JarvisUsageDailyTools? = nil,
        toolCalls: [JarvisUsageToolCount]? = nil,
        healthCostTotals: [JarvisUsageCostTotal]? = nil,
        monthlyCostTotals: [JarvisUsageCostTotal]? = nil,
        pricing: JarvisUsagePricing? = nil,
        liveUsage: JarvisLiveUsageSection? = nil,
        liveUsageUnavailable: JarvisLiveUsageFlag? = nil
    ) {
        self.period = period
        self.from = from
        self.to = to
        self.codexToolCallsToday = codexToolCallsToday
        self.entries = entries
        self.totalEntries = totalEntries
        self.truncated = truncated
        self.dailyToolUsage = dailyToolUsage
        self.healthToolUsage = healthToolUsage
        self.toolCalls = toolCalls
        self.healthCostTotals = healthCostTotals
        self.monthlyCostTotals = monthlyCostTotals
        self.pricing = pricing
        self.liveUsage = liveUsage
        self.liveUsageUnavailable = liveUsageUnavailable
    }

    /// What the Live panel reads. The server's "unavailable" wins over any figure sent beside it, because it claims
    /// nothing; a flag that cannot be read leaves any readable section as it is and otherwise reads as unreadable.
    /// A report without either is `notReported`, so the page says so instead of leaving no panel.
    public var liveSection: JarvisLiveUsageSection {
        switch liveUsageUnavailable {
        case .unavailable: .unavailable
        case .unreadable: liveUsage ?? .unreadable
        case .clear, nil: liveUsage ?? .notReported
        }
    }

    static let agents: Set<String> = ["codex", "copilot", "jarvis"]
    static let sources: Set<String> = ["sandbox", "jarvis_model", "voice", "codex", "copilot"]
    static let metrics: Set<String> = [
        "minutes", "input_tokens", "output_tokens", "turns", "premium_requests", "screen_frames",
    ]
    public static let entryLimit = 1_000

    /// Mirrors the web app's checks: unknown agents, sources or metrics, negative numbers and bad dates are rejected.
    public var isValid: Bool {
        JarvisUsagePeriod(rawValue: period) != nil
            && JarvisInsightsDates.parse(to) != nil
            && (from.map { JarvisInsightsDates.parse($0) != nil } ?? true)
            && entries.count <= Self.entryLimit
            && entries.allSatisfy { entry in
                Self.agents.contains(entry.agent) && Self.sources.contains(entry.source)
                    && Self.metrics.contains(entry.metric)
                    && entry.quantity.isFinite && entry.quantity >= 0
                    && (entry.costUsd.map { $0.isFinite && $0 >= 0 } ?? true)
                    && (entry.costDkk.map { $0.isFinite && $0 >= 0 } ?? true)
                    && JarvisInsightsDates.parse(entry.at) != nil
            }
            && totalEntries.range(of: "^[0-9]{1,19}$", options: .regularExpression) != nil
            && [dailyToolUsage, healthToolUsage].compactMap { $0 }.allSatisfy {
                JarvisInsightsDates.date(fromDayKey: $0.date) != nil && Self.validCounts($0.tools)
            }
            && (toolCalls.map(Self.validCounts) ?? true)
            && (codexToolCallsToday.map(Self.validCounts) ?? true)
            && (healthCostTotals ?? []).allSatisfy { Self.validCost($0, monthly: false) }
            && (monthlyCostTotals ?? []).allSatisfy { Self.validCost($0, monthly: true) }
            && (liveUsage?.isValid ?? true)
    }

    private static func validCost(_ total: JarvisUsageCostTotal, monthly: Bool) -> Bool {
        let day = monthly ? total.period + "-01" : total.period
        guard let date = JarvisInsightsDates.date(fromDayKey: day) else { return false }
        let usdValid = total.usd.map { $0.isFinite && $0 >= 0 } ?? true
        return total.dkk.isFinite && total.dkk >= 0 && usdValid && total.estimatedEntries >= 0
            && JarvisInsightsDates.dayKey(date) == day
    }

    private static func validCounts(_ counts: [JarvisUsageToolCount]) -> Bool {
        counts.count <= 100 && counts.allSatisfy {
            !$0.tool.isEmpty && $0.tool.count <= 64 &&
                $0.count.range(of: "^[0-9]{1,12}$", options: .regularExpression) != nil
        }
    }
}

public struct JarvisUsageBucket: Equatable, Identifiable, Sendable {
    public let startKey: String
    public let endKey: String
    public let kind: JarvisUsageBucketKind
    public let value: Double

    public var id: String { startKey }
}

public struct JarvisUsageSlice: Equatable, Identifiable, Sendable {
    public let id: String
    /// The name stored with the data (a project name); `nil` means the screen supplies a localized name for `id`.
    public let name: String?
    /// Cost when the report's costs are shown, otherwise the observed input plus output tokens.
    public let value: Double
    /// How many usage records fed this group.
    public let records: Int
    /// False when no record of the group reported the measure (no tokens): the group is listed, never counted as 0.
    public let hasValue: Bool
    /// Exact share of the measured total (cost total, or tokens reported by every group); nil without a measure.
    public let fraction: Double?

    /// The share as text. A small positive share never reads "0%" and a partial one never reads "100%".
    public var shareText: String? { fraction.map(Self.shareText) }

    public static func shareText(_ fraction: Double) -> String {
        let percent = fraction * 100
        if percent <= 0 { return "0%" }
        if percent < 1 { return "<1%" }
        if percent >= 100 { return "100%" }
        if percent >= 99 { return ">99%" }
        return "\(Int(percent.rounded()))%"
    }
}

public enum JarvisUsageBreakdownMeasure: Equatable, Sendable {
    case cost
    /// Observed input plus output tokens, the only unit every group can be compared in once costs are withheld.
    case tokens
}

public enum JarvisUsageCount {
    /// Counts under 10,000 are shown exactly; larger ones with one decimal in k or M. The unit is chosen after
    /// rounding, so 999,960 reads "1.0M", never "1000.0k". Callers sum raw counts first and format last.
    public static func compact(_ value: Double, locale: Locale = .current) -> String {
        func number(_ amount: Double, _ digits: Int) -> String {
            amount.formatted(.number.precision(.fractionLength(digits)).locale(locale))
        }
        let sign: Double = value < 0 ? -1 : 1
        let magnitude = abs(value)
        if magnitude < 10_000 { return number(sign * magnitude, 0) }
        let thousands = (magnitude / 1_000 * 10).rounded() / 10
        if thousands < 1_000 { return number(sign * thousands, 1) + "k" }
        return number(sign * (magnitude / 1_000_000 * 10).rounded() / 10, 1) + "M"
    }
}

public struct JarvisUsageTaskRank: Equatable, Identifiable, Sendable {
    public let id: String
    public let taskId: String?
    public let title: String?
    public let source: String
    public let value: Double
    public let hasValue: Bool
    public let records: Int

    public init(
        id: String,
        taskId: String?,
        title: String?,
        source: String,
        value: Double,
        hasValue: Bool = true,
        records: Int = 0
    ) {
        self.records = records
        self.id = id
        self.taskId = taskId
        self.title = title
        self.source = source
        self.value = value
        self.hasValue = hasValue
    }
}

public struct JarvisUsageTotals: Equatable, Sendable {
    /// Recorded minutes per source, so voice time is never shown as sandbox time. None of them is Live usage.
    public let minutesBySource: [String: Double]
    public var sandboxMinutes: Double { minutesBySource["sandbox", default: 0] }
    public let tokens: Double
    public let turns: Double
    public let premiumRequests: Double
}

public struct JarvisUsageModelRow: Equatable, Identifiable, Sendable {
    public let id: String
    public let model: String
    public let inputTokens: Double
    public let outputTokens: Double
    public let costDkk: Double
    public let costUsd: Double
    public let hasDkk: Bool
    public let hasUsd: Bool
    /// Whether any record of the model reported input or output tokens; false is "not reported", never 0.
    public var hasTokens = false

    public func cost(in currency: JarvisUsageCurrency) -> Double? {
        switch currency {
        case .dkk: hasDkk ? costDkk : nil
        case .usd: hasUsd ? costUsd : nil
        }
    }
}

public struct JarvisUsageTokenBucket: Equatable, Identifiable, Sendable {
    public let startKey: String
    public let endKey: String
    public let kind: JarvisUsageBucketKind
    public let inputTokens: Double
    public let outputTokens: Double

    public var id: String { startKey }
    public var totalTokens: Double { inputTokens + outputTokens }
}

public struct JarvisUsageTokenTotals: Equatable, Sendable {
    public let inputTokens: Double
    public let outputTokens: Double
    public let bucketCount: Int

    public var totalTokens: Double { inputTokens + outputTokens }
    public var averagePerBucket: Double { bucketCount > 0 ? totalTokens / Double(bucketCount) : 0 }
}

public struct JarvisUsageSourceBucket: Equatable, Identifiable, Sendable {
    public let startKey: String
    public let endKey: String
    public let kind: JarvisUsageBucketKind
    public let bySource: [String: Double]
    public let total: Double

    public var id: String { startKey }
}

/// The numbers behind the Usage page, derived from one report. No value is invented: when no cost is reported
/// the page counts records and says so.
public struct JarvisUsageSummary: Equatable, Sendable {
    /// Parsing timestamps and building both currencies' buckets can span a thousand rows.
    @concurrent public static func prepare(report: JarvisUsageReport, period: JarvisUsagePeriod) async -> Self {
        Self(report: report, period: period)
    }

    public static let topTaskLimit = 6
    public static let maximumBuckets = 60

    public let period: JarvisUsagePeriod
    public let asOf: Date?
    public let entries: [JarvisUsageEntry]
    public let truncated: Bool
    public let totalEntries: String
    /// Whether money is drawn from this report at all. False for a token-only report and when the costs are withheld
    /// (`costsWithheld`); every total, bucket, slice and rank then counts records and every model row has no cost.
    public let usesCost: Bool
    /// The report carries costs but the server does not vouch for them (they may count cached input at full price,
    /// or nothing says how reliable they are), so none is shown: no total, chart, currency, rank or model amount.
    public let costsWithheld: Bool
    public let hasEstimates: Bool
    /// The backend's own statement of how the costs were priced; nil from an older server.
    public let pricing: JarvisUsagePricing?
    public let totalValue: Double
    public let totalUsdCost: Double?
    public let buckets: [JarvisUsageBucket]
    public let usdBuckets: [JarvisUsageBucket]
    public let toolCalls: [JarvisUsageToolCount]
    public let codexResearchCalls: Int?
    public let toolCallsAreDaily: Bool
    public let toolCallsAvailable: Bool
    /// GPT-Live voice usage from the report, apart from the entries and every total above.
    public let liveUsage: JarvisLiveUsageSection
    /// The UTC day (`yyyy-MM-dd`) of each entry, worked out once here. The page asks for the entries of every
    /// bucket on each redraw, and parsing a thousand dates for each of thirty buckets froze the phone (#2435).
    private let entryDays: [String?]

    public init(report: JarvisUsageReport, period: JarvisUsagePeriod) {
        self.period = period
        asOf = JarvisInsightsDates.parse(report.to)
        entries = report.entries
        let entryDays = report.entries.map { JarvisInsightsDates.parse($0.at).map(Self.utcDayKey) }
        self.entryDays = entryDays
        truncated = report.truncated
        totalEntries = report.totalEntries
        let costTotals = period == .all ? report.monthlyCostTotals : report.healthCostTotals
        let reportsCost = report.entries.contains { $0.costDkk != nil }
            || costTotals?.contains { $0.dkk > 0 || $0.estimatedEntries > 0 } == true
        costsWithheld = reportsCost && report.pricing?.vouchesForHistory != true
        let usesCost = reportsCost && !costsWithheld
        self.usesCost = usesCost
        hasEstimates = costTotals?.contains { $0.estimatedEntries > 0 } == true
            || report.entries.contains { $0.costDkk != nil && ($0.estimated || $0.costStatus == "estimated") }
        pricing = report.pricing
        liveUsage = report.liveSection
        let pricedTotals = usesCost && costTotals?.isEmpty == false ? costTotals : nil
        totalValue = pricedTotals?.reduce(0) { $0 + $1.dkk }
            ?? report.entries.reduce(0) { $0 + Self.measure($1, usesCost: usesCost) }
        buckets = Self.makeBuckets(
            report: report, entryDays: entryDays, period: period, usesCost: usesCost, costTotals: pricedTotals,
            currency: .dkk
        )
        if let pricedTotals, pricedTotals.allSatisfy({ $0.usd != nil }) {
            totalUsdCost = pricedTotals.reduce(0) { $0 + ($1.usd ?? 0) }
            usdBuckets = Self.makeBuckets(
                report: report, entryDays: entryDays, period: period, usesCost: true, costTotals: pricedTotals,
                currency: .usd
            )
        } else if usesCost, !report.truncated,
                  report.entries.contains(where: { $0.costUsd != nil }),
                  report.entries.allSatisfy({ $0.costDkk == nil || $0.costUsd != nil }) {
            totalUsdCost = report.entries.reduce(0) { $0 + ($1.costUsd ?? 0) }
            usdBuckets = Self.makeBuckets(
                report: report, entryDays: entryDays, period: period, usesCost: true, costTotals: nil,
                currency: .usd
            )
        } else {
            totalUsdCost = nil
            usdBuckets = []
        }
        toolCallsAreDaily = report.toolCalls == nil && report.dailyToolUsage != nil
        toolCallsAvailable = report.toolCalls != nil || report.dailyToolUsage != nil
        toolCalls = (report.toolCalls ?? report.dailyToolUsage?.tools ?? [])
            .filter { (Int($0.count) ?? 0) > 0 }
            .sorted { (Int($0.count) ?? 0, $1.tool) > (Int($1.count) ?? 0, $0.tool) }
        codexResearchCalls = report.codexToolCallsToday.map { $0.reduce(0) { $0 + (Int($1.count) ?? 0) } }
    }

    /// Nothing observed to show. Costs that are withheld never count as activity: with no records, the page says the
    /// details are missing instead of a total it cannot vouch for.
    public var isEmpty: Bool { entries.isEmpty && totalValue == 0 }

    /// The report counted Live voice calls. They are not in `entries`, so a report with only these is empty for the
    /// ledger but not for the page, which must not say "No usage" above a Live panel.
    public var hasLiveCalls: Bool {
        if case .reported(let live) = liveUsage { return live.calls > 0 }
        return false
    }

    /// The server sent only the newest records, so anything counted from `entries` is short. Nil when it sent all.
    public func partialTotalsNote(language: JarvisAppLanguage) -> String? {
        guard truncated else { return nil }
        return JarvisInsightsLocalization.format(
            .usageShowingLatestTruncated, language: language, entries.count, totalEntries
        )
    }

    /// Whether the spend shown is a list-price estimate: the server says so, or a record or day total is marked
    /// estimated (an older server). Token-only reports show no cost, so they are never called estimated.
    public var showsEstimatedCost: Bool {
        usesCost && (pricing?.basis == JarvisUsagePricing.estimateBasis || hasEstimates)
    }

    /// The one note above a shown estimate. Nil when no cost is shown.
    public var estimateNoteKey: JarvisInsightsLocalizationKey? {
        showsEstimatedCost ? .usageEstimateNote : nil
    }

    /// Why the costs are not shown: the server's own caveat when it sent one, otherwise that nothing vouches for them.
    /// Nil when costs are shown or the report has none.
    public var costsWithheldNoteKey: JarvisInsightsLocalizationKey? {
        guard costsWithheld else { return nil }
        return pricing?.historicalEstimates == JarvisUsagePricing.cachedInputCaveat
            ? .usageCostsWithheldCachedInput : .usageCostsWithheldUnverified
    }

    /// True when the report supplies complete USD totals — either from backend `healthCostTotals` /
    /// `monthlyCostTotals` (`usd` field) or from an untruncated entry list where every priced entry carries `costUsd`.
    /// Partial USD sums are never presented as a total.
    public var hasUsdCosts: Bool { totalUsdCost != nil }

    public func totalCost(in currency: JarvisUsageCurrency) -> Double? {
        switch currency {
        case .dkk: usesCost ? totalValue : nil
        case .usd: totalUsdCost
        }
    }

    public func value(in bucket: JarvisUsageBucket? = nil, currency: JarvisUsageCurrency) -> Double? {
        switch currency {
        case .dkk:
            return value(in: bucket)
        case .usd:
            guard hasUsdCosts else { return nil }
            guard let bucket else { return totalUsdCost }
            return usdBuckets.first(where: { $0.startKey == bucket.startKey })?.value
        }
    }

    public var copilotPremiumRequests: Double {
        entries
            .filter { $0.metric == "premium_requests" && ($0.source == "copilot" || $0.agent == "copilot") }
            .reduce(0) { $0 + $1.quantity }
    }

    public func tokenTotals(in bucket: JarvisUsageBucket? = nil) -> JarvisUsageTokenTotals {
        let list = entries(in: bucket)
        let input = list.filter { $0.metric == "input_tokens" }.reduce(0) { $0 + $1.quantity }
        let output = list.filter { $0.metric == "output_tokens" }.reduce(0) { $0 + $1.quantity }
        let count = bucket != nil ? 1 : max(1, buckets.count)
        return JarvisUsageTokenTotals(inputTokens: input, outputTokens: output, bucketCount: count)
    }

    public var tokenBuckets: [JarvisUsageTokenBucket] {
        buckets.map { bucket in
            let list = entries(in: bucket)
            let input = list.filter { $0.metric == "input_tokens" }.reduce(0) { $0 + $1.quantity }
            let output = list.filter { $0.metric == "output_tokens" }.reduce(0) { $0 + $1.quantity }
            return JarvisUsageTokenBucket(
                startKey: bucket.startKey, endKey: bucket.endKey, kind: bucket.kind,
                inputTokens: input, outputTokens: output
            )
        }
    }

    public func sourceBuckets(currency: JarvisUsageCurrency) -> [JarvisUsageSourceBucket] {
        let currency = usesCost ? currency : .dkk
        let usdByKey = Dictionary(uniqueKeysWithValues: usdBuckets.map { ($0.startKey, $0.value) })
        return buckets.map { bucket in
            let list = entries(in: bucket)
            var bySource: [String: Double] = [:]
            for entry in list {
                let value: Double
                switch currency {
                case .dkk: value = Self.measure(entry, usesCost: usesCost)
                case .usd: value = entry.costUsd ?? 0
                }
                if value > 0 {
                    bySource[entry.source, default: 0] += value
                }
            }
            let sum = bySource.values.reduce(0, +)
            let authoritative: Double?
            switch currency {
            case .dkk: authoritative = usesCost ? bucket.value : nil
            case .usd: authoritative = usdByKey[bucket.startKey]
            }
            if let authoritative, authoritative > sum + 0.0001 {
                bySource["other", default: 0] += authoritative - sum
            }
            let total = authoritative.map { max($0, sum) } ?? sum
            return JarvisUsageSourceBucket(
                startKey: bucket.startKey, endKey: bucket.endKey, kind: bucket.kind,
                bySource: bySource, total: total
            )
        }
    }

    public func modelRows(in bucket: JarvisUsageBucket? = nil) -> [JarvisUsageModelRow] {
        struct Accumulator {
            var input: Double = 0
            var output: Double = 0
            var dkk: Double = 0
            var usd: Double = 0
            var hasDkk = false
            var hasUsd = false
            var hasTokens = false
        }
        var rows: [String: Accumulator] = [:]
        for entry in entries(in: bucket) {
            guard let model = entry.model?.trimmingCharacters(in: .whitespacesAndNewlines), !model.isEmpty else {
                continue
            }
            var acc = rows[model] ?? Accumulator()
            if entry.metric == "input_tokens" { acc.input += entry.quantity; acc.hasTokens = true }
            if entry.metric == "output_tokens" { acc.output += entry.quantity; acc.hasTokens = true }
            if usesCost {
                if let dkk = entry.costDkk { acc.dkk += dkk; acc.hasDkk = true }
                if let usd = entry.costUsd { acc.usd += usd; acc.hasUsd = true }
            }
            rows[model] = acc
        }
        return rows.map { model, acc in
            JarvisUsageModelRow(
                id: model, model: model, inputTokens: acc.input, outputTokens: acc.output,
                costDkk: acc.dkk, costUsd: acc.usd, hasDkk: acc.hasDkk, hasUsd: acc.hasUsd,
                hasTokens: acc.hasTokens
            )
        }
        .sorted {
            if $0.costDkk != $1.costDkk { return $0.costDkk > $1.costDkk }
            let lTok = $0.inputTokens + $0.outputTokens
            let rTok = $1.inputTokens + $1.outputTokens
            return lTok != rTok ? lTok > rTok : $0.model < $1.model
        }
    }

    /// The measure a breakdown is split by: cost when the report's costs are shown, otherwise observed tokens.
    public var breakdownMeasure: JarvisUsageBreakdownMeasure { usesCost ? .cost : .tokens }

    public func breakdownSlices(
        tab: JarvisUsageBreakdownTab,
        currency: JarvisUsageCurrency,
        in bucket: JarvisUsageBucket? = nil
    ) -> [JarvisUsageSlice] {
        let measureUSD = currency == .usd && hasUsdCosts && usesCost
        var groups: [String: SliceAccumulator] = [:]
        for entry in entries(in: bucket) {
            let key: String
            let name: String?
            switch tab {
            case .feature:
                if let role = entry.role?.trimmingCharacters(in: .whitespacesAndNewlines), !role.isEmpty {
                    key = "role:\(role)"
                    name = Self.featureName(forRole: role)
                } else {
                    key = "source:\(entry.source)"
                    name = Self.featureName(forSource: entry.source)
                }
            case .project:
                key = entry.projectId ?? "no-project"
                name = entry.projectName
            case .agent:
                key = entry.agent
                name = nil
            }
            var group = groups[key] ?? SliceAccumulator(name: name)
            group.add(entry, usesCost: usesCost, measureUSD: measureUSD)
            groups[key] = group
        }
        return Self.makeSlices(groups, usesCost: usesCost)
    }

    private struct SliceAccumulator {
        var name: String?
        var value: Double = 0
        var records = 0
        var hasTokens = false

        mutating func add(_ entry: JarvisUsageEntry, usesCost: Bool, measureUSD: Bool) {
            records += 1
            if usesCost {
                value += measureUSD ? (entry.costUsd ?? 0) : (entry.costDkk ?? 0)
            } else if entry.metric == "input_tokens" || entry.metric == "output_tokens" {
                value += entry.quantity
                hasTokens = true
            }
        }
    }

    /// Cost mode lists the groups that cost something, largest first. Token mode lists every group with a record:
    /// groups that reported tokens first, largest first, then the ones that reported none, which are never given a
    /// value or a share. Shares are exact fractions of the total of the measure; rounding is left to `shareText`.
    private static func makeSlices(_ groups: [String: SliceAccumulator], usesCost: Bool) -> [JarvisUsageSlice] {
        let candidates = groups.filter { usesCost ? $0.value.value > 0 : true }
        let measured = candidates.values.filter { usesCost || $0.hasTokens }
        let total = measured.reduce(0) { $0 + $1.value }
        return candidates
            .sorted { left, right in
                let leftHas = usesCost || left.value.hasTokens
                let rightHas = usesCost || right.value.hasTokens
                if leftHas != rightHas { return leftHas }
                if left.value.value != right.value.value { return left.value.value > right.value.value }
                if left.value.records != right.value.records { return left.value.records > right.value.records }
                return left.key < right.key
            }
            .map { key, group in
                let hasValue = usesCost || group.hasTokens
                return JarvisUsageSlice(
                    id: key, name: group.name, value: hasValue ? group.value : 0,
                    records: group.records, hasValue: hasValue,
                    fraction: hasValue && total > 0 ? min(1, group.value / total) : nil
                )
            }
    }
    private static func featureName(forRole role: String) -> String {
        switch role {
        case "chat": "Chat"
        case "voice": "Voice"
        case "vision": "Vision"
        case "research": "Research"
        case "embeddings": "Embeddings"
        case "smoke": "Smoke checks"
        default: role.prefix(1).uppercased() + role.dropFirst()
        }
    }

    private static func featureName(forSource source: String) -> String {
        switch source {
        case "sandbox": "Factory"
        case "jarvis_model": "Chat"
        case "voice": "Voice"
        case "codex": "Codex"
        case "copilot": "Copilot"
        default: source.prefix(1).uppercased() + source.dropFirst()
        }
    }

    static func measure(_ entry: JarvisUsageEntry, usesCost: Bool) -> Double {
        usesCost ? (entry.costDkk ?? 0) : 1
    }

    // MARK: Totals

    public func totals(in bucket: JarvisUsageBucket? = nil) -> JarvisUsageTotals {
        let list = entries(in: bucket)
        func sum(_ metrics: Set<String>) -> Double {
            list.filter { metrics.contains($0.metric) }.reduce(0) { $0 + $1.quantity }
        }
        let minutes = list.filter { $0.metric == "minutes" && $0.quantity > 0 }.map { ($0.source, $0.quantity) }
        return JarvisUsageTotals(
            minutesBySource: Dictionary(minutes, uniquingKeysWith: +),
            tokens: sum(["input_tokens", "output_tokens"]),
            turns: sum(["turns"]),
            premiumRequests: sum(["premium_requests"])
        )
    }

    public func value(in bucket: JarvisUsageBucket? = nil) -> Double {
        guard let bucket else { return totalValue }
        return bucket.value
    }

    public func entries(in bucket: JarvisUsageBucket?) -> [JarvisUsageEntry] {
        guard let bucket else { return entries }
        return zip(entries, entryDays).compactMap { entry, day in
            guard let day, day >= bucket.startKey, day <= bucket.endKey else { return nil }
            return entry
        }
    }

    // MARK: Breakdown

    public func slices(by groupBy: JarvisUsageGroupBy, in bucket: JarvisUsageBucket? = nil) -> [JarvisUsageSlice] {
        var groups: [String: SliceAccumulator] = [:]
        for entry in entries(in: bucket) {
            let key: String
            let name: String?
            switch groupBy {
            case .project:
                key = entry.projectId ?? "no-project"
                name = entry.projectName
            case .agent:
                key = entry.agent
                name = nil
            case .source:
                key = entry.source
                name = nil
            }
            var group = groups[key] ?? SliceAccumulator(name: name)
            group.add(entry, usesCost: usesCost, measureUSD: false)
            groups[key] = group
        }
        return Self.makeSlices(groups, usesCost: usesCost)
    }
    // MARK: Top tasks

    public func topTasks(in bucket: JarvisUsageBucket? = nil) -> [JarvisUsageTaskRank] {
        topTasks(currency: .dkk, in: bucket, limit: Self.topTaskLimit)
    }

    public func topTasks(
        currency: JarvisUsageCurrency,
        in bucket: JarvisUsageBucket? = nil,
        limit: Int? = topTaskLimit
    ) -> [JarvisUsageTaskRank] {
        struct Accumulator {
            var taskId: String?
            var title: String?
            var source: String
            var dkkValue: Double = 0
            var usdValue: Double = 0
            var hasUsd = false
            var missingUsdForPricedEntry = false
            var hasAnyActivity = false
            var tokens: Double = 0
            var hasTokens = false
            var records = 0
        }
        var accs: [String: Accumulator] = [:]
        for entry in entries(in: bucket) {
            let key = entry.taskId ?? "\(entry.source)-activity"
            var acc = accs[key] ?? Accumulator(taskId: entry.taskId, title: entry.taskTitle, source: entry.source)
            if acc.title == nil { acc.title = entry.taskTitle }
            acc.records += 1
            if entry.metric == "input_tokens" || entry.metric == "output_tokens" {
                acc.tokens += entry.quantity
                acc.hasTokens = true
            }
            let dkk = Self.measure(entry, usesCost: usesCost)
            acc.dkkValue += dkk
            if let usd = entry.costUsd {
                acc.usdValue += usd
                acc.hasUsd = true
            } else if entry.costDkk != nil {
                acc.missingUsdForPricedEntry = true
            }
            if dkk > 0 || (entry.costUsd ?? 0) > 0 {
                acc.hasAnyActivity = true
            }
            accs[key] = acc
        }
        let useUsd = currency == .usd && usesCost
        let ranked: [JarvisUsageTaskRank] = accs.compactMap { key, acc in
            guard acc.hasAnyActivity else { return nil }
            // Without shown costs a task is ranked by the tokens it reported; one that reported none is listed last.
            if !usesCost {
                return JarvisUsageTaskRank(
                    id: key, taskId: acc.taskId, title: acc.title, source: acc.source,
                    value: acc.tokens, hasValue: acc.hasTokens, records: acc.records
                )
            }
            if useUsd {
                if acc.hasUsd && !acc.missingUsdForPricedEntry {
                    guard acc.usdValue > 0 else { return nil }
                    return JarvisUsageTaskRank(
                        id: key, taskId: acc.taskId, title: acc.title,
                        source: acc.source, value: acc.usdValue, hasValue: true
                    )
                }
                return JarvisUsageTaskRank(
                    id: key, taskId: acc.taskId, title: acc.title,
                    source: acc.source, value: 0, hasValue: false
                )
            }
            guard acc.dkkValue > 0 else { return nil }
            return JarvisUsageTaskRank(
                id: key, taskId: acc.taskId, title: acc.title,
                source: acc.source, value: acc.dkkValue, hasValue: true
            )
        }
        .sorted { left, right in
            if left.hasValue != right.hasValue { return left.hasValue }
            if left.value != right.value { return left.value > right.value }
            return left.id < right.id
        }
        if let limit {
            return Array(ranked.prefix(limit))
        }
        return ranked
    }

    // MARK: Buckets

    private static let utcCalendar: Calendar = {
        var calendar = JarvisInsightsDates.calendar
        calendar.timeZone = TimeZone(secondsFromGMT: 0)!
        return calendar
    }()

    private static func utcDayKey(_ date: Date) -> String {
        let parts = utcCalendar.dateComponents([.year, .month, .day], from: date)
        return String(format: "%04d-%02d-%02d", parts.year ?? 0, parts.month ?? 0, parts.day ?? 0)
    }

    private static func makeBuckets(
        report: JarvisUsageReport,
        entryDays: [String?],
        period: JarvisUsagePeriod,
        usesCost: Bool,
        costTotals: [JarvisUsageCostTotal]?,
        currency: JarvisUsageCurrency = .dkk
    ) -> [JarvisUsageBucket] {
        let calendar = utcCalendar
        let end = JarvisInsightsDates.parse(report.to) ?? Date()
        var ranges: [(String, String)] = []
        switch period.bucketKind {
        case .day, .week:
            let first = report.from.flatMap(JarvisInsightsDates.parse)
                ?? period.days.flatMap { calendar.date(byAdding: .day, value: 1 - $0, to: end) }
                ?? (period == .today ? calendar.startOfDay(for: end) : nil)
                ?? calendar.dateInterval(of: .month, for: end)?.start ?? end
            let unit: Calendar.Component = period.bucketKind == .day ? .day : .weekOfYear
            guard var cursor = calendar.dateInterval(of: unit, for: first)?.start,
                  let lastStart = calendar.dateInterval(of: unit, for: end)?.start else { return [] }
            while cursor <= lastStart, ranges.count < maximumBuckets {
                guard let interval = calendar.dateInterval(of: unit, for: cursor),
                      let last = calendar.date(byAdding: .day, value: -1, to: interval.end) else { break }
                ranges.append((utcDayKey(max(interval.start, first)), utcDayKey(min(last, end))))
                cursor = interval.end
            }
        case .month:
            let firstCostMonth = costTotals?.map(\.period).min()
            let earliest = firstCostMonth.flatMap { JarvisInsightsDates.date(fromDayKey: $0 + "-01") }
                ?? report.entries.compactMap { JarvisInsightsDates.parse($0.at) }.min() ?? end
            guard let firstMonth = calendar.dateInterval(of: .month, for: earliest)?.start,
                  let lastMonth = calendar.dateInterval(of: .month, for: end)?.start else { return [] }
            var cursor = firstMonth
            while cursor <= lastMonth {
                guard let interval = calendar.dateInterval(of: .month, for: cursor),
                      let last = calendar.date(byAdding: .day, value: -1, to: interval.end) else { break }
                ranges.append((utcDayKey(interval.start), utcDayKey(last)))
                cursor = interval.end
            }
        }
        var values: [String: Double] = [:]
        if let costTotals {
            for total in costTotals {
                let amount = currency == .usd ? (total.usd ?? 0) : total.dkk
                values[total.period, default: 0] += amount
            }
        } else {
            for (entry, day) in zip(report.entries, entryDays) {
                guard let day else { continue }
                let key = period == .all ? String(day.prefix(7)) : day
                let amount = currency == .usd ? (entry.costUsd ?? 0) : measure(entry, usesCost: usesCost)
                values[key, default: 0] += amount
            }
        }
        return ranges.map { start, end in
            let value: Double
            switch period.bucketKind {
            case .month: value = values[String(start.prefix(7))] ?? 0
            case .day: value = values[start] ?? 0
            case .week: value = values.reduce(0) { sum, entry in
                sum + (entry.key >= start && entry.key <= end ? entry.value : 0)
            }
            }
            return JarvisUsageBucket(startKey: start, endKey: end, kind: period.bucketKind, value: value)
        }
    }
}

public final class JarvisUsageClient: Sendable {
    private let client: JarvisClient
    private static let responseLimit = 4 * 1024 * 1024

    public init(client: JarvisClient) {
        self.client = client
    }

    /// Conditional read for the repository layer: sends If-None-Match when a validator is known and maps 304 to
    /// `notModified`.
    public func fetchReport(
        period: JarvisUsagePeriod,
        validator: String?
    ) async throws -> JarvisFetchResult<JarvisUsageReport> {
        let response = try await client.performAuthenticatedRequest(
            method: .get,
            path: ["usage"],
            queryItems: [URLQueryItem(name: "period", value: period.rawValue)],
            headers: validator.map { ["If-None-Match": $0] } ?? [:],
            idempotent: true,
            additionalSuccessStatuses: [304]
        )
        if response.statusCode == 304 { return .notModified }
        guard response.statusCode == 200, response.body.count <= Self.responseLimit,
              let report = try? JSONDecoder().decode(JarvisUsageReport.self, from: response.body),
              report.isValid, report.period == period.rawValue else {
            throw JarvisInsightsError.invalidResponse
        }
        return .modified(report, validator: response.header("ETag"))
    }

    /// One read of the Azure or GitHub usage routes. A server without the route answers 404, which the page reads as
    /// "not on this server yet". The read is not retried here: both providers throttle, the server keeps its own
    /// back-off, and the page decides when to ask again (`JarvisUsageReadPolicy`).
    func providerRead(_ path: [String], query: [URLQueryItem]) async throws -> Data {
        let response = try await client.performAuthenticatedRequest(
            method: .get, path: path, queryItems: query, headers: ["Cache-Control": "no-store"], idempotent: false
        )
        guard response.statusCode == 200, response.body.count <= Self.responseLimit else {
            throw JarvisInsightsError.invalidResponse
        }
        return response.body
    }

    /// One read per call. The page reloads only on retry, refresh or a period change; nothing polls.
    public func report(period: JarvisUsagePeriod) async throws -> JarvisUsageReport {
        let response = try await client.performAuthenticatedRequest(
            method: .get,
            path: ["usage"],
            queryItems: [URLQueryItem(name: "period", value: period.rawValue)],
            idempotent: true
        )
        guard response.statusCode == 200, response.body.count <= Self.responseLimit,
              let report = try? JSONDecoder().decode(JarvisUsageReport.self, from: response.body),
              report.isValid, report.period == period.rawValue else {
            throw JarvisInsightsError.invalidResponse
        }
        return report
    }
}
