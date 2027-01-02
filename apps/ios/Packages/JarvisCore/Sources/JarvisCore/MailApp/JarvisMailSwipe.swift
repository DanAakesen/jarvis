import Foundation

/// The row swipe of the approved design: right toggles read; left short archives (or brings mail back to the
/// Inbox from Archive, Spam and Trash) and left long moves to Trash. Nothing here deletes for good.
public enum JarvisMailSwipe {
    public static let shortDistance: Double = 72
    public static let longDistance: Double = 208
    /// A quick flick this fast (points per second) after `flickDistance` does the short move only.
    public static let flickSpeed: Double = 600
    public static let flickDistance: Double = 32
    static let resistanceFrom: Double = 120
    static let resistance: Double = 0.3
    static let offlineResistance: Double = 0.18

    public enum Move: Equatable, Sendable {
        case read, unread, archive, inbox, unspam, restore, trash

        public var action: JarvisMailAction {
            switch self {
            case .read: .read
            case .unread: .unread
            case .archive: .archive
            case .inbox: .inbox
            case .unspam: .unspam
            case .restore: .restore
            case .trash: .trash
            }
        }

        public var title: String {
            switch self {
            case .read: "Read"
            case .unread: "Unread"
            case .archive: "Archive"
            case .inbox, .unspam, .restore: "Inbox"
            case .trash: "Delete"
            }
        }

        public var symbolName: String {
            switch self {
            case .read: "envelope.open"
            case .unread: "envelope"
            case .archive: "archivebox"
            case .inbox, .unspam, .restore: "tray"
            case .trash: "trash"
            }
        }

        /// The full phrase for VoiceOver.
        public var spokenTitle: String {
            switch self {
            case .read: "Mark as read"
            case .unread: "Mark as unread"
            case .archive: "Archive"
            case .inbox, .unspam, .restore: "Move to Inbox"
            case .trash: "Move to Trash"
            }
        }
    }

    public enum Armed: Equatable, Sendable { case leading, short, long }

    public static func leading(_ row: JarvisMailRow) -> Move { row.isUnread ? .read : .unread }

    public static func short(_ row: JarvisMailRow) -> Move {
        if row.labelIds.contains("TRASH") { return .restore }
        if row.labelIds.contains("SPAM") { return .unspam }
        if row.labelIds.contains("INBOX") || row.labelIds.contains("SENT") { return .archive }
        return .inbox
    }

    /// In Trash the only left move is back to the Inbox.
    public static func long(_ row: JarvisMailRow) -> Move {
        row.labelIds.contains("TRASH") ? .restore : .trash
    }

    /// The row's offset for the finger's travel. Offline it barely moves; a long right swipe resists.
    public static func offset(translation: Double, isOffline: Bool) -> Double {
        if isOffline { return translation * offlineResistance }
        if translation > resistanceFrom { return resistanceFrom + (translation - resistanceFrom) * resistance }
        return translation
    }

    public static func armed(offset: Double, row: JarvisMailRow, isOffline: Bool = false) -> Armed? {
        guard !isOffline else { return nil }
        if offset >= shortDistance { return .leading }
        if -offset >= longDistance && long(row) != short(row) { return .long }
        if -offset >= shortDistance { return .short }
        return nil
    }

    /// What lifting the finger does. A flick counts as the short swipe and can never delete.
    public static func released(offset: Double, velocity: Double, row: JarvisMailRow,
                                isOffline: Bool = false) -> Move? {
        guard !isOffline else { return nil }
        switch armed(offset: offset, row: row) {
        case .leading: return leading(row)
        case .short: return short(row)
        case .long: return long(row)
        case nil:
            guard abs(velocity) > flickSpeed, abs(offset) > flickDistance, (velocity > 0) == (offset > 0) else {
                return nil
            }
            return offset > 0 ? leading(row) : short(row)
        }
    }
}
