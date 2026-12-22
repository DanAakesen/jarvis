import JarvisCore
import SwiftUI

/// One draft and one revision for all editable sections. A failed write keeps the draft.
struct JarvisProactiveInlineSettings<Review: View>: View {
    private var instructionsEditorMinimumHeight: CGFloat { 128 }

    let client: JarvisProactiveClient?
    let language: JarvisAppLanguage
    let status: JarvisProactiveStatus?
    let sourceLine: (JarvisProactiveSourceStatus) -> String
    let onSaved: () -> Void

    @ViewBuilder let review: () -> Review
    @State private var load: JarvisInsightsLoad<Void> = .loading
    @State private var editor: JarvisProactiveSettingsEditor?
    @State private var loadToken = 0
    @State private var saveToken = 0
    @State private var pendingPatch: JarvisProactiveSettingsPatch?
    @State private var savingSection: JarvisInsightsLocalizationKey?
    @State private var newFeed = ""

    private func text(_ key: JarvisInsightsLocalizationKey) -> String {
        jarvisInsightsText(key, language)
    }

    private var isSaving: Bool { editor?.state == .saving }

    var body: some View {
        JarvisThemeVStack(alignment: .leading, spacing: .large) {
            JarvisInsightsCard(title: text(.reviewsTitle)) {
                JarvisProactiveSettingsRow(client: client, language: language, readOnly: false, onFailure: { _ in })
                review()
                if editor != nil { scopeControl } else { stateView }
            }
            if editor != nil { sections }
        }
        .environment(\.locale, language.locale)
        .tint(JarvisPalette.shared.primaryColor)
        .task(id: loadToken) { await loadSettings() }
        .task(id: saveToken) { await performSave() }
    }

    // MARK: Loading and saving

    private func loadSettings() async {
        guard let client else {
            load = .failed(.notConfigured)
            return
        }
        load = .loading
        do {
            let loadedSettings = try await client.settings()
            if Task.isCancelled { return }
            JarvisDeviceLocation.shared.setLocationSourceEnabled(
                loadedSettings.sources.first(where: { $0.id == .location })?.enabled ?? false
            )
            editor = JarvisProactiveSettingsEditor(settings: loadedSettings)
            load = .loaded(())
        } catch {
            if Task.isCancelled { return }
            load = .failed(JarvisInsightsFailure(error))
        }
    }

    private func save() {
        guard var current = editor, let patch = current.beginSave() else { return }
        editor = current
        pendingPatch = patch
        saveToken += 1
    }

    private func performSave() async {
        guard let patch = pendingPatch, let client else { return }
        pendingPatch = nil
        do {
            let settings = try await client.updateSettings(patch)
            JarvisDeviceLocation.shared.setLocationSourceEnabled(
                settings.sources.first(where: { $0.id == .location })?.enabled ?? false
            )
            editor?.saveSucceeded(settings)
            onSaved()
        } catch {
            if Task.isCancelled { return }
            if JarvisInsightsFailure(error) == .conflict, let latest = try? await client.settings() {
                editor?.rebase(onto: latest)
            }
            editor?.saveFailed(error)
        }
    }

    @ViewBuilder private var stateView: some View {
        switch load {
        case .failed(let failure):
            JarvisInsightsStateView(kind: .failure(failure), language: language, identifier: "proactive.edit.error") {
                loadToken += 1
            }
        default:
            JarvisInsightsStateView(kind: .loading, language: language, identifier: "proactive.edit.loading")
        }
    }

    // MARK: Form

    private var scopeControl: some View {
        VStack(alignment: .leading) {
            JarvisTabStrip(
                title: text(.editorScope),
                identifierPrefix: "proactive.edit.scope",
                items: JarvisProactiveScope.allCases.map { JarvisTabItem(tag: Optional($0), title: text($0.localizationKey)) },
                selection: Binding(
                    get: { editor?.draft.scope },
                    set: { if let value = $0 { editor?.draft.scope = value } }
                )
            )
            .disabled(editor == nil)
            .accessibilityHint(editor == nil ? pendingText : "")

            saveControl(.editorScope)
        }.disabled(isSaving)
    }

