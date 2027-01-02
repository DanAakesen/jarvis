import Foundation

public enum JarvisProactiveSourceID: String, CaseIterable, Codable, Sendable, Identifiable {
    case todos, calendar, mail, weather, factory, news, travel, x, health, nutrition, notes, memory, location

    public var id: String { rawValue }

    public var localizationKey: JarvisInsightsLocalizationKey {
        switch self {
        case .todos: .proactiveSourceTodos
        case .calendar: .proactiveSourceCalendar
        case .mail: .proactiveSourceMail
        case .weather: .proactiveSourceWeather
        case .factory: .proactiveSourceFactory
        case .news: .proactiveSourceNews
        case .travel: .proactiveSourceTravel
        case .x: .proactiveSourceX
        case .health: .proactiveSourceHealth
        case .nutrition: .proactiveSourceNutrition
        case .notes: .proactiveSourceNotes
        case .memory: .proactiveSourceMemory
        case .location: .proactiveSourceLocation
        }
    }
}

public enum JarvisProactiveCategory: String, CaseIterable, Codable, Sendable, Identifiable {
    case deadline, clash, travel, todo, prep, news, weather, status, suggestion

    public var id: String { rawValue }

    public var localizationKey: JarvisInsightsLocalizationKey {
        switch self {
        case .deadline: .proactiveCategoryDeadline
        case .clash: .proactiveCategoryClash
        case .travel: .proactiveCategoryTravel
        case .todo: .proactiveCategoryTodo
        case .prep: .proactiveCategoryPrep
        case .news: .proactiveCategoryNews
        case .weather: .proactiveCategoryWeather
        case .status: .proactiveCategoryStatus
        case .suggestion: .proactiveCategorySuggestion
        }
    }
}

public enum JarvisProactiveUrgency: String, Codable, Sendable {
    case timeCritical = "time_critical"
    case normal
    case fyi

    public var localizationKey: JarvisInsightsLocalizationKey {
        switch self {
        case .timeCritical: .proactiveUrgencyCritical
        case .normal: .proactiveUrgencyNormal
        case .fyi: .proactiveUrgencyFyi
        }
    }
}

public enum JarvisProactiveItemState: String, Codable, Sendable {
    case new, seen, dismissed, snoozed
}

public struct JarvisProactiveEvidence: Codable, Equatable, Sendable {
    public let source: String
    public let label: String
    public let observedAt: String
}

public struct JarvisProactiveItem: Codable, Equatable, Sendable, Identifiable {
    public let id: String
    public let fewerLikeThis: Bool?
    public let feedback: String?
    public let kind: String
    public let title: String
    public let body: String
    public let category: JarvisProactiveCategory?
    public let urgency: JarvisProactiveUrgency
    public let dueAt: String?
    public let suggestionScope: String?
    public let evidence: [JarvisProactiveEvidence]
    public let state: JarvisProactiveItemState
    public let snoozedUntil: String?
    public let todoAdded: Bool
    public let language: String?
    public let createdAt: String

    public init(
        id: String, kind: String = "finding", title: String, body: String, fewerLikeThis: Bool? = nil, feedback: String? = nil,
        category: JarvisProactiveCategory? = nil, urgency: JarvisProactiveUrgency = .normal,
        dueAt: String? = nil, suggestionScope: String? = nil,
        evidence: [JarvisProactiveEvidence] = [], state: JarvisProactiveItemState = .new,
        snoozedUntil: String? = nil, todoAdded: Bool = false, language: String? = nil, createdAt: String
    ) {
        self.id = id
        self.kind = kind
        self.fewerLikeThis = fewerLikeThis
        self.feedback = feedback
        self.title = title
        self.body = body
        self.category = category
        self.urgency = urgency
        self.dueAt = dueAt
        self.suggestionScope = suggestionScope
        self.evidence = evidence
        self.state = state
        self.snoozedUntil = snoozedUntil
        self.todoAdded = todoAdded
        self.language = language
        self.createdAt = createdAt
    }

    /// A malformed evidence entry is left out, so it does not hide the finding it belongs to.
    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        id = try values.decode(String.self, forKey: .id)
        fewerLikeThis = try values.decodeIfPresent(Bool.self, forKey: .fewerLikeThis)
        feedback = try values.decodeIfPresent(String.self, forKey: .feedback)
        kind = try values.decodeIfPresent(String.self, forKey: .kind) ?? "finding"
        title = try values.decode(String.self, forKey: .title)
        body = try values.decode(String.self, forKey: .body)
        category = try values.decodeIfPresent(JarvisProactiveCategory.self, forKey: .category)
        urgency = try values.decode(JarvisProactiveUrgency.self, forKey: .urgency)
        dueAt = try values.decodeIfPresent(String.self, forKey: .dueAt)
        suggestionScope = try values.decodeIfPresent(String.self, forKey: .suggestionScope)
        evidence = try values.decodeIfPresent(JarvisLossyArray<JarvisProactiveEvidence>.self, forKey: .evidence)?.elements ?? []
        state = try values.decode(JarvisProactiveItemState.self, forKey: .state)
        snoozedUntil = try values.decodeIfPresent(String.self, forKey: .snoozedUntil)
        todoAdded = try values.decodeIfPresent(Bool.self, forKey: .todoAdded) ?? false
        language = try values.decodeIfPresent(String.self, forKey: .language)
        createdAt = try values.decode(String.self, forKey: .createdAt)
    }

    var isValid: Bool {
        !id.isEmpty && title.count <= 200 && body.count <= 10_000 && evidence.count <= 50
            && (dueAt.map { JarvisInsightsDates.parse($0) != nil } ?? true)
            && JarvisInsightsDates.parse(createdAt) != nil
    }

    func with(state: JarvisProactiveItemState? = nil, todoAdded: Bool? = nil) -> JarvisProactiveItem {
        JarvisProactiveItem(
            id: id, kind: kind, title: title, body: body, fewerLikeThis: fewerLikeThis, feedback: feedback, category: category, urgency: urgency, dueAt: dueAt,
            suggestionScope: suggestionScope, evidence: evidence, state: state ?? self.state, snoozedUntil: snoozedUntil,
            todoAdded: todoAdded ?? self.todoAdded, language: language, createdAt: createdAt
        )
    }
}

public enum JarvisProactiveRunStatus: String, Codable, Sendable {
    case running, done, failed, skipped, cancelled

    public var localizationKey: JarvisInsightsLocalizationKey {
        switch self {
        case .running: .proactiveRunRunning
        case .done: .proactiveRunDone
        case .failed: .proactiveRunFailed
        case .skipped: .proactiveRunSkipped
        case .cancelled: .proactiveRunCancelled
        }
    }
}

public struct JarvisProactiveRun: Codable, Equatable, Sendable, Identifiable {
    public let id: String
    public let trigger: String
    public let slot: String?
    public let status: JarvisProactiveRunStatus
    public let reason: String?
    public let startedAt: String
    public let finishedAt: String?
    public let findingCount: Int

    public init(
        id: String, trigger: String = "scheduled", slot: String? = nil, status: JarvisProactiveRunStatus,
        reason: String? = nil, startedAt: String, finishedAt: String? = nil, findingCount: Int = 0
    ) {
        self.id = id
        self.trigger = trigger
        self.slot = slot
        self.status = status
        self.reason = reason
        self.startedAt = startedAt
        self.finishedAt = finishedAt
        self.findingCount = findingCount
    }

    var isValid: Bool {
        ["scheduled", "catchup", "manual"].contains(trigger) && findingCount >= 0
            && JarvisInsightsDates.parse(startedAt) != nil
            && (finishedAt.map { JarvisInsightsDates.parse($0) != nil } ?? true)
    }

    /// When the run last did something: finished if it did, otherwise started.
    public var occurredAt: String { finishedAt ?? startedAt }
}

public struct JarvisProactiveSourceStatus: Codable, Equatable, Sendable, Identifiable {
    public let id: JarvisProactiveSourceID
    public let enabled: Bool
    public let state: String
    public let reason: String?
    public let observedAt: String?

    public init(id: JarvisProactiveSourceID, enabled: Bool, state: String, reason: String? = nil, observedAt: String? = nil) {
        self.id = id
        self.enabled = enabled
        self.state = state
        self.reason = reason
        self.observedAt = observedAt
    }
}

public enum JarvisProactiveBudgetState: String, Codable, Sendable {
    case ok, warn, exhausted

    public var localizationKey: JarvisInsightsLocalizationKey {
        switch self {
        case .ok: .proactiveBudgetOk
        case .warn: .proactiveBudgetWarn
        case .exhausted: .proactiveBudgetExhausted
        }
    }
}

public struct JarvisProactiveBudget: Codable, Equatable, Sendable {
    public let month: String
    public let monthlyLimitDkk: Double
    public let estimatedSpendDkk: Double
    public let state: JarvisProactiveBudgetState

    public init(month: String, monthlyLimitDkk: Double, estimatedSpendDkk: Double, state: JarvisProactiveBudgetState) {
        self.month = month
        self.monthlyLimitDkk = monthlyLimitDkk
        self.estimatedSpendDkk = estimatedSpendDkk
        self.state = state
    }

    /// Share of the monthly limit already spent, 0 to 1. A zero limit counts as fully used.
    public var usedFraction: Double {
        guard monthlyLimitDkk > 0 else { return 1 }
        return min(1, max(0, estimatedSpendDkk / monthlyLimitDkk))
    }
}

public struct JarvisProactiveStatus: Codable, Equatable, Sendable {
    public let paused: Bool
    public let quietNow: Bool
    public let nextSlotAt: String?
    public let lastRun: JarvisProactiveRun?
    public let budget: JarvisProactiveBudget
    public let sources: [JarvisProactiveSourceStatus]
    public let background: PiBrainStatus?

    private enum CodingKeys: String, CodingKey {
        case paused, quietNow, nextSlotAt, lastRun, budget, sources, background
    }

