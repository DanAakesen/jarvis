import Foundation
import JarvisCore
import UIKit

/// What the Tasks page needs from its owner to write: the connection, the words and a way to reload the list.
struct JarvisTasksContext {
    let client: JarvisNotesClient?
    let copy: JarvisNotesCopy
    let onChanged: () -> Void
}

/// The Tasks page's writes: complete and delete with Undo, edit in place and create. A row leaves the list at once and
/// comes back with a message when the write fails; nothing is shown as saved before the server confirms it. A complete
/// or delete waits out its Undo window before it is sent, so Undo only has to bring the row back.
@MainActor
final class JarvisTasksController: ObservableObject {
    struct Toast: Equatable {
        let id = UUID()
        let text: String
        let systemImage: String
        let canUndo: Bool
    }

    static let undoSeconds = 5.0
    private static let settleSeconds = 6.0

    @Published private(set) var hidden = Set<String>()
    @Published private(set) var busy = Set<String>()
    @Published private(set) var settling: [String: String] = [:]
    @Published private(set) var toast: Toast?
    @Published var errorText: String?
    /// An unclear Add stays off until Dan has the freshly read list on screen and chooses to add again.
    @Published private(set) var add = JarvisTaskAddCard()
    /// Why the last Check list could not read the tasks; said on the card, which is what Dan is looking at.
    @Published private(set) var checkFailure: String?
    /// Bumped when an Add taken over from an earlier page changes the list.
    @Published private(set) var listRevision = 0
    /// Keep the unsent card beside its write state so a return cannot repeat an uncertain add.
    @Published var draft: JarvisTaskDraft?
    @Published var openID: String?
    let scroll = JarvisPageScroll()

    private enum Kind { case complete, delete }

    private struct Pending {
        let kind: Kind
        let task: VaultTask
        let context: JarvisTasksContext
        let toast: Toast
        let sequence: Int
        let timer: Task<Void, Never>
    }

    /// Every complete or delete still inside its Undo window, each with its own timer.
    private var pending: [String: Pending] = [:]
    private var sequence = 0
    private var toastTimer: Task<Void, Never>?
    var isCreating: Bool { add.isAdding }
    var createUnconfirmed: Bool { add.isUnconfirmed }

    /// After an edit the task has a new version until the list reloads; writing again before that would conflict.
    func isLocked(_ task: VaultTask) -> Bool {
        busy.contains(task.id) || settling[task.id] == task.version
    }

    /// Drops hidden rows the reloaded list no longer holds.
    func prune(keeping ids: Set<String>) {
        hidden = hidden.filter { ids.contains($0) }
    }

    func dismissError() { errorText = nil }

    /// A new card starts clean.
    func resetCreate() {
        add = JarvisTaskAddCard()
        checkFailure = nil
    }

    /// An Add on its way when access lapsed keeps the card busy until its own answer arrives.
    func restoreDraft(_ draft: JarvisTaskDraft, createUnconfirmed: Bool, adding: JarvisTaskAddCard.Attempt?) {
        self.draft = draft
        add = JarvisTaskAddCard(unconfirmed: createUnconfirmed)
        guard let adding else { return }
        add.resume(adding)
        Task { [weak self] in _ = await self?.finishAdd(adding, nil) }
    }

    // MARK: Complete and delete, with Undo

    func requestComplete(_ task: VaultTask, title: String, _ context: JarvisTasksContext) {
        schedule(.complete, task, toast: Toast(
            text: context.copy.taskCompleted(named: title), systemImage: JarvisTaskMetrics.check, canUndo: true
        ), context)
    }

    func requestDelete(_ task: VaultTask, title: String, _ context: JarvisTasksContext) {
        schedule(.delete, task, toast: Toast(
            text: context.copy.taskDeleted(named: title), systemImage: JarvisTaskMetrics.trash, canUndo: true
        ), context)
    }

