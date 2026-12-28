/// The Watch's Chat rows, read on the iPhone. The service cuts a History page by size (#2913), so a few lines can take
/// more than one read. Only each row's id, role and short text are kept, so a page's blocks are released once read.
@MainActor
public enum WatchChatHistory {
    /// One History read, of the whole conversation or of the target's session.
    public typealias Read = @Sendable (_ limit: Int, _ before: String?) async throws -> ChatHistoryPage

    private static let recentRows = 6
    private static let targetContext = 3
    /// Older context is optional, so it is read at most twice, briefly, well inside the Watch's 25 s wait.
    private static let maximumContextReads = 2
    private static let contextReadTimeout: Duration = .seconds(5)

    /// The latest rows.
    public static func recent(isCurrent: @MainActor () -> Bool, read: @escaping Read) async throws -> [WatchHistoryMessage] {
        var (rows, cursor) = try await page(recentRows, nil, isCurrent: isCurrent, read: read)
        var reads = 0
        while rows.count < recentRows, reads < maximumContextReads, fits(rows), let before = cursor {
            guard let older = try await context(recentRows - rows.count, before, isCurrent: isCurrent, read: read)
            else { break }
            rows = older.rows + rows
            cursor = older.cursor
            reads += 1
        }
        return fitted(Array(rows.suffix(recentRows)), keeping: rows.suffix(recentRows).count - 1)
    }

    /// The target reply with up to three rows before it, and after it when they are among the latest. Empty when the
    /// session no longer holds it. An older target is read by its own cursor rather than paged to.
    public static func around(
        _ targetID: String, isCurrent: @MainActor () -> Bool, read: @escaping Read
    ) async throws -> [WatchHistoryMessage] {
        var (rows, cursor) = try await page(20, nil, isCurrent: isCurrent, read: read)
        if !rows.contains(where: { $0.id == targetID }) {
            guard cursor != nil, let oldest = rows.first.flatMap({ Int64($0.id) }), let wanted = Int64(targetID),
                  wanted < oldest, let past = StoredMessageID.cursorIncluding(targetID) else { return [] }
            (rows, cursor) = try await page(targetContext + 1, past, isCurrent: isCurrent, read: read)
        }
        guard var index = rows.firstIndex(where: { $0.id == targetID }) else { return [] }
        var reads = 0
        while index < targetContext, reads < maximumContextReads, fits(rows.prefix(index + targetContext + 1)),
              let before = cursor {
            guard let older = try await context(targetContext - index, before, isCurrent: isCurrent, read: read)
            else { break }
            rows = older.rows + rows
            cursor = older.cursor
            index += older.rows.count
            reads += 1
        }
        let start = max(0, index - targetContext)
        let window = Array(rows[start..<min(rows.count, index + targetContext + 1)])
        return fitted(window, keeping: index - start)
    }

    private static func page(
        _ limit: Int, _ before: String?, isCurrent: @MainActor () -> Bool, read: Read
    ) async throws -> (rows: [WatchHistoryMessage], cursor: String?) {
        let page = try await read(limit, before)
        try Task.checkCancellation()
        guard isCurrent() else { throw WatchFailure.signInRequired }
        let rows = ChatHistoryOrdering.ordered(page.messages).map {
            WatchHistoryMessage(id: $0.id, role: $0.role, text: $0.text)
        }
        return (rows, page.nextCursor)
    }

    /// Nil when the older rows could not be read in time; what is already there is still shown.
    private static func context(
        _ limit: Int, _ before: String, isCurrent: @MainActor () -> Bool, read: @escaping Read
    ) async throws -> (rows: [WatchHistoryMessage], cursor: String?)? {
        do {
            return try await page(limit, before, isCurrent: isCurrent) { limit, before in
                try await WatchDashboardReader.boundedRead(timeout: contextReadTimeout) {
                    try await read(limit, before)
                }
            }
        } catch {
            try Task.checkCancellation()
            guard isCurrent() else { throw WatchFailure.signInRequired }
            if let failure = error as? JarvisClientError, failure == .signInRequired || failure == .notOwner {
                throw failure
            }
            return nil
        }
    }

    private static func fits(_ rows: some Collection<WatchHistoryMessage>) -> Bool {
        (try? WatchCodec.encode(Array(rows)).count).map { $0 <= WatchLimits.payloadBytes } ?? false
    }

    /// Drops the rows farthest from the one to keep until the reply fits the Watch payload, then shortens that one.
    private static func fitted(_ rows: [WatchHistoryMessage], keeping index: Int) -> [WatchHistoryMessage] {
        var rows = rows
        var index = index
        while rows.count > 1, !fits(rows) {
            // On a tie what followed goes first, so the question before a reply stays.
            if index > rows.count - 1 - index {
                rows.removeFirst()
                index -= 1
            } else {
                rows.removeLast()
            }
        }
        if rows.count == 1, !fits(rows) {
            rows[0].text = WatchLimits.displayText(rows[0].text, maximumBytes: WatchLimits.payloadBytes / 8)
        }
        return rows
    }
}
