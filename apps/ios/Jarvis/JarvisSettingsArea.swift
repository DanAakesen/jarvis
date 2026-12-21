import JarvisCore
import SwiftUI
import WidgetKit

extension JarvisSettingsResponse {
    var materialSettings: JarvisMaterialSettings {
        var values: [String: Int] = [:]
        for control in JarvisMaterialControl.allCases {
            values[control.rawValue] = (value(area: "appearance", key: control.rawValue)
                ?? options["appearanceDefaults"]?[control.rawValue])?.integerValue
        }
        func stored(_ key: String) -> JarvisSettingsValue? {
            let raw = self.value(area: "appearance", key: key)
            return raw == nil || raw == .null ? options["appearanceDefaults"]?[key] : raw
        }
        return JarvisMaterialSettings(values,
            glow: stored("card-glow")?.stringValue.flatMap(JarvisCardGlow.init(rawValue:)) ?? .primary,
            customHex: stored("card-glow-color")?.stringValue ?? JarvisPalette.defaultPrimaryHex,
            glowStrength: stored("glow")?.numberValue ?? 1,
            background: stored("background")?.stringValue.flatMap(JarvisBackgroundStyle.init(rawValue:)) ?? .livingAurora)
    }

    @MainActor
    func applyNativePalette(profileChanged: Bool) {
        guard case .object? = settings["appearance"] else { return }
        // The theme is applied by `theme-id`: a built-in id with its own pair uses the design's table, any other
        // selected theme is drawn from the stored colours. Without a `theme-id` (older data) the colours decide.
        let theme = JarvisThemeLibrary.selection(themeID: string(area: "appearance", key: "theme-id"),
                                                 primary: string(area: "appearance", key: "accent"),
                                                 secondary: string(area: "appearance", key: "accent-secondary"))
        let material = JarvisMaterialPreferences.shared
        let previousMaterial = material.current
        material.apply(materialSettings)
        let palette = JarvisPalette.shared
        let previous = palette.designSelection
        palette.set(primaryHex: theme.primaryHex, secondaryHex: theme.secondaryHex, theme: theme.id)
        guard profileChanged || previous != palette.designSelection || previousMaterial != material.current else { return }
        WidgetCenter.shared.reloadAllTimelines()
        JarvisWatchBridge.shared.syncPalette()
    }
}

/// The six groups of the Settings list.
private enum JarvisSettingsGroupID: String, CaseIterable, Identifiable {
    case jarvis, models, factory, health, phone, account

    var id: String { rawValue }

    var title: String {
        switch self {
        case .jarvis: JarvisSettingsCopy.groupJarvis
        case .models: JarvisSettingsCopy.groupModels
        case .factory: JarvisSettingsCopy.groupFactory
        case .health: JarvisSettingsCopy.groupHealth
        case .phone: JarvisSettingsCopy.groupPhone
        case .account: JarvisSettingsCopy.groupAccount
        }
    }

    var note: String {
        switch self {
        case .jarvis: JarvisSettingsCopy.groupJarvisNote
        case .models: JarvisSettingsCopy.groupModelsNote
        case .factory: JarvisSettingsCopy.groupFactoryNote
        case .health: JarvisSettingsCopy.groupHealthNote
        case .phone: JarvisSettingsCopy.groupPhoneNote
        case .account: ""
        }
    }

    var icon: String {
        switch self {
        case .jarvis: "sparkles"
        case .models: "bolt"
        case .factory: "arrow.triangle.branch"
        case .health: "heart"
        case .phone: "iphone"
        case .account: "person.crop.circle"
        }
    }
}

/// One row inside an open group.
private struct JarvisSettingsEntry: Identifiable {
    enum Action {
        case page(JarvisSettingsPageID)
        case openProactiveSettings
        case memory
        case calendar
        case minimiseWindows
        case voiceModel
        case unavailable
    }

    let id: String
    let title: String
    var note: String?
    var value: String?
    let action: Action
    var needsSettings = false
}

