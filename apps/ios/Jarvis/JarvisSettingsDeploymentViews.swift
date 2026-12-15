import JarvisCore
import Observation
import SwiftUI

/// Holds Foundry deployment discovery, provisioning, editing and removal state for the cohesive Models page.
/// Writes never auto-retry and always route through Activity approval when the server returns 202.
@Observable
@MainActor
final class JarvisDeploymentsController {
    var baseOptions: JarvisDeploymentOptionsResponse?
    var filteredOptions: JarvisDeploymentOptionsResponse?
    var catalogue: JarvisModelCatalogue?
    var optionsUnavailable = false
    var isLoading = false
    var isDiscovering = false
    var isSubmitting = false
    var busyDeploymentName: String?

    var errorMessage: String?
    var pendingApprovalName: String?
    var hasPendingApproval = false

    // Request draft state (quick Foundry model name + progressive-disclosure detailed fields)
    var modelName = ""
    var version = ""
    var sku = ""
    var capacityText = ""
    var versionUpgradeOption = ""
    var raiPolicyName = ""
    var showDetailedOptions = false
    var showLegacyOptionalFields = false

    // Inline PATCH draft state for one deployment at a time
    var editingDeploymentName: String?
    var editCapacityText = ""
    var editVersion = ""
    var editVersionUpgradeOption = ""
    var editRaiPolicyName = ""

    private struct RefreshContext {
        let client: JarvisSettingsClient?
        let onFailure: (Error) -> Void
        let onRefreshSettings: () async -> Void
        let onEnsureSettingsFresh: () async -> Void
    }

    @ObservationIgnored private var loadGeneration = 0
    @ObservationIgnored private var discoveryGeneration = 0
    @ObservationIgnored private var discoveryTask: Task<Void, Never>?
    @ObservationIgnored private var refreshTask: Task<Void, Never>?
    @ObservationIgnored private var coalescer = JarvisModelsRefreshCoalescer()
    @ObservationIgnored private var activeRefreshContext: RefreshContext?
    @ObservationIgnored private var activeRequestWasVerified = false
    @ObservationIgnored private var isViewVisible = false
    @ObservationIgnored private var isAppActive = true

    var isPageVisible: Bool { isViewVisible && isAppActive }
    var hasDeferredVerifiedRefresh: Bool { coalescer.deferredWhileHidden }

    var managedDeployments: [JarvisManagedDeployment] {
        baseOptions?.deployments ?? filteredOptions?.deployments ?? []
    }

    var hasNonSucceededDeployment: Bool {
        managedDeployments.contains { !$0.isSucceeded }
    }

    var accountRegion: String? {
        filteredOptions?.region ?? baseOptions?.region
    }

    var availableContentFilters: [String]? {
        filteredOptions?.contentFilters ?? baseOptions?.contentFilters
    }

