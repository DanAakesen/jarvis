import Combine
import Foundation
import JarvisCore
import OSLog
import WatchConnectivity
import WidgetKit

@MainActor
final class WatchConnection: NSObject, ObservableObject, WCSessionDelegate {
    static let shared = WatchConnection()
    private let logger = Logger(subsystem: Bundle.main.bundleIdentifier ?? "Jarvis", category: "WatchConnection")
    @Published private(set) var reachable = false
    @Published private(set) var connecting = true
    /// The iPhone answered a request since the Watch came to the front, so it is signed in. A widget link opens only on
    /// this. A failed dashboard read, a lost connection, a sign-out and the app going to the background reset it.
    @Published private(set) var sessionConfirmed = false
    @Published private(set) var themeProfile = JarvisSharedThemeProfile.load()
    @Published private(set) var snapshot: WatchHealthSnapshot?
    @Published private(set) var dashboard: WatchDashboardSnapshot?
    var dashboardSnapshot: WatchDashboardSnapshot? { dashboard }
    @Published private(set) var dashboardError: String?
    /// Why the last health read failed, shown by the Health page; nil after a good read.
    @Published private(set) var healthError: String?
    /// Counts sign-outs. Screens that hold values of their own clear them when it changes.
    @Published private(set) var signOutGeneration = 0
    /// True from `signOut()` until a dashboard read succeeds. Read this, never the error text.
    @Published private(set) var isSignedOut = false
    /// The Home messages Dan pressed the eye for on this Watch, and which of them were not recorded.
    @Published private(set) var seenMarks = WatchSeenMarks()
    /// The Done taps the Watch holds, from the Smart Stack and the task screens.
    @Published private(set) var taskDones: [WatchTaskDoneEntry] = []
    /// Raised each time a Done is settled. Task rows read before it are not sent; screens read again.
    @Published private(set) var taskRevision = 0
    enum NotificationTap: Sendable {
        case reminder(JarvisReminderAction)
        case respond(JarvisNotificationAction, deleteFor: UUID? = nil)

        var id: String {
            switch self {
            case .reminder(let tap): tap.id
            case .respond(let action, _): action.key
            }
        }

        func request(for session: UUID) throws -> WatchRequest {
            switch self {
            case .reminder(let tap): return try .answerReminder(tap, session: session)
            case .respond(let action, let approved):
                guard approved == nil || approved == session else { throw WatchFailure.failed }
                return try .respond(to: action, session: session, confirmDelete: approved != nil)
            }
        }

        var retry: Self {
            if case .respond(let action, _) = self { return .respond(action) }
            return self
        }

        var affectsTasks: Bool {
            switch self {
            case .reminder, .respond(.undo, _): true
            default: false
            }
        }

        /// An Undo review only reads. Every other send can change something.
        var writes: Bool {
            if case .respond(.undo, nil) = self { return false }
            return true
        }
    }

