import JarvisCore
import SwiftUI

/// The pages Settings pushes. Rows that need the older resource views (targets, deployments and so on)
/// keep those views until they are rebuilt. Proactive settings (including background location for Proactive)
/// live exclusively in Proactive > Settings.
enum JarvisSettingsPageID: Hashable {
    case instructions, liveInstruction, models, roleModels, limits, factory, appearance, account, notifications
    case savedMemories, trainingTargets, nutritionTargets, healthGoals, healthCredential
    case deployments, newDeployment, appleReminders
}

// MARK: - Instructions

struct JarvisSettingsInstructionsPage: View {
    let model: JarvisSettingsSaveModel
    let language: JarvisAppLanguage

    @State private var history: [JarvisProfileHistoryEntry] = []
    @State private var historyState: HistoryState = .closed

    private enum HistoryState { case closed, loading, loaded, failed }

    private var fields: JarvisSettingsFields { JarvisSettingsFields(model: model, language: language) }

    var body: some View {
        JarvisSettingsPage(title: "Instructions", model: model) {
            JarvisSettingsGroupPanel(title: "Who Jarvis is") {
                fields.text("Soul", path: "identity.description", limit: 3000, multiline: true, divider: false)
                fields.text("About me", path: "aboutMe.text", limit: 3000, multiline: true)
                fields.choice("Response style", path: "personality.responseStyle",
                              options: model.options("personalityResponseStyles"))
                fields.toggle("Show the work", note: "Show what Jarvis did while it answers", path: "presentation.showWork")
            }
            JarvisSettingsGroupPanel(title: "Standing instruction", note: "Extra instructions Jarvis always follows.") {
                fields.text("Instruction", path: "personality.modeInstructions.present", limit: 2000, multiline: true, divider: false)
            }
            JarvisSettingsGroupPanel(title: "Daily brief", note: "The day summary. The Home briefing has its own instruction.") {
                fields.text("Instruction", path: "homeBrief.instruction", limit: 2000, multiline: true, divider: false)
                fields.stepper("Visible lines", path: "homeBrief.maxVisibleLines", range: 1...6)
            }
            homeBriefingPanels
            JarvisSettingsSharedViewPanel(model: model, language: language)
            historyPanel
        }
    }

    /// The Home briefing instruction, then the fixed rules that stay around it. Both lists come from the server, so
    /// what is shown is what the briefing is given. The panels wait for the server's value: an empty field would read as cleared.
    /// When the server withholds the saved instruction, its notice sits right under the field; it never repeats the saved text.
    @ViewBuilder private var homeBriefingPanels: some View {
        if model.stored("homeBriefing.instruction") != nil {
            JarvisSettingsGroupPanel(
                title: "Home briefing",
                note: "How Home speaks to you. Jarvis follows it within the fixed rules below. Cleared, only those rules apply."
            ) {
                fields.text("Instruction", path: "homeBriefing.instruction", limit: 2000, multiline: true, divider: false)
                let notice = model.options("homeBriefingFixed", group: "notice")
                if !notice.isEmpty {
                    JarvisSettingsRow(title: "Instruction not sent", note: notice.joined(separator: " ")) { EmptyView() }
                        .accessibilityIdentifier("settings.home.notice")
                }
            }
            fixedRules(title: "Home format rules", group: "format",
                       note: "Fixed text included in the relevant briefing prompt.")
            fixedRules(title: "Home privacy rules", group: "privacy",
                       note: "Fixed text included in the relevant briefing prompt.")
            fixedRules(title: "Home checks", group: "checks",
                       note: "Fixed. What the server verifies before an item shows.")
            fixedRules(title: "Home instruction", group: "instruction",
                       note: "Fixed. What happens to the text you save.")
        }
    }

    @ViewBuilder private func fixedRules(title: String, group: String, note: String) -> some View {
        let lines = model.options("homeBriefingFixed", group: group)
        if !lines.isEmpty {
            JarvisSettingsGroupPanel(title: title, note: note) {
                ForEach(Array(lines.enumerated()), id: \.offset) { index, line in
                    JarvisSettingsReadOnlyLine(text: line, showsDivider: index > 0)
                }
            }
        }
    }

