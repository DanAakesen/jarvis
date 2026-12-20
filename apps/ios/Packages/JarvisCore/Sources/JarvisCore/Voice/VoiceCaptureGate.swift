import Foundation

/// Decides whether a captured microphone frame may leave the phone.
///
/// Capture can be held for three separate reasons that must never be mistaken for one another: Dan's own mute, a
/// system audio interruption, and Apple Maps speaking. The relay treats a muted microphone as a hard state, so a
/// frame sent while muted ends the call; a suspension is local and says nothing to the relay. Each reason is a
/// separate input here, so ending a suspension never changes the mute and mute never changes a suspension.
public enum VoiceCaptureGate {
    /// Whether the call itself can take audio: live, and not paused by a system interruption.
    public static func callAcceptsAudio(_ state: VoiceSessionState, isInterrupted: Bool) -> Bool {
        guard !isInterrupted else { return false }
        switch state {
        case .thinking, .listening, .speaking:
            return true
        case .idle, .connecting, .reconnecting, .ended, .failed:
            return false
        }
    }

    /// A frame goes to the relay only when nothing holds it. Dropping a held frame never restarts or stops the
    /// microphone; capture keeps running and the frames simply are not sent.
    public static func allowsRelayFrame(
        _ state: VoiceSessionState,
        isMuted: Bool,
        isInterrupted: Bool,
        appleMapsIsSpeaking: Bool
    ) -> Bool {
        !isMuted && !appleMapsIsSpeaking && callAcceptsAudio(state, isInterrupted: isInterrupted)
    }
}
