import Foundation

/// Turns a device fix into the saved home-location setting that the weather tool reads, so the assistant has the
/// device's position once Location Services permission is granted. Coordinates are rounded to about one kilometre.
public enum DeviceLocationSettings {
    public enum Authorization: String, Sendable {
        case notDetermined = "not_determined"
        case denied
        case restricted
        case whenInUse = "authorized_when_in_use"
        case always = "authorized_always"
    }

    /// Background movement tracking is opt-in. When In Use can run an explicitly enabled background session;
    /// only Always authorization permits iOS to relaunch the app for a significant-change event.
    public static func shouldMonitorSignificantChanges(
        authorization: Authorization,
        enabled: Bool,
        sourceEnabled: Bool
    ) -> Bool {
        enabled && sourceEnabled && (authorization == .whenInUse || authorization == .always)
    }

    public static func shouldHoldBackgroundSession(authorization: Authorization, enabled: Bool) -> Bool {
        enabled && authorization == .whenInUse
    }

    public static func canRelaunchForSignificantChanges(authorization: Authorization, enabled: Bool) -> Bool {
        enabled && authorization == .always
    }

    /// Background location writes require a positively confirmed owner source state; unknown state is denied.
    public static func allowsBackgroundWrite(sourceEnabled: Bool?) -> Bool {
        sourceEnabled == true
    }

    /// Once a newer fix is queued, an older asynchronous reverse-geocode or settings write must not overtake it.
    public static func shouldWriteLatestObservation(
        observedAt: TimeInterval,
        newestRequestedAt: TimeInterval,
        latestPersistedAt: TimeInterval
    ) -> Bool {
        observedAt >= newestRequestedAt && observedAt > latestPersistedAt
    }

    public static func patch(
        city: String,
        latitude: Double,
        longitude: Double,
        observedAt: Date = Date()
    ) -> JarvisSettingsPatch? {
        guard latitude.isFinite, longitude.isFinite,
              (-90...90).contains(latitude), (-180...180).contains(longitude) else { return nil }
        let trimmed = String(city.trimmingCharacters(in: .whitespacesAndNewlines).prefix(100))
        guard !trimmed.isEmpty else { return nil }
        return JarvisSettingsPatch(areas: [
            "location": [
                "city": .string(trimmed),
                "latitude": .number(rounded(latitude)),
                "longitude": .number(rounded(longitude)),
                "observedAt": .string(ISO8601DateFormatter().string(from: observedAt)),
                "permission": .string("granted"),
            ],
        ])
    }

    public static func permissionPatch(_ permission: String) -> JarvisSettingsPatch? {
        guard ["unknown", "not_determined", "denied", "restricted"].contains(permission) else { return nil }
        return JarvisSettingsPatch(areas: ["location": ["permission": .string(permission)]])
    }

    public static func rounded(_ value: Double) -> Double {
        (value * 100).rounded() / 100
    }
}