    @ViewBuilder private var historyPanel: some View {
        JarvisSettingsGroupPanel(title: JarvisSettingsLocalization.string(.profileHistory, language: language)) {
            switch historyState {
            case .closed:
                JarvisSettingsNavRow(title: "Show earlier versions", note: "Soul and About me, newest first",
                                     showsDivider: false, identifier: "settings.history.open") {
                    Task { await loadHistory() }
                }
            case .loading:
                JarvisLoadingView(title: JarvisSettingsCopy.loading, size: .inline).jarvisPadding(.large)
            case .failed:
                JarvisSettingsNavRow(title: JarvisSettingsCopy.loadFailed, value: JarvisSettingsCopy.retry,
                                     showsChevron: false, showsDivider: false) {
                    Task { await loadHistory() }
                }
            case .loaded:
                let newest = Dictionary(grouping: history, by: \.field).compactMapValues { $0.map(\.revision).max() }
                if history.isEmpty {
                    Text(JarvisSettingsLocalization.string(.profileHistoryEmpty, language: language))
                        .font(JarvisFont.font(size: 13))
                        .foregroundStyle(JarvisTextTone.secondary.style)
                        .jarvisPadding(.large)
                }
                ForEach(Array(history.sorted { $0.changedAt > $1.changedAt }.enumerated()), id: \.element.id) { index, entry in
                    let isCurrent = newest[entry.field] == entry.revision
                    let name = entry.field == "soul" ? "Soul" : "About me"
                    JarvisSettingsRow(
                        title: "\(name), revision \(entry.revision)",
                        note: String(entry.content.prefix(90)), showsDivider: index > 0
                    ) {
                        if isCurrent {
                            Text(JarvisSettingsLocalization.string(.currentProfileRevision, language: language))
                                .font(JarvisFont.font(size: 12))
                                .foregroundStyle(JarvisTextTone.secondary.style)
                        } else {
                            Button(JarvisSettingsLocalization.string(.restore, language: language)) { restore(entry) }
                                .buttonStyle(JarvisDesignButtonStyle(.ghost, isSmall: true))
                                .disabled(!model.canEdit)
                        }
                    }
                }
            }
        }
    }

    private func loadHistory() async {
        guard let client = model.client else {
            historyState = .failed
            return
        }
        historyState = .loading
        do {
            history = try await client.loadProfileHistory()
            historyState = .loaded
        } catch {
            historyState = .failed
        }
    }

    private func restore(_ entry: JarvisProfileHistoryEntry) {
        let path = entry.field == "soul" ? "identity.description" : "aboutMe.text"
        model.set(path, .string(entry.content))
    }
}

/// The shared camera and screen instruction in the ordinary settings tree, not the per-device voice settings. Only
/// Live reads it. Instructions shows it, and so does the page the Voice panel opens, through this one editor.
struct JarvisSettingsSharedViewPanel: View {
    static let path = "voice.sharedViewInstruction"

    let model: JarvisSettingsSaveModel
    let language: JarvisAppLanguage

    /// Only the server's own reading offers the editor: an older server that does not return the text has no setting.
    static func isOffered(by model: JarvisSettingsSaveModel) -> Bool {
        model.stored(path)?.stringValue != nil
    }

    var body: some View {
        if Self.isOffered(by: model) {
            JarvisSettingsGroupPanel(title: "Live camera and screen", note: "Applies from the next Live call. Leave it blank to remove it.") {
                JarvisSettingsFields(model: model, language: language)
                    .text("Instruction", path: Self.path, limit: 2000, multiline: true, divider: false)
            }
        }
    }
}

// MARK: - Models

struct JarvisSettingsModelsPage: View {
    enum Section: String, CaseIterable, Hashable {
        case models
        case roleModels
        case deployments