    public init(
        paused: Bool, quietNow: Bool = false, nextSlotAt: String?, lastRun: JarvisProactiveRun?,
        budget: JarvisProactiveBudget, sources: [JarvisProactiveSourceStatus],
        background: PiBrainStatus? = nil
    ) {
        self.paused = paused
        self.quietNow = quietNow
        self.nextSlotAt = nextSlotAt
        self.lastRun = lastRun
        self.budget = budget
        self.sources = sources
        self.background = background
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        paused = try container.decode(Bool.self, forKey: .paused)
        quietNow = try container.decodeIfPresent(Bool.self, forKey: .quietNow) ?? false
        nextSlotAt = try container.decodeIfPresent(String.self, forKey: .nextSlotAt)
        lastRun = try container.decodeIfPresent(JarvisProactiveRun.self, forKey: .lastRun)
        budget = try container.decode(JarvisProactiveBudget.self, forKey: .budget)
        sources = try container.decode([JarvisProactiveSourceStatus].self, forKey: .sources)
        background = try container.decodeIfPresent(PiBrainStatus.self, forKey: .background)
    }

    var isValid: Bool {
        (nextSlotAt.map { JarvisInsightsDates.parse($0) != nil } ?? true)
            && (lastRun?.isValid ?? true)
            && budget.monthlyLimitDkk.isFinite && budget.monthlyLimitDkk >= 0
            && budget.estimatedSpendDkk.isFinite && budget.estimatedSpendDkk >= 0
            && Set(sources.map(\.id)).count == sources.count
    }
}

public enum JarvisProactiveScope: String, CaseIterable, Codable, Sendable, Identifiable {
    case all, personal, work

    public var id: String { rawValue }

    public var localizationKey: JarvisInsightsLocalizationKey {
        switch self {
        case .all: .editorScopeAll
        case .personal: .editorScopePersonal
        case .work: .editorScopeWork
        }
    }
}

public struct JarvisProactiveToggle<ID: Codable & Hashable & Sendable>: Codable, Equatable, Sendable {
    public let id: ID
    public var enabled: Bool

    public init(id: ID, enabled: Bool) {
        self.id = id
        self.enabled = enabled
    }
}

/// Briefing and digest times, Danish local time, as `HH:MM`.
public struct JarvisProactiveSchedule: Codable, Equatable, Sendable {
    public struct Briefing: Codable, Equatable, Sendable {
        public var morning: String
        public var evening: String

        public init(morning: String, evening: String) {
            self.morning = morning
            self.evening = evening
        }
    }

    public var briefingTimes: Briefing
    public var digestTimes: [String]

    public init(briefingTimes: Briefing, digestTimes: [String]) {
        self.briefingTimes = briefingTimes
        self.digestTimes = digestTimes
    }

    public static let digestCountRange = 1...6

    public static func isValidTime(_ value: String) -> Bool {
        value.range(of: "^([01][0-9]|2[0-3]):[0-5][0-9]$", options: .regularExpression) != nil
    }

    /// Minutes after midnight for a valid `HH:MM`, nil otherwise.
    public static func minutes(_ value: String) -> Int? {
        guard isValidTime(value), let hours = Int(value.prefix(2)), let minutes = Int(value.suffix(2)) else { return nil }
        return hours * 60 + minutes
    }

    public static func time(minutes: Int) -> String {
        let clamped = min(max(minutes, 0), 24 * 60 - 1)
        return String(format: "%02d:%02d", clamped / 60, clamped % 60)
    }

    /// The time a new digest slot starts at: an hour after the last one, never past 23:59. Nil when no valid slot is left.
    public static func nextDigestTime(after values: [String]) -> String? {
        guard values.count < digestCountRange.upperBound,
              let last = values.last.flatMap(minutes(_:)), last < 24 * 60 - 1 else { return nil }
        return time(minutes: min(last + 60, 24 * 60 - 1))
    }

    /// One to six strictly increasing times.
    public static func isValidDigestList(_ values: [String]) -> Bool {
        digestCountRange.contains(values.count) && values.allSatisfy(isValidTime)
            && zip(values, values.dropFirst()).allSatisfy { $0 < $1 }
    }

    /// The morning briefing is strictly before the evening one; equal or reversed times are refused by the server.
    public static func isValidBriefingOrder(morning: String, evening: String) -> Bool {
        guard let first = minutes(morning), let second = minutes(evening) else { return false }
        return first < second
    }

    public var isValid: Bool {
        Self.isValidBriefingOrder(morning: briefingTimes.morning, evening: briefingTimes.evening)
            && Self.isValidDigestList(digestTimes)
    }
}

/// What the stream counted today against the owner's X post allowance; `received` is nil when it could not be read.
public struct JarvisXDailyPosts: Decodable, Equatable, Sendable {
    public let utcDay: String?
    public let received: Int?
    public let cap: Int
    public let remaining: Int?
    public let pausedByCap: Bool
}

public enum JarvisXAllowance {
    public static let range = 0...1_000
}

public enum JarvisXAllowanceWrite: Equatable, Sendable {
    case saved(cap: Int, posts: JarvisXDailyPosts?)
    case conflict(currentCap: Int?)
}

/// A news feed with its priority, as the server sends and accepts it (`newsFeedItems`).
public struct JarvisNewsFeedItem: Codable, Equatable, Sendable {
    public let url: String
    public let priority: JarvisSourcePriority

    public init(url: String, priority: JarvisSourcePriority) {
        self.url = url
        self.priority = priority
    }
}

public struct JarvisProactiveConfig: Decodable, Equatable, Sendable {
    public let paused: Bool
    public let monthlyBudgetDkk: Int
    public let monthlyBudgetMaxDkk: Int
    public let backgroundTurnsPerDay: Int
    public let sources: [JarvisProactiveToggle<JarvisProactiveSourceID>]
    public let categories: [JarvisProactiveToggle<JarvisProactiveCategory>]
    public let suggestionScope: JarvisProactiveScope
    public let newsFeeds: [String]
    /// `nil` when the server does not rank feeds, or sent a list that does not match `newsFeeds`: feeds are then
    /// plain addresses and no priority is shown or sent.
    public let newsFeedItems: [JarvisNewsFeedItem]?
    public let brainInstructions: String?
    public let revision: String
    public let preferences: [String]
    /// Owner controls the deployed backend may not send yet. `nil` means "not offered", never zero or off.
    public let dailyOutreachLimit: Int?
    public let dailyXWatchChecksLimit: Int?
    public let repositoryEvents: Bool?
    public let schedule: JarvisProactiveSchedule?
    /// Read-only here: saved by its own guarded write (`JarvisProactiveClient.updateXDailyPostCap`).
    public internal(set) var xDailyPostCap: Int?
    public internal(set) var xDailyPosts: JarvisXDailyPosts?

    private enum CodingKeys: String, CodingKey {
        case paused, monthlyBudgetDkk, monthlyBudgetMaxDkk, backgroundTurnsPerDay
        case sources, categories, suggestionScope, newsFeeds, newsFeedItems, brainInstructions, revision, preferences
        case dailyOutreachLimit, dailyXWatchChecksLimit, repositoryEvents, schedule
        case xDailyPostCap, xDailyPosts
    }

    public init(
        paused: Bool = false,
        monthlyBudgetDkk: Int = 50,
        monthlyBudgetMaxDkk: Int = JarvisProactiveLimits.defaultMonthlyBudgetMaxDkk,
        backgroundTurnsPerDay: Int = 12,
        sources: [JarvisProactiveToggle<JarvisProactiveSourceID>]? = nil,
        categories: [JarvisProactiveToggle<JarvisProactiveCategory>]? = nil,
        suggestionScope: JarvisProactiveScope = .all,
        newsFeeds: [String] = [],
        newsFeedItems: [JarvisNewsFeedItem]? = nil,
        brainInstructions: String? = nil,
        revision: String = String(repeating: "a", count: 64),
        preferences: [String] = [],
        dailyOutreachLimit: Int? = nil,
        dailyXWatchChecksLimit: Int? = nil,
        repositoryEvents: Bool? = nil,
        schedule: JarvisProactiveSchedule? = nil,
        xDailyPostCap: Int? = nil,
        xDailyPosts: JarvisXDailyPosts? = nil
    ) {
        self.dailyOutreachLimit = dailyOutreachLimit
        self.dailyXWatchChecksLimit = dailyXWatchChecksLimit
        self.repositoryEvents = repositoryEvents
        self.schedule = schedule
        self.xDailyPostCap = xDailyPostCap
        self.xDailyPosts = xDailyPosts
        self.paused = paused
        self.monthlyBudgetDkk = monthlyBudgetDkk
        self.monthlyBudgetMaxDkk = monthlyBudgetMaxDkk
        self.backgroundTurnsPerDay = backgroundTurnsPerDay
        self.sources = sources ?? JarvisProactiveSourceID.allCases.map { JarvisProactiveToggle(id: $0, enabled: true) }
        self.categories = categories ?? JarvisProactiveCategory.allCases.map { JarvisProactiveToggle(id: $0, enabled: true) }
        self.suggestionScope = suggestionScope
        self.newsFeeds = newsFeeds
        self.newsFeedItems = newsFeedItems
        self.brainInstructions = brainInstructions
        self.revision = revision
        self.preferences = preferences
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        paused = try container.decode(Bool.self, forKey: .paused)
        monthlyBudgetDkk = try container.decode(Int.self, forKey: .monthlyBudgetDkk)
        monthlyBudgetMaxDkk = try container.decodeIfPresent(Int.self, forKey: .monthlyBudgetMaxDkk)
            ?? JarvisProactiveLimits.defaultMonthlyBudgetMaxDkk
        backgroundTurnsPerDay = try container.decode(Int.self, forKey: .backgroundTurnsPerDay)
        sources = try container.decode([JarvisProactiveToggle<JarvisProactiveSourceID>].self, forKey: .sources)
        categories = try container.decode([JarvisProactiveToggle<JarvisProactiveCategory>].self, forKey: .categories)
        suggestionScope = try container.decode(JarvisProactiveScope.self, forKey: .suggestionScope)
        let feeds = try container.decode([String].self, forKey: .newsFeeds)
        newsFeeds = feeds
        let items = try? container.decodeIfPresent([JarvisNewsFeedItem].self, forKey: .newsFeedItems)
        newsFeedItems = items.flatMap { $0.map(\.url) == feeds ? $0 : nil }
        brainInstructions = try container.decodeIfPresent(String.self, forKey: .brainInstructions)
        revision = try container.decode(String.self, forKey: .revision)
        preferences = try container.decode([String].self, forKey: .preferences)
        // Optional owner controls decode leniently: a malformed one is "not offered", not a failed settings read.
        dailyOutreachLimit = try? container.decodeIfPresent(Int.self, forKey: .dailyOutreachLimit)
        dailyXWatchChecksLimit = try? container.decodeIfPresent(Int.self, forKey: .dailyXWatchChecksLimit)
        repositoryEvents = try? container.decodeIfPresent(Bool.self, forKey: .repositoryEvents)
        schedule = (try? container.decodeIfPresent(JarvisProactiveSchedule.self, forKey: .schedule)).flatMap { $0.isValid ? $0 : nil }
        xDailyPostCap = try? container.decodeIfPresent(Int.self, forKey: .xDailyPostCap)
        xDailyPosts = try? container.decodeIfPresent(JarvisXDailyPosts.self, forKey: .xDailyPosts)
    }

