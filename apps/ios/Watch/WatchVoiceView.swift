import JarvisCore
import SwiftUI

/// Active live voice: one orb, one real state, the latest transcript text and Mute and End. It replaces the
/// Message composer while a session is live, so there is a single place to stop the microphone.
struct WatchVoiceView: View {
    @EnvironmentObject private var model: WatchModel
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var recovery: String? {
        model.voiceRecoveryStatus ?? (model.voiceState == "Reconnecting" ? "Network connection lost. Reconnecting…" : nil)
    }
    private var label: String {
        recovery ?? (model.muted ? "Muted" : (model.voiceState.isEmpty ? "Connecting" : model.voiceState))
    }
    private var transcript: String? {
        guard let text = model.messages.last?.text, !text.isEmpty else { return nil }
        return text
    }

    var body: some View {
        JarvisThemeVStack(spacing: .xSmall) {
            WatchOrb(activity: JarvisOrbActivity(watchVoiceStatus: recovery == nil ? model.voiceState : "Reconnecting", isMuted: model.muted), isAnimated: !reduceMotion)
                .jarvisThemeFrame(width: 44, height: 44)
            Text(label).font(.system(.footnote, design: .rounded, weight: .semibold)).foregroundStyle(JarvisPalette.shared.primaryDarkColor)
                .multilineTextAlignment(.center)
                .accessibilityLabel("Voice")
                .accessibilityValue(model.muted ? "Muted, \(recovery ?? model.voiceState)" : label)
            ScrollView {
                if let transcript {
                    Text(transcript).font(.body).frame(maxWidth: .infinity, alignment: .leading)
                        .accessibilityLabel(transcript)
                }
            }.defaultScrollAnchor(.top).frame(maxHeight: .infinity)
            ViewThatFits(in: .horizontal) {
                controls
                controls.dynamicTypeSize(...DynamicTypeSize.large)
            }
        }
        .jarvisPadding(.horizontal, .compact).jarvisPadding(.bottom, .xxSmall)
        // The controls sit at the bottom edge and the transcript takes the space between, as in the approved view.
        .ignoresSafeArea(.container, edges: .bottom)
        .navigationTitle("").navigationBarTitleDisplayMode(.inline)
    }

    private var controls: some View {
        JarvisThemeHStack(spacing: .compact) {
            WatchLabelledButton(title: model.muted ? "Unmute" : "Mute", systemName: model.muted ? "mic.slash.fill" : "mic.fill") {
                Task { await model.setMuted() }
            }
            WatchLabelledButton(title: "End", systemName: "phone.down.fill", tint: JarvisStatusRole.destructive.color) {
                Task { await model.endVoice() }
            }
        }
    }
}
