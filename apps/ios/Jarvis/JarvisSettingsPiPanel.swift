import JarvisCore
import SwiftUI

/// Dedicated PI model and reasoning selector panel in Settings > Models.
/// Clearly separated from legacy Chat role settings; displays the verified server assignment separately from staged
/// draft choices and saves only on explicit user action.
struct JarvisSettingsPiPanel: View {
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    let model: JarvisPiSettingsModel
    let language: JarvisAppLanguage
    var readOnlyOverride = false

    private var effectiveReadOnly: Bool {
        model.readOnly || readOnlyOverride
    }

    private var isInteractionDisabled: Bool {
        effectiveReadOnly || model.isSaving || model.needsRefresh
    }

    private var canExplicitlySave: Bool {
        !effectiveReadOnly && model.canSave
    }

    private func copy(_ key: JarvisSettingsLocalizationKey) -> String {
        JarvisSettingsLocalization.string(key, language: language)
    }

    private func effortTitle(_ effort: String) -> String {
        jarvisSettingsOptionTitle(effort, language: language)
    }

    var body: some View {
        JarvisSettingsGroupPanel(
            title: copy(.piSectionTitle),
            note: copy(.piSectionNote)
        ) {
            if let saved = model.saved {
                loadedContent(saved)
            } else {
                unloadedContent
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("settings.pi.panel")
    }

    @ViewBuilder
    private var unloadedContent: some View {
        switch model.loadState {
        case .idle, .loading:
            JarvisLoadingView(title: copy(.piLoading), size: .inline)
                .jarvisPadding(.large)
                .accessibilityIdentifier("settings.pi.loading")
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
                .accessibilityIdentifier("settings.pi.refresh")
            }
            .jarvisPadding(.large)
            .accessibilityIdentifier("settings.pi.unavailable")
        case .denied:
            JarvisThemeVStack(alignment: .leading, spacing: .xSmall) {
                JarvisStatusMark(kind: .caution, title: copy(.notOwner))
            }
            .jarvisPadding(.large)
            .accessibilityIdentifier("settings.pi.denied")
        case .failed(let error):
            JarvisThemeVStack(alignment: .leading, spacing: .small) {
                JarvisStatusMark(kind: .critical, title: failureMessage(error))
                Button(JarvisSettingsCopy.retry) {
                    Task { await model.load(force: true) }
                }
                .buttonStyle(JarvisDesignButtonStyle(.standard, isSmall: true))
                .disabled(model.isLoading)
                .accessibilityIdentifier("settings.pi.retry")
            }
            .jarvisPadding(.large)
            .accessibilityIdentifier("settings.pi.failed")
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
            Text("\(saved.model) · \(effortTitle(saved.reasoningEffort))")
                .font(JarvisFont.font(size: 12, weight: .medium, mono: true))
                .foregroundStyle(design.palette.ink)
                .lineLimit(2)
                .multilineTextAlignment(.trailing)
                .accessibilityIdentifier("settings.pi.verified")
        }

        let modelOptions = model.availableModels.map {
            JarvisSettingsDropdownRow.Option(id: $0, title: $0)
        }
        JarvisSettingsDropdownRow(
            title: copy(.piModel),
            note: modelOptions.isEmpty ? copy(.piNoModelsAvailable) : nil,
            options: modelOptions,
            selection: model.stagedModel,
            isUnsaved: model.isModelStaged,
            isDisabled: isInteractionDisabled || modelOptions.isEmpty,
            identifier: "settings.pi.model"
        ) { selected in
            model.selectModel(selected)
        }

        reasoningSelector

        actionFooter
    }

    @ViewBuilder
    private var reasoningSelector: some View {
        let efforts = model.availableReasoningEfforts
        let labelled = efforts.map { (value: $0, title: effortTitle($0)) }
        if labelled.isEmpty {
            JarvisSettingsRow(
                title: copy(.piReasoning),
                note: copy(.piNoReasoningAvailable),
                isUnsaved: model.isReasoningStaged
            ) {
                Text("—")
                    .font(JarvisFont.font(size: 13, weight: .medium))
                    .foregroundStyle(design.palette.inkMuted)
                    .accessibilityIdentifier("settings.pi.reasoning.empty")
            }
        } else if labelled.count <= 4 && labelled.allSatisfy({ $0.title.count <= 12 }) {
            JarvisSettingsChoiceRow(
                title: copy(.piReasoning),
                note: copy(.piReasoningNote),
                options: labelled,
                selection: model.stagedReasoningEffort,
                isUnsaved: model.isReasoningStaged,
                isDisabled: isInteractionDisabled,
                identifier: "settings.pi.reasoning"
            ) { selected in
                model.selectReasoningEffort(selected)
            }
        } else {
            JarvisSettingsDropdownRow(
                title: copy(.piReasoning),
                note: copy(.piReasoningNote),
                options: labelled.map { JarvisSettingsDropdownRow.Option(id: $0.value, title: $0.title) },
                selection: model.stagedReasoningEffort,
                isUnsaved: model.isReasoningStaged,
                isDisabled: isInteractionDisabled,
                identifier: "settings.pi.reasoning"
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
                    .accessibilityIdentifier("settings.pi.saving")
            } else if let status = footerStatus {
                JarvisStatusMark(kind: status.kind, title: status.title)
                    .accessibilityIdentifier("settings.pi.status")
            }

            JarvisThemeHStack(spacing: .small) {
                Button(copy(.piSaveAction)) {
                    Task { await model.save() }
                }
                .buttonStyle(JarvisDesignButtonStyle(.primary, isSmall: true))
                .disabled(!canExplicitlySave)
                .accessibilityIdentifier("settings.pi.save")

                if model.hasStagedChanges && !model.isSaving && !model.needsRefresh && !effectiveReadOnly {
                    Button(JarvisSettingsCopy.reset) {
                        model.discardStagedChanges()
                    }
                    .buttonStyle(JarvisDesignButtonStyle(.ghost, isSmall: true))
                    .accessibilityIdentifier("settings.pi.reset")
                }

                if (model.needsRefresh || model.refreshError != nil) && !model.isSaving {
                    Button(JarvisSettingsCopy.refresh) {
                        Task { await model.load(force: true) }
                    }
                    .buttonStyle(JarvisDesignButtonStyle(.standard, isSmall: true))
                    .disabled(model.isLoading)
                    .accessibilityIdentifier("settings.pi.refresh")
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
