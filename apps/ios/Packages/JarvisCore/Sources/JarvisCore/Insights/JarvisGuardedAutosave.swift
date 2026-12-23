import Foundation
import Observation

public enum JarvisAutosaveStatus: Equatable, Sendable {
    case idle
    case saving
    case saved
    case notSaved(JarvisInsightsFailure)
    /// The server changed since the owner started editing. The draft is kept until the owner chooses.
    case conflict
}

public enum JarvisAutosaveTiming: Equatable, Sendable {
    /// A dropdown or switch: save at once.
    case now
    /// A stepper: save after a short pause, so rapid taps become one write.
    case afterPause
    /// Typed text: wait until the field is left (`commit()`).
    case staged
}

public struct JarvisGuardedSnapshot<Value: Equatable & Sendable, Revision: Equatable & Sendable>: Equatable, Sendable {
    public let value: Value
    public let revision: Revision

    public init(value: Value, revision: Revision) {
        self.value = value
        self.revision = revision
    }
}

public enum JarvisGuardedWrite<Value: Equatable & Sendable, Revision: Equatable & Sendable>: Equatable, Sendable {
    case saved(JarvisGuardedSnapshot<Value, Revision>)
    /// Nothing was written: show what the server holds, without a "Saved" line.
    case unchanged(JarvisGuardedSnapshot<Value, Revision>)
    /// The revision the owner edited from is no longer current; `latest` is what the server has now, when known.
    case conflict(JarvisGuardedSnapshot<Value, Revision>?)
}

/// In-place saving for a setting the server guards with a revision. It follows the Settings save model: no write
/// when a value is only read, no write for an unchanged value, one write at a time that never cancels a save in
/// flight, the last choice wins even when it reverses a save in flight, and a failure never replaces the draft.
/// A change made elsewhere keeps the draft and stops: only the owner's "Keep mine" sends it over the newer value.
/// With `asksOnConflict` off, `merge` settles such a change and nothing is asked.
@MainActor @Observable
public final class JarvisGuardedAutosave<Value: Equatable & Sendable, Revision: Equatable & Sendable> {
    public typealias Snapshot = JarvisGuardedSnapshot<Value, Revision>
    public typealias Write = JarvisGuardedWrite<Value, Revision>
    public typealias Writer = @MainActor (Value, Revision) async throws -> Write
    public typealias Sleeper = @Sendable (Duration) async throws -> Void
    /// Rebases a draft built on `from` onto `to`, keeping only what the owner changed.
    public typealias Merge = @Sendable (_ draft: Value, _ from: Value, _ to: Value) -> Value

    public private(set) var saved: Snapshot?
    public private(set) var draft: Value?
    public private(set) var status: JarvisAutosaveStatus = .idle
    public private(set) var savedAt: Date?
    /// Counts finished writes, so a read that began before one can be dropped.
    public private(set) var writeCount = 0

    @ObservationIgnored private var writer: Writer?
    @ObservationIgnored private let pause: Duration
    @ObservationIgnored private let sleeper: Sleeper
    @ObservationIgnored private let merge: Merge
    @ObservationIgnored private let asksOnConflict: Bool
    @ObservationIgnored private let now: @Sendable () -> Date
    @ObservationIgnored private var draftBase: Revision?
    @ObservationIgnored private var wantsFlush = false
    @ObservationIgnored private var generation = 0
    @ObservationIgnored private var task: Task<Void, Never>?
    @ObservationIgnored private var pauseTask: Task<Void, Never>?

    public init(
        pause: Duration = .milliseconds(800),
        sleeper: @escaping Sleeper = { try await Task.sleep(for: $0) },
        merge: @escaping Merge = { draft, _, _ in draft },
        asksOnConflict: Bool = true,
        now: @escaping @Sendable () -> Date = { Date() }
    ) {
        self.pause = pause
        self.sleeper = sleeper
        self.merge = merge
        self.asksOnConflict = asksOnConflict
        self.now = now
    }

    public func bind(writer: Writer?) { self.writer = writer }

    public var displayed: Value? { draft ?? saved?.value }
    public var isUnsaved: Bool { draft != nil && draft != saved?.value }
    public var isConflict: Bool { status == .conflict }
    public var isSaving: Bool { status == .saving }

    // MARK: Reads (never write)

    /// Takes what a read returned. Dropped while a save is in flight (the read is older than the save). A draft
    /// stays; if the server moved on since the owner began, the draft is rebased and the owner chooses.
    public func adopt(_ snapshot: Snapshot) {
        guard status != .saving else { return }
        let previous = saved
        saved = snapshot
        guard let current = draft else { return }
        if current == snapshot.value { clearDraft(); return }
        guard let base = draftBase, base != snapshot.revision else { return }
        rebase(current, from: previous?.value ?? snapshot.value, onto: snapshot)
    }

    // MARK: Edits

