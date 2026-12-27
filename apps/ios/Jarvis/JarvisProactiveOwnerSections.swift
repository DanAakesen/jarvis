import JarvisCore
import SwiftUI

/// A titled section that reads one owner-control slot: a loading panel, a failure (or "not on this server yet")
/// while nothing has been read, and the last good value with its read time when a refresh fails. Reading never
/// writes.
struct JarvisOwnerSlotSection<Value: Equatable & Sendable, Content: View>: View {
    @Environment(\.jarvisTheme) private var theme
    let title: String
    var count: Int?
    let slot: JarvisOwnerSlot<Value>
    let language: JarvisAppLanguage
    let identifier: String
    let retry: () -> Void
    @ViewBuilder let content: (Value) -> Content

    var body: some View {
        JarvisThemeVStack(alignment: .leading, spacing: .small) {
            JarvisGroupHeading(title: title, count: slot.value == nil ? nil : count)
            if let value = slot.value {
                JarvisThemeVStack(alignment: .leading, spacing: .xSmall) {
                    if let failure = slot.failure {
                        JarvisOwnerStaleLine(
                            failure: failure, loadedAt: slot.loadedAt, language: language,
                            identifier: "\(identifier).stale", retry: retry
                        )
                    }
                    content(value).jarvisStale(slot.failure != nil)
                }
            } else {
                JarvisPanel {
                    JarvisOwnerSlotPlaceholder(
                        isLoading: slot.isLoading || slot.failure == nil, failure: slot.failure,
                        loadingTitle: "Reading \(title.lowercased())", failureTitle: "Could not read \(title.lowercased())",
                        language: language, identifier: identifier, retry: retry
                    )
                }
            }
        }
        .accessibilityIdentifier(identifier)
    }
}

/// One dense row: a title and a time, then lines of detail, each with a status dot, and an optional control.
struct JarvisOwnerDetailRow<Accessory: View>: View {
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    let title: String
    var trailing: String?
    var lines: [(text: String, tone: JarvisStatusDot.Tone)] = []
    var showsTopDivider = false
    @ViewBuilder let accessory: () -> Accessory

    var body: some View {
        let palette = design.palette
        VStack(alignment: .leading, spacing: 0) {
            if showsTopDivider { JarvisDivider() }
            JarvisThemeVStack(alignment: .leading, spacing: .xSmall) {
                HStack(alignment: .firstTextBaseline, spacing: theme.spacing.small) {
                    Text(title).jarvisType(.body).foregroundStyle(palette.ink).fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: 0)
                    if let trailing {
                        Text(trailing).jarvisType(.caption).monospacedDigit().foregroundStyle(palette.inkMuted)
                    }
                }
                ForEach(Array(lines.enumerated()), id: \.offset) { _, line in
                    HStack(alignment: .firstTextBaseline, spacing: theme.spacing.small) {
                        JarvisStatusDot(tone: line.tone)
                        Text(line.text)
                            .jarvisType(.caption)
                            .foregroundStyle(palette.inkMuted)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                accessory()
            }
            .jarvisPadding(.horizontal, .large)
            .jarvisPadding(.vertical, .medium)
        }
        .accessibilityElement(children: .contain)
    }
}

// MARK: - Quiet diagnostics (Checks, in the latest panel)

/// Why the last check was quiet, from the PI brain's own diagnostic. "Delivered" is shown only when the server
/// confirmed a message; every other state says what it is and never reads as a delivery.
struct JarvisProactiveQuietDiagnosticRows: View {
    let diagnostic: PiBrainStatus.QuietDiagnostic
    let language: JarvisAppLanguage

    var body: some View {
        JarvisKeyValueRow(
            label: "Last result", value: statusText, tone: tone, showsTopDivider: true
        )
        if let summary = diagnostic.summary, !summary.isEmpty {
            JarvisKeyValueRow(label: "Why", value: summary, showsTopDivider: true)
        } else if let reason = diagnostic.reason {
            JarvisKeyValueRow(label: "Why", value: reason.replacingOccurrences(of: "_", with: " "), showsTopDivider: true)
        }
        if let checked = JarvisOwnerCopy.iso(diagnostic.lastSuccessfulCheckAt, language: language) {
            JarvisKeyValueRow(label: "Last good check", value: checked, isMono: true, showsTopDivider: true)
        }
        if let health = diagnostic.sourceHealth {
            let groups: [(String, [String])] = [
                ("Missing sources", health.missing), ("Stale sources", health.stale),
                ("Failed sources", health.failed), ("Turned off", health.disabled),
            ]
            ForEach(groups.filter { !$0.1.isEmpty }, id: \.0) { group in
                JarvisKeyValueRow(label: group.0, value: group.1.joined(separator: ", "), tone: .warn, showsTopDivider: true)
            }
        }
        if let bypass = diagnostic.lastUrgentSpacingBypass,
           let at = JarvisOwnerCopy.iso(bypass.at, language: language) {
            JarvisKeyValueRow(label: "Urgent bypass", value: at, isMono: true, showsTopDivider: true)
        }
    }

