import JarvisCore
import SwiftUI

/// The Lock Screen card of a Factory task: where it is, what it is doing and how long it has run. A task that waits
/// for an answer says so in words and shows the stage as blocked.
struct FactoryTaskActivitySurface: View {
    let factoryTitle: String
    let state: String
    let activity: String?
    let startedAt: Date?
    let language: JarvisAppLanguage
    var taskTitle: String? = nil
    var phase: String? = nil
    var flowStages: [FactoryFlowStage]? = nil
    var isStale = false

    private var isFinished: Bool { phase == "done" || phase == "failed" || phase == "cancelled" }
    private var isWaiting: Bool { phase == "waiting" }
    private var stages: [FactoryFlowStage] { flowStages ?? [] }

    var body: some View {
        VStack(alignment: .leading, spacing: 9) {
            topRow
            Text(taskTitle ?? state)
                .font(JarvisWidgetType.text(15.5, .semibold))
                .foregroundStyle(JarvisWidgetTone.ink)
                .lineLimit(2)
                .privacySensitive()
            if !stages.isEmpty {
                FactoryActivityRail(stages: stages, height: 5, gap: 3, onIsland: false)
                if !isWaiting && !isFinished { stageLabels }
            }
            subLine
            if isStale {
                Text(JarvisFactoryLocalization.string(.liveActivityLocalOnly, language: language))
                    .font(JarvisWidgetType.text(11.5))
                    .foregroundStyle(JarvisWidgetTone.inkFaint)
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 13)
    }

    private var topRow: some View {
        HStack(spacing: 7) {
            JarvisIcon(.chevronLeftForwardslashChevronRight)
                .font(JarvisWidgetType.text(12, .medium))
                .accessibilityHidden(true)
            Text(factoryTitle)
                .lineLimit(1)
            Spacer(minLength: 4)
            if !isFinished, let startedAt {
                Text(startedAt, style: .timer)
                    .monospacedDigit()
                    .multilineTextAlignment(.trailing)
                    .frame(maxWidth: 64, alignment: .trailing)
                    .accessibilityLabel(JarvisFactoryLocalization.string(.started, language: language))
            }
        }
        .font(JarvisWidgetType.text(12, .medium))
        .foregroundStyle(JarvisWidgetTone.inkMuted)
    }

    private var stageLabels: some View {
        HStack(alignment: .top, spacing: 3) {
            ForEach(stages) { stage in
                let current = stage.state == "current"
                Text(stage.label)
                    .font(JarvisWidgetType.text(9.5, current ? .semibold : .regular))
                    .foregroundStyle(current ? JarvisWidgetTone.ink : JarvisWidgetTone.inkFaint)
                    .lineLimit(1)
                    .minimumScaleFactor(0.7)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .accessibilityHidden(true)
    }

    private var headline: String {
        if isWaiting { return JarvisWidgetCopy.needsYou.text(language: language) }
        return stages.first { $0.state == "current" }?.label ?? state
    }

    private var subLine: some View {
        HStack(spacing: 5) {
            if phase == "done" {
                JarvisIcon(.checkmark)
                    .font(JarvisWidgetType.text(12, .semibold))
                    .foregroundStyle(JarvisWidgetTone.factory(.done))
                    .accessibilityHidden(true)
            }
            Text(isFinished ? state : headline)
                .font(JarvisWidgetType.text(12.5, .semibold))
                .foregroundStyle(phase == "failed" ? JarvisWidgetTone.critical : JarvisWidgetTone.ink)
                .lineLimit(1)
                .layoutPriority(1)
            if let activity, !activity.isEmpty {
                Text("\u{00b7} \(activity)")
                    .font(JarvisWidgetType.text(12.5))
                    .foregroundStyle(JarvisWidgetTone.inkMuted)
                    .lineLimit(1)
                    .privacySensitive()
            }
        }
    }
}

/// The stage rail: one capsule per stage. Done stages are a softer Factory done colour, the current one the full
/// working colour and a blocked one the critical colour.
struct FactoryActivityRail: View {
    let stages: [FactoryFlowStage]
    var height: CGFloat = 5
    var gap: CGFloat = 3
    var onIsland = false

    var body: some View {
        HStack(spacing: gap) {
            ForEach(stages) { stage in
                Capsule()
                    .fill(color(for: stage.state))
                    .frame(height: height)
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(stages.map { "\($0.label): \($0.state)" }.joined(separator: ", "))
    }

    private func color(for state: String) -> Color {
        let done = onIsland ? JarvisIslandTone.factory(.done) : JarvisWidgetTone.factory(.done)
        let working = onIsland ? JarvisIslandTone.factory(.working) : JarvisWidgetTone.factory(.working)
        let critical = onIsland ? JarvisIslandTone.critical : JarvisWidgetTone.critical
        switch state {
        case "complete": return done.opacity(0.55)
        case "current": return working
        case "blocked": return critical
        default: return onIsland ? JarvisIslandTone.track : JarvisWidgetTone.fillControl
        }
    }
}

/// What the Dynamic Island shows of a Factory task when it is folded: the symbol on the left, and on the right the
/// small rail and the time, the words "Needs you", or how the task ended.
struct FactoryIslandSymbol: View {
    var phase: String?

    var body: some View {
        JarvisIcon(.chevronLeftForwardslashChevronRight)
            .font(JarvisWidgetType.text(13, .semibold))
            .foregroundStyle(phase == "waiting" ? JarvisIslandTone.accent : JarvisIslandTone.ink)
    }
}

struct FactoryIslandTrailing: View {
    let state: String
    let phase: String?
    let startedAt: Date?
    let stages: [FactoryFlowStage]
    let language: JarvisAppLanguage

    var body: some View {
        switch phase {
        case "waiting":
            Text(JarvisWidgetCopy.needsYou.text(language: language))
                .font(JarvisWidgetType.text(12.5, .semibold))
                .foregroundStyle(JarvisIslandTone.accent)
                .lineLimit(1)
                .minimumScaleFactor(0.7)
        case "done", "failed", "cancelled":
            HStack(spacing: 4) {
                Text(state)
                    .font(JarvisWidgetType.text(12.5, .semibold))
                    .foregroundStyle(phase == "failed" ? JarvisIslandTone.critical : JarvisIslandTone.ink)
                    .lineLimit(1)
                    .minimumScaleFactor(0.7)
                if phase == "done" {
                    JarvisIcon(.checkmark)
                        .font(JarvisWidgetType.text(12, .semibold))
                        .foregroundStyle(JarvisIslandTone.ink)
                }
            }
        default:
            VStack(alignment: .trailing, spacing: 3) {
                if !stages.isEmpty {
                    FactoryActivityRail(stages: stages, height: 4, gap: 2, onIsland: true)
                        .frame(width: 44)
                }
                if let startedAt {
                    Text(startedAt, style: .timer)
                        .font(JarvisWidgetType.text(11, .semibold))
                        .monospacedDigit()
                        .foregroundStyle(JarvisIslandTone.ink)
                        .multilineTextAlignment(.trailing)
                        .frame(maxWidth: 48, alignment: .trailing)
                }
            }
        }
    }
}
