import Foundation
import Observation

/// Saves a Settings change at once, as the approved design says: no Save button, one write at a time, and a visible
/// outcome for every change. It owns the server-confirmed response and the edits that are not saved yet, so a page
/// can be left, or the app backgrounded, without losing anything.
///
/// - Nothing is written when a page opens, and nothing is written for a value equal to the saved one.
/// - The last value the owner chose is always the one the server ends on: a change made while a save is in flight
///   is compared with that save, not with the older server value, and is sent when the save returns.
/// - A new edit never cancels a save that is in flight; it only restarts the short wait before the next one.
/// - A read that started before the last save finished is thrown away, so an old value can never come back.
/// - Text and number fields are `staged`: they stay on screen, marked as not saved, until the field is left.
/// - A rejected change puts the old value back and says so; a change that failed only because Jarvis was
///   unreachable stays on screen, marked as not saved yet, until it is saved or retried.
@MainActor @Observable
public final class JarvisSettingsSaveModel {
    public enum Failure: Equatable, Sendable {
        case readOnly
        case restored
    }

    public enum Status: Equatable, Sendable {
        case idle
        case saving
        case saved
        case unsaved
        case failed(Failure)
    }

    /// When an edit is sent: `now` (a tap), `afterPause` (a burst of taps is one save) or `staged` (typed text:
    /// kept until `commit`, `confirmEmpty` or `flush`).
    public enum Timing: Sendable {
        case now
        case afterPause
        case staged
    }

    /// Taken before a read starts and given back with its result.
    public struct ReadTicket: Sendable {
        fileprivate let completedSaves: Int
        fileprivate let savingAtStart: Bool
    }

    public typealias Saver = @Sendable (JarvisSettingsPatch) async throws -> JarvisSettingsResponse
    public typealias Sleeper = @Sendable (Duration) async throws -> Void

    /// Texts that may not be saved empty without the owner confirming it.
    public static let confirmEmptyPaths: Set<String> = ["identity.description", "aboutMe.text"]

    @ObservationIgnored public let client: JarvisSettingsClient?
    public private(set) var response: JarvisSettingsResponse?
    public private(set) var pending: [String: JarvisSettingsValue] = [:]
    public private(set) var invalid: Set<String> = []
    public private(set) var awaitingEmpty: Set<String> = []
    /// Emptied texts that were left unsaved when the page or the app was left: the saved text is still there.
    public private(set) var keptText: Set<String> = []
    public private(set) var status: Status = .idle
    public private(set) var savedAt: Date?
    public private(set) var readOnly = false
    public private(set) var undoSteps: [String: JarvisSettingsValue]?

    @ObservationIgnored private let saver: Saver?
    @ObservationIgnored private let sleeper: Sleeper
    @ObservationIgnored private let didSave: (@MainActor @Sendable () async -> Void)?
    @ObservationIgnored private var staged: Set<String> = []
    @ObservationIgnored private var inFlight: [String: JarvisSettingsValue] = [:]
    @ObservationIgnored private var saving = false
    @ObservationIgnored private var completedSaves = 0
    @ObservationIgnored private var saveTask: Task<Void, Never>?
    @ObservationIgnored private var debounce: Task<Void, Never>?
    @ObservationIgnored private var undoExpiry: Task<Void, Never>?
    /// Undo writes that are waiting to be sent, so only their own save is kept out of the Undo history.
    @ObservationIgnored private var undoWrites: [String: JarvisSettingsValue] = [:]

    public init(client: JarvisSettingsClient?, didSave: (@MainActor @Sendable () async -> Void)? = nil) {
        self.client = client
        if let client {
            self.saver = { patch in try await client.saveSettings(patch) }
        } else {
            self.saver = nil
        }
        self.sleeper = { try await Task.sleep(for: $0) }
        self.didSave = didSave
    }

    /// For tests: a saver and a sleeper that the test controls.
    init(save: @escaping Saver, sleep: @escaping Sleeper) {
        self.client = nil
        self.saver = save
        self.sleeper = sleep
        self.didSave = nil
    }

    public var canEdit: Bool { saver != nil && response != nil && !readOnly }
    public var hasPending: Bool { !pending.isEmpty }
    private var hasValidPending: Bool {
        pending.keys.contains {
            !isReadOnlyPath($0) && !invalid.contains($0) && !staged.contains($0) && !awaitingEmpty.contains($0)
        }
    }

    // MARK: Reading

    public func stored(_ path: String, in source: JarvisSettingsResponse? = nil) -> JarvisSettingsValue? {
        let parts = path.split(separator: ".").map(String.init)
        guard let source = source ?? response, let first = parts.first else { return nil }
        var value: JarvisSettingsValue? = source.settings[first]
        for part in parts.dropFirst() { value = value?[part] }
        return value
    }

