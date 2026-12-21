import Foundation

/// The voice a Voice call on this device uses. Realtime 2.1 is the default. Live 1.2 is chosen in Settings, on this
/// device alone, and is used by the next call: changing the choice never starts, ends or moves a call.
public enum VoiceModelChoice: String, CaseIterable, Equatable, Sendable {
    case realtime
    case live

    public static let `default` = VoiceModelChoice.realtime
}

/// The choice kept on this device, so it survives a relaunch and works offline. An absent or unknown stored value is
/// Realtime 2.1: a value from a newer build is never taken for Live.
public enum VoiceModelPreference {
    public static let key = "jarvis.voice.model"

    public static func load(from store: UserDefaults = .standard) -> VoiceModelChoice {
        store.string(forKey: key).flatMap(VoiceModelChoice.init(rawValue:)) ?? .default
    }

    public static func save(_ choice: VoiceModelChoice, to store: UserDefaults = .standard) {
        store.set(choice.rawValue, forKey: key)
    }
}

/// Which voices the server offers this device (`options.voiceModels`), read leniently. The list may be an array of ids
/// or of objects with an `id` (or `value`) and an optional `available` flag, or an object keyed by id. A list that
/// names no voice this reader knows is "unknown" and blocks nothing: only a list that names a known voice and leaves
/// Live out, or marks it unavailable, says Live is not offered.
public struct VoiceModelOptions: Equatable, Sendable {
    /// Nil when the server said nothing usable about the voices.
    public let offered: Set<VoiceModelChoice>?

    public init(offered: Set<VoiceModelChoice>?) { self.offered = offered }

    public init(options: JarvisSettingsValue?) {
        offered = options?["voiceModels"].flatMap(Self.parse)
    }

    /// False only when the server named the voices and left Live out. Unknown never blocks Live.
    public var offersLive: Bool { offered?.contains(.live) ?? true }

    private static func parse(_ list: JarvisSettingsValue) -> Set<VoiceModelChoice>? {
        var known: Set<VoiceModelChoice> = []
        var available: Set<VoiceModelChoice> = []
        func note(_ id: String?, _ isAvailable: Bool) {
            guard let id, let choice = VoiceModelChoice(rawValue: id) else { return }
            known.insert(choice)
            if isAvailable { available.insert(choice) }
        }
        switch list {
        case .array(let items):
            for item in items {
                if let id = item.stringValue {
                    note(id, true)
                } else {
                    note(item["id"]?.stringValue ?? item["value"]?.stringValue, isAvailable(item))
                }
            }
        case .object(let entries):
            for (id, entry) in entries {
                note(id, entry.booleanValue ?? isAvailable(entry))
            }
        default:
            break
        }
        return known.isEmpty ? nil : available
    }

    /// True unless the entry says it is not available.
    private static func isAvailable(_ entry: JarvisSettingsValue) -> Bool {
        entry["available"]?.booleanValue ?? entry["enabled"]?.booleanValue ?? true
    }
}
