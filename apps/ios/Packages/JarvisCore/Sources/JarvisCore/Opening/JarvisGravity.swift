import Foundation

/// The Gravity opening's geometry, ported from the approved reference. One particle system spirals in and winds into
/// the filament orb; source cards fly in and break into particles that join it; at the end the particles burst to the
/// edges of Home's cards. Positions are in the reference's logical space: 390 × 844, the orb centred at (195, 372)
/// with radius 136. `JarvisGravityLayout` places that space on a screen.
public struct JarvisGravityField: Sendable {
    public static let width = 390.0, height = 844.0, centreX = 195.0, centreY = 372.0, radius = 136.0
    static let spiralInclination = 1.12, spiralNode = 0.34
    /// When each band starts winding in; the dust starts with the third.
    static let starts = [0.65, 0.95, 1.3, 1.65, 2.0]
    public static let particleCount = 620
    public static let guideCount = JarvisFilamentOrbBody.guides.count
    static let particlesPerCard = 24
    /// Card headings in the design's order of sources.
    static let cardAngles = [-1.98, -0.96, 2.58, 1.58, 0.06, -2.01, -1.05, 1.77, 4.0, 0.0]

    public struct Particle: Sendable {
        public var orbRadius: Double
        public var band: Int
        public var speed: Double
        public var length: Double
        public var brightness: Double
        public var lineWidth: Double
        var k: Double, j: Double
        var inclination: Double
        var orientation: Double
        var spiralRadius: Double
        var spiralAngle: Double
        var tiltOffset: Double
        public var start: Double
        public var duration: Double
        var spiralSpeed: Double
        /// Zero for the spiral's own particles; a source's particles appear when its card breaks.
        public var born: Double = 0
        public var source: JarvisOpeningSource?
        var cardAngle = 0.0
        var phase = 0.0, delta = 0.0, nodeDelta = 0.0
        var settles: Double { start + duration }
    }

    public struct Card: Sendable {
        public let source: JarvisOpeningSource
        public let angle: Double
        public let from: Double
        public let breaks: Double
    }

    /// Where a card is while it flies: centre, scale, opacity and how lit its edge is.
    public struct CardPose: Sendable {
        public var x: Double, y: Double, scale: Double, opacity: Double, lit: Double
    }

    public struct Point: Sendable {
        public var x: Double, y: Double, z: Double
        /// 0 in the spiral, 1 in the orb.
        public var arrival: Double = 0
    }

    struct Dust: Sendable {
        var x: Double, y: Double, z: Double, brightness: Double, radius: Double, angle: Double, k: Double
    }

    public private(set) var particles: [Particle]
    public private(set) var cards: [Card]

    /// The spiral alone. Sources join later with `add`, once Dan has unlocked.
    public init() {
        particles = Self.spiral
        cards = []
    }

    /// Flies a source's card in from `time`, `0.82` long and staggered behind the last one; it breaks into particles
    /// that join the orb. A card that could not break at least `0.4` after starting and by `latestBreak` is left out.
    public mutating func add(_ source: JarvisOpeningSource, at time: Double, latestBreak: Double? = nil) {
        guard !cards.contains(where: { $0.source == source }) else { return }
        let from = max(time, 0.16, (cards.last?.from ?? -1) + 0.14)
        let breaks = min(from + 0.82, latestBreak ?? .infinity)
        guard breaks - from >= 0.4 else { return }
        let index = JarvisOpeningSource.allCases.firstIndex(of: source) ?? 0
        let card = Card(source: source, angle: Self.cardAngles[index], from: from, breaks: breaks)
        cards.append(card)
        particles.append(contentsOf: Self.particles(for: card, seed: UInt32(52 + index)))
    }

    /// Takes a card back before it has broken; afterwards it is already part of the orb.
    public mutating func remove(_ source: JarvisOpeningSource, at time: Double) {
        guard let card = cards.first(where: { $0.source == source }), time < card.breaks else { return }
        cards.removeAll { $0.source == source }
        particles.removeAll { $0.source == source }
    }

