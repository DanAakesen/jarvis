import JarvisCore
import SwiftUI

/// One piece of work in a project group (#2761): its title and what it asks or where it stands. Its number, priority,
/// area, steps, release evidence and links stay behind the row. Nothing is started or changed by opening it.
struct FactoryDeliveryRow: View {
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
                .accessibilityHint(isOpen ? "Hides the details" : "Shows the details")
                .accessibilityIdentifier("factory.delivery.row.\(item.issue.number)")
            if isOpen { detail }
        }
    }

    private var summary: some View {
        let palette = design.palette
        return HStack(alignment: .firstTextBaseline, spacing: theme.spacing.small) {
            VStack(alignment: .leading, spacing: theme.spacing.xxSmall) {
                Text(JarvisHomeDelivery.headline(item.issue.title))
                    .font(JarvisFont.font(size: 14, weight: .medium))
                    .foregroundStyle(palette.ink)
                    .multilineTextAlignment(.leading)
                    .fixedSize(horizontal: false, vertical: true)
                Text(item.action ?? item.headline)
                    .font(JarvisFont.font(size: 12.5))
                    .foregroundStyle(palette.inkMuted)
                    .multilineTextAlignment(.leading)
                    .lineLimit(2)
                if item.hasFailedChecks {
                    Text(FactoryAwaitingTest.failedChecks)
                        .font(JarvisFont.font(size: 12.5, weight: .medium))
                        .foregroundStyle(palette.critical)
                }
            }
            Spacer(minLength: 0)
            Image(systemName: isOpen ? JarvisFactoryGlyph.chevronDown : JarvisFactoryGlyph.chevronRight)
                .font(JarvisFont.font(size: 11, weight: .semibold))
                .foregroundStyle(palette.inkFaint)
                .accessibilityHidden(true)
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
            if !item.steps.isEmpty {
                JarvisStatusStrip(segments: item.steps.map(\.state.dot))
                Text(progressLine)
                    .jarvisType(.micro)
                    .foregroundStyle(design.palette.inkFaint)
            }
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
            VStack(spacing: 0) {
                ForEach(facts, id: \.label) { fact in
                    JarvisKeyValueRow(label: fact.label, value: fact.value)
                }
            }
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
        var result: [(label: String, value: String)] = [(label: "Issue", value: "#\(item.issue.number)")]
        if let priority = item.priority {
            result.append((label: "Priority", value: FactoryOverviewCopy.priority(priority)))
        }
        if let area = item.area { result.append((label: "Area", value: area.name)) }
        if let worker = item.worker { result.append((label: "Worker", value: worker.rawValue)) }
        if let milestone = item.milestone { result.append((label: "Milestone", value: milestone)) }
        if let phase = item.phase { result.append((label: "Phase", value: phase)) }
        result.append((label: "Updated", value: JarvisFactoryTime.stamp(item.updatedAt, language: copy.language)))
        return result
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
