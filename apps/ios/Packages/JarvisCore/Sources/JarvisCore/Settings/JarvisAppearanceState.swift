import Foundation

/// A small conditional read shared by signed-in clients. Raw fields distinguish overrides from defaults.
public struct JarvisAppearanceConfiguration: Codable, Equatable, Sendable {
    public let appearance: [String: JarvisSettingsValue]
    public let effective: [String: JarvisSettingsValue]
    public let options: [String: JarvisSettingsValue]
}

/// The last server image and only the individual fields edited on this device since its last write.
public struct JarvisAppearanceState: Codable, Equatable, Sendable {
    public private(set) var server: [String: JarvisSettingsValue]?
    public private(set) var configuration: JarvisAppearanceConfiguration?
    public private(set) var pending: [String: JarvisSettingsValue] = [:]
    public init() {}

    public func values(fallback: [String: JarvisSettingsValue]) -> [String: JarvisSettingsValue] {
        (server ?? fallback).merging(pending) { _, edited in edited }
    }

    public var inheritedDefaults: [String: JarvisSettingsValue] {
        configuration?.effective.filter { configuration?.appearance[$0.key] == nil } ?? [:]
    }

    public var rendered: [String: JarvisSettingsValue] {
        inheritedDefaults.merging(values(fallback: [:])) { inherited, stored in stored == .null ? inherited : stored }
    }

    public mutating func receive(_ configuration: JarvisAppearanceConfiguration) {
        self.configuration = configuration
        receive(configuration.appearance)
    }

    public mutating func edit(_ fields: [String: JarvisSettingsValue]) {
        pending.merge(fields) { _, edited in edited }
    }

    public mutating func receive(_ fields: [String: JarvisSettingsValue],
                                 acknowledging submitted: [String: JarvisSettingsValue] = [:]) {
        server = fields
        for (key, value) in submitted where pending[key] == value { pending.removeValue(forKey: key) }
    }
}