    var trimmedModelName: String {
        modelName.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    var discoveredModels: [JarvisDeploymentCatalogModel] {
        let trimmed = trimmedModelName
        if !trimmed.isEmpty, let filtered = filteredOptions {
            return filtered.models
        }
        let all = baseOptions?.models ?? []
        guard !trimmed.isEmpty else { return all }
        return all.filter { $0.model.caseInsensitiveCompare(trimmed) == .orderedSame }
    }

    var selectedCatalogModel: JarvisDeploymentCatalogModel? {
        let models = discoveredModels
        let trimmedVersion = version.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmedVersion.isEmpty, let exact = models.first(where: { $0.version == trimmedVersion }) {
            return exact
        }
        return models.first(where: { $0.isDefaultVersion }) ?? models.first
    }

    var selectedCatalogSKU: JarvisDeploymentCatalogSKU? {
        guard let model = selectedCatalogModel else { return nil }
        let trimmedSKU = sku.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmedSKU.isEmpty, let exact = model.skus.first(where: { $0.sku == trimmedSKU }) {
            return exact
        }
        return model.skus.first
    }

    var supportsContentFiltersForSelectedSKU: Bool {
        JarvisDeploymentOptionsLogic.supportsContentFilters(
            sku: selectedCatalogSKU,
            contentFilters: availableContentFilters
        )
    }

    var canSubmitQuickRequest: Bool {
        !optionsUnavailable
            && !isSubmitting
            && JarvisDeploymentOptionsLogic.validModelName(trimmedModelName)
    }

    var detailedRequestDraft: JarvisDeploymentDetailedRequest? {
        let trimmedModel = trimmedModelName
        let trimmedVersion = version.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedSKU = sku.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let capacityValue = Int(capacityText.trimmingCharacters(in: .whitespacesAndNewlines)) else {
            return nil
        }
        if !optionsUnavailable, let catalogSKU = selectedCatalogSKU {
            guard JarvisDeploymentOptionsLogic.validCapacity(capacityValue, for: catalogSKU) else {
                return nil
            }
        }
        let allowedUpgrade: String?
        if optionsUnavailable {
            let trimmed = versionUpgradeOption.trimmingCharacters(in: .whitespacesAndNewlines)
            allowedUpgrade = trimmed.isEmpty ? nil : trimmed
        } else if let advertised = selectedCatalogSKU?.versionUpgradeOptions, !advertised.isEmpty {
            let trimmed = versionUpgradeOption.trimmingCharacters(in: .whitespacesAndNewlines)
            allowedUpgrade = (!trimmed.isEmpty && advertised.contains(trimmed)) ? trimmed : nil
        } else {
            allowedUpgrade = nil
        }

        let allowedFilter: String?
        if optionsUnavailable {
            let trimmed = raiPolicyName.trimmingCharacters(in: .whitespacesAndNewlines)
            allowedFilter = trimmed.isEmpty ? nil : trimmed
        } else if supportsContentFiltersForSelectedSKU, let filters = availableContentFilters {
            let trimmed = raiPolicyName.trimmingCharacters(in: .whitespacesAndNewlines)
            allowedFilter = (!trimmed.isEmpty && filters.contains(trimmed)) ? trimmed : nil
        } else {
            allowedFilter = nil
        }

        let draft = JarvisDeploymentDetailedRequest(
            model: trimmedModel,
            version: trimmedVersion,
            sku: trimmedSKU,
            capacity: capacityValue,
            versionUpgradeOption: allowedUpgrade,
            raiPolicyName: allowedFilter
        )
        return JarvisDeploymentOptionsLogic.validDetailedRequest(draft) ? draft : nil
    }

    func setVisible(_ visible: Bool) {
        isViewVisible = visible
        if !visible {
            cancelTasks()
        }
    }

    func setSceneActive(_ active: Bool) {
        isAppActive = active
    }

    func loadInitialIfNeeded(
        client: JarvisSettingsClient?,
        onFailure: @escaping (Error) -> Void,
        onRefreshSettings: @escaping () async -> Void = {},
        onEnsureSettingsFresh: @escaping () async -> Void = {}
    ) async {
        updateRefreshContext(
            client: client,
            onFailure: onFailure,
            onRefreshSettings: onRefreshSettings,
            onEnsureSettingsFresh: onEnsureSettingsFresh
        )
        guard baseOptions == nil && catalogue == nil else {
            await refreshDeferredIfNeeded(
                client: client,
                onFailure: onFailure,
                onRefreshSettings: onRefreshSettings,
                onEnsureSettingsFresh: onEnsureSettingsFresh
            )
            return
        }
        let started = coalescer.consumeDeferredOnAppear()
            ?? coalescer.enqueue(JarvisModelsRefreshCoalescer.Request(bypassCaches: false), isVisible: true)
        await startOrJoinRefresh(started)
    }

    func handleSettingsChanged(
        client: JarvisSettingsClient?,
        onFailure: @escaping (Error) -> Void,
        onRefreshSettings: @escaping () async -> Void,
        onEnsureSettingsFresh: @escaping () async -> Void = {}
    ) async {
        await refreshAll(
            client: client,
            bypassCaches: true,
            verifiedCompletion: true,
            requireVisible: true,
            onFailure: onFailure,
            onRefreshSettings: onRefreshSettings,
            onEnsureSettingsFresh: onEnsureSettingsFresh
        )
    }

    func refreshDeferredIfNeeded(
        client: JarvisSettingsClient?,
        onFailure: @escaping (Error) -> Void,
        onRefreshSettings: @escaping () async -> Void,
        onEnsureSettingsFresh: @escaping () async -> Void = {}
    ) async {
        guard isPageVisible else { return }
        updateRefreshContext(
            client: client,
            onFailure: onFailure,
            onRefreshSettings: onRefreshSettings,
            onEnsureSettingsFresh: onEnsureSettingsFresh
        )
        let started = coalescer.consumeDeferredOnAppear()
        await startOrJoinRefresh(started)
    }

    func refreshAll(
        client: JarvisSettingsClient?,
        bypassCaches: Bool,
        verifiedCompletion: Bool = false,
        requireVisible: Bool = false,
        onFailure: @escaping (Error) -> Void,
        onRefreshSettings: @escaping () async -> Void,
        onEnsureSettingsFresh: (() async -> Void)? = nil
    ) async {
        updateRefreshContext(
            client: client,
            onFailure: onFailure,
            onRefreshSettings: onRefreshSettings,
            onEnsureSettingsFresh: onEnsureSettingsFresh
        )
        let visible = requireVisible ? isPageVisible : true
        let started = coalescer.enqueue(
            JarvisModelsRefreshCoalescer.Request(
                bypassCaches: bypassCaches,
                verifiedCompletion: verifiedCompletion
            ),
            isVisible: visible
        )
        await startOrJoinRefresh(started)
    }

    private func updateRefreshContext(
        client: JarvisSettingsClient?,
        onFailure: @escaping (Error) -> Void,
        onRefreshSettings: @escaping () async -> Void,
        onEnsureSettingsFresh: (() async -> Void)?
    ) {
        let ensureFresh = onEnsureSettingsFresh ?? activeRefreshContext?.onEnsureSettingsFresh ?? {}
        activeRefreshContext = RefreshContext(
            client: client,
            onFailure: onFailure,
            onRefreshSettings: onRefreshSettings,
            onEnsureSettingsFresh: ensureFresh
        )
    }

    private func startOrJoinRefresh(_ initial: JarvisModelsRefreshCoalescer.Request?) async {
        if let initial {
            loadGeneration += 1
            let generation = loadGeneration
            isLoading = true
            let task = Task { @MainActor [weak self] in
                guard let self else { return }
                await self.drainRefreshLoop(initial: initial, generation: generation)
            }
            refreshTask = task
            await task.value
        } else if let existing = refreshTask {
            await existing.value
        }
    }

    private func drainRefreshLoop(
        initial: JarvisModelsRefreshCoalescer.Request,
        generation: Int
    ) async {
        defer {
            if loadGeneration == generation {
                isLoading = false
                refreshTask = nil
                activeRequestWasVerified = false
            }
        }
        var current: JarvisModelsRefreshCoalescer.Request? = initial
        while let request = current {
            guard !Task.isCancelled, loadGeneration == generation else { return }
            await performRefreshPass(request, generation: generation)
            guard !Task.isCancelled, loadGeneration == generation else { return }
            activeRequestWasVerified = false
            current = coalescer.completeCurrentPass(isVisible: isPageVisible)
        }
    }

    private func performRefreshPass(
        _ request: JarvisModelsRefreshCoalescer.Request,
        generation: Int
    ) async {
        guard let context = activeRefreshContext, let client = context.client else {
            errorMessage = nil
            return
        }
        activeRequestWasVerified = request.verifiedCompletion
        let hadPendingBefore = hasPendingApproval
        let pendingNameBefore = pendingApprovalName

        if request.bypassCaches {
            await JarvisAppCache.invalidateModelSettings()
        }
        guard !Task.isCancelled, loadGeneration == generation else { return }

        var optionsSucceeded = false
        var modelsSucceeded = false

        // 1. Refresh owner deployment-options (base, plus exact filtered query if active).
        // Preserve any in-progress request or inline edit drafts across refreshes.
        do {
            let freshOptions = try await client.loadDeploymentOptions()
            guard !Task.isCancelled, loadGeneration == generation else { return }
            baseOptions = freshOptions
            optionsUnavailable = false
            errorMessage = nil
            optionsSucceeded = true
        } catch {
            guard !Task.isCancelled, loadGeneration == generation else { return }
            if JarvisDeploymentOptionsLogic.isOptionsRouteUnavailable(error) {
                optionsUnavailable = true
                baseOptions = nil
                filteredOptions = nil
                showDetailedOptions = true
                optionsSucceeded = true
            } else {
                errorMessage = Self.displayMessage(for: error)
                context.onFailure(error)
            }
        }

        if !optionsUnavailable,
           !trimmedModelName.isEmpty,
           JarvisDeploymentOptionsLogic.validModelName(trimmedModelName) {
            let trimmedVersion = version.trimmingCharacters(in: .whitespacesAndNewlines)
            if let filtered = try? await client.loadDeploymentOptions(
                model: trimmedModelName,
                version: trimmedVersion.isEmpty ? nil : trimmedVersion
            ), !Task.isCancelled, loadGeneration == generation {
                filteredOptions = filtered
            }
        }

        // 2. Refresh usable /models catalogue through the repository so mid-flight invalidations
        // discard stale writes and verified completions repopulate the cache cleanly.
        let repository: JarvisRepository<JarvisModelCatalogue> = await JarvisAppCache.repository(
            .settings, scope: "deployments"
        ) { _ in
            .modified(try await client.loadModels(), validator: nil)
        }
        guard !Task.isCancelled, loadGeneration == generation else { return }
        for await update in repository.updates(force: request.bypassCaches) {
            guard !Task.isCancelled, loadGeneration == generation else { return }
            switch update {
            case .cached(let fresh, _), .fresh(let fresh):
                catalogue = fresh
                modelsSucceeded = true
            case .refreshing:
                break
            case .failed(let failure, _):
                if baseOptions == nil {
                    errorMessage = Self.displayMessage(for: failure)
                }
                context.onFailure(failure)
            }
        }

        // 3. Refresh /settings so options.roles reflects newly Succeeded compatible deployments without
        // overwriting unsaved edits in JarvisSettingsSaveModel or switching any active role.
        if request.bypassCaches {
            await context.onRefreshSettings()
        } else {
            await context.onEnsureSettingsFresh()
        }
        guard !Task.isCancelled, loadGeneration == generation else { return }

        if request.verifiedCompletion,
           optionsSucceeded,
           modelsSucceeded,
           hadPendingBefore,
           hasPendingApproval,
           pendingApprovalName == pendingNameBefore,
           !hasNonSucceededDeployment {
            hasPendingApproval = false
            pendingApprovalName = nil
        }
    }

    func scheduleFilteredDiscovery(client: JarvisSettingsClient?, versionFilter: String? = nil) {
        discoveryTask?.cancel()
        guard let client, !optionsUnavailable else { return }
        let queryModel = trimmedModelName
        guard JarvisDeploymentOptionsLogic.validModelName(queryModel) else {
            filteredOptions = nil
            isDiscovering = false
            return
        }
        discoveryGeneration += 1
        let generation = discoveryGeneration
        discoveryTask = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(350))
            guard !Task.isCancelled, let self, self.discoveryGeneration == generation else { return }
            await self.runFilteredDiscovery(client: client, model: queryModel, version: versionFilter)
        }
    }

    func runFilteredDiscovery(client: JarvisSettingsClient?, model: String? = nil, version versionFilter: String? = nil) async {
        guard let client, !optionsUnavailable else { return }
        let queryModel = (model ?? trimmedModelName).trimmingCharacters(in: .whitespacesAndNewlines)
        guard JarvisDeploymentOptionsLogic.validModelName(queryModel) else { return }
        discoveryGeneration += 1
        let generation = discoveryGeneration
        isDiscovering = true
        defer { if discoveryGeneration == generation { isDiscovering = false } }
        do {
            let trimmedVer = versionFilter?.trimmingCharacters(in: .whitespacesAndNewlines)
            let response = try await client.loadDeploymentOptions(
                model: queryModel,
                version: (trimmedVer?.isEmpty == false) ? trimmedVer : nil
            )
            guard !Task.isCancelled, discoveryGeneration == generation else { return }
            filteredOptions = response
            errorMessage = nil
            applyDiscoveredDefaultsIfEmpty()
        } catch {
            guard !Task.isCancelled, discoveryGeneration == generation else { return }
            if JarvisDeploymentOptionsLogic.isOptionsRouteUnavailable(error) {
                optionsUnavailable = true
                filteredOptions = nil
                showDetailedOptions = true
            } else {
                errorMessage = Self.displayMessage(for: error)
            }
        }
    }

    func applyDiscoveredDefaultsIfEmpty() {
        guard let selectedModel = selectedCatalogModel else { return }
        if version.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            || !discoveredModels.contains(where: { $0.version == version }) {
            version = selectedModel.version
        }
        if let selectedSKU = selectedCatalogSKU {
            if sku.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                || !selectedModel.skus.contains(where: { $0.sku == sku }) {
                sku = selectedSKU.sku
            }
            if capacityText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
               let defaultCap = selectedSKU.defaultCapacity ?? selectedSKU.minCapacity {
                capacityText = String(defaultCap)
            }
            if let upgrades = selectedSKU.versionUpgradeOptions, !upgrades.isEmpty {
                if !versionUpgradeOption.isEmpty, !upgrades.contains(versionUpgradeOption) {
                    versionUpgradeOption = ""
                }
            } else {
                versionUpgradeOption = ""
            }
            if !supportsContentFiltersForSelectedSKU {
                raiPolicyName = ""
            }
        }
    }

    func selectVersion(_ newVersion: String, client: JarvisSettingsClient?) {
        version = newVersion
        if let match = discoveredModels.first(where: { $0.version == newVersion }),
           let firstSKU = match.skus.first {
            sku = firstSKU.sku
            if let defaultCap = firstSKU.defaultCapacity ?? firstSKU.minCapacity {
                capacityText = String(defaultCap)
            }
            versionUpgradeOption = ""
            if !supportsContentFiltersForSelectedSKU { raiPolicyName = "" }
        }
        if !optionsUnavailable, let client {
            Task { await runFilteredDiscovery(client: client, model: trimmedModelName, version: newVersion) }
        }
    }

    func selectSKU(_ newSKU: String) {
        sku = newSKU
        if let match = selectedCatalogModel?.skus.first(where: { $0.sku == newSKU }) {
            if let defaultCap = match.defaultCapacity ?? match.minCapacity {
                capacityText = String(defaultCap)
            }
            if let upgrades = match.versionUpgradeOptions, !upgrades.isEmpty {
                if !upgrades.contains(versionUpgradeOption) { versionUpgradeOption = "" }
            } else {
                versionUpgradeOption = ""
            }
            if !JarvisDeploymentOptionsLogic.supportsContentFilters(sku: match, contentFilters: availableContentFilters) {
                raiPolicyName = ""
            }
        }
    }

    func submitQuickRequest(
        client: JarvisSettingsClient?,
        readOnly: Bool,
        onFailure: @escaping (Error) -> Void,
        onRefreshSettings: @escaping () async -> Void
    ) async {
        guard let client, !readOnly, canSubmitQuickRequest else { return }
        isSubmitting = true
        errorMessage = nil
        defer { isSubmitting = false }
        do {
            let result = try await client.requestDeployment(model: trimmedModelName)
            if result.isPendingApproval {
                hasPendingApproval = true
                pendingApprovalName = result.name
            } else {
                await refreshAll(client: client, bypassCaches: true, onFailure: onFailure, onRefreshSettings: onRefreshSettings)
            }
        } catch {
            if JarvisDeploymentOptionsLogic.isAmbiguousError(error) {
                showDetailedOptions = true
                await runFilteredDiscovery(client: client, model: trimmedModelName)
                errorMessage = (error as? JarvisSettingsClientError)?.serverMessage ?? JarvisSettingsCopy.ambiguousModelNote
            } else {
                errorMessage = Self.displayMessage(for: error)
            }
            onFailure(error)
        }
    }

    func submitDetailedRequest(
        client: JarvisSettingsClient?,
        readOnly: Bool,
        onFailure: @escaping (Error) -> Void,
        onRefreshSettings: @escaping () async -> Void
    ) async {
        guard let client, !readOnly, !isSubmitting, let draft = detailedRequestDraft else { return }
        isSubmitting = true
        errorMessage = nil
        defer { isSubmitting = false }
        do {
            let result = try await client.requestDeployment(draft)
            if result.isPendingApproval {
                hasPendingApproval = true
                pendingApprovalName = result.name
            } else {
                await refreshAll(client: client, bypassCaches: true, onFailure: onFailure, onRefreshSettings: onRefreshSettings)
            }
        } catch {
            errorMessage = Self.displayMessage(for: error)
            onFailure(error)
        }
    }

    func beginEditing(_ deployment: JarvisManagedDeployment) {
        if editingDeploymentName == deployment.name {
            editingDeploymentName = nil
            return
        }
        editingDeploymentName = deployment.name
        editCapacityText = String(deployment.capacity)
        editVersion = deployment.version
        editVersionUpgradeOption = deployment.versionUpgradeOption ?? ""
        editRaiPolicyName = deployment.raiPolicyName ?? ""
        errorMessage = nil
    }

    func validatedPatch(for deployment: JarvisManagedDeployment) -> JarvisDeploymentPatch? {
        let allowed = deployment.editableFieldSet
        guard !allowed.isEmpty else { return nil }
        var patch = JarvisDeploymentPatch()
        if allowed.contains(.capacity) {
            let trimmed = editCapacityText.trimmingCharacters(in: .whitespacesAndNewlines)
            guard let parsed = Int(trimmed), parsed > 0 else { return nil }
            if parsed != deployment.capacity {
                patch.capacity = parsed
            }
        }
        if allowed.contains(.version) {
            let trimmed = editVersion.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty, trimmed != deployment.version {
                patch.version = trimmed
            }
        }
        if allowed.contains(.versionUpgradeOption) {
            let trimmed = editVersionUpgradeOption.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty, trimmed != (deployment.versionUpgradeOption ?? "") {
                patch.versionUpgradeOption = trimmed
            }
        }
        if allowed.contains(.raiPolicyName) {
            let trimmed = editRaiPolicyName.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty, trimmed != (deployment.raiPolicyName ?? "") {
                patch.raiPolicyName = trimmed
            }
        }
        return (try? patch.validatedPayload(allowing: allowed)) != nil ? patch : nil
    }

    func submitEdit(
        for deployment: JarvisManagedDeployment,
        client: JarvisSettingsClient?,
        readOnly: Bool,
        onFailure: @escaping (Error) -> Void,
        onRefreshSettings: @escaping () async -> Void
    ) async {
        guard let client, !readOnly, busyDeploymentName == nil,
              let patch = validatedPatch(for: deployment) else { return }
        busyDeploymentName = deployment.name
        errorMessage = nil
        defer { busyDeploymentName = nil }
        do {
            let result = try await client.updateDeployment(
                named: deployment.name,
                patch: patch,
                editableFields: deployment.editableFieldSet
            )
            editingDeploymentName = nil
            if result.isPendingApproval {
                hasPendingApproval = true
                pendingApprovalName = result.name.isEmpty ? deployment.name : result.name
            } else {
                await refreshAll(client: client, bypassCaches: true, onFailure: onFailure, onRefreshSettings: onRefreshSettings)
            }
        } catch {
            errorMessage = Self.displayMessage(for: error)
            onFailure(error)
        }
    }

    func confirmRemoval(
        named deploymentName: String,
        client: JarvisSettingsClient?,
        readOnly: Bool,
        onFailure: @escaping (Error) -> Void,
        onRefreshSettings: @escaping () async -> Void
    ) async {
        guard let client, !readOnly, busyDeploymentName == nil else { return }
        busyDeploymentName = deploymentName
        errorMessage = nil
        defer { busyDeploymentName = nil }
        do {
            let result = try await client.removeDeployment(named: deploymentName)
            if editingDeploymentName == deploymentName { editingDeploymentName = nil }
            if result.isPendingApproval {
                hasPendingApproval = true
                pendingApprovalName = result.name.isEmpty ? deploymentName : result.name
            } else {
                await refreshAll(client: client, bypassCaches: true, onFailure: onFailure, onRefreshSettings: onRefreshSettings)
            }
        } catch {
            errorMessage = Self.displayMessage(for: error)
            onFailure(error)
        }
    }

    func cancelTasks() {
        coalescer.cancelForDisappear(currentWasVerified: activeRequestWasVerified)
        activeRequestWasVerified = false
        refreshTask?.cancel()
        refreshTask = nil
        discoveryTask?.cancel()
        discoveryTask = nil
        loadGeneration += 1
        discoveryGeneration += 1
        isLoading = false
        isDiscovering = false
    }

    static func displayMessage(for error: Error) -> String {
        if let settingsError = error as? JarvisSettingsClientError {
            if let message = settingsError.serverMessage { return message }
            switch settingsError {
            case .notOwner, .signInRequired, .httpStatus(403):
                return JarvisSettingsCopy.readOnly
            case .offline, .timedOut:
                return "Couldn't reach Jarvis. Check your connection and try again."
            case .unavailable:
                return JarvisSettingsCopy.unavailable
            default:
                return JarvisSettingsLocalization.string(.requestFailed, language: .default)
            }
        }
        return JarvisSettingsLocalization.string(.requestFailed, language: .default)
    }
}

