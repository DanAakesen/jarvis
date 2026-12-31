import Foundation

/// `GET /factory/overview`: one GitHub-backed readout of project delivery (#2688). The backend builds it from the
/// Factory board, the task records, checks and the release record, so the phone never combines sources itself.
public struct FactoryOverview: Codable, Equatable, Sendable {
    public struct Project: Codable, Equatable, Sendable {
        public let id: String
        public let repo: String
    }

    public struct Counts: Codable, Equatable, Sendable {
        public internal(set) var needsDan: Int
        public internal(set) var working: Int
        public internal(set) var queued: Int
        public internal(set) var done: Int
        public let total: Int
        /// The part of `needsDan` that only waits for a test. Sent with `include=tests`, absent on older servers.
        public internal(set) var awaitingTest: Int?
        /// Not sent by the backend; `separatingTests` moves them out of the other buckets.
        public internal(set) var tests: Int?
    }

    public struct Drift: Codable, Equatable, Sendable {
        public enum Kind: String, Codable, Sendable {
            case taskIssue = "task_issue"
            case taskPullRequest = "task_pull_request"
            case missedEvent = "missed_event"
        }

        public let kind: Kind
        public let issue: Int?
        public let detail: String
    }

    public enum Reason: String, Codable, Sendable { case request, event, reconcile }

    /// Tests waiting per device, counted by the server before the list is cut (`verdicts=1`, #2946).
    public struct DeviceCounts: Codable, Equatable, Sendable {
        public internal(set) var iphone: Int
        public internal(set) var windows: Int
        public internal(set) var watch: Int
        public internal(set) var backend: Int
        public internal(set) var other: Int
    }

    /// Work per stage, counted by the server before the list is cut.
    public struct StageCounts: Codable, Equatable, Sendable {
        public let coding: Int
        public let checks: Int
        public let review: Int
        public let release: Int
        public let other: Int
    }

    public internal(set) var testDevices: DeviceCounts?
    public let workingStages: StageCounts?
    /// Working items with failing checks per stage, each item once.
    public let workingFailing: StageCounts?
    /// Queued work the Board files under Ready and Backlog, counted before the list is cut (`verdicts=1`, #2999).
    public struct QueueCounts: Codable, Equatable, Sendable {
        public let ready: Int
        public let backlog: Int
    }
    public let queueCounts: QueueCounts?

    public let project: Project
    public let generatedAt: String
    public let reconciledAt: String?
    public let reason: Reason
    public internal(set) var stale: Bool
    public let doneWindowHours: Int
    public internal(set) var counts: Counts
    public internal(set) var items: [FactoryOverviewItem]
    public let truncated: Bool
    public let drift: [Drift]

    public static let maximumItems = 150
    public static let maximumDrift = 100

    /// The same checks `isFactoryOverview` runs in the contracts package, so a half-understood payload is an error
    /// and never a wrong figure.
    public var isConsistent: Bool {
        let awaiting = counts.awaitingTest ?? 0
        let flagged = items.filter { $0.awaitingTest == true }.count
        return [counts.needsDan, counts.working, counts.queued, counts.done].allSatisfy { (0...10_000).contains($0) }
            && counts.needsDan + counts.working + counts.queued + counts.done + (counts.tests ?? 0) == counts.total
            && awaiting >= 0 && awaiting <= counts.needsDan
            && flagged <= awaiting && (truncated || flagged == awaiting)
            && (1...336).contains(doneWindowHours)
            && items.count <= Self.maximumItems
            && items.count <= counts.total
            && (truncated || items.count == counts.total)
            && drift.count <= Self.maximumDrift
            && Set(items.map(\.issue.number)).count == items.count
            && items.allSatisfy(\.isConsistent)
            && hasConsistentBreakdown
    }

    private var hasConsistentBreakdown: Bool {
        let devices = testDevices.map { [$0.iphone, $0.windows, $0.watch, $0.backend, $0.other] } ?? []
        let stages = workingStages.map { [$0.coding, $0.checks, $0.review, $0.release, $0.other] }
        let failing = workingFailing.map { [$0.coding, $0.checks, $0.review, $0.release, $0.other] }
        return (devices + (stages ?? []) + (failing ?? [])).allSatisfy { (0...10_000).contains($0) }
            && zip(failing ?? [], stages ?? failing ?? []).allSatisfy { $0 <= $1 }
    }
}

public enum FactoryOverviewTone: String, Codable, CaseIterable, Sendable {
    case needsDan = "needs_dan"
    /// Set on the phone from the `awaiting-test` label; it also needs Dan, but to test rather than decide.
    case test
    case working
    case queued
    case done
}

