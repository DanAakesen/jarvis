import Combine
import JarvisCore
import SwiftUI
import UIKit

enum JarvisControlMetrics {
    /// The hit target of an icon or menu button (44 pt); the visible button is `iconButtonVisible` (40 pt) with a
    /// 20 pt glyph (#2436). Every icon button, the floating plus and Search in the header share these.
    static let iconButtonDiameter: CGFloat = 44
    static let iconButtonVisible = CGFloat(JarvisDesignTokens.Size.iconButton)
    static let iconButtonGlyph = CGFloat(JarvisDesignTokens.Size.iconButtonGlyph)
    static let controlHeight = CGFloat(JarvisDesignTokens.Size.control)
    static let controlSmallHeight = CGFloat(JarvisDesignTokens.Size.controlSmall)
    static let hairline: CGFloat = 1
    static var fallbackGlassTint: Color { JarvisDesignPalette.current.fillControl }
    static var controlInk: Color { JarvisDesignPalette.current.inkMuted }
    static let photoRemoveDiameter: CGFloat = 20
    static let photoRemoveGlyphSize: CGFloat = 10
    /// The tint of a floating control's own surface (the floating bar, a floating button, the search bar) and its
    /// floor under the Glass setting (#2455). The page is not dimmed behind floating controls, so text behind them
    /// must never compete with their own content at any setting.
    static let barSurface = 0.94
    static let barSurfaceFloor = 0.92
    /// The floor of the Home and Chat composer's surface (designed at 0.72), as high as a floating bar's for the
    /// same reason.
    static let composerSurfaceFloor = 0.92
    static let voiceOrbStrokeWidth: CGFloat = 1.5
    static let labelledHorizontalPadding = CGFloat(JarvisDesignTokens.Space.s3)
    static let labelledVerticalPadding: CGFloat = 6
    static let periodSelectorHorizontalInset: CGFloat = 10
    static let periodLensVerticalMargin: CGFloat = 6
    static let periodLensMinimumHeight = JarvisSwiftUITheme.baseline.size.touchTarget - 2 * periodLensVerticalMargin
    static let segmentedSelectionInset: CGFloat = 3
    static let segmentedSelectionOpacity: Double = 0.08
    static let selectionPressScaleX: CGFloat = 0.97
    static let selectionPressScaleY: CGFloat = 0.94
    static let selectionResponseDuration: TimeInterval = 0.28
    static let selectionBounce: Double = 0.18
    static let gateOrbSize: CGFloat = 250
}

private struct JarvisInsideFloatingSurfaceKey: EnvironmentKey {
    static let defaultValue = false
}

extension EnvironmentValues {
    /// Set by a floating surface (the floating bar) for the controls inside it: the surface is the one fill and the
    /// one border, so an icon or menu button in it draws only its glyph (#2436: the back button drew a second box
    /// inside the bar's capsule).
    var jarvisInsideFloatingSurface: Bool {
        get { self[JarvisInsideFloatingSurfaceKey.self] }
        set { self[JarvisInsideFloatingSurfaceKey.self] = newValue }
    }
}

/// The shared control layer. Screens use these instead of building their own button chrome. The finish is the
/// approved design's: flat fills with a hairline (`fill-control` and `line`), never glass.

/// Shared control geometry: a flat fill with a hairline in the control's shape. The old glass modifiers keep their
/// names so every screen compiles; they all draw this.
struct JarvisGlassBackground: ViewModifier {
    var cornerRadius: CGFloat?
    var tint: Color?
    var isCircle = false
    var isInteractive = false
    var hasAccentOutline = false
    /// A surface that floats over scrolling content stays solid over a personal backdrop.
    var isFloating = false
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.jarvisDesign) private var design
    var customShape: AnyShape?

    private var shape: AnyShape {
        if let customShape { return customShape }
        if isCircle { return AnyShape(Circle()) }
        if let cornerRadius {
            return AnyShape(RoundedRectangle(cornerRadius: theme.radius.scaled(cornerRadius), style: .continuous))
        }
        return AnyShape(Capsule())
    }

    func body(content: Content) -> some View {
        let palette = design.palette
        // Rows and cards (a custom shape) are surfaces; buttons, capsules and circles are controls.
        let isSurface = tint == nil && (customShape != nil || cornerRadius != nil)
        let fill = JarvisSurfaceStyle(color: tint ?? (isSurface ? palette.surface : palette.fillControl),
                                      isSolid: isFloating || !isSurface)
        let outline = self.shape
        content.jarvisSwipeAwareBackground {
            Group {
                if isFloating, isSurface {
                    // A card over scrolling content hides it, but follows the backdrop like the bar does.
                    JarvisFloatingFill(shape: outline, color: palette.surface)
                } else {
                    outline.fill(fill)
                }
            }
            .overlay {
                outline.stroke(hasAccentOutline ? palette.lineStrong : palette.line,
                             lineWidth: JarvisControlMetrics.hairline)
            }
        }
    }
}

extension View {
    /// Glass behind a control or card. Pass a radius for a rounded rectangle, or none for a capsule. A tint colours
    /// accent surfaces such as the user bubble; `isFloating` hides the content under a card that floats over it.
    func jarvisGlassSurface(cornerRadius: CGFloat? = nil, tint: Color? = nil, isFloating: Bool = false) -> some View {
        modifier(JarvisGlassBackground(cornerRadius: cornerRadius, tint: tint, isFloating: isFloating))
    }

    /// The dock under the composer: `surface-raised` letting the page through as Glass asks, a strong hairline and
    /// a soft float shadow (the design's `.jv-dock`). `isFocused` draws the focus border, for when the lights are still.
    func jarvisComposerGlassSurface(isFocused: Bool = false) -> some View {
        modifier(JarvisDockSurface(isFocused: isFocused))
    }

    /// The same glass in any shape: list rows use it with their own corner pattern, so rows and buttons share one look.
    func jarvisGlassSurface<S: Shape>(in shape: S, tint: Color? = nil, hasAccentOutline: Bool = false) -> some View {
        modifier(JarvisGlassBackground(tint: tint, hasAccentOutline: hasAccentOutline, customShape: AnyShape(shape)))
    }

    /// Interactive glass in a capsule for the shared labelled buttons and tabs.
    func jarvisGlassCapsule() -> some View {
        modifier(JarvisGlassBackground(isInteractive: true))
    }

    /// Glass in a true circle for the shared icon and menu buttons.
    func jarvisGlassCircle() -> some View {
        modifier(JarvisGlassBackground(isCircle: true, isInteractive: true))
    }
}

/// The dock surface (`.jv-float.jv-dock`): the frost blur behind, the floating ground mixed with what is behind by
/// Glass but never under `composerSurfaceFloor` (#2455), line-strong, radius card and the float shadow. Its corners are
/// circular so the composer's lights run exactly on its edge. The lights show focus; when they cannot move (Reduce Motion) the caller asks for the plain focus border.
struct JarvisDockSurface: ViewModifier {
    var isFocused = false
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme

    func body(content: Content) -> some View {
        let palette = design.palette
        let shape = RoundedRectangle(cornerRadius: theme.radius.card, style: .circular)
        content.background {
            JarvisFrostFill(shape: shape)
                .overlay {
                    JarvisFloatingFill(shape: shape)
                        .opacity(design.legibleOpacity(0.72, floor: JarvisControlMetrics.composerSurfaceFloor))
                }
                .overlay {
                    shape.strokeBorder(isFocused ? palette.focus : palette.lineStrong,
                                       lineWidth: JarvisControlMetrics.hairline)
                }
                .shadow(color: .black.opacity(colorScheme == .dark ? 0.45 : 0.12), radius: 16, y: 12)
        }
    }
}

struct JarvisPanelGrabber: View {
    let title: String
    let action: () -> Void
    @Environment(\.jarvisDesign) private var design

    var body: some View {
        Capsule()
            .fill(design.palette.lineStrong)
            .frame(width: 36, height: 4)
            .frame(maxWidth: .infinity, minHeight: JarvisSwiftUITheme.baseline.size.touchTarget)
            .contentShape(Rectangle())
            .accessibilityElement()
            .accessibilityLabel(Text(title))
            .accessibilityAddTraits(.isButton)
            .accessibilityAction { action() }
    }
}

struct JarvisSettingsSwitch: View {
    let title: String
    @Binding var isOn: Bool

    var body: some View {
        Toggle(title, isOn: $isOn)
            .frame(minHeight: JarvisSwiftUITheme.baseline.size.touchTarget)
    }
}

/// What the composer is doing, for its two border lights: idle, typing (the field in use or holding text), listening
/// to dictation, or Jarvis working on a reply.
enum JarvisRimState: Equatable {
    case idle, typing, thinking, listening

    /// Where the lights go: at the caret while the field is in use, a fast lap while Jarvis works, a slow lap idle.
    func lightsMode(isFocused: Bool) -> ComposerLights.Mode {
        switch self {
        case .thinking: .working
        case .typing, .listening: .caret
        case .idle: isFocused ? .caret : .idle
        }
    }
}

/// The clock the lights and their ripples run on.
private var jarvisLightsNow: TimeInterval { Date().timeIntervalSinceReferenceDate }

