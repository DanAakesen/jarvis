import Combine
import CoreLocation
import Foundation
import JarvisCore
import UIKit

/// Keeps the existing coarse device context fresh. Background movement updates require an explicit in-app opt-in;
/// this service never requests Always authorization.
@MainActor
final class JarvisDeviceLocation: NSObject, CLLocationManagerDelegate, ObservableObject {
    static let shared = JarvisDeviceLocation()

    private let manager = CLLocationManager()
    private var continuation: CheckedContinuation<CLLocation?, Never>?
    private var settingsClient: JarvisSettingsClient?
    private var proactiveClient: JarvisProactiveClient?
    private var backgroundActivitySession: CLBackgroundActivitySession?
    private var monitoringSignificantChanges = false
    private var syncInProgress = false
    private var canStartWhenInUseBackgroundSession = false
    private var persistenceTail: Task<Void, Never>?
    private var newestRequestedLocationAt = UserDefaults.standard.double(forKey: latestLocationTimestampKey)
    private var latestPersistedLocationAt = UserDefaults.standard.double(forKey: persistedLocationTimestampKey)

    @Published private(set) var backgroundUpdatesEnabled = UserDefaults.standard.bool(forKey: backgroundEnabledKey)
    @Published private(set) var authorizationStatus: CLAuthorizationStatus = .notDetermined
    @Published private(set) var locationSourceEnabled = UserDefaults.standard.object(forKey: sourceEnabledKey) as? Bool

    private static let backgroundEnabledKey = "jarvis.deviceLocation.backgroundUpdatesEnabled"
    private static let sourceEnabledKey = "jarvis.deviceLocation.proactiveSourceEnabled"
    private static let lastSyncKey = "jarvis.deviceLocation.lastSync"
    private static let lastPermissionKey = "jarvis.deviceLocation.lastPermission"
    private static let pendingSyncKey = "jarvis.deviceLocation.pendingSync"
    private static let latestLocationTimestampKey = "jarvis.deviceLocation.latestRequestedTimestamp"
    private static let persistedLocationTimestampKey = "jarvis.deviceLocation.latestPersistedTimestamp"

    /// The Location source is on and iPhone lets Jarvis read it.
    var isSharingLocation: Bool {
        locationSourceEnabled == true && [.authorizedAlways, .authorizedWhenInUse].contains(authorizationStatus)
    }

    override init() {
        super.init()
        manager.delegate = self
        manager.desiredAccuracy = kCLLocationAccuracyKilometer
        authorizationStatus = manager.authorizationStatus
    }

    /// Connects the signed-in settings client and restores an explicitly enabled movement monitor.
    func activate(using settings: JarvisSettingsClient, proactive: JarvisProactiveClient? = nil) {
        settingsClient = settings
        if let proactive { proactiveClient = proactive }
        canStartWhenInUseBackgroundSession = true
        authorizationStatus = manager.authorizationStatus
        applyBackgroundMonitoring()
    }

    func refreshAuthorizationStatus() {
        canStartWhenInUseBackgroundSession = true
        authorizationStatus = manager.authorizationStatus
        applyBackgroundMonitoring()
    }

    /// Called by the app delegate before SwiftUI creates the main scene, including Core Location relaunches.
    func activateAtLaunch(
        using settings: JarvisSettingsClient?,
        proactive: JarvisProactiveClient?,
        locationWake: Bool,
        allowWhenInUseBackgroundSession: Bool
    ) {
        if let settings { settingsClient = settings }
        if let proactive { proactiveClient = proactive }
        canStartWhenInUseBackgroundSession = allowWhenInUseBackgroundSession
        if locationWake { UserDefaults.standard.set(true, forKey: Self.pendingSyncKey) }
        authorizationStatus = manager.authorizationStatus
        applyBackgroundMonitoring()
    }