        var title: String {
            switch self {
            case .models: JarvisSettingsCopy.modelsTabModels
            case .roleModels: JarvisSettingsCopy.modelsTabRoles
            case .deployments: JarvisSettingsCopy.modelsTabDeployments
            }
        }
    }

    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisOwnerControls) private var owner

    let model: JarvisSettingsSaveModel
    let language: JarvisAppLanguage
    var startsDetailedRequest = false
    var client: JarvisSettingsClient? = nil
    var activityClient: JarvisClient? = nil
    var fixtureMode = false
    var onFailure: (Error) -> Void = { _ in }
    var onRefreshSettings: () async -> Void = {}
    var onEnsureSettingsFresh: () async -> Void = {}
    let onOpen: (JarvisSettingsPageID) -> Void

    @State private var section: Section
    @State private var deploymentsController = JarvisDeploymentsController()
    @State private var piModel: JarvisPiSettingsModel
    @State private var showLegacyChat = false
    @State private var piBackgroundModel: JarvisPiSettingsModel
    @State private var activityOpen = false
    @State private var activityModel: JarvisChatModel?

    init(
        model: JarvisSettingsSaveModel,
        language: JarvisAppLanguage,
        initialSection: Section = .models,
        startsDetailedRequest: Bool = false,
        client: JarvisSettingsClient? = nil,
        activityClient: JarvisClient? = nil,
        fixtureMode: Bool = false,
        onFailure: @escaping (Error) -> Void = { _ in },
        onRefreshSettings: @escaping () async -> Void = {},
        onEnsureSettingsFresh: @escaping () async -> Void = {},
        onOpen: @escaping (JarvisSettingsPageID) -> Void
    ) {
        self.model = model
        self.language = language
        self.startsDetailedRequest = startsDetailedRequest
        self.client = client
        self.activityClient = activityClient
        self.fixtureMode = fixtureMode
        self.onFailure = onFailure
        self.onRefreshSettings = onRefreshSettings
        self.onEnsureSettingsFresh = onEnsureSettingsFresh
        self.onOpen = onOpen
        _section = State(initialValue: initialSection)
        _piModel = State(initialValue: JarvisPiSettingsModel(
            client: client ?? model.client,
            onFailure: { error in onFailure(error) }
        ))
        _piBackgroundModel = State(initialValue: JarvisPiSettingsModel.background(
            client: client ?? model.client,
            onFailure: { error in onFailure(error) }
        ))
    }

    /// Hidden while the server has no PI model of its own; an unreadable one is only worth saying beside Chat's.
    private var showsPiBackground: Bool {
        if piBackgroundModel.saved != nil || piBackgroundModel.droppedStagedChange { return true }
        guard piModel.saved != nil else { return false }
        return switch piBackgroundModel.loadState {
        case .failed, .denied: true
        case .unsupported: !piBackgroundModel.sharesChatAssignment
        default: false
        }
    }

    private var fields: JarvisSettingsFields { JarvisSettingsFields(model: model, language: language) }
    private var resolvedClient: JarvisSettingsClient? { client ?? model.client }

    private var chatReasoning: [String] {
        model.reasoningOptions(role: "chat", model: model.string("jarvis.model") ?? "")
    }

    private var chatModels: [String] {
        JarvisDeploymentOptionsLogic.selectableCompatibleNames(
            forRole: "chat",
            roleOptions: model.options("jarvisModels"),
            deployments: deploymentsController.managedDeployments,
            usableCatalogue: deploymentsController.catalogue
        )
    }

    private var roles: [String] {
        model.visibleRoleNames.filter { $0 != "chat" }
    }

    private func roleTitle(_ role: String) -> String {
        let key: JarvisSettingsLocalizationKey? = switch role {
        case "chat": .roleChat
        case "vision": .roleVision
        case "image": .roleImage
        case "voice": .roleVoice
        case "transcription": .roleTranscription
        case "embedding": .roleEmbedding
        case "codex": .roleCodex
        case "copilot": .roleCopilot
        default: nil
        }
        return key.map { JarvisSettingsLocalization.string($0, language: language) } ?? role.capitalized
    }

    private func selectableModels(for role: String) -> [String] {
        let configured = model.response?.options["roles"]?[role]?["models"]?.arrayValues ?? []
        return JarvisDeploymentOptionsLogic.selectableCompatibleNames(
            forRole: role,
            roleOptions: configured,
            deployments: deploymentsController.managedDeployments,
            usableCatalogue: deploymentsController.catalogue
        )
    }

    var body: some View {
        ScrollView {
            JarvisThemeVStack(alignment: .leading, spacing: .medium) {
                JarvisSettingsStatusLine(model: model)
                sectionBody.jarvisTypeBoundary()
            }
            .jarvisPadding(.horizontal, .large)
            .jarvisPadding(.bottom, .large)
        }
        .scrollDismissesKeyboard(.interactively)
        .refreshable { await refreshAll(bypassCaches: true) }
        // The tab bar is this page's own panel, so the area sits inside it.
        .jarvisDockArea()
        .safeAreaInset(edge: .bottom, spacing: 0) {
            VStack(spacing: theme.spacing.small) {
                if model.undoSteps != nil {
                    JarvisToast(text: "Saved.", systemImage: "checkmark", actionTitle: JarvisSettingsCopy.undo) {
                        model.undoLast()
                    }
                    .transition(.opacity)
                }
                JarvisSegmentedBar(
                    title: JarvisSettingsCopy.groupModels,
                    identifierPrefix: "settings.models.tab",
                    items: Section.allCases.map {
                        JarvisTabItem(tag: $0, title: $0.title, identifier: "settings.models.tab.\($0.rawValue)")
                    },
                    selection: $section
                )
                .environment(\.jarvisSegmentsFloat, true)
            }
            .jarvisPadding(.horizontal, .large)
            .jarvisPadding(.bottom, .xSmall)
        }
        .jarvisPushedPage(title: JarvisSettingsCopy.groupModels, backTitle: JarvisSettingsCopy.back) {
            JarvisThemeHStack(spacing: .small) {
                JarvisIconButton(
                    title: JarvisSettingsCopy.refresh,
                    systemImage: "arrow.clockwise",
                    identifier: "settings.models.refresh",
                    isBusy: deploymentsController.isLoading || piModel.isLoading || piBackgroundModel.isLoading,
                    isDisabled: resolvedClient == nil
                ) { Task { await refreshAll(bypassCaches: true) } }
                if model.undoSteps != nil {
                    JarvisIconButton(
                        title: JarvisSettingsCopy.undo,
                        systemImage: "arrow.uturn.backward",
                        identifier: "settings.undo"
                    ) { model.undoLast() }
                }
            }
        }
        .jarvisOwnsDockArea()
        .jarvisPageBackground()
        .onAppear {
            deploymentsController.setSceneActive(scenePhase == .active)
            deploymentsController.setVisible(true)
            Task { await refreshDeferredIfNeeded() }
        }
        .task {
            deploymentsController.setSceneActive(scenePhase == .active)
            deploymentsController.setVisible(true)
            if startsDetailedRequest { deploymentsController.showDetailedOptions = true }
            async let piLoad: Void = piModel.load(force: false)
            async let piBackgroundLoad: Void = piBackgroundModel.load(force: false)
            async let deploymentsLoad: Void = deploymentsController.loadInitialIfNeeded(
                client: resolvedClient,
                onFailure: onFailure,
                onRefreshSettings: onRefreshSettings,
                onEnsureSettingsFresh: onEnsureSettingsFresh
            )
            _ = await (piLoad, piBackgroundLoad, deploymentsLoad)
        }
        .onDisappear {
            model.flush()
            deploymentsController.setVisible(false)
        }
        .onChange(of: scenePhase) { _, phase in
            deploymentsController.setSceneActive(phase == .active)
            if phase == .background {
                model.flush()
            } else if phase == .active {
                if deploymentsController.hasDeferredVerifiedRefresh {
                    Task { await refreshDeferredIfNeeded() }
                    Task { await reloadPiSelections() }
                } else if deploymentsController.hasPendingApproval {
                    Task { await refreshAll(bypassCaches: true, requireVisible: true) }
                } else {
                    Task { await reloadPiSelections() }
                }
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: .jarvisSettingsChanged)) { _ in
            Task { await reloadPiSelections() }
            Task {
                await deploymentsController.handleSettingsChanged(
                    client: resolvedClient,
                    onFailure: onFailure,
                    onRefreshSettings: onRefreshSettings,
                    onEnsureSettingsFresh: onEnsureSettingsFresh
                )
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: .jarvisApprovalActionCompleted)) { _ in
            Task { await refreshAll(bypassCaches: true, requireVisible: true) }
        }
        .sheet(isPresented: $activityOpen, onDismiss: {
            Task { await refreshAll(bypassCaches: true, requireVisible: true) }
        }) {
            if let activityModel {
                JarvisActivitySheet(model: activityModel, kind: .activity) { _ in
                    activityOpen = false
                }
            }
        }
        .jarvisMotion(.base, value: model.undoSteps != nil)
        .jarvisMotion(.fast, value: section)
    }

    @ViewBuilder private var sectionBody: some View {
        switch section {
        case .models:
            modelsSection
        case .roleModels:
            roleModelsSection
        case .deployments:
            JarvisSettingsDeploymentsSection(
                controller: deploymentsController,
                client: resolvedClient,
                language: language,
                readOnly: model.readOnly,
                canOpenActivity: activityClient != nil,
                onOpenActivity: openActivity,
                onFailure: onFailure,
                onRefreshSettings: onRefreshSettings
            )
        }
    }

    @ViewBuilder private var modelsSection: some View {
        JarvisSettingsPiPanel(
            model: piModel,
            language: language,
            readOnlyOverride: model.readOnly,
            role: .agent(shared: piBackgroundModel.sharesChatAssignment)
        )
        .jarvisTypeBoundary()
        if showsPiBackground {
            JarvisSettingsPiPanel(
                model: piBackgroundModel,
                language: language,
                readOnlyOverride: model.readOnly,
                role: .background
            )
            .jarvisTypeBoundary()
        }
        JarvisOwnerPiBudgetPanel(language: language, readOnly: model.readOnly)
            .jarvisTypeBoundary()
        if model.response == nil {
            JarvisLoadingView(title: JarvisSettingsCopy.loading, size: .inline)
        } else {
            JarvisSettingsGroupPanel(title: "Jarvis") {
                fields.choice(JarvisSettingsCopy.decisionProvider, path: "decisions.provider",
                              options: model.options("decisionProviders"), divider: false)
            }
            JarvisSettingsGroupPanel(title: JarvisSettingsCopy.codingAgents) {
                fields.dropdown(JarvisSettingsCopy.codexModel, path: "codex.model", options: model.options("codexModels"),
                                divider: false)
                fields.choice(JarvisSettingsCopy.codexEffort, path: "codex.reasoning",
                              options: model.options("codexReasoningEfforts"))
                fields.dropdown(JarvisSettingsCopy.copilotModel, path: "copilot.model", options: model.options("copilotModels"))
            }
            JarvisSettingsGroupPanel(title: "Advanced") {
                DisclosureGroup("Legacy Chat", isExpanded: $showLegacyChat) {
                    Text("Only the legacy runtime uses these settings. Ordinary Chat, Voice handoffs and proactive checks are unchanged.")
                        .font(JarvisFont.font(size: 12))
                        .foregroundStyle(design.palette.inkMuted)
                    fields.dropdown(JarvisSettingsCopy.chatModel, path: "jarvis.model", options: chatModels,
                                    divider: false)
                    fields.choice(JarvisSettingsCopy.reasoning, note: JarvisSettingsCopy.reasoningNote,
                                  path: "jarvis.reasoning", options: chatReasoning)
                }
                .accessibilityIdentifier("settings.legacyChat")
            }
            JarvisSettingsGroupPanel(title: JarvisSettingsCopy.alsoInModels) {
                JarvisSettingsNavRow(title: JarvisSettingsCopy.limits, showsDivider: false,
                                     identifier: "settings.open.limits") { onOpen(.limits) }
            }
        }
    }

    @ViewBuilder private var roleModelsSection: some View {
        if model.response == nil {
            JarvisLoadingView(title: JarvisSettingsCopy.loading, size: .inline)
        } else {
            if deploymentsController.hasNonSucceededDeployment || deploymentsController.hasPendingApproval {
                Text(JarvisSettingsCopy.provisioningNotSelectableNote)
                    .font(JarvisFont.font(size: 12))
                    .foregroundStyle(design.palette.inkMuted)
                    .jarvisPadding(.horizontal, .xSmall)
            }
            ForEach(roles, id: \.self) { role in
                JarvisSettingsGroupPanel(title: roleTitle(role)) {
                    if role == "voice" {
                        // Calls use the Voice model chosen here, not the role's model or its reasoning.
                        JarvisOwnerVoiceRows(
                            language: language, readOnly: model.readOnly,
                            openLiveInstruction: JarvisSettingsSharedViewPanel.isOffered(by: model)
                                ? { onOpen(.liveInstruction) } : nil
                        )
                        .jarvisTypeBoundary()
                    } else if model.isRoleReadOnly(role) {
                        JarvisReadOnlyRoleModelRow(model: model, role: role, language: language)
                    } else {
                        fields.dropdown(
                            JarvisSettingsLocalization.string(.model, language: language),
                            path: "roles.\(role).model",
                            options: selectableModels(for: role),
                            divider: false
                        )
                        fields.choice(
                            JarvisSettingsCopy.reasoning,
                            path: "roles.\(role).reasoningEffort",
                            options: model.reasoningOptions(role: role, model: model.string("roles.\(role).model") ?? "")
                        )
                        if let runtime = model.runtimeRole(role) {
                            JarvisRuntimeRoleStatusRow(role: role, runtime: runtime)
                        }
                    }
                }
            }
        }
    }

    private func openActivity() {
        guard let activityClient else { return }
        if activityModel == nil {
            activityModel = JarvisChatModel(client: activityClient, fixtureMode: fixtureMode)
        }
        activityOpen = true
    }

    private func refreshAll(bypassCaches: Bool, requireVisible: Bool = false) async {
        async let piRefresh: Void = piModel.load(force: bypassCaches)
        async let piBackgroundRefresh: Void = piBackgroundModel.load(force: bypassCaches)
        async let deploymentsRefresh: Void = deploymentsController.refreshAll(
            client: resolvedClient,
            bypassCaches: bypassCaches,
            requireVisible: requireVisible,
            onFailure: onFailure,
            onRefreshSettings: onRefreshSettings,
            onEnsureSettingsFresh: onEnsureSettingsFresh
        )
        async let budget: Void? = owner?.loadPiBudget()
        async let voice: Void? = owner?.loadVoice()
        _ = await (piRefresh, piBackgroundRefresh, deploymentsRefresh, budget, voice)
    }

    /// Reads both PI selections again after a change elsewhere, leaving an unsaved choice alone.
    private func reloadPiSelections() async {
        async let agent: Void = reloadIfUntouched(piModel)
        async let background: Void = reloadIfUntouched(piBackgroundModel)
        _ = await (agent, background)
    }

    private func reloadIfUntouched(_ selection: JarvisPiSettingsModel) async {
        guard !selection.hasStagedChanges, !selection.isSaving else { return }
        await selection.load(force: true)
    }

    private func refreshDeferredIfNeeded() async {
        await deploymentsController.refreshDeferredIfNeeded(
            client: resolvedClient,
            onFailure: onFailure,
            onRefreshSettings: onRefreshSettings,
            onEnsureSettingsFresh: onEnsureSettingsFresh
        )
    }
}