/// The composer's lights between frames: where they are, the caret, the typing rhythm and the ripples. The text field
/// writes the caret here and the frame loop reads it, without re-rendering a view. Only `awakeUntil` and `sends` are
/// observed: a key or a change of mode keeps the frame loop running a little longer, and a send pulses the button.
@MainActor @Observable
final class JarvisComposerLightsDriver {
    @ObservationIgnored private var state = ComposerLights.State()
    @ObservationIgnored private(set) var drawn = ComposerLights.drawn(ComposerLights.State())
    @ObservationIgnored private(set) var ripples: [ComposerRipple] = []
    @ObservationIgnored private(set) var geo = ComposerLights.Geometry.zero
    @ObservationIgnored private var width = 0.0
    @ObservationIgnored private var originX: CGFloat = 0
    @ObservationIgnored private var caretX = 48.0
    @ObservationIgnored private var line = 0
    @ObservationIgnored private var tempo = 0.0
    @ObservationIgnored private var lastKey: TimeInterval = 0
    @ObservationIgnored private var lastFrame: TimeInterval?
    /// Written by the lights view on every render.
    @ObservationIgnored var ripplesAllowed = false
    @ObservationIgnored var motion = 1.0
    @ObservationIgnored var mode = ComposerLights.Mode.idle
    /// The frame loop keeps running until then, so the lights can reach the caret and the ripples can finish.
    private(set) var awakeUntil: TimeInterval = 0
    /// Counts sends; the trailing button pulses its ring once for each.
    private(set) var sends = 0

    /// The composer's size and corner, and where its left side is in the window (the caret arrives in window points).
    func layout(size: CGSize, radius: CGFloat, originX: CGFloat) {
        self.originX = originX
        width = Double(size.width)
        geo = ComposerLights.measure(width: width, height: Double(size.height), radius: Double(radius))
    }

    func wake(for seconds: TimeInterval = 3.5) {
        let until = jarvisLightsNow + seconds
        if until > awakeUntil + 0.2 { awakeUntil = until }
    }

    /// The caret moved to `windowX` on `line`; `typed` when a key changed the text and the field is not empty.
    func caret(windowX: CGFloat, line: Int, typed: Bool, isFocused: Bool) {
        let x = width > 28 ? min(max(14, Double(windowX - originX)), width - 14) : 14
        let now = jarvisLightsNow
        // A new line: the caret is the lights' target, so they go back to the left by themselves; a ripple runs with them.
        if ripplesAllowed, isFocused, mode != .working, line > self.line, x < caretX - 24 {
            ripples += ComposerRipple.newLine(from: caretX, to: x, time: now, motion: motion)
        }
        // A key raises the rhythm, which lengthens the lights, and sends four ripples out from the caret.
        if typed, ripplesAllowed, isFocused {
            tempo = min(1, tempo + ComposerLights.tempoStep(afterGap: now - lastKey))
            lastKey = now
            ripples += ComposerRipple.key(at: x, tempo: tempo, time: now, motion: motion)
        }
        caretX = x
        self.line = line
        wake()
    }

    /// The send moment: ripples run along both edges into the button, and its ring pulses once.
    func sent() {
        if ripplesAllowed { ripples += ComposerRipple.send(width: width, time: jarvisLightsNow, motion: motion) }
        sends += 1
        wake(for: 1.5)
    }

    /// One frame of the loop.
    func frame(at time: TimeInterval, mode: ComposerLights.Mode) -> ComposerLights.Drawn {
        let dt = lastFrame.map { min(0.05, time - $0) } ?? 1.0 / 60
        guard dt > 0 else { return drawn }
        lastFrame = time
        tempo = max(0, tempo - dt / 3)
        drawn = ComposerLights.step(&state, mode: mode, caret: ComposerLights.edge(geo, x: caretX), tempo: tempo,
                                    dt: dt, motion: motion)
        ripples.removeAll { $0.isFinished(at: time) }
        return drawn
    }

    /// Still lights that name the state: Reduce Motion, motion off, or Low Power Mode for the idle lap.
    func still(mode: ComposerLights.Mode) -> ComposerLights.Drawn {
        lastFrame = nil
        ripples.removeAll()
        drawn = ComposerLights.still(&state, mode: mode, geo: geo, width: width, caretX: caretX)
        return drawn
    }

    /// The loop sleeps (the lights rest at the caret, or the composer is off screen): they stay where they are.
    func hold() -> ComposerLights.Drawn {
        lastFrame = nil
        return drawn
    }

    /// One frozen frame for the gallery's pictures: `preview.seconds` into `mode` from rest, at 60 frames a second
    /// and normal speed, with the ripples of a key or a send that happened a moment before. Ripples are timed at 0.
    func frozen(_ preview: JarvisComposerLights.Preview, mode: ComposerLights.Mode) -> (ComposerLights.Drawn, [ComposerRipple]) {
        state = ComposerLights.State()
        caretX = preview.caretX
        let caret = ComposerLights.edge(geo, x: caretX)
        for _ in 0..<Int(preview.seconds * 60) {
            drawn = ComposerLights.step(&state, mode: mode, caret: caret, tempo: preview.tempo, dt: 1.0 / 60)
        }
        var shown: [ComposerRipple] = []
        if let ago = preview.keyAgo { shown += ComposerRipple.key(at: caretX, tempo: preview.tempo, time: -ago, motion: 1) }
        if let ago = preview.sendAgo { shown += ComposerRipple.send(width: width, time: -ago, motion: 1) }
        return (drawn, shown)
    }
}

/// The composer's two border lights (`.jv-dock__fx`), in the theme's accent and second accent. Idle they lap the
/// whole edge in 20 s, opposite each other, at half strength; with the field in use the accent sits on the bottom
/// edge under the caret and the second accent on the top edge over it, longer as typing gets faster, with a ripple
/// per key; while Jarvis works they lap the edge in 3.6 s, drifting apart and together, and where they overlap a
/// pale tint of the accent covers both. Durations follow Appearance > Motion.
///
/// Battery: the frame loop runs only while something moves. It stops while the lights rest at the caret, off screen,
/// in the background, and for the idle lap under Low Power Mode. Reduce Motion (or motion 0, or a fixture run) draws
/// still lights that name the state.
struct JarvisComposerLights: View {
    /// A frozen frame for the component gallery, since a picture cannot show the motion.
    struct Preview {
        var seconds = 0.0
        var caretX = 48.0
        var tempo = 0.0
        var keyAgo: Double?
        var sendAgo: Double?
    }

