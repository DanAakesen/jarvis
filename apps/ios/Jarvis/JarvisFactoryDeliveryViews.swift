import JarvisCore
import SwiftUI

/// One piece of work in a project group (ScreenPhoneFactory): title, device, number, where it stands and age. A test
/// can be approved or failed by swiping it; tapping opens it in place. Opening only reads.
struct FactoryDeliveryRow: View {
    let item: FactoryOverviewItem
    let isOpen: Bool
    let copy: JarvisFactoryCopy
    let verdicts: FactoryVerdictActions
    let onToggle: () -> Void
    let onOpenTask: (String) -> Void
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    private static let pipStages: [FactoryStage] = [.coding, .checks, .review, .release]

    private var entry: FactoryVerdictEntry? { verdicts.entry(item.issue.number) }
    private var canAnswer: Bool { item.canAnswer && verdicts.settling != item.issue.number }

    var body: some View {
        if isOpen {
            FactoryOpenedItem(
                item: item, copy: copy, verdicts: verdicts, onClose: onToggle, onOpenTask: onOpenTask
            )
            .padding(theme.spacing.xSmall)
        } else {
            Button(action: onToggle) { summary }
                .buttonStyle(.plain)
                .accessibilityElement(children: .combine)
                .accessibilityHint("Shows the details")
                .accessibilityIdentifier("factory.delivery.row.\(item.issue.number)")
                .accessibilityActions {
                    if canAnswer {
                        Button("Approve") { verdicts.approve(item) }
                        Button("Failed") { verdicts.fail(item) }
                    }
                }
                .jarvisTaskSwipe(
                    leading: [JarvisTaskSwipeAction(
                        id: "approve", title: "Approve", systemImage: JarvisFactoryGlyph.check, tone: .positive
                    ) { verdicts.approve(item) }],
                    trailing: [JarvisTaskSwipeAction(
                        id: "fail", title: "Failed", systemImage: JarvisFactoryGlyph.fail, tone: .critical
                    ) { verdicts.fail(item) }],
                    isEnabled: canAnswer, commitsAt: JarvisFactoryLayout.swipeCommit)
        }
    }

    private var summary: some View {
        let palette = design.palette
        return HStack(alignment: .top, spacing: theme.spacing.small) {
            JarvisIconTile(systemImage: JarvisFactoryGlyph.device(item.device))
            VStack(alignment: .leading, spacing: theme.spacing.xxSmall) {
                Text(JarvisHomeDelivery.headline(item.issue.title))
                    .font(JarvisFont.font(size: 14, weight: .medium))
                    .foregroundStyle(palette.ink)
                    .multilineTextAlignment(.leading)
                    .lineLimit(2)
                    .fixedSize(horizontal: false, vertical: true)
                if item.tone == .needsDan, let action = item.action {
                    Text(action)
                        .font(JarvisFont.font(size: 12.5))
                        .foregroundStyle(palette.inkMuted)
                        .multilineTextAlignment(.leading)
                        .lineLimit(2)
                }
                TimelineView(.everyMinute) { timeline in
                    Text(meta(now: timeline.date))
                        .font(JarvisFont.font(size: 12))
                        .foregroundStyle(palette.inkFaint)
                        .multilineTextAlignment(.leading)
                }
            }
            Spacer(minLength: 0)
            if item.tone == .working, let current = Self.pipStages.firstIndex(of: item.stage) {
                JarvisStagePips(count: Self.pipStages.count, current: current, isFailing: item.hasFailedChecks)
            }
        }
        .padding(.horizontal, theme.spacing.medium)
        .padding(.vertical, JarvisFactoryLayout.rowVertical)
        .frame(minHeight: JarvisFactoryLayout.stageHit, alignment: .leading)
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(Rectangle())
    }

    private func meta(now: Date) -> AttributedString {
        var line = AttributedString("\(item.deviceLabel) \u{B7} #\(String(item.issue.number))")
        func add(_ text: String, colour: Color? = nil) {
            var part = AttributedString(" \u{B7} \(text)")
            if let colour { part.foregroundColor = colour }
            line.append(part)
        }
        if let entry, verdicts.isChecking(entry.id), item.verdict == nil {
            add("Checking\u{2026}", colour: design.palette.caution)
        } else if let entry, let problem = entry.problem, item.verdict == nil {
            add(problem, colour: entry.mayStillSave ? design.palette.caution : design.palette.critical)
        } else if item.verdict == .approved {
            add(item.approvedText, colour: design.palette.positive)
        } else if item.currentFeedback != nil {
            add("Changes asked")
        } else if item.tone == .working {
            add(item.stageText)
        }
        if !verdicts.kept(item.issue.number).isEmpty { add("Words kept", colour: design.palette.caution) }
        if item.hasFailedChecks { add(FactoryAwaitingTest.failedChecks, colour: design.palette.critical) }
        if let age = FactoryAge.short(item.updatedAt, now: now) { add(age) }
        return line
    }
}

