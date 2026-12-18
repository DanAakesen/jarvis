import JarvisCore
import SwiftUI

private enum JarvisOwnerSettingsCopy {
    static let budgetTitle = "PI monthly budget"
    static let budgetNote = "What PI may spend in a month, in DKK. It stops asking the model when the cap is reached. Saving changes the cap for the rest of this month too."
    static let capRow = "Monthly cap"
    static let useDefault = "Use default"
    static let spendTitle = "Spent this month"
    static let remaining = "Left under the cap"
    static let reserve = "Held for unconfirmed turns"
    static let surfacesTitle = "Where it went"
    static let voiceTitle = "Voice on this iPhone"
    static let voiceNote = "Applies to the next voice session on this iPhone. The Windows app keeps its own voice settings."
    static let voice = "Voice"
    static let speed = "Speed"
    static let eagerness = "Turn taking"
    static let noise = "Noise reduction"
    static let interrupt = "Let me interrupt"
    static let interruptNote = "Jarvis stops speaking when you start."
    static let greeting = "Greeting when a call starts"
    static let greetingNote = "Jarvis says a short hello when a voice session begins. Off keeps it silent until you speak."
    static let memoryTitle = "Conversation memory"
    static let capError = "Use a whole number of DKK"
}

/// Settings > Models, under the PI model: the monthly PI budget with this month's spend, and what each surface used.
/// Reading never writes. The cap is an explicit Save that keeps the typed number on a failed save or a change made
/// elsewhere.
struct JarvisOwnerPiBudgetPanel: View {
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.jarvisOwnerControls) private var owner
    let language: JarvisAppLanguage
    var readOnly = false

    @State private var capText: String?
    @State private var outcome: JarvisOwnerControlsModel.WriteOutcome?
    @FocusState private var focused: Bool

    var body: some View {
        if let owner {
            panel(owner)
                .task {
                    await owner.loadPiBudget()
                    await owner.loadSpending()
                }
        }
    }

    private func panel(_ owner: JarvisOwnerControlsModel) -> some View {
        JarvisSettingsGroupPanel(title: JarvisOwnerSettingsCopy.budgetTitle, note: JarvisOwnerSettingsCopy.budgetNote) {
            VStack(alignment: .leading, spacing: 0) {
                if let budget = owner.piBudget.value {
                    if let failure = owner.piBudget.failure {
                        JarvisOwnerStaleLine(
                            failure: failure, loadedAt: owner.piBudget.loadedAt, language: language,
                            identifier: "settings.piBudget.stale"
                        ) { Task { await owner.loadPiBudget() } }
                    }
                    capRows(owner, budget)
                    spendRows(budget)
                } else {
                    JarvisOwnerSlotPlaceholder(
                        isLoading: owner.piBudget.isLoading || owner.piBudget.failure == nil,
                        failure: owner.piBudget.failure, loadingTitle: "Reading the PI budget",
                        failureTitle: "Could not read the PI budget", language: language,
                        identifier: "settings.piBudget"
                    ) { Task { await owner.loadPiBudget() } }
                }
                surfaceRows(owner)
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("settings.piBudget.panel")
    }

    // MARK: Cap

    private var capBinding: Binding<String> {
        Binding(
            get: { capText ?? owner?.displayedBudget.map(String.init) ?? "" },
            set: { raw in
                capText = raw
                guard let owner, let value = Int(raw), owner.piBudget.value?.range.contains(value) == true else { return }
                owner.stageBudget(.set(value))
            }
        )
    }

    private func capInvalid(_ budget: JarvisPiBudget) -> Bool {
        guard let capText else { return false }
        guard let value = Int(capText) else { return true }
        return !budget.range.contains(value)
    }

    @ViewBuilder
    private func capRows(_ owner: JarvisOwnerControlsModel, _ budget: JarvisPiBudget) -> some View {
        let invalid = capInvalid(budget)
        let stale = owner.isBudgetStale
        let dirty = owner.isBudgetDirty || invalid
        let canEdit = !readOnly
        JarvisSettingsRow(
            title: JarvisOwnerSettingsCopy.capRow,
            note: "\(budget.range.lowerBound)–\(budget.range.upperBound) DKK. Default \(budget.defaultCapDkk) DKK"
                + (budget.overridden ? ". Custom cap in use." : ". Default in use."),
            isUnsaved: dirty, showsDivider: false
        ) {
            JarvisSettingsTextEntry(
                text: capBinding, placeholder: String(budget.defaultCapDkk), hasError: invalid || stale,
                identifier: "settings.piBudget.cap", focus: $focused
            )
            .keyboardType(.numberPad)
            .multilineTextAlignment(.trailing)
            .monospacedDigit()
            .frame(maxWidth: JarvisSettingsLayout.hexWidth)
            .disabled(!canEdit)
            .onSubmit { focused = false }
        }
        if stale {
            JarvisOwnerStaleNotice(
                message: "The budget changed elsewhere (now \(budget.effectiveCapDkk) DKK). Your value is kept.",
                identifier: "settings.piBudget.cap.stale",
                onKeep: { owner.keepMyBudget() },
                onUseLatest: { capText = nil; owner.discardBudget() }
            )
        } else if invalid {
            Text("Use a whole number from \(budget.range.lowerBound) to \(budget.range.upperBound).")
                .font(JarvisFont.font(size: 12))
                .foregroundStyle(design.palette.critical)
                .jarvisPadding(.horizontal, .large)
                .jarvisPadding(.bottom, .small)
        }
        HStack(spacing: theme.spacing.small) {
            Button("Save") { Task { await commit(owner) } }
                .buttonStyle(JarvisDesignButtonStyle(.primary, isSmall: true))
                .disabled(!canEdit || !owner.isBudgetDirty || invalid || stale || owner.writing)
                .accessibilityIdentifier("settings.piBudget.save")
            if budget.overridden, owner.budgetEdit != .reset {
                Button(JarvisOwnerSettingsCopy.useDefault) {
                    capText = nil
                    owner.stageBudget(.reset)
                }
                .buttonStyle(JarvisDesignButtonStyle(.standard, isSmall: true))
                .disabled(!canEdit || owner.writing)
                .accessibilityIdentifier("settings.piBudget.default")
            }
            if owner.budgetEdit != nil || invalid {
                Button(JarvisSettingsCopy.reset) {
                    capText = nil
                    outcome = nil
                    owner.discardBudget()
                }
                .buttonStyle(JarvisDesignButtonStyle(.ghost, isSmall: true))
                .disabled(owner.writing)
                .accessibilityIdentifier("settings.piBudget.reset")
            }
            Spacer(minLength: 0)
        }
        .jarvisPadding(.horizontal, .large)
        .jarvisPadding(.vertical, .small)
        if owner.budgetEdit == .reset {
            Text("Saving returns the cap to the default of \(budget.defaultCapDkk) DKK.")
                .font(JarvisFont.font(size: 12))
                .foregroundStyle(design.palette.inkMuted)
                .jarvisPadding(.horizontal, .large)
                .jarvisPadding(.bottom, .small)
        }
        if let message = outcomeMessage(owner) {
            Text(message.text)
                .font(JarvisFont.font(size: 12))
                .foregroundStyle(message.isBad ? design.palette.critical : design.palette.inkMuted)
                .fixedSize(horizontal: false, vertical: true)
                .jarvisPadding(.horizontal, .large)
                .jarvisPadding(.bottom, .small)
                .accessibilityIdentifier("settings.piBudget.outcome")
        }
    }

    private func commit(_ owner: JarvisOwnerControlsModel) async {
        focused = false
        let result = await owner.commitBudget()
        outcome = result
        if result == .saved || result == .unchanged { capText = nil }
    }

    private func outcomeMessage(_ owner: JarvisOwnerControlsModel) -> (text: String, isBad: Bool)? {
        switch outcome {
        case .saved: return ("Saved.", false)
        case .failed(let failure): return (JarvisOwnerCopy.failure(failure, language: language) + " Your number is kept.", true)
        case .invalid: return ("That number cannot be saved.", true)
        case .unavailable: return ("Not available from this server.", true)
        case .conflict, .unchanged, nil: return nil
        }
    }

    // MARK: Spend

    @ViewBuilder
    private func spendRows(_ budget: JarvisPiBudget) -> some View {
        if let spend = budget.spend {
            JarvisKeyValueRow(
                label: JarvisOwnerSettingsCopy.spendTitle,
                value: dkk(spend.spentDkk) + (spend.verified == false ? " (estimate)" : ""),
                isMono: true, showsTopDivider: true
            )
            JarvisKeyValueRow(label: JarvisOwnerSettingsCopy.remaining, value: dkk(spend.remainingDkk), isMono: true, showsTopDivider: true)
            if let reserve = spend.conservativeReserveDkk, reserve > 0 {
                JarvisKeyValueRow(label: JarvisOwnerSettingsCopy.reserve, value: dkk(reserve), isMono: true, showsTopDivider: true)
            }
        }
    }

    @ViewBuilder
    private func surfaceRows(_ owner: JarvisOwnerControlsModel) -> some View {
        if let breakdown = owner.spending.value {
            JarvisDivider()
            Text(JarvisOwnerSettingsCopy.surfacesTitle)
                .font(JarvisFont.font(size: 12, weight: .semibold))
                .foregroundStyle(design.palette.inkMuted)
                .jarvisPadding(.horizontal, .large)
                .jarvisPadding(.top, .small)
            if let failure = owner.spending.failure {
                JarvisOwnerStaleLine(failure: failure, loadedAt: owner.spending.loadedAt, language: language,
                                     identifier: "settings.piBudget.spend.stale") { Task { await owner.loadSpending() } }
            }
            ForEach(Array(breakdown.orderedSurfaces.enumerated()), id: \.element.key) { index, entry in
                JarvisKeyValueRow(
                    label: surfaceTitle(entry.key),
                    value: surfaceValue(entry.surface),
                    isMono: true, showsTopDivider: index > 0
                )
            }
            if let note = breakdown.overlapNote {
                Text(note)
                    .font(JarvisFont.font(size: 12))
                    .foregroundStyle(design.palette.inkMuted)
                    .fixedSize(horizontal: false, vertical: true)
                    .jarvisPadding(.horizontal, .large)
                    .jarvisPadding(.vertical, .small)
            }
        } else if owner.spending.failure != nil, owner.spending.failure != .unavailable {
            JarvisOwnerStaleLine(failure: owner.spending.failure ?? .failed, loadedAt: nil, language: language,
                                 identifier: "settings.piBudget.spend.error") { Task { await owner.loadSpending() } }
        }
    }

    private func surfaceTitle(_ key: String) -> String {
        switch key {
        case "pi": "PI chat"
        case "proactive": "Proactive"
        case "realtime": "Voice (Realtime)"
        case "mai": "MAI"
        default: key.capitalized
        }
    }

    /// Spend per surface as the server counted it. A surface with no amount says so; it is never shown as 0 DKK.
    private func surfaceValue(_ surface: JarvisSpendSurface) -> String {
        guard surface.spentDkk != nil else { return "Not counted" }
        var value = dkk(surface.spentDkk)
        if surface.verified == false { value += " · estimate" }
        if let unverified = surface.unverifiedCount, unverified > 0 { value += " · \(unverified) unconfirmed" }
        return value
    }

    private func dkk(_ value: Double?) -> String {
        guard let value else { return "Not available" }
        return value.formatted(.number.precision(.fractionLength(0...2))) + " DKK"
    }
}

/// Settings > Models: the voice options for this iPhone (contract v1, `scope=iphone`), including the greeting. Edits
/// are staged and saved with the explicit Save; a failed save or a change made elsewhere keeps what was chosen.
struct JarvisOwnerVoicePanel: View {
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.jarvisOwnerControls) private var owner
    let language: JarvisAppLanguage
    var readOnly = false

    @State private var outcome: JarvisOwnerControlsModel.WriteOutcome?

    var body: some View {
        if let owner {
            panel(owner).task { await owner.loadVoice() }
        }
    }

    private func panel(_ owner: JarvisOwnerControlsModel) -> some View {
        JarvisSettingsGroupPanel(title: JarvisOwnerSettingsCopy.voiceTitle, note: JarvisOwnerSettingsCopy.voiceNote) {
            VStack(alignment: .leading, spacing: 0) {
                if let saved = owner.voice.value {
                    if let failure = owner.voice.failure {
                        JarvisOwnerStaleLine(failure: failure, loadedAt: owner.voice.loadedAt, language: language,
                                             identifier: "settings.voice.stale") { Task { await owner.loadVoice() } }
                    }
                    rows(owner, saved)
                } else {
                    JarvisOwnerSlotPlaceholder(
                        isLoading: owner.voice.isLoading || owner.voice.failure == nil,
                        failure: owner.voice.failure, loadingTitle: "Reading the voice settings",
                        failureTitle: "Could not read the voice settings", language: language,
                        identifier: "settings.voice"
                    ) { Task { await owner.loadVoice() } }
                }
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("settings.voice.panel")
    }

    @ViewBuilder
    private func rows(_ owner: JarvisOwnerControlsModel, _ saved: JarvisVoiceSettings) -> some View {
        let edit = owner.voiceEdit
        let disabled = readOnly || owner.writing
        JarvisSettingsDropdownRow(
            title: JarvisOwnerSettingsCopy.voice,
            options: saved.voices.map { .init(id: $0, title: $0.capitalized) },
            selection: edit.voice ?? saved.voice, isUnsaved: edit.voice != nil, isDisabled: disabled,
            showsDivider: false, identifier: "settings.voice.voice"
        ) { value in owner.editVoice { $0.voice = value } }
        JarvisSettingsSliderRow(
            title: JarvisOwnerSettingsCopy.speed, value: edit.speed ?? saved.speed, range: saved.speedRange,
            step: saved.speedStep, fractionDigits: 2, isUnsaved: edit.speed != nil, isDisabled: disabled,
            identifier: "settings.voice.speed"
        ) { value in owner.editVoice { $0.speed = (value / saved.speedStep).rounded() * saved.speedStep } }
        JarvisSettingsDropdownRow(
            title: JarvisOwnerSettingsCopy.eagerness,
            options: saved.eagernessChoices.map { .init(id: $0, title: jarvisSettingsOptionTitle($0, language: language)) },
            selection: edit.turnDetectionEagerness ?? saved.turnDetectionEagerness,
            isUnsaved: edit.turnDetectionEagerness != nil, isDisabled: disabled, identifier: "settings.voice.eagerness"
        ) { value in owner.editVoice { $0.turnDetectionEagerness = value } }
        JarvisSettingsDropdownRow(
            title: JarvisOwnerSettingsCopy.noise,
            options: saved.noiseReductionChoices.map { .init(id: $0, title: jarvisSettingsOptionTitle($0, language: language)) },
            selection: edit.noiseReduction ?? saved.noiseReduction,
            isUnsaved: edit.noiseReduction != nil, isDisabled: disabled, identifier: "settings.voice.noise"
        ) { value in owner.editVoice { $0.noiseReduction = value } }
        JarvisSettingsSwitchRow(
            title: JarvisOwnerSettingsCopy.interrupt, note: JarvisOwnerSettingsCopy.interruptNote,
            isOn: Binding(get: { edit.interruptResponse ?? saved.interruptResponse },
                          set: { value in owner.editVoice { $0.interruptResponse = value } }),
            isUnsaved: edit.interruptResponse != nil, isDisabled: disabled, identifier: "settings.voice.interrupt"
        )
        JarvisSettingsSwitchRow(
            title: JarvisOwnerSettingsCopy.greeting, note: JarvisOwnerSettingsCopy.greetingNote,
            isOn: Binding(get: { edit.startupGreetingEnabled ?? saved.startupGreetingEnabled },
                          set: { value in owner.editVoice { $0.startupGreetingEnabled = value } }),
            isUnsaved: edit.startupGreetingEnabled != nil, isDisabled: disabled, identifier: "settings.voice.greeting"
        )
        if owner.isVoiceStale {
            JarvisOwnerStaleNotice(
                message: "Voice settings changed elsewhere. Your choices are kept.",
                identifier: "settings.voice.changed",
                onKeep: { owner.keepMyVoice() },
                onUseLatest: { owner.discardVoice() }
            )
        }
        JarvisOwnerSaveBar(
            isDirty: !edit.isEmpty,
            canSave: !readOnly && !edit.isEmpty && !owner.isVoiceStale,
            isSaving: owner.writing,
            message: message(owner)?.text, isBadMessage: message(owner)?.isBad ?? false,
            identifier: "settings.voice",
            onSave: { Task { outcome = await owner.commitVoice() } },
            onReset: { outcome = nil; owner.discardVoice() }
        )
        .overlay(alignment: .top) { JarvisDivider() }
    }

    private func message(_ owner: JarvisOwnerControlsModel) -> (text: String, isBad: Bool)? {
        switch outcome {
        case .saved: return ("Saved. It applies to the next voice session.", false)
        case .failed(let failure): return (JarvisOwnerCopy.failure(failure, language: language) + " Your choices are kept.", true)
        case .invalid: return ("Those settings cannot be saved.", true)
        case .unavailable: return ("Not available from this server.", true)
        case .conflict, .unchanged, nil: return nil
        }
    }
}

/// Settings > Jarvis > Memory: whether the conversation summary is current. Read-only; reading never writes a summary.
struct JarvisOwnerMemoryStatusRows: View {
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisOwnerControls) private var owner
    let language: JarvisAppLanguage

    var body: some View {
        if let owner {
            rows(owner).task { await owner.loadSummary() }
        }
    }

    @ViewBuilder
    private func rows(_ owner: JarvisOwnerControlsModel) -> some View {
        JarvisDivider()
        if let status = owner.summary.value {
            if let failure = owner.summary.failure {
                JarvisOwnerStaleLine(failure: failure, loadedAt: owner.summary.loadedAt, language: language,
                                     identifier: "settings.memory.status.stale") { Task { await owner.loadSummary() } }
            }
            JarvisKeyValueRow(label: JarvisOwnerSettingsCopy.memoryTitle, value: stateText(status.state),
                              tone: tone(status.state))
            if let updated = JarvisOwnerCopy.iso(status.updatedAt, language: language) {
                JarvisKeyValueRow(label: "Summary updated", value: updated, isMono: true, showsTopDivider: true)
            }
            if let latest = JarvisOwnerCopy.iso(status.latestMessageAt, language: language) {
                JarvisKeyValueRow(label: "Latest message", value: latest, isMono: true, showsTopDivider: true)
            }
            if let budget = status.budget, let limit = budget.limit {
                JarvisKeyValueRow(
                    label: "Summaries in the last 24 hours",
                    value: budget.usedLast24h.map { "\($0) of \(limit)" } ?? "Unknown of \(limit)",
                    isMono: true, showsTopDivider: true
                )
            }
            Text(explanation(status.state))
                .font(JarvisFont.font(size: 12))
                .foregroundStyle(design.palette.inkMuted)
                .fixedSize(horizontal: false, vertical: true)
                .jarvisPadding(.horizontal, .large)
                .jarvisPadding(.vertical, .small)
        } else {
            JarvisOwnerSlotPlaceholder(
                isLoading: owner.summary.isLoading || owner.summary.failure == nil,
                failure: owner.summary.failure, loadingTitle: "Reading conversation memory",
                failureTitle: "Could not read conversation memory", language: language, identifier: "settings.memory.status"
            ) { Task { await owner.loadSummary() } }
        }
    }

    private func stateText(_ state: JarvisConversationSummaryStatus.State) -> String {
        switch state {
        case .current: "Up to date"
        case .outdated: "Behind the latest messages"
        case .empty: "Nothing summarised yet"
        case .unverified: "Could not be checked"
        case .unavailable: "Not available"
        }
    }

    private func tone(_ state: JarvisConversationSummaryStatus.State) -> JarvisStatusDot.Tone {
        switch state {
        case .current: .ok
        case .outdated: .warn
        case .empty, .unavailable: .neutral
        case .unverified: .warn
        }
    }

    private func explanation(_ state: JarvisConversationSummaryStatus.State) -> String {
        switch state {
        case .current: "Jarvis remembers the recent conversation."
        case .outdated: "Newer messages are not in the summary yet. It is refreshed within the daily limit on the Limits page."
        case .empty: "Once there is enough conversation, Jarvis keeps a short summary here."
        case .unverified: "The server could not confirm whether the summary is current."
        case .unavailable: "This server does not report conversation memory yet."
        }
    }
}