    let mode: ComposerLights.Mode
    let isAnimated: Bool
    let driver: JarvisComposerLightsDriver
    var preview: Preview?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.jarvisDesign) private var design
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.jarvisComposerCovered) private var isCovered
    @State private var isVisible = false
    @State private var isLowPower = ProcessInfo.processInfo.isLowPowerModeEnabled
    @State private var restCheck = 0
    /// The calm idle lap needs no more than 30 frames a second; typing, work and the send burst run at full rate.
    private static let idleFrameInterval = 1.0 / 30

    /// One light is six stacked dashes, long and faint to short and solid, so it fades out along the edge.
    private static let dashes: [(length: Double, opacity: Double)] = [
        (1, 0.12), (0.8, 0.16), (0.6, 0.22), (0.42, 0.32), (0.26, 0.5), (0.1, 1),
    ]
    private static let core: [(extra: Double, opacity: Double)] = [(2, 0.3), (1, 0.6), (0, 1)]
    /// Room around the composer for the glow's blur, so it is not cut off square at the corners.
    private static let glowRoom: CGFloat = 10

    var body: some View {
        let _ = restCheck
        let isStill = reduceMotion || !isAnimated || theme.motion.scale <= 0
        let idleStill = mode == .idle && isLowPower
        let atRest = mode == .caret && jarvisLightsNow > driver.awakeUntil
        // A sheet or the app's own overlays (sidebar, search) cover the composer without an onDisappear.
        let runs = !isStill && !idleStill && !atRest && isVisible && !isCovered && scenePhase == .active
        let calmIdle = mode == .idle && jarvisLightsNow > driver.awakeUntil
        let _ = configure(isStill: isStill)
        GeometryReader { proxy in
            let _ = driver.layout(size: proxy.size, radius: theme.radius.card, originX: proxy.frame(in: .global).minX)
            if let preview {
                let frame = driver.frozen(preview, mode: mode)
                Canvas { context, size in draw(frame.0, ripples: frame.1, time: 0, in: &context, size: size) }
                    .padding(-Self.glowRoom)
            } else {
                TimelineView(.animation(minimumInterval: calmIdle ? Self.idleFrameInterval : nil, paused: !runs)) { timeline in
                    let time = timeline.date.timeIntervalSinceReferenceDate
                    let lights = runs ? driver.frame(at: time, mode: mode)
                        : (isStill || idleStill) ? driver.still(mode: mode) : driver.hold()
                    let ripples = runs ? driver.ripples : []
                    Canvas { context, size in
                        draw(lights, ripples: ripples, time: time, in: &context, size: size)
                    }
                    .padding(-Self.glowRoom)
                }
            }
        }
        .allowsHitTesting(false)
        .accessibilityHidden(true)
        .onAppear { isVisible = true }
        .onDisappear { isVisible = false }
        .onChange(of: mode) { driver.wake() }
        .jarvisLowPowerMode($isLowPower)
        .task(id: driver.awakeUntil) {
            // Wakes the view once the lights have settled, so the frame loop can stop.
            let wait = driver.awakeUntil - jarvisLightsNow
            guard wait > 0 else { return }
            try? await Task.sleep(for: .seconds(wait + 0.05))
            guard !Task.isCancelled else { return }
            restCheck &+= 1
        }
    }

    private func configure(isStill: Bool) {
        driver.motion = min(2, max(0.05, theme.motion.scale))
        driver.mode = mode
        driver.ripplesAllowed = !isStill
    }

    /// Draws on a canvas `glowRoom` larger than the composer on every side; everything is placed on the composer.
    private func draw(_ d: ComposerLights.Drawn, ripples: [ComposerRipple], time: TimeInterval,
                      in context: inout GraphicsContext, size canvas: CGSize) {
        let geo = driver.geo
        guard geo.length > 0 else { return }
        context.translateBy(x: Self.glowRoom, y: Self.glowRoom)
        let size = CGSize(width: canvas.width - 2 * Self.glowRoom, height: canvas.height - 2 * Self.glowRoom)
        let palette = design.palette
        let edge = Self.edgePath(size: size, radius: CGFloat(geo.radius))
        func trace(_ layer: inout GraphicsContext, width: CGFloat) {
            for dash in Self.dashes {
                Self.stroke(&layer, edge, center: d.pa, length: d.la * dash.length, color: palette.accent,
                            opacity: dash.opacity, width: width, cap: .round)
                Self.stroke(&layer, edge, center: d.pb, length: d.lb * dash.length, color: palette.accent2,
                            opacity: dash.opacity, width: width, cap: .round)
            }
            guard d.om > 0 else { return }
            for dash in Self.core {
                Self.stroke(&layer, edge, center: d.pm, length: d.lm + dash.extra, color: palette.composerMix,
                            opacity: dash.opacity * d.om * 0.85, width: width, cap: .butt)
            }
        }
        context.drawLayer { glow in
            glow.opacity = d.o * (colorScheme == .light ? 0.32 : 0.55)
            glow.addFilter(.blur(radius: 4))
            trace(&glow, width: 5)
        }
        context.drawLayer { line in
            line.opacity = d.o
            trace(&line, width: 1.5)
        }
        guard !ripples.isEmpty else { return }
        // Short lines of light along the top and bottom edges, kept inside the composer's outline.
        var edges = context
        edges.clip(to: RoundedRectangle(cornerRadius: CGFloat(geo.radius) + 0.75, style: .circular)
            .path(in: CGRect(origin: .zero, size: size)))
        for ripple in ripples {
            guard let sample = ripple.sample(at: time) else { continue }
            let width: CGFloat = ripple.isWide ? 64 : 30
            let rect = CGRect(x: CGFloat(sample.x) - width / 2, y: ripple.side == .top ? 0 : size.height - 1.5,
                              width: width, height: 1.5)
            let color = ripple.side == .top ? palette.accent2 : palette.accent
            var line = edges
            line.opacity = sample.opacity
            line.fill(Path(rect), with: .linearGradient(Gradient(colors: [color.opacity(0), color, color.opacity(0)]),
                                                       startPoint: CGPoint(x: rect.minX, y: rect.midY),
                                                       endPoint: CGPoint(x: rect.maxX, y: rect.midY)))
        }
    }

    /// The composer's edge as one line, 0.75 inside its bounds, clockwise from where the top straight begins.
    static func edgePath(size: CGSize, radius r: CGFloat) -> Path {
        let i: CGFloat = 0.75, w = size.width, h = size.height
        var path = Path()
        path.move(to: CGPoint(x: i + r, y: i))
        path.addLine(to: CGPoint(x: w - i - r, y: i))
        path.addArc(center: CGPoint(x: w - i - r, y: i + r), radius: r, startAngle: .degrees(-90), endAngle: .degrees(0), clockwise: false)
        path.addLine(to: CGPoint(x: w - i, y: h - i - r))
        path.addArc(center: CGPoint(x: w - i - r, y: h - i - r), radius: r, startAngle: .degrees(0), endAngle: .degrees(90), clockwise: false)
        path.addLine(to: CGPoint(x: i + r, y: h - i))
        path.addArc(center: CGPoint(x: i + r, y: h - i - r), radius: r, startAngle: .degrees(90), endAngle: .degrees(180), clockwise: false)
        path.addLine(to: CGPoint(x: i, y: i + r))
        path.addArc(center: CGPoint(x: i + r, y: i + r), radius: r, startAngle: .degrees(180), endAngle: .degrees(270), clockwise: false)
        path.closeSubpath()
        return path
    }

    /// One dash of `length` percent of the edge, centred on `center`, wrapping past the start of the line.
    private static func stroke(_ context: inout GraphicsContext, _ edge: Path, center: Double, length: Double,
                               color: Color, opacity: Double, width: CGFloat, cap: CGLineCap) {
        let length = min(100, length)
        guard length > 0, opacity > 0 else { return }
        var start = (center - length / 2) / 100
        start -= start.rounded(.down)
        let end = start + length / 100
        var dash = edge.trimmedPath(from: CGFloat(start), to: CGFloat(min(1, end)))
        if end > 1 { dash.addPath(edge.trimmedPath(from: 0, to: CGFloat(end - 1))) }
        context.stroke(dash, with: .color(color.opacity(opacity)), style: StrokeStyle(lineWidth: width, lineCap: cap))
    }
}

extension View {
    /// Follows Low Power Mode. The composer treats it like Reduce Motion for its idle animations.
    func jarvisLowPowerMode(_ isOn: Binding<Bool>) -> some View {
        onReceive(NotificationCenter.default.publisher(for: .NSProcessInfoPowerStateDidChange).receive(on: RunLoop.main)) { _ in
            isOn.wrappedValue = ProcessInfo.processInfo.isLowPowerModeEnabled
        }
    }
}

private struct JarvisComposerSendsKey: EnvironmentKey { static let defaultValue = 0 }
private struct JarvisComposerFocusKey: EnvironmentKey { static let defaultValue = false }
private struct JarvisComposerAnimatedKey: EnvironmentKey { static let defaultValue = true }
private struct JarvisComposerCoveredKey: EnvironmentKey { static let defaultValue = false }

extension EnvironmentValues {
    /// Set by the composer for its trailing button: how many sends (each pulses the ring), whether the field has
    /// focus (the ring gets a soft halo) and whether it may animate (not in fixture runs).
    var jarvisComposerSends: Int {
        get { self[JarvisComposerSendsKey.self] }
        set { self[JarvisComposerSendsKey.self] = newValue }
    }
    var jarvisComposerFocused: Bool {
        get { self[JarvisComposerFocusKey.self] }
        set { self[JarvisComposerFocusKey.self] = newValue }
    }
    var jarvisComposerAnimated: Bool {
        get { self[JarvisComposerAnimatedKey.self] }
        set { self[JarvisComposerAnimatedKey.self] = newValue }
    }
    /// True while something covers the composer and SwiftUI sends no onDisappear: a sheet or full-screen cover over
    /// its screen, the sidebar or the search overlay. The border lights and the Voice bars stop their frame loops.
    var jarvisComposerCovered: Bool {
        get { self[JarvisComposerCoveredKey.self] }
        set { self[JarvisComposerCoveredKey.self] = newValue }
    }
}

extension View {
    /// Marks the composer below as covered when `covered`, keeping a cover set further up the hierarchy.
    func jarvisComposerCovered(_ covered: Bool) -> some View {
        transformEnvironment(\.jarvisComposerCovered) { $0 = $0 || covered }
    }
}

/// The composer's trailing button (`.jv-dock__go`): always a ring with no fill, in one 44 pt cell. Voice while the
/// field is empty (the accent ring and the waveform, whose bars move a little while idle), Send once there is text
/// (the accent ring and an up arrow), Stop while Jarvis works (the stop red ring, the same in every theme, round a
/// square in ink). Changing slot, the old icon leaves upward as the new one rises into place. A send pulses the ring.
struct JarvisComposerTrailingButton: View {
    enum Slot: Int, Equatable { case voice, send, stop }

    let slot: Slot
    let title: String
    let identifier: String
    var hint = ""
    var isDisabled = false
    var isBusy = false
    let action: () -> Void
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.jarvisComposerSends) private var sends
    @Environment(\.jarvisComposerFocused) private var isFocused
    @Environment(\.jarvisComposerAnimated) private var isAnimated
    @Environment(\.jarvisComposerCovered) private var isCovered
    @State private var isLowPower = ProcessInfo.processInfo.isLowPowerModeEnabled
    @State private var isVisible = false

    /// The ring (`.jv-dock__go::before`): 28 pt across, 1.5 pt wide; focus adds a 3 pt soft halo outside it.
    private static let ring: CGFloat = 28
    private static let ringWidth: CGFloat = 1.5
    private static let halo: CGFloat = 3

    private struct Burst {
        var scale = 1.0
        var opacity = 0.0
    }

    var body: some View {
        let palette = design.palette
        let moves = isAnimated && !reduceMotion && theme.motion.scale > 0
        Button(action: action) {
            ZStack {
                if isFocused && slot != .stop {
                    Circle().stroke(palette.accentSoft, lineWidth: Self.halo)
                        .frame(width: Self.ring + Self.halo, height: Self.ring + Self.halo)
                }
                Circle().strokeBorder(slot == .stop ? palette.critical : palette.accentInk, lineWidth: Self.ringWidth)
                    .frame(width: Self.ring, height: Self.ring)
                if moves {
                    Circle().stroke(palette.accent, lineWidth: Self.ringWidth)
                        .frame(width: Self.ring + Self.ringWidth, height: Self.ring + Self.ringWidth)
                        .keyframeAnimator(initialValue: Burst(), trigger: sends) { ring, burst in
                            ring.scaleEffect(burst.scale).opacity(burst.opacity)
                        } keyframes: { _ in
                            let duration = 0.6 * max(0.05, JarvisDesignTokens.Motion.durationFactor(scale: theme.motion.scale))
                            KeyframeTrack(\.scale) {
                                MoveKeyframe(1)
                                CubicKeyframe(1.7, duration: duration)
                            }
                            KeyframeTrack(\.opacity) {
                                MoveKeyframe(0.9)
                                CubicKeyframe(0, duration: duration)
                            }
                        }
                }
                if isBusy {
                    JarvisLoadingView(size: .inline)
                } else {
                    icons(moves: moves)
                }
            }
            .frame(width: JarvisSwiftUITheme.baseline.size.touchTarget, height: JarvisSwiftUITheme.baseline.size.touchTarget)
            .contentShape(Rectangle())
            .opacity(isDisabled ? 0.4 : 1)
        }
        .buttonStyle(.plain)
        .disabled(isDisabled)
        .accessibilityLabel(title)
        .accessibilityHint(hint)
        .accessibilityIdentifier(identifier)
        .onAppear { isVisible = true }
        .onDisappear { isVisible = false }
        .jarvisLowPowerMode($isLowPower)
    }

    private func icons(moves: Bool) -> some View {
        let palette = design.palette
        let breathes = slot == .voice && moves && !isLowPower && isVisible && !isCovered && scenePhase == .active
        return ZStack {
            cell(.voice) {
                Image(systemName: "waveform")
                    .font(JarvisFont.font(size: 16, weight: .medium))
                    .symbolEffect(.variableColor.iterative.reversing, options: .repeating.speed(0.4), isActive: breathes)
            }
            cell(.send) {
                Image(systemName: "arrow.up").font(JarvisFont.font(size: 15, weight: .semibold))
            }
            cell(.stop) {
                RoundedRectangle(cornerRadius: 1.5, style: .continuous).fill(palette.ink)
                    .frame(width: 8, height: 8)
            }
        }
        .foregroundStyle(palette.accentInk)
        .jarvisMotion(.base, value: slot)
    }

    /// One icon in the shared cell: shown in its own slot, waiting below while the slot is earlier, gone above after.
    private func cell<Icon: View>(_ own: Slot, @ViewBuilder icon: () -> Icon) -> some View {
        let offset: CGFloat = own.rawValue < slot.rawValue ? -10 : own.rawValue > slot.rawValue ? 10 : 0
        return icon()
            .opacity(own == slot ? 1 : 0)
            .scaleEffect(own == slot ? 1 : 0.7)
            .offset(y: offset)
            .accessibilityHidden(true)
    }
}

