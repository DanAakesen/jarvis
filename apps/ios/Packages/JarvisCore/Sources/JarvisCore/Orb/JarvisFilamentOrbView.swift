#if canImport(SwiftUI)
#if canImport(CoreGraphics)
import CoreGraphics
#endif
import SwiftUI

/// The live filament orb of the Jarvis design system, for iPhone and (later) the Watch. Give it a state and, while
/// Jarvis speaks or listens, the voice level; it blends between states and never cuts. It is always square and fills
/// the space it is given. Small places (widgets, Live Activities, the logo) use the still mark, not this view.
///
/// Drawn with SwiftUI `Canvas` inside a `TimelineView`, a line-for-line port of `orb2.js`. The streaks are gathered
/// into a few hundred strokes per frame by colour, opacity and width, so a phone draws it at 60 fps without Metal (the
/// Watch has no Metal). Every duration follows the profile's `motionScale`; Reduce Motion or `motionScale` 0 draw one
/// still picture of the state.
/// API: SwiftUI.TimelineView, SwiftUI.Canvas, GraphicsContext.
public struct JarvisFilamentOrb: View {
    let state: JarvisFilamentOrbState
    let audioLevel: Double?
    let isMicMuted: Bool
    let colors: JarvisFilamentOrbColors?
    let motionScale: Double?
    let isPaused: Bool
    let maximumFramesPerSecond: Double

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.jarvisThemeProfile) private var profile
    @Environment(\.scenePhase) private var scenePhase
    @State private var clock = JarvisFilamentOrbClock()

    /// - Parameters:
    ///   - state: what Jarvis is doing.
    ///   - audioLevel: the voice level now, 0 to 1 (playback while speaking, the microphone while listening). `nil`
    ///     draws a steady synthetic voice, for previews and for a voice state without a meter.
    ///   - isMicMuted: stops the orb following the microphone. It does not change the state.
    ///   - colors: the theme's ink, accent, caution and critical. `nil` uses Orange for the current colour scheme.
    ///   - motionScale: overrides the profile's `motionScale` (0 to 2). `nil` reads it from the environment.
    ///   - isPaused: holds the current frame while the orb is covered or off screen.
    ///   - maximumFramesPerSecond: the frame-rate ceiling; the Watch uses 30 to save battery.
    public init(state: JarvisFilamentOrbState, audioLevel: Double? = nil, isMicMuted: Bool = false,
                colors: JarvisFilamentOrbColors? = nil, motionScale: Double? = nil, isPaused: Bool = false,
                maximumFramesPerSecond: Double = 60) {
        self.state = state
        self.audioLevel = audioLevel
        self.isMicMuted = isMicMuted
        self.colors = colors
        self.motionScale = motionScale
        self.isPaused = isPaused
        self.maximumFramesPerSecond = max(1, maximumFramesPerSecond)
    }

    public var body: some View {
        let input = JarvisFilamentOrbInput(state: state, audioLevel: audioLevel, isMicMuted: isMicMuted,
                                           motionScale: motionScale ?? profile.motionScale,
                                           reduceMotion: reduceMotion)
        let palette = colors ?? .orange(colorScheme)
        Group {
            if input.effectiveScale == 0 {
                canvas(clock.frame(at: nil, input), palette)
            } else {
                TimelineView(.animation(minimumInterval: 1.0 / maximumFramesPerSecond,
                                        paused: isPaused || scenePhase != .active)) { timeline in
                    canvas(clock.frame(at: timeline.date, input), palette)
                }
            }
        }
        .aspectRatio(1, contentMode: .fit)
        .accessibilityElement()
        .accessibilityLabel(Text(verbatim: "Jarvis"))
        .accessibilityAddTraits(.isImage)
    }

    private func canvas(_ frame: JarvisFilamentOrbFrame, _ palette: JarvisFilamentOrbColors) -> some View {
        Canvas { context, size in
            JarvisFilamentOrbPainter(frame: frame, colors: palette, size: size).paint(&context)
        }
    }
}

/// One deterministic frame of the filament orb, for offscreen surfaces such as CarPlay that render frames to images
/// instead of running a live SwiftUI timeline.
public struct JarvisFilamentOrbSnapshot: View {
    let frame: JarvisFilamentOrbFrame
    let colors: JarvisFilamentOrbColors

