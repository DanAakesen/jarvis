import Foundation

/// One ranking for X watches and news feeds. It guides attention, never delivery.
public enum JarvisSourcePriority: String, Codable, CaseIterable, Sendable {
    case critical, high, normal

    public var title: String {
        switch self {
        case .critical: "Critical"
        case .high: "High"
        case .normal: "Normal"
        }
    }
}

public struct JarvisXWatch: Codable, Equatable, Identifiable, Sendable {
    public enum Delivery: String, Codable, Sendable {
        case inbox, push
    }

    public let id: String
    public var handle: String?
    public var interest: String
    public var delivery: Delivery
    public var enabled: Bool
    /// Only present when the server was asked for ranked watches (`?watchPriorities=1`) and answered with them.
    public var priority: JarvisSourcePriority?

    public init(id: String = UUID().uuidString.lowercased(), handle: String? = nil,
                interest: String = "", delivery: Delivery = .inbox, enabled: Bool = true,
                priority: JarvisSourcePriority? = nil) {
        self.id = id
        self.handle = handle
        self.interest = interest
        self.delivery = delivery
        self.enabled = enabled
        self.priority = priority
    }

    public func encode(to encoder: Encoder) throws {
        var values = encoder.container(keyedBy: CodingKeys.self)
        try values.encode(id, forKey: .id)
        try values.encode(handle, forKey: .handle)
        try values.encode(interest, forKey: .interest)
        try values.encode(delivery, forKey: .delivery)
        try values.encode(enabled, forKey: .enabled)
        try values.encodeIfPresent(priority, forKey: .priority)
    }

    public static func normalizedHandle(_ input: String) -> String? {
        var text = input.trimmingCharacters(in: .whitespacesAndNewlines)
        if text.first == "@" { text.removeFirst() }
        guard (1...15).contains(text.utf8.count),
              text.utf8.allSatisfy({ (65...90).contains($0) || (97...122).contains($0) ||
                  (48...57).contains($0) || $0 == 95 }) else { return nil }
        return text.lowercased()
    }

    public static func normalizedInterest(_ input: String) -> String? {
        guard !input.unicodeScalars.contains(where: { scalar in
            scalar.properties.generalCategory == .control && ![9, 10, 13].contains(scalar.value)
        }) else { return nil }
        let interest = input.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: #"[^\S\n]+"#, with: " ", options: .regularExpression)
        guard interest.contains(where: { $0.isLetter || $0.isNumber }) else { return nil }
        return interest
    }

    public func applyingChanges(from original: Self, to latest: Self) -> Self {
        var updated = latest
        if handle != original.handle { updated.handle = handle }
        if interest != original.interest { updated.interest = interest }
        if delivery != original.delivery { updated.delivery = delivery }
        if enabled != original.enabled { updated.enabled = enabled }
        if priority != original.priority { updated.priority = priority }
        return updated
    }
}

public struct JarvisXWatchlist: Codable, Equatable, Sendable {
    public var watches: [JarvisXWatch]
    public init(watches: [JarvisXWatch]) { self.watches = watches }
}

public struct JarvisXWatchUsage: Decodable, Sendable {
    public struct Entry: Decodable, Sendable {
        public let id: String
        public let postReads: Int
        public let estimatedUsd: Double
    }
    public let month: String
    public let watches: [Entry]
}

extension JarvisSettingsResponse {
    public func xWatchlist() throws -> JarvisXWatchlist {
        guard let watchlist = settings["xWatchlist"],
              let result = try? JSONDecoder().decode(JarvisXWatchlist.self, from: JSONEncoder().encode(watchlist))
        else { throw JarvisSettingsClientError.invalidResponse }
        return result
    }

    /// True only when the server confirmed ranking (marker 1) and every watch carries a priority.
    public var ranksXWatches: Bool {
        guard watchPriorities == 1, let watches = try? xWatchlist().watches else { return false }
        return watches.allSatisfy { $0.priority != nil }
    }
}
