import JarvisCore
import SwiftUI

/// Saves a Settings change at once, as the approved design says: no Save button, one write at a time, and a visible
/// outcome for every change. It owns the server-confirmed response and the edits that are not saved yet, so a page
/// can be left, or the app backgrounded, without losing anything.
///
/// - Nothing is written when a page opens, and nothing is written for a value equal to the saved one.
/// - A rejected change puts the old value back and says so; a change that failed only because Jarvis was
///   unreachable stays on screen, marked as not saved yet, until it is saved or retried.
@MainActor @Observable
final class JarvisSettingsSaveModel {
    enum Status: Equatable {
        case idle
        case saving
        case saved
        case unsaved
        case failed(String)
    }

    @ObservationIgnored let client: JarvisSettingsClient?
    private(set) var response: JarvisSettingsResponse?
    private(set) var pending: [String: JarvisSettingsValue] = [:]
    private(set) var invalid: Set<String> = []
    private(set) var status: Status = .idle
    private(set) var savedAt: Date?
    private(set) var readOnly = false
    private(set) var undoSteps: [String: JarvisSettingsValue]?

    @ObservationIgnored private var deferred: JarvisSettingsResponse?
    @ObservationIgnored private var saving = false
    @ObservationIgnored private var debounce: Task<Void, Never>?
    @ObservationIgnored private var undoExpiry: Task<Void, Never>?
    @ObservationIgnored private var undoInFlight = false

    init(client: JarvisSettingsClient?) {
        self.client = client
    }

    var canEdit: Bool { client != nil && response != nil && !readOnly }
    var hasPending: Bool { !pending.isEmpty }
    private var hasValidPending: Bool { pending.keys.contains { !invalid.contains($0) } }

    // MARK: Reading

    func stored(_ path: String, in source: JarvisSettingsResponse? = nil) -> JarvisSettingsValue? {
        let parts = path.split(separator: ".").map(String.init)
        guard let source = source ?? response, let first = parts.first else { return nil }
        var value: JarvisSettingsValue? = source.settings[first]
        for part in parts.dropFirst() { value = value?[part] }
        return value
    }

    func value(_ path: String) -> JarvisSettingsValue? { pending[path] ?? stored(path) }
    func string(_ path: String) -> String? { value(path)?.stringValue }
    func bool(_ path: String) -> Bool? { value(path)?.booleanValue }
    func number(_ path: String) -> Double? { value(path)?.numberValue }
    func isUnsaved(_ path: String) -> Bool { pending[path] != nil }
    func isInvalid(_ path: String) -> Bool { invalid.contains(path) }

    func options(_ name: String) -> [String] { response?.options[name]?.arrayValues ?? [] }

    func reasoningOptions(role: String, model: String) -> [String] {
        response?.options["roles"]?[role]?["reasoningEffortsByModel"]?[model]?.arrayValues ?? []
    }

    // MARK: Receiving

    /// Takes a fresh read. Edits that are not saved yet stay; edits the server already shows are dropped.
    func receive(_ fresh: JarvisSettingsResponse) {
        guard !saving else {
            deferred = fresh
            return
        }
        response = fresh
        pending = pending.filter { !Self.same(stored($0.key, in: fresh), $0.value) }
        invalid = invalid.filter { pending[$0] != nil }
        if pending.isEmpty, status == .unsaved { status = .idle }
    }

    func replaceCredential(_ credential: JarvisCredential) {
        guard let current = response,
              let index = current.credentials.firstIndex(where: { $0.name == credential.name }) else { return }
        var credentials = current.credentials
        credentials[index] = credential
        response = JarvisSettingsResponse(settings: current.settings, options: current.options, credentials: credentials)
    }

    func clearReadOnly() { readOnly = false }

    func noteDenied(_ error: Error) {
        if let mapped = error as? JarvisSettingsClientError,
           mapped == .notOwner || mapped == .signInRequired || mapped == .httpStatus(403) {
            readOnly = true
        }
    }

    // MARK: Editing

    /// `path` is `area.key`, `area.key.field` or `roles.role.field`. A text or slider change waits for a pause
    /// (`delay`) so one burst of typing is one save.
    func set(_ path: String, _ value: JarvisSettingsValue, delay: Bool = false) {
        guard canEdit else { return }
        write(path, value)
        if path == "jarvis.model" {
            reconcileReasoning(role: "chat", modelPath: path, reasoningPath: "jarvis.reasoning")
        } else if path.hasPrefix("roles."), path.hasSuffix(".model") {
            let parts = path.split(separator: ".").map(String.init)
            if parts.count == 3 {
                reconcileReasoning(role: parts[1], modelPath: path, reasoningPath: "roles.\(parts[1]).reasoningEffort")
            }
        }
        schedule(delay: delay)
    }

