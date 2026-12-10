import Foundation

/// What a tapped proactive or reply notification asks the app to open. It is a value the unlock gate holds until the
/// Face ID lock has passed; it is never written to storage, so nothing can fire later without a fresh tap.
public enum JarvisNotificationTarget: Equatable, Sendable {
    case proactive(itemID: String)
    case reply(JarvisReplyNotificationTarget)

    /// Older builds stored a tapped proactive notification here.
    public static let legacyProactiveDefaultsKey = "jarvis.proactive.pendingItemID"

    /// An empty or malformed ID is not a notification.
    public init?(proactiveItemID: String) {
        guard UUID(uuidString: proactiveItemID) != nil else { return nil }
        self = .proactive(itemID: proactiveItemID)
    }

    /// Older builds left a tapped notification in `UserDefaults` for a screen to pick up. Nothing reads those values
    /// any more, and acting on one now would open a notification nobody just tapped, so they are only removed.
    public static func discardLegacyStoredTargets(in defaults: UserDefaults = .standard) {
        defaults.removeObject(forKey: legacyProactiveDefaultsKey)
        defaults.removeObject(forKey: JarvisReplyNotificationTarget.pendingDefaultsKey)
    }
}

/// Everything the unlock gate holds while the app is covered: a widget, control or Live Activity link, or a tapped
/// notification. There is one slot, so a newer item of either kind replaces the older one.
public enum JarvisGateItem: Equatable, Sendable {
    case link(URL)
    case notification(JarvisNotificationTarget)
}
