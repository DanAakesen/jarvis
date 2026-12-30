import Foundation

/// The sizes of the Apple Watch app in the approved design (`ScreenWatchApp`), in points on a 208-wide screen. Pure
/// values so no Watch screen writes a number of its own; the colours come from `JarvisDesignPalette`, the motion
/// from `JarvisDesignTokens.Motion`, and the type is named below by role.
public enum WatchDesignMetrics {
    // MARK: Layout

    public static let pagePadding = 9.0
    public static let gap = 6.0
    public static let rowRadius = 14.0
    public static let rowMinHeight = 38.0
    public static let rowPaddingVertical = 4.0
    public static let rowPaddingHorizontal = 10.0
    public static let cardRadius = 16.0
    public static let cardPaddingTop = 8.0
    public static let cardPaddingHorizontal = 11.0
    public static let cardPaddingBottom = 9.0
    public static let tileRadius = 12.0
    public static let tileHeight = 34.0
    public static let bubbleRadius = 14.0
    public static let bubbleCornerTail = 4.0
    /// The widest a chat bubble gets, as a share of the screen.
    public static let bubbleMaxShare = 0.86
    /// Scrolled text fades out over this height below the top bar and above the composer.
    public static let edgeFade = 12.0
    /// The keyboard, mic and Send sit this far above the screen's bottom edge, and the Jarvis mark this far.
    public static let composerBottom = 11.0
    public static let markBottom = 8.0
    /// The system text field's own insets: the draft is measured with them, so the row wraps where the field wraps.
    public static let fieldInset = 16.0
    public static let fieldInsetVertical = 10.0

    // MARK: Controls

    public static let pillHeight = 40.0
    public static let smallPillHeight = 32.0
    public static let ringButton = 40.0
    public static let roundButton = 46.0
    public static let chatButton = 30.0
    public static let ringLine = 1.5
    /// A ring button that cannot be used is drawn at this strength.
    public static let disabledOpacity = 0.4
    public static let pressedOpacity = 0.7
    public static let tickCircle = 20.0
    public static let tickLine = 2.0
    public static let iconSmall = 12.0
    public static let icon = 15.0

    // MARK: Home rows

    public static let timeColumn = 36.0
    public static let dataBarWidth = 3.0
    public static let dataBarHeight = 22.0
    public static let meterHeight = 5.0

    // MARK: Voice

    public static let sessionOrb = 140.0
    public static let voiceOrb = 118.0
    public static let voiceOrbSpeaking = 54.0
    public static let voiceSmallButton = 36.0
    /// The small Jarvis mark under the conversation, which also starts voice.
    public static let markButton = 46.0
    public static let markImage = 34.0
    /// How many of the latest messages the session shows under the orb.
    public static let sessionMessages = 10
    public static let pageDot = 4.0
    public static let sparklineHeight = 12.0
    /// The orb is drawn at this many frames a second at most, to spare the battery.
    public static let orbFramesPerSecond = 30.0

    // MARK: Colour strengths

    /// The critical colour over black behind End and the not-sent mark.
    public static let criticalTint = 0.30

    // MARK: Composer lights

    /// The glow of the lights is blurred by this much and stroked this wide; the line itself is `ringLine`.
    public static let lightsGlowBlur = 4.0
    public static let lightsGlowWidth = 5.0
    public static let lightsGlowRoom = 10.0
    /// The send burst: a ring that grows from the button to this scale in `sendPulseSeconds`.
    public static let sendPulseScale = 1.7
    public static let sendPulseSeconds = 0.6

    // MARK: Type

    /// The Watch's text styles. Where the type scale in `JarvisDesignTokens` names the style it is used; the sizes
    /// the Watch design adds (a headline, row titles, a reply) sit here beside them.
    public enum TextRole: CaseIterable, Sendable {
        case number, headline, rowTitle, body, reply, bubble, state, pill, label, time, caption, small

        public var style: JarvisTypeStyle {
            switch self {
            case .number: JarvisDesignTokens.typeStyle(.watchNum)
            case .body: JarvisDesignTokens.typeStyle(.watchBody)
            case .caption: JarvisDesignTokens.typeStyle(.watchCaption)
            case .small: JarvisDesignTokens.typeStyle(.watchSmall)
            case .headline: .init(size: 15.5, lineHeight: 20, weight: .semibold, tracking: 0, isMono: false, isNumeral: false)
            case .rowTitle: .init(size: 14.5, lineHeight: 18, weight: .semibold, tracking: 0, isMono: false, isNumeral: false)
            case .reply: .init(size: 13.5, lineHeight: 18, weight: .regular, tracking: 0, isMono: false, isNumeral: false)
            case .bubble: .init(size: 13, lineHeight: 17, weight: .regular, tracking: 0, isMono: false, isNumeral: false)
            case .state: .init(size: 15, lineHeight: 20, weight: .semibold, tracking: 0, isMono: false, isNumeral: false)
            case .pill: .init(size: 14.5, lineHeight: 18, weight: .semibold, tracking: 0, isMono: false, isNumeral: false)
            case .label: .init(size: 11.5, lineHeight: 14, weight: .semibold, tracking: 0, isMono: false, isNumeral: false)
            case .time: .init(size: 12.5, lineHeight: 16, weight: .medium, tracking: 0, isMono: false, isNumeral: true)
            }
        }
    }
}