    private var statusText: String {
        if diagnostic.isDelivered { return "Delivered" }
        switch diagnostic.status {
        case "delivered": return "Not confirmed as delivered"
        case "quiet": return "Quiet on purpose"
        case "delayed": return "Delayed"
        case "blocked": return "Blocked"
        case "failed": return "Failed to deliver"
        default: return "Unknown"
        }
    }

    private var tone: JarvisStatusDot.Tone {
        if diagnostic.isDelivered { return .ok }
        switch diagnostic.status {
        case "failed", "blocked": return .bad
        case "delayed", "delivered": return .warn
        default: return .neutral
        }
    }
}

// MARK: - Watches (Checks)

/// What Jarvis watches for Dan: each derived watch with its coverage and when it last told him something, the
/// standing watches, and how many priorities no watch covers. "Not checked" is never the same as "not covered".
struct JarvisProactiveWatchesSection: View {
    @Environment(\.jarvisOwnerControls) private var owner
    let reloadToken: Int
    let language: JarvisAppLanguage
    @State private var showsAll = false
    @State private var showsStopped = false

    var body: some View {
        if let owner {
            JarvisOwnerSlotSection(
                title: "Watches", count: owner.watches.value.map { $0.derived.count + $0.standing.count },
                slot: owner.watches, language: language, identifier: "proactive.watches",
                retry: { Task { await owner.loadWatches() } }
            ) { snapshot in list(snapshot) }
            .task(id: reloadToken) { await owner.loadWatches() }
        }
    }

    private func list(_ snapshot: JarvisWatchesSnapshot) -> some View {
        JarvisPanel(isFlush: true) {
            VStack(alignment: .leading, spacing: 0) {
                notices(snapshot)
                let derived = showsAll ? snapshot.derived : Array(snapshot.derived.prefix(5))
                ForEach(Array(derived.enumerated()), id: \.element.id) { index, watch in
                    JarvisOwnerDetailRow(
                        title: watch.title, trailing: JarvisOwnerCopy.iso(watch.checkedAt, language: language),
                        lines: lines(watch), showsTopDivider: index > 0 || hasNotices(snapshot)
                    ) { EmptyView() }
                }
                if !showsAll, snapshot.derived.count > 5 {
                    JarvisOpsRow(
                        title: "\(snapshot.derived.count - 5) more watches", showsChevron: true, showsTopDivider: true,
                        identifier: "proactive.watches.more"
                    ) { showsAll = true }
                }
                ForEach(Array(snapshot.standing.enumerated()), id: \.element.id) { _, standing in
                    JarvisOwnerDetailRow(
                        title: standing.title, trailing: JarvisOwnerCopy.iso(standing.lastLook, language: language),
                        lines: standingLines(standing), showsTopDivider: true
                    ) { EmptyView() }
                }
                if snapshot.derived.isEmpty, snapshot.standing.isEmpty, !snapshot.isIncomplete {
                    JarvisEmptyState(title: "Nothing watched yet", message: "Jarvis adds watches itself as it learns what matters.")
                }
                if !snapshot.stopped.isEmpty {
                    JarvisOpsRow(
                        title: showsStopped ? "Hide stopped watches" : "\(snapshot.stopped.count) stopped",
                        showsChevron: true, showsTopDivider: true, identifier: "proactive.watches.stopped"
                    ) { showsStopped.toggle() }
                    if showsStopped {
                        ForEach(snapshot.stopped) { stopped in
                            JarvisOwnerDetailRow(
                                title: stopped.title, trailing: JarvisOwnerCopy.iso(stopped.closedAt, language: language),
                                lines: [(stopped.reason ?? (stopped.byOwner == true ? "Stopped by you" : "Stopped"), .neutral)],
                                showsTopDivider: true
                            ) { EmptyView() }
                        }
                    }
                }
            }
        }
        .accessibilityIdentifier("proactive.watches.list")
    }

    private func hasNotices(_ snapshot: JarvisWatchesSnapshot) -> Bool {
        snapshot.isIncomplete || snapshot.paused == true || snapshot.uncoveredCount > 0 || snapshot.unknownCount > 0
            || snapshot.prioritiesUnavailable == true
    }

    @ViewBuilder
    private func notices(_ snapshot: JarvisWatchesSnapshot) -> some View {
        if snapshot.paused == true {
            notice("Proactive is paused, so no watch is being checked.", .warn)
        }
        if snapshot.isIncomplete {
            notice("Some of the watch picture could not be read. What is shown may be incomplete.", .warn)
        }
        if snapshot.prioritiesUnavailable == true {
            notice("Coverage of your priorities could not be read.", .neutral)
        } else {
            if snapshot.uncoveredCount > 0 {
                notice("\(snapshot.uncoveredCount) of your priorities have no watch.", .warn)
            }
            if snapshot.unknownCount > 0 {
                notice("\(snapshot.unknownCount) priorities could not be checked yet. That is not the same as uncovered.", .neutral)
            }
        }
    }

