import Combine
import JarvisCore
import SwiftUI
import UIKit

struct ContentView: View {
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.jarvisBackgroundPaused) private var backgroundPaused
    @Environment(\.jarvisOpening) private var opening
    @AppStorage("jarvis.appTheme") private var storedTheme = "system"
    @EnvironmentObject private var navigation: JarvisNavigationModel
    @StateObject private var sessionDependencies: SessionDependencies
    @StateObject private var voiceModel: VoiceScreenModel
    @StateObject private var healthSyncModel = JarvisHealthSyncModel()
    @Namespace private var carryOver
    @State private var chatHandoff: JarvisChatHandoff?
    /// A `mailto:` link waiting for Mail to open it as a new message.
    @State private var mailLink: JarvisMailLink?
    /// Chat turn recovery is owned above ContentView by the gate model so sign-out and 401 expiry invalidate it
    /// synchronously even when off Chat or while `signOutGeneration` replaces the shell.
    private let injectedChatTurnRecovery: JarvisChatTurnRecoveryStore?
    @State private var fallbackChatTurnRecovery: JarvisChatTurnRecoveryStore?
    /// Dictate lives above Home so a capture still answers after the owner leaves Home and comes back.
    @State private var dictateCapture = JarvisDictateCapture()
    @StateObject private var captureDictation = ChatDictation()
    @State private var dictateRequested = false
    @State private var mailRefresh: Task<Void, Never>?
    @State private var openSwipeRow: JarvisOpenSwipeRow?
    @State private var openingProactiveItemID: String?
    @State private var alertRequest: UUID?
    @State private var proactiveOpenError: String?
    @State private var openingReplyTarget: JarvisReplyNotificationTarget?
    @State private var replyOpenRevision = 0
    @State private var proactiveOpenRevision = 0
    @State private var handledOpenedNotificationID: UUID?
    @State private var handledOpenedURLID: UUID?
    @State private var calendarOpenRequest: JarvisCalendarOpenRequest?
    @State private var shell = JarvisShellModel()
    /// The window's safe area, reported by UIKit after layout (`JarvisWindowInsetsReader`). Never read from the
    /// window while a body is evaluated: that re-enters SwiftUI's update and freezes the shell (#2395).
    @State private var windowInsets: EdgeInsets?
    @StateObject private var keyboard = JarvisKeyboardObserver()
    private var workspaceRuntime: WorkspaceRuntime { sessionDependencies.workspaceRuntime }
    private var todayModel: JarvisTodayModel { sessionDependencies.todayModel }

    /// Chat was refused a Home message, so Home reads the briefing again instead of offering it until it ages out.
    private var rereadHomeBriefing: @MainActor (JarvisHomeBriefingRef?) -> Void {
        { [briefing = todayModel.briefing] ref in Task { await briefing.reloadAfterRefusal(of: ref) } }
    }
    private var chatClient: JarvisClient? { sessionDependencies.chatClient }
    private var startupError: String? { sessionDependencies.startupError }
    private let fixtureMode: Bool
    private let navigationFixtureMode: Bool
    private var settingsClient: JarvisSettingsClient? { sessionDependencies.settingsClient }
    @State private var notesClient: JarvisNotesClient?
    @State private var notesSelectedTab: JarvisNotesTab = .notes
    @State private var proactiveSelectedTab: JarvisProactiveTab = .log
    /// Set by "Check Live usage" on an ended Live call: the next arrival at Usage opens the Live panel with a report
    /// read from the server. Cleared when Usage is left, so an ordinary visit afterwards is unchanged.
    @State private var usageOpensLiveCheck = false
    /// A quick action from Home waiting for its page; the page clears it.
    @State private var quickAction: JarvisQuickAction?
    @State private var requestedHealthTab: JarvisHealthTab?
    @State private var healthEnergyRevision = 0
    @State private var pendingNotePath: String?
    @State private var pendingSettingsPage: JarvisSettingsPageID?
    @State private var healthClient: JarvisHealthClient?
    @State private var usageClient: JarvisUsageClient?
    @State private var usageProviders = JarvisProviderUsageStore()
    @State private var statusClient: JarvisStatusClient?
    @State private var proactiveClient: JarvisProactiveClient?
    /// Proactive settings live above the Proactive page so asynchronous saves and late edits survive
    /// switching between Log/Checks/Settings or leaving and returning to Proactive.
    @State private var proactiveSettingsModel: JarvisProactiveSettingsModel
    /// Owner controls that sit inside existing pages (watches, reminders, outreach, budget, voice) share this one store.
    @State private var ownerControls: JarvisOwnerControlsModel
    @State private var factoryClient: JarvisFactoryClient?
    private let factoryScreenshot: JarvisFactoryScreenshotConfiguration?
    private let factoryFixtureMode: Bool
    private let healthScreenshotState: String?
    private let activityScreenshotState: String?
    private let sessionEpoch: Int
    private let openedURL: JarvisOpenedURL?
    private let openedNotification: JarvisOpenedNotification?
    @State private var appliedSessionEpoch: Int

    private var chatTurnRecovery: JarvisChatTurnRecoveryStore {
        if let injectedChatTurnRecovery {
            return injectedChatTurnRecovery
        }
        if let fallbackChatTurnRecovery {
            return fallbackChatTurnRecovery
        }
        return JarvisChatTurnRecoveryStore(initialEpoch: sessionEpoch)
    }

    private var language: JarvisAppLanguage {
        .default
    }

    /// Launch arguments that switch on fixtures and capture states. Only a Debug simulator build reads them; Release
    /// and device builds see none, so no argument can fake data, open a screen or skip the lock there.
    static var launchArguments: [String] {
#if DEBUG && targetEnvironment(simulator)
        ProcessInfo.processInfo.arguments
#else
        []
#endif
    }

    @MainActor
    init(
        client: JarvisClient? = nil, sessionEpoch: Int = 0,
        pageDrafts: JarvisPageDraftRecovery<JarvisTaskDraft>? = nil,
        chatTurnRecovery: JarvisChatTurnRecoveryStore? = nil,
        openedURL: JarvisOpenedURL? = nil,
        openedNotification: JarvisOpenedNotification? = nil
    ) {
        self.sessionEpoch = sessionEpoch
        self.injectedChatTurnRecovery = chatTurnRecovery
        _fallbackChatTurnRecovery = State(
            initialValue: chatTurnRecovery == nil
                ? JarvisChatTurnRecoveryStore(initialEpoch: sessionEpoch)
                : nil
        )
        self.openedURL = openedURL
        self.openedNotification = openedNotification
        _appliedSessionEpoch = State(initialValue: sessionEpoch)
        let arguments = ContentView.launchArguments
#if targetEnvironment(simulator)
        let navigationFixtureMode = arguments.contains("--ui-test-navigation")
        let calendarChangeFixture = arguments.contains("--screenshot-calendar-change-fixture")
#else
        let navigationFixtureMode = false
        let calendarChangeFixture = false
#endif
        let settingsPreview = arguments.contains("--screenshot-settings-fixture")
        let voiceConnectionScreenshot = arguments.contains("--screenshot-voice-connection-lost")
        let factoryScreenshot = JarvisFactoryScreenshotConfiguration.parse(arguments: arguments)
#if DEBUG
        let factoryFixtureMode = navigationFixtureMode || arguments.contains("--screenshot-factory-fixture")
#else
        let factoryFixtureMode = false
#endif
        let healthFixtureMode = navigationFixtureMode || arguments.contains("--screenshot-health-fixture")
        let healthState = healthFixtureMode ? arguments.first(where: {
            $0.hasPrefix("--screenshot-health-state=")
        })?.components(separatedBy: "=").last : nil
        let activityScreenshotState = arguments
            .first(where: { $0.hasPrefix("--screenshot-activity-state=") })
            .map { String($0.dropFirst("--screenshot-activity-state=".count)) }
            .flatMap { $0 == "empty" || $0 == "active" ? $0 : nil }
        self.activityScreenshotState = activityScreenshotState
        let fixtureMode = settingsPreview
            || voiceConnectionScreenshot
            || arguments.contains("--screenshot-chat-fixture")
            || activityScreenshotState != nil
            || factoryFixtureMode
            || healthFixtureMode
            || calendarChangeFixture
        healthScreenshotState = healthState
        self.fixtureMode = fixtureMode
        self.navigationFixtureMode = navigationFixtureMode
        self.factoryScreenshot = factoryScreenshot
        self.factoryFixtureMode = factoryFixtureMode
        _voiceModel = StateObject(
            wrappedValue: fixtureMode || navigationFixtureMode
                ? VoiceScreenModel(screenshotConnectionLost: voiceConnectionScreenshot) : .shared
        )
        let todayNotesClient = Self.makeNotesClient(fixtureMode: fixtureMode)
        _notesClient = State(initialValue: todayNotesClient)
        let todayFixtureData = navigationFixtureMode && arguments.contains("--ui-test-today")
        _sessionDependencies = StateObject(
            wrappedValue: SessionDependencies.make(
                injectedClient: client,
                pageDrafts: pageDrafts,
                fixtureMode: fixtureMode,
                calendarChangeFixture: calendarChangeFixture,
                emptyActivity: activityScreenshotState == "empty",
                notesClient: todayNotesClient,
                todayFixtureData: todayFixtureData
            )
        )
        _healthClient = State(initialValue: healthFixtureMode
            ? (healthState == nil ? JarvisHealthPreview.makeClient()
                : try? JarvisHealthLiftFixture.makeClient(empty: healthState == "empty"))
            : Self.makeHealthClient(fixtureMode: fixtureMode))
        let insightsClient = fixtureMode || navigationFixtureMode ? JarvisInsightsFixture.makeClient() : Self.makeInsightsClient()
        let initialProactiveClient = insightsClient.map { JarvisProactiveClient(client: $0) }
        _usageClient = State(initialValue: insightsClient.map { JarvisUsageClient(client: $0) })
        _statusClient = State(initialValue: insightsClient.map { JarvisStatusClient(client: $0) })
        _proactiveClient = State(initialValue: initialProactiveClient)
        _proactiveSettingsModel = State(initialValue: Self.makeProactiveSettingsModel(client: initialProactiveClient))
        // Home, the Lock Screen widget and Proactive read the one shared briefing store; fixtures keep a private one.
        _ownerControls = State(initialValue: JarvisOwnerControlsModel(
            client: insightsClient.map { JarvisOwnerControlsClient(client: $0) },
            proactive: initialProactiveClient,
            briefing: fixtureMode || navigationFixtureMode ? nil : JarvisWidgetSnapshotPublisher.shared.briefing
        ))
        let opensProactiveSettings = arguments.contains("--screenshot-settings-state=proactive")
            || arguments.contains("--screenshot-settings-state=location")
            || arguments.contains("--screenshot-proactive-settings")
        _proactiveSelectedTab = State(initialValue: opensProactiveSettings ? .settings : .log)
        _factoryClient = State(initialValue: Self.makeFactoryClient(
            previewState: factoryScreenshot?.state ?? (navigationFixtureMode ? .board : nil),
            fixtureMode: factoryFixtureMode
        ))
    }

    var body: some View {
        GeometryReader { geometry in
            sidebarShell(
                size: geometry.size,
                safeAreaInsets: Self.resolvedSafeAreaInsets(geometry.safeAreaInsets, window: windowInsets)
            )
        }
        .background { JarvisWindowInsetsReader { windowInsets = $0 } }
        .ignoresSafeArea(.container)
        .environment(\.jarvisOpenSwipeRow, $openSwipeRow)
        .environment(\.jarvisOwnerControls, ownerControls)
        .environment(\.jarvisOpenLiveUsage, { openLiveUsage() })
        // `mailto:` links open Jarvis's own compose; every other link keeps the system's handling.
        .environment(\.openURL, OpenURLAction { url in
            guard let link = JarvisMailLink(url) else { return .systemAction }
            mailLink = link
            navigate(to: .mail)
            return .handled
        })
        // Applied outside the `mailto:` handler, so the proof's links go straight to the system.
        .jarvisMessagesProof(openedURL: openedURL, session: sessionEpoch)
        .jarvisMessageDraft(runtime: workspaceRuntime)
        .preferredColorScheme(themeColorScheme)
        .task(id: scenePhase == .active) {
            guard scenePhase == .active, !fixtureMode, let settingsClient else { return }
            while !Task.isCancelled {
                await JarvisStartPriority.live.clear()
                if Task.isCancelled { return }
                try? await JarvisNativeAppearance.shared.sync(settingsClient)
                await JarvisNativeAppearance.shared.syncBackdropPicture(settingsClient)
                do { try await Task.sleep(for: .seconds(30)) } catch { return }
            }
        }
        .task { await JarvisAppCache.bindIfNeeded() }
        // Fixtures never warm up, so their opening does not wait for a Calendar read.
        .task { if fixtureMode { opening?.step(.calendar, .unavailable) } }
        .task(id: warmsUp ? sessionEpoch : nil) {
            guard warmsUp, sessionDependencies.warmedEpoch != sessionEpoch else { return }
            await warmUp()
        }
        .task {
            voiceModel.beforeVoiceRead = { [weak controls = ownerControls] in try await controls?.finishVoiceSave() }
        }
        .task(id: scenePhase == .active) {
            guard scenePhase == .active, let notesClient else { return }
            if fixtureMode {
#if targetEnvironment(simulator)
                if ContentView.launchArguments.contains("--screenshot-notes-pinned") {
                    await JarvisSharedNotes.shared.refresh(notesClient)
                }
#endif
                return
            }
            while !Task.isCancelled {
                await JarvisStartPriority.live.clear()
                if Task.isCancelled { return }
                await JarvisSharedNotes.shared.refresh(notesClient)
                do { try await Task.sleep(for: .seconds(30)) } catch { return }
            }
        }
        .task(id: scenePhase == .active) {
            guard scenePhase == .active, !fixtureMode, let notesClient else { return }
            while !Task.isCancelled {
                await JarvisAppCache.bindIfNeeded()
                await JarvisSharedNotes.shared.resendDrafts(notesClient)
                do { try await Task.sleep(for: .seconds(30)) } catch { return }
            }
        }
        .task(id: scenePhase == .active ? navigation.currentDestination : nil) {
            guard scenePhase == .active, !fixtureMode, let healthClient,
                  [.today, .chat, .voice, .health].contains(navigation.currentDestination) else { return }
            await JarvisStartPriority.live.clear()
            if Task.isCancelled { return }
            if await healthSyncModel.syncTodaysActiveEnergy(client: healthClient) {
                healthEnergyRevision += 1
                if navigation.currentDestination == .today { await todayModel.refreshEnergy() }
            }
        }
        .onDisappear { workspaceRuntime.resetSession() }
        .onChange(of: navigation.currentDestination, initial: true) { _, destination in
            JarvisApprovalNotificationCoordinator.shared.isChatOpen = destination == .chat
            if destination != .today { opening?.routeAway() }
        }
        .task(id: scenePhase == .active) {
            guard scenePhase == .active,
                  !fixtureMode, let settingsClient else { return }
            let location = JarvisDeviceLocation.shared
            let account = JarvisOpeningEvidence.account
            await JarvisStartPriority.live.clear()
            if Task.isCancelled { return }
            if let proactiveClient, let proactiveSettings = try? await proactiveClient.settings(), !Task.isCancelled {
                location.setLocationSourceEnabled(
                    proactiveSettings.sources.first(where: { $0.id == .location })?.enabled ?? false
                )
                JarvisOpeningEvidence.record(.location, connected: location.isSharingLocation, account: account)
            }
            location.activate(using: settingsClient, proactive: proactiveClient)
            _ = await location.sync(using: settingsClient, force: true)
            while !Task.isCancelled {
                await JarvisStartPriority.live.clear()
                if Task.isCancelled { return }
                _ = await location.sync(using: settingsClient)
                do { try await Task.sleep(for: .seconds(300)) } catch { return }
            }
        }
        .modifier(JarvisWriteReceiptRefresh(receipts: sessionDependencies.receipts, refresh: refreshShownPage))
        .onReceive(NotificationCenter.default.publisher(for: .jarvisReminderAnswered)) { _ in
            guard warmsUp else { return }
            Task { await todayModel.refreshTasks(newerThan: Date()) }
        }
        .onReceive(navigation.navigationRequested) { request in
            prepareNavigation(to: request.to, from: request.from)
        }
        .onChange(of: openedNotification, initial: true) { _, opened in
            // The gate passes a tapped notification on only once the app is unlocked, and only once.
            guard let opened, handledOpenedNotificationID != opened.id else { return }
            handledOpenedNotificationID = opened.id
            openNotification(opened.target)
        }
        .onChange(of: openedURL, initial: true) { _, opened in
            // The gate passes a widget, control or activity link on only once the app is unlocked.
            guard let opened, handledOpenedURLID != opened.id else { return }
            handledOpenedURLID = opened.id
            guard let destination = JarvisWidgetLink.destination(for: opened.url) else { return }
            // Existing installed Notes widgets now present Upcoming; keep their URL compatible.
            if destination == .notes { notesSelectedTab = .tasks }
            // A Factory widget link names the group or item it advertised. One that names none opens every project,
            // never whichever was open last.
            if let focus = JarvisWidgetLink.factoryFocus(for: opened.url) {
                navigation.requestFactoryFocus(focus)
            } else if JarvisWidgetLink.opensReleases(opened.url) {
                sessionDependencies.factory.openReleases(JarvisWidgetLink.releasesProject(for: opened.url))
            } else if destination == .softwareFactory {
                sessionDependencies.factory.context.showProjects()
            }
            // The Dictate widget and control open Home already listening, so nothing may stay over it.
            if JarvisWidgetLink.startsDictate(opened.url) {
                dictateRequested = true
                opening?.routeAway()
            }
            navigate(to: destination)
            // The Home briefing widget opens the message it showed in the Home card, which says so when it changed.
            if JarvisWidgetLink.isBriefingLink(opened.url) {
                let ref = JarvisWidgetLink.briefingRef(for: opened.url)
                Task { await todayModel.briefing.focus(ref) }
            }
        }
#if DEBUG && targetEnvironment(simulator)
        .onReceive(NotificationCenter.default.publisher(for: JarvisChatFeedbackFixtureTransport.simulatorNotificationOpen)) { note in
            guard let target = note.userInfo?[JarvisChatFeedbackFixtureTransport.simulatorNotificationTargetKey] as? JarvisNotificationTarget else {
                return
            }
            openNotification(target)
        }
        .task {
            if let target = JarvisChatFeedbackFixtureTransport.coldStartNotificationTarget {
                openNotification(target)
            }
        }
#endif
    }

    private func sidebarShell(
        size: CGSize,
        safeAreaInsets: EdgeInsets
    ) -> some View {
            // A call is a mode of Chat. The same dock stays available for minimising to other pages.
            let showsNavigation = !keyboard.isVisible
            let navigationTop = size.height - safeAreaInsets.bottom - JarvisShellMetrics.navHeight
            let callRows = JarvisCallDockOwnership(
                destination: navigation.currentDestination, isSearchPresented: shell.isSearchPresented,
                isMinimized: voiceModel.isMinimized,
                hasNotice: voiceModel.stoppedWhileMinimized || voiceModel.liveUsageCheckOffered
            )
            return ZStack(alignment: .trailing) {
                // The stack hosts only nested pushes (Factory task detail, note editor). The visible root screen
                // is chosen directly from the root-owned destination, so a root-level destination can never fail
                // to appear because a path push was dropped.
                NavigationStack {
                    JarvisDestinationHost(navigation: navigation) { destination in
                        if destination == .chat || destination == .voice {
                            JarvisChatScreen(
                                client: chatClient,
                                voiceModel: voiceModel,
                                onVoiceEnded: returnToChatAfterVoiceIfNeeded,
                                onOpenLiveUsage: openLiveUsage,
                                voiceFixture: fixtureMode && !navigationFixtureMode,
                                fixtureMode: fixtureMode,
                                initialActivitySheet: activityScreenshotState != nil
                                    ? .activity
                                    : (fixtureMode && ContentView.launchArguments.contains("--screenshot-notifications-open")
                                        || fixtureMode && ContentView.launchArguments.contains("--screenshot-screen=notifications")
                                        ? .activity : nil),
                                startupError: startupError,
                                notificationContextError: proactiveOpenError,
                                onDismissNotificationContextError: { proactiveOpenError = nil },
                                replyTarget: openingReplyTarget,
                                replyOpenRevision: replyOpenRevision,
                                proactiveOpenRevision: proactiveOpenRevision,
                                onReplyTargetOpened: replyTargetOpened,
                                turnRecovery: chatTurnRecovery,
                                sessionEpoch: sessionEpoch,
                                handoff: $chatHandoff,
                                mailName: { sessionDependencies.mailStore?.shownName(of: $0) },
                                onHomeFollowUpRefused: rereadHomeBriefing,
                                page: sessionDependencies.chatPage,
                                onNavigate: { navigate(to: $0) }
                            )
                            .id(sessionEpoch)
                            .environment(\.jarvisSearchPlacement, .header)
                        } else {
                            destinationView(destination)
                                .id(sessionEpoch)
                                .environment(\.jarvisSearchPlacement, destination == .today ? .header : .bar)
                        }
                    }
                    .jarvisSwipeBack()
                }
                .id(JarvisCarryOver.stackIdentity(navigation.currentDestination))
                // Every page, the root and each pushed page alike, reaches under the navigation (#2436) and keeps the
                // navigation's height as bottom safe area (`jarvisDockClearance`), so its own bottom docks (the Home
                // composer, floating bars, the note reader's Back and More) sit above it as ScreenPhoneApp and
                // ScreenPhoneNoteOpen draw, while lists scroll on under the dock's fade. A safe-area inset on the
                // stack does not reach pushed pages, so each page applies the clearance itself. The stack stops at the
                // home indicator, where the fade is densest, so the pages see no system bottom inset of their own.
                // A minimised call or its notice stacks above those docks, and pages keep their lists clear of it.
                .padding(.bottom, showsNavigation ? safeAreaInsets.bottom : 0)
                .environment(\.jarvisDockClearance, showsNavigation ? JarvisShellMetrics.navHeight : 0)
                // While search covers the page, only the search field and its filter are stacked above.
                .jarvisDockHidden(shell.isSearchPresented)
                .environment(\.jarvisCarryOver, carryOver)
                .task(id: sessionEpoch) {
                    if appliedSessionEpoch != sessionEpoch {
                        alertRequest = nil
                        openingProactiveItemID = nil
                        openingReplyTarget = nil
                        proactiveOpenError = nil
                        chatTurnRecovery.activate(epoch: sessionEpoch)
                        workspaceRuntime.resetSession()
                        proactiveSettingsModel.resetSession()
                        ownerControls.resetSession()
                        usageProviders = JarvisProviderUsageStore()
                        if notesSelectedTab != .tasks || sessionDependencies.pages(for: sessionEpoch).notes.tasks.draft == nil {
                            notesSelectedTab = .notes
                        }
                        proactiveSelectedTab = .log
                        requestedHealthTab = nil
                        pendingNotePath = nil
                        mailLink = nil
                        sessionDependencies.mailStore?.reset()
                        sessionDependencies.releaseContent(otherThan: sessionEpoch)
                        await voiceModel.resetForNewSession()
                        guard !Task.isCancelled else { return }
                        appliedSessionEpoch = sessionEpoch
                        // A new session never starts a call by itself, whichever page is open: on Voice the screen rests
                        // and offers Start voice (`VoiceScreenModel.awaitsStart`), so nothing connects behind Face ID.
                    }
                    guard !Task.isCancelled else { return }
                    workspaceRuntime.mapVoice = voiceModel
                    let page = sessionDependencies.chatPage
                    let epoch = sessionEpoch
                    workspaceRuntime.onMessageDraftReceipt = { [weak page] in
                        Task { await page?.existingModel(epoch: epoch)?.returnedFromCall() }
                    }
#if DEBUG && targetEnvironment(simulator)
                    if ContentView.launchArguments.contains("--screenshot-voice-panel") {
                        loadVoicePanelFixture()
                    }
                    if let argument = ContentView.launchArguments.first(where: { $0.hasPrefix("--screenshot-search=") }) {
                        shell.presentSearch()
                        shell.query = String(argument.dropFirst("--screenshot-search=".count))
                    }
#endif
                    workspaceRuntime.setLocked(backgroundPaused)
                    if scenePhase == .background {
                        workspaceRuntime.suspendForBackground(keepStreamOpen: voiceModel.isSessionActive)
                    } else {
                        workspaceRuntime.setAppActive(scenePhase == .active)
                    }
                    await workspaceRuntime.run()
                }
                .onChange(of: backgroundPaused) { _, paused in
                    workspaceRuntime.setLocked(paused)
                }
                .onChange(of: voiceModel.returnToChatRequested, initial: true) { _, _ in
                    returnToChatAfterVoiceIfNeeded()
                }
                .onChange(of: voiceModel.isSessionActive) { wasActive, isActive in
                    if wasActive && !isActive && !voiceModel.showsConnectionRecovery {
                        workspaceRuntime.endVoiceVisuals()
                    }
                    if !wasActive && isActive && scenePhase == .background {
                        workspaceRuntime.suspendForBackground(keepStreamOpen: true)
                    } else if wasActive && !isActive && scenePhase == .background {
                        workspaceRuntime.suspendForBackground(keepStreamOpen: false)
                    }
                }
                .onChange(of: workspaceRuntime.requestedNavigation) { _, _ in
                    handleWorkspaceNavigation()
                }
                .sheet(item: workspaceSheet) { presented in
                    GeneratedWorkspaceSheet(presented: presented, runtime: workspaceRuntime)
                }
                .frame(width: size.width, height: size.height)
                .background { JarvisScreenBackground() }
                .accessibilityElement(children: .contain)
                .accessibilityHidden(navigation.isSidebarOpen || shell.isSearchPresented || shell.isEditingNavigation)
                .jarvisComposerCovered(navigation.isSidebarOpen || shell.isSearchPresented
                    || workspaceSheet.wrappedValue != nil)

                JarvisShellSearchLayer(
                    shell: shell, model: voiceModel, callRows: callRows,
                    safeAreaBottom: safeAreaInsets.bottom, isKeyboardVisible: keyboard.isVisible,
                    isCallHidden: navigation.isSidebarOpen || shell.isEditingNavigation,
                    notesClient: notesClient,
                    onOpen: { navigate(to: $0) },
                    onAsk: { text in
                        chatHandoff = JarvisChatHandoff(text: text)
                        navigate(to: .chat)
                    },
                    onRestore: {
                        voiceModel.restore()
                        navigate(to: .voice)
                    },
                    onOpenVoice: { navigate(to: .voice) }
                )

                if navigation.isSidebarOpen {
                    JarvisMoreSheet(
                        language: language,
                        topInset: safeAreaInsets.top,
                        navigationTop: navigationTop,
                        screenHeight: size.height,
                        current: navigation.currentDestination,
                        onNavigate: { destination in navigate(to: destination) },
                        onClose: { navigation.closeSidebar() }
                    )
                    .accessibilityHidden(shell.isEditingNavigation)
                    .transition(.opacity)
                }

                // While the bar is arranged, a tap above it only finishes: the page, a call or More never gets it.
                if showsNavigation && shell.isEditingNavigation {
                    JarvisNavigationEditCatcher { shell.isEditingNavigation = false }
                }

                if showsNavigation {
                    JarvisBottomNavigation(
                        current: navigation.currentDestination == .voice ? .chat : navigation.currentDestination,
                        isMoreOpen: navigation.isSidebarOpen,
                        language: language,
                        bottomInset: safeAreaInsets.bottom,
                        onNavigate: { destination in navigate(to: destination) },
                        onMore: {
                            shell.dismissSearch()
                            if navigation.isSidebarOpen { navigation.closeSidebar() } else { navigation.openSidebar() }
                        }
                    )
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottom)
                    .ignoresSafeArea(.keyboard)
                }

                if let lifted = shell.lifted {
                    JarvisLiftedPage(destination: lifted, language: language,
                                     location: shell.liftLocation, progress: shell.liftProgress)
                        .frame(width: size.width, height: size.height)
                }
            }
            .frame(width: size.width, height: size.height)
            .background { JarvisScreenBackground() }
            .environment(\.jarvisShell, shell)
            .jarvisMotion(.base, value: navigation.isSidebarOpen)
            .jarvisMotion(.base, value: shell.isSearchPresented)
            .coordinateSpace(name: "sidebar")
            .clipped()
            .environment(\.locale, language.locale)
            .environment(\.jarvisWorkspaceRuntime, workspaceRuntime)
            .environment(\.jarvisHiddenHTMLDeliveries, workspaceRuntime.hiddenHTMLDeliveries)
            .onChange(of: scenePhase) { _, phase in
                if phase == .active {
                    workspaceRuntime.resumeFromBackground()
                    returnToChatAfterVoiceIfNeeded()
                } else {
                    if phase == .background {
                        workspaceRuntime.suspendForBackground(keepStreamOpen: voiceModel.isSessionActive)
                    } else if phase == .inactive {
                        workspaceRuntime.setAppActive(false)
                    }
                    proactiveSettingsModel.flush()
                    var transaction = Transaction()
                    transaction.disablesAnimations = true
                    withTransaction(transaction) { navigation.closeSidebar() }
                }
            }
    }

    private var workspaceSheet: Binding<PresentedWorkspaceView?> {
        Binding(
            get: {
                guard navigation.currentDestination != .voice, workspaceRuntime.voiceVisuals == nil else { return nil }
                return workspaceRuntime.presentedView
            },
            set: { value in
                if value == nil && workspaceRuntime.voiceVisuals == nil { workspaceRuntime.userDismissedView() }
            }
        )
    }

    private func handleWorkspaceNavigation() {
        guard let request = workspaceRuntime.consumeRequestedNavigation() else { return }
        if navigation.currentDestination != .voice && workspaceRuntime.voiceVisuals == nil {
            workspaceRuntime.userDismissedView()
        }
        switch request {
        case .destination(let destination):
            navigate(to: destination)
        case .notesGraph:
            notesSelectedTab = .graph
            navigate(to: .notes)
        case .factoryTask(let id):
            navigation.openFactoryTask(id)
        }
    }

    private func destinationView(_ destination: JarvisDestination) -> some View {
        destinationContent(destination)
            .id(destination)
    }

    @ViewBuilder
    private func destinationContent(_ destination: JarvisDestination) -> some View {
        if destination == .workspaces {
            WorkspacesView(runtime: workspaceRuntime, memory: sessionDependencies.pages(for: sessionEpoch).workspaces)
        } else if destination == .today {
            JarvisTodayScreen(
                model: todayModel,
                language: language,
                fixtureMode: fixtureMode,
                dictationClient: chatClient,
                onChat: { handoff in
                    chatHandoff = handoff
                    navigate(to: .chat)
                },
                onVoice: { openVoiceFromHome() },
                voiceModel: voiceModel,
                onRestoreVoice: {
                    voiceModel.restore()
                    navigate(to: .voice)
                },
                onSyncAppleHealth: refreshAppleHealth,
                capture: dictateCapture,
                captureDictation: captureDictation,
                startCapture: $dictateRequested,
                onOpenChat: { navigate(to: .chat) },
                onOpenTasks: {
                    notesSelectedTab = .tasks
                    navigate(to: .notes)
                },
                onQuickAction: openQuickAction,
                factoryClient: factoryClient,
                delivery: sessionDependencies.delivery,
                onOpenFactory: { focus in
                    if let focus {
                        navigation.requestFactoryFocus(focus)
                    } else {
                        // Home's way in without a kind of work starts at every project.
                        sessionDependencies.factory.context.showProjects()
                    }
                    navigate(to: .softwareFactory)
                },
                onOpenHealth: {
                    requestedHealthTab = $0
                    navigate(to: .health)
                },
                memory: sessionDependencies.pages(for: sessionEpoch).today
            )
        } else if destination == .calendar {
            JarvisCalendarPage(
                model: sessionDependencies.calendarModel(epoch: sessionEpoch, language: language), language: language,
                openRequest: $calendarOpenRequest,
                quickAction: $quickAction
            )
        } else if destination == .mail, let mailStore = sessionDependencies.mailStore {
            JarvisMailArea(store: mailStore, language: language, pendingLink: $mailLink) { request in
                // A confirmation that arrives after Dan left Mail never pulls him into Chat.
                guard navigation.currentDestination == .mail else { return }
                chatTurnRecovery.askAboutMail(request, epoch: sessionEpoch)
                navigate(to: .chat)
            }
        } else if destination == .chat {
            JarvisChatScreen(
                client: chatClient,
                voiceModel: voiceModel,
                fixtureMode: fixtureMode,
                startupError: startupError,
                notificationContextError: proactiveOpenError,
                onDismissNotificationContextError: { proactiveOpenError = nil },
                replyTarget: openingReplyTarget,
                replyOpenRevision: replyOpenRevision,
                proactiveOpenRevision: proactiveOpenRevision,
                onReplyTargetOpened: replyTargetOpened,
                turnRecovery: chatTurnRecovery,
                sessionEpoch: sessionEpoch,
                handoff: $chatHandoff,
                mailName: { sessionDependencies.mailStore?.shownName(of: $0) },
                onHomeFollowUpRefused: rereadHomeBriefing,
                page: sessionDependencies.chatPage,
                onNavigate: { navigate(to: $0) }
            )
        } else if destination == .notes {
            JarvisNotesArea(
                client: notesClient,
                language: language,
                onRetryConfiguration: { notesClient = Self.makeNotesClient(fixtureMode: fixtureMode) },
                selectedTab: $notesSelectedTab,
                quickAction: $quickAction,
                openNotePath: $pendingNotePath,
                memory: sessionDependencies.pages(for: sessionEpoch).notes
            )
        } else if destination == .health {
            JarvisHealthArea(
                client: healthClient,
                language: language,
                observeRefreshEvents: !fixtureMode,
                onRetryConfiguration: { healthClient = Self.makeHealthClient(fixtureMode: fixtureMode) },
                now: fixtureMode ? JarvisHealthPreview.now : Date(),
                presentNewLiftAfterLoading: healthScreenshotState == "newlift",
                gymModel: todayModel,
                energyRevision: healthEnergyRevision,
                onSyncAppleHealth: refreshAppleHealth,
                onSyncScale: healthSyncModel.syncTodaysScale,
                onMealPhoto: { photo in
                    chatHandoff = JarvisChatHandoff(text: "", mealPhoto: photo)
                    navigate(to: .chat)
                },
                quickAction: $quickAction,
                requestedTab: $requestedHealthTab,
                memory: sessionDependencies.pages(for: sessionEpoch).health
            )
        } else if destination == .usage {
            JarvisUsageArea(
                client: usageClient,
                providers: usageProviders,
                proactiveClient: proactiveClient,
                language: language,
                onRetryConfiguration: { remakeInsightsClients() },
                onOpenProactiveSettings: { openProactiveSettings() },
                fixedNow: navigationFixtureMode ? JarvisInsightsFixtureTransport.now : nil,
                opensLiveCheck: usageOpensLiveCheck,
                memory: sessionDependencies.pages(for: sessionEpoch).usage
            )
        } else if destination == .status {
            JarvisStatusArea(
                client: statusClient,
                language: language,
                onRetryConfiguration: { remakeInsightsClients() },
                fixedNow: navigationFixtureMode ? JarvisInsightsFixtureTransport.now : nil,
                memory: sessionDependencies.pages(for: sessionEpoch).status
            )
        } else if destination == .proactive {
            JarvisProactiveArea(
                client: proactiveClient,
                notesClient: notesClient,
                settingsClient: settingsClient,
                settingsModel: proactiveSettingsModel,
                language: language,
                onRetryConfiguration: { remakeInsightsClients() },
                addTask: { item in try await addProactiveTask(item) },
                beginTalkInChat: { beginInboxSelection() },
                onDiscussOutreach: { record in
                    if let messageID = record.messageId {
                        openPIMessage(messageID, outreachID: record.id)
                    } else if let itemID = record.itemId {
                        openProactiveNotification(itemID: itemID, markSeen: false)
                    }
                },
                onOpenNote: { path in
                    notesSelectedTab = .notes
                    pendingNotePath = path
                    navigate(to: .notes)
                },
                selectedTab: $proactiveSelectedTab,
                liveUpdates: !navigationFixtureMode,
                fixedNow: navigationFixtureMode ? JarvisInsightsFixtureTransport.now : nil,
                memory: sessionDependencies.pages(for: sessionEpoch).proactive
            )
        } else if destination == .softwareFactory {
            JarvisFactoryArea(
                client: factoryClient,
                language: language,
                onRetryConfiguration: {
                    factoryClient = Self.makeFactoryClient(
                        previewState: factoryScreenshot?.state,
                        fixtureMode: factoryFixtureMode
                    )
                },
                previewState: factoryScreenshot?.state,
                liveUpdatesEnabled: !factoryFixtureMode,
                store: sessionDependencies.factory
            )
        } else if destination == .settings {
            JarvisSettingsArea(
                client: settingsClient,
                activityClient: chatClient,
                fixtureMode: navigationFixtureMode,
                initialPage: $pendingSettingsPage,
                onOpenProactiveSettings: { openProactiveSettings() },
                onSignedOut: {
                    // A sign-in stored since the revoke was answered is not the one signed out.
                    guard !JarvisComposition.holdsSignIn else { return }
                    NotificationCenter.default.post(name: .jarvisSessionRevoked, object: nil)
                }
            )
        } else {
            JarvisPlaceholderView(destination: destination, language: language)
        }
    }

    /// A page already on screen shows a confirmed change at once; any other page reads when Dan opens it.
    private func refreshShownPage(after area: ConfirmedWriteLedger.Area) {
        switch area {
        case .calendar:
            // The page on screen reloads for this; a page elsewhere loads anyway when it opens.
            sessionDependencies.keptCalendarModel?.refreshStamp += 1
        case .mail:
            guard navigation.currentDestination == .mail, scenePhase == .active, !backgroundPaused,
                  !JarvisComposition.accountAccessSuspended, let mail = sessionDependencies.mailStore else { return }
            mailRefresh?.cancel()
            // Changes that arrive together are read once. A later one cancels only the wait, never a read under way.
            mailRefresh = Task {
                do { try await Task.sleep(for: .milliseconds(300)) } catch { return }
                Task { await mail.activate() }
            }
        }
    }

    /// Signed in, unlocked, in front and with this session's state reset.
    private var warmsUp: Bool {
        !fixtureMode && scenePhase == .active && !backgroundPaused && appliedSessionEpoch == sessionEpoch
    }

    /// Reads the pages Dan opens next, behind the page on screen, so they open on their content. Reads only: nothing is
    /// marked, sent or downloaded, and a page opened meanwhile reuses the same reads. The Factory starts first and on
    /// its own; Chat, Calendar and Mail run beside each other, so a slow service never holds back the others, and the
    /// rest follow one at a time. Leaving the foreground or locking cancels them all. The opening ticks from the
    /// Calendar read, and each answer says which sources the next opening shows. A Live call goes first: no further
    /// read begins while Voice has one under way.
    private func warmUp() async {
        guard !JarvisComposition.accountAccessSuspended else { return }
        await JarvisStartPriority.liveCall.clear()
        guard !Task.isCancelled else { return }
        async let factoryRead: Void = warmUpFactory()
        // The launch page draws and starts its own reads first; under the opening there is nothing to draw over.
        if opening == nil {
            do { try await Task.sleep(for: .seconds(1)) } catch { return }
        }
        await JarvisStartPriority.liveCall.clear()
        guard !Task.isCancelled, !JarvisComposition.accountAccessSuspended else { return }
        await JarvisAppCache.bindIfNeeded()
        let epoch = sessionEpoch
        let chat = sessionDependencies.chatPage.model(epoch: epoch) {
            JarvisChatModel(
                client: chatClient, fixtureMode: fixtureMode, startupError: startupError,
                turnRecovery: chatTurnRecovery, sessionEpoch: epoch, onHomeFollowUpRefused: rereadHomeBriefing
            )
        }
        let calendar = sessionDependencies.calendarModel(epoch: epoch, language: language)
        let mail = sessionDependencies.mailStore
        // Taken before the reads, so an answer after sign-out or another sign-in records nothing.
        let account = JarvisOpeningEvidence.account
        async let chatRead: Void = warmUpChat(chat, account: account)
        async let calendarRead: Void = warmUpCalendar(calendar, account: account)
        async let mailRead: Void = warmUpMail(mail, account: account)
        // Once Chat is ready a slow mailbox or calendar need not hold up the remaining serial reads.
        // Their opening evidence, cancellation and ownership stay with those models.
        await chatRead
        guard !Task.isCancelled, !JarvisComposition.accountAccessSuspended else { return }
        await warmUpRest()
        _ = await (calendarRead, mailRead, factoryRead)
        guard !Task.isCancelled else { return }
        sessionDependencies.warmedEpoch = epoch
    }

    private func warmUpFactory() async {
        await sessionDependencies.factory.prepareForDisplay(client: factoryClient)
    }

    /// The other everyday pages, one read at a time so they never compete with the first ones. Notes reads again on
    /// every visit, so only a missing copy is fetched; Settings and Proactive only when no longer fresh.
    private func warmUpRest() async {
        if let notesClient {
            await prefetch(.notes, scope: "graph", onlyIfMissing: true) { _ in
                .modified(try await notesClient.graph(), validator: nil)
            }
            await prefetch(.notes, scope: "tree", onlyIfMissing: true) {
                try await notesClient.fetchFolderTree(validator: $0)
            }
        }
        if let settingsClient {
            await prefetch(.settings) { try await settingsClient.fetchSettings(validator: $0) }
        }
        if let proactiveClient {
            await prefetch(.proactive, scope: "status") { try await proactiveClient.fetchStatus(validator: $0) }
            await prefetch(.proactive, scope: "items") { try await proactiveClient.fetchItems(validator: $0) }
        }
    }

    /// Fills the cache entry a page reads, under the same key and type. The page itself shows any failure.
    private func prefetch<Value: Codable & Sendable & Equatable>(
        _ kind: JarvisRepositoryKind, scope: String = "", onlyIfMissing: Bool = false,
        fetch: @escaping JarvisRepository<Value>.Fetch
    ) async {
        guard !Task.isCancelled, !JarvisComposition.accountAccessSuspended else { return }
        await JarvisStartPriority.liveCall.clear()
        guard !Task.isCancelled, !JarvisComposition.accountAccessSuspended else { return }
        let repository = await JarvisAppCache.repository(kind, scope: scope, fetch: fetch)
        if onlyIfMissing, await repository.cachedValue() != nil { return }
        _ = await repository.resolve()
    }

    private func warmUpChat(_ chat: JarvisChatModel, account: String) async {
        await chat.prepareForDisplay()
        if chat.hasReadHistory { JarvisOpeningEvidence.record(.chats, connected: true, account: account) }
    }

    private func warmUpCalendar(_ calendar: JarvisCalendarModel, account: String) async {
        guard calendar.source != nil else {
            opening?.step(.calendar, .unavailable)
            return
        }
        await calendar.prepareForDisplay {
            if calendar.openingStatus == .disabled {
                JarvisOpeningEvidence.record(.calendar, connected: false, account: account)
            } else if calendar.state == .loaded {
                JarvisOpeningEvidence.record(.calendar, connected: true, account: account)
            }
            guard let status = calendar.openingStatus else { return }
            // Count only when the open view holds today and all of it.
            let count = calendar.window.contains(Date()) && !calendar.truncated
                ? calendar.entries(on: Date()).count : nil
            opening?.step(.calendar, status, count: count)
        }
    }

    private func warmUpMail(_ mail: JarvisMailStore?, account: String) async {
        guard let mail else { return }
        JarvisBadges.shared.watch(mail: mail)
        await mail.prepareForDisplay()
        if let connected = mail.openingConnection {
            JarvisOpeningEvidence.record(.mail, connected: connected, account: account)
        }
    }

    private var themeColorScheme: ColorScheme? {
        switch storedTheme {
        case "light": .light
        case "dark": .dark
        default: nil
        }
    }

    /// The shell ignores the container safe area, so its own geometry reports none; the window's insets come from
    /// `JarvisWindowInsetsReader` once UIKit has laid it out.
    static func resolvedSafeAreaInsets(_ geometry: EdgeInsets, window: EdgeInsets?) -> EdgeInsets {
        guard let window else { return geometry }
        return EdgeInsets(
            top: max(geometry.top, window.top),
            leading: max(geometry.leading, window.leading),
            bottom: max(geometry.bottom, window.bottom),
            trailing: max(geometry.trailing, window.trailing)
        )
    }

    /// A quick action from Home (#2523) opens the page that owns it; the page opens its own sheet or screen.
    private func openQuickAction(_ action: JarvisQuickAction) {
        quickAction = action
        switch action {
        case .newTask:
            notesSelectedTab = .tasks
            navigate(to: .notes)
        case .newNote:
            notesSelectedTab = .notes
            navigate(to: .notes)
        case .newEvent:
            navigate(to: .calendar)
        case .logMeal, .scanMeal, .logWorkout:
            navigate(to: .health)
        }
    }

    private func openNotification(_ notification: JarvisNotificationTarget) {
        alertRequest = nil
        sessionDependencies.chatPage.existingModel(epoch: sessionEpoch)?.discardPreparedHistory()
        switch notification {
        case .proactive(let itemID):
            openProactiveNotification(itemID: itemID)
        case .reply(let replyTarget):
            openingProactiveItemID = nil
            if replyTarget.isProactive {
                openPIMessage(replyTarget.messageID, sessionID: replyTarget.sessionID)
                return
            }
            proactiveOpenError = nil
            openingReplyTarget = replyTarget
            replyOpenRevision += 1
            navigate(to: .chat)
        case .calendarEvent(let event):
            openingProactiveItemID = nil
            calendarOpenRequest = JarvisCalendarOpenRequest(target: event)
            navigate(to: .calendar)
        }
    }

    private func openPIMessage(_ id: String, sessionID: String? = nil, outreachID: String? = nil) {
        let request = UUID()
        let epoch = sessionEpoch
        alertRequest = request
        openingProactiveItemID = nil
        openingReplyTarget = nil
        Task { @MainActor in
            do {
                guard let proactiveClient else { throw JarvisInsightsError.invalidRequest }
                let target = try await proactiveClient.selectMessage(id, sessionID: sessionID, outreachID: outreachID)
                guard epoch == appliedSessionEpoch, alertRequest == request else { return }
                alertRequest = nil
                proactiveOpenError = nil
                openingReplyTarget = target
                replyOpenRevision += 1
            } catch {
                guard epoch == appliedSessionEpoch, alertRequest == request else { return }
                alertRequest = nil
                let unconfirmed = "Couldn't confirm this alert for Chat and Voice, so a follow-up may refer to an earlier alert. Say which one you mean."
                if let readable = JarvisReplyNotificationTarget.readableAfterFailedSelection(
                    sessionID: sessionID, messageID: id, error: error
                ) {
                    // No proactive revision: it would supersede the reply that is being opened.
                    openingReplyTarget = readable
                    replyOpenRevision += 1
                    proactiveOpenError = unconfirmed
                } else {
                    proactiveOpenError = JarvisReplyNotificationTarget.isPassingSelectionFailure(error)
                        ? unconfirmed
                        : "This alert changed or is unavailable. Its context was not loaded. Reopen it to try again."
                    proactiveOpenRevision += 1
                }
            }
            navigate(to: .chat)
        }
    }

    /// Inbox's Talk in chat selects on the server itself. The returned closure runs on its success and takes over only
    /// if Dan stayed and nothing newer was opened.
    private func beginInboxSelection() -> () -> Void {
        let request = UUID()
        let epoch = sessionEpoch
        alertRequest = request
        openingProactiveItemID = nil
        return {
            guard epoch == appliedSessionEpoch, alertRequest == request else { return }
            alertRequest = nil
            proactiveOpenError = nil
            openingReplyTarget = nil
            navigate(to: .chat)
        }
    }

    /// Runs once per released tap. A newer tap that arrives while this one loads supersedes it.
    private func openProactiveNotification(itemID id: String, markSeen: Bool = true) {
        alertRequest = nil
        openingProactiveItemID = id
        openingReplyTarget = nil
        let epoch = sessionEpoch
        Task { @MainActor in
            do {
                guard let proactiveClient else { throw JarvisInsightsError.invalidRequest }
                try await proactiveClient.openConversation(id: id)
                guard epoch == appliedSessionEpoch, openingProactiveItemID == id else { return }
                openingProactiveItemID = nil
                proactiveOpenError = nil
                proactiveOpenRevision += 1
                navigate(to: .chat)
                // A tapped finding counts as seen once the gate has released it and Chat has its context. A failure
                // here is silent and never blocks Chat.
                if markSeen { _ = try? await proactiveClient.apply(.seen, to: id) }
            } catch {
                guard epoch == appliedSessionEpoch, openingProactiveItemID == id else { return }
                openingProactiveItemID = nil
                proactiveOpenError = "Chat is open, but Jarvis has not loaded this notification's context. Open the notification again to retry."
                proactiveOpenRevision += 1
                navigate(to: .chat)
            }
        }
    }

    private func replyTargetOpened(revision: Int) {
        guard revision == replyOpenRevision else { return }
        openingReplyTarget = nil
    }

