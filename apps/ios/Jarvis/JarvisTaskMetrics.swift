import JarvisCore
import SwiftUI

/// The sizes the Tasks screen draws that no shared token names, and the shared tokens it uses, as CGFloat. A size
/// that has a token comes from the token; the rest are measured from `ScreenPhoneTasks` and `TaskRow`.
enum JarvisTaskMetrics {
    static let gap = CGFloat(JarvisDesignTokens.Space.s2)
    static let gapSmall = CGFloat(JarvisDesignTokens.Space.s1)
    static let inset = CGFloat(JarvisDesignTokens.Space.s3)
    static let cardGutter = CGFloat(JarvisDesignTokens.Space.s4)
    static let pageGutter = CGFloat(JarvisDesignTokens.Space.s5)
    static let outerInset: CGFloat = 6
    static let control = CGFloat(JarvisDesignTokens.Size.control)
    static let touch = CGFloat(JarvisDesignTokens.Size.touch)
    static let cardRadius = CGFloat(JarvisDesignTokens.Radius.surface)
    /// The priority mark at the start of a row: 3 wide, 14 high.
    static let markWidth: CGFloat = 3
    static let markHeight: CGFloat = 14
    static let markRadius = CGFloat(JarvisDesignTokens.Radius.tiny) / 2
    static let rowHeight: CGFloat = 46
    static let checkboxEdit: CGFloat = 18
    static let editLabelWidth: CGFloat = 52
    static let sourceChipWidth: CGFloat = 170
    static let datePopoverWidth: CGFloat = 320
    static let timePopoverWidth: CGFloat = 280
    /// The new-task chips start under the title: checkbox slot plus the gap.
    static let newChipsIndent = CGFloat(JarvisDesignTokens.Size.control + JarvisDesignTokens.Space.s2)
    static let fabSize: CGFloat = 48
    static let fabIcon: CGFloat = 18
    static let closeIcon: CGFloat = 12
    static let skeletonShort: CGFloat = 120
    static let skeletonLong: CGFloat = 200
    static let skeletonRows = 4

    static let bell = "bell"
    static let close = "xmark"
    static let plus = "plus"
    static let trash = "trash"
    static let offline = "wifi.slash"
    static let problem = "exclamationmark.circle"
    static let sort = "arrow.up.arrow.down"
}
