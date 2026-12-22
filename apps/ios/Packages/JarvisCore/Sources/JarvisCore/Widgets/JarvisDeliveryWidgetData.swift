import Foundation

/// What the Delivery widgets show (#2688): the four counts of the GitHub-backed delivery overview and the few items
/// that most need a look, as display text only. The backend decides every tone, step and priority; the widget never
/// combines sources itself.
public struct JarvisDeliveryWidgetData: Codable, Equatable, Sendable {
    public struct Item: Codable, Equatable, Identifiable, Sendable {
        /// The issue number.
        public var id: Int
        public var title: String
        public var tone: FactoryOverviewTone
        /// What Dan must do for a needs-Dan item, otherwise the backend's one-line status.
        public var line: String
        public var area: String?
        public var priority: FactoryOverviewPriority?
        /// Steps complete out of `stepCount`; both are zero when the backend sent no steps.
        public var stepsDone: Int
        public var stepCount: Int
        /// "Checks": the step the work is at.
        public var stepName: String?
        /// A needs-Dan item that only waits for his test. Absent in snapshots written before it was stored.
        public var awaitingTest: Bool?

        public var awaitsTest: Bool { awaitingTest == true }

        public init(
            id: Int, title: String, tone: FactoryOverviewTone, line: String, area: String? = nil,
            priority: FactoryOverviewPriority? = nil, stepsDone: Int = 0, stepCount: Int = 0, stepName: String? = nil,
            awaitingTest: Bool? = nil
        ) {
            self.id = id
            self.title = String(title.prefix(Self.maxTitle))
            self.tone = tone
            self.line = String(line.prefix(Self.maxLine))
            self.area = area
            self.priority = priority
            let total = max(stepCount, 0)
            self.stepCount = total
            self.stepsDone = min(max(stepsDone, 0), total)
            self.stepName = stepName
            self.awaitingTest = awaitingTest
        }

        static let maxTitle = 80
        static let maxLine = 120
    }

    public static let maxItems = 3

    /// When the backend built the overview, not when the phone asked: a backend that stopped rechecking shows as stale.
    public var generatedAt: Date
    /// The backend could not recheck GitHub on its last attempt.
    public var isStale: Bool
    public var needsDan: Int
    /// The part of `needsDan` that only waits for his test. Absent in snapshots written before it was stored.
    public var awaitingTest: Int?
    public var working: Int
    public var queued: Int
    public var done: Int
    /// Items that are not done, in the backend's order: what needs Dan first.
    public var items: [Item]

    public init(
        generatedAt: Date, isStale: Bool = false, needsDan: Int, awaitingTest: Int? = nil, working: Int, queued: Int,
        done: Int, items: [Item]
    ) {
        self.generatedAt = generatedAt
        self.isStale = isStale
        self.needsDan = max(needsDan, 0)
        self.awaitingTest = awaitingTest.map { min(max($0, 0), max(needsDan, 0)) }
        self.working = max(working, 0)
        self.queued = max(queued, 0)
        self.done = max(done, 0)
        self.items = Array(items.prefix(Self.maxItems))
    }

    public var isEmpty: Bool { needsDan + working + queued + done == 0 }

    public var tests: Int { min(max(awaitingTest ?? 0, 0), needsDan) }
    public var decisions: Int { needsDan - tests }

    public func count(_ tone: FactoryOverviewTone) -> Int {
        switch tone {
        case .needsDan: needsDan
        case .working: working
        case .queued: queued
        case .done: done
        }
    }
}

