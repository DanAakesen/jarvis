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
    static let scheduleNote = "Copenhagen time. The morning and evening briefings and each digest run at these times. The morning briefing must be earlier than the evening one."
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
}

/// The proactive options that live on the Proactive Settings tab next to the budget: daily limits and what has
/// been used today, briefing and digest times, repository events, the X post allowance and the priority text.
/// Opening the tab never writes. Limits, times and repository events follow the page's draft and its save; the X
/// allowance and the priority text save in place the same way (the allowance when its field is left, the priority
/// text when it is left) and keep what the owner typed when a save fails or the value changed elsewhere. All of
/// them are shared with Windows and Chat.
struct JarvisProactiveOwnerSettingsPanels: View {
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.jarvisOwnerControls) private var owner

    let model: JarvisProactiveSettingsModel
    let language: JarvisAppLanguage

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
        let scheduleIssues = [JarvisProactiveIssue.invalidScheduleTime, .briefingOrder].filter { draft?.issues.contains($0) == true }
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
                ForEach(scheduleIssues, id: \.localizationKey) { issue in
                    Text(jarvisInsightsText(issue.localizationKey, language))
                        .font(JarvisFont.font(size: 12))
                        .foregroundStyle(design.palette.critical)
                        .jarvisPadding(.horizontal, .large)
                        .jarvisPadding(.bottom, .small)
                        .accessibilityIdentifier("settings.proactive.\(issue == .briefingOrder ? "briefingOrder" : "scheduleTime").issue")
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

    private var xAllowancePanel: some View {
        let posts = model.editor?.saved.xDailyPosts
        let cap = model.xCapField
        return JarvisSettingsGroupPanel(title: JarvisProactiveOwnerCopy.xTitle, note: JarvisProactiveOwnerCopy.xNote) {
            VStack(alignment: .leading, spacing: 0) {
                JarvisSettingsNumberRow(
                    title: "Posts per day", note: postsNote(posts),
                    value: model.displayedXCap.map { .integer($0) },
                    range: Double(JarvisXAllowance.range.lowerBound)...Double(JarvisXAllowance.range.upperBound),
                    isUnsaved: cap.isUnsaved, isDisabled: !canEdit, showsDivider: false,
                    identifier: "settings.proactive.xDailyPostCap",
                    onChange: { value in
                        if let whole = value.integerValue { model.editXCap(whole, timing: .staged) }
                    },
                    onCommit: { cap.commit() },
                    onInvalid: { cap.discard() }
                )
                JarvisAutosaveLine(
                    field: cap,
                    conflictMessage: "The allowance changed elsewhere (now \(model.editor?.saved.xDailyPostCap.map(String.init) ?? "unknown")). Your number is kept.",
                    identifier: "settings.proactive.xDailyPostCap"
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

    // MARK: Priority instructions

    private var priorityPanel: some View {
        let field = model.priorityField
        let text = model.displayedPriorityText
        let invalid = field.draft != nil && !JarvisProactiveSettingsModel.isValidPriority(text)
        return JarvisSettingsGroupPanel(title: JarvisProactiveOwnerCopy.priorityTitle, note: JarvisProactiveOwnerCopy.priorityNote) {
            VStack(alignment: .leading, spacing: 0) {
                JarvisSettingsTextRow(
                    title: JarvisProactiveOwnerCopy.priorityTitle, text: text,
                    limit: JarvisProactivePriority.textLength.upperBound, multiline: true,
                    error: invalid ? JarvisProactiveOwnerCopy.priorityError : nil,
                    isUnsaved: field.isUnsaved, isDisabled: !canEdit, showsDivider: false,
                    identifier: "settings.proactive.priority",
                    onChange: { model.editPriority($0) },
                    onCommit: { model.commitPriority() }
                )
                JarvisAutosaveLine(
                    field: field,
                    conflictMessage: "The priority text changed elsewhere. Yours is kept.",
                    identifier: "settings.proactive.priority"
                )
            }
        }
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
