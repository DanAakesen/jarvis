import Foundation

/// The voice a Voice call on iPhone and Windows uses. Realtime 2.1 is the default. Live 1.2 is chosen in Settings, one
/// choice for both, on the server (`voiceModel` in the voice settings) and is used by the next call: changing the
/// choice never starts, ends or moves a call. The server is the only place the choice is kept: nothing on this device
/// stores or overrides it.
public enum VoiceModelChoice: String, CaseIterable, Equatable, Sendable {
    case realtime
    case live

    public static let `default` = VoiceModelChoice.realtime

    /// Whether calls with this model read the Realtime voice options (voice, speed, turn taking, noise reduction,
    /// interruption and greeting). Live 1.2 takes none of them.
    public var usesRealtimeOptions: Bool { self == .realtime }

    /// The model as Dan reads it, in Settings and beside the state of a running call.
    public var title: String {
        switch self {
        case .realtime: "Realtime 2.1"
        case .live: "Live 1.2"
        }
    }
}

/// The words for a voice model that cannot be started or saved. Short, and they never promise another voice.
public enum VoiceModelCopy {
    public static let liveUnavailable = "Live 1.2 is not available right now. Your Voice settings were not changed."
    public static let liveSettingRefused = "The server did not take that Live 1.2 setting. Your Voice settings were not changed."
    public static let changedElsewhere =
        "Changed elsewhere, so your choice was not saved. The current value is shown."
    public static let startLiveUnavailable =
        "Live 1.2 is not available right now. Choose Realtime 2.1 in Settings, or try again."
    public static let startSettingsUnreadable = "Could not read your Voice setting. Try again."
    public static let startChangeNotSaved =
        "Your Voice change is not saved, so no call started. Check it in Settings, then try again."
}
