import Foundation

/// The device a piece of work is tried on, from its area (#2946).
public enum FactoryDevice: String, CaseIterable, Identifiable, Sendable {
    case iphone, windows, backend, watch, other

    public init(area name: String?) {
        switch name?.lowercased() {
        case "iphone", "ios": self = .iphone
        case "windows": self = .windows
        case "watch", "watchos": self = .watch
        case "backend": self = .backend
        default: self = .other
        }
    }

    public var id: String { rawValue }

    public var label: String {
        switch self {
        case .iphone: "iPhone"
        case .windows: "Windows"
        case .backend: "Backend"
        case .watch: "Watch"
        case .other: "Other"
        }
    }
}

/// Where work in progress is.
public enum FactoryStage: String, CaseIterable, Identifiable, Sendable {
    case coding, checks, review, release, other

    public var id: String { rawValue }

    public var label: String {
        switch self {
        case .coding: "Coding"
        case .checks: "Checks"
        case .review: "Review"
        case .release: "Release"
        case .other: "Other"
        }
    }
}

public extension FactoryOverviewItem {
    /// Every device the test has to be tried on, each once (#2970). Without the server's keys it is the area's one.
    var devices: [FactoryDevice] {
        let keys = Set((testDeviceKeys ?? []).compactMap(FactoryDevice.init(rawValue:)))
        return keys.isEmpty ? [FactoryDevice(area: area?.name)] : FactoryDevice.allCases.filter(keys.contains)
    }

    /// The one glyph a row draws: the area's device when it is among them.
    var device: FactoryDevice {
        let own = FactoryDevice(area: area?.name)
        return devices.contains(own) ? own : devices[0]
    }

    var deviceLabel: String { devices.map(\.label).joined(separator: " + ") }

    var stage: FactoryStage {
        switch activeStep?.id {
        case .coding, .pullRequest: .coding
        case .checks: .checks
        case .review: .review
        case .merged, .released: .release
        case .queued, nil: .other
        }
    }

    var verdict: FactoryVerdict? { testVerdict.flatMap(FactoryVerdict.init(rawValue:)) }

    /// A test the server can record a verdict on. Without its revision nothing is offered.
    var canAnswer: Bool { tone == .test && test != nil && verdict == nil }

    var isDelivered: Bool { rollout?.status == .verified }

    /// What the release evidence says, or nothing when there is none.
    var deliveryText: String? {
        if isDelivered { return "Live" }
        if isMergePending { return "Not merged" }
        return switch rollout?.status {
        case .notRequired: "No release needed"
        case .pending: "Deploying"
        case .failed: "Failed"
        case .unknown: "Not confirmed"
        case .verified, nil: nil
        }
    }

    var isMergePending: Bool {
        guard pr != nil, let merged = steps.first(where: { $0.id == .merged }), merged.state != .complete else {
            return false
        }
        return rollout?.status != .verified && rollout?.status != .notRequired
    }

    var approveConsequence: String {
        if isDelivered { return "Approve records your OK. The issue stays open until delivery is confirmed." }
        if isMergePending { return "Approve records your OK. Merging stays with the Orchestrator." }
        return "Approve records your OK on it."
    }

    /// "Done" is only said once the server says the work is closed.
    var approvedText: String {
        if tone == .done { return "Tested by you" }
        return isMergePending ? "Approved, waiting to merge" : "Approved"
    }

    var stageText: String {
        switch stage {
        case .coding: "Coding"
        case .checks: pr?.checks == .pending ? "Checks running" : "Checks"
        case .review: "In review"
        case .release: "Releasing"
        case .other: "Working"
        }
    }

    /// What Dan wrote, only while the failed verdict still stands and no later test is offered.
    var currentFeedback: (reasons: [FactoryFailureReason], note: String?)? {
        guard verdict == .failed, test == nil, let testFeedback else { return nil }
        let reasons = testFeedback.reasons.compactMap(FactoryFailureReason.init(rawValue:))
        let note = testFeedback.note?.trimmingCharacters(in: .whitespacesAndNewlines)
        if reasons.isEmpty && (note ?? "").isEmpty { return nil }
        return (reasons, note?.isEmpty == false ? note : nil)
    }

    /// The path to Dan's test, or through review for work in progress. Nil without a pull request or step evidence.
    var stageLine: [FactoryFlowStage]? {
        guard pr != nil, !steps.isEmpty, tone == .test || tone == .working else { return nil }
        func done(_ id: FactoryOverviewStepID) -> Bool { steps.first { $0.id == id }?.state == .complete }
        func node(_ id: String, _ label: String, _ state: String) -> FactoryFlowStage {
            FactoryFlowStage(id: id, label: label, state: state)
        }
        let checks = hasFailedChecks ? "blocked" : done(.checks) || pr?.checks == .passing ? "complete" : "pending"
        if tone == .test {
            var line = [node("coding", "Coding", "complete"), node("pr", "PR", "complete"), node("checks", "Checks", checks)]
            let merged = done(.merged)
            let live = rollout?.status == .notRequired
                ? [] : [node("live", "Live", isDelivered ? "complete" : "pending")]
            let yours = node("test", "Your test", "test")
            line += merged ? [node("merged", "Merged", "complete")] + live + [yours]
                : [yours, node("merged", "Merged", "pending")] + live
            return line
        }
        let now: Int = switch activeStep?.id {
        case .pullRequest: 1
        case .checks: 2
        case .review: 3
        case .merged: 4
        case .released: 5
        case .coding, .queued, nil: 0
        }
        let nodes = [("coding", "Coding"), ("pr", "PR"), ("checks", "Checks"), ("review", "Review"),
                     ("merged", "Merged"), ("live", "Live")]
        return nodes.enumerated().map { index, stage in
            if index == 2 && hasFailedChecks { return node(stage.0, stage.1, "blocked") }
            return node(stage.0, stage.1, index < now ? "complete" : index == now ? "current" : "pending")
        }
    }
}

