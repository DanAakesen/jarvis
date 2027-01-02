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
    static let editLabelWidth: CGFloat = 48
    /// Rows of an open task: label gap 5, inset 10, chips 28 high with 7 of padding (`.jv-pedit__row`).
    static let editRowGap: CGFloat = 5
    static let editRowInset: CGFloat = 10
    static let editRowPadding = CGFloat(JarvisDesignTokens.Space.s1)
    static let editChipHeight: CGFloat = 28
    static let editChipPadding: CGFloat = 7
    static let titleLimit = 400
    /// Swipe trays (`.jv-pswipe__acts`): 56 wide buttons with a 34 by 20 pill, 8 of padding at the ends, and a swipe
    /// past this share of the row does the action nearest the edge.
    static let swipeButtonWidth: CGFloat = 56
    static let swipeTrayPadding: CGFloat = 8
    static let swipePillWidth: CGFloat = 34
    static let swipePillHeight: CGFloat = 20
    static let swipeCaptionGap: CGFloat = 3
    static let swipeIcon: CGFloat = 13
    static let swipeCaption: CGFloat = 10.5
    static let fullSwipeShare: CGFloat = 0.6
    /// A commit swipe (ScreenPhoneFactory `.sw`): the pill, its armed width, how far a row follows and a fling's speed.
    static let commitPillWidth: CGFloat = 44
    static let commitArmedWidth: CGFloat = 54
    static let commitPillHeight: CGFloat = 32
    static let commitIcon: CGFloat = 16
    static let commitReach: CGFloat = 0.6
    static let flingSpeed: CGFloat = 600
    static let sourceChipWidth: CGFloat = 170
    /// The new-task chips start under the title: checkbox slot plus the gap.
    static let newChipsIndent = CGFloat(JarvisDesignTokens.Size.control + JarvisDesignTokens.Space.s2)
    static let closeIcon: CGFloat = 12
    static let skeletonShort: CGFloat = 120
    static let skeletonLong: CGFloat = 200
    static let skeletonRows = 4

    static let bell = "bell"
    static let close = "xmark"
    static let plus = "plus"
    static let trash = "trash"
    static let calendar = "calendar"
    static let clock = "clock"
    static let sourceIcon = "book.closed"
    static let repeatIcon = "arrow.2.squarepath"
    static let priorityIcon = "flag"
    static let noteIcon = "note.text"
    static let offline = "wifi.slash"
    static let problem = "exclamationmark.circle"
    static let check = "checkmark"
    static let tomorrowIcon = "sunrise"
    static let pin = "pin"
    static let unpin = "pin.slash"
}

extension JarvisNotesCopy {
    func taskDeleted(named title: String) -> String { String(format: text(.taskDeletedNamed), title) }
    func taskCompleted(named title: String) -> String { String(format: text(.taskCompletedNamed), title) }
    func asOf(_ time: String) -> String { String(format: text(.asOf), time) }
    func titleTooLong() -> String { String(format: text(.titleTooLong), JarvisTaskMetrics.titleLimit) }
}
