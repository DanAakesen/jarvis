import JarvisCore
import LocalAuthentication
import SwiftUI
import UIKit

private enum JarvisGateRootMetrics {
    static let gateBackgroundBlurRadius: CGFloat = 36
    static let gateStateFadeDuration: Double = 0.3
    static let openingFadeDuration: Double = 0.3
    static let openingReducedFadeDuration: Double = 0.15
}

/// A widget, control or Live Activity link that has passed the gate. Each one is distinct, so the same link twice
/// still opens twice.
struct JarvisOpenedURL: Equatable {
    let id = UUID()
    let url: URL
}

/// A tapped notification that has passed the gate. `ContentView` opens it exactly once per value.
struct JarvisOpenedNotification: Equatable {
    let id = UUID()
    let target: JarvisNotificationTarget
}

private enum JarvisLockState: Equatable {
    case waiting
    case failed
    case passcode
    case signedOut
}

private enum JarvisGatePresentation: Equatable {
    case loading
    case signIn(JarvisSignInState)
    case lock(JarvisLockState)
    case unlocked
}

private extension JarvisAppLanguage {
    static var current: JarvisAppLanguage {
        .default
    }

    func text(_ key: JarvisNotesLocalizationKey) -> String {
        JarvisNotesLocalization.string(key, language: self)
    }

    var signIn: String { text(.gateSignIn) }
    var signingIn: String { text(.gateSigningIn) }
    var retry: String { text(.gateRetry) }
    var failed: String { text(.gateFailed) }
    var denied: String { text(.gateDenied) }
    var signOut: String { text(.gateSignOut) }
    var offline: String { text(.gateOffline) }
    var faceIDFailed: String { text(.gateFaceIDFailed) }
    var usePasscode: String { text(.gateUsePasscode) }
    var signedOut: String { text(.gateSignedOut) }
    var faceIDReason: String { text(.gateFaceIDReason) }
    var faceIDLabel: String { text(.gateFaceIDLabel) }
}

/// The words of the gate screens that the design adds (ScreenPhoneFirstRun). Plain strings, like `JarvisSettingsCopy`.
private enum JarvisGateCopy {
    static let tagline = "Your own assistant. Sign in with the account it was set up for."
    static let deniedMessage = "Jarvis has one owner. You signed in as another account."
    static let deniedTitle = "This account is not allowed"
    static let useAnotherAccount = "Use another account"
    static let failedMessage = "Jarvis could not sign you in."
    static let offlineMessage = "Connect to the internet, then try again."
    static let loading = "Loading"
    static let locked = "Jarvis is locked"
    static let lockedBody = "Look at your iPhone to open it."
    static let passcodeBody = "Use your passcode to open it."
    static let faceIDFailedMessage = "Look at your iPhone and try again."
    static let signedOutMessage = "Sign in again to continue."
    static var lockNote: String {
        "Locks again after \(Int(JarvisGatePolicy.defaultLockInterval / 60)) minutes away."
    }
}

final class JarvisGateOverlayWindow: UIWindow {
    var isPrivacyCover = false
    override var canBecomeKey: Bool { false }
}

@MainActor
private final class JarvisGateOverlay {
    private var window: JarvisGateOverlayWindow?

    /// The window is outside the app's scene, so it follows the owner's chosen appearance itself.
    private static var interfaceStyle: UIUserInterfaceStyle {
        switch UserDefaults.standard.string(forKey: "jarvis.appTheme") {
        case "light": .light
        case "dark": .dark
        default: .unspecified
        }
    }

    func update(visible: Bool, model: JarvisGateModel) {
        guard visible else {
            window?.isUserInteractionEnabled = false
            window?.isHidden = true
            window = nil
            return
        }
        if let window {
            window.isPrivacyCover = model.presentation == .unlocked
            window.isUserInteractionEnabled = model.shouldCoverContent
            window.overrideUserInterfaceStyle = Self.interfaceStyle
            return
        }
        guard let scene = UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene }).first else {
            return
        }

        UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
        let overlay = JarvisGateOverlayWindow(windowScene: scene)
        overlay.isPrivacyCover = model.presentation == .unlocked
        overlay.overrideUserInterfaceStyle = Self.interfaceStyle
        // While the opening fades out over a ready Home, touches pass through to it.
        overlay.isUserInteractionEnabled = model.shouldCoverContent
        overlay.windowLevel = .alert + 1
        let host = UIHostingController(
            rootView: JarvisGateOverlayView(model: model)
                .jarvisDesignRoot()
                .environment(\.jarvisThemeProfile, JarvisNativeAppearance.shared.themeProfile)
        )
        host.view.backgroundColor = .clear
        overlay.rootViewController = host
        overlay.isHidden = false
        window = overlay
    }
}

/// The cold-start opening screen's life: shown, fading out over Home, then gone for the rest of the process.
private enum JarvisOpeningState: Equatable {
    case visible, fading, finished
}