    /// This is a separate, user-controlled choice. Enabling it requests only When In Use permission if needed.
    func setBackgroundUpdatesEnabled(_ enabled: Bool) {
        guard !enabled || locationSourceEnabled == true else { return }
        backgroundUpdatesEnabled = enabled
        UserDefaults.standard.set(enabled, forKey: Self.backgroundEnabledKey)
        if enabled && manager.authorizationStatus == .notDetermined {
            manager.requestWhenInUseAuthorization()
        }
        applyBackgroundMonitoring()
    }

    func setLocationSourceEnabled(_ enabled: Bool) {
        locationSourceEnabled = enabled
        UserDefaults.standard.set(enabled, forKey: Self.sourceEnabledKey)
        if !enabled {
            backgroundUpdatesEnabled = false
            UserDefaults.standard.set(false, forKey: Self.backgroundEnabledKey)
            UserDefaults.standard.set(false, forKey: Self.pendingSyncKey)
        }
        applyBackgroundMonitoring()
    }

    func disableBackgroundUpdatesForAccountSuspension() {
        backgroundUpdatesEnabled = false
        UserDefaults.standard.set(false, forKey: Self.backgroundEnabledKey)
        UserDefaults.standard.set(false, forKey: Self.pendingSyncKey)
        applyBackgroundMonitoring()
    }

    /// Returns true when the saved location was updated. Foreground activation can force a refresh after resume;
    /// ordinary polling remains limited to once per hour.
    @discardableResult
    func sync(using settings: JarvisSettingsClient, force: Bool = false) async -> Bool {
        guard !syncInProgress else { return false }
        syncInProgress = true
        defer { syncInProgress = false }
        settingsClient = settings
        authorizationStatus = manager.authorizationStatus
        applyBackgroundMonitoring()

        let last = UserDefaults.standard.double(forKey: Self.lastSyncKey)
        let previous = UserDefaults.standard.object(forKey: Self.lastPermissionKey) as? Int
        let permissionChanged = Int(manager.authorizationStatus.rawValue) != previous
        let pending = UserDefaults.standard.bool(forKey: Self.pendingSyncKey)
        guard force || pending || permissionChanged || Date().timeIntervalSince1970 - last > 3600 else { return false }

        if manager.authorizationStatus == .notDetermined {
            // Existing foreground behavior: only request When In Use; background monitoring never broadens access.
            manager.requestWhenInUseAuthorization()
            for _ in 0..<60 where manager.authorizationStatus == .notDetermined {
                do { try await Task.sleep(for: .milliseconds(500)) } catch { return false }
            }
        }
        let authorization = manager.authorizationStatus
        func recordSync() {
            UserDefaults.standard.set(Int(authorization.rawValue), forKey: Self.lastPermissionKey)
            UserDefaults.standard.set(Date().timeIntervalSince1970, forKey: Self.lastSyncKey)
            if newestRequestedLocationAt <= latestPersistedLocationAt {
                UserDefaults.standard.set(false, forKey: Self.pendingSyncKey)
            }
        }
        if authorization == .notDetermined {
            if let patch = DeviceLocationSettings.permissionPatch("not_determined"),
               (try? await settings.saveSettings(patch)) != nil {
                recordSync()
            }
            return false
        }
        if authorization == .denied || authorization == .restricted {
            let value = authorization == .denied ? "denied" : "restricted"
            if let patch = DeviceLocationSettings.permissionPatch(value),
               (try? await settings.saveSettings(patch)) != nil {
                recordSync()
            }
            return false
        }
        guard authorization == .authorizedWhenInUse || authorization == .authorizedAlways,
              let location = await currentLocation(forceFresh: force),
              !Task.isCancelled, manager.authorizationStatus == authorization else { return false }
        UserDefaults.standard.set(true, forKey: Self.pendingSyncKey)
        guard await persist(location, using: settings, authorization: authorization) else { return false }
        recordSync()
        return true
    }

