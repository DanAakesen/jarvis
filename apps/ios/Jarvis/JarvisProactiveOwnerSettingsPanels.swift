import JarvisCore
import SwiftUI

private enum JarvisProactiveOwnerCopy {
    static let limitsTitle = "Daily limits"
    static let limitsNote = "Per day, Copenhagen time. 0 turns the stream off for the day."
    static let outreach = "Messages Jarvis starts"
    static let xChecks = "X checks"
    static let repositoryEvents = "GitHub repository events"
    static let repositoryEventsNote = "Let activity in your repositories wake Jarvis. Off by default."
    static let scheduleTitle = "Briefing times"
    static let scheduleNote = "Copenhagen time. The morning and evening briefings and each digest run at these times."
    static let morning = "Morning briefing"
    static let evening = "Evening briefing"
    static let digest = "Digest"
    static let addDigest = "Add a digest time"
    static let removeDigest = "Remove this digest time"
    static let xTitle = "X post allowance"
    static let xNote = "How many posts from watched accounts Jarvis may read per UTC day. 0 pauses reading until the next day."
    static let priorityTitle = "Priority instructions"
    static let priorityNote = "What Jarvis should always treat as important. It reads this before it decides what to tell you."
    static let priorityError = "Use 20 to 4,000 characters."
    static let capError = "Use a whole number from 0 to 1,000."
}