/// One model and reasoning pair per role. The research role is not shown: research is being retired.
struct JarvisSettingsRoleModelsPage: View {
    let model: JarvisSettingsSaveModel
    let language: JarvisAppLanguage

    private var fields: JarvisSettingsFields { JarvisSettingsFields(model: model, language: language) }

    private var roles: [String] {
        model.visibleRoleNames.filter { $0 != "chat" }
    }

    private func title(_ role: String) -> String {
        let key: JarvisSettingsLocalizationKey? = switch role {
        case "chat": .roleChat
        case "vision": .roleVision
        case "image": .roleImage
        case "voice": .roleVoice
        case "transcription": .roleTranscription
        case "embedding": .roleEmbedding
        case "codex": .roleCodex
        case "copilot": .roleCopilot
        default: nil
        }
        return key.map { JarvisSettingsLocalization.string($0, language: language) } ?? role.capitalized
    }

    private func roleOptions(for role: String) -> [String] {
        model.response?.options["roles"]?[role]?["models"]?.arrayValues ?? []
    }

    var body: some View {
        JarvisSettingsPage(title: JarvisSettingsCopy.roleModels, model: model) {
            ForEach(roles, id: \.self) { role in
                JarvisSettingsGroupPanel(title: title(role)) {
                    if model.isRoleReadOnly(role) {
                        JarvisReadOnlyRoleModelRow(model: model, role: role, language: language)
                    } else {
                        fields.dropdown(
                            JarvisSettingsLocalization.string(.model, language: language),
                            path: "roles.\(role).model",
                            options: roleOptions(for: role),
                            divider: false
                        )
                        fields.choice(
                            JarvisSettingsCopy.reasoning,
                            path: "roles.\(role).reasoningEffort",
                            options: model.reasoningOptions(role: role, model: model.string("roles.\(role).model") ?? "")
                        )
                        if let runtime = model.runtimeRole(role) {
                            JarvisRuntimeRoleStatusRow(role: role, runtime: runtime)
                        }
                    }
                }
            }
        }
    }
}

