import JarvisCore
import LocalAuthentication
import SwiftUI
import UIKit

private enum JarvisGateRootMetrics {
    static let gateBackgroundBlurRadius: CGFloat = 36
    static let gateStateFadeDuration: Double = 0.3
    /// The opening's page leaving as the particles burst into Home, or at once on a skip.
    static let openingRevealDuration: Double = 0.45
    static let openingSkipRevealDuration: Double = 0.2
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

extension JarvisAppLanguage {
    static var current: JarvisAppLanguage {
        .default
    }
}

private extension JarvisAppLanguage {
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
            window.isUserInteractionEnabled = model.blocksTouches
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
        // Once Home is usable, touches pass through to it.
        overlay.isUserInteractionEnabled = model.blocksTouches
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

/// The cold-start opening screen's life: shown, then gone for the rest of the process.
private enum JarvisOpeningState: Equatable {
    case visible, finished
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
    @Published private(set) var openingRun = JarvisOpeningRun()
    /// The page under the opening has gone, so Home (or the gate) shows while the particles leave.
    @Published private(set) var openingRevealsHome = false
    let openingReporter = JarvisOpeningReporter()
    let openingTiming: JarvisOpeningTiming
    @Published private(set) var openingField: JarvisGravityField?
    private let openingMemory = JarvisOpeningMemory()
    private var openingSchedule: Task<Void, Never>?
    @Published private(set) var contentEpoch = 0
    @Published private(set) var signOutGeneration = 0
    @Published private(set) var watchRevocationNotice: String?
    @Published private(set) var firstRunStep: JarvisFirstRunStep? {
        didSet { linkAccessMayHaveChanged() }
    }
    @Published private(set) var isAskingForNotifications = false
    @Published private var cover = JarvisPrivacyCover() {
        didSet {
            // Coming back after Face ID starts the opening's unlocked part.
            if presentation == .unlocked { updateOpening() }
            linkAccessMayHaveChanged()
        }
    }
    private var isPrivacyCoverVisible: Bool { cover.isVisible }
    /// The link the gate has let through; ContentView opens it.
    @Published private(set) var openedLink: JarvisOpenedURL?
    /// The tapped notification the gate has let through; ContentView opens it.
    @Published private(set) var openedNotification: JarvisOpenedNotification?
    /// Chat turn recovery lives above ContentView so sign-out, session revocation, and 401 expiry invalidate
    /// active pre-ack tasks, leases, waiters, and remembered turns synchronously — even when off Chat or before
    /// `signOutGeneration` recreates ContentView.
    let chatTurnRecovery = JarvisChatTurnRecoveryStore()
    let pageDrafts = JarvisPageDraftRecovery<JarvisTaskDraft>()

    private var heldLinks = JarvisNotificationGate()
    let responses = JarvisNotificationResponses()
    private var heldLinkExpiry: Task<Void, Never>?
    private let policy = JarvisGatePolicy()
    private let tokenStore: KeychainTokenStore?
    private let provider: MicrosoftAccessTokenProvider?
    private let client: JarvisClient?
    private let overlay = JarvisGateOverlay()
    private var isSigningOut = false
    /// Raised by an expiry or a sign-out: an unlock asked for before it changes nothing.
    private var sessionEndings = 0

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

    /// Navigation is last-wins. Each distinct action waits separately for this unlock and keeps its original deadline.
    func receive(_ url: URL) {
        receive(JarvisNotificationTap(.link(url), account: openingMemory.account))
    }

    private func receive(_ tap: JarvisNotificationTap) {
        guard tap.account == openingMemory.account else { return }
        apply([heldLinks.receive(tap, access: linkAccess, now: Date())])
    }

    private func receiveNotificationTaps() {
        JarvisNotificationTarget.discardLegacyStoredTargets()
        JarvisApprovalNotificationCoordinator.shared.tapHandler = { [weak self] tap in
            self?.receive(tap)
        }
        // A Control Centre control opens the app through an intent, not a URL; its link takes the same way in.
        JarvisWidgetLinkInbox.shared.handler = { [weak self] url in
            self?.receive(url)
        }
    }

