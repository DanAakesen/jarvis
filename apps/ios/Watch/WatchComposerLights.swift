import JarvisCore
import SwiftUI

// The two lights on the Watch composer's edge (`Composer/README.md`, Watch): the same `ComposerLights` model the
// iPhone and Windows use, drawn on a capsule. Idle they lap the edge in 20 s at half strength, while Jarvis works
// they lap it in 3.6 s. There is no caret mode on the Watch. Reduce Motion, Motion 0 and a fixture run draw still
// lights that name the state. The frame loop stops while the Watch is dimmed (always-on), the app is not active or
// the bar is off screen, and the idle lap runs at 30 frames a second at most.

/// The lights between frames. Not observed: the frame loop reads it and the view never re-renders for it.
@MainActor
final class WatchComposerLightsDriver {
    private var state = ComposerLights.State()
    private var drawn = ComposerLights.drawn(ComposerLights.State())
    private(set) var geometry = ComposerLights.Geometry.zero
    private var width = 0.0
    private var lastFrame: TimeInterval?

    /// The bar is a capsule, so its corner radius is half its height.
    func layout(size: CGSize) {
        width = Double(size.width)
        geometry = ComposerLights.measure(width: width, height: Double(size.height), radius: Double(size.height) / 2)
    }

    func frame(at time: TimeInterval, mode: ComposerLights.Mode, motion: Double) -> ComposerLights.Drawn {
        let dt = lastFrame.map { min(0.05, time - $0) } ?? 1.0 / 60
        guard dt > 0 else { return drawn }
        lastFrame = time
        drawn = ComposerLights.step(&state, mode: mode, caret: ComposerLights.edge(geometry, x: 0), tempo: 0, dt: dt,
                                    motion: motion)
        return drawn
    }

    func still(mode: ComposerLights.Mode) -> ComposerLights.Drawn {
        lastFrame = nil
        drawn = ComposerLights.still(&state, mode: mode, geo: geometry, width: width, caretX: 0)
        return drawn
    }

    func hold() -> ComposerLights.Drawn {
        lastFrame = nil
        return drawn
    }
}

/// Draws the lights over a capsule of the size it is given. It takes no touches and is hidden from VoiceOver.
struct WatchComposerLights: View {
    let isWorking: Bool
    /// Off in fixture runs, so a capture shows still lights.
    var isAnimated = true

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.isLuminanceReduced) private var isDimmed
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.jarvisTheme) private var theme
    @State private var driver = WatchComposerLightsDriver()
    @State private var isVisible = false

    /// One light is six stacked dashes, long and faint to short and solid, so it fades out along the edge.
    private static let dashes: [(length: Double, opacity: Double)] = [
        (1, 0.12), (0.8, 0.16), (0.6, 0.22), (0.42, 0.32), (0.26, 0.5), (0.1, 1),
    ]
    private static let core: [(extra: Double, opacity: Double)] = [(2, 0.3), (1, 0.6), (0, 1)]
    private static let idleFrameInterval = 1.0 / WatchDesignMetrics.orbFramesPerSecond

    private var mode: ComposerLights.Mode { isWorking ? .working : .idle }

    var body: some View {
        let isStill = reduceMotion || !isAnimated || theme.motion.scale <= 0
        let runs = !isStill && isVisible && !isDimmed && scenePhase == .active
        let motion = min(2, max(0.05, theme.motion.scale))
        GeometryReader { proxy in
            let _ = driver.layout(size: proxy.size)
            TimelineView(.animation(minimumInterval: isWorking ? nil : Self.idleFrameInterval, paused: !runs)) { timeline in
                let time = timeline.date.timeIntervalSinceReferenceDate
                let lights = runs ? driver.frame(at: time, mode: mode, motion: motion)
                    : isStill ? driver.still(mode: mode) : driver.hold()
                Canvas { context, size in draw(lights, in: &context, size: size) }
                    .padding(-WatchDesignMetrics.lightsGlowRoom)
            }
        }
        .allowsHitTesting(false)
        .accessibilityHidden(true)
        .onAppear { isVisible = true }
        .onDisappear { isVisible = false }
    }

    /// Draws on a canvas `lightsGlowRoom` larger than the bar on every side; everything is placed on the bar.
    private func draw(_ d: ComposerLights.Drawn, in context: inout GraphicsContext, size canvas: CGSize) {
        let geometry = driver.geometry
        guard geometry.length > 0 else { return }
        let room = CGFloat(WatchDesignMetrics.lightsGlowRoom)
        context.translateBy(x: room, y: room)
        let size = CGSize(width: canvas.width - 2 * room, height: canvas.height - 2 * room)
        let edge = Self.edgePath(size: size, radius: CGFloat(geometry.radius))
        func trace(_ layer: inout GraphicsContext, width: CGFloat) {
            for dash in Self.dashes {
                Self.stroke(&layer, edge, center: d.pa, length: d.la * dash.length, color: WatchColor.accent,
                            opacity: dash.opacity, width: width, cap: .round)
                Self.stroke(&layer, edge, center: d.pb, length: d.lb * dash.length, color: WatchColor.accent2,
                            opacity: dash.opacity, width: width, cap: .round)
            }
            guard d.om > 0 else { return }
            for dash in Self.core {
                Self.stroke(&layer, edge, center: d.pm, length: d.lm + dash.extra, color: WatchColor.composerMix,
                            opacity: dash.opacity * d.om * 0.85, width: width, cap: .butt)
            }
        }
        context.drawLayer { glow in
            glow.opacity = d.o * 0.55
            glow.addFilter(.blur(radius: CGFloat(WatchDesignMetrics.lightsGlowBlur)))
            trace(&glow, width: CGFloat(WatchDesignMetrics.lightsGlowWidth))
        }
        context.drawLayer { line in
            line.opacity = d.o
            trace(&line, width: CGFloat(WatchDesignMetrics.ringLine))
        }
    }

    /// The bar's edge as one line, 0.75 inside its bounds, clockwise from where the top straight begins.
    private static func edgePath(size: CGSize, radius r: CGFloat) -> Path {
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

/// Pulses a ring once for each send: it grows from the button to 1.7 times its size and fades, in 0.6 s. Nothing
/// draws under Reduce Motion or Motion 0.
private struct WatchSendPulse: ViewModifier {
    let sends: Int
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.jarvisTheme) private var theme

    @State private var progress = 0.0

    func body(content: Content) -> some View {
        content
            .overlay {
                Circle()
                    .strokeBorder(WatchColor.accent, lineWidth: WatchDesignMetrics.ringLine)
                    .scaleEffect(1 + progress * (WatchDesignMetrics.sendPulseScale - 1))
                    .opacity(progress > 0 ? 1 - progress : 0)
                    .allowsHitTesting(false)
                    .accessibilityHidden(true)
            }
            .onChange(of: sends) { _, _ in pulse() }
    }

    private func pulse() {
        guard let seconds = JarvisDesignTokens.Motion.duration(WatchDesignMetrics.sendPulseSeconds,
                                                               scale: theme.motion.scale, reduceMotion: reduceMotion)
        else { return }
        var reset = Transaction(animation: nil)
        reset.disablesAnimations = true
        withTransaction(reset) { progress = 0 }
        Task { @MainActor in
            await Task.yield()
            JarvisMotion.animate(.easeOut(duration: seconds), profileScale: 1, reduceMotion: false) { progress = 1 }
        }
    }
}

extension View {
    func watchSendPulse(_ sends: Int) -> some View {
        modifier(WatchSendPulse(sends: sends))
    }
}
