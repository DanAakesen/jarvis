import Foundation

/// The only lookup evidence that leaves the phone.
public struct WorkspaceMapReceipt: Encodable, Equatable, Sendable {
    public enum OriginSource: String, Encodable, Sendable {
        case preciseIPhone = "precise_iphone"
        case providedAddress = "provided_address"
    }
    public enum Reason: String, Encodable, Sendable {
        case needsOrigin = "needs_origin"
        case noMatches = "no_matches"
        case partial, unavailable
        case expiredLookup = "expired_lookup"
        case invalidChoice = "invalid_choice"
    }
    public let matches: Int
    public let spoken: Bool
    public let reason: Reason?
    public let nearbyRadiusMeters: Int?
    public let nearest: Bool?
    public let originSource: OriginSource?

    public init(matches: Int, spoken: Bool, reason: Reason? = nil, nearbyRadiusMeters: Int? = nil,
                nearest: Bool? = nil, origin: AppleMapsOrigin? = nil) {
        self.matches = matches
        self.spoken = spoken
        self.reason = reason
        self.nearbyRadiusMeters = nearbyRadiusMeters
        self.nearest = nearest
        self.originSource = origin.map { $0.isCurrentLocation == true ? .preciseIPhone : .providedAddress }
    }
}

public struct AppleMapsSelection: Equatable, Sendable {
    public let lookupId: String
    public let ordinal: Int

    public init?(command: WorkspaceCommand) {
        guard command.operation == "apple-maps", command.fields["target"] == .string("phone"),
              command.fields.keys.allSatisfy({ ["target", "speakResult", "lookupId", "ordinal"].contains($0) }),
              case .string(let id)? = command.fields["lookupId"], UUID(uuidString: id) != nil,
              case .number(let number)? = command.fields["ordinal"], let ordinal = Int(exactly: number),
              (1...3).contains(ordinal) else { return nil }
        self.lookupId = id
        self.ordinal = ordinal
    }
}

extension AppleMapsRequest {
    public init?(command: WorkspaceCommand) {
        guard command.operation == "apple-maps", command.fields["target"] == .string("phone") else { return nil }
        self.init(searchFields: command.fields.filter { $0.key != "target" && $0.key != "speakResult" })
    }

    /// The saved map must accept the same search that produced the live result.
    init?(searchFields: [String: JSONValue]) {
        guard searchFields.allSatisfy({ CodingKeys(rawValue: $0.key) != nil && $0.value != .null }),
              let data = try? JSONEncoder().encode(searchFields),
              let request = try? JSONDecoder().decode(Self.self, from: data),
              request.nearby == nil || request.searchOnly != true,
              request.nearest != true || (request.nearby == nil && request.searchOnly != true),
              request.mode == nil || request.mode == "driving" || request.mode == "walking",
              !request.query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              request.query.utf16.count <= 300, (request.origin?.utf16.count ?? 0) <= 300,
              request.origin?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty != true,
              request.bufferMinutes.map({ (0...1440).contains($0) }) ?? true,
              request.arriveBy == nil || request.arrivalDate != nil else { return nil }
        self = request
    }

    public func canSearchDestination(hasOrigin: Bool) -> Bool {
        hasOrigin || (searchOnly == true && nearby == nil && nearest != true)
    }

    public static let nearbyRadiusMeters = 10_000

    /// MapKit returns a limited set of places per search. Look for local matches before widening.
    @MainActor
    public func searchBusinesses<Place>(search: @MainActor (Int?) async throws -> [Place],
                                        measure: (Place) -> (name: String?, distanceMeters: Double)) async throws -> [Place] {
        let radii: [Int?] = nearest == true ? [Self.nearbyRadiusMeters, 50_000, nil] : [Self.nearbyRadiusMeters]
        for radius in radii {
            try Task.checkCancellation()
            let places = try await search(radius)
            let measurements = places.map(measure)
            let matches = rankedBusinessIndices(measurements).filter { index in
                radius.map { measurements[index].distanceMeters <= Double($0) } ?? true
            }
            if !matches.isEmpty { return matches.map { places[$0] } }
        }
        return []
    }

    /// MapKit can return an approximate name match. A branded lookup needs the requested name on the POI itself.
    public func acceptsBusinessPlace(name: String?, distanceMeters: Double) -> Bool {
        guard nearby != nil || nearest == true, distanceMeters.isFinite, distanceMeters >= 0,
              nearby == nil || distanceMeters <= Double(Self.nearbyRadiusMeters),
              let name, !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return false }
        if nearby == .category { return true }
        func normalizedName(_ text: String) -> String {
            text.folding(options: [.caseInsensitive, .diacriticInsensitive, .widthInsensitive], locale: Locale(identifier: "en_US_POSIX"))
                .components(separatedBy: CharacterSet.alphanumerics.inverted).filter { !$0.isEmpty }.joined(separator: " ")
        }
        let requested = normalizedName(query)
        return !requested.isEmpty && " \(normalizedName(name)) ".contains(" \(requested) ")
    }

    public func rankedBusinessIndices(_ candidates: [(name: String?, distanceMeters: Double)]) -> [Int] {
        let qualified = candidates.indices.filter {
            acceptsBusinessPlace(name: candidates[$0].name, distanceMeters: candidates[$0].distanceMeters)
        }
        let ranked = qualified.sorted { candidates[$0].distanceMeters < candidates[$1].distanceMeters }
        return Array(ranked.prefix(nearest == true ? 1 : 3))
    }

    public var arrivalDate: Date? {
        guard let arriveBy else { return nil }
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions.insert(.withFractionalSeconds)
        let date = formatter.date(from: arriveBy) ?? ISO8601DateFormatter().date(from: arriveBy)
        return date?.addingTimeInterval(-Double(bufferMinutes ?? 0) * 60)
    }

    /// Round the device origin for the temporary map card after using the original fix for search and directions.
    public static func approximate(_ point: AppleMapsPoint) -> AppleMapsPoint {
        let latitude = (point.latitude * 1000).rounded() / 1000
        let degreesPerStep = 0.001 / max(0.05, cos(latitude * .pi / 180))
        return AppleMapsPoint(latitude: latitude,
                              longitude: min(180, max(-180, (point.longitude / degreesPerStep).rounded() * degreesPerStep)))
    }

    /// Keep both ends and sample evenly across the points MapKit actually returned.
    public static func sampleIndices(pointCount: Int) -> [Int] {
        guard pointCount > 0 else { return [] }
        let count = min(64, pointCount)
        guard count > 1 else { return [0] }
        return (0..<count).map { Int((Double($0) * Double(pointCount - 1) / Double(count - 1)).rounded()) }
    }
}
