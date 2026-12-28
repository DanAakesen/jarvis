import Foundation

/// Every write carries one `Idempotency-Key`. Repeating the same request with the same key replays its first answer.
public enum JarvisMailKey {
    public static func new() -> String { UUID().uuidString.lowercased() }
}

public enum JarvisMailAction: String, Codable, CaseIterable, Sendable {
    case read, unread, star, unstar, important, unimportant, archive, inbox, spam, unspam, trash, restore
    case addLabel = "add_label"
    case removeLabel = "remove_label"

    public var needsLabel: Bool { self == .addLabel || self == .removeLabel }

    public var inverse: JarvisMailAction {
        switch self {
        case .read: .unread
        case .unread: .read
        case .star: .unstar
        case .unstar: .star
        case .important: .unimportant
        case .unimportant: .important
        case .archive: .inbox
        case .inbox: .archive
        case .spam: .unspam
        case .unspam: .spam
        case .trash: .restore
        case .restore: .trash
        case .addLabel: .removeLabel
        case .removeLabel: .addLabel
        }
    }
}

/// Without `messageId` the whole conversation is changed and `expectedRevision` is the thread revision; with it,
/// that one message and its message revision. A conversation that holds a draft refuses a whole-thread action
/// (`conflict`, `draft_present`); its messages can still be named one by one.
public struct JarvisMailActionItem: Encodable, Equatable, Hashable, Sendable {
    public let threadId: String
    public let messageId: String?
    public let expectedRevision: String

    public init(threadId: String, messageId: String? = nil, expectedRevision: String) {
        self.threadId = threadId
        self.messageId = messageId
        self.expectedRevision = expectedRevision
    }
}

public enum JarvisMailActionStatus: String, Decodable, Sendable {
    case applied, unchanged, conflict, failed, uncertain
}

/// One answer per target. On `applied`, `revision` is present only when the service proved that the opposite action
/// restores every message of the target; without it offer no Undo, and read the conversation before the next action.
/// On `unchanged` it is the revision that was sent.
public struct JarvisMailActionResult: Decodable, Equatable, Sendable {
    public let threadId: String
    public let messageId: String?
    public let status: JarvisMailActionStatus
    public let error: String?
    public let revision: String?

    public init(threadId: String, messageId: String? = nil, status: JarvisMailActionStatus, error: String? = nil, revision: String? = nil) {
        self.threadId = threadId
        self.messageId = messageId
        self.status = status
        self.error = error
        self.revision = revision
    }
}

/// The exact reverse of one action, from its own results. It names only targets that changed, at the revisions that
/// action left, so anything changed later is a `conflict` instead of being overwritten. `nil` when nothing changed,
/// or when a change is `uncertain` or unproven: a part of an action is never offered as the whole.
public struct JarvisMailUndo: Equatable, Sendable {
    public let action: JarvisMailAction
    public let labelId: String?
    public let items: [JarvisMailActionItem]

    public init?(after action: JarvisMailAction, labelId: String? = nil, results: [JarvisMailActionResult]) {
        let changed = results.filter { $0.status == .applied || $0.status == .uncertain }
        let proven = changed.compactMap { result -> JarvisMailActionItem? in
            guard result.status == .applied, let revision = result.revision else { return nil }
            return JarvisMailActionItem(threadId: result.threadId, messageId: result.messageId,
                                        expectedRevision: revision)
        }
        guard !proven.isEmpty, proven.count == changed.count else { return nil }
        self.action = action.inverse
        self.labelId = labelId
        items = proven
    }
}

public enum JarvisMailDraftMode: String, Codable, Sendable {
    case compose, reply, forward
    case replyAll = "reply_all"
}

/// The exact saved message or draft: ids and revision, never content.
public struct JarvisMailSelection: Codable, Equatable, Hashable, Sendable {
    public let accountId: String
    public let threadId: String
    public let messageId: String
    public let revision: String

    public init(accountId: String, threadId: String, messageId: String, revision: String) {
        self.accountId = accountId
        self.threadId = threadId
        self.messageId = messageId
        self.revision = revision
    }
}

public struct JarvisMailDraft: Decodable, Equatable, Sendable {
    public let draftId: String
    /// The reviewed revision: what `send` and `patchDraft` expect.
    public let revision: String
    public let mode: JarvisMailDraftMode
    public let threadId: String?
    public let messageId: String?
    public let to: [JarvisMailAddress]
    public let cc: [JarvisMailAddress]
    public let bcc: [JarvisMailAddress]
    public let subject: String
    public let text: String
    public let html: String?
    public let attachments: [JarvisMailAttachment]
    /// The service held back inferred recipients. Send is refused (`recipient_review`) until recipients are chosen.
    public let recipientReviewRequired: Bool?
    public let mailSelection: JarvisMailSelection?
}

