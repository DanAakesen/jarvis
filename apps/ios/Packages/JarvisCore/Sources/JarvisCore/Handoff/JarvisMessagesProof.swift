import Foundation

/// The no-send Messages proof (#2910). Jarvis hands a choice between two scripted, fictional conversations to one
/// named Apple Shortcut (x-callback-url) and accepts the answer only for the request that asked. Nothing here reads
/// Messages or contacts, sends anything, or builds any other shortcut or URL. Reached only by
/// `jarvis-widget://messages-proof`.
public struct JarvisMessagesProof: Equatable, Sendable {
    public static let shortcutName = "Jarvis Messages Proof"
    /// Two matches for the same name, so Jarvis must not pick for Dan.
    public static let candidates = ["Proof Kim home", "Proof Kim work"]
    /// Apple documents `sms:` as opening Messages. It carries no recipient and no text, and Messages never answers.
    public static let messagesURL = URL(string: "sms:")!
    public static let answerWindow: TimeInterval = 600
    static let host = "messages-proof"
    static let maximumErrorLength = 160

    public enum Outcome: Equatable, Sendable {
        /// Handed to Shortcuts; nothing is confirmed. Stays so when Shortcuts never calls back.
        case waiting
        case shortcutsUnavailable
        case chosen(String)
        case severalChosen
        case nothingChosen
        /// The answer was not one of the candidates. Its text is not kept.
        case unsupportedAnswer
        case cancelled
        case failed(String)
        case tooLate
        /// An answer arrived, but this app run made no request (for example iOS closed Jarvis meanwhile).
        case unmatched
    }

    private enum Answer: String {
        case success, cancel, error
    }

    /// Nil until something is handed off or an answer arrives.
    public private(set) var outcome: Outcome?
    /// The call conversation the current request started in, when a call was on.
    public private(set) var conversationID: String?
    /// Set after trying to open Messages: whether iOS opened it.
    public private(set) var openedMessages: Bool?
    private var requestID: String?
    private var startedAt = Date.distantPast

    public init() {}

    /// Starts a new request, so only its answer counts from now on, and returns the one URL Jarvis opens for it.
    public mutating func start(conversationID: String?, now: Date, id: UUID = UUID()) -> URL {
        requestID = id.uuidString
        startedAt = now
        self.conversationID = conversationID
        openedMessages = nil
        outcome = .waiting

        // The request is in the path, so the `result` or `errorMessage` Shortcuts appends stays a plain query.
        func callback(_ answer: Answer) -> String {
            "\(JarvisWidgetLink.scheme)://\(Self.host)/\(answer.rawValue)/\(id.uuidString)"
        }
        var components = URLComponents()
        components.scheme = "shortcuts"
        components.host = "x-callback-url"
        components.path = "/run-shortcut"
        components.queryItems = [
            URLQueryItem(name: "name", value: Self.shortcutName),
            URLQueryItem(name: "input", value: "text"),
            URLQueryItem(name: "text", value: Self.candidates.joined(separator: "\n")),
            URLQueryItem(name: "x-success", value: callback(.success)),
            URLQueryItem(name: "x-cancel", value: callback(.cancel)),
            URLQueryItem(name: "x-error", value: callback(.error)),
        ]
        return components.url!
    }

    public mutating func shortcutsDidNotOpen() {
        guard outcome == .waiting else { return }
        outcome = .shortcutsUnavailable
    }

    /// Messages is offered only after one confirmed choice.
    public mutating func didOpenMessages(accepted: Bool) {
        guard case .chosen? = outcome else { return }
        openedMessages = accepted
    }

    /// Takes a link opened in Jarvis and returns whether the proof should be shown for it. The first answer to the
    /// current request settles it: repeats, older requests and other links change nothing.
    public mutating func open(_ url: URL, now: Date) -> Bool {
        guard url.scheme == JarvisWidgetLink.scheme, url.host == Self.host else { return false }
        let parts = url.path.split(separator: "/").map(String.init)
        if parts.isEmpty { return true }
        guard parts.count == 2, let answer = Answer(rawValue: parts[0]), UUID(uuidString: parts[1]) != nil else {
            return false
        }
        guard let requestID else {
            outcome = .unmatched
            return true
        }
        guard parts[1] == requestID, outcome == .waiting else { return false }
        if now.timeIntervalSince(startedAt) > Self.answerWindow {
            outcome = .tooLate
            return true
        }
        switch answer {
        case .success:
            outcome = Self.choice(Self.parameter("result", in: url))
        case .cancel:
            outcome = .cancelled
        case .error:
            let message = (Self.parameter("errorMessage", in: url) ?? "")
                .split(whereSeparator: \.isWhitespace).joined(separator: " ")
            outcome = .failed(String(message.prefix(Self.maximumErrorLength)))
        }
        return true
    }

    private static func choice(_ result: String?) -> Outcome {
        let lines = (result ?? "").split(whereSeparator: \.isNewline)
            .map { $0.trimmingCharacters(in: .whitespaces) }
            .filter { !$0.isEmpty }
        guard let first = lines.first else { return .nothingChosen }
        guard lines.allSatisfy(candidates.contains) else { return .unsupportedAnswer }
        return lines.count == 1 ? .chosen(first) : .severalChosen
    }

    private static func parameter(_ name: String, in url: URL) -> String? {
        guard var components = URLComponents(url: url, resolvingAgainstBaseURL: false) else { return nil }
        // Form-style encoders write a space as "+"; a literal plus arrives as %2B.
        components.percentEncodedQuery = components.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%20")
        return components.queryItems?.first { $0.name == name }?.value
    }
}
