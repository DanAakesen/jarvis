import Foundation

/// What iPhone has decided about notifications for Jarvis.
public enum JarvisNotificationAccess: Equatable, Sendable {
    case undecided
    case allowed
    case denied
}

/// One step of the first run, shown after the first unlock. Microphone, camera, location and Apple Health are not
/// steps: each is asked where it is used, with the iPhone question alone.
public enum JarvisFirstRunStep: Equatable, Sendable {
    case notifications
}

public enum JarvisFirstRunPlan {
    /// The step to show now, or nil when the first run is over. A permission iPhone has already decided is never
    /// asked again, and a step the owner skipped does not come back on its own.
    public static func nextStep(notifications: JarvisNotificationAccess, notificationsSkipped: Bool) -> JarvisFirstRunStep? {
        notifications == .undecided && !notificationsSkipped ? .notifications : nil
    }
}

/// What the first run remembers on this install. Only a deliberate "Not now" is stored: a first run that is
/// interrupted (the app closed midway) leaves nothing behind, so it starts again at the same step.
public struct JarvisFirstRunProgress {
    static let notificationsSkippedKey = "jarvis.firstRun.notificationsSkipped"
    private let defaults: UserDefaults

    public init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
    }

    public var notificationsSkipped: Bool {
        defaults.bool(forKey: Self.notificationsSkippedKey)
    }

    public func skipNotifications() {
        defaults.set(true, forKey: Self.notificationsSkippedKey)
    }

    public func nextStep(notifications: JarvisNotificationAccess) -> JarvisFirstRunStep? {
        JarvisFirstRunPlan.nextStep(notifications: notifications, notificationsSkipped: notificationsSkipped)
    }
}
