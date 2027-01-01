import Foundation

/// Jarvis's Chat replies Dan has not seen (#2992). The server keeps no read mark, so this iPhone does. A reply counts
/// until its row has been on screen; nothing Dan writes, here or elsewhere, clears it.
public struct JarvisChatUnread: Codable, Equatable, Sendable {
    /// History has been counted up to here. Nil until the first read, which does not count what was already there.
    public private(set) var countedThrough: Int64?
    public private(set) var unread: Set<Int64> = []
    /// The newest rows Chat has shown, so no later read or late alert counts them again.
    public private(set) var seen: Set<Int64> = []
    /// Named by an alert and not yet found in History. These count even when History already held them at the first
    /// read, so a read racing the alert cannot swallow one.
    public private(set) var named: Set<Int64> = []

    private static let kept = 200

    public init() {}

    /// Nil until History has been read.
    public var count: Int? { countedThrough == nil ? nil : unread.count }

    /// Whether this reply is already counted or was shown.
    public func knows(_ id: Int64) -> Bool { unread.contains(id) || seen.contains(id) }

    public mutating func name(_ id: Int64) {
        if !knows(id) { named = Self.newest(named.union([id])) }
    }

    /// One page of the unified History. The caller moves `countedThrough` once no page since it is missing.
    public mutating func observe(_ page: ChatHistoryPage) {
        let replies = Set(page.messages.filter(Self.isReply).compactMap { Int64($0.id) })
        unread.formUnion(replies.filter { id in
            !seen.contains(id) && (named.contains(id) || countedThrough.map { id > $0 } == true)
        })
        named.subtract(replies)
    }

    public mutating func count(through id: Int64) {
        countedThrough = max(countedThrough ?? id, id)
    }

    public mutating func show(_ ids: Set<Int64>) {
        seen = Self.newest(seen.union(ids))
        unread.subtract(ids)
        named.subtract(ids)
    }

    private static func newest(_ ids: Set<Int64>) -> Set<Int64> {
        ids.count <= kept ? ids : Set(ids.sorted().suffix(kept))
    }

    /// Voice replies are heard in the call; a stopped or empty reply is nothing to read.
    private static func isReply(_ message: ChatHistoryMessage) -> Bool {
        message.channel == .chat && message.role == .jarvis && !message.interrupted
            && (!message.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                || !message.blocks.isEmpty || !message.attachments.isEmpty)
    }
}

/// What the count reads from.
public struct JarvisChatHistorySource: Sendable {
    /// A unified History page; the latest one when `before` is nil. Nil when it could not be read.
    let page: @MainActor @Sendable (_ before: String?) async -> ChatHistoryPage?
    /// The replies whose alerts still wait in Notification Center, asked before the first read only.
    let waitingAlerts: @MainActor @Sendable () async -> [String]

    public init(
        page: @escaping @MainActor @Sendable (_ before: String?) async -> ChatHistoryPage?,
        waitingAlerts: @escaping @MainActor @Sendable () async -> [String] = { [] }
    ) {
        self.page = page
        self.waitingAlerts = waitingAlerts
    }
}