@MainActor
private final class JarvisGateModel: ObservableObject {
    @Published private(set) var presentation: JarvisGatePresentation = .loading {
        didSet {
            updateOpening()
            linkAccessMayHaveChanged()
        }
    }
    @Published private(set) var openingState: JarvisOpeningState
    @Published private(set) var openingProgress: JarvisOpeningProgress = .indeterminate
    @Published private(set) var contentEpoch = 0
    @Published private(set) var signOutGeneration = 0
    @Published private(set) var watchRevocationNotice: String?
    @Published private(set) var firstRunStep: JarvisFirstRunStep? {
        didSet { linkAccessMayHaveChanged() }
    }
    @Published private(set) var isAskingForNotifications = false
    @Published private var isPrivacyCoverVisible = true {
        didSet { linkAccessMayHaveChanged() }
    }
    /// The link the gate has let through; ContentView opens it.
    @Published private(set) var openedLink: JarvisOpenedURL?
    /// The tapped notification the gate has let through; ContentView opens it.
    @Published private(set) var openedNotification: JarvisOpenedNotification?
    /// Chat turn recovery lives above ContentView so sign-out, session revocation, and 401 expiry invalidate
    /// active pre-ack tasks, leases, waiters, and remembered turns synchronously — even when off Chat or before
    /// `signOutGeneration` recreates ContentView.
    let chatTurnRecovery = JarvisChatTurnRecoveryStore()

    private var heldLink = JarvisHeldLink<JarvisGateItem>()
    private var heldLinkExpiry: Task<Void, Never>?
    private let policy = JarvisGatePolicy()
    private let tokenStore: KeychainTokenStore?
    private let provider: MicrosoftAccessTokenProvider?
    private let client: JarvisClient?
    private let overlay = JarvisGateOverlay()
    private var backgroundedAt: Date?
    private var isSigningOut = false
    private var homeIsReady = false
    private var unlockedAt: Date?
    private var openingCap: Task<Void, Never>?

    private static var isNavigationFixture: Bool {
#if DEBUG && targetEnvironment(simulator)
        ProcessInfo.processInfo.arguments.contains("--ui-test-navigation")
#else
        false
#endif
    }

    private static var launchesFixture: Bool {
#if DEBUG && targetEnvironment(simulator)
        ProcessInfo.processInfo.arguments.contains { $0.hasPrefix("--screenshot-") || $0.hasPrefix("--ui-test") }
#else
        false
#endif
    }

    /// Debug simulator only: the navigation UI test runs the real cold-start opening and its overlay window, as a
    /// device launch does, instead of skipping it like the other fixtures.
    private static var runsOpeningInTest: Bool {
#if DEBUG && targetEnvironment(simulator)
        ProcessInfo.processInfo.arguments.contains("--ui-test-opening")
#else
        false
#endif
    }

    /// Debug simulator only: keeps the opening on screen so it can be inspected and captured.
    private static var holdsOpeningForPreview: Bool {
#if DEBUG && targetEnvironment(simulator)
        ProcessInfo.processInfo.arguments.contains("--opening-preview")
#else
        false
#endif
    }

    var shouldCoverContent: Bool {
        presentation != .unlocked || isPrivacyCoverVisible || isFirstRunVisible
    }

    /// The first run's step is on screen: after unlock only, over a Home that is not usable. Whether it is due is
    /// decided before the gate uncovers Home (`decideFirstRun`), so Home is never visible first.
    var isFirstRunVisible: Bool {
        presentation == .unlocked && firstRunStep != nil
    }

    /// How far a widget, control or activity link is from opening. It stays held while the first run is on screen
    /// and is released when it ends, under the same expiry and background rules.
    var linkAccess: JarvisLinkAccess {
        if isSigningOut { return .signedOut }
        return switch presentation {
        case .signIn, .lock(.signedOut): .signedOut
        case .loading, .lock(.waiting): .authenticating
        case .lock(.passcode): .passcode
        case .lock(.failed): .refused
        case .unlocked: isPrivacyCoverVisible || firstRunStep != nil ? .authenticating : .open
        }
    }

    /// A link or tapped notification opens nothing until the gate is open: no screen under the overlay may start work
    /// (a Keychain read, the microphone, an API call) before Face ID has passed. The decision itself lives in
    /// `JarvisHeldLink`; there is one slot, so a newer link or notification replaces the older one.
    func receive(_ url: URL) {
        apply(heldLink.receive(.link(url), access: linkAccess, now: Date()))
    }

    func receive(_ target: JarvisNotificationTarget, at receivedAt: Date = Date()) {
        apply(heldLink.receive(.notification(target), access: linkAccess, now: receivedAt))
    }

    /// Hands taps that arrived before this model existed (a cold start from a notification) to the gate, then every
    /// later tap. It attaches in `init()`, before any unlock, and the minute a held item may wait counts from the tap.
    private func receiveNotificationTaps() {
        JarvisNotificationTarget.discardLegacyStoredTargets()
        JarvisApprovalNotificationCoordinator.shared.tapHandler = { [weak self] target, receivedAt in
            self?.receive(target, at: receivedAt)
        }
        // A Control Centre control opens the app through an intent, not a URL; its link takes the same way in.
        JarvisWidgetLinkInbox.shared.handler = { [weak self] url in
            self?.receive(url)
        }
    }

