import Foundation

// The owner-only `/mail` and `/mail/sync` shapes (`packages/contracts/src/mail.js`, `mail-sync.js`), the same ones the
// Windows client uses (`apps/windows/src/mail/mail-types.ts`). Times stay the service's ISO 8601 strings.

public enum JarvisMailConnection: String, Sendable {
    case ready, reconnect, unavailable
    case notConnected = "not_connected"
}

public struct JarvisMailCapabilities: Decodable, Equatable, Sendable {
    public let read: Bool
    public let modify: Bool
    public let labels: Bool
    public let drafts: Bool
    public let send: Bool
    public let attachments: Bool
    public let assist: Bool
}

public struct JarvisMailStatus: Decodable, Equatable, Sendable {
    /// Every other Mail call names this account. `nil` unless Gmail answered.
    public let accountId: String?
    public let state: JarvisMailConnection
    public let capabilities: JarvisMailCapabilities
    public let undoSeconds: Int
    /// The cursor of the direct `changes` feed. Mirror cursors are a separate series.
    public let syncCursor: String?

    private enum CodingKeys: String, CodingKey { case accountId, state, capabilities, undoSeconds, syncCursor }

    public init(from decoder: any Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        accountId = try values.decodeIfPresent(String.self, forKey: .accountId)
        state = JarvisMailConnection(rawValue: try values.decode(String.self, forKey: .state)) ?? .unavailable
        capabilities = try values.decode(JarvisMailCapabilities.self, forKey: .capabilities)
        undoSeconds = try values.decode(Int.self, forKey: .undoSeconds)
        syncCursor = try values.decodeIfPresent(String.self, forKey: .syncCursor)
    }
}

public struct JarvisMailAddress: Codable, Equatable, Hashable, Sendable {
    public let email: String
    public let name: String?

    public init(email: String, name: String? = nil) {
        self.email = email
        self.name = name
    }
}

/// A sender the service could not verify has an empty `email`; `name` is header text to show, never a recipient.
public struct JarvisMailSender: Decodable, Equatable, Hashable, Sendable {
    public let email: String
    public let name: String?
    public let isUnknown: Bool

    private enum CodingKeys: String, CodingKey { case email, name, unknown }

    public init(from decoder: any Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        email = try values.decodeIfPresent(String.self, forKey: .email) ?? ""
        name = try values.decodeIfPresent(String.self, forKey: .name)
        isUnknown = try values.decodeIfPresent(Bool.self, forKey: .unknown) == true || email.isEmpty
    }

    /// `nil` for an unknown sender.
    public var address: JarvisMailAddress? { isUnknown ? nil : JarvisMailAddress(email: email, name: name) }
}

public struct JarvisMailAttachment: Codable, Equatable, Hashable, Sendable, Identifiable {
    public let id: String
    public let name: String
    public let mimeType: String
    public let size: Int
}

public enum JarvisMailFolder: String, CaseIterable, Sendable {
    case inbox, starred, sent, drafts, archive, spam, trash
    /// `needsReply` and `waiting` are service suggestions, never confirmed obligations.
    case needsReply = "needs_reply"
    case waiting
}

public enum JarvisMailPlace: Equatable, Hashable, Sendable {
    case folder(JarvisMailFolder)
    case label(String)
}

/// The All, Unread, Needs reply and Waiting views of the inbox.
public enum JarvisMailHomeFilter: String, CaseIterable, Sendable {
    case needsReply = "needs_reply"
    case all, unread, waiting
}

/// A `cursor` is only valid with the same `place`, `search` and `limit` it came from, on the same source.
public struct JarvisMailThreadsQuery: Equatable, Sendable {
    public var place: JarvisMailPlace
    public var search: String?
    public var cursor: String?
    public var limit: Int

    public init(place: JarvisMailPlace = .folder(.inbox), search: String? = nil, cursor: String? = nil, limit: Int = 30) {
        self.place = place
        self.search = search
        self.cursor = cursor
        self.limit = limit
    }
}