    public init(frame: JarvisFilamentOrbFrame, colors: JarvisFilamentOrbColors) {
        self.frame = frame
        self.colors = colors
    }

    public var body: some View {
        Canvas { context, size in
            JarvisFilamentOrbPainter(frame: frame, colors: colors, size: size).paint(&context)
        }
        .aspectRatio(1, contentMode: .fit)
    }
}

public extension JarvisFilamentOrbColors {
    /// The Orange theme's orb colours for a colour scheme.
    static func orange(_ scheme: ColorScheme) -> Self {
        scheme == .dark ? .orangeDark : .orangeLight
    }
}

/// Holds the animator between frames. The timeline drives it from the main actor only.
@MainActor
final class JarvisFilamentOrbClock {
    private var animator = JarvisFilamentOrbAnimator()
    private var last: Date?

    /// `date` nil draws the still picture and restarts the clock, so motion resumes from it without a jump.
    func frame(at date: Date?, _ input: JarvisFilamentOrbInput) -> JarvisFilamentOrbFrame {
        guard let date else {
            last = nil
            return JarvisFilamentOrbAnimator.still(input)
        }
        let delta = last.map { date.timeIntervalSince($0) } ?? 0
        last = date
        return animator.advance(by: delta, input)
    }
}

/// Paints one frame: `orb2.js`'s `frame` drawing, in the same order (core light, orbit guides, dust, streaks,
/// thinking threads, connecting arc). Lengths are in points; the orb fills the smaller side.
struct JarvisFilamentOrbPainter {
    let frame: JarvisFilamentOrbFrame
    let colors: JarvisFilamentOrbColors
    let size: CGSize

    typealias RGB = (r: Double, g: Double, b: Double)

    private static let white: RGB = (255, 232, 176)
    /// Streak colours are mixes of tone toward hot, gathered into this many steps.
    private static let streakTones = 4

    private static func rgb(_ color: JarvisFilamentOrbColor) -> RGB {
        (color.red * 255, color.green * 255, color.blue * 255)
    }

    private static func mix(_ a: RGB, _ b: RGB, _ t: Double) -> RGB {
        let t = max(0, min(1, t))
        return (a.r + (b.r - a.r) * t, a.g + (b.g - a.g) * t, a.b + (b.b - a.b) * t)
    }

    /// `orb2.js` uses JavaScript's `%`, which keeps the sign of the dividend.
    private static func positiveAngle(_ value: Double) -> Double {
        (value.truncatingRemainder(dividingBy: 6.2832) + 6.2832).truncatingRemainder(dividingBy: 6.2832)
    }

    func paint(_ context: inout GraphicsContext) {
        var surface = SwiftUIOrbContext(context: context)
        paint(into: &surface)
        context = surface.context
    }