    // MARK: Easing

    static func clamp(_ value: Double, _ low: Double = 0, _ high: Double = 1) -> Double {
        value < low ? low : value > high ? high : value
    }

    /// 0 before `a`, 1 after `b`, linear between.
    public static func phase(_ t: Double, _ a: Double, _ b: Double) -> Double { clamp((t - a) / (b - a)) }
    static func lerp(_ a: Double, _ b: Double, _ p: Double) -> Double { a + (b - a) * p }
    public static func easeOut(_ p: Double) -> Double { 1 - pow(1 - p, 3) }
    public static func easeInOut(_ p: Double) -> Double { p < 0.5 ? 4 * p * p * p : 1 - pow(-2 * p + 2, 3) / 2 }
    static func wrap(_ a: Double) -> Double { atan2(sin(a), cos(a)) }
    static func contract(_ t: Double) -> Double { lerp(1, 0.52, easeInOut(phase(t, 0.1, 2.7))) }
    static func enter(_ t: Double) -> Double { lerp(2.1, 1, easeOut(phase(t, 0, 0.85))) }
    static func turning(_ t: Double) -> Double { t * 0.9 + 2.6 }

    /// One projection for the swirl, the cards and the orb, so nothing has to hand over. `z` is depth, 1 nearest.
    static func project(_ rho: Double, _ th: Double, _ inc: Double, _ node: Double, _ precession: Double) -> Point {
        let u = rho / radius, x0 = cos(th) * u, y0 = sin(th) * u, y1 = y0 * cos(inc), z1 = y0 * sin(inc)
        let cn = cos(node), sn = sin(node), x2 = x0 * cn - y1 * sn, y2 = x0 * sn + y1 * cn
        let cg = cos(precession), sg = sin(precession), x3 = x2 * cg + z1 * sg, z3 = -x2 * sg + z1 * cg
        let z6 = z3 * z3 * z3 * z3 * z3 * z3
        let s = 1 / (1 - z3 / pow(1 + z6, 1.0 / 6) * 0.3)
        return Point(x: centreX + x3 * s * radius, y: centreY + y2 * s * radius, z: z3)
    }

    // MARK: Particles

    /// The spiral's own particles, the same for every start.
    private static let spiral: [Particle] = {
        let guides = JarvisFilamentOrbBody.guides
        var random = JarvisFilamentOrbBody.Random(seed: 1207)
        func r() -> Double { random.next() }
        var list: [Particle] = []
        list.reserveCapacity(particleCount)
        for _ in 0..<particleCount {
            let u = r()
            let band = u < 0.22 ? 0 : u < 0.5 ? 1 : u < 0.8 ? 2 : 3
            var orb: Double
            switch band {
            case 0: orb = 0.04 + r() * 0.25
            case 1: orb = 0.3 + r() * 0.26
            case 2: orb = 0.56 + r() * 0.26
            default: orb = 0.86 + r() * 0.12
            }
            if band > 0 && r() < 0.62 {
                let first = band == 1 ? 0 : band == 2 ? 3 : 6
                let guide = guides[first + Int(r() * (band == 3 ? 2 : 3))]
                orb = guide + (r() - 0.5) * 0.014
            }
            let inclination: Double
            if band == 0 {
                inclination = r() * 3.1416
            } else if r() < (band == 3 ? 0.3 : 0.14) {
                inclination = (r() - 0.5) * 0.3
            } else {
                inclination = (r() - 0.5) * 2.5
            }
            let direction: Double = (band == 2 ? -1 : 1) * (r() < 0.14 ? -1 : 1)
            let orientation = r() * 6.2832
            let step = r() < 0.18 ? 4 : band
            let spiral = 55 + pow(r(), 1.35) * 520
            let arm = Double(Int(r() * 3))
            _ = r()
            let speed = direction * (0.22 + r() * 0.45) / (orb + 0.12).squareRoot()
            let length = band == 0 ? 0.4 + r() * 1.2 : 0.06 + r() * r() * 0.55
            let brightness = 0.3 + r() * 0.7
            let lineWidth = 0.6 + r() * 0.9
            let k = r(), j = r()
            let angle = arm * 2.0944 + log(spiral) * 2.2 + (r() - 0.5) * 1.1
            let tilt = (r() - 0.5) * 0.16
            list.append(Particle(
                orbRadius: orb, band: band, speed: speed, length: length, brightness: brightness, lineWidth: lineWidth,
                k: k, j: j, inclination: inclination * 0.9, orientation: orientation, spiralRadius: spiral,
                spiralAngle: angle, tiltOffset: tilt, start: starts[step] + k * 0.3, duration: 0.66 + j * 0.3,
                spiralSpeed: 0.55 + 190 / (spiral + 70)))
        }

        // Each orbit is phased so the swirl winds forward into it, never jumping.
        var phasing = JarvisFilamentOrbBody.Random(seed: 99)
        for i in list.indices {
            list[i].delta = -phasing.next() * 0.5
            list[i].nodeDelta = wrap(list[i].orientation - spiralNode)
            let p = list[i]
            list[i].phase = p.spiralAngle - p.delta + p.spiralSpeed * p.settles - p.speed * 2.6
        }
        return list
    }()

