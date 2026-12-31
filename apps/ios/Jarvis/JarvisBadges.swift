import Foundation
import JarvisCore
import Observation
import UIKit
import UserNotifications

/// Keeps the Home Screen icon and the Mail mark at what waits for Dan (#2992). It counts from the reads the app already
/// makes, reads only what a write has dropped, and keeps the last figure when a read fails.
@MainActor
final class JarvisBadges {
    static let shared = JarvisBadges()

    let figures = JarvisBadgeStore(account: JarvisOpeningEvidence.account) { total in
        UNUserNotificationCenter.current().setBadgeCount(total) { _ in }
    }

    private var notes: JarvisNotesClient?
    private var factory: JarvisFactoryClient?
    private weak var mail: JarvisMailStore?
    private var changed = Set<JarvisRepositoryKind>()
    private var recount: Task<Void, Never>?
    private var dayChanges: [NSObjectProtocol] = []

    private init() {
        Task {
            await JarvisAppCache.shared.observe { kind in
                guard kind == .tasks || kind == .factory else { return }
                Task { @MainActor in JarvisBadges.shared.cacheChanged(kind) }
            }
        }
        // A new day makes other tasks due without anything being read.
        for name in [Notification.Name.NSCalendarDayChanged, UIApplication.significantTimeChangeNotification] {
            dayChanges.append(NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main) { _ in
                Task { @MainActor in JarvisBadges.shared.cacheChanged(.tasks) }
            })
        }
        followVerdicts()
    }

    /// Signed in and unlocked. Another sign-in starts from zero; nothing is read here.
    func configure(client: JarvisClient) {
        figures.use(account: JarvisOpeningEvidence.account)
        notes = JarvisNotesClient(client: client)
        factory = JarvisFactoryClient(client: client)
    }

    /// Access is suspended: the figures stay, and nothing is read until it is back.
    func disconnect() {
        notes = nil
        factory = nil
        changed = []
        recount?.cancel()
    }

    /// Dan signed out, so the icon is cleared at once.
    func signOut(to account: String) {
        disconnect()
        mail = nil
        figures.use(account: account)
    }

    /// On launch and each return: copies still fresh are used as they are, so nothing already read is read again.
    func reconcile() async {
        await countTasks(preferCache: false)
        await countFactory(preferCache: false)
        if let mail, !JarvisComposition.accountAccessSuspended { await mail.prepareCounts() }
    }

    /// The Home briefing's store says when its messages or their seen marks change.
    func messagesChanged(_ unseen: Int?) {
        figures.set(\.messages, to: unseen, for: figures.account)
    }

    /// The Inbox figure follows Mail's own store.
    func watch(mail store: JarvisMailStore) {
        guard mail !== store else { return }
        mail = store
        follow(store, after: nil)
    }

    private func follow(_ store: JarvisMailStore, after previous: Int?) {
        guard mail === store else { return }
        let unread = store.unreadCounts["INBOX"]
        withObservationTracking { _ = store.unreadCounts["INBOX"] } onChange: {
            Task { @MainActor in JarvisBadges.shared.follow(store, after: unread) }
        }
        figures.set(\.mail, to: unread, for: figures.account)
        // A change made in Chat or Voice dropped the count: ask Gmail once rather than keep the old one.
        if previous != nil, unread == nil, !JarvisComposition.accountAccessSuspended {
            Task { await store.loadLabels() }
        }
    }

    /// A saved verdict takes a test off the Factory's count before the server has read it.
    private func followVerdicts() {
        withObservationTracking { _ = JarvisFactoryVerdicts.shared.entries } onChange: {
            Task { @MainActor in
                JarvisBadges.shared.followVerdicts()
                JarvisBadges.shared.cacheChanged(.factory)
            }
        }
    }

    /// Writes come in bursts, so they are counted once after a short wait.
    private func cacheChanged(_ kind: JarvisRepositoryKind) {
        changed.insert(kind)
        guard recount == nil else { return }
        recount = Task {
            defer { recount = nil }
            while !changed.isEmpty {
                do { try await Task.sleep(for: .milliseconds(500)) } catch { return }
                let kinds = changed
                changed = []
                if kinds.contains(.tasks) { await countTasks(preferCache: true) }
                if kinds.contains(.factory) { await countFactory(preferCache: true) }
            }
        }
    }

    private func countTasks(preferCache: Bool) async {
        guard let notes, !JarvisComposition.accountAccessSuspended else { return }
        let repository: JarvisRepository<VaultTaskList> = await JarvisAppCache.repository(.tasks, scope: "open") {
            try await notes.fetchOpenTasks(validator: $0)
        }
        await figures.countTasks(calendar: JarvisHealthSyncWindow.calendar) {
            await Self.read(repository, preferCache: preferCache)
        }
    }

    private func countFactory(preferCache: Bool) async {
        guard let factory, !JarvisComposition.accountAccessSuspended else { return }
        await figures.countFactory(
            projects: {
                let repository: JarvisRepository<[FactoryProject]> = await JarvisAppCache.repository(
                    .factory, scope: "projects"
                ) { try await factory.fetchProjects(validator: $0) }
                return await Self.read(repository, preferCache: preferCache)
            },
            report: { projectID in
                let repository: JarvisRepository<FactoryOverview> = await JarvisAppCache.repository(
                    .factory, scope: JarvisFactoryClient.overviewCacheScope(projectID),
                    refreshTimeout: JarvisFactoryClient.readTimeout
                ) { try await factory.fetchOverview(projectId: projectID, validator: $0) }
                return await Self.read(repository, preferCache: preferCache)
            },
            answering: { JarvisFactoryVerdicts.shared.answering($0) }
        )
    }

    /// After a write the copy on the phone is taken as it is, and only a dropped one is read.
    private static func read<Value: Codable & Sendable & Equatable>(
        _ repository: JarvisRepository<Value>, preferCache: Bool
    ) async -> JarvisResolved<Value> {
        if preferCache { return await repository.cachedOrResolved() }
        return await repository.resolve()
    }

    /// The system's background refresh. Mail and Home are asked directly, since no page holds them then.
    func refreshInBackground(client: JarvisClient) async {
        guard !JarvisComposition.accountAccessSuspended else { return }
        let account = JarvisOpeningEvidence.account
        figures.use(account: account)
        if notes == nil { notes = JarvisNotesClient(client: client) }
        if factory == nil { factory = JarvisFactoryClient(client: client) }
        async let inbox = Self.inboxUnread(client: client)
        async let briefing = try? JarvisHomeBriefingClient(client: client).read()
        await countTasks(preferCache: false)
        await countFactory(preferCache: false)
        figures.set(\.mail, to: await inbox, for: account)
        if case .briefing(let read)? = await briefing {
            figures.set(\.messages, to: read.unseenCount(at: Date()), for: account)
        }
    }

    private static func inboxUnread(client: JarvisClient) async -> Int? {
        guard let accountID = try? await JarvisMailClient.status(client: client).accountId,
              let labels = try? await JarvisMailClient(client: client, accountId: accountID).labels() else { return nil }
        return labels.first { $0.id == "INBOX" }?.unread
    }
}
