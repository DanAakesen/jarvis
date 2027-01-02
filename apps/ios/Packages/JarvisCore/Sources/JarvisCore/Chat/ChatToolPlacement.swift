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
        public let isLiveSpeech: Bool

        public init(id: String, sessionID: String, channel: ConversationChannel,
                    role: ConversationRole, tools: [ChatHistoryToolCall], interrupted: Bool = false,
                    sourceTurnID: String? = nil, replyToTurnID: String? = nil, isLiveSpeech: Bool = false) {
            self.id = id
            self.sessionID = sessionID
            self.channel = channel
            self.role = role
            self.tools = tools
            self.interrupted = interrupted
            self.sourceTurnID = sourceTurnID
            self.replyToTurnID = replyToTurnID
            self.isLiveSpeech = isLiveSpeech
        }
    }

    public private(set) var replies: [String: [ChatHistoryToolCall]] = [:]
    /// Unanswered requests retain a separate assistant activity group, not a user attachment.
    public private(set) var unanswered: [String: [ChatHistoryToolCall]] = [:]
    /// Live speech shown as secondary, because its exchange has a written reply (`saidAloud(in:)`).
    public private(set) var saidAloud: Set<String> = []

    /// Only the latest open spoken turn in each call can own live sources.
    private var spoken: [String: [Message]] = [:]
    private var latestVoiceSession: String?

    /// With no local call, the header follows the newest question across both channels.
    public func spokenWork(sessionID: String?, events: [ChatToolActivity],
                           starts: [String: Date] = [:], ends: [String: Date] = [:]) -> SynapseTurn {
        guard let session = sessionID ?? latestVoiceSession, let questions = spoken[session] else { return SynapseTurn() }
        let ids = Set(questions.map(\.id))
        let stored = questions.flatMap(\.tools).map { SynapseStep(saved: $0) }
        let recorded = Set(stored.map(\.id))
        let observed = events.filter {
            $0.source == "voice" && ids.contains($0.messageId) && !recorded.contains($0.id)
        }.map { SynapseStep(live: $0, started: starts[$0.id], finished: ends[$0.id]) }
        let turn = SynapseTurn(steps: stored + observed)
        // Saved results remain in the transcript. Only an observed open step makes idle Chat busy.
        return sessionID == nil && turn.current == nil ? SynapseTurn() : turn
    }

    public init(messages: [Message]) {
        saidAloud = Self.saidAloud(in: messages)
        var pending: [String: [Message]] = [:]
        var latest: [String: String] = [:]
        var interrupted: [String: Set<String>] = [:]
        let linked = Set(messages.compactMap(\.replyToTurnID))
        for message in messages {
            let stream = "\(message.channel.rawValue):\(message.sessionID)"
            if message.role == .dan {
                latestVoiceSession = message.channel == .voice ? message.sessionID : nil
                latest[stream] = message.id
                pending[stream, default: []].append(message)
                continue
            }
            if message.interrupted, let root = message.replyToTurnID {
                interrupted[stream, default: []].insert(root)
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
        for (stream, requests) in pending {
            let groups = Dictionary(grouping: requests) { $0.sourceTurnID ?? $0.id }
            if let last = requests.last, last.channel == .voice, last.id == latest[stream] {
                let root = last.sourceTurnID ?? last.id
                if interrupted[stream]?.contains(root) != true { spoken[last.sessionID] = groups[root] }
            }
            for group in groups.values {
                let tools = Self.reconciled(group.flatMap(\.tools))
                if let first = group.first, !tools.isEmpty { unanswered[first.id] = tools }
            }
        }
    }

    /// Live speech is anchored to the nearest earlier non-speech row of its call, in message order. Beside Dan's
    /// question it is secondary once that question has a written reply; after a reply, only while no newer question
    /// came between. Speech after an unlinked message, or with nothing before it, stands on its own. Ids and stored
    /// links only, never words or times.
    private static func saidAloud(in messages: [Message]) -> Set<String> {
        var result = Set<String>()
        for call in Dictionary(grouping: messages.filter { $0.channel == .voice }, by: \.sessionID).values {
            let ordered = call.sorted { (UInt64($0.id) ?? .max, $0.id) < (UInt64($1.id) ?? .max, $1.id) }
            let answered = Set(ordered.filter { $0.role == .jarvis && !$0.isLiveSpeech }.compactMap(\.replyToTurnID))
            var anchor: Message?
            var question: String?
            for message in ordered {
                if message.role == .jarvis && message.isLiveSpeech {
                    guard let anchor else { continue }
                    if anchor.role == .dan {
                        if answered.contains(anchor.sourceTurnID ?? anchor.id) { result.insert(message.id) }
                    } else if let reply = anchor.replyToTurnID, question == nil || question == reply {
                        result.insert(message.id)
                    }
                } else {
                    anchor = message
                    if message.role == .dan { question = message.sourceTurnID ?? message.id }
                }
            }
        }
        return result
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
