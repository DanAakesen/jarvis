import MapKit
import MessageUI
import JarvisCore
import SwiftUI
import UIKit

enum WorkspaceConnectionStatus: Equatable {
    case unavailable
    case connecting
    case connected
    case reconnecting
    case offline
    case stale

    func title(language: JarvisAppLanguage) -> String {
        let key: JarvisWorkspaceLocalizationKey
        switch self {
        case .unavailable: key = .notConnected
        case .connecting: key = .connecting
        case .connected: key = .connected
        case .reconnecting: key = .reconnecting
        case .offline: key = .offline
        case .stale: key = .refreshConnection
        }
        return JarvisWorkspaceLocalization.string(key, language: language)
    }

    var symbolName: String {
        switch self {
        case .unavailable, .offline, .stale: "wifi.slash"
        case .connecting, .reconnecting: "arrow.triangle.2.circlepath"
        case .connected: "checkmark.circle"
        }
    }
}

/// Where a workspace command or an action in generated content sends the owner inside the app.
enum WorkspaceNavigation: Equatable {
    case destination(JarvisDestination)
    case notesGraph
    case factoryTask(String)
}

@MainActor
final class WorkspaceRuntime: ObservableObject {
    let workspacesClient: JarvisWorkspacesClient?
    /// Every tool call the session stream reports.
    var onToolActivity: ((ChatToolActivity) -> Void)?

    @Published private(set) var connectionStatus: WorkspaceConnectionStatus
    @Published private(set) var presentedView: PresentedWorkspaceView? {
        didSet { refreshHiddenDeliveries() }
    }
    @Published private(set) var voiceVisuals: VoiceVisualHistory?
    @Published private(set) var requestedNavigation: WorkspaceNavigation?
    /// The Chat history visuals that a verified, on-screen live Voice visual stands in for; Chat leaves them out.
    @Published private(set) var hiddenHTMLDeliveries: [HTMLDeliveryHide] = []
    /// The saved version each delivered Voice HTML visual is pinned to. Published so a live window follows a new pin
    /// even when the view it shows is otherwise unchanged.
    @Published private(set) var htmlDeliveryPins: [String: Int] = [:]

    private let client: JarvisClient?
    private var workspaceClient: JarvisWorkspaceClient?
    private var knownViews: [String: GeneratedView] = [:]
    private var viewCommands = WorkspaceViewCommandLedger()
    private var htmlDeliveries = HTMLDeliveryTracker()
    private var lastPresentedViewId: String?
    private var activeSessionID: String? {
        didSet {
            // A preview stays pending through a reconnect. Only Cancel, Apple's editor or a privacy boundary ends it.
            if activeSessionID != nil { messageHandoff.rebind(currentConnectionOrigin()) }
            htmlDeliveries.setActiveSession(activeSessionID)
            refreshHiddenDeliveries()
        }
    }
    private var trustedBlobHost: String?
    private var sessionGeneration = 0
    private var streamGeneration = 0
    private var isRunActive = false
    private var keepStreamOpenInBackground = false
    private var streamTask: Task<Void, Never>?
    private let snapshotPublisher = WorkspaceSnapshotPublishCoordinator()
    private let suspensionCoordinator = WorkspaceBackgroundSuspensionCoordinator()
    private var phoneCommands = WorkspacePhoneCommandCoordinator()
    private var deviceLookups: [String: Task<Void, Never>] = [:]
    @Published private(set) var messageHandoff = JarvisMessageHandoff()
    private var visibleMessageRevision: String?
    private var messageReceipts: [String: Task<Void, Never>] = [:]
    var onMessageDraftReceipt: (() -> Void)?
    private var isVoiceToolWorkActive = false
    weak var mapVoice: VoiceScreenModel? {
        didSet {
            oldValue?.onActiveToolWorkChange = nil
            mapVoice?.onActiveToolWorkChange = { [weak self] active in
                self?.setVoiceToolWorkActive(active)
            }
            setVoiceToolWorkActive(mapVoice?.isActivelyRunningTool ?? false)
        }
    }

    private var language: JarvisAppLanguage {
        .default
    }

    private var effectivePhoneLookupsAvailable: Bool {
        phoneCommands.phoneLookupsAvailable && UIApplication.shared.applicationState == .active
    }

    init(client: JarvisClient?) {
        self.client = client
        workspacesClient = client.map(JarvisWorkspacesClient.init(client:))
        workspaceClient = client.map { JarvisWorkspaceClient(client: $0) }
        connectionStatus = client == nil ? .unavailable : .connecting
    }

    func run() async {
        guard workspaceClient != nil else { return }
        let generation = sessionGeneration
        isRunActive = true
        startStreamIfNeeded()
        let willResignTask = Task { @MainActor [weak self] in
            for await _ in NotificationCenter.default.notifications(named: UIApplication.willResignActiveNotification) {
                guard let self, generation == self.sessionGeneration else { return }
                self.setAppActive(false)
            }
        }
        let didBecomeActiveTask = Task { @MainActor [weak self] in
            for await _ in NotificationCenter.default.notifications(named: UIApplication.didBecomeActiveNotification) {
                guard let self, generation == self.sessionGeneration else { return }
                if !self.phoneCommands.isBackgrounded {
                    self.setAppActive(true)
                }
            }
        }
        defer {
            willResignTask.cancel()
            didBecomeActiveTask.cancel()
        }
        let (stream, continuation) = AsyncStream<Void>.makeStream()
        await withTaskCancellationHandler {
            for await _ in stream {}
        } onCancel: {
            continuation.finish()
        }
        if generation == sessionGeneration {
            isRunActive = false
            stopStream()
            suspensionCoordinator.cancelAll()
            cancelDeviceLookups()
        }
    }