    private func notice(_ text: String, _ tone: JarvisStatusDot.Tone) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            JarvisStatusDot(tone: tone)
            Text(text).jarvisType(.caption).fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
        }
        .jarvisPadding(.horizontal, .large)
        .jarvisPadding(.vertical, .small)
    }

    private func lines(_ watch: JarvisDerivedWatch) -> [(text: String, tone: JarvisStatusDot.Tone)] {
        var result: [(String, JarvisStatusDot.Tone)] = []
        if let why = watch.why, !why.isEmpty { result.append((why, .neutral)) }
        if let coverage = watch.coverage {
            if let gap = coverage.gap, !gap.isEmpty {
                result.append(("Coverage gap: \(gap)", .warn))
            } else if let confirmed = JarvisOwnerCopy.iso(coverage.verifiedAt, language: language) {
                result.append(("Picture checked \(confirmed)", .ok))
            } else {
                result.append(("Coverage not confirmed", .neutral))
            }
        } else {
            result.append(("Coverage not reported", .neutral))
        }
        if let told = watch.lastTold, let at = JarvisOwnerCopy.iso(told.at, language: language) {
            result.append(("Last told you \(at)" + (told.kind.map { " (\($0))" } ?? ""), .accent))
        } else {
            result.append(("No message from this watch on record", .neutral))
        }
        if let next = JarvisOwnerCopy.scheduledIso(watch.nextCheckAt, language: language) {
            result.append(("Next check \(next)", .neutral))
        }
        return result.map { (text: $0.0, tone: $0.1) }
    }

    private func standingLines(_ watch: JarvisStandingWatch) -> [(text: String, tone: JarvisStatusDot.Tone)] {
        var result: [(text: String, tone: JarvisStatusDot.Tone)] = []
        if let excerpt = watch.excerpt, !excerpt.isEmpty { result.append((excerpt, .neutral)) }
        if let next = JarvisOwnerCopy.scheduledIso(watch.nextLook, language: language) { result.append(("Next look \(next)", .neutral)) }
        return result
    }
}

// MARK: - Home briefing (Checks)

/// What Jarvis last made for Home and whether it is looking, in the words the Windows app uses. Reload only reads. "Ask
/// Jarvis to look again" is the one paid action: it is sent once when tapped, never when this tab opens, reloads or
/// watches, and it waits out the pause the server names. The Home budget is separate from the PI budget: an amount of
/// its own (0 turns Home's paid looks off) or the existing limits.
struct JarvisProactiveHomeBriefingSection: View {
    @Environment(\.jarvisOwnerControls) private var owner
    let reloadToken: Int
    let language: JarvisAppLanguage

    var body: some View {
        if let owner {
            let model = owner.homeBriefing
            TimelineView(.periodic(from: .now, by: 5)) { context in
                section(model, now: context.date)
            }
            .task(id: reloadToken) { await model.reload(force: false) }
            .onDisappear { model.stopWatching() }
        }
    }

    private func section(_ model: JarvisHomeBriefingModel, now: Date) -> some View {
        let presentation = model.presentation(now: now) { JarvisOwnerCopy.timestamp($0, language: language) ?? "" }
        return JarvisThemeVStack(alignment: .leading, spacing: .small) {
            JarvisGroupHeading(title: "Home briefing", count: nil)
            JarvisPanel(isFlush: true) {
                VStack(alignment: .leading, spacing: 0) {
                    JarvisOwnerDetailRow(title: presentation.headline, lines: lines(presentation)) { EmptyView() }
                        .jarvisStale(model.failure != nil)
                    budgetRows(model, presentation)
                    ceilingRows(model, now: now)
                    actions(model, presentation, now: now)
                }
            }
            .accessibilityIdentifier("proactive.home.panel")
        }
        .accessibilityIdentifier("proactive.home")
    }

    private func lines(_ presentation: JarvisHomeBriefingPresentation) -> [(text: String, tone: JarvisStatusDot.Tone)] {
        var result = presentation.lines.map { (text: $0, tone: JarvisStatusDot.Tone.neutral) }
        result += presentation.run.map { (text: $0, tone: JarvisStatusDot.Tone.accent) }
        if !presentation.request.isEmpty { result.append((text: presentation.request, tone: .neutral)) }
        return result
    }

    @ViewBuilder
    private func budgetRows(_ model: JarvisHomeBriefingModel, _ presentation: JarvisHomeBriefingPresentation) -> some View {
        if let budget = presentation.budget {
            JarvisOwnerDetailRow(
                title: "Home budget", lines: [(text: budget.ceiling, tone: .neutral)], showsTopDivider: true
            ) { EmptyView() }
            JarvisKeyValueRow(label: "Spent this month", value: budget.spent, isMono: true, showsTopDivider: true)
            JarvisKeyValueRow(label: "Held for looks in progress", value: budget.reserved, isMono: true, showsTopDivider: true)
        }
    }