/// Confine the moving accent to the glyphs, so their layout and hit target stay stable.
struct JarvisShimmer: ViewModifier {
    let isActive: Bool
    let duration: TimeInterval
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.jarvisTheme) private var theme

    func body(content: Content) -> some View {
        if isActive, let duration = theme.motion.duration(duration, reduceMotion: reduceMotion) {
            TimelineView(.animation(minimumInterval: 1.0 / 30)) { frame in
                let fraction = frame.date.timeIntervalSinceReferenceDate.truncatingRemainder(dividingBy: duration) / duration
                let x = CGFloat(fraction) * 2 - 0.5
                content.foregroundStyle(LinearGradient(
                    colors: [.primary.opacity(0.78), JarvisPalette.shared.primaryColor, .primary,
                             JarvisPalette.shared.primaryColor, .primary.opacity(0.78)],
                    startPoint: UnitPoint(x: x - 0.38, y: 0.35),
                    endPoint: UnitPoint(x: x + 0.38, y: 0.65)
                ))
            }
        } else {
            content
        }
    }
}

extension View {
    func jarvisShimmer(isActive: Bool, duration: TimeInterval = 3.2) -> some View {
        modifier(JarvisShimmer(isActive: isActive, duration: duration))
    }
}

/// The one icon button, identical to the Chat header buttons: Apple glass, 44 pt target, secondary accent icon.
/// Optional busy state, count badge, selected state, tint, short text glyph and compact photo-removal chrome.
/// HIG: Buttons, Toolbars, Materials. API: ButtonStyle.glass, ButtonBorderShape.circle.
struct JarvisIconButton: View {
    @Environment(\.jarvisTheme) private var theme
    let title: String
    var systemImage: String?
    var identifier: String
    var text: String?
    var badge = 0
    var isBusy = false
    var isDisabled = false
    var isSelected = false
    var tint: Color?
    var hint = ""
    var isCompact = false
    var showsBackground = true
    /// The accent-filled variant (`.jv-icon-btn--primary`), for the one main action such as Send.
    var isPrimary = false
    /// The accent-soft variant: Search in the Home and Chat headers.
    var isAccent = false
    /// A button that floats on its own above the page (the floating plus): the float shadow under its surface.
    var isFloating = false
    /// A drawn 46 pt floating action (Mail's compose and reply).
    var isLarge = false
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            if isCompact {
                JarvisIcon(systemName: systemImage ?? JarvisIconName.xmark.rawValue)
                    .font(JarvisFont.glyph(size: JarvisControlMetrics.photoRemoveGlyphSize, weight: .medium))
                    .foregroundStyle(tint ?? JarvisControlMetrics.controlInk)
                    .opacity(isDisabled ? 0.4 : 1)
                    .frame(width: JarvisControlMetrics.photoRemoveDiameter, height: JarvisControlMetrics.photoRemoveDiameter)
                    .jarvisGlassCircle()
                    .padding(theme.spacing.xxSmall)
                    .frame(
                        width: JarvisSwiftUITheme.baseline.size.touchTarget,
                        height: JarvisSwiftUITheme.baseline.size.touchTarget,
                        alignment: .topTrailing
                    )
                    .contentShape(Rectangle())
            } else {
                glyph
            }
        }
        .jarvisControlChrome(showsBackground: showsBackground && !isCompact)
        .disabled(isDisabled || isBusy)
        .accessibilityLabel(title)
        .accessibilityHint(hint)
        .accessibilityAddTraits(isSelected ? .isSelected : [])
        .accessibilityIdentifier(identifier)
    }

    private var glyph: some View {
        JarvisControlGlyph(
            systemImage: systemImage, text: text, badge: badge, isBusy: isBusy,
            isDisabled: isDisabled, isSelected: isSelected, tint: tint, showsBackground: showsBackground,
            isPrimary: isPrimary, isAccent: isAccent, isFloating: isFloating, isLarge: isLarge
        )
    }
}

/// The checkbox mark (`.jv-check`): 16 pt, radius 4, a strong inset ring; checked is the accent with an
/// on-accent tick. `tint` replaces the accent (a calendar's colour).
struct JarvisCheckMark: View {
    let isChecked: Bool
    var tint: Color?
    var size: CGFloat = 16
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        let palette = design.palette
        let shape = RoundedRectangle(cornerRadius: theme.radius.scaled(4), style: .continuous)
        ZStack {
            if isChecked {
                shape.fill(tint ?? palette.accent)
                Image(systemName: "checkmark")
                    .font(JarvisFont.glyph(size: size * 0.62, weight: .semibold))
                    .foregroundStyle(palette.onAccent)
            } else {
                shape.strokeBorder(tint ?? palette.lineStrong, lineWidth: 1.5)
            }
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }
}

/// The task checkbox starts the write immediately and prevents repeated taps while it is pending.
/// The owning screen confirms success only after the write returns.
struct JarvisCheckButton: View {
    let title: String
    var identifier: String
    var isWorking = false
    var isChecked = false
    var tint: Color?
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            JarvisCheckMark(isChecked: isChecked, tint: tint)
                .opacity(isWorking ? 0.5 : 1)
                .frame(width: JarvisSwiftUITheme.baseline.size.touchTarget, height: JarvisSwiftUITheme.baseline.size.touchTarget)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(isWorking || isChecked)
        .accessibilityLabel(title)
        .accessibilityIdentifier(identifier)
    }
}

/// The one menu button: a glass icon, the same as `JarvisIconButton`, that opens a menu.
struct JarvisMenuButton<Content: View>: View {
    let title: String
    let systemImage: String
    var identifier: String
    var text: String?
    var isDisabled = false
    var tint: Color?
    var hint = ""
    var value = ""
    var showsBackground: Bool
    let content: Content

    init(
        title: String,
        systemImage: String,
        identifier: String,
        text: String? = nil,
        isDisabled: Bool = false,
        tint: Color? = nil,
        hint: String = "",
        value: String = "",
        showsBackground: Bool = true,
        @ViewBuilder content: () -> Content
    ) {
        self.title = title
        self.systemImage = systemImage
        self.identifier = identifier
        self.text = text
        self.isDisabled = isDisabled
        self.tint = tint
        self.hint = hint
        self.value = value
        self.showsBackground = showsBackground
        self.content = content()
    }

    var body: some View {
        Menu {
            content
        } label: {
            JarvisControlGlyph(
                systemImage: text == nil ? systemImage : nil, text: text, badge: 0, isBusy: false,
                isDisabled: isDisabled, isSelected: false, tint: tint, showsBackground: showsBackground
            )
        }
        .jarvisControlChrome(showsBackground: showsBackground)
        .disabled(isDisabled)
        .accessibilityLabel(title)
        .accessibilityValue(value)
        .accessibilityHint(hint)
        .accessibilityIdentifier(identifier)
    }
}

/// How a labelled button looks: the design's `jv-btn` variants.
enum JarvisButtonRole {
    /// Fill-control with a hairline and ink text.
    case standard
    /// The accent fill with on-accent text: the one main action in a view.
    case primary
    /// No fill or border, muted text.
    case ghost
    /// Standard with critical text.
    case danger
}

/// The text of a labelled control: optional leading icon or progress view, title, optional subtitle and chevron.
private struct JarvisLabelledContent: View {
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    let title: String
    var subtitle: String?
    var systemImage: String?
    var leading: AnyView?
    var trailingSystemImage: String?
    var isBusy = false
    var isDisabled = false
    var isFullWidth = false
    var isLeading = false
    var role: JarvisButtonRole = .standard
    var isSelected = false
    var isCompact = false

    private var ink: Color {
        let palette = design.palette
        switch role {
        case .primary: return palette.onAccent
        case .ghost: return isSelected ? palette.ink : palette.inkMuted
        case .danger: return palette.critical
        case .standard: return palette.ink
        }
    }

