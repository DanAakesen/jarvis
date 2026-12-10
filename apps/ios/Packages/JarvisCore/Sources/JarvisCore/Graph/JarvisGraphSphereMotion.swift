import Foundation

/// How much the Graph may move. `scale` is the profile's `motionScale` (0 to 2): transitions take `scale` times as
/// long and the slow turn runs `scale` times as fast. Reduce Motion, or a scale of 0, always wins: nothing travels and
/// nothing loops (`motion.md`, rules 1 and 2).
public struct JarvisGraphSphereMotion: Equatable, Sendable {
    public let scale: Double
    public let reduceMotion: Bool

    public init(scale: Double, reduceMotion: Bool) {
        self.scale = scale.isFinite ? min(2, max(0, scale)) : 1
        self.reduceMotion = reduceMotion
    }

    public var isStill: Bool { reduceMotion || scale <= 0 }
}

/// The Graph's camera, search and hands-on state, advanced frame by frame exactly as `graph2.js` does it. Pure and
/// value-typed so it can be tested without a screen; the view owns one and asks it for each frame.
public struct JarvisGraphSphereState: Sendable {
    public static let restingYaw = 0.3
    public static let restingPitch = 0.22
    public static let pitchLimit = 1.3
    public static let zoomRange: ClosedRange<Double> = 0.6...6
    /// The slow turn starts again this long after the last touch (`motion.md`).
    public static let resumeDelay = 2.5
    /// One turn in about a minute.
    public static let restingTurnRate = 0.1
    /// Under Reduce Motion a search cross-fades: out and back in, this long each way before `motionScale`.
    public static let crossFadeHalf = JarvisDesignTokens.Motion.base

    public private(set) var yaw = restingYaw
    public private(set) var pitch = restingPitch
    /// The zoom search asks for (1 at rest, 1.15...1.45 while searching).
    public private(set) var searchZoom = 1.0
    /// The zoom the owner's pinch asks for, and the value shown, which follows it quickly.
    public private(set) var userZoom = 1.0
    public private(set) var shownZoom = 1.0
    /// 0 at rest, 1 while a search with matches dims everything else.
    public private(set) var fade = 0.0
    /// Seconds of motion so far; drives the matches' soft pulse.
    public private(set) var time = 0.0
    /// Where each point is now. Search moves matches toward the front; clearing sends them home.
    public private(set) var positions: [JarvisVec3]
    public private(set) var hits: [Bool]
    public private(set) var hitCount = 0
    /// The whole picture's opacity: below 1 only while a Reduce Motion cross-fade runs.
    public private(set) var presence = 1.0
    public private(set) var isTouching = false

    private var homes: [JarvisVec3]
    private var targets: [JarvisVec3]
    private var degrees: [Int]
    private var targetYaw: Double?
    private var targetPitch = restingPitch
    private var targetSearchZoom = 1.0
    private var searchCamera: (yaw: Double, pitch: Double)?
    private var lastHandTime: Double?
    private var spin = 0.0
    /// A Reduce Motion cross-fade: elapsed seconds, and the change to apply at its darkest point.
    private var crossFade: Double?
    private var crossFadeApplied = true
    /// The matches a cross-fade shows once the old picture has faded out.
    private var pendingHits: [Bool]?
    /// Some point is still travelling to or from the front.
    private var isTravelling = false

    /// A new state for a sphere. `continuing` keeps the turn, tilt and the owner's zoom of the picture it replaces,
    /// so a refreshed vault does not jump.
    public init(sphere: JarvisGraphSphere, continuing previous: JarvisGraphSphereState? = nil) {
        homes = sphere.nodes.map(\.home)
        positions = homes
        targets = homes
        degrees = sphere.nodes.map(\.degree)
        hits = Array(repeating: false, count: sphere.nodes.count)
        if let previous {
            yaw = previous.yaw
            pitch = previous.pitch
            targetPitch = previous.targetPitch
            userZoom = previous.userZoom
            shownZoom = previous.shownZoom
            time = previous.time
            lastHandTime = previous.lastHandTime
        }
    }

    /// The total zoom the picture is drawn at.
    public var zoom: Double { searchZoom * shownZoom }
    public var isSearching: Bool { hitCount > 0 }
    /// Number of points in the picture.
    public var count: Int { positions.count }
    /// 0...1: how far zooming in has faded the dust, which stands for nothing (1.15 to 2.25 times).
    public var realness: Double { min(1, max(0, (shownZoom - 1.15) / 1.1)) }
    /// 0...1: how strongly labels show. From about 1.3 times when zoomed by hand; the matches while searching.
    public var labelStrength: Double {
        let byHand = min(1, max(0, (shownZoom - 1.3) / 0.6)) * (1 - fade)
        return max(fade > 0.3 ? fade : 0, byHand)
    }

    /// Whether anything still changes without a touch: the view keeps drawing frames while this is true.
    public func needsFrames(_ motion: JarvisGraphSphereMotion) -> Bool {
        if crossFade != nil { return true }
        return !motion.isStill
    }