public struct JarvisMailThread: Decodable, Equatable, Hashable, Sendable, Identifiable {
    public let threadId: String
    public let messageId: String
    /// The expected revision of a whole-conversation action. It changes with any label change, including read.
    public let revision: String
    public let subject: String
    /// Plain text, with Gmail's HTML entities already decoded.
    public let snippet: String
    public let from: JarvisMailSender
    public let at: String
    public let labelIds: [String]
    public let unread: Bool
    public let starred: Bool
    public let important: Bool
    public let hasAttachments: Bool
    public let count: Int
    /// Set on rows of the drafts folder.
    public let draftId: String?

    /// The drafts folder can hold two drafts of one conversation.
    public var id: String { draftId ?? threadId }
    public var date: Date? { JarvisMailText.date(at) }

    private enum CodingKeys: String, CodingKey {
        case threadId, messageId, revision, subject, snippet, from, at, labelIds, unread, starred, important,
             hasAttachments, count, draftId
    }

    public init(from decoder: any Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        threadId = try values.decode(String.self, forKey: .threadId)
        messageId = try values.decode(String.self, forKey: .messageId)
        revision = try values.decode(String.self, forKey: .revision)
        subject = try values.decode(String.self, forKey: .subject)
        snippet = JarvisMailText.decodeEntities(try values.decode(String.self, forKey: .snippet))
        from = try values.decode(JarvisMailSender.self, forKey: .from)
        at = try values.decode(String.self, forKey: .at)
        labelIds = try values.decode([String].self, forKey: .labelIds)
        unread = try values.decode(Bool.self, forKey: .unread)
        starred = try values.decode(Bool.self, forKey: .starred)
        important = try values.decode(Bool.self, forKey: .important)
        hasAttachments = try values.decode(Bool.self, forKey: .hasAttachments)
        count = try values.decode(Int.self, forKey: .count)
        draftId = try values.decodeIfPresent(String.self, forKey: .draftId)
    }
}

public struct JarvisMailPage: Decodable, Equatable, Sendable {
    public let items: [JarvisMailThread]
    public let nextCursor: String?
    public let syncCursor: String?
    /// The answer is behind Gmail or still filling.
    public let stale: Bool
    public let fetchedAt: String
    /// Mirror only: the whole history is held and every search term could be answered. `nil` on a direct read.
    public let complete: Bool?
    /// Mirror only: search terms that were not applied.
    public let unsupported: [String]

    private enum CodingKeys: String, CodingKey { case items, nextCursor, syncCursor, stale, fetchedAt, complete, unsupported }

    public init(from decoder: any Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        items = try values.decode([JarvisMailThread].self, forKey: .items)
        nextCursor = try values.decodeIfPresent(String.self, forKey: .nextCursor)
        syncCursor = try values.decodeIfPresent(String.self, forKey: .syncCursor)
        stale = try values.decode(Bool.self, forKey: .stale)
        fetchedAt = try values.decode(String.self, forKey: .fetchedAt)
        complete = try values.decodeIfPresent(Bool.self, forKey: .complete)
        unsupported = try values.decodeIfPresent([String].self, forKey: .unsupported) ?? []
    }

    /// Only then may an empty or finished list say there is nothing more.
    public var isExhaustive: Bool { complete == true && !stale && unsupported.isEmpty }
    /// The answer itself says more may exist.
    public var isPartial: Bool { complete == false || !unsupported.isEmpty }
}

public enum JarvisMailLabelType: String, Decodable, Sendable { case system, user }

public struct JarvisMailLabel: Decodable, Equatable, Hashable, Sendable, Identifiable {
    public let id: String
    public let name: String
    public let type: JarvisMailLabelType
    public let unread: Int?
    public let revision: String
}

