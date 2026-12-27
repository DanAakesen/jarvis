import JarvisCore
import SwiftUI

/// Dedicated PI model and reasoning selector panel in Settings > Models.
/// Clearly separated from legacy Chat role settings; displays the verified server assignment separately from staged
/// draft choices and saves only on explicit user action.
struct JarvisSettingsPiPanel: View {
    /// The selection this panel edits: the Foundry agent behind Chat, or PI's own model on its direct route.
    enum Role: Equatable {
        /// Only a confirmed shared assignment includes proactive checks.
        case agent(shared: Bool)
        case background
    }

    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    let model: JarvisPiSettingsModel
    let language: JarvisAppLanguage
    var readOnlyOverride = false
    var role: Role = .agent(shared: false)

    private var effectiveReadOnly: Bool {
        model.readOnly || readOnlyOverride
    }

    private var isInteractionDisabled: Bool {
        effectiveReadOnly || model.isSaving || model.needsRefresh
    }

    private var canExplicitlySave: Bool {
        !effectiveReadOnly && model.canSave
    }

    /// An unreadable background assignment cannot establish that PI shares Chat.
    private var name: String {
        JarvisSettingsLocalization.string(role == .agent(shared: false) ? .roleChat : .piSectionTitle, language: language)
    }

    private var noteKey: JarvisSettingsLocalizationKey {
        switch role {
        case .agent(let shared): shared ? .piSectionNote : .piChatNote
        case .background: .piBackgroundNote
        }
    }

    private var prefix: String {
        role == .background ? "settings.piBackground" : "settings.pi"
    }

    private func copy(_ key: JarvisSettingsLocalizationKey) -> String {
        JarvisSettingsLocalization.string(key, language: language).replacingOccurrences(of: "%@", with: name)
    }

    private func effortTitle(_ effort: String) -> String {
        jarvisSettingsOptionTitle(effort, language: language)
    }

    var body: some View {
        // After a rollback PI's own selection is gone; only a change dropped with it is worth saying.
        if role == .background && model.sharesChatAssignment && model.droppedStagedChange {
            JarvisStatusMark(kind: .caution, title: copy(.piDroppedChange))
                .fixedSize(horizontal: false, vertical: true)
                .jarvisPadding(.horizontal, .xSmall)
                .accessibilityIdentifier("\(prefix).dropped")
        } else {
            JarvisSettingsGroupPanel(
                title: name,
                note: role == .background && model.saved == nil ? "Could not verify which model runs proactive checks." : copy(noteKey)
            ) {
                if let saved = model.saved {
                    loadedContent(saved)
                } else {
                    unloadedContent
                }
            }
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("\(prefix).panel")
        }
    }

    @ViewBuilder
    private var unloadedContent: some View {
        switch model.loadState {
        case .idle, .loading:
            JarvisLoadingView(title: copy(.piLoading), size: .inline)
                .jarvisPadding(.large)
                .accessibilityIdentifier("\(prefix).loading")
        case .unsupported:
            JarvisThemeVStack(alignment: .leading, spacing: .small) {
                JarvisStatusMark(kind: .neutral, title: copy(.piUnavailableTitle))
                Text(copy(.piUnavailableNote))
                    .font(JarvisFont.font(size: 12))
                    .foregroundStyle(design.palette.inkMuted)
                    .fixedSize(horizontal: false, vertical: true)
                Button(JarvisSettingsCopy.refresh) {
                    Task { await model.load(force: true) }
                }
                .buttonStyle(JarvisDesignButtonStyle(.standard, isSmall: true))
                .disabled(model.isLoading)
                .accessibilityIdentifier("\(prefix).refresh")
            }
            .jarvisPadding(.large)
            .accessibilityIdentifier("\(prefix).unavailable")
        case .denied:
            JarvisThemeVStack(alignment: .leading, spacing: .xSmall) {
                JarvisStatusMark(kind: .caution, title: copy(.notOwner))
            }
            .jarvisPadding(.large)
            .accessibilityIdentifier("\(prefix).denied")
        case .failed(let error):
            JarvisThemeVStack(alignment: .leading, spacing: .small) {
                JarvisStatusMark(kind: .critical, title: failureMessage(error))
                Button(JarvisSettingsCopy.retry) {
                    Task { await model.load(force: true) }
                }
                .buttonStyle(JarvisDesignButtonStyle(.standard, isSmall: true))
                .disabled(model.isLoading)
                .accessibilityIdentifier("\(prefix).retry")
            }
            .jarvisPadding(.large)
            .accessibilityIdentifier("\(prefix).failed")
        case .loaded:
            JarvisLoadingView(title: copy(.piLoading), size: .inline)
                .jarvisPadding(.large)
        }
    }

