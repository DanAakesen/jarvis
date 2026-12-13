import JarvisCore
import SwiftUI

/// Proactive settings embedded in the Proactive screen's Settings tab: the single home on iPhone for all
/// proactive options (wake switch, People and topics on X, sources, background location, categories, budget
/// and daily turns, news feeds, scope and review routine). Opening the tab never writes any setting; only
/// explicit user edits commit after a short pause or on leaving.
struct JarvisProactiveSettingsTabView: View {
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    let client: JarvisProactiveClient?
    let language: JarvisAppLanguage
    var readOnly = false
    var reloadToken = 0
    var onOpenXWatches: () -> Void = {}
    var onSettingsChanged: () -> Void = {}
    var onFailure: (Error) -> Void = { _ in }

    private enum Load: Equatable { case loading, loaded, failed(JarvisInsightsFailure) }

    @State private var load: Load = .loading
    @State private var editor: JarvisProactiveSettingsEditor?
    @State private var status: JarvisProactiveStatus?
    @State private var background: PiBrainStatus?
    @State private var wakeSaving = false
    @State private var wakeFailed = false
    @State private var checking = false
    @State private var checkFailed = false
    @State private var savedAt: Date?
    @State private var debounce: Task<Void, Never>?
    @State private var committing = false
    @State private var newFeed = ""
    @State private var textFocused = false

    private func text(_ key: JarvisInsightsLocalizationKey) -> String { jarvisInsightsText(key, language) }

    private var draft: JarvisProactiveSettingsDraft? { editor?.draft }
    private var canEdit: Bool { editor != nil && !readOnly }

    private func isUnsaved<V: Equatable>(_ keyPath: KeyPath<JarvisProactiveSettingsDraft, V>) -> Bool {
        guard let editor else { return false }
        return editor.draft[keyPath: keyPath] != JarvisProactiveSettingsDraft(editor.saved)[keyPath: keyPath]
    }

    var body: some View {
        JarvisThemeVStack(alignment: .leading, spacing: .large) {
            statusLine.jarvisTypeBoundary()
            wakePanel.jarvisTypeBoundary()
            xWatchPanel.jarvisTypeBoundary()
            if editor != nil {
                sourcesPanel.jarvisTypeBoundary()
                locationPanel.jarvisTypeBoundary()
                categoriesPanel.jarvisTypeBoundary()
                budgetPanel.jarvisTypeBoundary()
                feedsPanel.jarvisTypeBoundary()
                scopePanel.jarvisTypeBoundary()
                instructionsPanel.jarvisTypeBoundary()
            } else {
                loadPanel.jarvisTypeBoundary()
            }
        }
        .task(id: reloadToken) { await loadAll() }
        .onDisappear { commit() }
        .onChange(of: editor?.draft) { _, _ in scheduleCommit() }
        .jarvisMotion(.fast, value: editor?.state)
    }

    // MARK: People and topics on X

    private var xWatchPanel: some View {
        let xSourceOff = editor.map { $0.draft.sources.first { $0.id == .x }?.enabled == false } ?? false
        return JarvisSettingsGroupPanel(title: text(.proactiveSourceX)) {
            JarvisSettingsNavRow(
                title: text(.proactiveXWatch),
                note: text(.proactiveXWatchNote),
                value: xSourceOff ? text(.proactiveSourceOff) : nil,
                showsDivider: false,
                identifier: "proactive.xWatch.open",
                action: onOpenXWatches
            )
        }
    }

    private var locationPanel: some View {
        let locationSourceEnabled = editor?.saved.sources.first { $0.id == .location }?.enabled ?? false
        return JarvisSettingsGroupPanel(
            title: text(.proactiveSourceLocation),
            note: "Used by Proactive checks. Requires the Location source to be on."
        ) {
            JarvisBackgroundLocationControl(
                language: language,
                isLocationSourceEnabled: locationSourceEnabled
            )
            .jarvisPadding(.large)
        }
    }

    // MARK: Status

