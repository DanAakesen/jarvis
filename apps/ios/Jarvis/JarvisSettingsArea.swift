import JarvisCore
import SwiftUI
import WidgetKit

enum JarvisSettingsMetrics {
    static let rowMinimumHeight: CGFloat = 52
    static let iconSize: CGFloat = 18
}

extension JarvisSettingsResponse {
    var materialSettings: JarvisMaterialSettings {
        var values: [String: Int] = [:]
        for control in JarvisMaterialControl.allCases {
            values[control.rawValue] = (value(area: "appearance", key: control.rawValue)
                ?? options["appearanceDefaults"]?[control.rawValue])?.integerValue
        }
        return JarvisMaterialSettings(values,
            glow: string(area: "appearance", key: "card-glow").flatMap(JarvisCardGlow.init(rawValue:)) ?? .primary,
            customHex: string(area: "appearance", key: "card-glow-color") ?? JarvisPalette.defaultPrimaryHex)
    }

    @MainActor
    func applyNativePalette(profileChanged: Bool) {
        guard case .object? = settings["appearance"] else { return }
        // A built-in theme keeps the design's canonical pair (the old cyan second accent is dropped); any other
        // pair is the owner's Custom theme and stays as stored.
        let theme = JarvisThemeSelection(storedPrimary: string(area: "appearance", key: "accent"),
                                         storedSecondary: string(area: "appearance", key: "accent-secondary"))
        let primary = theme.primaryHex
        let secondary = theme.secondaryHex
        JarvisSurfacePalette.shared.apply(self)
        let material = JarvisMaterialPreferences.shared
        let previousMaterial = material.current
        material.apply(materialSettings)
        let palette = JarvisPalette.shared
        let previous = (palette.primaryHex, palette.secondaryHex)
        palette.set(primaryHex: primary, secondaryHex: secondary)
        guard profileChanged || previous != (palette.primaryHex, palette.secondaryHex) || previousMaterial != material.current else { return }
        WidgetCenter.shared.reloadAllTimelines()
        JarvisWatchBridge.shared.syncPalette()
    }
}

private enum JarvisSettingsSection: String, CaseIterable, Identifiable {
    case general
    case models
    case health
    case account

    var id: String { rawValue }

    func title(language: JarvisAppLanguage) -> String {
        let key: JarvisSettingsLocalizationKey = switch self {
        case .general: .general
        case .models: .models
        case .health: .health
        case .account: .account
        }
        return JarvisSettingsLocalization.string(key, language: language)
    }
}

enum JarvisSettingsDetail: String, Hashable {
    case appearance
    case personality
    case identity
    case instructions
    case voice
    case research
    case routines
    case memory
    case jarvisModel
    case decisions
    case roleModels
    case codingAgents
    case limits
    case projectDefaults
    case deployments
    case newDeployment
    case trainingTargets
    case nutritionTargets
    case healthGoals
    case healthCredential
    case owner
    case credentials
}

private struct JarvisSettingsRow: Identifiable {
    let id: String
    let title: JarvisSettingsLocalizationKey
    let detail: JarvisSettingsDetail?
    var value: String? = nil
    var disabledHint: JarvisSettingsLocalizationKey? = nil
}

private struct JarvisSettingsGroup: Identifiable {
    let id: String
    let title: String
    let rowIDs: [String]
}