    private func ceilingValue(_ ceiling: JarvisHomeCeiling?) -> JarvisSettingsValue? {
        guard case .amount(let value)? = ceiling else { return nil }
        return .number(value)
    }

    @ViewBuilder
    private func ceilingRows(_ model: JarvisHomeBriefingModel, now: Date) -> some View {
        if model.status != nil {
            let field = model.ceilingField
            let displayed = field.displayed
            let range = 0...JarvisHomeCeiling.maximumDkk
            JarvisSettingsNumberRow(
                title: "Monthly Home ceiling",
                note: "0–1000 DKK, up to four decimals. 0 turns Home's own paid looks off. Saved when you leave the field.",
                value: ceilingValue(displayed),
                range: range, isInteger: false,
                isUnsaved: field.isUnsaved, isDisabled: !model.canEditCeiling || model.held,
                showsDivider: true,
                identifier: "proactive.home.ceiling",
                onChange: { value in
                    if let amount = value.numberValue { model.editCeiling(.amount(amount)) }
                },
                onCommit: { field.commit() },
                onInvalid: { field.discard() }
            )
            JarvisAutosaveLine(
                field: field,
                conflictMessage: "The Home budget changed elsewhere. Your value is kept.",
                identifier: "proactive.home.ceiling"
            )
            if !model.ceilingNotice.isEmpty {
                Text(model.ceilingNotice)
                    .jarvisType(.caption)
                    .fixedSize(horizontal: false, vertical: true)
                    .jarvisPadding(.horizontal, .large)
                    .jarvisPadding(.vertical, .small)
                    .accessibilityIdentifier("proactive.home.ceiling.notice")
            }
            if displayed != .inherit {
                HStack(spacing: 8) {
                    Button("Use existing limits") { model.editCeiling(.inherit, timing: .now) }
                        .buttonStyle(JarvisDesignButtonStyle(.standard, isSmall: true))
                        .disabled(!model.canEditCeiling || field.isConflict)
                        .accessibilityIdentifier("proactive.home.ceiling.inherit")
                    Spacer(minLength: 0)
                }
                .jarvisPadding(.horizontal, .large)
                .jarvisPadding(.vertical, .small)
            }
        }
    }

    private func actions(_ model: JarvisHomeBriefingModel, _ presentation: JarvisHomeBriefingPresentation, now: Date) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            JarvisDivider()
            HStack(spacing: 8) {
                JarvisLabelledButton(
                    title: "Reload", systemImage: "arrow.clockwise", identifier: "proactive.home.reload",
                    isBusy: model.loading, isDisabled: !model.canReload, isCompact: true
                ) { Task { await model.reload() } }
                JarvisLabelledButton(
                    title: "Ask Jarvis to look again", systemImage: "sparkles", identifier: "proactive.home.ask",
                    isBusy: model.refreshing, isDisabled: !presentation.canAsk, isCompact: true
                ) { Task { await model.askAgain() } }
                Spacer(minLength: 0)
            }
            .jarvisPadding(.horizontal, .large)
            Text("Reload reads what Jarvis has already made and costs nothing. Asking Jarvis to look again can use the paid model, so it only runs when you tap it.")
                .jarvisType(.caption)
                .fixedSize(horizontal: false, vertical: true)
                .jarvisPadding(.horizontal, .large)
            if !presentation.askWhy.isEmpty {
                Text(presentation.askWhy).jarvisType(.caption).jarvisPadding(.horizontal, .large)
                    .accessibilityIdentifier("proactive.home.ask.why")
            }
            if !presentation.reloadWait.isEmpty {
                Text(presentation.reloadWait).jarvisType(.caption).fixedSize(horizontal: false, vertical: true)
                    .jarvisPadding(.horizontal, .large)
            }
        }
        .jarvisPadding(.bottom, .medium)
    }
}

// MARK: - Reminders (Checks)

/// Reminders Jarvis will fire, with a cancel that is offered only when the server says it is safe, asks first, and
/// asks which part of a repeating reminder to cancel.
struct JarvisProactiveRemindersSection: View {
    @Environment(\.jarvisOwnerControls) private var owner
    let reloadToken: Int
    let language: JarvisAppLanguage
    @State private var pending: JarvisReminder?

    var body: some View {
        if let owner {
            JarvisOwnerSlotSection(
                title: "Reminders", count: owner.reminders.value?.reminders.filter(\.isActive).count,
                slot: owner.reminders, language: language, identifier: "proactive.reminders",
                retry: { Task { await owner.loadReminders() } }
            ) { list in content(owner, list) }
            .task(id: reloadToken) { await owner.loadReminders() }
            .confirmationDialog(
                pending?.title ?? "Cancel reminder", isPresented: Binding(get: { pending != nil }, set: { if !$0 { pending = nil } }),
                titleVisibility: .visible, presenting: pending
            ) { reminder in dialogButtons(owner, reminder) } message: { reminder in
                Text(reminder.recurring ? "This reminder repeats." : "It will not fire.")
            }
        }
    }