    private func linkAccessMayHaveChanged() {
        responses.accessChanged(linkAccess, signingOut: isSigningOut)
        apply(heldLinks.accessChanged(linkAccess, now: Date()))
    }

    private func authenticationDidNotSucceed() {
        responses.abandon()
        apply(heldLinks.abandon())
    }

    private func authenticationFellBackToPasscode() {
        heldLinks.fellBackToPasscode()
    }

    private func apply(_ outcomes: [JarvisNotificationGate.Outcome]) {
        for outcome in outcomes {
            switch outcome {
            case .nothing, .held: break
            case .open(let tap):
                guard tap.account == openingMemory.account else { continue }
                switch tap.item {
                case .link(let url): openedLink = JarvisOpenedURL(url: url)
                case .notification(let target): openedNotification = JarvisOpenedNotification(target: target)
                case .reminder, .response: responses.send(tap, client: client)
                }
            case .dropped(let tap):
                if linkAccess != .signedOut { responses.dropped(tap) }
            }
        }
        heldLinkExpiry?.cancel()
        guard let next = heldLinks.nextExpiry else { return }
        heldLinkExpiry = Task { [weak self] in
            try? await Task.sleep(for: .seconds(max(0, next.timeIntervalSinceNow) + 0.1))
            guard !Task.isCancelled, let self else { return }
            self.apply(self.heldLinks.expire(now: Date()))
        }
    }

    func retry(_ id: UUID, confirmDelete: Bool = false) {
        guard !isOverlayVisible, linkAccess == .open else { return }
        responses.retry(id, client: client, confirmDelete: confirmDelete)
    }

    /// The overlay window stays up while the opening runs, even once Home no longer needs covering.
    var isOverlayVisible: Bool {
        shouldCoverContent || openingState != .finished
    }

    /// Nothing under the overlay takes a touch while it covers Home, so a skip tap never reaches Home.
    var blocksTouches: Bool {
        shouldCoverContent || openingState == .visible
    }

    /// Inactive or backgrounded after the opening was seen unlocked: it, with its name and counts, is not drawn. Face
    /// ID's own inactive phase comes before that and keeps the spiral up.
    var hidesOpening: Bool {
        presentation == .unlocked && openingRun.isHidden(behindCover: isPrivacyCoverVisible)
    }

    /// Behind the opening and every gate screen. Read from the shared Appearance, so a sync shows at once; the private
    /// picture only unlocked, in view and on this phone, otherwise the plain page.
    var gateBackdrop: JarvisBackdropState {
        let chosen = JarvisNativeAppearance.shared.gateBackdrop
        let picture = chosen?.revision.flatMap { JarvisBackdropPictures.shared.picture(for: $0) }
        guard let choice = chosen?.underOpening(isUnlocked: presentation == .unlocked,
                                                isCovered: isPrivacyCoverVisible, hasPicture: picture != nil)
        else { return JarvisBackdropState(isPlain: true) }
        return JarvisBackdropState(choice: choice, picture: picture)
    }

    /// Decorative motion holds still under the cover, but not while the opening runs through Face ID.
    var isRenderingPaused: Bool {
        isPrivacyCoverVisible && !(openingState == .visible && openingRun.unlockedAt == nil)
    }

