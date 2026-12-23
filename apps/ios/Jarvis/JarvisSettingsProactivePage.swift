import JarvisCore
import SwiftUI

/// Proactive settings embedded in the Proactive screen's Settings tab: the single home on iPhone for all
/// proactive options (wake switch, People and topics on X, sources, background location, categories, budget
/// and daily turns, news feeds, scope and review routine). Opening the tab never writes any setting; edits
/// live in the parent-owned `JarvisProactiveSettingsModel` so asynchronous saves and late edits survive tab
/// switches and leaving/reopening Proactive.
struct JarvisProactiveSettingsTabView: View {
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    let model: JarvisProactiveSettingsModel
    let language: JarvisAppLanguage
    var onOpenXWatches: () -> Void = {}

    @State private var newFeed = ""
    @FocusState private var budgetFocused: Bool

    private func text(_ key: JarvisInsightsLocalizationKey) -> String { jarvisInsightsText(key, language) }

    private var editor: JarvisProactiveSettingsEditor? { model.editor }
    private var draft: JarvisProactiveSettingsDraft? { model.draft }
    private var canEdit: Bool { model.canEdit }

    private func isUnsaved<V: Equatable>(_ keyPath: KeyPath<JarvisProactiveSettingsDraft, V>) -> Bool {
        model.isUnsaved(keyPath)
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
                JarvisProactiveOwnerSettingsPanels(model: model, language: language).jarvisTypeBoundary()
                feedsPanel.jarvisTypeBoundary()
                scopePanel.jarvisTypeBoundary()
                instructionsPanel.jarvisTypeBoundary()
            } else {
                loadPanel.jarvisTypeBoundary()
            }
        }
        .task { await model.load(force: false) }
        .onDisappear { model.flush() }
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
            note: text(.proactiveLocationNote)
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
        if let conflict = model.conflict {
            JarvisOwnerStaleNotice(
                message: "Changed elsewhere while you were editing: \(conflictNames(conflict.fields)). Your values are kept and not saved yet.",
                identifier: "settings.proactive.conflict",
                onKeep: { model.keepMine() },
                onUseLatest: { model.useLatest() }
            )
        } else {
            statusMarks
        }
    }

    private func conflictNames(_ fields: [JarvisProactiveSettingsField]) -> String {
        fields.map { field -> String in
            switch field {
            case .budget: text(.editorBudget)
            case .turns: text(.editorBackgroundTurns)
            case .scope: text(.editorScope)
            case .feeds: text(.editorFeeds)
            case .brainInstructions: text(.editorBrainInstructions)
            case .outreachLimit: "Messages Jarvis starts"
            case .xChecksLimit: "X checks"
            case .repositoryEvents: "GitHub repository events"
            case .morning: "Morning briefing"
            case .evening: "Evening briefing"
            case .digestTimes: "Digest times"
            case .source(let id): text(id.localizationKey)
            case .category(let id): text(id.localizationKey)
            }
        }
        .joined(separator: ", ")
    }

    @ViewBuilder private var statusMarks: some View {
        let palette = design.palette
        HStack(spacing: theme.spacing.small) {
            if let accessFailure = model.accessFailure {
                JarvisStatusMark(kind: .critical, title: accessFailureText(accessFailure))
            } else if model.readOnly {
                JarvisStatusMark(kind: .neutral, title: JarvisSettingsLocalization.string(.readOnly, language: language))
            } else {
                switch editor?.state {
                case .saving:
                    JarvisStatusMark(kind: .running, title: JarvisSettingsCopy.saving)
                case .failed(let failure):
                    JarvisStatusMark(kind: .critical, title: failureText(failure))
                    if editor?.canRetry == true {
                        Button(JarvisSettingsCopy.retry) { model.retry() }
                            .buttonStyle(JarvisDesignButtonStyle(.ghost, isSmall: true))
                    }
                default:
                    if editor?.isDirty == true {
                        JarvisSettingsDot()
                        Text(JarvisSettingsCopy.notSaved).foregroundStyle(palette.inkMuted)
                    } else if let savedAt = model.savedAt {
                        JarvisStatusMark(
                            kind: .positive,
                            title: "\(JarvisSettingsCopy.savedChange) \(savedAt.formatted(date: .omitted, time: .shortened))"
                        )
                    } else if editor != nil {
                        JarvisStatusMark(kind: .neutral, title: JarvisSettingsCopy.synced)
                    }
                }
            }
            Spacer(minLength: 0)
        }
        .font(JarvisFont.font(size: 12))
        .accessibilityElement(children: .contain)
        .accessibilityAddTraits(.updatesFrequently)
    }

    private func accessFailureText(_ failure: JarvisProactiveSettingsModel.AccessFailure) -> String {
        switch failure {
        case .signInRequired:
            return editor == nil ? text(.signInNeeded) : text(.editorSaveSignIn)
        case .forbidden:
            return JarvisSettingsLocalization.string(.notOwner, language: language)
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

    @ViewBuilder private var loadPanel: some View {
        JarvisPanel(isFlush: true) {
            switch model.loadState {
            case .failed(let failure):
                let message = model.accessFailure.map(accessFailureText) ?? text(failure.localizationKey)
                JarvisSettingsNavRow(
                    title: message,
                    value: JarvisSettingsCopy.retry,
                    showsChevron: false,
                    showsDivider: false,
                    identifier: "settings.proactive.retry"
                ) {
                    Task { await model.load(force: true) }
                }
            default:
                JarvisLoadingView(title: JarvisSettingsCopy.loading, size: .inline).jarvisPadding(.large)
            }
        }
    }

    // MARK: Wake switch and check

    @ViewBuilder private var wakePanel: some View {
        JarvisSettingsGroupPanel(title: "", note: statusNote) {
            if let background = model.background, background.available {
                JarvisSettingsSwitchRow(
                    title: "Proactive suggestions",
                    note: "Let Jarvis look at your day and bring up what matters.",
                    isOn: Binding(
                        get: { model.background?.allowsProactiveWakes == true },
                        set: { model.setWake($0) }
                    ),
                    isDisabled: model.readOnly || model.wakeSaving,
                    showsDivider: false,
                    identifier: "settings.proactive.enabled"
                )
                if model.wakeFailed {
                    Text(JarvisSettingsLocalization.string(.proactiveSaveFailed, language: language))
                        .font(JarvisFont.font(size: 12))
                        .foregroundStyle(design.palette.critical)
                        .jarvisPadding(.large)
                }
                if let status = model.status {
                    JarvisSettingsRow(
                        title: "Check now",
                        note: model.checkLimited ? text(.proactiveCheckLimited) : (model.checkFailed ? text(.editorSaveFailed) : nil)
                    ) {
                        Button(text(.proactiveCheckNow)) { model.checkNow() }
                            .buttonStyle(JarvisDesignButtonStyle(.standard, isSmall: true))
                            .disabled(model.readOnly || model.checking || !JarvisProactiveLogic.canCheckNow(status))
                            .accessibilityIdentifier("settings.proactive.checkNow")
                    }
                }
            } else if case .loading = model.loadState {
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
        guard let status = model.status else { return nil }
        switch JarvisProactiveLogic.statusLine(status) {
        case .checking: return "Checking now."
        case .off: return "Off."
        case .unavailable: return nil
        case .nextCheck(let date): return "Next check \(JarvisProactiveLogic.nextCheckText(date, language: language))."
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
        (model.status?.sources ?? []).filter { $0.enabled && $0.state != "ok" && $0.reason != nil }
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

    private var budgetTextBinding: Binding<String> {
        Binding(
            get: { model.displayedBudgetText },
            set: { model.stageBudgetText($0) }
        )
    }

    private var budgetPanel: some View {
        let maxBudget = model.monthlyBudgetMaxDkk
        let isStale = model.isBudgetStale
        let isInvalid = model.stagedBudgetText != nil && model.stagedBudgetValue == nil
        let hasUnsavedBudget = model.isBudgetDirty || isUnsaved(\.budgetText)
        let palette = design.palette
        return JarvisSettingsGroupPanel(title: text(.budgetLimits), note: budgetNote) {
            VStack(alignment: .leading, spacing: 0) {
                JarvisSettingsRow(
                    title: text(.editorBudget),
                    note: "0–\(maxBudget) \(text(.currencyUnit))",
                    isUnsaved: hasUnsavedBudget,
                    showsDivider: false
                ) {
                    HStack(spacing: theme.spacing.xSmall) {
                        JarvisSettingsTextEntry(
                            text: budgetTextBinding,
                            placeholder: "0",
                            hasError: isInvalid || isStale,
                            identifier: "settings.proactive.budget",
                            focus: $budgetFocused
                        )
                        .keyboardType(.numberPad)
                        .multilineTextAlignment(.trailing)
                        .monospacedDigit()
                        .frame(width: JarvisSettingsLayout.hexWidth)
                        .disabled(!canEdit || maxBudget == 0)
                        .onSubmit {
                            budgetFocused = false
                            _ = model.commitStagedBudget()
                        }

                        Button("Save") {
                            budgetFocused = false
                            _ = model.commitStagedBudget()
                        }
                        .buttonStyle(JarvisDesignButtonStyle(.standard, isSmall: true))
                        .disabled(!model.canCommitStagedBudget)
                        .accessibilityIdentifier("settings.proactive.budget.save")
                    }
                }
                if isStale {
                    HStack(spacing: theme.spacing.small) {
                        Text("Settings changed elsewhere. Reset to review the latest limit.")
                            .font(JarvisFont.font(size: 12))
                            .foregroundStyle(palette.critical)
                            .fixedSize(horizontal: false, vertical: true)
                        Spacer(minLength: 0)
                        Button(JarvisSettingsCopy.reset) {
                            budgetFocused = false
                            model.discardStagedBudget()
                        }
                        .buttonStyle(JarvisDesignButtonStyle(.ghost, isSmall: true))
                        .accessibilityIdentifier("settings.proactive.budget.reset")
                    }
                    .padding(.horizontal, theme.spacing.large)
                    .padding(.bottom, theme.spacing.small)
                } else if isInvalid {
                    HStack(spacing: theme.spacing.small) {
                        Text("Use a whole number from 0 to \(maxBudget).")
                            .font(JarvisFont.font(size: 12))
                            .foregroundStyle(palette.critical)
                            .fixedSize(horizontal: false, vertical: true)
                        Spacer(minLength: 0)
                        Button(JarvisSettingsCopy.reset) {
                            budgetFocused = false
                            model.discardStagedBudget()
                        }
                        .buttonStyle(JarvisDesignButtonStyle(.ghost, isSmall: true))
                        .accessibilityIdentifier("settings.proactive.budget.reset")
                    }
                    .padding(.horizontal, theme.spacing.large)
                    .padding(.bottom, theme.spacing.small)
                }
            }
            JarvisSettingsStepperRow(
                title: text(.editorBackgroundTurns), value: draft?.backgroundTurnsPerDay ?? 12,
                range: JarvisProactiveLimits.backgroundTurnsRange,
                isUnsaved: isUnsaved(\.backgroundTurnsPerDay), isDisabled: !canEdit,
                identifier: "settings.proactive.backgroundTurns"
            ) { value in
                model.edit { $0.backgroundTurnsPerDay = value }
            }
        }
    }

    private var budgetNote: String? {
        var parts: [String] = []
        if let budget = model.status?.budget {
            parts.append(JarvisInsightsLocalization.format(.proactiveBudgetSpend, language: language,
                budget.estimatedSpendDkk.formatted() + " DKK", budget.monthlyLimitDkk.formatted() + " DKK"))
        }
        if let today = model.background?.today ?? model.status?.background?.today {
            parts.append(JarvisInsightsLocalization.format(.proactiveTurnsToday, language: language,
                today.usedTurns, today.allowedTurns))
        }
        return parts.isEmpty ? nil : parts.joined(separator: " ")
    }

    private var feedsPanel: some View {
        JarvisSettingsGroupPanel(
            title: text(.editorFeeds),
            note: draft?.ranksFeeds == true ? text(.editorFeedPriorityHelp) : nil
        ) {
            ForEach(Array((draft?.feeds ?? []).enumerated()), id: \.offset) { index, feed in
                JarvisSettingsRow(title: feed, isUnsaved: isUnsaved(\.feedsText), showsDivider: index > 0) {
                    JarvisIconButton(title: text(.editorRemoveFeed), systemImage: "minus.circle",
                                     identifier: "settings.proactive.removeFeed.\(index)", isDisabled: !canEdit) {
                        removeFeed(at: index)
                    }
                }
                if draft?.ranksFeeds == true {
                    JarvisSettingsDropdownRow(
                        title: text(.editorFeedPriority),
                        options: JarvisSourcePriority.allCases.map { .init(id: $0.rawValue, title: $0.title) },
                        selection: (draft?.feedPriority(for: feed) ?? .normal).rawValue,
                        isUnsaved: isUnsaved(\.feedPriorities), isDisabled: !canEdit, showsDivider: false,
                        identifier: "settings.proactive.feedPriority.\(index)"
                    ) { value in
                        if let priority = JarvisSourcePriority(rawValue: value) {
                            model.edit { $0.setFeedPriority(priority, for: feed) }
                        }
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
                if let scope = JarvisProactiveScope(rawValue: value) {
                    model.edit { $0.scope = scope }
                }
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
                    onChange: { value in model.edit { $0.brainInstructions = value } },
                    onCommit: { model.flush() },
                    onFocusChange: { model.setTextFocused($0) }
                )
            }
        }
    }

    // MARK: Editing

    private func toggleSource(_ id: JarvisProactiveSourceID) {
        model.edit { draft in
            guard let index = draft.sources.firstIndex(where: { $0.id == id }) else { return }
            draft.sources[index].enabled.toggle()
        }
    }

    private func toggleCategory(_ id: JarvisProactiveCategory) {
        model.edit { draft in
            guard let index = draft.categories.firstIndex(where: { $0.id == id }) else { return }
            draft.categories[index].enabled.toggle()
        }
    }

    private func addFeed() {
        let value = newFeed.trimmingCharacters(in: .whitespaces)
        guard !value.isEmpty else { return }
        model.edit { draft in draft.addFeed(value) }
        newFeed = ""
    }

    private func removeFeed(at index: Int) {
        model.edit { draft in draft.removeFeed(at: index) }
    }
}

/// Chips, buttons and swatches that wrap onto as many lines as they need.
struct JarvisFlowChips<Content: View>: View {
    @Environment(\.jarvisTheme) private var theme
    var spacing: CGFloat?
    @ViewBuilder let content: () -> Content

    var body: some View {
        JarvisFlowLayout(spacing: spacing ?? theme.spacing.small) { content() }
    }
}

private struct JarvisFlowLayout: Layout {
    var spacing: CGFloat

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        arrange(width: proposal.width ?? .infinity, subviews: subviews).size
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        let result = arrange(width: bounds.width, subviews: subviews)
        for (index, part) in result.parts.enumerated() {
            subviews[index].place(at: CGPoint(x: bounds.minX + part.origin.x, y: bounds.minY + part.origin.y),
                                  proposal: part.proposal)
        }
    }

    private func arrange(width: CGFloat, subviews: Subviews)
        -> (size: CGSize, parts: [(origin: CGPoint, proposal: ProposedViewSize)]) {
        var parts: [(origin: CGPoint, proposal: ProposedViewSize)] = []
        var x: CGFloat = 0, y: CGFloat = 0, rowHeight: CGFloat = 0, widest: CGFloat = 0
        for subview in subviews {
            var proposal = ProposedViewSize.unspecified
            var size = subview.sizeThatFits(proposal)
            // Anything wider than a whole line gets the line's width, so its text wraps instead of running off.
            if size.width > width {
                proposal = ProposedViewSize(width: width, height: nil)
                size = subview.sizeThatFits(proposal)
            }
            if x > 0, x + size.width > width + 0.5 {
                x = 0
                y += rowHeight + spacing
                rowHeight = 0
            }
            parts.append((CGPoint(x: x, y: y), proposal))
            x += size.width + spacing
            rowHeight = max(rowHeight, size.height)
            widest = max(widest, x - spacing)
        }
        return (CGSize(width: widest, height: y + rowHeight), parts)
    }
}