    public func value(_ path: String) -> JarvisSettingsValue? { pending[path] ?? stored(path) }
    public func string(_ path: String) -> String? { value(path)?.stringValue }
    public func bool(_ path: String) -> Bool? { value(path)?.booleanValue }
    public func number(_ path: String) -> Double? { value(path)?.numberValue }
    public func isUnsaved(_ path: String) -> Bool { pending[path] != nil }
    public func isInvalid(_ path: String) -> Bool { invalid.contains(path) }
    public func isAwaitingEmpty(_ path: String) -> Bool { awaitingEmpty.contains(path) }

    public func options(_ name: String) -> [String] { response?.options[name]?.arrayValues ?? [] }

    /// A list inside an object option, such as the fixed Home rules (`homeBriefingFixed`: `format`, `privacy`, `checks`,
    /// `instruction` or `notice`).
    public func options(_ name: String, group: String) -> [String] {
        response?.options[name]?[group]?.arrayValues ?? []
    }

    public func reasoningOptions(role: String, model: String) -> [String] {
        response?.options["roles"]?[role]?["reasoningEffortsByModel"]?[model]?.arrayValues ?? []
    }

    // MARK: Receiving

    /// Call before a read starts and pass the ticket to `receive` with its result.
    public func beginRead() -> ReadTicket {
        ReadTicket(completedSaves: completedSaves, savingAtStart: saving)
    }

    /// Takes a read. A read that started before a save finished, or that arrives while one is in flight, is
    /// discarded: the save's own response is the newer truth. Edits that are not saved yet stay; edits the server
    /// already shows are dropped.
    @discardableResult
    public func receive(_ fresh: JarvisSettingsResponse, since ticket: ReadTicket? = nil) -> Bool {
        if response != nil {
            if saving { return false }
            if let ticket, ticket.savingAtStart || ticket.completedSaves != completedSaves { return false }
        }
        response = fresh
        prune()
        if pending.isEmpty, status == .unsaved { status = .idle }
        return true
    }

    public func replaceCredential(_ credential: JarvisCredential) {
        guard let current = response,
              let index = current.credentials.firstIndex(where: { $0.name == credential.name }) else { return }
        var credentials = current.credentials
        credentials[index] = credential
        response = JarvisSettingsResponse(settings: current.settings, options: current.options, credentials: credentials)
    }

    public func clearReadOnly() { readOnly = false }

    public func noteDenied(_ error: Error) {
        if let mapped = error as? JarvisSettingsClientError,
           mapped == .notOwner || mapped == .signInRequired || mapped == .httpStatus(403) {
            readOnly = true
        }
    }

    public var visibleRoleNames: [String] {
        response?.visibleRoleNames ?? []
    }

    public func runtimeRole(_ role: String) -> JarvisRuntimeRoleAssignment? {
        response?.runtimeRole(role)
    }

    public func isRoleReadOnly(_ role: String) -> Bool {
        response?.isRoleReadOnly(role) == true
    }

    private func isReadOnlyPath(_ path: String) -> Bool {
        guard path.hasPrefix("roles.") else { return false }
        let parts = path.split(separator: ".").map(String.init)
        guard parts.count >= 2 else { return false }
        return isRoleReadOnly(parts[1])
    }

    // MARK: Editing

    /// `path` is `area.key`, `area.key.field` or `roles.role.field`.
    public func set(_ path: String, _ value: JarvisSettingsValue, timing: Timing = .now) {
        guard canEdit, !isReadOnlyPath(path) else { return }
        keptText.remove(path)
        write(path, value, timing: timing)
        if path == "jarvis.model" {
            reconcileReasoning(role: "chat", modelPath: path, reasoningPath: "jarvis.reasoning")
        } else if path.hasPrefix("roles."), path.hasSuffix(".model") {
            let parts = path.split(separator: ".").map(String.init)
            if parts.count == 3 {
                reconcileReasoning(role: parts[1], modelPath: path, reasoningPath: "roles.\(parts[1]).reasoningEffort")
            }
        }
        switch timing {
        case .now: kick()
        case .afterPause: schedule()
        case .staged: break
        }
    }

    /// The owner left a text or number field or pressed Done: its value may be saved now.
    public func commit(_ path: String) {
        guard staged.contains(path), !awaitingEmpty.contains(path) else { return }
        staged.remove(path)
        kick()
    }

    /// The owner confirmed that an emptied text should be saved empty.
    public func confirmEmpty(_ path: String) {
        guard awaitingEmpty.contains(path) else { return }
        awaitingEmpty.remove(path)
        staged.remove(path)
        kick()
    }

