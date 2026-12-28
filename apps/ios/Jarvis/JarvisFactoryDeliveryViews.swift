import JarvisCore
import SwiftUI

/// The delivery overview on the Floor (#2688): every piece of work GitHub knows about, with its priority, area and
/// the seven steps from queued to released. The backend reconciles the Factory board, the task records, checks and
/// the release record, and says what waits for Dan's test; an older server does not, so the phone then reads the
/// labels on the board. Green is done, yellow is working, grey is queued, red appears only when Dan has a decision or
/// a check failed and blue marks work waiting for his test.
struct FactoryDeliveryView: View {
    let overview: FactoryOverview
    /// The last read failed, so `overview` is an older copy.
    var isLastAvailable = false
    let copy: JarvisFactoryCopy
    let onOpenTask: (String) -> Void
    /// Set when Home asked for one kind of work: only that is listed, its named issue first and open.
    var focus: FactoryWorkFocus?
    var onShowAll: () -> Void = {}
    @State private var expandedIssue: Int?
    @State private var showsAll = false
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.openURL) private var openURL

    private static let collapsedLimit = 6

    private var isStale: Bool {
        if overview.stale || isLastAvailable { return true }
        guard let checked = JarvisFactoryTime.date(overview.generatedAt) else { return false }
        return Date().timeIntervalSince(checked) > FactoryDeliveryHomeState.overdueAfter
    }

    private var checkedText: String {
        let checked = JarvisFactoryTime.date(overview.generatedAt)
            .map { JarvisFactoryTime.checked($0, language: copy.language) } ?? overview.generatedAt
        return FactoryOverviewCopy.freshness(isLastAvailable: isLastAvailable, isStale: isStale, checked: checked)
    }

    /// Rows that need Dan, to decide or to test, are always shown; the rest fill the first places.
    private var visible: [FactoryOverviewItem] {
        if let focus { return overview.items(focusedOn: focus) }
        if showsAll { return overview.items }
        return overview.items.enumerated()
            .filter { $0.offset < Self.collapsedLimit || $0.element.tone == .needsDan || $0.element.tone == .test }
            .map(\.element)
    }

    private var heading: (title: String, count: Int) {
        switch focus?.tone {
        case .needsDan: (copy.text(.focusDecisions), overview.count(of: .needsDan))
        case .test: (copy.text(.focusTests), overview.count(of: .test))
        default: ("Delivery", overview.counts.total)
        }
    }

    var body: some View {
        let rows = visible
        let unlisted = focus.map { overview.unlisted(of: $0.tone) } ?? 0
        VStack(alignment: .leading, spacing: theme.spacing.xSmall) {
            JarvisGroupHeading(title: heading.title, count: heading.count)
            if focus == nil {
                FactoryDeliveryCounts(counts: overview.counts)
                    .padding(.horizontal, theme.spacing.xSmall)
            }
            if rows.isEmpty {
                // Work the list left out is not the same as no work.
                if unlisted == 0 { FactoryQuietLine(text: emptyText) }
            } else {
                JarvisPanel(isFlush: true) {
                    ForEach(Array(rows.enumerated()), id: \.element.id) { index, item in
                        if index > 0 { JarvisDivider() }
                        FactoryDeliveryRow(
                            item: item,
                            isOpen: expandedIssue == item.id,
                            copy: copy,
                            onToggle: { expandedIssue = expandedIssue == item.id ? nil : item.id },
                            onOpenTask: onOpenTask
                        )
                    }
                }
                .jarvisMotion(.fast, value: expandedIssue)
                if focus == nil, rows.count < overview.items.count || showsAll {
                    JarvisLabelledButton(
                        title: showsAll ? "Show fewer" : "Show all \(overview.items.count)",
                        identifier: "factory.delivery.more",
                        isCompact: true
                    ) { showsAll.toggle() }
                    .padding(.horizontal, theme.spacing.xSmall)
                }
            }
            if let focus {
                focusNotes(focus, unlisted: unlisted)
                JarvisLabelledButton(
                    title: copy.text(.focusShowAll), identifier: "factory.delivery.showAll", isCompact: true,
                    action: onShowAll
                )
                .padding(.horizontal, theme.spacing.xSmall)
            }
            footer
        }
        .task(id: focus) {
            if let issue = focus?.issue { expandedIssue = issue }
        }
        .accessibilityIdentifier("factory.delivery")
    }

    /// What this project's list does not show: items a long list left out, and the same kind in other projects.
    @ViewBuilder
    private func focusNotes(_ focus: FactoryWorkFocus, unlisted: Int) -> some View {
        if unlisted > 0 {
            FactoryQuietLine(text: counted(.focusUnlisted, unlisted))
            // The label search is wider than the backend's count, which leaves out held and undeployed work.
            if focus.tone == .test, let url = testsOnGitHub {
                FactoryQuietLine(text: copy.text(.focusBroaderSearch))
                JarvisLabelledButton(
                    title: copy.text(.focusSearchGitHub), identifier: "factory.delivery.github", isCompact: true
                ) { openURL(url) }
                .padding(.horizontal, theme.spacing.xSmall)
            }
        }
        if focus.elsewhere > 0 {
            FactoryQuietLine(text: counted(.focusElsewhere, focus.elsewhere))
        }
    }

    private func counted(_ key: JarvisFactoryLocalizationKey, _ count: Int) -> String {
        String(format: copy.text(key), locale: copy.language.locale, count)
    }

    private var testsOnGitHub: URL? {
        let query = "is%3Aissue+is%3Aopen+label%3A\(FactoryAwaitingTest.label)"
        return URL(string: "https://github.com/\(overview.project.repo)/issues?q=\(query)")
    }

    private var emptyText: String {
        switch focus?.tone {
        case .needsDan: copy.text(.focusNoDecisions)
        case .test: copy.text(.focusNoTests)
        default: "Nothing is in flight on GitHub."
        }
    }

    @ViewBuilder
    private var footer: some View {
        HStack(spacing: theme.spacing.small) {
            JarvisFreshness(state: isStale ? .stale : .live, text: checkedText)
            // Totals of everything would say nothing about one kind of work.
            if focus == nil, overview.truncated {
                Text("Showing \(overview.items.count) of \(overview.counts.total)")
                    .font(JarvisFont.font(size: 12))
                    .foregroundStyle(design.palette.inkFaint)
            }
        }
        .padding(.horizontal, theme.spacing.xSmall)
    }
}

