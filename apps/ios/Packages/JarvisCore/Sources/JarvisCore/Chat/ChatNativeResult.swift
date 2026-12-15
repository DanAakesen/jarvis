import Foundation

/// Optional server-attached native navigation/context link for a confirmed Chat block (including archived Voice
/// `voice-window` blocks). Carries only verified identities or scopes — never executable instructions and never echoed
/// back to the model.
public struct ChatNativeResult: Equatable, Hashable, Sendable, Identifiable {
    public static let supportedVersion = 1
    public static let maximumCount = 8
    public static let maximumCalendarEvents = 50

    public enum Kind: String, Codable, Equatable, Hashable, Sendable {
        case task
        case calendar
        case training
        case cost
    }

    public struct TaskLink: Equatable, Hashable, Sendable {
        public let taskId: String
        public let taskVersion: String
        public let done: Bool

        public init?(taskId: String, taskVersion: String, done: Bool) {
            guard ChatNativeResult.isLowercaseHex64(taskId),
                  ChatNativeResult.isLowercaseHex64(taskVersion) else { return nil }
            self.taskId = taskId
            self.taskVersion = taskVersion
            self.done = done
        }

        /// The fresh Vault task state the client must fetch before offering any write action.
        public var freshQueryState: VaultTaskState { done ? .done : .open }

        /// Requires exact id, version and completion state on a fresh `/vault/tasks` read — never guesses by title or path.
        public func verifiedMatch(in tasks: [VaultTask]) -> VaultTask? {
            tasks.first { $0.id == taskId && $0.version == taskVersion && $0.done == done }
        }
    }

    public struct CalendarEventLink: Equatable, Hashable, Sendable, Identifiable {
        public let eventId: String
        public let calendarId: String
        public let readOnly: Bool

        public var id: String { "\(calendarId)::\(eventId)" }

        public init?(eventId: String, calendarId: String, readOnly: Bool) {
            guard ChatNativeResult.isExactIdentifier(eventId),
                  ChatNativeResult.isExactIdentifier(calendarId) else { return nil }
            self.eventId = eventId
            self.calendarId = calendarId
            self.readOnly = readOnly
        }

        /// Confirms a freshly fetched event still belongs to this exact `(eventId, calendarId)` identity.
        public func matches(_ entry: JarvisTodayCalendarEntry) -> Bool {
            entry.id == eventId && (entry.calendarId == nil || entry.calendarId == calendarId)
        }

        /// Any read-only signal (server link, fresh event, or calendar metadata) locks editing.
        public func effectiveReadOnly(entry: JarvisTodayCalendarEntry, calendar: JarvisCalendarInfo?) -> Bool {
            readOnly || entry.readOnly == true || calendar?.isReadOnly == true
        }
    }

    public struct CalendarLink: Equatable, Hashable, Sendable {
        public let events: [CalendarEventLink]

        public init?(events: [CalendarEventLink]) {
            guard !events.isEmpty, events.count <= ChatNativeResult.maximumCalendarEvents else { return nil }
            var order: [String] = []
            var byKey: [String: CalendarEventLink] = [:]
            for event in events {
                if let existing = byKey[event.id] {
                    if !existing.readOnly, event.readOnly,
                       let merged = CalendarEventLink(eventId: event.eventId, calendarId: event.calendarId, readOnly: true) {
                        byKey[event.id] = merged
                    }
                } else {
                    order.append(event.id)
                    byKey[event.id] = event
                }
            }
            let deduped = order.compactMap { byKey[$0] }
            guard !deduped.isEmpty else { return nil }
            self.events = deduped
        }
    }

    public struct TrainingLink: Equatable, Hashable, Sendable {
        public let startDate: String
        public let endDate: String

        public init?(startDate: String, endDate: String) {
            guard JarvisHealthPeriod(startDate: startDate, endDate: endDate) != nil else { return nil }
            self.startDate = startDate
            self.endDate = endDate
        }

        public var period: JarvisHealthPeriod? {
            JarvisHealthPeriod(startDate: startDate, endDate: endDate)
        }
    }

    public enum CostSource: String, Codable, Equatable, Hashable, Sendable {
        case usage
        case azure
    }

    public struct CostLink: Equatable, Hashable, Sendable {
        public let source: CostSource
        public let period: JarvisUsagePeriod

        public init?(source: CostSource, period: JarvisUsagePeriod) {
            switch source {
            case .usage:
                self.source = source
                self.period = period
            case .azure:
                guard JarvisUsageClient.azurePeriods.contains(period) else { return nil }
                self.source = source
                self.period = period
            }
        }

        public init?(source: CostSource, rawPeriod: String) {
            guard let period = JarvisUsagePeriod(rawValue: rawPeriod) else { return nil }
            self.init(source: source, period: period)
        }

        /// Period options valid strictly for this cost source.
        public var allowedPeriods: [JarvisUsagePeriod] {
            switch source {
            case .usage: [.today, .sevenDays, .thirtyDays, .currentMonth, .lastMonth, .ninetyDays, .all]
            case .azure: JarvisUsageClient.azurePeriods
            }
        }
    }