    typealias NotificationReceipt = WatchNotificationQueue<NotificationTap>.Receipt
    @Published private(set) var notificationReceipt: NotificationReceipt?
    private var notifications = WatchNotificationQueue<NotificationTap>()
    private var reminderSession: UUID?
    private var foreground = UUID()
    private(set) var credentialStorageFailed = false
    var onEvent: ((WatchEvent) -> Void)?
    var onDisconnect: (() -> Void)?
    var onSignOut: (() -> Void)?
    private var pending: [UUID: CheckedContinuation<WatchReply, Error>] = [:]
    private var deadlines: [UUID: Task<Void, Never>] = [:]
    private var dashboardRefreshing = false
    private var cacheGeneration = UUID()
    private var flushing: Task<Void, Never>?
    private var taskOutcomes: [UUID: WatchTaskDoneEntry.State] = [:]
    private var disconnectTask: Task<Void, Never>?
    private var credentialRevision = WatchCredentialRevision()
    override init() {
        super.init()
        #if DEBUG
        if ProcessInfo.processInfo.arguments.contains("--watch-fixture") {
            reachable = true; connecting = false; sessionConfirmed = true
            var sample = WatchHealthSnapshot()
            sample.steps = 6420; sample.stepGoal = 8000
            sample.hourlySteps = [0, 0, 0, 0, 0, 100, 500, 600, 300, 100, 200, 400, 700, 500, 400, 300, 600, 700, 420, 600]
            sample.gym = 3; sample.gymGoal = 4; sample.runs = 1; sample.runGoal = 2
            sample.dailyKcal = 480; sample.weeklyKcal = 2860; sample.tasksToday = 3
            sample.taskSummary = JarvisTaskTodaySummary(date: JarvisInsightsDates.dayKey(Date()), dueToday: 2,
                                                        overdue: 1, completedToday: 2)
            snapshot = sample
            dashboard = WatchPreview.dashboard()
            return
        }
        #endif
        if let data = WatchSnapshotStore.appGroup()?.load(.health),
           data.count <= WatchLimits.payloadBytes,
           let cached = try? JSONDecoder().decode(WatchHealthSnapshot.self, from: data), cached.version == 1 {
            save(cached)
        }
        if let data = WatchSnapshotStore.appGroup()?.load(.dashboard),
           data.count <= WatchLimits.payloadBytes,
           let cached = try? JSONDecoder().decode(WatchDashboardSnapshot.self, from: data), cached.version == 1 {
            saveDashboard(cached)
        }
        publishTaskQueue()
        guard WCSession.isSupported() else { return }
        WCSession.default.delegate = self; WCSession.default.activate()
    }
    /// `leaving` runs once nothing but the send itself is left; if it throws, nothing is sent.
    func request(_ request: WatchRequest, waitForReadiness: Bool = true, timeout: Duration? = nil,
                 leaving: (@MainActor () throws -> Void)? = nil) async throws -> WatchReply {
        let epoch = cacheGeneration
        do {
            return try await send(request, waitForReadiness: waitForReadiness, timeout: timeout, leaving: leaving)
        } catch let failure as WatchFailure where failure == .signInRequired {
            // A sign-in failure from an earlier account (the epoch moved on) has already been handled.
            if epoch == cacheGeneration && !isSignedOut { signOut() }
            throw failure
        }
    }
    private func send(_ request: WatchRequest, waitForReadiness: Bool, timeout: Duration?,
                      leaving: (@MainActor () throws -> Void)?) async throws -> WatchReply {
        guard request.isValid else { throw WatchFailure.invalidRequest }
        #if DEBUG
        if ProcessInfo.processInfo.arguments.contains("--watch-fixture") { return try WatchPreview.reply(to: request) }
        #endif
        if waitForReadiness {
            try await waitForVoiceConnection()
        } else {
            guard WCSession.isSupported(), WCSession.default.activationState == .activated,
                  WCSession.default.isCompanionAppInstalled else { throw WatchFailure.unavailable }
            // During recovery the heartbeat is the bounded wake-up probe. Waiting for the
            // phone to advertise reachability first can leave every retry entirely local.
            guard request.action == .voiceHeartbeat || WCSession.default.isReachable else { throw WatchFailure.unavailable }
        }
        guard pending[request.id] == nil else { throw WatchFailure.busy }
        let epoch = cacheGeneration
        let data = try WatchCodec.encode(WatchWire.request(request))
        try Task.checkCancellation()
        try leaving?()
        let reply: WatchReply = try await withTaskCancellationHandler {
            try Task.checkCancellation()
            return try await withCheckedThrowingContinuation { continuation in
                pending[request.id] = continuation
                deadlines[request.id] = Task { [weak self] in
                    try? await Task.sleep(for: timeout ?? (request.action == .finishDictation ? WatchLimits.dictationWatchTimeout : .seconds(25)))
                    guard !Task.isCancelled else { return }
                    self?.complete(request.id, .failure(WatchFailure.unavailable))
                }
                WCSession.default.sendMessageData(data, replyHandler: { [weak self] data in
                    Task { @MainActor in
                        guard data.count < WatchLimits.wireBytes,
                              let reply = try? JSONDecoder().decode(WatchReply.self, from: data), reply.id == request.id, reply.version == 1,
                              (reply.data?.count ?? 0) <= WatchLimits.payloadBytes else {
                            self?.complete(request.id, .failure(WatchFailure.failed)); return
                        }
                        if let failure = reply.failure {
                            self?.complete(request.id, .failure(failure))
                        }
                        else if let taskError = reply.taskError { self?.complete(request.id, .failure(taskError)) }
                        else { self?.complete(request.id, .success(reply)) }
                    }
                }, errorHandler: { [weak self] _ in
                    Task { @MainActor in self?.complete(request.id, .failure(WatchFailure.unavailable)) }
                })
            }
        } onCancel: {
            Task { @MainActor in self.complete(request.id, .failure(CancellationError())) }
        }
        try Task.checkCancellation()
        guard epoch == cacheGeneration else { throw WatchFailure.signInRequired }
        return reply
    }
    func sendVoiceAudio(_ request: WatchRequest, completion: @escaping @MainActor (Result<Void, Error>) -> Void) {
        guard request.action == .audio, request.isValid else { completion(.failure(WatchFailure.invalidRequest)); return }
        #if DEBUG
        if ProcessInfo.processInfo.arguments.contains("--watch-fixture") {
            do { _ = try WatchPreview.reply(to: request); completion(.success(())) }
            catch { completion(.failure(error)) }
            return
        }
        #endif
        guard WCSession.isSupported(), WCSession.default.activationState == .activated,
              WCSession.default.isReachable else { completion(.failure(WatchFailure.unavailable)); return }
        guard let data = try? WatchCodec.encode(WatchWire.request(request)) else { completion(.failure(WatchFailure.invalidRequest)); return }
        let epoch = cacheGeneration
        WCSession.default.sendMessageData(data, replyHandler: { [weak self] data in
            Task { @MainActor in
                guard let self, self.cacheGeneration == epoch else { completion(.failure(WatchFailure.signInRequired)); return }
                guard data.count < WatchLimits.wireBytes,
                      let reply = try? JSONDecoder().decode(WatchReply.self, from: data),
                      reply.id == request.id, reply.version == 1 else { completion(.failure(WatchFailure.failed)); return }
                if let failure = reply.failure {
                    if failure == .signInRequired && !self.isSignedOut { self.signOut() }
                    completion(.failure(failure))
                } else { completion(.success(())) }
            }
        }, errorHandler: { _ in
            Task { @MainActor in completion(.failure(WatchFailure.unavailable)) }
        })
    }
    func waitForVoiceConnection(timeout: TimeInterval = 3) async throws {
        #if DEBUG
        if ProcessInfo.processInfo.arguments.contains("--watch-fixture") { return }
        #endif
        guard WCSession.isSupported() else { throw WatchFailure.unavailable }
        let session = WCSession.default
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            try Task.checkCancellation()
            if session.activationState == .notActivated { session.activate() }
            if session.activationState == .activated {
                guard session.isCompanionAppInstalled else { throw WatchFailure.unavailable }
                if session.isReachable {
                    if !reachable { updateReachability() }
                    return
                }
            }
            try await Task.sleep(for: .milliseconds(100))
        }
        logger.error("iPhone not reachable after \(Int(timeout)) s: activation=\(session.activationState.rawValue) companionInstalled=\(session.isCompanionAppInstalled) reachable=\(session.isReachable)")
        throw WatchFailure.unavailable
    }
    func load<T: Decodable>(_ action: WatchAction, id: String? = nil, as type: T.Type = T.self) async throws -> T {
        let reply = try await request(.init(action: action, itemID: id))
        guard let data = reply.data else { throw WatchFailure.failed }
        return try JSONDecoder().decode(T.self, from: data)
    }
    func refresh() async {
        #if DEBUG
        if ProcessInfo.processInfo.arguments.contains("--watch-fixture") { return }
        #endif
        guard reachable else { return }
        async let health: Void = refreshHealth()
        async let dashboard: Void = refreshDashboard()
        _ = await (health, dashboard)
        await flushTaskQueue()
    }
    /// A Done from a task row read at `revision`, with what it came to. Nil when a send settled since that read, so the
    /// row is out of date and nothing was recorded.
    func completeTask(_ task: VaultTask, readAt revision: Int) async -> WatchTaskDoneEntry.State? {
        guard !isSignedOut, let queue = WatchTaskDoneQueue.appGroup(),
              let entry = try? queue.enqueue(task, readAt: revision) else { return nil }
        // Shown as waiting at once, also while an earlier send still holds the line.
        publishTaskQueue()
        await flushTaskQueue()
        return taskOutcomes.removeValue(forKey: entry.requestID) ?? .queued
    }
    /// The list's messages about taps that did not complete, once Dan has seen them.
    func dismissTaskDones(_ taskIDs: [String]) {
        guard let queue = WatchTaskDoneQueue.appGroup(), !taskIDs.isEmpty else { return }
        taskIDs.forEach(queue.dismiss)
        publishTaskQueue()
        WidgetCenter.shared.reloadAllTimelines()
    }
    /// Sends the Done taps the Watch holds. Calls run one after another, each in its own task: the wrist going down must
    /// not drop the answer to a tap that cannot be sent again.
    func flushTaskQueue() async {
        let previous = flushing
        let next = Task {
            await previous?.value
            await sendTaskQueue()
        }
        flushing = next
        await next.value
    }
    private func sendTaskQueue() async {
        publishTaskQueue()
        // A tap is only sent for a sign-in the iPhone has just confirmed; `refresh()` sends it once it has.
        guard reachable, sessionConfirmed, !isSignedOut, let queue = WatchTaskDoneQueue.appGroup() else { return }
        let epoch = cacheGeneration
        var settled = false
        await queue.flush(isCurrent: { epoch == self.cacheGeneration }, send: { request, leaving in
            try await self.request(request) {
                // A sign-out while the link woke cleared the queue: the earlier account's tap is not sent.
                guard epoch == self.cacheGeneration else { throw WatchFailure.signInRequired }
                try leaving()
                self.publishTaskQueue()
                WidgetCenter.shared.reloadAllTimelines()
            }
        }, settled: { entry in
            self.taskOutcomes[entry.requestID] = entry.state
            if entry.state != .queued { settled = true }
            if entry.state == .confirmed { self.removeFromPreview(entry.id) }
            self.publishTaskQueue()
            WidgetCenter.shared.reloadAllTimelines()
        })
        // Whatever the answer: the next card must come from what the server holds now.
        if settled, epoch == cacheGeneration {
            async let health: Void = refreshHealth()
            async let dashboard: Void = refreshDashboard()
            _ = await (health, dashboard)
        }
    }
    private func publishTaskQueue() {
        let queue = WatchTaskDoneQueue.appGroup()
        let dones = queue?.entries() ?? []
        let revision = queue?.revision ?? 0
        if dones != taskDones { taskDones = dones }
        if revision != taskRevision { taskRevision = revision }
    }
    private func removeFromPreview(_ taskID: String) {
        guard var value = dashboard, let list = value.todayTasks, list.tasks.contains(where: { $0.id == taskID }) else { return }
        value.todayTasks = .init(tasks: list.tasks.filter { $0.id != taskID }, totalCount: max(0, list.totalCount - 1))
        saveDashboard(value)
    }
    /// The eye on a Home message (#2690), for exactly the revision drawn. The system delivers the receipt, also later;
    /// until the briefing says seen or the iPhone gives it up, the message reads as waiting.
    func sendSeen(_ receipt: JarvisHomeSeenReceipt) {
        #if DEBUG
        if ProcessInfo.processInfo.arguments.contains("--watch-fixture") { seenMarks.press(receipt); return }
        #endif
        guard !isSignedOut else { return }
        let info = receipt.userInfo
        guard WCSession.isSupported(), WCSession.default.activationState == .activated, !info.isEmpty else {
            seenMarks.notRecorded(receipt)
            return
        }
        seenMarks.press(receipt)
        WCSession.default.transferUserInfo(info)
    }
    /// A receipt the system could not deliver: the eye is offered again.
    nonisolated func session(_ session: WCSession, didFinish userInfoTransfer: WCSessionUserInfoTransfer, error: Error?) {
        guard error != nil, let receipt = JarvisHomeSeenReceipt(userInfo: userInfoTransfer.userInfo) else { return }
        Task { @MainActor in self.seenNotRecorded(receipt) }
    }
    /// The iPhone will not record it: the eye is offered again.
    nonisolated func session(_ session: WCSession, didReceiveUserInfo userInfo: [String: Any]) {
        guard let receipt = JarvisHomeSeenReceipt(notRecordedUserInfo: userInfo) else { return }
        Task { @MainActor in self.seenNotRecorded(receipt) }
    }
    private func seenNotRecorded(_ receipt: JarvisHomeSeenReceipt) {
        if !isSignedOut { seenMarks.notRecorded(receipt) }
    }
    func maintainConnection() async {
        #if DEBUG
        if ProcessInfo.processInfo.arguments.contains("--watch-fixture") { return }
        #endif
        guard WCSession.isSupported() else { connecting = false; return }
        connecting = !reachable
        var first = true
        while !Task.isCancelled {
            if WCSession.default.activationState == .notActivated { WCSession.default.activate() }
            let current = WCSession.default.activationState == .activated && WCSession.default.isReachable
            if current != reachable { updateReachability() }
            if reachable && (first || dashboardError != nil || dashboard?.isCurrent(at: Date()) != true || snapshot?.isCurrent(at: Date()) != true ||
                             WatchTaskDoneQueue.appGroup()?.previewIsStale == true) {
                await refresh()
            } else if reachable && snapshot?.trainingIncomplete == true {
                // Ask again until the iPhone can read Apple Health and its uploaded rows.
                await refreshHealth()
            }
            await flushTaskQueue()
            first = false
            do { try await Task.sleep(for: .seconds(15)) } catch { return }
            connecting = false
        }
    }
    func refreshHealth() async {
        let epoch = cacheGeneration
        do {
            let value: WatchHealthSnapshot = try await load(.snapshot)
            guard epoch == cacheGeneration else { return }
            save(value)
            healthError = nil
        } catch {
            guard epoch == cacheGeneration, !isSignedOut else { return }
            healthError = (error as? WatchFailure)?.message ?? WatchFailure.failed.message
        }
    }
    /// One live check can serve several taps. A Watch previously told to sign out must check again.
    private var confirmedAccount: UUID? { !isSignedOut && sessionConfirmed ? reminderSession : nil }

    func receiveNotification(_ tap: NotificationTap, receivedAt: Date = Date(), label: String? = nil,
                             session: UUID? = nil, unconfirmed: Bool = false) {
        guard notifications.enqueue(tap, key: tap.id, retry: tap.retry, receivedAt: receivedAt,
                                    session: session ?? reminderSession, label: label,
                                    unconfirmed: unconfirmed) else { return }
        if confirmedAccount != nil { deliverNotification() }
        else { Task { await refreshDashboard() } }
    }

    private func showNotification() {
        guard notificationReceipt == nil, let next = notifications.receipts.first else { return }
        notificationReceipt = next
    }

    func dismissNotification(_ id: UUID) {
        guard notificationReceipt?.id == id else { return }
        notifications.dismiss(id)
        notificationReceipt = nil
        // Let SwiftUI dismiss the previous alert before presenting the next one.
        Task { await Task.yield(); showNotification() }
    }

    func notificationTitle(_ receipt: NotificationReceipt?) -> String {
        receipt?.title(confirmed: confirmedAccount) ?? "Notification"
    }

    private func deliverNotification() {
        let session = confirmedAccount
        guard let item = notifications.next(confirmed: session, now: Date()), let session else {
            showNotification()
            return
        }
        let tap = item.tap
        let epoch = cacheGeneration
        let wake = foreground
        Task {
            let dispatched: Bool
            do {
                let reply = try await request(tap.request(for: session), leaving: {
                    guard self.cacheGeneration == epoch, self.foreground == wake else { throw CancellationError() }
                    try self.notifications.leaving(item, confirmed: self.confirmedAccount, now: Date())
                })
                guard let data = reply.data, epoch == cacheGeneration, reminderSession == session else {
                    throw WatchFailure.failed
                }
                switch tap {
                case .reminder:
                    let result = try JSONDecoder().decode(JarvisReminderOutcome.self, from: data)
                    dispatched = notifications.finish(item, message: result.message, retry: result.canRetry,
                                                     showTasks: result.shouldOpenTasks, unconfirmed: !result.isSettled)
                case .respond(let action, let approved):
                    let result = try JSONDecoder().decode(JarvisNotificationResult.self, from: data)
                    if case .undoPreview(let title) = result, case .undo = action, approved == nil {
                        if wake == foreground, confirmedAccount == session {
                            _ = notifications.finish(item, message: "Delete this task to undo its creation?\n" + title,
                                                     confirmDelete: .respond(action, deleteFor: session))
                        } else {
                            _ = notifications.finish(item, message: "Task not deleted.", retry: true)
                        }
                        showNotification()
                        deliverNotification()
                        return
                    }
                    // A Retry whose read-back failed keeps its button. Checking again never repeats a saved change.
                    dispatched = notifications.finish(
                        item, message: result.message,
                        retry: result.canRetry || (item.unconfirmed && result == .unverified),
                        unconfirmed: !result.isSettled && (item.unconfirmed || tap.writes))
                }
            } catch {
                guard epoch == cacheGeneration else { return }
                dispatched = notifications.finish(item, message: "Couldn’t confirm the result. Check Jarvis on your iPhone.",
                                                 retry: session == reminderSession,
                                                 unconfirmed: item.unconfirmed || tap.writes)
            }
            showNotification()
            if dispatched, tap.affectsTasks {
                // A lost response can also mean the task changed. Invalidate rows before asking for a new preview.
                WatchTaskDoneQueue.appGroup()?.invalidateTaskRows()
                publishTaskQueue()
                await refreshDashboard()
            }
            deliverNotification()
        }
    }

    func refreshDashboard() async {
        guard !dashboardRefreshing else { return }
        dashboardRefreshing = true
        defer { dashboardRefreshing = false; deliverNotification() }
        let epoch = cacheGeneration
        do {
            let revision = WatchTaskDoneQueue.appGroup()?.revision ?? 0
            let reply = try await request(.init(action: .dashboard))
            guard let data = reply.data else { throw WatchFailure.failed }
            let value = try JSONDecoder().decode(WatchDashboardSnapshot.self, from: data)
            guard epoch == cacheGeneration else { return }
            reminderSession = reply.reminderSession
            notifications.confirmed(reminderSession)
            notificationReceipt = notifications.receipts.first
            // Only a preview asked for after the last send may offer Done again.
            if value.todayTasks != nil { WatchTaskDoneQueue.appGroup()?.previewRead(at: revision) }
            saveDashboard(value)
            dashboardError = nil
            // Only a dashboard read proves the iPhone's backend session: other replies (health, voice, dictation) can be
            // answered from the iPhone alone. Nothing else sets sessionConfirmed or clears isSignedOut.
            sessionConfirmed = true
            isSignedOut = false
        } catch {
            sessionConfirmed = false
            guard epoch == cacheGeneration else { return }
            // signOut() already ran for a sign-in failure; any other failed attempt tells nothing while signed out.
            if isSignedOut || (error as? WatchFailure) == .signInRequired { return }
            dashboardError = (error as? WatchFailure)?.message ?? WatchFailure.failed.message
        }
    }
    /// Asks the iPhone whether the session is good again, so a page leaves "Signed out" as soon as the iPhone signs in.
    func recheckSession() async {
        await refreshDashboard()
    }
    /// The Watch left the front: whether the iPhone is still signed in must be read again before a link may open.
    func sessionNeedsRecheck() {
        sessionConfirmed = false
        foreground = UUID()
        notifications.background()
        notificationReceipt = notifications.receipts.first
    }
    func loadAgenda(offset: Int = 0) async throws -> WatchAgendaPage {
        try await page(.agenda, options: .init(offset: offset))
    }
    func loadTasks(offset: Int = 0) async throws -> WatchTaskPage {
        try await page(.tasks, options: .init(offset: offset))
    }
    func loadTask(id: String) async throws -> VaultTask? {
        try await load(.tasks, id: id)
    }
    func loadNotes(offset: Int = 0) async throws -> WatchNotesPage {
        try await page(.notes, options: .init(offset: offset))
    }
    func loadNote(path: String, offset: Int = 0, revision: String? = nil) async throws -> WatchNoteDetail {
        try await page(.note, text: path, options: .init(offset: offset, revision: revision))
    }
    private func page<T: Decodable>(_ action: WatchAction, text: String? = nil, options: WatchPageRequest) async throws -> T {
        let reply = try await request(.init(action: action, text: text, data: try JSONEncoder().encode(options)))
        guard let data = reply.data else { throw WatchFailure.failed }
        return try JSONDecoder().decode(T.self, from: data)
    }
    private func complete(_ id: UUID, _ result: Result<WatchReply, Error>) {
        deadlines.removeValue(forKey: id)?.cancel()
        pending.removeValue(forKey: id)?.resume(with: result)
    }
    private func save(_ incoming: WatchHealthSnapshot) {
        guard incoming.version == 1 else { return }
        var value = incoming
        if let old = snapshot {
            guard old.accepts(incoming) else { return }
            value = incoming.retaining(old)
        }
        value.newestReadAt = max(incoming.newestReadAt ?? incoming.generatedAt, incoming.generatedAt)
        persist(value)
        WidgetCenter.shared.reloadAllTimelines()
    }
    private func persist(_ value: WatchHealthSnapshot) {
        snapshot = value
        do {
            guard let store = WatchSnapshotStore.appGroup() else { throw WatchFailure.failed }
            try store.save(JSONEncoder().encode(value), kind: .health)
        } catch { NSLog("Watch health snapshot could not be saved.") }
    }
    /// Steps measured on the Watch itself. Only the steps complication is reloaded, to stay within the reload budget.
    /// Without a cached snapshot (signed out or never paired) readings are skipped, and so are readings that began
    /// before a sign-out.
    var cacheEpoch: UUID { cacheGeneration }
    var acceptsStepsReadings: Bool { snapshot != nil }
    func applyStepsReading(_ reading: WatchStepsReading, epoch: UUID) {
        #if DEBUG
        if ProcessInfo.processInfo.arguments.contains("--watch-fixture") { return }
        #endif
        guard epoch == cacheGeneration,
              let updated = WatchHealthSnapshot.applying(reading, to: snapshot), updated != snapshot else { return }
        persist(updated)
        WidgetCenter.shared.reloadTimelines(ofKind: WatchComplicationKind.today)
        WidgetCenter.shared.reloadTimelines(ofKind: WatchComplicationKind.healthCard)
    }
    private func saveDashboard(_ incoming: WatchDashboardSnapshot) {
        guard incoming.version == 1 else { return }
        var value = incoming
        if let old = dashboard {
            let empty = old.agenda == nil && old.bodyFat == nil && old.todayTasks == nil &&
                old.upcomingTasks == nil && old.notes == nil && old.composition == nil
            guard empty || incoming.generatedAt >= old.generatedAt else { return }
            var retained = false
            if value.agenda == nil, let v = old.agenda { value.agenda = v; retained = true }
            if value.bodyFat == nil, let v = old.bodyFat { value.bodyFat = v; retained = true }
            if value.todayTasks == nil, let v = old.todayTasks { value.todayTasks = v; retained = true }
            if value.upcomingTasks == nil, let v = old.upcomingTasks { value.upcomingTasks = v; retained = true }
            if value.notes == nil, let v = old.notes { value.notes = v; retained = true }
            // Carries its own read time; yesterday's events never go on today's ring.
            if value.composition == nil { value.composition = old.composition }
            if value.dayEvents == nil, value.dayStart == old.dayStart { value.dayEvents = old.dayEvents }
            // The Home briefing is replaced, never kept longer than the iPhone says: the copy handed over last wins.
            value.homeBriefing = WatchHomeBriefing.newer(incoming.homeBriefing, old.homeBriefing)
            if retained { value.generatedAt = old.generatedAt }
        }
        guard let bounded = try? value.bounded(), let data = try? JSONEncoder().encode(bounded),
              data.count <= WatchLimits.payloadBytes else {
            NSLog("Watch dashboard snapshot could not be encoded.")
            return
        }
        value = bounded
        dashboard = value
        do {
            guard let store = WatchSnapshotStore.appGroup() else { throw WatchFailure.failed }
            try store.save(data, kind: .dashboard)
        } catch { NSLog("Watch dashboard snapshot could not be saved.") }
        WidgetCenter.shared.reloadAllTimelines()
    }
    /// The one place an account signing out is handled, whether the iPhone said so (cleared credentials) or answered
    /// `signInRequired`. Call it, never clear a part of this by hand. It fails requests in flight, then drops every
    /// cached value, the drafts on disk and the shared snapshots, and publishes `isSignedOut`. Drafts are also refused
    /// by their writers while signed out, because a failed request resumes after this returns.
    func signOut() {
        notifications.signOut()
        notificationReceipt = notifications.receipts.first
        reminderSession = nil
        cacheGeneration = UUID()
        isSignedOut = true
        sessionConfirmed = false
        dashboardError = WatchFailure.signInRequired.message
        healthError = nil
        for id in Array(pending.keys) { complete(id, .failure(WatchFailure.signInRequired)) }
        WatchLocalDrafts.discardAll()
        WatchDirectDictation.clear()
        onSignOut?()
        snapshot = nil; dashboard = nil; seenMarks = .init()
        WatchSnapshotStore.appGroup()?.clear()
        WatchTaskDoneQueue.appGroup()?.clear()
        taskOutcomes = [:]
        publishTaskQueue()
        JarvisSharedThemeProfile.clear()
        themeProfile = .init()
        signOutGeneration += 1
        WidgetCenter.shared.reloadAllTimelines()
    }
    private func updateReachability() {
        let wasReachable = reachable
        reachable = WCSession.default.activationState == .activated && WCSession.default.isReachable
        if reachable != wasReachable {
            logger.info("Reachability changed: reachable=\(self.reachable) activation=\(WCSession.default.activationState.rawValue)")
        }
        if reachable { connecting = false } else { sessionConfirmed = false }
        UserDefaults(suiteName: "group.com.danaakesen.jarvis")?.set(reachable, forKey: "watch.reachable")
        WidgetCenter.shared.reloadAllTimelines()
        if reachable {
            disconnectTask?.cancel(); disconnectTask = nil
        } else if wasReachable {
            disconnectTask?.cancel()
            disconnectTask = Task { [weak self] in
                try? await Task.sleep(for: .seconds(3))
                guard !Task.isCancelled, let self, !self.reachable else { return }
                // Requests retain their own reply/error/deadline; never resend an uncertain mutation.
                self.onDisconnect?()
            }
        }
    }
    nonisolated func session(_ session: WCSession, activationDidCompleteWith activationState: WCSessionActivationState, error: Error?) {
        let context = session.receivedApplicationContext
        Task { @MainActor in
            self.receivePalette(context)
            self.receiveCredentials(context)
            self.updateReachability(); await self.refresh()
        }
    }
    nonisolated func sessionReachabilityDidChange(_ session: WCSession) {
        Task { @MainActor in self.updateReachability(); if self.reachable { await self.refresh() } }
    }
    nonisolated func session(_ session: WCSession, didReceiveMessageData messageData: Data) {
        guard case .event(let event) = try? JSONDecoder().decode(WatchWire.self, from: messageData), event.version == 2 else { return }
        DispatchQueue.main.async { self.onEvent?(event) }
    }
    nonisolated func session(_ session: WCSession, didReceiveMessage message: [String: Any]) {
        Task { @MainActor in self.receiveCredentials(message) }
    }
    private func receivePalette(_ context: [String: Any]) {
        var profileChanged = false
        if let data = context["themeProfile"] as? Data,
           let profile = try? JSONDecoder().decode(JarvisThemeProfile.self, from: data),
           profile != themeProfile {
            JarvisSharedThemeProfile.save(profile)
            themeProfile = profile
            profileChanged = true
        }
        if let values = context["surfaceMaterial"] as? [String: Int] {
            let colors = context["appearancePalette"] as? [String: String]
            JarvisMaterialPreferences.shared.apply(JarvisMaterialSettings(values,
                glow: JarvisCardGlow(rawValue: colors?["cardGlow"] ?? "") ?? .primary,
                customHex: colors?["customGlow"] ?? JarvisPalette.defaultPrimaryHex))
        }
        guard let colors = context["appearancePalette"] as? [String: String],
              let primary = colors["primary"], let secondary = colors["secondary"] else {
            if profileChanged { WidgetCenter.shared.reloadAllTimelines() }
            return
        }
        let palette = JarvisPalette.shared
        let theme = colors["theme"].flatMap(JarvisThemeID.init(rawValue:))
        let paletteChanged = primary != palette.primaryHex || secondary != palette.secondaryHex || theme != palette.theme
        if paletteChanged { palette.set(primaryHex: primary, secondaryHex: secondary, theme: theme) }
        if paletteChanged || profileChanged { WidgetCenter.shared.reloadAllTimelines() }
    }

    @discardableResult
    private func receiveCredentials(_ context: [String: Any]) -> Bool {
        guard credentialRevision.accept(context["credentialRevision"] as? Double, isEmpty: context.isEmpty) else { return false }
        if context.isEmpty || context["clearCredentials"] as? Bool == true {
            signOut()
            return true
        } else if let data = context["dictationCredential"] as? Data {
            do { try WatchDirectDictation.store(data); credentialStorageFailed = false }
            catch { credentialStorageFailed = true }
        }
        return false
    }
    nonisolated func session(_ session: WCSession, didReceiveMessageData messageData: Data, replyHandler: @escaping (Data) -> Void) {
        guard case .event(let event) = try? JSONDecoder().decode(WatchWire.self, from: messageData), event.version == 2 else { replyHandler(Data()); return }
        DispatchQueue.main.async { self.onEvent?(event); replyHandler(Data([1])) }
    }
    nonisolated func session(_ session: WCSession, didReceiveApplicationContext applicationContext: [String: Any]) {
        let data = applicationContext["health"] as? Data
        let dashboardData = applicationContext["dashboard"] as? Data
        let voiceData = applicationContext["voice"] as? Data
        Task { @MainActor in
            self.receivePalette(applicationContext)
            if self.receiveCredentials(applicationContext) { return }
            if let data = voiceData, data.count <= WatchLimits.payloadBytes,
               let event = try? JSONDecoder().decode(WatchEvent.self, from: data),
               event.version == 2, event.kind == .voiceState,
               ["Ended", "End failed", "Audio connection unavailable"].contains(event.text ?? "") {
                self.onEvent?(event)
            }
            if let data, data.count <= WatchLimits.payloadBytes,
               let value = try? JSONDecoder().decode(WatchHealthSnapshot.self, from: data) { self.save(value) }
            if let dashboardData, dashboardData.count <= WatchLimits.payloadBytes,
               let value = try? JSONDecoder().decode(WatchDashboardSnapshot.self, from: dashboardData) {
                self.saveDashboard(value)
            }
        }
    }
}