    func retry() {
        guard hasValidPending else { return }
        schedule(delay: false)
    }

    /// Saves what is waiting now: used when a page is left or the app goes to the background.
    func flush() {
        debounce?.cancel()
        guard hasValidPending else { return }
        debounce = Task { await drain() }
    }

    func undoLast() {
        guard canEdit, let steps = undoSteps else { return }
        undoExpiry?.cancel()
        undoSteps = nil
        undoInFlight = true
        for (path, value) in steps { write(path, value) }
        schedule(delay: false)
    }

    func dismissUndo() {
        undoExpiry?.cancel()
        undoSteps = nil
    }

    /// Equal, counting `1` and `1.0` as the same number so an unchanged slider is never written.
    private static func same(_ left: JarvisSettingsValue?, _ right: JarvisSettingsValue?) -> Bool {
        if let a = left?.numberValue, let b = right?.numberValue, left?.stringValue == nil { return a == b }
        return left == right
    }

    private func write(_ path: String, _ value: JarvisSettingsValue) {
        if Self.same(stored(path), value) {
            pending[path] = nil
            invalid.remove(path)
            return
        }
        pending[path] = value
        if Self.isValid(path, value) { invalid.remove(path) } else { invalid.insert(path) }
        if status == .saved || status == .idle { status = .idle }
    }

    private func reconcileReasoning(role: String, modelPath: String, reasoningPath: String) {
        guard let model = value(modelPath)?.stringValue,
              let current = value(reasoningPath)?.stringValue else { return }
        let available = reasoningOptions(role: role, model: model)
        guard let first = available.first, !available.contains(current) else { return }
        write(reasoningPath, .string(first))
    }

    private func schedule(delay: Bool) {
        debounce?.cancel()
        guard hasValidPending else { return }
        debounce = Task {
            if delay {
                try? await Task.sleep(for: .milliseconds(800))
                guard !Task.isCancelled else { return }
            }
            await drain()
        }
    }

    // MARK: Saving

    private func drain() async {
        guard !saving, let client else { return }
        saving = true
        defer {
            saving = false
            if let late = deferred {
                deferred = nil
                receive(late)
            }
        }
        while let base = response {
            for (key, value) in pending where Self.same(stored(key, in: base), value) { pending[key] = nil }
            let snapshot = pending.filter { !invalid.contains($0.key) }
            guard !snapshot.isEmpty else { break }
            var state = JarvisSettingsEditState(base.settings)
            for (path, value) in snapshot { state.set(value, path: path.split(separator: ".").map(String.init)) }
            guard let patch = state.changes else {
                for key in snapshot.keys { pending[key] = nil }
                break
            }
            status = .saving
            var previous: [String: JarvisSettingsValue] = [:]
            for key in snapshot.keys {
                if let old = stored(key, in: base) { previous[key] = old }
            }
            do {
                let saved = try await client.saveSettings(patch)
                response = saved
                for (key, value) in snapshot where pending[key] == value { pending[key] = nil }
                pending = pending.filter { !Self.same(stored($0.key), $0.value) }
                invalid = invalid.filter { pending[$0] != nil }
                savedAt = Date()
                status = .saved
                recordUndo(previous)
                await JarvisAppCache.invalidate(.settings)
            } catch {
                fail(error, snapshot: snapshot)
                return
            }
            if !hasValidPending { break }
        }
    }

    private func recordUndo(_ previous: [String: JarvisSettingsValue]) {
        undoExpiry?.cancel()
        if undoInFlight || previous.isEmpty {
            undoInFlight = false
            undoSteps = nil
            return
        }
        undoSteps = previous
        undoExpiry = Task {
            try? await Task.sleep(for: .seconds(6))
            guard !Task.isCancelled else { return }
            undoSteps = nil
        }
    }

    private func fail(_ error: Error, snapshot: [String: JarvisSettingsValue]) {
        undoInFlight = false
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
                readOnly = true
                restore(snapshot)
                status = .failed(JarvisSettingsCopy.readOnly)
                return
            default:
                break
            }
        }
        restore(snapshot)
        status = .failed(JarvisSettingsCopy.saveFailedRestored)
    }

    private func restore(_ snapshot: [String: JarvisSettingsValue]) {
        for (key, value) in snapshot where pending[key] == value {
            pending[key] = nil
            invalid.remove(key)
        }
    }

    // MARK: Validation

    static func patch(_ path: String, _ value: JarvisSettingsValue) -> JarvisSettingsPatch? {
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

    static func isValid(_ path: String, _ value: JarvisSettingsValue) -> Bool {
        guard let patch = patch(path, value) else { return false }
        return (try? JarvisSettingsLogic.validateSettingsPatch(patch)) != nil
    }
}