    private func linkAccessMayHaveChanged() {
        apply(heldLink.accessChanged(linkAccess, now: Date()))
    }

    private func authenticationDidNotSucceed() {
        apply(heldLink.authenticationFailed())
    }

    /// Face ID was unavailable or set aside: a held item waits for the passcode of the same attempt.
    private func authenticationFellBackToPasscode() {
        heldLink.fellBackToPasscode()
    }

    private func apply(_ outcome: JarvisHeldLinkOutcome<JarvisGateItem>) {
        switch outcome {
        case .nothing:
            break
        case .held:
            heldLinkExpiry?.cancel()
            heldLinkExpiry = Task { [weak self] in
                try? await Task.sleep(for: .seconds(JarvisHeldLink<JarvisGateItem>.lifetime + 1))
                guard !Task.isCancelled, let self else { return }
                self.apply(self.heldLink.expire(now: Date()))
            }
        case .open(let item):
            heldLinkExpiry?.cancel()
            switch item {
            case .link(let url): openedLink = JarvisOpenedURL(url: url)
            case .notification(let target): openedNotification = JarvisOpenedNotification(target: target)
            }
        case .dropped:
            heldLinkExpiry?.cancel()
        }
    }

    /// The overlay window stays up while the opening fades, even once Home no longer needs covering.
    var isOverlayVisible: Bool {
        shouldCoverContent || openingState != .finished
    }

    /// True while the app is inactive or in the background: decorative motion holds still.
    var isRenderingPaused: Bool {
        isPrivacyCoverVisible
    }

    init() {
        // The opening shows on every cold start (this model lives for the whole process) unless it is switched off.
        openingState = JarvisOpening.isEnabled
            && (!Self.launchesFixture || Self.holdsOpeningForPreview || Self.runsOpeningInTest) ? .visible : .finished
        if Self.holdsOpeningForPreview,
           let value = ProcessInfo.processInfo.arguments.first(where: { $0.hasPrefix("--opening-progress=") }),
           let fraction = Double(value.dropFirst("--opening-progress=".count)) {
            openingProgress = .measured(fraction)
        }
        if Self.isNavigationFixture {
            tokenStore = nil
            provider = nil
            client = nil
            presentation = .unlocked
            isPrivacyCoverVisible = false
            return
        }
        tokenStore = try? KeychainTokenStore()
        if let provider = try? MicrosoftAccessTokenProvider(),
           let client = try? JarvisComposition.makeClient(accessTokenProvider: provider) {
            self.provider = provider
            self.client = client
            JarvisFactoryLiveActivityController.configure(client: client)
            let notificationClient = try? JarvisComposition.makeClient(
                accessTokenProvider: provider,
                requestTimeout: JarvisApprovalNotificationCoordinator.requestTimeout
            )
            JarvisApprovalNotificationCoordinator.shared.configure(client: notificationClient ?? client)
            JarvisWatchBridge.shared.configure(client: client)
            provider.onSignInRequired = { [weak self] in
                self?.clientRequestedSignIn()
            }
        } else {
            provider = nil
            client = nil
        }
        receiveNotificationTaps()
    }

