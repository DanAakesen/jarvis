import JarvisCore
import SwiftUI

private enum JarvisOwnerSettingsCopy {
    static let budgetTitle = "PI monthly budget"
    static let budgetNote = "Shared with Windows and Chat. What PI may spend in a month, in DKK. It stops asking the model when the cap is reached. A new cap applies to the rest of this month too. Spend per surface is in Usage > Tasks and agents."
    static let capRow = "Monthly cap"
    static let useDefault = "Use default"
    static let spendTitle = "Spent this month"
    static let remaining = "Left under the cap"
    static let reserve = "Held for unconfirmed turns"
    static let voice = "Voice"
    static let speed = "Speed"
    static let eagerness = "Turn taking"
    static let noise = "Noise reduction"
    static let interrupt = "Let me interrupt"
    static let interruptNote = "Jarvis stops speaking when you start."
    static let greeting = "Greeting when a call starts"
    static let greetingNote = "Jarvis says a short hello when a voice session begins. Off keeps it silent until you speak."
    static let memoryTitle = "Conversation memory"
}

/// Settings > Models, under the PI model: the monthly PI budget with this month's spend. Reading never writes. A typed
/// cap is saved when the field is left, "Use default" at once, and a failed save or a change made elsewhere keeps what
/// was typed: "Keep mine" or "Use latest" is the owner's choice. Spend per surface is read in Usage > Tasks and agents.
struct JarvisOwnerPiBudgetPanel: View {
    @Environment(\.jarvisOwnerControls) private var owner
    let language: JarvisAppLanguage
    var readOnly = false

    var body: some View {
        if let owner {
            panel(owner).task { await owner.loadPiBudget() }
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
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("settings.piBudget.panel")
    }

    @ViewBuilder
    private func capRows(_ owner: JarvisOwnerControlsModel, _ budget: JarvisPiBudget) -> some View {
        let field = owner.budgetField
        let isCustom = field.displayed != .standard
        JarvisSettingsNumberRow(
            title: JarvisOwnerSettingsCopy.capRow,
            note: "\(JarvisPiBudget.display(budget.range.lowerBound))–\(JarvisPiBudget.display(budget.range.upperBound)) DKK. Default \(JarvisPiBudget.display(budget.defaultCapDkk)) DKK"
                + (isCustom ? ". Custom cap in use." : ". Default in use."),
            value: owner.displayedBudget.map { .number($0) },
            range: budget.range,
            isInteger: false,
            isUnsaved: field.isUnsaved, isDisabled: readOnly, showsDivider: false,
            identifier: "settings.piBudget.cap",
            onChange: { value in
                if let amount = value.numberValue { owner.editBudget(.custom(amount)) }
            },
            onCommit: { field.commit() },
            onInvalid: { field.discard() }
        )
        JarvisAutosaveLine(
            field: field,
            conflictMessage: "The budget changed elsewhere (now \(JarvisPiBudget.display(budget.effectiveCapDkk)) DKK). Your value is kept.",
            identifier: "settings.piBudget.cap"
        )
        if isCustom {
            HStack(spacing: 8) {
                Button(JarvisOwnerSettingsCopy.useDefault) { owner.editBudget(.standard, timing: .now) }
                    .buttonStyle(JarvisDesignButtonStyle(.standard, isSmall: true))
                    .disabled(readOnly || field.isConflict)
                    .accessibilityIdentifier("settings.piBudget.default")
                Spacer(minLength: 0)
            }
            .jarvisPadding(.horizontal, .large)
            .jarvisPadding(.vertical, .small)
        }
    }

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

    private func dkk(_ value: Double?) -> String {
        guard let value else { return "Not available" }
        return value.formatted(.number.precision(.fractionLength(0...2))) + " DKK"
    }
}

/// Settings > Models > Voice: the whole Voice panel (contract v4, `scope=iphone`). The voice model (Realtime 2.1 or
/// Live 1.2) comes first. It is followed only by what a call with that model reads: Realtime 2.1 has the voice, speed,
/// turn taking, noise, interruption and greeting rows; Live 1.2 has its own voice, greeting, background reasoning and
/// verbosity rows and a way into the camera and screen instruction. The model and each model's choices are shared with
/// Windows and stay on the server while the other model is chosen; noise reduction is this iPhone's. Dropdowns and
/// switches save at once, the slider when released; rapid changes are one write at a time and the last choice wins.
/// Picking the shown value again in a list or selector shares it with Windows. A failed save keeps what was
/// chosen; a newer value set elsewhere is shown and never written over, with a line saying so. Reading never writes.
/// The panel is read again when it opens and when the app returns.
struct JarvisOwnerVoiceRows: View {
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisOwnerControls) private var owner
    @Environment(\.scenePhase) private var scenePhase
    let language: JarvisAppLanguage
    var readOnly = false
    /// Opens the editor of the shared camera and screen instruction; nil when the server has no such setting.
    var openLiveInstruction: (() -> Void)?