    @ViewBuilder
    private func content(_ owner: JarvisOwnerControlsModel, _ list: JarvisReminderList) -> some View {
        let active = list.reminders.filter(\.isActive)
        JarvisPanel(isFlush: true) {
            VStack(alignment: .leading, spacing: 0) {
                if !list.available {
                    JarvisEmptyState(title: "Reminders are not available", message: "The server could not read them just now.")
                } else if active.isEmpty {
                    JarvisEmptyState(title: "No reminders waiting", message: "Ask Jarvis in Chat to remind you of something.")
                }
                ForEach(Array(active.enumerated()), id: \.element.id) { index, reminder in
                    JarvisOwnerDetailRow(
                        title: reminder.title, trailing: when(reminder), lines: lines(owner, reminder),
                        showsTopDivider: index > 0
                    ) {
                        if reminder.canCancel {
                            Button("Cancel reminder") { pending = reminder }
                                .buttonStyle(JarvisDesignButtonStyle(.ghost, isSmall: true))
                                .disabled(owner.writing)
                                .accessibilityIdentifier("proactive.reminder.\(reminder.id).cancel")
                        }
                    }
                }
            }
        }
    }

    @ViewBuilder
    private func dialogButtons(_ owner: JarvisOwnerControlsModel, _ reminder: JarvisReminder) -> some View {
        if reminder.requiresSeriesConfirmation || reminder.recurring {
            if reminder.supportedScopes.contains("single") {
                Button("Cancel only the next one", role: .destructive) { cancel(owner, reminder, .single) }
            }
            if reminder.supportedScopes.contains("series") {
                Button("Cancel the whole series", role: .destructive) { cancel(owner, reminder, .series) }
            }
        } else {
            Button("Cancel reminder", role: .destructive) { cancel(owner, reminder, .single) }
        }
        Button("Keep it", role: .cancel) {}
    }

    private func cancel(_ owner: JarvisOwnerControlsModel, _ reminder: JarvisReminder, _ scope: JarvisReminderCancelScope) {
        Task { await owner.cancelReminder(reminder, scope: scope) }
    }

    private func when(_ reminder: JarvisReminder) -> String? {
        JarvisOwnerCopy.scheduledIso(reminder.nextOccurrenceAt ?? reminder.fireAt, language: language)
    }

    private func lines(_ owner: JarvisOwnerControlsModel, _ reminder: JarvisReminder) -> [(text: String, tone: JarvisStatusDot.Tone)] {
        var result: [(text: String, tone: JarvisStatusDot.Tone)] = []
        if reminder.recurring { result.append((reminder.cadence.map { "Repeats \($0)" } ?? "Repeats", .neutral)) }
        if reminder.state == "retrying" { result.append(("Delivery is being retried", .warn)) }
        if !reminder.canCancel, let reason = reminder.reason, !reason.isEmpty {
            result.append(("Cannot be cancelled here: \(reason)", .neutral))
        }
        if let message = owner.reminderMessage[reminder.id] {
            let text = message == "failed"
                ? "Could not cancel it. Nothing changed."
                : "This reminder changed or can no longer be cancelled. The list is up to date."
            result.append((text, .bad))
        }
        return result
    }
}

// MARK: - Outreach history and feedback (Log)

/// What Jarvis pushed to Dan, newest first, in the same two lists as Windows: messages still to rate and messages
/// already rated, each count from the server's own rows. Each message shows why it was sent, what happened to the push,
/// and a thumbs-up or thumbs-down plus an optional note of up to 400 characters. A rating counts only once the server
/// returns the same message with it; a failed one keeps the note.
struct JarvisProactiveOutreachSection: View {
    private struct LoadKey: Hashable {
        let token: Int
        let isActive: Bool
    }

    @Environment(\.jarvisOwnerControls) private var owner
    @Environment(\.scenePhase) private var scenePhase
    let reloadToken: Int
    let language: JarvisAppLanguage
    let discuss: (JarvisOutreachRecord) -> Void
    @State private var filter: JarvisOutreachFilter = .toReview

    var body: some View {
        if let owner {
            JarvisOwnerSlotSection(
                title: "Outreach", slot: owner.outreach,
                language: language, identifier: "proactive.outreach", retry: { Task { await owner.loadOutreach() } }
            ) { records in
                let counts = JarvisOutreachFilter.counts(records)
                let groups = JarvisOutreachFilter.dayGroups(
                    records.filter { filter.matches($0) }, now: Date(), language: language
                )
                JarvisThemeVStack(alignment: .leading, spacing: .small) {
                    HStack(spacing: 8) {
                        chip(.toReview, title: "To review \(counts.toReview)")
                        chip(.reviewed, title: "Reviewed \(counts.reviewed)")
                        Spacer(minLength: 0)
                    }
                    if groups.isEmpty {
                        JarvisPanel(isFlush: true) {
                            JarvisEmptyState(title: emptyTitle(records), message: emptyMessage(records))
                        }
                    }
                    ForEach(groups) { group in
                        JarvisGroupHeading(title: group.title, count: group.records.count)
                        JarvisPanel(isFlush: true) {
                            VStack(alignment: .leading, spacing: 0) {
                                ForEach(Array(group.records.enumerated()), id: \.element.id) { index, record in
                                    JarvisOutreachRow(record: record, language: language, showsTopDivider: index > 0, discuss: discuss)
                                }
                            }
                        }
                    }
                    if records.count >= JarvisOutreachRecord.listLimit {
                        Text("Showing the \(records.count) most recent messages from the last 90 days. Older ones are not counted.")
                            .jarvisType(.caption)
                            .foregroundStyle(JarvisTextTone.secondary.style)
                            .fixedSize(horizontal: false, vertical: true)
                            .accessibilityIdentifier("proactive.outreach.limit")
                    }
                }
            }
            .task(id: LoadKey(token: reloadToken, isActive: scenePhase == .active)) {
                guard scenePhase == .active else { return }
                await owner.loadOutreach()
            }
        }
    }