    var body: some View {
        let height = isCompact ? JarvisControlMetrics.controlSmallHeight : JarvisControlMetrics.controlHeight
        let shape = RoundedRectangle(cornerRadius: theme.radius.control, style: .continuous)
        HStack(spacing: 6) {
            if isBusy {
                JarvisLoadingView(size: .inline).accessibilityHidden(true)
            } else if let leading {
                leading
            } else if let systemImage {
                Image(systemName: systemImage)
                    .font(JarvisFont.font(size: isCompact ? 12 : 14, weight: .medium))
                    .accessibilityHidden(true)
            }
            if let subtitle {
                VStack(alignment: .leading, spacing: 0) {
                    Text(title).jarvisType(.subheading).lineLimit(1)
                    Text(subtitle).jarvisType(.caption).foregroundStyle(design.palette.inkFaint).lineLimit(1)
                }
                .padding(.vertical, 6)
            } else {
                Text(title)
                    .font(JarvisFont.font(size: isCompact ? 12 : 13, weight: isSelected ? .semibold : .medium))
                    .lineLimit(dynamicTypeSize.isAccessibilitySize ? nil : 1)
            }
            if isLeading { Spacer(minLength: 0) }
            if let trailingSystemImage {
                Image(systemName: trailingSystemImage)
                    .font(JarvisFont.font(size: 11, weight: .semibold))
                    .foregroundStyle(design.palette.inkFaint)
                    .accessibilityHidden(true)
            }
        }
        .foregroundStyle(ink)
        .padding(.horizontal, isCompact ? CGFloat(JarvisDesignTokens.Space.s2) : JarvisControlMetrics.labelledHorizontalPadding)
        .frame(maxWidth: isFullWidth ? .infinity : nil, minHeight: height,
               alignment: isLeading ? .leading : .center)
        .background { background(shape) }
        .opacity(isDisabled ? 0.45 : 1)
        .frame(minHeight: JarvisSwiftUITheme.baseline.size.touchTarget)
        .contentShape(Rectangle())
    }

    @ViewBuilder private func background(_ shape: RoundedRectangle) -> some View {
        let palette = design.palette
        switch role {
        case .primary:
            shape.fill(LinearGradient(colors: [palette.accent.mix(with: .white, by: design.gradient * 0.14), palette.accent],
                                      startPoint: .top, endPoint: .bottom))
        case .ghost:
            shape.fill(isSelected ? palette.fillSelected : Color.clear)
        case .standard, .danger:
            shape.fill(isSelected ? palette.fillSelected : palette.fillControl)
                .overlay { shape.strokeBorder(palette.line, lineWidth: JarvisControlMetrics.hairline) }
        }
    }
}

/// The one labelled button: the design's `jv-btn`. `role` picks standard, primary (the accent fill), ghost or
/// danger; `isEmphasised` is the older name for primary. `subtitle` adds a second line and `isLeading` left-aligns a
/// full-width button, for quick-action rows. The visible button is 32 pt (26 compact); the touch target is 44 pt.
struct JarvisLabelledButton: View {
    let title: String
    var subtitle: String?
    var systemImage: String?
    var leading: AnyView?
    var trailingSystemImage: String?
    var identifier: String?
    var isBusy = false
    var isDisabled = false
    var isFullWidth = false
    var isLeading = false
    var isEmphasised = false
    var isSelected = false
    var usesSelectionFeedback = false
    var isDestructive = false
    var isCompact = false
    var hint = ""
    var accessibilityTitle: String?
    var accessibilityValue = ""
    var role: JarvisButtonRole = .standard
    let action: () -> Void

    private var resolvedRole: JarvisButtonRole {
        if isDestructive { return .danger }
        if isEmphasised { return .primary }
        return role
    }

    var body: some View {
        Button(action: action) {
            JarvisLabelledContent(
                title: title, subtitle: subtitle, systemImage: systemImage, leading: leading,
                trailingSystemImage: trailingSystemImage, isBusy: isBusy, isDisabled: isDisabled,
                isFullWidth: isFullWidth, isLeading: isLeading, role: resolvedRole, isSelected: isSelected,
                isCompact: isCompact
            )
        }
        .buttonStyle(JarvisSelectionPressStyle(isEnabled: usesSelectionFeedback))
        .disabled(isDisabled || isBusy)
        .accessibilityAddTraits(isSelected ? .isSelected : [])
        .accessibilityLabel(accessibilityTitle ?? subtitle.map { "\(title). \($0)" } ?? title)
        .accessibilityValue(accessibilityValue)
        .accessibilityHint(hint)
        .accessibilityIdentifier(identifier ?? "")
    }
}

/// A shared navigation row with a full accessible touch target.
struct JarvisRowButton<Content: View>: View {
    let identifier: String
    /// A compact row (tool activity) keeps its own height in the layout; its tap area still reaches the touch target
    /// above and below it.
    var isCompact = false
    let action: () -> Void
    @ViewBuilder let content: () -> Content

    var body: some View {
        Button(action: action) {
            if isCompact {
                content()
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .contentShape(Rectangle().inset(by: -JarvisSwiftUITheme.baseline.spacing.small))
            } else {
                content()
                    .frame(maxWidth: .infinity, minHeight: JarvisSwiftUITheme.baseline.size.touchTarget, alignment: .leading)
                    .contentShape(Rectangle())
            }
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier(identifier)
    }
}

/// Tapping an editable row still opens its editor. Its swipe actions use the shared reveal.
struct JarvisEditableRow<Content: View>: View {
    let identifier: String
    let editTitle: String
    let deleteTitle: String
    var isBusy = false
    let onEdit: () -> Void
    let onDelete: () -> Void
    @ViewBuilder let content: () -> Content

    var body: some View {
        JarvisRowButton(identifier: identifier, action: onEdit, content: content)
            .disabled(isBusy)
            .jarvisSwipeRow(trailing: [
                .init(id: identifier + ".edit", title: editTitle, systemImage: "pencil", perform: onEdit),
                .init(id: identifier + ".delete", title: deleteTitle, systemImage: "trash", isDestructive: true, perform: onDelete),
            ], isEnabled: !isBusy)
    }
}

/// A horizontally browsable action tile. Surface and geometry belong to the control layer.
struct JarvisContentTileButton<Content: View>: View {
    @Environment(\.jarvisTheme) private var theme
    let identifier: String
    let width: CGFloat
    let action: () -> Void
    @ViewBuilder let content: () -> Content

    var body: some View {
        Button(action: action) {
            content()
                .frame(width: width, alignment: .leading)
                .padding(theme.spacing.large)
                .jarvisGlassSurface(cornerRadius: JarvisSwiftUITheme.baseline.radius.card)
                .foregroundStyle(JarvisTextTone.primary.style)
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier(identifier)
    }
}

/// A quick-action tile: a round accent icon chip, a title and a subtitle on one glass surface. Tiles side by side
/// share the row equally.
struct JarvisTileButton: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.jarvisDesign) private var design
    let title: String
    var subtitle: String?
    let systemImage: String
    var identifier: String
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 10) {
                Image(systemName: systemImage)
                    .font(JarvisFont.font(size: 16, weight: .medium))
                    .foregroundStyle(design.palette.accentInk)
                    .frame(width: 32, height: 32)
                    .background(design.palette.accentSoft,
                                in: RoundedRectangle(cornerRadius: theme.radius.control, style: .continuous))
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 2) {
                    Text(title)
                        .jarvisType(.heading)
                        .foregroundStyle(design.palette.ink)
                        .lineLimit(dynamicTypeSize.isAccessibilitySize ? nil : 1)
                        .fixedSize(horizontal: false, vertical: true)
                    if let subtitle {
                        Text(subtitle)
                            .jarvisType(.caption)
                            .foregroundStyle(design.palette.inkFaint)
                            .lineLimit(dynamicTypeSize.isAccessibilitySize ? nil : 1)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                Spacer(minLength: 0)
            }
            .padding(.vertical, theme.spacing.small)
            .padding(.leading, theme.spacing.listRowVertical)
            .padding(.trailing, theme.spacing.medium)
            .frame(maxWidth: .infinity, minHeight: 56, alignment: .leading)
            .contentShape(RoundedRectangle(cornerRadius: theme.radius.card, style: .continuous))
        }
        .buttonStyle(.plain)
        .jarvisGlassSurface(cornerRadius: JarvisSwiftUITheme.baseline.radius.card)
        .accessibilityLabel(subtitle.map { "\(title). \($0)" } ?? title)
        .accessibilityIdentifier(identifier)
    }
}

/// One entry of a `JarvisTabStrip`.
struct JarvisTabItem<Tag: Hashable> {
    let tag: Tag
    let title: String
    var identifier: String?
}

/// One interruptible press response for every tab, range and segmented choice.
/// Button activation remains immediate; Reduce Motion keeps a static pressed highlight.
private struct JarvisSelectionPressStyle: ButtonStyle {
    var isEnabled = true
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.jarvisTheme) private var theme

    func makeBody(configuration: Configuration) -> some View {
        let duration = isEnabled
            ? theme.motion.duration(JarvisControlMetrics.selectionResponseDuration, reduceMotion: reduceMotion)
            : nil
        let animation: Animation? = isEnabled ? .spring(duration: JarvisControlMetrics.selectionResponseDuration,
                                                        bounce: JarvisControlMetrics.selectionBounce) : nil
        configuration.label
            .scaleEffect(
                x: isEnabled && configuration.isPressed && duration != nil ? JarvisControlMetrics.selectionPressScaleX : 1,
                y: isEnabled && configuration.isPressed && duration != nil ? JarvisControlMetrics.selectionPressScaleY : 1
            )
            .brightness(isEnabled && configuration.isPressed ? 0.03 : 0)
            .jarvisAnimation(animation, value: configuration.isPressed)
    }
}

