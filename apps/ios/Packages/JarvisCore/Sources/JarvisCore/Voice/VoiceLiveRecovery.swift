import Foundation

/// The Live conversation this iPhone asks to return to after the app was closed or crashed: its id and nothing else, never
/// media, a grant, words or a request. Jarvis has one owner, so it is that owner's: it survives a lapsed session and is
/// removed on explicit sign-out, so no other account can be offered it.
public struct VoiceLiveRecovery: @unchecked Sendable {
    public static let key = "jarvis.live.recovery"
    private let defaults: UserDefaults

    public init(defaults: UserDefaults = .standard) { self.defaults = defaults }

    public var conversationID: String? { defaults.string(forKey: Self.key) }

    public func save(_ conversationID: String?) {
        if let conversationID {
            defaults.set(conversationID, forKey: Self.key)
        } else {
            defaults.removeObject(forKey: Self.key)
        }
    }
}
