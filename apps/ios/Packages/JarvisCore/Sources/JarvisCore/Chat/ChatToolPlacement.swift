import Foundation

/// Storage associates tool calls with the request. Presentation associates them with
/// the answer to that turn. An ambiguous reply never consumes a request.
public struct ChatToolPlacement: Sendable {
    public struct Message: Sendable {
        public let id: String
        public let sessionID: String
        public let channel: ConversationChannel
        public let role: ConversationRole
        public let tools: [ChatHistoryToolCall]
        public let interrupted: Bool
        public let sourceTurnID: String?
        public let replyToTurnID: String?

        public init(id: String, sessionID: String, channel: ConversationChannel,
                    role: ConversationRole, tools: [ChatHistoryToolCall], interrupted: Bool = false,
                    sourceTurnID: String? = nil, replyToTurnID: String? = nil) {
            self.id = id
            self.sessionID = sessionID
            self.channel = channel
            self.role = role
            self.tools = tools
            self.interrupted = interrupted
            self.sourceTurnID = sourceTurnID
            self.replyToTurnID = replyToTurnID
        }
    }

    public private(set) var replies: [String: [ChatHistoryToolCall]] = [:]
    /// Unanswered requests retain a separate assistant activity group, not a user attachment.
    public private(set) var unanswered: [String: [ChatHistoryToolCall]] = [:]

    public init(messages: [Message]) {
        var pending: [String: [Message]] = [:]
        var latest: [String: String] = [:]
        let linked = Set(messages.compactMap(\.replyToTurnID))
        for message in messages {
            let stream = "\(message.channel.rawValue):\(message.sessionID)"
            if message.role == .dan {
                latest[stream] = message.id
                pending[stream, default: []].append(message)
                continue
            }
            var tools: [ChatHistoryToolCall] = []
            if !message.interrupted, let requests = pending[stream] {
                pending[stream] = requests.filter { request in
                    let root = request.sourceTurnID ?? request.id
                    let legacy = message.channel == .chat && requests.count == 1 &&
                        latest[stream] == request.id && request.sourceTurnID == nil && !linked.contains(root)
                    guard message.replyToTurnID.map({ $0 == root }) ?? legacy else { return true }
                    tools.append(contentsOf: request.tools)
                    return false
                }
            }
            tools.append(contentsOf: message.tools)
            if !tools.isEmpty { replies[message.id] = Self.reconciled(tools) }
        }
        for requests in pending.values {
            let groups = Dictionary(grouping: requests) { $0.sourceTurnID ?? $0.id }
            for group in groups.values {
                let tools = Self.reconciled(group.flatMap(\.tools))
                if let first = group.first, !tools.isEmpty { unanswered[first.id] = tools }
            }
        }
    }

    /// Reconcile within a single request. A UUID and a database ID can name the same
    /// attempt. Reserve exact matches first and consume each stored attempt only once.
    public static func reconciled(_ stored: [ChatHistoryToolCall], previous: [ChatHistoryToolCall] = [],
                                  live: [ChatToolActivity] = []) -> [ChatHistoryToolCall] {
        var calls: [ChatHistoryToolCall] = []
        var indices: [String: Int] = [:]
        func refine(_ index: Int, unknown: Bool, status: String?) {
            if unknown { calls[index].outcomeUnknown = true }
            if status == "partial" || (calls[index].status == nil && status == "not_completed") {
                calls[index].status = status
            }
        }
        for call in stored {
            let identity = call.activityId ?? call.id
            if let index = indices[identity] {
                refine(index, unknown: call.outcomeUnknown == true, status: call.status)
            } else {
                indices[identity] = calls.count
                calls.append(call)
            }
        }
        for call in previous {
            if let index = indices[call.activityId ?? call.id], calls[index].tool == call.tool {
                if calls[index].itemNames == nil { calls[index].itemNames = call.itemNames }
                if call.incomplete == true { calls[index].incomplete = true }
                refine(index, unknown: call.outcomeUnknown == true, status: call.status)
            }
        }
        guard !calls.isEmpty && !live.isEmpty else { return calls }
        var matched = Set<Int>()
        var remaining: [ChatToolActivity] = []
        var seen = Set<String>()
        let events = Dictionary(live.map { ($0.id, $0) }, uniquingKeysWith: { $0.merging($1) })
        for item in live where seen.insert(item.id).inserted {
            guard let event = events[item.id], event.outcome != nil else { continue }
            if let index = indices[event.id], calls[index].tool == event.toolName {
                matched.insert(index)
                if calls[index].itemNames == nil && !event.itemNames.isEmpty { calls[index].itemNames = event.itemNames }
                if event.incomplete { calls[index].incomplete = true }
                refine(index, unknown: event.outcomeUnknown, status: event.status)
            } else { remaining.append(event) }
        }
        for exact in [true, false] {
            remaining = remaining.filter { event in
                guard let index = calls.indices.first(where: { i in
                    let call = calls[i]
                    return call.activityId == nil && !matched.contains(i) && call.tool == event.toolName && call.outcome == event.outcome &&
                        (!exact || ((call.outcomeUnknown == true) == event.outcomeUnknown && call.status == event.status))
                }) else { return true }
                matched.insert(index)
                refine(index, unknown: event.outcomeUnknown, status: event.status)
                return false
            }
        }
        return calls
    }
}
