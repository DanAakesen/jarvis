import Foundation

/// Public activity metadata only; arguments, results and private tool errors never enter this view.
public struct ChatToolActivity: Decodable, Equatable, Sendable, Identifiable {
    public let activityId: String
    public let messageId: String
    public let toolName: String
    public let outcome: ChatToolOutcome?
    public private(set) var outcomeUnknown: Bool
    public private(set) var status: String?
    public private(set) var itemNames: [String] = []
    public private(set) var incomplete = false

    /// A replay can add receipt evidence but must never erase it or restart a finished call.
    public func merging(_ event: Self) -> Self {
        guard source == event.source, id == event.id, messageId == event.messageId, toolName == event.toolName else { return self }
        guard outcome != nil else { return event }
        guard event.outcome != nil else { return self }
        var merged = self
        merged.outcomeUnknown = outcomeUnknown || event.outcomeUnknown
        if status == nil || event.status == "partial" { merged.status = event.status }
        if merged.itemNames.isEmpty { merged.itemNames = event.itemNames }
        merged.incomplete = incomplete || event.incomplete
        return merged
    }
    public let source: String
    public var id: String { activityId }
    public var changesPersonalMemory: Bool {
        outcome == .ok && ["memory_remember", "memory_correct", "memory_forget"].contains(toolName)
    }

    private enum CodingKeys: String, CodingKey { case type, source, activityId, messageId, toolName, outcome, outcomeUnknown, status, itemNames, incomplete }

    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        let type = try values.decode(String.self, forKey: .type)
        let source = try values.decode(String.self, forKey: .source)
        activityId = try values.decode(String.self, forKey: .activityId)
        messageId = try values.decode(String.self, forKey: .messageId)
        toolName = try values.decode(String.self, forKey: .toolName)
        outcome = try values.decodeIfPresent(ChatToolOutcome.self, forKey: .outcome)
        outcomeUnknown = (try? values.decode(Bool.self, forKey: .outcomeUnknown)) == true
        status = try? values.decode(String.self, forKey: .status)
        if outcome == .ok || status == "partial" {
            itemNames = (try? values.decode([String].self, forKey: .itemNames)) ?? []
            incomplete = (try? values.decode(Bool.self, forKey: .incomplete)) == true
        }
        self.source = source
        guard ["chat", "voice"].contains(source),
              ["tool-call-started", "tool-call-finished"].contains(type),
              activityId.range(of: #"^[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$"#, options: .regularExpression) != nil,
              messageId.range(of: #"^[1-9][0-9]{0,18}$"#, options: .regularExpression) != nil,
              Int64(messageId) != nil,
              toolName.range(of: #"^[A-Za-z0-9_-]{1,64}$"#, options: .regularExpression) != nil,
              (type == "tool-call-finished") == (outcome != nil) else {
            throw DecodingError.dataCorrupted(.init(codingPath: decoder.codingPath, debugDescription: "Invalid chat tool activity"))
        }
    }
}
