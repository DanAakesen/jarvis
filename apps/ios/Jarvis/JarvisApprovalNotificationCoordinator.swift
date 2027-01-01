import JarvisCore
import UserNotifications
import UIKit

extension Notification.Name {
    static let jarvisApprovalActionCompleted = Notification.Name("JarvisApprovalActionCompleted")
}

@MainActor
final class JarvisApprovalNotificationCoordinator: NSObject, UNUserNotificationCenterDelegate {
    static let shared = JarvisApprovalNotificationCoordinator()
    static let actionResultKey = "jarvis.lockScreenApprovalAction"

    private static let categoryID = "jarvis.approval"
    private static let proactiveCategoryID = "jarvis.proactive"
    private static let replyCategoryID = "jarvis.reply"
    private static let privateCategoryID = "jarvis.approval.private"
    private static let approveActionID = "jarvis.approval.approve"
    private static let declineActionID = "jarvis.approval.decline"
    static let requestTimeout: Duration = .seconds(8)
    /// What the Lock Screen shows for an approval when iPhone hides previews.
    private static let hiddenPreviewText = "Jarvis needs an answer"

    private let center = UNUserNotificationCenter.current()
    private var approvalsClient: JarvisApprovalsClient?
    /// The kind of each waiting change seen, so an approved one says what it changed.
    private var confirmationKinds: [String: ConfirmationActionKind] = [:]
    private var deviceToken: String?
    /// Set by the root view: whether the Chat screen is the one the owner is looking at.
    var isChatOpen = false
    /// Where a tapped proactive or reply notification goes: the unlock gate, which is the only owner of it. The gate
    /// attaches when it is created, before any unlock. A tap that arrives earlier (a cold start from the notification)
    /// waits here in memory, never in storage, with the time it was tapped, and is handed over as soon as the gate
    /// attaches unless it is older than a held item may be. A newer tap replaces an older one that was not yet handed over.
    var tapHandler: ((JarvisGateItem, Date) -> Void)? {
        didSet { deliverTap() }
    }
    private var undeliveredTap: (target: JarvisGateItem, receivedAt: Date)?
    private override init() {
        super.init()
    }

    private func tapped(_ target: JarvisGateItem) {
        undeliveredTap = (target, Date())
        deliverTap()
    }

    private func deliverTap() {
        guard let tapHandler, let tap = undeliveredTap else { return }
        undeliveredTap = nil
        guard Date().timeIntervalSince(tap.receivedAt) <= JarvisHeldLink<JarvisGateItem>.lifetime else { return }
        tapHandler(tap.target, tap.receivedAt)
    }

    func activate() {
        center.delegate = self
        registerCategory(language: Self.currentLanguage)
    }

    func configure(client: JarvisClient) {
        approvalsClient = JarvisApprovalsClient(client: client)
        activate()
    }

    private func registerCategory(language: JarvisAppLanguage) {
        center.setNotificationCategories([
            UNNotificationCategory(identifier: Self.proactiveCategoryID, actions: [], intentIdentifiers: [], options: []),
            UNNotificationCategory(identifier: Self.replyCategoryID, actions: [], intentIdentifiers: [], options: []),
            UNNotificationCategory(
                identifier: JarvisReminderAction.category,
                actions: JarvisReminderAction.Decision.allCases.map {
                    UNNotificationAction(identifier: $0.identifier, title: $0.title,
                                         options: [.authenticationRequired, .foreground])
                },
                intentIdentifiers: [],
                hiddenPreviewsBodyPlaceholder: "Jarvis reminder",
                options: []
            ),
            UNNotificationCategory(
                identifier: Self.categoryID,
                actions: [
                    UNNotificationAction(
                        identifier: Self.approveActionID,
                        title: JarvisApprovalLocalization.string(.approve, language: language),
                        options: [.authenticationRequired]
                    ),
                    UNNotificationAction(
                        identifier: Self.declineActionID,
                        title: JarvisApprovalLocalization.string(.decline, language: language),
                        options: [.authenticationRequired]
                    ),
                ],
                intentIdentifiers: [],
                hiddenPreviewsBodyPlaceholder: Self.hiddenPreviewText,
                options: []
            ),
            UNNotificationCategory(
                identifier: Self.privateCategoryID,
                actions: [],
                intentIdentifiers: [],
                hiddenPreviewsBodyPlaceholder: Self.hiddenPreviewText,
                options: []
            ),
        ])
    }

