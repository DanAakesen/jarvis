import Foundation

/// What the Lock Screen "Home briefing" widget keeps of the briefing in the App Group snapshot: the headline and the
/// highlights of each message, in the order the server sent them, and when each one expires. The long text stays in the
/// backend; a tap re-reads the full message. Nothing here is a second store of the briefing: it is the widget's
/// glance of the one `GET /home/briefing` read the app made.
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

        public init(id: String, revision: String, headline: String, highlights: [String], expiresAt: Date) {
            self.id = id
            self.revision = revision
            self.headline = headline
            self.highlights = highlights
            self.expiresAt = expiresAt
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

    public init(generatedAt: Date, state: State, serverGeneratedAt: Date? = nil, entries: [Entry] = []) {
        self.generatedAt = generatedAt
        self.state = state
        self.serverGeneratedAt = serverGeneratedAt
        self.entries = entries
    }

    public var isEmpty: Bool { entries.isEmpty }

    /// The messages still true at `date`, in server order.
    public func live(at date: Date) -> [Entry] {
        entries.filter { $0.expiresAt > date }
    }

    /// The data as the widget draws it at `date`: expired messages are gone and the next one is first.
    public func relative(to date: Date) -> JarvisHomeBriefingWidgetData {
        var copy = self
        copy.entries = live(at: date)
        return copy
    }

    public func isStale(at date: Date) -> Bool {
        date.timeIntervalSince(generatedAt) >= JarvisWidgetPolicy.staleAfter(.briefing)
    }

    /// The widget's data after one read. Mirrors the Windows rules: server order is kept; messages that have already
    /// expired are never revived; an older server answer is not adopted; and `unavailable` keeps only what is still
    /// live from the last good read, never an empty list that would hide a message that is still true.
    public static func adopting(
        _ reading: JarvisHomeBriefingClient.Reading,
        previous: JarvisHomeBriefingWidgetData?,
        now: Date
    ) -> JarvisHomeBriefingWidgetData {
        guard case .briefing(let briefing) = reading else {
            return JarvisHomeBriefingWidgetData(generatedAt: now, state: .olderServer)
        }
        if let current = briefing.generatedAt, let held = previous?.serverGeneratedAt, current < held, let previous {
            return previous
        }
        if briefing.state == .unavailable {
            if let previous, !previous.live(at: now).isEmpty { return previous }
            return JarvisHomeBriefingWidgetData(generatedAt: now, state: .unavailable)
        }
        let entries = briefing.live(at: now).map {
            Entry(id: $0.id, revision: $0.revision, headline: $0.headline, highlights: $0.highlights, expiresAt: $0.expiresAt)
        }
        return JarvisHomeBriefingWidgetData(
            generatedAt: now, state: entries.isEmpty ? .empty : .ready,
            serverGeneratedAt: briefing.generatedAt, entries: entries
        )
    }

    /// The view state for one moment: nothing to say is `.empty`, an overdue read is stale and is not drawn as current.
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
        if current.entries.isEmpty { return .empty }
        let behind = section.status == .error || section.status == .offline
        return .content(current, isStale: behind || value.isStale(at: now))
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

    /// The short highlights line under the rectangular headline.
    public static func highlightsLine(_ entry: JarvisHomeBriefingWidgetData.Entry) -> String {
        entry.highlights.joined(separator: " \u{00b7} ")
    }

    /// What VoiceOver reads: the same current message, in full.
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
        /// Nothing to say right now (nothing live, or the server has nothing).
        case empty
        /// Not read yet, a failed or overdue read: no message is drawn as current; the line points to the app.
        case notCurrent
    }

    var briefingGlance: BriefingGlance {
        switch briefing {
        case .content(let data, let isStale):
            if !isStale, let first = data.entries.first { return .current(first) }
            return .notCurrent
        case .empty: return .empty
        case .loading, .error, .offline: return .notCurrent
        }
    }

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