    public enum Payload: Equatable, Hashable, Sendable {
        case task(TaskLink)
        case calendar(CalendarLink)
        case training(TrainingLink)
        case cost(CostLink)
    }

    public let version: Int
    public let blockId: String
    public let payload: Payload

    public var id: String { blockId }

    public var kind: Kind {
        switch payload {
        case .task: .task
        case .calendar: .calendar
        case .training: .training
        case .cost: .cost
        }
    }

    public init?(version: Int = ChatNativeResult.supportedVersion, blockId: String, payload: Payload) {
        guard version == Self.supportedVersion, Self.parsedUUID(blockId) != nil else { return nil }
        self.version = version
        self.blockId = blockId
        self.payload = payload
    }

    private func rebound(toBlockId blockId: String) -> ChatNativeResult {
        ChatNativeResult(validatedVersion: version, blockId: blockId, payload: payload)
    }

    private init(validatedVersion: Int, blockId: String, payload: Payload) {
        self.version = validatedVersion
        self.blockId = blockId
        self.payload = payload
    }

    // MARK: Validation helpers

    static func parsedUUID(_ value: String) -> UUID? {
        guard value.trimmingCharacters(in: .whitespacesAndNewlines) == value else { return nil }
        return UUID(uuidString: value)
    }

    static func isLowercaseHex64(_ value: String) -> Bool {
        let scalars = value.unicodeScalars
        guard scalars.count == 64 else { return false }
        for scalar in scalars {
            let v = scalar.value
            let isDigit = v >= 48 && v <= 57 // 0-9
            let isLowerHex = v >= 97 && v <= 102 // a-f
            guard isDigit || isLowerHex else { return false }
        }
        return true
    }

    static func isExactIdentifier(_ value: String) -> Bool {
        guard !value.isEmpty, value.count <= 512,
              value.trimmingCharacters(in: .whitespacesAndNewlines) == value else { return false }
        return !value.unicodeScalars.contains { $0.value < 0x20 || $0.value == 0x7F }
    }

    /// Only confirmed same-message `view`, `chart`, or archived `voice-window` blocks with valid UUIDs are eligible.
    /// Sandboxed HTML apps, image views/artifacts, and unsupported blocks are excluded from native actions.
    public static func isEligibleTargetBlock(_ block: ChatBlock) -> Bool {
        guard block.type == "view" || block.type == "chart" || block.type == "voice-window" else { return false }
        guard parsedUUID(block.id) != nil else { return false }
        switch block.content {
        case .chart:
            return true
        case .view(let view):
            switch view {
            case .htmlApp, .image, .unsupportedVersion, .unknown:
                return false
            case .table, .list, .detail, .map, .text, .timeline, .chart, .taskCard, .status, .knowledgeGraph, .code:
                return true
            }
        case .imageArtifact, .forecast, .unsupported:
            return false
        }
    }
}

extension ChatNativeResult: Codable {
    fileprivate enum Keys: String, CodingKey {
        case version, blockId, kind
        case taskId, taskVersion, done
        case events
        case startDate, endDate
        case source, period
    }

