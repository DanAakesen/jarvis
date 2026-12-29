#if canImport(SwiftUI)
import SwiftUI

/// Paints one frame of the Gravity opening in the reference's order: core light, orbit guides, particles with their
/// trails, dust and the Ready ring. It shares the filament orb's drawing surface and batching, so a frame stays a few
/// hundred draw calls.
public struct JarvisGravityPainter {
    let field: JarvisGravityField
    let colors: JarvisFilamentOrbColors
    /// Choreography time, and when Ready and the burst happen (nil while they are not known).
    let time: Double
    let ready: Double?
    let burst: Double?
    let home: [(x: Double, y: Double)]
    let showsRing: Bool

    public init(field: JarvisGravityField, colors: JarvisFilamentOrbColors, time: Double, ready: Double?,
                burst: Double?, home: [(x: Double, y: Double)], showsRing: Bool = true) {
        self.field = field
        self.colors = colors
        self.time = time
        self.ready = ready
        self.burst = burst
        self.home = home
        self.showsRing = showsRing
    }

    typealias RGB = JarvisFilamentOrbPainter.RGB
    private static let tones = 4

    private static func rgb(_ color: JarvisFilamentOrbColor) -> RGB {
        (color.red * 255, color.green * 255, color.blue * 255)
    }

    private static func mix(_ a: RGB, _ b: RGB, _ t: Double) -> RGB {
        (a.r + (b.r - a.r) * t, a.g + (b.g - a.g) * t, a.b + (b.b - a.b) * t)
    }

    public func paint(_ context: inout GraphicsContext, size: CGSize) {
        var surface = SwiftUIOrbContext(context: context)
        paint(into: &surface, layout: JarvisGravityLayout(size: size))
        context = surface.context
    }

    func paint<Surface: JarvisOrbDrawingSurface>(into surface: inout Surface, layout: JarvisGravityLayout) {
        let t = time, dark = colors.isDark, boost = dark ? 1 : 1.3
        let accent = Self.rgb(colors.accent)
        let hot = dark ? Self.mix(accent, (255, 232, 176), 0.55) : Self.mix(accent, Self.rgb(colors.ink), 0.5)
        let born = JarvisGravityField.phase(t, 0.05, 0.6)
        let scale = layout.scale
        let burstPhase = { (from: Double, to: Double) -> Double in
            burst.map { JarvisGravityField.phase(t, $0 + from, $0 + to) } ?? 0
        }
        let device = { (p: JarvisGravityField.Point) in layout.point(p.x, p.y) }
        surface.setAdditiveBlending(dark)

        let core = JarvisGravityField.coreLight(at: t, ready: ready, burst: burst)
        if core > 0 {
            let glow = dark ? hot : accent, strength = core * (dark ? 1 : 0.75)
            surface.fillRadialGlow(
                center: layout.centre, radius: JarvisGravityField.coreRadius(at: t) * scale,
                stops: [(glow, 0.55 * strength, 0), (accent, 0.22 * strength, 0.35), (accent, 0, 1)])
        }

        let guideExit = 1 - burstPhase(0, 0.35)
        if guideExit > 0 {
            for j in 0..<JarvisGravityField.guideCount {
                let guide = JarvisGravityField.guide(j, at: t)
                var path = Path()
                for (m, point) in guide.points.enumerated() {
                    if m == 0 { path.move(to: device(point)) } else { path.addLine(to: device(point)) }
                }
                let alpha = (0.13 + ((j > 5 ? 0.3 : 0.18) - 0.13) * guide.arrival) * born * guideExit * boost
                surface.stroke(path, color: accent, alpha: alpha, width: (j > 5 ? 1 : 0.85) * scale)
            }
        }

        let exit = 1 - burstPhase(0.5, 0.85)
        if exit > 0 {
            var strokes = JarvisOrbBatchedPaths()
            let toneColours: [RGB] = (0..<Self.tones).map {
                Self.mix(accent, hot, (Double($0) + 0.5) / Double(Self.tones * 2))
            } + [hot]
            let width = JarvisGravityField.radius / 120 * scale
            for (index, p) in field.particles.enumerated() where t >= p.born {
                let segments = t < p.start + p.duration ? 6 : 3
                let fresh = p.born > 0 ? JarvisGravityField.phase(t, p.born, p.born + 0.12) : 1
                var previous = CGPoint.zero
                var alpha = 0.0, colour = 0, line = 0.0
                for m in 0...segments {
                    let tail = Double(m) * 3 / Double(segments)
                    let tau = max(p.born, t - tail * 0.03)
                    var point = JarvisGravityField.position(p, at: tau, tail: tail)
                    if let burst, index < home.count {
                        point = JarvisGravityField.burst(point, p, to: home[index], at: tau, start: burst)
                    }
                    let here = device(point)
                    if m == 0 {
                        let front = min(1, max(0, (point.z + 1) / 2))
                        let depth = p.band == 0 ? 0.85 * (0.5 + 0.5 * front) : 1.55 * (0.22 + 0.78 * front * front)
                        alpha = p.brightness * born * exit * fresh * depth * (0.62 + 0.38 * point.arrival) * boost
                        colour = p.band == 0
                            ? Self.tones : min(Self.tones - 1, Int(p.brightness * p.brightness * 0.5 * 8))
                        line = p.lineWidth * width * (0.75 + 0.6 * front)
                    } else {
                        strokes.add(colour: colour, alpha: alpha * (1 - Double(m - 1) / Double(segments)),
                                    width: line) { path in
                            path.move(to: previous)
                            path.addLine(to: here)
                        }
                    }
                    previous = here
                }
            }
            strokes.stroke(in: &surface) { toneColours[$0] }
        }

        let dustExit = 1 - burstPhase(0, 0.35)
        if dustExit > 0 {
            var dots = JarvisOrbBatchedPaths()
            let side = 1.8 * scale
            for d in JarvisGravityField.dust {
                let point = JarvisGravityField.point(d, at: t)
                let alpha = point.alpha * born * dustExit * boost
                if alpha < 0.04 { continue }
                let centre = layout.point(point.x, point.y)
                dots.add(colour: 0, alpha: alpha, width: 0) { path in
                    path.addRect(CGRect(x: centre.x - side / 2, y: centre.y - side / 2, width: side, height: side))
                }
            }
            dots.fill(in: &surface) { _ in accent }
        }

        if showsRing, let ready {
            let ring = JarvisGravityField.phase(t, ready, ready + 0.7)
            if ring > 0 && ring < 1 {
                let r = (JarvisGravityField.radius + JarvisGravityField.easeOut(ring) * 330) * scale
                let centre = layout.centre
                surface.stroke(Path(ellipseIn: CGRect(x: centre.x - r, y: centre.y - r, width: r * 2, height: r * 2)),
                               color: hot, alpha: (1 - ring) * 0.55, width: ((1 - ring) * 3 + 0.4) * scale)
            }
        }
        surface.setAdditiveBlending(false)
    }
}
#endif