    /// Whether something is under way that should draw smoothly: a finger is down, a fling coasts, or a search, focus,
    /// zoom or cross-fade is still on its way. The slow turn alone is not busy, so the view can draw it at a lower rate.
    public var isBusy: Bool {
        if isTouching || spin != 0 || crossFade != nil || isTravelling { return true }
        if let targetYaw {
            let turn = abs((((targetYaw - yaw).truncatingRemainder(dividingBy: 2 * .pi)) + 3 * .pi)
                .truncatingRemainder(dividingBy: 2 * .pi) - .pi)
            if turn > 0.02 { return true }
        }
        let still: Double = abs(targetPitch - pitch) + abs(targetSearchZoom - searchZoom) + abs(userZoom - shownZoom)
        return still > 0.003 || abs((isSearching ? 1 : 0) - fade) > 0.01
    }

    // MARK: Frames

    public mutating func advance(by delta: Double, motion: JarvisGraphSphereMotion) {
        let dt = min(0.05, max(0, delta))
        if let elapsed = crossFade {
            advanceCrossFade(elapsed + dt, motion: motion)
        }
        guard !motion.isStill else {
            // A still picture shows each state at once; during a cross-fade the old one stays until it is dark.
            if crossFade == nil { settle() }
            return
        }
        time += dt
        let scale = motion.scale
        let ease = 1 - exp(-3.2 * dt / scale)
        if let targetYaw {
            let turn = (((targetYaw - yaw).truncatingRemainder(dividingBy: 2 * .pi)) + 3 * .pi)
                .truncatingRemainder(dividingBy: 2 * .pi) - .pi
            yaw += turn * ease + dt * 0.015 * sin(time * 0.7) * scale
        } else {
            let resting = !isTouching && (lastHandTime.map { time - $0 > Self.resumeDelay } ?? true)
            if resting { yaw += dt * Self.restingTurnRate * scale / max(1, shownZoom) }
        }
        if spin != 0 {
            if targetYaw == nil { yaw += spin * dt }
            spin *= exp(-3 * dt)
            if abs(spin) < 0.01 { spin = 0 }
        }
        pitch += (targetPitch - pitch) * ease
        searchZoom += (targetSearchZoom - searchZoom) * ease
        shownZoom += (userZoom - shownZoom) * (1 - exp(-7 * dt / scale))
        fade += ((isSearching ? 1 : 0) - fade) * ease

        let travel = 1 - exp(-2.4 * dt / scale)
        var moved = false
        for index in positions.indices where positions[index] != targets[index] {
            positions[index] = Self.travel(from: positions[index], to: targets[index], by: travel)
            moved = true
        }
        isTravelling = moved
    }

    /// One step toward the target along the sphere: the direction and the distance from the centre change together,
    /// so a match swings round to the front instead of cutting through the middle. `graph2.js`.
    static func travel(from current: JarvisVec3, to target: JarvisVec3, by step: Double) -> JarvisVec3 {
        let r0 = current.length, r1 = target.length
        let line = current + (target - current) * step
        if abs(target.x - line.x) + abs(target.y - line.y) + abs(target.z - line.z) < 0.0005 { return target }
        let length = line.length
        guard length > 1e-9 else { return line }
        return line * ((r0 + (r1 - r0) * step) / length)
    }

    /// Everything at once where it is going: the still picture under Reduce Motion, and the end of a cross-fade.
    public mutating func settle() {
        if let pendingHits {
            hits = pendingHits
            self.pendingHits = nil
        }
        positions = targets
        isTravelling = false
        if let targetYaw { yaw = targetYaw }
        pitch = targetPitch
        searchZoom = targetSearchZoom
        shownZoom = userZoom
        fade = isSearching ? 1 : 0
        spin = 0
    }

    private mutating func advanceCrossFade(_ elapsed: Double, motion: JarvisGraphSphereMotion) {
        let half = Self.crossFadeHalf * max(motion.scale, 0.5)
        if elapsed >= half && !crossFadeApplied {
            crossFadeApplied = true
            settle()
        }
        if elapsed >= 2 * half {
            crossFade = nil
            presence = 1
        } else {
            crossFade = elapsed
            presence = abs(1 - elapsed / half)
        }
    }

    /// Under Reduce Motion a change of search is shown as a cross-fade through the page; with `motionScale` 0 it is
    /// shown at once. Otherwise the points travel.
    private mutating func present(_ motion: JarvisGraphSphereMotion) {
        guard motion.isStill else { return }
        if motion.reduceMotion && motion.scale > 0 {
            crossFade = 0
            crossFadeApplied = false
        } else {
            settle()
        }
    }

    // MARK: Hands on

    public mutating func touchBegan() {
        isTouching = true
        spin = 0
        lastHandTime = time
    }

    /// One finger turns it: across and down in points. A drag never fights a search; it turns the search's target.
    public mutating func drag(dx: Double, dy: Double) {
        let k = 0.0075 / max(1, zoom * 0.8)
        if targetYaw != nil { targetYaw = (targetYaw ?? 0) + dx * k } else { yaw += dx * k }
        targetPitch = min(Self.pitchLimit, max(-Self.pitchLimit, targetPitch + dy * k))
        lastHandTime = time
    }

