import Contacts
import CoreLocation
import JarvisCore

/// One foreground lookup. Passive device context uses its own coarse sync.
@MainActor
final class JarvisPreciseLocation: NSObject, CLLocationManagerDelegate {
    enum Purpose: String { case maps = "MapsSearch", directQuestion = "CurrentLocation" }

    enum Failure: Error {
        case denied, approximateOnly, noFix

        var message: String {
            switch self {
            case .denied: "Location access is off. Allow location access for Jarvis."
            case .approximateOnly: "Precise Location is off. Turn it on for Jarvis."
            case .noFix: "The iPhone could not get a fresh precise location. Try again."
            }
        }
    }

    private var precisionRequestFinished = false
    private lazy var manager: CLLocationManager = {
        let manager = CLLocationManager()
        manager.delegate = self
        manager.desiredAccuracy = kCLLocationAccuracyBest
        return manager
    }()

    func currentLocationAnswer() async throws -> WorkspaceLocationReceipt {
        let fix = try await self.fix(for: .directQuestion)
        try Task.checkCancellation()
        let geocoder = CLGeocoder()
        let (addresses, continuation) = AsyncStream<String>.makeStream()
        geocoder.reverseGeocodeLocation(CLLocation(latitude: fix.latitude, longitude: fix.longitude)) { placemarks, _ in
            // A placemark name can identify a person or business. Use only its postal street address.
            if let postal = placemarks?.first?.postalAddress,
               !postal.street.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                continuation.yield(CNPostalAddressFormatter.string(from: postal, style: .mailingAddress))
            }
            continuation.finish()
        }
        defer {
            geocoder.cancelGeocode()
            continuation.finish()
        }
        return try await fix.resolvingStreetAddress(from: addresses)
    }

    func fix(for purpose: Purpose) async throws -> WorkspaceLocationReceipt {
        // Leave time in the workspace deadline for a Maps search and its route.
        let clock = ContinuousClock()
        let deadline = clock.now.advanced(by: .seconds(16))
        try Task.checkCancellation()
        if manager.authorizationStatus == .notDetermined {
            manager.requestWhenInUseAuthorization()
            while manager.authorizationStatus == .notDetermined && clock.now < deadline {
                try await Task.sleep(for: .milliseconds(250))
            }
        }
        guard manager.authorizationStatus != .notDetermined else { throw Failure.noFix }
        guard [.authorizedWhenInUse, .authorizedAlways].contains(manager.authorizationStatus) else { throw Failure.denied }
        if manager.accuracyAuthorization == .reducedAccuracy && clock.now < deadline {
            precisionRequestFinished = false
            manager.requestTemporaryFullAccuracyAuthorization(withPurposeKey: purpose.rawValue) { [weak self] _ in
                Task { @MainActor [weak self] in self?.precisionRequestFinished = true }
            }
            while manager.accuracyAuthorization == .reducedAccuracy && !precisionRequestFinished && clock.now < deadline {
                try await Task.sleep(for: .milliseconds(250))
            }
        }
        guard manager.accuracyAuthorization == .fullAccuracy else { throw Failure.approximateOnly }
        guard clock.now < deadline else { throw Failure.noFix }
        manager.startUpdatingLocation()
        defer { manager.stopUpdatingLocation() }
        while clock.now < deadline {
            try Task.checkCancellation()
            guard [.authorizedWhenInUse, .authorizedAlways].contains(manager.authorizationStatus) else { throw Failure.denied }
            guard manager.accuracyAuthorization == .fullAccuracy else { throw Failure.approximateOnly }
            if let fix = manager.location,
               let receipt = WorkspaceLocationReceipt(latitude: fix.coordinate.latitude, longitude: fix.coordinate.longitude,
                   accuracyMeters: fix.horizontalAccuracy, observedAt: fix.timestamp) {
                return receipt
            }
            try await Task.sleep(for: .milliseconds(250))
        }
        throw Failure.noFix
    }
}