    @ViewBuilder private var statusLine: some View {
        let palette = design.palette
        HStack(spacing: theme.spacing.small) {
            switch editor?.state {
            case .saving:
                JarvisStatusMark(kind: .running, title: JarvisSettingsCopy.saving)
            case .failed(let failure):
                JarvisStatusMark(kind: .critical, title: failureText(failure))
                if editor?.canRetry == true {
                    Button(JarvisSettingsCopy.retry) { commit() }
                        .buttonStyle(JarvisDesignButtonStyle(.ghost, isSmall: true))
                }
            default:
                if editor?.isDirty == true {
                    JarvisSettingsDot()
                    Text(JarvisSettingsCopy.notSaved).foregroundStyle(palette.inkMuted)
                } else if let savedAt {
                    JarvisStatusMark(kind: .positive,
                                     title: "\(JarvisSettingsCopy.savedChange) \(savedAt.formatted(date: .omitted, time: .shortened))")
                } else if editor != nil {
                    JarvisStatusMark(kind: .neutral, title: JarvisSettingsCopy.synced)
                }
            }
            Spacer(minLength: 0)
        }
        .font(JarvisFont.font(size: 12))
        .accessibilityElement(children: .contain)
        .accessibilityAddTraits(.updatesFrequently)
    }

    private func failureText(_ failure: JarvisInsightsFailure) -> String {
        switch failure {
        case .conflict: text(.editorSaveConflict)
        case .signInRequired: text(.editorSaveSignIn)
        case .offline, .timedOut: text(.editorSaveOffline)
        default: text(.editorSaveFailed)
        }
    }

    @ViewBuilder private var loadPanel: some View {
        JarvisPanel(isFlush: true) {
            switch load {
            case .failed(let failure):
                JarvisSettingsNavRow(title: text(failure.localizationKey), value: JarvisSettingsCopy.retry,
                                     showsChevron: false, showsDivider: false, identifier: "settings.proactive.retry") {
                    Task { await loadAll() }
                }
            default:
                JarvisLoadingView(title: JarvisSettingsCopy.loading, size: .inline).jarvisPadding(.large)
            }
        }
    }

    // MARK: Wake switch and check

    @ViewBuilder private var wakePanel: some View {
        JarvisSettingsGroupPanel(title: "", note: statusNote) {
            if let background, background.available {
                JarvisSettingsSwitchRow(
                    title: "Proactive suggestions", note: "Let Jarvis look at your day and bring up what matters.",
                    isOn: Binding(get: { self.background?.allowsProactiveWakes == true }, set: { setWake($0) }),
                    isDisabled: readOnly || wakeSaving, showsDivider: false, identifier: "settings.proactive.enabled"
                )
                if wakeFailed {
                    Text(JarvisSettingsLocalization.string(.proactiveSaveFailed, language: language))
                        .font(JarvisFont.font(size: 12))
                        .foregroundStyle(design.palette.critical)
                        .jarvisPadding(.large)
                }
                if let status {
                    JarvisSettingsRow(title: "Check now", note: checkFailed ? text(.editorSaveFailed) : nil) {
                        Button(text(.proactiveCheckNow)) { checkNow() }
                            .buttonStyle(JarvisDesignButtonStyle(.standard, isSmall: true))
                            .disabled(readOnly || checking || !JarvisProactiveLogic.canCheckNow(status))
                            .accessibilityIdentifier("settings.proactive.checkNow")
                    }
                }
            } else if case .loading = load {
                JarvisLoadingView(title: JarvisSettingsCopy.loading, size: .inline).jarvisPadding(.large)
            } else {
                Text(JarvisSettingsCopy.unavailable)
                    .font(JarvisFont.font(size: 13))
                    .foregroundStyle(JarvisTextTone.secondary.style)
                    .jarvisPadding(.large)
            }
        }
    }

    private var statusNote: String? {
        guard let status else { return nil }
        switch JarvisProactiveLogic.statusLine(status) {
        case .checking: return "Checking now."
        case .off: return "Off."
        case .unavailable: return nil
        case .quietHours(let next):
            return next.map { "Quiet hours. Next check \($0.formatted(date: .omitted, time: .shortened))." } ?? "Quiet hours."
        case .nextCheck(let date): return "Next check \(date.formatted(date: .omitted, time: .shortened))."
        case .none: return nil
        }
    }

    // MARK: Sections

