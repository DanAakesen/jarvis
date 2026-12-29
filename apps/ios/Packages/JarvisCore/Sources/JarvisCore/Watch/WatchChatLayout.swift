import Foundation

/// Scroll arithmetic for the Watch session's composer, kept portable so it can be tested without a Watch.
public enum WatchChatLayout {
    /// Gap between the newest message and the top of the composer.
    public static let endGap = 8.0

    /// Height of real scrolling content after the newest message. The scroll view runs under the composer and the
    /// bottom safe area, so this must cover both or the last lines stay hidden when scrolled to the end.
    public static func endClearance(composerHeight: Double, safeAreaBottom: Double) -> Double {
        guard composerHeight.isFinite, safeAreaBottom.isFinite else { return endGap }
        return max(0, composerHeight) + max(0, safeAreaBottom) + endGap
    }
}