    var isValid: Bool {
        monthlyBudgetMaxDkk >= 0
            && JarvisProactiveLimits.budgetRange(max: monthlyBudgetMaxDkk).contains(monthlyBudgetDkk)
            && JarvisProactiveLimits.backgroundTurnsRange.contains(backgroundTurnsPerDay)
            && sources.count == JarvisProactiveSourceID.allCases.count
            && Set(sources.map(\.id)).count == sources.count
            && categories.count == JarvisProactiveCategory.allCases.count
            && Set(categories.map(\.id)).count == categories.count
            && newsFeeds.allSatisfy { $0.count <= JarvisProactiveLimits.feedLength }
            && revision.range(of: "^[a-f0-9]{64}$", options: .regularExpression) != nil
            && preferences.count <= JarvisProactiveLimits.preferenceCount
            && preferences.allSatisfy { $0.count <= JarvisProactiveLimits.preferenceLength }
    }
}

public enum JarvisProactiveLimits {
    public static let defaultMonthlyBudgetMaxDkk = 100
    public static let budgetRange = 0...defaultMonthlyBudgetMaxDkk
    public static func budgetRange(max: Int) -> ClosedRange<Int> { 0...Swift.max(0, max) }
    public static let brainInstructionsLength = 16_000
    public static let preferenceCount = 12
    public static let preferenceLength = 300
    public static let feedCount = 10
    public static let feedLength = 300
    public static let backgroundTurnsRange = 1...30
}

/// Only the schedule parts that changed.
public struct JarvisProactiveSchedulePatch: Encodable, Equatable, Sendable {
    public var briefingTimes: JarvisProactiveSchedule.Briefing?
    public var digestTimes: [String]?

    public init(briefingTimes: JarvisProactiveSchedule.Briefing? = nil, digestTimes: [String]? = nil) {
        self.briefingTimes = briefingTimes
        self.digestTimes = digestTimes
    }
}

/// Only the fields that changed. Fields left `nil` are not sent, so the backend keeps its values.
public struct JarvisProactiveSettingsPatch: Encodable, Equatable, Sendable {
    public var paused: Bool?
    public var monthlyBudgetDkk: Int?
    public var backgroundTurnsPerDay: Int?
    public var sources: [JarvisProactiveToggle<JarvisProactiveSourceID>]?
    public var categories: [JarvisProactiveToggle<JarvisProactiveCategory>]?
    public var suggestionScope: JarvisProactiveScope?
    public var newsFeeds: [String]?
    /// Sent instead of `newsFeeds` when the server ranks feeds: the server rejects both in one write.
    public var newsFeedItems: [JarvisNewsFeedItem]?
    public var brainInstructions: String?
    public var dailyOutreachLimit: Int?
    public var dailyXWatchChecksLimit: Int?
    public var repositoryEvents: Bool?
    public var schedule: JarvisProactiveSchedulePatch?
    public let expectedRevision: String

    public init(
        paused: Bool? = nil,
        monthlyBudgetDkk: Int? = nil,
        backgroundTurnsPerDay: Int? = nil,
        sources: [JarvisProactiveToggle<JarvisProactiveSourceID>]? = nil,
        categories: [JarvisProactiveToggle<JarvisProactiveCategory>]? = nil,
        suggestionScope: JarvisProactiveScope? = nil,
        newsFeeds: [String]? = nil,
        newsFeedItems: [JarvisNewsFeedItem]? = nil,
        brainInstructions: String? = nil,
        dailyOutreachLimit: Int? = nil,
        dailyXWatchChecksLimit: Int? = nil,
        repositoryEvents: Bool? = nil,
        schedule: JarvisProactiveSchedulePatch? = nil,
        expectedRevision: String
    ) {
        self.dailyOutreachLimit = dailyOutreachLimit
        self.dailyXWatchChecksLimit = dailyXWatchChecksLimit
        self.repositoryEvents = repositoryEvents
        self.schedule = schedule
        self.paused = paused
        self.monthlyBudgetDkk = monthlyBudgetDkk
        self.backgroundTurnsPerDay = backgroundTurnsPerDay
        self.sources = sources
        self.categories = categories
        self.suggestionScope = suggestionScope
        self.newsFeeds = newsFeeds
        self.newsFeedItems = newsFeedItems
        self.brainInstructions = brainInstructions
        self.expectedRevision = expectedRevision
    }

    public var isEmpty: Bool {
        paused == nil && monthlyBudgetDkk == nil && sources == nil && categories == nil
            && backgroundTurnsPerDay == nil && suggestionScope == nil && newsFeeds == nil && newsFeedItems == nil
            && brainInstructions == nil
            && dailyOutreachLimit == nil && dailyXWatchChecksLimit == nil && repositoryEvents == nil && schedule == nil
    }
}

public enum JarvisProactiveIssue: Equatable, Sendable {
    case budgetOutOfRange
    case invalidBrainInstructions
    case invalidFeed
    case tooManyFeeds
    case tooManyPreferences
    case dailyLimitOutOfRange
    case invalidScheduleTime
    case briefingOrder

    public var localizationKey: JarvisInsightsLocalizationKey {
        switch self {
        case .budgetOutOfRange: .editorIssueBudget
        case .invalidBrainInstructions: .editorIssueBrainInstructions
        case .invalidFeed, .tooManyFeeds: .editorIssueFeeds
        case .tooManyPreferences: .editorIssuePreferences
        case .dailyLimitOutOfRange: .editorIssueDailyLimit
        case .invalidScheduleTime: .editorIssueScheduleTime
        case .briefingOrder: .editorIssueBriefingOrder
        }
    }
}

/// The values being edited. Budget and feeds stay as text while typing and are checked before they are saved.
public struct JarvisProactiveSettingsDraft: Equatable, Sendable {
    public var budgetText: String
    public let monthlyBudgetMaxDkk: Int
    public var backgroundTurnsPerDay: Int
    public var sources: [JarvisProactiveToggle<JarvisProactiveSourceID>]
    public var categories: [JarvisProactiveToggle<JarvisProactiveCategory>]
    public var scope: JarvisProactiveScope
    public var feedsText: String
    /// Priorities other than Normal, by feed address. Only used when the server ranks feeds.
    public private(set) var feedPriorities: [String: JarvisSourcePriority]
    public let ranksFeeds: Bool
    public var brainInstructions: String?
    public var preferences: [String]
    /// `nil` while the backend does not offer the control; a control is never invented.
    public var dailyOutreachLimit: Int?
    public var dailyXWatchChecksLimit: Int?
    public var repositoryEvents: Bool?
    public var briefingMorning: String?
    public var briefingEvening: String?
    public var digestTimes: [String]?

    public static let dailyLimitRange = 0...24

    public init(_ settings: JarvisProactiveConfig) {
        dailyOutreachLimit = settings.dailyOutreachLimit
        dailyXWatchChecksLimit = settings.dailyXWatchChecksLimit
        repositoryEvents = settings.repositoryEvents
        briefingMorning = settings.schedule?.briefingTimes.morning
        briefingEvening = settings.schedule?.briefingTimes.evening
        digestTimes = settings.schedule?.digestTimes
        budgetText = String(settings.monthlyBudgetDkk)
        monthlyBudgetMaxDkk = settings.monthlyBudgetMaxDkk
        backgroundTurnsPerDay = settings.backgroundTurnsPerDay
        sources = settings.sources
        categories = settings.categories
        scope = settings.suggestionScope
        feedsText = settings.newsFeeds.joined(separator: "\n")
        ranksFeeds = settings.newsFeedItems != nil
        feedPriorities = Dictionary(
            (settings.newsFeedItems ?? []).filter { $0.priority != .normal }.map { (Self.feedKey($0.url), $0.priority) },
            uniquingKeysWith: { first, _ in first }
        )
        brainInstructions = settings.brainInstructions
        preferences = settings.preferences
    }

    public var budgetRange: ClosedRange<Int> {
        JarvisProactiveLimits.budgetRange(max: monthlyBudgetMaxDkk)
    }

    public var budget: Int? {
        Self.parseWholeBudget(budgetText, max: monthlyBudgetMaxDkk)
    }

    public static func parseWholeBudget(_ raw: String, max: Int) -> Int? {
        let trimmed = raw.trimmingCharacters(in: .whitespaces)
        guard !trimmed.isEmpty,
              trimmed.unicodeScalars.allSatisfy({ $0.value >= 48 && $0.value <= 57 }),
              let value = Int(trimmed),
              JarvisProactiveLimits.budgetRange(max: max).contains(value) else {
            return nil
        }
        return value
    }

    public var feeds: [String] {
        feedsText.split(whereSeparator: \.isNewline)
            .map { $0.trimmingCharacters(in: .whitespaces) }
            .filter { !$0.isEmpty }
    }

    /// The address the backend treats as the feed's identity: lower-case scheme and host, no fragment, an empty path as
    /// `/`. Two spellings of one address share one priority, as they do on the server.
    public static func feedKey(_ value: String) -> String {
        guard var components = URLComponents(string: value) else { return value }
        components.scheme = components.scheme?.lowercased()
        components.host = components.host?.lowercased()
        components.fragment = nil
        if components.path.isEmpty { components.path = "/" }
        return components.string ?? value
    }