    init() {
        // The opening shows on every cold start (this model lives for the whole process) unless it is switched off.
        let showsOpening = JarvisOpening.isEnabled
            && (!Self.launchesFixture || Self.holdsOpeningForPreview || Self.runsOpeningInTest)
        openingState = showsOpening ? .visible : .finished
        openingTiming = .make(motionScale: JarvisNativeAppearance.shared.themeProfile.motionScale,
                              reduceMotion: UIAccessibility.isReduceMotionEnabled)
        openingField = showsOpening ? JarvisGravityField() : nil
        if Self.isNavigationFixture {
            tokenStore = nil
            provider = nil
            client = nil
            presentation = .unlocked
            cover = JarvisPrivacyCover(isVisible: false)
            connectOpening()
            return
        }
        tokenStore = try? KeychainTokenStore()
        if let provider = try? MicrosoftAccessTokenProvider(),
           let client = try? JarvisComposition.makeClient(
               accessTokenProvider: provider, sessionOwnerID: { provider.sessionOwnerID }
           ) {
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
        connectOpening()
    }

    func load() async {
        // Begun here rather than by the view, so the opening always ends; a fixture starts already unlocked.
        openingRun.begin(at: Date())
        updateOpening()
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
                cover = JarvisPrivacyCover(isVisible: false)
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
            cover = JarvisPrivacyCover(isVisible: false)
            return
        }
        if ProcessInfo.processInfo.arguments.contains("--screenshot-lockscreen-task-fixture") {
            presentation = .unlocked
            cover = JarvisPrivacyCover(isVisible: false)
            return
        }
#endif
        guard let tokenStore else {
            JarvisWidgetSnapshotPublisher.shared.invalidate()
            presentation = .signIn(.failed)
            return
        }

        do {
            let session = try await tokenStore.readSession()
            let token = session?.token
            pageDrafts.activate(ownerID: session?.ownerID, epoch: contentEpoch)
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
                if cover.unlockFinished(now: Date(), policy: policy) {
                    presentation = .lock(.waiting)
                    await authenticate()
                    return
                }
                presentation = .unlocked
                await registerForNotificationsUnlessFirstRun()
                await JarvisApprovalNotificationCoordinator.shared.refresh(language: .current)
                Task { await JarvisGroceryCoordinator.shared.resume() }
            }
        } catch {
            presentation = .signIn(.failed)
        }
    }

    /// The phase at first appearance, which `scenePhaseChanged` never sees.
    func observeScene(_ phase: ScenePhase) {
        cover.observe(isSceneActive: phase == .active)
    }

    func scenePhaseChanged(_ phase: ScenePhase) {
        switch phase {
        case .inactive:
            cover.left()
        case .background:
            // Coming back is a warm resume, so the opening ends here.
            if openingState == .visible { finishOpening() }
            cover.left(backgroundedAt: Date())
            responses.abandon()
            apply(heldLinks.abandon())
            JarvisTaskActivityBackgroundRefresh.shared.schedule()
        case .active:
            if !Self.isNavigationFixture {
                CarScheduleActivityAttributes.clearActivities(expiredOnly: true)
                Task { await JarvisWatchBridge.shared.refreshDictationCredential() }
                JarvisNativeAppearance.shared.restorePrimaryIconIfNeeded()
            }
            if cover.returned(isUnlocked: presentation == .unlocked, now: Date(), policy: policy) {
                presentation = .lock(.waiting)
                Task { await authenticate() }
            } else if presentation == .unlocked, !Self.isNavigationFixture {
                Task {
                    if firstRunStep == nil {
                        await JarvisApprovalNotificationCoordinator.shared.registerForRemoteNotificationsIfTokenMissing()
                    }
                    await JarvisStartPriority.live.clear()
                    await JarvisApprovalNotificationCoordinator.shared.refresh(language: .current)
                }
                Task {
                    await JarvisStartPriority.liveCall.clear()
                    await JarvisWidgetSnapshotPublisher.shared.refresh()
                }
                Task { await JarvisGroceryCoordinator.shared.resume() }
            }
        @unknown default:
            cover.left()
        }
        refreshOverlay()
    }

    func refreshOverlay() {
        overlay.update(visible: isOverlayVisible, model: self)
        // A notice for an event that arrives while the app is open can show only over a usable Home.
        JarvisInAppNoticeCenter.shared.setHostAvailable(
            presentation == .unlocked && !shouldCoverContent && openingState == .finished)
    }

    // MARK: Opening screen

    /// Source cards fly in only after Face ID: the ones last answered as connected for this sign-in, plus Location when
    /// it is on and allowed right now. Reads that answer meanwhile add to them or take them back.
    private func revealOpeningSources() {
        var sources = Set(openingMemory.sources)
        if JarvisDeviceLocation.shared.isSharingLocation {
            sources.insert(.location)
        } else {
            sources.remove(.location)
        }
        for source in JarvisOpeningSource.allCases where sources.contains(source) {
            openingSource(source, connected: true)
        }
    }

