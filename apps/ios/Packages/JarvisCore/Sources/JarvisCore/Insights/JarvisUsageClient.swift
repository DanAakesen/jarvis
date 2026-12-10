import Foundation

public enum JarvisUsagePeriod: String, CaseIterable, Identifiable, Sendable {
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
        case .currentMonth, .lastMonth, .all: nil
        }
    }

    public var bucketKind: JarvisUsageBucketKind {
        switch self {
        case .currentMonth, .lastMonth, .sevenDays, .thirtyDays: .day
        case .ninetyDays: .week
        case .all: .month
        }
    }

    public var localizationKey: JarvisInsightsLocalizationKey {
        switch self {
        case .currentMonth: .usageRangeCurrentMonth
        case .lastMonth: .usageRangeLastMonth
        case .sevenDays: .usageRange7
        case .thirtyDays: .usageRange30
        case .ninetyDays: .usageRange90
        case .all: .usageRangeAll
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

    public var title: String {
        switch self {
        case .feature: "Feature"
        case .project: "Project"
        case .agent: "Agent"
        }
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
    public let estimatedEntries: Int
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
        monthlyCostTotals: [JarvisUsageCostTotal]? = nil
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
    }

    private static func validCost(_ total: JarvisUsageCostTotal, monthly: Bool) -> Bool {
        let day = monthly ? total.period + "-01" : total.period
        guard let date = JarvisInsightsDates.date(fromDayKey: day) else { return false }
        return total.dkk.isFinite && total.dkk >= 0 && total.estimatedEntries >= 0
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
    public let value: Double
    /// Whole percent. Shares of one split always add up to 100.
    public let share: Int
}

public struct JarvisUsageTaskRank: Equatable, Identifiable, Sendable {
    public let id: String
    public let taskId: String?
    public let title: String?
    public let source: String
    public let value: Double
}

public struct JarvisUsageTotals: Equatable, Sendable {
    public let sandboxMinutes: Double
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
    public static let topTaskLimit = 6
    public static let maximumBuckets = 60

    public let period: JarvisUsagePeriod
    public let asOf: Date?
    public let entries: [JarvisUsageEntry]
    public let truncated: Bool
    public let totalEntries: String
    public let usesCost: Bool
    public let hasEstimates: Bool
    public let totalValue: Double
    public let buckets: [JarvisUsageBucket]
    public let toolCalls: [JarvisUsageToolCount]
    public let codexResearchCalls: Int?
    public let toolCallsAreDaily: Bool
    public let toolCallsAvailable: Bool

    public init(report: JarvisUsageReport, period: JarvisUsagePeriod) {
        self.period = period
        asOf = JarvisInsightsDates.parse(report.to)
        entries = report.entries
        truncated = report.truncated
        totalEntries = report.totalEntries
        let costTotals = period == .all ? report.monthlyCostTotals : report.healthCostTotals
        let usesCost = report.entries.contains { $0.costDkk != nil }
            || costTotals?.contains { $0.dkk > 0 || $0.estimatedEntries > 0 } == true
        self.usesCost = usesCost
        hasEstimates = costTotals?.contains { $0.estimatedEntries > 0 } == true
            || report.entries.contains { $0.costDkk != nil && ($0.estimated || $0.costStatus == "estimated") }
        let pricedTotals = usesCost && costTotals?.isEmpty == false ? costTotals : nil
        totalValue = pricedTotals?.reduce(0) { $0 + $1.dkk }
            ?? report.entries.reduce(0) { $0 + Self.measure($1, usesCost: usesCost) }
        buckets = Self.makeBuckets(report: report, period: period, usesCost: usesCost, costTotals: pricedTotals)
        toolCallsAreDaily = report.toolCalls == nil && report.dailyToolUsage != nil
        toolCallsAvailable = report.toolCalls != nil || report.dailyToolUsage != nil
        toolCalls = (report.toolCalls ?? report.dailyToolUsage?.tools ?? [])
            .filter { (Int($0.count) ?? 0) > 0 }
            .sorted { (Int($0.count) ?? 0, $1.tool) > (Int($1.count) ?? 0, $0.tool) }
        codexResearchCalls = report.codexToolCallsToday.map { $0.reduce(0) { $0 + (Int($1.count) ?? 0) } }
    }

    public var isEmpty: Bool { entries.isEmpty && totalValue == 0 }

    /// Real USD cost reported on entries. `healthCostTotals` and `monthlyCostTotals` only carry DKK, so USD is
    /// derived strictly from entry-level `costUsd` and never converted with a synthetic rate.
    public var hasUsdCosts: Bool { entries.contains { $0.costUsd != nil } }

    public var totalUsdCost: Double? {
        guard hasUsdCosts else { return nil }
        return entries.reduce(0) { $0 + ($1.costUsd ?? 0) }
    }

    public func totalCost(in currency: JarvisUsageCurrency) -> Double? {
        switch currency {
        case .dkk: usesCost ? totalValue : nil
        case .usd: totalUsdCost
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
        buckets.map { bucket in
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
            // When DKK healthCostTotals carry daily totals beyond the truncated entry window, keep the bucket total truthful.
            if currency == .dkk, usesCost, bucket.value > sum + 0.0001 {
                bySource["other", default: 0] += bucket.value - sum
            }
            let total = currency == .dkk ? max(bucket.value, sum) : sum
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
        }
        var rows: [String: Accumulator] = [:]
        for entry in entries(in: bucket) {
            guard let model = entry.model?.trimmingCharacters(in: .whitespacesAndNewlines), !model.isEmpty else {
                continue
            }
            var acc = rows[model] ?? Accumulator()
            if entry.metric == "input_tokens" { acc.input += entry.quantity }
            if entry.metric == "output_tokens" { acc.output += entry.quantity }
            if let dkk = entry.costDkk { acc.dkk += dkk; acc.hasDkk = true }
            if let usd = entry.costUsd { acc.usd += usd; acc.hasUsd = true }
            rows[model] = acc
        }
        return rows.map { model, acc in
            JarvisUsageModelRow(
                id: model, model: model, inputTokens: acc.input, outputTokens: acc.output,
                costDkk: acc.dkk, costUsd: acc.usd, hasDkk: acc.hasDkk, hasUsd: acc.hasUsd
            )
        }
        .sorted {
            if $0.costDkk != $1.costDkk { return $0.costDkk > $1.costDkk }
            let lTok = $0.inputTokens + $0.outputTokens
            let rTok = $1.inputTokens + $1.outputTokens
            return lTok != rTok ? lTok > rTok : $0.model < $1.model
        }
    }

    public func breakdownSlices(
        tab: JarvisUsageBreakdownTab,
        currency: JarvisUsageCurrency,
        in bucket: JarvisUsageBucket? = nil
    ) -> [JarvisUsageSlice] {
        var totals: [String: (name: String?, value: Double)] = [:]
        let measureUSD = currency == .usd && hasUsdCosts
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
            let amount: Double = measureUSD ? (entry.costUsd ?? 0) : Self.measure(entry, usesCost: usesCost)
            var current = totals[key] ?? (name, 0)
            current.value += amount
            totals[key] = current
        }
        let ordered = totals
            .filter { $0.value.value > 0 }
            .sorted { ($0.value.value, $1.key) > ($1.value.value, $0.key) }
        let shares = Self.shares(ordered.map(\.value.value))
        return ordered.enumerated().map { index, item in
            JarvisUsageSlice(id: item.key, name: item.value.name, value: item.value.value, share: shares[index])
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
        return JarvisUsageTotals(
            sandboxMinutes: sum(["minutes"]),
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
        return entries.filter { entry in
            guard let date = JarvisInsightsDates.parse(entry.at) else { return false }
            let key = Self.utcDayKey(date)
            return key >= bucket.startKey && key <= bucket.endKey
        }
    }

    // MARK: Breakdown

    public func slices(by groupBy: JarvisUsageGroupBy, in bucket: JarvisUsageBucket? = nil) -> [JarvisUsageSlice] {
        var totals: [String: (name: String?, value: Double)] = [:]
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
            var current = totals[key] ?? (name, 0)
            current.value += Self.measure(entry, usesCost: usesCost)
            totals[key] = current
        }
        let ordered = totals
            .filter { $0.value.value > 0 }
            .sorted { ($0.value.value, $1.key) > ($1.value.value, $0.key) }
        let shares = Self.shares(ordered.map(\.value.value))
        return ordered.enumerated().map { index, item in
            JarvisUsageSlice(id: item.key, name: item.value.name, value: item.value.value, share: shares[index])
        }
    }

    /// Whole-percent shares that add up to exactly 100 (largest remainder), in the order given.
    public static func shares(_ values: [Double]) -> [Int] {
        let total = values.reduce(0, +)
        guard total > 0, !values.isEmpty else { return values.map { _ in 0 } }
        let exact = values.map { $0 / total * 100 }
        var result = exact.map { Int($0.rounded(.down)) }
        var remaining = 100 - result.reduce(0, +)
        let order = exact.indices.sorted {
            let left = exact[$0] - Double(result[$0])
            let right = exact[$1] - Double(result[$1])
            return left == right ? $0 < $1 : left > right
        }
        var cursor = 0
        while remaining > 0, !order.isEmpty {
            result[order[cursor % order.count]] += 1
            remaining -= 1
            cursor += 1
        }
        return result
    }

    // MARK: Top tasks

    public func topTasks(in bucket: JarvisUsageBucket? = nil) -> [JarvisUsageTaskRank] {
        var ranks: [String: JarvisUsageTaskRank] = [:]
        for entry in entries(in: bucket) {
            let key = entry.taskId ?? "\(entry.source)-activity"
            let previous = ranks[key]
            ranks[key] = JarvisUsageTaskRank(
                id: key,
                taskId: entry.taskId,
                title: previous?.title ?? entry.taskTitle,
                source: entry.source,
                value: (previous?.value ?? 0) + Self.measure(entry, usesCost: usesCost)
            )
        }
        return ranks.values
            .filter { $0.value > 0 }
            .sorted { ($0.value, $1.id) > ($1.value, $0.id) }
            .prefix(Self.topTaskLimit)
            .map { $0 }
    }

    // MARK: Buckets

    private static var utcCalendar: Calendar {
        var calendar = JarvisInsightsDates.calendar
        calendar.timeZone = TimeZone(secondsFromGMT: 0)!
        return calendar
    }

    private static func utcDayKey(_ date: Date) -> String {
        let parts = utcCalendar.dateComponents([.year, .month, .day], from: date)
        return String(format: "%04d-%02d-%02d", parts.year ?? 0, parts.month ?? 0, parts.day ?? 0)
    }

    private static func makeBuckets(
        report: JarvisUsageReport,
        period: JarvisUsagePeriod,
        usesCost: Bool,
        costTotals: [JarvisUsageCostTotal]?
    ) -> [JarvisUsageBucket] {
        let calendar = utcCalendar
        let end = JarvisInsightsDates.parse(report.to) ?? Date()
        var ranges: [(String, String)] = []
        switch period.bucketKind {
        case .day, .week:
            let first = report.from.flatMap(JarvisInsightsDates.parse)
                ?? period.days.flatMap { calendar.date(byAdding: .day, value: 1 - $0, to: end) }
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
                values[total.period, default: 0] += total.dkk
            }
        } else {
            for entry in report.entries {
                guard let date = JarvisInsightsDates.parse(entry.at) else { continue }
                let day = utcDayKey(date)
                let key = period == .all ? String(day.prefix(7)) : day
                values[key, default: 0] += measure(entry, usesCost: usesCost)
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
