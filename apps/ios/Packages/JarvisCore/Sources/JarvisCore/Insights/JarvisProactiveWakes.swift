import Foundation

/// One admitted Proactive wake from `GET /proactive/wakes` (#2294): what woke it and what came of it. A wake that
/// stayed quiet, only wrote to the calendar or changed About me is a row here too.
public struct JarvisProactiveWake: Decodable, Equatable, Sendable, Identifiable {
    public struct Outcome: Decodable, Equatable, Sendable {
        public let code: String
        /// The server's own plain line for this outcome; shown as it is, for codes this app does not know too.
        public let line: String
        public let count: Int
        public let reason: String?

        private enum CodingKeys: String, CodingKey { case code, line, count, reason }

        public init(from decoder: Decoder) throws {
            let container = try decoder.container(keyedBy: CodingKeys.self)
            code = try container.decode(String.self, forKey: .code)
            line = try container.decodeIfPresent(String.self, forKey: .line) ?? ""
            count = max(1, (try? container.decodeIfPresent(Int.self, forKey: .count)) ?? 1)
            reason = try? container.decodeIfPresent(String.self, forKey: .reason)
        }

        public var kind: OutcomeKind { OutcomeKind(code: code) }
    }

    /// How an outcome reads. A code this app does not know yet is `.other`: a neutral line, never a failure.
    public enum OutcomeKind: Equatable, Sendable {
        /// Still being reconciled: shown first while the wake runs.
        case running
        /// Jarvis did something or told the owner: `acted`, `sent`, `asked`, `calendar`, `task`, `profile`.
        case done
        case quiet
        /// `failed`, `write_failed`, `exhausted`, `unfinished`.
        case failed
        case unverified
        /// The evidence is missing (some older or interrupted wakes).
        case unknown
        case other

        public init(code: String) {
            switch code {
            case "running": self = .running
            case "acted", "sent", "asked", "calendar", "task", "profile": self = .done
            case "quiet": self = .quiet
            case "failed", "write_failed", "exhausted", "unfinished": self = .failed
            case "unverified": self = .unverified
            case "unknown": self = .unknown
            default: self = .other
            }
        }
    }

    public struct Message: Decodable, Equatable, Sendable, Identifiable {
        public let id: String
        public let text: String
    }

    public static let listLimit = 50

    public let id: String
    /// UTC reservation time, ISO 8601.
    public let at: String
    /// A source kind or a schedule such as `morning` or `reflection`.
    public let trigger: String
    public let eventCount: Int
    public let outcomes: [Outcome]
    public let messages: [Message]
    /// The server's diagnosis of a quiet wake (`no_new_evidence`, `budget` and so on); `nil` for older servers.
    public let quietReason: String?
    public let deliveryConfirmed: Bool

    private enum CodingKeys: String, CodingKey { case id, at, trigger, eventCount, outcomes, messages, quietReason, deliveryConfirmed }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = try container.decode(String.self, forKey: .id)
        at = try container.decode(String.self, forKey: .at)
        trigger = (try? container.decodeIfPresent(String.self, forKey: .trigger)) ?? ""
        eventCount = max(0, (try? container.decodeIfPresent(Int.self, forKey: .eventCount)) ?? 0)
        outcomes = (try? container.decodeIfPresent(JarvisLossyArray<Outcome>.self, forKey: .outcomes))?.elements ?? []
        messages = (try? container.decodeIfPresent(JarvisLossyArray<Message>.self, forKey: .messages))?.elements ?? []
        quietReason = (try? container.decodeIfPresent(String.self, forKey: .quietReason)) ?? nil
        deliveryConfirmed = (try? container.decodeIfPresent(Bool.self, forKey: .deliveryConfirmed)) ?? false
    }

    private static let quietReasonTitles: [String: String] = [
        "no_new_evidence": "No new evidence", "delayed": "Delayed", "filtered": "Filtered out",
        "budget": "Held back by the budget", "paused": "Paused", "missing_source": "A source was missing",
        "stale_source": "A source was out of date", "failed_source": "A source failed",
        "failed_delivery": "Delivery failed", "unknown": "The reason is unknown",
    ]

    /// Why a quiet wake stayed quiet, the way Windows words it. Only when no outcome line already says why and nothing
    /// was delivered; an intended silence needs no explanation.
    public var quietReasonText: String? {
        guard let quietReason, quietReason != "intentional_silence", !deliveryConfirmed else { return nil }
        if let primary = outcomes.first {
            guard primary.kind == .quiet || primary.kind == .unknown, (primary.reason ?? "").isEmpty else { return nil }
        }
        return Self.quietReasonTitles[quietReason]
    }

    public var date: Date? { JarvisUsageDates.instant(at) }

    /// Running first, as the server orders it; the rest as sent.
    public var isRunning: Bool { outcomes.contains { $0.kind == .running } }

    /// The line to show for an outcome: the server's line, or its code when the line is empty, with the count.
    public static func text(for outcome: Outcome) -> String {
        let line = outcome.line.trimmingCharacters(in: .whitespacesAndNewlines)
        let base = line.isEmpty ? outcome.code.replacingOccurrences(of: "_", with: " ") : line
        return outcome.count > 1 ? "\(base) ×\(outcome.count)" : base
    }

    /// `morning`, `calendar_change` as "Morning", "Calendar change".
    public var triggerTitle: String {
        let words = trigger.replacingOccurrences(of: "_", with: " ").replacingOccurrences(of: "-", with: " ")
        guard let first = words.first else { return "Wake" }
        return first.uppercased() + words.dropFirst()
    }
}

public extension JarvisProactiveClient {
    /// Recent wakes, newest first. A 404 (a server without the wake log) surfaces as
    /// `JarvisInsightsFailure.unavailable`; one bad row is left out and the rest still show.
    func wakes(limit: Int = JarvisProactiveWake.listLimit) async throws -> [JarvisProactiveWake] {
        guard (1...50).contains(limit) else { throw JarvisInsightsError.invalidRequest }
        let envelope: WakesEnvelope = try await read(
            ["proactive", "wakes"], query: [URLQueryItem(name: "limit", value: String(limit))]
        )
        return Array(envelope.wakes.elements.prefix(limit))
    }
}

struct WakesEnvelope: Decodable {
    let wakes: JarvisLossyArray<JarvisProactiveWake>
}
