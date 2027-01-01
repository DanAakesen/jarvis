import Foundation

/// Jarvis's Chat replies Dan has not read (#2992). The server keeps no read mark, so this iPhone does: every message up
/// to `seenThrough` is read. The first History read draws that line, so years of History never count.
public struct JarvisChatUnread: Codable, Equatable, Sendable {
    public private(set) var seenThrough: Int64?
    public private(set) var unread: Set<Int64> = []

    public init() {}

    /// Nil until History has been read.
    public var count: Int? { seenThrough == nil ? nil : unread.count }

    /// Whether this message is already counted or read.
    public func knows(_ id: Int64) -> Bool {
        unread.contains(id) || seenThrough.map { id <= $0 } == true
    }

    /// The latest page of the unified History, never an older one. `arrived` is a reply an alert named: before the
    /// first read it keeps that reply, and what followed it, from being taken as already seen.
    public mutating func observe(_ page: ChatHistoryPage, arrived: String? = nil) {
        let replies = Set(page.messages.filter(Self.isReply).compactMap { Int64($0.id) })
        let named = arrived.flatMap(Int64.init).flatMap { replies.contains($0) ? $0 : nil }
        var line = seenThrough ?? named.map { $0 - 1 } ?? page.messages.compactMap { Int64($0.id) }.max() ?? 0
        // Dan wrote after them, here or on another device, so he has seen what came before.
        for message in page.messages where message.channel == .chat && message.role == .dan {
            line = max(line, Int64(message.id) ?? line)
        }
        unread.formUnion(replies)
        read(through: line)
    }

    public mutating func read(through id: Int64) {
        let line = max(seenThrough ?? id, id)
        seenThrough = line
        unread = unread.filter { $0 > line }
    }

    /// Voice replies are heard in the call; a stopped or empty reply is nothing to read.
    private static func isReply(_ message: ChatHistoryMessage) -> Bool {
        message.channel == .chat && message.role == .jarvis && !message.interrupted
            && (!message.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                || !message.blocks.isEmpty || !message.attachments.isEmpty)
    }
}
