import Foundation

/// The voice a Voice call on this device uses. Realtime 2.1 is the default. Live 1.2 is chosen in Settings, per
/// device, on the server (`voiceModel` in the iPhone voice settings) and is used by the next call: changing the
/// choice never starts, ends or moves a call.
public enum VoiceModelChoice: String, CaseIterable, Equatable, Sendable {
    case realtime
    case live

    public static let `default` = VoiceModelChoice.realtime
}

/// The choice kept on this device. The server's per-device setting is the authority; this is only what an older
/// server that does not know the setting leaves to the device, so Live stays reachable there until the server is
/// replaced. An absent or unknown stored value is Realtime 2.1: a value from a newer build is never taken for Live.
public enum VoiceModelPreference {
    public static let key = "jarvis.voice.model"

    public static func load(from store: UserDefaults = .standard) -> VoiceModelChoice {
        store.string(forKey: key).flatMap(VoiceModelChoice.init(rawValue:)) ?? .default
    }

    public static func save(_ choice: VoiceModelChoice, to store: UserDefaults = .standard) {
        store.set(choice.rawValue, forKey: key)
    }
}

/// The words for a voice model that cannot be started or saved. Short, and they never promise another voice.
public enum VoiceModelCopy {
    public static let liveUnavailable = "Live 1.2 is not available right now. Your Voice settings were not changed."
    public static let startLiveUnavailable =
        "Live 1.2 is not available right now. Choose Realtime 2.1 in Settings, or try again."
    public static let startSettingsUnreadable = "Could not read your Voice setting. Try again."
}