    /// Refuses any in-flight foreground phone-dependent commands (`current-location`, `apple-maps`), republishes
    /// downgraded phone-lookup capabilities when keeping `/now/events` open for background Voice/CarPlay, and waits
    /// (bounded) for all claimed, drained, and immediate-refusal acknowledgements before pausing `/now/events`
    /// on backgrounding, so the backend receives a clean refusal rather than `outcomeUnknown`.
    func suspendForBackground(keepStreamOpen: Bool) {
        keepStreamOpenInBackground = keepStreamOpen
        let nowMilliseconds = Int64(Date().timeIntervalSince1970 * 1_000)
        let pending = phoneCommands.suspendForBackground(nowMilliseconds: nowMilliseconds)
        for command in pending {
            deviceLookups.removeValue(forKey: command.commandId)?.cancel()
        }
        if let workspaceClient {
            for command in pending {
                trackPhoneRefusal(command, reason: command.inactiveRefusalReason, using: workspaceClient)
            }
        } else {
            for command in pending {
                phoneCommands.finishAcknowledgement(commandId: command.commandId)
            }
        }
        if keepStreamOpen {
            startStreamIfNeeded()
        }
        let downgradePlan: WorkspaceBackgroundDowngradePlan?
        if keepStreamOpen,
           let sessionToRepublish = activeSessionID,
           workspaceClient != nil {
            let origin = currentConnectionOrigin(sessionId: sessionToRepublish)
            downgradePlan = planBackgroundDowngrade(origin: origin)
        } else {
            downgradePlan = nil
        }
        guard downgradePlan != nil ||
                suspensionCoordinator.hasInFlightAcknowledgements ||
                phoneCommands.hasInFlightAcknowledgements else {
            if !keepStreamOpen { stopStream() }
            return
        }
        startIndependentBackgroundSuspension(
            name: "jarvis.workspace.background.refuse",
            downgradePlan: downgradePlan
        )
    }

    /// Handles foreground `.inactive` / `.active` transitions without lock (e.g. Control Center, Notification Center,
    /// app switcher, system permission prompts, or Face ID sheet dismissal). Going inactive drains and refuses
    /// unexpired in-flight phone commands and omits phone-only capabilities without closing `/now/events`; returning
    /// active republishes phone-only capabilities once genuinely active and unlocked.
    func setAppActive(_ active: Bool) {
        let nowMilliseconds = Int64(Date().timeIntervalSince1970 * 1_000)
        let pending = phoneCommands.setAppActive(active, nowMilliseconds: nowMilliseconds)
        for command in pending {
            deviceLookups.removeValue(forKey: command.commandId)?.cancel()
        }
        if let workspaceClient {
            for command in pending {
                trackPhoneRefusal(command, reason: command.inactiveRefusalReason, using: workspaceClient)
            }
        } else {
            for command in pending {
                phoneCommands.finishAcknowledgement(commandId: command.commandId)
            }
        }
        guard !phoneCommands.isBackgrounded else { return }
        guard let sessionToRepublish = activeSessionID, workspaceClient != nil else { return }
        let targetAvailable = effectivePhoneLookupsAvailable
        guard snapshotPublisher.shouldPublish(available: targetAvailable) else { return }
        let origin = currentConnectionOrigin(sessionId: sessionToRepublish)
        enqueueSnapshotPublish(origin: origin, updateStatusOnSuccess: true, updateStatusOnError: true)
    }

    func setLocked(_ locked: Bool) {
        let nowMilliseconds = Int64(Date().timeIntervalSince1970 * 1_000)
        let wasLocked = phoneCommands.isLocked
        let pending = phoneCommands.setLocked(locked, nowMilliseconds: nowMilliseconds)
        for command in pending {
            deviceLookups.removeValue(forKey: command.commandId)?.cancel()
        }
        if let workspaceClient {
            for command in pending {
                trackPhoneRefusal(command, reason: command.inactiveRefusalReason, using: workspaceClient)
            }
        } else {
            for command in pending {
                phoneCommands.finishAcknowledgement(commandId: command.commandId)
            }
        }
        // When already backgrounded without keeping `/now/events` open, the stream is already closing or closed:
        // never start a redundant capability-republish suspension that supersedes the active closing cycle.
        if phoneCommands.isBackgrounded && !keepStreamOpenInBackground {
            if !pending.isEmpty && suspensionCoordinator.activeSuspendToken == nil {
                startIndependentBackgroundSuspension(name: "jarvis.workspace.lock.refuse")
            }
            return
        }
        guard locked != wasLocked || !pending.isEmpty else { return }
        guard let sessionToRepublish = activeSessionID, workspaceClient != nil else { return }
        let targetAvailable = effectivePhoneLookupsAvailable
        let origin = currentConnectionOrigin(sessionId: sessionToRepublish)
        if locked || phoneCommands.isBackgrounded || !pending.isEmpty {
            let downgradePlan: WorkspaceBackgroundDowngradePlan?
            if !targetAvailable {
                downgradePlan = planBackgroundDowngrade(origin: origin)
            } else {
                downgradePlan = nil
            }
            guard downgradePlan != nil || !pending.isEmpty else { return }
            startIndependentBackgroundSuspension(
                name: "jarvis.workspace.lock.capabilities",
                downgradePlan: downgradePlan
            )
        } else {
            guard snapshotPublisher.shouldPublish(available: targetAvailable) else { return }
            enqueueSnapshotPublish(origin: origin, updateStatusOnSuccess: true, updateStatusOnError: true)
        }
    }

    func resumeFromBackground() {
        keepStreamOpenInBackground = false
        phoneCommands.resumeFromBackground()
        suspensionCoordinator.markForegroundResumed()
        if streamTask == nil {
            startStreamIfNeeded()
        } else if let sessionToRepublish = activeSessionID,
                  snapshotPublisher.shouldPublish(available: effectivePhoneLookupsAvailable) {
            let origin = currentConnectionOrigin(sessionId: sessionToRepublish)
            enqueueSnapshotPublish(origin: origin, updateStatusOnSuccess: true, updateStatusOnError: true)
        }
    }

    private func currentConnectionOrigin(sessionId: String? = nil) -> WorkspaceConnectionOrigin {
        WorkspaceConnectionOrigin(
            sessionGeneration: sessionGeneration,
            streamGeneration: streamGeneration,
            sessionId: sessionId ?? activeSessionID
        )
    }

    private func matches(_ origin: WorkspaceConnectionOrigin) -> Bool {
        origin.matches(
            sessionGeneration: sessionGeneration,
            streamGeneration: streamGeneration,
            sessionID: activeSessionID
        )
    }

    private func resetSnapshotPublishingForNewStreamOrSession() {
        snapshotPublisher.reset()
    }

    private func planBackgroundDowngrade(
        origin: WorkspaceConnectionOrigin
    ) -> WorkspaceBackgroundDowngradePlan? {
        snapshotPublisher.planBackgroundDowngradeProtection(
            origin: origin,
            suspensionCoordinator: suspensionCoordinator,
            matchesOrigin: { [weak self] candidate in
                self?.matches(candidate) ?? false
            },
            currentAvailable: { [weak self] in
                self?.effectivePhoneLookupsAvailable ?? false
            },
            publish: { [weak self] targetOrigin, available in
                guard let self else { return }
                try await self.registerCurrentSnapshot(origin: targetOrigin, available: available)
            }
        )
    }