    func paint<Surface: JarvisOrbDrawingSurface>(into surface: inout Surface) {
        let w = Double(size.width), h = Double(size.height)
        guard w > 0, h > 0 else { return }
        let q = frame.shape, weights = frame.weights, t = frame.time, turn = frame.turn, level = frame.level
        let dark = colors.isDark
        let ink = Self.rgb(colors.ink)
        let tone = Self.mix(Self.mix(Self.rgb(colors.accent), Self.rgb(colors.caution), weights.reconnect),
                            Self.rgb(colors.critical), weights.error)
        let hot = dark ? Self.mix(tone, Self.white, 0.55) : Self.mix(tone, ink, 0.5)
        let cx = w / 2, cy = h / 2, radius = min(w, h) / 2 * 0.93
        let tiny = radius < 26, small = radius < 70, step = tiny ? 6 : small ? 2 : 1
        let lineScale = max(0.75, radius / 118) * (tiny ? 1.25 : small ? 1.2 : 1)
        let alphaScale = (dark ? 1 : 1.15) * (tiny ? 0.8 : small ? 1.2 : 1)
        let tilt = sin(t * 0.21) * 0.95 * (1 - q.order * q.order), cg = cos(tilt), sg = sin(tilt)
        surface.setAdditiveBlending(dark)

        // Projects a point on a tilted orbit (radius in orb radii) to the canvas; z is depth, 1 nearest.
        func pos(_ a: Double, _ r: Double, _ ci: Double, _ si: Double, _ co: Double, _ so: Double)
            -> (x: Double, y: Double, z: Double) {
            let x0 = cos(a) * r, y0 = sin(a) * r, y1 = y0 * ci, z1 = y0 * si
            let x2 = x0 * co - y1 * so, y2 = x0 * so + y1 * co
            let x3 = x2 * cg + z1 * sg, z3 = -x2 * sg + z1 * cg, s = 1 / (1 - z3 * 0.3)
            return (cx + x3 * s * radius, cy + y2 * s * radius, z3)
        }
        func point(_ p: (x: Double, y: Double, z: Double)) -> CGPoint { CGPoint(x: p.x, y: p.y) }
        func stroke(_ path: Path, _ c: RGB, _ alpha: Double, _ width: Double) {
            guard alpha > 0.002 else { return }
            surface.stroke(path, color: c, alpha: alpha, width: width)
        }

        // Core light.
        var coreLight = q.core * (1 + weights.speak * level * 0.25)
        let coreRadius = radius * (0.36 + 0.05 * weights.think)
        if coreLight > 0.01 {
            coreLight *= tiny ? 0.35 : small ? 0.6 : 1
            surface.fillRadialGlow(
                center: CGPoint(x: cx, y: cy),
                radius: coreRadius,
                stops: [
                    (hot, (dark ? 0.42 : 0.2) * coreLight, 0),
                    (tone, (dark ? 0.2 : 0.1) * coreLight, 0.35),
                    (tone, 0, 1),
                ]
            )
        }

        // Orbit guides: faint broken rings, bent by the voice while speaking, with a brighter travelling stretch.
        if !tiny {
            for j in 0..<JarvisFilamentOrbBody.guides.count {
                if small && j % 2 == 1 { continue }
                let jd = Double(j)
                let inc = (j == 7 ? 0.05 : j == 6 ? 1.35 : 0.35 + jd * 0.21) * (1 - q.order)
                let ci = cos(inc), si = sin(inc), co = cos(jd * 1.9), so = sin(jd * 1.9)
                let r = JarvisFilamentOrbBody.guides[j] * q.spread
                let wave = weights.speak * level * (j > 5 ? 0.035 : 0.11), waveFrequency = 5 + Double(j % 3) * 2
                let wavePhase = t * (j % 2 == 1 ? 3.1 : -2.6) + jd
                let a0 = turn * (j % 2 == 1 ? -0.3 : 0.22) + jd, gap = j % 3 == 0 ? 4.6 : 5.6
                let blink = weights.reconnect != 0
                    ? 1 - weights.reconnect * 0.6 * (sin(t * 5 + jd * 1.7) > 0 ? 1 : 0) : 1
                var ring = Path()
                for m in 0...40 {
                    let a = a0 + Double(m) / 40 * gap
                    let p = pos(a, r * (1 + wave * sin(a * waveFrequency + wavePhase) * sin(a * 2 + wavePhase * 0.4)),
                                ci, si, co, so)
                    if m == 0 { ring.move(to: point(p)) } else { ring.addLine(to: point(p)) }
                }
                stroke(ring, tone, (j > 5 ? 0.3 : 0.16) * q.alpha * alphaScale * blink,
                       lineScale * (j > 5 ? 0.8 : 0.6))
                if j % 2 == 0 || j == 7 {
                    let a1 = turn * (j % 4 != 0 ? 0.55 : -0.4) + jd * 2.3, span = 0.5 + 0.35 * q.length
                    var arc = Path()
                    for m in 0...12 {
                        let p = pos(a1 + Double(m) / 12 * span, r, ci, si, co, so)
                        if m == 0 { arc.move(to: point(p)) } else { arc.addLine(to: point(p)) }
                    }
                    stroke(arc, Self.mix(tone, hot, 0.4),
                           0.62 * q.alpha * alphaScale * (1 - weights.error * 0.5) * (1 - weights.reconnect * 0.5),
                           lineScale * 1.5)
                }
            }
        }

        // The round edge: fine dust on the sphere, seen only where the surface turns away.
        if !tiny {
            var dust = BatchedPaths()
            let ya = turn * 0.12, cy0 = cos(ya), sy0 = sin(ya)
            let dustAlpha = 0.55 * q.alpha * alphaScale * (1 - weights.error * 0.5)
            let points = JarvisFilamentOrbBody.dust
            for du in stride(from: 0, to: points.count, by: small ? 4 : 1) {
                let d = points[du]
                let dx = d.x * cy0 + d.z * sy0, dz = -d.x * sy0 + d.z * cy0
                var limb = 1 - abs(dz)
                limb *= limb * limb
                if limb < 0.05 { continue }
                let dotRadius = lineScale * (0.35 + d.brightness * 0.4)
                let x = cx + dx * radius * q.spread, y = cy + d.y * radius * q.spread
                dust.add(colour: 0, alpha: limb * d.brightness * dustAlpha, width: 0) { path in
                    path.addEllipse(in: CGRect(x: x - dotRadius, y: y - dotRadius, width: dotRadius * 2,
                                               height: dotRadius * 2))
                }
            }
            dust.fill(in: &surface) { _ in tone }
        }

        // The streaks and the core filaments.
        var streaks = BatchedPaths()
        let hotIndex = Self.streakTones
        let streakColours: [RGB] = (0..<Self.streakTones).map {
            Self.mix(tone, hot, (Double($0) + 0.5) / Double(Self.streakTones) * 0.4)
        } + [hot]
        func segment(_ a: (x: Double, y: Double, z: Double), _ b: (x: Double, y: Double, z: Double),
                     _ colour: Int, _ alpha: Double, _ width: Double) {
            streaks.add(colour: colour, alpha: alpha, width: width) { path in
                path.move(to: point(a))
                path.addLine(to: point(b))
            }
        }
        let body = JarvisFilamentOrbBody.streaks
        for index in stride(from: 0, to: body.count, by: step) {
            let p = body[index]
            let a = p.phase + p.speed * turn
            var r = p.radius * q.spread
            let inc = p.inclination * (1 - q.order * (p.band > 0 ? 1 : 0.35))
            let ci = cos(inc), si = sin(inc), co = p.nodeCos, so = p.nodeSin
            if weights.speak > 0.01 && p.band > 0 {
                let wj = Int(p.radius * 50) % 3
                r *= 1 + weights.speak * level * (p.band == 3 ? 0.035 : 0.11)
                    * sin(a * Double(5 + wj * 2) + t * (wj % 2 == 1 ? 3.1 : -2.6) + Double(wj)) * sin(a * 2 + t)
            }
            if q.turbulence > 0.01 { r *= 1 + q.turbulence * 0.09 * sin(t * 2.6 * p.brightness + p.phase * 5) }
            var alpha = p.brightness * q.alpha * alphaScale
            if weights.listen > 0.01 && p.band > 0 {
                let band = 0.5 + 0.5 * sin(p.radius * 13 + frame.listenPhase)
                alpha *= 1 - weights.listen * 0.55 + weights.listen * (0.35 + level * 1.5) * band * band * band
            }
            if weights.reconnect > 0.01 {
                alpha *= 1 - weights.reconnect * 0.85 * (sin(t * 5 + Double(p.group) * 1.7) > 0 ? 1 : 0)
            }
            if weights.error > 0.01 {
                alpha *= 1 - weights.error * (p.group % 3 != 0 ? 0.7 : 0)
                    - weights.error * (Self.positiveAngle(a) < 1.5 ? 0.9 : 0)
            }
            if weights.connect > 0.01 {
                let d = Self.positiveAngle(a - t * 2.2)
                alpha *= 1 - weights.connect * 0.75 * min(1, d / 4.2)
            }
            let colour: Int
            if p.band == 0 {
                colour = hotIndex
                alpha *= (0.25 + q.core * 0.85) * (tiny ? 0.45 : small ? 0.7 : 1)
            } else {
                colour = min(Self.streakTones - 1, Int(p.brightness * p.brightness * Double(Self.streakTones)))
                alpha *= 1.6
            }
            if alpha <= 0 { continue }
            let width = p.lineWidth * lineScale
            // Acting: one group after another is thrown outward as short sparks.
            if weights.act > 0.01 && p.band > 0 && p.spark < 0.4 {
                let beat = (t * 0.85 + Double(p.group) / 12).truncatingRemainder(dividingBy: 1), e2 = beat * beat
                let head = pos(a, r * (1 + weights.act * e2 * 0.55), ci, si, co, so)
                let tail = pos(a, r * (1 + weights.act * max(0, e2 - 0.16) * 0.55), ci, si, co, so)
                segment(tail, head, hotIndex, alpha * (1 - beat) * 1.3, width)
                if weights.act > 0.9 { continue }
                alpha *= 1 - weights.act
            }
            if p.isTick && !tiny {
                let inner = pos(a, r, ci, si, co, so), outer = pos(a, r + 0.038, ci, si, co, so)
                segment(inner, outer, colour, alpha * 0.7 * (0.55 + 0.45 * (inner.z + 1) / 2), width)
                continue
            }
            let length = min(3.2, p.length * q.length) * (p.speed < 0 ? -1 : 1)
            let pieces = abs(length) > 0.7 ? 6 : abs(length) > 0.2 ? 3 : 2
            var from = pos(a, r, ci, si, co, so)
            let front = (from.z + 1) / 2
            alpha *= p.band == 0 ? 0.5 + 0.5 * front : 0.16 + 0.84 * front * front
            let streakWidth = width * (0.7 + 0.6 * front)
            for m in 1...pieces {
                let md = Double(m), share = md / Double(pieces)
                let bend = p.band == 0 ? 1 + 0.25 * sin(p.phase + md * 0.5 + t * (0.6 + weights.think * 1.6)) * share : 1
                let to = pos(a - length * share, r * bend, ci, si, co, so)
                segment(from, to, colour, alpha * (1 - (md - 1) / Double(pieces)) * (m == 1 ? 1 : 0.7), streakWidth)
                from = to
            }
        }
        streaks.stroke(in: &surface) { streakColours[$0] }

        // Thinking: threads drawn in curves from points on the shells into the centre, a few at a time.
        if weights.think > 0.02 && !tiny {
            for j in 0..<7 {
                let jd = Double(j)
                let cycle = t * 0.45 + jd * 0.37, phase = cycle.truncatingRemainder(dividingBy: 1)
                let seed = floor(cycle) * 7.13 + jd * 2.4, angle = seed * 2.399
                let r0 = 0.55 + 0.4 * (seed * 0.618).truncatingRemainder(dividingBy: 1)
                let bend = (j % 2 == 1 ? 1.0 : -1.0) * 0.5
                let x0 = cos(angle) * r0, y0 = sin(angle) * r0
                let qx = x0 * 0.45 - y0 * bend, qy = y0 * 0.45 + x0 * bend
                let head = min(1, phase * 1.6), tail = max(0, phase * 1.6 - 0.6)
                let fade = sin(3.1416 * phase)
                var thread = Path()
                for m in 0...14 {
                    let u = tail + (head - tail) * Double(m) / 14, iu = 1 - u
                    let px = iu * iu * x0 + 2 * iu * u * qx, py = iu * iu * y0 + 2 * iu * u * qy
                    let p = CGPoint(x: cx + px * radius, y: cy + py * radius)
                    if m == 0 { thread.move(to: p) } else { thread.addLine(to: p) }
                }
                stroke(thread, hot, weights.think * 0.85 * fade, lineScale * 1.1)
                let dot = lineScale * 1.8
                surface.fill(Path(ellipseIn: CGRect(x: cx + x0 * radius - dot, y: cy + y0 * radius - dot,
                                                    width: dot * 2, height: dot * 2)),
                             color: hot, alpha: weights.think * fade)
            }
        }

        // Connecting: one arc searching round the rim.
        if weights.connect > 0.02 {
            let end = t * 2.2
            var arc = Path()
            for m in 0...24 {
                let a = end - 0.9 + 0.9 * Double(m) / 24
                let p = CGPoint(x: cx + cos(a) * radius * 0.99, y: cy + sin(a) * radius * 0.99)
                if m == 0 { arc.move(to: p) } else { arc.addLine(to: p) }
            }
            stroke(arc, hot, weights.connect * 0.8, lineScale * 1.6)
        }
        surface.setAdditiveBlending(false)
    }
}

