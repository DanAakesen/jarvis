import JarvisCore
import SwiftUI

/// The delivery overview on the Floor (#2688): every piece of work GitHub knows about, with its priority, area and
/// the seven steps from queued to released. The backend reconciles the Factory board, the task records, checks and
/// the release record, so nothing here is worked out on the phone. Green is done, yellow is working, grey is queued,
/// blue is waiting for Dan's test and red appears only when Dan has to act or decide.
struct FactoryDeliveryView: View {
    let overview: FactoryOverview
    /// The last read failed, so `overview` is an older copy.
    var isLastAvailable = false
    let copy: JarvisFactoryCopy
    let onOpenTask: (String) -> Void
    @State private var expandedIssue: Int?
    @State private var showsAll = false
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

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

    /// Rows that need Dan are always shown; the rest fill the first places.
    private var visible: [FactoryOverviewItem] {
        if showsAll { return overview.items }
        return overview.items.enumerated()
            .filter { $0.offset < Self.collapsedLimit || $0.element.tone == .needsDan }
            .map(\.element)
    }

    var body: some View {
        let rows = visible
        VStack(alignment: .leading, spacing: theme.spacing.xSmall) {
            JarvisGroupHeading(title: "Delivery", count: overview.counts.total)
            FactoryDeliveryCounts(counts: overview.counts)
                .padding(.horizontal, theme.spacing.xSmall)
            if overview.items.isEmpty {
                FactoryQuietLine(text: "Nothing is in flight on GitHub.")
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
                if rows.count < overview.items.count || showsAll {
                    JarvisLabelledButton(
                        title: showsAll ? "Show fewer" : "Show all \(overview.items.count)",
                        identifier: "factory.delivery.more",
                        isCompact: true
                    ) { showsAll.toggle() }
                    .padding(.horizontal, theme.spacing.xSmall)
                }
            }
            footer
        }
        .accessibilityIdentifier("factory.delivery")
    }

    @ViewBuilder
    private var footer: some View {
        HStack(spacing: theme.spacing.small) {
            JarvisFreshness(state: isStale ? .stale : .live, text: checkedText)
            if overview.truncated {
                Text("Showing \(overview.items.count) of \(overview.counts.total)")
                    .font(JarvisFont.font(size: 12))
                    .foregroundStyle(design.palette.inkFaint)
            }
        }
        .padding(.horizontal, theme.spacing.xSmall)
    }
}

/// The four counts as passive tags: the dot and the words say the state, so colour never carries it alone. What needs
/// Dan is one total, red only while there is a decision, blue while only his tests wait and split in two when tests
/// are part of it.
struct FactoryDeliveryCounts: View {
    let needsDan: Int
    let tests: Int
    let working: Int
    let queued: Int
    let done: Int
    /// Inside a button the tags wrap instead of scrolling, because a scroll view takes the tap.
    let wraps: Bool
    @Environment(\.jarvisTheme) private var theme

    init(counts: FactoryOverview.Counts) {
        self.init(
            needsDan: counts.needsDan, tests: counts.tests, working: counts.working, queued: counts.queued,
            done: counts.done
        )
    }

    init(needsDan: Int, tests: Int = 0, working: Int, queued: Int, done: Int, wraps: Bool = false) {
        self.needsDan = needsDan
        self.tests = tests
        self.working = working
        self.queued = queued
        self.done = done
        self.wraps = wraps
    }

    private var decisions: Int { max(0, needsDan - tests) }

    private var needsTone: JarvisStatusDot.Tone {
        if decisions > 0 { return .bad }
        return tests > 0 ? .info : .off
    }

    var body: some View {
        if wraps {
            ViewThatFits(in: .horizontal) {
                HStack(spacing: theme.spacing.compact) {
                    active
                    settled
                }
                VStack(alignment: .leading, spacing: theme.spacing.xSmall) {
                    HStack(spacing: theme.spacing.compact) {
                        attention
                        if tests == 0 { workingTag }
                    }
                    HStack(spacing: theme.spacing.compact) {
                        if tests > 0 { workingTag }
                        settled
                    }
                }
            }
        } else {
            ScrollView(.horizontal) {
                HStack(spacing: theme.spacing.compact) {
                    active
                    settled
                }
            }
            .scrollIndicators(.hidden)
            .scrollBounceBehavior(.basedOnSize, axes: .horizontal)
            .accessibilityIdentifier("factory.delivery.counts")
        }
    }

    @ViewBuilder private var active: some View {
        attention
        workingTag
    }

    @ViewBuilder private var attention: some View {
        JarvisStatusTag(tone: needsTone, title: "\(needsDan) need you")
        if tests > 0 {
            JarvisStatusTag(tone: .info, title: JarvisWidgetPhrase.awaitingTest(tests, language: .default))
            if decisions > 0 {
                JarvisStatusTag(tone: .bad, title: JarvisWidgetPhrase.decisions(decisions, language: .default))
            }
        }
    }

    private var workingTag: some View {
        JarvisStatusTag(tone: .warn, title: "\(working) working")
    }

    @ViewBuilder private var settled: some View {
        JarvisStatusTag(tone: .neutral, title: "\(queued) queued")
        JarvisStatusTag(tone: .ok, title: "\(done) done")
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
                if item.awaitsTest {
                    JarvisStatusTag(tone: .info, title: JarvisWidgetCopy.awaitingTest.text(language: copy.language))
                } else {
                    JarvisStatusTag(tone: item.tone.dot, title: FactoryOverviewCopy.tone(item.tone))
                }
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
            if let action = item.action {
                Text(action)
                    .font(JarvisFont.font(size: 12.5, weight: .medium))
                    .foregroundStyle(item.awaitsTest ? palette.info : palette.critical)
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
        case .needsDan: .bad
        case .working: .warn
        case .queued: .neutral
        case .done: .ok
        }
    }
}

private extension FactoryOverviewStep.State {
    var dot: JarvisStatusDot.Tone {
        switch self {
        case .complete: .ok
        case .current: .warn
        case .needsDan: .bad
        case .pending: .off
        case .unknown: .neutral
        }
    }

    var word: String {
        switch self {
        case .complete: "Done"
        case .current: "Now"
        case .needsDan: "Needs you"
        case .pending: "Waiting"
        case .unknown: "Not confirmed"
        }
    }
}
