import Foundation

/// Scroll arithmetic for the Watch session's composer, kept portable so it can be tested without a Watch.
public enum WatchChatLayout {
    /// Gap between the newest message and the top of the composer.
    public static let endGap = 8.0

    /// Height of real scrolling content after the newest message. The composer is anchored to the screen's bottom
    /// edge, so its measured height already reaches it; the stack's own spacing above this counts toward the gap.
    public static func endClearance(composerHeight: Double, stackSpacing: Double) -> Double {
        guard composerHeight.isFinite, stackSpacing.isFinite else { return endGap }
        return max(0, composerHeight) + max(0, endGap - max(0, stackSpacing))
    }
}