public enum JarvisMailAttachmentRef: Encodable, Equatable, Sendable {
    /// The `id` returned by `upload`, valid for one day.
    case upload(String)
    /// An attachment the draft or source message already holds.
    case existing(String)

    private enum CodingKeys: String, CodingKey { case uploadId, attachmentId }

    public func encode(to encoder: any Encoder) throws {
        var values = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .upload(let id): try values.encode(id, forKey: .uploadId)
        case .existing(let id): try values.encode(id, forKey: .attachmentId)
        }
    }
}

/// A reply or forward names only its source message; the service derives recipients, subject and quoting.
public struct JarvisMailDraftCreate: Encodable, Equatable, Sendable {
    public var mode: JarvisMailDraftMode
    public var threadId: String?
    public var messageId: String?
    public var to: [JarvisMailAddress]?
    public var cc: [JarvisMailAddress]?
    public var bcc: [JarvisMailAddress]?
    public var subject: String?
    public var text: String?
    public var html: String?
    public var attachments: [JarvisMailAttachmentRef]?

    public init(mode: JarvisMailDraftMode, threadId: String? = nil, messageId: String? = nil,
                to: [JarvisMailAddress]? = nil, cc: [JarvisMailAddress]? = nil, bcc: [JarvisMailAddress]? = nil,
                subject: String? = nil, text: String? = nil, html: String? = nil,
                attachments: [JarvisMailAttachmentRef]? = nil) {
        self.mode = mode
        self.threadId = threadId
        self.messageId = messageId
        self.to = to
        self.cc = cc
        self.bcc = bcc
        self.subject = subject
        self.text = text
        self.html = html
        self.attachments = attachments
    }
}

/// `nil` keeps what the service holds; `attachments` replaces the whole list. New `text` without new `html` drops
/// the old HTML.
public struct JarvisMailDraftPatch: Encodable, Equatable, Sendable {
    public enum HTML: Equatable, Sendable { case clear, replace(String) }

    public var to: [JarvisMailAddress]?
    public var cc: [JarvisMailAddress]?
    public var bcc: [JarvisMailAddress]?
    public var subject: String?
    public var text: String?
    public var html: HTML?
    public var attachments: [JarvisMailAttachmentRef]?

    public init(to: [JarvisMailAddress]? = nil, cc: [JarvisMailAddress]? = nil, bcc: [JarvisMailAddress]? = nil,
                subject: String? = nil, text: String? = nil, html: HTML? = nil,
                attachments: [JarvisMailAttachmentRef]? = nil) {
        self.to = to
        self.cc = cc
        self.bcc = bcc
        self.subject = subject
        self.text = text
        self.html = html
        self.attachments = attachments
    }

    public var isEmpty: Bool { self == JarvisMailDraftPatch() }

    private enum CodingKeys: String, CodingKey { case to, cc, bcc, subject, text, html, attachments }

    public func encode(to encoder: any Encoder) throws {
        var values = encoder.container(keyedBy: CodingKeys.self)
        try values.encodeIfPresent(to, forKey: .to)
        try values.encodeIfPresent(cc, forKey: .cc)
        try values.encodeIfPresent(bcc, forKey: .bcc)
        try values.encodeIfPresent(subject, forKey: .subject)
        try values.encodeIfPresent(text, forKey: .text)
        switch html {
        case .clear: try values.encodeNil(forKey: .html)
        case .replace(let value): try values.encode(value, forKey: .html)
        case nil: break
        }
        try values.encodeIfPresent(attachments, forKey: .attachments)
    }
}

/// At most 10 MiB per file and 18 MiB per draft.
public struct JarvisMailUpload: Equatable, Sendable {
    public let name: String
    public let mimeType: String
    public let data: Data

    public init(name: String, mimeType: String, data: Data) {
        self.name = name
        self.mimeType = mimeType
        self.data = data
    }
}

public enum JarvisMailSendStatus: String, Decodable, Sendable {
    case queued, cancelled, sending, sent, failed, uncertain

    /// `uncertain` is final: Gmail may have accepted it. Check Sent; never send again on its own.
    public var isFinal: Bool { self != .queued && self != .sending }
}

/// `sendId` is the send's idempotency key. Only the service decides whether Undo is still open.
public struct JarvisMailReceipt: Decodable, Equatable, Sendable, Identifiable {
    public let sendId: String
    public let status: JarvisMailSendStatus
    public let cancelUntil: String
    public let messageId: String?

    public var id: String { sendId }
    public var cancelDeadline: Date? { JarvisMailText.date(cancelUntil) }
}