/// The opened item: what to try and expect, where it stands, what Dan wrote, its facts and the verdict.
struct FactoryOpenedItem: View {
    let item: FactoryOverviewItem
    let copy: JarvisFactoryCopy
    let verdicts: FactoryVerdictActions
    let onClose: () -> Void
    let onOpenTask: (String) -> Void
    @Environment(\.openURL) private var openURL
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.dynamicTypeSize) private var typeSize

    private var isSettling: Bool { verdicts.settling == item.issue.number }
    private var canAnswer: Bool { item.canAnswer && !isSettling }

    var body: some View {
        FactoryExpandedCard(
            header: AnyView(header), closeTitle: copy.text(.showLess),
            identifier: "factory.delivery.card.\(item.issue.number)",
            outline: isSettling ? design.palette.positive : nil, onClose: onClose
        ) {
            VStack(alignment: .leading, spacing: 0) {
                standing
                if let line = item.stageLine {
                    JarvisDivider()
                    FactoryStageLine(stages: line)
                        .padding(.vertical, theme.spacing.small)
                    if let detail = item.activeStep?.detail { note(detail) }
                }
                if item.tone != .test, item.stageLine == nil || item.action != nil {
                    note(item.action ?? item.headline)
                }
                testNote
                if let feedback = item.currentFeedback {
                    JarvisDivider()
                    block("You wrote") {
                        if !feedback.reasons.isEmpty { bodyText(feedback.reasons.map(\.label).joined(separator: ", ")) }
                        if let text = feedback.note { bodyText(text) }
                    }
                }
                ForEach(Array(verdicts.kept(item.issue.number).enumerated()), id: \.offset) { _, words in
                    JarvisDivider()
                    block("Kept on this phone, not confirmed sent") {
                        let reasons = FactoryFailureReason.allCases.filter(words.reasons.contains).map(\.label)
                        if !reasons.isEmpty { bodyText(reasons.joined(separator: ", ")) }
                        if let text = words.trimmedNote { bodyText(text).textSelection(.enabled) }
                    }
                }
                JarvisDivider()
                facts
                if let rollout = item.rollout, rollout.status != .notRequired { note(rollout.detail) }
                JarvisDivider()
                actions
            }
        }
    }

    private var header: some View {
        var title = AttributedString("#\(String(item.issue.number)) ")
        title.foregroundColor = design.palette.inkFaint
        title.append(AttributedString(JarvisHomeDelivery.headline(item.issue.title)))
        return Text(title)
            .jarvisType(.subheading)
            .foregroundStyle(design.palette.ink)
            .multilineTextAlignment(.leading)
            .fixedSize(horizontal: false, vertical: true)
    }

    private var standing: some View {
        let word = standingWord
        return HStack(spacing: theme.spacing.small) {
            JarvisInlineTag(title: item.deviceLabel)
            Spacer(minLength: theme.spacing.small)
            Text(word.text)
                .font(JarvisFont.font(size: 12.5, weight: .semibold))
                .foregroundStyle(word.colour)
                .multilineTextAlignment(.trailing)
        }
        .padding(.horizontal, theme.spacing.medium)
        .padding(.vertical, theme.spacing.xSmall)
    }

    private var standingWord: (text: String, colour: Color) {
        let palette = design.palette
        let factory = JarvisPalette.shared.factoryColors
        // Not "Approved" until the server says so.
        if isSettling { return ("Approving", palette.inkMuted) }
        if item.canAnswer { return ("Ready for your test", factory.color(.test)) }
        if item.verdict == .approved { return (item.approvedText, palette.inkMuted) }
        if item.currentFeedback != nil { return ("Changes asked", palette.inkMuted) }
        return switch item.tone {
        case .needsDan: ("Needs you", factory.color(.decision))
        case .test: ("Awaiting test", factory.color(.test))
        case .working: (item.stageText, palette.inkMuted)
        case .queued: ("Queued", palette.inkMuted)
        case .done: ("Done", palette.positive)
        }
    }

    @ViewBuilder
    private var testNote: some View {
        if let test = item.test, test.try != nil || test.expect != nil {
            JarvisDivider()
            block("What to test") {
                if let steps = test.try { labelled("Try", steps) }
                if let expect = test.expect { labelled("Expect", expect) }
            }
        } else if item.tone == .test {
            JarvisDivider()
            note("No test note on this one.")
        }
    }

    private func block<Content: View>(_ title: String, @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: theme.spacing.xSmall) {
            Text(title)
                .jarvisType(.micro)
                .foregroundStyle(design.palette.inkFaint)
            content()
        }
        .padding(.horizontal, theme.spacing.medium)
        .padding(.vertical, theme.spacing.small)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func labelled(_ label: String, _ value: String) -> some View {
        let layout = typeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: theme.spacing.xxSmall))
            : AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: theme.spacing.small))
        return layout {
            Text(label)
                .font(JarvisFont.font(size: 12.5))
                .foregroundStyle(design.palette.inkFaint)
                .frame(width: typeSize.isAccessibilitySize ? nil : JarvisFactoryLayout.formLabel, alignment: .leading)
            bodyText(value)
        }
        .accessibilityElement(children: .combine)
    }

    private func bodyText(_ text: String) -> some View {
        Text(text)
            .font(JarvisFont.font(size: 13))
            .foregroundStyle(design.palette.ink)
            .multilineTextAlignment(.leading)
            .fixedSize(horizontal: false, vertical: true)
    }

    private func note(_ text: String) -> some View {
        Text(text)
            .font(JarvisFont.font(size: 12.5))
            .foregroundStyle(design.palette.inkMuted)
            .multilineTextAlignment(.leading)
            .fixedSize(horizontal: false, vertical: true)
            .padding(.horizontal, theme.spacing.medium)
            .padding(.vertical, theme.spacing.xSmall)
    }

    private var facts: some View {
        let columns = Array(
            repeating: GridItem(.flexible(), alignment: .topLeading), count: typeSize.isAccessibilitySize ? 1 : 2)
        return LazyVGrid(columns: columns, alignment: .leading, spacing: theme.spacing.small) {
            ForEach(factList, id: \.label) { fact in
                VStack(alignment: .leading, spacing: theme.spacing.xxSmall) {
                    Text(fact.label)
                        .jarvisType(.micro)
                        .foregroundStyle(design.palette.inkFaint)
                    HStack(spacing: theme.spacing.xxSmall) {
                        if let tone = fact.tone { JarvisStatusDot(tone: tone) }
                        Text(fact.value)
                            .font(JarvisFont.font(size: 12.5, weight: .medium))
                            .foregroundStyle(design.palette.ink)
                    }
                }
                .accessibilityElement(children: .combine)
            }
        }
        .padding(.horizontal, theme.spacing.medium)
        .padding(.vertical, theme.spacing.small)
    }

    private var factList: [(label: String, value: String, tone: JarvisStatusDot.Tone?)] {
        var result: [(label: String, value: String, tone: JarvisStatusDot.Tone?)] = [
            ("Pull request", item.pr.map { "#\(String($0.number))" } ?? "None linked", nil),
        ]
        switch item.pr?.checks {
        case .passing?: result.append(("Checks", "Passed", .ok))
        case .failing?: result.append(("Checks", "Failing", .bad))
        case .pending?: result.append(("Checks", "Running", .warn))
        case .some(.none): result.append(("Checks", "None", nil))
        case nil: break
        }
        if let delivery = item.deliveryText { result.append(("Delivery", delivery, nil)) }
        let updated = FactoryAge.short(item.updatedAt, now: Date()).map { $0 == "now" ? "now" : "\($0) ago" }
        result.append(("Updated", updated ?? JarvisFactoryTime.stamp(item.updatedAt, language: copy.language), nil))
        if let build = item.test?.build { result.append(("Build", build, nil)) }
        if let priority = item.priority { result.append(("Priority", FactoryOverviewCopy.priority(priority), nil)) }
        if let worker = item.worker { result.append(("Worker", worker.rawValue, nil)) }
        if let milestone = item.milestone { result.append(("Milestone", milestone, nil)) }
        if let phase = item.phase { result.append(("Phase", phase, nil)) }
        if item.stale {
            let since = JarvisFactoryTime.clock(item.evidenceAt, language: copy.language)
            result.append(("Not rechecked since", since, .warn))
        }
        return result
    }

    private var actions: some View {
        let number = item.issue.number
        let row = typeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(spacing: theme.spacing.xSmall))
            : AnyLayout(HStackLayout(spacing: theme.spacing.xSmall))
        return VStack(alignment: .leading, spacing: theme.spacing.xSmall) {
            row {
                if canAnswer || isSettling {
                    JarvisLabelledButton(
                        title: isSettling ? "Approving" : "Approve", systemImage: JarvisFactoryGlyph.check,
                        identifier: "factory.verdict.approve.\(number)", isDisabled: !verdicts.isOnline,
                        isFullWidth: true, role: isSettling ? .positive : .primary
                    ) { if !isSettling { verdicts.approve(item) } }
                    JarvisLabelledButton(
                        title: "Failed", systemImage: JarvisFactoryGlyph.fail,
                        identifier: "factory.verdict.fail.\(number)", isDisabled: !verdicts.isOnline || isSettling,
                        isFullWidth: true, role: .danger
                    ) { verdicts.fail(item) }
                }
                if let url = copy.safeGitHubURL(item.issue.url) {
                    JarvisLabelledButton(
                        title: "Open", systemImage: JarvisFactoryGlyph.github,
                        identifier: "factory.delivery.issue.\(number)", isFullWidth: true,
                        accessibilityTitle: "Open issue \(number)"
                    ) { openURL(url) }
                }
            }
            HStack(spacing: theme.spacing.xSmall) {
                if let taskID = item.taskId {
                    JarvisLabelledButton(
                        title: "Open task", identifier: "factory.delivery.task.\(number)", isCompact: true
                    ) { onOpenTask(taskID) }
                }
                if let pr = item.pr, let url = copy.safeGitHubURL(pr.url) {
                    JarvisLabelledButton(
                        title: "PR #\(String(pr.number))", systemImage: JarvisFactoryGlyph.github,
                        identifier: "factory.delivery.pr.\(number)", isCompact: true
                    ) { openURL(url) }
                }
            }
            if let line = consequence {
                Text(line)
                    .jarvisType(.micro)
                    .foregroundStyle(design.palette.inkFaint)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("factory.verdict.consequence")
            }
        }
        .padding(.horizontal, theme.spacing.medium)
        .padding(.vertical, theme.spacing.small)
    }

    private var consequence: String? {
        let entry = verdicts.entry(item.issue.number)
        // Said also offline or without a test to answer: he must know his answer may still go through.
        if let entry, verdicts.isChecking(entry.id), item.verdict == nil {
            return "Checking whether your answer went through."
        }
        if let entry, entry.mayStillSave, item.verdict == nil { return entry.explanation }
        if canAnswer || isSettling {
            if !verdicts.isOnline { return "Approve and Failed need a connection." }
            return entry?.explanation ?? item.approveConsequence
        }
        return item.tone == .test && item.test == nil && item.verdict == nil
            ? "Approve and Failed are not available for this one yet." : nil
    }
}

