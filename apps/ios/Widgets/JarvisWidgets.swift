import ActivityKit
import JarvisCore
import SwiftUI
import WidgetKit

@main
struct JarvisWidgets: WidgetBundle {
    var body: some Widget {
        JarvisFactoryLiveActivityWidget()
        JarvisAgendaSmallWidget()
        JarvisHomeSmallWidget()
        JarvisHomeMediumWidget()
        JarvisHomeLargeWidget()
        JarvisBriefingMediumWidget()
        JarvisNotesSmallWidget()
        JarvisNotesMediumWidget()
        JarvisNotesLargeWidget()
        JarvisGymStepsWidget()
        JarvisGymWorkoutsWidget()
        JarvisGymMediumWidget()
        JarvisGymLargeWidget()
        JarvisFactoryStatusWidget()
        JarvisFactoryDoneWidget()
        JarvisFactoryMediumWidget()
        JarvisFactoryLargeWidget()
        JarvisDeliverySmallWidget()
        JarvisDeliveryMediumWidget()
        JarvisLockUpNextWidget()
        JarvisLockTasksWidget()
        JarvisLockFactoryWidget()
        JarvisLockTalkWidget()
        JarvisTalkControl()
        JarvisDictateWidget()
        JarvisLockDictateWidget()
        JarvisDictateControl()
    }
}

struct JarvisFactoryLiveActivityWidget: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: FactoryTaskActivityAttributes.self) { context in
            LockScreenFactoryTaskActivity(context: context)
        } dynamicIsland: { context in
            DynamicIsland {
                DynamicIslandExpandedRegion(.center) {
                    FactoryTaskActivitySurface(
                        factoryTitle: context.attributes.factoryTitle,
                        state: context.state.state,
                        activity: context.state.activity,
                        startedAt: context.attributes.startedAt,
                        language: .default,
                        taskTitle: context.attributes.title,
                        phase: context.state.phase,
                        flowStages: context.state.flowStages,
                        isStale: context.isStale
                    )
                }
            } compactLeading: {
                FactoryIslandSymbol(phase: context.state.phase)
                    .accessibilityLabel(context.attributes.title)
            } compactTrailing: {
                FactoryIslandTrailing(
                    state: context.state.state,
                    phase: context.state.phase,
                    startedAt: context.attributes.startedAt,
                    stages: context.state.flowStages ?? [],
                    language: .default
                )
            } minimal: {
                FactoryIslandSymbol(phase: context.state.phase)
                    .accessibilityLabel("\(context.attributes.title), \(context.state.state)")
            }
            .keylineTint(JarvisIslandTone.accent)
        }
    }
}

private struct LockScreenFactoryTaskActivity: View {
    let context: ActivityViewContext<FactoryTaskActivityAttributes>

    var body: some View {
        FactoryTaskActivitySurface(
            factoryTitle: context.attributes.factoryTitle,
            state: context.state.state,
            activity: context.state.activity,
            startedAt: context.attributes.startedAt,
            language: .default,
            taskTitle: context.attributes.title,
            phase: context.state.phase,
            flowStages: context.state.flowStages,
            isStale: context.isStale
        )
        .activityBackgroundTint(JarvisWidgetTone.raised)
        .activitySystemActionForegroundColor(JarvisWidgetTone.accent)
    }
}
