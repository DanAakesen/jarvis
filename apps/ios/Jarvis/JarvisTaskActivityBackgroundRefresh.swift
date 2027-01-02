import BackgroundTasks
import JarvisCore
import OSLog
import UIKit

@MainActor
final class JarvisAppDelegate: NSObject, UIApplicationDelegate {
    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
    ) -> Bool {
        JarvisTaskActivityBackgroundRefresh.shared.register()
        JarvisWatchBridge.shared.activate()
        JarvisApprovalNotificationCoordinator.shared.activate()
        JarvisGroceryCoordinator.shared.activate()
        let locationWake = launchOptions?[.location] != nil
        let locationHTTPClient = try? JarvisComposition.makeClient(
            accessTokenProvider: JarvisBackgroundAccessTokenProvider(),
            requestTimeout: .seconds(5),
            retryPolicy: RetryPolicy(maximumRetries: 0)
        )
        JarvisDeviceLocation.shared.activateAtLaunch(
            using: locationHTTPClient.map { JarvisSettingsClient(client: $0) },
            proactive: locationHTTPClient.map { JarvisProactiveClient(client: $0) },
            locationWake: locationWake,
            allowWhenInUseBackgroundSession: application.applicationState != .background
        )
        return true
    }

    func application(
        _ application: UIApplication,
        didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data
    ) {
        Task {
            await JarvisApprovalNotificationCoordinator.shared
                .didRegisterForRemoteNotifications(deviceToken: deviceToken)
        }
        Task { await JarvisGroceryCoordinator.shared.didRegisterForRemoteNotifications(deviceToken: deviceToken) }
    }

    /// The silent hint that the linked grocery list has queued changes, and a Chat reply's alert, which also wakes the
    /// app so its unread count is confirmed from History. Neither opens anything.
    func application(
        _ application: UIApplication,
        didReceiveRemoteNotification userInfo: [AnyHashable: Any],
        fetchCompletionHandler completionHandler: @escaping (UIBackgroundFetchResult) -> Void
    ) {
        if userInfo["groceries"] as? Bool == true {
            Task { completionHandler(await JarvisGroceryCoordinator.shared.wake()) }
            return
        }
        guard let reply = JarvisReplyNotificationTarget.alert(userInfo) else {
            completionHandler(.noData)
            return
        }
        Task {
            let before = JarvisBadges.shared.figures.counts.chat
            await JarvisBadges.shared.replyArrived(reply)
            completionHandler(JarvisBadges.shared.figures.counts.chat == before ? .noData : .newData)
        }
    }
}

struct JarvisBackgroundAccessTokenProvider: AccessTokenProvider {
    func currentToken(for request: HTTPRequest) async throws -> String {
        throw JarvisClientError.signInRequired
    }

    func requestSignIn() async {}
}

@MainActor
final class JarvisTaskActivityBackgroundRefresh {
    static let shared = JarvisTaskActivityBackgroundRefresh()
    static let identifier = "com.danaakesen.jarvis.task-activity-refresh"
    private let logger = Logger(subsystem: "com.danaakesen.jarvis", category: "TaskActivityRefresh")
    private var registered = false

    func register() {
        guard !registered else { return }
        registered = BGTaskScheduler.shared.register(
            forTaskWithIdentifier: Self.identifier, using: .main
        ) { task in
            MainActor.assumeIsolated {
                self.handle(task)
            }
        }
        if !registered {
            logger.error("Task activity background refresh registration failed")
        }
    }

    func schedule() {
        guard registered else { return }
        let request = BGAppRefreshTaskRequest(identifier: Self.identifier)
        // This is only an earliest eligible time; iOS may delay or omit the refresh.
        request.earliestBeginDate = Date().addingTimeInterval(15 * 60)
        do {
            try BGTaskScheduler.shared.submit(request)
        } catch {
            logger.error("Task activity background refresh scheduling unavailable")
        }
    }

    private func handle(_ task: BGTask) {
        schedule()
        let refresh = JarvisBackgroundRefresh { success in
            task.expirationHandler = nil
            task.setTaskCompleted(success: success)
        }
        task.expirationHandler = {
            Task { @MainActor in refresh.cancel() }
        }
        refresh.start(timeout: .seconds(20)) {
            guard task is BGAppRefreshTask else {
                throw JarvisClientError.invalidRequest
            }
            let client = try JarvisComposition.makeClient(
                accessTokenProvider: JarvisBackgroundAccessTokenProvider(),
                requestTimeout: .seconds(5),
                retryPolicy: RetryPolicy(maximumRetries: 0)
            )
            // Beside the Live Activities, so neither a slow badge read nor a failed activity holds the other back.
            async let badges: Void = JarvisBadges.shared.refreshInBackground(client: client)
            async let widgets: Void = JarvisWidgetSnapshotPublisher.shared.refreshReleasesInBackground(client: client)
            do {
                try await JarvisFactoryLiveActivityController.refreshExisting(client: client)
            } catch {
                await badges
                await widgets
                throw error
            }
            await badges
            await widgets
        }
    }
}