    private func chip(_ value: JarvisOutreachFilter, title: String) -> some View {
        JarvisChip(title: title, isOn: filter == value, isLarge: false, identifier: "proactive.outreach.filter.\(value.rawValue)") {
            filter = value
        }
    }

    private func emptyTitle(_ records: [JarvisOutreachRecord]) -> String {
        if records.isEmpty { return "No messages from the last 90 days." }
        return filter == .toReview ? "You are caught up." : "You have not rated a message yet."
    }

    private func emptyMessage(_ records: [JarvisOutreachRecord]) -> String {
        if records.isEmpty { return "Messages Jarvis pushes to you show here." }
        return filter == .toReview ? "Every message from the last 90 days has a rating." : "Rated messages show here, from any device."
    }
}

struct JarvisOutreachRow: View {
    @Environment(\.jarvisOwnerControls) private var owner
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    let record: JarvisOutreachRecord
    let language: JarvisAppLanguage
    let showsTopDivider: Bool
    let discuss: (JarvisOutreachRecord) -> Void

    @State private var showsNote = false
    @State private var saving = false
    @State private var retryNotice: String?
    @FocusState private var focus: Bool

    var body: some View {
        JarvisOwnerDetailRow(
            title: record.title, trailing: record.rowMoment(language: language),
            lines: lines, showsTopDivider: showsTopDivider
        ) {
            VStack(alignment: .leading, spacing: theme.spacing.xSmall) {
                if record.messageId != nil || record.itemId != nil {
                    Button("Discuss in Chat") { discuss(record) }
                        .buttonStyle(JarvisDesignButtonStyle(.ghost, isSmall: true))
                        .accessibilityIdentifier("proactive.outreach.\(record.id).discuss")
                } else {
                    Text("Original message unavailable.").font(JarvisFont.font(size: 12))
                }
                JarvisFeedbackPair(
                    selection: selection, isDisabled: saving || owner == nil || owner?.ratingInFlight.contains(record.id) == true,
                    identifierPrefix: "proactive.outreach.\(record.id)",
                    onUseful: { rate(up: true) }, onWrong: { rate(up: false) }
                )
                if owner?.hasOutreachDraft(record.id) != true {
                    Button(showsNote ? "Hide note" : (record.isRated && !(record.ratingNote ?? "").isEmpty ? "View note" : "Add note")) {
                        showsNote.toggle()
                        if showsNote { focus = true }
                    }
                    .buttonStyle(JarvisDesignButtonStyle(.ghost, isSmall: true))
                    .accessibilityIdentifier("proactive.outreach.\(record.id).noteToggle")
                }
                if noteIsOpen { noteEditor }
                if owner?.hasUnconfirmedRating(record) == true {
                    HStack(alignment: .firstTextBaseline, spacing: theme.spacing.small) {
                        Text("Saved here, but the linked finding is not updated yet. Your note is kept.")
                            .font(JarvisFont.font(size: 12))
                            .foregroundStyle(design.palette.inkMuted)
                            .fixedSize(horizontal: false, vertical: true)
                        Button(saving ? "Sending" : "Try again") { Task { await retry() } }
                            .buttonStyle(JarvisDesignButtonStyle(.ghost, isSmall: true))
                            .disabled(saving || owner?.ratingInFlight.contains(record.id) == true)
                            .accessibilityIdentifier("proactive.outreach.\(record.id).retryLink")
                    }
                    .accessibilityIdentifier("proactive.outreach.\(record.id).linkPending")
                }
                if let retryNotice {
                    Text(retryNotice)
                        .font(JarvisFont.font(size: 12))
                        .foregroundStyle(design.palette.inkMuted)
                        .fixedSize(horizontal: false, vertical: true)
                        .accessibilityIdentifier("proactive.outreach.\(record.id).retryNotice")
                }
                if owner?.ratingFailure == record.id {
                    Text("Could not confirm the rating. Your note is kept and the message stays where it is.")
                        .font(JarvisFont.font(size: 12))
                        .foregroundStyle(design.palette.critical)
                        .accessibilityIdentifier("proactive.outreach.\(record.id).failure")
                }
            }
        }
    }

