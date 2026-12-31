import Foundation

/// Set only when a summary covers some of the listed projects, so a part is never read as all of them.
public struct JarvisProjectScope: Codable, Equatable, Sendable {
    public let covered: Int
    public let total: Int

    public init(covered: Int, total: Int) {
        self.covered = covered
        self.total = total
    }

    /// "3 of 5 projects".
    public var text: String { "\(covered) of \(total) projects" }
}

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

        /// The project the issue belongs to. Absent in snapshots written before it was stored.
        public var projectId: String?

        public init(
            id: Int, title: String, tone: FactoryOverviewTone, line: String, area: String? = nil,
            priority: FactoryOverviewPriority? = nil, stepsDone: Int = 0, stepCount: Int = 0, stepName: String? = nil,
            projectId: String? = nil
        ) {
            self.id = id
            self.title = title.count > Self.maxTitle
                ? title.prefix(Self.maxTitle - 1).trimmingCharacters(in: .whitespaces) + "\u{2026}" : title
            self.projectId = projectId
            self.tone = tone
            self.line = String(line.prefix(Self.maxLine))
            self.area = area
            self.priority = priority
            let total = max(stepCount, 0)
            self.stepCount = total
            self.stepsDone = min(max(stepsDone, 0), total)
            self.stepName = stepName
        }

        static let maxTitle = 80
        static let maxLine = 120
    }

    public struct ProjectCounts: Codable, Equatable, Sendable {
        public var id: String
        public var decisions: Int
        public var tests: Int
    }

    public static let maxItems = 3

    /// What each project holds for Dan, from its full counts. Absent in snapshots written before it was stored.
    public var projects: [ProjectCounts]?
    /// Present when more projects are listed than were read.
    public var scope: JarvisProjectScope?
    /// When the backend built the overview, not when the phone asked: a backend that stopped rechecking shows as stale.
    public var generatedAt: Date
    /// The backend could not recheck GitHub on its last attempt.
    public var isStale: Bool
    public var needsDan: Int
    public var working: Int
    public var queued: Int
    public var done: Int
    /// Work waiting for Dan's test, counted apart from `needsDan`. Absent in snapshots written before it was stored.
    public var tests: Int?
    /// "projectId#number" of every item waiting for a test, also beyond `items`, so its task is not drawn as work.
    public var testIssues: [String]?
    /// The `testIssues` with failed checks, so one built without a Factory task still counts as failed.
    public var failingTests: [String]?
    /// "projectId#number" of listed work that is no test, so a test label cannot drop its task from the counts.
    public var heldIssues: [String]?
    /// Items that are not done, in the backend's order: what needs Dan first.
    public var items: [Item]

    public init(
        generatedAt: Date, isStale: Bool = false, needsDan: Int, working: Int, queued: Int, done: Int, items: [Item],
        tests: Int = 0, testIssues: [String]? = nil, failingTests: [String]? = nil, heldIssues: [String]? = nil,
        projects: [ProjectCounts]? = nil, scope: JarvisProjectScope? = nil
    ) {
        self.projects = projects
        self.scope = scope
        self.generatedAt = generatedAt
        self.isStale = isStale
        self.needsDan = max(needsDan, 0)
        self.working = max(working, 0)
        self.queued = max(queued, 0)
        self.done = max(done, 0)
        self.tests = max(tests, 0)
        self.testIssues = testIssues
        self.failingTests = failingTests
        self.heldIssues = heldIssues
        self.items = Array(items.prefix(Self.maxItems))
    }

    public var isEmpty: Bool { needsYouTotal + working + queued + done == 0 }
    /// Decisions and tests together.
    public var needsYouTotal: Int { needsDan + count(.test) }

    public func count(_ tone: FactoryOverviewTone) -> Int {
        switch tone {
        case .needsDan: needsDan
        case .test: tests ?? 0
        case .working: working
        case .queued: queued
        case .done: done
        }
    }
}

