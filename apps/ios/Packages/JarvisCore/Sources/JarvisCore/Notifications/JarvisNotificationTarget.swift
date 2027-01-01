import Foundation

/// What a tapped proactive or reply notification asks the app to open. It is a value the unlock gate holds until the
/// Face ID lock has passed; it is never written to storage, so nothing can fire later without a fresh tap.
public enum JarvisNotificationTarget: Equatable, Sendable {
    case proactive(itemID: String)
    case reply(JarvisReplyNotificationTarget)
    /// An alert Jarvis sent before a calendar event: the tap opens that event in Calendar.
    case calendarEvent(JarvisCalendarEventTarget)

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

/// The event an event alert names (`calendarEventID` and `calendarID` next to its `proactiveItemID`). The IDs follow the
/// backend's own rules for `/calendar/events/{id}`, so a malformed value is not a notification target.
public struct JarvisCalendarEventTarget: Equatable, Sendable {
    public let eventID: String
    /// Nil means the main calendar.
    public let calendarID: String?

    public init?(eventID: String, calendarID: String?) {
        let eventCharacters = CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-")
        guard (1...1024).contains(eventID.utf8.count),
              eventID.unicodeScalars.allSatisfy(eventCharacters.contains) else { return nil }
        if let calendarID {
            let calendarCharacters = CharacterSet(
                charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._@#+-"
            )
            guard (1...256).contains(calendarID.utf8.count),
                  calendarID.unicodeScalars.allSatisfy(calendarCharacters.contains),
                  !calendarID.allSatisfy({ $0 == "." }) else { return nil }
        }
        self.eventID = eventID
        self.calendarID = calendarID
    }

    public init?(userInfo: [AnyHashable: Any]) {
        guard let eventID = userInfo["calendarEventID"] as? String else { return nil }
        let calendarID = userInfo["calendarID"] as? String
        if userInfo["calendarID"] != nil, calendarID == nil { return nil }
        self.init(eventID: eventID, calendarID: calendarID)
    }
}

/// A link or notification entering the unlock gate. Only plain navigation shares a last-wins slot.
public enum JarvisGateItem: Equatable, Sendable {
    case response(JarvisNotificationAction)
    case link(URL)
    case notification(JarvisNotificationTarget)
    case reminder(JarvisReminderAction)

    public var actionKey: String? {
        switch self {
        case .reminder(let action): action.id.lowercased()
        case .response(let action): action.key
        case .link, .notification: nil
        }
    }
}
