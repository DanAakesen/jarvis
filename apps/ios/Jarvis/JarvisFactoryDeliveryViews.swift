import JarvisCore
import SwiftUI

/// The delivery overview on the Floor (#2688): every piece of work GitHub knows about, with its priority, area and
/// the seven steps from queued to released. The backend reconciles the Factory board, the task records, checks and
/// the release record, so nothing here is worked out on the phone. Green is done, yellow is working, grey is queued
/// and red appears only when Dan has to act or decide.
struct FactoryDeliveryView: View {
    let overview: FactoryOverview
    let copy: JarvisFactoryCopy
    let onOpenTask: (String) -> Void
    @State private var expandedIssue: Int?
    @State private var showsAll = false
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    private static let collapsedLimit = 6
    /// The backend reconciles every 15 minutes; an overview older than this was not rechecked on time.
    private static let staleAfter: TimeInterval = 20 * 60

    private var isStale: Bool {
        if overview.stale { return true }
        guard let checked = JarvisFactoryTime.date(overview.generatedAt) else { return false }
        return Date().timeIntervalSince(checked) > Self.staleAfter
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
            JarvisFreshness(
                state: isStale ? .stale : .live,
                text: isStale
                    ? "Not rechecked since \(JarvisFactoryTime.clock(overview.generatedAt, language: copy.language))"
                    : "Checked \(JarvisFactoryTime.clock(overview.generatedAt, language: copy.language))"
            )
            if overview.truncated {
                Text("Showing \(overview.items.count) of \(overview.counts.total)")
                    .font(JarvisFont.font(size: 12))
                    .foregroundStyle(design.palette.inkFaint)
            }
        }
        .padding(.horizontal, theme.spacing.xSmall)
    }
}

/// The four counts as passive tags: the dot and the words say the state, so colour never carries it alone. Red only
/// shows while something needs Dan.
struct FactoryDeliveryCounts: View {
    let counts: FactoryOverview.Counts
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        ScrollView(.horizontal) {
            HStack(spacing: theme.spacing.compact) {
                JarvisStatusTag(tone: counts.needsDan > 0 ? .bad : .off, title: "\(counts.needsDan) need you")
                JarvisStatusTag(tone: .warn, title: "\(counts.working) working")
                JarvisStatusTag(tone: .neutral, title: "\(counts.queued) queued")
                JarvisStatusTag(tone: .ok, title: "\(counts.done) done")
            }
        }
        .scrollIndicators(.hidden)
        .scrollBounceBehavior(.basedOnSize, axes: .horizontal)
        .accessibilityIdentifier("factory.delivery.counts")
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
            if let action = item.action {
                Text(action)
                    .font(JarvisFont.font(size: 12.5, weight: .medium))
                    .foregroundStyle(palette.critical)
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

/// A compact delivery card for pages that only glance at it (Home): the four counts and the one piece of work that
/// needs Dan, else the first one that is working. It reads only; tapping hands the issue back to the caller.
struct FactoryDeliverySummaryCard: View {
    let overview: FactoryOverview
    let onOpen: () -> Void
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        let palette = design.palette
        Button(action: onOpen) {
            JarvisPanel(title: "Delivery") {
                VStack(alignment: .leading, spacing: theme.spacing.small) {
                    FactoryDeliveryCounts(counts: overview.counts)
                    if let item = overview.attention {
                        VStack(alignment: .leading, spacing: theme.spacing.xxSmall) {
                            Text("#\(item.issue.number) \(item.issue.title)")
                                .font(JarvisFont.font(size: 14, weight: .medium))
                                .foregroundStyle(palette.ink)
                                .multilineTextAlignment(.leading)
                                .lineLimit(2)
                            Text(item.action ?? item.headline)
                                .font(JarvisFont.font(size: 12.5, weight: item.action == nil ? .regular : .medium))
                                .foregroundStyle(item.action == nil ? palette.inkMuted : palette.critical)
                                .multilineTextAlignment(.leading)
                                .lineLimit(2)
                            if !item.steps.isEmpty { JarvisStatusStrip(segments: item.steps.map(\.state.dot)) }
                        }
                    } else {
                        Text("Nothing needs you.")
                            .font(JarvisFont.font(size: 13))
                            .foregroundStyle(palette.inkMuted)
                    }
                }
            }
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .combine)
        .accessibilityHint("Opens the delivery overview")
        .accessibilityIdentifier("factory.delivery.summary")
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