struct JarvisSettingsArea: View {
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.jarvisDesign) private var design

    let client: JarvisSettingsClient?
    var activityClient: JarvisClient? = nil
    var fixtureMode = false
    @Binding var initialPage: JarvisSettingsPageID?
    var onOpenProactiveSettings: () -> Void = {}
    let onSignedOut: () -> Void

    @State private var model: JarvisSettingsSaveModel
    @State private var search = ""
    @State private var openGroup: JarvisSettingsGroupID?
    @State private var memoryOpen = false
    @State private var calendarOpen = false
    @State private var path: [JarvisSettingsPageID] = []
    @State private var loading = true
    @State private var loadError: JarvisSettingsClientError?
    @State private var syncedAt: Date?
    @State private var signOutError: String?
    @State private var signingOut = false
    @State private var loadGeneration = 0
    @State private var debugState: String?
    // This device's Voice model. It is read from the device, so it shows offline and after a relaunch.
    @State private var voiceChoice = VoiceModelPreference.load()

    init(
        client: JarvisSettingsClient?,
        activityClient: JarvisClient? = nil,
        fixtureMode: Bool = false,
        initialPage: Binding<JarvisSettingsPageID?> = .constant(nil),
        onOpenProactiveSettings: @escaping () -> Void = {},
        onSignedOut: @escaping () -> Void
    ) {
        self.client = client
        self.activityClient = activityClient
        self.fixtureMode = fixtureMode
        self._initialPage = initialPage
        self.onOpenProactiveSettings = onOpenProactiveSettings
        self.onSignedOut = onSignedOut
        _model = State(initialValue: JarvisSettingsSaveModel(client: client, didSave: { await JarvisAppCache.invalidate(.settings) }))
    }

    private var language: JarvisAppLanguage {
        .default
    }

    private func copy(_ key: JarvisSettingsLocalizationKey) -> String {
        JarvisSettingsLocalization.string(key, language: language)
    }

    private var isSearching: Bool {
        !search.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    var body: some View {
        NavigationStack(path: $path) {
            JarvisPageChromeScaffold(
                hidesNavigationBar: false,
                header: { JarvisPageHeader(title: JarvisSettingsCopy.settings, language: language) },
                content: { settingsList.jarvisSwipeBack() },
                decorate: { page in
                    page.environment(\.locale, language.locale).tint(JarvisPalette.shared.primaryColor)
                },
                footer: { bottomBar }
            )
            .task {
                if let target = initialPage {
                    path = [target]
                    initialPage = nil
                }
                if model.response == nil { await reload() }
                #if DEBUG
                applyDebugState()
                #endif
            }
            .onChange(of: initialPage) { _, target in
                guard let target else { return }
                path = [target]
                initialPage = nil
            }
            .onDisappear {
                model.flush()
                loadGeneration += 1
                loading = false
            }
            .onChange(of: scenePhase) { _, phase in
                if phase == .background { model.flush() }
            }
            .navigationDestination(for: JarvisSettingsPageID.self) { id in
                page(id).jarvisDockClearance()
            }
            .toolbar(.hidden, for: .navigationBar)
        }
        .accessibilityLabel(JarvisSettingsCopy.settings)
    }

    // MARK: List

    private var settingsList: some View {
        ScrollView {
            JarvisThemeVStack(alignment: .leading, spacing: .medium) {
                // Each part is its own type (#2454): as one type the list came close to the size that overflowed the
                // phone's main-thread stack on other pages.
                statusLine.jarvisTypeBoundary()
                saveStatus
                if isSearching {
                    searchResults.jarvisTypeBoundary()
                } else {
                    // The groups are erased once, as a list, never per group: each group keeps its own diffing.
                    ForEach(JarvisSettingsGroupID.allCases) { group in
                        groupPanel(group)
                    }
                    .jarvisTypeBoundary()
                    Text(JarvisSettingsCopy.footnote)
                        .font(JarvisFont.font(size: 12))
                        .foregroundStyle(JarvisTextTone.secondary.style)
                        .jarvisPadding(.horizontal, .xSmall)
                }
            }
            .jarvisPadding(.horizontal, .large)
            .jarvisPadding(.bottom, .large)
            Color.clear.frame(height: theme.size.touchTarget * 2)
        }
        .scrollDismissesKeyboard(.interactively)
        .refreshable { await reload(force: true) }
        .jarvisMotion(.fast, value: openGroup)
        .jarvisMotion(.fast, value: memoryOpen)
        .jarvisMotion(.fast, value: calendarOpen)
    }

    /// A change made in a row on this list that is not saved shows here with Retry, like on the pages.
    @ViewBuilder private var saveStatus: some View {
        switch model.status {
        case .unsaved:
            JarvisSettingsStatusLine(model: model)
        case .failed(let failure) where failure != .readOnly:
            JarvisSettingsStatusLine(model: model)
        default:
            EmptyView()
        }
    }

    @ViewBuilder private var statusLine: some View {
        if loading && model.response == nil {
            JarvisLoadingView(title: JarvisSettingsCopy.loading, size: .inline)
        } else if let loadError {
            HStack(spacing: theme.spacing.small) {
                JarvisStatusMark(kind: loadError == .offline || loadError == .timedOut ? .caution : .critical,
                                 title: message(for: loadError))
                Spacer(minLength: 0)
                if model.response == nil {
                    Button(JarvisSettingsCopy.retry) { Task { await reload(force: true) } }
                        .buttonStyle(JarvisDesignButtonStyle(.ghost, isSmall: true))
                        .disabled(loading)
                }
            }
            .font(JarvisFont.font(size: 12))
            .accessibilityAddTraits(.updatesFrequently)
        } else if model.readOnly {
            JarvisStatusMark(kind: .caution, title: JarvisSettingsCopy.readOnly)
                .font(JarvisFont.font(size: 12))
        } else if let syncedAt {
            JarvisStatusMark(kind: .positive, title: "\(JarvisSettingsCopy.synced) \(syncedAt.formatted(date: .omitted, time: .shortened))")
                .font(JarvisFont.font(size: 12))
                .accessibilityIdentifier("settings.synced")
        }
    }

    private func entries(_ group: JarvisSettingsGroupID) -> [JarvisSettingsEntry] {
        switch group {
        case .jarvis:
            [
                .init(id: "instructions", title: JarvisSettingsCopy.instructions, note: JarvisSettingsCopy.instructionsNote,
                      action: .page(.instructions), needsSettings: true),
                .init(id: "minimise", title: JarvisSettingsCopy.minimiseWindows, note: JarvisSettingsCopy.minimiseWindowsNote,
                      action: .minimiseWindows),
                .init(id: "memory", title: JarvisSettingsCopy.memory, note: JarvisSettingsCopy.memoryNote,
                      action: .memory, needsSettings: true),
                .init(id: "savedMemories", title: JarvisSettingsCopy.savedMemories, note: JarvisSettingsCopy.savedMemoriesNote,
                      action: .page(.savedMemories)),
                .init(id: "calendar", title: "Calendar", note: "Work calendar address, private mirroring and alerts",
                      action: .calendar, needsSettings: true),
            ]
        case .models:
            [
                .init(id: "models", title: JarvisSettingsCopy.groupModels, note: JarvisSettingsCopy.modelsNote,
                      action: .page(.models)),
                .init(id: "limits", title: JarvisSettingsCopy.limits, note: JarvisSettingsCopy.limitsNote,
                      action: .page(.limits), needsSettings: true),
            ]
        case .factory:
            [
                .init(id: "newProjects", title: JarvisSettingsCopy.newProjects, note: JarvisSettingsCopy.factoryNote,
                      action: .page(.factory), needsSettings: true),
            ]
        case .health:
            [
                .init(id: "training", title: JarvisSettingsCopy.trainingTargets, note: JarvisSettingsCopy.trainingTargetsNote,
                      action: .page(.trainingTargets)),
                .init(id: "nutrition", title: JarvisSettingsCopy.nutritionTargets, note: JarvisSettingsCopy.nutritionTargetsNote,
                      action: .page(.nutritionTargets)),
                .init(id: "bodyGoals", title: JarvisSettingsCopy.bodyGoals, note: JarvisSettingsCopy.bodyGoalsNote,
                      value: JarvisSettingsCopy.unavailable, action: .unavailable),
                .init(id: "chartGoals", title: JarvisSettingsCopy.chartGoals, note: JarvisSettingsCopy.chartGoalsNote,
                      value: JarvisSettingsCopy.thisIPhone, action: .page(.healthGoals)),
            ]
        case .phone:
            [
                .init(id: "appearance", title: JarvisSettingsCopy.appearance, note: JarvisSettingsCopy.appearanceNote,
                      action: .page(.appearance), needsSettings: true),
                .init(id: "notifications", title: JarvisSettingsCopy.notifications, note: JarvisSettingsCopy.notificationsNote,
                      action: .page(.notifications)),
                .init(id: "appleHealth", title: JarvisSettingsCopy.appleHealth, note: JarvisSettingsCopy.appleHealthNote,
                      action: .page(.healthCredential)),
                .init(id: "voiceModel", title: JarvisSettingsCopy.voiceModel, note: JarvisSettingsCopy.voiceModelNote,
                      action: .voiceModel),
            ]
        case .account:
            []
        }
    }

    private var credentials: [JarvisCredential] { model.response?.credentials ?? [] }
    private var toRenewCount: Int { credentials.filter { $0.status != "ok" }.count }

    private var accountNote: String {
        let count = credentials.count
        guard model.response != nil else { return JarvisSettingsCopy.signedIn }
        return "\(JarvisSettingsCopy.signedIn), \(count) \(count == 1 ? JarvisSettingsCopy.connectionOne : JarvisSettingsCopy.connectionsCount)"
    }

    private func groupPanel(_ group: JarvisSettingsGroupID) -> some View {
        let items = entries(group)
        let isOpen = openGroup == group
        return JarvisPanel(isFlush: true) {
            VStack(alignment: .leading, spacing: 0) {
                if group == .account {
                    groupHeader(group, note: accountNote, count: nil, isOpen: false,
                                value: toRenewCount > 0 ? "\(toRenewCount) \(JarvisSettingsCopy.toRenew)" : nil,
                                showsWarning: toRenewCount > 0) { path.append(.account) }
                } else {
                    groupHeader(group, note: group.note, count: items.count, isOpen: isOpen, value: nil, showsWarning: false) {
                        openGroup = isOpen ? nil : group
                        if isOpen { memoryOpen = false; calendarOpen = false }
                    }
                    if isOpen {
                        ForEach(Array(items.enumerated()), id: \.element.id) { index, entry in
                            entryRow(entry, showsDivider: true, isFirst: index == 0)
                        }
                    }
                }
            }
        }
    }

    private func groupHeader(
        _ group: JarvisSettingsGroupID, note: String, count: Int?, isOpen: Bool, value: String?, showsWarning: Bool,
        action: @escaping () -> Void
    ) -> some View {
        let palette = design.palette
        return Button(action: action) {
            HStack(spacing: theme.spacing.medium) {
                JarvisIcon(systemName: group.icon)
                    .font(JarvisFont.font(size: 16, weight: .medium))
                    .foregroundStyle(palette.accent)
                    .frame(width: theme.size.icon)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: theme.spacing.xxSmall) {
                    Text(group.title)
                        .font(JarvisFont.font(size: 15, weight: .semibold))
                        .foregroundStyle(palette.ink)
                    if !note.isEmpty {
                        Text(note)
                            .font(JarvisFont.font(size: 12))
                            .foregroundStyle(palette.inkMuted)
                    }
                }
                .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: theme.spacing.xSmall)
                if let count {
                    Text("\(count)")
                        .font(JarvisFont.font(size: 12, weight: .semibold, mono: true))
                        .foregroundStyle(palette.inkMuted)
                        .jarvisPadding(.horizontal, .xSmall)
                        .jarvisPadding(.vertical, .xxSmall)
                        .background(palette.fillControl, in: Capsule())
                        .accessibilityHidden(true)
                }
                if let value {
                    HStack(spacing: theme.spacing.xSmall) {
                        if showsWarning {
                            Circle().fill(palette.caution)
                                .frame(width: JarvisSettingsLayout.dot, height: JarvisSettingsLayout.dot)
                        }
                        Text(value).font(JarvisFont.font(size: 12)).foregroundStyle(palette.inkMuted)
                    }
                }
                JarvisIcon(count == nil ? .chevronRight : .chevronDown)
                    .font(JarvisFont.font(size: 12, weight: .medium))
                    .foregroundStyle(palette.inkFaint)
                    .rotationEffect(isOpen ? .degrees(180) : .zero)
                    .accessibilityHidden(true)
            }
            .jarvisPadding(.horizontal, .large)
            .jarvisPadding(.vertical, .small)
            .frame(maxWidth: .infinity, minHeight: theme.size.touchTarget, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(count == nil ? [] : .isHeader)
        .accessibilityValue(count == nil ? (value ?? "") : (isOpen ? "Expanded" : "Collapsed"))
        .accessibilityIdentifier("settings.group.\(group.rawValue)")
    }

    @ViewBuilder private func entryRow(_ entry: JarvisSettingsEntry, showsDivider: Bool, isFirst: Bool) -> some View {
        let blocked = entry.needsSettings && model.response == nil
        switch entry.action {
        case .page(let id):
            JarvisSettingsNavRow(
                title: entry.title, note: entry.note, value: entry.value, isDisabled: blocked, showsDivider: showsDivider,
                identifier: "settings.row.\(entry.id)"
            ) { path.append(id) }
        case .openProactiveSettings:
            JarvisSettingsNavRow(
                title: entry.title, note: entry.note, value: entry.value,
                showsChevron: true, showsDivider: showsDivider,
                identifier: "settings.row.\(entry.id)"
            ) {
                search = ""
                onOpenProactiveSettings()
            }
        case .memory:
            JarvisSettingsNavRow(
                title: entry.title, note: entry.note, isDisabled: blocked, showsChevron: false, showsDivider: showsDivider,
                identifier: "settings.row.memory"
            ) { memoryOpen.toggle() }
            .accessibilityValue(memoryOpen ? "Expanded" : "Collapsed")
            if memoryOpen {
                JarvisSettingsInPlaceBox {
                    JarvisSettingsMemoryRows(model: model, language: language)
                }
                .jarvisPadding(.horizontal, .medium)
                .jarvisPadding(.bottom, .medium)
            }
        case .calendar:
            JarvisSettingsNavRow(
                title: entry.title, note: entry.note, isDisabled: blocked, showsChevron: false, showsDivider: showsDivider,
                identifier: "settings.row.calendar"
            ) { calendarOpen.toggle() }
            .accessibilityValue(calendarOpen ? "Expanded" : "Collapsed")
            if calendarOpen {
                JarvisSettingsInPlaceBox {
                    JarvisSettingsCalendarRows(model: model, language: language)
                }
                .jarvisPadding(.horizontal, .medium)
                .jarvisPadding(.bottom, .medium)
            }
        case .minimiseWindows:
            JarvisSettingsFields(model: model, language: language)
                .toggle(entry.title, note: entry.note, path: "voice.minimizeWindowsOnVoiceStart", divider: showsDivider)
        case .voiceModel:
            voiceModelRow(entry, showsDivider: showsDivider)
        case .unavailable:
            JarvisSettingsNavRow(
                title: entry.title, note: entry.note, value: entry.value, isDisabled: true, showsChevron: false,
                showsDivider: showsDivider, identifier: "settings.row.\(entry.id)"
            ) {}
            .accessibilityHint(JarvisSettingsCopy.unavailable)
        }
    }

    /// The Voice model of this device. Choosing it only saves the choice here: the next Voice call uses it, and nothing
    /// is started, ended or moved by the change.
    private func voiceModelRow(_ entry: JarvisSettingsEntry, showsDivider: Bool) -> some View {
        let offersLive = VoiceModelOptions(options: model.response?.options).offersLive
        return JarvisSettingsChoiceRow(
            title: entry.title,
            note: offersLive ? entry.note : JarvisSettingsCopy.voiceModelLiveNotOffered,
            options: [
                (value: VoiceModelChoice.realtime.rawValue, title: JarvisSettingsCopy.voiceRealtime),
                (value: VoiceModelChoice.live.rawValue, title: JarvisSettingsCopy.voiceLive),
            ],
            selection: voiceChoice.rawValue,
            showsDivider: showsDivider,
            identifier: "settings.voiceModel"
        ) { value in
            guard let choice = VoiceModelChoice(rawValue: value) else { return }
            voiceChoice = choice
            VoiceModelPreference.save(choice)
        }
    }

    @ViewBuilder private var searchResults: some View {
        let all = JarvisSettingsGroupID.allCases.flatMap { entries($0) }
            + [JarvisSettingsEntry(id: "account", title: JarvisSettingsCopy.groupAccount, note: accountNote, action: .page(.account))]
        let ids = JarvisSettingsLogic.filter(
            all.map(\.id),
            labels: Dictionary(uniqueKeysWithValues: all.map { ($0.id, [$0.title, $0.note ?? ""].joined(separator: " ")) }),
            query: search,
            language: language
        )
        let redirect = JarvisSettingsLogic.matchesProactiveRedirect(query: search, language: language)
            ? [JarvisSettingsEntry(
                id: "proactiveRedirect",
                title: JarvisSettingsCopy.proactiveSearchTitle,
                note: JarvisSettingsCopy.proactiveSearchNote,
                action: .openProactiveSettings
            )]
            : []
        let matches = ids.compactMap { id in all.first(where: { $0.id == id }) } + redirect
        if matches.isEmpty {
            Text(JarvisSettingsCopy.noMatch)
                .font(JarvisFont.font(size: 14))
                .foregroundStyle(JarvisTextTone.secondary.style)
                .accessibilityAddTraits(.updatesFrequently)
        } else {
            JarvisPanel(isFlush: true) {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(matches.enumerated()), id: \.element.id) { index, entry in
                        entryRow(entry, showsDivider: index > 0, isFirst: index == 0)
                    }
                }
            }
        }
    }

    private var bottomBar: some View {
        JarvisThemeHStack(spacing: .medium) {
            JarvisSearchField(
                placeholder: JarvisSettingsCopy.findSetting, text: $search,
                identifier: "settings.search", clearTitle: JarvisSettingsCopy.cancel
            )
            JarvisIconButton(
                title: JarvisSettingsCopy.refresh, systemImage: "arrow.clockwise", identifier: "settings.refresh",
                isBusy: loading, isDisabled: client == nil
            ) { Task { await reload(force: true) } }
        }
        .jarvisPadding(.horizontal, .large)
        .jarvisPadding(.vertical, .small)
    }

    // MARK: Pages

    @ViewBuilder private func page(_ id: JarvisSettingsPageID) -> some View {
        switch id {
        case .instructions:
            JarvisSettingsInstructionsPage(model: model, language: language)
        case .models:
            modelsPage(initialSection: .models)
        case .roleModels:
            modelsPage(initialSection: .roleModels)
        case .limits:
            JarvisSettingsLimitsPage(model: model, language: language)
        case .factory:
            JarvisSettingsFactoryPage(
                model: model, language: language,
                factoryClient: activityClient.map { JarvisFactoryClient(client: $0) }
            ) { path.append($0) }
        case .appearance:
            JarvisSettingsAppearancePage(
                model: model, language: language, startsCustom: debugState == "appearance-custom",
                onFailure: noteResourceFailure
            )
        case .account:
            JarvisSettingsAccountPage(
                model: model, language: language, signingOut: signingOut, signOutError: signOutError,
                startsConfirming: debugState == "signout-confirm"
            ) { allDevices in Task { await signOut(allDevices: allDevices) } }
        case .notifications:
            JarvisSettingsNotificationsPage()
        case .savedMemories:
            JarvisMemorySettingsView(client: client, language: language, readOnly: model.readOnly, onFailure: noteResourceFailure)
        case .trainingTargets:
            JarvisTargetsSettingsView(
                client: client, language: language, kind: .training, readOnly: model.readOnly, onFailure: noteResourceFailure
            )
        case .nutritionTargets:
            JarvisTargetsSettingsView(
                client: client, language: language, kind: .nutrition, readOnly: model.readOnly, onFailure: noteResourceFailure
            )
        case .healthGoals:
            JarvisHealthGoalsSettingsView(language: language)
        case .healthCredential:
            JarvisHealthCredentialView(client: client, language: language, onFailure: noteResourceFailure)
        case .deployments:
            modelsPage(initialSection: .deployments)
        case .newDeployment:
            modelsPage(initialSection: .deployments, startsDetailedRequest: true)
        }
    }

    private func modelsPage(
        initialSection: JarvisSettingsModelsPage.Section,
        startsDetailedRequest: Bool = false
    ) -> some View {
        JarvisSettingsModelsPage(
            model: model,
            language: language,
            initialSection: initialSection,
            startsDetailedRequest: startsDetailedRequest,
            client: client,
            activityClient: activityClient,
            fixtureMode: fixtureMode,
            onFailure: noteResourceFailure,
            onRefreshSettings: {
                await JarvisAppCache.invalidate(.settings)
                await reload(force: true)
            },
            onEnsureSettingsFresh: {
                await reload(force: false)
            },
            onOpen: { path.append($0) }
        )
    }

    // MARK: Loading

    /// Reads through the repository: the cached settings show at once, a stale entry refreshes in the background
    /// and a failed refresh keeps what is on screen.
    private func reload(force: Bool = false) async {
        loadGeneration += 1
        let generation = loadGeneration
        guard let client else {
            loadError = .unavailable
            loading = false
            return
        }
        loading = true
        // A read that started before a save finished is thrown away by the model.
        let ticket = model.beginRead()
        let repository: JarvisRepository<JarvisSettingsResponse> = await JarvisAppCache.repository(.settings) {
            try await client.fetchSettings(validator: $0)
        }
        guard !Task.isCancelled, loadGeneration == generation else { return }
        for await update in repository.updates(force: force) {
            guard !Task.isCancelled, loadGeneration == generation else { return }
            switch update {
            case .cached(let fresh, _):
                model.receive(fresh, since: ticket)
                loadError = nil
                model.clearReadOnly()
            case .fresh(let fresh):
                model.receive(fresh, since: ticket)
                loadError = nil
                model.clearReadOnly()
                syncedAt = Date()
            case .refreshing:
                break
            case .failed(let error, _):
                noteFailure(error)
            }
        }
        if loadGeneration == generation { loading = false }
    }

    private func noteFailure(_ error: Error) {
        let mapped = error as? JarvisSettingsClientError ?? .offline
        loadError = mapped
        model.noteDenied(mapped)
    }

    private func noteResourceFailure(_ error: Error) {
        guard let error = error as? JarvisSettingsClientError,
              error == .notOwner || error == .signInRequired || error == .httpStatus(403) else { return }
        noteFailure(error)
    }

    private func signOut(allDevices: Bool) async {
        guard let client else { return }
        signingOut = true
        signOutError = nil
        do {
            if allDevices {
                try await client.signOutAllDevices()
            } else {
                try await client.signOut()
            }
            onSignedOut()
        } catch {
            signOutError = copy(.signOutFailed)
            noteFailure(error)
        }
        signingOut = false
    }

    private func message(for error: JarvisSettingsClientError) -> String {
        let key: JarvisSettingsLocalizationKey = switch error {
        case .notOwner, .signInRequired: .notOwner
        case .unavailable: .unavailable
        case .offline, .timedOut: .offline
        case .httpStatus(403): .forbidden
        default: .loadFailed
        }
        return copy(key)
    }

    #if DEBUG
    /// Screenshot launch arguments (`--screenshot-settings-state=<state>`) open the area in a known state. Debug
    /// builds only; they never write anything.
    private func applyDebugState() {
        let arguments = ProcessInfo.processInfo.arguments
        guard path.isEmpty else { return }
        if arguments.contains("--screenshot-surface-appearance") {
            path = [.appearance]
            return
        }
        let prefix = "--screenshot-settings-state="
        guard let argument = arguments.first(where: { $0.hasPrefix(prefix) }) else { return }
        let state = String(argument.dropFirst(prefix.count))
        debugState = state
        switch state {
        case "list": openGroup = .health
        case "memory":
            openGroup = .jarvis
            memoryOpen = true
        case "calendar":
            openGroup = .jarvis
            calendarOpen = true
        case "proactive", "location": onOpenProactiveSettings()
        case "appearance", "appearance-custom": path = [.appearance]
        case "models": path = [.models]
        case "instructions": path = [.instructions]
        case "account", "signout-confirm": path = [.account]
        default: break
        }
    }
    #endif
}
