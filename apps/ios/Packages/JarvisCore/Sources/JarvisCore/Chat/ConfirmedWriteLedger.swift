import Foundation

/// The Calendar and Mail changes this signed-in session has seen confirmed, each counted once whether it arrived on a
/// reply stream, the activity feed or History, so the pages that keep them read again. Reads, refusals, unverified
/// writes, a delete that is only asked for and anything finished before the session count as nothing.
public struct ConfirmedWriteLedger: Sendable {
    public enum Area: String, CaseIterable, Sendable {
        case calendar, mail
    }

    /// Server and phone clocks may differ a little.
    private static let clockSlack: TimeInterval = 5
    /// `calendar_delete_event` and `mail_delete_draft` only ask; their confirm tools or an approval do the deleting.
    private static let mailWriteTools: Set<String> = [
        "mail_update_draft", "mail_archive", "mail_label", "mail_draft_reply", "mail_send", "mail_confirm_action",
    ]

    private let start: Date
    private var counted = Set<String>()

    public init(since start: Date) {
        self.start = start
    }

    public static func area(writtenBy tool: String) -> Area? {
        if ChatCalendarReceipt.writeTools.contains(tool) { return .calendar }
        return mailWriteTools.contains(tool) ? .mail : nil
    }

    /// A call seen live, on the reply stream or the activity feed, from Chat or Voice.
    public mutating func record(_ activity: ChatToolActivity) -> Area? {
        guard let area = Self.area(writtenBy: activity.toolName),
              Self.confirms(outcome: activity.outcome, unknown: activity.outcomeUnknown, status: activity.status),
              counted.insert(activity.activityId).inserted else { return nil }
        return area
    }

    /// The calls stored with History's replies, for writes whose live receipt was lost.
    public mutating func record(_ messages: [ChatHistoryMessage]) -> Set<Area> {
        var areas = Set<Area>()
        for message in messages {
            for call in message.toolCalls {
                guard let area = Self.area(writtenBy: call.tool),
                      Self.confirms(outcome: call.outcome, unknown: call.outcomeUnknown == true, status: call.status),
                      finished(call, saidAt: message.at),
                      counted.insert(call.activityId ?? "history-\(call.id)").inserted else { continue }
                areas.insert(area)
            }
        }
        return areas
    }

    /// An approved waiting change, which no tool call reports. An unknown kind may have been either.
    public mutating func recordApproval(_ kind: ConfirmationActionKind?, id: String) -> Set<Area> {
        let areas: Set<Area> = switch kind {
        case .calendarChange: [.calendar]
        case .delete, .sendMail: [.mail]
        case nil: [.calendar, .mail]
        default: []
        }
        return !areas.isEmpty && counted.insert("approval-\(id)").inserted ? areas : []
    }

    private static func confirms(outcome: ChatToolOutcome?, unknown: Bool, status: String?) -> Bool {
        // A partial batch has confirmed items even though the call failed as a whole.
        if status == "partial" { return true }
        return outcome == .ok && !unknown && status != "not_completed" && status != "opened_unverified"
    }

    private func finished(_ call: ChatHistoryToolCall, saidAt: String) -> Bool {
        let earliest = start.addingTimeInterval(-Self.clockSlack)
        if let milliseconds = call.endedAt ?? call.startedAt {
            return Date(timeIntervalSince1970: milliseconds / 1000) >= earliest
        }
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let date = formatter.date(from: saidAt) { return date >= earliest }
        formatter.formatOptions = [.withInternetDateTime]
        return formatter.date(from: saidAt).map { $0 >= earliest } ?? false
    }
}
