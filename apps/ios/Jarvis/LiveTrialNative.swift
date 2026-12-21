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
    /// `captureFailed` hears of a camera that could not start before the session stops that share, so Dan is told why it
    /// ended.
    static func makeMedia(
        session: @escaping @MainActor () -> LivePeerSession?,
        captureFailed: @escaping @MainActor (LiveShareSource) -> Void
    ) -> any LiveMedia {
        LiveNativeMedia(
            configuration: LiveNativeConfiguration(dataChannelLabel: LiveHostInputs.eventChannelLabel),
            handoff: LiveTrialAudio(),
            onEvent: { event in
                if case let .captureFailed(source) = event { captureFailed(source) }
                session()?.handleNative(event)
            }
        )
    }
}