    var body: some View {
        if let owner {
            // One container, so the read runs when the panel appears and not again for each row: a row that comes back
            // after a refused Live choice must not reload and clear the reason.
            VStack(alignment: .leading, spacing: 0) { rows(owner) }
                .task { await owner.loadVoice() }
                .onChange(of: scenePhase) { _, phase in
                    if phase == .active { Task { await owner.loadVoice() } }
                }
        }
    }

    @ViewBuilder
    private func rows(_ owner: JarvisOwnerControlsModel) -> some View {
        if let saved = owner.voice.value, let shown = owner.voiceField.displayed {
            if let failure = owner.voice.failure {
                JarvisOwnerStaleLine(failure: failure, loadedAt: owner.voice.loadedAt, language: language,
                                     identifier: "settings.voice.stale") { Task { await owner.loadVoice() } }
            }
            fields(owner, saved, shown)
            if let notice = owner.voiceNotice { noticeLine(notice) }
            // Below the notice, not replaced by it: Retry must stay reachable.
            JarvisAutosaveLine(field: owner.voiceField, identifier: "settings.voice")
        } else {
            JarvisOwnerSlotPlaceholder(
                isLoading: owner.voice.isLoading || owner.voice.failure == nil,
                failure: owner.voice.failure, loadingTitle: "Reading the voice settings",
                failureTitle: "Could not read the voice settings", language: language,
                identifier: "settings.voice"
            ) { Task { await owner.loadVoice() } }
        }
    }

    @ViewBuilder
    private func fields(_ owner: JarvisOwnerControlsModel, _ saved: JarvisVoiceSettings, _ shown: JarvisVoiceValues) -> some View {
        let base = owner.voiceField.saved?.value
        modelRow(owner, saved, shown, base)
        if (shown.voiceModel ?? .default).usesRealtimeOptions {
            realtimeRows(owner, saved, shown, base)
        } else {
            liveRows(owner, saved, shown, base)
            if let openLiveInstruction {
                JarvisSettingsNavRow(
                    title: JarvisSettingsCopy.liveInstruction, note: JarvisSettingsCopy.liveInstructionNote,
                    identifier: "settings.voice.liveInstruction", action: openLiveInstruction
                )
            }
        }
    }

    @ViewBuilder
    private func liveRows(
        _ owner: JarvisOwnerControlsModel, _ saved: JarvisVoiceSettings, _ shown: JarvisVoiceValues,
        _ base: JarvisVoiceValues?
    ) -> some View {
        if let live = saved.live, let values = shown.live {
            let was = base?.live
            // A setting the server does not offer for Live is left out, not shown disabled.
            if live.voices.count == 1, let only = live.voices.first {
                // One offered voice is shown as fixed, with the reason, not as a choice.
                JarvisSettingsRow(
                    title: JarvisOwnerSettingsCopy.voice, note: JarvisSettingsCopy.liveVoiceFixed(only.label)
                ) {
                    Text(only.label)
                        .font(JarvisFont.font(size: 13, weight: .semibold))
                        .foregroundStyle(design.palette.inkMuted)
                }
                .accessibilityElement(children: .combine)
                .accessibilityIdentifier("settings.voice.live.voice")
            } else if !live.voices.isEmpty {
                JarvisSettingsDropdownRow(
                    title: JarvisOwnerSettingsCopy.voice,
                    options: live.voices.map { .init(id: $0.id, title: $0.label, note: $0.detail) },
                    selection: values.voice, isUnsaved: was.map { $0.voice != values.voice } ?? false,
                    isDisabled: readOnly, identifier: "settings.voice.live.voice", reportsReselection: true
                ) { value in owner.editVoice(choosing: .liveVoice) { $0.live?.voice = value } }
            }
            if live.offersStartupGreeting {
                JarvisSettingsSwitchRow(
                    title: JarvisOwnerSettingsCopy.greeting, note: JarvisOwnerSettingsCopy.greetingNote,
                    isOn: Binding(get: { values.startupGreetingEnabled },
                                  set: { value in owner.editVoice { $0.live?.startupGreetingEnabled = value } }),
                    isUnsaved: was.map { $0.startupGreetingEnabled != values.startupGreetingEnabled } ?? false,
                    isDisabled: readOnly, identifier: "settings.voice.live.greeting"
                )
            }
            if !live.reasoningEfforts.isEmpty {
                levelRow(
                    title: JarvisSettingsCopy.liveReasoning, note: JarvisSettingsCopy.liveReasoningNote,
                    levels: live.reasoningEfforts, selection: values.reasoningEffort,
                    isUnsaved: was.map { $0.reasoningEffort != values.reasoningEffort } ?? false,
                    identifier: "settings.voice.live.reasoning"
                ) { value in owner.editVoice(choosing: .liveReasoningEffort) { $0.live?.reasoningEffort = value } }
            }
            if !live.verbosities.isEmpty {
                levelRow(
                    title: JarvisSettingsCopy.liveVerbosity, note: JarvisSettingsCopy.liveVerbosityNote,
                    levels: live.verbosities, selection: values.verbosity,
                    isUnsaved: was.map { $0.verbosity != values.verbosity } ?? false,
                    identifier: "settings.voice.live.verbosity"
                ) { value in owner.editVoice(choosing: .liveVerbosity) { $0.live?.verbosity = value } }
            }
        } else {
            Text(JarvisSettingsCopy.liveSettingsUnavailable)
                .font(JarvisFont.font(size: 12))
                .foregroundStyle(design.palette.inkMuted)
                .fixedSize(horizontal: false, vertical: true)
                .jarvisPadding(.horizontal, .large)
                .jarvisPadding(.bottom, .small)
                .frame(maxWidth: .infinity, alignment: .leading)
                .accessibilityIdentifier("settings.voice.live.unavailable")
        }
    }