public enum FactoryOverviewWorker: String, Codable, Sendable {
    case jarvis = "Jarvis"
    case copilot = "Copilot"
    case copilotLocal = "CopilotLocal"
    case codex = "Codex"
    case dan = "Dan"
}

public enum FactoryOverviewPriority: String, Codable, Comparable, Sendable {
    case high, normal, low

    private var rank: Int {
        switch self {
        case .high: 0
        case .normal: 1
        case .low: 2
        }
    }

    public static func < (lhs: Self, rhs: Self) -> Bool { lhs.rank < rhs.rank }
}

public enum FactoryOverviewStepID: String, Codable, CaseIterable, Sendable {
    case queued, coding
    case pullRequest = "pull_request"
    case checks, review, merged, released
}

public struct FactoryOverviewStep: Codable, Equatable, Identifiable, Sendable {
    public enum State: String, Codable, Sendable {
        case complete, current, pending, unknown, test
        case needsDan = "needs_dan"
    }

    public let id: FactoryOverviewStepID
    public let state: State
    public let detail: String?
}

public struct FactoryOverviewRollout: Codable, Equatable, Sendable {
    public enum Status: String, Codable, Sendable {
        case verified, pending, failed, unknown
        case notRequired = "not_required"
    }

    public enum Basis: String, Codable, Sendable {
        case exact
        case laterRelease = "later_release"
        case noDeployRun = "no_deploy_run"
        case none
    }

    public let status: Status
    public let basis: Basis
    public let sha: String?
    public let detail: String
}

public struct FactoryOverviewItem: Codable, Equatable, Identifiable, Sendable {
    public struct Issue: Codable, Equatable, Sendable {
        public let number: Int
        public let url: String
        public let title: String
    }

    public struct Area: Codable, Equatable, Sendable {
        public enum Source: String, Codable, Sendable { case label, branch, title }
        public let name: String
        public let source: Source
    }

    public struct PullRequest: Codable, Equatable, Sendable {
        public enum Checks: String, Codable, Sendable { case none, pending, passing, failing }
        public let number: Int
        public let url: String
        public let draft: Bool
        public let checks: Checks
    }

    /// What Dan can try on an actionable test, and the revision a verdict is bound to.
    public struct Test: Codable, Equatable, Sendable {
        public let revision: String
        public let `try`: String?
        public let expect: String?
        public let build: String?
    }

    /// What Dan wrote on the current failed verdict. Private, so it is never written to disk.
    public struct Feedback: Codable, Equatable, Sendable {
        public let reasons: [String]
        public let note: String?
    }

    public let issue: Issue
    public let taskId: String?
    public let worker: FactoryOverviewWorker?
    public let priority: FactoryOverviewPriority?
    public let area: Area?
    public let milestone: String?
    public let phase: String?
    public internal(set) var tone: FactoryOverviewTone
    public internal(set) var headline: String
    public internal(set) var action: String?
    public internal(set) var steps: [FactoryOverviewStep]
    public let pr: PullRequest?
    public let rollout: FactoryOverviewRollout?
    public let updatedAt: String
    public let evidenceAt: String
    public let stale: Bool
    /// Sent with `include=tests`: this Needs Dan item only waits for a test.
    public internal(set) var awaitingTest: Bool?
    public let test: Test?
    /// "approved" or "failed" once Dan answered; a value this app does not know is ignored.
    public let testVerdict: String?
    /// Sent with `X-Jarvis-Test-Devices: 1`: every device this test has to be tried on (#2970).
    public let testDeviceKeys: [String]?
    public internal(set) var testFeedback: Feedback?
    /// Set on the copy kept on disk when the server sent feedback that was not stored.
    public internal(set) var feedbackWithheld: Bool?
    /// Sent with `verdicts=1` on queued work (#2999): "ready" or "backlog", as the Board files it.
    public let queueSection: String?

    private enum CodingKeys: String, CodingKey {
        case issue, taskId, worker, priority, area, milestone, phase, tone, headline, action, steps, pr, rollout
        case updatedAt, evidenceAt, stale, awaitingTest, test, testVerdict, testDeviceKeys, testFeedback
        case feedbackWithheld, queueSection
    }

