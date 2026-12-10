import Foundation
import JarvisCore

/// What the Tasks page needs from its owner to write: the connection, the words and a way to reload the list.
struct JarvisTasksContext {
    let client: JarvisNotesClient?
    let copy: JarvisNotesCopy
    let onChanged: () -> Void
}

/// The Tasks page's writes: complete, delete with Undo, edit in place and create. A row leaves the list at once and
/// comes back with a message when the write fails; nothing is shown as saved before the server confirms it.
@MainActor
final class JarvisTasksController: ObservableObject {
    struct Toast: Equatable {
        let id = UUID()
        let text: String
        let canUndo: Bool
    }

    static let undoSeconds = 5.0
    private static let settleSeconds = 6.0

    @Published private(set) var hidden = Set<String>()
    @Published private(set) var busy = Set<String>()
    @Published private(set) var settling: [String: String] = [:]
    @Published private(set) var toast: Toast?
    @Published var errorText: String?

    private struct PendingDelete {
        let task: VaultTask
        let context: JarvisTasksContext
        let timer: Task<Void, Never>
    }

    private var pendingDeletes: [String: PendingDelete] = [:]
    private var toastTimer: Task<Void, Never>?

    /// After an edit the task has a new version until the list reloads; writing again before that would conflict.
    func isLocked(_ task: VaultTask) -> Bool {
        busy.contains(task.id) || settling[task.id] == task.version
    }

    /// Drops hidden rows the reloaded list no longer holds.
    func prune(keeping ids: Set<String>) {
        hidden = hidden.filter { ids.contains($0) }
    }

    func dismissError() { errorText = nil }

    // MARK: Complete

    func complete(_ task: VaultTask, _ context: JarvisTasksContext) async {
        guard let client = context.client, !isLocked(task) else { return }
        busy.insert(task.id)
        hidden.insert(task.id)
        errorText = nil
        defer { busy.remove(task.id) }
        do {
            _ = try await client.setTaskDone(task, done: true)
            await JarvisSharedNotes.shared.change(.init(.unpinTask, id: task.pinKey), client: client)
            await JarvisAppCache.invalidateAll(.tasks)
            context.onChanged()
        } catch {
            hidden.remove(task.id)
            errorText = describe(error, fallback: context.copy[.taskCompleteFailed], copy: context.copy)
            await JarvisAppCache.invalidateAll(.tasks)
            context.onChanged()
        }
    }

    // MARK: Delete with Undo

    func requestDelete(_ task: VaultTask, title: String, _ context: JarvisTasksContext) {
        guard context.client != nil, !isLocked(task), pendingDeletes[task.id] == nil else { return }
        flushDeletes()
        hidden.insert(task.id)
        errorText = nil
        let timer = Task { [weak self] in
            try? await Task.sleep(for: .seconds(Self.undoSeconds))
            guard !Task.isCancelled else { return }
            await self?.commitDelete(task.id)
        }
        pendingDeletes[task.id] = PendingDelete(task: task, context: context, timer: timer)
        show(Toast(text: "“\(title)” deleted", canUndo: true))
    }

    func undoDelete() {
        for (id, pending) in pendingDeletes {
            pending.timer.cancel()
            hidden.remove(id)
        }
        pendingDeletes = [:]
        clearToast()
    }

    /// Deletes anything still waiting for its Undo window, for example when the page goes away.
    func flushDeletes() {
        for id in Array(pendingDeletes.keys) {
            pendingDeletes[id]?.timer.cancel()
            Task { await commitDelete(id) }
        }
    }

    private func commitDelete(_ id: String) async {
        guard let pending = pendingDeletes.removeValue(forKey: id) else { return }
        clearToast()
        guard let client = pending.context.client else { return }
        busy.insert(id)
        defer { busy.remove(id) }
        do {
            try await client.deleteTask(pending.task)
            await JarvisSharedNotes.shared.change(.init(.unpinTask, id: pending.task.pinKey), client: client)
            await JarvisAppCache.invalidateAll(.tasks)
            pending.context.onChanged()
        } catch {
            hidden.remove(id)
            errorText = describe(error, fallback: pending.context.copy[.deleteFailed], copy: pending.context.copy)
            await JarvisAppCache.invalidateAll(.tasks)
            pending.context.onChanged()
        }
    }

    // MARK: Edit and create

    func edit(
        _ task: VaultTask, text: String, due: String?, time: String?, priority: VaultTask.Priority,
        scope: VaultTaskScope?, _ context: JarvisTasksContext
    ) async {
        guard let client = context.client, !isLocked(task) else { return }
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
        guard let client = context.client else { return false }
        errorText = nil
        do {
            _ = try await client.createTask(text: text, scope: scope, due: due, time: time, priority: priority)
            await JarvisAppCache.invalidateAll(.tasks)
            context.onChanged()
            return true
        } catch {
            errorText = describe(error, fallback: context.copy[.saveFailed], copy: context.copy)
            return false
        }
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
    func showFixtureDeleted(id: String, title: String) {
        hidden.insert(id)
        toast = Toast(text: "“\(title)” deleted", canUndo: true)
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