    func refresh(language: JarvisAppLanguage) async {
        registerCategory(language: language)
        guard let approvalsClient else {
            await synchronize([], language: language)
            return
        }
        do {
            let repository = await JarvisAppCache.repository(.notifications) {
                try await approvalsClient.fetchPending(validator: $0)
            }
            let resolved = await repository.resolve()
            guard resolved.error == nil, let pending = resolved.value else {
                throw resolved.error ?? JarvisApprovalsClientError.invalidResponse
            }
            await synchronize(pending.confirmations, language: language)
        } catch {
            await removeLegacyPendingNotifications()
        }
        guard let deviceToken else { return }
        let settings = await center.notificationSettings()
        guard Self.notificationsAllowed(settings.authorizationStatus) else {
            try? await approvalsClient.unregisterDeviceToken(deviceToken)
            return
        }
        try? await approvalsClient.registerDeviceToken(
            deviceToken,
            showActions: settings.showPreviewsSetting != .never,
            timeZone: TimeZone.current.identifier,
            reminderActions: true
        )
    }

    func synchronize(_ confirmations: [PendingConfirmation], language: JarvisAppLanguage) async {
        registerCategory(language: language)
        for confirmation in confirmations {
            confirmationKinds[confirmation.id] = confirmation.actionKind
        }
        let currentIDs = Set(confirmations.map(\.id))
        await removeLegacyPendingNotifications()
        let delivered = await center.deliveredNotifications().filter {
            $0.request.content.categoryIdentifier == Self.categoryID ||
                $0.request.content.categoryIdentifier == Self.privateCategoryID
        }
        let staleIDs = delivered.compactMap { notification -> String? in
            let content = notification.request.content
            let confirmationID = content.userInfo["confirmationID"] as? String
            guard let confirmationID,
                  currentIDs.contains(confirmationID),
                  notification.request.identifier != confirmationID else {
                return notification.request.identifier
            }
            return nil
        }
        center.removeDeliveredNotifications(withIdentifiers: staleIDs)
    }

    /// What iPhone has decided; asks nothing.
    func notificationAccess() async -> JarvisNotificationAccess {
        let status = (await center.notificationSettings()).authorizationStatus
        if status == .notDetermined { return .undecided }
        return Self.notificationsAllowed(status) ? .allowed : .denied
    }

    func requestAuthorizationIfNeeded() async -> Bool {
        let settings = await center.notificationSettings()
        guard settings.authorizationStatus == .notDetermined else {
            return Self.notificationsAllowed(settings.authorizationStatus)
        }
        let granted = (try? await center.requestAuthorization(options: [.alert, .sound, .badge])) == true
        // The count set before this answer was ignored.
        if granted { JarvisBadges.shared.figures.reapply() }
        return granted
    }

    func registerForRemoteNotificationsIfAuthorized() async {
        let settings = await center.notificationSettings()
        guard Self.notificationsAllowed(settings.authorizationStatus) else { return }
        UIApplication.shared.registerForRemoteNotifications()
    }

    /// For when the app becomes active: notifications switched on in iPhone Settings after an earlier refusal have
    /// no token yet. A registration already made is left alone.
    func registerForRemoteNotificationsIfTokenMissing() async {
        guard deviceToken == nil else { return }
        await registerForRemoteNotificationsIfAuthorized()
    }

    func didRegisterForRemoteNotifications(deviceToken data: Data) async {
        deviceToken = data.map { String(format: "%02x", $0) }.joined()
        await refresh(language: Self.currentLanguage)
    }

    func unregisterDeviceToken() async {
        guard let deviceToken else { return }
        try? await approvalsClient?.unregisterDeviceToken(deviceToken)
    }

    func dismissNotification(confirmationID: String) async {
        let delivered = await center.deliveredNotifications().filter {
            ($0.request.content.userInfo["confirmationID"] as? String) == confirmationID
        }
        center.removeDeliveredNotifications(withIdentifiers: delivered.map(\.request.identifier))
    }

    private func removeLegacyPendingNotifications() async {
        let pendingRequests = await center.pendingNotificationRequests()
        let pendingIDs = pendingRequests.filter {
            $0.content.categoryIdentifier == Self.categoryID ||
                $0.content.categoryIdentifier == Self.privateCategoryID
        }.map(\.identifier)
        center.removePendingNotificationRequests(withIdentifiers: pendingIDs)
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        // UserNotifications calls this off the main thread; the notice centre and chat flag are main-actor state.
        let content = notification.request.content
        let category = content.categoryIdentifier
        let startedByJarvis = content.userInfo["proactive"] as? Bool == true
        let text = content.body.isEmpty ? content.title : content.body
        Task { @MainActor in
            completionHandler(
                self.foregroundOptions(category: category, startedByJarvis: startedByJarvis, text: text)
            )
        }
    }