    /// A card's particles: copies of spiral orbits that instead join the orb from where the card broke.
    private static func particles(for card: Card, seed: UInt32) -> [Particle] {
        var claim = JarvisFilamentOrbBody.Random(seed: seed)
        var list: [Particle] = []
        let (rho, th) = cardPath(card.angle, 1)
        for base in spiral where list.count < particlesPerCard {
            if base.band == 0 || claim.next() > 0.45 { continue }
            var p = base
            p.source = card.source
            p.born = card.breaks
            p.start = card.breaks + p.k * 0.2
            p.duration = 0.66 + p.j * 0.3
            p.spiralRadius = (rho + (claim.next() - 0.5) * 110) / (contract(card.breaks) * enter(card.breaks))
            p.spiralSpeed = 0.55 + 190 / (rho + 70)
            p.cardAngle = th + (claim.next() - 0.5) * 1.3
            p.tiltOffset = (claim.next() - 0.5) * 0.1
            p.phase = p.cardAngle - p.delta - p.spiralSpeed * (p.born - p.settles) - p.speed * (p.born * 0.9 + 2.6)
            list.append(p)
        }
        return list
    }

    /// Where a particle is at choreography time `tau`. `tail` 0 is its head; 3 is the far end of its trail.
    public static func position(_ p: Particle, at tau: Double, tail: Double = 0) -> Point {
        let e = easeInOut(phase(tau, p.start, p.settles)), turn = turning(tau)
        let rho = lerp(p.spiralRadius * contract(tau) * enter(tau), p.orbRadius * radius, e)
        let offset = p.length * tail / 3 * lerp(1, p.speed < 0 ? -1 : 1, e)
            * min(1, p.orbRadius * radius / max(rho, 1) + 0.08)
        let th = p.phase + p.speed * turn - offset + (1 - e) * (p.delta + p.spiralSpeed * (tau - p.settles))
        var point = project(rho, th, lerp(spiralInclination + p.tiltOffset, p.inclination, e),
                            spiralNode + e * p.nodeDelta, sin(turn * 0.21) * 0.7 * e)
        point.arrival = e
        return point
    }

    /// The burst: from the orb to a point on Home, along a slight curve.
    public static func burst(_ point: Point, _ p: Particle, to home: (x: Double, y: Double), at tau: Double,
                             start: Double) -> Point {
        guard tau > start else { return point }
        let k = easeInOut(phase(tau, start + p.k * 0.18, start + 0.58 + p.k * 0.18))
        let bend = sin(3.1416 * k) * (p.j - 0.5) * 100
        var moved = point
        moved.x = lerp(point.x, home.x, k) + bend
        moved.y = lerp(point.y, home.y, k) + bend * 0.5
        return moved
    }