    private var sourcesPanel: some View {
        JarvisSettingsGroupPanel(title: text(.editorSources)) {
            JarvisFlowChips {
                ForEach(JarvisProactiveSourceID.allCases) { id in
                    JarvisChip(
                        title: text(id.localizationKey), systemImage: nil,
                        isOn: draft?.sources.first { $0.id == id }?.enabled ?? false,
                        identifier: "settings.proactive.source.\(id.rawValue)"
                    ) { toggleSource(id) }
                    .disabled(!canEdit)
                }
            }
            .jarvisPadding(.large)
            if isUnsaved(\.sources) { JarvisSettingsDot().jarvisPadding(.horizontal, .large).jarvisPadding(.bottom, .small) }
            ForEach(sourceProblems, id: \.id) { source in
                Text("\(text(source.id.localizationKey)): \(text(JarvisProactiveLogic.sourceReason(source.reason)))")
                    .font(JarvisFont.font(size: 12))
                    .foregroundStyle(design.palette.inkMuted)
                    .jarvisPadding(.horizontal, .large)
                    .jarvisPadding(.bottom, .small)
            }
        }
    }

    private var sourceProblems: [JarvisProactiveSourceStatus] {
        (status?.sources ?? []).filter { $0.enabled && $0.state != "ok" && $0.reason != nil }
    }

    private var categoriesPanel: some View {
        JarvisSettingsGroupPanel(title: text(.editorCategories)) {
            JarvisFlowChips {
                ForEach(JarvisProactiveCategory.allCases) { id in
                    JarvisChip(
                        title: text(id.localizationKey), systemImage: nil,
                        isOn: draft?.categories.first { $0.id == id }?.enabled ?? false,
                        identifier: "settings.proactive.category.\(id.rawValue)"
                    ) { toggleCategory(id) }
                    .disabled(!canEdit)
                }
            }
            .jarvisPadding(.large)
        }
    }

    private var budgetPanel: some View {
        JarvisSettingsGroupPanel(title: text(.budgetLimits), note: budgetNote) {
            JarvisSettingsSliderRow(
                title: text(.editorBudget), value: Double(draft?.budget ?? 0),
                range: Double(JarvisProactiveLimits.budgetRange.lowerBound)...Double(JarvisProactiveLimits.budgetRange.upperBound),
                step: 10, isUnsaved: isUnsaved(\.budgetText), isDisabled: !canEdit, showsDivider: false,
                identifier: "settings.proactive.budget"
            ) { editor?.draft.budgetText = String(Int($0.rounded())) }
            JarvisSettingsStepperRow(
                title: text(.editorBackgroundTurns), value: draft?.backgroundTurnsPerDay ?? 12,
                range: JarvisProactiveLimits.backgroundTurnsRange,
                isUnsaved: isUnsaved(\.backgroundTurnsPerDay), isDisabled: !canEdit,
                identifier: "settings.proactive.backgroundTurns"
            ) { editor?.draft.backgroundTurnsPerDay = $0 }
        }
    }

    private var budgetNote: String? {
        var parts: [String] = []
        if let budget = status?.budget {
            parts.append(JarvisInsightsLocalization.format(.proactiveBudgetSpend, language: language,
                budget.estimatedSpendDkk.formatted() + " DKK", budget.monthlyLimitDkk.formatted() + " DKK"))
        }
        if let today = background?.today ?? status?.background?.today {
            parts.append(JarvisInsightsLocalization.format(.proactiveTurnsToday, language: language,
                today.usedTurns, today.allowedTurns))
        }
        return parts.isEmpty ? nil : parts.joined(separator: " ")
    }

