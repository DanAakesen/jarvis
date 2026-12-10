import Foundation

/// When a complication or widget link may open on the Watch. A tap lands before the Watch knows whether the iPhone is
/// signed in, so a link is held until that is known (`JarvisHeldLink` keeps it for one minute at most), opens when
/// the Watch is signed in, and is dropped when it is signed out: no personal page opens and nothing starts.
public enum WatchLinkGate {
    /// - Parameters:
    ///   - isSignedOut: The Watch shows its signed-out state.
    ///   - isResolving: The Watch has not yet read from the iPhone whether it is signed in, and still can.
    public static func access(isSignedOut: Bool, isResolving: Bool) -> JarvisLinkAccess {
        if isSignedOut { return .signedOut }
        return isResolving ? .authenticating : .open
    }

    /// Ending a voice session only stops something, so it never waits for the gate.
    public static func needsGate(_ link: WatchAppLink) -> Bool {
        link != .endVoice
    }
}
