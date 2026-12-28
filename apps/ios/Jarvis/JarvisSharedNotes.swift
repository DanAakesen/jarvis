import Foundation
import JarvisCore
import Observation

/// An owner-scoped journal applies edits immediately, then replays each immutable sequence exactly once.
@MainActor @Observable final class JarvisSharedNotes {
    static let shared = JarvisSharedNotes()
    private struct Journal: Codable {
        var clientId = UUID()
        var sequence = 1
        var server = JarvisNotesPreferences()
        var pending: [NotePreferenceChange] = []
    }
    private var journal = Journal()
    private(set) var current = JarvisNotesPreferences()
    @ObservationIgnored private(set) var taskPinChanges = JarvisTaskPinChanges()
    private var validator: String?
    private var loaded = false
    private var epoch = UUID()
    @ObservationIgnored private var preparing: Task<Void, Never>?
    @ObservationIgnored private var syncing: Task<Void, Never>?
    @ObservationIgnored private var resendingDrafts = false
    private(set) var draftSendRevision = 0
    private let file: URL = {
        #if DEBUG && targetEnvironment(simulator)
        if ProcessInfo.processInfo.arguments.contains(where: { $0.hasPrefix("--ui-test") || $0.hasPrefix("--screenshot") }) {
            return FileManager.default.temporaryDirectory.appendingPathComponent("jarvis-notes-fixture-" + UUID().uuidString + "/preferences.json")
        }
        #endif
        let directory = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        return directory.appendingPathComponent("JarvisNotePins/shared-preferences.json")
    }()

    func prepare() async {
        if loaded { return }
        if let preparing { await preparing.value; return }
        let session = epoch
        let task = Task { @MainActor in
            defer { if session == epoch { preparing = nil } }
            if FileManager.default.fileExists(atPath: file.path) {
                guard let data = try? Data(contentsOf: file),
                      let saved = try? JSONDecoder().decode(Journal.self, from: data) else { return }
                journal = saved
            } else {
                await JarvisAppCache.bindIfNeeded()
                let notes = await JarvisAppCache.shared.pinnedNotePaths()
                let tasks = await JarvisAppCache.shared.pinnedTaskIDs().filter { id in
                    !id.unicodeScalars.contains { $0.value < 32 || $0.value == 127 }
                }
                let visits = await JarvisAppCache.shared.recentNoteVisits()
                guard session == epoch else { return }
                let domain = Bundle.main.bundleIdentifier.flatMap { UserDefaults.standard.persistentDomain(forName: $0) }
                let sort = (domain?["jarvis.notes.sort"] as? String).flatMap(JarvisNoteSort.init(rawValue:))
                if !notes.isEmpty || !tasks.isEmpty || !visits.isEmpty || sort != nil {
                    var legacy = NotePreferenceChange(.initialize)
                    legacy.pinnedNotePaths = notes
                    legacy.pinnedTaskIds = tasks
                    legacy.recentVisits = visits.map { SharedNoteVisit(path: $0.path, at: $0.openedAt) }
                    legacy.noteSort = sort
                    journal.pending.append(legacy)
                }
                try? persist(journal)
            }
            loaded = true
            project()
        }
        preparing = task
        await task.value
    }

    private func persist(_ snapshot: Journal) throws {
        let parent = file.deletingLastPathComponent()
        try FileManager.default.createDirectory(at: parent, withIntermediateDirectories: true)
        try JSONEncoder().encode(snapshot).write(to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        var attributes = URLResourceValues()
        attributes.isExcludedFromBackup = true // This installation's replay cursor belongs to this phone.
        var location = file
        try? location.setResourceValues(attributes)
    }

    private func project(fromServer: Bool = false) {
        var next = journal.server
        for change in journal.pending { next.apply(change) }
        next.appliedSequence = nil
        taskPinChanges.pinsChanged(to: next.pinnedTaskIds, at: Date(), fromServer: fromServer)
        if next != current {
            current = next
            NotificationCenter.default.post(name: .jarvisNotePinsChanged, object: nil)
        }
    }

    func change(_ operation: NotePreferenceChange, client: JarvisNotesClient?) async {
        let session = epoch
        await prepare()
        guard loaded, session == epoch else { return }
        var next = journal
        next.pending.append(operation)
        do { try persist(next) } catch { return }
        journal = next
        project()
        if let client { Task { await self.refresh(client) } }
    }

    /// Pins or unpins a task. False when the change could not be kept on this device, so the screen can say so.
    func setTaskPinned(_ key: String, pinned: Bool, client: JarvisNotesClient?) async -> Bool {
        await change(.init(pinned ? .pinTask : .unpinTask, id: key), client: client)
        return current.pinnedTaskIds.contains(key) == pinned
    }

    /// The open tasks must have been asked for after this: a moment the caller names, or a pin change they disagree
    /// with.
    func taskRequirement(since: Date? = nil) -> @Sendable (VaultTaskList) -> Date? {
        let changes = taskPinChanges
        return { list in [since, changes.readNeeded(for: list.items)].compactMap { $0 }.max() }
    }

    func refresh(_ client: JarvisNotesClient) async {
        let session = epoch
        await prepare()
        guard loaded, session == epoch else { return }
        if let syncing { await syncing.value; return }
        let task = Task { @MainActor in
            defer { if session == epoch { syncing = nil } }
            do {
                if journal.pending.isEmpty {
                    let result = try await client.preferences(validator: validator)
                    guard session == epoch else { return }
                    if case .modified(let snapshot, let tag) = result {
                        var next = journal
                        next.server = snapshot
                        try persist(next)
                        journal = next
                        validator = tag
                        project(fromServer: true)
                    }
                }
                while session == epoch, let change = journal.pending.first {
                    let snapshot = try await client.updatePreferences(clientId: journal.clientId, sequence: journal.sequence, change: change)
                    guard session == epoch else { return }
                    var next = journal
                    next.server = snapshot
                    next.pending.removeFirst()
                    next.sequence += 1
                    try persist(next)
                    journal = next
                    validator = nil
                    project(fromServer: true)
                }
                // Also after an unchanged answer, so a page whose required read failed asks again.
                if session == epoch { NotificationCenter.default.post(name: .jarvisNotePreferencesSynced, object: nil) }
            } catch {
                // A failed or interrupted write keeps the same device, sequence and operation for the next refresh.
            }
        }
        syncing = task
        await task.value
    }

    /// The shell and an opening Notes page can see the same offline draft at once.
    func resendDrafts(_ client: JarvisNotesClient) async {
        guard !resendingDrafts, !Task.isCancelled else { return }
        let session = epoch
        resendingDrafts = true
        defer { if session == epoch { resendingDrafts = false } }
        guard await JarvisNoteDraftResender(transport: client).resendAll() > 0, session == epoch else { return }
        await JarvisAppCache.invalidateAll(.notes)
        if session == epoch { draftSendRevision += 1 }
    }

    func resetSession() {
        epoch = UUID()
        resendingDrafts = false
        preparing?.cancel()
        preparing = nil
        syncing?.cancel()
        syncing = nil
        loaded = false
        validator = nil
        journal = Journal()
        current = JarvisNotesPreferences()
        taskPinChanges = JarvisTaskPinChanges()
        try? FileManager.default.removeItem(at: file)
    }
}
