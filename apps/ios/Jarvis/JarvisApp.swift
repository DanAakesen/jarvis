import JarvisCore
import SwiftUI

@main
struct JarvisApp: App {
    @UIApplicationDelegateAdaptor(JarvisAppDelegate.self) private var appDelegate

    var body: some Scene {
        WindowGroup {
            #if targetEnvironment(simulator)
            if JarvisViewTypeProbe.isRequested {
                JarvisViewTypeProbeView()
            } else {
                windowContent
            }
            #else
            windowContent
            #endif
        }
    }

    @ViewBuilder
    private var windowContent: some View {
        #if DEBUG
        if ProcessInfo.processInfo.arguments.contains("--component-gallery") {
            JarvisComponentGallery()
                .jarvisDesignRoot()
                .environment(\.jarvisThemeProfile, JarvisNativeAppearance.shared.themeProfile)
        } else if ProcessInfo.processInfo.arguments.contains("--orb-preview") {
            JarvisOrbPreviewScreen()
        } else if ProcessInfo.processInfo.arguments.contains("--graph-preview") {
            JarvisNotesGraphPreviewScreen()
                .jarvisDesignRoot()
                .environment(\.jarvisThemeProfile, JarvisNativeAppearance.shared.themeProfile)
        } else if ProcessInfo.processInfo.arguments.contains("--widgets-preview") {
            JarvisWidgetsPreviewScreen()
        } else if ProcessInfo.processInfo.arguments.contains("--activities-preview") {
            JarvisActivitiesPreviewScreen()
        } else if ProcessInfo.processInfo.arguments.contains("--health-preview") {
            JarvisHealthCardPreviewScreen()
                .jarvisDesignRoot()
                .environment(\.jarvisThemeProfile, JarvisNativeAppearance.shared.themeProfile)
        } else {
            #if targetEnvironment(simulator)
            if ProcessInfo.processInfo.arguments.contains("--widget-layout-gallery") {
                JarvisWidgetLayoutGallery()
            } else {
                appRoot
            }
            #else
            appRoot
            #endif
        }
        #else
        appRoot
        #endif
    }

    @ViewBuilder
    private var appRoot: some View {
        let root = Group {
            #if DEBUG && targetEnvironment(simulator)
            if ProcessInfo.processInfo.arguments.contains("--screenshot-voice-activity-fixture") {
                VoiceActivityScreenshotView()
            } else {
                JarvisGateRootView()
            }
            #else
            JarvisGateRootView()
            #endif
        }
        .jarvisDesignRoot()
        .jarvisBackdropRoot()
        #if DEBUG && targetEnvironment(simulator)
        if let appearance = JarvisAppearanceAudit.launchArgument {
            root
                .environment(\.jarvisThemeProfile, appearance.profile)
                .environment(\.colorScheme, appearance.colorScheme)
                .environment(\.dynamicTypeSize, appearance.dynamicTypeSize)
        } else {
            root.environment(\.jarvisThemeProfile, JarvisNativeAppearance.shared.themeProfile)
        }
        #else
        root.environment(\.jarvisThemeProfile, JarvisNativeAppearance.shared.themeProfile)
        #endif
    }
}

#if DEBUG && targetEnvironment(simulator)
/// Apply Appearance extremes to real navigation fixtures without writing owner settings.
private enum JarvisAppearanceAudit: String {
    case lightCompact = "light-compact"
    case darkSpacious = "dark-spacious"
    case darkComposer = "dark-composer-radius"
    /// The density, corners and text size (one step above the default) of a saved appearance seen on a phone
    /// (#2455); its material settings come with `--appearance-material=device-profile-a`.
    case deviceProfileA = "device-profile-a"

    static var launchArgument: Self? {
        let arguments = ProcessInfo.processInfo.arguments
        let prefix = "--appearance-audit="
        guard arguments.contains("--ui-test-navigation") || arguments.contains("--screenshot-health-fixture"),
              let value = arguments.first(where: { $0.hasPrefix(prefix) }) else { return nil }
        return Self(rawValue: String(value.dropFirst(prefix.count)))
    }

    var profile: JarvisThemeProfile {
        switch self {
        case .lightCompact: .init(density: .compact, radius: 0, motionScale: 0)
        case .darkSpacious: .init(density: .spacious, radius: 24, motionScale: 0)
        case .darkComposer: .init(radius: 8, motionScale: 0)
        case .deviceProfileA: .init(density: .cosy, radius: 48, motionScale: 1)
        }
    }

    var colorScheme: ColorScheme { self == .lightCompact ? .light : .dark }
    var dynamicTypeSize: DynamicTypeSize {
        switch self {
        case .lightCompact: .accessibility3
        case .deviceProfileA: .xLarge
        case .darkSpacious, .darkComposer: .large
        }
    }
    var reduceTransparency: Bool { self == .lightCompact }
}
#endif