/// The selected segment of a joined control (`.jv-seg`): surface-raised with a hairline ring, moving between
/// segments. Separate scrolling choices are chips (`.jv-chip`): a hairline, accent-soft when selected.
private struct JarvisSelectionLens: ViewModifier {
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    let namespace: Namespace.ID
    let isSelected: Bool
    let isSeparate: Bool

    func body(content: Content) -> some View {
        let palette = design.palette
        if isSeparate {
            let shape = RoundedRectangle(cornerRadius: theme.radius.control, style: .continuous)
            content.background {
                shape.fill(isSelected ? palette.accentSoft : Color.clear)
                    .overlay { shape.strokeBorder(isSelected ? Color.clear : palette.line, lineWidth: JarvisControlMetrics.hairline) }
            }
        } else if isSelected {
            let shape = RoundedRectangle(cornerRadius: max(0, theme.radius.control - 2), style: .continuous)
            content.background {
                shape.fill(JarvisSurfaceStyle(color: palette.surfaceRaised))
                    .overlay { shape.strokeBorder(palette.line, lineWidth: JarvisControlMetrics.hairline) }
                    .shadow(color: palette.shadowCard, radius: 1, y: 1)
                    .matchedGeometryEffect(id: "selected", in: namespace)
            }
        } else {
            content
        }
    }
}

/// Shared anatomy and motion for equal-width segments, compact ranges and scrolling choices: the design's
/// segmented control (12 pt medium, 20 pt segments inside a 2 pt field) and chips. Each segment keeps a 44 pt
/// touch target around the drawn control.
private struct JarvisSelectionRow<Tag: Hashable>: View {
    enum Layout { case segments, period, scrolling, stacked }
    @Namespace private var namespace
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.jarvisSegmentsFloat) private var isFloating
    let title: String
    let identifierPrefix: String
    let items: [JarvisTabItem<Tag>]
    @Binding var selection: Tag
    let layout: Layout

    var body: some View {
        let palette = design.palette
        let shape = RoundedRectangle(cornerRadius: theme.radius.control, style: .continuous)
        Group {
            if layout == .scrolling {
                choices
            } else {
                choices
                    .padding(2)
                    .background {
                        shape.fill(palette.fillField)
                            .overlay { shape.strokeBorder(palette.line, lineWidth: JarvisControlMetrics.hairline) }
                    }
                    .jarvisFloatingBackdrop(shape, isEnabled: isFloating)
                    .frame(minHeight: JarvisSwiftUITheme.baseline.size.touchTarget)
                    .contentShape(Rectangle())
            }
        }
        .jarvisMotion(.base, value: selection)
        .accessibilityElement(children: .contain)
        .accessibilityLabel(title)
    }

    private static func hitSlop(_ layout: Layout) -> CGFloat {
        layout == .scrolling || layout == .stacked ? 0
            : max(0, (JarvisSwiftUITheme.baseline.size.touchTarget - (JarvisControlMetrics.controlSmallHeight - 6)) / 2)
    }

    private var segmentHeight: CGFloat {
        switch layout {
        case .scrolling: 28
        case .stacked: JarvisSwiftUITheme.baseline.size.touchTarget
        case .segments, .period: JarvisControlMetrics.controlSmallHeight - 6
        }
    }

    private var choices: some View {
        let palette = design.palette
        let isStacked = layout == .stacked
        let spacing: CGFloat = layout == .scrolling ? 6 : 1
        let line = isStacked ? AnyLayout(VStackLayout(spacing: spacing)) : AnyLayout(HStackLayout(spacing: spacing))
        return line {
            ForEach(Array(items.enumerated()), id: \.element.tag) { index, item in
                let isSelected = selection == item.tag
                Button { selection = item.tag } label: {
                    Text(item.title)
                        .font(JarvisFont.font(size: layout == .scrolling ? 13 : 12, weight: .medium))
                        .foregroundStyle(isSelected ? palette.ink : palette.inkMuted)
                        .lineLimit(isStacked ? nil : 1)
                        .multilineTextAlignment(.center)
                        .fixedSize(horizontal: !isStacked, vertical: isStacked)
                        .padding(.horizontal, CGFloat(JarvisDesignTokens.Space.s2))
                        .frame(
                            minWidth: 28,
                            maxWidth: layout == .segments || isStacked ? .infinity : nil,
                            minHeight: segmentHeight
                        )
                        .modifier(JarvisSelectionLens(namespace: namespace, isSelected: isSelected,
                                                      isSeparate: layout == .scrolling))
                        .frame(minHeight: layout == .scrolling ? JarvisSwiftUITheme.baseline.size.touchTarget : nil)
                        // Drawn compact inside the row, but each segment still takes taps across the row's 44 pt.
                        .padding(.vertical, Self.hitSlop(layout))
                        .contentShape(Rectangle())
                        .padding(.vertical, -Self.hitSlop(layout))
                }
                .buttonStyle(JarvisSelectionPressStyle())
                .accessibilityAddTraits(isSelected ? .isSelected : [])
                .accessibilityIdentifier(item.identifier ?? "\(identifierPrefix).\(index)")
            }
        }
    }
}

/// Scrolling alternatives use the same glass lens and press behavior as equal-width segments.
struct JarvisTabStrip<Tag: Hashable>: View {
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.jarvisSegmentsFloat) private var isFloating
    @Environment(\.jarvisShowsBackdrop) private var showsBackdrop
    let title: String
    let identifierPrefix: String
    let items: [JarvisTabItem<Tag>]
    @Binding var selection: Tag

    var body: some View {
        // A floating strip over a personal backdrop gets a ground, and clips to it so no chip leaves it.
        let isGrounded = isFloating && showsBackdrop
        ScrollView(.horizontal) {
            JarvisSelectionRow(title: title, identifierPrefix: identifierPrefix,
                               items: items, selection: $selection, layout: .scrolling)
                .padding(.vertical, theme.spacing.xxSmall)
        }
        .scrollIndicators(.hidden)
        .scrollClipDisabled(!isGrounded)
        .padding(.horizontal, isGrounded ? theme.spacing.xxSmall : 0)
        .jarvisFloatingBackdrop(RoundedRectangle(cornerRadius: theme.radius.control, style: .continuous),
                                isEnabled: isFloating)
    }
}

/// One full-width glass surface with equal-width segments and a moving native selected lens.
struct JarvisSegmentedBar<Tag: Hashable>: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    let title: String
    let identifierPrefix: String
    let items: [JarvisTabItem<Tag>]
    @Binding var selection: Tag
    /// One choice per line, at any text size, instead of a sideways scroll when the segments do not fit.
    var stacksWhenNarrow = false

    @ViewBuilder
    var body: some View {
        if stacksWhenNarrow {
            ViewThatFits(in: .horizontal) {
                JarvisSelectionRow(title: title, identifierPrefix: identifierPrefix,
                                   items: items, selection: $selection, layout: .segments)
                JarvisSelectionRow(title: title, identifierPrefix: identifierPrefix,
                                   items: items, selection: $selection, layout: .stacked)
            }
        } else if dynamicTypeSize.isAccessibilitySize {
            JarvisTabStrip(title: title, identifierPrefix: identifierPrefix,
                           items: items, selection: $selection)
        } else {
            ViewThatFits(in: .horizontal) {
                JarvisSelectionRow(title: title, identifierPrefix: identifierPrefix,
                                   items: items, selection: $selection, layout: .segments)
                JarvisTabStrip(title: title, identifierPrefix: identifierPrefix,
                               items: items, selection: $selection)
            }
        }
    }
}

/// The one search field for every page (the design's search bar): a field-filled, hairline-bordered row with a
/// magnifier and a clear button. The text field carries `identifier` and the clear button `identifier.clear`.
struct JarvisSearchField: View {
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    let placeholder: String
    @Binding var text: String
    let identifier: String
    let clearTitle: String
    var accessibilityTitle: String?

    var body: some View {
        let palette = design.palette
        let shape = RoundedRectangle(cornerRadius: theme.radius.control, style: .continuous)
        HStack(spacing: CGFloat(JarvisDesignTokens.Space.s2)) {
            JarvisIcon(.magnifyingGlass)
                .font(JarvisFont.font(size: 14, weight: .medium))
                .foregroundStyle(palette.inkFaint)
                .accessibilityHidden(true)
            TextField(placeholder, text: $text, prompt: Text(placeholder).foregroundStyle(palette.inkFaint))
                .font(JarvisFont.font(.body))
                .foregroundStyle(palette.ink)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .submitLabel(.search)
                .accessibilityLabel(accessibilityTitle ?? placeholder)
                .accessibilityIdentifier(identifier)
            if !text.isEmpty {
                Button { text = "" } label: {
                    JarvisIcon(.xmarkCircleFill)
                        .font(JarvisFont.font(size: 14))
                        .foregroundStyle(palette.inkFaint)
                        .frame(width: JarvisSwiftUITheme.baseline.size.touchTarget,
                               height: JarvisSwiftUITheme.baseline.size.touchTarget)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(clearTitle)
                .accessibilityIdentifier("\(identifier).clear")
            }
        }
        .padding(.leading, CGFloat(JarvisDesignTokens.Space.s3))
        .padding(.trailing, text.isEmpty ? CGFloat(JarvisDesignTokens.Space.s3) : 0)
        .frame(minHeight: JarvisSwiftUITheme.baseline.size.touchTarget)
        .frame(maxWidth: .infinity)
        .background {
            shape.fill(palette.fillField)
                .overlay { shape.strokeBorder(palette.line, lineWidth: JarvisControlMetrics.hairline) }
        }
    }
}

/// A compact period control inside a hero, with one glass surface and accessible 44 pt targets.
struct JarvisPeriodSelector<Tag: Hashable>: View {
    let title: String
    let identifierPrefix: String
    let items: [JarvisTabItem<Tag>]
    @Binding var selection: Tag

