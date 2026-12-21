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
    static let iPhoneTitle = "This iPhone"
    static let iPhoneNote = "Saved as you change them and used by the next voice session on this iPhone. The Windows app keeps its own voice settings. The model and reasoning above are shared."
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

/// Settings > Models > Voice role: the voice options for this iPhone (contract v3, `scope=iphone`), starting with the
/// voice model (Realtime 2.1 or Live 1.2) and including the greeting, inside the existing Voice role panel under its
/// shared model and reasoning. Dropdowns and switches save at once, the slider when released; rapid changes are one
/// write at a time and the last choice wins. A failed save or a change made elsewhere keeps what was chosen.
struct JarvisOwnerVoiceRows: View {
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisOwnerControls) private var owner
    // Only a server that does not know the per-device voice model leaves it to this device.
    @State private var legacyChoice = VoiceModelPreference.load()
    let language: JarvisAppLanguage
    var readOnly = false

    var body: some View {
        if let owner {
            rows(owner).task { await owner.loadVoice() }
        }
    }

    @ViewBuilder
    private func rows(_ owner: JarvisOwnerControlsModel) -> some View {
        JarvisDivider()
        VStack(alignment: .leading, spacing: 2) {
            Text(JarvisOwnerSettingsCopy.iPhoneTitle)
                .font(JarvisFont.font(size: 12, weight: .semibold))
                .foregroundStyle(design.palette.inkMuted)
            Text(JarvisOwnerSettingsCopy.iPhoneNote)
                .font(JarvisFont.font(size: 12))
                .foregroundStyle(design.palette.inkFaint)
                .fixedSize(horizontal: false, vertical: true)
        }
        .jarvisPadding(.horizontal, .large)
        .jarvisPadding(.vertical, .small)
        .frame(maxWidth: .infinity, alignment: .leading)
        if let saved = owner.voice.value, let shown = owner.voiceField.displayed {
            if let failure = owner.voice.failure {
                JarvisOwnerStaleLine(failure: failure, loadedAt: owner.voice.loadedAt, language: language,
                                     identifier: "settings.voice.stale") { Task { await owner.loadVoice() } }
            }
            fields(owner, saved, shown)
            if let refusal = owner.voiceModelRefusal {
                refusalLine(refusal)
            } else {
                JarvisAutosaveLine(
                    field: owner.voiceField,
                    conflictMessage: "Voice settings changed elsewhere. Your choices are kept.",
                    identifier: "settings.voice"
                )
            }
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
        JarvisSettingsDropdownRow(
            title: JarvisOwnerSettingsCopy.voice,
            options: saved.voices.map { .init(id: $0, title: $0.capitalized) },
            selection: shown.voice, isUnsaved: base.map { $0.voice != shown.voice } ?? false, isDisabled: readOnly,
            identifier: "settings.voice.voice"
        ) { value in owner.editVoice { $0.voice = value } }
        JarvisSettingsSliderRow(
            title: JarvisOwnerSettingsCopy.speed, value: shown.speed, range: saved.speedRange,
            step: saved.speedStep, fractionDigits: 2, isUnsaved: base.map { $0.speed != shown.speed } ?? false,
            isDisabled: readOnly, identifier: "settings.voice.speed"
        ) { value in owner.editVoice { $0.speed = (value / saved.speedStep).rounded() * saved.speedStep } }
        JarvisSettingsDropdownRow(
            title: JarvisOwnerSettingsCopy.eagerness,
            options: saved.eagernessChoices.map { .init(id: $0, title: jarvisSettingsOptionTitle($0, language: language)) },
            selection: shown.turnDetectionEagerness,
            isUnsaved: base.map { $0.turnDetectionEagerness != shown.turnDetectionEagerness } ?? false,
            isDisabled: readOnly, identifier: "settings.voice.eagerness"
        ) { value in owner.editVoice { $0.turnDetectionEagerness = value } }
        JarvisSettingsDropdownRow(
            title: JarvisOwnerSettingsCopy.noise,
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

    /// The voice model of this device, the first row of the voice options. Choosing it saves the choice on the server
    /// for this iPhone and the next Voice call uses it; nothing is started, ended or moved by the change. A choice the
    /// server cannot take is not saved and is explained in place of the save status. Live 1.2 is offered only while the
    /// server says it is available, except that a stored Live stays visible and can be switched back to Realtime 2.1.
    @ViewBuilder
    private func modelRow(
        _ owner: JarvisOwnerControlsModel, _ saved: JarvisVoiceSettings, _ shown: JarvisVoiceValues,
        _ base: JarvisVoiceValues?
    ) -> some View {
        let realtime = JarvisSettingsDropdownRow.Option(id: VoiceModelChoice.realtime.rawValue, title: JarvisSettingsCopy.voiceRealtime)
        let live = JarvisSettingsDropdownRow.Option(id: VoiceModelChoice.live.rawValue, title: JarvisSettingsCopy.voiceLive)
        if saved.choosesVoiceModel {
            let chosen = shown.voiceModel ?? .realtime
            let storedLiveUnavailable = chosen == .live && !saved.liveIsAvailable
            let options = saved.liveIsAvailable || chosen == .live ? [realtime, live] : [realtime]
            JarvisSettingsDropdownRow(
                title: JarvisSettingsCopy.voiceModel,
                note: storedLiveUnavailable ? JarvisSettingsCopy.voiceModelStoredLiveUnavailableNote
                    : saved.liveIsAvailable ? JarvisSettingsCopy.voiceModelNote : JarvisSettingsCopy.voiceModelUnavailableNote,
                options: options, selection: chosen.rawValue,
                isUnsaved: base.map { $0.voiceModel != shown.voiceModel } ?? false,
                isDisabled: readOnly || options.count < 2, showsDivider: false, identifier: "settings.voice.model"
            ) { value in
                guard let choice = VoiceModelChoice(rawValue: value) else { return }
                owner.editVoice { $0.voiceModel = choice }
            }
        } else {
            // A server that does not know the per-device model leaves the choice to this device, so Live stays
            // reachable there until the server is replaced. Only Realtime is known to be available, and it is said so;
            // a Live chosen earlier stays chosen: nothing here rewrites it, and a Voice start never turns it into Realtime.
            JarvisSettingsDropdownRow(
                title: JarvisSettingsCopy.voiceModel, note: JarvisSettingsCopy.voiceModelLegacyNote,
                options: [
                    .init(id: realtime.id, title: realtime.title, note: JarvisSettingsCopy.voiceModelAvailable),
                    .init(id: live.id, title: live.title, note: JarvisSettingsCopy.voiceModelNotConfirmed),
                ],
                selection: legacyChoice.rawValue, isDisabled: readOnly,
                showsDivider: false, identifier: "settings.voice.model"
            ) { value in
                guard let choice = VoiceModelChoice(rawValue: value) else { return }
                legacyChoice = choice
                VoiceModelPreference.save(choice)
            }
        }
    }

    /// Why a chosen voice model was not saved. It replaces the save status, so "Saved" is never shown for a refusal.
    @ViewBuilder
    private func refusalLine(_ message: String) -> some View {
        HStack(spacing: 0) {
            JarvisStatusMark(kind: .critical, title: message)
            Spacer(minLength: 0)
        }
        .font(JarvisFont.font(size: 12))
        .jarvisPadding(.horizontal, .large)
        .jarvisPadding(.vertical, .xSmall)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("settings.voice.modelRefusal")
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
