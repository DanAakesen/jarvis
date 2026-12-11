import AppIntents
import JarvisCore
import SwiftUI

/// Colours of the voice activity. The activity carries its own theme, so the surfaces read it from the state; the
/// island is always black and always takes the dark tokens.
struct VoiceActivityTone {
    private let palette: JarvisDesignPalette
    private let island: Bool

    init(_ selection: JarvisPaletteSelection, island: Bool = false) {
        palette = JarvisWidgetTone.palette(for: selection)
        self.island = island
    }

    var raised: Color { palette.surfaceRaised }
    var ink: Color { island ? palette.dark.ink.color : palette.ink }
    var inkMuted: Color { island ? palette.dark.inkMuted.color : palette.inkMuted }
    var accent: Color { island ? palette.dark.accent.color : palette.accent }
    var critical: Color { island ? palette.dark.critical.color : palette.critical }
    var fill: Color { island ? palette.dark.ink.color.opacity(0.11) : palette.fillControl }
}

func voiceActivityStatusText(_ phase: VoiceLiveActivityPhase, language: JarvisAppLanguage) -> String {
    (VoiceLiveActivityCopy(rawValue: phase.rawValue) ?? .listening).text(language: language)
}

/// "Voice · Listening".
func voiceActivityTitle(_ phase: VoiceLiveActivityPhase, language: JarvisAppLanguage) -> String {
    "\(VoiceLiveActivityCopy.title.text(language: language)) \u{00b7} \(voiceActivityStatusText(phase, language: language))"
}

/// Thin accent bars for the level of the voice. With no `count` it fills the width it is given.
/// A muted microphone has no level to show, so `muted` draws every bar flat whatever the levels say.
struct VoiceActivityWave: View {
    let levels: [Double]
    let color: Color
    var muted = false
    var count: Int?
    var height: CGFloat = 28
    let language: JarvisAppLanguage

    var body: some View {
        GeometryReader { proxy in
            let bars = count ?? max(1, Int((proxy.size.width + 2) / 4.5))
            HStack(spacing: 2) {
                ForEach(0..<bars, id: \.self) { index in
                    Capsule()
                        .fill(color)
                        .frame(width: 2.5, height: barHeight(index, of: bars))
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .frame(height: height)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(VoiceLiveActivityCopy.waveform.text(language: language))
    }

    private func barHeight(_ index: Int, of bars: Int) -> CGFloat {
        guard !muted, !levels.isEmpty else { return 3 }
        let sample = levels[min(index * levels.count / bars, levels.count - 1)]
        return max(3, height * CGFloat(min(1, max(0, sample))))
    }
}

/// Mute and End, and on the island's open card also Open, which goes back to the voice page.
struct VoiceActivityControls: View {
    let attributes: VoiceActivityAttributes
    let state: VoiceActivityAttributes.ContentState
    var showsOpen = false
    var island = false

    private var tone: VoiceActivityTone { VoiceActivityTone(state.appearance, island: island) }

    private func text(_ key: VoiceLiveActivityCopy) -> String { key.text(language: attributes.appLanguage) }

    var body: some View {
        HStack(spacing: 8) {
            Button(intent: MuteVoiceActivityIntent(sessionID: attributes.sessionID.uuidString, muted: !state.isMuted)) {
                pill(state.isMuted ? .micFill : .micSlashFill, text(state.isMuted ? .unmute : .mute), stop: false)
            }
            .buttonStyle(.plain)
            if showsOpen {
                Link(destination: JarvisWidgetLink.url(for: .voice)) {
                    pill(.arrowUpRight, JarvisWidgetCopy.openApp.text(language: attributes.appLanguage), stop: false)
                }
            }
            Button(intent: EndVoiceActivityIntent(sessionID: attributes.sessionID.uuidString)) {
                pill(.xmark, text(.end), stop: true)
            }
            .buttonStyle(.plain)
        }
    }

    private func pill(_ icon: JarvisIconName, _ title: String, stop: Bool) -> some View {
        HStack(spacing: 6) {
            JarvisIcon(icon).font(JarvisWidgetType.text(14, .semibold))
            Text(title)
                .font(JarvisWidgetType.text(13, .semibold))
                .lineLimit(1)
                .minimumScaleFactor(0.75)
        }
        .foregroundStyle(stop ? tone.critical : tone.ink)
        .frame(maxWidth: .infinity)
        .frame(height: 36)
        .background(stop ? tone.critical.opacity(0.22) : tone.fill, in: Capsule())
    }
}

/// The Lock Screen card of a voice session: the mark, the state and the time, the level of the voice, Mute and End.
struct VoiceActivityCard: View {
    let attributes: VoiceActivityAttributes
    let state: VoiceActivityAttributes.ContentState

    var body: some View {
        let tone = VoiceActivityTone(state.appearance)
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 7) {
                JarvisWidgetMark(size: 20)
                Text(voiceActivityTitle(state.phase, language: attributes.appLanguage))
                    .lineLimit(1)
                Spacer(minLength: 4)
                Text(attributes.startedAt, style: .timer)
                    .monospacedDigit()
                    .multilineTextAlignment(.trailing)
                    .frame(maxWidth: 64, alignment: .trailing)
                    .accessibilityLabel(VoiceLiveActivityCopy.elapsed.text(language: attributes.appLanguage))
            }
            .font(JarvisWidgetType.text(12, .medium))
            .foregroundStyle(tone.inkMuted)
            VoiceActivityWave(levels: state.waveform, color: tone.accent, muted: state.isMuted, language: attributes.appLanguage)
            VoiceActivityControls(attributes: attributes, state: state)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 13)
    }
}

/// The small form some surfaces ask for: the mark, the title and the state.
struct VoiceActivitySmall: View {
    let attributes: VoiceActivityAttributes
    let state: VoiceActivityAttributes.ContentState

