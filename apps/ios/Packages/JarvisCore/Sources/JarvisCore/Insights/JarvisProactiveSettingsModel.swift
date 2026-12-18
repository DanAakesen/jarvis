import Foundation
import Observation

/// Persistent single source of truth for Proactive settings on iPhone.
///
/// Lives above tab switches and screen navigation so asynchronous saves and late edits survive moving between
/// Proactive > Settings, Log, Checks, or leaving and immediately reopening the screen:
/// - Viewing or loading never triggers an automatic write.
/// - One save runs at a time; edits made while a save is in flight are rebased against the sent snapshot on
///   success and drained once with the server's new revision (including when leaving via `flush()`).
/// - Stale reloads that started before a save completed, or arrive while a save is in flight, are discarded.
/// - Rejected saves fail visibly once without an automatic retry loop; only an explicit `retry()` or a new
///   user edit sends again.
/// - Sign-in (401) and forbidden/not-owner (403) errors place the model into read-only mode and surface the
///   access failure without swallowing it.
@MainActor @Observable
public final class JarvisProactiveSettingsModel {
    public enum LoadState: Equatable, Sendable {
        case idle
        case loading
        case loaded
        case failed(JarvisInsightsFailure)
    }

    public enum AccessFailure: Equatable, Sendable {
        case signInRequired
        case forbidden
    }

    public enum BudgetCommitOutcome: Equatable, Sendable {
        case submitted(Int)
        case unchanged
        case invalid
        case staleRevision
        case readOnly
        case unavailable
    }

    public struct ReadTicket: Sendable {
        fileprivate let sessionGeneration: Int
        fileprivate let completedSaves: Int
        fileprivate let savingAtStart: Bool
        fileprivate let guardedWrites: Int
        fileprivate let guardedSavingAtStart: Bool
    }

    /// Settings the owner changed here that were changed to something else elsewhere. The draft is kept and nothing
    /// is saved until the owner picks `keepMine()` or `useLatest()`.
    public struct SettingsConflict: Equatable, Sendable {
        public let latest: JarvisProactiveConfig
        public let fields: [JarvisProactiveSettingsField]
    }

    public typealias SettingsLoader = @Sendable () async throws -> JarvisProactiveConfig
    public typealias SettingsSaver = @Sendable (JarvisProactiveSettingsPatch) async throws -> JarvisProactiveConfig
    public typealias StatusLoader = @Sendable () async throws -> JarvisProactiveStatus
    public typealias BackgroundLoader = @Sendable () async throws -> PiBrainStatus
    public typealias WakeSetter = @Sendable (Bool) async throws -> PiBrainStatus
    public typealias CheckRunner = @Sendable () async throws -> Void
    public typealias PrioritySaver = @Sendable (String, Int?) async throws -> JarvisPriorityWrite
    public typealias XCapSaver = @Sendable (Int, Int) async throws -> JarvisXAllowanceWrite
    public typealias Sleeper = @Sendable (Duration) async throws -> Void

    public private(set) var loadState: LoadState = .idle
    /// In-place saves for the two revision-guarded settings. Reading adopts a value and never writes.
    public let xCapField = JarvisGuardedAutosave<Int, Int>()
    public let priorityField = JarvisGuardedAutosave<String, Int>()
    public private(set) var editor: JarvisProactiveSettingsEditor?
    public private(set) var conflict: SettingsConflict?
    public private(set) var status: JarvisProactiveStatus?
    public private(set) var background: PiBrainStatus?
    public private(set) var readOnly = false
    public private(set) var accessFailure: AccessFailure?
    public private(set) var savedAt: Date?
    public private(set) var wakeSaving = false
    public private(set) var wakeFailed = false
    public private(set) var checking = false
    public private(set) var checkFailed = false
    public private(set) var stagedBudgetText: String?
    public private(set) var stagedBudgetRevision: String?

    public var draft: JarvisProactiveSettingsDraft? { editor?.draft }
    public var canEdit: Bool { settingsSaver != nil && editor != nil && !readOnly }
    public var isSaving: Bool { savingInFlight }

    public var monthlyBudgetMaxDkk: Int {
        editor?.saved.monthlyBudgetMaxDkk ?? JarvisProactiveLimits.defaultMonthlyBudgetMaxDkk
    }

