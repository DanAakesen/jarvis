import Foundation

/// One Mail list row as the iPhone holds it: the service's thread, with the labels Dan's own changes gave it.
public struct JarvisMailRow: Codable, Equatable, Hashable, Identifiable, Sendable {
    public let threadId: String
    public var messageId: String
    public var revision: String
    public let subject: String
    public let snippet: String
    public let senderName: String?
    public let senderEmail: String
    public let at: String
    public var labelIds: Set<String>
    public var hasAttachments: Bool
    public var count: Int
    public let draftId: String?

    /// The drafts folder can hold two drafts of one conversation.
    public var id: String { draftId ?? threadId }
    public var isUnread: Bool { labelIds.contains("UNREAD") }
    public var isStarred: Bool { labelIds.contains("STARRED") }
    public var isDraft: Bool { draftId != nil || labelIds.contains("DRAFT") }
    public var date: Date? { JarvisMailText.date(at) }

    public var sender: String {
        if let senderName, !senderName.isEmpty { return senderName }
        return senderEmail.isEmpty ? "Unknown sender" : senderEmail
    }

    public init(_ thread: JarvisMailThread) {
        threadId = thread.threadId
        messageId = thread.messageId
        revision = thread.revision
        subject = thread.subject
        snippet = thread.snippet
        senderName = thread.from.name
        senderEmail = thread.from.email
        at = thread.at
        var labels = Set(thread.labelIds)
        if thread.unread { labels.insert("UNREAD") } else { labels.remove("UNREAD") }
        if thread.starred { labels.insert("STARRED") }
        labelIds = labels
        hasAttachments = thread.hasAttachments
        count = thread.count
        draftId = thread.draftId
    }

    /// Whether a row Dan just changed still belongs to the view it is shown in.
    public func belongs(to place: JarvisMailPlace) -> Bool {
        let trash = labelIds.contains("TRASH")
        let spam = labelIds.contains("SPAM")
        let inbox = labelIds.contains("INBOX")
        switch place {
        case .label(let id):
            return labelIds.contains(id) && !trash && !spam
        case .folder(let folder):
            switch folder {
            // A message in the Inbox is never also in Trash or Spam, so one binned beside it keeps the row here.
            case .inbox, .needsReply: return inbox
            case .archive: return !inbox && !trash && !spam
            case .trash: return trash
            case .spam: return spam && !trash
            case .starred: return isStarred && !trash && !spam
            case .sent: return labelIds.contains("SENT") && !trash
            case .waiting: return labelIds.contains("SENT") && !trash && !spam
            case .drafts: return !trash
            }
        }
    }
}

extension JarvisMailPlace {
    /// Whether an unread message makes a row of this place unread: the service's own rule for list rows.
    func showsUnread(_ message: JarvisMailMessage) -> Bool {
        let labels = Set(message.labelIds)
        let own: String? = switch self {
        case .label(let id): id
        case .folder(let folder):
            switch folder {
            case .inbox, .needsReply: "INBOX"
            case .starred: "STARRED"
            case .sent: "SENT"
            case .drafts: "DRAFT"
            case .spam: "SPAM"
            case .trash: "TRASH"
            case .archive, .waiting: nil
            }
        }
        guard message.isUnread, own.map({ labels.contains($0) }) ?? true,
              self != .folder(.archive) || labels.isDisjoint(with: ["INBOX", "SENT", "DRAFT"]) else { return false }
        return own == "TRASH" || (!labels.contains("TRASH") && (own == "SPAM" || !labels.contains("SPAM")))
    }
}

/// The label change one Gmail action makes, as the service applies it.
public struct JarvisMailLabelChange: Equatable, Sendable {
    public var add: Set<String>
    public var remove: Set<String>

    public init(add: Set<String> = [], remove: Set<String> = []) {
        self.add = add
        self.remove = remove
    }

    public init(_ action: JarvisMailAction, labelId: String? = nil) {
        let label = labelId.map { Set([$0]) } ?? []
        let (add, remove): (Set<String>, Set<String>) = switch action {
        case .read: ([], ["UNREAD"])
        case .unread: (["UNREAD"], [])
        case .star: (["STARRED"], [])
        case .unstar: ([], ["STARRED"])
        case .important: (["IMPORTANT"], [])
        case .unimportant: ([], ["IMPORTANT"])
        case .archive: ([], ["INBOX"])
        case .inbox: (["INBOX"], [])
        case .spam: (["SPAM"], ["INBOX"])
        case .unspam: (["INBOX"], ["SPAM"])
        case .trash: (["TRASH"], ["INBOX"])
        case .restore: (["INBOX"], ["TRASH"])
        case .addLabel: (label, [])
        case .removeLabel: ([], label)
        }
        self.add = add
        self.remove = remove
    }

    public func applied(to labels: Set<String>) -> Set<String> {
        labels.subtracting(remove).union(add)
    }

    /// Marking read or unread moves nothing, so the service's answer that a row is in this folder stands: a row's
    /// labels cover its whole conversation and cannot say which folders it is in.
    var onlyMarksRead: Bool { add.union(remove).isSubset(of: ["UNREAD"]) }

    /// This change followed by `next`.
    func then(_ next: JarvisMailLabelChange) -> JarvisMailLabelChange {
        JarvisMailLabelChange(add: add.subtracting(next.remove).union(next.add),
                              remove: remove.subtracting(next.add).union(next.remove))
    }
}

extension JarvisMailRow {
    /// Whether a fresh read still holds what Dan saw. A new arrival must never be changed by an action he
    /// took before he saw it. A draft added since does not count as an arrival.
    func holdsSameMessages(as detail: JarvisMailDetail, seen: Set<String>?) -> Bool {
        let real = detail.messages.filter { !$0.isDraft }
        if detail.thread.messageId == messageId && detail.thread.count == count { return true }
        if real.last?.messageId == messageId && real.count == count { return true }
        guard let seen else { return false }
        return real.allSatisfy { seen.contains($0.messageId) }
    }
}
