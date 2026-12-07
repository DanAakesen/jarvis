import ActivityKit
import JarvisCore
import SwiftUI
import WidgetKit

private enum JarvisVoiceActivityMetrics {
    static let liveActivityOrbSize: CGFloat = 46
    static let liveActivityWaveformHeight: CGFloat = 28
}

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
                .jarvisSharedThemeProfile()
                .activityBackgroundTint(Color.black.opacity(0.86))
                .activitySystemActionForegroundColor(context.state.appearance.primaryDarkColor)
        } dynamicIsland: { context in
            DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    VoiceActivityMark(
                        palette: context.state.appearance,
                        diameter: 30,
                        phase: context.state.phase,
                        language: .default,
                        status: voiceActivityStatusText(
                            context.state.phase, language: .default
                        )
                    )
                }
                DynamicIslandExpandedRegion(.center) {
                    JarvisThemeVStack(alignment: .leading, spacing: .xxSmall) {
                        Text(VoiceLiveActivityCopy.title.text(language: context.attributes.appLanguage))
                            .font(.headline)
                            .foregroundStyle(.white)
                        Text(voiceActivityStatusText(
                            context.state.phase, language: context.attributes.appLanguage
                        ))
                        .font(.caption)
                        .foregroundStyle(context.state.appearance.secondaryDarkColor)
                        .lineLimit(1)
                    }
                    .jarvisSharedThemeProfile()
                }
                DynamicIslandExpandedRegion(.trailing) {
                    Text(context.attributes.startedAt, style: .timer)
                        .monospacedDigit()
                        .font(.caption2)
                        .foregroundStyle(context.state.appearance.secondaryDarkColor)
                        .jarvisThemeFrame(minWidth: 42, alignment: .trailing)
                        .accessibilityLabel(
                            VoiceLiveActivityCopy.elapsed.text(language: context.attributes.appLanguage)
                        )
                }
                DynamicIslandExpandedRegion(.bottom) {
                    VoiceActivityExpandedControls(attributes: context.attributes, state: context.state)
                        .jarvisSharedThemeProfile()
                }
            } compactLeading: {
                VoiceActivityMark(
                    palette: context.state.appearance,
                    diameter: 18,
                    phase: context.state.phase,
                    language: context.attributes.appLanguage,
                    status: voiceActivityStatusText(
                        context.state.phase, language: context.attributes.appLanguage
                    )
                )
            } compactTrailing: {
                VoiceActivityWaveformView(
                    color: context.state.appearance.primaryDarkColor,
                    levels: context.state.waveform,
                    barCount: 6,
                    height: 12,
                    language: context.attributes.appLanguage
                )
                .jarvisThemeFrame(width: 22, height: 14)
            } minimal: {
                VoiceActivityMark(
                    palette: context.state.appearance,
                    diameter: 18,
                    phase: context.state.phase,
                    language: context.attributes.appLanguage,
                    status: voiceActivityStatusText(
                        context.state.phase, language: context.attributes.appLanguage
                    )
                )
            }
            .keylineTint(context.state.appearance.primaryDarkColor)
        }
        .supplementalActivityFamilies([.small])
    }
}

private struct VoiceActivityPresentation: View {
    @Environment(\.activityFamily) private var family
    @Environment(\.jarvisTheme) private var theme
    let attributes: VoiceActivityAttributes
    let state: VoiceActivityAttributes.ContentState

    var body: some View {
        if family == .small {
            HStack(spacing: theme.spacing.medium) {
                JarvisOrb(activity: JarvisOrbActivity(livePhase: state.phase), size: 32,
                          isStatic: true, palette: state.appearance)
                VStack(alignment: .leading) {
                    Text(VoiceLiveActivityCopy.title.text(language: attributes.appLanguage)).font(.headline)
                    Text(voiceActivityStatusText(state.phase, language: attributes.appLanguage))
                        .foregroundStyle(state.appearance.secondaryDarkColor)
                }
            }
        } else {
            VoiceLockScreenView(attributes: attributes, state: state)
        }
    }
}

private struct VoiceActivityExpandedControls: View {
    @Environment(\.jarvisTheme) private var theme
    let attributes: VoiceActivityAttributes
    let state: VoiceActivityAttributes.ContentState

    var body: some View {
        VStack(spacing: theme.spacing.small) {
            VoiceActivityWaveformView(
                color: state.appearance.primaryDarkColor,
                levels: state.waveform,
                barCount: VoiceWaveform.sampleCount,
                height: JarvisVoiceActivityMetrics.liveActivityWaveformHeight,
                language: attributes.appLanguage
            )
            HStack(spacing: theme.spacing.small) {
                Button(intent: MuteVoiceActivityIntent(
                    sessionID: attributes.sessionID.uuidString,
                    muted: !state.isMuted
                )) {
                    Label(
                        (state.isMuted ? VoiceLiveActivityCopy.unmute : .mute).text(language: attributes.appLanguage),
                        systemImage: state.isMuted ? "mic" : "mic.slash"
                    )
                    .font(.caption)
                    .lineLimit(1)
                    .minimumScaleFactor(0.75)
                    .jarvisThemeFrame(maxWidth: .infinity, minHeight: 36)
                }
                .buttonStyle(.plain)
                .foregroundStyle(state.appearance.primaryDarkColor)
                .background(.white.opacity(0.08), in: Capsule())

                Button(intent: EndVoiceActivityIntent(sessionID: attributes.sessionID.uuidString)) {
                    Label(VoiceLiveActivityCopy.end.text(language: attributes.appLanguage), systemImage: "stop.fill")
                        .font(.caption)
                        .lineLimit(1)
                        .jarvisThemeFrame(maxWidth: .infinity, minHeight: 36)
                }
                .buttonStyle(.plain)
                .foregroundStyle(state.appearance.primaryDarkColor)
                .background(state.appearance.primaryDarkColor.opacity(0.12), in: Capsule())
            }
        }
    }
}

