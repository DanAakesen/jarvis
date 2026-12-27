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

    /// True when `reply` is a finished answer of its own that reports a confirmed write. A saved Voice window only
    /// repeats its block's title, a cut-off reply may not have said it, and reads or uncertain writes prove nothing.
    public static func isSaid(by reply: String, interrupted: Bool, tools: [ChatHistoryToolCall], block: ChatBlock) -> Bool {
        let words = reply.trimmingCharacters(in: .whitespacesAndNewlines)
        return !interrupted && !words.isEmpty && words.localizedCaseInsensitiveCompare(block.title) != .orderedSame &&
            tools.contains { call in
                writeTools.contains(call.tool) && ChatToolStatus(
                    outcome: call.outcome, outcomeUnknown: call.outcomeUnknown == true, status: call.status
                ) == .succeeded
            }
    }

    private static let writeTools: Set<String> = [
        "calendar_create_event", "calendar_create_events", "calendar_update_event", "calendar_move_event",
        "calendar_add_travel_buffer", "calendar_confirm_change",
    ]
}