    /// Priorities are stored by `feedKey`, so look them up and change them through these two functions.
    public func feedPriority(for feed: String) -> JarvisSourcePriority { feedPriorities[Self.feedKey(feed)] ?? .normal }

    public mutating func setFeedPriority(_ priority: JarvisSourcePriority, for feed: String) {
        guard ranksFeeds else { return }
        let key = Self.feedKey(feed)
        if priority == .normal { feedPriorities[key] = nil } else { feedPriorities[key] = priority }
    }

    public mutating func addFeed(_ feed: String) {
        feedsText = (feeds + [feed]).joined(separator: "\n")
    }

    public mutating func removeFeed(at index: Int) {
        var current = feeds
        guard current.indices.contains(index) else { return }
        let removed = current.remove(at: index)
        feedsText = current.joined(separator: "\n")
        let key = Self.feedKey(removed)
        if !current.contains(where: { Self.feedKey($0) == key }) { feedPriorities[key] = nil }
    }

    /// Adopts another draft's feed list and priorities; priorities are kept only where this server ranks feeds.
    fileprivate mutating func takeFeeds(from other: JarvisProactiveSettingsDraft) {
        feedsText = other.feedsText
        feedPriorities = ranksFeeds ? other.feedPriorities : [:]
    }

    /// Every feed with its priority, in order, each address once: the server refuses a ranked list that names one
    /// address twice, and a repeated address has one priority.
    var feedItems: [JarvisNewsFeedItem] {
        var seen = Set<String>()
        return feeds.filter { seen.insert(Self.feedKey($0)).inserted }
            .map { JarvisNewsFeedItem(url: $0, priority: feedPriority(for: $0)) }
    }

    /// Whether the feed list as typed differs from the server's, comparing addresses the way the server does so a
    /// repeated or differently spelled address on the server does not read as an edit.
    private func feedsDiffer(from settings: JarvisProactiveConfig) -> Bool {
        let mine = feeds.map { ($0, feedPriority(for: $0)) }
        let theirs = (settings.newsFeedItems ?? []).map { ($0.url, $0.priority) }
        guard mine.count == theirs.count else { return true }
        return zip(mine, theirs).contains { Self.feedKey($0.0) != Self.feedKey($1.0) || $0.1 != $1.1 }
    }

    static func isValidFeed(_ value: String) -> Bool {
        guard value.count <= JarvisProactiveLimits.feedLength,
              let components = URLComponents(string: value),
              components.scheme?.lowercased() == "https",
              let host = components.host, !host.isEmpty,
              components.user == nil, components.password == nil else { return false }
        return true
    }

    public var issues: [JarvisProactiveIssue] {
        var result: [JarvisProactiveIssue] = []
        if budget == nil { result.append(.budgetOutOfRange) }
        if let brainInstructions, brainInstructions.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            || brainInstructions.utf16.count > JarvisProactiveLimits.brainInstructionsLength { result.append(.invalidBrainInstructions) }
        let feeds = feeds
        if feeds.count > JarvisProactiveLimits.feedCount { result.append(.tooManyFeeds) }
        if !feeds.allSatisfy(Self.isValidFeed) { result.append(.invalidFeed) }
        if preferences.count > JarvisProactiveLimits.preferenceCount { result.append(.tooManyPreferences) }
        let limits = [dailyOutreachLimit, dailyXWatchChecksLimit].compactMap { $0 }
        if !limits.allSatisfy({ Self.dailyLimitRange.contains($0) }) { result.append(.dailyLimitOutOfRange) }
        let briefings = [briefingMorning, briefingEvening].compactMap { $0 }
        let digestValid = digestTimes.map(JarvisProactiveSchedule.isValidDigestList) ?? true
        let briefingsValid = briefings.allSatisfy(JarvisProactiveSchedule.isValidTime)
        if !briefingsValid || !digestValid { result.append(.invalidScheduleTime) }
        if briefingsValid, let morning = briefingMorning, let evening = briefingEvening,
           !JarvisProactiveSchedule.isValidBriefingOrder(morning: morning, evening: evening) {
            result.append(.briefingOrder)
        }
        return result
    }

    public var isValid: Bool { issues.isEmpty }

    /// The smallest patch that turns `settings` into this draft; `nil` when the draft is invalid.
    public func patch(from settings: JarvisProactiveConfig) -> JarvisProactiveSettingsPatch? {
        guard isValid, let budget else { return nil }
        var patch = JarvisProactiveSettingsPatch(expectedRevision: settings.revision)
        if budget != settings.monthlyBudgetDkk { patch.monthlyBudgetDkk = budget }
        if backgroundTurnsPerDay != settings.backgroundTurnsPerDay {
            patch.backgroundTurnsPerDay = backgroundTurnsPerDay
        }
        let changedSources = sources.filter { toggle in
            settings.sources.first { $0.id == toggle.id }?.enabled != toggle.enabled
        }
        if !changedSources.isEmpty { patch.sources = changedSources }
        let changedCategories = categories.filter { toggle in
            settings.categories.first { $0.id == toggle.id }?.enabled != toggle.enabled
        }
        if !changedCategories.isEmpty { patch.categories = changedCategories }
        if scope != settings.suggestionScope { patch.suggestionScope = scope }
        if ranksFeeds {
            if feedsDiffer(from: settings) { patch.newsFeedItems = feedItems }
        } else if feeds != settings.newsFeeds {
            patch.newsFeeds = feeds
        }
        if brainInstructions != settings.brainInstructions { patch.brainInstructions = brainInstructions }
        if let limit = dailyOutreachLimit, limit != settings.dailyOutreachLimit { patch.dailyOutreachLimit = limit }
        if let limit = dailyXWatchChecksLimit, limit != settings.dailyXWatchChecksLimit {
            patch.dailyXWatchChecksLimit = limit
        }
        if let enabled = repositoryEvents, enabled != settings.repositoryEvents { patch.repositoryEvents = enabled }
        var schedule = JarvisProactiveSchedulePatch()
        if let morning = briefingMorning, let evening = briefingEvening,
           morning != settings.schedule?.briefingTimes.morning || evening != settings.schedule?.briefingTimes.evening {
            schedule.briefingTimes = .init(morning: morning, evening: evening)
        }
        if let digestTimes, digestTimes != settings.schedule?.digestTimes { schedule.digestTimes = digestTimes }
        if schedule != JarvisProactiveSchedulePatch() { patch.schedule = schedule }
        return patch
    }
}

public enum JarvisProactiveSaveState: Equatable, Sendable {
    case idle
    case saving
    case saved
    case failed(JarvisInsightsFailure)
}

/// The settings editor: edits stay in the draft until a save succeeds; a failed save keeps them and can be retried.
public struct JarvisProactiveSettingsEditor: Equatable, Sendable {
    public private(set) var saved: JarvisProactiveConfig
    public var draft: JarvisProactiveSettingsDraft
    public private(set) var state: JarvisProactiveSaveState = .idle
    private var sentDraft: JarvisProactiveSettingsDraft?

    public init(settings: JarvisProactiveConfig) {
        saved = settings
        draft = JarvisProactiveSettingsDraft(settings)
    }

    public var isDirty: Bool { draft != JarvisProactiveSettingsDraft(saved) }
    /// True when the draft is valid and produces a non-empty patch against `saved`.
    public var hasPendingPatch: Bool {
        guard let patch = draft.patch(from: saved) else { return false }
        return !patch.isEmpty
    }
    public var isFailed: Bool {
        if case .failed = state { return true }
        return false
    }
    public var canConfirm: Bool { state != .saving && hasPendingPatch }
    public var canRetry: Bool {
        if case .failed = state { return hasPendingPatch }
        return false
    }

    /// Starts a save. Captures the sent snapshot so edits made while the request is in flight can be preserved
    /// when `saveSucceeded(_:)` adopts the server response.
    public mutating func beginSave() -> JarvisProactiveSettingsPatch? {
        guard state != .saving, let patch = draft.patch(from: saved), !patch.isEmpty else { return nil }
        sentDraft = draft
        state = .saving
        return patch
    }

    /// Adopts the server's saved response and rebases only edits made since `beginSave()` captured the sent snapshot.
    public mutating func saveSucceeded(_ settings: JarvisProactiveConfig) {
        let baseline = sentDraft ?? JarvisProactiveSettingsDraft(saved)
        let merged = Self.merge(draft: draft, since: baseline, onto: settings, yielding: [])
        sentDraft = nil
        saved = carryingGuarded(settings)
        draft = merged
        state = (merged == JarvisProactiveSettingsDraft(settings)) ? .saved : .idle
    }

    /// The ordinary settings write does not own the X allowance: its response omits it, so the held allowance stays.
    private func carryingGuarded(_ settings: JarvisProactiveConfig) -> JarvisProactiveConfig {
        var adopted = settings
        adopted.xDailyPostCap = saved.xDailyPostCap
        adopted.xDailyPosts = saved.xDailyPosts
        return adopted
    }

    /// Adopts the result of a guarded X allowance write without touching the draft.
    public mutating func adoptGuarded(xCap: Int? = nil, xPosts: JarvisXDailyPosts? = nil) {
        if let xCap {
            saved.xDailyPostCap = xCap
            saved.xDailyPosts = xPosts
        }
    }

    public mutating func saveFailed(_ error: Error) {
        sentDraft = nil
        state = .failed(JarvisInsightsFailure(error))
    }

    /// Clears a previous failure before an explicit retry or a new user edit.
    public mutating func clearFailure() {
        if case .failed = state { state = .idle }
    }

    /// The settings the owner changed here that someone else changed to a different value since `saved` was read.
    /// Edits to other fields never conflict; they merge.
    public func conflicts(with settings: JarvisProactiveConfig) -> [JarvisProactiveSettingsField] {
        let prior = JarvisProactiveSettingsDraft(saved)
        let remote = JarvisProactiveSettingsDraft(settings)
        let mine = Set(Self.differences(prior, draft))
        let theirs = Set(Self.differences(prior, remote))
        return Self.differences(draft, remote).filter { mine.contains($0) && theirs.contains($0) }
    }

