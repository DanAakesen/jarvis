import Foundation

/// An open issue labelled `awaiting-test` waits for the owner to test it, not to decide anything (#2688). It stays
/// in Needs Dan, but it is a blue test, never a red decision, running work or a failure.
public enum FactoryAwaitingTest {
    public static let label = "awaiting-test"
    public static let note = "Ready for you to test"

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
    /// The overview carries no labels, so the board says which open issues wait for a test (#2688). Those leave
    /// their bucket for `tests`: no action, no red step and nothing shown as being worked on.
    func markingAwaitingTests(_ board: FactoryBoard) -> FactoryOverview {
        let marked = Set(board.columns.flatMap(\.cards).map(\.issue).filter(FactoryAwaitingTest.marks).map(\.number))
        var result = self
        result.stale = stale || board.stale
        var tests = counts.tests ?? 0
        for index in result.items.indices where marked.contains(result.items[index].issue.number) {
            var item = result.items[index]
            switch item.tone {
            case .needsDan: result.counts.needsDan = max(result.counts.needsDan - 1, 0)
            case .working: result.counts.working = max(result.counts.working - 1, 0)
            case .queued: result.counts.queued = max(result.counts.queued - 1, 0)
            case .done: result.counts.done = max(result.counts.done - 1, 0)
            case .test: continue
            }
            tests += 1
            item.tone = .test
            item.headline = FactoryAwaitingTest.note
            item.action = nil
            item.steps = item.steps.map { step in
                step.state == .needsDan || step.state == .current
                    ? FactoryOverviewStep(id: step.id, state: .test, detail: FactoryAwaitingTest.note)
                    : step
            }
            result.items[index] = item
        }
        result.counts.tests = tests
        let marking = result.items
        result.items = FactoryOverviewTone.allCases.flatMap { tone in marking.filter { $0.tone == tone } }
        return result
    }
}