/// The counts as passive tags: the dot and the words say the state, so colour never carries it alone. One total
/// needs Dan, red only while he has a decision; its parts, awaiting test (blue) and decisions, are named beside it.
struct FactoryDeliveryCounts: View {
    let needsDan: Int
    let tests: Int
    let working: Int
    let queued: Int
    let done: Int
    @Environment(\.jarvisTheme) private var theme

    init(counts: FactoryOverview.Counts) {
        needsDan = counts.needsDan
        tests = counts.tests ?? 0
        working = counts.working
        queued = counts.queued
        done = counts.done
    }

    var body: some View {
        let tags = FactoryDeliveryTag.counts(
            needsDan: needsDan, tests: tests, working: working, queued: queued, done: done
        )
        ScrollView(.horizontal) {
            HStack(spacing: theme.spacing.compact) {
                ForEach(tags) { status($0) }
            }
        }
        .scrollIndicators(.hidden)
        .scrollBounceBehavior(.basedOnSize, axes: .horizontal)
        .accessibilityIdentifier("factory.delivery.counts")
    }

    private func status(_ tag: FactoryDeliveryTag) -> JarvisStatusTag {
        JarvisStatusTag(tone: tag.role.map(JarvisStatusDot.Tone.factory) ?? .off, title: tag.title)
    }
}

