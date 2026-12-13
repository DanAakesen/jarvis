import Foundation

/// The two lights on the composer's edge, in the theme's accent and second accent. A port of the Windows app's
/// `composer-lights.mjs`, so every platform moves them the same way.
///
/// The edge is one line that runs clockwise from the top left (where the top straight begins after the corner);
/// every place and length on it is in percent of its length. Pure values and functions: the app draws them.
public enum ComposerLights {
    /// What the composer is doing. Idle: both lights lap the whole edge, opposite each other. Caret: the accent sits
    /// under the caret on the bottom edge, the second accent over it on the top edge. Working: one band laps the
    /// edge, an accent head and a second-accent tail that drift apart and close up again.
    public enum Mode: Sendable, Equatable { case idle, caret, working }

    /// The edge of a composer of one size: two straight runs, two sides and four corners.
    public struct Geometry: Sendable, Equatable {
        public let radius: Double
        public let top: Double
        public let side: Double
        public let corner: Double
        public let length: Double
        public static let zero = ComposerLights.measure(width: 0, height: 0, radius: 0)
    }

    /// A horizontal position on the composer, as a place on the top edge and on the bottom edge.
    public struct Place: Sendable, Equatable {
        public let top: Double
        public let bottom: Double
        public init(top: Double, bottom: Double) {
            self.top = top
            self.bottom = bottom
        }
    }

    /// Where the lights are: `pa` and `pb` for the accent and the second accent, `la` and `lb` how long they are,
    /// `o` how bright. `phi` is the lap they travel and `t` the time spent in the current mode.
    public struct State: Sendable, Equatable {
        public var pa = 70.0, pb = 20.0, la = 15.0, lb = 15.0, o = 0.5, phi = 70.0, t = 0.0
        public var mode: Mode?
        public init() {}
    }

    /// What to draw. Where the two lights overlap, one pale core (`pm`, `lm`, `om`) covers the overlap, so the two
    /// colours are never drawn through each other.
    public struct Drawn: Sendable, Equatable {
        public var pa, pb, la, lb, pm, lm, om, o: Double
    }

    /// A place on the edge, 0 to 100.
    public static func mod(_ value: Double) -> Double {
        let r = value.truncatingRemainder(dividingBy: 100)
        return r < 0 ? r + 100 : r
    }

    /// The short way around from one place to another, -50 to 50.
    public static func near(_ distance: Double) -> Double { mod(distance + 50) - 50 }

    /// The edge of a composer `width` by `height` with corner `radius`, stroked 1.5 wide inside its bounds.
    public static func measure(width: Double, height: Double, radius: Double) -> Geometry {
        let w = max(0, width - 1.5), h = max(0, height - 1.5)
        let r = max(0, min(radius - 0.75, h / 2, w / 2))
        let top = w - 2 * r, side = h - 2 * r, corner = Double.pi * r / 2
        return Geometry(radius: r, top: top, side: side, corner: corner, length: 2 * top + 2 * side + 4 * corner)
    }

    /// The places on the top and bottom edge above and below `x`, measured from the composer's left side.
    public static func edge(_ geo: Geometry, x: Double) -> Place {
        guard geo.length > 0 else { return Place(top: 0, bottom: 50) }
        let u = max(0, min(geo.top, x - 0.75 - geo.radius))
        return Place(top: 100 * u / geo.length,
                     bottom: 100 * (2 * geo.top + 2 * geo.corner + geo.side - u) / geo.length)
    }

    public static func drawn(_ e: State) -> Drawn {
        let d = near(e.pb - e.pa)
        let low = max(-e.la / 2, d - e.lb / 2), high = min(e.la / 2, d + e.lb / 2), core = max(0, high - low)
        return Drawn(pa: mod(e.pa), pb: mod(e.pb), la: e.la, lb: e.lb,
                     pm: mod(e.pa + (low + high) / 2), lm: core, om: min(1, core / 1.5), o: e.o)
    }