#if DEBUG && targetEnvironment(simulator)
    private func loadVoicePanelFixture() {
        let decoder = JSONDecoder()
        let weather = """
        {"version":1,"title":"Synthetic hourly forecast","renderer":"chart","source":{"id":"now","status":"complete"},"data":{"kind":"line","series":[{"name":"Temperature (°C)","points":[{"x":"00:00","y":-1},{"x":"01:00","y":-1},{"x":"02:00","y":0},{"x":"03:00","y":0},{"x":"04:00","y":0},{"x":"05:00","y":1},{"x":"06:00","y":1},{"x":"07:00","y":2},{"x":"08:00","y":3},{"x":"09:00","y":4},{"x":"10:00","y":5},{"x":"11:00","y":6},{"x":"12:00","y":6},{"x":"13:00","y":6},{"x":"14:00","y":5},{"x":"15:00","y":5},{"x":"16:00","y":4},{"x":"17:00","y":3},{"x":"18:00","y":3},{"x":"19:00","y":2},{"x":"20:00","y":2},{"x":"21:00","y":1},{"x":"22:00","y":1},{"x":"23:00","y":0}]}]}}
        """
        let chart = """
        {"version":1,"title":"Synthetic rainfall","renderer":"chart","source":{"id":"now","status":"complete"},"data":{"kind":"bar","series":[{"name":"Rain (mm)","points":[{"x":"Monday","y":6},{"x":"Tuesday","y":2},{"x":"Wednesday","y":8}]}]}}
        """
        let artifactID = "9a400b82-bb18-45a6-bb35-e6da757a3d27"
        let htmlView = """
        {"version":1,"title":"Synthetic outlook","renderer":"html-app","source":{"id":"now","status":"complete"},"data":{"artifactId":"\(artifactID)"}}
        """
        let htmlArtifact = #"""
        {"id":"\#(artifactID)","kind":"html","title":"Synthetic outlook","createdAt":"2026-11-18T12:00:00.000Z","pinned":false,"sources":[],"html":"<!doctype html><html lang='en'><head><title>Synthetic outlook</title><style>body{margin:0;padding:16px} h1{font-size:1.25rem;margin:0} small{color:var(--jarvis-muted)} meter{width:100%;accent-color:var(--jarvis-accent)}</style></head><body><h1>Synthetic outlook</h1><p>Fixture data for testing the phone layout, not a real forecast.</p><label>Rain probability <meter value='0.7'>70%</meter></label><small>Wednesday · 70%</small></body></html>"}
        """#
        guard let weather = try? decoder.decode(GeneratedView.self, from: Data(weather.utf8)),
              let chart = try? decoder.decode(GeneratedView.self, from: Data(chart.utf8)),
              let htmlView = try? decoder.decode(GeneratedView.self, from: Data(htmlView.utf8)),
              let htmlArtifact = try? decoder.decode(HtmlArtifact.self, from: Data(htmlArtifact.utf8)) else { return }
        if ContentView.launchArguments.contains("--screenshot-voice-weather") {
            let simulatesFollowUp = ContentView.launchArguments.contains("--screenshot-voice-followup")
            if simulatesFollowUp {
                workspaceRuntime.setVoiceToolWorkActive(false)
                workspaceRuntime.beginVoiceVisuals()
                workspaceRuntime.presentFixture(viewId: "fixture-weather", view: weather)
                workspaceRuntime.presentFixture(viewId: "fixture-chart", view: chart)
                workspaceRuntime.selectVoiceVisual("fixture-weather")
                workspaceRuntime.setVoiceToolWorkActive(voiceModel.isActivelyRunningTool)
            } else {
                workspaceRuntime.setVoiceToolWorkActive(voiceModel.isActivelyRunningTool)
                workspaceRuntime.beginVoiceVisuals()
                workspaceRuntime.presentFixture(viewId: "fixture-weather", view: weather)
                workspaceRuntime.presentFixture(viewId: "fixture-chart", view: chart)
                workspaceRuntime.selectVoiceVisual("fixture-weather")
            }
            return
        }
        workspaceRuntime.beginVoiceVisuals()
        workspaceRuntime.presentFixture(viewId: "fixture-chart", view: chart)
        workspaceRuntime.presentFixture(viewId: "fixture-html", view: htmlView, artifact: htmlArtifact)
        if ContentView.launchArguments.contains("--screenshot-voice-chart") {
            workspaceRuntime.selectVoiceVisual("fixture-chart")
        }
    }
#endif

    private func openProactiveSettings() {
        proactiveSelectedTab = .settings
        navigate(to: .proactive)
    }

    private func openLiveUsage() {
        shell.dismissSearch()
        usageOpensLiveCheck = true
        voiceModel.dismissLiveUsageCheck()
        // Back from Usage must not land on the Voice screen, where opening it again would start another call.
        navigate(to: .chat)
        navigate(to: .usage)
    }

    private func navigate(to destination: JarvisDestination) {
        navigation.navigate(to: destination)
    }

    /// Home's Voice button. Home staged the message Dan has selected just before this; a refused navigation clears it, so
    /// it never waits for a later, unrelated Voice open.
    private func openVoiceFromHome() {
        navigate(to: .voice)
        if navigation.currentDestination != .voice { voiceModel.clearHomeBriefing() }
    }

    private func returnToChatAfterVoiceIfNeeded() {
        guard appliedSessionEpoch == sessionEpoch,
              voiceModel.consumeReturnToChatRequest() else { return }
        workspaceRuntime.endVoiceVisuals()
        navigate(to: .chat)
    }

    private func prepareNavigation(to destination: JarvisDestination, from previous: JarvisDestination) {
        // Leaving a screen drops its pending alert opens, so a late answer neither moves Dan nor changes the notice.
        if previous != destination {
            alertRequest = nil
            openingProactiveItemID = nil
        }
        if previous == .notes && destination != .notes {
            pendingNotePath = nil
        }
        if previous == .usage && destination != .usage { usageOpensLiveCheck = false }
        if previous == .health && destination != .health { requestedHealthTab = nil }
        if destination == .voice {
            // Content Jarvis presented while a session was minimised carries over into the panel; a new session
            // drops stale content when it starts (VoiceScreenView).
            workspaceRuntime.reportActive()
            voiceModel.restore()
            // Only a page change into Voice is Dan's opening. A screen built again for a new session is not.
            if previous != .voice { voiceModel.voiceOpened() }
        } else if previous == .voice {
            // Minimising keeps the Voice carousel in the session, not in the destination's sheet.
            if voiceModel.isSessionActive { voiceModel.minimize() }
            voiceModel.releaseStartPriority()
        }
        if navigationFixtureMode {
            switch destination {
            case .notes:
                notesClient = Self.makeNotesClient(fixtureMode: true)
            case .health:
                healthClient = JarvisHealthPreview.makeClient()
            case .softwareFactory:
                factoryClient = Self.makeFactoryClient(previewState: .board, fixtureMode: true)
            default: break
            }
        }
    }

    static func initialNavigation(arguments: [String] = ContentView.launchArguments) -> JarvisNavigationState {
        var state = JarvisNavigationState()
#if targetEnvironment(simulator)
        let navigationFixture = arguments.contains("--ui-test-navigation")
        let todayFixture = navigationFixture && arguments.contains("--ui-test-today")
        let calendarFixture = arguments.contains("--screenshot-calendar-change-fixture")
#else
        let navigationFixture = false
        let todayFixture = false
        let calendarFixture = false
#endif
        let fixtureMode = navigationFixture || calendarFixture
            || arguments.contains("--screenshot-settings-fixture")
            || arguments.contains("--screenshot-voice-connection-lost")
            || arguments.contains("--screenshot-chat-fixture")
            || arguments.contains("--screenshot-factory-fixture")
            || arguments.contains("--screenshot-health-fixture")
            || arguments.contains("--screenshot-activity-state=empty")
            || arguments.contains("--screenshot-activity-state=active")
        // Home is the launch page. Fixture and screenshot runs keep their own start page unless they ask for Home.
        if todayFixture || !(navigationFixture || arguments.contains(where: { $0.hasPrefix("--screenshot") })) {
            state.navigate(to: .today)
        }
        if arguments.contains("--screenshot-sidebar-open") { state.openSidebar() }
        if arguments.contains("--screenshot-settings-fixture") {
            if arguments.contains("--screenshot-settings-state=proactive")
                || arguments.contains("--screenshot-settings-state=location") {
                state.navigate(to: .proactive)
            } else {
                state.navigate(to: .settings)
            }
        }
        if arguments.contains("--screenshot-voice-connection-lost") {
            state.navigate(to: .voice)
        } else if fixtureMode,
                  let screen = arguments.first(where: { $0.hasPrefix("--screenshot-screen=") })?
                    .split(separator: "=", maxSplits: 1).last,
                  let destination = ["chat": JarvisDestination.chat, "voice": .voice, "notes": .notes,
                                     "health": .health, "settings": .settings, "calendar": .calendar,
                                     "factory": .softwareFactory, "usage": .usage, "status": .status,
                                     "proactive": .proactive][String(screen)] {
            state.navigate(to: destination)
        }
        if JarvisFactoryScreenshotConfiguration.parse(arguments: arguments) != nil {
            state.navigate(to: .softwareFactory)
        }
        if arguments.contains("--screenshot-health-fixture"),
           !navigationFixture {
            state.navigate(to: .health)
        }
#if targetEnvironment(simulator)
        if arguments.contains("--screenshot-voice-fixture"), !arguments.contains("--screenshot-voice-minimized") {
            state.navigate(to: .voice)
        }
        if navigationFixture, arguments.contains("--ui-test-workspaces") { state.navigate(to: .workspaces) }
#endif
        return state
    }

    private static func makeInsightsClient() -> JarvisClient? {
        try? JarvisComposition.makeClient(accessTokenProvider: JarvisUnavailableAccessTokenProvider())
    }

    private static func makeProactiveSettingsModel(client: JarvisProactiveClient?) -> JarvisProactiveSettingsModel {
        JarvisProactiveSettingsModel(
            client: client,
            onSettingsApplied: { settings in
                JarvisDeviceLocation.shared.setLocationSourceEnabled(
                    settings.sources.first { $0.id == .location }?.enabled ?? false
                )
            },
            onSettingsChanged: {
                await JarvisAppCache.invalidate(.proactive, scope: "status")
            },
            onFailure: { error in
                if JarvisProactiveSettingsModel.accessFailure(for: error) == .signInRequired {
                    NotificationCenter.default.post(name: .jarvisSignInRequired, object: nil)
                }
            }
        )
    }

    private func remakeInsightsClients() {
        let client = fixtureMode || navigationFixtureMode ? JarvisInsightsFixture.makeClient() : Self.makeInsightsClient()
        let nextProactive = client.map { JarvisProactiveClient(client: $0) }
        usageClient = client.map { JarvisUsageClient(client: $0) }
        statusClient = client.map { JarvisStatusClient(client: $0) }
        proactiveClient = nextProactive
        proactiveSettingsModel.bind(client: nextProactive)
        ownerControls.bind(
            client: client.map { JarvisOwnerControlsClient(client: $0) }, proactive: nextProactive
        )
    }

    /// "Add to tasks" keeps the suggestion’s scope and deadline.
    private func addProactiveTask(_ item: JarvisProactiveItem) async throws {
        if navigationFixtureMode { return }
        guard let notesClient else { throw JarvisInsightsError.invalidRequest }
        let draft = JarvisProactiveLogic.taskDraft(for: item)
        _ = try await notesClient.createTask(text: draft.text, scope: draft.scope, due: draft.due, time: draft.time)
        await JarvisAppCache.invalidateAll(.tasks)
    }

    @MainActor
    private func refreshAppleHealth() async -> JarvisHealthSyncState? {
        // Synthetic screenshots/tests never read or upload the device's HealthKit store.
        guard !fixtureMode else { return nil }
        if healthClient == nil { healthClient = Self.makeHealthClient(fixtureMode: false) }
        guard let healthClient else { return .failed }
        let state = await healthSyncModel.sync(client: healthClient)
        switch state {
        case .complete, .partial: await JarvisAppCache.invalidateAll(.health)
        default: break
        }
        return state
    }

    private static func makeTodayDependencies(
        notes: JarvisNotesClient?,
        briefingReader: (any JarvisHomeBriefingReading)?,
        health: JarvisHealthClient?,
        fixtureMode: Bool,
        fixtureData: Bool
    ) -> JarvisTodayDependencies {
        var dependencies = JarvisTodayDependencies()
        dependencies.notes = notes
        dependencies.briefingReader = briefingReader
        dependencies.usesFixtureBriefing = fixtureMode || fixtureData
        dependencies.healthClient = health
        if fixtureData {
            let fixture = JarvisTodayFixture.make()
            dependencies.fixture = fixture
            dependencies.now = { fixture.now }
            dependencies.gym = JarvisFixtureGymLogStore()
        } else if !fixtureMode {
            dependencies.steps = JarvisHealthKitStepsSource(calendar: JarvisHealthSyncWindow.calendar)
            dependencies.dailyActivity = JarvisHealthKitActivitySource()
            if let health {
                dependencies.gym = JarvisCombinedGymLogStore.training(
                    saved: JarvisManualWorkoutSource(client: health),
                    device: JarvisHealthKitWorkoutSource(),
                    synced: JarvisSyncedWorkoutSource(client: health)
                )
            }
        }
        return dependencies
    }

    private static func makeNotesClient(fixtureMode: Bool) -> JarvisNotesClient? {
        if fixtureMode { return JarvisNotesPreview.makeClient() }
        do {
            let client = try JarvisComposition.makeClient(
                accessTokenProvider: JarvisUnavailableAccessTokenProvider()
            )
            return JarvisNotesClient(client: client)
        } catch {
            return nil
        }
    }

    private static func makeHealthClient(fixtureMode: Bool) -> JarvisHealthClient? {
        if fixtureMode { return JarvisHealthPreview.makeClient() }
        do {
            let client = try JarvisComposition.makeClient(
                accessTokenProvider: JarvisUnavailableAccessTokenProvider()
            )
            return JarvisHealthClient(client: client)
        } catch {
            return nil
        }
    }

    private static func makeFactoryClient(
        previewState: JarvisFactoryPreviewState?,
        fixtureMode: Bool
    ) -> JarvisFactoryClient? {
        if fixtureMode, let previewState {
            return try? JarvisFactoryFixtureScenario.makeClient(state: previewState)
        }
        do {
            let client = try JarvisComposition.makeClient(
                accessTokenProvider: JarvisUnavailableAccessTokenProvider()
            )
            return JarvisFactoryClient(client: client)
        } catch {
            return nil
        }
    }

    @MainActor
    private final class SessionDependencies: ObservableObject {
        @MainActor final class Pages {
            let today = JarvisTodayScreen.Memory()
            let proactive = JarvisProactiveArea.Memory()
            let notes = JarvisNotesPageMemory()
            let health = JarvisHealthPageMemory()
            let workspaces = WorkspacesView.Memory()
            let usage = JarvisUsageArea.Memory()
            let status = JarvisStatusArea.Memory()
        }

        private var keptPages: (epoch: Int, pages: Pages)?
        private let pageDrafts: JarvisPageDraftRecovery<JarvisTaskDraft>?
        private var accessChanges: AnyCancellable?

        func pages(for epoch: Int) -> Pages {
            if let keptPages, keptPages.epoch == epoch { return keptPages.pages }
            let pages = Pages()
            guard !JarvisComposition.accountAccessSuspended, (keptPages?.epoch ?? epoch) <= epoch else { return pages }
            if let drafts = pageDrafts?.take(for: epoch) {
                pages.today.composer = ComposerDraft(text: drafts.home)
                if let task = drafts.task {
                    pages.notes.tasks.restoreDraft(
                        task, createUnconfirmed: drafts.createUnconfirmed, adding: drafts.adding
                    )
                }
            }
            keptPages = (epoch, pages)
            return pages
        }

        private func suspendPages() {
            guard let keptPages else { return }
            let tasks = keptPages.pages.notes.tasks
            pageDrafts?.suspend(
                epoch: keptPages.epoch, home: keptPages.pages.today.composer.text,
                task: tasks.draft, createUnconfirmed: tasks.createUnconfirmed, adding: tasks.add.attempt
            )
            self.keptPages = nil
        }

        let chatClient: JarvisClient?
        let startupError: String?
        let settingsClient: JarvisSettingsClient?
        let workspaceRuntime: WorkspaceRuntime
        let todayModel: JarvisTodayModel
        /// Lives above the Mail page, so its folder, open draft and sends survive visits elsewhere.
        let mailStore: JarvisMailStore?
        /// Chat's conversation and reading place, kept while Dan is elsewhere.
        let chatPage = JarvisChatPageState()
        /// Confirmed Calendar and Mail writes from Chat and Voice.
        let receipts: JarvisWriteReceipts
        /// Calendar's model, kept so a return shows the same view and events at once.
        private var calendar: (epoch: Int, language: JarvisAppLanguage, model: JarvisCalendarModel)?
        /// The session whose next pages have been read ahead.
        var warmedEpoch: Int?
        /// Home observes this itself; forwarding its changes would redraw every page.
        let delivery = FactoryDeliveryHomeModel()
        /// Observed by the Factory page alone, and kept so a return finds the same project and rows.
        let factory = JarvisFactoryStore()
        private var workspaceRuntimeChange: AnyCancellable?

        init(
            chatClient: JarvisClient?,
            pageDrafts: JarvisPageDraftRecovery<JarvisTaskDraft>?,
            startupError: String?,
            settingsClient: JarvisSettingsClient?,
            workspaceRuntime: WorkspaceRuntime,
            todayModel: JarvisTodayModel
        ) {
            self.chatClient = chatClient
            self.pageDrafts = pageDrafts
            self.startupError = startupError
            self.settingsClient = settingsClient
            self.workspaceRuntime = workspaceRuntime
            self.todayModel = todayModel
            self.mailStore = chatClient.map {
                JarvisMailStore(backend: JarvisMailBackend(client: $0),
                                snapshots: JarvisMailCacheSnapshots(cache: JarvisAppCache.shared),
                                drafts: JarvisMailDraftFiles())
            }
            receipts = JarvisWriteReceipts(mailStore: mailStore)
            chatPage.receipts = receipts
            let publisher = objectWillChange
            accessChanges = NotificationCenter.default.publisher(for: .jarvisAccountAccessChanged)
                .sink { [weak self] _ in
                    MainActor.assumeIsolated {
                        if JarvisComposition.accountAccessSuspended { self?.suspendPages() }
                    }
                }
            workspaceRuntimeChange = workspaceRuntime.objectWillChange.sink { _ in publisher.send() }
            workspaceRuntime.onToolActivity = { [weak receipts = self.receipts] tool in receipts?.observe(tool) }
        }

        func calendarModel(epoch: Int, language: JarvisAppLanguage) -> JarvisCalendarModel {
            if let calendar, calendar.epoch == epoch, calendar.language == language { return calendar.model }
            let model = JarvisCalendarModel(
                source: chatClient.map(JarvisBackendCalendarSource.init(client:)), language: language,
                calendar: JarvisHealthSyncWindow.calendar, onChanged: { await JarvisAppCache.invalidateAll(.calendar) }
            )
            calendar = (epoch, language, model)
            return model
        }

        /// Calendar's model if one was made this session.
        var keptCalendarModel: JarvisCalendarModel? { calendar?.model }

        /// Drops what an earlier session kept.
        func releaseContent(otherThan epoch: Int) {
            if keptPages?.epoch != epoch { keptPages = nil }
            receipts.reset()
            if chatPage.existingModel(epoch: epoch) == nil { chatPage.reset() }
            if calendar?.epoch != epoch { calendar = nil }
        }

        static func make(
            injectedClient: JarvisClient?,
            pageDrafts: JarvisPageDraftRecovery<JarvisTaskDraft>?,
            fixtureMode: Bool,
            calendarChangeFixture: Bool,
            emptyActivity: Bool,
            notesClient: JarvisNotesClient?,
            todayFixtureData: Bool
        ) -> SessionDependencies {
            let resolvedClient: JarvisClient?
            let resolvedStartupError: String?
            let resolvedSettingsClient: JarvisSettingsClient?
            if fixtureMode {
                if calendarChangeFixture {
                    resolvedClient = try? JarvisFixtureScenario.makeClient(calendarChangeFixture: true)
                } else {
                    resolvedClient = try? JarvisFixtureScenario.makeClient(emptyActivity: emptyActivity)
                }
                resolvedStartupError = resolvedClient == nil ? "Fixture preview is unavailable." : nil
                resolvedSettingsClient = try? JarvisFixtureScenario.makeSettingsClient()
            } else if let injectedClient {
                resolvedClient = injectedClient
                resolvedStartupError = nil
                resolvedSettingsClient = JarvisSettingsClient(client: injectedClient)
            } else {
                do {
                    // Reads the current Keychain session per request; only the gate may open Microsoft sign-in.
                    let resolved = try JarvisComposition.makeClient(
                        accessTokenProvider: JarvisUnavailableAccessTokenProvider()
                    )
                    resolvedClient = resolved
                    resolvedStartupError = nil
                    resolvedSettingsClient = JarvisSettingsClient(client: resolved)
                } catch {
                    resolvedClient = nil
                    resolvedStartupError = "Chat isn't configured."
                    resolvedSettingsClient = nil
                }
            }
            let workspaceRuntime = WorkspaceRuntime(client: resolvedClient)
            let todayModel = JarvisTodayModel(
                dependencies: ContentView.makeTodayDependencies(
                    notes: notesClient,
                    briefingReader: injectedClient.map { JarvisHomeBriefingClient(client: $0) },
                    health: resolvedClient.map { JarvisHealthClient(client: $0) },
                    fixtureMode: fixtureMode,
                    fixtureData: todayFixtureData
                )
            )
            return SessionDependencies(
                chatClient: resolvedClient,
                pageDrafts: pageDrafts,
                startupError: resolvedStartupError,
                settingsClient: resolvedSettingsClient,
                workspaceRuntime: workspaceRuntime,
                todayModel: todayModel
            )
        }
    }
}

private struct JarvisPlaceholderView: View {
    let destination: JarvisDestination
    let language: JarvisAppLanguage

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Text(destination.localizedTitle(language: language))
                    .jarvisType(.title)
                    .lineLimit(1)
                Spacer(minLength: 0)
            }
            .padding(.horizontal)
            Spacer(minLength: 0)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .jarvisPageBackground()
        .toolbar(.hidden, for: .navigationBar)
    }
}

/// Reports the window's safe area from UIKit after layout, outside any SwiftUI view update. Reading
/// `UIWindow.safeAreaInsets` while a body is evaluated can lay the window out on the spot, which re-enters SwiftUI's
/// update: AttributeGraph then breaks the cycle and the shell stops re-evaluating, so the bottom navigation kept its
/// first active icon and More never opened (#2395).
private struct JarvisWindowInsetsReader: UIViewRepresentable {
    let onChange: (EdgeInsets) -> Void

    func makeUIView(context: Context) -> InsetsView {
        let view = InsetsView()
        view.isUserInteractionEnabled = false
        view.onChange = onChange
        return view
    }

    func updateUIView(_ view: InsetsView, context: Context) {
        view.onChange = onChange
    }

    final class InsetsView: UIView {
        var onChange: ((EdgeInsets) -> Void)?
        private var reported: UIEdgeInsets?

        override func didMoveToWindow() {
            super.didMoveToWindow()
            report()
        }

        override func safeAreaInsetsDidChange() {
            super.safeAreaInsetsDidChange()
            report()
        }

        /// Rotation and window resizes lay the view out again; `report` drops a value it has already sent.
        override func layoutSubviews() {
            super.layoutSubviews()
            report()
        }

        /// Read and delivered on the next turn of the main queue, so neither the read nor the state change lands
        /// inside a layout pass or a view update.
        private func report() {
            DispatchQueue.main.async { [weak self] in
                guard let self, let insets = self.window?.safeAreaInsets, insets != self.reported else { return }
                self.reported = insets
                self.onChange?(EdgeInsets(top: insets.top, leading: insets.left,
                                          bottom: insets.bottom, trailing: insets.right))
            }
        }
    }
}

/// The minimised call above the navigation on pages without a composer, or the notice left when it stopped there.
private struct JarvisShellCallDock: View {
    let model: VoiceScreenModel
    let callRows: JarvisCallDockOwnership
    let onRestore: () -> Void
    let onOpenVoice: () -> Void

    var body: some View {
        VStack(spacing: JarvisChatScreenMetrics.chatComposerSpacing) {
            if callRows.showsBar {
                VoiceMiniBar(model: model, onRestore: onRestore)
            }
            // A call that stopped while minimised leaves its notice in the bar's place, and a Live call that ended on
            // a fault leaves its usage check beside it.
            if callRows.showsNotice {
                VoiceStoppedNotice(model: model, announces: !callRows.isTakenOver, onOpen: onOpenVoice)
                LiveUsageNotice(model: model)
            }
        }
        .jarvisPadding(.horizontal, .large)
    }
}

/// The minimised call and the stopped-call notice, stacked above whatever the page keeps at its bottom (#2994). It
/// measures where the shell ends, tells pages where the dock begins and lets other notices rise above it.
private struct JarvisShellCallDockPlacement: View {
    let shell: JarvisShellModel
    let model: VoiceScreenModel
    let callRows: JarvisCallDockOwnership
    let safeAreaBottom: CGFloat
    let isKeyboardVisible: Bool
    let onRestore: () -> Void
    let onOpenVoice: () -> Void
    @Environment(\.jarvisTheme) private var theme
    @State private var height: CGFloat = 0
    @State private var shellBottom: CGFloat = 0

    var body: some View {
        let isShown = callRows.showsBar || callRows.showsNotice
        let layout = JarvisCallDockLayout(
            height: isShown ? Double(height) : 0, shellBottom: Double(shellBottom),
            safeAreaBottom: Double(safeAreaBottom), navigationHeight: Double(JarvisShellMetrics.navHeight),
            isKeyboardVisible: isKeyboardVisible, panelTops: shell.dockEdges.values.map { Double($0) },
            gap: Double(theme.spacing.small)
        )
        // Pages under search keep the room they had, so nothing moves behind it.
        let pageDockTop = shell.isSearchPresented ? shell.callDockTop : layout.top.map { CGFloat($0) }
        ZStack {
            Color.clear.allowsHitTesting(false)
            if isShown {
                JarvisShellCallDock(model: model, callRows: callRows, onRestore: onRestore, onOpenVoice: onOpenVoice)
                    .onGeometryChange(for: CGFloat.self, of: { $0.size.height }, action: { height = $0 })
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottom)
                    .padding(.bottom, CGFloat(layout.bottomPadding))
            }
        }
        .onGeometryChange(for: CGFloat.self, of: { $0.frame(in: .global).maxY }, action: { shellBottom = $0 })
        .onChange(of: pageDockTop, initial: true) { _, top in shell.callDockTop = top }
        .onChange(of: layout, initial: true) { _, layout in
            shell.callDockHeight = layout.top == nil ? 0 : height
            JarvisBottomStack.shared.height = CGFloat(layout.stackHeight)
        }
        .onDisappear { JarvisBottomStack.shared.height = 0 }
    }
}

/// Global Search and, above it, the minimised call or its notice. While search is open they are one modal layer, so
/// VoiceOver reaches the call while the page is covered.
private struct JarvisShellSearchLayer: View {
    let shell: JarvisShellModel
    let model: VoiceScreenModel
    let callRows: JarvisCallDockOwnership
    let safeAreaBottom: CGFloat
    let isKeyboardVisible: Bool
    let isCallHidden: Bool
    let notesClient: JarvisNotesClient?
    let onOpen: (JarvisDestination) -> Void
    let onAsk: (String) -> Void
    let onRestore: () -> Void
    let onOpenVoice: () -> Void

    var body: some View {
        ZStack {
            if shell.isSearchPresented {
                JarvisSearchResultsOverlay(
                    shell: shell,
                    bottomInset: isKeyboardVisible ? 0 : safeAreaBottom + JarvisShellMetrics.navHeight,
                    notesClient: notesClient,
                    onOpen: { destination in
                        shell.dismissSearch()
                        onOpen(destination)
                    },
                    onAsk: { text in
                        shell.dismissSearch()
                        onAsk(text)
                    }
                )
                .transition(.opacity)
            }
            // Above the search too, so the call stays in reach between the results and the field.
            JarvisShellCallDockPlacement(
                shell: shell, model: model, callRows: callRows, safeAreaBottom: safeAreaBottom,
                isKeyboardVisible: isKeyboardVisible,
                onRestore: {
                    shell.dismissSearch()
                    onRestore()
                },
                onOpenVoice: {
                    shell.dismissSearch()
                    onOpenVoice()
                }
            )
            .accessibilityHidden(isCallHidden)
        }
        .accessibilityElement(children: .contain)
        .accessibilityAddTraits(shell.isSearchPresented ? .isModal : [])
    }
}

/// Renders the root screen for the root-owned destination, observing the model directly, and gives Today, Chat and
/// Voice their continuity transition.
private struct JarvisDestinationHost<Content: View>: View {
    @ObservedObject var navigation: JarvisNavigationModel
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var shown: JarvisDestination
    let content: (JarvisDestination) -> Content

    init(navigation: JarvisNavigationModel, @ViewBuilder content: @escaping (JarvisDestination) -> Content) {
        _navigation = ObservedObject(wrappedValue: navigation)
        _shown = State(initialValue: navigation.currentDestination)
        self.content = content
    }

    var body: some View {
        let current = navigation.currentDestination
        let carriesOver = JarvisCarryOver.applies(from: shown, to: current)
        content(current)
            .jarvisDockClearance()
            .overlay(alignment: .topLeading) {
                Color.clear
                    .frame(width: 1, height: 1) // design-guard: allow numericFrame — invisible screen accessibility marker
                    .accessibilityElement()
                    .accessibilityIdentifier("screen.\(current.rawValue)")
            }
            // Most screen swaps are one plain pass: the drawer's spring must not also animate a whole-screen layout.
            // Today, Chat and Voice swap with a continuity transition instead.
            .transaction(value: current) {
                $0.animation = carriesOver ? JarvisCarryOver.animation(reduceMotion: reduceMotion) : nil
            }
            .onChange(of: current) { _, destination in shown = destination }
    }
}
