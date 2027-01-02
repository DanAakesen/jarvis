import Foundation

/// The Home briefing the backend keeps for the owner (`GET /home/briefing`, version 1): a short, server-ordered list of
/// messages, each with the moment it stops being true. This is the one iPhone reader of that wire. The Lock Screen
/// widget and the full-item sheet both use it; nothing here asks for a new briefing or calls a model.
///
/// The check follows the Windows reader (`apps/windows/shared/home-briefing-wire.mjs`) rule for rule: an answer that is
/// off in any way is refused whole, never repaired, so a broken answer is never drawn as a message.
public struct JarvisHomeBriefingRef: Equatable, Hashable, Sendable {
    public let id: String
    public let revision: String

    public init(id: String, revision: String) {
        self.id = id
        self.revision = revision
    }
}

/// `Codable` is only for the copy the store keeps on this iPhone; the wire is read by `JarvisHomeBriefing.decode`.
public struct JarvisHomeBriefingItem: Codable, Equatable, Sendable {
    public enum Feedback: String, Codable, Equatable, Sendable { case up, down }

    public let id: String
    public let revision: String
    public let headline: String
    public let body: String
    /// One or two phrases that each appear in the headline or the body.
    public let highlights: [String]
    public let expiresAt: Date
    public let feedback: Feedback?
    /// Whether Dan has marked this revision seen. Nil when the answer does not say, which takes nothing back.
    public let seen: Bool?

    public init(id: String, revision: String, headline: String, body: String, highlights: [String],
                expiresAt: Date, feedback: Feedback? = nil, seen: Bool? = nil) {
        self.id = id
        self.revision = revision
        self.headline = headline
        self.body = body
        self.highlights = highlights
        self.expiresAt = expiresAt
        self.feedback = feedback
        self.seen = seen
    }

    public var ref: JarvisHomeBriefingRef { JarvisHomeBriefingRef(id: id, revision: revision) }
}

public struct JarvisHomeBriefing: Equatable, Sendable {
    public enum State: String, Equatable, Sendable { case ready, empty, unavailable }

    public static let maxItems = 7
    public static let maxBodyBytes = 64_000

    public let state: State
    public let generatedAt: Date?
    /// In the order the server sent them. The first live one is the current message.
    public let items: [JarvisHomeBriefingItem]

    public init(state: State, generatedAt: Date?, items: [JarvisHomeBriefingItem]) {
        self.state = state
        self.generatedAt = generatedAt
        self.items = items
    }

    /// The messages that are still true at `date`, in server order.
    public func live(at date: Date) -> [JarvisHomeBriefingItem] {
        items.filter { $0.expiresAt > date }
    }

    /// Live messages the server has not recorded as seen; nil when it could not say.
    public func unseenCount(at date: Date) -> Int? {
        guard state == .ready || state == .empty else { return nil }
        return live(at: date).filter { $0.seen != true }.count
    }

    /// The first moment after `date` when a live message expires and the next one takes its place.
    public func nextExpiry(after date: Date) -> Date? {
        items.map(\.expiresAt).filter { $0 > date }.min()
    }

    /// Reads one answer, or nil when anything about it is off.
    public static func decode(_ data: Data) -> JarvisHomeBriefing? {
        guard data.count <= maxBodyBytes,
              let root = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              Set(root.keys) == ["state", "generatedAt", "items"],
              let rawState = root["state"] as? String, let state = State(rawValue: rawState),
              let rawItems = root["items"] as? [Any], rawItems.count <= maxItems
        else { return nil }
        var generatedAt: Date?
        if let text = root["generatedAt"] as? String {
            guard let parsed = JarvisHomeBriefingWire.instant(text) else { return nil }
            generatedAt = parsed
        } else if !(root["generatedAt"] is NSNull) {
            return nil
        }
        var items: [JarvisHomeBriefingItem] = []
        for raw in rawItems {
            guard let item = JarvisHomeBriefingWire.item(raw) else { return nil }
            items.append(item)
        }
        guard (state == .ready) == !items.isEmpty, Set(items.map(\.id)).count == items.count else { return nil }
        return JarvisHomeBriefing(state: state, generatedAt: generatedAt, items: items)
    }
}

