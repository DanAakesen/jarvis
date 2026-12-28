#if os(iOS)
import AVFoundation
#endif

/// The one rule for moving a call to the loudspeaker without being asked, for Realtime and Live: only a bare iPhone's
/// earpiece. The speaker override beats a headset and lasts until the next route change, so nothing is forced while the
/// inputs cannot be read or another audio device is connected, even while it passes through the earpiece on its way
/// into the call. Nor is an earpiece Dan chose taken from him.
public struct VoiceLoudspeakerRule: Equatable, Sendable {
    public private(set) var earpieceChosen = false
    // A route that moves while the call's audio starts or restarts is the system's doing, not a choice.
    private var audioSettled = false

    public init() {}

    public mutating func audioStarted() { audioSettled = true }

    /// A choice already made is kept for when the audio is back.
    public mutating func audioInterrupted() { audioSettled = false }

    /// `overridden` is the system's route change reason `override`. Jarvis only overrides to the loudspeaker on its own,
    /// so an override that lands on the earpiece was chosen. A device arriving or leaving starts over.
    public mutating func routeChanged(overridden: Bool, deviceChanged: Bool, onEarpiece: Bool) {
        if deviceChanged {
            earpieceChosen = false
        } else if overridden && audioSettled {
            earpieceChosen = onEarpiece
        }
    }

    /// With a call's category, `inputs` lists the built-in microphone and one entry for every connected device that has
    /// a microphone, so only the built-in one alone shows a bare iPhone. Nil or empty says nothing.
    public func movesToLoudspeaker<Input: Equatable>(onEarpiece: Bool, inputs: [Input]?, builtInMicrophone: Input) -> Bool {
        guard onEarpiece, !earpieceChosen, let inputs, !inputs.isEmpty else { return false }
        return inputs.allSatisfy { $0 == builtInMicrophone }
    }
}

#if os(iOS)
extension VoiceLoudspeakerRule {
    public mutating func routeChanged(_ reason: AVAudioSession.RouteChangeReason, on session: AVAudioSession) {
        routeChanged(
            overridden: reason == .override,
            deviceChanged: reason == .newDeviceAvailable || reason == .oldDeviceUnavailable,
            onEarpiece: Self.isOnEarpiece(session))
    }

    /// Moves a bare iPhone from the earpiece to the loudspeaker, and does nothing otherwise.
    public func apply(to session: AVAudioSession) throws {
        guard movesToLoudspeaker(
            onEarpiece: Self.isOnEarpiece(session), inputs: session.availableInputs?.map(\.portType),
            builtInMicrophone: .builtInMic)
        else { return }
        try session.overrideOutputAudioPort(.speaker)
    }

    private static func isOnEarpiece(_ session: AVAudioSession) -> Bool {
        session.currentRoute.outputs.contains(where: { $0.portType == .builtInReceiver })
    }
}
#endif