private struct JarvisReadOnlyRoleModelRow: View {
    @Environment(\.jarvisDesign) private var design
    let model: JarvisSettingsSaveModel
    let role: String
    let language: JarvisAppLanguage

    private var runtime: JarvisRuntimeRoleAssignment? {
        model.runtimeRole(role)
    }

    private var confirmedDeployment: String? {
        if let runtime {
            guard runtime.deployed, let active = runtime.activeDeployment, !active.isEmpty else { return nil }
            return active
        }
        if let saved = model.string("roles.\(role).model"), !saved.isEmpty {
            return saved
        }
        return nil
    }

    private var statusNote: String {
        if confirmedDeployment != nil {
            return "Read-only · confirmed deployment"
        }
        if let configured = runtime?.configuredDeployment, !configured.isEmpty {
            return "Read-only · configured \(configured) is not confirmed in deployed models"
        }
        if let compatible = runtime?.compatibleDeployments, !compatible.isEmpty {
            return "Read-only · compatible deployments: \(compatible.joined(separator: ", "))"
        }
        return "Read-only · no confirmed deployment"
    }

    var body: some View {
        JarvisSettingsRow(
            title: JarvisSettingsLocalization.string(.model, language: language),
            note: statusNote,
            showsDivider: false
        ) {
            if let confirmedDeployment {
                Text(confirmedDeployment)
                    .font(JarvisFont.font(size: 13, weight: .medium, mono: true))
                    .foregroundStyle(design.palette.ink)
                    .multilineTextAlignment(.trailing)
                    .accessibilityIdentifier("settings.role.\(role).readonly")
            } else {
                Text("Not confirmed")
                    .font(JarvisFont.font(size: 13, weight: .medium))
                    .foregroundStyle(design.palette.inkMuted)
                    .accessibilityIdentifier("settings.role.\(role).unconfirmed")
            }
        }
    }
}

