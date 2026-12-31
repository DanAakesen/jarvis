import Foundation

// The Releases timeline (#3005) as the server sends it: what each release did to Overview's four figures. The phone
// shows these figures; it never counts releases or their items itself.

/// The four figures Releases counts, the same ones Overview shows.
public enum FactoryTimelineGroup: String, CaseIterable, Identifiable, Sendable {
    case queued, working, toTest, done

    public var id: String { rawValue }

    public func title(doneHours: Int) -> String {
        switch self {
        case .queued: "Queued"
        case .working: "Working"
        case .toTest: "To test"
        case .done: "Done \(doneHours) h"
        }
    }
}

public struct FactoryTimelineCounts: Codable, Equatable, Sendable {
    public let queued: Int
    public let working: Int
    public let toTest: Int
    public let done: Int

    public init(queued: Int, working: Int, toTest: Int, done: Int) {
        self.queued = queued
        self.working = working
        self.toTest = toTest
        self.done = done
    }

    public subscript(group: FactoryTimelineGroup) -> Int {
        switch group {
        case .queued: queued
        case .working: working
        case .toTest: toTest
        case .done: done
        }
    }
}

/// One group between two observations. The lists may be capped; the two counts are exact.
public struct FactoryTimelineGroupChange: Codable, Equatable, Sendable {
    public let before: Int?
    public let after: Int?
    public let added: [Int]?
    public let removed: [Int]?
    public let addedCount: Int
    public let removedCount: Int
    public let truncated: Bool?
}

public struct FactoryTimelineChange: Codable, Equatable, Sendable {
    /// The observation this is counted from, which is not always the row below.
    public struct Since: Codable, Equatable, Sendable {
        public let at: String?
        public let pointId: String?
        /// Releases between the baseline and this one that have no observation.
        public let skippedPoints: Int?
        /// On today and days only: seen within half an hour of local midnight, not necessarily at it.
        public let atMidnight: Bool?
    }

    public struct Groups: Codable, Equatable, Sendable {
        public let queued: FactoryTimelineGroupChange
        public let working: FactoryTimelineGroupChange
        public let toTest: FactoryTimelineGroupChange
        public let done: FactoryTimelineGroupChange

        public subscript(group: FactoryTimelineGroup) -> FactoryTimelineGroupChange {
            switch group {
            case .queued: queued
            case .working: working
            case .toTest: toTest
            case .done: done
            }
        }
    }

    public let since: Since?
    public let incomplete: Bool?
    public let groups: Groups
}

/// One TestFlight upload or server release. A successful upload says nothing about whether it can be installed, and a
/// green run is not proof that anything new is live.
public struct FactoryTimelinePoint: Codable, Equatable, Identifiable, Sendable {
    public enum Kind: String, Codable, Sendable { case testflight, server }
    public enum Outcome: String, Codable, Sendable { case success, failure, cancelled }
    /// What reached users: `live` only once an application's own deploy is verified.
    public enum Delivery: String, Codable, Sendable {
        case uploaded, live, unconfirmed
        case nothing = "none"
    }
    /// Only an observed point has figures; the others are never filled from a neighbour.
    public enum Observation: String, Codable, Sendable { case observed, missed, pending }

    public let id: String
    public let kind: Kind
    public let target: String?
    public let at: String
    public let outcome: Outcome
    public let delivery: Delivery
    public let deliveryDetail: String?
    public let build: Int?
    public let attempt: Int?
    public let sha: String?
    public let url: String?
    public let observation: Observation
    public let observedAt: String?
    public let counts: FactoryTimelineCounts?
    public let incomplete: Bool?
    public let changes: FactoryTimelineChange?
    public let sincePreviousMs: Double?
    /// Changes linked to this release, when the server knows them.
    public let issueCount: Int?
}

/// The newest observation, on the same rules as the Overview.
public struct FactoryTimelineNow: Codable, Equatable, Sendable {
    public enum Status: String, Codable, Sendable { case ready, pending, unavailable }

    /// Names this observation for its detail; nil when it cannot be opened.
    public let id: String?
    public let status: Status
    public let observedAt: String?
    public let stale: Bool?
    public let incomplete: Bool?
    public let counts: FactoryTimelineCounts?
    public let changes: FactoryTimelineChange?
}

public struct FactoryReleaseTimeline: Codable, Equatable, Sendable {
    public struct Project: Codable, Equatable, Sendable {
        public let id: String
        public let repo: String
    }

    public struct Today: Codable, Equatable, Sendable {
        public let date: String
        public let counts: FactoryTimelineCounts?
        public let incomplete: Bool?
        public let changes: FactoryTimelineChange?
    }

    public struct Day: Codable, Equatable, Sendable {
        /// "2026-12-31" in the timeline's time zone.
        public let date: String
        public let counts: FactoryTimelineCounts?
        public let incomplete: Bool?
        public let changes: FactoryTimelineChange?
        public let points: [FactoryTimelinePoint]
    }

    /// A time with no observation, which is not the same as a time without a release.
    public struct Gap: Codable, Equatable, Hashable, Sendable {
        public let from: String
        public let to: String
    }

    public let project: Project
    public let generatedAt: String
    public let timeZone: String?
    public let doneWindowHours: Int?
    public let historySince: String?
    public let now: FactoryTimelineNow
    public let today: Today?
    /// Newest first; a day can continue on the next page.
    public private(set) var days: [Day]
    public private(set) var gaps: [Gap]?
    public private(set) var nextBefore: String?

