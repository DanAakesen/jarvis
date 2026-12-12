import Foundation

/// When a complication or widget link may open on the Watch. A tap lands before the Watch knows whether the iPhone is
/// signed in, so a link is held (`JarvisHeldLink` keeps it for one minute at most) until the iPhone has confirmed the
/// sign-in in this session. It opens only then, and is dropped when the Watch shows its signed-out state or when the
/// minute is up. "Not yet checked" and "the check failed" are both unknown, never open: a tap never shows more than
/// the Watch app itself would show after the same check.
public enum WatchLinkGate {
    /// - Parameters:
    ///   - isSignedOut: The Watch shows its signed-out state.
    ///   - isSessionConfirmed: The iPhone answered a read since the Watch came to the front, so it is signed in.
    public static func access(isSignedOut: Bool, isSessionConfirmed: Bool) -> JarvisLinkAccess {
        if isSignedOut { return .signedOut }
        return isSessionConfirmed ? .open : .authenticating
    }

    /// Ending a voice session only stops something and shows nothing, so it never waits for the gate.
    public static func needsGate(_ link: WatchAppLink) -> Bool {
        link != .endVoice
    }
}
