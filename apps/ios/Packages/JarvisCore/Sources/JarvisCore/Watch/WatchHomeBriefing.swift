import Foundation

/// The iPhone's Home briefing as the Watch reads it: the copy `JarvisHomeBriefingStore` keeps for the Lock Screen
/// widget (`widgetSection()`), plus the full text of each message in it, handed over whenever that store changes
/// (`watchBriefing(sentAt:)`). The Watch's Home, Smart Stack briefing card and message page draw it; a tap opens the
/// full text of the same message. It is the briefing behind `/home/briefing`, not the Daily brief
/// (`WatchDashboardSnapshot.brief`, `/home/brief`), which the Watch's Home brief page keeps using. Nothing here is read
/// again or written by the Watch except #2690's seen receipt, and no model runs for it.
public struct WatchHomeBriefing: Codable, Equatable, Sendable {
    /// The full text of one message. It belongs to exactly that revision: text is never paired with another one.
    public struct Body: Codable, Equatable, Sendable {
        public let id: String
        public let revision: String
        public let text: String
        /// The server's seen flag for this revision; nil from a copy that does not carry it.
        public var seen: Bool?

        public init(id: String, revision: String, text: String, seen: Bool? = nil) {
            self.id = id
            self.revision = revision
            self.text = text
            self.seen = seen
        }
    }

    public var section: JarvisWidgetSnapshot.Section<JarvisHomeBriefingWidgetData>
    /// Full texts for the messages in `section`. Empty in a copy that carries none, which the page says.
    public var bodies: [Body]
    /// When the iPhone handed this copy over. A dismissal changes the store but not its read time, so this, and not
    /// the section, orders two copies that reach the Watch out of order (reply and application context).
    public var sentAt: Date

    public init(section: JarvisWidgetSnapshot.Section<JarvisHomeBriefingWidgetData>, bodies: [Body] = [], sentAt: Date) {
        self.section = section
        self.bodies = bodies
        self.sentAt = sentAt
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        section = try container.decode(JarvisWidgetSnapshot.Section<JarvisHomeBriefingWidgetData>.self, forKey: .section)
        bodies = try container.decodeIfPresent([Body].self, forKey: .bodies) ?? []
        sentAt = try container.decode(Date.self, forKey: .sentAt)
    }

    /// The message to show at `now`, by the same rule as the Lock Screen widget: the first live message, in the order
    /// the server sent them, from a read that did not fail and is not overdue. A dismissed or replaced message is no
    /// longer in the copy; one that has expired, a failed or overdue read, a signed-out store and an unread store
    /// all give `.notCurrent`, and nothing is claimed about the briefing.
    public func message(at now: Date) -> JarvisWidgetEntry.BriefingGlance {
        .init(JarvisHomeBriefingWidgetData.resolve(section, now: now))
    }

    /// What the page behind a tap on the glance shows at `now`. `opened` is the message the glance showed when it was
    /// tapped; nil follows the first unread message. The same trust rule as `message(at:)` applies, so the page never
    /// shows text the glance would not, and it is worked out again from this copy each time the copy or the clock
    /// changes: a message that was replaced, dismissed or expired while the page is open is never shown as current.
    /// One Dan has seen is still there, so a page opened on it shows it as seen, never as gone.
    public func page(opened: JarvisHomeBriefingRef?, now: Date) -> WatchHomeMessagePage {
        let state = JarvisHomeBriefingWidgetData.resolve(section, now: now)
        switch state {
        case .empty, .content(_, isStale: false):
            let live = messages(at: now)
            let seen = section.value?.unexpired(at: now).filter { $0.seen == true }.map(message) ?? []
            if let opened, let match = (live + seen).first(where: { $0.ref.id == opened.id }) {
                return match.ref.revision == opened.revision ? .current(match) : .revised(match)
            }
            if let first = live.first { return opened == nil ? .current(first) : .gone(current: first) }
            if case .content = state, section.value?.isCaughtUp(at: now) != true { return .notCurrent }
            if opened != nil { return .gone(current: nil) }
            return section.value?.isCaughtUp(at: now) == true ? .allSeen : .empty
        case .content, .loading, .error, .offline:
            return .notCurrent
        }
    }

    /// Every unread message still live, in the server's order, for the session's swipeable card. None from a read that
    /// failed or is overdue. An entry with no visible headline is not a message, as on the glance.
    public func messages(at now: Date) -> [WatchHomeMessage] {
        guard case .content(let data, let isStale) = JarvisHomeBriefingWidgetData.resolve(section, now: now),
              !isStale else { return [] }
        return data.entries.map(message).filter { !$0.headline.isEmpty }
    }