protocol JarvisOrbDrawingSurface {
    mutating func setAdditiveBlending(_ additive: Bool)
    mutating func fillRadialGlow(center: CGPoint, radius: Double, stops: [(JarvisFilamentOrbPainter.RGB, Double, Double)])
    mutating func stroke(_ path: Path, color: JarvisFilamentOrbPainter.RGB, alpha: Double, width: Double)
    mutating func fill(_ path: Path, color: JarvisFilamentOrbPainter.RGB, alpha: Double)
}

private struct SwiftUIOrbContext: JarvisOrbDrawingSurface {
    var context: GraphicsContext

    mutating func setAdditiveBlending(_ additive: Bool) {
        context.blendMode = additive ? .plusLighter : .normal
    }

    mutating func fillRadialGlow(center: CGPoint, radius: Double, stops: [(JarvisFilamentOrbPainter.RGB, Double, Double)]) {
        let gradient = Gradient(stops: stops.map { rgb, alpha, location in
            .init(color: Self.color(rgb, alpha), location: location)
        })
        context.fill(
            Path(ellipseIn: CGRect(x: center.x - radius, y: center.y - radius, width: radius * 2, height: radius * 2)),
            with: .radialGradient(gradient, center: center, startRadius: 0, endRadius: radius)
        )
    }