    var body: some View {
        let tone = VoiceActivityTone(state.appearance)
        HStack(spacing: 8) {
            JarvisWidgetMark(size: 24)
            VStack(alignment: .leading, spacing: 1) {
                Text(VoiceLiveActivityCopy.title.text(language: attributes.appLanguage))
                    .font(JarvisWidgetType.text(13, .semibold))
                    .foregroundStyle(tone.ink)
                Text(voiceActivityStatusText(state.phase, language: attributes.appLanguage))
                    .font(JarvisWidgetType.text(12))
                    .foregroundStyle(tone.inkMuted)
            }
        }
        .padding(.horizontal, 12)
    }
}

/// The island opened with a long press: the level, the title and time, and Mute, Open and End.
struct VoiceActivityIslandOpen: View {
    let attributes: VoiceActivityAttributes
    let state: VoiceActivityAttributes.ContentState

    var body: some View {
        let tone = VoiceActivityTone(state.appearance, island: true)
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                VoiceActivityWave(
                    levels: state.waveform, color: tone.accent, muted: state.isMuted, count: 6, height: 16,
                    language: attributes.appLanguage
                )
                .frame(width: 26)
                Text(voiceActivityTitle(state.phase, language: attributes.appLanguage))
                    .lineLimit(1)
                Spacer(minLength: 4)
                Text(attributes.startedAt, style: .timer)
                    .monospacedDigit()
                    .multilineTextAlignment(.trailing)
                    .frame(maxWidth: 56, alignment: .trailing)
                    .accessibilityLabel(VoiceLiveActivityCopy.elapsed.text(language: attributes.appLanguage))
            }
            .font(JarvisWidgetType.text(12, .medium))
            .foregroundStyle(tone.inkMuted)
            HStack(spacing: 12) {
                JarvisWidgetMark(size: 54)
                Text(voiceActivityStatusText(state.phase, language: attributes.appLanguage))
                    .font(JarvisWidgetType.text(14, .medium))
                    .foregroundStyle(tone.ink)
                Spacer(minLength: 0)
            }
            VoiceActivityControls(attributes: attributes, state: state, showsOpen: true, island: true)
        }
        .padding(.horizontal, 4)
    }
}