    /// After a conflict or reload: adopt the newer saved values and revision while keeping unsaved edits. A field
    /// listed in `yielding` takes the newer value instead of the owner's; every other edit is kept.
    public mutating func rebase(onto settings: JarvisProactiveConfig, yielding: [JarvisProactiveSettingsField] = []) {
        let prior = JarvisProactiveSettingsDraft(saved)
        let merged = Self.merge(draft: draft, since: prior, onto: settings, yielding: Set(yielding))
        saved = settings
        draft = merged
        if case .failed(.conflict) = state { state = .idle }
    }

    public mutating func discard() {
        sentDraft = nil
        draft = JarvisProactiveSettingsDraft(saved)
        state = .idle
    }

    /// The fields whose values differ, in a fixed order.
    private static func differences(
        _ lhs: JarvisProactiveSettingsDraft, _ rhs: JarvisProactiveSettingsDraft
    ) -> [JarvisProactiveSettingsField] {
        var result: [JarvisProactiveSettingsField] = []
        if lhs.budgetText != rhs.budgetText { result.append(.budget) }
        if lhs.backgroundTurnsPerDay != rhs.backgroundTurnsPerDay { result.append(.turns) }
        if lhs.scope != rhs.scope { result.append(.scope) }
        if lhs.feedsText != rhs.feedsText || lhs.feedPriorities != rhs.feedPriorities { result.append(.feeds) }
        if lhs.brainInstructions != rhs.brainInstructions { result.append(.brainInstructions) }
        if lhs.dailyOutreachLimit != rhs.dailyOutreachLimit { result.append(.outreachLimit) }
        if lhs.dailyXWatchChecksLimit != rhs.dailyXWatchChecksLimit { result.append(.xChecksLimit) }
        if lhs.repositoryEvents != rhs.repositoryEvents { result.append(.repositoryEvents) }
        if lhs.briefingMorning != rhs.briefingMorning { result.append(.morning) }
        if lhs.briefingEvening != rhs.briefingEvening { result.append(.evening) }
        if lhs.digestTimes != rhs.digestTimes { result.append(.digestTimes) }
        for source in JarvisProactiveSourceID.allCases
        where lhs.sources.first(where: { $0.id == source }) != rhs.sources.first(where: { $0.id == source }) {
            result.append(.source(source))
        }
        for category in JarvisProactiveCategory.allCases
        where lhs.categories.first(where: { $0.id == category }) != rhs.categories.first(where: { $0.id == category }) {
            result.append(.category(category))
        }
        return result
    }

    private static func merge(
        draft: JarvisProactiveSettingsDraft,
        since baseline: JarvisProactiveSettingsDraft,
        onto settings: JarvisProactiveConfig,
        yielding: Set<JarvisProactiveSettingsField>
    ) -> JarvisProactiveSettingsDraft {
        var merged = JarvisProactiveSettingsDraft(settings)
        let edited = Set(differences(baseline, draft)).subtracting(yielding)
        if edited.contains(.budget) { merged.budgetText = draft.budgetText }
        if edited.contains(.turns) { merged.backgroundTurnsPerDay = draft.backgroundTurnsPerDay }
        if edited.contains(.scope) { merged.scope = draft.scope }
        if edited.contains(.feeds) { merged.takeFeeds(from: draft) }
        if edited.contains(.brainInstructions) { merged.brainInstructions = draft.brainInstructions }
        if edited.contains(.outreachLimit) { merged.dailyOutreachLimit = draft.dailyOutreachLimit }
        if edited.contains(.xChecksLimit) { merged.dailyXWatchChecksLimit = draft.dailyXWatchChecksLimit }
        if edited.contains(.repositoryEvents) { merged.repositoryEvents = draft.repositoryEvents }
        if edited.contains(.morning) { merged.briefingMorning = draft.briefingMorning }
        if edited.contains(.evening) { merged.briefingEvening = draft.briefingEvening }
        if edited.contains(.digestTimes) { merged.digestTimes = draft.digestTimes }
        for index in merged.sources.indices {
            let id = merged.sources[index].id
            if edited.contains(.source(id)), let mine = draft.sources.first(where: { $0.id == id }) {
                merged.sources[index] = mine
            }
        }
        for index in merged.categories.indices {
            let id = merged.categories[index].id
            if edited.contains(.category(id)), let mine = draft.categories.first(where: { $0.id == id }) {
                merged.categories[index] = mine
            }
        }
        return merged
    }
}

/// One setting of the Proactive Settings draft, named so a clash with a remote change can be listed.
public enum JarvisProactiveSettingsField: Hashable, Sendable {
    case budget, turns, scope, feeds, brainInstructions
    case outreachLimit, xChecksLimit, repositoryEvents
    case morning, evening, digestTimes
    case source(JarvisProactiveSourceID)
    case category(JarvisProactiveCategory)
}

public enum JarvisProactiveStatusLine: Equatable, Sendable {
    case checking
    case off
    case unavailable
    case nextCheck(Date)
    case none
}

/// What a finding thumb says about the vote of the message the finding was sent as, and so what the write is protected by.
public enum JarvisLinkedVoteGuard: Equatable, Sendable {
    /// Nothing is sent: only for a server independently confirmed to keep no revisions.
    case unguarded
    /// The vote must still carry this revision.
    case revision(String)
    /// A literal JSON `null`: the lookup confirmed that no message is linked, so the write is refused if one has appeared.
    case absent
}

/// What the exact single-item read says about the vote of the message a finding was sent as (`outreachRevision`).
public enum JarvisFindingLink: Equatable, Sendable {
    /// A message is linked and its vote carries this revision (64 hex).
    case linked(String)
    /// An explicit `null`: the server confirmed that no message is linked.
    case unlinked
    /// The server did not say: the field is missing, malformed or flagged unavailable. Never read as unlinked.
    case unknown

    init(body: Data) {
        guard let object = (try? JSONSerialization.jsonObject(with: body)) as? [String: Any] else { self = .unknown; return }
        if (object["outreachRevisionUnavailable"] as? Bool) == true { self = .unknown; return }
        guard let value = object["outreachRevision"] else { self = .unknown; return }
        if value is NSNull { self = .unlinked; return }
        if let revision = value as? String, Self.isRevision(revision) { self = .linked(revision) } else { self = .unknown }
    }

    private static func isRevision(_ value: String) -> Bool {
        value.utf8.count == 64 && value.utf8.allSatisfy { ($0 >= 48 && $0 <= 57) || ($0 >= 97 && $0 <= 102) }
    }
}

/// A finding thumb the backend saved on the finding but could not mirror onto the message it was sent as, with what the
/// finding and that message held when the thumb was given. A retry is judged against this, never replayed blind.
public struct JarvisUnconfirmedFindingThumb: Equatable, Sendable {
    /// A linked message as the phone showed it when the thumb was given.
    public struct LinkedState: Equatable, Sendable {
        public let rating: String?
        public let note: String
        public let ratedAt: String?
        /// The server's revision of the vote then, when it supplied one.
        public let revision: String?
        /// When the message was created: the newest linked message is the one the server orders a finding thumb by.
        public let createdAt: String

        init(_ record: JarvisOutreachRecord) {
            rating = record.rating
            note = record.ratingNote?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            ratedAt = record.ratedAt
            revision = record.revision
            createdAt = record.createdAt
        }

        /// Whether `record` is this state still. A rated time the phone never knew (a partial save it laid over) cannot
        /// prove a change, so only a known one is compared.
        func isStill(_ record: JarvisOutreachRecord) -> Bool {
            let now = LinkedState(record)
            return now.rating == rating && now.note == note && (ratedAt == nil || now.ratedAt == ratedAt)
        }
    }

    public let up: Bool
    /// The linked messages as the server held them just before the thumb was first sent (a fresh read, never the phone's
    /// list); nil when that read failed, so the baseline is unknown and a retry may only touch messages that carry no rating.
    public let linkedBefore: [String: LinkedState]?

    /// The first send carried a revision, so a retry must carry one too and is never sent without.
    public let guarded: Bool

    /// The revision the owner's list displayed for the newest linked message, when it showed one. It authorizes the write
    /// instead of the revision read just before it, so a vote made elsewhere in between is never adopted.
    public let displayedRevision: String?

    /// The first send carried `null`: the lookup confirmed that no message was linked, so a retry must carry `null` too.
    public let absent: Bool

    public init(
        up: Bool, linked: [JarvisOutreachRecord]?, guarded: Bool = false, displayedRevision: String? = nil, absent: Bool = false
    ) {
        self.up = up
        self.displayedRevision = displayedRevision
        self.absent = absent
        let before = linked.map { Dictionary($0.map { ($0.id, LinkedState($0)) }, uniquingKeysWith: { first, _ in first }) }
        linkedBefore = before
        self.guarded = guarded || absent || (displayedRevision ?? Self.newestRevision(before)) != nil
    }

    /// The same thumb judged against a fresher read. The displayed revision is dropped: a retry has just been checked
    /// against the baseline, so the revision just read stands for the vote it still is.
    func settingLinked(_ linked: [JarvisOutreachRecord]?) -> JarvisUnconfirmedFindingThumb {
        JarvisUnconfirmedFindingThumb(up: up, linked: linked, guarded: guarded, absent: absent)
    }

    /// The protection a send of this thumb carries: `null` when it was first sent as unlinked, otherwise the revision.
    var linkedVote: JarvisLinkedVoteGuard {
        if absent { return .absent }
        return expectedRevision.map { .revision($0) } ?? .unguarded
    }

    /// The revision to send with the finding's thumb: the displayed one, otherwise that of the newest linked message (the
    /// one the server orders the write by) when the server supplied one. With none known, or several whose newest cannot
    /// be told apart, no single vote orders the write, so none is sent.
    var expectedRevision: String? { displayedRevision ?? Self.newestRevision(linkedBefore) }

    private static func newestRevision(_ linked: [String: LinkedState]?) -> String? {
        guard let linked, !linked.isEmpty else { return nil }
        let states = Array(linked.values)
        guard let index = JarvisProactiveLogic.newestIndex(createdAt: states.map(\.createdAt)) else { return nil }
        return states[index].revision
    }

    var feedback: String { up ? "useful" : "wrong" }
    var rating: String { up ? "up" : "down" }
}