/// The test the failed sheet was opened on; its revision must still be the current one when sent.
struct FactoryFailingItem: Identifiable {
    let project: String
    let issue: Int
    let revision: String
    let title: String

    var id: String { "\(project)#\(issue)#\(revision)" }
}

/// What failed (ScreenPhoneFactory): reasons and an optional private note. Nothing is kept until Send back; closing
/// without it discards what was typed.
struct FactoryFailedSheet: View {
    let title: String
    /// An answer already sent for this test that may still be saved.
    var pending: String?
    let isOnline: Bool
    let onSend: (FactoryFailureDraft) -> Void
    let onClose: () -> Void
    @State private var draft: FactoryFailureDraft
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    init(
        title: String, pending: String? = nil, initial: FactoryFailureDraft, isOnline: Bool,
        onSend: @escaping (FactoryFailureDraft) -> Void, onClose: @escaping () -> Void
    ) {
        self.title = title
        self.pending = pending
        self.isOnline = isOnline
        self.onSend = onSend
        self.onClose = onClose
        _draft = State(initialValue: initial)
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: theme.spacing.medium) {
                FactorySheetHeader(title: "What failed?", note: title, closeTitle: "Close", onClose: onClose)
                VStack(alignment: .leading, spacing: theme.spacing.medium) {
                    if let pending {
                        Text(pending)
                            .jarvisType(.micro)
                            .foregroundStyle(design.palette.caution)
                            .fixedSize(horizontal: false, vertical: true)
                            .accessibilityIdentifier("factory.failed.pending")
                    }
                    FlowLayout(spacing: theme.spacing.xSmall, lineSpacing: theme.spacing.xSmall) {
                        ForEach(FactoryFailureReason.allCases) { reason in
                            JarvisChip(
                                title: reason.label, isOn: draft.reasons.contains(reason),
                                identifier: "factory.failed.reason.\(reason.rawValue)"
                            ) {
                                if draft.reasons.contains(reason) {
                                    draft.reasons.remove(reason)
                                } else {
                                    draft.reasons.insert(reason)
                                }
                            }
                        }
                    }
                    JarvisField(
                        label: "", text: $draft.note, placeholder: "What did you see? (optional)",
                        error: draft.noteOverflow > 0
                            ? "\(draft.noteOverflow) over the \(FactoryFailureDraft.maximumNote) character limit." : nil,
                        identifier: "factory.failed.note", isMultiline: true)
                    if !isOnline {
                        Text("Needs a connection. Closing discards what you wrote.")
                            .jarvisType(.micro)
                            .foregroundStyle(design.palette.inkFaint)
                    }
                    JarvisLargeButton(title: "Send back", role: .destructive, identifier: "factory.failed.send") {
                        onSend(draft)
                    }
                    .disabled(!draft.isSendable || !isOnline)
                }
                .padding(.horizontal, theme.spacing.large)
            }
            .padding(.bottom, theme.spacing.large)
        }
        .jarvisSheetChrome(detents: [.medium, .large])
    }
}