/// Cohesive Deployments section embedded inside `JarvisSettingsModelsPage`.
struct JarvisSettingsDeploymentsSection: View {
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.jarvisDesign) private var design
    let controller: JarvisDeploymentsController
    let client: JarvisSettingsClient?
    let language: JarvisAppLanguage
    let readOnly: Bool
    let canOpenActivity: Bool
    let onOpenActivity: () -> Void
    let onFailure: (Error) -> Void
    let onRefreshSettings: () async -> Void

    var body: some View {
        JarvisThemeVStack(alignment: .leading, spacing: .medium) {
            if controller.hasPendingApproval {
                pendingApprovalBanner.jarvisTypeBoundary()
            }
            if let errorMessage = controller.errorMessage {
                JarvisStatusMark(kind: .critical, title: errorMessage)
                    .jarvisPadding(.horizontal, .xSmall)
                    .accessibilityIdentifier("settings.deployments.error")
            }
            JarvisDeploymentRequestPanel(
                controller: controller,
                client: client,
                language: language,
                readOnly: readOnly,
                onFailure: onFailure,
                onRefreshSettings: onRefreshSettings
            )
            .jarvisTypeBoundary()
            JarvisDeploymentListPanel(
                controller: controller,
                client: client,
                language: language,
                readOnly: readOnly,
                onFailure: onFailure,
                onRefreshSettings: onRefreshSettings
            )
            .jarvisTypeBoundary()
        }
    }

    private var pendingApprovalBanner: some View {
        let approvalText: String = {
            let base = JarvisSettingsLocalization.string(.approvalPending, language: language)
            if let name = controller.pendingApprovalName, !name.isEmpty {
                return "\(name) — \(base)"
            }
            return base
        }()
        return JarvisPanel {
            JarvisThemeVStack(alignment: .leading, spacing: .small) {
                JarvisStatusMark(kind: .caution, title: approvalText)
                    .accessibilityIdentifier("settings.deployments.pending")
                JarvisThemeHStack(spacing: .small) {
                    if canOpenActivity {
                        Button(JarvisSettingsCopy.openActivity) { onOpenActivity() }
                            .buttonStyle(JarvisDesignButtonStyle(.primary, isSmall: true))
                            .accessibilityIdentifier("settings.deployments.openActivity")
                    }
                    Button(JarvisSettingsCopy.refresh) {
                        Task {
                            await controller.refreshAll(
                                client: client,
                                bypassCaches: true,
                                onFailure: onFailure,
                                onRefreshSettings: onRefreshSettings
                            )
                        }
                    }
                    .buttonStyle(JarvisDesignButtonStyle(.standard, isSmall: true))
                    .disabled(controller.isLoading)
                    .accessibilityIdentifier("settings.deployments.refreshNow")
                }
            }
        }
    }
}