    private func openingSource(_ source: JarvisOpeningSource, connected: Bool) {
        guard openingState == .visible, presentation == .unlocked, openingRun.unlockedAt != nil,
              openingRun.plan(openingTiming).ending == nil, var field = openingField else { return }
        let frame = openingRun.frame(at: Date(), timing: openingTiming)
        if connected {
            field.add(source, at: frame.time, latestBreak: openingTiming.isStill ? nil : frame.burst.map { $0 - 0.2 })
        } else {
            field.remove(source, at: frame.time)
        }
        openingField = field
    }

    private func connectOpening() {
        openingReporter.onStep = { [weak self] step, status, count in
            self?.openingStep(step, status, count: count)
        }
        openingReporter.onRouteAway = { [weak self] in self?.openingRoutedAway() }
        if openingState == .visible {
            JarvisOpeningEvidence.onSource = { [weak self] source, connected in
                self?.openingSource(source, connected: connected)
            }
        }
    }

    private func updateOpening() {
        guard openingState == .visible, !Self.holdsOpeningForPreview else { return }
        switch presentation {
        case .loading, .lock(.waiting):
            break
        case .unlocked:
            let isFirst = openingRun.unlockedAt == nil
            openingRun.unlock(at: Date(), isCovered: isPrivacyCoverVisible)
            // Not seen yet: the cover's lift calls this again.
            if openingRun.unlockedAt == nil { break }
            if firstRunStep != nil {
                openingRun.end(.attention, at: Date())
            } else if isFirst {
                revealOpeningSources()
                loadOwnerName()
            }
        case .signIn, .lock:
            // Nothing personal stays on the way to the gate.
            openingRun.summary = JarvisOpeningSummary()
            if openingField?.cards.isEmpty == false { openingField = JarvisGravityField() }
            openingRun.end(.attention, at: Date())
        }
        scheduleOpening()
    }

    /// The given name for the Ready line: the one kept for this sign-in, else read once after unlock.
    private func loadOwnerName() {
        let account = openingMemory.account
        openingRun.summary.ownerName = openingMemory.ownerName
        guard openingMemory.ownerName == nil, let client else { return }
        Task { [weak self] in
            guard let name = try? await JarvisSettingsClient(client: client).loadOwnerProfile().name,
                  let given = JarvisOpeningSummary.givenName(name), let self,
                  !JarvisComposition.accountAccessSuspended,
                  self.openingMemory.setOwnerName(given, account: account),
                  self.presentation == .unlocked else { return }
            self.openingRun.summary.ownerName = given
        }
    }

    private func openingStep(_ step: JarvisOpeningStep, _ status: JarvisOpeningStepStatus, count: Int?) {
        guard openingState == .visible else { return }
        openingRun.report(step, status, count: count, at: Date(), timing: openingTiming)
        scheduleOpening()
    }

    private func openingRoutedAway() {
        guard openingState == .visible else { return }
        openingRun.routeAway(at: Date())
        scheduleOpening()
    }

    /// A tap or the VoiceOver action, only after unlock: never a way past Face ID.
    func skipOpening() {
        guard openingState == .visible, presentation == .unlocked, !isPrivacyCoverVisible else { return }
        openingRun.end(.skipped, at: Date())
        scheduleOpening()
    }

    private func scheduleOpening() {
        openingSchedule?.cancel()
        guard openingState == .visible, !Self.holdsOpeningForPreview, let start = openingRun.startedAt else { return }
        let plan = openingRun.plan(openingTiming)
        if plan.ending != nil { revealUnderOpening(JarvisGateRootMetrics.openingSkipRevealDuration) }
        guard let finish = plan.finish else { return }
        let wait = { (after: TimeInterval) in max(0, start.addingTimeInterval(after).timeIntervalSinceNow) }
        openingSchedule = Task { [weak self] in
            if let burst = plan.burst {
                try? await Task.sleep(for: .seconds(wait(burst)))
                guard !Task.isCancelled, let self else { return }
                self.openingRun.commitBurst(timing: self.openingTiming)
                self.revealUnderOpening(JarvisGateRootMetrics.openingRevealDuration)
            }
            try? await Task.sleep(for: .seconds(wait(finish)))
            guard !Task.isCancelled else { return }
            self?.finishOpening()
        }
    }

