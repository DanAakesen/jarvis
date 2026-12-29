import Foundation

/// Navigation only. Opening a capture destination never authorizes a save.
public enum WatchAppLink: String, CaseIterable, Sendable {
    case dashboard, chat, tasks, health, agenda, notes, home, dictate, voice
    case bodyFat = "body-fat"
    case logLift = "log-lift"
    case endVoice = "end-voice"
    /// The full text of one Home briefing message; the Smart Stack card names which.
    case homeMessage = "home-message"

    public var url: URL { URL(string: "jarvis-watch://\(rawValue)")! }

    public init?(url: URL) {
        guard url.scheme?.lowercased() == "jarvis-watch", url.user == nil, url.password == nil,
              url.port == nil, url.fragment == nil,
              url.path.isEmpty || url.path == "/", let host = url.host?.lowercased() else { return nil }
        if host == "bodyfat" { self = .bodyFat }
        else {
            guard let value = Self(rawValue: host) else { return nil }
            self = value
        }
        guard url.query == nil || self == .homeMessage else { return nil }
    }

    /// The link to exactly the message drawn: its id and revision.
    public static func messageURL(_ ref: JarvisHomeBriefingRef) -> URL {
        var components = URLComponents()
        components.scheme = "jarvis-watch"
        components.host = WatchAppLink.homeMessage.rawValue
        components.queryItems = [URLQueryItem(name: "id", value: ref.id), URLQueryItem(name: "revision", value: ref.revision)]
        return components.url ?? WatchAppLink.homeMessage.url
    }

    /// The message a link names, nil for any other link or one that is not well formed.
    public static func messageRef(_ url: URL) -> JarvisHomeBriefingRef? {
        guard WatchAppLink(url: url) == .homeMessage,
              let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems,
              let id = items.first(where: { $0.name == "id" })?.value, !id.isEmpty, id.utf16.count <= 128,
              let revision = items.first(where: { $0.name == "revision" })?.value, !revision.isEmpty,
              revision.utf16.count <= 128 else { return nil }
        return JarvisHomeBriefingRef(id: id, revision: revision)
    }
}
