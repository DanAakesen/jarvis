/// Where the minimised call, or the notice left when it stopped, sits on pages without a composer, and the room those
/// pages leave for it so their bottom bars and last rows stay above it. Distances are from the bottom of the shell,
/// which ends at the screen edge at rest and at the keyboard while one is up.
public struct JarvisCallDockLayout: Equatable, Sendable {
    /// Below the call bar.
    public let bottomPadding: Double
    /// Added to the pages' bottom clearance; zero while nothing is shown.
    public let pageClearance: Double

    public init(height: Double, safeAreaBottom: Double, navigationHeight: Double, isKeyboardVisible: Bool,
                restingGap: Double, keyboardGap: Double) {
        // The home indicator and the navigation are behind a keyboard, so the bar sits directly on it.
        bottomPadding = isKeyboardVisible ? keyboardGap : safeAreaBottom + navigationHeight + restingGap
        pageClearance = height > 0 ? height + (isKeyboardVisible ? keyboardGap : restingGap) : 0
    }
}