/// The proactive options that live on the Proactive Settings tab next to the budget: daily limits and what has
/// been used today, briefing and digest times, repository events, the X post allowance and the priority text.
/// Opening the tab never writes. Limits, times and repository events follow the page's draft and its save;
/// the X allowance and the priority text are explicit Save fields that keep what the owner typed when a save fails
/// or the value changed elsewhere.
struct JarvisProactiveOwnerSettingsPanels: View {
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.jarvisOwnerControls) private var owner

    let model: JarvisProactiveSettingsModel
    let language: JarvisAppLanguage

    @State private var capText: String?
    @State private var lastGuarded: Guarded?
    @State private var guardedOutcome: JarvisProactiveSettingsModel.GuardedOutcome?
    @FocusState private var capFocused: Bool

    private enum Guarded { case priority, xCap }

    private var draft: JarvisProactiveSettingsDraft? { model.draft }
    private var canEdit: Bool { model.canEdit }

    private func isUnsaved<V: Equatable>(_ keyPath: KeyPath<JarvisProactiveSettingsDraft, V>) -> Bool {
        model.isUnsaved(keyPath)
    }

    var body: some View {
        JarvisThemeVStack(alignment: .leading, spacing: .large) {
            if hasLimits { limitsPanel.jarvisTypeBoundary() }
            if draft?.briefingMorning != nil { schedulePanel.jarvisTypeBoundary() }
            if model.editor?.saved.xDailyPostCap != nil { xAllowancePanel.jarvisTypeBoundary() }
            if model.editor?.saved.eventPriority != nil { priorityPanel.jarvisTypeBoundary() }
        }
        .task { await owner?.loadLimits() }
    }

    private var hasLimits: Bool {
        draft?.dailyOutreachLimit != nil || draft?.dailyXWatchChecksLimit != nil || draft?.repositoryEvents != nil
    }

    // MARK: Daily limits and repository events

    private var limitsPanel: some View {
        let usage = owner?.limits.value?.usage
        return JarvisSettingsGroupPanel(title: JarvisProactiveOwnerCopy.limitsTitle, note: JarvisProactiveOwnerCopy.limitsNote) {
            VStack(alignment: .leading, spacing: 0) {
                if let value = draft?.dailyOutreachLimit {
                    JarvisSettingsStepperRow(
                        title: JarvisProactiveOwnerCopy.outreach, note: usageNote(usage?.outreach), value: value,
                        range: JarvisProactiveSettingsDraft.dailyLimitRange,
                        isUnsaved: isUnsaved(\.dailyOutreachLimit), isDisabled: !canEdit, showsDivider: false,
                        identifier: "settings.proactive.dailyOutreachLimit"
                    ) { next in model.edit { $0.dailyOutreachLimit = next } }
                }
                if let value = draft?.dailyXWatchChecksLimit {
                    JarvisSettingsStepperRow(
                        title: JarvisProactiveOwnerCopy.xChecks, note: usageNote(usage?.xWatchChecks), value: value,
                        range: JarvisProactiveSettingsDraft.dailyLimitRange,
                        isUnsaved: isUnsaved(\.dailyXWatchChecksLimit), isDisabled: !canEdit,
                        showsDivider: draft?.dailyOutreachLimit != nil,
                        identifier: "settings.proactive.dailyXWatchChecksLimit"
                    ) { next in model.edit { $0.dailyXWatchChecksLimit = next } }
                }
                if let enabled = draft?.repositoryEvents {
                    JarvisSettingsSwitchRow(
                        title: JarvisProactiveOwnerCopy.repositoryEvents, note: JarvisProactiveOwnerCopy.repositoryEventsNote,
                        isOn: Binding(get: { enabled }, set: { next in model.edit { $0.repositoryEvents = next } }),
                        isUnsaved: isUnsaved(\.repositoryEvents), isDisabled: !canEdit,
                        showsDivider: draft?.dailyOutreachLimit != nil || draft?.dailyXWatchChecksLimit != nil,
                        identifier: "settings.proactive.repositoryEvents"
                    )
                }
            }
        }
    }

    /// Used today against the limit, as the server counted it. A count the server did not give stays unknown.
    private func usageNote(_ stream: JarvisDailyLimitUsage.Stream?) -> String? {
        guard let stream else { return nil }
        guard let used = stream.used else { return "Today's count is not available." }
        var parts = ["Today: \(used) used"]
        if let limit = stream.limit { parts[0] += " of \(limit)" }
        if stream.disabledByLimit == true { parts.append("Paused until tomorrow") }
        return parts.joined(separator: ". ")
    }

    // MARK: Briefing and digest times

    private var schedulePanel: some View {
        let digests = draft?.digestTimes ?? []
        let issue = draft?.issues.contains(.invalidScheduleTime) == true
        return JarvisSettingsGroupPanel(title: JarvisProactiveOwnerCopy.scheduleTitle, note: JarvisProactiveOwnerCopy.scheduleNote) {
            VStack(alignment: .leading, spacing: 0) {
                timeRow(JarvisProactiveOwnerCopy.morning, value: draft?.briefingMorning, unsaved: isUnsaved(\.briefingMorning),
                        divider: false, identifier: "settings.proactive.briefingMorning") { value in
                    model.edit { $0.briefingMorning = value }
                }
                timeRow(JarvisProactiveOwnerCopy.evening, value: draft?.briefingEvening, unsaved: isUnsaved(\.briefingEvening),
                        divider: true, identifier: "settings.proactive.briefingEvening") { value in
                    model.edit { $0.briefingEvening = value }
                }
                ForEach(Array(digests.enumerated()), id: \.offset) { index, value in
                    timeRow("\(JarvisProactiveOwnerCopy.digest) \(index + 1)", value: value, unsaved: isUnsaved(\.digestTimes),
                            divider: true, identifier: "settings.proactive.digest.\(index)",
                            onRemove: digests.count > 1 ? { removeDigest(at: index) } : nil) { next in
                        model.edit { draft in
                            guard var list = draft.digestTimes, list.indices.contains(index) else { return }
                            list[index] = next
                            draft.digestTimes = list
                        }
                    }
                }
                if JarvisProactiveSchedule.nextDigestTime(after: digests) != nil {
                    JarvisSettingsNavRow(
                        title: JarvisProactiveOwnerCopy.addDigest, isDisabled: !canEdit, showsDivider: true,
                        identifier: "settings.proactive.digest.add"
                    ) { addDigest() }
                }
                if issue {
                    Text(jarvisInsightsText(JarvisProactiveIssue.invalidScheduleTime.localizationKey, language))
                        .font(JarvisFont.font(size: 12))
                        .foregroundStyle(design.palette.critical)
                        .jarvisPadding(.horizontal, .large)
                        .jarvisPadding(.bottom, .small)
                }
            }
        }
    }

    private func timeRow(
        _ title: String, value: String?, unsaved: Bool, divider: Bool, identifier: String,
        onRemove: (() -> Void)? = nil, onChange: @escaping (String) -> Void
    ) -> some View {
        JarvisSettingsRow(title: title, isUnsaved: unsaved, showsDivider: divider) {
            HStack(spacing: theme.spacing.xSmall) {
                DatePicker(title, selection: timeBinding(value, onChange), displayedComponents: .hourAndMinute)
                    .labelsHidden()
                    .environment(\.timeZone, JarvisProactiveTime.zone)
                    .environment(\.calendar, JarvisProactiveTime.calendar)
                    .disabled(!canEdit)
                    .accessibilityLabel(title)
                    .accessibilityIdentifier(identifier)
                if let onRemove {
                    JarvisIconButton(title: JarvisProactiveOwnerCopy.removeDigest, systemImage: "minus.circle",
                                     identifier: "\(identifier).remove", isDisabled: !canEdit, action: onRemove)
                }
            }
        }
    }

    private func timeBinding(_ value: String?, _ set: @escaping (String) -> Void) -> Binding<Date> {
        Binding(
            get: { JarvisProactiveTime.date(value) },
            set: { set(JarvisProactiveTime.string($0)) }
        )
    }

    private func addDigest() {
        model.edit { draft in
            guard let list = draft.digestTimes, let next = JarvisProactiveSchedule.nextDigestTime(after: list) else { return }
            draft.digestTimes = list + [next]
        }
    }

    private func removeDigest(at index: Int) {
        model.edit { draft in
            guard var list = draft.digestTimes, list.count > 1, list.indices.contains(index) else { return }
            list.remove(at: index)
            draft.digestTimes = list
        }
    }

    // MARK: X post allowance

    private var capBinding: Binding<String> {
        Binding(
            get: { capText ?? model.displayedXCap.map(String.init) ?? "" },
            set: { raw in
                capText = raw
                if let value = Int(raw), JarvisXAllowance.range.contains(value) { model.stageXCap(value) }
            }
        )
    }

    private var capInvalid: Bool {
        guard let capText else { return false }
        guard let value = Int(capText) else { return true }
        return !JarvisXAllowance.range.contains(value)
    }

    private var xAllowancePanel: some View {
        let posts = model.editor?.saved.xDailyPosts
        let stale = model.isXCapStale
        let dirty = model.isXCapDirty || capInvalid
        return JarvisSettingsGroupPanel(title: JarvisProactiveOwnerCopy.xTitle, note: JarvisProactiveOwnerCopy.xNote) {
            VStack(alignment: .leading, spacing: 0) {
                JarvisSettingsRow(title: "Posts per day", note: postsNote(posts), isUnsaved: dirty, showsDivider: false) {
                    JarvisSettingsTextEntry(
                        text: capBinding, placeholder: "0", hasError: capInvalid || stale,
                        identifier: "settings.proactive.xDailyPostCap", focus: $capFocused
                    )
                    .keyboardType(.numberPad)
                    .multilineTextAlignment(.trailing)
                    .monospacedDigit()
                    .frame(maxWidth: JarvisSettingsLayout.hexWidth)
                    .disabled(!canEdit)
                    .onSubmit { capFocused = false }
                }
                if stale {
                    JarvisOwnerStaleNotice(
                        message: "The allowance changed elsewhere. Your number is kept; the latest is \(model.editor?.saved.xDailyPostCap.map(String.init) ?? "unknown").",
                        identifier: "settings.proactive.xDailyPostCap.stale",
                        onKeep: { model.keepMyXCap() },
                        onUseLatest: { capText = nil; model.discardStagedXCap() }
                    )
                } else if capInvalid {
                    Text(JarvisProactiveOwnerCopy.capError)
                        .font(JarvisFont.font(size: 12))
                        .foregroundStyle(design.palette.critical)
                        .jarvisPadding(.horizontal, .large)
                        .jarvisPadding(.bottom, .small)
                }
                JarvisOwnerSaveBar(
                    isDirty: dirty,
                    canSave: canEdit && model.isXCapDirty && !capInvalid && !stale,
                    isSaving: model.guardedSaving,
                    message: guardedMessage(.xCap),
                    isBadMessage: guardedIsBad(.xCap),
                    identifier: "settings.proactive.xDailyPostCap",
                    onSave: { Task { await commitCap() } },
                    onReset: { capText = nil; model.discardStagedXCap(); guardedOutcome = nil }
                )
            }
        }
    }

    private func postsNote(_ posts: JarvisXDailyPosts?) -> String? {
        guard let posts else { return nil }
        guard let received = posts.received else { return "Today's count is not available." }
        var note = "Today (UTC): \(received) read of \(posts.cap)"
        if posts.pausedByCap { note += ". Paused until the day changes" }
        return note
    }

    private func commitCap() async {
        capFocused = false
        lastGuarded = .xCap
        let outcome = await model.commitStagedXCap()
        guardedOutcome = outcome
        if outcome == .saved || outcome == .unchanged { capText = nil }
    }

    // MARK: Priority instructions

    private var priorityPanel: some View {
        let text = model.displayedPriorityText
        let length = text.trimmingCharacters(in: .whitespacesAndNewlines).count
        let tooShortOrLong = model.stagedPriorityText != nil && !JarvisProactivePriority.textLength.contains(length)
        let stale = model.isPriorityStale
        return JarvisSettingsGroupPanel(title: JarvisProactiveOwnerCopy.priorityTitle, note: JarvisProactiveOwnerCopy.priorityNote) {
            VStack(alignment: .leading, spacing: 0) {
                JarvisSettingsTextRow(
                    title: JarvisProactiveOwnerCopy.priorityTitle, text: text,
                    limit: JarvisProactivePriority.textLength.upperBound, multiline: true,
                    error: tooShortOrLong ? JarvisProactiveOwnerCopy.priorityError : nil,
                    isUnsaved: model.isPriorityDirty, isDisabled: !canEdit, showsDivider: false,
                    identifier: "settings.proactive.priority",
                    onChange: { model.stagePriorityText($0) }
                )
                if stale {
                    JarvisOwnerStaleNotice(
                        message: "The priority text changed elsewhere. Yours is kept.",
                        identifier: "settings.proactive.priority.stale",
                        onKeep: { model.keepMyPriority() },
                        onUseLatest: { model.discardStagedPriority() }
                    )
                }
                JarvisOwnerSaveBar(
                    isDirty: model.isPriorityDirty,
                    canSave: canEdit && model.isPriorityDirty && !tooShortOrLong && !stale,
                    isSaving: model.guardedSaving,
                    message: guardedMessage(.priority),
                    isBadMessage: guardedIsBad(.priority),
                    identifier: "settings.proactive.priority",
                    onSave: { Task { await commitPriority() } },
                    onReset: { model.discardStagedPriority(); guardedOutcome = nil }
                )
            }
        }
    }

    private func commitPriority() async {
        lastGuarded = .priority
        guardedOutcome = await model.commitStagedPriority()
    }

    // MARK: Outcomes

    private func guardedMessage(_ which: Guarded) -> String? {
        guard lastGuarded == which, let outcome = guardedOutcome else { return nil }
        switch outcome {
        case .saved: return "Saved."
        case .unchanged, .conflict: return nil
        case .invalid: return "That value cannot be saved."
        case .readOnly: return JarvisSettingsLocalization.string(.readOnly, language: language)
        case .unavailable: return "Not available from this server."
        case .failed(let failure): return JarvisOwnerCopy.failure(failure, language: language) + " Your text is kept."
        }
    }

    private func guardedIsBad(_ which: Guarded) -> Bool {
        guard lastGuarded == which, let outcome = guardedOutcome else { return false }
        return outcome != .saved
    }
}

/// Briefing and digest times are `HH:MM` in Copenhagen time. A picker works on a date, so the clock time is carried on
/// a fixed UTC day and read back the same way, which keeps the picked hour and minute exactly as shown.
enum JarvisProactiveTime {
    static let zone = TimeZone(secondsFromGMT: 0) ?? .current

    static let calendar: Calendar = {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = zone
        return calendar
    }()

    static func date(_ value: String?) -> Date {
        let minutes = value.flatMap(JarvisProactiveSchedule.minutes(_:)) ?? 0
        return Date(timeIntervalSince1970: TimeInterval(minutes * 60))
    }

    static func string(_ date: Date) -> String {
        let parts = calendar.dateComponents([.hour, .minute], from: date)
        return JarvisProactiveSchedule.time(minutes: (parts.hour ?? 0) * 60 + (parts.minute ?? 0))
    }
}