    private func message(_ entry: JarvisHomeBriefingWidgetData.Entry) -> WatchHomeMessage {
        let body = bodies.first { $0.id == entry.id && $0.revision == entry.revision }
        let text = body?.text.trimmingCharacters(in: .whitespacesAndNewlines)
        return WatchHomeMessage(
            ref: entry.ref, headline: entry.headline.trimmingCharacters(in: .whitespacesAndNewlines),
            highlights: entry.highlights, body: text?.isEmpty == false ? text : nil, expiresAt: entry.expiresAt,
            isSeen: entry.seen == true || body?.seen == true)
    }

    /// What to queue to the iPhone when Dan marks this message as seen; nil from a copy that names no sign-in.
    public func receipt(for ref: JarvisHomeBriefingRef) -> JarvisHomeSeenReceipt? {
        section.value?.account.map { JarvisHomeSeenReceipt(account: $0, ref: ref) }
    }

    /// The copy to keep when two meet: the one the iPhone handed over last.
    public static func newer(_ first: Self?, _ second: Self?) -> Self? {
        guard let first else { return second }
        guard let second else { return first }
        return second.sentAt > first.sentAt ? second : first
    }

    /// Wire-size reduction: later messages go first, with their text; the current one stays.
    mutating func dropLastMessage() -> Bool {
        guard var data = section.value, data.entries.count > 1, let last = data.entries.last else { return false }
        data.entries.removeLast()
        section.value = data
        bodies.removeAll { $0.id == last.id && $0.revision == last.revision }
        return true
    }
}

/// One message of the Home briefing, as the Watch page draws it.
public struct WatchHomeMessage: Equatable, Sendable {
    public let ref: JarvisHomeBriefingRef
    public let headline: String
    public let highlights: [String]
    /// The full text, or nil when this copy of the briefing does not carry it.
    public let body: String?
    public let expiresAt: Date
    public let isSeen: Bool

    public var runs: (headline: [JarvisHomeBriefingSelection.Run], body: [JarvisHomeBriefingSelection.Run]) {
        JarvisHomeBriefingSelection.accents(headline: headline, body: body ?? "", highlights: highlights)
    }
}

/// What the eye on one exact message says. Reading, swiping or opening a message never changes it (#2690).
public enum WatchSeenState: Equatable, Sendable {
    case unmarked
    /// Dan pressed the eye and the receipt is on its way; the briefing does not say seen yet.
    case waiting
    /// The receipt will not be recorded; the eye is offered again.
    case failed
    /// The briefing says this revision is seen.
    case seen
}

/// The eyes Dan pressed on this Watch, by sign-in and exact revision, and which of them were not recorded.
public struct WatchSeenMarks: Equatable, Sendable {
    private var waiting: Set<JarvisHomeSeenReceipt> = []
    private var failed: Set<JarvisHomeSeenReceipt> = []

    public init() {}

    public mutating func press(_ receipt: JarvisHomeSeenReceipt) {
        failed.remove(receipt)
        waiting.insert(receipt)
    }

    /// Also kept for a press the Watch no longer remembers, after it was closed.
    public mutating func notRecorded(_ receipt: JarvisHomeSeenReceipt) {
        waiting.remove(receipt)
        failed.insert(receipt)
    }

    /// `receipt` is the one this copy of the briefing gives for the message, so another sign-in or revision never
    /// inherits a press.
    public func state(of message: WatchHomeMessage, receipt: JarvisHomeSeenReceipt) -> WatchSeenState {
        if message.isSeen { return .seen }
        if waiting.contains(receipt) { return .waiting }
        return failed.contains(receipt) ? .failed : .unmarked
    }
}

/// What the page behind the glance's briefing shows. A message is never invented and never shown as current when the
/// briefing no longer says so; this follows `JarvisHomeBriefingOpening`, the iPhone's rule for a tapped Lock Screen
/// message.
public enum WatchHomeMessagePage: Equatable, Sendable {
    /// The message the glance showed, unchanged.
    case current(WatchHomeMessage)
    /// The same message with a newer revision: shown, and said to be the latest version. The server changes the
    /// revision for a vote as well as for new text, so this never claims the content changed.
    case revised(WatchHomeMessage)
    /// The message has expired, been dismissed or replaced. `current` is the message that is live now, if any.
    case gone(current: WatchHomeMessage?)
    /// The server confirmed that the briefing has nothing live.
    case empty
    /// Messages are still live and Dan has seen them all.
    case allSeen
    /// Not read yet, or a failed or overdue read: nothing is claimed about the briefing.
    case notCurrent
}
