import Foundation

/// Jarvis's Chat replies Dan has not seen (#2992). The server keeps no read mark, so this iPhone does. A reply counts
/// until its row has been on screen; nothing Dan writes, here or elsewhere, clears it.
public struct JarvisChatUnread: Codable, Equatable, Sendable {
    /// A stretch of History not read yet: pages before `cursor` until one reaches `floor`.
    public struct Gap: Codable, Equatable, Sendable {
        let floor: Int64
        var cursor: String
    }

    /// When this sign-in began; an alert delivered before it belongs to another.
    public private(set) var since: Date?
    /// The newest message at the first read. What was there then counts only when an alert names it.
    public private(set) var baseline: Int64?
    /// The newest message a latest page has held.
    private var top: Int64 = 0
    /// In the order to read them: the newest first, one that could not be read behind the others.
    public private(set) var gaps: [Gap] = []
    public private(set) var unread: Set<Int64> = []
    /// Shown rows that a later read could still count.
    private var seen: Set<Int64> = []
    /// Replies alerts named that History has not answered for yet, with their conversation, empty when unknown.
    public private(set) var named: [Int64: String] = [:]
    /// The last named reply asked for by itself; the next read goes on below it.
    private var lastAsked: Int64?
    /// Whether the alerts still waiting have been asked for.
    private(set) var askedAlerts = false

    public init(since: Date? = nil) {
        self.since = since
    }

    /// What build 459 (68f006f6e) saved: how far it had counted, its unread and shown replies, and alerts' IDs without
    /// their conversation.
    struct Build459: Codable {
        let countedThrough: Int64?
        let unread: Set<Int64>
        let seen: Set<Int64>
        let named: Set<Int64>
    }

    /// Carries over what build 459 knew. It dropped alerts older than a day, so the waiting ones are asked for again.
    init(_ old: Build459) {
        baseline = old.countedThrough
        top = old.countedThrough ?? 0
        unread = old.unread
        seen = old.seen
        named = Dictionary(uniqueKeysWithValues: old.named.map { ($0, "") })
    }

    /// Nil until History has been read.
    public var count: Int? { baseline == nil ? nil : unread.count }

    /// Everything up to here has been counted, apart from what alerts name.
    private var countedThrough: Int64 { gaps.map(\.floor).min() ?? top }

    private func isCounted(_ id: Int64) -> Bool {
        baseline.map { id > $0 && id <= countedThrough } ?? false
    }

    /// Whether this reply is already counted or was shown.
    public func knows(_ id: Int64) -> Bool { unread.contains(id) || seen.contains(id) || isCounted(id) }

    public mutating func name(_ target: JarvisReplyNotificationTarget) {
        guard let id = Int64(target.messageID), !knows(id) else { return }
        named[id] = target.sessionID
        if named.count > 500, let oldest = named.keys.min() { named[oldest] = nil }
    }

    /// A latest page of the unified History. One that starts after the newest read before leaves a gap to read.
    public mutating func observeLatest(_ page: ChatHistoryPage) {
        let ids = page.messages.compactMap { Int64($0.id) }
        let newest = ids.max() ?? 0
        if baseline != nil, newest > top, let cursor = page.nextCursor, !ids.contains(where: { $0 <= top }) {
            gaps.insert(Gap(floor: top, cursor: cursor), at: 0)
        }
        count(page.messages)
        if baseline == nil { baseline = newest }
        top = max(top, newest)
        askedAlerts = true
        forget()
    }

    /// A page read for `gap`. Reaching its floor or the start of History closes it; otherwise the next read goes on
    /// from this page.
    public mutating func observeOlder(_ page: ChatHistoryPage, in gap: Gap) {
        count(page.messages)
        if let index = gaps.firstIndex(of: gap) {
            let reached = page.messages.contains { Int64($0.id).map { $0 <= gap.floor } == true }
            if !reached, let cursor = page.nextCursor, cursor != gap.cursor {
                gaps[index].cursor = cursor
            } else {
                gaps.remove(at: index)
            }
        }
        forget()
    }

    /// A gap whose page could not be read waits behind the others, so it never holds them up.
    public mutating func postpone(_ gap: Gap) {
        if let index = gaps.firstIndex(of: gap) { gaps.append(gaps.remove(at: index)) }
    }

    /// Named replies to ask for next: on from the last one asked and round to the newest again, so that ones that
    /// cannot be read never hold up the rest.
    func lookups(_ limit: Int) -> [(id: Int64, sessionID: String)] {
        let newest = named.sorted { $0.key > $1.key }
        let start = lastAsked.flatMap { last in newest.firstIndex { $0.key < last } } ?? 0
        return (newest[start...] + newest[..<start]).prefix(limit).map { ($0.key, $0.value) }
    }

    mutating func asked(_ id: Int64) {
        lastAsked = id
    }

    /// History's answer for one named reply: counted as in a page, or no longer there.
    public mutating func found(_ id: Int64, in page: ChatHistoryPage) {
        count(page.messages.filter { $0.id == String(id) })
        named[id] = nil
        forget()
    }

    public mutating func show(_ ids: Set<Int64>) {
        seen.formUnion(ids)
        unread.subtract(ids)
        for id in ids { named[id] = nil }
        forget()
    }

    private mutating func count(_ messages: [ChatHistoryMessage]) {
        for message in messages where Self.isReply(message) {
            guard let id = Int64(message.id) else { continue }
            if !seen.contains(id), !isCounted(id), named[id] != nil || baseline.map({ id > $0 }) == true {
                unread.insert(id)
            }
            named[id] = nil
        }
    }

    /// A shown row is remembered only while a later read could count it: past the counted stretch, or among the newest
    /// from before the first read, which an alert could still name.
    private mutating func forget() {
        guard let baseline else {
            seen = Set(seen.sorted().suffix(200))
            return
        }
        let counted = countedThrough
        seen = Set(seen.filter { $0 <= baseline }.sorted().suffix(200)).union(seen.filter { $0 > counted })
        named = named.filter { !isCounted($0.key) }
    }

    /// Voice replies are heard in the call; a stopped or empty reply is nothing to read.
    private static func isReply(_ message: ChatHistoryMessage) -> Bool {
        message.channel == .chat && message.role == .jarvis && !message.interrupted
            && (!message.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                || !message.blocks.isEmpty || !message.attachments.isEmpty)
    }
}

/// A reply alert still in Notification Center.
public struct JarvisWaitingReply: Sendable {
    public let target: JarvisReplyNotificationTarget
    public let deliveredAt: Date

    public init(_ target: JarvisReplyNotificationTarget, deliveredAt: Date) {
        self.target = target
        self.deliveredAt = deliveredAt
    }
}

/// What the count reads from.
public struct JarvisChatHistorySource: Sendable {
    /// Up to `limit` messages before `before` of the unified History, or of one conversation when `sessionID` is given.
    /// Nil when it could not be read.
    let page: @MainActor @Sendable (_ limit: Int, _ before: String?, _ sessionID: String?) async -> ChatHistoryPage?
    /// The replies whose alerts still wait in Notification Center, asked once: at the first read, and after the update
    /// from build 459.
    let waitingAlerts: @MainActor @Sendable () async -> [JarvisWaitingReply]

    public init(
        page: @escaping @MainActor @Sendable (_ limit: Int, _ before: String?, _ sessionID: String?) async
            -> ChatHistoryPage?,
        waitingAlerts: @escaping @MainActor @Sendable () async -> [JarvisWaitingReply] = { [] }
    ) {
        self.page = page
        self.waitingAlerts = waitingAlerts
    }
}