    @ViewBuilder
    private func loadedContent(_ saved: JarvisPiSettingsResponse) -> some View {
        JarvisSettingsRow(
            title: copy(model.isShowingLastKnownAssignment ? .piLastKnownAssignment : .piVerifiedAssignment),
            note: copy(model.isShowingLastKnownAssignment ? .piLastKnownNote : .piVerifiedNote),
            showsDivider: false
        ) {
            Text(saved.model.isEmpty ? copy(.piNotChosen) : "\(saved.model) · \(effortTitle(saved.reasoningEffort))")
                .font(JarvisFont.font(size: 12, weight: .medium, mono: true))
                .foregroundStyle(design.palette.ink)
                .lineLimit(2)
                .multilineTextAlignment(.trailing)
                .accessibilityIdentifier("\(prefix).verified")
        }

        let modelOptions = model.availableModels.map {
            JarvisSettingsDropdownRow.Option(id: $0, title: $0)
        }
        JarvisSettingsDropdownRow(
            title: copy(.piModel),
            note: modelOptions.isEmpty ? copy(.piNoModelsAvailable) : nil,
            options: modelOptions,
            selection: model.stagedModel,
            placeholder: copy(.piChooseModel),
            isUnsaved: model.isModelStaged,
            isDisabled: isInteractionDisabled || modelOptions.isEmpty,
            identifier: "\(prefix).model"
        ) { selected in
            model.selectModel(selected)
        }

        reasoningSelector

        if let health = saved.health {
            JarvisSettingsRow(
                title: copy(.piHealthTitle),
                note: JarvisPiSettingsLogic.healthDescription(health, hasModel: !saved.model.isEmpty, language: language)
            ) {
                JarvisStatusMark(
                    kind: health.status == "degraded" ? .caution : .neutral,
                    title: copy(healthStatusKey(health.status))
                )
                .accessibilityIdentifier("\(prefix).health")
            }
        }

        actionFooter
    }

    private func healthStatusKey(_ status: String) -> JarvisSettingsLocalizationKey {
        switch status {
        case "ok": .piHealthStatusOk
        case "degraded": .piHealthStatusDegraded
        case "unknown": .piHealthStatusUnknown
        default: .piHealthStatusOff
        }
    }

    @ViewBuilder
    private var reasoningSelector: some View {
        let efforts = model.availableReasoningEfforts
        let labelled = efforts.map { (value: $0, title: effortTitle($0)) }
        if labelled.isEmpty {
            JarvisSettingsRow(
                title: copy(.piReasoning),
                note: copy(model.stagedModel.isEmpty ? .piChooseModelFirst : .piNoReasoningAvailable),
                isUnsaved: model.isReasoningStaged
            ) {
                Text("—")
                    .font(JarvisFont.font(size: 13, weight: .medium))
                    .foregroundStyle(design.palette.inkMuted)
                    .accessibilityIdentifier("\(prefix).reasoning.empty")
            }
        } else if labelled.count <= 4 && labelled.allSatisfy({ $0.title.count <= 12 }) {
            JarvisSettingsChoiceRow(
                title: copy(.piReasoning),
                note: copy(.piReasoningNote),
                options: labelled,
                selection: model.stagedReasoningEffort,
                isUnsaved: model.isReasoningStaged,
                isDisabled: isInteractionDisabled,
                identifier: "\(prefix).reasoning"
            ) { selected in
                model.selectReasoningEffort(selected)
            }
        } else {
            JarvisSettingsDropdownRow(
                title: copy(.piReasoning),
                note: copy(.piReasoningNote),
                options: labelled.map { JarvisSettingsDropdownRow.Option(id: $0.value, title: $0.title) },
                selection: model.stagedReasoningEffort,
                placeholder: copy(.piChooseEffort),
                isUnsaved: model.isReasoningStaged,
                isDisabled: isInteractionDisabled,
                identifier: "\(prefix).reasoning"
            ) { selected in
                model.selectReasoningEffort(selected)
            }
        }
    }

