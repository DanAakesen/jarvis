import Foundation

/// What the Lock Screen "Home briefing" widget keeps of the briefing in the App Group snapshot: the headline and the
/// highlights of each message, in the order the server sent them, and when each one expires. The long text stays in the
/// backend; a tap opens the full message in the Home card. Nothing here is a second store of the briefing: it is the
/// widget's glance of what `JarvisHomeBriefingStore` holds, written whenever that store changes.
public struct JarvisHomeBriefingWidgetData: Codable, Equatable, Sendable {
    public enum State: String, Codable, Sendable {
        case ready, empty, unavailable
        /// The server has no Home briefing yet.
        case olderServer
    }

    public struct Entry: Codable, Equatable, Sendable {
        public let id: String
        public let revision: String
        public let headline: String
        public let highlights: [String]
        public let expiresAt: Date
        /// True once Dan has marked this revision seen: no surface draws it, and a page already opened on it still can.
        public let seen: Bool?

        public init(id: String, revision: String, headline: String, highlights: [String], expiresAt: Date,
                    seen: Bool? = nil) {
            self.id = id
            self.revision = revision
            self.headline = headline
            self.highlights = highlights
            self.expiresAt = expiresAt
            self.seen = seen
        }

        public var ref: JarvisHomeBriefingRef { JarvisHomeBriefingRef(id: id, revision: revision) }
    }

    /// When the app read the briefing. The widget stops drawing messages once this is two refresh intervals old: a
    /// message dismissed or replaced since is not drawn as current.
    public var generatedAt: Date
    public var state: State
    /// The server's own time for the briefing, kept so an older answer never replaces a newer one.
    public var serverGeneratedAt: Date?
    public var entries: [Entry]
    /// Names the sign-in this copy was read for; a seen receipt carries it back. Absent in older copies.
    public var account: String?

    public init(generatedAt: Date, state: State, serverGeneratedAt: Date? = nil, entries: [Entry] = [],
                account: String? = nil) {
        self.generatedAt = generatedAt
        self.state = state
        self.serverGeneratedAt = serverGeneratedAt
        self.entries = entries
        self.account = account
    }

    public var isEmpty: Bool { entries.isEmpty }

    /// The messages still true at `date` that Dan has not marked seen, in server order: what a widget or the Watch draws.
    public func live(at date: Date) -> [Entry] {
        unexpired(at: date).filter { $0.seen != true }
    }

    /// Every message still true at `date`, seen ones too.
    public func unexpired(at date: Date) -> [Entry] {
        entries.filter { $0.expiresAt > date }
    }

    /// Messages are still true and Dan has seen them all.
    public func isCaughtUp(at date: Date) -> Bool {
        !unexpired(at: date).isEmpty && live(at: date).isEmpty
    }

    /// The data as the widget draws it at `date`: expired and seen messages are gone and the next one is first.
    public func relative(to date: Date) -> JarvisHomeBriefingWidgetData {
        var copy = self
        copy.entries = live(at: date)
        return copy
    }

    public func isStale(at date: Date) -> Bool {
        date.timeIntervalSince(generatedAt) >= JarvisWidgetPolicy.staleAfter(.briefing)
    }

    /// The view state for one moment. `.empty` ("No briefing") is only a confirmed empty: the server answered empty, or
    /// Dan has seen every message, on a read that succeeded and is not overdue. A failed, unconfirmed, overdue or locally
    /// expired snapshot is stale content with nothing to draw, which the widget shows as "Open Jarvis": the briefing may
    /// have changed.
    public static func resolve(
        _ section: JarvisWidgetSnapshot.Section<JarvisHomeBriefingWidgetData>,
        now: Date
    ) -> JarvisWidgetViewState<JarvisHomeBriefingWidgetData> {
        guard let value = section.value else {
            switch section.status {
            case .error: return .error
            case .offline: return .offline
            case .loading, .ok: return .loading
            }
        }
        let current = value.relative(to: now)
        let behind = section.status == .error || section.status == .offline
        let overdue = value.isStale(at: now)
        let confirmedEmpty = section.status == .ok && (value.state == .empty || value.isCaughtUp(at: now)) && !overdue
        if current.entries.isEmpty && confirmedEmpty { return .empty }
        let unconfirmed = current.entries.isEmpty && value.state != .empty
        return .content(current, isStale: behind || overdue || unconfirmed)
    }
}