    func load() async {
        guard case .loading = presentation else { return }
#if DEBUG && targetEnvironment(simulator)
        // Debug simulator captures only: show a gate state without signing in.
        if let state = ProcessInfo.processInfo.arguments.first(where: { $0.hasPrefix("--screenshot-gate=") }) {
            switch state.dropFirst("--screenshot-gate=".count) {
            case "lock-failed": presentation = .lock(.failed)
            case "lock-waiting": presentation = .lock(.waiting)
            case "lock-passcode": presentation = .lock(.passcode)
            case "lock-signed-out": presentation = .lock(.signedOut)
            case "sign-in": presentation = .signIn(.idle)
            case "sign-in-busy": presentation = .signIn(.signingIn)
            case "sign-in-failed": presentation = .signIn(.failed)
            case "sign-in-offline": presentation = .signIn(.offline)
            case "sign-in-denied": presentation = .signIn(.denied)
            case "first-run":
                firstRunStep = .notifications
                presentation = .unlocked
                isPrivacyCoverVisible = false
            default: break
            }
            if presentation != .loading { return }
        }
#endif
#if DEBUG && targetEnvironment(simulator)
        // Debug simulator fixtures only: these skip the lock, so no Release or device build may read them.
        if ProcessInfo.processInfo.arguments.contains("--screenshot-chat-fixture") ||
            ProcessInfo.processInfo.arguments.contains("--screenshot-health-fixture") ||
            ProcessInfo.processInfo.arguments.contains("--screenshot-settings-fixture") ||
            ProcessInfo.processInfo.arguments.contains("--screenshot-voice-connection-lost") {
            presentation = .unlocked
            isPrivacyCoverVisible = false
            return
        }
        if ProcessInfo.processInfo.arguments.contains("--screenshot-lockscreen-task-fixture") {
            presentation = .unlocked
            isPrivacyCoverVisible = false
            return
        }
#endif
        guard let tokenStore else {
            JarvisWidgetSnapshotPublisher.shared.invalidate()
            presentation = .signIn(.failed)
            return
        }

        do {
            let token = try await tokenStore.read()
            let isLocked = policy.shouldLock(lastBackgroundedAt: nil, now: Date(), isColdStart: true)
            switch policy.decision(
                tokenPresent: token.map { !$0.isEmpty } ?? false,
                isLocked: isLocked
            ) {
            case .locked:
                presentation = .lock(.waiting)
                await authenticate()
            case .denied:
                JarvisWidgetSnapshotPublisher.shared.invalidate()
                presentation = .signIn(.denied)
            case .signIn:
                JarvisWidgetSnapshotPublisher.shared.invalidate()
                presentation = .signIn(.idle)
            case .unlocked:
                if let client {
                    JarvisWidgetSnapshotPublisher.shared.configure(client: client)
                    JarvisFactoryVerdicts.shared.connect(JarvisFactoryClient(client: client))
                }
                await decideFirstRun()
                presentation = .unlocked
                isPrivacyCoverVisible = false
                await registerForNotificationsUnlessFirstRun()
                await JarvisApprovalNotificationCoordinator.shared.refresh(language: .current)
                Task { await JarvisGroceryCoordinator.shared.resume() }
            }
        } catch {
            presentation = .signIn(.failed)
        }
    }

    func scenePhaseChanged(_ phase: ScenePhase) {
        switch phase {
        case .inactive:
            isPrivacyCoverVisible = true
        case .background:
            backgroundedAt = Date()
            isPrivacyCoverVisible = true
            apply(heldLink.movedToBackground())
            JarvisTaskActivityBackgroundRefresh.shared.schedule()
        case .active:
            if !Self.isNavigationFixture {
                CarScheduleActivityAttributes.clearActivities(expiredOnly: true)
                Task { await JarvisWatchBridge.shared.refreshDictationCredential() }
                JarvisNativeAppearance.shared.restorePrimaryIconIfNeeded()
            }
            let requiresLock = policy.shouldLock(lastBackgroundedAt: backgroundedAt, now: Date())
            backgroundedAt = nil
            if requiresLock, presentation == .unlocked {
                presentation = .lock(.waiting)
                Task { await authenticate() }
            } else {
                isPrivacyCoverVisible = false
                if presentation == .unlocked, !Self.isNavigationFixture {
                    Task {
                        if firstRunStep == nil {
                            await JarvisApprovalNotificationCoordinator.shared.registerForRemoteNotificationsIfTokenMissing()
                        }
                        await JarvisApprovalNotificationCoordinator.shared.refresh(language: .current)
                    }
                    Task { await JarvisWidgetSnapshotPublisher.shared.refresh() }
                    Task { await JarvisGroceryCoordinator.shared.resume() }
                }
            }
        @unknown default:
            isPrivacyCoverVisible = true
        }
        refreshOverlay()
    }

    func refreshOverlay() {
        overlay.update(visible: isOverlayVisible, model: self)
        // A notice for an event that arrives while the app is open can show only over a usable Home.
        JarvisInAppNoticeCenter.shared.setHostAvailable(presentation == .unlocked && !shouldCoverContent)
    }

    // MARK: Opening screen

    /// Called once the first fresh Home data has loaded (or failed visibly); never by a timer.
    func homeDataReady() {
        homeIsReady = true
        updateOpening()
    }

    private var openingStage: JarvisOpeningPolicy.Stage {
        switch presentation {
        case .loading: .resolving
        case .lock(.waiting): .authenticating
        case .unlocked: .unlocked
        default: .needsAttention
        }
    }

    private func updateOpening() {
        guard openingState == .visible, !Self.holdsOpeningForPreview else { return }
        if presentation == .unlocked, unlockedAt == nil {
            unlockedAt = Date()
            openingCap = Task { [weak self] in
                try? await Task.sleep(for: .seconds(JarvisOpeningPolicy.dataWait))
                self?.updateOpening()
            }
        }
        let stillVisible = JarvisOpeningPolicy.isVisible(
            enabled: true, coldStart: true, stage: openingStage, dataReady: homeIsReady,
            unlockedFor: unlockedAt.map { Date().timeIntervalSince($0) } ?? 0
        )
        if !stillVisible { finishOpening() }
    }

