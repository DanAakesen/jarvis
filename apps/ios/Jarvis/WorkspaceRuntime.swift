import MapKit
import JarvisCore
import SwiftUI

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

    @Published private(set) var connectionStatus: WorkspaceConnectionStatus
    @Published private(set) var presentedView: PresentedWorkspaceView?
    @Published private(set) var voiceVisuals: VoiceVisualHistory?
    @Published private(set) var requestedNavigation: WorkspaceNavigation?

    private let client: JarvisClient?
    private var workspaceClient: JarvisWorkspaceClient?
    private var knownViews: [String: GeneratedView] = [:]
    private var lastPresentedViewId: String?
    private var trustedBlobHost: String?
    private var sessionGeneration = 0
    private var deviceLookups: [String: Task<Void, Never>] = [:]
    private var acknowledgedLocationCommands: [String: Int64] = [:]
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

    init(client: JarvisClient?) {
        self.client = client
        workspacesClient = client.map(JarvisWorkspacesClient.init(client:))
        workspaceClient = client.map { JarvisWorkspaceClient(client: $0) }
        connectionStatus = client == nil ? .unavailable : .connecting
    }

    func run() async {
        guard let workspaceClient else { return }
        let generation = sessionGeneration
        defer { if generation == sessionGeneration { cancelDeviceLookups() } }
        do {
            for try await event in workspaceClient.events() {
                guard !Task.isCancelled, generation == sessionGeneration else { return }
                switch event {
                case .workspaceReady(_, let host):
                    trustedBlobHost = host
                    do {
                        try await registerCurrentSnapshot()
                        guard !Task.isCancelled, generation == sessionGeneration else { return }
                        connectionStatus = .connected
                    } catch {
                        guard !Task.isCancelled, generation == sessionGeneration else { return }
                        updateConnectionStatus(for: error)
                    }
                case .workspaceCommand(let command, let expiresAtMilliseconds, let host):
                    if command.operation == "apple-maps" || command.operation == "current-location" {
                        startDeviceLookup(command, expiresAt: expiresAtMilliseconds, using: workspaceClient)
                    } else {
                        await handle(command, expiresAtMilliseconds: expiresAtMilliseconds, trustedBlobHost: host)
                    }
                case .workspaceCancel(let id):
                    deviceLookups.removeValue(forKey: id)?.cancel()
                case .connectionInterrupted:
                    cancelDeviceLookups()
                    connectionStatus = .reconnecting
                case .pendingConfirmationsChanged, .activityChanged, .factoryBoardChanged, .chatToolActivity, .unknown:
                    break
                }
            }
            guard !Task.isCancelled, generation == sessionGeneration else { return }
            connectionStatus = .offline
        } catch {
            guard !Task.isCancelled, generation == sessionGeneration else { return }
            updateConnectionStatus(for: error)
        }
    }

    func resetSession() {
        cancelDeviceLookups()
        JarvisAppleMapsStore.shared.clear()
        sessionGeneration += 1
        workspaceClient = client.map { JarvisWorkspaceClient(client: $0) }
        knownViews.removeAll()
        lastPresentedViewId = nil
        trustedBlobHost = nil
        presentedView = nil
        voiceVisuals = nil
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
        let generation = sessionGeneration
        Task {
            guard generation == sessionGeneration else { return }
            do {
                try await registerCurrentSnapshot()
                guard generation == sessionGeneration else { return }
                connectionStatus = .connected
            } catch {
                guard generation == sessionGeneration else { return }
                // Before the stream is ready there is nothing to report to; the ready event reports the snapshot itself.
                if let workspaceError = error as? JarvisWorkspaceClientError, workspaceError == .noActiveConnection { return }
                updateConnectionStatus(for: error)
            }
        }
    }

    func userDismissedView() {
        guard presentedView != nil || voiceVisuals?.entries.isEmpty == false else { return }
        presentedView = nil
        voiceVisuals?.dismissAll()
        let generation = sessionGeneration
        Task {
            guard generation == sessionGeneration else { return }
            do {
                try await registerCurrentSnapshot()
                guard generation == sessionGeneration else { return }
                connectionStatus = .connected
            } catch {
                guard generation == sessionGeneration else { return }
                updateConnectionStatus(for: error)
            }
        }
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
        return try await workspaceClient.htmlArtifact(id: id, version: version)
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
            guard knownViews[action.windowId] != nil else { return false }
            knownViews.removeValue(forKey: action.windowId)
            dismiss(viewId: action.windowId)
        case .minimise:
            guard knownViews[action.windowId] != nil else { return false }
            dismiss(viewId: action.windowId)
        }
        let generation = sessionGeneration
        Task {
            guard generation == sessionGeneration else { return }
            do {
                try await registerCurrentSnapshot()
            } catch {
                guard generation == sessionGeneration else { return }
                updateConnectionStatus(for: error)
            }
        }
        return true
    }

    private func cancelDeviceLookups() {
        for lookup in deviceLookups.values { lookup.cancel() }
        deviceLookups.removeAll()
        acknowledgedLocationCommands.removeAll()
    }

    private func startDeviceLookup(_ command: WorkspaceCommand, expiresAt: Int64, using client: JarvisWorkspaceClient) {
        let id = command.commandId
        let nowMilliseconds = Date().timeIntervalSince1970 * 1_000
        let remaining = (Double(expiresAt) - nowMilliseconds) / 1_000
        acknowledgedLocationCommands = acknowledgedLocationCommands.filter { Double($0.value) > nowMilliseconds }
        guard deviceLookups[id] == nil, acknowledgedLocationCommands[id] == nil, remaining > 0 else { return }
        deviceLookups[id] = Task {
            let deadline = Task {
                do { try await Task.sleep(for: .seconds(remaining)) } catch { return }
                deviceLookups.removeValue(forKey: id)?.cancel()
            }
            defer {
                deadline.cancel()
                if !Task.isCancelled { deviceLookups[id] = nil }
            }
            do {
                if command.operation == "current-location" {
                    try await acknowledgeCurrentLocation(command, expiresAt: expiresAt, using: client)
                    if !Task.isCancelled { acknowledgedLocationCommands[id] = expiresAt }
                    return
                }
                guard UIApplication.shared.applicationState == .active else {
                    try await client.acknowledge(commandId: id, expiresAtMilliseconds: expiresAt, applied: false,
                        outcome: .refused, reason: "Open Jarvis on the iPhone to search Apple Maps.")
                    return
                }
                guard let lookup = try await JarvisAppleMapsStore.shared.resolve(lookupId: id, command: command) else {
                    try await client.acknowledge(commandId: id, expiresAtMilliseconds: expiresAt, applied: false,
                        outcome: .refused, reason: "The phone could not read the Apple Maps request.")
                    return
                }
                guard lookup.status != .unavailable else {
                    try await client.acknowledge(commandId: id, expiresAtMilliseconds: expiresAt, applied: false,
                        outcome: .error, reason: "Apple Maps is unavailable on the phone.")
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
                try await client.acknowledge(commandId: id, expiresAtMilliseconds: expiresAt, applied: true, mapReceipt: receipt)
                if !lookup.result.places.isEmpty, let deadline = JarvisAppleMapsStore.shared.expiration(for: id) {
                    // The conversation stores the lookup ID. The picture and ranked matches share the phone cache lifetime.
                    Task {
                        if let bytes = try? await makeSharedMapPreview(lookup.result),
                           JarvisAppleMapsStore.shared.result(for: id) != nil {
                            try? await client.publishMapCard(lookupId: id, result: lookup.result, jpeg: bytes, expiresAt: deadline)
                        }
                    }
                }
            } catch {
                if !Task.isCancelled, let error = error as? JarvisWorkspaceClientError, error == .staleConnection {
                    updateConnectionStatus(for: error)
                }
            }
        }
    }

    private func acknowledgeCurrentLocation(_ command: WorkspaceCommand, expiresAt: Int64, using client: JarvisWorkspaceClient) async throws {
        func refuse(_ reason: String) async throws {
            try Task.checkCancellation()
            try await client.acknowledge(commandId: command.commandId, expiresAtMilliseconds: expiresAt, applied: false,
                                         outcome: .refused, reason: reason)
        }
        guard command.requestsCurrentLocation else {
            try await refuse("The iPhone could not read the current location request.")
            return
        }
        let inactiveReason = "Open Jarvis on the iPhone to get your current location."
        guard UIApplication.shared.applicationState == .active else {
            try await refuse(inactiveReason)
            return
        }
        do {
            let fix = try await JarvisPreciseLocation().currentLocationAnswer()
            try Task.checkCancellation()
            guard UIApplication.shared.applicationState == .active else {
                try await refuse(inactiveReason)
                return
            }
            try await client.acknowledge(commandId: command.commandId, expiresAtMilliseconds: expiresAt, applied: true,
                                         locationReceipt: fix)
        } catch let failure as JarvisPreciseLocation.Failure {
            try await refuse(failure.message)
        }
    }

    private func handle(
        _ command: WorkspaceCommand,
        expiresAtMilliseconds: Int64,
        trustedBlobHost: String?
    ) async {
        guard let workspaceClient else { return }
        let generation = sessionGeneration
        guard Double(expiresAtMilliseconds) > Date().timeIntervalSince1970 * 1_000 else { return }
        let result = apply(command, trustedBlobHost: trustedBlobHost ?? self.trustedBlobHost)
        do {
            try await WorkspaceCommandProcessor().acknowledge(
                command: command,
                expiresAtMilliseconds: expiresAtMilliseconds,
                trustedBlobHost: trustedBlobHost ?? self.trustedBlobHost,
                using: workspaceClient
            ) { _, _ in result }
        } catch {
            guard !Task.isCancelled, generation == sessionGeneration else { return }
            updateConnectionStatus(for: error)
            return
        }
        guard !Task.isCancelled, generation == sessionGeneration else { return }
        if result == .applied {
            do {
                try await registerCurrentSnapshot()
                guard !Task.isCancelled, generation == sessionGeneration else { return }
                connectionStatus = .connected
            } catch {
                guard !Task.isCancelled, generation == sessionGeneration else { return }
                updateConnectionStatus(for: error)
            }
        }
    }

    private func apply(_ command: WorkspaceCommand, trustedBlobHost: String?) -> WorkspaceCommandResult {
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
                knownViews[viewId] = view
                present(viewId: viewId, view: view)
            case .focus(let viewId):
                guard let view = knownViews[viewId] else {
                    return .refused(reason: JarvisWorkspaceLocalization.string(.viewUnavailable, language: language))
                }
                present(viewId: viewId, view: view)
            case .dismissAll(let forget):
                presentedView = nil
                voiceVisuals?.dismissAll()
                if forget {
                    knownViews.removeAll()
                    lastPresentedViewId = nil
                }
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
        voiceVisuals?.dismiss(viewId)
        if presentedView?.viewId == viewId {
            presentedView = voiceVisuals?.selected
        }
    }

    private func registerCurrentSnapshot() async throws {
        guard let workspaceClient else { return }
        let entries = voiceVisuals?.entries ?? [presentedView].compactMap { $0 }
        // Snapshots accept 32 windows. Include the selection and its neighbours in a long call.
        let selectedIndex = entries.firstIndex { $0.viewId == presentedView?.viewId } ?? 0
        let start = max(0, min(selectedIndex - 16, entries.count - 32))
        let windows = entries.dropFirst(start).prefix(32).map {
            WorkspaceWindow(viewId: $0.viewId, title: workspaceTitle(for: $0.view), front: $0.viewId == presentedView?.viewId)
        }
        try await workspaceClient.register(WorkspaceSnapshot(
            windows: windows,
            contextPanelOpen: false,
            device: WorkspaceDevice(kind: .phone, label: "iPhone", appleMaps: true, appleMapsNearby: true, appleMapsNearest: true, preciseLocation: true)
        ))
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

    private func updateConnectionStatus(for error: any Error) {
        if let workspaceError = error as? JarvisWorkspaceClientError,
           workspaceError == .staleConnection || workspaceError == .noActiveConnection {
            connectionStatus = .stale
            return
        }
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