    private var feedsPanel: some View {
        JarvisSettingsGroupPanel(title: text(.editorFeeds)) {
            ForEach(Array((draft?.feeds ?? []).enumerated()), id: \.offset) { index, feed in
                JarvisSettingsRow(title: feed, isUnsaved: isUnsaved(\.feedsText), showsDivider: index > 0) {
                    JarvisIconButton(title: text(.editorRemoveFeed), systemImage: "minus.circle",
                                     identifier: "settings.proactive.removeFeed.\(index)", isDisabled: !canEdit) {
                        removeFeed(at: index)
                    }
                }
            }
            JarvisSettingsRow(title: text(.editorAddFeed), trailingFills: true, showsDivider: !(draft?.feeds ?? []).isEmpty) {
                HStack(spacing: theme.spacing.small) {
                    TextField(text(.editorFeedsPlaceholder), text: $newFeed)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .keyboardType(.URL)
                        .onSubmit(addFeed)
                        .disabled(!canEdit)
                        .accessibilityIdentifier("settings.proactive.feeds")
                    JarvisIconButton(title: text(.editorAddFeed), systemImage: "plus",
                                     identifier: "settings.proactive.feeds.add",
                                     isDisabled: !canEdit || newFeed.trimmingCharacters(in: .whitespaces).isEmpty,
                                     action: addFeed)
                }
            }
            ForEach(feedIssues, id: \.self) { issue in
                Text(text(issue.localizationKey))
                    .font(JarvisFont.font(size: 12))
                    .foregroundStyle(design.palette.critical)
                    .jarvisPadding(.horizontal, .large)
                    .jarvisPadding(.bottom, .small)
            }
        }
    }

    private var feedIssues: [JarvisProactiveIssue] {
        (draft?.issues ?? []).filter { $0 == .invalidFeed || $0 == .tooManyFeeds }
    }

    private var scopePanel: some View {
        JarvisSettingsGroupPanel(title: text(.editorScope)) {
            JarvisSettingsChoiceRow(
                title: text(.editorScope),
                options: JarvisProactiveScope.allCases.map { ($0.rawValue, text($0.localizationKey)) },
                selection: draft?.scope.rawValue ?? "all", isUnsaved: isUnsaved(\.scope), isDisabled: !canEdit,
                showsDivider: false, identifier: "settings.proactive.scope"
            ) { value in
                if let scope = JarvisProactiveScope(rawValue: value) { editor?.draft.scope = scope }
            }
        }
    }

    @ViewBuilder private var instructionsPanel: some View {
        if editor?.saved.brainInstructions != nil {
            JarvisSettingsGroupPanel(title: text(.editorBrainInstructions), note: text(.editorRoutineHint)) {
                JarvisSettingsTextRow(
                    title: text(.editorBrainInstructions), text: draft?.brainInstructions ?? "",
                    limit: JarvisProactiveLimits.brainInstructionsLength, multiline: true,
                    error: draft?.issues.contains(.invalidBrainInstructions) == true
                        ? text(JarvisProactiveIssue.invalidBrainInstructions.localizationKey) : nil,
                    isUnsaved: isUnsaved(\.brainInstructions), isDisabled: !canEdit, showsDivider: false,
                    identifier: "settings.proactive.brainInstructions",
                    onChange: { editor?.draft.brainInstructions = $0 },
                    onCommit: { commit() },
                    onFocusChange: { textFocused = $0 }
                )
            }
        }
    }

    // MARK: Editing

    private func toggleSource(_ id: JarvisProactiveSourceID) {
        guard let index = editor?.draft.sources.firstIndex(where: { $0.id == id }) else { return }
        editor?.draft.sources[index].enabled.toggle()
    }

    private func toggleCategory(_ id: JarvisProactiveCategory) {
        guard let index = editor?.draft.categories.firstIndex(where: { $0.id == id }) else { return }
        editor?.draft.categories[index].enabled.toggle()
    }

    private func addFeed() {
        let value = newFeed.trimmingCharacters(in: .whitespaces)
        guard !value.isEmpty, var current = editor?.draft else { return }
        current.feedsText = (current.feeds + [value]).joined(separator: "\n")
        editor?.draft = current
        newFeed = ""
    }

    private func removeFeed(at index: Int) {
        guard var current = editor?.draft else { return }
        var feeds = current.feeds
        guard feeds.indices.contains(index) else { return }
        feeds.remove(at: index)
        current.feedsText = feeds.joined(separator: "\n")
        editor?.draft = current
    }

    // MARK: Loading and saving

    private func loadAll() async {
        guard let client else {
            load = .failed(.notConfigured)
            return
        }
        if editor == nil { load = .loading }
        async let latestStatus = try? client.status()
        async let latestBackground = try? client.backgroundStatus()
        do {
            let settings = try await client.settings()
            if Task.isCancelled { return }
            JarvisDeviceLocation.shared.setLocationSourceEnabled(settings.sources.first { $0.id == .location }?.enabled ?? false)
            if var current = editor, current.isDirty {
                current.rebase(onto: settings)
                editor = current
            } else {
                editor = JarvisProactiveSettingsEditor(settings: settings)
            }
            load = .loaded
        } catch {
            if Task.isCancelled { return }
            if editor == nil {
                load = .failed(JarvisInsightsFailure(error))
            }
            onFailure(error)
        }
        status = await latestStatus
        background = await latestBackground
    }

