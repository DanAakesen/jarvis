import Foundation
import JarvisCore
import Observation
import OSLog
import UIKit
import UserNotifications

/// Keeps the Home Screen icon and the Chat and Mail marks at what waits for Dan (#2992). It counts from the reads the
/// app already makes, asks only for what a write has dropped, and keeps the last figure when a read fails.
@MainActor
final class JarvisBadges {
    static let shared = JarvisBadges()

    let icon: JarvisBadgeIcon
    let figures: JarvisBadgeStore

    private enum Source {
        /// Asks the server for what is no longer fresh.
        case server
        /// The copy, asking only for what a write dropped.
        case dropped
        /// The phone's copy alone.
        case copy
    }

    private var notes: JarvisNotesClient?
    private var factory: JarvisFactoryClient?
    private weak var mail: JarvisMailStore?
    private var saved = Set<JarvisRepositoryKind>()
    private var dropped = Set<JarvisRepositoryKind>()
    private var recount: Task<Void, Never>?
    private var lifecycle: [NSObjectProtocol] = []
    /// No History page has been counted since the launch or the last return.
    private var awaitsChat = true
    private var chatFallback: Task<Void, Never>?

    private init() {
        let logger = Logger(subsystem: "com.danaakesen.jarvis", category: "Badges")
        let icon = JarvisBadgeIcon { total in
            let written: Bool = await withCheckedContinuation { continuation in
                UNUserNotificationCenter.current().setBadgeCount(total) { @Sendable error in
                    continuation.resume(returning: error == nil)
                }
            }
            if !written { logger.error("The icon count was not set") }
            return written
        }
        self.icon = icon
        figures = JarvisBadgeStore(account: JarvisOpeningEvidence.account) { icon.show($0) }
        Task {
            await JarvisAppCache.shared.observe([.tasks, .factory]) { change in
                Task { @MainActor in JarvisBadges.shared.cacheChanged(change) }
            }
        }
        // A new day makes other tasks due without anything being read.
        observe(.NSCalendarDayChanged) { JarvisBadges.shared.cacheChanged(.stored(.tasks)) }
        observe(UIApplication.significantTimeChangeNotification) {
            JarvisBadges.shared.cacheChanged(.stored(.tasks))
        }
        // Whatever was asked before the app came back is older than what it reads now.
        observe(UIApplication.willEnterForegroundNotification) {
            JarvisBadges.shared.figures.outdate()
            JarvisBadges.shared.awaitsChat = true
        }
        // iOS ignores a badge set before notifications were allowed, so it is written again on each return.
        observe(UIApplication.didBecomeActiveNotification) {
            JarvisBadges.shared.figures.reapply()
            Task { await JarvisApprovalNotificationCoordinator.shared.restoreBadgePermission() }
        }
        followVerdicts()
    }