    private func revealUnderOpening(_ duration: Double) {
        guard !openingRevealsHome else { return }
        JarvisMotion.animate(.easeOut(duration: duration),
                             profileScale: JarvisNativeAppearance.shared.themeProfile.motionScale,
                             reduceMotion: false) { openingRevealsHome = true }
        refreshOverlay()
    }

    /// Removes the opening for the rest of the process. It only moves forward, so repeated events cannot restart it.
    private func finishOpening() {
        openingSchedule?.cancel()
        openingSchedule = nil
        openingState = .finished
        openingField = nil
        JarvisOpeningEvidence.onSource = nil
        refreshOverlay()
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
            // Reading under the new owner removes a previous owner's chosen card.
            _ = await MessageOwnCard.read()
            // The server judges a new sign-in again.
            JarvisFactoryVerdicts.shared.allow()
            openingMemory.startAccount()
            watchRevocationNotice = nil
            JarvisWatchBridge.shared.configure(client: client)
            await JarvisAppCache.clear()
            pageDrafts.activate(ownerID: provider?.sessionOwnerID, epoch: contentEpoch + 1)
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
        sessionEndings += 1
        // The sign-in being left, named before anything is awaited: only that one is removed below.
        let leaving = Result { try tokenStore?.storedToken() }
        pageDrafts.clear()
        openedNotification = nil
        openedLink = nil
        linkAccessMayHaveChanged()
        JarvisComposition.setAccountAccessSuspended(true)
        // Only a deliberate sign-out discards what Home still owes; a lapsed session keeps it for the owner. Said here
        // because the line above does nothing while access is already suspended.
        JarvisWidgetSnapshotPublisher.shared.briefing.signOut()
        // Before anything can fail: the opening drops what it knows, and reads still on their way record nothing.
        JarvisBadges.shared.signOut(to: openingMemory.startAccount())
        openingRun.summary = JarvisOpeningSummary()
        chatTurnRecovery.invalidate()
        VoiceScreenModel.shared.invalidateTypedHandoff()
        // Before anything can fail: a sign-out always forgets the Live conversation, unlike a lapsed session.
        VoiceLiveRecovery().save(nil)
        defer { isSigningOut = false }
        presentation = .loading
        if openingState == .visible { finishOpening() }
        refreshOverlay()
        await MessageOwnCard.remove()
        let watchRevoked = await JarvisWatchBridge.shared.disconnect()
        // While the session still exists, so Jarvis can be told the grocery list is unlinked.
        let groceriesUnlinked = await JarvisGroceryCoordinator.shared.signOut()
        if let sessionID = VoiceLiveActivityActions.session?.liveActivitySessionID {
            try? await VoiceLiveActivityActions.perform(sessionID: sessionID, command: .end)
        }
        let pushRemoved = await JarvisApprovalNotificationCoordinator.shared.unregisterDeviceToken()
        do {
            if let token = try leaving.get() { _ = try await tokenStore?.delete(matching: token) }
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
                pushRemoved ? nil : "Notifications for this iPhone could not be removed. Sign in when online, then sign out again to retry.",
            ] as [String?]).compactMap { $0 }
            watchRevocationNotice = notices.isEmpty ? nil : notices.joined(separator: " ")
            presentation = .signIn(.idle)
        } catch {
            presentation = .signIn(.denied)
        }
    }

    func sessionRevoked() {
        // The revoked sign-in is already gone from the store, so one held or being made is its replacement.
        guard presentation != .signIn(.signingIn), tokenStore?.holdsSession() != true else { return }
        responses.reset()
        pageDrafts.clear()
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
        // A late or queued prompt about a replaced sign-in must not gate the one held now.
        guard !Self.isNavigationFixture, tokenStore?.holdsSession() != true else { return }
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
            sessionEndings += 1
            JarvisComposition.setAccountAccessSuspended(true)
            chatTurnRecovery.invalidate()
            VoiceScreenModel.shared.invalidateTypedHandoff()
            presentation = .lock(.signedOut)
            Task { await JarvisWatchBridge.shared.disconnect() }
        }
    }

    private func authenticate(usingPasscode: Bool = false) async {
        guard case .lock = presentation, presentation != .lock(.signedOut) else { return }
        // Face ID answers for the session it was asked under: one that ends meanwhile stays ended.
        let asked = sessionEndings
        cover.authenticationStarted()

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
            guard asked == sessionEndings else { return }
            await decideFirstRun()
            guard asked == sessionEndings else { return }
            if cover.unlockFinished(now: Date(), policy: policy) {
                presentation = .lock(.waiting)
                await authenticate()
                return
            }
            // A refusal during sign-in has no screen to show it, but it removed the session all the same.
            if tokenStore?.holdsSession() == false {
                sessionExpired()
                return
            }
            presentation = .unlocked
            if let client {
                JarvisWidgetSnapshotPublisher.shared.configure(client: client)
                JarvisFactoryVerdicts.shared.connect(JarvisFactoryClient(client: client))
                JarvisWatchBridge.shared.configure(client: client)
            }
            await registerForNotificationsUnlessFirstRun()
            await JarvisApprovalNotificationCoordinator.shared.refresh(language: .current)
            Task { await JarvisGroceryCoordinator.shared.resume() }
        } catch let error as LAError where error.code == .biometryLockout || error.code == .userFallback {
            guard asked == sessionEndings else { return }
            if usingPasscode {
                authenticationDidNotSucceed()
            } else {
                authenticationFellBackToPasscode()
            }
            presentation = .lock(.passcode)
        } catch {
            guard asked == sessionEndings else { return }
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

    /// The gate's background over the first frames; see the overlay in `body`.
    @ViewBuilder
    private var launchCover: some View {
        if (model.openingState == .visible && !model.openingRevealsHome) || model.presentation == .loading {
            JarvisGateBackground()
                .environment(\.jarvisBackdrop, model.gateBackdrop)
        }
    }

    @Environment(\.scenePhase) private var scenePhase
    @AppStorage("jarvis.appTheme") private var storedTheme = "system"
    @StateObject private var model = JarvisGateModel()
    @State private var presentedUndoID: UUID?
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
        let visible = !model.isOverlayVisible && model.linkAccess == .open ? model.responses.receipt : nil
        let review = visible?.preview != nil ? visible : nil
        ZStack {
            Group {
                if Self.showsLockScreenTaskFixture {
                    JarvisLockScreenTasksPreview(
                        language: .default
                    )
                } else {
                    ContentView(
                        sessionEpoch: model.contentEpoch,
                        pageDrafts: model.pageDrafts,
                        chatTurnRecovery: model.chatTurnRecovery,
                        openedURL: model.openedLink,
                        openedNotification: model.openedNotification
                    )
                }
            }
            // Only sign-out discards the shell; sign-in resets session content explicitly.
            .id(model.signOutGeneration)
            .environment(\.jarvisOpening, model.openingState == .visible ? model.openingReporter : nil)
            // Backgrounds under the gate hold still: nobody can see them.
            .environment(\.jarvisBackgroundPaused, model.shouldCoverContent)
            .blur(radius: model.shouldCoverContent ? JarvisGateRootMetrics.gateBackgroundBlurRadius : 0)
            .allowsHitTesting(!model.blocksTouches)
            .accessibilityElement(children: .contain)
            .accessibilityHidden(model.blocksTouches)
        }
        .environmentObject(navigation)
        .alert("Undo task creation?", isPresented: Binding(
            get: { review != nil && presentedUndoID == review?.id },
            set: { if !$0, presentedUndoID == review?.id { presentedUndoID = nil } }
        ), presenting: review) { preview in
            Button("Delete task", role: .destructive) {
                model.retry(preview.id, confirmDelete: true)
            }
            Button("Cancel", role: .cancel) { model.responses.dismiss(preview.id) }
        } message: { preview in
            Text(preview.preview ?? "")
        }
        .task(id: review?.id) {
            // Let SwiftUI dismiss the previous alert before presenting another task.
            await Task.yield()
            if !Task.isCancelled { presentedUndoID = review?.id }
        }
        // An in-app notice sits above the navigation, in the thumb's reach, and never over the gate.
        .overlay(alignment: .bottom) {
            Group {
                if notices.current == nil, let receipt = visible, receipt.preview == nil {
                    JarvisToast(
                        text: receipt.text,
                        actionTitle: receipt.openTasks ? "Tasks" : (receipt.retry == nil ? nil : "Retry"),
                        action: receipt.openTasks ? {
                            model.responses.dismiss(receipt.id)
                            model.receive(JarvisWidgetLink.url(for: .notes))
                        } : (receipt.retry == nil ? nil : { model.retry(receipt.id) }),
                        dismissLabel: "Dismiss",
                        onDismiss: { model.responses.dismiss(receipt.id) },
                        isStacked: true
                    )
                    .padding(.bottom, JarvisBottomStack.shared.height)
                    .id(receipt.id)
                    .onAppear { AccessibilityNotification.Announcement(receipt.text).post() }
                    .task(id: receipt.id) {
                        guard receipt.transient else { return }
                        do { try await Task.sleep(for: JarvisInAppNoticeCenter.lifetime) } catch { return }
                        model.responses.dismiss(receipt.id)
                    }
                } else {
                    JarvisInAppNoticeHost(center: notices)
                }
            }
            .jarvisPadding(.horizontal, .large)
            .padding(.bottom, JarvisShellMetrics.navHeight)
            .jarvisPadding(.bottom, .medium)
        }
        // The first frames after the static launch screen show the gate's own background, never a flash of Home.
        .overlay { launchCover }
        // The stored theme is applied at the root as well, so the launch cover follows it.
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
        .onChange(of: scenePhase, initial: true) { _, phase in
            model.observeScene(phase)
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

/// Behind Gravity and the privacy cover: the gate's backdrop, never the live orb. It never transitions: it is there
/// at once, and a private picture is gone in the frame the owner leaves.
private struct JarvisGateBackground: View {
    var body: some View {
        JarvisScreenBackground()
            .transaction { $0.animation = nil }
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
            if model.openingState == .visible, !model.hidesOpening, let field = model.openingField {
                JarvisOpeningView(
                    run: model.openingRun, timing: model.openingTiming, field: field,
                    reporter: model.openingReporter,
                    isUnlocked: model.presentation == .unlocked && model.openingRun.unlockedAt != nil,
                    onSkip: model.skipOpening
                )
                // A gate that needs Dan takes taps while the particles still leave.
                .allowsHitTesting(model.openingRun.plan(model.openingTiming).ending != .attention)
            }
            // A reveal still fading out keeps what it last drew, so cover it at once when the owner leaves.
            if model.hidesOpening && !model.isFirstRunVisible {
                JarvisGateBackground().transition(.identity)
            }
        }
        // The gate is outside the app's window, so it brings the backdrop to its own screens.
        .environment(\.jarvisBackdrop, model.gateBackdrop)
        .accessibilityAddTraits(.isModal)
        // This window is hosted outside the app's scene, so SwiftUI never reports the scene's phase to it and the
        // opening's timeline would never run. Report the gate's own view of it instead.
        .environment(\.scenePhase, model.isRenderingPaused ? .inactive : .active)
    }

    /// What lies under the opening. While it gathers it is the backdrop; then the real screen: the gate's own state,
    /// the first run, or Home itself, uncovered.
    @ViewBuilder
    private var base: some View {
        if model.openingState == .visible && !model.openingRevealsHome {
            JarvisGateBackground()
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
            // The privacy cover: the same background, still.
            JarvisGateBackground()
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
        JarvisGatePage(isRaised: isSignIn) {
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
        JarvisThemeVStack(spacing: .compact) {
            JarvisBrandMark(isSmall: true)
            JarvisGateText("Jarvis", .title)
            JarvisGateText(JarvisGateCopy.tagline, .body).jarvisPadding(.top, .xxSmall)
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
                    .jarvisPadding(.bottom, .small)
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

/// The sign-in button's mark (`.jv-pfms`): four 8 pt squares, 2 pt apart, in the button's own ink.
private struct JarvisMicrosoftMark: View {
    private static let squareSize: CGFloat = 8

    var body: some View {
        HStack(spacing: 2) {
            VStack(spacing: 2) {
                square
                square
            }
            VStack(spacing: 2) {
                square
                square
            }
        }
        .opacity(0.9)
        .accessibilityHidden(true)
    }

    private var square: some View {
        Rectangle()
            .frame(width: Self.squareSize, height: Self.squareSize)
    }
}