public struct JarvisMailContentGap: Decodable, Equatable, Hashable, Sendable {
    public enum Status: String, Decodable, Sendable { case alternative, partial, unavailable }
    public struct Part: Decodable, Equatable, Hashable, Sendable {
        public let part: String
        public let reason: String
    }
    public let status: Status
    public let parts: [Part]
}

/// `pending`: the mirror has not read the body yet. `unavailable`: it cannot be shown whole.
public enum JarvisMailBodyState: String, Decodable, Sendable { case ready, pending, unavailable }

public struct JarvisMailMessage: Decodable, Equatable, Hashable, Sendable, Identifiable {
    public let threadId: String
    public let messageId: String
    /// The message revision: the expected revision of a per-message action and of a reply suggestion.
    public let revision: String
    public let subject: String
    public let from: JarvisMailSender
    public let at: String
    public let labelIds: [String]
    public let to: [JarvisMailAddress]
    public let cc: [JarvisMailAddress]
    public let replyTo: [JarvisMailAddress]
    public let text: String
    /// Rebuilt by the service without attributes, links or remote content.
    public let html: String?
    public let attachments: [JarvisMailAttachment]
    public let contentGap: JarvisMailContentGap?
    public internal(set) var bodyState: JarvisMailBodyState

    public var id: String { messageId }
    public var date: Date? { JarvisMailText.date(at) }
    public var isUnread: Bool { labelIds.contains("UNREAD") }
    /// A saved, unsent Gmail draft sitting in its conversation.
    public var isDraft: Bool { labelIds.contains("DRAFT") }

    private enum CodingKeys: String, CodingKey {
        case threadId, messageId, revision, subject, from, at, labelIds, to, cc, replyTo, text, html, attachments, contentGap
    }

    public init(from decoder: any Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        threadId = try values.decode(String.self, forKey: .threadId)
        messageId = try values.decode(String.self, forKey: .messageId)
        revision = try values.decode(String.self, forKey: .revision)
        subject = try values.decode(String.self, forKey: .subject)
        from = try values.decode(JarvisMailSender.self, forKey: .from)
        at = try values.decode(String.self, forKey: .at)
        labelIds = try values.decode([String].self, forKey: .labelIds)
        to = try values.decode([JarvisMailAddress].self, forKey: .to)
        cc = try values.decode([JarvisMailAddress].self, forKey: .cc)
        replyTo = try values.decode([JarvisMailAddress].self, forKey: .replyTo)
        text = try values.decode(String.self, forKey: .text)
        html = try values.decodeIfPresent(String.self, forKey: .html)
        attachments = try values.decode([JarvisMailAttachment].self, forKey: .attachments)
        contentGap = try values.decodeIfPresent(JarvisMailContentGap.self, forKey: .contentGap)
        bodyState = contentGap == nil || contentGap?.status == .alternative ? .ready : .unavailable
    }
}

public struct JarvisMailDetail: Decodable, Equatable, Sendable {
    public let thread: JarvisMailThread
    public let messages: [JarvisMailMessage]
    /// Mirror only: when Gmail last confirmed this copy.
    public let fetchedAt: String?

    private enum CodingKeys: String, CodingKey { case thread, messages, fetchedAt, bodyStates }
    private struct BodyState: Decodable { let messageId: String; let state: JarvisMailBodyState }

    public init(from decoder: any Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        thread = try values.decode(JarvisMailThread.self, forKey: .thread)
        var read = try values.decode([JarvisMailMessage].self, forKey: .messages)
        fetchedAt = try values.decodeIfPresent(String.self, forKey: .fetchedAt)
        for entry in try values.decodeIfPresent([BodyState].self, forKey: .bodyStates) ?? [] {
            if let index = read.firstIndex(where: { $0.messageId == entry.messageId }) { read[index].bodyState = entry.state }
        }
        messages = read
    }
}

public enum JarvisMailSyncPhase: String, Decodable, Sendable {
    case idle, recent, history, recovering, paused, reconnect, error
}