    /// Puts the saved value back (an emptied text the owner kept, or a number that stopped being valid). It works
    /// while a save for the path is in flight: that save still lands, and the newer edit is dropped.
    public func discard(_ path: String) {
        dropPending(path)
    }

    /// The owner chose to empty a text that was kept when the page was left.
    public func emptyNow(_ path: String) {
        guard canEdit, keptText.remove(path) != nil else { return }
        write(path, .string(""), timing: .now)
        kick()
    }

    public func dismissKept(_ path: String) { keptText.remove(path) }

    public func retry() {
        guard hasValidPending else { return }
        kick()
    }

    /// Saves what is waiting now: used when a page is left or the app goes to the background. A text that was
    /// emptied and not confirmed is never saved empty and never dropped silently: the saved text stays and the path
    /// is listed in keptText so the page can say so.
    public func flush() {
        for path in awaitingEmpty {
            discard(path)
            keptText.insert(path)
        }
        staged.removeAll()
        kick()
    }

    public func undoLast() {
        guard canEdit, let steps = undoSteps else { return }
        undoExpiry?.cancel()
        undoSteps = nil
        let writableSteps = steps.filter { !isReadOnlyPath($0.key) }
        guard !writableSteps.isEmpty else { return }
        for (path, value) in writableSteps {
            write(path, value, timing: .now)
            if pending[path] == value { undoWrites[path] = value }
        }
        kick()
    }

    public func dismissUndo() {
        undoExpiry?.cancel()
        undoSteps = nil
    }

    /// Waits until the pause and any save in flight are over. For tests.
    func settle() async {
        while debounce != nil || saveTask != nil {
            if let wait = debounce { await wait.value }
            if let task = saveTask { await task.value }
        }
    }

    /// Equal, counting `1` and `1.0` as the same number so an unchanged slider is never written.
    private static func same(_ left: JarvisSettingsValue?, _ right: JarvisSettingsValue?) -> Bool {
        if let a = left?.numberValue, let b = right?.numberValue, left?.stringValue == nil, right?.stringValue == nil {
            return a == b
        }
        return left == right
    }

    private func write(_ path: String, _ value: JarvisSettingsValue, timing: Timing) {
        guard !isReadOnlyPath(path) else {
            dropPending(path)
            return
        }
        undoWrites[path] = nil
        // A path that is being saved is compared with that save, not with the older server value.
        if inFlight[path] == nil, Self.same(stored(path), value) {
            dropPending(path)
            return
        }
        pending[path] = value
        if Self.isValid(path, value) { invalid.remove(path) } else { invalid.insert(path) }
        if timing == .staged {
            staged.insert(path)
            if Self.confirmEmptyPaths.contains(path), value == .string(""),
               stored(path)?.stringValue?.isEmpty == false {
                awaitingEmpty.insert(path)
            } else {
                awaitingEmpty.remove(path)
            }
        } else {
            staged.remove(path)
            awaitingEmpty.remove(path)
        }
        if status == .saved || status == .idle { status = .idle }
    }

    private func dropPending(_ path: String) {
        pending[path] = nil
        invalid.remove(path)
        staged.remove(path)
        awaitingEmpty.remove(path)
        undoWrites[path] = nil
        // Nothing is waiting any more, so nothing is unsaved.
        if pending.isEmpty, status == .unsaved { status = .idle }
    }

    /// Drops every edit the server already shows, except one that is being saved right now, and strips any path
    /// that became read-only.
    private func prune() {
        for (path, value) in pending where inFlight[path] == nil && (isReadOnlyPath(path) || Self.same(stored(path), value)) {
            pending[path] = nil
            undoWrites[path] = nil
        }
        if let steps = undoSteps {
            let filtered = steps.filter { !isReadOnlyPath($0.key) }
            if filtered.isEmpty {
                undoExpiry?.cancel()
                undoSteps = nil
            } else if filtered.count != steps.count {
                undoSteps = filtered
            }
        }
        let keys = Set(pending.keys)
        invalid.formIntersection(keys)
        staged.formIntersection(keys)
        awaitingEmpty.formIntersection(keys)
    }

    private func reconcileReasoning(role: String, modelPath: String, reasoningPath: String) {
        guard let model = value(modelPath)?.stringValue,
              let current = value(reasoningPath)?.stringValue else { return }
        let available = reasoningOptions(role: role, model: model)
        guard let first = available.first, !available.contains(current) else { return }
        write(reasoningPath, .string(first), timing: .now)
    }

