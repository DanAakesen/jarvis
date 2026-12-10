import Foundation

/// A point of the sphere on screen, in points, with its depth: 1 nearest the viewer, -1 at the back.
public struct JarvisGraphSpherePoint: Equatable, Sendable {
    public let x: Double
    public let y: Double
    public let depth: Double
}

/// The camera of `graph2.js`: turn about the vertical axis, tilt, a light perspective, the body filling 70 % of the
/// smaller side at zoom 1.
public struct JarvisGraphSphereProjection: Sendable {
    public let width: Double
    public let height: Double
    public let centerX: Double
    public let centerY: Double
    /// The body's radius on screen at zoom 1.
    public let bodyRadius: Double
    public let zoom: Double
    private let scale: Double
    private let cosYaw: Double
    private let sinYaw: Double
    private let cosPitch: Double
    private let sinPitch: Double

    public init(width: Double, height: Double, yaw: Double, pitch: Double, zoom: Double) {
        self.width = width
        self.height = height
        centerX = width / 2
        centerY = height / 2
        bodyRadius = min(width, height) / 2 * 0.7
        self.zoom = zoom
        scale = bodyRadius * zoom
        cosYaw = cos(yaw)
        sinYaw = sin(yaw)
        cosPitch = cos(pitch)
        sinPitch = sin(pitch)
    }

    public init(width: Double, height: Double, state: JarvisGraphSphereState) {
        self.init(width: width, height: height, yaw: state.yaw, pitch: state.pitch, zoom: state.zoom)
    }

    /// `depth` is the rotated z, in body radii (about -1...1 for points on the body).
    private func rotate(_ p: JarvisVec3) -> (x: Double, y: Double, depth: Double) {
        let x = p.x * cosYaw + p.z * sinYaw
        let z = -p.x * sinYaw + p.z * cosYaw
        return (x, p.y * cosPitch - z * sinPitch, p.y * sinPitch + z * cosPitch)
    }

    public func project(_ p: JarvisVec3) -> JarvisGraphSpherePoint {
        let r = rotate(p)
        let s = 1 / (1 - r.depth * 0.22)
        return JarvisGraphSpherePoint(x: centerX + r.x * s * scale, y: centerY - r.y * s * scale, depth: r.depth)
    }

    /// Dust grows with zoom more slowly than the notes, so zooming in leaves it behind.
    public func projectDust(_ p: JarvisVec3) -> JarvisGraphSpherePoint {
        let r = rotate(p)
        let s = 1 / (1 - r.depth * 0.22), spread = bodyRadius * (0.55 + 0.45 * zoom)
        return JarvisGraphSpherePoint(x: centerX + r.x * s * spread, y: centerY - r.y * s * spread, depth: r.depth)
    }

    /// A point's radius on screen: larger with more links, nearer the front and closer in.
    public func nodeRadius(degree: Int, depth: Double, isHit: Bool) -> Double {
        let front: Double = 0.35 + 0.65 * (depth + 1) / 2
        let links: Double = 1 + min(3.2, Double(degree) * 0.32)
        let closeness: Double = min(5, zoom).squareRoot()
        let size: Double = bodyRadius / 250 + 0.35
        let radius: Double = links * (0.7 + 0.3 * front) * closeness * size
        return isHit ? radius * 1.5 : radius
    }

    public var dustDotScale: Double { bodyRadius / 260 + 0.45 }
}

/// Which point a tap means. Touch targets stay at least 44 points across however small a point is drawn.
public enum JarvisGraphSphereHitTest {
    public static let reach = 22.0
    /// Slack around a drawn point that still counts as touching it.
    public static let slack = 4.0

    public struct Candidate: Equatable, Sendable {
        public let index: Int
        public let point: JarvisGraphSpherePoint
        public let radius: Double
        /// Drawn at full strength: a match or the tapped point while searching, every point otherwise.
        public let isLit: Bool

        public init(index: Int, point: JarvisGraphSpherePoint, radius: Double, isLit: Bool = true) {
            self.index = index
            self.point = point
            self.radius = radius
            self.isLit = isLit
        }
    }

    /// Within reach a lit point on the front half wins over a dim or back one. Among equals, a drawn point under the
    /// finger wins (the one nearest the viewer when several overlap), then the nearest. Nothing within reach: nil (a
    /// tap on empty space clears the selection).
    public static func index(atX x: Double, y: Double, in candidates: [Candidate]) -> Int? {
        var best: (candidate: Candidate, rank: (Int, Int, Double))?
        for candidate in candidates {
            let dx = candidate.point.x - x, dy = candidate.point.y - y
            let distance = (dx * dx + dy * dy).squareRoot()
            guard distance <= max(reach, candidate.radius + slack) else { continue }
            let tier = (candidate.isLit ? 2 : 0) + (candidate.point.depth > 0 ? 1 : 0)
            let touched = distance <= candidate.radius + slack
            let rank = (tier, touched ? 1 : 0, touched ? candidate.point.depth : -distance)
            if best.map({ rank > $0.rank }) ?? true { best = (candidate, rank) }
        }
        return best?.candidate.index
    }
}

/// Which points carry a name. `graph2.js`: while searching, the best linked matches; when zoomed in by hand, the points
/// near the front, more of them the closer you are. Labels never overlap one another.
public enum JarvisGraphSphereLabels {
    public static let labelHeight = 17.0
    public static let labelSpan = 140.0

    public static func pick(
        points: [JarvisGraphSpherePoint], visible: [Bool], hits: [Bool], degrees: [Int], titles: [String],
        state: JarvisGraphSphereState, width: Double, height: Double
    ) -> [Int] {
        guard state.labelStrength > 0.02 else { return [] }
        let searching = state.fade > 0.3
        let limit = searching ? 14 + (state.shownZoom - 1) * 10 : min(70, (state.shownZoom - 1.1) * 26)
        let candidates = points.indices.filter { index in
            let p = points[index]
            return visible[index] && p.depth > (searching ? 0 : 0.15) && (!searching || hits[index])
                && p.x > 8 && p.x < width - 40 && p.y > 12 && p.y < height - 12
        }.sorted { degrees[$0] != degrees[$1] ? degrees[$0] > degrees[$1] : $0 < $1 }
        var chosen: [Int] = []
        for index in candidates where Double(chosen.count) < limit {
            let p = points[index]
            let clashes = chosen.contains { other in
                (searching && state.shownZoom < 1.5 && titles[other] == titles[index])
                    || (abs(points[other].y - p.y) < labelHeight && abs(points[other].x - p.x) < labelSpan)
            }
            if !clashes { chosen.append(index) }
        }
        return chosen
    }
}
