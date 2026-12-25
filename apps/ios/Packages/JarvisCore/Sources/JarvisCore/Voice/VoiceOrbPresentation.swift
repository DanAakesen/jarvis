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

    /// The state line says Working while a tool runs (#2498, test 11): also once Jarvis already speaks about it, so real
    /// work is never hidden behind Thinking or Speaking. Opening the microphone and Microphone muted still come first,
    /// and the orb keeps following the speech. Nothing says Working without a tool event from the relay.
    public static func showsWorking(
        _ voiceState: VoiceSessionState, isRunningTool: Bool, isAudioReady: Bool, isMuted: Bool
    ) -> Bool {
        guard isRunningTool else { return false }
        switch voiceState {
        case .thinking, .speaking: return true
        case .listening: return isAudioReady && !isMuted
        case .idle, .connecting, .reconnecting, .failed, .ended: return false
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
    /// False only while the keyboard is up and the captions would not fit above the typed composer.
    public var showsCaptions = true

    public static let columnTopInset = 30.0
    public static let columnGap = 6.0
    public static let stateHeight = 20.0
    public static let captionsHeight = 132.0
    public static let compactCaptionsMinHeight = 96.0
    public static let stateToCaptionsGap = 12.0
    public static let standardWindowHeight = 358.0
    /// Smallest undimmed orb kept above the Working row when captions are off and a tall measured window (such as an
    /// Accessibility Dynamic Type chart) reclaims vertical space above the pager.
    public static let minimumOrbDiameterWithWindow = 88.0

    /// The design sizes stretched to the phone, so the height left between the column and the controls is used
    /// instead of an empty band. `availableHeight` runs from the top of the column to the top of the controls and
    /// `maximumOrbDiameter` is the widest the orb may get. The captions are flexible, so they take whatever the
    /// orb and the window leave. A phone no taller than the design gets the design sizes.
    /// `windowContentHeight` is the height a short window needs (its content and the Close row); nil fills the slot.
    /// A short window keeps that height and the stage closes up around it instead of leaving a gap: with captions the
    /// state line and captions follow right under it, without captions the orb above takes the room. When captions are
    /// off and a measured window needs more room than the default slot, the orb shrinks down to
    /// `minimumOrbDiameterWithWindow` while preserving the Working gap and bottom controls. `stateLineHeight` is the
    /// measured state line, taller at large text, so nothing under it is overlapped. `compactCaptionsMinimumHeight` is
    /// the Dynamic Type–scaled compact captions floor reserved below `Working` when captions and a window share the
    /// stage.
    public static func fitting(
        hasWindow: Bool,
        captionsVisible: Bool,
        availableHeight: Double,
        maximumOrbDiameter: Double,
        windowContentHeight: Double? = nil,
        stateLineHeight: Double = stateHeight,
        compactCaptionsMinimumHeight: Double = compactCaptionsMinHeight
    ) -> VoiceStageLayout {
        var layout = make(hasWindow: hasWindow, captionsVisible: captionsVisible)
        let stateExtra = max(0, stateLineHeight - stateHeight)
        let requestedCaptionsFloor = compactCaptionsMinimumHeight.isFinite
            ? max(compactCaptionsMinHeight, compactCaptionsMinimumHeight)
            : compactCaptionsMinHeight
        let effectiveCaptionsFloor = min(
            requestedCaptionsFloor,
            max(compactCaptionsMinHeight, availableHeight * 0.36)
        )
        let orbBlock = layout.orbTopMargin + layout.orbDiameter + layout.orbBottomMargin
        let column = orbBlock + columnGap + stateHeight + stateExtra
        let baseDiameter = layout.orbDiameter
        func grown(_ extra: Double, upTo limit: Double = maximumOrbDiameter) -> Double {
            max(0, min(extra, limit - baseDiameter))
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
            // Keep room for the measured Working / state line and Dynamic Type–scaled compact captions so the window
            // action row never overlaps the state line or squeezes readable captions below one line.
            let reservedBelowWindow = columnGap + stateLineHeight + stateToCaptionsGap + effectiveCaptionsFloor
            let maximumWindowHeight = max(0, availableHeight + columnTopInset - reservedBelowWindow - layout.windowTop)
            let enforcesAccessibilityBudget = stateExtra > 0 || effectiveCaptionsFloor > compactCaptionsMinHeight
            if enforcesAccessibilityBudget {
                layout.windowHeight = min(layout.windowHeight, maximumWindowHeight)
            }
            if let content = windowContentHeight {
                // A measured compact window (such as an hourly chart at Accessibility Dynamic Type) grows or shrinks
                // to fit its complete plot, axes and action row without clipping, capped so Working and compact
                // captions keep their reserved space below while expanded values remain scrollable.
                let fitted = min(content, maximumWindowHeight)
                let block = max(0, layout.windowTop + fitted - columnTopInset)
                layout.windowHeight = fitted
                layout.orbDiameter = min(layout.orbDiameter, block)
                layout.orbTopMargin = 0
                layout.orbBottomMargin = block - layout.orbDiameter
            } else if enforcesAccessibilityBudget {
                // Align the dimmed orb block to the window bottom so the measured state line starts cleanly below the
                // action row even when the window fills its slot or expands values.
                let block = max(0, layout.windowTop + layout.windowHeight - columnTopInset)
                layout.orbDiameter = min(layout.orbDiameter, block)
                layout.orbTopMargin = 0
                layout.orbBottomMargin = block - layout.orbDiameter
            }
        case (false, false):
            let extra = max(0, availableHeight - column)
            let growth = grown(extra)
            layout.orbDiameter += growth
            layout.orbTopMargin += (extra - growth) / 2
        case (false, true):
            layout.windowTop += stateExtra
            let bottom = layout.windowTop + layout.windowHeight
            if stateExtra > 0 {
                layout.windowHeight = max(0, availableHeight + columnTopInset - layout.windowTop)
            } else {
                layout.windowHeight += max(0, availableHeight + columnTopInset - bottom)
            }
            if let content = windowContentHeight, content.isFinite, content > 0 {
                if content < layout.windowHeight {
                    // The orb above takes the room the short window leaves, up to its size without a window, and what is
                    // still left is shared above and below, so the orb, state line and window stay one group.
                    let spare = layout.windowHeight - content
                    let limit = min(maximumOrbDiameter, make(hasWindow: false, captionsVisible: false).orbDiameter)
                    let growth = grown(spare, upTo: limit)
                    let margin = (spare - growth) / 2
                    layout.orbDiameter += growth
                    layout.orbTopMargin += margin
                    layout.windowTop += growth + margin
                    layout.windowHeight = content
                } else if content > layout.windowHeight {
                    // Reclaim only as much orb height as needed (down to `minimumOrbDiameterWithWindow`) so large-text
                    // charts fit without clipping while keeping the orb, Working row gap and controls intact.
                    let maxReclaim = max(0, layout.orbDiameter - minimumOrbDiameterWithWindow)
                    let reclaim = min(content - layout.windowHeight, maxReclaim)
                    layout.orbDiameter -= reclaim
                    layout.windowTop -= reclaim
                    layout.windowHeight += reclaim
                }
            }
        }
        return layout
    }

    /// The stage while the keyboard is up: the design sizes never shrink in `fitting`, so a keyboard taller than the
    /// space under the controls pushed the typed composer and Send below it. This packs the orb, the state line and the
    /// captions into `availableHeight` (the same span `fitting` takes, from the top of the column to the top of the
    /// controls) and never exceeds it unless the state line alone does not fit. The state line keeps its height, the
    /// orb shrinks from its design size (no smaller than `minimumOrbDiameterWithWindow` while there is room for it)
    /// and the captions keep their compact floor; when the floor and the smallest orb do not both fit, the captions
    /// are left out until the keyboard is down. No window is laid out, so `windowHeight` is zero.
    public static func compact(
        captionsVisible: Bool,
        availableHeight: Double,
        maximumOrbDiameter: Double,
        stateLineHeight: Double = stateHeight,
        compactCaptionsMinimumHeight: Double = compactCaptionsMinHeight
    ) -> VoiceStageLayout {
        let available = availableHeight.isFinite ? max(0, availableHeight) : 0
        let state = stateLineHeight.isFinite ? max(stateHeight, stateLineHeight) : stateHeight
        let captionsFloor = compactCaptionsMinimumHeight.isFinite
            ? max(compactCaptionsMinHeight, compactCaptionsMinimumHeight)
            : compactCaptionsMinHeight
        let designOrb = make(hasWindow: false, captionsVisible: captionsVisible).orbDiameter
        let ceiling = min(designOrb, maximumOrbDiameter.isFinite ? max(0, maximumOrbDiameter) : designOrb)
        let withoutCaptions = available - columnGap - state
        var showsCaptions = captionsVisible
        var orbRoom = withoutCaptions - (stateToCaptionsGap + captionsFloor)
        if showsCaptions, orbRoom < min(minimumOrbDiameterWithWindow, ceiling) {
            showsCaptions = false
        }
        if !showsCaptions { orbRoom = withoutCaptions }
        return .init(orbDiameter: max(0, min(ceiling, orbRoom)), orbTopMargin: 0, orbBottomMargin: 0, orbOpacity: 1,
                     orbBlur: 0, windowTop: 0, windowHeight: 0, showsCaptions: showsCaptions)
    }

    /// The largest orb under the small camera preview (the approved 276 pt canvas drawn at 88 %).
    public static let underPreviewOrbDiameter = 243.0

    /// The stage while the small camera preview is up: the orb starts under the preview and shrinks as far as it must
    /// (down to `minimumOrbDiameterWithWindow`), so the video covers neither the orb, the state line nor the captions.
    /// `previewBottom` is measured from the top of the safe area, `availableHeight` from the top of the column to the
    /// top of the controls.
    public static func underPreview(
        previewBottom: Double,
        availableHeight: Double,
        maximumOrbDiameter: Double,
        stateLineHeight: Double = stateHeight,
        compactCaptionsMinimumHeight: Double = compactCaptionsMinHeight
    ) -> VoiceStageLayout {
        let top = max(0, previewBottom - columnTopInset) + columnGap
        let state = max(stateHeight, stateLineHeight)
        let captionsFloor = max(compactCaptionsMinHeight, compactCaptionsMinimumHeight)
        let ceiling = min(underPreviewOrbDiameter, max(0, maximumOrbDiameter))
        let room = availableHeight - top - columnGap - state - stateToCaptionsGap - captionsFloor
        let diameter = max(min(minimumOrbDiameterWithWindow, ceiling), min(ceiling, room))
        return .init(orbDiameter: diameter, orbTopMargin: top, orbBottomMargin: 0, orbOpacity: 1, orbBlur: 0,
                     windowTop: 0, windowHeight: 0)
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
