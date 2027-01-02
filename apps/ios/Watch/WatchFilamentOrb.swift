import JarvisCore
import SwiftUI

/// The filament orb on the Watch, from the same JarvisCore view the iPhone uses, in the theme's colours and capped
/// at 30 frames a second. The Watch only knows the iPhone's status words, so the state comes from
/// `JarvisOrbActivity(watchVoiceStatus:isMuted:)`.
struct WatchFilamentOrb: View {
    let activity: JarvisOrbActivity
    /// The microphone is muted. The design does not make that an orb state: the orb keeps its state and stops
    /// following the voice, which the filament orb does while listening.
    var isMicMuted = false
    let size: CGFloat
    var isPaused = false
    /// Draws one still picture of the state, whatever Appearance > Motion says.
    /// Otherwise the speed follows Appearance > Motion and Reduce Motion, as everywhere else.
    var isStill = false
    /// Overrides the state derived from `activity`, for the broken orb of a lost iPhone.
    var state: JarvisFilamentOrbState?

    var body: some View {
        JarvisFilamentOrb(state: state ?? Self.state(for: activity), isMicMuted: isMicMuted || activity == .muted,
                          colors: WatchColor.orb, motionScale: isStill ? 0 : nil, isPaused: isPaused,
                          maximumFramesPerSecond: WatchDesignMetrics.orbFramesPerSecond)
            .frame(width: size, height: size)
    }

    static func state(for activity: JarvisOrbActivity) -> JarvisFilamentOrbState {
        switch activity {
        case .idle, .calm: .idle
        case .muted, .listening: .listening
        case .signingIn: .connecting
        case .thinking: .thinking
        case .tool: .acting
        case .speaking: .speaking
        case .reconnecting: .reconnecting
        case .offline: .off
        }
    }
}