    private struct RawCalendarEvent: Codable {
        let eventId: String
        let calendarId: String
        let readOnly: Bool
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: Keys.self)
        try self.init(from: container)
    }

    fileprivate init(from container: KeyedDecodingContainer<Keys>) throws {
        let version = try container.decode(Int.self, forKey: .version)
        guard version == Self.supportedVersion else {
            throw DecodingError.dataCorruptedError(forKey: .version, in: container, debugDescription: "Unsupported nativeResult version")
        }
        let blockId = try container.decode(String.self, forKey: .blockId)
        guard Self.parsedUUID(blockId) != nil else {
            throw DecodingError.dataCorruptedError(forKey: .blockId, in: container, debugDescription: "Invalid nativeResult blockId UUID")
        }
        let rawKind = try container.decode(String.self, forKey: .kind)
        guard let kind = Kind(rawValue: rawKind) else {
            throw DecodingError.dataCorruptedError(forKey: .kind, in: container, debugDescription: "Unsupported nativeResult kind")
        }
        let payload: Payload
        switch kind {
        case .task:
            let taskId = try container.decode(String.self, forKey: .taskId)
            let taskVersion = try container.decode(String.self, forKey: .taskVersion)
            let done = try container.decode(Bool.self, forKey: .done)
            guard let link = TaskLink(taskId: taskId, taskVersion: taskVersion, done: done) else {
                throw DecodingError.dataCorruptedError(forKey: .taskId, in: container, debugDescription: "Invalid task identity")
            }
            payload = .task(link)
        case .calendar:
            let rawEvents = try container.decode([RawCalendarEvent].self, forKey: .events)
            guard !rawEvents.isEmpty, rawEvents.count <= Self.maximumCalendarEvents else {
                throw DecodingError.dataCorruptedError(forKey: .events, in: container, debugDescription: "Invalid calendar event count")
            }
            var validated: [CalendarEventLink] = []
            validated.reserveCapacity(rawEvents.count)
            for item in rawEvents {
                guard let link = CalendarEventLink(eventId: item.eventId, calendarId: item.calendarId, readOnly: item.readOnly) else {
                    throw DecodingError.dataCorruptedError(forKey: .events, in: container, debugDescription: "Invalid calendar event identity")
                }
                validated.append(link)
            }
            guard let link = CalendarLink(events: validated) else {
                throw DecodingError.dataCorruptedError(forKey: .events, in: container, debugDescription: "Empty calendar links")
            }
            payload = .calendar(link)
        case .training:
            let startDate = try container.decode(String.self, forKey: .startDate)
            let endDate = try container.decode(String.self, forKey: .endDate)
            guard let link = TrainingLink(startDate: startDate, endDate: endDate) else {
                throw DecodingError.dataCorruptedError(forKey: .startDate, in: container, debugDescription: "Invalid training range")
            }
            payload = .training(link)
        case .cost:
            let rawSource = try container.decode(String.self, forKey: .source)
            let rawPeriod = try container.decode(String.self, forKey: .period)
            guard let source = CostSource(rawValue: rawSource),
                  let link = CostLink(source: source, rawPeriod: rawPeriod) else {
                throw DecodingError.dataCorruptedError(forKey: .period, in: container, debugDescription: "Invalid cost source or period")
            }
            payload = .cost(link)
        }
        self.version = version
        self.blockId = blockId
        self.payload = payload
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: Keys.self)
        try container.encode(version, forKey: .version)
        try container.encode(blockId, forKey: .blockId)
        try container.encode(kind.rawValue, forKey: .kind)
        switch payload {
        case .task(let link):
            try container.encode(link.taskId, forKey: .taskId)
            try container.encode(link.taskVersion, forKey: .taskVersion)
            try container.encode(link.done, forKey: .done)
        case .calendar(let link):
            let raw = link.events.map { RawCalendarEvent(eventId: $0.eventId, calendarId: $0.calendarId, readOnly: $0.readOnly) }
            try container.encode(raw, forKey: .events)
        case .training(let link):
            try container.encode(link.startDate, forKey: .startDate)
            try container.encode(link.endDate, forKey: .endDate)
        case .cost(let link):
            try container.encode(link.source.rawValue, forKey: .source)
            try container.encode(link.period.rawValue, forKey: .period)
        }
    }
}

extension ChatNativeResult {
    private struct RawEntry: Decodable {
        let result: ChatNativeResult?
        let rawBlockUUID: UUID?

        init(from decoder: Decoder) throws {
            guard let container = try? decoder.container(keyedBy: Keys.self) else {
                self.rawBlockUUID = nil
                self.result = nil
                return
            }
            if let rawId = try? container.decode(String.self, forKey: .blockId) {
                self.rawBlockUUID = ChatNativeResult.parsedUUID(rawId)
            } else {
                self.rawBlockUUID = nil
            }
            self.result = try? ChatNativeResult(from: container)
        }
    }

    /// Lossily reads optional `nativeResults` for an authenticated Jarvis message: drops oversized arrays (>8),
    /// unsupported/malformed/unmatched entries, links to duplicated or ineligible blocks (including HTML/image
    /// artifacts), and all competing entries for the same block UUID while keeping unrelated valid links.
    static func decodeLossy<Key: CodingKey>(
        from container: KeyedDecodingContainer<Key>,
        forKey key: Key,
        role: ConversationRole,
        blocks: [ChatBlock]
    ) -> [ChatNativeResult] {
        guard role == .jarvis else { return [] }
        var blockUUIDCounts: [UUID: Int] = [:]
        for block in blocks {
            if let uuid = parsedUUID(block.id) {
                blockUUIDCounts[uuid, default: 0] += 1
            }
        }
        var eligibleByUUID: [UUID: String] = [:]
        for block in blocks where isEligibleTargetBlock(block) {
            if let uuid = parsedUUID(block.id), blockUUIDCounts[uuid] == 1 {
                eligibleByUUID[uuid] = block.id
            }
        }
        guard !eligibleByUUID.isEmpty,
              var list = try? container.nestedUnkeyedContainer(forKey: key) else { return [] }
        if let count = list.count, count > maximumCount { return [] }

        var rawEntries: [RawEntry] = []
        rawEntries.reserveCapacity(min(list.count ?? maximumCount, maximumCount))
        var entryUUIDCounts: [UUID: Int] = [:]
        var rawCount = 0

        while !list.isAtEnd {
            rawCount += 1
            if rawCount > maximumCount { return [] }
            let entry: RawEntry?
            do {
                entry = try list.decodeIfPresent(RawEntry.self)
            } catch {
                return []
            }
            if let entry {
                if let uuid = entry.rawBlockUUID {
                    entryUUIDCounts[uuid, default: 0] += 1
                }
                rawEntries.append(entry)
            }
        }

        var results: [ChatNativeResult] = []
        results.reserveCapacity(rawEntries.count)
        for entry in rawEntries {
            guard let item = entry.result,
                  let uuid = entry.rawBlockUUID,
                  entryUUIDCounts[uuid] == 1,
                  let targetBlockId = eligibleByUUID[uuid] else { continue }
            results.append(item.rebound(toBlockId: targetBlockId))
        }
        return results
    }
}