    /// Crossfades the opening into whatever is underneath (Home, or the gate's own screen), then removes it.
    /// Reduce Motion shortens the fade. It only ever moves forward, so repeated lifecycle events cannot restart it.
    private func finishOpening() {
        openingCap?.cancel()
        let reduceMotion = UIAccessibility.isReduceMotionEnabled
        let baseDuration = reduceMotion
            ? JarvisGateRootMetrics.openingReducedFadeDuration : JarvisGateRootMetrics.openingFadeDuration
        let scale = reduceMotion ? 1 : JarvisSharedThemeProfile.load().motionScale
        let duration = JarvisMotion.duration(baseDuration, profileScale: scale, reduceMotion: false) ?? 0
        JarvisMotion.animate(.easeOut(duration: baseDuration), profileScale: scale,
                             reduceMotion: false) { openingState = .fading }
        refreshOverlay()
        Task { [weak self] in
            try? await Task.sleep(for: .seconds(duration + 0.05))
            self?.openingState = .finished
            self?.refreshOverlay()
        }
    }

    func signIn() async {
        guard !isSigningOut, presentation != .signIn(.signingIn) else { return }
        presentation = .signIn(.signingIn)
        guard let client else {
            presentation = .signIn(.failed)
            return
        }

        do {
            _ = try await client.createOwnerSession()
            watchRevocationNotice = nil
            JarvisWatchBridge.shared.configure(client: client)
            await JarvisAppCache.clear()
            JarvisComposition.setAccountAccessSuspended(false)
            contentEpoch += 1
            chatTurnRecovery.reset(toEpoch: contentEpoch)
            VoiceScreenModel.shared.activateTypedHandoff(epoch: contentEpoch)
            presentation = .lock(.waiting)
            await authenticate()
        } catch {
            presentation = .signIn(JarvisSignInState.recovering(from: error))
        }
    }

    func beginSignIn() {
        presentation = .signIn(.idle)
    }

    func signOut() async {
        guard !Self.isNavigationFixture, !isSigningOut else { return }
        isSigningOut = true
        openedNotification = nil
        openedLink = nil
        linkAccessMayHaveChanged()
        JarvisComposition.setAccountAccessSuspended(true)
        // Only a deliberate sign-out discards what Home still owes; a lapsed session keeps it for the owner. Said here
        // because the line above does nothing while access is already suspended.
        JarvisWidgetSnapshotPublisher.shared.briefing.signOut()
        chatTurnRecovery.invalidate()
        VoiceScreenModel.shared.invalidateTypedHandoff()
        // Before anything can fail: a sign-out always forgets the Live conversation, unlike a lapsed session.
        VoiceLiveRecovery().save(nil)
        defer { isSigningOut = false }
        presentation = .loading
        refreshOverlay()
        let watchRevoked = await JarvisWatchBridge.shared.disconnect()
        // While the session still exists, so Jarvis can be told the grocery list is unlinked.
        let groceriesUnlinked = await JarvisGroceryCoordinator.shared.signOut()
        if let sessionID = VoiceLiveActivityActions.session?.liveActivitySessionID {
            try? await VoiceLiveActivityActions.perform(sessionID: sessionID, command: .end)
        }
        await JarvisApprovalNotificationCoordinator.shared.unregisterDeviceToken()
        do {
            try await tokenStore?.delete()
            try provider?.signOut()
            JarvisNativeAppearance.shared.resetSession()
            JarvisSharedChatDraft.clearAccount()
            JarvisTrainingLocalData.clear()
            JarvisFactoryVerdicts.shared.clear()
            JarvisSharedNotes.shared.resetSession()
            await JarvisAppCache.clear()
            contentEpoch += 1
            chatTurnRecovery.reset(toEpoch: contentEpoch)
            VoiceScreenModel.shared.activateTypedHandoff(epoch: contentEpoch)
            signOutGeneration += 1
            let notices = ([
                watchRevoked ? nil : "Signed out on this iPhone. Watch revocation could not be confirmed; existing credentials expire within 24 hours. Sign in when online, then sign out again to retry.",
                groceriesUnlinked ? nil : "The grocery list is unlinked on this iPhone. Jarvis is told after you sign in again.",
            ] as [String?]).compactMap { $0 }
            watchRevocationNotice = notices.isEmpty ? nil : notices.joined(separator: " ")
            presentation = .signIn(.idle)
        } catch {
            presentation = .signIn(.denied)
        }
    }

    func sessionRevoked() {
        chatTurnRecovery.invalidate()
        VoiceScreenModel.shared.invalidateTypedHandoff()
        Task { await signOut() }
    }

    func retryUnlock() async {
        await authenticate()
    }

    func usePasscode() async {
        await authenticate(usingPasscode: true)
    }

    func performPrimaryAction() {
        switch presentation {
        case .signIn(.denied):
            Task { await signOut() }
        case .signIn:
            Task { await signIn() }
        case .lock(.failed):
            Task { await retryUnlock() }
        case .lock(.passcode):
            Task { await usePasscode() }
        case .lock(.signedOut):
            beginSignIn()
        case .loading, .unlocked, .lock(.waiting):
            break
        }
    }

    func clientRequestedSignIn() {
        guard !Self.isNavigationFixture else { return }
        switch presentation {
        case .unlocked, .lock:
            sessionExpired()
        case .loading, .signIn:
            break
        }
    }