    public func edit(_ value: Value, timing: JarvisAutosaveTiming = .afterPause) {
        guard let saved else { return }
        if status != .saving, value == saved.value {
            clearDraft()
            return
        }
        if draft == nil { draftBase = saved.revision }
        draft = value
        if status == .conflict { return }
        if case .notSaved = status { status = .idle }
        if status != .saving { status = .idle }
        switch timing {
        case .now: pauseTask?.cancel(); pauseTask = nil; kick()
        case .afterPause: schedulePause()
        case .staged: pauseTask?.cancel(); pauseTask = nil
        }
    }

    /// A field was left or Done was pressed: send a staged draft now.
    public func commit() {
        guard draft != nil else { return }
        pauseTask?.cancel()
        pauseTask = nil
        kick()
    }

    public func retry() {
        guard case .notSaved = status, draft != nil else { return }
        status = .idle
        kick()
    }

    /// "Keep mine": the owner chose their draft over the newer server value.
    public func keepMine() {
        guard status == .conflict, let saved else { return }
        draftBase = saved.revision
        status = .idle
        kick()
    }

    /// "Use latest" or a reset: drop the draft and show what is saved.
    public func discard() { clearDraft() }

    public func reset() {
        generation += 1
        task?.cancel(); pauseTask?.cancel()
        task = nil; pauseTask = nil
        saved = nil; draft = nil; draftBase = nil; savedAt = nil
        status = .idle; wantsFlush = false; writeCount = 0
    }

    var isSettled: Bool { pauseTask == nil && task == nil }

    func settle() async {
        while pauseTask != nil || task != nil {
            if let pending = pauseTask { await pending.value }
            if let running = task { await running.value }
        }
    }

    // MARK: Writing

    private func clearDraft() {
        draft = nil
        draftBase = nil
        wantsFlush = false
        pauseTask?.cancel()
        pauseTask = nil
        if status != .saving { status = .idle }
    }

    private func rebase(_ current: Value, from: Value, onto snapshot: Snapshot) {
        let rebased = merge(current, from, snapshot.value)
        if rebased != snapshot.value, !asksOnConflict {
            // A write already on its way still goes, now with what `merge` kept.
            draft = rebased
            draftBase = snapshot.revision
            return
        }
        pauseTask?.cancel()
        pauseTask = nil
        wantsFlush = false
        if rebased == snapshot.value {
            draft = nil
            draftBase = nil
            if status != .saving { status = .idle }
        } else {
            draft = rebased
            status = .conflict
        }
    }

    private func schedulePause() {
        pauseTask?.cancel()
        let started = generation
        let wait = pause
        let sleeper = sleeper
        pauseTask = Task { @MainActor [weak self] in
            do { try await sleeper(wait) } catch { return }
            guard !Task.isCancelled, let self, started == self.generation else { return }
            self.pauseTask = nil
            self.kick()
        }
    }

    private func kick() {
        switch status {
        case .conflict, .notSaved: return
        default: break
        }
        guard draft != nil else { return }
        wantsFlush = true
        guard task == nil else { return }
        let started = generation
        task = Task { @MainActor [weak self] in
            await self?.drain(started)
        }
    }

    private func drain(_ started: Int) async {
        defer { if started == generation { task = nil } }
        while started == generation, wantsFlush, let sent = draft, let current = saved, sent != current.value {
            wantsFlush = false
            status = .saving
            guard let writer else {
                status = .notSaved(.notConfigured)
                return
            }
            do {
                let result = try await writer(sent, current.revision)
                guard started == generation else { return }
                writeCount += 1
                switch result {
                case .saved(let snapshot), .unchanged(let snapshot):
                    saved = snapshot
                    var done = JarvisAutosaveStatus.idle
                    if case .saved = result {
                        savedAt = now()
                        done = .saved
                    }
                    if draft == sent || draft == snapshot.value {
                        draft = nil
                        draftBase = nil
                        status = done
                    } else if let held = draft {
                        // Edits made while this save was in flight (a reversal included) are kept; what they
                        // did not change follows the values the server returned.
                        let rebased = merge(held, sent, snapshot.value)
                        if rebased == snapshot.value {
                            clearDraft()
                            status = done
                        } else {
                            draft = rebased
                            draftBase = snapshot.revision
                            status = .idle
                        }
                    } else {
                        draftBase = snapshot.revision
                        status = .idle
                    }
                case .conflict(let latest):
                    status = .idle
                    if let latest {
                        saved = latest
                        if let held = draft {
                            if held == latest.value { clearDraft() } else {
                                rebase(held, from: current.value, onto: latest)
                            }
                        }
                    } else if draft != nil {
                        status = .conflict
                    }
                    return
                }
            } catch {
                guard started == generation else { return }
                status = .notSaved(JarvisInsightsFailure(error))
                return
            }
        }
        if started == generation, status == .saving { status = .idle }
    }
}
