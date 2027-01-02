import Foundation

/// The notification kinds the backend sends today. The category is the notification's `categoryIdentifier`.
public enum JarvisNotificationKind: String, CaseIterable, Sendable {
    case needsYou
    case reminder
    case reply

    public init?(category: String) {
        switch category {
        case "jarvis.approval", "jarvis.approval.private", JarvisNotificationAction.editable, JarvisNotificationAction.question:
            self = .needsYou
        case "jarvis.proactive", "jarvis.reminder": self = .reminder
        case "jarvis.reply", JarvisNotificationAction.done: self = .reply
        default: return nil
        }
    }
}

/// How a notification that arrives while Jarvis is open is shown.
public enum JarvisForegroundPresentation: Equatable, Sendable {
    /// Nothing on top: the screen already shows it, or the owner turned the notice off.
    case none
    /// The in-app toast, plus an entry in the notification list.
    case toast
    /// The iPhone banner, for anything the app has no toast for.
    case system
}

/// The owner's choice of which kinds may show a toast while Jarvis is open. Local to this iPhone; it never reaches
/// the server, so it cannot stop a notification arriving on the Lock Screen. A kind that wants an answer is always
/// shown by the approval screen and has no switch.
public struct JarvisInAppNoticePreferences {
    private let defaults: UserDefaults

    public init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
    }

    public static func hasSwitch(_ kind: JarvisNotificationKind) -> Bool {
        kind != .needsYou
    }

    private static func key(_ kind: JarvisNotificationKind) -> String {
        "jarvis.inAppNotice.\(kind.rawValue)"
    }

    public func isEnabled(_ kind: JarvisNotificationKind) -> Bool {
        defaults.object(forKey: Self.key(kind)) as? Bool ?? true
    }

    public func setEnabled(_ enabled: Bool, for kind: JarvisNotificationKind) {
        guard Self.hasSwitch(kind) else { return }
        defaults.set(enabled, forKey: Self.key(kind))
    }
}

public enum JarvisForegroundNotificationPolicy {
    /// - Parameters:
    ///   - startedByJarvis: the reply was not an answer to the owner's own message.
    ///   - chatIsOpen: the owner is looking at Chat, which shows replies live.
    ///   - toastHostAvailable: Home is uncovered, so a toast can be seen.
    public static func presentation(
        category: String,
        startedByJarvis: Bool,
        chatIsOpen: Bool,
        toastHostAvailable: Bool,
        preferences: JarvisInAppNoticePreferences
    ) -> JarvisForegroundPresentation {
        guard let kind = JarvisNotificationKind(category: category) else { return .system }
        switch kind {
        case .needsYou:
            return .none
        case .reply where !startedByJarvis || chatIsOpen:
            return .none
        case .reminder, .reply:
            guard preferences.isEnabled(kind) else { return .none }
            return toastHostAvailable ? .toast : .system
        }
    }
}
