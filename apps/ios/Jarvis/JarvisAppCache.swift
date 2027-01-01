import Foundation
import JarvisCore

extension Notification.Name {
    static let jarvisMemoryChanged = Notification.Name("jarvis.memory-changed")
    static let jarvisSettingsChanged = Notification.Name("jarvis.settings-changed")
}

/// The app-wide on-device cache. Structured data lives as files under the Caches directory; tokens stay in the
/// Keychain. The cache belongs to the one signed-in owner and is cleared on sign-out and on every new sign-in.
/// API: FileManager cachesDirectory, ScenePhase (foreground invalidation) in the callers.
enum JarvisAppCache {
    static let shared: JarvisCache = {
        #if DEBUG
        // Deterministic UI fixtures must not inherit cached responses from another test's process. A test of the
        // device's own state (`--ui-test-device-data`) keeps the cache on disk, as the app does on the phone.
        let arguments = ProcessInfo.processInfo.arguments
        if arguments.contains("--ui-test-navigation"), !arguments.contains("--ui-test-device-data") {
            return JarvisCache(storage: JarvisInMemoryCacheStorage())
        }
        #endif
        let preferences = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first?
            .appendingPathComponent("JarvisNotePins", isDirectory: true)
        return JarvisCache(storage: JarvisFileCacheStorage(root: JarvisFileCacheStorage.defaultRoot(), preferencesRoot: preferences))
    }()
    private static let owner = "owner"

    /// Binds the cache and the draft store to the signed-in owner before the first read or write.
    static func bindIfNeeded() async {
        let account = await shared.currentAccount
        if account == nil { await shared.bind(account: owner) }
        bindDrafts()
    }

    /// The draft store follows the cache's account: sign-out unbinds it (the drafts stay on disk), and the next
    /// sign-in of the same account finds them again.
    private static func bindDrafts() {
        #if DEBUG
        // Deterministic UI fixtures start with an empty Drafts folder, so a draft left by an earlier run cannot cover a control.
        if ProcessInfo.processInfo.arguments.contains("--ui-test-navigation") {
            if JarvisDraftStore.shared.currentAccount == nil {
                JarvisDraftStore.shared.bind(account: "ui-test-" + UUID().uuidString)
            }
            return
        }
        #endif
        JarvisDraftStore.shared.bind(account: owner)
    }

    /// Sign-out and account change: remove every cached entry. Drafts are not cached data and are kept.
    static func clear() async {
        await shared.clear()
        // Mail stores what is on screen and lets go before the drafts are unbound.
        await JarvisMailStore.endSessions(unbinding: .shared)
    }

    /// A repository over the app cache for one kind of data. Pages read through it and never call the network
    /// client directly for cached lists.
    static func repository<Value: Codable & Sendable & Equatable>(
        _ kind: JarvisRepositoryKind,
        scope: String = "",
        refreshTimeout: Duration = JarvisRepositoryKind.refreshTimeout,
        fetch: @escaping JarvisRepository<Value>.Fetch
    ) async -> JarvisRepository<Value> {
        await bindIfNeeded()
        return JarvisRepository(
            cache: shared, kind: kind, scope: scope, refreshTimeout: refreshTimeout, fetch: fetch)
    }

    /// The one cached copy of the shared sleep goal, read by Settings, Home and Health.
    static func sleepTargetRepository(
        fetch: @escaping JarvisRepository<JarvisSleepTarget>.Fetch
    ) async -> JarvisRepository<JarvisSleepTarget> {
        await repository(.settings, scope: "sleepTarget", fetch: fetch)
    }

    /// The shared sleep goal. A failed read keeps the last value read from the server; a device value never stands in.
    /// nil means this read has no answer, so what is shown stays.
    static func sleepTarget(
        client: JarvisHealthClient?, cacheOnly: Bool = false, force: Bool = false
    ) async -> JarvisSharedSleepGoal? {
        guard let client else { return nil }
        let repository = await sleepTargetRepository { try await client.fetchSleepTarget(validator: $0) }
        return await JarvisSharedSleepGoal.read(repository, cacheOnly: cacheOnly, force: force)
    }

    static func pinnedSummaries(paths: Set<String>, client: JarvisNotesClient) async -> JarvisRepository<[VaultNoteSummary]> {
        await repository(.notes, scope: "pins") { _ in
            .modified(try await client.noteSummaries(paths: paths.sorted()), validator: nil)
        }
    }

    static func removeDeletedNote(path: String, client: JarvisNotesClient?) async {
        await invalidateAll(.notes)
        await JarvisSharedNotes.shared.change(.init(.removeNote, path: path), client: client)
    }

    /// After a write that changed a cached list, drop that entry so the next open fetches it.
    static func invalidate(_ kind: JarvisRepositoryKind, scope: String = "") async {
        await bindIfNeeded()
        await shared.invalidate(kind: kind, scope: scope)
    }

    /// After a write that can change every scope of one kind (a saved note, a completed task).
    static func invalidateAll(_ kind: JarvisRepositoryKind) async {
        await bindIfNeeded()
        await shared.invalidateAll(kind: kind)
        if kind == .tasks { await JarvisWatchBridge.shared.tasksChanged() }
    }

    /// Invalidates cached `/settings` and `/models` entries after a verified model deployment change.
    static func invalidateModelSettings() async {
        await invalidate(.settings)
        await invalidate(.settings, scope: "deployments")
    }
}
