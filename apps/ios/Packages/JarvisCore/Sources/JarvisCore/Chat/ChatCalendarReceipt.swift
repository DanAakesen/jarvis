import Foundation

/// The list a server attaches after a calendar write holds nothing but words, so Chat never draws it as a panel
/// (#2876). Under a reply that saw the write succeed only the action to open the events is left; anywhere else the
/// list is the only account of the write, so its lines stay as ordinary text.
public struct ChatCalendarReceipt: Equatable, Sendable {
    public let result: ChatNativeResult
    public let items: [GeneratedListItem]

    /// Nil for every other block: a schedule Dan asked to see, a partial list, or one with something to act on.
    public init?(block: ChatBlock, result: ChatNativeResult?) {
        guard let result, case .calendar(let link) = result.payload, !block.source.isPartial,
              case .view(.list(let list)) = block.content, list.source.status == .complete,
              list.actions?.isEmpty ?? true, list.data.items.count == link.events.count,
              list.data.items.allSatisfy({ $0.action == nil && $0.details?.isEmpty ?? true }) else { return nil }
        self.result = result
        items = list.data.items
    }

    /// The button's own name among one message's writes; nil keeps "Open event". Writes with the same title also carry
    /// the start the server wrote, so their buttons differ.
    public func name(among receipts: [ChatCalendarReceipt]) -> String? {
        guard receipts.count > 1, items.count == 1, let item = items.first else { return nil }
        let twins = receipts.filter {
            $0.items.count == 1 && $0.items[0].title.localizedCaseInsensitiveCompare(item.title) == .orderedSame
        }
        guard twins.count > 1, let start = Self.start(of: item) else { return item.title }
        return "\(item.title) · \(start)"
    }

    /// True when `reply` is a finished answer of its own that reports a confirmed write. A saved Voice window only
    /// repeats its block's title, a cut-off reply may not have said it, and reads or uncertain writes prove nothing.
    /// `liveWrite` (`confirmsWrite`) stands in only until History has stored the turn's tool calls.
    public static func isSaid(by reply: String, interrupted: Bool, tools: [ChatHistoryToolCall], liveWrite: Bool = false,
                              block: ChatBlock) -> Bool {
        let words = reply.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !interrupted, !words.isEmpty, words.localizedCaseInsensitiveCompare(block.title) != .orderedSame else {
            return false
        }
        let stored = tools.filter { writeTools.contains($0.tool) }
        guard !stored.isEmpty else { return liveWrite }
        return confirms(stored.map {
            ChatToolStatus(outcome: $0.outcome, outcomeUnknown: $0.outcomeUnknown == true, status: $0.status)
        })
    }

    /// True when the live stream saw a calendar write of exactly this turn succeed and none left in doubt. `turnID` is
    /// the message the reply answers; `steeringIDs` are the messages added to that same turn.
    public static func confirmsWrite(turnID: String?, steeringIDs: Set<String> = [], live: [ChatToolActivity]) -> Bool {
        guard let turnID else { return false }
        let messageIDs = steeringIDs.union([turnID])
        let writes = live.filter {
            $0.source == "chat" && messageIDs.contains($0.messageId) && writeTools.contains($0.toolName)
        }
        return confirms(writes.map {
            ChatToolStatus(outcome: $0.outcome, outcomeUnknown: $0.outcomeUnknown, status: $0.status)
        })
    }

    private static func confirms(_ writes: [ChatToolStatus]) -> Bool {
        writes.contains(.succeeded) &&
            !writes.contains { [.running, .unconfirmed, .partial, .partialUnknown].contains($0) }
    }

    /// The start of the server's "start – end · place" line; a bare ISO day is written out.
    private static func start(of item: GeneratedListItem) -> String? {
        guard let line = item.description else { return nil }
        let cut = [" – ", " (", " · "].compactMap { line.range(of: $0)?.lowerBound }.min() ?? line.endIndex
        let start = String(line[..<cut])
        guard !start.isEmpty else { return nil }
        guard let day = ChatNativeResult.utcDateMilliseconds(start) else { return start }
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = TimeZone(identifier: "UTC")
        formatter.dateFormat = "d MMMM yyyy"
        return formatter.string(from: Date(timeIntervalSince1970: day / 1000))
    }

    private static let writeTools: Set<String> = [
        "calendar_create_event", "calendar_create_events", "calendar_update_event", "calendar_move_event",
        "calendar_add_travel_buffer", "calendar_confirm_change",
    ]
}