    /// Serializes and coalesces snapshot registrations within one `(sessionGeneration, streamGeneration, sessionId)`
    /// origin so rapid capability flips (lock/unlock/inactive/active) never land out of order on the backend, while
    /// discarding late successes or errors once a newer stream or session takes over.
    @discardableResult
    private func enqueueSnapshotPublish(
        origin: WorkspaceConnectionOrigin,
        force: Bool = false,
        updateStatusOnSuccess: Bool,
        updateStatusOnError: Bool,
        ignoreNoActiveConnection: Bool = false
    ) -> Task<Void, Never> {
        let matchesOrigin: @MainActor @Sendable (WorkspaceConnectionOrigin) -> Bool = { [weak self] candidate in
            self?.matches(candidate) ?? false
        }
        let currentAvailable: @MainActor @Sendable () -> Bool = { [weak self] in
            self?.effectivePhoneLookupsAvailable ?? false
        }
        let publish: @MainActor @Sendable (WorkspaceConnectionOrigin, Bool) async throws -> Void = { [weak self] targetOrigin, available in
            guard let self else { return }
            try await self.registerCurrentSnapshot(origin: targetOrigin, available: available)
        }
        let onSuccess: (@MainActor @Sendable (WorkspaceConnectionOrigin) -> Void)?
        if updateStatusOnSuccess {
            onSuccess = { [weak self] _ in
                self?.connectionStatus = .connected
            }
        } else {
            onSuccess = nil
        }
        let onError: (@MainActor @Sendable (WorkspaceConnectionOrigin, any Error) -> Void)?
        if updateStatusOnError {
            onError = { [weak self] targetOrigin, error in
                guard let self else { return }
                if ignoreNoActiveConnection,
                   let workspaceError = error as? JarvisWorkspaceClientError,
                   workspaceError == .noActiveConnection {
                    return
                }
                self.updateConnectionStatus(for: error, origin: targetOrigin)
            }
        } else {
            onError = nil
        }
        return snapshotPublisher.enqueue(
            origin: origin,
            force: force,
            intendedAvailable: effectivePhoneLookupsAvailable,
            suppressStatusUpdates: !updateStatusOnSuccess && !updateStatusOnError,
            matchesOrigin: matchesOrigin,
            currentAvailable: currentAvailable,
            publish: publish,
            onSuccess: onSuccess,
            onError: onError
        )
    }

    private func awaitSerializedSnapshotPublish(
        origin: WorkspaceConnectionOrigin,
        force: Bool = false,
        updateStatusOnSuccess: Bool,
        updateStatusOnError: Bool,
        ignoreNoActiveConnection: Bool = false
    ) async {
        let task = enqueueSnapshotPublish(
            origin: origin,
            force: force,
            updateStatusOnSuccess: updateStatusOnSuccess,
            updateStatusOnError: updateStatusOnError,
            ignoreNoActiveConnection: ignoreNoActiveConnection
        )
        await task.value
    }

    private func startStreamIfNeeded() {
        guard isRunActive,
              streamTask == nil,
              workspaceClient != nil,
              !phoneCommands.isBackgrounded || keepStreamOpenInBackground else {
            return
        }
        let sessionGen = sessionGeneration
        streamGeneration += 1
        let streamGen = streamGeneration
        resetSnapshotPublishingForNewStreamOrSession()
        connectionStatus = .connecting
        streamTask = Task { [weak self] in
            await self?.runEventLoop(sessionGeneration: sessionGen, streamGeneration: streamGen)
        }
    }

    private func stopStream() {
        streamGeneration += 1
        activeSessionID = nil
        resetSnapshotPublishingForNewStreamOrSession()
        streamTask?.cancel()
        streamTask = nil
    }

    private func startIndependentBackgroundSuspension(
        name: String,
        downgradePlan: WorkspaceBackgroundDowngradePlan? = nil
    ) {
        let generation = sessionGeneration
        let token = UUID()
        let lease = JarvisBackgroundTaskLease()
        let taskID = UIApplication.shared.beginBackgroundTask(withName: name) { [weak self, lease] in
            // End this exact background task synchronously before returning, even if the runtime was released.
            let didEnd = lease.end(synchronous: true)
            guard didEnd else { return }
            if Thread.isMainThread {
                MainActor.assumeIsolated {
                    self?.handleSuspensionLeaseExpired(token: token, generation: generation)
                }
            } else {
                DispatchQueue.main.async {
                    MainActor.assumeIsolated {
                        self?.handleSuspensionLeaseExpired(token: token, generation: generation)
                    }
                }
            }
        }
        lease.install(taskID)
        _ = suspensionCoordinator.beginSuspension(
            token: token,
            endLease: { _ = lease.end(synchronous: true) },
            protectedDowngrade: downgradePlan?.identity,
            extraWork: downgradePlan?.work,
            onCancelExtraWork: downgradePlan?.onCancel,
            shouldCloseStream: { [weak self] in
                guard let self else { return false }
                return self.sessionGeneration == generation &&
                    self.phoneCommands.isBackgrounded &&
                    !self.keepStreamOpenInBackground
            },
            closeStream: { [weak self] in
                self?.stopStream()
            }
        )
    }

    private func handleSuspensionLeaseExpired(token: UUID, generation: Int) {
        suspensionCoordinator.handleLeaseExpired(
            token: token,
            shouldCloseStream: {
                self.sessionGeneration == generation &&
                    self.phoneCommands.isBackgrounded &&
                    !self.keepStreamOpenInBackground
            },
            closeStream: {
                self.stopStream()
            }
        )
    }

    private func trackPhoneRefusal(
        _ command: PendingPhoneCommand,
        reason: String,
        using client: JarvisWorkspaceClient
    ) {
        let commandId = command.commandId
        let expiresAt = command.expiresAtMilliseconds
        let sessionId = command.sessionId
        _ = suspensionCoordinator.trackAcknowledgement { [weak self] in
            defer { self?.phoneCommands.finishAcknowledgement(commandId: commandId) }
            try? await client.acknowledge(
                commandId: commandId,
                expiresAtMilliseconds: expiresAt,
                applied: false,
                outcome: .refused,
                reason: reason,
                sessionId: sessionId
            )
        }
    }

