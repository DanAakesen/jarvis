import Foundation

/// The iPhone's Home briefing as the Watch glance reads it: the copy `JarvisHomeBriefingStore` keeps for the Lock
/// Screen widget (`widgetSection()`), handed over unchanged whenever that store changes. It is the briefing
/// behind `/home/briefing`, not the Daily brief (`WatchDashboardSnapshot.brief`, `/home/brief`), which the Watch's
/// Home brief page and Home complication keep using. Nothing here is read again or written by the Watch, and no
/// model runs for it.
public struct WatchHomeBriefing: Codable, Equatable, Sendable {
    public var section: JarvisWidgetSnapshot.Section<JarvisHomeBriefingWidgetData>
    /// When the iPhone handed this copy over. A dismissal changes the store but not its read time, so this, and not
    /// the section, orders two copies that reach the Watch out of order (reply and application context).
    public var sentAt: Date

    public init(section: JarvisWidgetSnapshot.Section<JarvisHomeBriefingWidgetData>, sentAt: Date) {
        self.section = section
        self.sentAt = sentAt
    }

    /// The message to show at `now`, by the same rule as the Lock Screen widget: the first live message, in the order
    /// the server sent them, from a read that did not fail and is not overdue. A dismissed or replaced message is no
    /// longer in the copy; one that has expired, a failed or overdue read, a signed-out store and an unread store
    /// all give `.notCurrent`, and nothing is claimed about the briefing.
    public func message(at now: Date) -> JarvisWidgetEntry.BriefingGlance {
        .init(JarvisHomeBriefingWidgetData.resolve(section, now: now))
    }

    /// The copy to keep when two meet: the one the iPhone handed over last.
    public static func newer(_ first: Self?, _ second: Self?) -> Self? {
        guard let first else { return second }
        guard let second else { return first }
        return second.sentAt > first.sentAt ? second : first
    }

    /// Wire-size reduction: later messages go first, the current one stays.
    mutating func dropLastMessage() -> Bool {
        guard var data = section.value, data.entries.count > 1 else { return false }
        data.entries.removeLast()
        section.value = data
        return true
    }
}