    mutating func stroke(_ path: Path, color: JarvisFilamentOrbPainter.RGB, alpha: Double, width: Double) {
        context.stroke(path, with: .color(Self.color(color, alpha)),
                       style: StrokeStyle(lineWidth: max(0.1, width), lineCap: .round))
    }

    mutating func fill(_ path: Path, color: JarvisFilamentOrbPainter.RGB, alpha: Double) {
        context.fill(path, with: .color(Self.color(color, alpha)))
    }

    private static func color(_ c: JarvisFilamentOrbPainter.RGB, _ alpha: Double) -> Color {
        Color(.sRGB, red: c.r / 255, green: c.g / 255, blue: c.b / 255, opacity: max(0, min(1, alpha)))
    }
}

#if canImport(CoreGraphics)
/// Off-main-thread CoreGraphics renderer for CarPlay orb frames (including seamless two-frame periodic cross-fades).
public enum JarvisFilamentOrbImageRenderer {
    public static func renderCGImage(
        primary: JarvisFilamentOrbFrame,
        secondary: JarvisFilamentOrbFrame? = nil,
        blend: Double = 0,
        colors: JarvisFilamentOrbColors,
        size: CGSize,
        scale: CGFloat = 1
    ) -> CGImage? {
        let pixelWidth = max(1, Int((size.width * scale).rounded()))
        let pixelHeight = max(1, Int((size.height * scale).rounded()))
        let colorSpace = CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB()
        guard let cg = CGContext(
            data: nil,
            width: pixelWidth,
            height: pixelHeight,
            bitsPerComponent: 8,
            bytesPerRow: 0,
            space: colorSpace,
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ) else { return nil }
        cg.translateBy(x: 0, y: CGFloat(pixelHeight))
        cg.scaleBy(x: scale, y: -scale)
        cg.setLineCap(.round)
        if let secondary, blend > 0.001 {
            let clamped = max(0, min(1, blend))
            var primarySurface = CGOrbContext(cg: cg, colorSpace: colorSpace, opacity: 1 - clamped)
            JarvisFilamentOrbPainter(frame: primary, colors: colors, size: size).paint(into: &primarySurface)
            var secondarySurface = CGOrbContext(cg: cg, colorSpace: colorSpace, opacity: clamped)
            JarvisFilamentOrbPainter(frame: secondary, colors: colors, size: size).paint(into: &secondarySurface)
        } else {
            var surface = CGOrbContext(cg: cg, colorSpace: colorSpace, opacity: 1)
            JarvisFilamentOrbPainter(frame: primary, colors: colors, size: size).paint(into: &surface)
        }
        return cg.makeImage()
    }
}