    /// A pinch zooms, 0.6 to 6 times.
    public mutating func pinch(by factor: Double) {
        guard factor.isFinite, factor > 0 else { return }
        userZoom = min(Self.zoomRange.upperBound, max(Self.zoomRange.lowerBound, userZoom * factor))
        lastHandTime = time
    }

    /// Every finger is up. A quick flick keeps turning for a moment (native touch; `graph2.js` has no fling).
    public mutating func touchEnded(velocityX: Double, motion: JarvisGraphSphereMotion) {
        isTouching = false
        lastHandTime = time
        // A plain lift (velocity 0) never cancels a flick already under way.
        guard !motion.isStill, targetYaw == nil, velocityX != 0 else { return }
        spin = min(3, max(-3, velocityX * 0.0075 / max(1, zoom * 0.8)))
    }

    /// Zoom for the accessibility actions and for a recenter.
    public mutating func setUserZoom(_ value: Double, motion: JarvisGraphSphereMotion) {
        userZoom = min(Self.zoomRange.upperBound, max(Self.zoomRange.lowerBound, value))
        if motion.isStill { shownZoom = userZoom }
    }

    public mutating func turn(by radians: Double, motion: JarvisGraphSphereMotion) {
        if targetYaw != nil { targetYaw = (targetYaw ?? 0) + radians } else { yaw += radians }
        lastHandTime = time
    }

    // MARK: Search and focus

    /// The matches travel to a cap at the front, best linked in the middle; the camera turns to where most of them
    /// are and zooms in. An empty set sends every point home. `graph2.js` `search`.
    public mutating func search(_ matches: Set<Int>, motion: JarvisGraphSphereMotion) {
        let valid = matches.filter { homes.indices.contains($0) }.sorted()
        let wanted = homes.indices.map { matches.contains($0) }
        if motion.isStill { pendingHits = wanted } else { hits = wanted }
        hitCount = valid.count
        targets = homes
        defer { isTravelling = positions != targets }
        guard !valid.isEmpty else {
            searchCamera = nil
            targetYaw = nil
            targetPitch = Self.restingPitch
            targetSearchZoom = 1
            present(motion)
            return
        }
        var sum = JarvisVec3.zero
        for index in valid { sum = sum + homes[index] }
        let centre = JarvisGraphSphere.unit(sum)
        let count = Double(valid.count)
        let cap = min(1.05, 0.2 + 0.075 * count.squareRoot())
        let across = JarvisGraphSphere.unit(abs(centre.y) < 0.9 ? JarvisVec3(centre.z, 0, -centre.x) : JarvisVec3(1, 0, 0))
        let up = JarvisVec3(centre.y * across.z - centre.z * across.y, centre.z * across.x - centre.x * across.z,
                            centre.x * across.y - centre.y * across.x)
        let ordered = valid.sorted { degrees[$0] != degrees[$1] ? degrees[$0] > degrees[$1] : $0 < $1 }
        for (rank, index) in ordered.enumerated() {
            let m = Double(rank)
            let polar = cap * ((m + 0.5) / count).squareRoot(), azimuth = m * JarvisGraphSphere.goldenAngle
            let radius = 0.9 - 0.12 * Double(rank % 3) / 2
            let side = across * cos(azimuth) + up * sin(azimuth)
            targets[index] = (centre * cos(polar) + side * sin(polar)) * radius
        }
        let camera = Self.facing(centre)
        searchCamera = camera
        targetYaw = camera.yaw
        targetPitch = camera.pitch
        targetSearchZoom = max(1.15, min(1.45, 0.8 / sin(min(1.2, cap + 0.12))))
        present(motion)
    }

    /// Turns the point toward the viewer (a tapped point, or a link chip). `nil` returns to the search's view, or to
    /// the slow turn when nothing is searched.
    public mutating func focus(on index: Int?, motion: JarvisGraphSphereMotion) {
        if let index, targets.indices.contains(index) {
            let camera = Self.facing(JarvisGraphSphere.unit(targets[index]))
            targetYaw = camera.yaw
            targetPitch = camera.pitch
        } else if let searchCamera {
            targetYaw = searchCamera.yaw
            targetPitch = searchCamera.pitch
        } else {
            targetYaw = nil
            targetPitch = Self.restingPitch
        }
        if motion.isStill { settle() }
    }

    /// Back to the resting view: no focus, the owner's zoom reset. A search keeps its matches in front.
    public mutating func recenter(motion: JarvisGraphSphereMotion) {
        userZoom = 1
        focus(on: nil, motion: motion)
        if motion.isStill { settle() }
    }

    /// The yaw and pitch that bring a direction to the front.
    static func facing(_ direction: JarvisVec3) -> (yaw: Double, pitch: Double) {
        (atan2(-direction.x, direction.z), atan2(direction.y, (direction.x * direction.x + direction.z * direction.z).squareRoot()))
    }
}
