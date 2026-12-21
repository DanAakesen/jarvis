import Foundation
import LivePeerNativeAdapter
import LivePeerPrototype

/// The one file of the app that touches the WebRTC adapter. A Live call takes the microphone and speaker through
/// WebRTC's own audio unit, so Voice's capture engine must not run beside it: the call is refused while Voice is busy,
/// and Voice ends a running Live call before it starts (`LiveTrialModel.yieldToVoice`).
@MainActor
private final class LiveTrialAudio: LiveAudioHandoff {
    func liveWillTakeAudio() async throws {
        if VoiceScreenModel.shared.isVoiceBusy { throw LiveTrialError.voiceIsBusy }
    }

    // Voice's engine is never running while a Live call is, so there is nothing to give back.
    func liveDidReleaseAudio() {}
}

enum LiveTrialError: Error {
    case voiceIsBusy
}

@MainActor
enum LiveTrialNative {
    /// `session` is read when a native event arrives, because the media is made before the session that owns it exists.
    /// `onPeer` hears first, so a peer that fails before it ever connected is hung up on before the session treats it as a
    /// resumable loss.
    static func makeMedia(
        session: @escaping @MainActor () -> LivePeerSession?,
        onPeer: @escaping @MainActor (LiveTrialPeerSignal) -> Void
    ) -> any LiveMedia {
        LiveNativeMedia(
            configuration: LiveNativeConfiguration(dataChannelLabel: LiveHostInputs.eventChannelLabel),
            handoff: LiveTrialAudio(),
            onEvent: { event in
                if let signal = peerSignal(for: event) { onPeer(signal) }
                session()?.handleNative(event)
            }
        )
    }

    private static func peerSignal(for event: LiveNativeEvent) -> LiveTrialPeerSignal? {
        switch event {
        case .connection(.connected), .dataChannel(open: true), .dataMessage: .reachable
        case .connection(.failed), .connection(.closed): .lost
        default: nil
        }
    }
}