private struct CGOrbContext: JarvisOrbDrawingSurface {
    let cg: CGContext
    let colorSpace: CGColorSpace
    let opacity: Double

    mutating func setAdditiveBlending(_ additive: Bool) {
        cg.setBlendMode(additive ? .plusLighter : .normal)
    }

    mutating func fillRadialGlow(center: CGPoint, radius: Double, stops: [(JarvisFilamentOrbPainter.RGB, Double, Double)]) {
        let cgColors: [CGColor] = stops.map { rgb, alpha, _ in
            let components: [CGFloat] = [
                CGFloat(rgb.r / 255), CGFloat(rgb.g / 255), CGFloat(rgb.b / 255),
                CGFloat(max(0, min(1, alpha * opacity))),
            ]
            return CGColor(colorSpace: colorSpace, components: components) ?? CGColor(gray: 0, alpha: 0)
        }
        let locations = stops.map { CGFloat($0.2) }
        guard let gradient = CGGradient(colorsSpace: colorSpace, colors: cgColors as CFArray, locations: locations) else {
            return
        }
        cg.saveGState()
        cg.addEllipse(in: CGRect(x: center.x - radius, y: center.y - radius, width: radius * 2, height: radius * 2))
        cg.clip()
        cg.drawRadialGradient(gradient, startCenter: center, startRadius: 0, endCenter: center, endRadius: radius, options: [])
        cg.restoreGState()
    }

