import Foundation

/// A piece of what was said in a Live call, from a transcript event on the provider's data channel. Live has no
/// turn-done event: fragments arrive in delivery order, each placed on the provider session's timeline.
public struct LiveTranscriptFragment: Equatable, Sendable {
    private static let maximumEventBytes = 65_536

    public let speaker: ConversationRole
    public let delta: String
    public let eventID: String?
    public let startMs: Double?
    public let endMs: Double?

    public init(
        speaker: ConversationRole, delta: String, eventID: String? = nil, startMs: Double? = nil, endMs: Double? = nil
    ) {
        self.speaker = speaker
        self.delta = delta
        self.eventID = eventID
        self.startMs = startMs
        self.endMs = endMs
    }

    /// Nil for every event that is not transcript text.
    public static func decode(_ data: Data) -> LiveTranscriptFragment? {
        guard data.count <= maximumEventBytes, let event = try? JSONDecoder().decode(Event.self, from: data),
              let delta = event.delta, !delta.isEmpty else { return nil }
        let speaker: ConversationRole
        switch event.type {
        case "session.input_transcript.delta": speaker = .dan
        case "session.output_transcript.delta": speaker = .jarvis
        default: return nil
        }
        return .init(speaker: speaker, delta: delta, eventID: event.eventID, startMs: event.startMs, endMs: event.endMs)
    }

    private struct Event: Decodable {
        let type: String
        let delta: String?
        let eventID: String?
        let startMs: Double?
        let endMs: Double?

        private enum CodingKeys: String, CodingKey {
            case type, delta
            case eventID = "event_id"
            case startMs = "start_ms"
            case endMs = "end_ms"
        }

        init(from decoder: Decoder) throws {
            let fields = try decoder.container(keyedBy: CodingKeys.self)
            type = try fields.decode(String.self, forKey: .type)
            delta = try? fields.decode(String.self, forKey: .delta)
            eventID = try? fields.decode(String.self, forKey: .eventID)
            startMs = try? fields.decode(Double.self, forKey: .startMs)
            endMs = try? fields.decode(Double.self, forKey: .endMs)
        }
    }
}

/// Live's captions for one call, shown through `VoiceCaptions` like every Voice caption. Live names no turns, so an
/// entry is what one speaker said until the other had the floor: words spoken over each other do not split it.
public struct LiveCaptions: Equatable, Sendable {
    /// After the other had the floor, this much silence starts a new entry.
    private static let handoverPauseMs = 500.0
    /// This much silence starts a new entry even when the other said nothing.
    private static let turnPauseMs = 2_000.0
    private static let maximumEventIDs = 8_192

    private struct Turn: Equatable, Sendable {
        let id: String
        var endMs: Double?
    }

    public private(set) var captions = VoiceCaptions()
    private var seenEventIDs = Set<String>()
    private var turns: [ConversationRole: Turn] = [:]
    private var lastSpoke: [ConversationRole: Int] = [:]
    private var order = 0

    public init() {}

    /// True when the shown text changed.
    @discardableResult
    public mutating func receive(_ fragment: LiveTranscriptFragment) -> Bool {
        if let eventID = fragment.eventID, !markEvent(eventID) { return false }
        var turn: Turn
        var text = fragment.delta
        if let open = turns[fragment.speaker], !startsNewTurn(fragment, after: open) {
            turn = open
        } else {
            text = String(text.drop(while: \.isWhitespace))
            guard !text.isEmpty else { return false }
            turn = Turn(id: "live-\(UUID().uuidString)")
        }
        if let end = fragment.endMs { turn.endMs = max(end, turn.endMs ?? end) }
        turns[fragment.speaker] = turn
        order += 1
        lastSpoke[fragment.speaker] = order
        captions.receive(fragment.speaker == .dan
            ? .transcriptionDelta(delta: text, itemID: turn.id, eventID: nil)
            : .assistantTranscriptDelta(delta: text, responseID: turn.id, eventID: nil))
        return true
    }

    /// What Dan typed, once the relay saved it: one entry per message. It takes the floor like his speech does.
    @discardableResult
    public mutating func typed(_ text: String, messageID: String) -> Bool {
        let id = "typed:\(messageID)"
        guard !captions.entries.contains(where: { $0.id == id }) else { return false }
        turns[.dan] = nil
        order += 1
        lastSpoke[.dan] = order
        captions.receive(.transcriptionCompleted(transcript: text, itemID: id))
        return true
    }

    /// Whether words starting at `startMs` open a new turn after the same speaker's words that ended at `endMs`.
    /// Without both times, only the other having had the floor splits.
    public static func startsNewTurn(startMs: Double?, afterMs endMs: Double?, otherSpoke: Bool) -> Bool {
        guard let startMs, let endMs else { return otherSpoke }
        let pause = startMs - endMs
        return pause > turnPauseMs || (otherSpoke && pause > handoverPauseMs)
    }

    private func startsNewTurn(_ fragment: LiveTranscriptFragment, after turn: Turn) -> Bool {
        let other: ConversationRole = fragment.speaker == .dan ? .jarvis : .dan
        let otherSpoke = (lastSpoke[other] ?? 0) > (lastSpoke[fragment.speaker] ?? 0)
        return Self.startsNewTurn(startMs: fragment.startMs, afterMs: turn.endMs, otherSpoke: otherSpoke)
    }

    private mutating func markEvent(_ eventID: String) -> Bool {
        guard seenEventIDs.insert(eventID).inserted else { return false }
        if seenEventIDs.count > Self.maximumEventIDs {
            seenEventIDs.removeAll(keepingCapacity: true)
            seenEventIDs.insert(eventID)
        }
        return true
    }
}