private struct JarvisDeploymentRequestPanel: View {
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.jarvisDesign) private var design
    @Bindable var controller: JarvisDeploymentsController
    let client: JarvisSettingsClient?
    let language: JarvisAppLanguage
    let readOnly: Bool
    let onFailure: (Error) -> Void
    let onRefreshSettings: () async -> Void

    @FocusState private var modelFocused: Bool
    @FocusState private var versionFocused: Bool
    @FocusState private var skuFocused: Bool
    @FocusState private var capacityFocused: Bool
    @FocusState private var upgradeFocused: Bool
    @FocusState private var filterFocused: Bool

    private func copy(_ key: JarvisSettingsLocalizationKey) -> String {
        JarvisSettingsLocalization.string(key, language: language)
    }

    private var showDetailed: Bool {
        controller.optionsUnavailable || controller.showDetailedOptions
    }

    private var capacityNote: String? {
        guard !controller.optionsUnavailable, let sku = controller.selectedCatalogSKU else { return nil }
        var parts: [String] = []
        if let min = sku.minCapacity, let max = sku.maxCapacity {
            parts.append("\(min) to \(max)")
        } else if let min = sku.minCapacity {
            parts.append("min \(min)")
        } else if let max = sku.maxCapacity {
            parts.append("max \(max)")
        }
        if let step = sku.capacityStep { parts.append("step \(step)") }
        if let available = sku.availableCapacity { parts.append("available \(available)") }
        if let quota = sku.quotaRemaining { parts.append("quota \(quota)") }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    private var informationalRegionText: String? {
        guard !controller.optionsUnavailable else { return nil }
        var parts: [String] = []
        if let region = controller.accountRegion, !region.isEmpty {
            parts.append("Account region: \(region)")
        }
        if let regions = controller.selectedCatalogSKU?.regions, !regions.isEmpty {
            parts.append("Available in: \(regions.joined(separator: ", "))")
        }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    var body: some View {
        JarvisSettingsGroupPanel(title: JarvisSettingsCopy.requestFoundryModel) {
            if controller.optionsUnavailable {
                Text(JarvisSettingsCopy.optionsUnavailable)
                    .font(JarvisFont.font(size: 12))
                    .foregroundStyle(design.palette.inkMuted)
                    .jarvisPadding(.horizontal, .large)
                    .jarvisPadding(.top, .medium)
            }
            JarvisSettingsRow(
                title: JarvisSettingsCopy.foundryModelName,
                trailingFills: true,
                showsDivider: controller.optionsUnavailable
            ) {
                JarvisSettingsTextEntry(
                    text: $controller.modelName,
                    placeholder: JarvisSettingsCopy.foundryModelPlaceholder,
                    identifier: "settings.deployment.quickModel",
                    focus: $modelFocused
                )
                .accessibilityLabel(JarvisSettingsCopy.foundryModelName)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .disabled(readOnly || controller.isSubmitting)
                .onChange(of: controller.modelName) { _, _ in
                    controller.errorMessage = nil
                    controller.scheduleFilteredDiscovery(client: client)
                }
            }

            if !controller.optionsUnavailable {
                discoverySummaryRow
                quickActionsRow
            }

            if showDetailed {
                detailedFieldsBox
            }
        }
    }

    @ViewBuilder private var discoverySummaryRow: some View {
        if controller.isDiscovering {
            JarvisLoadingView(title: JarvisSettingsCopy.loading, size: .inline)
                .jarvisPadding(.horizontal, .large)
                .jarvisPadding(.vertical, .small)
        } else if !controller.trimmedModelName.isEmpty, let match = controller.selectedCatalogModel {
            let skuNames = match.skus.map(\.sku).joined(separator: ", ")
            let summary = skuNames.isEmpty
                ? "\(match.model) · v\(match.version)"
                : "\(match.model) · v\(match.version) · \(skuNames)"
            JarvisThemeVStack(alignment: .leading, spacing: .xxSmall) {
                Text(summary)
                    .font(JarvisFont.font(size: 12, weight: .medium, mono: true))
                    .foregroundStyle(design.palette.ink)
                if let regionText = informationalRegionText {
                    Text(regionText)
                        .font(JarvisFont.font(size: 12))
                        .foregroundStyle(design.palette.inkMuted)
                    Text(JarvisSettingsCopy.configuredAccountNote)
                        .font(JarvisFont.font(size: 11.5))
                        .foregroundStyle(design.palette.inkFaint)
                }
            }
            .jarvisPadding(.horizontal, .large)
            .jarvisPadding(.vertical, .small)
        } else if let region = controller.accountRegion, !region.isEmpty {
            Text("Account region: \(region)")
                .font(JarvisFont.font(size: 12))
                .foregroundStyle(design.palette.inkMuted)
                .jarvisPadding(.horizontal, .large)
                .jarvisPadding(.vertical, .small)
        }
    }

    private var quickActionsRow: some View {
        JarvisThemeHStack(spacing: .small) {
            Button(JarvisSettingsCopy.requestModel) {
                modelFocused = false
                Task {
                    await controller.submitQuickRequest(
                        client: client,
                        readOnly: readOnly,
                        onFailure: onFailure,
                        onRefreshSettings: onRefreshSettings
                    )
                }
            }
            .buttonStyle(JarvisDesignButtonStyle(.primary, isSmall: true))
            .disabled(client == nil || readOnly || !controller.canSubmitQuickRequest)
            .accessibilityIdentifier("settings.deployment.requestQuick")

            Button(JarvisSettingsCopy.checkOptions) {
                modelFocused = false
                Task { await controller.runFilteredDiscovery(client: client) }
            }
            .buttonStyle(JarvisDesignButtonStyle(.standard, isSmall: true))
            .disabled(client == nil || controller.isDiscovering || !JarvisDeploymentOptionsLogic.validModelName(controller.trimmedModelName))
            .accessibilityIdentifier("settings.deployment.checkOptions")

            Spacer(minLength: 0)

            Button(controller.showDetailedOptions ? JarvisSettingsCopy.hideDetailedOptions : JarvisSettingsCopy.detailedOptions) {
                controller.showDetailedOptions.toggle()
                if controller.showDetailedOptions {
                    controller.applyDiscoveredDefaultsIfEmpty()
                }
            }
            .buttonStyle(JarvisDesignButtonStyle(.ghost, isSmall: true))
            .accessibilityIdentifier("settings.deployment.toggleDetailed")
        }
        .jarvisPadding(.horizontal, .large)
        .jarvisPadding(.vertical, .small)
    }

    private var detailedFieldsBox: some View {
        JarvisSettingsInPlaceBox {
            VStack(alignment: .leading, spacing: 0) {
                versionInputRow
                skuInputRow
                capacityInputRow
                optionalAdvancedRows
                JarvisThemeHStack(spacing: .small) {
                    Spacer(minLength: 0)
                    Button(copy(.requestDeployment)) {
                        versionFocused = false
                        skuFocused = false
                        capacityFocused = false
                        upgradeFocused = false
                        filterFocused = false
                        Task {
                            await controller.submitDetailedRequest(
                                client: client,
                                readOnly: readOnly,
                                onFailure: onFailure,
                                onRefreshSettings: onRefreshSettings
                            )
                        }
                    }
                    .buttonStyle(JarvisDesignButtonStyle(.primary, isSmall: true))
                    .disabled(client == nil || readOnly || controller.isSubmitting || controller.detailedRequestDraft == nil)
                    .accessibilityIdentifier("settings.deployment.requestDetailed")
                }
                .jarvisPadding(.horizontal, .large)
                .jarvisPadding(.vertical, .medium)
            }
        }
        .jarvisPadding(.horizontal, .medium)
        .jarvisPadding(.bottom, .medium)
    }

    @ViewBuilder private var versionInputRow: some View {
        let discoveredVersions = controller.discoveredModels.map(\.version)
        if !controller.optionsUnavailable, !discoveredVersions.isEmpty {
            let options = discoveredVersions.map { v in
                let isDefault = controller.discoveredModels.first(where: { $0.version == v })?.isDefaultVersion == true
                return JarvisSettingsDropdownRow.Option(id: v, title: isDefault ? "\(v) (default)" : v)
            }
            JarvisSettingsDropdownRow(
                title: copy(.deploymentVersion),
                options: options,
                selection: controller.version.isEmpty ? (discoveredVersions.first ?? "") : controller.version,
                isDisabled: readOnly || controller.isSubmitting,
                showsDivider: false,
                identifier: "settings.deployment.version"
            ) { controller.selectVersion($0, client: client) }
        } else {
            JarvisSettingsRow(title: copy(.deploymentVersion), trailingFills: true, showsDivider: false) {
                JarvisSettingsTextEntry(
                    text: $controller.version,
                    placeholder: "e.g. 2026-01-01",
                    identifier: "settings.deployment.version",
                    focus: $versionFocused
                )
                .accessibilityLabel(copy(.deploymentVersion))
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .disabled(readOnly || controller.isSubmitting)
            }
        }
    }

    @ViewBuilder private var skuInputRow: some View {
        let skus = controller.selectedCatalogModel?.skus ?? []
        if !controller.optionsUnavailable, !skus.isEmpty {
            let options = skus.map { JarvisSettingsDropdownRow.Option(id: $0.sku, title: $0.sku) }
            JarvisSettingsDropdownRow(
                title: copy(.deploymentSku),
                options: options,
                selection: controller.sku.isEmpty ? (skus.first?.sku ?? "") : controller.sku,
                isDisabled: readOnly || controller.isSubmitting,
                identifier: "settings.deployment.sku"
            ) { controller.selectSKU($0) }
        } else {
            JarvisSettingsRow(title: copy(.deploymentSku), trailingFills: true) {
                JarvisSettingsTextEntry(
                    text: $controller.sku,
                    placeholder: "e.g. GlobalStandard",
                    identifier: "settings.deployment.sku",
                    focus: $skuFocused
                )
                .accessibilityLabel(copy(.deploymentSku))
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .disabled(readOnly || controller.isSubmitting)
            }
        }
    }

    private var capacityInputRow: some View {
        JarvisSettingsRow(title: copy(.deploymentCapacity), note: capacityNote, trailingFills: true) {
            JarvisSettingsTextEntry(
                text: $controller.capacityText,
                placeholder: controller.selectedCatalogSKU?.defaultCapacity.map(String.init) ?? "10",
                identifier: "settings.deployment.capacity",
                focus: $capacityFocused
            )
            .accessibilityLabel(copy(.deploymentCapacity))
            .keyboardType(.numberPad)
            .disabled(readOnly || controller.isSubmitting)
        }
    }

    @ViewBuilder private var optionalAdvancedRows: some View {
        if !controller.optionsUnavailable {
            if let upgrades = controller.selectedCatalogSKU?.versionUpgradeOptions, !upgrades.isEmpty {
                let options = [JarvisSettingsDropdownRow.Option(id: "", title: JarvisSettingsLocalization.string(.providerDefault, language: language))]
                    + upgrades.map { JarvisSettingsDropdownRow.Option(id: $0, title: $0) }
                JarvisSettingsDropdownRow(
                    title: JarvisSettingsCopy.versionUpgradeOption,
                    options: options,
                    selection: controller.versionUpgradeOption,
                    isDisabled: readOnly || controller.isSubmitting,
                    identifier: "settings.deployment.versionUpgradeOption"
                ) { controller.versionUpgradeOption = $0 }
            }
            if controller.supportsContentFiltersForSelectedSKU, let filters = controller.availableContentFilters {
                let options = [JarvisSettingsDropdownRow.Option(id: "", title: JarvisSettingsLocalization.string(.providerDefault, language: language))]
                    + filters.map { JarvisSettingsDropdownRow.Option(id: $0, title: $0) }
                JarvisSettingsDropdownRow(
                    title: JarvisSettingsCopy.contentFilter,
                    options: options,
                    selection: controller.raiPolicyName,
                    isDisabled: readOnly || controller.isSubmitting,
                    identifier: "settings.deployment.raiPolicyName"
                ) { controller.raiPolicyName = $0 }
            }
        } else {
            JarvisSettingsNavRow(
                title: JarvisSettingsCopy.optionalSettings,
                showsChevron: false,
                identifier: "settings.deployment.legacyOptional"
            ) { controller.showLegacyOptionalFields.toggle() }
            if controller.showLegacyOptionalFields {
                JarvisSettingsRow(title: JarvisSettingsCopy.versionUpgradeOption, trailingFills: true) {
                    JarvisSettingsTextEntry(
                        text: $controller.versionUpgradeOption,
                        placeholder: "Optional",
                        identifier: "settings.deployment.versionUpgradeOption",
                        focus: $upgradeFocused
                    )
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .disabled(readOnly || controller.isSubmitting)
                }
                JarvisSettingsRow(title: JarvisSettingsCopy.contentFilter, trailingFills: true) {
                    JarvisSettingsTextEntry(
                        text: $controller.raiPolicyName,
                        placeholder: "Optional",
                        identifier: "settings.deployment.raiPolicyName",
                        focus: $filterFocused
                    )
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .disabled(readOnly || controller.isSubmitting)
                }
            }
        }
    }
}

private struct JarvisDeploymentListPanel: View {
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.jarvisDesign) private var design
    @Bindable var controller: JarvisDeploymentsController
    let client: JarvisSettingsClient?
    let language: JarvisAppLanguage
    let readOnly: Bool
    let onFailure: (Error) -> Void
    let onRefreshSettings: () async -> Void

    @State private var pendingRemovalName: String?

    private func copy(_ key: JarvisSettingsLocalizationKey) -> String {
        JarvisSettingsLocalization.string(key, language: language)
    }

    private var canRemoveFromCatalogue: Bool {
        if !controller.managedDeployments.isEmpty { return true }
        return controller.catalogue?.source == "arm"
    }

    var body: some View {
        JarvisSettingsGroupPanel(title: JarvisSettingsCopy.modelDeployments) {
            if controller.isLoading && controller.managedDeployments.isEmpty && controller.catalogue == nil {
                JarvisLoadingView(title: JarvisSettingsCopy.loading, size: .inline)
                    .jarvisPadding(.large)
            } else if !controller.managedDeployments.isEmpty {
                ForEach(Array(controller.managedDeployments.enumerated()), id: \.element.id) { index, deployment in
                    JarvisManagedDeploymentRow(
                        deployment: deployment,
                        controller: controller,
                        client: client,
                        language: language,
                        readOnly: readOnly,
                        showsDivider: index > 0,
                        pendingRemovalName: $pendingRemovalName,
                        onFailure: onFailure,
                        onRefreshSettings: onRefreshSettings
                    )
                }
            } else if let catalogue = controller.catalogue, !catalogue.deployments.isEmpty {
                ForEach(Array(catalogue.deployments.enumerated()), id: \.element.id) { index, deployment in
                    legacyCatalogueRow(deployment, showsDivider: index > 0)
                }
            } else {
                Text(copy(.noItems))
                    .font(JarvisFont.font(size: 13))
                    .foregroundStyle(design.palette.inkMuted)
                    .jarvisPadding(.large)
            }
        }
    }

    private func legacyCatalogueRow(_ deployment: JarvisModelDeployment, showsDivider: Bool) -> some View {
        let subtitle = "\(deployment.model) · \(deployment.version) · \(deployment.sku) · \(copy(.deploymentCapacity)) \(deployment.capacity)"
        return JarvisSettingsRow(title: deployment.name, note: subtitle, showsDivider: showsDivider) {
            if canRemoveFromCatalogue {
                JarvisIconButton(
                    title: "\(copy(.removeDeployment)) \(deployment.name)",
                    systemImage: "trash",
                    identifier: "settings.deployment.remove.\(deployment.name)",
                    isDisabled: readOnly || controller.busyDeploymentName != nil,
                    tint: JarvisStatusRole.failure.color
                ) { pendingRemovalName = deployment.name }
                .confirmationDialog(
                    copy(.removeDeploymentConfirm),
                    isPresented: Binding(
                        get: { pendingRemovalName == deployment.name },
                        set: { if !$0 { pendingRemovalName = nil } }
                    ),
                    titleVisibility: .visible
                ) {
                    Button(copy(.removeDeployment), role: .destructive) {
                        Task {
                            await controller.confirmRemoval(
                                named: deployment.name,
                                client: client,
                                readOnly: readOnly,
                                onFailure: onFailure,
                                onRefreshSettings: onRefreshSettings
                            )
                        }
                    }
                    Button(JarvisSettingsCopy.cancel, role: .cancel) {}
                } message: {
                    Text("\(deployment.name) — \(JarvisSettingsCopy.removeDeploymentMessage)")
                }
            }
        }
    }
}