    mutating func stroke(_ path: Path, color: JarvisFilamentOrbPainter.RGB, alpha: Double, width: Double) {
        let effective = max(0, min(1, alpha * opacity))
        guard effective > 0.002 else { return }
        cg.setStrokeColor(red: CGFloat(color.r / 255), green: CGFloat(color.g / 255), blue: CGFloat(color.b / 255),
                          alpha: CGFloat(effective))
        cg.setLineWidth(CGFloat(max(0.1, width)))
        cg.setLineCap(.round)
        cg.addPath(path.cgPath)
        cg.strokePath()
    }

    mutating func fill(_ path: Path, color: JarvisFilamentOrbPainter.RGB, alpha: Double) {
        let effective = max(0, min(1, alpha * opacity))
        guard effective > 0.002 else { return }
        cg.setFillColor(red: CGFloat(color.r / 255), green: CGFloat(color.g / 255), blue: CGFloat(color.b / 255),
                        alpha: CGFloat(effective))
        cg.addPath(path.cgPath)
        cg.fillPath()
    }
}
#endif

/// Gathers many small strokes or dots into one path per colour, opacity step and width step, so a frame is a few
/// hundred draw calls instead of several thousand. Opacity steps are finer near zero, where the eye sees them. Paths
/// are drawn in key order, so the order is stable from frame to frame (it matters on light, where nothing adds).
private struct BatchedPaths {
    private static let alphaSteps = 32.0
    private static let widthStep = 0.2

    private var paths: [Int: Path] = [:]

    mutating func add(colour: Int, alpha: Double, width: Double, _ draw: (inout Path) -> Void) {
        let alphaStep = Int((min(1, alpha).squareRoot() * Self.alphaSteps).rounded())
        guard alpha > 0, alphaStep > 0 else { return }
        let widthIndex = Int((width / Self.widthStep).rounded())
        let key = colour << 20 | alphaStep << 12 | min(4095, widthIndex)
        draw(&paths[key, default: Path()])
    }

    private func decode(_ key: Int) -> (colour: Int, alpha: Double, width: Double) {
        let alpha = Double(key >> 12 & 0xff) / Self.alphaSteps
        return (key >> 20, alpha * alpha, Double(key & 0xfff) * Self.widthStep)
    }

    func stroke<Surface: JarvisOrbDrawingSurface>(in surface: inout Surface, colour: (Int) -> JarvisFilamentOrbPainter.RGB) {
        for key in paths.keys.sorted() {
            guard let path = paths[key] else { continue }
            let style = decode(key)
            surface.stroke(path, color: colour(style.colour), alpha: style.alpha, width: max(0.1, style.width))
        }
    }

    func fill<Surface: JarvisOrbDrawingSurface>(in surface: inout Surface, colour: (Int) -> JarvisFilamentOrbPainter.RGB) {
        for key in paths.keys.sorted() {
            guard let path = paths[key] else { continue }
            let style = decode(key)
            surface.fill(path, color: colour(style.colour), alpha: style.alpha)
        }
    }
}
#endif