    public var displayedBudgetText: String {
        stagedBudgetText ?? editor?.draft.budgetText ?? ""
    }

    public var isBudgetStale: Bool {
        guard let stagedBudgetRevision, let currentRevision = editor?.saved.revision else { return false }
        return stagedBudgetRevision != currentRevision
    }

    public var isBudgetDirty: Bool {
        guard let stagedBudgetText, let saved = editor?.saved else { return false }
        return stagedBudgetText.trimmingCharacters(in: .whitespaces) != String(saved.monthlyBudgetDkk)
    }

    public var stagedBudgetValue: Int? {
        guard let stagedBudgetText else { return editor?.saved.monthlyBudgetDkk }
        return JarvisProactiveSettingsDraft.parseWholeBudget(stagedBudgetText, max: monthlyBudgetMaxDkk)
    }

    public var canCommitStagedBudget: Bool {
        guard canEdit, !savingInFlight, !isBudgetStale,
              let saved = editor?.saved,
              stagedBudgetText != nil,
              let parsed = stagedBudgetValue else { return false }
        return parsed != saved.monthlyBudgetDkk
    }

    @ObservationIgnored private var settingsLoader: SettingsLoader?
    @ObservationIgnored private var settingsSaver: SettingsSaver?
    @ObservationIgnored private var statusLoader: StatusLoader?
    @ObservationIgnored private var backgroundLoader: BackgroundLoader?
    @ObservationIgnored private var wakeSetter: WakeSetter?
    @ObservationIgnored private var checkRunner: CheckRunner?
    @ObservationIgnored private var prioritySaver: PrioritySaver?
    @ObservationIgnored private var xCapSaver: XCapSaver?
    @ObservationIgnored private let debounceDuration: Duration
    @ObservationIgnored private let sleeper: Sleeper
    @ObservationIgnored private var onSettingsApplied: (@MainActor (JarvisProactiveConfig) -> Void)?
    @ObservationIgnored private var onSettingsChanged: (@MainActor () async -> Void)?
    @ObservationIgnored private var onFailure: (@MainActor (Error) -> Void)?

    private var savingInFlight = false
    @ObservationIgnored private var sessionGeneration = 0
    @ObservationIgnored private var saveRunID = 0
    @ObservationIgnored private var completedSaves = 0
    @ObservationIgnored private var loadGeneration = 0
    @ObservationIgnored private var textFocused = false
    @ObservationIgnored private var flushRequested = false
    @ObservationIgnored private var debounceTask: Task<Void, Never>?
    @ObservationIgnored private var saveTask: Task<Void, Never>?
    @ObservationIgnored private var wakeTask: Task<Void, Never>?
    @ObservationIgnored private var checkTask: Task<Void, Never>?

    public init(
        debounceDuration: Duration = .milliseconds(800),
        loadSettings: SettingsLoader? = nil,
        saveSettings: SettingsSaver? = nil,
        loadStatus: StatusLoader? = nil,
        loadBackground: BackgroundLoader? = nil,
        setWake: WakeSetter? = nil,
        checkNow: CheckRunner? = nil,
        sleep: @escaping Sleeper = { try await Task.sleep(for: $0) },
        onSettingsApplied: (@MainActor (JarvisProactiveConfig) -> Void)? = nil,
        onSettingsChanged: (@MainActor () async -> Void)? = nil,
        onFailure: (@MainActor (Error) -> Void)? = nil
    ) {
        self.debounceDuration = debounceDuration
        self.settingsLoader = loadSettings
        self.settingsSaver = saveSettings
        self.statusLoader = loadStatus
        self.backgroundLoader = loadBackground
        self.wakeSetter = setWake
        self.checkRunner = checkNow
        self.sleeper = sleep
        self.onSettingsApplied = onSettingsApplied
        self.onSettingsChanged = onSettingsChanged
        self.onFailure = onFailure
        xCapField.bind { [weak self] cap, expected in
            guard let self else { throw CancellationError() }
            return try await self.writeXCap(cap, expected)
        }
        priorityField.bind { [weak self] text, version in
            guard let self else { throw CancellationError() }
            return try await self.writePriority(text, version)
        }
    }