/// Where queued work waits: as the Board files it, then what it files under neither, such as a failed test.
public enum FactoryQueueSection: String, CaseIterable, Sendable { case ready, backlog, other }

/// One part of Queued with the server's count and the issues the list holds for it.
public struct FactoryQueueGroup: Equatable, Sendable, Identifiable {
    public let id: FactoryQueueSection
    public let count: Int
    public let items: [FactoryOverviewItem]
}

public extension FactoryOverviewItem {
    /// The part of Queued that lists it; nil outside Queued.
    var queueGroup: FactoryQueueSection? {
        tone == .queued ? queueSection.flatMap(FactoryQueueSection.init(rawValue:)) ?? .other : nil
    }
}

public extension FactoryOverview {
    /// Queued told apart, empty parts left out. With the server's `queueCounts` the totals cover issues a cut list
    /// leaves out; without them every queued issue must be listed and say where it is. Otherwise nil, and Queued stays
    /// one group, so no partial count is shown as a total.
    var queueSplit: [FactoryQueueGroup]? {
        let listed = Dictionary(grouping: items(in: .queued)) { $0.queueGroup ?? .other }
        let total = count(of: .queued)
        let counts: [FactoryQueueSection: Int]
        if let queueCounts {
            counts = [
                .ready: queueCounts.ready, .backlog: queueCounts.backlog,
                .other: total - queueCounts.ready - queueCounts.backlog,
            ]
        } else {
            guard items(in: .queued).count == total, listed[.other] == nil else { return nil }
            counts = listed.mapValues(\.count)
        }
        guard total > 0, FactoryQueueSection.allCases.allSatisfy({ section in
            (counts[section] ?? 0) >= (listed[section]?.count ?? 0)
        }) else { return nil }
        return FactoryQueueSection.allCases.compactMap { section in
            let count = counts[section] ?? 0
            return count > 0 ? FactoryQueueGroup(id: section, count: count, items: listed[section] ?? []) : nil
        }
    }

    /// Tests per device: the server's count before the list was cut, else the listed ones when none are left out.
    /// A test for several devices counts under each, so these can add up to more than the tests.
    var deviceCounts: [FactoryDevice: Int]? {
        if let counts = testDevices {
            return [.iphone: counts.iphone, .windows: counts.windows, .watch: counts.watch,
                    .backend: counts.backend, .other: counts.other]
        }
        guard unlisted(of: .test) == 0 else { return nil }
        return items(in: .test).reduce(into: [:]) { counts, item in
            for device in item.devices { counts[device, default: 0] += 1 }
        }
    }

    /// Tests the cut list leaves out of what the device filter shows.
    func unlistedTests(on device: FactoryDevice?) -> Int {
        guard let device else { return unlisted(of: .test) }
        let listed = items(in: .test).filter { $0.devices.contains(device) }.count
        return max((deviceCounts?[device] ?? 0) - listed, 0)
    }

    var stageCounts: [FactoryStage: Int]? {
        if let counts = workingStages { return Self.byStage(counts) }
        guard unlisted(of: .working) == 0 else { return nil }
        return Dictionary(grouping: items(in: .working), by: \.stage).mapValues(\.count)
    }

    var failingStageCounts: [FactoryStage: Int]? {
        if let counts = workingFailing { return Self.byStage(counts) }
        guard unlisted(of: .working) == 0 else { return nil }
        return Dictionary(grouping: items(in: .working).filter(\.hasFailedChecks), by: \.stage).mapValues(\.count)
    }

    /// Items, not jobs. A cut list the server did not count says "at least", never an exact figure or zero.
    var failingItemsLabel: String? {
        func words(_ count: Int) -> String { "\(count) \(count == 1 ? "item" : "items") with failing checks" }
        if let failing = failingStageCounts {
            let total = failing.values.reduce(0, +)
            return total > 0 ? words(total) : nil
        }
        let listed = items(in: .working).filter(\.hasFailedChecks).count
        return listed > 0 ? "At least \(words(listed))" : nil
    }

    var openCount: Int { count(of: .needsDan) + count(of: .test) + count(of: .working) + count(of: .queued) }

    var newestTests: [FactoryOverviewItem] {
        items(in: .test).sorted {
            (FactoryOverviewTime.date($0.updatedAt) ?? .distantPast)
                > (FactoryOverviewTime.date($1.updatedAt) ?? .distantPast)
        }
    }

    private static func byStage(_ counts: StageCounts) -> [FactoryStage: Int] {
        [.coding: counts.coding, .checks: counts.checks, .review: counts.review, .release: counts.release,
         .other: counts.other]
    }
}

public enum FactoryAge {
    /// "now", "12 min", "4 h" or "3 d".
    public static func short(since date: Date, now: Date) -> String {
        let minutes = max(Int(now.timeIntervalSince(date) / 60), 0)
        if minutes < 1 { return "now" }
        if minutes < 60 { return "\(minutes) min" }
        if minutes < 60 * 24 { return "\(minutes / 60) h" }
        return "\(minutes / (60 * 24)) d"
    }

    public static func short(_ value: String, now: Date) -> String? {
        FactoryOverviewTime.date(value).map { short(since: $0, now: now) }
    }
}