    @ViewBuilder private var sections: some View {
        JarvisInsightsDisclosure(title: text(.editorSources)) {
            ForEach(JarvisProactiveSourceID.allCases) { id in
                if editor != nil {
                    Toggle(isOn: sourceBinding(id)) {
                        VStack(alignment: .leading) {
                            Text(text(id.localizationKey))
                            if let source = status?.sources.first(where: { $0.id == id }) {
                                Text(sourceLine(source)).font(JarvisFont.font(.caption)).foregroundStyle(JarvisTextTone.secondary.style)
                            }
                        }
                    }
                        .frame(minHeight: JarvisSwiftUITheme.baseline.size.touchTarget)
                        .accessibilityIdentifier("proactive.edit.source.\(id.rawValue)")
                    if id == .location {
                        JarvisBackgroundLocationControl(
                            language: language,
                            isLocationSourceEnabled: editor?.saved.sources.first(where: { $0.id == .location })?.enabled ?? false
                        )
                    }
                } else { pendingValue(text(id.localizationKey)) }
            }

            saveControl(.editorSources)
        }.disabled(isSaving)
        JarvisInsightsDisclosure(title: text(.budgetLimits)) {
            if editor != nil {
                HStack(spacing: JarvisSwiftUITheme.baseline.spacing.small) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(text(.editorBudget))
                        Text("0–\(budgetMax) \(text(.currencyUnit))")
                            .jarvisType(.caption)
                            .foregroundStyle(JarvisTextTone.secondary.style)
                    }
                    Spacer(minLength: 0)
                    if budgetMax == 0 {
                        Text("0 \(text(.currencyUnit))")
                            .monospacedDigit()
                            .foregroundStyle(JarvisTextTone.secondary.style)
                            .accessibilityIdentifier("proactive.edit.budget")
                    } else {
                        TextField("0", text: budgetTextBinding)
                            .keyboardType(.numberPad)
                            .multilineTextAlignment(.trailing)
                            .monospacedDigit()
                            .frame(width: JarvisSwiftUITheme.baseline.size.touchTarget * 2)
                            .accessibilityLabel(text(.editorBudget))
                            .accessibilityIdentifier("proactive.edit.budget")
                        Stepper("", value: budgetStepper, in: 0...budgetMax, step: 1)
                            .labelsHidden()
                            .accessibilityLabel(text(.editorBudget))
                            .accessibilityValue("\(budgetValue)")
                            .accessibilityIdentifier("proactive.edit.budgetStepper")
                    }
                }
                .frame(minHeight: JarvisSwiftUITheme.baseline.size.touchTarget)
                if editor?.draft.budget == nil {
                    issue(.budgetOutOfRange)
                }
            } else { pendingValue(text(.editorBudget)) }
            if editor != nil {
                HStack {
                    Text(text(.editorBackgroundTurns))
                    Spacer(minLength: 0)
                    Text("\(backgroundTurns)")
                        .monospacedDigit()
                        .foregroundStyle(JarvisTextTone.secondary.style)
                }
                Slider(
                    value: Binding(
                        get: { Double(backgroundTurns) },
                        set: { editor?.draft.backgroundTurnsPerDay = Int($0.rounded()) }
                    ),
                    in: Double(JarvisProactiveLimits.backgroundTurnsRange.lowerBound)...Double(JarvisProactiveLimits.backgroundTurnsRange.upperBound),
                    step: 1
                )
                    .frame(minHeight: JarvisSwiftUITheme.baseline.size.touchTarget)
                    .accessibilityLabel(text(.editorBackgroundTurns))
                    .accessibilityIdentifier("proactive.edit.backgroundTurns")
            } else { pendingValue(text(.editorBackgroundTurns)) }
            if let budget = status?.budget {
                Text(JarvisInsightsLocalization.format(.proactiveBudgetSpend, language: language,
                    budget.estimatedSpendDkk.formatted() + " DKK", budget.monthlyLimitDkk.formatted() + " DKK"))
                    .font(JarvisFont.font(.bodySmall)).foregroundStyle(JarvisTextTone.secondary.style)
            }
            if let today = status?.background?.today {
                Text(JarvisInsightsLocalization.format(.proactiveTurnsToday, language: language,
                    today.usedTurns, today.allowedTurns)).font(JarvisFont.font(.bodySmall)).foregroundStyle(JarvisTextTone.secondary.style)
            }