    public convenience init(
        client: JarvisProactiveClient?,
        debounceDuration: Duration = .milliseconds(800),
        onSettingsApplied: (@MainActor (JarvisProactiveConfig) -> Void)? = nil,
        onSettingsChanged: (@MainActor () async -> Void)? = nil,
        onFailure: (@MainActor (Error) -> Void)? = nil
    ) {
        self.init(
            debounceDuration: debounceDuration,
            onSettingsApplied: onSettingsApplied,
            onSettingsChanged: onSettingsChanged,
            onFailure: onFailure
        )
        bind(client: client)
    }

    public func bind(client: JarvisProactiveClient?) {
        if let client {
            settingsLoader = { @Sendable in try await client.settings() }
            settingsSaver = { @Sendable patch in try await client.updateSettings(patch) }
            statusLoader = { @Sendable in try await client.status() }
            backgroundLoader = { @Sendable in try await client.backgroundStatus() }
            wakeSetter = { @Sendable enabled in try await client.setBackgroundEnabled(enabled) }
            checkRunner = { @Sendable in try await client.checkNow() }
            prioritySaver = { @Sendable text, version in try await client.updateEventPriority(text: text, expectedVersion: version) }
            xCapSaver = { @Sendable cap, expected in try await client.updateXDailyPostCap(cap, expected: expected) }
        } else {
            prioritySaver = nil
            xCapSaver = nil
            settingsLoader = nil
            settingsSaver = nil
            statusLoader = nil
            backgroundLoader = nil
            wakeSetter = nil
            checkRunner = nil
        }
    }

    public func setCallbacks(
        onSettingsApplied: (@MainActor (JarvisProactiveConfig) -> Void)? = nil,
        onSettingsChanged: (@MainActor () async -> Void)? = nil,
        onFailure: (@MainActor (Error) -> Void)? = nil
    ) {
        self.onSettingsApplied = onSettingsApplied
        self.onSettingsChanged = onSettingsChanged
        self.onFailure = onFailure
    }

    /// Resets session-scoped state after sign-out or session change.
    public func resetSession() {
        sessionGeneration += 1
        saveRunID += 1
        debounceTask?.cancel()
        debounceTask = nil
        saveTask?.cancel()
        saveTask = nil
        wakeTask?.cancel()
        wakeTask = nil
        checkTask?.cancel()
        checkTask = nil
        savingInFlight = false
        completedSaves = 0
        loadGeneration += 1
        textFocused = false
        flushRequested = false
        loadState = .idle
        editor = nil
        conflict = nil
        status = nil
        background = nil
        readOnly = false
        accessFailure = nil
        savedAt = nil
        wakeSaving = false
        wakeFailed = false
        checking = false
        checkFailed = false
        stagedBudgetText = nil
        stagedBudgetRevision = nil
        xCapField.reset()
        priorityField.reset()
    }

    // MARK: Guarded single-field saves (priority text, X allowance)

    public var displayedPriorityText: String { priorityField.displayed ?? "" }
    public var displayedXCap: Int? { xCapField.displayed }

    /// Typing only stages the text; `commitPriority()` sends it when the field is left.
    public func editPriority(_ raw: String) {
        guard canEdit else { return }
        priorityField.edit(raw, timing: .staged)
    }