    private func observe(_ name: Notification.Name, _ action: @escaping @MainActor () -> Void) {
        lifecycle.append(NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main) { _ in
            MainActor.assumeIsolated { action() }
        })
    }

    /// Signed in and unlocked. Another sign-in starts from zero; nothing is read here.
    func configure(client: JarvisClient) {
        figures.use(account: JarvisOpeningEvidence.account)
        notes = JarvisNotesClient(client: client)
        factory = JarvisFactoryClient(client: client)
        Task { await JarvisApprovalNotificationCoordinator.shared.restoreBadgePermission() }
    }

    /// Access is suspended: the figures stay, and nothing is read until it is back.
    func disconnect() {
        notes = nil
        factory = nil
        saved = []
        dropped = []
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
        readChatIfNoScreenDoes()
        await countTasks(.server)
        await countFactory(.server)
        if let mail, !JarvisComposition.accountAccessSuspended { await mail.prepareCounts() }
    }

    /// A latest History page Chat read with this sign-in.
    func chatHistory(_ page: ChatHistoryPage, account: String) {
        if account == figures.account { awaitsChat = false }
        Task { await figures.observeChat(page, for: account, from: Self.chatSource) }
    }

    /// Chat has had these rows on screen.
    func chatShown(_ messageIDs: Set<String>, account: String) {
        figures.readChat(messageIDs, for: account)
    }

    /// An alert named a reply: the background wake, the foreground banner or a tap. It counts only once History read
    /// with this sign-in holds it, so another or no sign-in counts nothing.
    func replyArrived(_ target: JarvisReplyNotificationTarget) async {
        guard !JarvisComposition.accountAccessSuspended else { return }
        figures.use(account: JarvisOpeningEvidence.account)
        await figures.chatArrived(target, from: Self.chatSource)
        await icon.settle()
    }

    /// Chat's warm-up and its screen read History themselves. Should neither have done so shortly after a launch or a
    /// return, as on Home when that read failed, it is read here, so replies without an alert are still counted.
    private func readChatIfNoScreenDoes() {
        guard awaitsChat, chatFallback == nil else { return }
        chatFallback = Task {
            defer { chatFallback = nil }
            do { try await Task.sleep(for: .seconds(5)) } catch { return }
            if awaitsChat, !JarvisComposition.accountAccessSuspended { await countChat() }
        }
    }

    private func countChat() async {
        let account = figures.account
        guard let page = await Self.history(limit: 50, before: nil, sessionID: nil) else { return }
        if account == figures.account { awaitsChat = false }
        await figures.observeChat(page, for: account, from: Self.chatSource)
    }

    private static let chatSource = JarvisChatHistorySource(
        page: { await JarvisBadges.history(limit: $0, before: $1, sessionID: $2) },
        waitingAlerts: { await JarvisApprovalNotificationCoordinator.shared.waitingReplyAlerts() })

    /// With the stored sign-in alone, as a background wake has nothing else. No sign-in or no answer gives nothing; a
    /// conversation that is gone gives an empty page.
    private static func history(limit: Int, before: String?, sessionID: String?) async -> ChatHistoryPage? {
        guard let client = try? JarvisComposition.makeClient(
            accessTokenProvider: JarvisBackgroundAccessTokenProvider(), requestTimeout: .seconds(5),
            retryPolicy: RetryPolicy(maximumRetries: 0)
        ) else { return nil }
        do {
            return try await JarvisChatClient(client: client).history(limit: limit, before: before, sessionId: sessionID)
        } catch JarvisClientError.httpStatus(404) {
            return ChatHistoryPage(messages: [])
        } catch {
            return nil
        }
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
        withObservationTracking {
            _ = store.unreadCounts["INBOX"]
            _ = store.mailbox
        } onChange: {
            Task { @MainActor in JarvisBadges.shared.follow(store, after: unread) }
        }
        let account = figures.account
        switch store.mailbox {
        case .unknown: return
        case .gone: figures.use(mailbox: nil, for: account)
        case .account(let id):
            figures.use(mailbox: id, for: account)
            figures.set(\.mail, to: unread, for: account)
            // A change made in Chat or Voice dropped the count: ask Gmail once rather than keep the old one.
            if previous != nil, unread == nil, !JarvisComposition.accountAccessSuspended {
                Task { await store.loadLabels() }
            }
        }
    }

    /// A saved verdict takes a test off the Factory's count before the server has read it.
    private func followVerdicts() {
        withObservationTracking { _ = JarvisFactoryVerdicts.shared.entries } onChange: {
            Task { @MainActor in
                JarvisBadges.shared.followVerdicts()
                JarvisBadges.shared.cacheChanged(.stored(.factory))
            }
        }
    }

    /// Writes come in bursts, so they are counted once after a short wait. Only what a write dropped is asked for; a
    /// saved read is counted from the copy, so counting never causes another read.
    private func cacheChanged(_ change: JarvisCacheChange) {
        switch change {
        case .stored(let kind): saved.insert(kind)
        case .dropped(let kind): dropped.insert(kind)
        }
        guard recount == nil else { return }
        recount = Task {
            defer { recount = nil }
            while !saved.isEmpty || !dropped.isEmpty {
                do { try await Task.sleep(for: .milliseconds(500)) } catch { return }
                let (stored, gone) = (saved, dropped)
                saved = []
                dropped = []
                if gone.contains(.tasks) || stored.contains(.tasks) {
                    await countTasks(gone.contains(.tasks) ? .dropped : .copy)
                }
                if gone.contains(.factory) || stored.contains(.factory) {
                    await countFactory(gone.contains(.factory) ? .dropped : .copy)
                }
            }
        }
    }

    private func countTasks(_ source: Source) async {
        guard let notes, !JarvisComposition.accountAccessSuspended else { return }
        let repository: JarvisRepository<VaultTaskList> = await JarvisAppCache.repository(.tasks, scope: "open") {
            try await notes.fetchOpenTasks(validator: $0)
        }
        await figures.countTasks(calendar: JarvisHealthSyncWindow.calendar, fetching: source != .copy) {
            await Self.read(repository, source)
        }
    }

    private func countFactory(_ source: Source) async {
        guard let factory, !JarvisComposition.accountAccessSuspended else { return }
        await figures.countFactory(
            fetching: source != .copy,
            projects: {
                let repository: JarvisRepository<[FactoryProject]> = await JarvisAppCache.repository(
                    .factory, scope: "projects"
                ) { try await factory.fetchProjects(validator: $0) }
                return await Self.read(repository, source)
            },
            report: { projectID in
                let repository: JarvisRepository<FactoryOverview> = await JarvisAppCache.repository(
                    .factory, scope: JarvisFactoryClient.overviewCacheScope(projectID),
                    refreshTimeout: JarvisFactoryClient.readTimeout
                ) { try await factory.fetchOverview(projectId: projectID, validator: $0) }
                return await Self.read(repository, source)
            },
            answering: { JarvisFactoryVerdicts.shared.answering($0) }
        )
    }

    private static func read<Value: Codable & Sendable & Equatable>(
        _ repository: JarvisRepository<Value>, _ source: Source
    ) async -> JarvisResolved<Value> {
        switch source {
        case .server: return await repository.resolve()
        case .dropped: return await repository.cachedOrResolved()
        case .copy: return await repository.resolve(cacheOnly: true)
        }
    }

    /// The system's background refresh. Chat, Mail and Home are asked directly, since no page holds them then. Coming
    /// back to the front outdates every answer still on its way.
    func refreshInBackground(client: JarvisClient) async {
        guard UIApplication.shared.applicationState == .background,
              !JarvisComposition.accountAccessSuspended else { return }
        figures.use(account: JarvisOpeningEvidence.account)
        if notes == nil { notes = JarvisNotesClient(client: client) }
        if factory == nil { factory = JarvisFactoryClient(client: client) }
        async let tasks: Void = countTasks(.server)
        async let delivery: Void = countFactory(.server)
        async let inbox: Void = countInbox(client: client)
        async let home: Void = countMessages(client: client)
        async let replies: Void = countChat()
        _ = await (tasks, delivery, inbox, home, replies)
        // Written again in case an earlier write was refused.
        figures.reapply()
        await icon.settle()
    }

    private func countInbox(client: JarvisClient) async {
        let ticket = figures.begin(\.mail)
        guard let status = try? await JarvisMailClient.status(client: client) else { return }
        var mailbox: String?
        var unread: Int?
        switch status.state {
        case .ready:
            guard let id = status.accountId else { return }
            mailbox = id
            do {
                let labels = try await JarvisMailClient(client: client, accountId: id).labels()
                unread = labels.first { $0.id == "INBOX" }?.unread
            } catch {
                switch (error as? JarvisMailError)?.code {
                case .accountChanged, .reconnect, .notConnected: mailbox = nil
                default: break
                }
            }
        case .reconnect, .notConnected: break
        case .unavailable: return
        }
        figures.finishMail(ticket, mailbox: mailbox, unread: unread)
    }

    private func countMessages(client: JarvisClient) async {
        let ticket = figures.begin(\.messages)
        guard case .briefing(let briefing)? = try? await JarvisHomeBriefingClient(client: client).read() else { return }
        figures.finish(ticket, with: briefing.unseenCount(at: Date()))
    }
}