    private func sessionExpired() {
        let decision = policy.decision(
            tokenPresent: true,
            tokenExpired: true,
            isLocked: true
        )
        if decision == .signIn {
            JarvisComposition.setAccountAccessSuspended(true)
            chatTurnRecovery.invalidate()
            VoiceScreenModel.shared.invalidateTypedHandoff()
            presentation = .lock(.signedOut)
            Task { await JarvisWatchBridge.shared.disconnect() }
        }
    }

    private func authenticate(usingPasscode: Bool = false) async {
        guard case .lock = presentation else { return }

        let context = LAContext()
        var availabilityError: NSError?
        let biometricPolicy: LAPolicy = usingPasscode
            ? .deviceOwnerAuthentication
            : .deviceOwnerAuthenticationWithBiometrics
        guard context.canEvaluatePolicy(biometricPolicy, error: &availabilityError) else {
            if usingPasscode {
                authenticationDidNotSucceed()
            } else {
                authenticationFellBackToPasscode()
            }
            presentation = .lock(usingPasscode ? .failed : .passcode)
            return
        }

        do {
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
                context.evaluatePolicy(
                    biometricPolicy,
                    localizedReason: JarvisAppLanguage.current.faceIDReason
                ) { success, error in
                    if success {
                        continuation.resume()
                    } else {
                        continuation.resume(throwing: error ?? LAError(.authenticationFailed))
                    }
                }
            }
            await decideFirstRun()
            presentation = .unlocked
            isPrivacyCoverVisible = false
            if let client {
                JarvisWidgetSnapshotPublisher.shared.configure(client: client)
                JarvisFactoryVerdicts.shared.connect(JarvisFactoryClient(client: client))
                JarvisWatchBridge.shared.configure(client: client)
            }
            await registerForNotificationsUnlessFirstRun()
            await JarvisApprovalNotificationCoordinator.shared.refresh(language: .current)
            Task { await JarvisGroceryCoordinator.shared.resume() }
        } catch let error as LAError where error.code == .biometryLockout || error.code == .userFallback {
            if usingPasscode {
                authenticationDidNotSucceed()
            } else {
                authenticationFellBackToPasscode()
            }
            presentation = .lock(.passcode)
        } catch {
            authenticationDidNotSucceed()
            presentation = .lock(.failed)
        }
    }

    /// Decides whether the first run is due, before Home is uncovered: the gate is still locked or loading while the
    /// answer is read, so nothing under the cover is ever visible or usable first. The system question is never
    /// asked here; it follows the owner's tap on Continue.
    private func decideFirstRun() async {
        let access = await JarvisApprovalNotificationCoordinator.shared.notificationAccess()
        firstRunStep = JarvisFirstRunProgress().nextStep(notifications: access)
    }

    /// After unlock, with no first-run step due: registers for remote notifications when they are allowed.
    private func registerForNotificationsUnlessFirstRun() async {
        guard firstRunStep == nil else { return }
        await JarvisApprovalNotificationCoordinator.shared.registerForRemoteNotificationsIfAuthorized()
    }

    func continueFirstRun() async {
        guard firstRunStep == .notifications, !isAskingForNotifications else { return }
        isAskingForNotifications = true
        let coordinator = JarvisApprovalNotificationCoordinator.shared
        let allowed = await coordinator.requestAuthorizationIfNeeded()
        isAskingForNotifications = false
        firstRunStep = nil
        guard allowed, presentation == .unlocked else { return }
        await coordinator.registerForRemoteNotificationsIfAuthorized()
        await coordinator.refresh(language: .current)
    }

    func skipFirstRun() {
        JarvisFirstRunProgress().skipNotifications()
        firstRunStep = nil
    }
}

struct JarvisGateRootView: View {
    /// The lock-screen preview replaces the app: Debug simulator captures only.
    private static var showsLockScreenTaskFixture: Bool {
#if DEBUG && targetEnvironment(simulator)
        ProcessInfo.processInfo.arguments.contains("--screenshot-lockscreen-task-fixture")
#else
        false
#endif
    }

    /// Plain page colour over the first frames; see the overlay in `body`.
    @ViewBuilder
    private var openingColourCover: some View {
        if model.openingState == .visible {
            JarvisGatePageColour()
        }
    }

    /// Home reports its first fresh data through this, on a cold start only.
    private var coldStartCallback: (@MainActor () -> Void)? {
        guard model.openingState == .visible else { return nil }
        return { [model] in model.homeDataReady() }
    }

    @Environment(\.scenePhase) private var scenePhase
    @AppStorage("jarvis.appTheme") private var storedTheme = "system"
    @StateObject private var model = JarvisGateModel()
    @StateObject private var notices = JarvisInAppNoticeCenter.shared
    @StateObject private var navigation = JarvisNavigationModel(
        initialState: ContentView.initialNavigation(),
        dismissKeyboard: {
            UIApplication.shared.sendAction(
                #selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil
            )
        }
    )

