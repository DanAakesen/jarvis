import JarvisCore
import SwiftUI

/// Live voice. Listening and Thinking (and Connecting and Reconnecting) show the orb with what Dan says under it; while
/// Jarvis speaks the orb shrinks and the reply takes the screen. End sits bottom left and Mute bottom right, where the
/// session has its mic. With the wrist down the orb is still and dimmed and the words are hidden. A lost iPhone, which
/// carries voice, has its own screen. There is no menu while a call is live.
struct WatchVoiceView: View {
    @EnvironmentObject private var model: WatchModel
    @Environment(\.isLuminanceReduced) private var isDimmed

    private var recovering: Bool { model.voiceRecoveryStatus != nil || model.voiceState == "Reconnecting" }
    /// Muting is not an orb state: the orb keeps the state it is in and only stops following the microphone.
    private var activity: JarvisOrbActivity {
        JarvisOrbActivity(watchVoiceStatus: recovering ? "Reconnecting" : model.voiceState, isMuted: false)
    }
    private var label: String {
        if recovering { return "Reconnecting" }
        if model.muted { return "Muted" }
        return model.voiceState.isEmpty || model.voiceID == nil ? "Connecting" : model.voiceState
    }
    private var isSpeaking: Bool { activity == .speaking && !recovering }
    /// The newest words of this call, and whose they are.
    private var words: WatchModel.Message? {
        guard let last = model.messages.last, !model.voiceBaseline.contains(last.id), !last.text.isEmpty else { return nil }
        return last
    }

    var body: some View {
        if model.voiceID == nil, !model.startingVoice, model.audioFailure?.phoneLost == true {
            lost
        } else {
            live
        }
    }

    private var live: some View {
        VStack(spacing: WatchDesignMetrics.gap) {
            WatchFilamentOrb(activity: activity, isMicMuted: model.muted,
                             size: isSpeaking ? WatchDesignMetrics.voiceOrbSpeaking : WatchDesignMetrics.voiceOrb,
                             isStill: isDimmed)
            if isSpeaking {
                ScrollView {
                    if !isDimmed, let words, !words.user {
                        Text(words.text)
                            .watchType(.reply)
                            .foregroundStyle(WatchColor.ink)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .privacySensitive()
                    }
                }
                .defaultScrollAnchor(.top)
                .frame(maxHeight: .infinity)
            } else {
                if !isDimmed, let words, words.user {
                    Text(words.text)
                        .watchType(.caption)
                        .foregroundStyle(WatchColor.inkMuted)
                        .multilineTextAlignment(.center)
                        .lineLimit(3)
                        .truncationMode(.head)
                        .privacySensitive()
                }
                Spacer(minLength: 0)
            }
            controls
        }
        .padding(.horizontal, WatchDesignMetrics.pagePadding)
        .opacity(isDimmed ? WatchDesignMetrics.disabledOpacity : 1)
        .watchMotion(.base, value: isSpeaking)
        // The controls sit at the bottom edge, as in the approved view.
        .ignoresSafeArea(.container, edges: .bottom)
    }

    private var controls: some View {
        let size = isSpeaking ? WatchDesignMetrics.voiceSmallButton : WatchDesignMetrics.roundButton
        return HStack(spacing: WatchDesignMetrics.gap) {
            WatchRoundButton(icon: .xmark, label: "End voice", kind: .stop, size: size,
                             identifier: "watch.voice.end") {
                Task {
                    if model.startingVoice { await model.cancelVoiceStart() } else { await model.endVoice() }
                }
            }
            .handGestureShortcut(.primaryAction)
            Text(label)
                .watchType(.state)
                .foregroundStyle(WatchColor.accentInk)
                .lineLimit(1)
                .minimumScaleFactor(0.7)
                .frame(maxWidth: .infinity)
                .accessibilityLabel("Voice")
                .accessibilityValue(label)
            WatchRoundButton(icon: model.muted ? .micSlashFill : .micFill, label: model.muted ? "Unmute" : "Mute",
                             kind: model.muted ? .on : .plain, size: size, isEnabled: model.voiceID != nil,
                             identifier: "watch.voice.mute") {
                Task { await model.setMuted() }
            }
        }
    }

    private var lost: some View {
        VStack(spacing: WatchDesignMetrics.gap) {
            WatchFilamentOrb(activity: .offline, size: WatchDesignMetrics.voiceOrb, isStill: true, state: .error)
            Text("iPhone out of reach").watchType(.state).foregroundStyle(WatchColor.ink)
                .multilineTextAlignment(.center)
            Spacer(minLength: 0)
            WatchPill(title: "Try again", kind: .go, identifier: "watch.voice.retry") {
                Task { await model.retryAudio() }
            }
        }
        .padding(.horizontal, WatchDesignMetrics.pagePadding)
        .ignoresSafeArea(.container, edges: .bottom)
        .toolbar {
            ToolbarItem(placement: .topBarLeading) {
                Button { model.dismissAudioFailure() } label: { JarvisIcon(.xmark) }
                    .accessibilityLabel("Back to the conversation")
            }
        }
    }
}