    public static func isValidPriority(_ raw: String) -> Bool {
        let text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        return JarvisProactivePriority.textLength.contains(text.count)
            && !text.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) && $0 != "\n" })
    }

    /// Sends the staged text unless it is too short or long; an invalid draft stays on screen and is never sent.
    @discardableResult
    public func commitPriority() -> Bool {
        guard canEdit, let raw = priorityField.draft else { return true }
        guard Self.isValidPriority(raw) else { return false }
        let text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if text != raw { priorityField.edit(text, timing: .staged) }
        priorityField.commit()
        return true
    }

    /// A stepper: rapid taps become one write after a short pause. A value outside 0...1000 is refused.
    @discardableResult
    public func editXCap(_ cap: Int, timing: JarvisAutosaveTiming = .afterPause) -> Bool {
        guard canEdit, JarvisXAllowance.range.contains(cap) else { return false }
        xCapField.edit(cap, timing: timing)
        return true
    }

    private func writeXCap(_ cap: Int, _ expected: Int) async throws -> JarvisGuardedWrite<Int, Int> {
        guard let xCapSaver else { throw JarvisClientError.invalidBaseURL }
        let session = sessionGeneration
        do {
            let result = try await xCapSaver(cap, expected)
            guard session == sessionGeneration else { throw CancellationError() }
            switch result {
            case .saved(let saved, let posts):
                editor?.adoptGuarded(xCap: saved, xPosts: posts)
                return .saved(.init(value: saved, revision: saved))
            case .conflict(let current):
                if let current { editor?.adoptGuarded(xCap: current, xPosts: editor?.saved.xDailyPosts) }
                let latest = await refreshAfterConflict(session)
                guard session == sessionGeneration else { throw CancellationError() }
                guard let value = current ?? latest?.xDailyPostCap else { return .conflict(nil) }
                return .conflict(.init(value: value, revision: value))
            }
        } catch {
            if session == sessionGeneration, !(error is CancellationError) { noteError(error) }
            throw error
        }
    }

    private func writePriority(_ text: String, _ version: Int) async throws -> JarvisGuardedWrite<String, Int> {
        guard let prioritySaver else { throw JarvisClientError.invalidBaseURL }
        let session = sessionGeneration
        do {
            let result = try await prioritySaver(text, version)
            guard session == sessionGeneration else { throw CancellationError() }
            switch result {
            case .saved(let priority):
                editor?.adoptGuarded(priority: priority)
                return .saved(.init(value: priority.text, revision: priority.version))
            case .conflict:
                let latest = await refreshAfterConflict(session)
                guard session == sessionGeneration else { throw CancellationError() }
                guard let priority = latest?.eventPriority else { return .conflict(nil) }
                return .conflict(.init(value: priority.text, revision: priority.version))
            }
        } catch {
            if session == sessionGeneration, !(error is CancellationError) { noteError(error) }
            throw error
        }
    }

    /// After a 409: read the newer settings so the owner can compare. The owner's draft is never written over it.
    private func refreshAfterConflict(_ session: Int) async -> JarvisProactiveConfig? {
        guard let settingsLoader, let latest = try? await settingsLoader(), session == sessionGeneration else { return nil }
        onSettingsApplied?(latest)
        editor?.rebase(onto: latest)
        return latest
    }

    /// Hands the server's guarded values to the in-place saves. Never writes.
    private func syncGuarded() {
        if let cap = editor?.saved.xDailyPostCap { xCapField.adopt(.init(value: cap, revision: cap)) }
        if let priority = editor?.saved.eventPriority {
            priorityField.adopt(.init(value: priority.text, revision: priority.version))
        }
    }

    // MARK: Stale-read guard

    public func beginRead() -> ReadTicket {
        ReadTicket(
            sessionGeneration: sessionGeneration,
            completedSaves: completedSaves,
            savingAtStart: savingInFlight,
            guardedWrites: xCapField.writeCount + priorityField.writeCount,
            guardedSavingAtStart: xCapField.isSaving || priorityField.isSaving
        )
    }

    /// Adopts fresh settings from a read only when no save was running or completed since `ticket`.
    @discardableResult
    public func receiveSettings(_ settings: JarvisProactiveConfig, since ticket: ReadTicket, clearAccessLock: Bool = false) -> Bool {
        guard ticket.sessionGeneration == sessionGeneration,
              !ticket.savingAtStart,
              !savingInFlight,
              ticket.completedSaves == completedSaves,
              !ticket.guardedSavingAtStart,
              !(xCapField.isSaving || priorityField.isSaving),
              ticket.guardedWrites == xCapField.writeCount + priorityField.writeCount else {
            return false
        }
        onSettingsApplied?(settings)
        if clearAccessLock || accessFailure != .forbidden {
            readOnly = false
            accessFailure = nil
        }
        if var current = editor, current.isDirty {
            let clashes = current.conflicts(with: settings)
            if clashes.isEmpty {
                current.rebase(onto: settings)
                editor = current
                conflict = nil
            } else {
                // The same setting changed here and elsewhere: keep the draft, stop the pending save and ask.
                debounceTask?.cancel()
                debounceTask = nil
                conflict = SettingsConflict(latest: settings, fields: clashes)
                editor?.adoptGuarded(
                    priority: settings.eventPriority, xCap: settings.xDailyPostCap, xPosts: settings.xDailyPosts
                )
            }
        } else {
            conflict = nil
            editor = JarvisProactiveSettingsEditor(settings: settings)
        }
        syncGuarded()
        loadState = .loaded
        return true
    }

    // MARK: Loading

    /// Loads Proactive settings, status and wake state. Never triggers a write.
    public func load(force: Bool = false) async {
        guard let settingsLoader else {
            if editor == nil { loadState = .failed(.notConfigured) }
            return
        }
        // When returning to the tab while a save is already running or dirty edits are queued, keep the
        // live local truth untouched and only refresh passive status when not forced.
        if !force, editor != nil, savingInFlight || editor?.isDirty == true {
            await refreshPassiveStatus()
            return
        }
        loadGeneration += 1
        let generation = loadGeneration
        if editor == nil { loadState = .loading }

        let ticket = beginRead()
        let localStatusLoader = statusLoader
        let localBackgroundLoader = backgroundLoader

        async let statusResult = Self.fetchResult(localStatusLoader)
        async let backgroundResult = Self.fetchResult(localBackgroundLoader)

        do {
            let settings = try await settingsLoader()
            guard !Task.isCancelled, generation == loadGeneration else { return }
            _ = receiveSettings(settings, since: ticket, clearAccessLock: force || editor == nil)
        } catch {
            guard !Task.isCancelled, generation == loadGeneration else { return }
            noteError(error)
            if editor == nil {
                loadState = .failed(JarvisInsightsFailure(error))
            }
        }

        if let result = await statusResult {
            guard !Task.isCancelled, generation == loadGeneration else { return }
            switch result {
            case .success(let value): status = value
            case .failure(let error):
                if Self.accessFailure(for: error) != nil { noteError(error) }
            }
        }
        if let result = await backgroundResult {
            guard !Task.isCancelled, generation == loadGeneration else { return }
            switch result {
            case .success(let value): background = value
            case .failure(let error):
                if Self.accessFailure(for: error) != nil { noteError(error) }
            }
        }
    }

    private func refreshPassiveStatus() async {
        let session = sessionGeneration
        let localStatusLoader = statusLoader
        let localBackgroundLoader = backgroundLoader
        if let localStatusLoader {
            do {
                let latestStatus = try await localStatusLoader()
                guard !Task.isCancelled, session == sessionGeneration else { return }
                status = latestStatus
            } catch {
                guard !Task.isCancelled, session == sessionGeneration else { return }
                if Self.accessFailure(for: error) != nil { noteError(error) }
            }
        }
        if let localBackgroundLoader {
            do {
                let latestBackground = try await localBackgroundLoader()
                guard !Task.isCancelled, session == sessionGeneration else { return }
                background = latestBackground
            } catch {
                guard !Task.isCancelled, session == sessionGeneration else { return }
                if Self.accessFailure(for: error) != nil { noteError(error) }
            }
        }
    }

    // MARK: Editing & serial save queue

    public func isUnsaved<V: Equatable>(_ keyPath: KeyPath<JarvisProactiveSettingsDraft, V>) -> Bool {
        guard let editor else { return false }
        return editor.draft[keyPath: keyPath] != JarvisProactiveSettingsDraft(editor.saved)[keyPath: keyPath]
    }

    /// Stages budget input locally without scheduling any debounced or blur-triggered write.
    public func stageBudgetText(_ raw: String) {
        guard canEdit, let current = editor else { return }
        if stagedBudgetRevision == nil {
            stagedBudgetRevision = current.saved.revision
        }
        stagedBudgetText = raw
    }

    /// Discards any staged budget text and returns to the last server-confirmed value.
    public func discardStagedBudget() {
        stagedBudgetText = nil
        stagedBudgetRevision = nil
    }

    /// Explicitly commits staged budget input only when it is a valid whole integer matching the current revision.
    @discardableResult
    public func commitStagedBudget() -> BudgetCommitOutcome {
        guard settingsSaver != nil, let current = editor else { return .unavailable }
        guard !readOnly else { return .readOnly }
        guard let raw = stagedBudgetText else { return .unchanged }
        if let baseRevision = stagedBudgetRevision, baseRevision != current.saved.revision {
            return .staleRevision
        }
        if savingInFlight {
            return .staleRevision
        }
        guard let parsed = JarvisProactiveSettingsDraft.parseWholeBudget(
            raw,
            max: current.saved.monthlyBudgetMaxDkk
        ) else {
            return .invalid
        }
        stagedBudgetText = nil
        stagedBudgetRevision = nil
        guard parsed != current.saved.monthlyBudgetDkk else { return .unchanged }
        edit({ $0.budgetText = String(parsed) }, immediate: true)
        return .submitted(parsed)
    }

    /// Applies an explicit user edit and schedules (or queues) its save.
    public func edit(_ mutation: (inout JarvisProactiveSettingsDraft) -> Void, immediate: Bool = false) {
        guard canEdit, var current = editor else { return }
        let before = current.draft
        mutation(&current.draft)
        guard current.draft != before else { return }
        current.clearFailure()
        editor = current

        if savingInFlight {
            if immediate { flushRequested = true }
            return
        }
        if immediate {
            debounceTask?.cancel()
            debounceTask = nil
            startDrainIfNeeded()
        } else {
            scheduleCommit()
        }
    }

    public func setTextFocused(_ focused: Bool) {
        textFocused = focused
        if focused {
            flushRequested = false
            return
        }
        if savingInFlight {
            if let current = editor, !current.isFailed, (current.hasPendingPatch || current.state == .saving) {
                flushRequested = true
            }
        } else if editor?.canConfirm == true, editor?.isFailed == false {
            flush()
        }
    }

    /// Flushes any valid pending edits immediately without cancelling an in-flight save.
    /// Does nothing when there are no edits or when the last save was rejected (never auto-retries rejections).
    public func flush() {
        debounceTask?.cancel()
        debounceTask = nil
        textFocused = false
        guard !readOnly, settingsSaver != nil else { return }
        if savingInFlight {
            if let current = editor, !current.isFailed, (current.hasPendingPatch || current.state == .saving) {
                flushRequested = true
            }
            return
        }
        startDrainIfNeeded()
    }

    /// Explicit user retry after a failed save.
    public func retry() {
        debounceTask?.cancel()
        debounceTask = nil
        guard !readOnly, conflict == nil, settingsSaver != nil, var current = editor, current.canRetry else { return }
        current.clearFailure()
        editor = current
        if savingInFlight {
            flushRequested = true
        } else {
            startDrainIfNeeded()
        }
    }

    /// Resolves a clash by keeping the owner's values for the clashing settings, then saves. Settings changed
    /// elsewhere that the owner did not touch are adopted.
    public func keepMine() {
        guard let pending = conflict, var current = editor else { return }
        current.rebase(onto: pending.latest)
        editor = current
        conflict = nil
        syncGuarded()
        startDrainIfNeeded()
    }

    /// Resolves a clash by taking the newer values for the clashing settings. The owner's other edits are kept and
    /// saved; nothing is written for the clashing ones.
    public func useLatest() {
        guard let pending = conflict, var current = editor else { return }
        current.rebase(onto: pending.latest, yielding: pending.fields)
        editor = current
        conflict = nil
        syncGuarded()
        startDrainIfNeeded()
    }

    /// Waits for any debounced or in-flight save to settle (for deterministic tests).
    public func settle() async {
        while debounceTask != nil || saveTask != nil {
            if let task = debounceTask { await task.value }
            if let task = saveTask { await task.value }
        }
    }

    private func scheduleCommit() {
        debounceTask?.cancel()
        debounceTask = nil
        guard !readOnly, conflict == nil, !textFocused, let current = editor, current.canConfirm, !current.isFailed else { return }
        let duration = debounceDuration
        let sleep = sleeper
        let session = sessionGeneration
        debounceTask = Task { @MainActor [weak self] in
            do { try await sleep(duration) } catch { return }
            guard !Task.isCancelled, let self, session == self.sessionGeneration else { return }
            self.debounceTask = nil
            self.startDrainIfNeeded()
        }
    }

    private func startDrainIfNeeded() {
        guard !readOnly, conflict == nil, !savingInFlight, settingsSaver != nil else { return }
        guard let current = editor, current.canConfirm, !current.isFailed else { return }
        savingInFlight = true
        saveRunID += 1
        let runID = saveRunID
        let session = sessionGeneration
        saveTask = Task { @MainActor [weak self] in
            await self?.drain(session: session, runID: runID)
        }
    }

    private func drain(session: Int, runID: Int) async {
        var shouldScheduleDebounce = false
        defer {
            // Only the active run in the current session may clear saving state; an earlier
            // cancelled session must never clear or overwrite newer work.
            if session == sessionGeneration, runID == saveRunID {
                savingInFlight = false
                flushRequested = false
                saveTask = nil
                if shouldScheduleDebounce {
                    scheduleCommit()
                }
            }
        }

        while !Task.isCancelled, session == sessionGeneration, !readOnly {
            guard let settingsSaver else { break }
            var didSaveThisPass = false

            while !Task.isCancelled, session == sessionGeneration, !readOnly {
                let bypassFocus = flushRequested
                flushRequested = false
                guard var current = editor,
                      !current.isFailed,
                      (!textFocused || bypassFocus),
                      let patch = current.beginSave() else {
                    break
                }
                editor = current
                do {
                    let updated = try await settingsSaver(patch)
                    guard !Task.isCancelled, session == sessionGeneration else { return }
                    completedSaves += 1
                    didSaveThisPass = true
                    onSettingsApplied?(updated)
                    editor?.saveSucceeded(updated)
                    syncGuarded()
                    savedAt = Date()
                } catch {
                    guard !Task.isCancelled, session == sessionGeneration else { return }
                    noteError(error)
                    if JarvisInsightsFailure(error) == .conflict,
                       let settingsLoader {
                        do {
                            let latest = try await settingsLoader()
                            guard !Task.isCancelled, session == sessionGeneration else { return }
                            onSettingsApplied?(latest)
                            if let clashes = editor?.conflicts(with: latest), !clashes.isEmpty {
                                // The same setting changed elsewhere: stop here and let the owner pick; no silent rebase.
                                conflict = SettingsConflict(latest: latest, fields: clashes)
                                editor?.adoptGuarded(
                                    priority: latest.eventPriority, xCap: latest.xDailyPostCap, xPosts: latest.xDailyPosts
                                )
                                syncGuarded()
                                editor?.saveFailed(error)
                                break
                            }
                            editor?.rebase(onto: latest)
                            syncGuarded()
                            if editor?.draft.isValid == true, editor?.hasPendingPatch == false {
                                completedSaves += 1
                                didSaveThisPass = true
                                editor?.saveSucceeded(latest)
                                savedAt = Date()
                                continue
                            }
                        } catch {
                            guard !Task.isCancelled, session == sessionGeneration else { return }
                            if Self.accessFailure(for: error) != nil { noteError(error) }
                        }
                    }
                    editor?.saveFailed(error)
                    // Stop draining on any rejection or error; never auto-retry without explicit user action.
                    break
                }
            }

            if didSaveThisPass {
                if let statusLoader {
                    do {
                        let latestStatus = try await statusLoader()
                        guard !Task.isCancelled, session == sessionGeneration else { return }
                        status = latestStatus
                    } catch {
                        guard !Task.isCancelled, session == sessionGeneration else { return }
                        if Self.accessFailure(for: error) != nil { noteError(error) }
                    }
                }
                await onSettingsChanged?()
                guard !Task.isCancelled, session == sessionGeneration else { return }
            }

            // Re-check after post-save awaits so edits made during status reload or onSettingsChanged
            // are never dropped when cleanup runs, while still respecting failure, focus and read-only.
            guard !readOnly,
                  let current = editor,
                  current.canConfirm,
                  !current.isFailed else {
                break
            }
            if flushRequested {
                continue
            }
            if !textFocused {
                shouldScheduleDebounce = true
            }
            break
        }
    }

    // MARK: Wake switch & Check now

    public func setWake(_ enabled: Bool) {
        guard let wakeSetter, !readOnly, !wakeSaving else { return }
        wakeSaving = true
        wakeFailed = false
        let session = sessionGeneration
        let localStatusLoader = statusLoader
        let localBackgroundLoader = backgroundLoader
        wakeTask = Task { @MainActor [weak self] in
            guard let self else { return }
            defer {
                if session == self.sessionGeneration {
                    self.wakeSaving = false
                    self.wakeTask = nil
                }
            }
            do {
                let updatedBackground = try await wakeSetter(enabled)
                guard !Task.isCancelled, session == self.sessionGeneration else { return }
                self.background = updatedBackground
                if let localStatusLoader {
                    do {
                        let latestStatus = try await localStatusLoader()
                        guard !Task.isCancelled, session == self.sessionGeneration else { return }
                        self.status = latestStatus
                    } catch {
                        guard !Task.isCancelled, session == self.sessionGeneration else { return }
                        if Self.accessFailure(for: error) != nil { self.noteError(error) }
                    }
                }
                await self.onSettingsChanged?()
            } catch {
                guard !Task.isCancelled, session == self.sessionGeneration else { return }
                self.noteError(error)
                // A response can fail after the server saved, so read back before showing a failure.
                if self.accessFailure == nil, let localBackgroundLoader {
                    do {
                        let latest = try await localBackgroundLoader()
                        guard !Task.isCancelled, session == self.sessionGeneration else { return }
                        self.background = latest
                        if latest.available, latest.enabled == enabled, latest.allowsProactiveWakes == enabled {
                            await self.onSettingsChanged?()
                            return
                        }
                    } catch {
                        guard !Task.isCancelled, session == self.sessionGeneration else { return }
                        if Self.accessFailure(for: error) != nil { self.noteError(error) }
                    }
                }
                self.wakeFailed = true
            }
        }
    }

    public func checkNow() {
        guard let checkRunner, !readOnly, !checking else { return }
        checking = true
        checkFailed = false
        let session = sessionGeneration
        let localStatusLoader = statusLoader
        checkTask = Task { @MainActor [weak self] in
            guard let self else { return }
            defer {
                if session == self.sessionGeneration {
                    self.checking = false
                    self.checkTask = nil
                }
            }
            do {
                try await checkRunner()
                guard !Task.isCancelled, session == self.sessionGeneration else { return }
                if let localStatusLoader {
                    do {
                        let latestStatus = try await localStatusLoader()
                        guard !Task.isCancelled, session == self.sessionGeneration else { return }
                        self.status = latestStatus
                    } catch {
                        guard !Task.isCancelled, session == self.sessionGeneration else { return }
                        if Self.accessFailure(for: error) != nil { self.noteError(error) }
                    }
                }
                await self.onSettingsChanged?()
            } catch {
                guard !Task.isCancelled, session == self.sessionGeneration else { return }
                self.noteError(error)
                self.checkFailed = true
            }
        }
    }

    /// Records a 401/403 access failure observed by another Proactive surface (for example Log/Checks status or Pause)
    /// so the Settings tab reflects the same read-only / sign-in state immediately.
    public func noteExternalAccessError(_ error: Error) {
        guard let denied = Self.accessFailure(for: error) else { return }
        readOnly = true
        accessFailure = denied
        debounceTask?.cancel()
        debounceTask = nil
    }

    // MARK: Error classification

    public static func accessFailure(for error: Error) -> AccessFailure? {
        if let clientError = error as? JarvisClientError {
            switch clientError {
            case .signInRequired, .httpStatus(401): return .signInRequired
            case .notOwner, .httpStatus(403): return .forbidden
            default: return nil
            }
        }
        if let settingsError = error as? JarvisSettingsClientError {
            switch settingsError {
            case .signInRequired: return .signInRequired
            case .notOwner, .httpStatus(403): return .forbidden
            default: return nil
            }
        }
        return nil
    }

    private func noteError(_ error: Error) {
        if let denied = Self.accessFailure(for: error) {
            readOnly = true
            accessFailure = denied
            debounceTask?.cancel()
            debounceTask = nil
        }
        onFailure?(error)
    }

    nonisolated private static func fetchResult<T: Sendable>(
        _ loader: (@Sendable () async throws -> T)?
    ) async -> Result<T, Error>? {
        guard let loader else { return nil }
        do { return .success(try await loader()) } catch { return .failure(error) }
    }
}
