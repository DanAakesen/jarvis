import Foundation
import JarvisCore

enum JarvisCompositionError: Error {
    case missingBaseURL
}

extension Notification.Name {
    static let jarvisSignInRequired = Notification.Name("JarvisSignInRequired")
    static let jarvisAccountAccessChanged = Notification.Name("JarvisAccountAccessChanged")
    static let jarvisSessionRevoked = Notification.Name("JarvisSessionRevoked")
}

struct JarvisUnavailableAccessTokenProvider: AccessTokenProvider {
    func currentToken(for request: HTTPRequest) async throws -> String {
        throw JarvisClientError.signInRequired
    }

    func requestSignIn() async {
        await MainActor.run {
            guard !JarvisComposition.holdsSignIn else { return }
            JarvisComposition.setAccountAccessSuspended(true)
            NotificationCenter.default.post(name: .jarvisSignInRequired, object: nil)
        }
    }
}

enum JarvisComposition {
    @MainActor private(set) static var accountAccessSuspended = false

    /// A prompt to sign in that arrives while a sign-in is held was meant for the one it replaced.
    static var holdsSignIn: Bool { (try? KeychainTokenStore())?.holdsSession() ?? false }

    @MainActor static func setAccountAccessSuspended(_ suspended: Bool) {
        if suspended && accountAccessSuspended { return }
        accountAccessSuspended = suspended
        if suspended {
            JarvisFactoryVerdicts.shared.disconnect()
            VoiceScreenModel.shared.stopForLostAccess()
            JarvisDeviceLocation.shared.disableBackgroundUpdatesForAccountSuspension()
            JarvisWidgetSnapshotPublisher.shared.invalidate()
            CarScheduleActivityAttributes.clearActivities()
        }
        NotificationCenter.default.post(name: .jarvisAccountAccessChanged, object: nil)
    }

    /// Told while the session still authorises it: after the revoke, only a new sign-in could. A sign-in that has
    /// replaced that session keeps its Watch and push, also when it arrives between the two.
    @MainActor static func tellServerOfSignOut() async {
        guard actsForStoredSignIn else { return }
        await JarvisWatchBridge.shared.revokeCredential()
        guard actsForStoredSignIn else { return }
        await JarvisApprovalNotificationCoordinator.shared.unregisterDeviceToken()
    }

    private static var actsForStoredSignIn: Bool {
        JarvisClient.actsFor(try? KeychainTokenStore().storedToken())
    }

    /// The sign-out did not happen, so what was just removed is asked for again.
    @MainActor static func resumeAfterUnfinishedSignOut() async {
        guard holdsSignIn else { return }
        JarvisWatchBridge.shared.resumeCredential()
        await JarvisApprovalNotificationCoordinator.shared.registerForRemoteNotificationsIfAuthorized()
    }

    static func makeClient(
        accessTokenProvider: any AccessTokenProvider,
        sessionOwnerID: (@MainActor @Sendable () -> String?)? = nil,
        bundle: Bundle = .main,
        session: URLSession = .shared,
        requestTimeout: Duration = .seconds(30),
        retryPolicy: RetryPolicy = RetryPolicy()
    ) throws -> JarvisClient {
        try JarvisClient(
            configuration: JarvisClientConfiguration(
                baseURL: apiBaseURL(bundle: bundle),
                requestTimeout: requestTimeout,
                retryPolicy: retryPolicy
            ),
            transport: URLSessionTransport(session: session),
            tokenStore: try KeychainTokenStore(sessionOwnerID: sessionOwnerID),
            accessTokenProvider: accessTokenProvider
        )
    }

    static func apiBaseURL(bundle: Bundle = .main) throws -> URL {
        guard let value = bundle.object(forInfoDictionaryKey: "JARVIS_API_BASE_URL") as? String,
              !value.isEmpty,
              let baseURL = URL(string: value) else {
            throw JarvisCompositionError.missingBaseURL
        }
        return baseURL
    }
}
