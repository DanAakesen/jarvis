import Foundation

/// The voice a Voice call on this device uses. Realtime 2.1 is the default. Live 1.2 is chosen in Settings, per
/// device, on the server (`voiceModel` in the iPhone voice settings) and is used by the next call: changing the
/// choice never starts, ends or moves a call. A server that lists its voice models is the only authority for it; this
/// device's own choice (`VoiceModelPreference`) is read only when the server lists none.
public enum VoiceModelChoice: String, CaseIterable, Equatable, Sendable {
    case realtime
    case live

    public static let `default` = VoiceModelChoice.realtime

    /// The model as Dan reads it, in Settings and beside the state of a running call.
    public var title: String {
        switch self {
        case .realtime: "Realtime 2.1"
        case .live: "Live 1.2"
        }
    }
}

/// The choice kept on this device. The server's per-device setting is the authority; this is only what an older
/// server that does not list its voice models leaves to the device, so Dan's own choice keeps working there. It is
/// written only when Dan picks it in the Voice model row, never by a read, a start or a newer server, and an absent
/// or unknown stored value is Realtime 2.1: a value from a newer build is never taken for Live.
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