    @ViewBuilder
    private var actionFooter: some View {
        JarvisThemeVStack(alignment: .leading, spacing: .small) {
            if model.isSaving {
                JarvisLoadingView(title: copy(.saving), size: .inline)
                    .accessibilityIdentifier("\(prefix).saving")
            } else if let status = footerStatus {
                JarvisStatusMark(kind: status.kind, title: status.title)
                    .accessibilityIdentifier("\(prefix).status")
            }

            JarvisThemeHStack(spacing: .small) {
                Button(copy(.piSaveAction)) {
                    Task { await model.save() }
                }
                .buttonStyle(JarvisDesignButtonStyle(.primary, isSmall: true))
                .disabled(!canExplicitlySave)
                .accessibilityIdentifier("\(prefix).save")

                if model.hasStagedChanges && !model.isSaving && !model.needsRefresh && !effectiveReadOnly {
                    Button(JarvisSettingsCopy.reset) {
                        model.discardStagedChanges()
                    }
                    .buttonStyle(JarvisDesignButtonStyle(.ghost, isSmall: true))
                    .accessibilityIdentifier("\(prefix).reset")
                }

                if (model.needsRefresh || model.refreshError != nil) && !model.isSaving {
                    Button(JarvisSettingsCopy.refresh) {
                        Task { await model.load(force: true) }
                    }
                    .buttonStyle(JarvisDesignButtonStyle(.standard, isSmall: true))
                    .disabled(model.isLoading)
                    .accessibilityIdentifier("\(prefix).refresh")
                }
            }
        }
        .padding(.horizontal, theme.spacing.large)
        .padding(.vertical, theme.spacing.small)
        .frame(maxWidth: .infinity, alignment: .leading)
        .overlay(alignment: .top) { JarvisDivider() }
    }

    private var footerStatus: (kind: JarvisStatusKind, title: String)? {
        if effectiveReadOnly {
            return (.caution, copy(.readOnly))
        }
        switch model.saveOutcome {
        case .conflictRefreshFailed:
            return (.critical, copy(.piConflictRefreshFailed))
        case .unknownEffectUnverified:
            return (.critical, copy(.piUnknownEffectUnverified))
        default:
            break
        }
        if model.refreshError != nil {
            return (.caution, copy(.piRefreshFailed))
        }
        switch model.saveOutcome {
        case .saved(let date):
            let time = date.formatted(date: .omitted, time: .shortened)
            return (.positive, "\(copy(.saved)) · \(time)")
        case .confirmedByReadback:
            return (.positive, copy(.piConfirmedByReadback))
        case .conflictRefreshed(let alreadyMatches):
            return (.caution, copy(alreadyMatches ? .piConflictAlreadyMatches : .piConflictRefreshed))
        case .conflictRefreshFailed:
            return (.critical, copy(.piConflictRefreshFailed))
        case .reconciledDifferentAfterUnknownEffect:
            return (.caution, copy(.piReconciledDifferent))
        case .notAppliedAfterUnknownEffect:
            return (.caution, copy(.piNotAppliedAfterInterruption))
        case .unknownEffectUnverified:
            return (.critical, copy(.piUnknownEffectUnverified))
        case .rejected(let serverMessage):
            return (.critical, serverMessage ?? copy(.piSaveRejected))
        case .unsupported:
            return (.caution, copy(.piUnavailableTitle))
        case .readOnly:
            return (.caution, copy(.readOnly))
        case .none:
            if model.hasStagedChanges {
                return (.caution, copy(.piStagedHint))
            }
            return nil
        }
    }

    private func failureMessage(_ error: JarvisSettingsClientError) -> String {
        if let serverMessage = error.serverMessage {
            return serverMessage
        }
        switch error {
        case .offline: return copy(.offline)
        case .timedOut, .unavailable, .httpStatus(429): return copy(.unavailable)
        case .signInRequired, .notOwner: return copy(.notOwner)
        default: return copy(.loadFailed)
        }
    }
}