/// What the Lock Screen draws for the current message, chosen once so the rectangular and the inline widget agree and
/// the tests can hold it.
public enum JarvisHomeBriefingGlance {
    /// The inline widget shows about this many characters before the system truncates it.
    public static let inlineLimit = 30

    /// One meaningful line above the clock: the headline when it fits, else the first highlight that does, else the
    /// headline (the system truncates it).
    public static func inline(_ entry: JarvisHomeBriefingWidgetData.Entry) -> String {
        if entry.headline.count <= inlineLimit { return entry.headline }
        return entry.highlights.first { $0.count <= inlineLimit } ?? entry.headline
    }

    /// The short line under the rectangular headline: only the highlights the headline does not already contain, so
    /// nothing is said twice. Empty when the headline carries them all; the widget then draws no second line.
    public static func highlightsLine(_ entry: JarvisHomeBriefingWidgetData.Entry) -> String {
        JarvisHomeBriefingSelection.highlightsOutsideHeadline(headline: entry.headline, highlights: entry.highlights)
            .joined(separator: " \u{00b7} ")
    }

    /// What VoiceOver reads: the headline once, then only the highlights it does not contain.
    public static func accessibilityLabel(
        _ entry: JarvisHomeBriefingWidgetData.Entry, language: JarvisAppLanguage
    ) -> String {
        [JarvisWidgetCopy.displayNameHomeBriefing.text(language: language), entry.headline, highlightsLine(entry)]
            .filter { !$0.isEmpty }.joined(separator: ". ")
    }
}

public extension JarvisWidgetEntry {
    /// What the Home briefing Lock Screen widget draws at this entry's moment.
    enum BriefingGlance: Equatable, Sendable {
        /// The current message: the first live one in server order, from a read that is not overdue.
        case current(JarvisHomeBriefingWidgetData.Entry)
        /// The server confirmed, on a read that is not overdue, that it has nothing to say.
        case empty
        /// Not read yet, a failed, overdue or unconfirmed read, or messages that ran out here: no message is drawn as
        /// current and nothing is claimed about the briefing; the line points to the app.
        case notCurrent

        /// The one rule for "which message is current", shared by every surface that draws the briefing.
        public init(_ state: JarvisWidgetViewState<JarvisHomeBriefingWidgetData>) {
            switch state {
            case .content(let data, let isStale):
                if !isStale, let first = data.entries.first { self = .current(first) } else { self = .notCurrent }
            case .empty: self = .empty
            case .loading, .error, .offline: self = .notCurrent
            }
        }
    }

    var briefingGlance: BriefingGlance { BriefingGlance(briefing) }

    /// The tap target: exactly the message drawn, else the briefing as it is now.
    var briefingLink: URL {
        if case .current(let current) = briefingGlance { return JarvisWidgetLink.briefingURL(current.ref) }
        return JarvisWidgetLink.url(for: .briefing)
    }
}

public extension JarvisWidgetLink {
    /// The tap on a briefing message: the topic plus the message's id and the revision the widget drew, so the app
    /// can open exactly that message and say so honestly when it has changed since.
    static func briefingURL(_ ref: JarvisHomeBriefingRef) -> URL {
        var components = URLComponents()
        components.scheme = scheme
        components.host = JarvisWidgetTopic.briefing.rawValue
        components.queryItems = [URLQueryItem(name: "id", value: ref.id), URLQueryItem(name: "revision", value: ref.revision)]
        return components.url ?? url(for: .briefing)
    }

    /// A tap on the Home briefing widget, with or without a named message.
    static func isBriefingLink(_ url: URL) -> Bool {
        url.scheme == scheme && url.host == JarvisWidgetTopic.briefing.rawValue
    }

    /// The message a briefing link names, or nil for any other link or one that is not well formed.
    static func briefingRef(for url: URL) -> JarvisHomeBriefingRef? {
        guard url.scheme == scheme, url.host == JarvisWidgetTopic.briefing.rawValue,
              let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems,
              let id = items.first(where: { $0.name == "id" })?.value, !id.isEmpty, id.utf16.count <= 128,
              let revision = items.first(where: { $0.name == "revision" })?.value, !revision.isEmpty,
              revision.utf16.count <= 128 else { return nil }
        return JarvisHomeBriefingRef(id: id, revision: revision)
    }
}
