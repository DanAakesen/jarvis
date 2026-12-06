import ActivityKit
import JarvisCore
import SwiftUI
import WidgetKit

private enum JarvisVoiceActivityMetrics {
    static let liveActivityOrbSize: CGFloat = 46
    static let liveActivityWaveformHeight: CGFloat = 28
    static let liveActivityInset: CGFloat = 12
    static let liveActivitySpacing: CGFloat = 8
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
                    VStack(alignment: .leading, spacing: 2) {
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
                }
                DynamicIslandExpandedRegion(.trailing) {
                    Text(context.attributes.startedAt, style: .timer)
                        .monospacedDigit()
                        .font(.caption2)
                        .foregroundStyle(context.state.appearance.secondaryDarkColor)
                        .frame(minWidth: 42, alignment: .trailing)
                        .accessibilityLabel(
                            VoiceLiveActivityCopy.elapsed.text(language: context.attributes.appLanguage)
                        )
                }
                DynamicIslandExpandedRegion(.bottom) {
                    VStack(spacing: JarvisDesignTokens.compactSpacing + 4) {
                        VoiceActivityWaveformView(
                            color: context.state.appearance.primaryDarkColor,
                            levels: context.state.waveform,
                            barCount: VoiceWaveform.sampleCount,
                            height: JarvisVoiceActivityMetrics.liveActivityWaveformHeight,
                            language: context.attributes.appLanguage
                        )
                        HStack(spacing: JarvisDesignTokens.compactSpacing + 4) {
                            Button(intent: MuteVoiceActivityIntent(
                                sessionID: context.attributes.sessionID.uuidString,
                                muted: !context.state.isMuted
                            )) {
                                Label(
                                    (context.state.isMuted ? VoiceLiveActivityCopy.unmute : .mute)
                                        .text(language: context.attributes.appLanguage),
                                    systemImage: context.state.isMuted ? "mic" : "mic.slash"
                                )
                                .font(.caption)
                                .lineLimit(1)
                                .minimumScaleFactor(0.75)
                                .frame(maxWidth: .infinity, minHeight: 36)
                            }
                            .buttonStyle(.plain)
                            .foregroundStyle(context.state.appearance.primaryDarkColor)
                            .background(.white.opacity(0.08), in: Capsule())

                            Button(intent: EndVoiceActivityIntent(
                                sessionID: context.attributes.sessionID.uuidString
                            )) {
                                Label(
                                    VoiceLiveActivityCopy.end.text(language: context.attributes.appLanguage),
                                    systemImage: "stop.fill"
                                )
                                .font(.caption)
                                .lineLimit(1)
                                .frame(maxWidth: .infinity, minHeight: 36)
                            }
                            .buttonStyle(.plain)
                            .foregroundStyle(context.state.appearance.primaryDarkColor)
                            .background(
                                context.state.appearance.primaryDarkColor.opacity(0.12),
                                in: Capsule()
                            )
                        }
                    }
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
                .frame(width: 22, height: 14)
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
    let attributes: VoiceActivityAttributes
    let state: VoiceActivityAttributes.ContentState

    var body: some View {
        if family == .small {
            HStack(spacing: JarvisDesignTokens.rowSpacing) {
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
                RoundedRectangle(cornerRadius: 2)
                    .fill(color)
                    .frame(width: barWidth, height: max(2, height * CGFloat(min(1, max(0, sample)))))
            }
        }
        .frame(maxWidth: .infinity)
        .frame(height: height)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(VoiceLiveActivityCopy.waveform.text(language: language))
    }
}

struct VoiceLockScreenView: View {
    let attributes: VoiceActivityAttributes
    let state: VoiceActivityAttributes.ContentState

    private func text(_ key: VoiceLiveActivityCopy) -> String {
        key.text(language: attributes.appLanguage)
    }

    var body: some View {
        VStack(spacing: JarvisVoiceActivityMetrics.liveActivitySpacing) {
            HStack(spacing: JarvisDesignTokens.rowSpacing) {
                JarvisOrb(
                    activity: JarvisOrbActivity(livePhase: state.phase), size: JarvisVoiceActivityMetrics.liveActivityOrbSize,
                    isStatic: true, palette: state.appearance
                )
                VStack(alignment: .leading, spacing: JarvisDesignTokens.compactSpacing) {
                    Text(text(.title)).font(.headline).foregroundStyle(.white)
                    Text(voiceActivityStatusText(state.phase, language: attributes.appLanguage))
                        .font(.subheadline)
                        .foregroundStyle(state.appearance.secondaryDarkColor)
                        .fixedSize(horizontal: false, vertical: true)
                }
                Spacer(minLength: JarvisDesignTokens.compactSpacing)
                Text(attributes.startedAt, style: .timer)
                    .monospacedDigit()
                    .font(.subheadline)
                    .multilineTextAlignment(.trailing)
                    .foregroundStyle(state.appearance.secondaryDarkColor)
                    .frame(maxWidth: 72)
                    .accessibilityLabel(text(.elapsed))
            }
            GeometryReader { geometry in
                HStack(spacing: 3) {
                    ForEach(0..<VoiceWaveform.sampleCount, id: \.self) { index in
                        let level = state.waveform.indices.contains(index) ? state.waveform[index] : 0
                        RoundedRectangle(cornerRadius: 2)
                            .fill(state.appearance.primaryDarkColor)
                            .frame(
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
                HStack(spacing: JarvisDesignTokens.rowSpacing) { controls }
                VStack(spacing: JarvisDesignTokens.compactSpacing) { controls }
            }
        }
        .padding(JarvisVoiceActivityMetrics.liveActivityInset)
        .font(.subheadline)
        .environment(\.locale, JarvisAppLanguage.default.locale)
    }

    @ViewBuilder
    private var controls: some View {
        Button(intent: MuteVoiceActivityIntent(
            sessionID: attributes.sessionID.uuidString, muted: !state.isMuted
        )) {
            Label(text(state.isMuted ? .unmute : .mute), systemImage: state.isMuted ? "mic" : "mic.slash")
                .frame(maxWidth: .infinity, minHeight: JarvisDesignTokens.controlMinimumHeight)
        }
        .buttonStyle(.plain)
        .foregroundStyle(state.appearance.primaryDarkColor)
        .background(.white.opacity(0.08), in: RoundedRectangle(cornerRadius: JarvisDesignTokens.surfaceCornerRadius))

        Button(intent: EndVoiceActivityIntent(sessionID: attributes.sessionID.uuidString)) {
            Label(text(.end), systemImage: "stop.fill")
                .frame(maxWidth: .infinity, minHeight: JarvisDesignTokens.controlMinimumHeight)
        }
        .buttonStyle(.plain)
        .foregroundStyle(state.appearance.primaryDarkColor)
        .background(state.appearance.primaryDarkColor.opacity(0.12), in: RoundedRectangle(cornerRadius: JarvisDesignTokens.surfaceCornerRadius))
    }
}
