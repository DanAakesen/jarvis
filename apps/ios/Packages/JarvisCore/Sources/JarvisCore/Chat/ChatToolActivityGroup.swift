import Foundation

/// Presentation only: distinct attempts remain distinct, while adjacent calls to
/// the same tool share a disclosure row. Never expose arguments or private errors.
public struct ChatToolActivityGroup: Equatable, Sendable, Identifiable {
    public struct Call: Equatable, Sendable, Identifiable {
        public let id: String
        public let toolName: String
        public let outcome: ChatToolOutcome?
        public let status: ChatToolStatus
        public fileprivate(set) var receipt: String?
        public var kind: ChatToolKind { ChatToolKind(toolName: toolName) }
    }

    public var id: String { calls[0].id }
    public var toolName: String { calls[0].toolName }
    public private(set) var calls: [Call]
    public var kind: ChatToolKind { ChatToolKind(toolName: toolName) }

    /// Keep a partial or unconfirmed result visible even alongside definite failures.
    public var status: ChatToolStatus {
        let statuses = calls.map(\.status)
        if statuses.contains(.running) { return .running }
        // Separate calls can supply each half of "Partially completed · Some unconfirmed".
        if statuses.contains(.partial) && statuses.contains(.unconfirmed) { return .partialUnknown }
        for status in [ChatToolStatus.partialUnknown, .partial, .unconfirmed, .failed, .refused] where statuses.contains(status) { return status }
        return .succeeded
    }

    public static func grouping(_ activity: [ChatToolActivity]) -> [Self] {
        group(activity.map { Call(id: $0.id, toolName: $0.toolName, outcome: $0.outcome,
                                  status: .init(outcome: $0.outcome, outcomeUnknown: $0.outcomeUnknown, status: $0.status)) })
    }

    public static func grouping(_ history: [ChatHistoryToolCall]) -> [Self] {
        group(history.map { saved in
            let step = SynapseStep(saved: saved)
            return Call(id: saved.id, toolName: saved.tool, outcome: saved.outcome, status: step.status,
                        receipt: saved.tool == "draft_message" && saved.outcome == .ok ? step.note : nil)
        })
    }

    private static func group(_ events: [Call]) -> [Self] {
        var calls: [Call] = []
        var indices: [String: Int] = [:]
        for event in events {
            if let index = indices[event.id] {
                // A replayed start must not turn a completed call back into Running.
                let previous = calls[index].status
                if (previous == .partial && event.status == .unconfirmed) ||
                    (previous == .unconfirmed && event.status == .partial) {
                    calls[index] = Call(id: event.id, toolName: event.toolName, outcome: event.outcome, status: .partialUnknown)
                } else if previous == .running || event.status == .partialUnknown ||
                            (previous != .partialUnknown && (event.status == .partial || event.status == .unconfirmed)) {
                    calls[index] = event
                }
            } else {
                indices[event.id] = calls.count
                calls.append(event)
            }
        }
        var groups: [Self] = []
        for call in calls {
            if groups.last?.toolName == call.toolName && call.receipt == nil && groups.last?.calls.last?.receipt == nil {
                groups[groups.count - 1].calls.append(call)
            } else {
                groups.append(Self(calls: [call]))
            }
        }
        return groups
    }
}