/// Read-only runtime status paired under an editable role preference (e.g. voice), distinguishing live runtime from
/// the saved preference above.
private struct JarvisRuntimeRoleStatusRow: View {
    @Environment(\.jarvisDesign) private var design
    let role: String
    let runtime: JarvisRuntimeRoleAssignment

    private var confirmedDeployment: String? {
        guard runtime.deployed, let active = runtime.activeDeployment, !active.isEmpty else { return nil }
        return active
    }

    private var statusNote: String {
        if confirmedDeployment != nil {
            return "Read-only · live deployment in use"
        }
        if let configured = runtime.configuredDeployment, !configured.isEmpty {
            return "Read-only · configured \(configured) is not confirmed in deployed models"
        }
        return "Read-only · live deployment not confirmed"
    }

    var body: some View {
        JarvisSettingsRow(
            title: "Active runtime",
            note: statusNote,
            showsDivider: true
        ) {
            if let confirmedDeployment {
                Text(confirmedDeployment)
                    .font(JarvisFont.font(size: 13, weight: .medium, mono: true))
                    .foregroundStyle(design.palette.ink)
                    .multilineTextAlignment(.trailing)
                    .accessibilityIdentifier("settings.role.\(role).runtime")
            } else {
                Text("Not confirmed")
                    .font(JarvisFont.font(size: 13, weight: .medium))
                    .foregroundStyle(design.palette.inkMuted)
                    .accessibilityIdentifier("settings.role.\(role).runtime.unconfirmed")
            }
        }
    }
}