private struct JarvisManagedDeploymentRow: View {
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.jarvisDesign) private var design
    let deployment: JarvisManagedDeployment
    @Bindable var controller: JarvisDeploymentsController
    let client: JarvisSettingsClient?
    let language: JarvisAppLanguage
    let readOnly: Bool
    let showsDivider: Bool
    @Binding var pendingRemovalName: String?
    let onFailure: (Error) -> Void
    let onRefreshSettings: () async -> Void

    @FocusState private var capacityFocused: Bool
    @FocusState private var versionFocused: Bool
    @FocusState private var upgradeFocused: Bool
    @FocusState private var filterFocused: Bool

    private func copy(_ key: JarvisSettingsLocalizationKey) -> String {
        JarvisSettingsLocalization.string(key, language: language)
    }

    private var statusKind: JarvisStatusKind {
        let lower = deployment.provisioningState.lowercased()
        if lower == "succeeded" { return .positive }
        if lower.contains("fail") || lower.contains("cancel") { return .critical }
        return .caution
    }

    private var metadataLine: String {
        var parts = [
            deployment.model,
            deployment.version,
            deployment.sku,
            "\(copy(.deploymentCapacity)) \(deployment.capacity)",
        ]
        if let upgrade = deployment.versionUpgradeOption, !upgrade.isEmpty {
            parts.append(upgrade)
        }
        if let policy = deployment.raiPolicyName, !policy.isEmpty {
            parts.append(policy)
        }
        return parts.joined(separator: " · ")
    }

    private var isEditing: Bool {
        controller.editingDeploymentName == deployment.name
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if showsDivider { JarvisDivider() }
            JarvisThemeVStack(alignment: .leading, spacing: .xSmall) {
                HStack(alignment: .center, spacing: theme.spacing.small) {
                    VStack(alignment: .leading, spacing: theme.spacing.xxSmall) {
                        Text(deployment.name)
                            .font(JarvisFont.font(size: 14, weight: .semibold, mono: true))
                            .foregroundStyle(design.palette.ink)
                        JarvisStatusMark(kind: statusKind, title: deployment.provisioningState)
                    }
                    Spacer(minLength: 0)
                    if !deployment.editableFieldSet.isEmpty, !readOnly {
                        Button(isEditing ? JarvisSettingsCopy.cancel : JarvisSettingsCopy.editDeployment) {
                            controller.beginEditing(deployment)
                        }
                        .buttonStyle(JarvisDesignButtonStyle(.ghost, isSmall: true))
                        .disabled(controller.busyDeploymentName != nil)
                        .accessibilityIdentifier("settings.deployment.edit.\(deployment.name)")
                    }
                    JarvisIconButton(
                        title: "\(copy(.removeDeployment)) \(deployment.name)",
                        systemImage: "trash",
                        identifier: "settings.deployment.remove.\(deployment.name)",
                        isDisabled: readOnly || controller.busyDeploymentName != nil,
                        tint: JarvisStatusRole.failure.color
                    ) { pendingRemovalName = deployment.name }
                    .confirmationDialog(
                        copy(.removeDeploymentConfirm),
                        isPresented: Binding(
                            get: { pendingRemovalName == deployment.name },
                            set: { if !$0 { pendingRemovalName = nil } }
                        ),
                        titleVisibility: .visible
                    ) {
                        Button(copy(.removeDeployment), role: .destructive) {
                            Task {
                                await controller.confirmRemoval(
                                    named: deployment.name,
                                    client: client,
                                    readOnly: readOnly,
                                    onFailure: onFailure,
                                    onRefreshSettings: onRefreshSettings
                                )
                            }
                        }
                        Button(JarvisSettingsCopy.cancel, role: .cancel) {}
                    } message: {
                        Text("\(deployment.name) — \(JarvisSettingsCopy.removeDeploymentMessage)")
                    }
                }
                Text(metadataLine)
                    .font(JarvisFont.font(size: 12))
                    .foregroundStyle(design.palette.inkMuted)
            }
            .jarvisPadding(.horizontal, .large)
            .jarvisPadding(.vertical, .medium)

            if isEditing {
                inlineEditor
            }
        }
    }

    private var discoveredUpgradeOptionsForDeployment: [String] {
        guard let models = controller.baseOptions?.models else { return [] }
        let matchingModel = models.first {
            $0.model.caseInsensitiveCompare(deployment.model) == .orderedSame && $0.version == deployment.version
        } ?? models.first {
            $0.model.caseInsensitiveCompare(deployment.model) == .orderedSame
        }
        return matchingModel?.skus.first(where: { $0.sku == deployment.sku })?.versionUpgradeOptions ?? []
    }

    private var inlineEditor: some View {
        let allowed = deployment.editableFieldSet
        return JarvisSettingsInPlaceBox {
            VStack(alignment: .leading, spacing: 0) {
                if allowed.contains(.capacity) {
                    JarvisSettingsRow(title: copy(.deploymentCapacity), trailingFills: true, showsDivider: false) {
                        JarvisSettingsTextEntry(
                            text: $controller.editCapacityText,
                            placeholder: String(deployment.capacity),
                            identifier: "settings.deployment.edit.capacity",
                            focus: $capacityFocused
                        )
                        .accessibilityLabel(copy(.deploymentCapacity))
                        .keyboardType(.numberPad)
                        .disabled(controller.busyDeploymentName != nil)
                    }
                }
                if allowed.contains(.version) {
                    JarvisSettingsRow(title: copy(.deploymentVersion), trailingFills: true, showsDivider: allowed.contains(.capacity)) {
                        JarvisSettingsTextEntry(
                            text: $controller.editVersion,
                            placeholder: deployment.version,
                            identifier: "settings.deployment.edit.version",
                            focus: $versionFocused
                        )
                        .accessibilityLabel(copy(.deploymentVersion))
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .disabled(controller.busyDeploymentName != nil)
                    }
                }
                if allowed.contains(.versionUpgradeOption) {
                    let upgrades = discoveredUpgradeOptionsForDeployment
                    if !upgrades.isEmpty {
                        let options = upgrades.map { JarvisSettingsDropdownRow.Option(id: $0, title: $0) }
                        JarvisSettingsDropdownRow(
                            title: JarvisSettingsCopy.versionUpgradeOption,
                            options: options,
                            selection: controller.editVersionUpgradeOption,
                            isDisabled: controller.busyDeploymentName != nil,
                            identifier: "settings.deployment.edit.versionUpgradeOption"
                        ) { controller.editVersionUpgradeOption = $0 }
                    } else {
                        JarvisSettingsRow(title: JarvisSettingsCopy.versionUpgradeOption, trailingFills: true) {
                            JarvisSettingsTextEntry(
                                text: $controller.editVersionUpgradeOption,
                                placeholder: deployment.versionUpgradeOption ?? "",
                                identifier: "settings.deployment.edit.versionUpgradeOption",
                                focus: $upgradeFocused
                            )
                            .accessibilityLabel(JarvisSettingsCopy.versionUpgradeOption)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .disabled(controller.busyDeploymentName != nil)
                        }
                    }
                }
                if allowed.contains(.raiPolicyName) {
                    if let filters = controller.availableContentFilters, !filters.isEmpty {
                        let options = filters.map { JarvisSettingsDropdownRow.Option(id: $0, title: $0) }
                        JarvisSettingsDropdownRow(
                            title: JarvisSettingsCopy.contentFilter,
                            options: options,
                            selection: controller.editRaiPolicyName,
                            isDisabled: controller.busyDeploymentName != nil,
                            identifier: "settings.deployment.edit.raiPolicyName"
                        ) { controller.editRaiPolicyName = $0 }
                    } else {
                        JarvisSettingsRow(title: JarvisSettingsCopy.contentFilter, trailingFills: true) {
                            JarvisSettingsTextEntry(
                                text: $controller.editRaiPolicyName,
                                placeholder: deployment.raiPolicyName ?? "",
                                identifier: "settings.deployment.edit.raiPolicyName",
                                focus: $filterFocused
                            )
                            .accessibilityLabel(JarvisSettingsCopy.contentFilter)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .disabled(controller.busyDeploymentName != nil)
                        }
                    }
                }
                JarvisThemeHStack(spacing: .small) {
                    Spacer(minLength: 0)
                    Button(JarvisSettingsCopy.requestUpdate) {
                        capacityFocused = false
                        versionFocused = false
                        upgradeFocused = false
                        filterFocused = false
                        Task {
                            await controller.submitEdit(
                                for: deployment,
                                client: client,
                                readOnly: readOnly,
                                onFailure: onFailure,
                                onRefreshSettings: onRefreshSettings
                            )
                        }
                    }
                    .buttonStyle(JarvisDesignButtonStyle(.primary, isSmall: true))
                    .disabled(client == nil || readOnly || controller.busyDeploymentName != nil
                              || controller.validatedPatch(for: deployment) == nil)
                    .accessibilityIdentifier("settings.deployment.edit.submit")
                }
                .jarvisPadding(.horizontal, .large)
                .jarvisPadding(.vertical, .medium)
            }
        }
        .jarvisPadding(.horizontal, .medium)
        .jarvisPadding(.bottom, .medium)
    }
}