public enum JarvisProactiveLogic {
    /// Status and open items refresh this often while the page is visible.
    public static let refreshInterval = Duration.seconds(10)

    /// Use the same wake eligibility as the Settings switch before showing any schedule.
    public static func statusLine(_ status: JarvisProactiveStatus) -> JarvisProactiveStatusLine {
        guard let background = status.background, background.available else { return .unavailable }
        guard background.allowsProactiveWakes else { return .off }
        if status.lastRun?.status == .running { return .checking }
        let next = status.nextSlotAt.flatMap(JarvisInsightsDates.parse)
        if let next { return .nextCheck(next) }
        return .none
    }

    /// The next check is a real instant (`nextSlotAt`), so it reads on the phone's own clock like on Windows: a clock
    /// time on the phone's current day, otherwise with its date. The 07:00 and 18:00 Copenhagen slots are the server's
    /// schedule; only how an instant is shown follows the device.
    public static func nextCheckText(
        _ date: Date, language: JarvisAppLanguage, calendar: Calendar = .current, now: Date = Date()
    ) -> String {
        JarvisInsightsDates.moment(date, language: language, calendar: calendar, now: now)
    }

    /// "Check now" is refused by the backend while paused or out of budget, so the button follows suit.
    public static func canCheckNow(_ status: JarvisProactiveStatus) -> Bool {
        !status.paused && status.background?.allowsProactiveWakes == true
            && status.budget.state != .exhausted && status.lastRun?.status != .running
    }

    /// What a finding thumb whose linked message was not confirmed (503 `linked_feedback_unavailable`) may do on an
    /// explicit retry, judged from a fresh read of the finding and of the message(s) it was sent as. Only `.replay` sends
    /// anything; every other answer leaves the newer state alone.
    public enum LinkedThumbDecision: Equatable, Sendable {
        /// Both records still hold what they held when the thumb was given: send the same request again.
        case replay
        /// Every linked message already carries the thumb: the mirror happened, so there is nothing to send.
        case alreadySynced
        /// The finding or a linked message was changed by another device since: the newer state wins.
        case superseded
        /// The finding, or the message it was sent as, is no longer there.
        case missing
    }

    /// Decides a retry of a finding thumb whose linked message was not confirmed. The finding must still carry the thumb
    /// that was given. Each linked message that does not carry it yet must still be exactly as the server held it right
    /// after the mirror failed (rating, note and rated time, which tells a vote flipped and flipped back); a message not
    /// seen then, or any message when that read failed, must hold no rating at all. A newer state anywhere means no
    /// replay, so a remote vote or note on the message is never overwritten by a stale retry.
    public static func linkedThumbDecision(
        pending: JarvisUnconfirmedFindingThumb, finding: JarvisProactiveItem?, linked: [JarvisOutreachRecord]
    ) -> LinkedThumbDecision {
        guard let finding else { return .missing }
        guard finding.feedback == pending.feedback else { return .superseded }
        guard let before = pending.linkedBefore else {
            // No baseline: only a message with no rating of its own is known to be safe to write to.
            if linked.isEmpty { return .missing }
            let behind = linked.filter { $0.rating != pending.rating }
            if behind.isEmpty { return .alreadySynced }
            return behind.contains { $0.rating != nil } ? .superseded : .replay
        }
        if linked.isEmpty { return before.isEmpty ? .replay : .missing }
        if before.keys.contains(where: { id in !linked.contains { $0.id == id } }) { return .missing }
        let behind = linked.filter { $0.rating != pending.rating }
        if behind.isEmpty { return .alreadySynced }
        for record in behind {
            if let base = before[record.id] {
                guard base.isStill(record) else { return .superseded }
            } else if record.rating != nil {
                return .superseded
            }
        }
        return .replay
    }

    /// Which of several linked messages is the newest, by creation time: the one the server orders a finding thumb by. Nil
    /// when there are none, or when it cannot be told (a time that does not read, or two messages created at the same time).
    public static func newestIndex(createdAt: [String]) -> Int? {
        guard !createdAt.isEmpty else { return nil }
        if createdAt.count == 1 { return 0 }
        let dates = createdAt.compactMap(JarvisInsightsDates.parse)
        guard dates.count == createdAt.count, let newest = dates.max(), dates.filter({ $0 == newest }).count == 1 else { return nil }
        return dates.firstIndex(of: newest)
    }

    /// What the finding held when an Outreach thumb was saved on the message but not mirrored onto the finding.
    public enum FindingBase: Equatable, Sendable {
        /// The finding could not be read then, so only a finding with no thumb of its own is known to be safe to write to.
        case unread
        /// The finding's thumb (`useful`, `wrong` or nil) read right after the mirror failed.
        case held(String?)
    }

    /// The other direction of `linkedThumbDecision`: the message holds the thumb and its mirror onto the finding failed.
    /// The mirror writes the finding without looking at it, so a retry is replayed only while the finding still holds what
    /// it held when the mirror failed. A finding that already carries the thumb needs nothing; any other thumb on it was
    /// given elsewhere and stays.
    public static func linkedFindingDecision(up: Bool, base: FindingBase, finding: JarvisProactiveItem?) -> LinkedThumbDecision {
        guard let finding else { return .missing }
        if finding.feedback == (up ? "useful" : "wrong") { return .alreadySynced }
        switch base {
        case .held(let held): return finding.feedback == held ? .replay : .superseded
        case .unread: return finding.feedback == nil ? .replay : .superseded
        }
    }

    /// A tap on the thumb a finding already holds changes nothing, except right after a save of that same thumb failed
    /// without a confirmed answer: the finding may hold the thumb while the message it came from does not, and sending
    /// the same request again repairs that mirror.
    public static func isRedundantThumb(_ action: JarvisProactiveItemAction, current: String?, lastSaveFailed: Bool) -> Bool {
        guard !lastSaveFailed else { return false }
        switch action {
        case .useful: return current == "useful"
        case .wrong: return current == "wrong"
        default: return false
        }
    }

    /// `true` for a useful thumb, `false` for a not-useful one, nil for any other action.
    public static func thumb(_ action: JarvisProactiveItemAction) -> Bool? {
        switch action {
        case .useful: true
        case .wrong: false
        default: nil
        }
    }

    /// Tomorrow 07:00 Danish time.
    public static func tomorrowAtSeven(after now: Date) -> Date {
        let calendar = JarvisInsightsDates.calendar
        let today = calendar.startOfDay(for: now)
        let tomorrow = calendar.date(byAdding: .day, value: 1, to: today) ?? today.addingTimeInterval(86_400)
        return calendar.date(bySettingHour: 7, minute: 0, second: 0, of: tomorrow) ?? tomorrow
    }

    public static func snoozeTimestamp(now: Date) -> String {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime]
        return formatter.string(from: tomorrowAtSeven(after: now))
    }

    public static func sourceReason(_ code: String?) -> JarvisInsightsLocalizationKey {
        switch code {
        case "not_connected": .proactiveReasonNotConnected
        case "not_authorised": .proactiveReasonNotAuthorised
        case "rate_limited": .proactiveReasonRateLimited
        case "timeout": .proactiveReasonTimeout
        case "read_failed": .proactiveReasonReadFailed
        case "too_large": .proactiveReasonTooLarge
        case "no_location": .proactiveReasonNoLocation
        case "location_permission_not_granted", "location_permission_denied",
            "location_permission_restricted": .proactiveReasonLocationPermission
        case "location_permission_unknown": .proactiveReasonLocationPermissionUnknown
        case "location_permission_not_determined": .proactiveReasonLocationPermissionUndecided
        case "location_observation_stale": .proactiveReasonLocationStale
        case "todo_file_missing": .proactiveReasonTodoMissing
        case "todo_file_ambiguous": .proactiveReasonTodoAmbiguous
        case "no_provider": .proactiveReasonNoProvider
        case "invalid_feed": .proactiveReasonInvalidFeed
        case "no_feeds": .proactiveReasonNoFeeds
        case "some_feeds_failed": .proactiveReasonSomeFeedsFailed
        default: .proactiveReasonUnknown
        }
    }

    /// The task a proactive item turns into: its title, with the due time when it has one.
    public static func taskDraft(for item: JarvisProactiveItem) -> (text: String, scope: VaultTaskScope, due: String?, time: String?) {
        let scope: VaultTaskScope = item.suggestionScope == "work" ? .work : .personal
        let title = item.title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let due = item.dueAt.flatMap(JarvisInsightsDates.parse) else { return (title, scope, nil, nil) }
        let parts = JarvisInsightsDates.calendar.dateComponents([.year, .month, .day, .hour, .minute], from: due)
        let day = String(format: "%04d-%02d-%02d", parts.year ?? 0, parts.month ?? 0, parts.day ?? 0)
        let time = String(format: "%02d:%02d", parts.hour ?? 0, parts.minute ?? 0)
        return (title, scope, day, time)
    }

    /// Mirrors the backend's open query: new, seen, or a snoozed item whose reminder time has passed.
    public static func isEffectivelyOpen(_ item: JarvisProactiveItem, now: Date) -> Bool {
        switch item.state {
        case .new, .seen:
            return true
        case .snoozed:
            guard let until = item.snoozedUntil.flatMap(JarvisInsightsDates.parse) else { return false }
            return until <= now
        case .dismissed:
            return false
        }
    }

    /// True while a snoozed item's reminder time is still in the future (or unknown).
    public static func isActiveSnooze(_ item: JarvisProactiveItem, now: Date) -> Bool {
        item.state == .snoozed && !isEffectivelyOpen(item, now: now)
    }

    /// Merges the dedicated open-items fetch with the all-items fetch so older open findings never vanish
    /// when more than the default page limit (50) of newer items exist.
    public static func merge(
        open: [JarvisProactiveItem],
        all: [JarvisProactiveItem]
    ) -> [JarvisProactiveItem] {
        var byID: [String: JarvisProactiveItem] = [:]
        for item in all {
            byID[item.id] = item
        }
        for item in open {
            byID[item.id] = item
        }
        return newestFirst(Array(byID.values)).map(\.item)
    }

    /// Newest first, then by id. Each date is parsed once, not on every comparison of the sort (#2435).
    private static func newestFirst(_ items: [JarvisProactiveItem]) -> [(item: JarvisProactiveItem, date: Date?)] {
        items.map { (item: $0, date: JarvisInsightsDates.parse($0.createdAt)) }
            .sorted { left, right in
                let lDate = left.date ?? .distantPast
                let rDate = right.date ?? .distantPast
                return lDate != rDate ? lDate > rDate : left.item.id > right.item.id
            }
    }

    /// Items that are no longer open: everything returned for "all" that the open list does not contain.
    public static func earlier(all: [JarvisProactiveItem], open: [JarvisProactiveItem]) -> [JarvisProactiveItem] {
        let openIDs = Set(open.map(\.id))
        return all.filter { !openIDs.contains($0.id) }
    }

    public static func filter(
        _ items: [JarvisProactiveItem],
        by filter: JarvisProactiveFilter,
        now: Date = Date()
    ) -> [JarvisProactiveItem] {
        switch filter {
        case .all:
            return items
        case .open:
            return items.filter { isEffectivelyOpen($0, now: now) }
        case .snoozed:
            return items.filter { isActiveSnooze($0, now: now) }
        case .dismissed:
            return items.filter { $0.state == .dismissed }
        }
    }

    public static func todayCount(_ items: [JarvisProactiveItem], now: Date, calendar: Calendar = .current) -> Int {
        let todayKey = JarvisInsightsDates.dayKey(now, in: calendar)
        return items.filter { item in
            guard let date = JarvisInsightsDates.parse(item.createdAt) else { return false }
            return JarvisInsightsDates.dayKey(date, in: calendar) == todayKey
        }.count
    }

    /// Groups items by the day on this phone (newest day first, newest item first within each day), as Windows does.
    public static func dayGroups(
        _ items: [JarvisProactiveItem],
        now: Date,
        language: JarvisAppLanguage,
        calendar: Calendar = .current
    ) -> [JarvisProactiveDayGroup] {
        let todayKey = JarvisInsightsDates.dayKey(now, in: calendar)
        let yesterdayDate = calendar.date(byAdding: .day, value: -1, to: now) ?? now.addingTimeInterval(-86_400)
        let yesterdayKey = JarvisInsightsDates.dayKey(yesterdayDate, in: calendar)
        var grouped: [(key: String, date: Date?, items: [JarvisProactiveItem])] = []
        var indices: [String: Int] = [:]
        for (item, date) in newestFirst(items) {
            let key = date.map { JarvisInsightsDates.dayKey($0, in: calendar) } ?? "unknown"
            if let existing = indices[key] {
                grouped[existing].items.append(item)
            } else {
                indices[key] = grouped.count
                grouped.append((key: key, date: date, items: [item]))
            }
        }
        return grouped.map { entry in
            let title: String
            if entry.key == todayKey {
                title = JarvisInsightsLocalization.string(.today, language: language)
            } else if entry.key == yesterdayKey {
                title = JarvisInsightsLocalization.string(.yesterday, language: language)
            } else if let date = entry.date {
                title = JarvisInsightsDates.template(date, "EEE d MMM", language: language, in: calendar)
            } else {
                title = entry.key
            }
            return JarvisProactiveDayGroup(id: entry.key, title: title, items: entry.items)
        }
    }
}