public extension JarvisWidgetBuilder {
    /// Merges the overviews of up to a few projects into the widget's counts and its top items. The generation time is
    /// the oldest of them, so one project that stopped rechecking cannot hide behind a fresh one. `listed` is how many
    /// projects exist, when not all were read.
    static func delivery(now: Date, overviews: [FactoryOverview], listed: Int? = nil) -> JarvisDeliveryWidgetData {
        func toneRank(_ tone: FactoryOverviewTone) -> Int { FactoryOverviewTone.allCases.firstIndex(of: tone) ?? 0 }
        // Same order as the backend: an item with no priority sits between normal and low.
        func priorityRank(_ priority: FactoryOverviewPriority?) -> Int {
            switch priority {
            case .high: 0
            case .normal: 1
            case nil: 2
            case .low: 3
            }
        }
        let ranked = overviews.flatMap { overview in overview.items.map { (project: overview.project.id, item: $0) } }
            .enumerated().sorted { lhs, rhs in
                let left = (toneRank(lhs.element.item.tone), priorityRank(lhs.element.item.priority), lhs.offset)
                let right = (toneRank(rhs.element.item.tone), priorityRank(rhs.element.item.priority), rhs.offset)
                return left < right
            }
        let open = ranked.map(\.element).filter { $0.item.tone != .done }
        let items = open.prefix(JarvisDeliveryWidgetData.maxItems).map { entry in
            // A test is not at a step Dan has to read past, so it carries none. Failed checks lead its line, so
            // truncation cannot hide them.
            let item = entry.item
            let isTest = item.tone == .test
            let line = item.action ?? item.headline
            return JarvisDeliveryWidgetData.Item(
                id: item.issue.number,
                title: item.issue.title,
                tone: item.tone,
                line: isTest && item.hasFailedChecks ? "\(FactoryAwaitingTest.failedChecks) \u{00b7} \(line)" : line,
                area: item.area?.name,
                priority: item.priority,
                stepsDone: isTest ? 0 : item.completedSteps,
                stepCount: isTest ? 0 : item.steps.count,
                stepName: isTest ? nil : item.activeStep.map { FactoryOverviewCopy.step($0.id) },
                projectId: entry.project
            )
        }
        let generated = overviews.compactMap { FactoryOverviewTime.date($0.generatedAt) }.min() ?? now
        func testKeys(where include: (FactoryOverviewItem) -> Bool) -> [String] {
            overviews.flatMap { overview in
                overview.items(in: .test).filter(include).map { "\(overview.project.id)#\($0.issue.number)" }
            }
        }
        return JarvisDeliveryWidgetData(
            generatedAt: min(generated, now),
            isStale: overviews.contains { $0.stale },
            needsDan: overviews.reduce(0) { $0 + $1.counts.needsDan },
            working: overviews.reduce(0) { $0 + $1.counts.working },
            queued: overviews.reduce(0) { $0 + $1.counts.queued },
            done: overviews.reduce(0) { $0 + $1.counts.done },
            items: Array(items),
            tests: overviews.reduce(0) { $0 + ($1.counts.tests ?? 0) },
            testIssues: testKeys { _ in true },
            failingTests: testKeys(where: \.hasFailedChecks),
            heldIssues: overviews.flatMap { overview in
                overview.issuesNotOfferedForTest.map { "\(overview.project.id)#\($0)" }
            },
            projects: overviews.map {
                .init(id: $0.project.id, decisions: $0.counts.needsDan, tests: $0.counts.tests ?? 0)
            },
            scope: listed.flatMap { $0 > overviews.count ? .init(covered: overviews.count, total: $0) : nil }
        )
    }
}

/// The ISO timestamps of the overview, with or without fractional seconds.
public enum FactoryOverviewTime {
    // Making a formatter costs far more than a parse, and a timeline parses one time per row.
    nonisolated(unsafe) private static let plain = ISO8601DateFormatter()
    nonisolated(unsafe) private static let fractional: ISO8601DateFormatter = {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions.insert(.withFractionalSeconds)
        return formatter
    }()

    public static func date(_ value: String) -> Date? {
        plain.date(from: value) ?? fractional.date(from: value)
    }
}

public extension JarvisWidgetPhrase {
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
        asOf(
            data.generatedAt, scope: data.scope, isStale: isStale || data.isStale, now: now, language: language,
            calendar: calendar)
    }

    /// What follows a count: the scope of a limited read and the time of an old one, so neither reads as all clear.
    static func asOf(
        _ checkedAt: Date, scope: JarvisProjectScope?, isStale: Bool, now: Date, language: JarvisAppLanguage,
        calendar: Calendar = .current
    ) -> String? {
        let age = asOf(checkedAt, isStale: isStale, now: now, language: language, calendar: calendar)
        guard let scope else { return age }
        return [scope.text, age].compactMap { $0 }.joined(separator: " \u{00b7} ")
    }

    /// "Checks 4/7 · High · Windows": where the work is, how urgent and in which area.
    static func deliveryDetail(_ item: JarvisDeliveryWidgetData.Item) -> String {
        var parts: [String] = []
        if let name = item.stepName, item.stepCount > 0 { parts.append("\(name) \(item.stepsDone)/\(item.stepCount)") }
        if let priority = item.priority, priority != .normal { parts.append(FactoryOverviewCopy.priority(priority)) }
        if let area = item.area { parts.append(area) }
        return parts.joined(separator: " \u{00b7} ")
    }

    /// The backend's needs-Dan bucket, with its tests counted apart, is "Needs you".
    static func label(_ tone: FactoryOverviewTone, language: JarvisAppLanguage) -> String {
        let copy: JarvisWidgetCopy = switch tone {
        case .needsDan: .needsYou
        case .test: .awaitingTest
        case .working: .working
        case .queued: .queued
        case .done: .doneTitle
        }
        return copy.text(language: language)
    }
}