/// Standalone Deployments view retained for view-type compatibility; removal is guarded by confirmation (#2537).
struct JarvisDeploymentsSettingsView: View {
    @Environment(\.jarvisTheme) private var theme
    let client: JarvisSettingsClient?
    let language: JarvisAppLanguage
    let readOnly: Bool
    let onFailure: (Error) -> Void

    @State private var catalogue: JarvisModelCatalogue?
    @State private var loadGeneration = 0
    @State private var loading = true
    @State private var removing: String?
    @State private var pendingRemoval: JarvisModelDeployment?
    @State private var error: String?
    @State private var notice: String?

    private func copy(_ key: JarvisSettingsLocalizationKey) -> String {
        JarvisSettingsLocalization.string(key, language: language)
    }

    var body: some View {
        JarvisList {
            if let error {
                Text(error).foregroundStyle(JarvisStatusRole.failure.color)
            }
            if let notice {
                Text(notice).foregroundStyle(JarvisTextTone.secondary.style)
            }
            if loading && catalogue == nil {
                JarvisLoadingPlaceholder(shape: .rows(3), label: copy(.loading))
            } else if let catalogue {
                if catalogue.deployments.isEmpty {
                    Text(copy(.noItems)).foregroundStyle(JarvisTextTone.secondary.style)
                }
                ForEach(catalogue.deployments) { deployment in
                    VStack(alignment: .leading, spacing: theme.spacing.medium / 2) {
                        HStack {
                            Text(deployment.name)
                                .font(JarvisFont.font(.body, weight: .medium))
                            Spacer()
                            if catalogue.source == "arm" {
                                JarvisIconButton(
                                    title: "\(copy(.removeDeployment)) \(deployment.name)",
                                    systemImage: "trash",
                                    identifier: "settings.deployment.remove",
                                    isDisabled: readOnly || removing != nil,
                                    tint: JarvisStatusRole.failure.color
                                ) { pendingRemoval = deployment }
                                .accessibilityHint(readOnly ? copy(.readOnly) : "")
                                .confirmationDialog(
                                    copy(.removeDeploymentConfirm),
                                    isPresented: Binding(
                                        get: { pendingRemoval?.id == deployment.id },
                                        set: { if !$0 { pendingRemoval = nil } }
                                    ),
                                    titleVisibility: .visible
                                ) {
                                    Button(copy(.removeDeployment), role: .destructive) {
                                        Task { await remove(deployment) }
                                    }
                                    Button(JarvisSettingsCopy.cancel, role: .cancel) {}
                                } message: {
                                    Text("\(deployment.name) — \(JarvisSettingsCopy.removeDeploymentMessage)")
                                }
                            }
                        }
                        Text("\(deployment.model) · \(deployment.version) · \(deployment.sku)")
                            .font(JarvisFont.font(.bodySmall))
                            .foregroundStyle(JarvisTextTone.secondary.style)
                        Text("\(copy(.deploymentCapacity)): \(deployment.capacity)")
                            .font(JarvisFont.font(.bodySmall))
                            .foregroundStyle(JarvisTextTone.secondary.style)
                        if !deployment.capabilities.isEmpty {
                            Text(deployment.capabilities.joined(separator: " · "))
                                .font(JarvisFont.font(.bodySmall))
                                .foregroundStyle(JarvisTextTone.secondary.style)
                        }
                    }
                    .frame(minHeight: JarvisSettingsMetrics.rowMinimumHeight)
                }
                if error != nil {
                    JarvisLabelledButton(
                        title: copy(.retry),
                        isDisabled: loading || removing != nil
                    ) { Task { await load(force: true) } }
                }
            } else {
                JarvisLabelledButton(title: copy(.retry), isDisabled: loading) { Task { await load(force: true) } }
            }
        }
        .listStyle(.insetGrouped)
        .jarvisPageBackground()
        .jarvisPushedPage(title: copy(.deploymentsRow))
        .refreshable { await load(force: true) }
        .task {
            if catalogue == nil { await load() }
        }
        .onDisappear { loadGeneration += 1; loading = false }
    }