    private func runEventLoop(sessionGeneration generation: Int, streamGeneration streamGen: Int) async {
        guard let workspaceClient else { return }
        defer {
            if generation == sessionGeneration && streamGen == streamGeneration {
                activeSessionID = nil
                cancelDeviceLookups()
                streamTask = nil
            }
        }
        do {
            for try await event in workspaceClient.events() {
                guard !Task.isCancelled, generation == sessionGeneration, streamGen == streamGeneration else { return }
                switch event {
                case .workspaceReady(let sessionId, let host):
                    activeSessionID = sessionId
                    trustedBlobHost = host
                    resetSnapshotPublishingForNewStreamOrSession()
                    let origin = WorkspaceConnectionOrigin(
                        sessionGeneration: generation,
                        streamGeneration: streamGen,
                        sessionId: sessionId
                    )
                    await awaitSerializedSnapshotPublish(
                        origin: origin,
                        force: true,
                        updateStatusOnSuccess: true,
                        updateStatusOnError: true
                    )
                case .workspaceCommand(let command, let expiresAtMilliseconds, let host, let commandSessionID, let delivery):
                    let resolvedSessionID = commandSessionID ?? activeSessionID
                    let origin = WorkspaceConnectionOrigin(
                        sessionGeneration: generation,
                        streamGeneration: streamGen,
                        sessionId: resolvedSessionID
                    )
                    if WorkspacePhoneCommandKind(operation: command.operation) != nil {
                        startDeviceLookup(
                            command,
                            expiresAt: expiresAtMilliseconds,
                            origin: origin,
                            using: workspaceClient
                        )
                    } else {
                        await handle(
                            command,
                            expiresAtMilliseconds: expiresAtMilliseconds,
                            trustedBlobHost: host,
                            delivery: delivery,
                            origin: origin
                        )
                    }
                case .workspaceCancel(let id):
                    _ = phoneCommands.cancel(commandId: id)
                    deviceLookups.removeValue(forKey: id)?.cancel()
                case .connectionInterrupted:
                    activeSessionID = nil
                    resetSnapshotPublishingForNewStreamOrSession()
                    cancelDeviceLookups()
                    connectionStatus = .reconnecting
                case .settingsChanged:
                    await JarvisAppCache.invalidateModelSettings()
                    NotificationCenter.default.post(name: .jarvisSettingsChanged, object: nil)
                case .chatToolActivity(let tool):
                    // Voice and other-device writes arrive here on every page, not only in Chat.
                    onToolActivity?(tool)
                case .pendingConfirmationsChanged, .activityChanged, .factoryBoardChanged, .unknown:
                    break
                }
            }
            guard !Task.isCancelled, generation == sessionGeneration, streamGen == streamGeneration else { return }
            connectionStatus = .offline
        } catch {
            let streamOrigin = WorkspaceConnectionOrigin(
                sessionGeneration: generation,
                streamGeneration: streamGen,
                sessionId: nil
            )
            guard !Task.isCancelled, matches(streamOrigin) else { return }
            updateConnectionStatus(for: error, origin: streamOrigin)
        }
    }

    func resetSession() {
        messageHandoff = JarvisMessageHandoff()
        visibleMessageRevision = nil
        for task in messageReceipts.values { task.cancel() }
        messageReceipts.removeAll()
        onMessageDraftReceipt = nil
        stopStream()
        suspensionCoordinator.cancelAll()
        cancelDeviceLookups()
        phoneCommands.reset()
        JarvisAppleMapsStore.shared.clear()
        isRunActive = false
        keepStreamOpenInBackground = false
        sessionGeneration += 1
        workspaceClient = client.map { JarvisWorkspaceClient(client: $0) }
        knownViews.removeAll()
        viewCommands.reset()
        htmlDeliveries = HTMLDeliveryTracker()
        HTMLAppSessionStore.shared.reset()
        lastPresentedViewId = nil
        activeSessionID = nil
        trustedBlobHost = nil
        presentedView = nil
        voiceVisuals = nil
        hiddenHTMLDeliveries = []
        isVoiceToolWorkActive = false
        requestedNavigation = nil
        connectionStatus = workspaceClient == nil ? .unavailable : .connecting
    }

#if DEBUG && targetEnvironment(simulator)
    private var fixtureHTMLArtifact: HtmlArtifact?

    /// Simulator captures only: shows synthetic content without a backend command.
    func presentFixture(viewId: String, view: GeneratedView, artifact: HtmlArtifact? = nil) {
        if let artifact { fixtureHTMLArtifact = artifact }
        knownViews[viewId] = view
        present(viewId: viewId, view: view)
    }
#endif

    /// The saved version a delivered Voice HTML visual is pinned to, so its page is the one Chat replays.
    func htmlDeliveryPin(viewId: String) -> Int? {
        htmlDeliveryPins[viewId]
    }

    /// The live page of viewId is on screen and the server answered exactly the pinned version.
    func reportHTMLDeliveryShown(viewId: String, artifactId: String, version: Int, host: UUID) {
        htmlDeliveries.shown(viewId: viewId, artifactId: artifactId, version: version, host: host)
        refreshHiddenDeliveries()
    }

    /// The live page of viewId left the screen, failed, or could not be confirmed.
    func reportHTMLDeliveryGone(viewId: String, artifactId: String, version: Int, host: UUID) {
        htmlDeliveries.gone(viewId: viewId, artifactId: artifactId, version: version, host: host)
        refreshHiddenDeliveries()
    }

    private func refreshHiddenDeliveries() {
        let hidden = htmlDeliveries.hidden(presentedViewId: presentedView?.viewId)
        if hidden != hiddenHTMLDeliveries { hiddenHTMLDeliveries = hidden }
        let pins = htmlDeliveries.pinnedVersions
        if pins != htmlDeliveryPins { htmlDeliveryPins = pins }
    }

    func consumeRequestedNavigation() -> WorkspaceNavigation? {
        defer { requestedNavigation = nil }
        return requestedNavigation
    }

    /// The knowledge-graph card's own action: the vault graph lives in Notes.
    func openNotesGraph() {
        requestedNavigation = .notesGraph
    }

    /// Tells the backend this phone is the device Dan is using now. Commands addressed to the active device go to
    /// the one that reported last, so Voice calls this when it opens, or a browser tab could receive what Jarvis shows.
    func reportActive() {
        guard let sessionId = activeSessionID else { return }
        let origin = currentConnectionOrigin(sessionId: sessionId)
        enqueueSnapshotPublish(
            origin: origin,
            force: true,
            updateStatusOnSuccess: true,
            updateStatusOnError: true,
            ignoreNoActiveConnection: true
        )
    }

    func userDismissedView() {
        guard presentedView != nil || voiceVisuals?.entries.isEmpty == false else { return }
        presentedView = nil
        voiceVisuals?.dismissAll()
        viewCommands.forgetViews()
        htmlDeliveries.unshowAll()
        refreshHiddenDeliveries()
        guard let sessionId = activeSessionID else { return }
        let origin = currentConnectionOrigin(sessionId: sessionId)
        enqueueSnapshotPublish(
            origin: origin,
            force: true,
            updateStatusOnSuccess: true,
            updateStatusOnError: true
        )
    }

