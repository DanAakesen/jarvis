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

    /// Rows that need Dan, to decide or to test, are always shown; the rest fill the first places.
    private var visible: [FactoryOverviewItem] {
        if showsAll { return overview.items }
        return overview.items.enumerated()
            .filter { $0.offset < Self.collapsedLimit || $0.element.tone == .needsDan || $0.element.tone == .test }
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

/// The counts as passive tags: the dot and the words say the state, so colour never carries it alone. One total
/// needs Dan, red only while he has a decision; its parts, awaiting test (blue) and decisions, are named beside it.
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
            needsDan: counts.needsDan, tests: counts.tests ?? 0, working: counts.working, queued: counts.queued,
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

    var body: some View {
        let tags = FactoryDeliveryTag.counts(
            needsDan: needsDan, tests: tests, working: working, queued: queued, done: done
        )
        if wraps {
            FactoryDeliveryTagFlow(
                parts: tags.filter { $0.kind == .tests || $0.kind == .decisions }.count,
                spacing: theme.spacing.compact,
                lineSpacing: theme.spacing.xSmall
            ) {
                ForEach(tags) { status($0) }
            }
        } else {
            ScrollView(.horizontal) {
                HStack(spacing: theme.spacing.compact) {
                    ForEach(tags) { status($0) }
                }
            }
            .scrollIndicators(.hidden)
            .scrollBounceBehavior(.basedOnSize, axes: .horizontal)
            .accessibilityIdentifier("factory.delivery.counts")
        }
    }

    private func status(_ tag: FactoryDeliveryTag) -> JarvisStatusTag {
        JarvisStatusTag(tone: tag.role.map(JarvisStatusDot.Tone.factory) ?? .off, title: tag.title)
    }
}

/// Places one set of tags on as many lines as they need. Keep this a `Layout`: `ViewThatFits` built three copies of
/// every tag inside one body, which overflowed the phone's stack on the way back to Home.
private struct FactoryDeliveryTagFlow: Layout {
    var parts: Int
    var spacing: CGFloat
    var lineSpacing: CGFloat

    private struct Line {
        var items: [(index: Int, size: CGSize)]
        var width: CGFloat
        var height: CGFloat
    }

    private func lines(_ subviews: Subviews, available: CGFloat) -> [Line] {
        let sizes = subviews.map { $0.sizeThatFits(.unspecified) }
        let breaks = FactoryDeliveryTag.lines(
            widths: sizes.map { Double($0.width) }, parts: parts, spacing: Double(spacing),
            available: Double(available)
        )
        return breaks.map { indices -> Line in
            let items = indices.map { index in
                (index: index, size: CGSize(width: min(sizes[index].width, available), height: sizes[index].height))
            }
            return Line(
                items: items,
                width: items.reduce(spacing * CGFloat(items.count - 1)) { $0 + $1.size.width },
                height: items.map(\.size.height).max() ?? 0
            )
        }
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let all = lines(subviews, available: proposal.width ?? .infinity)
        return CGSize(
            width: all.map(\.width).max() ?? 0,
            height: all.reduce(lineSpacing * CGFloat(max(all.count - 1, 0))) { $0 + $1.height }
        )
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var y = bounds.minY
        for line in lines(subviews, available: bounds.width) {
            var x = bounds.minX
            for item in line.items {
                subviews[item.index].place(
                    at: CGPoint(x: x, y: y + (line.height - item.size.height) / 2),
                    anchor: .topLeading,
                    proposal: ProposedViewSize(item.size)
                )
                x += item.size.width + spacing
            }
            y += line.height + lineSpacing
        }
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