    public var pointIDs: Set<String> { Set(days.flatMap { day in day.points.map(\.id) }) }

    /// A newer first page over what is loaded. Older pages stay only while the two share a release, so none is
    /// skipped between them.
    public func merged(over loaded: FactoryReleaseTimeline) -> FactoryReleaseTimeline {
        guard nextBefore != nil, loaded.project.id == project.id, !pointIDs.isDisjoint(with: loaded.pointIDs)
        else { return self }
        var result = self
        result.days = Self.merge(days, loaded.days)
        result.gaps = Self.merge(gaps, loaded.gaps)
        result.nextBefore = loaded.nextBefore
        return result
    }

    /// The page before the oldest loaded release.
    public func appending(_ page: FactoryReleaseTimeline) -> FactoryReleaseTimeline {
        var result = self
        result.days = Self.merge(days, page.days)
        result.gaps = Self.merge(gaps, page.gaps)
        result.nextBefore = page.nextBefore
        return result
    }

    private static func merge(_ first: [Day], _ second: [Day]) -> [Day] {
        var byDate = Dictionary(first.map { ($0.date, $0) }, uniquingKeysWith: { kept, _ in kept })
        for day in second {
            guard let kept = byDate[day.date] else {
                byDate[day.date] = day
                continue
            }
            let listed = Set(kept.points.map(\.id))
            let points = (kept.points + day.points.filter { !listed.contains($0.id) }).enumerated().sorted {
                let left = FactoryOverviewTime.date($0.element.at) ?? .distantPast
                let right = FactoryOverviewTime.date($1.element.at) ?? .distantPast
                return left == right ? $0.offset < $1.offset : left > right
            }.map(\.element)
            byDate[day.date] = Day(
                date: day.date, counts: kept.counts ?? day.counts, incomplete: kept.incomplete,
                changes: kept.changes ?? day.changes, points: points)
        }
        return byDate.values.sorted { $0.date > $1.date }
    }

    private static func merge(_ first: [Gap]?, _ second: [Gap]?) -> [Gap] {
        var seen = Set<Gap>()
        return ((first ?? []) + (second ?? [])).filter { seen.insert($0).inserted }
    }
}

/// Where an item was or went. `decision` is Needs you, which none of the four figures counts.
public enum FactoryTimelinePlace: String, Codable, Sendable {
    case queued, working, toTest, done, decision, new, expired, left

    public var tone: FactoryOverviewTone? {
        switch self {
        case .queued: .queued
        case .working: .working
        case .toTest: .test
        case .done: .done
        case .decision: .needsDan
        case .new, .expired, .left: nil
        }
    }
}

/// One point, or Now, with what moved and what it carried.
public struct FactoryTimelineDetail: Codable, Equatable, Sendable {
    public struct Movement: Codable, Equatable, Sendable {
        public let from: FactoryTimelinePlace
        public let to: FactoryTimelinePlace
        public let count: Int?
        public let issues: [Int]
    }

    /// What is in the release since the previous successful one of the same target, which is not what moved.
    public struct Contents: Codable, Equatable, Sendable {
        public enum Status: String, Codable, Sendable { case complete, partial, unknown, pending }

        public struct Commit: Codable, Equatable, Sendable {
            public let sha: String
            public let title: String
            public let url: String?
            public let pr: Int?
            public let issues: [Int]?
        }

        public let status: Status
        public let reason: String?
        public let base: String?
        public let head: String?
        public let commits: [Commit]
    }

    public struct Item: Codable, Equatable, Identifiable, Sendable {
        public struct Current: Codable, Equatable, Sendable {
            public let group: FactoryTimelinePlace
            public let headline: String?
            public let stale: Bool?
        }

        public struct Release: Codable, Equatable, Sendable {
            public let pointId: String
            public let build: Int?
            public let target: String?
            public let at: String
            public let outcome: FactoryTimelinePoint.Outcome
            public let delivery: FactoryTimelinePoint.Delivery
        }

        public let number: Int
        public let title: String?
        public let url: String?
        public let devices: [String]?
        public let openedAt: String?
        public let current: Current?
        public let builds: [Release]
        public let servers: [Release]

        public var id: Int { number }
    }

    /// Whether items' current positions could be read; when unavailable a missing one says nothing.
    public enum ItemsCurrent: String, Codable, Sendable { case ready, stale, unavailable }

    /// Items come 100 at a time; `nextOffset` asks for the rest.
    public struct Page: Codable, Equatable, Sendable {
        public let offset: Int
        public let limit: Int
        public let total: Int
        public let nextOffset: Int?
    }

    public let project: FactoryReleaseTimeline.Project
    public let generatedAt: String
    /// Nil for Now.
    public let point: FactoryTimelinePoint?
    /// The observation this answers for, on Now.
    public let now: FactoryTimelineNow?
    public let changes: FactoryTimelineChange?
    public let movements: [Movement]?
    public let contents: Contents?
    public let itemsCurrent: ItemsCurrent?
    public private(set) var items: [Item]
    public private(set) var itemsPage: Page?

    /// A later page of the same detail; an item already listed is not listed twice.
    public func appendingItems(_ page: FactoryTimelineDetail) -> FactoryTimelineDetail {
        var result = self
        let listed = Set(items.map(\.number))
        result.items += page.items.filter { !listed.contains($0.number) }
        result.itemsPage = page.itemsPage
        return result
    }
}