    func beginVoiceVisuals() {
        userDismissedView()
        var visuals = VoiceVisualHistory()
        visuals.setToolWorkActive(isVoiceToolWorkActive)
        voiceVisuals = visuals
    }

    /// Tracks real Voice tool work boundaries so only windows already open and unchanged when work started are marked
    /// as previous results.
    func setVoiceToolWorkActive(_ active: Bool) {
        isVoiceToolWorkActive = active
        voiceVisuals?.setToolWorkActive(active)
    }

    func endVoiceVisuals() {
        guard voiceVisuals != nil else { return }
        userDismissedView()
        voiceVisuals = nil
    }

    func selectVoiceVisual(_ id: String) {
        guard voiceVisuals?.selectedID != id, voiceVisuals?.entries.contains(where: { $0.id == id }) == true else { return }
        voiceVisuals?.select(id)
        presentedView = voiceVisuals?.selected
        reportActive()
    }

    func reopenVoiceVisual(_ visual: PresentedWorkspaceView) {
        guard let current = voiceVisuals?.windows.first(where: { $0.id == visual.id }) else { return }
        knownViews[current.id] = current.view
        present(viewId: current.id, view: current.view)
        reportActive()
    }

    func closeSelectedVoiceVisual() {
        if applyVoiceWindow(.close) { reportActive() }
    }

    private func applyVoiceWindow(_ action: VoiceWindowAction) -> Bool {
        let priorID = voiceVisuals?.selectedID
        guard voiceVisuals?.apply(action) == true else { return false }
        presentedView = voiceVisuals?.selected
        if action == .close, let priorID {
            knownViews.removeValue(forKey: priorID)
            htmlDeliveries.close(viewId: priorID)
            refreshHiddenDeliveries()
            viewCommands.forget(viewId: priorID)
            if lastPresentedViewId == priorID { lastPresentedViewId = presentedView?.viewId }
        }
        return true
    }

    func openRoute(_ route: String) -> Bool {
        guard let navigation = Self.routeNavigation(for: route) else { return false }
        requestedNavigation = navigation
        return true
    }

    func loadHTMLArtifact(id: String, version: Int? = nil) async throws -> HtmlArtifact {
#if DEBUG && targetEnvironment(simulator)
        if let fixtureHTMLArtifact, id == fixtureHTMLArtifact.id { return fixtureHTMLArtifact }
#endif
        guard let workspaceClient else {
            throw JarvisWorkspaceClientError.invalidResponse
        }
        let generation = sessionGeneration
        let artifact = try await workspaceClient.htmlArtifact(id: id, version: version)
        // A page fetched for an account or session that has since ended is never shown to the next one.
        guard generation == sessionGeneration else { throw CancellationError() }
        return artifact
    }

    func imageArtifactURL(id: String) async throws -> URL {
        guard let workspaceClient else { throw JarvisWorkspaceClientError.invalidResponse }
        return try await workspaceClient.imageArtifactURL(id: id)
    }

    func canPerform(_ action: GeneratedViewAction) -> Bool {
        switch action {
        case .openRoute(let route):
            return Self.routeNavigation(for: route) != nil
        case .openLink(let value, _):
            return Self.isSafeWebLink(value)
        case .callTool:
            return false
        case .window(let windowAction):
            guard knownViews[windowAction.windowId] != nil else { return false }
            // A phone shows one view at a time, so moving or resizing one brings it forward.
            return true
        }
    }

    func perform(_ action: GeneratedViewWindowAction) -> Bool {
        guard canPerform(.window(action)) else { return false }
        switch action.operation {
        case .focus, .restore, .move, .resize:
            guard let view = knownViews[action.windowId] else { return false }
            present(viewId: action.windowId, view: view)
        case .close:
            knownViews.removeValue(forKey: action.windowId)
            dismiss(viewId: action.windowId)
        case .minimise:
            dismiss(viewId: action.windowId)
        }
        if let sessionId = activeSessionID {
            let origin = currentConnectionOrigin(sessionId: sessionId)
            enqueueSnapshotPublish(
                origin: origin,
                force: true,
                updateStatusOnSuccess: false,
                updateStatusOnError: true
            )
        }
        return true
    }

    private func cancelDeviceLookups() {
        for lookup in deviceLookups.values { lookup.cancel() }
        deviceLookups.removeAll()
        phoneCommands.connectionInterrupted()
    }