/// The wire rules, kept apart so the tests can hold each one.
enum JarvisHomeBriefingWire {
    static let maxToken = 128
    static let maxHeadline = 120
    static let maxBody = 400
    static let maxHighlight = 64

    /// One-line, trimmed text of at most `max` characters (UTF-16 units, as the server counts), with no control, line or
    /// paragraph separator characters.
    static func text(_ value: Any?, max: Int) -> String? {
        guard let text = value as? String, !text.isEmpty, text.utf16.count <= max,
              text.trimmingCharacters(in: .whitespacesAndNewlines) == text else { return nil }
        for scalar in text.unicodeScalars {
            switch scalar.properties.generalCategory {
            case .control, .lineSeparator, .paragraphSeparator: return nil
            default: continue
            }
        }
        return text
    }

    static func item(_ raw: Any) -> JarvisHomeBriefingItem? {
        guard let object = raw as? [String: Any],
              Set(object.keys).subtracting(["seen"])
                  == ["id", "revision", "headline", "body", "highlights", "expiresAt", "feedback"],
              let id = text(object["id"], max: maxToken), let revision = text(object["revision"], max: maxToken),
              let headline = text(object["headline"], max: maxHeadline), let body = text(object["body"], max: maxBody),
              let rawExpiry = object["expiresAt"] as? String, let expiresAt = instant(rawExpiry),
              let rawHighlights = object["highlights"] as? [Any], (1...2).contains(rawHighlights.count)
        else { return nil }
        let feedback: JarvisHomeBriefingItem.Feedback?
        if object["feedback"] is NSNull {
            feedback = nil
        } else if let word = object["feedback"] as? String, let value = JarvisHomeBriefingItem.Feedback(rawValue: word) {
            feedback = value
        } else {
            return nil
        }
        var highlights: [String] = []
        for entry in rawHighlights {
            guard let word = text(entry, max: maxHighlight), headline.contains(word) || body.contains(word) else { return nil }
            highlights.append(word)
        }
        guard Set(highlights).count == highlights.count else { return nil }
        var seen: Bool?
        if let raw = object["seen"] {
            guard let value = raw as? Bool else { return nil }
            seen = value
        }
        return JarvisHomeBriefingItem(id: id, revision: revision, headline: headline, body: body, highlights: highlights,
                                      expiresAt: expiresAt, feedback: feedback, seen: seen)
    }

    /// A UTC instant: `Z`, an optional fraction, a calendar date that exists, and no other offset.
    static func instant(_ value: String) -> Date? {
        let bytes = Array(value.utf8)
        guard bytes.count >= 20, bytes.last == UInt8(ascii: "Z") else { return nil }
        func number(_ range: Range<Int>) -> Int? {
            var result = 0
            for index in range {
                let digit = Int(bytes[index]) - 48
                guard (0...9).contains(digit) else { return nil }
                result = result * 10 + digit
            }
            return result
        }
        func mark(_ index: Int, _ character: Character) -> Bool { bytes[index] == character.asciiValue }
        guard mark(4, "-"), mark(7, "-"), mark(10, "T"), mark(13, ":"), mark(16, ":"),
              let year = number(0..<4), let month = number(5..<7), let day = number(8..<10),
              let hour = number(11..<13), let minute = number(14..<16), let second = number(17..<19),
              hour < 24, minute < 60, second < 60 else { return nil }
        var fraction = 0.0
        if bytes.count > 20 {
            guard mark(19, "."), bytes.count > 21 else { return nil }
            var scale = 0.1
            for index in 20..<(bytes.count - 1) {
                guard let digit = number(index..<(index + 1)) else { return nil }
                fraction += Double(digit) * scale
                scale /= 10
            }
        } else if !mark(19, "Z") {
            return nil
        }
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(secondsFromGMT: 0) ?? .gmt
        let components = DateComponents(year: year, month: month, day: day, hour: hour, minute: minute, second: second)
        guard let date = calendar.date(from: components) else { return nil }
        let back = calendar.dateComponents([.year, .month, .day, .hour, .minute, .second], from: date)
        guard back.year == year, back.month == month, back.day == day else { return nil }
        return date.addingTimeInterval(fraction)
    }
}

