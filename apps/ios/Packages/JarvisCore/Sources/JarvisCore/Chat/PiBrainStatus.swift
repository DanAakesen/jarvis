import Foundation

/// State of Background PI from `GET /pi/brain`: the owner's switch, combined slots, spend and situation freshness.
public struct PiBrainStatus: Codable, Equatable, Sendable {
    public struct Budget: Codable, Equatable, Sendable {
        public let limitDkk: Double
        public let spentDkk: Double
        /// `ok`, `warn` or `exhausted`.
        public let state: String
    }

    public struct Month: Codable, Equatable, Sendable {
        public let wakes: Int
        public let costDkk: Double
    }

    public struct Today: Codable, Equatable, Sendable {
        public let messages: Int
        public let usedTurns: Int
        public let allowedTurns: Int
    }

    public struct LastWake: Codable, Equatable, Sendable {
        public let at: String
        public let totalMs: Int
        public let inputTokens: Int
        public let cachedTokens: Int
        public let outputTokens: Int
        public let costDkk: Double
        public let outcome: String
    }

    public struct DigestDecision: Codable, Equatable, Sendable {
        public let at: String
        public let outcome: String
        public let reason: String?
    }

    public struct OutreachStatus: Codable, Equatable, Sendable {
        public let at: String
        public let outcome: String
        public let reason: String?
    }

    public struct ProfileReflection: Codable, Equatable, Sendable {
        public let at: String
        public let messages: Int
        public let profileChanged: Bool
        public let memoriesSaved: Int
    }

    public struct Queue: Codable, Equatable, Sendable {
        public let pending: Int
        public let leased: Int
        public let retrying: Int
    }

    public struct Slots: Codable, Equatable, Sendable {
        public let used: Int
        public let allowed: Int
        public let remaining: Int
        public let lastAt: String?
        public let nextAllowedAt: String?
        public let quiet: Bool
        public let queue: Queue
    }

    public struct Situation: Codable, Equatable, Sendable {
        public let revision: Int
        public let asOf: String?
        public let updatedAt: String?
        public let staleSources: [String]
        public let missingSources: [String]
        public let disabledSources: [String]
    }

    public struct Cost: Codable, Equatable, Sendable {
        public let coldSweepMinDkk: Double
        public let coldSweepMaxDkk: Double
        public let representativeToolTurnDkk: Double
        public let preflightWorstCaseDkk: Double
        public let estimatedDayMinDkk: Double
        public let estimatedDayMaxDkk: Double
        public let estimatedThirtyDayMinDkk: Double
        public let estimatedThirtyDayMaxDkk: Double
    }

    /// Why Background PI was quiet. Every field is optional on the wire; an unknown status is never read as delivered.
    public struct QuietDiagnostic: Codable, Equatable, Sendable {
        public struct UrgentBypass: Codable, Equatable, Sendable {
            public let at: String?
            public let reason: String?
        }

        public struct SourceHealth: Codable, Equatable, Sendable {
            public let missing: [String]
            public let stale: [String]
            public let failed: [String]
            public let disabled: [String]

            public init(from decoder: Decoder) throws {
                let c = try decoder.container(keyedBy: Keys.self)
                missing = (try? c.decode([String].self, forKey: .missing)) ?? []
                stale = (try? c.decode([String].self, forKey: .stale)) ?? []
                failed = (try? c.decode([String].self, forKey: .failed)) ?? []
                disabled = (try? c.decode([String].self, forKey: .disabled)) ?? []
            }

            private enum Keys: String, CodingKey { case missing, stale, failed, disabled }
        }

        /// `delivered`, `quiet`, `delayed`, `blocked`, `failed` or `unknown`.
        public let status: String
        /// Machine code such as `intentional_silence`, `budget`, `missing_source` or `failed_delivery`.
        public let reason: String?
        public let summary: String?
        public let lastSuccessfulCheckAt: String?
        public let deliveryConfirmed: Bool
        public let lastUrgentSpacingBypass: UrgentBypass?
        public let sourceHealth: SourceHealth?

        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: Keys.self)
            status = (try? c.decode(String.self, forKey: .status)) ?? "unknown"
            reason = try? c.decodeIfPresent(String.self, forKey: .reason)
            summary = try? c.decodeIfPresent(String.self, forKey: .summary)
            lastSuccessfulCheckAt = try? c.decodeIfPresent(String.self, forKey: .lastSuccessfulCheckAt)
            deliveryConfirmed = (try? c.decode(Bool.self, forKey: .deliveryConfirmed)) ?? false
            lastUrgentSpacingBypass = try? c.decodeIfPresent(UrgentBypass.self, forKey: .lastUrgentSpacingBypass)
            sourceHealth = try? c.decodeIfPresent(SourceHealth.self, forKey: .sourceHealth)
        }

        private enum Keys: String, CodingKey {
            case status, reason, summary, lastSuccessfulCheckAt, deliveryConfirmed
            case lastUrgentSpacingBypass, sourceHealth
        }

        /// True only when the backend confirmed a chat message; any other state is not a delivery.
        public var isDelivered: Bool { status == "delivered" && deliveryConfirmed }
    }

    /// False when the backend has no PI brain wired (PI not configured, or no vault for its decision log).
    public let available: Bool
    public let enabled: Bool
    public let paused: Bool
    public let budget: Budget
    public let month: Month
    public let today: Today
    public let lastWake: LastWake?
    public let lastDigest: DigestDecision?
    public let lastOutreach: OutreachStatus?
    public let lastReflection: ProfileReflection?
    /// Next queued event or watch check reported by the brain.
    public let nextDueAt: String?
    /// Decision-log entries that are not in the vault yet.
    public let logPending: Int
    public let slots: Slots
    public let situation: Situation
    public let cost: Cost
    /// Absent on a backend that predates quiet diagnostics.
    public let quietDiagnostic: QuietDiagnostic?

    /// Other scheduling checks still apply (budget, sources, quiet hours).
    public var allowsProactiveWakes: Bool { available && enabled && !paused }
}

struct PiBrainSwitchBody: Encodable {
    let enabled: Bool
}