    private func startDeviceLookup(
        _ command: WorkspaceCommand,
        expiresAt: Int64,
        origin: WorkspaceConnectionOrigin,
        using client: JarvisWorkspaceClient
    ) {
        let nowMilliseconds = Int64(Date().timeIntervalSince1970 * 1_000)
        switch phoneCommands.begin(
            command: command,
            expiresAtMilliseconds: expiresAt,
            nowMilliseconds: nowMilliseconds,
            isAppActive: UIApplication.shared.applicationState == .active,
            sessionId: origin.sessionId
        ) {
        case .ignore:
            return
        case .refuseImmediately(let pending, let reason):
            trackPhoneRefusal(pending, reason: reason, using: client)
            return
        case .startLookup(let pending):
            let id = pending.commandId
            let commandSessionID = pending.sessionId
            let remaining = (Double(expiresAt) - Double(nowMilliseconds)) / 1_000
            deviceLookups[id] = Task {
                let deadline = Task {
                    do { try await Task.sleep(for: .seconds(remaining)) } catch { return }
                    _ = phoneCommands.cancel(commandId: id)
                    deviceLookups.removeValue(forKey: id)?.cancel()
                }
                defer {
                    deadline.cancel()
                    if !Task.isCancelled {
                        _ = phoneCommands.cancel(commandId: id)
                        deviceLookups[id] = nil
                    }
                }
                do {
                    if pending.kind == .messageDraft {
                        try await prepareMessageDraft(command, expiresAt: expiresAt, origin: origin, using: client)
                        return
                    }
                    if pending.kind == .currentLocation {
                        try await acknowledgeCurrentLocation(
                            command,
                            expiresAt: expiresAt,
                            sessionId: commandSessionID,
                            using: client
                        )
                        return
                    }
                    guard UIApplication.shared.applicationState == .active && phoneCommands.phoneLookupsAvailable else {
                        try await acknowledgePhoneCommand(
                            id: id,
                            expiresAt: expiresAt,
                            sessionId: commandSessionID,
                            using: client,
                            applied: false,
                            outcome: .refused,
                            reason: pending.inactiveRefusalReason
                        )
                        return
                    }
                    guard let lookup = try await JarvisAppleMapsStore.shared.resolve(lookupId: id, command: command) else {
                        try await acknowledgePhoneCommand(
                            id: id,
                            expiresAt: expiresAt,
                            sessionId: commandSessionID,
                            using: client,
                            applied: false,
                            outcome: .refused,
                            reason: "The phone could not read the Apple Maps request."
                        )
                        return
                    }
                    guard lookup.status != .unavailable else {
                        try await acknowledgePhoneCommand(
                            id: id,
                            expiresAt: expiresAt,
                            sessionId: commandSessionID,
                            using: client,
                            applied: false,
                            outcome: .error,
                            reason: "Apple Maps is unavailable on the phone."
                        )
                        return
                    }
                    let spoken: Bool
                    if command.fields["speakResult"] == .bool(true), let mapVoice {
                        spoken = await mapVoice.speakAppleMaps(lookup.result)
                    } else {
                        spoken = false
                    }
                    try Task.checkCancellation()
                    let receipt = WorkspaceMapReceipt(matches: lookup.result.places.count, spoken: spoken, reason: lookup.status,
                                                      nearbyRadiusMeters: lookup.result.nearbyRadiusMeters, nearest: lookup.result.nearest,
                                                      origin: lookup.result.origin)
                    let sent = try await acknowledgePhoneCommand(
                        id: id,
                        expiresAt: expiresAt,
                        sessionId: commandSessionID,
                        using: client,
                        applied: true,
                        mapReceipt: receipt
                    )
                    if sent, !lookup.result.places.isEmpty, let deadline = JarvisAppleMapsStore.shared.expiration(for: id) {
                        // The conversation stores the lookup ID. The picture and ranked matches share the phone cache lifetime.
                        Task { [weak self] in
                            guard let self, self.matches(origin) else { return }
                            if let bytes = try? await makeSharedMapPreview(lookup.result),
                               self.matches(origin),
                               JarvisAppleMapsStore.shared.result(for: id) != nil {
                                try? await client.publishMapCard(
                                    lookupId: id,
                                    result: lookup.result,
                                    jpeg: bytes,
                                    expiresAt: deadline,
                                    sessionId: commandSessionID
                                )
                            }
                        }
                    }
                } catch {
                    if !Task.isCancelled, let error = error as? JarvisWorkspaceClientError, error == .staleConnection {
                        updateConnectionStatus(for: error, origin: origin)
                    }
                }
            }
        }
    }

    @discardableResult
    private func acknowledgePhoneCommand(
        id: String,
        expiresAt: Int64,
        sessionId: String?,
        using client: JarvisWorkspaceClient,
        applied: Bool,
        outcome: WorkspaceCommandOutcome? = nil,
        reason: String? = nil,
        mapReceipt: WorkspaceMapReceipt? = nil,
        locationReceipt: WorkspaceLocationReceipt? = nil
    ) async throws -> Bool {
        try Task.checkCancellation()
        guard phoneCommands.claimForAcknowledgement(commandId: id) != nil else { return false }
        let ackTask = suspensionCoordinator.trackThrowingAcknowledgement { [weak self] in
            defer { self?.phoneCommands.finishAcknowledgement(commandId: id) }
            try await client.acknowledge(
                commandId: id,
                expiresAtMilliseconds: expiresAt,
                applied: applied,
                outcome: outcome,
                reason: reason,
                mapReceipt: mapReceipt,
                locationReceipt: locationReceipt,
                sessionId: sessionId
            )
        }
        try await ackTask.value
        return true
    }

    // The short workspace acknowledgement and the user's time reviewing the draft have separate lifetimes.
    private var canShowMessages: Bool {
        effectivePhoneLookupsAvailable && !JarvisComposition.accountAccessSuspended &&
            !LiveVoiceCall.shared.isSharingScreen && !VoiceScreenModel.shared.isScreenSharing &&
            MFMessageComposeViewController.canSendText()
    }

    private func prepareMessageDraft(
        _ command: WorkspaceCommand, expiresAt: Int64, origin: WorkspaceConnectionOrigin, using client: JarvisWorkspaceClient
    ) async throws {
        func acknowledge(_ reason: String? = nil) async throws -> Bool {
            try await acknowledgePhoneCommand(
                id: command.commandId, expiresAt: expiresAt, sessionId: origin.sessionId, using: client,
                applied: reason == nil, outcome: reason == nil ? nil : .refused, reason: reason
            )
        }
        if command.fields["action"] == .string("approve") { await verifyMessageRecipient() }
        let call = LiveVoiceCall.shared.messagesCall
        guard matches(origin), canShowMessages, VoiceScreenShareBridge().runningOwner == nil else {
            _ = try await acknowledge("Messages needs an unlocked iPhone with messaging available and screen sharing off.")
            return
        }
        if command.fields["action"] != nil {
            guard !Task.isCancelled, Int64(Date().timeIntervalSince1970 * 1_000) < expiresAt,
                  let draft = messageHandoff.presented,
                  let applied = messageHandoff.applyFollowUp(
                    command, current: origin, call: call, visibleRevision: visibleMessageRevision
                  ) else {
                _ = try await acknowledge("That preview changed, is missing a number or has already closed.")
                return
            }
            visibleMessageRevision = nil
            rememberOwnCard()
            if case let .cancelled(receipt) = applied {
                messagePreviewChanged(nil)
                reportMessageDraft(receipt, draft: draft)
            }
            _ = try await acknowledge()
            return
        }
        guard let draft = JarvisMessageDraft(command: command, origin: origin, call: call),
              messageHandoff.reserve(draft) else {
            _ = try await acknowledge("The call changed, the draft is incomplete or there is already a Messages draft open.")
            return
        }
        defer { messageHandoff.abandon(draft.id) }
        guard try await acknowledge() else { return }
        if let receipt = messageHandoff.accepted(
            draft.id, current: currentConnectionOrigin(), call: LiveVoiceCall.shared.messagesCall,
            available: !Task.isCancelled && canShowMessages && VoiceScreenShareBridge().runningOwner == nil
        ) {
            reportMessageDraft(receipt, draft: draft)
        }
    }

    func changeMessageDraft(_ draft: JarvisMessageDraft, _ change: JarvisMessageDraft.Change) {
        guard messageHandoff.presented?.revision == draft.revision, !draft.composing else { return }
        if change == .cancel {
            finishMessageDraft(draft, .cancelled)
            return
        }
        guard draft.origin.sessionGeneration == sessionGeneration, draft.call == LiveVoiceCall.shared.messagesCall,
              canShowMessages, VoiceScreenShareBridge().runningOwner == nil else {
            finishMessageDraft(draft, .unavailable)
            return
        }
        if messageHandoff.apply(change, to: draft.revision) { visibleMessageRevision = nil }
        rememberOwnCard()
    }