struct JarvisSettingsLimitsPage: View {
    let model: JarvisSettingsSaveModel
    let language: JarvisAppLanguage

    private var fields: JarvisSettingsFields { JarvisSettingsFields(model: model, language: language) }

    var body: some View {
        JarvisSettingsPage(title: JarvisSettingsCopy.limits, model: model) {
            JarvisSettingsGroupPanel(title: "") {
                fields.number("Parallel tasks", path: "global.maxParallelTasks", range: 1...100, divider: false)
                fields.number("Check attempts", path: "global.maxCheckAttempts", range: 0...10)
                fields.number("Screen share frames a day", path: "global.screenShareDailyFrameCap", range: 1...300)
                fields.number("Vision budget a day (USD)", path: "global.visionDailyBudgetUsd", range: 0...100, integer: false)
                fields.number("Conversation summaries a day", path: "global.conversationSummaryDailyLimit", range: 0...48)
            }
        }
    }
}

// MARK: - Factory

struct JarvisSettingsFactoryPage: View {
    let model: JarvisSettingsSaveModel
    let language: JarvisAppLanguage
    var factoryClient: JarvisFactoryClient?
    let onOpen: (JarvisSettingsPageID) -> Void

    private var fields: JarvisSettingsFields { JarvisSettingsFields(model: model, language: language) }

