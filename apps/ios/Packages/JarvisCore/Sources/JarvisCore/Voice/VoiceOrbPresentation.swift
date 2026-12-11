import Foundation

/// How a voice session reads on the filament orb, and how the Voice stage sits around it. Pure values so the
/// mapping is testable without a screen; the numbers are `.jv-vx--phone` in the design's `bundle.css`.
public enum VoiceOrbPresentation {
    /// Connecting, listening, thinking, acting (a tool is running), speaking, reconnecting and error, the orb's own
    /// states. Mute never changes the state: the orb takes it as `isMicMuted`.
    public static func orbState(
        for voiceState: VoiceSessionState,
        isRunningTool: Bool = false,
        isBlocked: Bool = false,
        isHidden: Bool = false
    ) -> JarvisFilamentOrbState {
        if isHidden { return .off }
        if isBlocked { return .error }
        switch voiceState {
        case .idle, .connecting: return .connecting
        case .listening: return isRunningTool ? .acting : .listening
        case .thinking: return isRunningTool ? .acting : .thinking
        case .speaking: return .speaking
        case .reconnecting: return .reconnecting
        case .failed: return .error
        case .ended: return .off
        }
    }

    /// The playback level while Jarvis speaks and the microphone level while it listens. Nil lets the orb use its
    /// own gentle voice (a muted microphone, or a state that does not follow sound).
    public static func audioLevel(
        for voiceState: VoiceSessionState, isMuted: Bool, playback: Double, capture: Double
    ) -> Double? {
        switch voiceState {
        case .speaking: return clamp(playback)
        case .listening: return isMuted ? nil : clamp(capture)
        default: return nil
        }
    }

    private static func clamp(_ value: Double) -> Double {
        value.isFinite ? min(1, max(0, value)) : 0
    }

    /// "try 2 of 8" under the orb while the session reconnects; nil when no attempt number is known yet.
    public static func reconnectAttempt(_ voiceState: VoiceSessionState) -> (attempt: Int, maximum: Int)? {
        guard case .reconnecting(let attempt) = voiceState, attempt > 0 else { return nil }
        let maximum = VoiceReconnectPolicy().maximumAttempts
        return (min(attempt, maximum), maximum)
    }
}

/// Where the orb and the window sit on the phone Voice stage, in points from the top of the safe area.
public struct VoiceStageLayout: Equatable, Sendable {
    public var orbDiameter: Double
    public var orbTopMargin: Double
    public var orbBottomMargin: Double
    public var orbOpacity: Double
    public var orbBlur: Double
    /// Where the window starts and how tall it is. Only used while a window is shown.
    public var windowTop: Double
    public var windowHeight: Double

    public static let columnTopInset = 30.0
    public static let columnGap = 6.0
    public static let stateHeight = 20.0
    public static let captionsHeight = 132.0
    public static let standardWindowHeight = 358.0

    /// The design sizes stretched to the phone, so the height left between the column and the controls is used
    /// instead of an empty band. `availableHeight` runs from the top of the column to the top of the controls and
    /// `maximumOrbDiameter` is the widest the orb may get. The captions are flexible, so they take whatever the
    /// orb and the window leave. A phone no taller than the design gets the design sizes.
    public static func fitting(
        hasWindow: Bool,
        captionsVisible: Bool,
        availableHeight: Double,
        maximumOrbDiameter: Double
    ) -> VoiceStageLayout {
        var layout = make(hasWindow: hasWindow, captionsVisible: captionsVisible)
        let orbBlock = layout.orbTopMargin + layout.orbDiameter + layout.orbBottomMargin
        let column = orbBlock + columnGap + stateHeight
        let baseDiameter = layout.orbDiameter
        func grown(_ extra: Double) -> Double {
            max(0, min(extra, maximumOrbDiameter - baseDiameter))
        }
        switch (captionsVisible, hasWindow) {
        case (true, false):
            let extra = max(0, availableHeight - column - columnGap - captionsHeight)
            layout.orbDiameter += grown(extra / 2)
        case (true, true):
            // The window grows with the orb under it, so the captions still start right below the window.
            let shift = max(0, availableHeight - column - columnGap - captionsHeight) / 2
            let growth = grown(shift)
            layout.orbDiameter += growth
            layout.orbBottomMargin += shift - growth
            layout.windowHeight += shift
        case (false, false):
            let extra = max(0, availableHeight - column)
            let growth = grown(extra)
            layout.orbDiameter += growth
            layout.orbTopMargin += (extra - growth) / 2
        case (false, true):
            let bottom = layout.windowTop + layout.windowHeight
            layout.windowHeight += max(0, availableHeight + columnTopInset - bottom)
        }
        return layout
    }

    /// Captions on: the orb is 320 pt; a window covers it and the orb dims to 16 % with a 1.5 pt blur while it keeps
    /// moving. Captions off: the orb grows to 340 pt; with a window it moves up and shrinks to 216 pt, undimmed, and
    /// the window starts below it.
    public static func make(hasWindow: Bool, captionsVisible: Bool) -> VoiceStageLayout {
        switch (captionsVisible, hasWindow) {
        case (true, false):
            return .init(orbDiameter: 320, orbTopMargin: 0, orbBottomMargin: 0, orbOpacity: 1, orbBlur: 0,
                         windowTop: 0, windowHeight: standardWindowHeight)
        case (true, true):
            return .init(orbDiameter: 320, orbTopMargin: 0, orbBottomMargin: 0, orbOpacity: 0.16, orbBlur: 1.5,
                         windowTop: 0, windowHeight: standardWindowHeight)
        case (false, false):
            return .init(orbDiameter: 340, orbTopMargin: 56, orbBottomMargin: 0, orbOpacity: 1, orbBlur: 0,
                         windowTop: 250, windowHeight: standardWindowHeight)
        case (false, true):
            return .init(orbDiameter: 216, orbTopMargin: -26, orbBottomMargin: -8, orbOpacity: 1, orbBlur: 0,
                         windowTop: 250, windowHeight: standardWindowHeight)
        }
    }
}

public extension JarvisFilamentOrbColor {
    init(_ color: JarvisRGBA) {
        self.init(red: color.red, green: color.green, blue: color.blue)
    }
}

public extension JarvisFilamentOrbColors {
    /// The orb takes its four colours from the token layer, never from its own table.
    init(tokens: JarvisColorTokens) {
        self.init(
            ink: JarvisFilamentOrbColor(tokens.ink),
            accent: JarvisFilamentOrbColor(tokens.accent),
            caution: JarvisFilamentOrbColor(tokens.caution),
            critical: JarvisFilamentOrbColor(tokens.critical)
        )
    }
}