    /// A background-model level. Nil is the service default.
    private func levelRow(
        title: String, note: String, levels: [String], selection: String?, isUnsaved: Bool, identifier: String,
        onSelect: @escaping (String?) -> Void
    ) -> some View {
        var options = [JarvisSettingsDropdownRow.Option(id: "", title: JarvisSettingsCopy.liveServiceDefault)]
        for level in levels {
            options.append(.init(id: level, title: level == "xhigh" ? "Extra high" : level.capitalized))
        }
        return JarvisSettingsDropdownRow(
            title: title, note: note, options: options,
            selection: selection ?? "", isUnsaved: isUnsaved, isDisabled: readOnly, identifier: identifier,
            reportsReselection: true
        ) { value in onSelect(value.isEmpty ? nil : value) }
    }

    @ViewBuilder
    private func realtimeRows(
        _ owner: JarvisOwnerControlsModel, _ saved: JarvisVoiceSettings, _ shown: JarvisVoiceValues,
        _ base: JarvisVoiceValues?
    ) -> some View {
        JarvisSettingsDropdownRow(
            title: JarvisOwnerSettingsCopy.voice,
            options: saved.voices.map { .init(id: $0, title: $0.capitalized) },
            selection: shown.voice, isUnsaved: base.map { $0.voice != shown.voice } ?? false, isDisabled: readOnly,
            identifier: "settings.voice.voice", reportsReselection: true
        ) { value in owner.editVoice(choosing: .voice) { $0.voice = value } }
        JarvisSettingsSliderRow(
            title: JarvisOwnerSettingsCopy.speed, value: shown.speed, range: saved.speedRange,
            step: saved.speedStep, fractionDigits: 2, isUnsaved: base.map { $0.speed != shown.speed } ?? false,
            isDisabled: readOnly, identifier: "settings.voice.speed"
        ) { value in
            owner.editVoice(choosing: .speed) { $0.speed = (value / saved.speedStep).rounded() * saved.speedStep }
        }
        JarvisSettingsDropdownRow(
            title: JarvisOwnerSettingsCopy.eagerness,
            options: saved.eagernessChoices.map { .init(id: $0, title: jarvisSettingsOptionTitle($0, language: language)) },
            selection: shown.turnDetectionEagerness,
            isUnsaved: base.map { $0.turnDetectionEagerness != shown.turnDetectionEagerness } ?? false,
            isDisabled: readOnly, identifier: "settings.voice.eagerness", reportsReselection: true
        ) { value in owner.editVoice(choosing: .turnDetectionEagerness) { $0.turnDetectionEagerness = value } }
        JarvisSettingsDropdownRow(
            title: JarvisOwnerSettingsCopy.noise, note: JarvisSettingsCopy.voiceNoiseNote,
            options: saved.noiseReductionChoices.map { .init(id: $0, title: jarvisSettingsOptionTitle($0, language: language)) },
            selection: shown.noiseReduction,
            isUnsaved: base.map { $0.noiseReduction != shown.noiseReduction } ?? false,
            isDisabled: readOnly, identifier: "settings.voice.noise"
        ) { value in owner.editVoice { $0.noiseReduction = value } }
        JarvisSettingsSwitchRow(
            title: JarvisOwnerSettingsCopy.interrupt, note: JarvisOwnerSettingsCopy.interruptNote,
            isOn: Binding(get: { shown.interruptResponse },
                          set: { value in owner.editVoice { $0.interruptResponse = value } }),
            isUnsaved: base.map { $0.interruptResponse != shown.interruptResponse } ?? false,
            isDisabled: readOnly, identifier: "settings.voice.interrupt"
        )
        JarvisSettingsSwitchRow(
            title: JarvisOwnerSettingsCopy.greeting, note: JarvisOwnerSettingsCopy.greetingNote,
            isOn: Binding(get: { shown.startupGreetingEnabled },
                          set: { value in owner.editVoice { $0.startupGreetingEnabled = value } }),
            isUnsaved: base.map { $0.startupGreetingEnabled != shown.startupGreetingEnabled } ?? false,
            isDisabled: readOnly, identifier: "settings.voice.greeting"
        )
    }

