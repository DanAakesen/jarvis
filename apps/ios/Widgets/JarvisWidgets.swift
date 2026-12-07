import ActivityKit
import JarvisCore
import SwiftUI
import UIKit
import WidgetKit

@main
struct JarvisWidgets: WidgetBundle {
    var body: some Widget {
        JarvisFactoryLiveActivityWidget()
        JarvisGymStepsWidget()
        JarvisGymWorkoutsWidget()
        JarvisGymMediumWidget()
        JarvisGymLargeWidget()
        JarvisFactoryStatusWidget()
        JarvisFactoryDoneWidget()
        JarvisFactoryMediumWidget()
        JarvisFactoryLargeWidget()
        JarvisNotesSmallWidget()
        JarvisNotesMediumWidget()
        JarvisNotesLargeWidget()
        JarvisHomeSmallWidget()
        JarvisHomeMediumWidget()
        JarvisHomeLargeWidget()
    }
}

struct JarvisFactoryLiveActivityWidget: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: FactoryTaskActivityAttributes.self) { context in
            LockScreenFactoryTaskActivity(context: context).jarvisSharedThemeProfile()
        } dynamicIsland: { context in
            DynamicIsland {
                DynamicIslandExpandedRegion(.center) {
                    LockScreenFactoryTaskActivity(context: context)
                        .jarvisSharedThemeProfile()
                }
            } compactLeading: {
                Image(systemName: symbol(for: context.state.phase))
                    .accessibilityLabel(context.attributes.title)
            } compactTrailing: {
                if let stages = context.state.flowStages, !stages.isEmpty {
                    VStack(spacing: 1) {
                        JarvisThemeHStack(spacing: .xxSmall) {
                            ForEach(stages) { stage in
                                Capsule()
                                    .fill(stage.state == "complete" ? JarvisPalette.shared.secondaryColor :
                                          stage.state == "current" ? JarvisPalette.shared.primaryColor :
                                          stage.state == "blocked" ? JarvisStatusRole.failure.color : .white.opacity(0.35))
                                    .jarvisThemeFrame(width: 3, height: 3)
                            }
                        }
                        if context.state.phase == "running", let startedAt = context.attributes.startedAt {
                            Text(startedAt, style: .timer)
                                .jarvisThemeFont(points: 8, weight: .medium, design: .rounded)
                                .monospacedDigit()
                        }
                    }
                    .jarvisSharedThemeProfile()
                    .accessibilityLabel(stages.map { "\($0.label): \($0.state)" }.joined(separator: ", "))
                } else {
                    Text(context.state.state)
                        .font(.caption2)
                        .lineLimit(1)
                        .accessibilityLabel(context.state.state)
                }
            } minimal: {
                Image(systemName: symbol(for: context.state.phase))
                    .accessibilityLabel("\(context.attributes.title), \(context.state.state)")
            }
        }
    }

    private func symbol(for phase: String?) -> String {
        switch phase {
        case "waiting": "pause.circle"
        case "done": "checkmark.circle"
        case "failed": "exclamationmark.triangle"
        case "cancelled": "xmark.circle"
        default: "chevron.left.forwardslash.chevron.right"
        }
    }
}

private struct LockScreenFactoryTaskActivity: View {
    let context: ActivityViewContext<FactoryTaskActivityAttributes>

    private var language: JarvisAppLanguage {
        .default
    }

    var body: some View {
        let accent = JarvisPalette.shared.persistedSelection.primaryColor
        FactoryTaskActivitySurface(
            factoryTitle: context.attributes.factoryTitle,
            state: context.state.state,
            activity: context.state.activity,
            startedAt: context.attributes.startedAt,
            language: language,
            taskTitle: context.attributes.title,
            phase: context.state.phase,
            flowStages: context.state.flowStages,
            isStale: context.isStale,
            accent: accent
        )
        .activityBackgroundTint(Color(uiColor: .secondarySystemBackground))
        .activitySystemActionForegroundColor(accent)
    }
}