/// What a tapped Lock Screen message turns into once the app has read the briefing again. A message is never invented
/// and never shown as current when the server no longer says so.
public enum JarvisHomeBriefingOpening: Equatable, Sendable {
    /// The message the widget drew, unchanged.
    case current(JarvisHomeBriefingItem)
    /// The same message with a newer revision: show it, and say it was updated since the widget drew it.
    case revised(JarvisHomeBriefingItem)
    /// The message has expired, been dismissed or replaced; these are the messages that are live now.
    case gone(remaining: [JarvisHomeBriefingItem])
    /// The briefing has nothing live, or its sources are unavailable.
    case nothing(JarvisHomeBriefing.State)

    public static func resolve(_ ref: JarvisHomeBriefingRef?, in briefing: JarvisHomeBriefing, now: Date) -> JarvisHomeBriefingOpening {
        resolve(ref, live: briefing.live(at: now), state: briefing.state)
    }

    /// `live` are the messages that are true now, in server order.
    public static func resolve(
        _ ref: JarvisHomeBriefingRef?, live: [JarvisHomeBriefingItem], state: JarvisHomeBriefing.State
    ) -> JarvisHomeBriefingOpening {
        guard !live.isEmpty else { return .nothing(state) }
        guard let ref else { return .current(live[0]) }
        guard let match = live.first(where: { $0.id == ref.id }) else { return .gone(remaining: live) }
        return match.revision == ref.revision ? .current(match) : .revised(match)
    }
}

/// The requests the Home briefing needs. A fake stands in for the client in tests.
public protocol JarvisHomeBriefingReading: Sendable {
    func read() async throws -> JarvisHomeBriefingClient.Reading
    /// The same read as exactly one request, for the store's own bounded retry of the read it sends at launch.
    func readOnce() async throws -> JarvisHomeBriefingClient.Reading
    func markSeen(id: String, expectedRevision: String) async throws -> JarvisHomeBriefingClient.Seeing
}

public extension JarvisHomeBriefingReading {
    func readOnce() async throws -> JarvisHomeBriefingClient.Reading { try await read() }
}

/// `readOnce` met a 503 that named how long to wait.
public struct JarvisHomeBriefingBusy: Error, Equatable {
    public let retryAfter: Duration
}

/// Reads the briefing and records that Dan saw a message. The requests are `GET /home/briefing` with no query and
/// `POST /home/briefing/:id/seen`: the server never calls a model for either, and nothing here can start a new briefing
/// (no `/refresh`). The status and settings of the briefing belong to the Proactive page and extend this client, not a
/// second one.
public struct JarvisHomeBriefingClient: JarvisHomeBriefingReading {
    /// Asks the read to say which messages are seen. A server without it ignores the header.
    public static let seenHeader = "X-Jarvis-Home-Seen"

    public enum Reading: Equatable, Sendable {
        case briefing(JarvisHomeBriefing)
        /// The server has no Home briefing yet (404, 405 or 501).
        case olderServer
    }

    public enum Seeing: Equatable, Sendable {
        /// Recorded, now or before (204).
        case recorded
        /// Another revision is current (409); it is never applied to that one.
        case stale
        case olderServer
    }

    /// Visible inside the module so a Swift extension (Proactive status and settings) can send its own requests.
    let client: JarvisClient

    public init(client: JarvisClient) { self.client = client }

    public func read() async throws -> Reading { try await read(transportRetries: true) }