    // MARK: Cards, guides, dust, core

    static func cardPath(_ angle: Double, _ q: Double) -> (rho: Double, th: Double) {
        (lerp(470, 128, easeInOut(q) * 0.45 + easeOut(q) * 0.55), angle + q * 1.35)
    }

    /// The flying card of `width` logical points, softly held inside the screen; nil before it starts or once gone.
    public static func pose(_ card: Card, at t: Double, width cardWidth: Double) -> CardPose? {
        let q = phase(t, card.from, card.breaks), gone = phase(t, card.breaks, card.breaks + 0.14)
        guard q > 0, gone < 1 else { return nil }
        let (rho, th) = cardPath(card.angle, q)
        let point = project(rho, th, spiralInclination, spiralNode, 0)
        let scale = lerp(1.35, 0.86, q)
        let limit = max(1, width / 2 - cardWidth * scale / 2 - 8), dx = point.x - centreX
        let x = centreX + limit * dx / pow(pow(limit, 4) + pow(dx, 4), 0.25)
        return CardPose(x: x, y: point.y, scale: scale * (1 - gone * 0.3),
                        opacity: phase(q, 0, 0.15) * (1 - gone), lit: phase(q, 0.75, 1))
    }

    /// One of the eight faint orbit guides, a spiral that wraps into its ring.
    public static func guide(_ j: Int, at t: Double) -> (points: [Point], arrival: Double) {
        let ring = JarvisFilamentOrbBody.guides[j], jd = Double(j)
        let step = min(4, j * 5 / 8), begin = starts[step] + 0.12, end = begin + 0.95
        let e = easeInOut(phase(t, begin, end))
        let inclination = j == 7 ? 0.05 : j == 6 ? 1.35 : 0.35 + jd * 0.21
        let nodeDelta = wrap(jd * 1.9 - spiralNode)
        let angle = { (x: Double) in turning(x) * (j % 2 == 1 ? -0.3 : 0.22) + jd }
        let gap = j % 3 == 0 ? 4.6 : 5.6
        let r0 = 60 + jd * 6, r1 = 430 + jd * 26
        let arm = jd * 2.0944 + (j > 2 ? 0.9 : 0) + (j > 5 ? 0.9 : 0), speed = 1.05
        let d0 = wrap(arm + log(r0) * 2.2 + speed * end - angle(end))
        let precession = sin(turning(t) * 0.21) * 0.7 * e
        let points = (0...72).map { m -> Point in
            let f = Double(m) / 72, spiral = r0 * pow(r1 / r0, f)
            let rho = lerp(spiral * contract(t) * enter(t), ring * radius, e)
            let th = angle(t) + f * gap + (1 - e) * (d0 + log(spiral / r0) * 2.2 - f * gap + speed * (t - end))
            return project(rho, th, lerp(spiralInclination, inclination, e), spiralNode + e * nodeDelta, precession)
        }
        return (points, e)
    }

    static let dust: [Dust] = {
        var random = JarvisFilamentOrbBody.Random(seed: 8)
        return (0..<420).map { index in
            let y = 1 - 2 * (Double(index) + 0.5) / 420, ring = (1 - y * y).squareRoot()
            let a = Double(index) * 2.399963
            let brightness = 0.3 + random.next() * 0.7
            let radius = 40 + pow(random.next(), 1.2) * 560
            let angle = random.next() * 6.2832
            return Dust(x: cos(a) * ring, y: y, z: sin(a) * ring, brightness: brightness, radius: radius,
                        angle: angle, k: random.next())
        }
    }()

    /// A dust point's place and its brightness before fades.
    static func point(_ d: Dust, at t: Double) -> (x: Double, y: Double, alpha: Double) {
        let yaw = turning(t) * 0.12, e = easeInOut(phase(t, starts[2] + d.k * 1.1, starts[2] + d.k * 1.1 + 0.8))
        let dx = d.x * cos(yaw) + d.z * sin(yaw), dz = -d.x * sin(yaw) + d.z * cos(yaw)
        var limb = 1 - abs(dz)
        limb *= limb * limb
        let q = project(d.radius * contract(t) * enter(t), d.angle + t * (0.55 + 190 / (d.radius + 70)),
                        spiralInclination, spiralNode, 0)
        return (lerp(q.x, centreX + dx * radius, e), lerp(q.y, centreY + d.y * radius, e),
                lerp(0.28, limb * 0.75, e) * d.brightness)
    }

