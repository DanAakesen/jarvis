/// What leaving Jarvis (another app, the Home Screen or the lock screen) does to a Live call Dan started.
public enum VoiceLiveLeaveAction: Equatable, Sendable {
    /// No Live call of Dan's is starting or running.
    case nothing
    /// The call is live, so it goes on with its audio under the app's audio background mode.
    case keepAudio
    /// The call has no audio yet. iOS does not start a microphone from the background, so it ends.
    case end

    /// - Parameters:
    ///   - followsCall: a Live call of Dan's is being shown (not after End, a failure or sign-out).
    ///   - isLive: the call is connected and holds the audio, muted or not.
    ///   - isStarting: the call is still preparing or connecting.
    public static func decide(followsCall: Bool, isLive: Bool, isStarting: Bool) -> Self {
        guard followsCall else { return .nothing }
        if isLive { return .keepAudio }
        return isStarting ? .end : .nothing
    }
}
