import Foundation

/// Whether Jarvis is running a tool in a voice session (#2323), from `jarvis.voice.tool.started` and `.finished`.
/// The orb shows acting while this is running.
///
/// The server sends exactly one finish per start and resets at a new session, but a client cannot count on seeing every
/// event, so each one is taken defensively:
/// - A repeated start or finish for the same id is ignored, and so is a start that arrives after its own finish.
/// - A finish reporting `running: 0` clears everything: the server says nothing runs, whatever was missed.
/// - A finish or start whose count says tools still run keeps acting even if their starts were missed.
/// - A lost finish cannot hold acting forever: with no tool event for `timeout` (two minutes) the state lapses, and a
///   new session, a dropped connection or the end of the call clears it at once.
/// - A tool that ran is shown for at least `minimumShown` from its start (`isShown`), so a quick one is seen as Working
///   instead of flashing past; nothing is shown that did not start, and a reset clears it at once.
public struct VoiceToolActivity: Equatable, Sendable {
    public static let timeout: TimeInterval = 120
    public static let minimumShown: TimeInterval = 1

    private var open: Set<String> = []
    private var finished: Set<String> = []
    private var reported = 0
    private var lastEventAt: Date?
    private var shownUntil: Date?

    public init() {}

    public mutating func started(_ id: String, running: Int, at now: Date) {
        guard !finished.contains(id), !open.contains(id) else { return }
        open.insert(id)
        reported = max(running, 0)
        lastEventAt = now
        shownUntil = now.addingTimeInterval(Self.minimumShown)
    }

    public mutating func finished(_ id: String, running: Int, at now: Date) {
        guard !finished.contains(id) else { return }
        if finished.count >= 512 { finished.removeAll(keepingCapacity: true) }
        finished.insert(id)
        open.remove(id)
        reported = max(running, 0)
        if reported == 0 { open.removeAll() }
        lastEventAt = now
    }

    /// For a source that knows everything running now, as a Live call does, instead of one event per start and finish.
    public mutating func runs(_ ids: Set<String>, at now: Date) {
        for id in open.subtracting(ids) { finished(id, running: ids.count, at: now) }
        for id in ids.subtracting(open) { started(id, running: ids.count, at: now) }
    }

    /// A new session, a dropped connection or the end of the call: the server starts again at zero.
    public mutating func reset() {
        self = VoiceToolActivity()
    }

    public func isRunning(at now: Date) -> Bool {
        guard let lastEventAt, !open.isEmpty || reported > 0 else { return false }
        return now.timeIntervalSince(lastEventAt) < Self.timeout
    }

    /// When the state lapses without a further event, so a screen can look again then; nil when nothing runs.
    public func lapsesAt() -> Date? {
        guard let lastEventAt, !open.isEmpty || reported > 0 else { return nil }
        return lastEventAt.addingTimeInterval(Self.timeout)
    }

    /// What the screen shows: a tool runs, or one started less than `minimumShown` ago.
    public func isShown(at now: Date) -> Bool {
        isRunning(at: now) || shownUntil.map { now < $0 } == true
    }

    /// When `isShown` changes without a further event, so the screen can look again then; nil when nothing is shown.
    public func shownChangesAt(_ now: Date) -> Date? {
        if isRunning(at: now) { return lapsesAt() }
        guard let shownUntil, now < shownUntil else { return nil }
        return shownUntil
    }
}