    public func readOnce() async throws -> Reading { try await read(transportRetries: false) }

    private func read(transportRetries: Bool) async throws -> Reading {
        do {
            let response = try await client.performAuthenticatedRequest(
                method: .get, path: ["home", "briefing"], headers: [Self.seenHeader: "1"], idempotent: transportRetries,
                // The transport drops a 503's Retry-After, so the single request reads it here.
                additionalSuccessStatuses: transportRetries ? [] : [503])
            if response.statusCode == 503 {
                guard let wait = JarvisClient.parseRetryAfter(response.header("Retry-After")) else {
                    throw JarvisClientError.serviceUnavailable
                }
                throw JarvisHomeBriefingBusy(retryAfter: wait)
            }
            guard let briefing = JarvisHomeBriefing.decode(response.body) else { throw JarvisClientError.responseDecodingFailure }
            return .briefing(briefing)
        } catch JarvisClientError.httpStatus(let status) where [404, 405, 501].contains(status) {
            return .olderServer
        }
    }

    public func markSeen(id: String, expectedRevision: String) async throws -> Seeing {
        try Self.validate(id: id, expectedRevision: expectedRevision)
        struct Body: Encodable { let expectedRevision: String }
        do {
            let response = try await client.performAuthenticatedRequest(
                method: .post,
                path: ["home", "briefing", id, "seen"],
                body: try JSONEncoder().encode(Body(expectedRevision: expectedRevision)),
                idempotent: true,
                additionalSuccessStatuses: [409]
            )
            return response.statusCode == 409 ? .stale : .recorded
        } catch JarvisClientError.httpStatus(let status) where [404, 405, 501].contains(status) {
            return .olderServer
        }
    }

    /// The id becomes a path segment: only the characters an id is made of are let through.
    private static func validate(id: String, expectedRevision: String) throws {
        guard !id.isEmpty, id.utf16.count <= JarvisHomeBriefingWire.maxToken,
              id.unicodeScalars.allSatisfy({ idScalars.contains($0) }),
              !expectedRevision.isEmpty, expectedRevision.utf16.count <= JarvisHomeBriefingWire.maxToken
        else { throw JarvisClientError.invalidRequest }
    }

    private static let idScalars = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._~-")
}

/// That Dan saw one exact message, for one sign-in. The Watch queues it to the iPhone, which records it only while the
/// same sign-in holds, so a receipt from a signed-out copy reaches no other account. The iPhone queues it back when it
/// will never record it.
public struct JarvisHomeSeenReceipt: Codable, Hashable, Sendable {
    public static let userInfoKey = "homeSeen"
    public static let notRecordedKey = "homeSeenNotRecorded"

    public let account: String
    public let id: String
    public let revision: String

    public init(account: String, ref: JarvisHomeBriefingRef) {
        self.account = account
        id = ref.id
        revision = ref.revision
    }

    public var ref: JarvisHomeBriefingRef { JarvisHomeBriefingRef(id: id, revision: revision) }

    /// The queued transfer the Watch sends.
    public var userInfo: [String: Any] { transfer(Self.userInfoKey) }

    /// The queued transfer the iPhone answers with when it gives the receipt up.
    public var notRecordedUserInfo: [String: Any] { transfer(Self.notRecordedKey) }

    public init?(userInfo: [String: Any]) {
        self.init(userInfo[Self.userInfoKey])
    }

    public init?(notRecordedUserInfo userInfo: [String: Any]) {
        self.init(userInfo[Self.notRecordedKey])
    }

    private func transfer(_ key: String) -> [String: Any] {
        guard let data = try? JSONEncoder().encode(self) else { return [:] }
        return [key: data]
    }

    private init?(_ value: Any?) {
        guard let data = value as? Data, data.count <= 4_096,
              let value = try? JSONDecoder().decode(Self.self, from: data),
              !value.account.isEmpty, !value.id.isEmpty, !value.revision.isEmpty else { return nil }
        self = value
    }
}