public extension JarvisWidgetBuilder {
    /// Merges the overviews of up to a few projects into the widget's counts and its top items. The generation time is
    /// the oldest of them, so one project that stopped rechecking cannot hide behind a fresh one.
    static func delivery(now: Date, overviews: [FactoryOverview]) -> JarvisDeliveryWidgetData {
        func toneRank(_ tone: FactoryOverviewTone) -> Int { FactoryOverviewTone.allCases.firstIndex(of: tone) ?? 0 }
        // Same order as the backend: decisions before tests inside a tone, and an item with no priority sits between
        // normal and low.
        func priorityRank(_ priority: FactoryOverviewPriority?) -> Int {
            switch priority {
            case .high: 0
            case .normal: 1
            case nil: 2
            case .low: 3
            }
        }
        let ranked = overviews.flatMap(\.items).enumerated().sorted { lhs, rhs in
            let left = (toneRank(lhs.element.tone), lhs.element.awaitsTest ? 1 : 0, priorityRank(lhs.element.priority), lhs.offset)
            let right = (toneRank(rhs.element.tone), rhs.element.awaitsTest ? 1 : 0, priorityRank(rhs.element.priority), rhs.offset)
            return left < right
        }
        let open = ranked.map(\.element).filter { $0.tone != .done }
        let items = open.prefix(JarvisDeliveryWidgetData.maxItems).map { item in
            JarvisDeliveryWidgetData.Item(
                id: item.issue.number,
                title: item.issue.title,
                tone: item.tone,
                line: item.action ?? item.headline,
                area: item.area?.name,
                priority: item.priority,
                stepsDone: item.completedSteps,
                stepCount: item.steps.count,
                stepName: item.activeStep.map { FactoryOverviewCopy.step($0.id) },
                awaitingTest: item.awaitingTest
            )
        }
        let generated = overviews.compactMap { FactoryOverviewTime.date($0.generatedAt) }.min() ?? now
        return JarvisDeliveryWidgetData(
            generatedAt: min(generated, now),
            isStale: overviews.contains { $0.stale },
            needsDan: overviews.reduce(0) { $0 + $1.counts.needsDan },
            awaitingTest: overviews.reduce(0) { $0 + $1.counts.tests },
            working: overviews.reduce(0) { $0 + $1.counts.working },
            queued: overviews.reduce(0) { $0 + $1.counts.queued },
            done: overviews.reduce(0) { $0 + $1.counts.done },
            items: Array(items)
        )
    }
}

/// The ISO timestamps of the overview, with or without fractional seconds.
public enum FactoryOverviewTime {
    public static func date(_ value: String) -> Date? {
        let plain = ISO8601DateFormatter()
        if let date = plain.date(from: value) { return date }
        let fractional = ISO8601DateFormatter()
        fractional.formatOptions.insert(.withFractionalSeconds)
        return fractional.date(from: value)
    }
}

public extension JarvisWidgetPhrase {
    /// "1 needs you" / "2 need you" in the Delivery header, nil when nothing needs Dan.
    static func deliveryNeedsYou(_ data: JarvisDeliveryWidgetData, language: JarvisAppLanguage) -> String? {
        data.needsDan > 0 ? needsYou(data.needsDan, language: language) : nil
    }

    /// "As of 14:05" once figures are not current, with the date instead of the time when they are from an earlier
    /// day. Nil while they are current.
    static func asOf(
        _ checkedAt: Date, isStale: Bool, now: Date, language: JarvisAppLanguage, calendar: Calendar = .current
    ) -> String? {
        guard isStale else { return nil }
        let checked = calendar.isDate(checkedAt, inSameDayAs: now)
            ? time(checkedAt, language: language, calendar: calendar)
            : shortDate(checkedAt, language: language, calendar: calendar)
        return JarvisWidgetCopy.deliveryAsOf.formatted(checked, language: language)
    }

    static func deliveryAsOf(
        _ data: JarvisDeliveryWidgetData, isStale: Bool, now: Date, language: JarvisAppLanguage,
        calendar: Calendar = .current
    ) -> String? {
        asOf(data.generatedAt, isStale: isStale || data.isStale, now: now, language: language, calendar: calendar)
    }

    /// "Checks 4/7 · High · Windows": where the work is, how urgent and in which area.
    static func deliveryDetail(_ item: JarvisDeliveryWidgetData.Item) -> String {
        var parts: [String] = []
        if let name = item.stepName, item.stepCount > 0 { parts.append("\(name) \(item.stepsDone)/\(item.stepCount)") }
        if let priority = item.priority, priority != .normal { parts.append(FactoryOverviewCopy.priority(priority)) }
        if let area = item.area { parts.append(area) }
        return parts.joined(separator: " \u{00b7} ")
    }

    static func label(_ tone: FactoryOverviewTone, language: JarvisAppLanguage) -> String {
        let copy: JarvisWidgetCopy = switch tone {
        case .needsDan: .awaiting
        case .working: .working
        case .queued: .queued
        case .done: .doneTitle
        }
        return copy.text(language: language)
    }
}