    /// The core light: it grows while the orb forms, flashes on Ready, breathes while waiting and leaves in the burst.
    public static func coreLight(at t: Double, ready: Double?, burst: Double?) -> Double {
        var core = 0.3 + 0.75 * phase(t, 0.3, 3.1)
        if let ready, t >= ready {
            core += 1.9 * exp(-(t - ready) * 4.5)
        } else {
            core *= 1 + 0.22 * sin(t * 3) * phase(t, 3.2, 3.8)
        }
        if let burst { core *= 1 - phase(t, burst, burst + 0.55) }
        return core
    }

    public static func coreRadius(at t: Double) -> Double {
        lerp(18, radius * 0.5, easeInOut(phase(t, 0.2, 3)))
    }

    // MARK: The burst's targets

    /// The card outlines the particles fly to when Home's own cards are not known.
    public static let fallbackHome: [CGRect] = [
        CGRect(x: 16, y: 72, width: 358, height: 32), CGRect(x: 16, y: 116, width: 358, height: 182),
        CGRect(x: 16, y: 310, width: 358, height: 166), CGRect(x: 16, y: 488, width: 358, height: 160),
        CGRect(x: 16, y: 702, width: 358, height: 54), CGRect(x: 112, y: 776, width: 166, height: 26),
    ]

    /// A point on the borders of `rects` for each particle, longer borders taking more.
    public static func homeTargets(_ rects: [CGRect], count: Int = particleCount) -> [(x: Double, y: Double)] {
        let rects = rects.filter { $0.width > 0 && $0.height > 0 }
        let list = rects.isEmpty ? fallbackHome : rects
        let weights = list.map { 2 * Double($0.width + $0.height) }
        let total = weights.reduce(0, +)
        var random = JarvisFilamentOrbBody.Random(seed: 31)
        return (0..<count).map { _ in
            var v = random.next() * total, i = 0
            while i < list.count - 1 && v > weights[i] {
                v -= weights[i]
                i += 1
            }
            let x = Double(list[i].minX), y = Double(list[i].minY)
            let w = Double(list[i].width), h = Double(list[i].height)
            let d = random.next() * 2 * (w + h)
            if d < w { return (x + d, y) }
            if d < w + h { return (x + w, y + d - w) }
            if d < 2 * w + h { return (x + d - w - h, y + h) }
            return (x, y + d - 2 * w - h)
        }
    }
}

/// Places the logical 390 × 844 space on a screen: scaled to fit, the orb at the same height.
public struct JarvisGravityLayout: Sendable {
    public let size: CGSize
    public let scale: Double

    public init(size: CGSize) {
        self.size = size
        scale = max(0.01, min(Double(size.width) / JarvisGravityField.width,
                              Double(size.height) / JarvisGravityField.height))
    }

    public var centre: CGPoint {
        CGPoint(x: Double(size.width) / 2,
                y: Double(size.height) * JarvisGravityField.centreY / JarvisGravityField.height)
    }

    public func point(_ x: Double, _ y: Double) -> CGPoint {
        CGPoint(x: Double(centre.x) + (x - JarvisGravityField.centreX) * scale,
                y: Double(centre.y) + (y - JarvisGravityField.centreY) * scale)
    }

    public func logical(_ rect: CGRect) -> CGRect {
        CGRect(x: (Double(rect.minX) - Double(centre.x)) / scale + JarvisGravityField.centreX,
               y: (Double(rect.minY) - Double(centre.y)) / scale + JarvisGravityField.centreY,
               width: Double(rect.width) / scale, height: Double(rect.height) / scale)
    }
}
