import Foundation

/// A small conditional read shared by signed-in clients. Raw fields distinguish overrides from defaults.
public struct JarvisAppearanceConfiguration: Codable, Equatable, Sendable {
    public let appearance: [String: JarvisSettingsValue]
    public let effective: [String: JarvisSettingsValue]
    public let options: [String: JarvisSettingsValue]
}

/// The last server image and only the individual fields edited on this device since its last write. Saved themes
/// are kept as edits (`themeOperations`), never as a whole list, because `appearance.themes` replaces the list on the
/// server: the edits are applied to the server's latest list right before a save.
public struct JarvisAppearanceState: Codable, Equatable, Sendable {
    public private(set) var server: [String: JarvisSettingsValue]?
    public private(set) var configuration: JarvisAppearanceConfiguration?
    public private(set) var pending: [String: JarvisSettingsValue] = [:]
    public private(set) var themeOperations: [JarvisThemeOperation] = []
    public init() {}

    private enum CodingKeys: String, CodingKey { case server, configuration, pending, themeOperations }

    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        server = try values.decodeIfPresent([String: JarvisSettingsValue].self, forKey: .server)
        configuration = try values.decodeIfPresent(JarvisAppearanceConfiguration.self, forKey: .configuration)
        pending = try values.decodeIfPresent([String: JarvisSettingsValue].self, forKey: .pending) ?? [:]
        themeOperations = try values.decodeIfPresent([JarvisThemeOperation].self, forKey: .themeOperations) ?? []
    }

    /// Whether anything edited here still has to reach the server.
    public var hasUnsavedEdits: Bool { !pending.isEmpty || !themeOperations.isEmpty }

    public func values(fallback: [String: JarvisSettingsValue]) -> [String: JarvisSettingsValue] {
        var values = (server ?? fallback).merging(pending) { _, edited in edited }
        if !themeOperations.isEmpty {
            let base = values["themes"] ?? configuration?.effective["themes"]
            values["themes"] = JarvisThemeLibrary.encode(
                JarvisThemeLibrary.applying(themeOperations, to: JarvisThemeLibrary.themes(base))
            )
        }
        return values
    }

    public var inheritedDefaults: [String: JarvisSettingsValue] {
        configuration?.effective.filter { configuration?.appearance[$0.key] == nil } ?? [:]
    }

    public var rendered: [String: JarvisSettingsValue] {
        inheritedDefaults.merging(values(fallback: [:])) { inherited, stored in stored == .null ? inherited : stored }
    }

    /// The fields to save now: the edited fields and, when themes were edited, the server's latest list with the
    /// edits applied. Call it right after reading the server.
    public var submission: [String: JarvisSettingsValue] {
        var fields = pending
        if !themeOperations.isEmpty {
            fields["themes"] = JarvisThemeLibrary.encode(
                JarvisThemeLibrary.applying(themeOperations, to: JarvisThemeLibrary.themes(server?["themes"]))
            )
        }
        return fields
    }

    public mutating func receive(_ configuration: JarvisAppearanceConfiguration) {
        self.configuration = configuration
        receive(configuration.appearance)
    }

    public mutating func edit(_ fields: [String: JarvisSettingsValue]) {
        pending.merge(fields) { _, edited in edited }
    }

    public mutating func editThemes(_ operations: [JarvisThemeOperation]) {
        themeOperations.append(contentsOf: operations)
    }

    public mutating func receive(_ fields: [String: JarvisSettingsValue],
                                 acknowledging submitted: [String: JarvisSettingsValue] = [:],
                                 themeOperations saved: Int = 0) {
        server = fields
        for (key, value) in submitted where pending[key] == value { pending.removeValue(forKey: key) }
        themeOperations.removeFirst(min(saved, themeOperations.count))
    }

    /// Drops a save the server refused, so it is not sent again and later edits still save. Fields edited again
    /// since that save stay.
    public mutating func discard(_ submitted: [String: JarvisSettingsValue], themeOperations refused: Int = 0) {
        for (key, value) in submitted where pending[key] == value { pending.removeValue(forKey: key) }
        themeOperations.removeFirst(min(refused, themeOperations.count))
    }
}
