import ActivityKit
import JarvisCore
import SwiftUI
import WidgetKit

@main
struct JarvisVoiceActivityBundle: WidgetBundle {
    var body: some Widget {
        JarvisVoiceActivity()
        CarScheduleActivity()
    }
}

struct JarvisVoiceActivity: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: VoiceActivityAttributes.self) { context in
            VoiceActivityPresentation(attributes: context.attributes, state: context.state)
                .activityBackgroundTint(VoiceActivityTone(context.state.appearance).raised)
                .activitySystemActionForegroundColor(VoiceActivityTone(context.state.appearance).accent)
        } dynamicIsland: { context in
            DynamicIsland {
                DynamicIslandExpandedRegion(.center) {
                    VoiceActivityIslandOpen(attributes: context.attributes, state: context.state)
                }
            } compactLeading: {
                JarvisWidgetMark(size: 18)
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel(VoiceLiveActivityCopy.title.text(language: context.attributes.appLanguage))
                    .accessibilityValue(voiceActivityStatusText(context.state.phase, language: context.attributes.appLanguage))
            } compactTrailing: {
                VoiceActivityWave(
                    levels: context.state.waveform,
                    color: VoiceActivityTone(context.state.appearance, island: true).accent,
                    muted: context.state.isMuted,
                    count: 6,
                    height: 14,
                    language: context.attributes.appLanguage
                )
                .frame(width: 26, height: 14)
            } minimal: {
                JarvisWidgetMark(size: 18)
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel(VoiceLiveActivityCopy.title.text(language: context.attributes.appLanguage))
                    .accessibilityValue(voiceActivityStatusText(context.state.phase, language: context.attributes.appLanguage))
            }
            .keylineTint(VoiceActivityTone(context.state.appearance, island: true).accent)
        }
        .supplementalActivityFamilies([.small])
    }
}

private struct VoiceActivityPresentation: View {
    @Environment(\.activityFamily) private var family
    let attributes: VoiceActivityAttributes
    let state: VoiceActivityAttributes.ContentState

    var body: some View {
        if family == .small {
            VoiceActivitySmall(attributes: attributes, state: state)
        } else {
            VoiceActivityCard(attributes: attributes, state: state)
        }
    }
}
