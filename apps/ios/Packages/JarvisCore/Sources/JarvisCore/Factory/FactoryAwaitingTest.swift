import Foundation

/// An open issue labelled `awaiting-test` waits for the owner to test it, not to decide anything (#2688). It stays
/// in Needs Dan, but it is a blue test, never a red decision, running work or a failure.
public enum FactoryAwaitingTest {
    public static let label = "awaiting-test"
    public static let note = "Ready for your test"
    public static let failedChecks = "Checks failed"

    /// The label is authoritative, even when an older issue still carries `needs-decision` beside it.
    public static func marks(_ issue: FactoryBoardIssue) -> Bool {
        issue.state == "open" && marks(labels: issue.labels)
    }

    public static func marks(labels: [String]?) -> Bool {
        labels?.contains { $0.lowercased() == label } ?? false
    }

    public static func decisions(_ count: Int) -> String { count == 1 ? "1 decision" : "\(count) decisions" }
    public static func tests(_ count: Int) -> String { "\(count) awaiting test" }

    /// The line for items hidden by a filter, naming decisions and tests apart.
    public static func hiddenLine(decisions: Int, tests: Int) -> String {
        if tests == 0 {
            return decisions == 1
                ? "1 needs you, hidden by filter. Show all."
                : "\(decisions) need you, hidden by filter. Show all."
        }
        let kinds = decisions == 0 ? self.tests(tests) : "\(self.decisions(decisions)) and \(self.tests(tests))"
        return "\(kinds) hidden by filter. Show all."
    }
}

/// The colour of the one "need you" total: red only while a real decision waits, blue for tests alone.
public enum JarvisNeedsYouTone: Equatable, Sendable {
    case quiet, test, decision

    public init(decisions: Int, tests: Int) {
        self = decisions > 0 ? .decision : tests > 0 ? .test : .quiet
    }
}

public extension FactoryOverview {
    /// A current server says itself which of Needs Dan waits for a test; an older one, and an older copy, does not.
    var namesTests: Bool { counts.awaitingTest != nil }

    /// Listed work, after `separatingTests`, that is not a test, so a test label on it must not count it as one.
    var issuesNotOfferedForTest: Set<Int> { Set(items.filter { $0.tone != .test }.map(\.issue.number)) }

    /// What waits for a test leaves its bucket for `tests`: no action, no red step and nothing shown as being worked
    /// on (#2688). Without the server's own flags the board says which open issues carry the label, unless it is stale
    /// or was read before the item's evidence.
    func separatingTests(_ board: FactoryBoard? = nil) -> FactoryOverview {
        guard counts.tests == nil else { return self }
        let named = namesTests
        let labelled = Set(board?.columns.flatMap(\.cards).map(\.issue).filter(FactoryAwaitingTest.marks).map(\.number) ?? [])
        let read = board.flatMap { $0.stale ? nil : FactoryOverviewTime.date($0.fetchedAt) }
        let marked = Set(items.filter { item in
            if named { return item.awaitingTest == true }
            guard let read, let evidence = FactoryOverviewTime.date(item.evidenceAt) else { return false }
            return read >= evidence && labelled.contains(item.issue.number)
        }.map(\.issue.number))
        var result = self
        if !named { result.stale = stale || board?.stale == true }
        // The server's figure also covers items left out of a truncated list.
        var tests = counts.awaitingTest ?? 0
        result.counts.needsDan = max(counts.needsDan - tests, 0)
        result.counts.awaitingTest = nil
        for index in result.items.indices {
            var item = result.items[index]
            item.awaitingTest = nil
            // A server that names tests already holds these back; the label alone must not put them up for one.
            let held = !named && (item.rollout?.status == .pending || item.rollout?.status == .failed)
            if marked.contains(item.issue.number), item.tone != .test, !held {
                if !named {
                    switch item.tone {
                    case .needsDan: result.counts.needsDan = max(result.counts.needsDan - 1, 0)
                    case .working: result.counts.working = max(result.counts.working - 1, 0)
                    case .queued: result.counts.queued = max(result.counts.queued - 1, 0)
                    case .done: result.counts.done = max(result.counts.done - 1, 0)
                    case .test: break
                    }
                    tests += 1
                    item.headline = FactoryAwaitingTest.note
                }
                item.tone = .test
                item.action = nil
                let tested = item
                item.steps = tested.steps.map { Self.testStep($0, of: tested, named: named) }
            }
            result.items[index] = item
        }
        result.counts.tests = tests
        let marking = result.items
        result.items = FactoryOverviewTone.allCases.flatMap { tone in marking.filter { $0.tone == tone } }
        return result
    }

    /// The step a test is at turns blue, unless the checks still have something else to say.
    private static func testStep(
        _ step: FactoryOverviewStep, of item: FactoryOverviewItem, named: Bool
    ) -> FactoryOverviewStep {
        guard step.state == .needsDan || step.state == .current else { return step }
        if step.id == .checks, item.hasFailedChecks {
            return FactoryOverviewStep(id: step.id, state: .current, detail: "Failing")
        }
        if step.id == .checks, item.pr?.checks == .pending {
            return FactoryOverviewStep(id: step.id, state: .current, detail: "Running")
        }
        let note = FactoryAwaitingTest.note
        return FactoryOverviewStep(id: step.id, state: .test, detail: named ? step.detail ?? note : note)
    }
}