    /// Moves the lights one frame and returns what to draw. A mode only names where the two lights should be; they
    /// follow by the short way around, so no change of mode jumps, and a caret that returns to the left pulls them
    /// back along the edge. `tempo` is the typing rhythm (0 to 1), `dt` the frame in seconds and `motion` the
    /// profile's motion scale (it multiplies every duration; 1 is normal).
    public static func step(_ e: inout State, mode: Mode, caret: Place, tempo: Double, dt: Double,
                            motion: Double = 1) -> Drawn {
        if mode != e.mode {
            e.mode = mode
            e.phi = e.pa
            e.t = 0
        }
        e.t += dt / motion
        var ta: Double, tb: Double, la: Double, lb: Double, o = 1.0, tau = 0.24
        func lap(_ seconds: Double) { e.phi += 100 / (seconds * motion) * dt }
        switch mode {
        case .idle:
            lap(20)
            ta = e.phi; tb = e.phi + 50; la = 15; lb = 15; o = 0.5
        case .caret:
            ta = caret.bottom; tb = caret.top; la = 11 + tempo * 9; lb = la; tau = 0.12
        case .working:
            lap(3.6)
            let x = e.t.truncatingRemainder(dividingBy: 4.2) / 4.2
            let open = x < 0.4 ? 0 : pow(sin(Double.pi * (x - 0.4) / 0.6), 2)
            let apart = 14 + 36 * open
            ta = e.phi + apart / 2; tb = e.phi - apart / 2; la = 20; lb = 20
        }
        let f = 1 - exp(-dt / (tau * motion)), g = 1 - exp(-dt / (0.25 * motion))
        let da = near(ta - e.pa) * f, db = near(tb - e.pb) * f
        e.pa += da
        e.pb += db
        e.la += (la - e.la) * g
        e.lb += (lb - e.lb) * g
        e.o += (o - e.o) * g
        // A light that travels fast stretches into a short comet.
        func stretch(_ moved: Double) -> Double { dt > 0 ? min(12, abs(moved) / dt * 0.03) : 0 }
        var shown = e
        shown.la += stretch(da)
        shown.lb += stretch(db)
        return drawn(shown)
    }

    /// Reduce Motion (and Low Power Mode for the idle lap): still lights that name the state.
    public static func still(_ e: inout State, mode: Mode, geo: Geometry, width: Double, caretX: Double) -> Drawn {
        switch mode {
        case .idle:
            e.pa = edge(geo, x: width * 0.3).bottom
            e.pb = edge(geo, x: width * 0.7).top
            e.la = 15; e.lb = 15; e.o = 0.5
        case .working:
            let k = edge(geo, x: width / 2).bottom
            e.pa = k + 8; e.pb = k - 8; e.la = 22; e.lb = 22; e.o = 1
        case .caret:
            let k = edge(geo, x: caretX)
            e.pa = k.bottom; e.pb = k.top; e.la = 13; e.lb = 13; e.o = 1
        }
        e.mode = nil
        return drawn(e)
    }

    /// How much one key raises the typing rhythm: more the faster the keys come. The rhythm falls by a third a second.
    public static func tempoStep(afterGap gap: TimeInterval) -> Double {
        gap < 0.2 ? 0.13 : gap < 0.5 ? 0.08 : 0.04
    }

    /// How far a key's ripples run out from the caret, in points, at this rhythm.
    public static func rippleReach(tempo: Double) -> Double { 46 + tempo * 90 }
}

/// A short line of light that runs along the top or bottom edge and fades: one per key either side of the caret, a
/// wide pair back to the left on a new line, and a run of them into the button when a message is sent.
public struct ComposerRipple: Sendable, Equatable {
    public enum Side: Sendable, Equatable { case top, bottom }

    public let side: Side
    /// Start, in points from the composer's left side, and how far it travels (negative runs left).
    public let from: Double
    public let by: Double
    public let start: TimeInterval
    public let duration: TimeInterval
    public let isWide: Bool

    public init(side: Side, from: Double, by: Double, start: TimeInterval, duration: TimeInterval, isWide: Bool = false) {
        self.side = side
        self.from = from
        self.by = by
        self.start = start
        self.duration = duration
        self.isWide = isWide
    }