    var body: some View {
        ViewThatFits(in: .horizontal) {
            segments.fixedSize(horizontal: true, vertical: false)
            ScrollView(.horizontal) {
                segments.fixedSize(horizontal: true, vertical: false)
            }.scrollIndicators(.hidden)
        }
        .accessibilityIdentifier("\(identifierPrefix).scroll")
    }

    private var segments: some View {
        JarvisSelectionRow(title: title, identifierPrefix: identifierPrefix,
                           items: items, selection: $selection, layout: .period)
    }
}

/// All represents a separate lifetime read. Fixed ranges keep their normal data paths.
struct JarvisHistoryPeriodSelector<Tag: Hashable>: View {
    let title: String
    let identifierPrefix: String
    let items: [JarvisTabItem<Tag>]
    @Binding var selection: Tag
    @Binding var all: Bool

    var body: some View {
        let options = items.map { JarvisTabItem<Tag?>(tag: $0.tag, title: $0.title, identifier: $0.identifier) }
        JarvisPeriodSelector(title: title, identifierPrefix: identifierPrefix,
            items: options + [JarvisTabItem(tag: nil, title: "All", identifier: identifierPrefix + ".all")],
            selection: Binding(get: { all ? nil : selection }, set: { value in
                all = value == nil
                if let value { selection = value }
            }))
    }
}

/// A quiet text action beside a section heading, such as Log or Show all.
struct JarvisTextButton: View {
    let title: String
    var identifier = ""
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Text(title)
                .font(JarvisFont.font(size: 13, weight: .medium))
                .foregroundStyle(JarvisDesignPalette.current.accentInk)
                .frame(minWidth: JarvisSwiftUITheme.baseline.size.touchTarget, minHeight: JarvisSwiftUITheme.baseline.size.touchTarget)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier(identifier)
    }
}

/// A small non-interactive status pill: an icon and text on glass, for state the owner must always see, such as
/// the test chat engine in the Chat header. Meaning comes from the icon and the text, never from colour alone.
struct JarvisStatusPill: View {
    @Environment(\.jarvisTheme) private var theme
    let title: String
    let systemImage: String
    var accessibilityTitle: String?
    var identifier = ""

    var body: some View {
        Label(title, systemImage: systemImage)
            .jarvisType(.tag)
            .foregroundStyle(JarvisDesignPalette.current.ink)
            .lineLimit(1)
            .padding(.horizontal, 8)
            .frame(minHeight: 26)
            .jarvisGlassSurface(cornerRadius: theme.radius.control, tint: .clear)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(accessibilityTitle ?? title)
            .accessibilityIdentifier(identifier)
    }
}

/// A labelled button that opens a menu (the period picker): the same glass, text and chevron.
struct JarvisLabelledMenu<Content: View>: View {
    let title: String
    var identifier: String?
    var isDisabled = false
    var isFullWidth = false
    var accessibilityTitle: String?
    let content: Content

    init(
        title: String,
        identifier: String? = nil,
        isDisabled: Bool = false,
        isFullWidth: Bool = false,
        accessibilityTitle: String? = nil,
        @ViewBuilder content: () -> Content
    ) {
        self.title = title
        self.identifier = identifier
        self.isDisabled = isDisabled
        self.isFullWidth = isFullWidth
        self.accessibilityTitle = accessibilityTitle
        self.content = content()
    }

    var body: some View {
        Menu {
            content
        } label: {
            JarvisLabelledContent(
                title: title, trailingSystemImage: "chevron.down", isDisabled: isDisabled,
                isFullWidth: isFullWidth, isLeading: isFullWidth
            )
        }
        .buttonStyle(.plain)
        .disabled(isDisabled)
        .accessibilityLabel(accessibilityTitle ?? title)
        .accessibilityIdentifier(identifier ?? "")
    }
}

/// The camera shutter: a white ring with a white disc, or a progress view while a photo is taken.
struct JarvisShutterButton: View {
    let title: String
    var identifier = "camera.shutter"
    var isBusy = false
    var isDisabled = false
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            if isBusy {
                JarvisLoadingView(size: .inline)
                    .frame(width: JarvisSwiftUITheme.baseline.size.touchTarget, height: JarvisSwiftUITheme.baseline.size.touchTarget)
            } else {
                Circle()
                    .stroke(.white, lineWidth: JarvisControlMetrics.voiceOrbStrokeWidth * 2)
                    .frame(width: JarvisSwiftUITheme.baseline.size.touchTarget, height: JarvisSwiftUITheme.baseline.size.touchTarget)
                    .overlay(Circle().fill(.white).jarvisPadding(.compact))
            }
        }
        .buttonStyle(.plain)
        .disabled(isBusy || isDisabled)
        .accessibilityLabel(title)
        .accessibilityIdentifier(identifier)
    }
}

/// Icon, short text or progress view in the design's 32 pt icon button (`.jv-icon-btn`) inside a 44 pt target,
/// with an optional count badge. `showsBackground` is the filled variant (fill-control and a hairline); selected is
/// `is-on` (accent-soft with accent ink).
private struct JarvisControlGlyph: View {
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisInsideFloatingSurface) private var isInsideFloatingSurface
    @Environment(\.colorScheme) private var colorScheme
    var systemImage: String?
    var text: String?
    let badge: Int
    let isBusy: Bool
    let isDisabled: Bool
    let isSelected: Bool
    var tint: Color?
    var showsBackground = true
    var isPrimary = false
    var isAccent = false
    var isFloating = false
    var isLarge = false

    private var color: Color {
        let palette = design.palette
        let base = isPrimary ? palette.onAccent
            : tint ?? (isSelected || isAccent ? palette.accentInk : palette.inkMuted)
        return base.opacity(isDisabled ? 0.45 : 1)
    }

    var body: some View {
        let palette = design.palette
        let shape = RoundedRectangle(cornerRadius: theme.radius.control, style: .continuous)
        // A text label grows with its word instead of being cut to the icon width.
        let growsWithText = text != nil && !isBusy
        Group {
            if isBusy {
                JarvisLoadingView(size: .inline)
            } else if let text {
                Text(text)
                    .font(JarvisFont.font(size: 13, weight: .semibold))
                    .foregroundStyle(color)
                    .lineLimit(1)
                    .fixedSize(horizontal: true, vertical: false)
            } else if let systemImage {
                Image(systemName: systemImage)
                    .symbolVariant(badge > 0 ? .fill : .none)
                    .font(JarvisFont.font(size: JarvisControlMetrics.iconButtonGlyph,
                                          weight: isPrimary ? .semibold : .medium))
                    .foregroundStyle(color)
            }
        }
        .padding(.horizontal, growsWithText ? theme.spacing.small : 0)
        .frame(width: growsWithText ? nil : visibleDiameter, height: visibleDiameter)
        .frame(minWidth: visibleDiameter)
        .background {
            // A button floating on its own above the page is round; one in the page keeps the control corner.
            if isPrimary, isFloating {
                Circle().fill(palette.accent).shadow(color: floatShadow, radius: 12, y: 8)
            } else if isPrimary {
                shape.fill(palette.accent)
            } else if isFloating {
                // The floating bar's surface: the one fill and the one border.
                JarvisFloatingSurface(shape: Circle())
            } else if isSelected || isAccent {
                shape.fill(palette.accentSoft)
            } else if showsBackground, !isInsideFloatingSurface {
                shape.fill(palette.fillControl)
                    .overlay { shape.strokeBorder(palette.line, lineWidth: JarvisControlMetrics.hairline) }
            }
        }
        .overlay(alignment: .topTrailing) {
            if badge > 0 {
                Text(badge > 99 ? "99+" : "\(badge)")
                    .font(JarvisFont.font(size: 10, weight: .semibold))
                    .monospacedDigit()
                    .foregroundStyle(palette.onAccent)
                    .padding(.horizontal, 4)
                    .frame(minWidth: 16, minHeight: 16)
                    .background(palette.accent, in: Capsule())
                    .offset(x: 5, y: -5)
                    .accessibilityHidden(true)
            }
        }
        .frame(width: growsWithText ? nil : hitDiameter, height: hitDiameter)
        .frame(minWidth: hitDiameter)
        .contentShape(Rectangle())
    }

    private var visibleDiameter: CGFloat {
        isLarge ? JarvisShellMetrics.floatingBarHeight : JarvisControlMetrics.iconButtonVisible
    }

    private var hitDiameter: CGFloat { max(visibleDiameter, JarvisControlMetrics.iconButtonDiameter) }

    private var floatShadow: Color { .black.opacity(colorScheme == .dark ? 0.55 : 0.18) }
}