public struct JarvisMailChanges: Decodable, Equatable, Sendable {
    public let changedThreadIds: [String]
    public let removedThreadIds: [String]
    public let syncCursor: String
    /// The cursor is no longer usable for a delta: list again.
    public let resetRequired: Bool
    /// Mirror only: read again from `syncCursor` until false.
    public let hasMore: Bool
    public let phase: JarvisMailSyncPhase?

    private enum CodingKeys: String, CodingKey {
        case changedThreadIds, removedThreadIds, syncCursor, resetRequired, hasMore, phase
    }

    public init(from decoder: any Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        changedThreadIds = try values.decode([String].self, forKey: .changedThreadIds)
        removedThreadIds = try values.decode([String].self, forKey: .removedThreadIds)
        syncCursor = try values.decode(String.self, forKey: .syncCursor)
        resetRequired = try values.decode(Bool.self, forKey: .resetRequired)
        hasMore = try values.decodeIfPresent(Bool.self, forKey: .hasMore) ?? false
        phase = try values.decodeIfPresent(JarvisMailSyncPhase.self, forKey: .phase)
    }
}

public struct JarvisMailSyncState: Decodable, Equatable, Sendable {
    public struct Counts: Decodable, Equatable, Sendable {
        public let threads: Int
        public let messages: Int
        public let bodiesPending: Int
        public let bodiesUnavailable: Int
        public let files: Int
    }
    public let accountId: String
    public let phase: JarvisMailSyncPhase
    public let recentReady: Bool
    public let historyComplete: Bool
    public let counts: Counts
    public let syncCursor: String?
    public let lastSyncedAt: String?
    public let nextAttemptAt: String?
    public let error: String?
}

/// Read `result`; `deferred` means nothing was read now.
public struct JarvisMailBodiesRefresh: Decodable, Equatable, Sendable {
    public enum Result: String, Decodable, Sendable {
        case refreshed, deferred, complete
        case stillIncomplete = "still_incomplete"
    }
    public let threadId: String
    public let result: Result
    public let retryAfterSeconds: Int?
}

public enum JarvisMailText {
    public static func date(_ value: String) -> Date? {
        (try? Date(value, strategy: Date.ISO8601FormatStyle(includingFractionalSeconds: true)))
            ?? (try? Date(value, strategy: .iso8601))
    }

    private static let named = ["amp": "&", "lt": "<", "gt": ">", "quot": "\"", "apos": "'", "nbsp": " "]

    /// Gmail snippets arrive HTML-escaped. Decodes the common names and drawable numeric references once, as text.
    public static func decodeEntities(_ value: String) -> String {
        guard value.contains("&") else { return value }
        var output = ""
        var rest = Substring(value)
        while let start = rest.firstIndex(of: "&") {
            output += rest[..<start]
            let tail = rest[rest.index(after: start)...]
            if let end = tail.prefix(10).firstIndex(of: ";"), let decoded = entity(tail[..<end]) {
                output += decoded
                rest = tail[tail.index(after: end)...]
            } else {
                output += "&"
                rest = tail
            }
        }
        return output + rest
    }

    private static func entity(_ name: Substring) -> String? {
        guard name.first == "#" else { return named[String(name)] }
        let digits = name.dropFirst()
        let code = digits.first == "x" || digits.first == "X"
            ? UInt32(digits.dropFirst(), radix: 16) : UInt32(digits, radix: 10)
        guard let code, drawable(code), let scalar = Unicode.Scalar(code) else { return nil }
        return code == 0xA0 ? " " : String(scalar)
    }

    private static func drawable(_ code: UInt32) -> Bool {
        code >= 0x20 && !(0x7F...0x9F).contains(code) && code <= 0x10FFFF && !(0x200B...0x200F).contains(code)
            && !(0x202A...0x202E).contains(code) && !(0x2060...0x2069).contains(code)
            && code != 0x061C && code != 0xFEFF && code & 0xFFFE != 0xFFFE
    }
}