    /// The voice model, the first row of the panel and its only selector. Choosing it saves the one choice on the server
    /// for iPhone and Windows and the next Voice call uses it; nothing is started, ended or moved by the change. A
    /// choice the server cannot take is not saved, and a line above the save status says why. Live 1.2 is offered only
    /// while the server says it is available, except that a stored Live stays visible and can be switched back.
    @ViewBuilder
    private func modelRow(
        _ owner: JarvisOwnerControlsModel, _ saved: JarvisVoiceSettings, _ shown: JarvisVoiceValues,
        _ base: JarvisVoiceValues?
    ) -> some View {
        let chosen = shown.voiceModel ?? .default
        // Live is offered while the server says it can start one, or while it is the stored choice. Nothing on this device
        // chooses or remembers a voice model: the server is the only authority.
        let offersLive = saved.liveIsAvailable || chosen == .live
        let choices: [VoiceModelChoice] = offersLive ? [.realtime, .live] : [.realtime]
        JarvisSettingsChoiceRow(
            title: JarvisSettingsCopy.voiceModel,
            options: choices.map { (value: $0.rawValue, title: $0.title) },
            selection: chosen.rawValue,
            isUnsaved: base.map { $0.voiceModel != shown.voiceModel } ?? false,
            isDisabled: readOnly, showsDivider: false, identifier: "settings.voice.model"
        ) { value in
            guard let choice = VoiceModelChoice(rawValue: value) else { return }
            owner.editVoice(choosing: .voiceModel) { $0.voiceModel = choice }
        }
        // Below the row, not inside it: beside the control a long note squeezes the two choices until they are clipped.
        Text(modelNote(saved, chosen))
            .font(JarvisFont.font(size: 12))
            .foregroundStyle(design.palette.inkMuted)
            .fixedSize(horizontal: false, vertical: true)
            .jarvisPadding(.horizontal, .large)
            .jarvisPadding(.bottom, .small)
            .frame(maxWidth: .infinity, alignment: .leading)
            .accessibilityIdentifier("settings.voice.modelNote")
    }

    private func modelNote(_ saved: JarvisVoiceSettings, _ chosen: VoiceModelChoice) -> String {
        guard saved.liveIsAvailable else {
            guard saved.voiceModelShared != nil else {
                return chosen == .live ? JarvisSettingsCopy.voiceModelStoredLiveUnavailableNote
                    : JarvisSettingsCopy.voiceModelUnavailableNote
            }
            let why = chosen == .live ? JarvisSettingsCopy.voiceModelStoredLiveUnavailableNote
                : JarvisSettingsCopy.liveNotAvailableNote
            return "\(why) \(JarvisSettingsCopy.voiceSharedNote)"
        }
        // No flag means an older server with a model per device. With one, any choice made here is used by both.
        guard saved.voiceModelShared != nil else {
            return chosen == .live ? JarvisSettingsCopy.voiceModelDeviceLiveNote : JarvisSettingsCopy.voiceModelDeviceNote
        }
        return chosen == .live ? JarvisSettingsCopy.voiceModelLiveNote : JarvisSettingsCopy.voiceModelNote
    }

    /// Why a choice was not saved: the server refused it, or a newer value was set elsewhere.
    @ViewBuilder
    private func noticeLine(_ message: String) -> some View {
        HStack(spacing: 0) {
            JarvisStatusMark(kind: .caution, title: message)
            Spacer(minLength: 0)
        }
        .font(JarvisFont.font(size: 12))
        .jarvisPadding(.horizontal, .large)
        .jarvisPadding(.vertical, .xSmall)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("settings.voice.notice")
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