    var body: some View {
        ZStack {
            Group {
                if Self.showsLockScreenTaskFixture {
                    JarvisLockScreenTasksPreview(
                        language: .default
                    )
                } else {
                    ContentView(
                        sessionEpoch: model.contentEpoch,
                        chatTurnRecovery: model.chatTurnRecovery,
                        onColdStartData: coldStartCallback,
                        openedURL: model.openedLink,
                        openedNotification: model.openedNotification
                    )
                }
            }
            // Only sign-out discards the shell; sign-in resets session content explicitly.
            .id(model.signOutGeneration)
            // Backgrounds under the gate hold still: nobody can see them.
            .environment(\.jarvisBackgroundPaused, model.shouldCoverContent)
            .blur(radius: model.shouldCoverContent ? JarvisGateRootMetrics.gateBackgroundBlurRadius : 0)
            .allowsHitTesting(!model.shouldCoverContent)
            .accessibilityElement(children: .contain)
            .accessibilityHidden(model.shouldCoverContent)
        }
        .environmentObject(navigation)
        // An in-app notice sits above the navigation, in the thumb's reach, and never over the gate.
        .overlay(alignment: .bottom) {
            JarvisInAppNoticeHost(center: notices)
                .jarvisPadding(.horizontal, .large)
                .padding(.bottom, JarvisShellMetrics.navHeight)
                .jarvisPadding(.bottom, .medium)
        }
        // The first frames after the static launch screen show the opening's own colour, never a flash of Home.
        .overlay { openingColourCover }
        // The stored theme is applied at the root as well, so the opening cover follows it.
        .preferredColorScheme(storedTheme == "light" ? .light : storedTheme == "dark" ? .dark : nil)
        .task {
            model.refreshOverlay()
            await model.load()
            model.refreshOverlay()
        }
        .onChange(of: model.signOutGeneration) { _, _ in
            navigation.reset()
        }
        .onChange(of: model.shouldCoverContent) { _, covered in
            if covered { navigation.closeSidebar() }
            model.refreshOverlay()
        }
        .onOpenURL { url in
            model.receive(url)
        }
        .onChange(of: scenePhase) { _, phase in
            model.scenePhaseChanged(phase)
        }
        .onReceive(NotificationCenter.default.publisher(for: .jarvisSignInRequired).receive(on: DispatchQueue.main)) { _ in
            model.clientRequestedSignIn()
        }
        .onReceive(NotificationCenter.default.publisher(for: .jarvisSessionRevoked).receive(on: DispatchQueue.main)) { _ in
            model.sessionRevoked()
        }
    }
}

/// The page colour under the opening and the privacy cover: no flash of Home, and it follows the chosen appearance.
private struct JarvisGatePageColour: View {
    @Environment(\.jarvisDesign) private var design

    var body: some View {
        design.palette.page // design-guard: allow opaqueSurfaceFill — privacy gate covers content, no personal picture
            .ignoresSafeArea()
            .accessibilityHidden(true)
    }
}

private struct JarvisGateOverlayView: View {
    @ObservedObject var model: JarvisGateModel

    private var language: JarvisAppLanguage {
        .default
    }

    var body: some View {
        ZStack {
            base
            if model.openingState != .finished {
                JarvisOpeningView(
                    progress: model.openingProgress,
                    isPaused: model.isRenderingPaused,
                    isFinishing: model.openingState == .fading
                )
                .opacity(model.openingState == .visible ? 1 : 0)
            }
        }
        .accessibilityAddTraits(.isModal)
        // This window is hosted outside the app's scene, so SwiftUI never reports the scene's phase to it and the
        // opening's bar would never run. Report the gate's own view of it instead.
        .environment(\.scenePhase, model.isRenderingPaused ? .inactive : .active)
    }

    /// What lies under the opening. While the opening is visible it is a plain colour; as it fades it is the real
    /// screen: the gate's own state, the first run, or Home itself, uncovered.
    @ViewBuilder
    private var base: some View {
        if model.openingState == .visible {
            JarvisGatePageColour()
        } else if model.presentation != .unlocked {
            JarvisGateSurface(
                presentation: model.presentation,
                language: language,
                watchRevocationNotice: model.watchRevocationNotice,
                onPrimaryAction: model.performPrimaryAction
            )
        } else if model.isFirstRunVisible {
            JarvisFirstRunNotificationsStep(
                isAsking: model.isAskingForNotifications,
                onContinue: { Task { await model.continueFirstRun() } },
                onSkip: model.skipFirstRun
            )
        } else if model.shouldCoverContent {
            // The privacy cover: the same page, still.
            JarvisGatePageColour()
        } else {
            Color.clear
        }
    }
}

/// The sign-in, lock, passcode, failed and signed-out screens (ScreenPhoneFirstRun). Look only: which screen shows,
/// and what its one button does, is decided by the model.
private struct JarvisGateSurface: View {
    let presentation: JarvisGatePresentation
    let language: JarvisAppLanguage
    let watchRevocationNotice: String?
    let onPrimaryAction: () -> Void

