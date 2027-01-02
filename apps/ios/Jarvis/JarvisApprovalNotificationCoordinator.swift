import JarvisCore
import Observation
import UserNotifications
import UIKit

extension Notification.Name {
    static let jarvisApprovalActionCompleted = Notification.Name("JarvisApprovalActionCompleted")
}

/// Only delivery choices live on this installation. The APNs registration is the server's copy.
@MainActor @Observable
final class JarvisPushPreferences {
    static let shared = JarvisPushPreferences()
    private static let key = "jarvis.push.enabledKinds"
    private(set) var enabled: Set<JarvisPushKind>
    var supported: Bool?
    var waiting = false
    var failed = false

    private init() {
        let saved = UserDefaults.standard.stringArray(forKey: Self.key)
        enabled = Set(saved?.compactMap(JarvisPushKind.init(rawValue:)) ?? JarvisPushKind.allCases)
    }

    func set(_ kind: JarvisPushKind, enabled value: Bool) {
        if value { enabled.insert(kind) } else { enabled.remove(kind) }
        UserDefaults.standard.set(enabled.map(\.rawValue), forKey: Self.key)
        waiting = true
        failed = false
        Task { await JarvisApprovalNotificationCoordinator.shared.syncRegistration() }
    }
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
    /// A device token whose removal the server has not confirmed.
    private var unremovedToken: String?
    private var registrationWriter: Task<Void, Never>?
    /// Set by the root view: whether the Chat screen is the one the owner is looking at.
    var isChatOpen = false
    /// Before cold-start attachment the gate is still loading. Preserve each action and its original deadline.
    var tapHandler: ((JarvisNotificationTap) -> Void)? {
        didSet {
            guard let tapHandler else { return }
            for outcome in earlyTaps.accessChanged(.open, now: Date()) {
                switch outcome {
                case .open(let tap), .dropped(let tap): tapHandler(tap)
                case .held, .nothing: break
                }
            }
        }
    }
    private var earlyTaps = JarvisNotificationGate()
    private override init() {
        super.init()
    }