    private func foregroundOptions(
        category: String,
        startedByJarvis: Bool,
        text: String
    ) -> UNNotificationPresentationOptions {
        let presentation = JarvisForegroundNotificationPolicy.presentation(
            category: category,
            startedByJarvis: startedByJarvis,
            chatIsOpen: isChatOpen,
            toastHostAvailable: JarvisInAppNoticeCenter.shared.isHostAvailable,
            preferences: JarvisInAppNoticePreferences()
        )
        switch presentation {
        case .none:
            return []
        case .system:
            return [.banner, .list, .sound]
        case .toast:
            // The toast stands in for the banner; the list keeps the notification until it is read.
            guard let kind = JarvisNotificationKind(category: category), !text.isEmpty else {
                return [.banner, .list, .sound]
            }
            JarvisInAppNoticeCenter.shared.post(text: text, kind: kind)
            return [.list, .sound]
        }
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        // UserNotifications calls this off the main thread; copy the plain values here and use them on the main actor.
        let actionID = response.actionIdentifier
        let content = response.notification.request.content
        let category = content.categoryIdentifier
        let replyTarget = JarvisReplyNotificationTarget(userInfo: content.userInfo)
        let reminder = JarvisReminderAction(category: category, identifier: actionID, userInfo: content.userInfo)
        let proactiveItemID = content.userInfo["proactiveItemID"] as? String
        let calendarEventTarget = JarvisCalendarEventTarget(userInfo: content.userInfo)
        let confirmationID = content.userInfo["confirmationID"] as? String
        Task { @MainActor in
            defer { completionHandler() }
            if let reminder {
                tapped(.reminder(reminder))
                return
            }
            if actionID == UNNotificationDefaultActionIdentifier,
               category == Self.replyCategoryID,
               let target = replyTarget {
                tapped(.notification(.reply(target)))
                return
            }
            if actionID == UNNotificationDefaultActionIdentifier,
               category == Self.proactiveCategoryID,
               let calendarEventTarget {
                tapped(.notification(.calendarEvent(calendarEventTarget)))
                return
            }
            if actionID == UNNotificationDefaultActionIdentifier,
               category == Self.proactiveCategoryID || category == JarvisReminderAction.category,
               let id = proactiveItemID,
               let target = JarvisNotificationTarget(proactiveItemID: id) {
                tapped(.notification(target))
                return
            }
            guard category == Self.categoryID,
                  let decision = Self.decision(for: actionID),
                  let id = confirmationID else {
                return
            }
            guard let approvalsClient else {
                await recordActionFailure()
                return
            }

            do {
                try await approvalsClient.resolveConfirmation(id: id, decision: decision)
                if decision == .approve {
                    var userInfo: [String: Any] = ["id": id]
                    userInfo["kind"] = confirmationKinds[id]
                    NotificationCenter.default.post(name: .jarvisChangeApproved, object: nil, userInfo: userInfo)
                }
                await JarvisAppCache.invalidate(.notifications)
                UserDefaults.standard.set(decision.rawValue, forKey: Self.actionResultKey)
                await dismissNotification(confirmationID: id)
                NotificationCenter.default.post(name: .jarvisApprovalActionCompleted, object: nil)
            } catch {
                await recordActionFailure()
            }
        }
    }

    private func recordActionFailure() async {
        UserDefaults.standard.set("failed", forKey: Self.actionResultKey)
        NotificationCenter.default.post(name: .jarvisApprovalActionCompleted, object: nil)
        let language = Self.currentLanguage
        let content = UNMutableNotificationContent()
        content.title = "Jarvis"
        content.body = JarvisApprovalLocalization.string(.actionFailed, language: language)
        do {
            try await center.add(
                UNNotificationRequest(
                    identifier: "jarvis.approval.failure.\(UUID().uuidString)",
                    content: content,
                    trigger: nil
                )
            )
        } catch {
            return
        }
    }

    private static func decision(for actionID: String) -> ConfirmationDecision? {
        switch actionID {
        case approveActionID: .approve
        case declineActionID: .reject
        default: nil
        }
    }

    private static var currentLanguage: JarvisAppLanguage {
        .default
    }

    private static func notificationsAllowed(_ status: UNAuthorizationStatus) -> Bool {
        status == .authorized || status == .provisional || status == .ephemeral
    }
}