/// The surface of a control that floats above the page (the floating bar, a lone floating button, the search bar):
/// Frost blur, the floating ground (`JarvisFloatingFill`) at the Glass setting but never under
/// `JarvisControlMetrics.barSurfaceFloor` (#2455), one strong hairline and the float shadow. Solid with Reduce
/// Transparency. One fill and one border; controls inside it draw no surface of their own
/// (`jarvisInsideFloatingSurface`).
struct JarvisFloatingSurface<S: InsettableShape>: View {
    let shape: S
    @Environment(\.jarvisDesign) private var design
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.jarvisFloatingBarOpaque) private var isOpaqueBar
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    @Environment(\.jarvisShowsBackdrop) private var showsBackdrop

    var body: some View {
        let palette = design.palette
        let isOpaque = isOpaqueBar || reduceTransparency
        let tint = design.legibleOpacity(JarvisControlMetrics.barSurface, floor: JarvisControlMetrics.barSurfaceFloor)
        ZStack {
            if isOpaque { shape.fill(palette.surfaceRaised) } else { JarvisFrostFill(shape: shape) }
        }
        .overlay {
            if showsBackdrop || !isOpaque {
                JarvisFloatingFill(shape: shape).opacity(isOpaqueBar ? 1 : tint)
            }
        }
        .overlay { shape.strokeBorder(palette.lineStrong, lineWidth: JarvisControlMetrics.hairline) }
        .shadow(color: .black.opacity(colorScheme == .dark ? 0.75 : 0.18), radius: 14, y: 14)
    }
}

private struct JarvisFloatingBarOpaqueKey: EnvironmentKey {
    static let defaultValue = false
}

private struct JarvisSegmentsFloatKey: EnvironmentKey {
    static let defaultValue = false
}

extension EnvironmentValues {
    /// Set on a segmented control that floats above scrolling content without a floating bar around it.
    var jarvisSegmentsFloat: Bool {
        get { self[JarvisSegmentsFloatKey.self] }
        set { self[JarvisSegmentsFloatKey.self] = newValue }
    }

    /// A page whose rows scroll under its floating bar and search field sets this so the surface is solid and
    /// nothing behind it can be read. The default keeps the blurred surface.
    var jarvisFloatingBarOpaque: Bool {
        get { self[JarvisFloatingBarOpaqueKey.self] }
        set { self[JarvisFloatingBarOpaqueKey.self] = newValue }
    }
}

private extension View {
    /// Icon and menu buttons draw their own 32 pt chrome inside a 44 pt target. In a toolbar the item must also hide
    /// the system container (`sharedBackgroundVisibility(.hidden)`).
    func jarvisControlChrome(showsBackground: Bool = true) -> some View {
        buttonStyle(.plain)
    }
}

/// Check mark that confirms a sheet. Shows a progress view while the work runs.
struct JarvisSheetConfirmButton: View {
    let title: String
    var isWorking = false
    var isDisabled = false
    let action: () -> Void

    var body: some View {
        JarvisIconButton(
            title: title,
            systemImage: "checkmark",
            identifier: "sheet.confirm",
            isBusy: isWorking,
            isDisabled: isDisabled,
            action: action
        )
    }
}

/// X that closes a sheet. It sits on the right, within thumb reach.
struct JarvisSheetCloseButton: View {
    let title: String
    var isDisabled = false
    let action: () -> Void

    var body: some View {
        JarvisIconButton(
            title: title,
            systemImage: "xmark",
            identifier: "sheet.cancel",
            isDisabled: isDisabled,
            action: action
        )
    }
}

/// Toolbar content for sheet confirmation.
struct JarvisSheetToolbar: ToolbarContent {
    let confirmTitle: String
    let closeTitle: String
    var isWorking = false
    var isConfirmDisabled = false
    let onConfirm: () -> Void
    let onClose: () -> Void

    var body: some ToolbarContent {
        ToolbarItem(placement: .topBarTrailing) {
            JarvisSheetConfirmButton(
                title: confirmTitle,
                isWorking: isWorking,
                isDisabled: isConfirmDisabled,
                action: onConfirm
            )
        }
        .sharedBackgroundVisibility(.hidden)
    }
}

/// The one orb: the cognitive lattice, always square (fixed aspect ratio and a circular clip) and scaled by size
/// only, so it looks the same on Home, the Gate, Voice, the Watch and in a Live Activity at every size. The drawing
/// lives in JarvisCore (`JarvisLatticeOrbView`) so every target shares it. Never draw an orb elsewhere.
/// `isPaused` holds the current frame while the orb is covered.
/// API: View.aspectRatio(_:contentMode:), View.clipShape(_:), Circle.
struct JarvisOrb: View {
    let activity: JarvisOrbActivity
    var size: CGFloat = JarvisControlMetrics.gateOrbSize
    var isStatic = false
    var isPaused = false
    var adaptsToLowPower = false
    var palette: JarvisPaletteSelection? = nil
    var snapshot: JarvisOrbFrame? = nil

    var body: some View {
        JarvisLatticeOrbView(
            activity: activity, isStatic: isStatic, isPaused: isPaused,
            adaptsToLowPower: adaptsToLowPower, palette: palette, snapshot: snapshot
        )
            .aspectRatio(1, contentMode: .fit)
            .frame(width: size, height: size)
            .clipShape(Circle())
            .accessibilityHidden(true)
    }
}

/// The orb as a button (Home composer voice entry): the shared orb in a 44 pt target, no extra chrome.
struct JarvisOrbButton: View {
    let title: String
    var identifier: String
    var activity: JarvisOrbActivity = .calm
    var size: CGFloat = 28
    var isStatic = false
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            JarvisOrb(activity: activity, size: size, isStatic: isStatic)
                .frame(
                    width: JarvisSwiftUITheme.baseline.size.touchTarget,
                    height: JarvisSwiftUITheme.baseline.size.touchTarget
                )
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(title)
        .accessibilityIdentifier(identifier)
    }
}

extension JarvisOrbActivity {
    /// The orb's activity for a live Voice session.
    init(voiceState: VoiceSessionState, isMuted: Bool) {
        if isMuted {
            self = .muted
            return
        }
        switch voiceState {
        case .listening: self = .listening
        case .thinking: self = .thinking
        case .speaking: self = .speaking
        case .reconnecting: self = .reconnecting
        case .failed, .ended: self = .offline
        case .idle, .connecting: self = .calm
        }
    }
}

/// Orange icon for the composer row (voice, dictation, send, stop): primary accent, no background, 44 pt target.
/// While `isBusy` it shows a progress view instead of the icon.
struct JarvisComposerIconButton: View {
    let title: String
    let systemImage: String
    var identifier: String
    var hint = ""
    var isDisabled = false
    var isBusy = false
    var iconSize = JarvisSwiftUITheme.baseline.size.icon
    /// The send button: the accent-filled icon button. Others are muted ink with no fill.
    var isPrimary = false
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            JarvisComposerGlyph(systemImage: systemImage, isBusy: isBusy, iconSize: iconSize, isPrimary: isPrimary)
        }
        .buttonStyle(.plain)
        .disabled(isDisabled)
        .accessibilityLabel(title)
        .accessibilityHint(hint)
        .accessibilityIdentifier(identifier)
    }
}

/// The composer's plus: the same accent and icon treatment, opening a menu.
struct JarvisComposerMenuButton<Content: View>: View {
    let title: String
    let systemImage: String
    var identifier: String
    var hint = ""
    var isDisabled = false
    let content: Content

    init(
        title: String,
        systemImage: String,
        identifier: String,
        hint: String = "",
        isDisabled: Bool = false,
        @ViewBuilder content: () -> Content
    ) {
        self.title = title
        self.systemImage = systemImage
        self.identifier = identifier
        self.hint = hint
        self.isDisabled = isDisabled
        self.content = content()
    }

    var body: some View {
        Menu {
            content
        } label: {
            JarvisComposerGlyph(
                systemImage: systemImage, isBusy: false, iconSize: JarvisSwiftUITheme.baseline.size.icon
            )
        }
        .menuStyle(.button)
        .buttonStyle(.plain)
        .menuOrder(.fixed)
        .disabled(isDisabled)
        .accessibilityLabel(title)
        .accessibilityHint(hint)
        .accessibilityIdentifier(identifier)
    }
}

private struct JarvisComposerGlyph: View {
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    let systemImage: String
    let isBusy: Bool
    let iconSize: CGFloat
    var isPrimary = false

    var body: some View {
        Group {
            if isBusy {
                JarvisLoadingView(size: .inline)
            } else {
                Image(systemName: systemImage)
                    .font(JarvisFont.font(size: iconSize, weight: .medium))
                    .foregroundStyle(isPrimary ? design.palette.onAccent : design.palette.inkMuted)
                    .frame(width: JarvisControlMetrics.iconButtonVisible, height: JarvisControlMetrics.iconButtonVisible)
                    .background {
                        if isPrimary {
                            RoundedRectangle(cornerRadius: theme.radius.control, style: .continuous)
                                .fill(design.palette.accent)
                        }
                    }
            }
        }
        .frame(
            width: JarvisSwiftUITheme.baseline.size.touchTarget,
            height: JarvisSwiftUITheme.baseline.size.touchTarget
        )
        .contentShape(Rectangle())
    }
}

/// Live audio line for dictation: a centred line whose peaks follow the microphone level, newest on the right.
/// One Canvas, no per-frame work beyond the level updates it is given.
struct JarvisWaveform: View {
    let levels: [Float]

    var body: some View {
        Canvas { context, size in
            guard !levels.isEmpty else { return }
            let step = size.width / CGFloat(levels.count)
            var path = Path()
            for (index, level) in levels.enumerated() {
                let x = (CGFloat(index) + 0.5) * step
                let half = max(1, CGFloat(level) * size.height / 2)
                path.move(to: CGPoint(x: x, y: size.height / 2 - half))
                path.addLine(to: CGPoint(x: x, y: size.height / 2 + half))
            }
            context.stroke(
                path,
                with: .color(JarvisPalette.shared.primaryColor),
                style: StrokeStyle(lineWidth: max(1.5, step * 0.5), lineCap: .round)
            )
        }
        .frame(height: JarvisSwiftUITheme.baseline.size.touchTarget)
        .jarvisAnimation(.linear(duration: 0.05), value: levels)
        .accessibilityHidden(true)
    }
}
