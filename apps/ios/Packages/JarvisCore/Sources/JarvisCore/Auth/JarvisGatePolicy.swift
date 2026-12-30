import Foundation

public enum JarvisSignInState: Equatable, Sendable {
    case idle
    case signingIn
    case failed
    case denied
    case offline

    public static func recovering(from error: Error) -> Self {
        if error is CancellationError { return .idle }
        switch error as? JarvisClientError {
        case .notOwner: return .denied
        case .networkFailure, .timedOut, .serviceUnavailable: return .offline
        default: return .failed
        }
    }
}

public enum JarvisGateDecision: Equatable, Sendable {
    case signIn
    case locked
    case unlocked
    case denied
}

/// The gate's privacy cover. Scene activity is kept on its own, because an unlock finishes asynchronously: one that
/// resumes after the owner has left keeps the cover up, and an absence past the lock interval in that gap still asks
/// again.
public struct JarvisPrivacyCover: Equatable, Sendable {
    public private(set) var isVisible: Bool
    private var isSceneActive = false
    private var backgroundedAt: Date?

    public init(isVisible: Bool = true) {
        self.isVisible = isVisible
    }

    /// The scene's phase when the gate appeared, which arrives as no change.
    public mutating func observe(isSceneActive: Bool) {
        self.isSceneActive = isSceneActive
    }

    /// Inactive, or in the background since `backgroundedAt`.
    public mutating func left(backgroundedAt: Date? = nil) {
        isSceneActive = false
        isVisible = true
        self.backgroundedAt = backgroundedAt ?? self.backgroundedAt
    }

    /// Back in front. True when the unlocked app was away too long: the cover stays until the owner is checked again.
    public mutating func returned(isUnlocked: Bool, now: Date, policy: JarvisGatePolicy) -> Bool {
        isSceneActive = true
        if isUnlocked {
            let locks = policy.shouldLock(lastBackgroundedAt: backgroundedAt, now: now)
            backgroundedAt = nil
            if locks { return true }
        }
        isVisible = false
        return false
    }

    /// Only an absence after an attempt started can ask again.
    public mutating func authenticationStarted() {
        backgroundedAt = nil
    }

    /// An unlock finished. True when the owner was away too long while it was suspended: ask again. Otherwise the cover
    /// lifts only if the app is in front now; if not, `returned` lifts it.
    public mutating func unlockFinished(now: Date, policy: JarvisGatePolicy) -> Bool {
        if isSceneActive {
            if policy.shouldLock(lastBackgroundedAt: backgroundedAt, now: now) { return true }
            backgroundedAt = nil
        }
        isVisible = !isSceneActive
        return false
    }
}

public struct JarvisGatePolicy: Sendable {
    /// Thirty minutes in the background before Face ID is asked again (the Settings design).
    public static let defaultLockInterval: TimeInterval = 1_800

    public let lockInterval: TimeInterval

    public init(lockInterval: TimeInterval = Self.defaultLockInterval) {
        self.lockInterval = max(lockInterval, 0)
    }

    public func shouldLock(
        lastBackgroundedAt: Date?,
        now: Date,
        isColdStart: Bool = false
    ) -> Bool {
        guard !isColdStart else { return true }
        guard let lastBackgroundedAt else { return false }
        return now.timeIntervalSince(lastBackgroundedAt) >= lockInterval
    }

    public func decision(
        tokenPresent: Bool,
        tokenExpired: Bool = false,
        accountDenied: Bool = false,
        isLocked: Bool
    ) -> JarvisGateDecision {
        if accountDenied { return .denied }
        guard tokenPresent, !tokenExpired else { return .signIn }
        return isLocked ? .locked : .unlocked
    }
}