    private func load(force: Bool = true) async {
        guard removing == nil else { return }
        loadGeneration += 1
        let generation = loadGeneration
        defer { if loadGeneration == generation { loading = false } }
        guard let client else {
            error = copy(.unavailable)
            loading = false
            return
        }
        loading = true
        if force {
            await JarvisAppCache.invalidate(.settings, scope: "deployments")
        }
        let repository: JarvisRepository<JarvisModelCatalogue> = await JarvisAppCache.repository(.settings, scope: "deployments") { _ in
            .modified(try await client.loadModels(), validator: nil)
        }
        guard !Task.isCancelled, loadGeneration == generation else { return }
        for await update in repository.updates(force: force) {
            guard !Task.isCancelled, loadGeneration == generation else { return }
            switch update {
            case .cached(let fresh, _), .fresh(let fresh):
                catalogue = fresh
                error = nil
            case .refreshing: break
            case .failed(let failure, _):
                error = copy(.loadFailed)
                onFailure(failure)
            }
        }
        loading = false
    }

    private func remove(_ deployment: JarvisModelDeployment) async {
        guard let client, !readOnly, removing == nil else { return }
        loadGeneration += 1
        let generation = loadGeneration
        loading = false
        removing = deployment.name
        defer { removing = nil }
        error = nil
        notice = nil
        do {
            let result = try await client.removeDeployment(named: deployment.name)
            if result.isPendingApproval {
                notice = copy(.approvalPending)
            } else {
                await JarvisAppCache.invalidate(.settings, scope: "deployments")
                let fresh = try await client.loadModels()
                guard !Task.isCancelled, loadGeneration == generation else { return }
                catalogue = fresh
            }
        } catch {
            self.error = JarvisDeploymentsController.displayMessage(for: error)
            onFailure(error)
        }
        removing = nil
    }
}

