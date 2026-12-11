import CoreLocation
import JarvisCore
import SwiftUI
import UIKit

/// A separate opt-in beside the Proactive Location source. It controls device-side wakeups, not the backend source switch.
struct JarvisBackgroundLocationControl: View {
    @Environment(\.scenePhase) private var scenePhase
    @StateObject private var location = JarvisDeviceLocation.shared
    let language: JarvisAppLanguage
    let isLocationSourceEnabled: Bool

    private func text(_ key: JarvisInsightsLocalizationKey) -> String {
        JarvisInsightsLocalization.string(key, language: language)
    }

    private var statusText: String {
        guard isLocationSourceEnabled else { return text(.proactiveBackgroundLocationSourceOffStatus) }
        return switch location.authorizationStatus {
        case .denied, .restricted:
            text(.proactiveBackgroundLocationPermissionStatus)
        case .authorizedAlways where location.backgroundUpdatesEnabled:
            text(.proactiveBackgroundLocationAlwaysStatus)
        case .authorizedAlways:
            text(.proactiveBackgroundLocationAlwaysOffStatus)
        case .authorizedWhenInUse where location.backgroundUpdatesEnabled:
            text(.proactiveBackgroundLocationWhenInUseStatus)
        case .authorizedWhenInUse:
            text(.proactiveBackgroundLocationWhenInUseOffStatus)
        case .notDetermined:
            text(.proactiveBackgroundLocationPermissionStatus)
        default:
            text(.proactiveBackgroundLocationOffStatus)
        }
    }

    var body: some View {
        JarvisThemeVStack(alignment: .leading, spacing: .xSmall) {
            JarvisSettingsSwitch(title: text(.proactiveBackgroundLocationUpdates), isOn: Binding(
                get: { location.backgroundUpdatesEnabled },
                set: { location.setBackgroundUpdatesEnabled($0) }
            ))
            .disabled(!isLocationSourceEnabled)
            .accessibilityIdentifier("proactive.location.background.enabled")
            Text(text(.proactiveBackgroundLocationExplanation))
                .font(JarvisFont.font(.caption))
                .foregroundStyle(JarvisTextTone.secondary.style)
            Text(statusText)
                .font(JarvisFont.font(.caption))
                .foregroundStyle(JarvisTextTone.secondary.style)
                .accessibilityIdentifier("proactive.location.background.status")
            JarvisLabelledButton(
                title: text(.proactiveOpenLocationSettings),
                systemImage: "location",
                identifier: "proactive.location.background.openSettings",
                action: openLocationSettings
            )
        }
        .onChange(of: scenePhase) { _, phase in
            guard phase == .active else { return }
            location.refreshAuthorizationStatus()
        }
    }

    private func openLocationSettings() {
        guard let url = URL(string: UIApplication.openSettingsURLString) else { return }
        UIApplication.shared.open(url)
    }
}