    /// Where its centre is and how bright it is at `time`, or nil before it starts and after it ends.
    public func sample(at time: TimeInterval) -> (x: Double, opacity: Double)? {
        guard duration > 0 else { return nil }
        let t = (time - start) / duration
        guard t >= 0, t <= 1 else { return nil }
        let p = Self.ease(t)
        let opacity = p < 0.15 ? 0.95 * p / 0.15 : 0.95 * (1 - p) / 0.85
        return (from + by * p, max(0, opacity))
    }

    public func isFinished(at time: TimeInterval) -> Bool { time > start + duration }

    /// The four ripples of one key: along the bottom edge in the accent, a little shorter along the top.
    public static func key(at x: Double, tempo: Double, time: TimeInterval, motion: Double) -> [ComposerRipple] {
        let reach = ComposerLights.rippleReach(tempo: tempo), duration = 0.52 * motion
        return [
            .init(side: .bottom, from: x, by: -reach, start: time, duration: duration),
            .init(side: .bottom, from: x, by: reach, start: time, duration: duration),
            .init(side: .top, from: x, by: -reach * 0.8, start: time, duration: duration),
            .init(side: .top, from: x, by: reach * 0.8, start: time, duration: duration),
        ]
    }

    /// A new line: a wide ripple runs back to the left with the lights.
    public static func newLine(from: Double, to: Double, time: TimeInterval, motion: Double) -> [ComposerRipple] {
        [.init(side: .bottom, from: from, by: to - from, start: time, duration: 0.46 * motion, isWide: true),
         .init(side: .top, from: from, by: to - from, start: time + 0.04 * motion, duration: 0.46 * motion, isWide: true)]
    }

    /// The send moment: five ripples along each edge run into the button.
    public static func send(width: Double, time: TimeInterval, motion: Double) -> [ComposerRipple] {
        (0..<5).flatMap { i -> [ComposerRipple] in
            let delay = Double(i) * 0.045 * motion
            return [.init(side: .bottom, from: 0, by: width, start: time + delay, duration: 0.48 * motion),
                    .init(side: .top, from: 0, by: width, start: time + delay + 0.02 * motion, duration: 0.48 * motion)]
        }
    }

    /// The ripples' curve, `cubic-bezier(.2, .6, .3, 1)`.
    static func ease(_ t: Double) -> Double { JarvisCurve.cubicBezier(t, 0.2, 0.6, 0.3, 1) }
}

/// CSS timing curves, for motion drawn frame by frame (the composer's ripples, the looping status icons).
public enum JarvisCurve {
    /// `cubic-bezier(x1, y1, x2, y2)` at progress `t` (0 to 1).
    public static func cubicBezier(_ t: Double, _ x1: Double, _ y1: Double, _ x2: Double, _ y2: Double) -> Double {
        func curve(_ s: Double, _ a: Double, _ b: Double) -> Double {
            let u = 1 - s
            return 3 * u * u * s * a + 3 * u * s * s * b + s * s * s
        }
        let t = min(1, max(0, t))
        var lo = 0.0, hi = 1.0, s = t
        for _ in 0..<24 {
            s = (lo + hi) / 2
            if curve(s, x1, x2) < t { lo = s } else { hi = s }
        }
        return curve(s, y1, y2)
    }

    /// CSS `ease-in-out`.
    public static func easeInOut(_ t: Double) -> Double { cubicBezier(t, 0.42, 0, 0.58, 1) }

    /// A value through CSS keyframes at `phase` (0 to 1), easing in and out between each pair, as CSS animations do.
    public static func keyframes(_ phase: Double, _ frames: [(at: Double, value: Double)]) -> Double {
        guard let first = frames.first else { return 0 }
        var previous = first
        for frame in frames.dropFirst() {
            if phase <= frame.at {
                let span = frame.at - previous.at
                let local = span > 0 ? (phase - previous.at) / span : 1
                return previous.value + (frame.value - previous.value) * easeInOut(local)
            }
            previous = frame
        }
        return previous.value
    }
}