/// One piece of work: the issue, its state, priority and area, what is happening and the seven steps. Tapping opens
/// the steps below it in place; nothing is started or changed by opening.
private struct FactoryDeliveryRow: View {
    let item: FactoryOverviewItem
    let isOpen: Bool
    let copy: JarvisFactoryCopy
    let onToggle: () -> Void
    let onOpenTask: (String) -> Void
    @Environment(\.openURL) private var openURL
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Button(action: onToggle) { summary }
                .buttonStyle(.plain)
                .accessibilityElement(children: .combine)
                .accessibilityHint(isOpen ? "Hides the steps" : "Shows the steps")
                .accessibilityIdentifier("factory.delivery.row.\(item.issue.number)")
            if isOpen { detail }
        }
    }

    private var summary: some View {
        let palette = design.palette
        return VStack(alignment: .leading, spacing: theme.spacing.xSmall) {
            HStack(alignment: .firstTextBaseline, spacing: theme.spacing.compact) {
                Text("#\(item.issue.number)")
                    .font(JarvisFont.font(size: 12, weight: .medium, mono: true))
                    .foregroundStyle(palette.inkFaint)
                Text(item.issue.title)
                    .font(JarvisFont.font(size: 14, weight: .medium))
                    .foregroundStyle(palette.ink)
                    .multilineTextAlignment(.leading)
                    .lineLimit(2)
                    .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 0)
                Image(systemName: isOpen ? JarvisFactoryGlyph.chevronDown : JarvisFactoryGlyph.chevronRight)
                    .font(JarvisFont.font(size: 11, weight: .semibold))
                    .foregroundStyle(palette.inkFaint)
                    .accessibilityHidden(true)
            }
            HStack(spacing: theme.spacing.compact) {
                JarvisStatusTag(tone: item.tone.dot, title: FactoryOverviewCopy.tone(item.tone))
                if let priority = item.priority {
                    FactoryTag(text: "\(FactoryOverviewCopy.priority(priority)) priority", isAccent: priority == .high)
                }
                if let area = item.area { FactoryTag(text: area.name) }
            }
            .lineLimit(1)
            Text(item.headline)
                .font(JarvisFont.font(size: 12.5))
                .foregroundStyle(palette.inkMuted)
                .multilineTextAlignment(.leading)
                .lineLimit(2)
            if item.tone == .test, item.hasFailedChecks {
                Text(FactoryAwaitingTest.failedChecks)
                    .font(JarvisFont.font(size: 12.5, weight: .medium))
                    .foregroundStyle(palette.critical)
            }
            if let action = item.action {
                Text(action)
                    .font(JarvisFont.font(size: 12.5, weight: .medium))
                    .foregroundStyle(JarvisPalette.shared.factoryColors.color(.decision))
                    .multilineTextAlignment(.leading)
                    .lineLimit(2)
            }
            if !item.steps.isEmpty {
                JarvisStatusStrip(segments: item.steps.map(\.state.dot))
                Text(progressLine)
                    .jarvisType(.micro)
                    .foregroundStyle(palette.inkFaint)
                    .lineLimit(2)
            }
        }
        .padding(.horizontal, theme.spacing.medium)
        .padding(.vertical, JarvisFactoryLayout.rowVertical)
        .frame(minHeight: JarvisFactoryLayout.stageHit, alignment: .leading)
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(Rectangle())
    }

    private var progressLine: String {
        var parts: [String] = []
        if let progress = FactoryOverviewCopy.progress(item) { parts.append(progress) }
        if let rollout = item.rollout, rollout.status != .notRequired {
            parts.append(FactoryOverviewCopy.rollout(rollout.status))
        }
        if item.stale {
            parts.append("not rechecked since \(JarvisFactoryTime.clock(item.evidenceAt, language: copy.language))")
        }
        return parts.joined(separator: " · ")
    }

    private var detail: some View {
        VStack(alignment: .leading, spacing: theme.spacing.small) {
            VStack(spacing: 0) {
                ForEach(item.steps) { step in
                    JarvisKeyValueRow(
                        label: FactoryOverviewCopy.step(step.id),
                        value: step.detail ?? step.state.word,
                        tone: step.state.dot
                    )
                }
            }
            if let rollout = item.rollout {
                Text(rollout.detail)
                    .font(JarvisFont.font(size: 12))
                    .foregroundStyle(design.palette.inkMuted)
                    .multilineTextAlignment(.leading)
            }
            FactoryFacts(items: facts)
            HStack(spacing: theme.spacing.small) {
                if let taskID = item.taskId {
                    JarvisLabelledButton(
                        title: "Open task", identifier: "factory.delivery.task.\(item.issue.number)",
                        isCompact: true, role: .primary
                    ) { onOpenTask(taskID) }
                }
                if let url = copy.safeGitHubURL(item.issue.url) {
                    JarvisLabelledButton(
                        title: "Issue", systemImage: JarvisFactoryGlyph.github,
                        identifier: "factory.delivery.issue.\(item.issue.number)", isCompact: true
                    ) { openURL(url) }
                }
                if let pr = item.pr, let url = copy.safeGitHubURL(pr.url) {
                    JarvisLabelledButton(
                        title: "PR #\(pr.number)", systemImage: JarvisFactoryGlyph.github,
                        identifier: "factory.delivery.pr.\(item.issue.number)", isCompact: true
                    ) { openURL(url) }
                }
                Spacer(minLength: 0)
            }
        }
        .padding(.horizontal, theme.spacing.medium)
        .padding(.bottom, theme.spacing.medium)
    }

    private var facts: [(label: String, value: String)] {
        var result: [(label: String, value: String)] = []
        if let worker = item.worker { result.append((label: "Worker", value: worker.rawValue)) }
        if let milestone = item.milestone { result.append((label: "Milestone", value: milestone)) }
        if let phase = item.phase { result.append((label: "Phase", value: phase)) }
        result.append((label: "Updated", value: JarvisFactoryTime.stamp(item.updatedAt, language: copy.language)))
        return result
    }
}

private extension FactoryOverviewTone {
    var dot: JarvisStatusDot.Tone {
        switch self {
        case .needsDan: .factory(.decision)
        case .test: .factory(.test)
        case .working: .factory(.working)
        case .queued: .factory(.queued)
        case .done: .factory(.done)
        }
    }
}

private extension FactoryOverviewStep.State {
    var dot: JarvisStatusDot.Tone {
        switch self {
        case .complete: .factory(.done)
        case .current: .factory(.working)
        case .test: .factory(.test)
        case .needsDan: .factory(.decision)
        case .pending: .off
        case .unknown: .neutral
        }
    }

    var word: String {
        switch self {
        case .complete: "Done"
        case .current: "Now"
        case .test: "Ready to test"
        case .needsDan: "Needs you"
        case .pending: "Waiting"
        case .unknown: "Not confirmed"
        }
    }
}