    private var selection: JarvisFeedbackPair.Selection {
        switch record.rating {
        case "up": .useful
        case "down": .wrong
        default: .none
        }
    }

    private var lines: [(text: String, tone: JarvisStatusDot.Tone)] {
        var result: [(text: String, tone: JarvisStatusDot.Tone)] = []
        let tier = JarvisOutreachRecord.label(record.tier)
        let meta = [JarvisOutreachRecord.label(record.category), tier.isEmpty ? "" : "\(tier) priority"]
            .filter { !$0.isEmpty }
        if !meta.isEmpty { result.append((meta.joined(separator: " · "), .neutral)) }
        if let body = record.body, !body.isEmpty { result.append((body, .neutral)) }
        if let why = record.reasonToShow { result.append(("Why: \(why)", .accent)) }
        let delivery = record.deliverySummary(pushedTime: record.pushedMoment(language: language))
        result.append((delivery.text, delivery.state == .failed ? .bad : .neutral))
        if record.isRated {
            let verdict = record.rating == "up" ? "Useful" : "Not useful"
            let when = record.ratedMoment(language: language)
            result.append((["Rated \(verdict)", when].compactMap { $0 }.joined(separator: " · "), .neutral))
        }
        if let note = record.ratingNote, !note.isEmpty { result.append(("Your note: \(note)", .neutral)) }
        return result
    }

    private var noteText: String { owner?.outreachNote(for: record) ?? record.ratingNote ?? "" }
    private var trimmedNote: String { noteText.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var problem: JarvisOutreachRecord.NoteProblem? { JarvisOutreachRecord.noteProblem(trimmedNote) }
    /// The note box stays open while a typed note waits, so it is still there when the message moves between lists.
    private var noteIsOpen: Bool { showsNote || owner?.hasOutreachDraft(record.id) == true }
    /// Another device changed this message's note after this note was begun: saving it, or a thumb tap that would carry
    /// it, waits for a choice, so a typed note never replaces a newer one unnoticed.
    private var noteChangedElsewhere: Bool { owner?.outreachNoteChangedElsewhere(record) == true }
    /// A rated message can save a changed note without changing its rating.
    private var canSaveNote: Bool {
        record.isRated && owner?.hasOutreachDraft(record.id) == true && trimmedNote != (record.ratingNote ?? "")
            && !noteChangedElsewhere
    }

    private var noteEditor: some View {
        VStack(alignment: .leading, spacing: theme.spacing.xSmall) {
            JarvisSettingsTextEntry(
                text: Binding(
                    get: { noteText }, set: { owner?.setOutreachNote($0, for: record) }
                ),
                placeholder: record.isRated ? "Add a note (optional)" : "Add a note (optional, sent with your rating)",
                hasError: problem != nil, identifier: "proactive.outreach.\(record.id).note", focus: $focus
            )
            Text(problem == .hiddenCharacter ? "The note has a hidden character. Remove it to save." : "\(noteText.unicodeScalars.count) of \(JarvisOutreachRecord.noteLimit)")
                .font(JarvisFont.font(size: 12))
                .foregroundStyle(problem != nil ? design.palette.critical : design.palette.inkMuted)
                .monospacedDigit()
            if noteChangedElsewhere {
                Text("This note changed on another device. Use the latest note, or replace it with yours.")
                    .font(JarvisFont.font(size: 12))
                    .foregroundStyle(design.palette.inkMuted)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("proactive.outreach.\(record.id).noteChanged")
            }
            if owner?.hasOutreachDraft(record.id) == true {
                HStack(spacing: theme.spacing.small) {
                    if canSaveNote {
                        Button(saving ? "Saving" : "Save note") { rate(up: record.rating == "up") }
                            .buttonStyle(JarvisDesignButtonStyle(.primary, isSmall: true))
                            .disabled(saving || problem != nil)
                            .accessibilityIdentifier("proactive.outreach.\(record.id).send")
                    }
                    if noteChangedElsewhere {
                        Button("Use latest note") { owner?.discardOutreachNote(for: record.id) }
                            .buttonStyle(JarvisDesignButtonStyle(.primary, isSmall: true))
                            .accessibilityIdentifier("proactive.outreach.\(record.id).useLatest")
                        if record.isRated {
                            Button(saving ? "Saving" : "Replace with mine") { Task { await send(up: record.rating == "up", replacing: true) } }
                                .buttonStyle(JarvisDesignButtonStyle(.ghost, isSmall: true))
                                .disabled(saving || problem != nil)
                                .accessibilityIdentifier("proactive.outreach.\(record.id).replace")
                        }
                    } else {
                        Button("Discard") { owner?.discardOutreachNote(for: record.id) }
                            .buttonStyle(JarvisDesignButtonStyle(.ghost, isSmall: true))
                            .accessibilityIdentifier("proactive.outreach.\(record.id).discard")
                    }
                    Spacer(minLength: 0)
                }
            }
        }
    }

    /// One tap saves the rating. Tapping the rating a message already has changes nothing; its note is saved with Save
    /// note. A hidden-character or too-long note stops the save and says why in the note box. A note another device has
    /// changed since it was begun stops the save until the owner picks the latest note or replaces it.
    private func rate(up: Bool) {
        guard owner != nil, !saving else { return }
        if noteChangedElsewhere { showsNote = true; return }
        if record.isRated, (up ? "up" : "down") == record.rating, !canSaveNote { return }
        if problem != nil { showsNote = true; return }
        Task { await send(up: up) }
    }

    private func send(up: Bool, replacing: Bool = false) async {
        guard let owner else { return }
        saving = true
        retryNotice = nil
        defer { saving = false }
        let outcome = await owner.rateOutreachWithDraft(record, up: up, replacingChangedNote: replacing)
        retryNotice = outcome == .noteChanged
            ? "Not sent. This message changed on another device. The latest rating and note are shown."
            : Self.notice(for: outcome, failureShown: owner.ratingFailure == record.id)
    }

    private func retry() async {
        guard let owner else { return }
        saving = true
        retryNotice = nil
        defer { saving = false }
        retryNotice = Self.notice(for: await owner.retryUnconfirmedRating(id: record.id), failureShown: owner.ratingFailure == record.id)
    }

    /// Says why nothing was sent when a save or retry left the newer state on the finding or message alone.
    private static func notice(for outcome: JarvisOwnerControlsModel.WriteOutcome, failureShown: Bool = true) -> String? {
        switch outcome {
        case .alreadySynced: "Already up to date. The linked finding has this rating."
        case .superseded: "Not sent. The message or its finding was changed on another device, so the newer rating was kept."
        case .missing: "Not sent. The linked finding is no longer there."
        case .unverified: "Not sent. The server did not confirm the latest rating, so nothing was changed. Your note is kept."
        case .failed where !failureShown: "Not sent. The latest rating could not be read, so nothing was changed. Try again."
        default: nil
        }
    }
}

// MARK: - Inbox follow-ups (Log)

/// How Inbox follow-ups are doing: whether nudges are on, how many went out, what Dan thought of them and what
/// they cost. Read-only: the server offers no way to change them yet.
struct JarvisProactiveInboxFollowupsSection: View {
    @Environment(\.jarvisOwnerControls) private var owner
    let reloadToken: Int
    let language: JarvisAppLanguage