private func voiceActivityStatusText(
    _ phase: VoiceLiveActivityPhase, language: JarvisAppLanguage
) -> String {
    (VoiceLiveActivityCopy(rawValue: phase.rawValue) ?? .listening).text(language: language)
}

private struct VoiceActivityMark: View {
    let palette: JarvisPaletteSelection
    let diameter: CGFloat
    let phase: VoiceLiveActivityPhase
    let language: JarvisAppLanguage
    let status: String

    var body: some View {
        JarvisOrb(activity: JarvisOrbActivity(livePhase: phase), size: diameter, isStatic: true, palette: palette)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(VoiceLiveActivityCopy.title.text(language: language))
            .accessibilityValue(status)
    }
}

private struct VoiceActivityWaveformView: View {
    let color: Color
    let levels: [Double]
    let barCount: Int
    let height: CGFloat
    let language: JarvisAppLanguage

    private var barWidth: CGFloat { barCount == 6 ? 2 : 3 }
    private var spacing: CGFloat { barCount == 6 ? 2 : 3 }

    var body: some View {
        HStack(alignment: .center, spacing: spacing) {
            ForEach(0..<barCount, id: \.self) { index in
                let sample = levels.isEmpty
                    ? 0
                    : levels[min(index * levels.count / barCount, levels.count - 1)]
                JarvisThemeRoundedRectangle(cornerRadius: 2)
                    .fill(color)
                    .jarvisThemeFrame(width: barWidth, height: max(2, height * CGFloat(min(1, max(0, sample)))))
            }
        }
        .frame(maxWidth: .infinity)
        .frame(height: height)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(VoiceLiveActivityCopy.waveform.text(language: language))
    }
}

struct VoiceLockScreenView: View {
    @Environment(\.jarvisTheme) private var theme
    let attributes: VoiceActivityAttributes
    let state: VoiceActivityAttributes.ContentState

    private func text(_ key: VoiceLiveActivityCopy) -> String {
        key.text(language: attributes.appLanguage)
    }

    var body: some View {
        VStack(spacing: theme.spacing.small) {
            HStack(spacing: theme.spacing.medium) {
                JarvisOrb(
                    activity: JarvisOrbActivity(livePhase: state.phase), size: JarvisVoiceActivityMetrics.liveActivityOrbSize,
                    isStatic: true, palette: state.appearance
                )
                VStack(alignment: .leading, spacing: theme.spacing.xSmall) {
                    Text(text(.title)).font(.headline).foregroundStyle(.white)
                    Text(voiceActivityStatusText(state.phase, language: attributes.appLanguage))
                        .font(.subheadline)
                        .foregroundStyle(state.appearance.secondaryDarkColor)
                        .fixedSize(horizontal: false, vertical: true)
                }
                Spacer(minLength: theme.spacing.xSmall)
                Text(attributes.startedAt, style: .timer)
                    .monospacedDigit()
                    .font(.subheadline)
                    .multilineTextAlignment(.trailing)
                    .foregroundStyle(state.appearance.secondaryDarkColor)
                    .jarvisThemeFrame(maxWidth: 72)
                    .accessibilityLabel(text(.elapsed))
            }
            GeometryReader { geometry in
                HStack(spacing: 3) {
                    ForEach(0..<VoiceWaveform.sampleCount, id: \.self) { index in
                        let level = state.waveform.indices.contains(index) ? state.waveform[index] : 0
                        JarvisThemeRoundedRectangle(cornerRadius: 2)
                            .fill(state.appearance.primaryDarkColor)
                            .jarvisThemeFrame(
                                maxWidth: .infinity,
                                minHeight: 2,
                                maxHeight: max(2, geometry.size.height * min(1, max(0, level)))
                            )
                    }
                }
                .frame(height: geometry.size.height)
            }
            .frame(height: JarvisVoiceActivityMetrics.liveActivityWaveformHeight)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(text(.waveform))

            ViewThatFits(in: .horizontal) {
                HStack(spacing: theme.spacing.medium) { controls }
                VStack(spacing: theme.spacing.xSmall) { controls }
            }
        }
        .padding(theme.spacing.medium)
        .font(.subheadline)
        .environment(\.locale, JarvisAppLanguage.default.locale)
    }

    @ViewBuilder
    private var controls: some View {
        Button(intent: MuteVoiceActivityIntent(
            sessionID: attributes.sessionID.uuidString, muted: !state.isMuted
        )) {
            Label(text(state.isMuted ? .unmute : .mute), systemImage: state.isMuted ? "mic" : "mic.slash")
                .frame(maxWidth: .infinity, minHeight: theme.size.touchTarget)
        }
        .buttonStyle(.plain)
        .foregroundStyle(state.appearance.primaryDarkColor)
        .background(.white.opacity(0.08), in: RoundedRectangle(cornerRadius: theme.radius.card))

        Button(intent: EndVoiceActivityIntent(sessionID: attributes.sessionID.uuidString)) {
            Label(text(.end), systemImage: "stop.fill")
                .frame(maxWidth: .infinity, minHeight: theme.size.touchTarget)
        }
        .buttonStyle(.plain)
        .foregroundStyle(state.appearance.primaryDarkColor)
        .background(state.appearance.primaryDarkColor.opacity(0.12), in: RoundedRectangle(cornerRadius: theme.radius.card))
    }
}