    private func persist(
        _ location: CLLocation,
        using settings: JarvisSettingsClient,
        authorization: CLAuthorizationStatus,
        backgroundOnly: Bool = false
    ) async -> Bool {
        let timestamp = location.timestamp.timeIntervalSince1970
        guard timestamp >= latestPersistedLocationAt else { return false }
        newestRequestedLocationAt = max(newestRequestedLocationAt, timestamp)
        UserDefaults.standard.set(newestRequestedLocationAt, forKey: Self.latestLocationTimestampKey)
        if timestamp <= latestPersistedLocationAt { return true }

        let previous = persistenceTail
        let operation = Task { @MainActor [weak self] in
            guard let self else { return false }
            await previous?.value
            guard DeviceLocationSettings.shouldWriteLatestObservation(
                observedAt: timestamp,
                newestRequestedAt: self.newestRequestedLocationAt,
                latestPersistedAt: self.latestPersistedLocationAt
            ) else { return timestamp <= self.latestPersistedLocationAt }
            let success = await self.writeLocation(
                location, using: settings, authorization: authorization, backgroundOnly: backgroundOnly
            )
            if success {
                self.latestPersistedLocationAt = max(self.latestPersistedLocationAt, timestamp)
                UserDefaults.standard.set(self.latestPersistedLocationAt, forKey: Self.persistedLocationTimestampKey)
                if self.newestRequestedLocationAt <= self.latestPersistedLocationAt {
                    UserDefaults.standard.set(false, forKey: Self.pendingSyncKey)
                }
            }
            return success
        }
        persistenceTail = Task { @MainActor in _ = await operation.value }
        return await operation.value
    }

    private func writeLocation(
        _ location: CLLocation,
        using settings: JarvisSettingsClient,
        authorization: CLAuthorizationStatus,
        backgroundOnly: Bool
    ) async -> Bool {
        guard isFresh(location),
              let placemark = try? await CLGeocoder().reverseGeocodeLocation(location).first,
              !Task.isCancelled,
              location.timestamp.timeIntervalSince1970 >= newestRequestedLocationAt,
              !backgroundOnly || (backgroundUpdatesEnabled && locationSourceEnabled == true),
              manager.authorizationStatus == authorization,
              let city = placemark.locality ?? placemark.administrativeArea,
              let patch = DeviceLocationSettings.patch(
                city: city,
                latitude: location.coordinate.latitude,
                longitude: location.coordinate.longitude,
                observedAt: location.timestamp
              ) else { return false }
        if backgroundOnly {
            // The cached local source gate can be stale while the app is suspended. Verify the
            // authenticated owner's current PI setting immediately before every background write.
            guard let proactiveClient,
                  let config = try? await proactiveClient.settings() else { return false }
            let sourceEnabled = DeviceLocationSettings.allowsBackgroundWrite(
                sourceEnabled: config.sources.first(where: { $0.id == .location })?.enabled
            )
            guard sourceEnabled, backgroundUpdatesEnabled, manager.authorizationStatus == authorization else {
                if !sourceEnabled { setLocationSourceEnabled(false) }
                return false
            }
        }
        do {
            _ = try await settings.saveSettings(patch)
            return true
        } catch {
            if let error = error as? JarvisSettingsClientError,
               (error == .signInRequired && !JarvisComposition.holdsSignIn)
                || error == .notOwner || error == .httpStatus(403) {
                disableBackgroundUpdatesForAccountSuspension()
                JarvisComposition.setAccountAccessSuspended(true)
                JarvisWatchBridge.shared.stopVoiceForLostAccess()
            }
            return false
        }
    }

    private func currentLocation(forceFresh: Bool) async -> CLLocation? {
        if !forceFresh, let cached = manager.location, abs(cached.timestamp.timeIntervalSinceNow) < 900 { return cached }
        return await withCheckedContinuation { continuation in
            self.continuation = continuation
            manager.requestLocation()
        }
    }