    private func tapped(_ target: JarvisGateItem, at date: Date = Date(), label: String = "") {
        let tap = JarvisNotificationTap(target, account: JarvisOpeningMemory().account, date: date, label: label)
        if let tapHandler { tapHandler(tap) }
        else { _ = earlyTaps.receive(tap, access: .authenticating, now: date) }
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
        let approve = UNNotificationAction(identifier: Self.approveActionID,
            title: JarvisApprovalLocalization.string(.approve, language: language), options: [.authenticationRequired])
        let decline = UNNotificationAction(identifier: Self.declineActionID,
            title: JarvisApprovalLocalization.string(.decline, language: language), options: [.authenticationRequired])
        let change = UNTextInputNotificationAction(identifier: JarvisNotificationAction.changeID, title: "Change it",
            options: [.authenticationRequired, .foreground], textInputButtonTitle: "Send", textInputPlaceholder: "What should change?")
        let answer = UNTextInputNotificationAction(identifier: JarvisNotificationAction.answerID, title: "Answer",
            options: [.authenticationRequired, .foreground], textInputButtonTitle: "Send", textInputPlaceholder: "Your answer")
        let undo = UNNotificationAction(identifier: JarvisNotificationAction.undoID, title: "Undo",
            options: [.authenticationRequired, .foreground])
        center.setNotificationCategories([
            UNNotificationCategory(identifier: Self.proactiveCategoryID, actions: [], intentIdentifiers: [], options: []),
            UNNotificationCategory(identifier: Self.replyCategoryID, actions: [], intentIdentifiers: [], options: []),
            UNNotificationCategory(identifier: JarvisNotificationAction.question, actions: [answer], intentIdentifiers: [],
                                   hiddenPreviewsBodyPlaceholder: Self.hiddenPreviewText, options: []),
            UNNotificationCategory(identifier: JarvisNotificationAction.done, actions: [undo], intentIdentifiers: [],
                                   hiddenPreviewsBodyPlaceholder: "Jarvis update", options: []),
            UNNotificationCategory(identifier: JarvisNotificationAction.editable, actions: [approve, change, decline],
                                   intentIdentifiers: [], hiddenPreviewsBodyPlaceholder: Self.hiddenPreviewText, options: []),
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
                actions: [approve, decline],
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
            JarvisPushPreferences.shared.supported = pending.notificationActions == true
            await synchronize(pending.confirmations, language: language, questions: pending.questions ?? [])
        } catch {
            await removeLegacyPendingNotifications()
        }
        await syncRegistration()
    }

    /// Serialize successive switches with token refreshes. A slow previous request must not overwrite the latest choice.
    func syncRegistration() async {
        let previous = registrationWriter
        let next = Task { [weak self] in
            await previous?.value
            guard let self else { return }
            await writeRegistration()
        }
        registrationWriter = next
        await next.value
    }

    private func writeRegistration() async {
        let preferences = JarvisPushPreferences.shared
        guard let deviceToken, let approvalsClient, !JarvisComposition.accountAccessSuspended else { return }
        let settings = await center.notificationSettings()
        guard self.deviceToken == deviceToken, !JarvisComposition.accountAccessSuspended else { return }
        guard Self.notificationsAllowed(settings.authorizationStatus) else {
            try? await approvalsClient.unregisterDeviceToken(deviceToken)
            return
        }
        let enabled = preferences.enabled
        do {
            let supported = try await approvalsClient.registerNotificationChoices(
                deviceToken, showActions: settings.showPreviewsSetting != .never,
                timeZone: TimeZone.current.identifier, enabled: enabled, supported: preferences.supported
            )
            if self.deviceToken == deviceToken && preferences.enabled == enabled && !JarvisComposition.accountAccessSuspended {
                if preferences.supported == nil { preferences.supported = supported }
                preferences.waiting = false
                preferences.failed = false
            }
        } catch { preferences.failed = true }
    }

    func synchronize(_ confirmations: [PendingConfirmation], language: JarvisAppLanguage,
                     questions: [JarvisNotificationQuestion]? = nil) async {
        registerCategory(language: language)
        for confirmation in confirmations {
            confirmationKinds[confirmation.id] = confirmation.actionKind
        }
        let currentIDs = Set(confirmations.map(\.id))
        let questionIDs = questions.map { Set($0.map(\.id)) }
        await removeLegacyPendingNotifications()
        let delivered = await center.deliveredNotifications().filter {
            $0.request.content.categoryIdentifier == Self.categoryID ||
                $0.request.content.categoryIdentifier == JarvisNotificationAction.editable ||
                (questionIDs != nil && $0.request.content.categoryIdentifier == JarvisNotificationAction.question) ||
                $0.request.content.categoryIdentifier == Self.privateCategoryID
        }
        let staleIDs = delivered.compactMap { notification -> String? in
            let content = notification.request.content
            if content.categoryIdentifier == JarvisNotificationAction.question {
                guard let id = content.userInfo["questionID"] as? String, questionIDs?.contains(id) == true else {
                    return notification.request.identifier
                }
                return nil
            }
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

    /// The replies whose alerts still wait in Notification Center; only their IDs and delivery times are read.
    func waitingReplyAlerts() async -> [JarvisWaitingReply] {
        await center.deliveredNotifications().compactMap { notification in
            JarvisReplyNotificationTarget.alert(notification.request.content.userInfo)
                .map { JarvisWaitingReply($0, deliveredAt: notification.date) }
        }
    }

    /// A permission given before Jarvis asked for the icon count has no badge switch. Asking again for it adds it and
    /// never shows the question, as iPhone has already been answered.
    func restoreBadgePermission() async {
        let settings = await center.notificationSettings()
        guard settings.authorizationStatus == .authorized, settings.badgeSetting == .notSupported else { return }
        _ = try? await center.requestAuthorization(options: [.alert, .sound, .badge])
        JarvisBadges.shared.figures.reapply()
    }

    /// Allowed to notify, but iPhone does not put the number on the Jarvis icon.
    func isIconCountOff() async -> Bool {
        let settings = await center.notificationSettings()
        return Self.notificationsAllowed(settings.authorizationStatus) && settings.badgeSetting != .enabled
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
        unremovedToken = nil
        await refresh(language: Self.currentLanguage)
    }

    /// False while the server has not confirmed the removal; asking again retries it.
    @discardableResult
    func unregisterDeviceToken() async -> Bool {
        guard let token = deviceToken ?? unremovedToken else { return true }
        deviceToken = nil
        await registrationWriter?.value
        do {
            guard let approvalsClient else { throw JarvisClientError.signInRequired }
            try await approvalsClient.unregisterDeviceToken(token)
            unremovedToken = nil
            return true
        } catch {
            unremovedToken = token
            return false
        }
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
        let reply = JarvisReplyNotificationTarget.alert(content.userInfo)
        Task { @MainActor in
            completionHandler(
                self.foregroundOptions(category: category, startedByJarvis: startedByJarvis, text: text)
            )
            if let reply { await JarvisBadges.shared.replyArrived(reply) }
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
        let tappedAt = Date()
        let label = content.body.isEmpty ? content.title : content.body
        let category = content.categoryIdentifier
        let replyTarget = JarvisReplyNotificationTarget(userInfo: content.userInfo)
        let arrived = JarvisReplyNotificationTarget.alert(content.userInfo)
        let reminder = JarvisReminderAction(category: category, identifier: actionID, userInfo: content.userInfo)
        let interactive = JarvisNotificationAction(category: category, identifier: actionID, userInfo: content.userInfo,
                                                   text: (response as? UNTextInputNotificationResponse)?.userText)
        let proactiveItemID = content.userInfo["proactiveItemID"] as? String
        let calendarEventTarget = JarvisCalendarEventTarget(userInfo: content.userInfo)
        let confirmationID = content.userInfo["confirmationID"] as? String
        Task { @MainActor in
            defer { completionHandler() }
            // A tap may be the only sign of a reply; it stays unread until Chat shows it.
            if let arrived { Task { await JarvisBadges.shared.replyArrived(arrived) } }
            if let reminder {
                tapped(.reminder(reminder), at: tappedAt, label: label)
                return
            }
            if let interactive {
                tapped(.response(interactive), at: tappedAt, label: label)
                return
            }
            if actionID == UNNotificationDefaultActionIdentifier,
               [Self.replyCategoryID, JarvisNotificationAction.question, JarvisNotificationAction.done].contains(category),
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
            guard category == Self.categoryID || category == JarvisNotificationAction.editable,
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