    /// Restarts the short wait before the next save. Only the wait is cancelled, never a save in flight.
    private func schedule() {
        debounce?.cancel()
        guard hasValidPending else {
            debounce = nil
            return
        }
        debounce = Task { [sleeper] in
            try? await sleeper(.milliseconds(800))
            guard !Task.isCancelled else { return }
            debounce = nil
            kick()
        }
    }

    // MARK: Saving

    private func kick() {
        debounce?.cancel()
        debounce = nil
        guard !saving, !readOnly, saver != nil, hasValidPending else { return }
        saving = true
        saveTask = Task { await drain() }
    }

    private func drain() async {
        defer {
            saving = false
            saveTask = nil
            inFlight = [:]
        }
        guard let saver else { return }
        while let base = response {
            prune()
            let snapshot = pending.filter {
                !isReadOnlyPath($0.key) && !invalid.contains($0.key) && !staged.contains($0.key) && !awaitingEmpty.contains($0.key)
            }
            guard !snapshot.isEmpty else { break }
            var state = JarvisSettingsEditState(base.settings)
            for (path, value) in snapshot { state.set(value, path: path.split(separator: ".").map(String.init)) }
            guard let patch = state.changes else {
                for key in snapshot.keys where pending[key] == snapshot[key] { dropPending(key) }
                break
            }
            status = .saving
            let isUndo = snapshot.contains { undoWrites[$0.key] == $0.value }
            inFlight = snapshot
            var previous: [String: JarvisSettingsValue] = [:]
            for key in snapshot.keys {
                if let old = stored(key, in: base) { previous[key] = old }
            }
            do {
                let saved = try await saver(patch)
                inFlight = [:]
                response = saved
                completedSaves += 1
                for (key, value) in snapshot where pending[key] == value { dropPending(key) }
                prune()
                for (key, value) in snapshot where undoWrites[key] == value { undoWrites[key] = nil }
                savedAt = Date()
                status = .saved
                recordUndo(previous, isUndo: isUndo)
                await didSave?()
            } catch {
                inFlight = [:]
                fail(error, snapshot: snapshot)
                return
            }
            if !hasValidPending { break }
        }
    }

    private func recordUndo(_ previous: [String: JarvisSettingsValue], isUndo: Bool) {
        undoExpiry?.cancel()
        let writablePrevious = previous.filter { !isReadOnlyPath($0.key) }
        if isUndo || writablePrevious.isEmpty {
            undoSteps = nil
            return
        }
        undoSteps = writablePrevious
        undoExpiry = Task { [sleeper] in
            try? await sleeper(.seconds(6))
            guard !Task.isCancelled else { return }
            undoSteps = nil
        }
    }

    /// After a failure every edit that is still waiting is either sent again (Retry) or, when the server turned the
    /// change down, put back; nothing stays on screen as saved when it is not.
    private func fail(_ error: Error, snapshot: [String: JarvisSettingsValue]) {
        for (key, value) in snapshot where undoWrites[key] == value { undoWrites[key] = nil }
        if error is CancellationError {
            status = .unsaved
            return
        }
        if let mapped = error as? JarvisSettingsClientError {
            switch mapped {
            case .offline, .timedOut, .unavailable:
                status = .unsaved
                return
            case .notOwner, .signInRequired, .httpStatus(403):
                // Read-only: nothing more is written, so every edit that was waiting is put back.
                readOnly = true
                pending = [:]
                invalid = []
                staged = []
                awaitingEmpty = []
                undoSteps = nil
                undoWrites = [:]
                status = .failed(.readOnly)
                return
            default:
                break
            }
        }
        restore(snapshot)
        // A second edit that arrived during the failed save is still waiting: show it as not saved, with Retry.
        status = hasValidPending ? .unsaved : .failed(.restored)
    }

    private func restore(_ snapshot: [String: JarvisSettingsValue]) {
        for (key, value) in snapshot where pending[key] == value { dropPending(key) }
        prune()
    }
    // MARK: Validation

    public nonisolated static func patch(_ path: String, _ value: JarvisSettingsValue) -> JarvisSettingsPatch? {
        let parts = path.split(separator: ".").map(String.init)
        switch parts.count {
        case 2:
            return JarvisSettingsPatch(area: parts[0], key: parts[1], value: value)
        case 3 where parts[0] == "roles":
            return JarvisSettingsPatch(role: parts[1], values: [parts[2]: value])
        case 3:
            return JarvisSettingsPatch(areas: [parts[0]: [parts[1]: .object([parts[2]: value])]])
        default:
            return nil
        }
    }

    public nonisolated static func isValid(_ path: String, _ value: JarvisSettingsValue) -> Bool {
        guard let patch = patch(path, value) else { return false }
        return (try? JarvisSettingsLogic.validateSettingsPatch(patch)) != nil
    }
}