/// Standalone legacy detailed deployment view retained for view-type compatibility.
struct JarvisNewDeploymentView: View {
    let client: JarvisSettingsClient?
    let language: JarvisAppLanguage
    let readOnly: Bool
    let onFailure: (Error) -> Void

    @Environment(\.dismiss) private var dismiss
    @State private var model = ""
    @State private var version = ""
    @State private var sku = ""
    @State private var capacity = ""
    @State private var saving = false
    @State private var submitted = false
    @State private var error: String?
    @State private var notice: String?

    private func copy(_ key: JarvisSettingsLocalizationKey) -> String {
        JarvisSettingsLocalization.string(key, language: language)
    }

    private var capacityValue: Int? {
        Int(capacity)
    }

    private var validDraft: Bool {
        guard let capacityValue else { return false }
        return JarvisSettingsLogic.validDeploymentInput(
            model: model,
            version: version,
            sku: sku,
            capacity: capacityValue
        )
    }

    var body: some View {
        JarvisForm {
            if let error {
                Text(error).foregroundStyle(JarvisStatusRole.failure.color)
            }
            if let notice {
                Text(notice).foregroundStyle(JarvisTextTone.secondary.style)
            }
            JarvisSettingsTextField(title: copy(.deploymentModel), text: $model,
                                    identifier: "settings.deployment.model")
                .disabled(readOnly || saving || submitted)
            JarvisSettingsTextField(title: copy(.deploymentVersion), text: $version,
                                    identifier: "settings.deployment.version")
                .disabled(readOnly || saving || submitted)
            JarvisSettingsTextField(title: copy(.deploymentSku), text: $sku,
                                    identifier: "settings.deployment.sku")
                .disabled(readOnly || saving || submitted)
            JarvisSettingsTextField(title: copy(.deploymentCapacity), text: $capacity,
                                    identifier: "settings.deployment.capacity", keyboard: .numberPad)
                .disabled(readOnly || saving || submitted)
        }
        .jarvisPushedPage(title: copy(.addDeployment)) {
            JarvisSheetConfirmButton(
                title: copy(.requestDeployment),
                isWorking: saving,
                isDisabled: client == nil || readOnly || submitted || !validDraft
            ) { Task { await requestDeployment() } }
            .accessibilityHint(client == nil ? copy(.unavailable) : (readOnly ? copy(.readOnly) : ""))
        }
        .onChange(of: model) { _, _ in error = nil; notice = nil }
        .onChange(of: version) { _, _ in error = nil; notice = nil }
        .onChange(of: sku) { _, _ in error = nil; notice = nil }
        .onChange(of: capacity) { _, _ in error = nil; notice = nil }
    }

    private func requestDeployment() async {
        guard let client, validDraft, !readOnly, !saving, !submitted, let capacityValue else { return }
        saving = true
        error = nil
        notice = nil
        do {
            let result = try await client.requestDeployment(
                model: model,
                version: version,
                sku: sku,
                capacity: capacityValue
            )
            if result.isPendingApproval {
                submitted = true
                notice = copy(.approvalPending)
            } else {
                await JarvisAppCache.invalidate(.settings, scope: "deployments")
                dismiss()
            }
        } catch {
            self.error = JarvisDeploymentsController.displayMessage(for: error)
            onFailure(error)
        }
        saving = false
    }
}