struct JarvisSettingsArea: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.jarvisTheme) private var theme
    @AppStorage(JarvisOpening.enabledKey) private var openingEnabled = true
    @AppStorage(JarvisNeuralEffects.motionEnabledKey) private var backgroundMotion = true

    let client: JarvisSettingsClient?
    var proactiveClient: JarvisProactiveClient?
    let onSignedOut: () -> Void

    @State private var search = ""
    @State private var selectedSection: JarvisSettingsSection = .general
    @State private var path: [JarvisSettingsDetail] = []
    @State private var response: JarvisSettingsResponse?
    @State private var loading = true
    @State private var loadError: JarvisSettingsClientError?
    @State private var readOnly = false
    @State private var signOutError: String?
    @State private var signingOut = false
    @State private var confirmCurrentSignOut = false
    @State private var confirmAllSignOut = false
    @State private var loadGeneration = 0

    private var language: JarvisAppLanguage {
        .default
    }

    private func copy(_ key: JarvisSettingsLocalizationKey) -> String {
        JarvisSettingsLocalization.string(key, language: language)
    }

    var body: some View {
        NavigationStack(path: $path) {
            JarvisPageChromeScaffold(
                hidesNavigationBar: false,
                header: { header },
                content: { settingsList.jarvisSwipeBack() },
                decorate: { page in
                    page.environment(\.locale, language.locale).tint(JarvisPalette.shared.primaryColor)
                },
                footer: { bottomBar }
            )
            .task {
                if response == nil { await reload() }
                #if DEBUG
                if path.isEmpty && ProcessInfo.processInfo.arguments.contains("--screenshot-surface-appearance") {
                    path = [.appearance]
                }
                #endif
            }
            .onDisappear {
                loadGeneration += 1
                loading = false
            }
            .navigationDestination(for: JarvisSettingsDetail.self) { detail in
                detailView(for: detail)
                    .id(detail)
                    .toolbar(.visible, for: .navigationBar)
            }
            .toolbar(.hidden, for: .navigationBar)
            .confirmationDialog(
                copy(.signOutConfirm),
                isPresented: $confirmCurrentSignOut,
                titleVisibility: .visible
            ) {
                Button(copy(.signOut), role: .destructive) {
                    Task { await signOut(allDevices: false) }
                }
                Button(copy(.cancel), role: .cancel) {}
            }
            .confirmationDialog(
                copy(.signOutAllConfirm),
                isPresented: $confirmAllSignOut,
                titleVisibility: .visible
            ) {
                Button(copy(.signOutAll), role: .destructive) {
                    Task { await signOut(allDevices: true) }
                }
                Button(copy(.cancel), role: .cancel) {}
            }
        }
        .accessibilityLabel(copy(.title))
    }

    private var header: some View {
        JarvisPageHeader(title: copy(.title), language: language)
    }

    private var sectionItems: [JarvisTabItem<JarvisSettingsSection>] {
        JarvisSettingsSection.allCases.map {
            JarvisTabItem(tag: $0, title: $0.title(language: language), identifier: "settings.section.\($0.rawValue)")
        }
    }

    @ViewBuilder
    private var sectionPicker: some View {
        Group {
            if dynamicTypeSize > .large {
                JarvisTabStrip(title: copy(.title), identifierPrefix: "settings.section",
                               items: sectionItems, selection: $selectedSection)
            } else {
                JarvisSegmentedBar(title: copy(.title), identifierPrefix: "settings.section",
                                   items: sectionItems, selection: $selectedSection)
            }
        }
        .jarvisPadding(.horizontal, .large)
        .jarvisPadding(.bottom, .small)
    }

    private var visibleSections: [JarvisSettingsSection] {
        search.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ? [selectedSection] : JarvisSettingsSection.allCases
    }

    private func groups(for section: JarvisSettingsSection) -> [JarvisSettingsGroup] {
        switch section {
        case .general:
            [
                .init(id: "appearance", title: copy(.appearanceRow), rowIDs: ["appearance"]),
                .init(id: "jarvis", title: "Jarvis", rowIDs: ["instructions", "voice", "research"]),
                .init(id: "behaviour", title: copy(.behaviour), rowIDs: ["proactive", "notifications", "routines"]),
                .init(id: "memory", title: copy(.memoryRow), rowIDs: ["memory"]),
            ]
        case .models:
            [
                .init(id: "model", title: "Jarvis", rowIDs: ["jarvis", "decisions", "roles"]),
                .init(id: "deployments", title: copy(.deploymentsRow), rowIDs: ["deployments", "projectDefaults"]),
                .init(id: "agents", title: copy(.codingAgentsRow), rowIDs: ["codingAgents", "limits"]),
            ]
        case .health:
            [
                .init(id: "targets", title: copy(.goals), rowIDs: ["training", "nutrition", "healthGoals"]),
                .init(id: "upload", title: copy(.upload), rowIDs: ["healthCredential"]),
            ]
        case .account:
            [
                .init(id: "owner", title: copy(.ownerRow), rowIDs: ["owner"]),
                .init(id: "credentials", title: copy(.credentialsRow), rowIDs: ["credentials"]),
            ]
        }
    }

    private var settingsList: some View {
        JarvisList {
            if let error = loadError {
                Text(message(for: error))
                    .foregroundStyle(error == .offline ? Color.secondary : JarvisStatusRole.failure.color)
                    .listRowBackground(Color.clear)
                JarvisLabelledButton(title: copy(.retry), isDisabled: loading) {
                    Task { await reload(force: true) }
                }
            }
            ForEach(visibleSections) { section in
                ForEach(groups(for: section)) { group in
                    let rows = visibleRows(in: section).filter { group.rowIDs.contains($0.id) }
                    if !rows.isEmpty {
                        Section {
                            ForEach(rows) { row in
                                Group {
                                    if row.id == "proactive" {
                                        JarvisProactiveSettingsRow(client: proactiveClient, language: language,
                                            readOnly: readOnly, onFailure: noteResourceFailure)
                                    } else if let detail = row.detail {
                                        NavigationLink(value: detail) { rowContent(row) }
                                            .disabled(needsSettings(detail) && response == nil)
                                            .accessibilityHint(needsSettings(detail) && response == nil
                                                ? copy(loading ? .loading : .unavailable) : "")
                                    } else {
                                        rowContent(row)
                                            .accessibilityHint(row.disabledHint.map(copy) ?? "")
                                            .disabled(true)
                                    }
                                }
                                .accessibilityIdentifier("settings.row.\(row.id)")
                                .listRowInsets(EdgeInsets(
                                    top: JarvisSwiftUITheme.baseline.spacing.listRowVertical,
                                    leading: JarvisSwiftUITheme.baseline.spacing.large,
                                    bottom: JarvisSwiftUITheme.baseline.spacing.listRowVertical,
                                    trailing: JarvisSwiftUITheme.baseline.spacing.large
                                ))
                            }
                        } header: {
                            JarvisSectionHeadline(group.title)
                        }
                        .textCase(nil)
                    }
                }
                if section == .general && search.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    Section {
                        Toggle(copy(.openingScreen), isOn: appearanceToggle("opening-screen", current: openingEnabled))
                            .tint(JarvisPalette.shared.primaryColor)
                            .disabled(readOnly || client == nil)
                            .accessibilityIdentifier("settings.openingScreen")
                    } footer: {
                        Text(copy(.openingScreenHint))
                    }
                    .textCase(nil)
                    Section {
                        Toggle(copy(.backgroundMotion), isOn: appearanceToggle("background-motion", current: backgroundMotion))
                            .tint(JarvisPalette.shared.primaryColor)
                            .disabled(readOnly || client == nil)
                            .accessibilityIdentifier("settings.backgroundMotion")
                    } footer: {
                        Text(copy(.backgroundMotionHint))
                    }
                    .textCase(nil)
                }
                if section == .account && !visibleAccountActions.isEmpty {
                    Section { accountActions }
                        .textCase(nil)
                }
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .contentMargins(.top, 0, for: .scrollContent)
        .listSectionSpacing(JarvisSwiftUITheme.baseline.spacing.medium)
        .id(selectedSection)
        .overlay {
            if !hasVisibleContent {
                Text(copy(search.isEmpty ? .noItems : .noResults))
                    .foregroundStyle(JarvisTextTone.secondary.style)
                    .accessibilityAddTraits(.updatesFrequently)
            }
        }
        .refreshable { await reload(force: true) }
    }

    @ViewBuilder
    private var accountActions: some View {
        if let signOutError {
            Text(signOutError)
                .foregroundStyle(JarvisStatusRole.failure.color)
        }
        if visibleAccountActions.contains("signOut") {
            Button {
                confirmCurrentSignOut = true
            } label: {
                rowContent(JarvisSettingsRow(id: "signOut", title: .signOut, detail: nil))
            }
            .disabled(signingOut || client == nil)
            .accessibilityHint(client == nil ? copy(.unavailable) : "")
            .foregroundStyle(JarvisStatusRole.destructive.color)
            .accessibilityIdentifier("settings.signOut")
        }
        if visibleAccountActions.contains("signOutAll") {
            Button {
                confirmAllSignOut = true
            } label: {
                rowContent(JarvisSettingsRow(id: "signOutAll", title: .signOutAll, detail: nil))
            }
            .disabled(signingOut || client == nil)
            .accessibilityHint(client == nil ? copy(.unavailable) : "")
            .foregroundStyle(JarvisStatusRole.destructive.color)
            .accessibilityIdentifier("settings.signOutAll")
        }
    }

    private var bottomBar: some View {
        JarvisThemeVStack(spacing: .small) {
            sectionPicker
            JarvisThemeHStack(spacing: .medium) {
                JarvisSearchField(
                    placeholder: copy(.search), text: $search,
                    identifier: "settings.search", clearTitle: copy(.cancel)
                )
                JarvisIconButton(
                    title: copy(.addDeployment), systemImage: "plus",
                    identifier: "settings.addDeployment",
                    isDisabled: client == nil || readOnly
                ) { path.append(.newDeployment) }
                .accessibilityHint(client == nil ? copy(.unavailable) : (readOnly ? copy(.readOnly) : ""))
            }
            .jarvisPadding(.horizontal, .large)
        }
        .jarvisPadding(.vertical, .small)
    }

    private func appearanceToggle(_ key: String, current: Bool) -> Binding<Bool> {
        Binding(get: { current }, set: { enabled in
            guard let client, !readOnly else { return }
            do {
                try JarvisNativeAppearance.shared.edit([key: .boolean(enabled)], base: response)
                Task {
                    do { try await JarvisNativeAppearance.shared.sync(client) }
                    catch { noteFailure(error) }
                }
            } catch { noteFailure(error) }
        })
    }

    private func needsSettings(_ detail: JarvisSettingsDetail) -> Bool {
        switch detail {
        case .appearance:
            JarvisNativeAppearance.shared.editorResponse(response) == nil
        case .routines, .memory, .deployments, .newDeployment,
             .trainingTargets, .nutritionTargets, .healthGoals, .healthCredential, .owner:
            false
        default:
            true
        }
    }

    private var hasVisibleContent: Bool {
        visibleSections.contains { !visibleRows(in: $0).isEmpty } ||
            (visibleSections.contains(.account) && !visibleAccountActions.isEmpty)
    }

    private func visibleRows(in section: JarvisSettingsSection) -> [JarvisSettingsRow] {
        let rows = rows(for: section)
        return JarvisSettingsLogic.filter(
            rows.map(\.id),
            labels: Dictionary(uniqueKeysWithValues: rows.map { ($0.id, copy($0.title)) }),
            query: search,
            language: language
        ).compactMap { id in rows.first(where: { $0.id == id }) }
    }

    private var visibleAccountActions: Set<String> {
        Set(JarvisSettingsLogic.filter(
            ["signOut", "signOutAll"],
            labels: ["signOut": copy(.signOut), "signOutAll": copy(.signOutAll)],
            query: search,
            language: language
        ))
    }

    private func rows(for section: JarvisSettingsSection) -> [JarvisSettingsRow] {
        switch section {
        case .general:
            return [
                row("appearance", .appearanceRow, .appearance, setting: "appearance", key: "theme"),
                row("instructions", .instructionsRow, .instructions),
                row("voice", .voiceRow, .voice),
                row("research", .researchRow, .research, setting: "research", key: "depth"),
                row("proactive", .proactiveSuggestions, nil),
                row(
                    "notifications", .notificationsRow, nil,
                    value: copy(.unavailable), disabledHint: .notificationsUnavailable
                ),
                row("routines", .routinesRow, .routines),
                row("memory", .memoryRow, .memory),
            ]
        case .models:
            return [
                row("jarvis", .jarvisModelRow, .jarvisModel, setting: "jarvis", key: "model"),
                row("decisions", .decisionsRow, .decisions, setting: "decisions", key: "provider"),
                row("roles", .rolesRow, .roleModels),
                row("codingAgents", .codingAgentsRow, .codingAgents),
                row("limits", .limitsRow, .limits),
                row("projectDefaults", .projectDefaultsRow, .projectDefaults),
                row("deployments", .deploymentsRow, .deployments),
            ]
        case .health:
            return [
                row("training", .trainingTargetsRow, .trainingTargets),
                row("nutrition", .nutritionTargetsRow, .nutritionTargets),
                row("healthGoals", .healthGoalsRow, .healthGoals),
                row("healthCredential", .uploadCredentialRow, .healthCredential),
            ]
        case .account:
            return [
                row("owner", .ownerRow, .owner),
                row("credentials", .credentialsRow, .credentials, value: credentialCount),
            ]
        }
    }

    private var credentialCount: String? {
        guard let count = response?.credentials.count else { return nil }
        return String(count)
    }

    private func row(
        _ id: String,
        _ title: JarvisSettingsLocalizationKey,
        _ detail: JarvisSettingsDetail?,
        setting area: String? = nil,
        key: String? = nil,
        value: String? = nil,
        disabledHint: JarvisSettingsLocalizationKey? = nil
    ) -> JarvisSettingsRow {
        let settingValue: String?
        if let area, let key {
            let source = area == "appearance" ? JarvisNativeAppearance.shared.editorResponse(response) : response
            settingValue = source?.value(area: area, key: key).flatMap(displayValue)
        } else {
            settingValue = value
        }
        return JarvisSettingsRow(
            id: id,
            title: title,
            detail: detail,
            value: settingValue,
            disabledHint: disabledHint
        )
    }

    @ViewBuilder
    private func rowContent(_ row: JarvisSettingsRow) -> some View {
        let stacksValue = dynamicTypeSize.isAccessibilitySize || row.disabledHint != nil
        let layout = stacksValue
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: JarvisSwiftUITheme.baseline.spacing.xSmall))
            : AnyLayout(HStackLayout(spacing: theme.spacing.medium))
        JarvisThemeHStack(spacing: .medium) {
            Image(systemName: symbol(for: row.id))
                .font(.system(size: JarvisSettingsMetrics.iconSize))
                .foregroundStyle(row.id.hasPrefix("signOut") ? Color.red : JarvisPalette.shared.primaryColor)
                .frame(width: JarvisSettingsMetrics.iconSize)
                .accessibilityHidden(true)
            layout {
                Text(copy(row.title))
                    .foregroundStyle(row.id.hasPrefix("signOut") ? Color.red : (row.disabledHint == nil ? Color.primary : Color.secondary))
                    .fixedSize(horizontal: false, vertical: true)
                    .layoutPriority(1)
                if !stacksValue {
                    Spacer(minLength: theme.spacing.medium)
                }
                if let value = row.value, !value.isEmpty {
                    Text(value)
                        .foregroundStyle(JarvisTextTone.secondary.style)
                        .lineLimit(stacksValue ? nil : 1)
                        .truncationMode(.middle)
                } else if response == nil && loading && ["appearance", "voice", "research", "jarvis", "decisions", "credentials"].contains(row.id) {
                    JarvisLoadingView(title: copy(.loading))
                }
            }
        }
        .frame(minHeight: JarvisSwiftUITheme.baseline.size.touchTarget - JarvisSwiftUITheme.baseline.spacing.listRowVertical * 2)
        .contentShape(Rectangle())
    }

    private func symbol(for id: String) -> String {
        switch id {
        case "appearance": "slider.horizontal.3"
        case "instructions": "text.alignleft"
        case "personality": "face.smiling"
        case "identity", "owner": "person"
        case "voice": "waveform"
        case "research": "magnifyingglass"
        case "proactive": "bolt"
        case "notifications": "bell"
        case "routines": "calendar"
        case "memory": "brain"
        case "jarvis", "deployments": "cloud"
        case "decisions", "credentials", "healthCredential": "key"
        case "roles": "person.2"
        case "codingAgents", "projectDefaults": "chevron.left.forwardslash.chevron.right"
        case "limits": "gauge.with.dots.needle.50percent"
        case "training": "dumbbell"
        case "nutrition": "fork.knife"
        case "healthGoals": "heart"
        case "signOut", "signOutAll": "rectangle.portrait.and.arrow.right"
        default: "gearshape"
        }
    }

    @ViewBuilder
    private func detailView(for detail: JarvisSettingsDetail) -> some View {
        switch detail {
        case .routines:
            JarvisRoutinesSettingsView(client: client, language: language, readOnly: readOnly, onFailure: noteResourceFailure)
        case .memory:
            JarvisMemorySettingsView(client: client, language: language, readOnly: readOnly, onFailure: noteResourceFailure)
        case .trainingTargets:
            JarvisTargetsSettingsView(
                client: client, language: language, kind: .training, readOnly: readOnly, onFailure: noteResourceFailure
            )
        case .nutritionTargets:
            JarvisTargetsSettingsView(
                client: client, language: language, kind: .nutrition, readOnly: readOnly, onFailure: noteResourceFailure
            )
        case .healthGoals:
            JarvisHealthGoalsSettingsView(language: language)
        case .healthCredential:
            JarvisHealthCredentialView(client: client, language: language, onFailure: noteResourceFailure)
        case .owner:
            JarvisOwnerSettingsView(client: client, language: language, onFailure: noteResourceFailure)
        case .credentials:
            JarvisCredentialsSettingsView(
                client: client,
                credentials: response?.credentials ?? [],
                language: language,
                readOnly: readOnly,
                onCredentialChanged: { credential in
                    guard let current = response,
                          let index = current.credentials.firstIndex(where: { $0.name == credential.name }) else { return }
                    var credentials = current.credentials
                    credentials[index] = credential
                    response = JarvisSettingsResponse(
                        settings: current.settings,
                        options: current.options,
                        credentials: credentials
                    )
                    Task { await JarvisAppCache.invalidate(.settings) }
                },
                onFailure: noteResourceFailure
            )
        case .deployments:
            JarvisDeploymentsSettingsView(client: client, language: language, readOnly: readOnly, onFailure: noteResourceFailure)
        case .newDeployment:
            JarvisNewDeploymentView(client: client, language: language, readOnly: readOnly, onFailure: noteResourceFailure)
        default:
            JarvisSettingsEditorView(
                detail: detail == .personality || detail == .identity ? .instructions : detail,
                response: detail == .appearance ? JarvisNativeAppearance.shared.editorResponse(response) : response,
                client: client,
                language: language,
                readOnly: readOnly,
                onSaved: acceptSettings,
                onFailure: noteResourceFailure
            )
        }
    }

    private func acceptSettings(_ fresh: JarvisSettingsResponse) {
        loadGeneration += 1
        loading = false
        response = fresh
        Task { await JarvisAppCache.invalidate(.settings) }
    }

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
        let repository: JarvisRepository<JarvisSettingsResponse> = await JarvisAppCache.repository(.settings) {
            try await client.fetchSettings(validator: $0)
        }
        guard !Task.isCancelled, loadGeneration == generation else { return }
        for await update in repository.updates(force: force) {
            guard !Task.isCancelled, loadGeneration == generation else { return }
            switch update {
            case .cached(let fresh, _), .fresh(let fresh):
                response = fresh
                loadError = nil
                readOnly = false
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
        if mapped == .notOwner || mapped == .signInRequired || mapped == .httpStatus(403) {
            readOnly = true
        }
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

    private func displayValue(_ value: JarvisSettingsValue) -> String? {
        switch value {
        case .string(let value): return localizedValue(value)
        case .integer(let value): return String(value)
        case .number(let value): return String(value)
        case .boolean(let value): return copy(value ? .booleanOn : .booleanOff)
        case .null: return nil
        case .object, .array: return nil
        }
    }

    private func localizedValue(_ value: String) -> String {
        let key: JarvisSettingsLocalizationKey? = switch value {
        case "light": .light
        case "dark": .dark
        case "system": .system
        case "concise": .concise
        case "balanced": .balanced
        case "detailed": .detailed
        case "quick": .quick
        case "standard": .standard
        case "deep": .thorough
        case "jev": .decisionJev
        case "microsoft": .decisionMicrosoft
        case "codex": .codex
        case "copilot": .copilot
        case "default": .providerDefault
        case "none": .none
        case "low": .low
        case "medium": .medium
        case "high": .high
        case "private": .privateVisibility
        case "public": .publicVisibility
        case "deliver_pr": .deliverPullRequest
        case "complete_without_deployment": .completeWithoutDeployment
        default: nil
        }
        return key.map(copy) ?? value
    }
}

private extension JarvisSettingsValue {
    var arrayValues: [String] {
        guard case .array(let values) = self else { return [] }
        return values.compactMap(\.stringValue)
    }

    var objectValues: [String: JarvisSettingsValue] {
        guard case .object(let values) = self else { return [:] }
        return values
    }
}