    private func authorizationKey(_ status: CLAuthorizationStatus) -> DeviceLocationSettings.Authorization {
        switch status {
        case .authorizedAlways: .always
        case .authorizedWhenInUse: .whenInUse
        case .denied: .denied
        case .restricted: .restricted
        default: .notDetermined
        }
    }

    private func applyBackgroundMonitoring() {
        let authorization = authorizationKey(manager.authorizationStatus)
        let shouldMonitor = DeviceLocationSettings.shouldMonitorSignificantChanges(
            authorization: authorization,
            enabled: backgroundUpdatesEnabled,
            sourceEnabled: locationSourceEnabled == true
        ) && (authorization == .always || canStartWhenInUseBackgroundSession)
        if shouldMonitor {
            if DeviceLocationSettings.shouldHoldBackgroundSession(
                authorization: authorization, enabled: backgroundUpdatesEnabled
            ) {
                if backgroundActivitySession == nil { backgroundActivitySession = CLBackgroundActivitySession() }
            } else {
                backgroundActivitySession?.invalidate()
                backgroundActivitySession = nil
            }
            manager.allowsBackgroundLocationUpdates = true
            manager.showsBackgroundLocationIndicator = true
            if !monitoringSignificantChanges {
                manager.startMonitoringSignificantLocationChanges()
                monitoringSignificantChanges = CLLocationManager.significantLocationChangeMonitoringAvailable()
            }
        } else {
            if monitoringSignificantChanges { manager.stopMonitoringSignificantLocationChanges() }
            monitoringSignificantChanges = false
            manager.allowsBackgroundLocationUpdates = false
            manager.showsBackgroundLocationIndicator = false
            backgroundActivitySession?.invalidate()
            backgroundActivitySession = nil
        }
    }

    private func authorizationDidChange(_ status: CLAuthorizationStatus) {
        authorizationStatus = status
        applyBackgroundMonitoring()
    }

    private func isFresh(_ location: CLLocation) -> Bool {
        let age = Date().timeIntervalSince(location.timestamp)
        return location.horizontalAccuracy >= 0 && age >= -60 && age < 15 * 60
    }

    private func markPendingAndPersist(_ location: CLLocation) {
        guard backgroundUpdatesEnabled,
              let settingsClient,
              [.authorizedAlways, .authorizedWhenInUse].contains(manager.authorizationStatus) else { return }
        UserDefaults.standard.set(true, forKey: Self.pendingSyncKey)
        let authorization = manager.authorizationStatus
        let backgroundTask = UIApplication.shared.beginBackgroundTask(withName: "Save coarse location context")
        Task { @MainActor [weak self] in
            defer {
                if backgroundTask != .invalid { UIApplication.shared.endBackgroundTask(backgroundTask) }
            }
            guard let self else { return }
            if await persist(
                location, using: settingsClient, authorization: authorization, backgroundOnly: true
            ) {
                UserDefaults.standard.set(Int(authorization.rawValue), forKey: Self.lastPermissionKey)
                UserDefaults.standard.set(Date().timeIntervalSince1970, forKey: Self.lastSyncKey)
                if newestRequestedLocationAt <= latestPersistedLocationAt {
                    UserDefaults.standard.set(false, forKey: Self.pendingSyncKey)
                }
            }
        }
    }

    nonisolated func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
        let authorization = manager.authorizationStatus
        Task { @MainActor [weak self] in self?.authorizationDidChange(authorization) }
    }

    nonisolated func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
        guard let location = locations.last else { return }
        Task { @MainActor [weak self] in
            guard let self else { return }
            let foregroundSyncOwnsFix = continuation != nil || syncInProgress
            continuation?.resume(returning: location)
            continuation = nil
            if !foregroundSyncOwnsFix { markPendingAndPersist(location) }
        }
    }

    nonisolated func locationManager(_ manager: CLLocationManager, didFailWithError error: Error) {
        Task { @MainActor [weak self] in
            self?.continuation?.resume(returning: nil)
            self?.continuation = nil
        }
    }
}