    private func scheduleCommit() {
        debounce?.cancel()
        // Typed text is saved when the field is left, not on a pause in the middle of a word.
        guard editor?.canConfirm == true, !textFocused else { return }
        debounce = Task {
            try? await Task.sleep(for: .milliseconds(800))
            if !Task.isCancelled { commit() }
        }
    }

    private func commit() {
        debounce?.cancel()
        guard !readOnly, !committing, let client, var current = editor, let patch = current.beginSave() else { return }
        editor = current
        committing = true
        Task { await perform(patch, client: client) }
    }

    private func perform(_ patch: JarvisProactiveSettingsPatch, client: JarvisProactiveClient) async {
        defer { committing = false }
        do {
            let settings = try await client.updateSettings(patch)
            JarvisDeviceLocation.shared.setLocationSourceEnabled(settings.sources.first { $0.id == .location }?.enabled ?? false)
            editor?.saveSucceeded(settings)
            savedAt = Date()
            status = try? await client.status()
            onSettingsChanged()
        } catch {
            onFailure(error)
            if JarvisInsightsFailure(error) == .conflict, let latest = try? await client.settings() {
                editor?.rebase(onto: latest)
            }
            editor?.saveFailed(error)
        }
        if editor?.canConfirm == true, editor?.state != .failed(.conflict) { scheduleCommit() }
    }

    private func setWake(_ enabled: Bool) {
        guard let client, !readOnly, !wakeSaving else { return }
        wakeSaving = true
        wakeFailed = false
        Task {
            defer { wakeSaving = false }
            do {
                background = try await client.setBackgroundEnabled(enabled)
                status = try? await client.status()
                onSettingsChanged()
            } catch {
                onFailure(error)
                // A response can fail after the server saved, so read back before showing a failure.
                if let latest = try? await client.backgroundStatus() {
                    background = latest
                    if latest.available, latest.enabled == enabled, latest.allowsProactiveWakes == enabled {
                        onSettingsChanged()
                        return
                    }
                }
                wakeFailed = true
            }
        }
    }

    private func checkNow() {
        guard let client, !readOnly, !checking else { return }
        checking = true
        checkFailed = false
        Task {
            defer { checking = false }
            do {
                try await client.checkNow()
                status = try? await client.status()
                onSettingsChanged()
            } catch {
                checkFailed = true
                onFailure(error)
            }
        }
    }
}

/// Chips that wrap onto as many lines as they need.
struct JarvisFlowChips<Content: View>: View {
    @Environment(\.jarvisTheme) private var theme
    @ViewBuilder let content: () -> Content

    var body: some View {
        JarvisFlowLayout(spacing: theme.spacing.small) { content() }
    }
}

private struct JarvisFlowLayout: Layout {
    var spacing: CGFloat

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        arrange(width: proposal.width ?? .infinity, subviews: subviews).size
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        let result = arrange(width: bounds.width, subviews: subviews)
        for (index, origin) in result.origins.enumerated() {
            subviews[index].place(at: CGPoint(x: bounds.minX + origin.x, y: bounds.minY + origin.y), proposal: .unspecified)
        }
    }

    private func arrange(width: CGFloat, subviews: Subviews) -> (size: CGSize, origins: [CGPoint]) {
        var origins: [CGPoint] = []
        var x: CGFloat = 0, y: CGFloat = 0, rowHeight: CGFloat = 0, widest: CGFloat = 0
        for subview in subviews {
            let size = subview.sizeThatFits(.unspecified)
            if x > 0, x + size.width > width {
                x = 0
                y += rowHeight + spacing
                rowHeight = 0
            }
            origins.append(CGPoint(x: x, y: y))
            x += size.width + spacing
            rowHeight = max(rowHeight, size.height)
            widest = max(widest, x - spacing)
        }
        return (CGSize(width: widest, height: y + rowHeight), origins)
    }
}