public enum JarvisProactiveFilter: String, CaseIterable, Identifiable, Sendable {
    case all, open, snoozed, dismissed

    public var id: String { rawValue }

    public var localizationKey: JarvisInsightsLocalizationKey {
        switch self {
        case .all: .proactiveFilterAll
        case .open: .proactiveFilterOpen
        case .snoozed: .proactiveFilterSnoozed
        case .dismissed: .proactiveFilterDismissed
        }
    }

    public func title(language: JarvisAppLanguage) -> String {
        JarvisInsightsLocalization.string(localizationKey, language: language)
    }

    public var title: String {
        title(language: .en)
    }
}

public enum JarvisProactiveSnoozeOption: String, CaseIterable, Identifiable, Sendable {
    case twoHours
    case tomorrowMorning
    case nextWeek

    /// Backend rejects snooze targets more than 7 days ahead; keep a 60s margin for clock skew.
    public static let maxSnoozeInterval: TimeInterval = 7 * 86_400 - 60

    public var id: String { rawValue }

    public var localizationKey: JarvisInsightsLocalizationKey {
        switch self {
        case .twoHours: .proactiveSnoozeTwoHours
        case .tomorrowMorning: .proactiveSnoozeTomorrow
        case .nextWeek: .proactiveSnoozeNextWeek
        }
    }

    public func title(language: JarvisAppLanguage) -> String {
        JarvisInsightsLocalization.string(localizationKey, language: language)
    }

    public var title: String {
        title(language: .en)
    }

    public func timestamp(after now: Date) -> String {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime]
        let calendar = JarvisInsightsDates.calendar
        let target: Date
        switch self {
        case .twoHours:
            target = now.addingTimeInterval(2 * 3_600)
        case .tomorrowMorning:
            target = JarvisProactiveLogic.tomorrowAtSeven(after: now)
        case .nextWeek:
            let maxAllowed = now.addingTimeInterval(Self.maxSnoozeInterval)
            let today = calendar.startOfDay(for: now)
            let sevenDays = calendar.date(byAdding: .day, value: 7, to: today) ?? today.addingTimeInterval(7 * 86_400)
            let candidate = calendar.date(bySettingHour: 7, minute: 0, second: 0, of: sevenDays) ?? sevenDays
            if candidate <= maxAllowed {
                target = candidate
            } else {
                let sixDays = calendar.date(byAdding: .day, value: 6, to: today) ?? today.addingTimeInterval(6 * 86_400)
                let fallback = calendar.date(bySettingHour: 7, minute: 0, second: 0, of: sixDays) ?? sixDays
                target = min(fallback, maxAllowed)
            }
        }
        return formatter.string(from: target)
    }
}

public struct JarvisProactiveDayGroup: Equatable, Identifiable, Sendable {
    public let id: String
    public let title: String
    public let items: [JarvisProactiveItem]
}

public enum JarvisProactiveItemAction: Sendable {
    case seen
    case dismiss
    case snooze(until: String)
    case fewer(Bool)
    case useful
    case wrong
}

public final class JarvisProactiveClient: Sendable {
    private let client: JarvisClient
    private static let responseLimit = 2 * 1024 * 1024

    public init(client: JarvisClient) {
        self.client = client
    }

    /// A 404 means the feature is unavailable and surfaces as `JarvisInsightsFailure.unavailable`.
    public func status() async throws -> JarvisProactiveStatus {
        let value: JarvisProactiveStatus = try await get(["proactive", "status"])
        guard value.isValid else { throw JarvisInsightsError.invalidResponse }
        return value
    }

    /// Conditional reads for the repository layer. Validation matches the plain reads below.
    public func fetchStatus(validator: String?) async throws -> JarvisFetchResult<JarvisProactiveStatus> {
        try await client.conditionalGet(path: ["proactive", "status"], validator: validator) {
            let value: JarvisProactiveStatus = try self.decode($0)
            guard value.isValid else { throw JarvisInsightsError.invalidResponse }
            return value
        }
    }

    public func selectMessage(
        _ messageID: String, sessionID: String? = nil, outreachID: String? = nil
    ) async throws -> JarvisReplyNotificationTarget {
        guard JarvisReplyNotificationTarget.validID(messageID), sessionID.map(JarvisReplyNotificationTarget.validID) ?? true,
              (sessionID == nil) != (outreachID == nil) else { throw JarvisInsightsError.invalidRequest }
        if let outreachID, UUID(uuidString: outreachID) == nil { throw JarvisInsightsError.invalidRequest }
        struct Target: Codable { let sessionId: String; let messageId: String }
        let response = try await client.performAuthenticatedRequest(
            method: .post, path: ["proactive", "messages", messageID, "conversation"],
            body: try JSONEncoder().encode(["sessionId": sessionID, "outreachId": outreachID].compactMapValues { $0 }),
            idempotent: false
        )
        guard response.statusCode == 200, response.body.count <= 256,
              let reply = try? JSONDecoder().decode(Target.self, from: response.body),
              reply.messageId == messageID, sessionID == nil || reply.sessionId == sessionID,
              let target = JarvisReplyNotificationTarget(sessionID: reply.sessionId, messageID: reply.messageId)
        else { throw JarvisInsightsError.invalidResponse }
        return target
    }

    /// Selects the trusted finding as conversation context without sending a chat message.
    public func openConversation(id: String) async throws {
        guard UUID(uuidString: id) != nil else { throw JarvisInsightsError.invalidRequest }
        let response = try await client.performAuthenticatedRequest(
            method: .post, path: ["proactive", "items", id, "conversation"],
            body: Data("{}".utf8), idempotent: true
        )
        guard response.statusCode == 204 else { throw JarvisInsightsError.invalidResponse }
    }

    public func item(id: String) async throws -> JarvisProactiveItem {
        guard UUID(uuidString: id) != nil else { throw JarvisInsightsError.invalidRequest }
        let value: JarvisProactiveItem = try await get(["proactive", "items", id])
        guard value.isValid, value.id.lowercased() == id.lowercased() else { throw JarvisInsightsError.invalidResponse }
        return value
    }

    public func fetchItems(validator: String?) async throws -> JarvisFetchResult<[JarvisProactiveItem]> {
        try await fetchItems(state: "open", validator: validator)
    }

    public func fetchAllItems(validator: String?) async throws -> JarvisFetchResult<[JarvisProactiveItem]> {
        try await fetchItems(state: "all", validator: validator)
    }

    private func fetchItems(state: String, validator: String?) async throws -> JarvisFetchResult<[JarvisProactiveItem]> {
        try await client.conditionalGet(
            path: ["proactive", "items"],
            queryItems: [URLQueryItem(name: "state", value: state), URLQueryItem(name: "limit", value: "100")],
            validator: validator
        ) {
            let envelope: ItemsEnvelope = try self.decode($0)
            return Self.usable(envelope.items.elements)
        }
    }