    private func schedule(_ kind: Kind, _ task: VaultTask, toast value: Toast, _ context: JarvisTasksContext) {
        guard context.client != nil else { errorText = context.copy.signIn; return }
        guard !isLocked(task), pending[task.id] == nil else { return }
        hidden.insert(task.id)
        errorText = nil
        sequence += 1
        let id = task.id
        let timer = Task { [weak self] in
            try? await Task.sleep(for: .seconds(Self.undoSeconds))
            guard !Task.isCancelled else { return }
            await self?.commit(id)
        }
        pending[id] = Pending(kind: kind, task: task, context: context, toast: value, sequence: sequence, timer: timer)
        show(value)
    }

    /// Takes back the action the toast on screen belongs to; older ones keep running their own timers.
    func undo() {
        guard let toast, let entry = pending.first(where: { $0.value.toast == toast }) else { return }
        entry.value.timer.cancel()
        pending[entry.key] = nil
        hidden.remove(entry.key)
        clearToast(toast)
        showNewestPending()
    }

    /// Sends everything still waiting for its Undo window, for example when the page goes away.
    func flushPending() {
        for id in Array(pending.keys) {
            pending[id]?.timer.cancel()
            Task { await commit(id) }
        }
    }

    /// The app is leaving the screen: send what is waiting now, with the extra time iOS gives for it.
    func flushPendingForBackground() {
        guard !pending.isEmpty else { return }
        let grant = JarvisBackgroundGrant()
        grant.begin()
        let ids = Array(pending.keys)
        for id in ids { pending[id]?.timer.cancel() }
        Task {
            for id in ids { await commit(id) }
            grant.end()
        }
    }

    private func commit(_ id: String) async {
        guard let entry = pending.removeValue(forKey: id) else { return }
        // Only this action's own toast goes; a newer one may already show its Undo.
        clearToast(entry.toast)
        showNewestPending()
        guard let client = entry.context.client else { return }
        busy.insert(id)
        defer { busy.remove(id) }
        let copy = entry.context.copy
        do {
            switch entry.kind {
            case .complete: _ = try await client.setTaskDone(entry.task, done: true)
            case .delete: try await client.deleteTask(entry.task)
            }
            await JarvisSharedNotes.shared.change(.init(.unpinTask, id: entry.task.pinKey), client: client)
            await JarvisAppCache.invalidateAll(.tasks)
            entry.context.onChanged()
        } catch {
            hidden.remove(id)
            let fallback = entry.kind == .complete ? copy[.taskCompleteFailed] : copy[.deleteFailed]
            errorText = describe(error, fallback: fallback, copy: copy)
            await JarvisAppCache.invalidateAll(.tasks)
            entry.context.onChanged()
        }
    }

    private func showNewestPending() {
        guard toast == nil, let newest = pending.values.max(by: { $0.sequence < $1.sequence }) else { return }
        show(newest.toast)
    }
    // MARK: Edit and create

    func edit(
        _ task: VaultTask, text: String, due: String?, time: String?, priority: VaultTask.Priority,
        scope: VaultTaskScope?, _ context: JarvisTasksContext
    ) async {
        guard let client = context.client else { errorText = context.copy.signIn; return }
        guard !isLocked(task) else { return }
        busy.insert(task.id)
        errorText = nil
        defer { busy.remove(task.id) }
        do {
            let write = try await client.editTask(task, text: text, due: due, time: time, priority: priority, scope: scope)
            settle(task)
            await JarvisSharedNotes.shared.change(
                .init(.replaceTask, from: task.pinKey, to: "\(write.path)#\(write.version)"), client: client)
            await JarvisAppCache.invalidateAll(.tasks)
            context.onChanged()
        } catch {
            errorText = describe(error, fallback: context.copy[.saveFailed], copy: context.copy)
            await JarvisAppCache.invalidateAll(.tasks)
            context.onChanged()
        }
    }

    /// Returns whether the task was created.
    func create(
        text: String, scope: VaultTaskScope, due: String?, time: String?, priority: VaultTask.Priority?,
        _ context: JarvisTasksContext
    ) async -> Bool {
        guard let client = context.client else { errorText = context.copy.signIn; return false }
        let attempt = add.start {
            _ = try await client.createTask(text: text, scope: scope, due: due, time: time, priority: priority)
        }
        guard let attempt else { return false }
        errorText = nil
        return await finishAdd(attempt, context)
    }