    private var isSignIn: Bool {
        if case .signIn = presentation { return true }
        return false
    }

    private var isLock: Bool {
        if case .lock = presentation { return true }
        return false
    }

    private var isSigningIn: Bool {
        presentation == .signIn(.signingIn)
    }

    /// The note above the button: what went wrong, or a quiet piece of information.
    private var note: (title: String, message: String?, isCritical: Bool)? {
        if presentation == .signIn(.idle), let watchRevocationNotice {
            return (watchRevocationNotice, nil, false)
        }
        switch presentation {
        case .signIn(.failed): return (language.failed, JarvisGateCopy.failedMessage, true)
        case .signIn(.offline): return (language.offline, JarvisGateCopy.offlineMessage, true)
        case .signIn(.denied): return (JarvisGateCopy.deniedTitle, JarvisGateCopy.deniedMessage, true)
        case .lock(.failed): return (language.faceIDFailed, JarvisGateCopy.faceIDFailedMessage, true)
        case .lock(.signedOut): return (language.signedOut, JarvisGateCopy.signedOutMessage, false)
        default: return nil
        }
    }

    private var buttonTitle: String? {
        switch presentation {
        case .signIn(.idle): language.signIn
        case .signIn(.signingIn): language.signingIn
        case .signIn(.failed), .signIn(.offline), .lock(.failed): language.retry
        case .signIn(.denied): JarvisGateCopy.useAnotherAccount
        case .lock(.passcode): language.usePasscode
        case .lock(.signedOut): language.signIn
        case .loading, .unlocked, .lock(.waiting): nil
        }
    }

    private var lockBody: String? {
        switch presentation {
        case .lock(.waiting): JarvisGateCopy.lockedBody
        case .lock(.passcode): JarvisGateCopy.passcodeBody
        default: nil
        }
    }

    var body: some View {
        JarvisGatePage {
            if isSignIn {
                signInContent
            } else if isLock {
                lockContent
            } else {
                loadingContent
            }
        } actions: {
            actions
        }
        .jarvisAnimation(.easeInOut(duration: JarvisGateRootMetrics.gateStateFadeDuration), value: presentation)
    }

    private var signInContent: some View {
        JarvisThemeVStack(spacing: .small) {
            JarvisBrandMark(isSmall: true)
            JarvisGateText("Jarvis", .title)
            JarvisGateText(JarvisGateCopy.tagline, .body)
        }
    }

    /// The calm moment while the account is being resolved or signed out: the logo and a quiet indicator, no lock.
    private var loadingContent: some View {
        JarvisThemeVStack(spacing: .small) {
            JarvisBrandMark(isSmall: true)
            JarvisGateText("Jarvis", .title)
            JarvisProgressIndicator(title: Text(JarvisGateCopy.loading), controlSize: .small)
        }
    }

    private var lockContent: some View {
        JarvisThemeVStack(spacing: .small) {
            JarvisBrandMark(isSmall: true).opacity(0.5)
            if presentation != .lock(.signedOut) {
                JarvisFaceTile(label: language.faceIDLabel)
                JarvisGateText(JarvisGateCopy.locked, .heading)
                if let lockBody { JarvisGateText(lockBody, .body) }
            } else {
                JarvisGateText("Jarvis", .title)
            }
        }
    }

    private var actions: some View {
        JarvisThemeVStack(spacing: .xSmall) {
            if let note {
                JarvisNote(title: note.title, message: note.message, isCritical: note.isCritical)
                    .jarvisPadding(.bottom, .xSmall)
            }
            if let buttonTitle {
                JarvisLargeButton(
                    title: buttonTitle,
                    role: presentation == .lock(.passcode) ? .plain : .primary,
                    leading: presentation == .signIn(.idle) ? AnyView(JarvisMicrosoftMark()) : nil,
                    isBusy: isSigningIn,
                    identifier: "gate.primaryAction",
                    action: onPrimaryAction
                )
            }
            if isLock { JarvisGateText(JarvisGateCopy.lockNote, .small).jarvisPadding(.top, .xSmall) }
        }
    }
}

private struct JarvisMicrosoftMark: View {
    private static let markSize: CGFloat = 20
    private static let squareSize: CGFloat = 9

    var body: some View {
        HStack(spacing: 2) {
            VStack(spacing: 2) {
                square(Color(red: 242.0 / 255, green: 80.0 / 255, blue: 34.0 / 255))
                square(Color(red: 0, green: 164.0 / 255, blue: 239.0 / 255))
            }
            VStack(spacing: 2) {
                square(Color(red: 127.0 / 255, green: 186.0 / 255, blue: 0))
                square(Color(red: 1, green: 185.0 / 255, blue: 0))
            }
        }
        .frame(width: Self.markSize, height: Self.markSize)
        .accessibilityHidden(true)
    }

    private func square(_ color: Color) -> some View {
        Rectangle()
            .fill(color)
            .frame(width: Self.squareSize, height: Self.squareSize)
    }
}