            saveControl(.budgetLimits)
        }.disabled(isSaving)
        JarvisInsightsDisclosure(title: text(.editorFeeds)) {
            if editor == nil { pendingValue(text(.editorFeeds)) }
            ForEach(Array(feedRows.enumerated()), id: \.offset) { index, feed in
                HStack(spacing: 8) {
                    JarvisIcon(.dotRadiowavesUpForward)
                        .foregroundStyle(JarvisTextTone.secondary.style)
                        .accessibilityHidden(true)
                    Text(feed)
                        .font(JarvisFont.font(.bodySmall))
                        .lineLimit(1)
                        .truncationMode(.middle)
                    Spacer(minLength: 0)
                    JarvisIconButton(title: text(.editorRemoveFeed), systemImage: "minus.circle",
                        identifier: "proactive.edit.removeFeed.\(index)") { removeFeed(at: index) }
                }
                .frame(minHeight: JarvisSwiftUITheme.baseline.size.touchTarget)
                .accessibilityElement(children: .combine)
                .accessibilityAction(named: text(.editorRemoveFeed)) { removeFeed(at: index) }
                .accessibilityIdentifier("proactive.edit.feed.\(index)")
            }
            HStack(spacing: 8) {
                TextField(text(.editorFeedsPlaceholder), text: $newFeed)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .keyboardType(.URL)
                    .onSubmit(addFeed)
                    .accessibilityLabel(text(.editorAddFeed))
                    .accessibilityIdentifier("proactive.edit.feeds")
                JarvisIconButton(
                    title: text(.editorAddFeed),
                    systemImage: "plus",
                    identifier: "proactive.edit.feeds.add",
                    isDisabled: editor == nil || newFeed.trimmingCharacters(in: .whitespaces).isEmpty,
                    action: addFeed
                )
            }
            .disabled(editor == nil)
            .accessibilityHint(editor == nil ? pendingText : "")
            ForEach(feedIssues, id: \.self) { issue($0) }

            saveControl(.editorFeeds)
        }.disabled(isSaving)
        JarvisInsightsDisclosure(title: text(.editorCategories)) {
            ForEach(JarvisProactiveCategory.allCases) { id in
                if editor != nil {
                    Toggle(text(id.localizationKey), isOn: categoryBinding(id))
                        .frame(minHeight: JarvisSwiftUITheme.baseline.size.touchTarget)
                        .accessibilityIdentifier("proactive.edit.category.\(id.rawValue)")
                } else { pendingValue(text(id.localizationKey)) }
            }

            saveControl(.editorCategories)
        }.disabled(isSaving)
        if editor?.saved.brainInstructions != nil {
            JarvisInsightsDisclosure(title: text(.editorBrainInstructions)) {
                Text(text(.editorRoutineHint)).font(JarvisFont.font(.bodySmall)).foregroundStyle(JarvisTextTone.secondary.style)
                TextEditor(text: Binding(
                    get: { editor?.draft.brainInstructions ?? "" },
                    set: { editor?.draft.brainInstructions = $0 }
                ))
                .font(JarvisFont.font(.body))
                .frame(minHeight: instructionsEditorMinimumHeight)
                .scrollContentBackground(.hidden)
                .accessibilityLabel(text(.editorBrainInstructions))
                .accessibilityIdentifier("proactive.edit.brainInstructions")
                if editor?.draft.issues.contains(.invalidBrainInstructions) == true {
                    issue(.invalidBrainInstructions)
                }
                saveControl(.editorBrainInstructions)
            }.disabled(isSaving)
        }
    }

    @ViewBuilder private func saveControl(_ section: JarvisInsightsLocalizationKey) -> some View {
        if editor?.isDirty == true {
            JarvisLabelledButton(title: text(.confirmSheet), systemImage: "checkmark",
                identifier: "proactive.edit.save.\(section.rawValue)", isDisabled: editor?.canConfirm != true) {
                savingSection = section
                save()
            }
        }
        if savingSection == section { stateBanner }
    }

    private var pendingText: String {
        if case .failed(let failure) = load { return text(failure.localizationKey) }
        return text(.loading)
    }

    private func pendingValue(_ label: String) -> some View {
        HStack {
            Text(label)
            Spacer(minLength: 0)
            // The loading rule (#2424): the value's shape while it loads, not dots.
            if case .loading = load { JarvisSkeletonLine(width: JarvisSwiftUITheme.baseline.size.statMinimumWidth) }
            else { Text("—").foregroundStyle(JarvisTextTone.secondary.style) }
        }
        .frame(minHeight: JarvisSwiftUITheme.baseline.size.touchTarget)
        .accessibilityElement(children: .combine)
        .accessibilityValue(pendingText)
    }

    private var budgetMax: Int { max(0, editor?.draft.monthlyBudgetMaxDkk ?? JarvisProactiveLimits.defaultMonthlyBudgetMaxDkk) }
    private var budgetValue: Int { editor?.draft.budget ?? 0 }
    private var backgroundTurns: Int { editor?.draft.backgroundTurnsPerDay ?? 12 }

    private var budgetTextBinding: Binding<String> {
        Binding(
            get: { editor?.draft.budgetText ?? "" },
            set: { editor?.draft.budgetText = $0 }
        )
    }

    private var budgetStepper: Binding<Int> {
        Binding(
            get: { min(budgetMax, max(0, budgetValue)) },
            set: { editor?.draft.budgetText = String(min(budgetMax, max(0, $0))) }
        )
    }

    private var feedRows: [String] { editor?.draft.feeds ?? [] }

    private func addFeed() {
        let value = newFeed.trimmingCharacters(in: .whitespaces)
        guard !value.isEmpty, var current = editor else { return }
        current.draft.feedsText = (current.draft.feeds + [value]).joined(separator: "\n")
        editor = current
        newFeed = ""
    }

    private func removeFeed(at index: Int) {
        guard var current = editor else { return }
        var feeds = current.draft.feeds
        guard feeds.indices.contains(index) else { return }
        feeds.remove(at: index)
        current.draft.feedsText = feeds.joined(separator: "\n")
        editor = current
    }

    private var feedIssues: [JarvisProactiveIssue] {
        (editor?.draft.issues ?? []).filter { $0 == .invalidFeed || $0 == .tooManyFeeds }
    }

    private func issue(_ value: JarvisProactiveIssue) -> some View {
        Text(text(value.localizationKey))
            .font(JarvisFont.font(.caption))
            .foregroundStyle(JarvisStatusRole.failure.color)
            .fixedSize(horizontal: false, vertical: true)
    }

    @ViewBuilder private var stateBanner: some View {
        if let state = editor?.state, state != .idle {
            Section {
                HStack(spacing: 10) {
                    switch state {
                    case .saving:
                        JarvisLoadingView().accessibilityHidden(true)
                        Text(text(.editorSaving))
                    case .saved:
                        JarvisIcon(.checkmarkCircleFill)
                            .foregroundStyle(JarvisPalette.shared.secondaryColor)
                            .accessibilityHidden(true)
                        Text(text(.editorSaved))
                    case .failed(let failure):
                        JarvisIcon(.exclamationmarkTriangleFill)
                            .foregroundStyle(JarvisStatusRole.failure.color)
                            .accessibilityHidden(true)
                        Text(failureText(failure))
                            .fixedSize(horizontal: false, vertical: true)
                        Spacer(minLength: 0)
                        if editor?.canRetry == true {
                            JarvisIconButton(
                                title: text(.editorRetrySave),
                                systemImage: "arrow.clockwise",
                                identifier: "proactive.edit.retry",
                                action: save
                            )
                        }
                    case .idle:
                        EmptyView()
                    }
                }
                .font(JarvisFont.font(.bodySmall))
                .accessibilityElement(children: .contain)
                .accessibilityAddTraits(.updatesFrequently)
                .accessibilityIdentifier("proactive.edit.state")
            }
        }
    }

    private func failureText(_ failure: JarvisInsightsFailure) -> String {
        switch failure {
        case .conflict: text(.editorSaveConflict)
        case .signInRequired: text(.editorSaveSignIn)
        case .offline, .timedOut: text(.editorSaveOffline)
        default: text(.editorSaveFailed)
        }
    }

    // MARK: Bindings

    private func draft<Value>(
        _ keyPath: WritableKeyPath<JarvisProactiveSettingsDraft, Value>,
        fallback: Value
    ) -> Binding<Value> {
        Binding(
            get: { editor?.draft[keyPath: keyPath] ?? fallback },
            set: { editor?.draft[keyPath: keyPath] = $0 }
        )
    }

    private func sourceBinding(_ id: JarvisProactiveSourceID) -> Binding<Bool> {
        Binding(
            get: { editor?.draft.sources.first { $0.id == id }?.enabled ?? false },
            set: { value in
                guard let index = editor?.draft.sources.firstIndex(where: { $0.id == id }) else { return }
                editor?.draft.sources[index].enabled = value
            }
        )
    }

    private func categoryBinding(_ id: JarvisProactiveCategory) -> Binding<Bool> {
        Binding(
            get: { editor?.draft.categories.first { $0.id == id }?.enabled ?? false },
            set: { value in
                guard let index = editor?.draft.categories.firstIndex(where: { $0.id == id }) else { return }
                editor?.draft.categories[index].enabled = value
            }
        )
    }
}
