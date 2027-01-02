import Foundation
import JarvisCore
import Observation

@MainActor @Observable final class JarvisSharedChatDraft {
    private static let file = URL.applicationSupportDirectory.appending(path: "jarvis-chat-draft.json")
    private static var accountGeneration = UUID()
    private let generation = JarvisSharedChatDraft.accountGeneration
    private let client: JarvisChatClient
    private let editor: ChatComposerDraft
    private var state = SharedChatDraftState()
    @ObservationIgnored private var ready = false
    @ObservationIgnored private var applying = false
    @ObservationIgnored private var submissions = Set<UUID>()
    @ObservationIgnored private var sentDrafts: [UUID: ChatSentDraftEvidence] = [:]
    @ObservationIgnored private var syncTask: Task<Void, Never>?
    @ObservationIgnored private var debounce: Task<Void, Never>?
    @ObservationIgnored private var adoption = SharedChatDraftAdoption()
    /// The first sync finished, so the composer shows the saved draft if there is one.
    private(set) var isRestoreSettled = false
    /// The saved or synced draft just took the composer.
    @ObservationIgnored var onShow: (@MainActor (String) -> Void)?

    var conflict: SharedChatDraftSnapshot? { state.conflict }
    struct Submission { let id: UUID; let mayClear: Bool }

    init(client: JarvisChatClient, editor: ChatComposerDraft) {
        self.client = client
        self.editor = editor
    }

    static func clearAccount() {
        accountGeneration = UUID()
        try? FileManager.default.removeItem(at: file)
    }

    private func start() {
        guard !ready, generation == Self.accountGeneration else { return }
        ready = true
        if let data = try? Data(contentsOf: Self.file), let stored = try? JSONDecoder().decode(SharedChatDraftState.self, from: data) {
            state = stored
        }
        if !editor.value.text.isEmpty { state.edit(editor.value.text) }
        display()
        editor.onEdit = { [weak self] text in
            guard let self, !self.applying, self.generation == Self.accountGeneration else { return }
            self.state.edit(text, typedDuringSend: !self.submissions.isEmpty && self.editor.value.lastEditByOwner)
            self.persist()
            self.scheduleSave()
        }
    }

    private func persist() {
        guard generation == Self.accountGeneration, let data = try? JSONEncoder().encode(state) else { return }
        try? FileManager.default.createDirectory(at: Self.file.deletingLastPathComponent(), withIntermediateDirectories: true)
        try? data.write(to: Self.file, options: [.atomic, .completeFileProtection])
    }

    private func display() {
        guard generation == Self.accountGeneration, submissions.isEmpty, editor.value.text != state.text else { return }
        applying = true
        editor.value.replace(with: state.text)
        applying = false
        onShow?(state.text)
    }

    private func scheduleSave() {
        debounce?.cancel()
        debounce = Task { [weak self] in
            do { try await Task.sleep(for: .milliseconds(500)) } catch { return }
            await self?.sync()
        }
    }

    func follow() async {
        start()
        while !Task.isCancelled, generation == Self.accountGeneration {
            await JarvisStartPriority.live.clear()
            if Task.isCancelled { return }
            await sync()
            do { try await Task.sleep(for: .seconds(5)) } catch { return }
        }
    }

    private func sync() async {
        guard ready, generation == Self.accountGeneration, submissions.isEmpty else { return }
        if let syncTask { await syncTask.value; return }
        let task = Task { @MainActor in
            defer { syncTask = nil }
            do {
                if let text = state.pending, state.conflict == nil, !state.awaitingClear {
                    let result = try await client.saveDraft(text, expectedRevision: state.base.revision)
                    guard generation == Self.accountGeneration else { return }
                    if result.applied {
                        state.acknowledgeWrite(result.draft, submitted: text)
                    } else if submissions.isEmpty {
                        state.observe(result.draft)
                    }
                } else {
                    let remote = try await client.sharedDraft()
                    guard generation == Self.accountGeneration, submissions.isEmpty else { return }
                    state.observe(remote)
                }
                if submissions.isEmpty {
                    persist()
                    display()
                    if state.pending != nil && state.conflict == nil { scheduleSave() }
                }
            } catch {
                // Keep the protected local draft through network loss. Foreground refresh retries it.
            }
            adoption.restoreSettled()
            if !isRestoreSettled { isRestoreSettled = true }
            adoptWaiting()
        }
        syncTask = task
        await task.value
    }

    /// Words from a Voice call join the saved draft only after the first restore has settled, so they are added
    /// to the saved or remote text and never replace it. They wait here while the restore is suspended.
    func adopt(_ words: String) {
        start()
        adoption.enqueue(words)
        adoptWaiting()
    }

    private func adoptWaiting() {
        guard generation == Self.accountGeneration,
              adoption.drain(into: &state, isSubmitting: !submissions.isEmpty) else { return }
        persist()
        display()
        scheduleSave()
    }

    func choose(useLocal: Bool) {
        state.resolveConflict(useLocal: useLocal)
        persist()
        display()
        scheduleSave()
    }

    /// What joining both drafts would make, for the owner to read before confirming.
    var mergePreview: SharedChatDraftMerge? { state.mergePreview }

    /// Joins both drafts only if the preview the owner read is still exactly what would be joined. Never sends.
    @discardableResult
    func merge(_ previewed: SharedChatDraftMerge) -> Bool {
        guard state.merge(previewed) else { return false }
        persist()
        display()
        scheduleSave()
        return true
    }

    func beginSubmission() -> Submission {
        start()
        let ticket = Submission(id: UUID(), mayClear: state.conflict == nil)
        submissions.insert(ticket.id)
        debounce?.cancel()
        state.beginSubmission()
        return ticket
    }

    func revision(for submission: Submission?) async -> Int? {
        guard let submission, submission.mayClear else { return nil }
        await syncTask?.value
        guard generation == Self.accountGeneration, submissions.contains(submission.id) else { return nil }
        if state.awaitingClear {
            guard let remote = try? await client.sharedDraft(), generation == Self.accountGeneration,
                  remote.text.isEmpty else { return nil }
            state.observe(remote)
        }
        sentDrafts[submission.id] = state.sentDraftEvidence
        return state.base.revision
    }

    /// What this device knew about the draft revision this send carried, read again when the server refuses it.
    func evidence(for submission: Submission?) -> ChatSentDraftEvidence? {
        submission.flatMap { sentDrafts[$0.id] }
    }

    func finish(_ submission: Submission?, acceptedRevision: Int?, supersededBy currentRevision: Int? = nil) {
        guard let submission, submissions.remove(submission.id) != nil, generation == Self.accountGeneration else { return }
        sentDrafts[submission.id] = nil
        if let acceptedRevision {
            if let currentRevision {
                state.supersededSubmission(revision: acceptedRevision, currentRevision: currentRevision)
            } else {
                state.acceptedSubmission(revision: acceptedRevision)
            }
        }
        if submissions.isEmpty {
            // A new edit made during submission takes priority over the sent editor. Only words the owner typed after
            // pressing Send count as one: a text put back by the app is never staged as a draft of its own.
            if !editor.value.text.isEmpty {
                state.edit(editor.value.text, typedDuringSend: editor.value.lastEditByOwner)
            }
            persist()
            scheduleSave()
            adoptWaiting()
        }
    }
}
