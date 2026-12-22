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

    // MARK: Glance

    /// The glance at the top of Home: the large time over the orb, the briefing, then the steps and the tasks.
    /// All of it belongs on the first screen, so a smaller screen or larger text takes the next set of sizes down.
    public struct GlanceFit: Equatable, Sendable {
        public let gap: Double
        /// The time's box; the orb is centred on it and may be larger. The digits keep their size.
        public let timeHeight: Double
        public let orb: Double
        public let graphHeight: Double
        public let briefingLines: Int

        public static let regular = GlanceFit(gap: WatchDesignMetrics.gap, timeHeight: 70, orb: 130,
                                              graphHeight: 34, briefingLines: 2)
        public static let compact = GlanceFit(gap: 4, timeHeight: 50, orb: 112, graphHeight: 22, briefingLines: 2)
        public static let tight = GlanceFit(gap: 2, timeHeight: 48, orb: 100, graphHeight: 18, briefingLines: 1)
    }

    public static let glanceOrbOpacity = 0.9
    /// Always On: the orb is a still and this much of its strength.
    public static let glanceOrbDimmedOpacity = 0.35
    public static let glanceGraphLine = 1.5
    /// The cumulative graph's fill under the line, as a share of the accent.
    public static let glanceGraphFill = 0.2
    public static let glanceGraphDot = 5.0
    public static let glanceRing = 32.0
    public static let glanceRingLine = 2.5
    /// The thin line between the steps and the tasks.
    public static let glanceDividerHeight = 38.0

    // MARK: Home rows

    public static let timeColumn = 36.0
    public static let dataBarWidth = 3.0
    public static let dataBarHeight = 22.0
    public static let meterHeight = 5.0

    // MARK: Voice

    public static let voiceOrb = 108.0
    public static let voiceOrbSpeaking = 62.0
    public static let voiceGap = 18.0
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
        /// The glance's large time and its task count.
        case glanceTime, glanceCount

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
            // Geist ships Regular as its lightest weight, so the approved picture's thin time is drawn in Regular.
            case .glanceTime: .init(size: 58, lineHeight: 62, weight: .regular, tracking: -0.02, isMono: false, isNumeral: true)
            case .glanceCount: .init(size: 26, lineHeight: 28, weight: .semibold, tracking: -0.01, isMono: false, isNumeral: true)
            }
        }
    }
}