    /// The signed-in identity, used only to find Dan's own card on this iPhone.
    func ownerName() async -> String? {
        guard let client, !JarvisComposition.accountAccessSuspended else { return nil }
        return try? await JarvisSettingsClient(client: client).loadOwnerProfile().name
    }

    /// A number no longer on its card is read again, never used.
    func verifyMessageRecipient() async {
        guard let draft = messageHandoff.presented, !draft.composing, !draft.picking, let choice = draft.choice else { return }
        if await MessageRecipients.isCurrent(choice) { return }
        if messageHandoff.apply(.outdated, to: draft.revision) { visibleMessageRevision = nil }
    }

    /// Approving a draft to himself makes that card his.
    private func rememberOwnCard() {
        guard let draft = messageHandoff.presented, draft.composing, draft.isToSelf,
              let id = draft.choice?.contactID else { return }
        Task { await MessageOwnCard.save(id) }
    }

    func messagePreviewChanged(_ draft: JarvisMessageDraft?) {
        guard draft?.revision == messageHandoff.presented?.revision else { return }
        visibleMessageRevision = draft?.composing == false && draft?.picking == false ? draft?.revision : nil
        guard activeSessionID != nil else { return }
        enqueueSnapshotPublish(origin: currentConnectionOrigin(), force: true, updateStatusOnSuccess: false, updateStatusOnError: true)
    }

    func finishMessageDraft(_ draft: JarvisMessageDraft, _ outcome: JarvisMessageDraft.Outcome) {
        guard let receipt = messageHandoff.finish(
            draft.id, outcome: outcome, session: sessionGeneration, call: LiveVoiceCall.shared.messagesCall
        ) else { return }
        messagePreviewChanged(nil)
        reportMessageDraft(receipt, draft: draft)
    }

    private func reportMessageDraft(_ receipt: JarvisMessageDraft.Receipt, draft: JarvisMessageDraft) {
        guard let workspaceClient, !JarvisComposition.accountAccessSuspended else { return }
        let generation = sessionGeneration
        let call = draft.call
        messageReceipts[receipt.commandId] = Task { [weak self] in
            defer { self?.messageReceipts[receipt.commandId] = nil }
            let recorded = (try? await workspaceClient.reportMessageDraft(receipt)) != nil
            guard let self, !Task.isCancelled, self.sessionGeneration == generation,
                  !JarvisComposition.accountAccessSuspended else { return }
            if recorded { self.onMessageDraftReceipt?() }
            guard call == LiveVoiceCall.shared.messagesCall else { return }
            let text = receipt.outcome.notice + (recorded ? "" : " Couldn’t update History.")
            JarvisInAppNoticeCenter.shared.post(text: text, kind: .reply)
        }
    }

    private func acknowledgeCurrentLocation(
        _ command: WorkspaceCommand,
        expiresAt: Int64,
        sessionId: String?,
        using client: JarvisWorkspaceClient
    ) async throws {
        func refuse(_ reason: String) async throws {
            try await acknowledgePhoneCommand(
                id: command.commandId,
                expiresAt: expiresAt,
                sessionId: sessionId,
                using: client,
                applied: false,
                outcome: .refused,
                reason: reason
            )
        }
        guard command.requestsCurrentLocation else {
            try await refuse("The iPhone could not read the current location request.")
            return
        }
        let inactiveReason = WorkspacePhoneCommandKind.currentLocation.inactiveRefusalReason
        guard UIApplication.shared.applicationState == .active && phoneCommands.phoneLookupsAvailable else {
            try await refuse(inactiveReason)
            return
        }
        do {
            let fix = try await JarvisPreciseLocation().currentLocationAnswer()
            try Task.checkCancellation()
            guard UIApplication.shared.applicationState == .active && phoneCommands.phoneLookupsAvailable else {
                try await refuse(inactiveReason)
                return
            }
            try await acknowledgePhoneCommand(
                id: command.commandId,
                expiresAt: expiresAt,
                sessionId: sessionId,
                using: client,
                applied: true,
                locationReceipt: fix
            )
        } catch let failure as JarvisPreciseLocation.Failure {
            try await refuse(failure.message)
        }
    }

    private func handle(
        _ command: WorkspaceCommand,
        expiresAtMilliseconds: Int64,
        trustedBlobHost: String?,
        delivery: HTMLDeliveryIdentity? = nil,
        origin: WorkspaceConnectionOrigin
    ) async {
        guard let workspaceClient else { return }
        guard Double(expiresAtMilliseconds) > Date().timeIntervalSince1970 * 1_000 else { return }
        let result = apply(
            command, trustedBlobHost: trustedBlobHost ?? self.trustedBlobHost,
            delivery: delivery, sessionId: origin.sessionId
        )
        do {
            try await WorkspaceCommandProcessor().acknowledge(
                command: command,
                expiresAtMilliseconds: expiresAtMilliseconds,
                trustedBlobHost: trustedBlobHost ?? self.trustedBlobHost,
                sessionId: origin.sessionId,
                using: workspaceClient
            ) { _, _ in result }
        } catch {
            guard !Task.isCancelled, matches(origin) else { return }
            updateConnectionStatus(for: error, origin: origin)
            return
        }
        guard !Task.isCancelled, matches(origin) else { return }
        if result == .applied {
            await awaitSerializedSnapshotPublish(
                origin: origin,
                force: true,
                updateStatusOnSuccess: true,
                updateStatusOnError: true
            )
        }
    }