    /// Applies an Add's answer. `context` is nil for one taken over from a page that no longer exists.
    private func finishAdd(_ attempt: JarvisTaskAddCard.Attempt, _ context: JarvisTasksContext?) async -> Bool {
        let outcome = await attempt.value
        guard add.finish(attempt, outcome) else { return false }
        if case .refused(let error) = outcome {
            if let context {
                errorText = describe(error, fallback: context.copy[.saveFailed], copy: context.copy)
            }
            return false
        }
        // The list reloads to show the task, or so Dan can see whether it landed.
        await JarvisAppCache.invalidateAll(.tasks)
        if let context { context.onChanged() } else { listRevision += 1 }
        guard case .added = outcome else { return false }
        if context == nil { draft = nil }
        return true
    }

    /// Only a fresh list on screen lets Dan send an unclear Add again.
    func checkAdd(_ context: JarvisTasksContext, show: @MainActor (VaultTaskList) -> Void) async {
        guard let client = context.client else { checkFailure = context.copy.signIn; return }
        guard !add.isChecking else { return }
        checkFailure = nil
        // A page read still on its way must not replace the answer below with an older list.
        await JarvisAppCache.invalidateAll(.tasks)
        if let error = await JarvisTaskAddCard.check(\.add, of: self, notes: client, show: show) {
            checkFailure = describe(error, fallback: context.copy.unavailable, copy: context.copy)
        }
    }

    func allowAnotherAdd(showing list: VaultTaskList?, filter: JarvisTaskScopeFilter) {
        add.allowAnotherAdd(showing: list, filter: filter)
    }

    // MARK: Helpers

    private func settle(_ task: VaultTask) {
        settling[task.id] = task.version
        let id = task.id
        let version = task.version
        Task { [weak self] in
            try? await Task.sleep(for: .seconds(Self.settleSeconds))
            guard let self, settling[id] == version else { return }
            settling[id] = nil
        }
    }

    private func show(_ value: Toast) {
        toast = value
        toastTimer?.cancel()
        toastTimer = Task { [weak self] in
            try? await Task.sleep(for: .seconds(Self.undoSeconds))
            guard !Task.isCancelled else { return }
            self?.clearToast(value)
        }
    }

    private func clearToast(_ value: Toast? = nil) {
        guard value == nil || toast == value else { return }
        toast = nil
        toastTimer?.cancel()
    }

    #if DEBUG && targetEnvironment(simulator)
    /// Screenshot fixture: the Undo toast of a deleted task, held in place instead of timing out.
    func showFixtureDeleted(id: String, title: String, copy: JarvisNotesCopy) {
        hidden.insert(id)
        toast = Toast(text: copy.taskDeleted(named: title), systemImage: JarvisTaskMetrics.trash, canUndo: true)
    }
    #endif

    private func describe(_ error: Error, fallback: String, copy: JarvisNotesCopy) -> String {
        if let issue = error as? JarvisNotesClientError {
            switch issue {
            case .taskConflict: return copy.taskChanged
            case .writeOutcomeUnknown: return copy.unknownWrite
            default: break
            }
        }
        return JarvisTaskDetailSheet.message(error, copy: copy, fallback: fallback)
    }
}

/// Keeps the app running for a short while after it leaves the screen, so a delete that was waiting is still sent.
@MainActor
final class JarvisBackgroundGrant {
    private var identifier = UIBackgroundTaskIdentifier.invalid

    func begin(name: String = "tasks.delete") {
        identifier = UIApplication.shared.beginBackgroundTask(withName: name) { [weak self] in Task { @MainActor in self?.end() } }
    }

    func end() {
        guard identifier != .invalid else { return }
        UIApplication.shared.endBackgroundTask(identifier)
        identifier = .invalid
    }
}