    public func encode(to encoder: Encoder) throws {
        var values = encoder.container(keyedBy: CodingKeys.self)
        try values.encode(issue, forKey: .issue)
        try values.encodeIfPresent(taskId, forKey: .taskId)
        try values.encodeIfPresent(worker, forKey: .worker)
        try values.encodeIfPresent(priority, forKey: .priority)
        try values.encodeIfPresent(area, forKey: .area)
        try values.encodeIfPresent(milestone, forKey: .milestone)
        try values.encodeIfPresent(phase, forKey: .phase)
        try values.encode(tone, forKey: .tone)
        try values.encode(headline, forKey: .headline)
        try values.encodeIfPresent(action, forKey: .action)
        try values.encode(steps, forKey: .steps)
        try values.encodeIfPresent(pr, forKey: .pr)
        try values.encodeIfPresent(rollout, forKey: .rollout)
        try values.encode(updatedAt, forKey: .updatedAt)
        try values.encode(evidenceAt, forKey: .evidenceAt)
        try values.encode(stale, forKey: .stale)
        try values.encodeIfPresent(awaitingTest, forKey: .awaitingTest)
        try values.encodeIfPresent(test, forKey: .test)
        try values.encodeIfPresent(testVerdict, forKey: .testVerdict)
        try values.encodeIfPresent(testDeviceKeys, forKey: .testDeviceKeys)
        try values.encodeIfPresent(testFeedback == nil ? feedbackWithheld : true, forKey: .feedbackWithheld)
        try values.encodeIfPresent(queueSection, forKey: .queueSection)
    }

    public var id: Int { issue.number }

    /// Red is for what Dan must do or decide, so `action` exists exactly when the tone is `needsDan`.
    public var isConsistent: Bool {
        (tone == .needsDan) == (action != nil)
            && (awaitingTest == nil || awaitingTest == true && tone == .needsDan)
            && (steps.isEmpty || steps.map(\.id) == FactoryOverviewStepID.allCases)
            && test.map { !$0.revision.isEmpty && $0.revision.utf16.count <= 500 } != false
    }

    /// Failed checks on a pull request that has not merged. They stay visible whatever else the item waits for.
    public var hasFailedChecks: Bool {
        pr?.checks == .failing && !steps.contains { $0.id == .merged && $0.state == .complete }
    }

    /// The step the work is at: the one that needs Dan, else the current one, else the last complete one.
    public var activeStep: FactoryOverviewStep? {
        steps.first { $0.state == .needsDan || $0.state == .test }
            ?? steps.first { $0.state == .current }
            ?? steps.last { $0.state == .complete }
    }

    /// How many of the steps are complete, for a compact "4 of 7".
    public var completedSteps: Int { steps.filter { $0.state == .complete }.count }
}

public extension FactoryOverview {
    /// Needs-Dan first, then working, queued and done; inside a tone the backend's order stands.
    func items(in tone: FactoryOverviewTone) -> [FactoryOverviewItem] {
        items.filter { $0.tone == tone }
    }

    /// The compact widget and Floor line: a decision, else a test, else what is working.
    var attention: FactoryOverviewItem? {
        items(in: .needsDan).first ?? items(in: .test).first ?? items(in: .working).first
    }
}

public enum FactoryOverviewCopy {
    public static func step(_ id: FactoryOverviewStepID) -> String {
        switch id {
        case .queued: "Queued"
        case .coding: "Coding"
        case .pullRequest: "PR open"
        case .checks: "Checks"
        case .review: "Review"
        case .merged: "Merged"
        case .released: "Released"
        }
    }

    public static func tone(_ tone: FactoryOverviewTone) -> String {
        switch tone {
        case .needsDan: "Needs you"
        case .test: "Awaiting test"
        case .working: "Working"
        case .queued: "Queued"
        case .done: "Done"
        }
    }

    public static func priority(_ priority: FactoryOverviewPriority) -> String {
        switch priority {
        case .high: "High"
        case .normal: "Normal"
        case .low: "Low"
        }
    }

    public static func rollout(_ status: FactoryOverviewRollout.Status) -> String {
        switch status {
        case .verified: "Live"
        case .pending: "Deploying"
        case .failed: "Deploy failed"
        case .unknown: "Release unconfirmed"
        case .notRequired: "No release"
        }
    }

    /// "Step 4 of 7: Checks" for the line under a row; nil when the backend sent no steps.
    public static func progress(_ item: FactoryOverviewItem) -> String? {
        guard item.tone != .test, let active = item.activeStep, !item.steps.isEmpty,
              let index = item.steps.firstIndex(where: { $0.id == active.id }) else { return nil }
        return "Step \(index + 1) of \(item.steps.count): \(step(active.id))"
    }
}
