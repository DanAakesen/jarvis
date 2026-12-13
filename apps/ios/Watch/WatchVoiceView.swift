import JarvisCore
import SwiftUI

/// Active live voice: the orb, one real state word, Mute and End. While Jarvis speaks the orb shrinks, the reply
/// takes the screen and Mute and End become small pills. It replaces the composer while a session is live, so there
/// is a single place to stop the microphone.
struct WatchVoiceView: View {
    @EnvironmentObject private var model: WatchModel

    private var recovery: String? {
        model.voiceRecoveryStatus ?? (model.voiceState == "Reconnecting" ? "Network connection lost. Reconnecting…" : nil)
    }
    /// Muting is not an orb state: the orb keeps the state it is in and only stops following the microphone.
    private var activity: JarvisOrbActivity {
        JarvisOrbActivity(watchVoiceStatus: recovery == nil ? model.voiceState : "Reconnecting", isMuted: false)
    }
    private var label: String {
        recovery ?? (model.muted ? "Muted" : (model.voiceState.isEmpty ? "Connecting" : model.voiceState))
    }
    private var isSpeaking: Bool { activity == .speaking }
    /// Only Jarvis's own message: before the first reply arrives the last message is the user's prompt.
    private var reply: String? {
        guard let last = model.messages.last, !last.user, !last.text.isEmpty else { return nil }
        return last.text
    }
    private var muteTitle: String { model.muted ? "Unmute" : "Mute" }
    private var muteIcon: JarvisIconName { model.muted ? .micSlashFill : .micFill }

    var body: some View {
        VStack(spacing: WatchDesignMetrics.gap) {
            WatchFilamentOrb(activity: activity, isMicMuted: model.muted,
                             size: isSpeaking ? WatchDesignMetrics.voiceOrbSpeaking : WatchDesignMetrics.voiceOrb)
            Text(label)
                .watchType(.state)
                .foregroundStyle(WatchColor.accentInk)
                .multilineTextAlignment(.center)
                .accessibilityLabel("Voice")
                .accessibilityValue(model.muted ? "Muted, \(recovery ?? model.voiceState)" : label)
            if isSpeaking {
                ScrollView {
                    if let reply {
                        Text(reply)
                            .watchType(.reply)
                            .foregroundStyle(WatchColor.ink)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                }
                .defaultScrollAnchor(.top)
                .frame(maxHeight: .infinity)
                HStack(spacing: WatchDesignMetrics.gap) {
                    WatchPill(title: muteTitle, icon: muteIcon, isSmall: true) { Task { await model.setMuted() } }
                    WatchPill(title: "End", icon: .xmark, kind: .stop, isSmall: true) { Task { await model.endVoice() } }
                }
            } else {
                Spacer(minLength: 0)
                HStack(spacing: WatchDesignMetrics.voiceGap) {
                    WatchRoundButton(icon: muteIcon, label: muteTitle) { Task { await model.setMuted() } }
                    WatchRoundButton(icon: .xmark, label: "End", kind: .stop) { Task { await model.endVoice() } }
                }
            }
        }
        .padding(.horizontal, WatchDesignMetrics.pagePadding)
        .watchMotion(.base, value: isSpeaking)
        // The controls sit at the bottom edge, as in the approved view.
        .ignoresSafeArea(.container, edges: .bottom)
        .navigationTitle("").navigationBarTitleDisplayMode(.inline)
    }
}