    private func apply(
        _ command: WorkspaceCommand,
        trustedBlobHost: String?,
        delivery: HTMLDeliveryIdentity? = nil,
        sessionId: String? = nil
    ) -> WorkspaceCommandResult {
        switch WorkspaceCommandInterpreter.interpret(
            command,
            trustedBlobHost: trustedBlobHost,
            language: language
        ) {
        case .refused(let reason):
            return .refused(reason: reason)
        case .error(let reason):
            return .error(reason: reason)
        case .supported(let intent):
            switch intent {
            case .voiceWindow(let action):
                guard voiceVisuals?.selectedID != nil else {
                    return .refused(reason: JarvisWorkspaceLocalization.string(.noVoiceWindow, language: language))
                }
                guard applyVoiceWindow(action) else {
                    return .refused(reason: JarvisWorkspaceLocalization.string(
                        action == .previous ? .firstVoiceWindow : .lastVoiceWindow, language: language))
                }
            case .navigate(let page, let taskId):
                if page == "factory", let taskId {
                    requestedNavigation = .factoryTask(taskId)
                } else if page == "knowledge" {
                    requestedNavigation = .notesGraph
                } else if let destination = Self.destination(for: page) {
                    requestedNavigation = .destination(destination)
                } else {
                    return .refused(reason: JarvisWorkspaceLocalization.string(.destinationUnavailable, language: language))
                }
            case .present(let viewId, let view):
                // A redelivered command, or an update older than one already applied, leaves the view as it is. A create
                // is an explicit open and always applies.
                guard viewCommands.admit(
                    commandId: command.commandId, viewId: viewId, updatedAt: view.workspaceSource?.updatedAt,
                    isUpdate: command.operation == "update"
                ) == .apply else { return .applied }
                knownViews[viewId] = view
                htmlDeliveries.record(viewId: viewId, view: view, delivery: delivery, sessionId: sessionId)
                refreshHiddenDeliveries()
                present(viewId: viewId, view: view)
            case .focus(let viewId):
                guard let view = knownViews[viewId] else {
                    return .refused(reason: JarvisWorkspaceLocalization.string(.viewUnavailable, language: language))
                }
                present(viewId: viewId, view: view)
            case .dismissAll(let forget):
                presentedView = nil
                voiceVisuals?.dismissAll()
                viewCommands.forgetViews()
                htmlDeliveries.unshowAll()
                if forget {
                    knownViews.removeAll()
                    htmlDeliveries.closeAll()
                    lastPresentedViewId = nil
                }
                refreshHiddenDeliveries()
            case .restoreLast:
                guard let viewId = lastPresentedViewId, let view = knownViews[viewId] else {
                    return .refused(reason: JarvisWorkspaceLocalization.string(.viewUnavailable, language: language))
                }
                present(viewId: viewId, view: view)
            case .dismiss(let viewId):
                guard knownViews[viewId] != nil else {
                    return .refused(reason: JarvisWorkspaceLocalization.string(.viewUnavailable, language: language))
                }
                dismiss(viewId: viewId)
                if command.operation == "close" {
                    knownViews.removeValue(forKey: viewId)
                    htmlDeliveries.close(viewId: viewId)
                    refreshHiddenDeliveries()
                    if lastPresentedViewId == viewId { lastPresentedViewId = presentedView?.viewId }
                }
            }
            return .applied
        }
    }

    private func present(viewId: String, view: GeneratedView) {
        lastPresentedViewId = viewId
        let visual = PresentedWorkspaceView(viewId: viewId, view: view)
        presentedView = visual
        voiceVisuals?.present(visual)
    }

    private func dismiss(viewId: String) {
        viewCommands.forget(viewId: viewId)
        htmlDeliveries.unshow(viewId: viewId)
        voiceVisuals?.dismiss(viewId)
        if presentedView?.viewId == viewId {
            presentedView = voiceVisuals?.selected
        }
    }

    private func registerCurrentSnapshot(origin: WorkspaceConnectionOrigin, available: Bool) async throws {
        guard let workspaceClient, matches(origin) else { return }
        let entries = voiceVisuals?.entries ?? [presentedView].compactMap { $0 }
        // Snapshots accept 32 windows. Include the selection and its neighbours in a long call.
        let selectedIndex = entries.firstIndex { $0.viewId == presentedView?.viewId } ?? 0
        let start = max(0, min(selectedIndex - 16, entries.count - 32))
        let windows = entries.dropFirst(start).prefix(32).map {
            WorkspaceWindow(viewId: $0.viewId, title: workspaceTitle(for: $0.view), front: $0.viewId == presentedView?.viewId)
        }
        let device = phoneCommands.deviceCapabilities(
            label: "iPhone",
            isAppActive: available,
            messageDraftRevision: visibleMessageRevision
        )
        try await workspaceClient.register(
            WorkspaceSnapshot(
                windows: windows,
                contextPanelOpen: false,
                device: device
            ),
            sessionId: origin.sessionId
        )
    }

    private func workspaceTitle(for view: GeneratedView) -> String {
        switch view {
        case .table(let envelope): envelope.title
        case .list(let envelope): envelope.title
        case .map(let envelope): envelope.title
        case .detail(let envelope): envelope.title
        case .text(let envelope): envelope.title
        case .timeline(let envelope): envelope.title
        case .chart(let envelope): envelope.title
        case .taskCard(let envelope): envelope.title
        case .status(let envelope): envelope.title
        case .image(let envelope): envelope.title
        case .htmlApp(let envelope): envelope.title
        case .knowledgeGraph(let envelope): envelope.title
        case .code(let envelope): envelope.title
        case .unsupportedVersion, .unknown:
            JarvisWorkspaceLocalization.string(.generatedView, language: language)
        }
    }

    private func updateConnectionStatus(for error: any Error, origin: WorkspaceConnectionOrigin) {
        guard matches(origin) else { return }
        if let clientError = error as? JarvisClientError {
            switch clientError {
            case .signInRequired, .notOwner:
                connectionStatus = .unavailable
            case .networkFailure, .timedOut, .serviceUnavailable, .rateLimited:
                connectionStatus = .offline
            default:
                connectionStatus = .stale
            }
            return
        }
        connectionStatus = .stale
    }

    private static func destination(for page: String) -> JarvisDestination? {
        switch page {
        case "home": .chat
        case "factory": .softwareFactory
        case "settings": .settings
        case "usage": .usage
        case "notes": .notes
        case "workspaces", "folio": .workspaces
        case "status": .status
        case "health", "daily": .health
        case "mail": .mail
        default: nil
        }
    }

    /// Each route the generated-view contract allows opens its native screen. A task route opens that task; a
    /// project or release route opens the Factory page, which has no deep link to them.
    private static func routeNavigation(for route: String) -> WorkspaceNavigation? {
        switch GeneratedViewRoute(route: route) {
        case .home: .destination(.chat)
        case .usage: .destination(.usage)
        case .settings: .destination(.settings)
        case .factoryTask(let id): .factoryTask(id)
        case .factoryProject, .factoryRelease: .destination(.softwareFactory)
        case nil: nil
        }
    }

    private static func isSafeWebLink(_ value: String) -> Bool {
        guard let url = URL(string: value),
              let components = URLComponents(url: url, resolvingAgainstBaseURL: false) else {
            return false
        }
        return components.scheme?.lowercased() == "https"
            && components.host != nil
            && components.user == nil
            && components.password == nil
    }
}
