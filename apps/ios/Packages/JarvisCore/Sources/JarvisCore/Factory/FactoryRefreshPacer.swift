import Foundation

/// Paces the reads that events ask for, so a busy project cannot keep the page reloading (#2946). The server says
/// "changed" on every agent step; a burst becomes one read, reads start at least `interval` apart, and a failing one
/// waits longer each time.
public struct FactoryRefreshPacer: Sendable {
    public static let interval: TimeInterval = 30
    public static let longest: TimeInterval = 300
    public static let burst: TimeInterval = 2

    private var started: [String: Date] = [:]
    private var failures: [String: Int] = [:]
    private var waiting: Set<String> = []

    public init() {}

    /// Seconds until the read an event asks for, or nil when one already waits for this project.
    public mutating func delay(for project: String, now: Date) -> TimeInterval? {
        guard waiting.insert(project).inserted else { return nil }
        let spacing = min(Self.interval * pow(2, Double(min(failures[project] ?? 0, 8))), Self.longest)
        let due = started[project].map { $0.addingTimeInterval(spacing) } ?? now
        return max(due.timeIntervalSince(now), Self.burst)
    }

    /// The waiting read is due.
    public mutating func fired(_ project: String) { waiting.remove(project) }

    public mutating func startedRead(_ project: String, at now: Date) { started[project] = now }

    public mutating func finishedRead(_ project: String, succeeded: Bool) {
        failures[project] = succeeded ? 0 : (failures[project] ?? 0) + 1
    }
}
