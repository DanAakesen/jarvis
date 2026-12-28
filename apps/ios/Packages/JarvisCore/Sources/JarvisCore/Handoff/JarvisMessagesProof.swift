import Foundation

/// The no-send Messages proof (#2910), a link-only test harness. Dan leaves Jarvis for an empty Messages, or for one
/// named Apple Shortcut, and the outcome is reported once, only to where he started. It reads no messages or contacts,
/// sends nothing and can build no other URL. A link never starts a hand-off; only Dan's tap does.
public struct JarvisMessagesProof: Equatable, Sendable {
    public static let shortcutName = "Jarvis Messages Proof"
    /// Two fictional matches for one name, so Jarvis must not pick for Dan.
    public static let candidates = ["Proof Kim home", "Proof Kim work"]
    /// Apple documents `sms:` as opening Messages. It carries no recipient and no text, and Messages never answers.
    public static let messagesURL = URL(string: "sms:")!
    public static let answerWindow: TimeInterval = 600
    static let host = "messages-proof"
    static let chooserPath = "chooser"
    static let maximumErrorLength = 80

    public enum Target: Equatable, Sendable {
        case messages
        case shortcut
    }

    /// Where a hand-off began: the signed-in session and, during a Live call, Dan's Start behind that call. A later
    /// call is another origin even when it continues the same conversation.
    public struct Origin: Equatable, Sendable {
        public let session: Int
        public let call: Int?

        public init(session: Int, call: Int?) {
            self.session = session
            self.call = call
        }
    }

    public enum Outcome: Equatable, Sendable {
        /// Dan left for Messages and came back. Nothing about Messages itself is known.
        case returned
        case notOpened
        case chosen(String)
        case severalChosen
        case nothingChosen
        /// The answer was not one of the two names, or carried more than one result. Its text is not kept.
        case unsupportedAnswer
        case cancelled
        case failed(String)
        /// The call changed while Dan was away, or the answer came too late.
        case unconfirmed
    }

    public struct Report: Equatable, Sendable {
        public let target: Target
        public let outcome: Outcome
        public let startedInCall: Bool
    }

    public enum LinkEffect: Equatable, Sendable {
        case ignore
        /// Show the harness. The synthetic chooser is offered only by its own link.
        case show(chooser: Bool)
        case report(Report)
    }

    private struct Pending: Equatable, Sendable {
        let id: UUID
        let target: Target
        let origin: Origin
        let startedAt: Date
        var leftApp = false
    }

    private enum Answer: String {
        case success, cancel, error
    }

    private var pending: Pending?
    private var handledLinkID: UUID?

    public init() {}

    public var isAwaitingShortcut: Bool { pending?.target == .shortcut }

    /// Starts the hand-off Dan tapped and returns the one URL to open for it. Only the newest one can still report.
    public mutating func start(_ target: Target, from origin: Origin, now: Date, id: UUID = UUID()) -> URL {
        pending = Pending(id: id, target: target, origin: origin, startedAt: now)
        return target == .messages ? Self.messagesURL : Self.shortcutURL(id: id)
    }

    /// `openURL`'s completion. A late one from an earlier hand-off changes nothing.
    public mutating func didOpen(_ id: UUID, accepted: Bool, current: Origin) -> Report? {
        guard !accepted, pending?.id == id else { return nil }
        return finish(.notOpened, current: current)
    }

    public mutating func leftApp() {
        pending?.leftApp = true
    }

    /// Jarvis is on screen and uncovered again. Only a Messages hand-off that really left the app ends here;
    /// Shortcuts answers by link.
    public mutating func returned(current: Origin) -> Report? {
        guard pending?.target == .messages, pending?.leftApp == true else { return nil }
        return finish(.returned, current: current)
    }

    /// A link the gate let through, taken once however often the view around it is rebuilt.
    public mutating func open(_ url: URL, linkID: UUID, current: Origin, now: Date) -> LinkEffect {
        guard linkID != handledLinkID, url.scheme == JarvisWidgetLink.scheme, url.host == Self.host else {
            return .ignore
        }
        handledLinkID = linkID
        let parts = url.path.split(separator: "/").map(String.init)
        if parts.isEmpty { return .show(chooser: false) }
        if parts == [Self.chooserPath] { return .show(chooser: true) }
        guard parts.count == 2, let answer = Answer(rawValue: parts[0]),
              let waiting = pending, waiting.target == .shortcut, parts[1] == waiting.id.uuidString else {
            return .ignore
        }
        let isLate = now.timeIntervalSince(waiting.startedAt) > Self.answerWindow
        let outcome = isLate ? .unconfirmed : Self.outcome(answer, url)
        return finish(outcome, current: current).map(LinkEffect.report) ?? .ignore
    }

    private mutating func finish(_ outcome: Outcome, current: Origin) -> Report? {
        guard let ended = pending else { return nil }
        pending = nil
        // Signed out or in since: the result belongs to nobody here.
        guard ended.origin.session == current.session else { return nil }
        return Report(
            target: ended.target,
            outcome: ended.origin.call == current.call ? outcome : .unconfirmed,
            startedInCall: ended.origin.call != nil
        )
    }

    private static func shortcutURL(id: UUID) -> URL {
        // The request is in the path, so the `result` or `errorMessage` Shortcuts appends stays a plain query.
        func callback(_ answer: Answer) -> String {
            "\(JarvisWidgetLink.scheme)://\(host)/\(answer.rawValue)/\(id.uuidString)"
        }
        var components = URLComponents()
        components.scheme = "shortcuts"
        components.host = "x-callback-url"
        components.path = "/run-shortcut"
        components.queryItems = [
            URLQueryItem(name: "name", value: shortcutName),
            URLQueryItem(name: "input", value: "text"),
            URLQueryItem(name: "text", value: candidates.joined(separator: "\n")),
            URLQueryItem(name: "x-success", value: callback(.success)),
            URLQueryItem(name: "x-cancel", value: callback(.cancel)),
            URLQueryItem(name: "x-error", value: callback(.error)),
        ]
        return components.url!
    }

    private static func outcome(_ answer: Answer, _ url: URL) -> Outcome {
        switch answer {
        case .success:
            let results = parameters("result", in: url)
            // Two results are two answers: neither one is picked.
            guard results.count <= 1 else { return .unsupportedAnswer }
            return choice(results.first ?? "")
        case .cancel:
            return .cancelled
        case .error:
            let message = (parameters("errorMessage", in: url).first ?? "")
                .split(whereSeparator: \.isWhitespace).joined(separator: " ")
            return .failed(String(message.prefix(maximumErrorLength)))
        }
    }

    private static func choice(_ result: String) -> Outcome {
        let lines = result.split(whereSeparator: \.isNewline)
            .map { $0.trimmingCharacters(in: .whitespaces) }
            .filter { !$0.isEmpty }
        guard let first = lines.first else { return .nothingChosen }
        guard lines.allSatisfy(candidates.contains) else { return .unsupportedAnswer }
        return lines.count == 1 ? .chosen(first) : .severalChosen
    }

    private static func parameters(_ name: String, in url: URL) -> [String] {
        guard var components = URLComponents(url: url, resolvingAgainstBaseURL: false) else { return [] }
        // Form-style encoders write a space as "+"; a literal plus arrives as %2B.
        components.percentEncodedQuery = components.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%20")
        return (components.queryItems ?? []).filter { $0.name == name }.map { $0.value ?? "" }
    }
}
