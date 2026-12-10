import JarvisCore
import SwiftUI

/// The filament orb on the Watch, from the same JarvisCore view the iPhone uses, in the theme's colours and capped
/// at 30 frames a second. The Watch only knows the iPhone's status words, so the state comes from
/// `JarvisOrbActivity(watchVoiceStatus:isMuted:)`. The lattice `WatchOrb` stays for the widgets.
struct WatchFilamentOrb: View {
    let activity: JarvisOrbActivity
    let size: CGFloat
    var isPaused = false

    var body: some View {
        JarvisFilamentOrb(state: Self.state(for: activity), isMicMuted: activity == .muted,
                          colors: WatchColor.orb, isPaused: isPaused,
                          maximumFramesPerSecond: WatchDesignMetrics.orbFramesPerSecond)
            .frame(width: size, height: size)
    }

    static func state(for activity: JarvisOrbActivity) -> JarvisFilamentOrbState {
        switch activity {
        case .idle, .calm, .muted: .idle
        case .signingIn: .connecting
        case .listening: .listening
        case .thinking: .thinking
        case .tool: .acting
        case .speaking: .speaking
        case .reconnecting: .reconnecting
        case .offline: .off
        }
    }
}