    var body: some View {
        JarvisSettingsPage(title: JarvisSettingsCopy.groupFactory, model: model) {
            JarvisSettingsGroupPanel(title: JarvisSettingsCopy.projectDefaults) {
                fields.text("Owner", path: "newProjects.owner", limit: 39, divider: false)
                fields.choice("Visibility", path: "newProjects.visibility", options: model.options("projectVisibilities"))
                fields.text("Templates repository", path: "newProjects.templatesRepository", limit: 140)
                fields.choice("Default agent", path: "newProjects.defaultAgent", options: model.options("projectAgents"))
                fields.dropdown("Policy", path: "newProjects.policy", options: model.options("projectPolicies"))
                fields.stepper("Parallel tasks", path: "newProjects.maxParallelTasks", range: 1...100)
                fields.text("Default branch", path: "newProjects.defaultBranch", limit: 255)
            }
            JarvisFactoryProjectDefaultsPanel(client: factoryClient, language: language, readOnly: model.readOnly)
                .jarvisTypeBoundary()
            JarvisSettingsGroupPanel(title: "Deployments") {
                JarvisSettingsNavRow(title: JarvisSettingsCopy.modelDeployments, showsDivider: false,
                                     identifier: "settings.open.deployments") { onOpen(.deployments) }
            }
        }
    }
}

// MARK: - Memory (opens in place in the Jarvis group)

struct JarvisSettingsMemoryRows: View {
    let model: JarvisSettingsSaveModel
    let language: JarvisAppLanguage

    private var fields: JarvisSettingsFields { JarvisSettingsFields(model: model, language: language) }

    var body: some View {
        if model.value("memory.automaticCapture") == nil {
            Text(JarvisSettingsCopy.memoryUnavailable)
                .font(JarvisFont.font(size: 13))
                .foregroundStyle(JarvisTextTone.secondary.style)
                .jarvisPadding(.large)
        } else {
            fields.toggle(JarvisSettingsCopy.captureAutomatically, path: "memory.automaticCapture", divider: false)
            fields.toggle(JarvisSettingsCopy.captureHealthFinance, path: "memory.captureHealthAndFinance")
            fields.stepper(JarvisSettingsCopy.searchResults, note: JarvisSettingsCopy.searchResultsNote,
                           path: "memory.searchTopK", range: 1...8)
            fields.slider(JarvisSettingsCopy.similarity, path: "memory.similarityThreshold", range: 0...1, step: 0.01, digits: 2)
            fields.slider(JarvisSettingsCopy.graphSimilarity, path: "memory.graphTextSimilarityThreshold", range: 0...1,
                          step: 0.01, digits: 2)
        }
        JarvisOwnerMemoryStatusRows(language: language)
            .jarvisTypeBoundary()
    }
}