    var body: some View {
        if let owner {
            JarvisOwnerSlotSection(
                title: "Inbox follow-ups", slot: owner.inbox, language: language, identifier: "proactive.inboxFollowups",
                retry: { Task { await owner.loadInbox() } }
            ) { status in panel(status) }
            .task(id: reloadToken) { await owner.loadInbox() }
        }
    }

    private func panel(_ status: JarvisInboxStatus) -> some View {
        JarvisPanel {
            VStack(alignment: .leading, spacing: 0) {
                JarvisKeyValueRow(
                    label: "Nudges", value: status.nudgesEnabled.map { $0 ? "On" : "Off" } ?? "Not reported",
                    tone: status.nudgesEnabled == true ? .ok : .neutral
                )
                if let items = status.items {
                    row("Live items", items.live, top: true)
                    row("Nudged in the last 7 days", items.nudgedLast7Days, top: true)
                    row("Thumbs up", items.thumbsUp, top: true)
                    row("Thumbs down", items.thumbsDown, top: true)
                }
                if let spend = status.spend {
                    JarvisKeyValueRow(label: "Spent today", value: dkk(spend.today), isMono: true, showsTopDivider: true)
                    JarvisKeyValueRow(label: "Spent in 30 days", value: dkk(spend.last30Days), isMono: true, showsTopDivider: true)
                    JarvisKeyValueRow(label: "Daily ceiling", value: dkk(spend.dailyCeiling), isMono: true, showsTopDivider: true)
                }
                if let rated = status.recentRatings.first, let at = JarvisOwnerCopy.iso(rated.ratedAt, language: language) {
                    JarvisKeyValueRow(label: "Last rated", value: "\(rated.rating) · \(at)", showsTopDivider: true)
                }
                Text("The ceiling and nudges are set on the server. This page only shows how they are doing.")
                    .jarvisType(.caption)
                    .foregroundStyle(JarvisTextTone.secondary.style)
                    .fixedSize(horizontal: false, vertical: true)
                    .jarvisPadding(.top, .small)
            }
        }
        .accessibilityIdentifier("proactive.inboxFollowups.panel")
    }

    private func row(_ label: String, _ value: Int?, top: Bool) -> some View {
        JarvisKeyValueRow(label: label, value: value.map(String.init) ?? "Not reported", isMono: value != nil, showsTopDivider: top)
    }

    /// A missing amount says so; it is never shown as 0 DKK.
    private func dkk(_ value: Double?) -> String {
        guard let value else { return "Not reported" }
        return value.formatted(.number.precision(.fractionLength(0...2))) + " DKK"
    }
}
