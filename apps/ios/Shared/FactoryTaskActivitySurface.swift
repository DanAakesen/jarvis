import JarvisCore
import SwiftUI

struct FactoryTaskActivitySurface: View {
    @Environment(\.jarvisTheme) private var theme
    let factoryTitle: String
    let state: String
    let activity: String?
    let startedAt: Date?
    let language: JarvisAppLanguage
    var taskTitle: String? = nil
    var phase: String? = nil
    var flowStages: [FactoryFlowStage]? = nil
    var isStale = false
    var accent = JarvisPalette.shared.primaryColor

    private var isRunning: Bool { phase == nil || phase == "running" }

    var body: some View {
        VStack(alignment: .leading, spacing: theme.spacing.medium) {
            HStack(spacing: theme.spacing.medium) {
                JarvisIcon(.chevronLeftForwardslashChevronRight)
                    .font(.system(size: 22, weight: .semibold))
                    .foregroundStyle(accent)
                    .frame(width: 42, height: 42)
                    .background(accent.opacity(0.14), in: RoundedRectangle(cornerRadius: theme.radius.surface / 2))
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 3) {
                    Text(factoryTitle)
                        .font(.headline)
                    if let taskTitle {
                        Text(taskTitle)
                            .font(.body)
                            .lineLimit(2)
                    }
                    Text(state)
                        .font(.subheadline)
                        .foregroundStyle(JarvisTextTone.secondary.style)
                    if let activity {
                        Text(activity)
                            .font(.caption)
                            .foregroundStyle(JarvisTextTone.secondary.style)
                            .lineLimit(1)
                    }
                }
                Spacer(minLength: theme.spacing.xSmall)
                if isRunning, let startedAt {
                    Text(startedAt, style: .timer)
                        .font(.system(.title3, design: .rounded, weight: .semibold))
                        .monospacedDigit()
                        .accessibilityLabel(
                            JarvisFactoryLocalization.string(.started, language: language)
                        )
                }
            }
            if isStale {
                Text(JarvisFactoryLocalization.string(.liveActivityLocalOnly, language: language))
                    .font(.caption)
                    .foregroundStyle(JarvisTextTone.secondary.style)
            }
            if let flowStages, !flowStages.isEmpty {
                FactoryActivityProgressRail(stages: flowStages, accent: accent)
            } else if !isStale && isRunning {
                    JarvisProgressIndicator()
                        .progressViewStyle(.linear)
                        .tint(accent)
                        .accessibilityLabel(
                            JarvisFactoryLocalization.string(.activityProgress, language: language)
                        )
            }
        }
        .padding(theme.spacing.large)
    }
}

private struct FactoryActivityProgressRail: View {
    let stages: [FactoryFlowStage]
    let accent: Color

    var body: some View {
        VStack(alignment: .leading, spacing: 7) {
            HStack(spacing: 3) {
                ForEach(stages) { stage in
                    Capsule()
                        .fill(color(for: stage.state))
                        .frame(height: 4)
                }
            }
            HStack(alignment: .top, spacing: 3) {
                ForEach(stages) { stage in
                    Text(stage.label)
                        .font(.system(size: 9, weight: stage.state == "current" ? .semibold : .regular))
                        .foregroundStyle(stage.state == "current" ? accent : .secondary)
                        .lineLimit(1)
                        .minimumScaleFactor(0.75)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(stages.map { "\($0.label): \($0.state)" }.joined(separator: ", "))
    }

    private func color(for state: String) -> Color {
        switch state {
        case "complete": JarvisPalette.shared.secondaryColor.opacity(0.85)
        case "current": accent
        case "blocked": JarvisStatusRole.failure.color
        default: Color.secondary.opacity(0.35)
        }
    }
}