    public func fetchRuns(validator: String?) async throws -> JarvisFetchResult<[JarvisProactiveRun]> {
        try await client.conditionalGet(
            path: ["proactive", "runs"],
            queryItems: [URLQueryItem(name: "limit", value: "10")],
            validator: validator
        ) {
            let envelope: RunsEnvelope = try self.decode($0)
            return envelope.runs.elements.filter(\.isValid)
        }
    }

    public func items(all: Bool) async throws -> [JarvisProactiveItem] {
        try await items(state: all ? "all" : "open")
    }

    public func earlierItems() async throws -> [JarvisProactiveItem] {
        try await items(state: "earlier")
    }

    private func items(state: String) async throws -> [JarvisProactiveItem] {
        let envelope: ItemsEnvelope = try await get(
            ["proactive", "items"],
            query: [URLQueryItem(name: "state", value: state), URLQueryItem(name: "limit", value: "100")]
        )
        return Self.usable(envelope.items.elements)
    }

    /// One bad finding is left out; the rest of the list is still shown.
    private static func usable(_ items: [JarvisProactiveItem]) -> [JarvisProactiveItem] {
        Array(items.filter(\.isValid).prefix(100))
    }

    public func runs(limit: Int = 10) async throws -> [JarvisProactiveRun] {
        guard (1...50).contains(limit) else { throw JarvisInsightsError.invalidRequest }
        let envelope: RunsEnvelope = try await get(
            ["proactive", "runs"],
            query: [URLQueryItem(name: "limit", value: String(limit))]
        )
        return envelope.runs.elements.filter(\.isValid)
    }

    /// Starts a manual check. Not idempotent, so it is never retried automatically.
    public func checkNow() async throws {
        _ = try await client.performAuthenticatedRequest(
            method: .post,
            path: ["proactive", "runs"],
            idempotent: false,
            additionalSuccessStatuses: [202]
        )
    }

    public func backgroundStatus() async throws -> PiBrainStatus {
        let value: PiBrainStatus = try await get(["pi", "brain"])
        return value
    }

    public func setBackgroundEnabled(_ enabled: Bool) async throws -> PiBrainStatus {
        if enabled {
            let status = try await backgroundStatus()
            guard status.available else { throw JarvisInsightsError.invalidResponse }
            if status.paused {
                // Resume an existing pause before enabling the wake switch. Only patch pause, at its current revision.
                let current = try await settings()
                if current.paused {
                    var patch = JarvisProactiveSettingsPatch(expectedRevision: current.revision)
                    patch.paused = false
                    _ = try await updateSettings(patch)
                }
            }
        }
        let response = try await client.performAuthenticatedRequest(
            method: .put,
            path: ["pi", "brain"],
            body: try JSONEncoder().encode(PiBrainSwitchBody(enabled: enabled)),
            idempotent: false
        )
        let status: PiBrainStatus = try decode(response)
        guard status.available, status.enabled == enabled, status.allowsProactiveWakes == enabled else {
            throw JarvisInsightsError.invalidResponse
        }
        return status
    }

    /// For an action of several requests; see `JarvisClient.forCurrentSignIn`.
    public nonisolated(nonsending) func forCurrentSignIn<Value: Sendable>(
        _ action: nonisolated(nonsending) () async throws -> Value
    ) async throws -> Value? {
        try await client.forCurrentSignIn(action)
    }

    public func settings() async throws -> JarvisProactiveConfig {
        let value: JarvisProactiveConfig = try await get(["proactive", "settings"])
        guard value.isValid else { throw JarvisInsightsError.invalidResponse }
        return value
    }

    public func updateSettings(_ patch: JarvisProactiveSettingsPatch) async throws -> JarvisProactiveConfig {
        guard !patch.isEmpty else { throw JarvisInsightsError.invalidRequest }
        let response = try await client.performAuthenticatedRequest(
            method: .patch,
            path: ["proactive", "settings"],
            body: try JSONEncoder().encode(patch),
            idempotent: false
        )
        let value: JarvisProactiveConfig = try decode(response)
        guard value.isValid else { throw JarvisInsightsError.invalidResponse }
        return value
    }

    /// Saves the shared daily X post allowance on its own, guarded by the value the owner saw.
    public func updateXDailyPostCap(_ cap: Int, expected: Int) async throws -> JarvisXAllowanceWrite {
        guard JarvisXAllowance.range.contains(cap), JarvisXAllowance.range.contains(expected) else {
            throw JarvisInsightsError.invalidRequest
        }
        struct Body: Encodable { let xDailyPostCap: Int; let expectedXDailyPostCap: Int }
        let response = try await client.performAuthenticatedRequest(
            method: .patch,
            path: ["proactive", "settings"],
            body: try JSONEncoder().encode(Body(xDailyPostCap: cap, expectedXDailyPostCap: expected)),
            idempotent: false,
            additionalSuccessStatuses: [409]
        )
        if response.statusCode == 409 {
            struct Conflict: Decodable { struct Current: Decodable { let xDailyPostCap: Int }; let current: Current }
            let current = (try? JSONDecoder().decode(Conflict.self, from: response.body))?.current.xDailyPostCap
            return .conflict(currentCap: current)
        }
        struct Reply: Decodable { let xDailyPostCap: Int; let xDailyPosts: JarvisXDailyPosts? }
        guard response.statusCode == 200, let value = try? JSONDecoder().decode(Reply.self, from: response.body),
              JarvisXAllowance.range.contains(value.xDailyPostCap) else {
            throw JarvisInsightsError.invalidResponse
        }
        return .saved(cap: value.xDailyPostCap, posts: value.xDailyPosts)
    }

    /// `expectedRevision` applies to a thumb only: the `revision` of the message the finding was sent as, as it was read before
    /// the tap. The server then writes the pair only while that vote is unchanged and otherwise answers 409.
    public func apply(
        _ action: JarvisProactiveItemAction, to itemID: String, expectedRevision: String? = nil
    ) async throws -> JarvisProactiveItem {
        try await apply(action, to: itemID, linkedVote: expectedRevision.map { .revision($0) } ?? .unguarded)
    }

    /// A thumb with the protection of the linked vote it was prepared under: a revision, or `.absent` (JSON `null`) when
    /// the lookup confirmed that no message is linked, so a link that appeared since refuses the write with 409.
    public func apply(
        _ action: JarvisProactiveItemAction, to itemID: String, linkedVote: JarvisLinkedVoteGuard
    ) async throws -> JarvisProactiveItem {
        var body: [String: String]
        switch action {
        case .seen: body = ["action": "seen"]
        case .fewer(let enabled): body = ["action": enabled ? "fewer" : "undo_fewer"]
        case .useful: body = ["action": "useful"]
        case .wrong: body = ["action": "wrong"]
        case .dismiss: body = ["action": "dismiss"]
        case .snooze(let until): body = ["action": "snooze", "snoozeUntil": until]
        }
        guard let encodedID = itemID.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed),
              !itemID.contains("/") else { throw JarvisInsightsError.invalidRequest }
        // A thumb also rates the message the finding was sent as; the backend answers 503 when that mirror fails.
        let isThumb: Bool
        switch action {
        case .useful, .wrong: isThumb = true
        default: isThumb = false
        }
        let guarded = isThumb && linkedVote != .unguarded
        let encoded: Data
        if guarded {
            encoded = try JSONEncoder().encode(GuardedThumbBody(action: body["action"] ?? "", linkedVote: linkedVote))
        } else {
            encoded = try JSONEncoder().encode(body)
        }
        let response = try await client.performAuthenticatedRequest(
            method: .post,
            path: ["proactive", "items", encodedID, "feedback"],
            body: encoded,
            idempotent: true,
            additionalSuccessStatuses: isThumb ? (guarded ? [503, 409] : [503]) : []
        )
        try JarvisLinkedFeedback.check(response)
        let item: JarvisProactiveItem = try decode(response)
        guard item.isValid else { throw JarvisInsightsError.invalidResponse }
        return item
    }

    private struct GuardedThumbBody: Encodable {
        let action: String
        let linkedVote: JarvisLinkedVoteGuard
        private enum Keys: String, CodingKey { case action, expectedRevision }
        func encode(to encoder: Encoder) throws {
            var c = encoder.container(keyedBy: Keys.self)
            try c.encode(action, forKey: .action)
            switch linkedVote {
            case .revision(let revision): try c.encode(revision, forKey: .expectedRevision)
            case .absent: try c.encodeNil(forKey: .expectedRevision)
            case .unguarded: break
            }
        }
    }

    /// The finding with what the server says about the vote of the message it was sent as, read for one tap. The answer is
    /// `.unknown` whenever the server did not say (a field that is missing, malformed or flagged unavailable): never read
    /// that as "unlinked".
    public func itemWithLink(id: String) async throws -> (item: JarvisProactiveItem, link: JarvisFindingLink) {
        guard UUID(uuidString: id) != nil else { throw JarvisInsightsError.invalidRequest }
        let response = try await client.performAuthenticatedRequest(
            method: .get, path: ["proactive", "items", id], idempotent: true
        )
        let item: JarvisProactiveItem = try decode(response)
        guard item.isValid, item.id.lowercased() == id.lowercased() else { throw JarvisInsightsError.invalidResponse }
        return (item, JarvisFindingLink(body: response.body))
    }

    private struct ItemsEnvelope: Decodable { let items: JarvisLossyArray<JarvisProactiveItem> }
    private struct RunsEnvelope: Decodable { let runs: JarvisLossyArray<JarvisProactiveRun> }

    /// The same checked read for reads kept in other files (the wake log).
    func read<Value: Decodable>(_ path: [String], query: [URLQueryItem]) async throws -> Value {
        try await get(path, query: query)
    }

    private func get<Value: Decodable>(_ path: [String], query: [URLQueryItem] = []) async throws -> Value {
        let response = try await client.performAuthenticatedRequest(
            method: .get,
            path: path,
            queryItems: query,
            idempotent: true
        )
        return try decode(response)
    }

    private func decode<Value: Decodable>(_ response: HTTPResponse) throws -> Value {
        guard response.statusCode == 200, response.body.count <= Self.responseLimit,
              let value = try? JSONDecoder().decode(Value.self, from: response.body) else {
            throw JarvisInsightsError.invalidResponse
        }
        return value
    }
}
