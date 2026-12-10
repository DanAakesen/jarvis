import Foundation

// The filament orb of the Jarvis design system (approved 2026-12-09): a hot core of swirling filaments inside a ball
// of orbiting streaks, with fine dust at the round edge. Ported from `.agents/skills/jarvis-design/reference/assets/
// orb2.js`, which is the behaviour to match; the numbers below are that file's, kept in the same order so the two can
// be read side by side. This file is pure Foundation (it builds and tests on Linux); `JarvisFilamentOrbView.swift`
// draws it.

/// What the orb shows. The same states as `orb2.js`. Muting the microphone is not a state: see `isMicMuted`.
public enum JarvisFilamentOrbState: String, CaseIterable, Sendable {
    /// Voice is closed; the orb is a dim ghost (Chat behind the voice stage).
    case off
    /// Slow turning, soft core.
    case idle
    /// Opening the microphone or connecting: dim and fast, one arc searching round the rim.
    case connecting
    /// Matter flows inward toward the core and follows the voice. No lines or spikes.
    case listening
    /// Threads run from the shells to the core; the core brightens.
    case thinking
    /// Sparks are thrown outward in groups, one after another.
    case acting
    /// A wave bends the rings in time with the speech. The most movement.
    case speaking
    /// Caution colour; groups of streaks blink out and come back.
    case reconnecting
    /// Nearly still, critical colour, one dark sector. No shake.
    case error

    /// Whether the orb follows the audio level in this state.
    public var followsVoice: Bool { self == .speaking || self == .listening }
}

/// One sRGB colour, components 0 to 1.
public struct JarvisFilamentOrbColor: Equatable, Sendable {
    public var red: Double, green: Double, blue: Double

    public init(red: Double, green: Double, blue: Double) {
        self.red = red; self.green = green; self.blue = blue
    }

    /// `0xRRGGBB`, as the design tokens write it.
    public init(hex: UInt32) {
        self.init(red: Double((hex >> 16) & 0xff) / 255, green: Double((hex >> 8) & 0xff) / 255,
                  blue: Double(hex & 0xff) / 255)
    }
}

/// The four theme tokens the orb is drawn from: streaks in `accent`, the core a hotter mix of it, `caution` while
/// reconnecting and `critical` on error. `ink` tells dark from light: on dark the streaks add light where they cross,
/// on light they are drawn plainly. Pass the theme's values; the defaults are Orange from `project/tokens.json`.
public struct JarvisFilamentOrbColors: Equatable, Sendable {
    public var ink: JarvisFilamentOrbColor
    public var accent: JarvisFilamentOrbColor
    public var caution: JarvisFilamentOrbColor
    public var critical: JarvisFilamentOrbColor

    public init(ink: JarvisFilamentOrbColor, accent: JarvisFilamentOrbColor, caution: JarvisFilamentOrbColor,
                critical: JarvisFilamentOrbColor) {
        self.ink = ink; self.accent = accent; self.caution = caution; self.critical = critical
    }

    /// Orange dark (`orange-dark` in `project/tokens.json`).
    public static let orangeDark = Self(ink: .init(hex: 0xf4f1ef), accent: .init(hex: 0xffb45c),
                                        caution: .init(hex: 0xf1bf4e), critical: .init(hex: 0xff645f))
    /// Orange light (`orange-light` in `project/tokens.json`).
    public static let orangeLight = Self(ink: .init(hex: 0x1d1a17), accent: .init(hex: 0xba7406),
                                         caution: .init(hex: 0x926209), critical: .init(hex: 0xc2181d))

    /// Light ink means a dark theme (`orb2.js`: ink luma over 128).
    public var isDark: Bool { (ink.red * 0.3 + ink.green * 0.59 + ink.blue * 0.11) * 255 > 128 }
}

/// The overall look of the body, blended as a whole when the state changes (`orb2.js` table `S`).
public struct JarvisFilamentOrbShape: Equatable, Sendable {
    /// Turning speed of the body.
    public var spin: Double
    /// Streak length.
    public var length: Double
    /// Core light.
    public var core: Double
    /// 0 orbits tilted every way, 1 the rings flatten into one plane.
    public var order: Double
    /// Radial churn of the streaks.
    public var turbulence: Double
    /// Overall brightness.
    public var alpha: Double
    /// Radius of the ball, 1 at full size.
    public var spread: Double

    public static func target(for state: JarvisFilamentOrbState) -> Self {
        switch state {
        case .off: .init(spin: 0.12, length: 0.45, core: 0, order: 0.2, turbulence: 0, alpha: 0.22, spread: 0.92)
        case .idle: .init(spin: 0.42, length: 1, core: 0.55, order: 0.15, turbulence: 0.1, alpha: 0.8, spread: 1)
        case .connecting: .init(spin: 1.1, length: 1.7, core: 0.25, order: 0.6, turbulence: 0.1, alpha: 0.55, spread: 0.96)
        case .listening: .init(spin: 0.3, length: 0.85, core: 0.45, order: 0.35, turbulence: 0, alpha: 0.9, spread: 1)
        case .thinking: .init(spin: 1.2, length: 1.8, core: 0.9, order: 0, turbulence: 0.35, alpha: 0.9, spread: 0.97)
        case .acting: .init(spin: 1.3, length: 1.2, core: 0.8, order: 0.3, turbulence: 0.15, alpha: 0.95, spread: 1)
        case .speaking: .init(spin: 0.5, length: 1.1, core: 0.75, order: 0.92, turbulence: 0, alpha: 0.95, spread: 1)
        case .reconnecting: .init(spin: 0.6, length: 0.9, core: 0.2, order: 0.5, turbulence: 0.1, alpha: 0.7, spread: 0.98)
        case .error: .init(spin: 0.03, length: 0.5, core: 0.25, order: 0.2, turbulence: 0, alpha: 0.75, spread: 0.98)
        }
    }

    func following(_ goal: Self, step: Double, rate: Double) -> Self {
        func f(_ current: Double, _ target: Double) -> Double {
            JarvisFilamentOrbAnimator.follow(current, target, step: step, rise: rate, fall: rate)
        }
        return .init(spin: f(spin, goal.spin), length: f(length, goal.length), core: f(core, goal.core),
                     order: f(order, goal.order), turbulence: f(turbulence, goal.turbulence),
                     alpha: f(alpha, goal.alpha), spread: f(spread, goal.spread))
    }
}

/// How strongly each state's own effect is showing, 0 to 1 (`orb2.js` `W`). Effects cross-fade, so two can show at
/// once while the orb moves between states.
public struct JarvisFilamentOrbWeights: Equatable, Sendable {
    public var listen = 0.0, think = 0.0, act = 0.0, speak = 0.0, error = 0.0, connect = 0.0, reconnect = 0.0

    public init(listen: Double = 0, think: Double = 0, act: Double = 0, speak: Double = 0, error: Double = 0,
                connect: Double = 0, reconnect: Double = 0) {
        self.listen = listen; self.think = think; self.act = act; self.speak = speak
        self.error = error; self.connect = connect; self.reconnect = reconnect
    }

    public static func target(for state: JarvisFilamentOrbState) -> Self {
        .init(listen: state == .listening ? 1 : 0, think: state == .thinking ? 1 : 0, act: state == .acting ? 1 : 0,
              speak: state == .speaking ? 1 : 0, error: state == .error ? 1 : 0,
              connect: state == .connecting ? 1 : 0, reconnect: state == .reconnecting ? 1 : 0)
    }

    func following(_ goal: Self, step: Double) -> Self {
        func f(_ current: Double, _ target: Double) -> Double {
            JarvisFilamentOrbAnimator.follow(current, target, step: step,
                                             rise: JarvisFilamentOrbAnimator.effectRise,
                                             fall: JarvisFilamentOrbAnimator.effectFall)
        }
        return .init(listen: f(listen, goal.listen), think: f(think, goal.think), act: f(act, goal.act),
                     speak: f(speak, goal.speak), error: f(error, goal.error), connect: f(connect, goal.connect),
                     reconnect: f(reconnect, goal.reconnect))
    }
}

/// What the owner of the orb tells it each frame.
public struct JarvisFilamentOrbInput: Equatable, Sendable {
    public var state: JarvisFilamentOrbState
    /// The voice level now, 0 to 1: Jarvis's playback while speaking, the microphone while listening. `nil` draws a
    /// steady synthetic voice (previews, and a voice state without a meter), as `data-level="auto"` does.
    public var audioLevel: Double?
    /// Mute does not change the orb: it only stops it following the microphone while listening.
    public var isMicMuted: Bool
    /// The profile's `motionScale`, 0 to 2. It multiplies the blend between states and speeds up the ambient motion
    /// (loop periods are divided by it, as in `bundle.css`); 0 is a still picture.
    public var motionScale: Double
    /// The system's Reduce Motion. It always wins: the orb is a still picture of its state.
    public var reduceMotion: Bool

    public init(state: JarvisFilamentOrbState, audioLevel: Double? = nil, isMicMuted: Bool = false,
                motionScale: Double = 1, reduceMotion: Bool = false) {
        self.state = state
        self.audioLevel = audioLevel
        self.isMicMuted = isMicMuted
        self.motionScale = motionScale
        self.reduceMotion = reduceMotion
    }

    /// 0 when the orb must hold still, otherwise the profile's scale.
    var effectiveScale: Double {
        guard !reduceMotion, motionScale.isFinite else { return reduceMotion ? 0 : 1 }
        return min(2, max(0, motionScale))
    }
}

/// Everything one drawn frame needs.
public struct JarvisFilamentOrbFrame: Equatable, Sendable {
    public var shape: JarvisFilamentOrbShape
    public var weights: JarvisFilamentOrbWeights
    /// The smoothed voice level, 0 to 1.
    public var level: Double
    /// Wall clock of the animation, in seconds (`t`): waves, blinks, sparks and threads run on it.
    public var time: Double
    /// Integrated turning (`T`): the body turns at `shape.spin`, so a change of speed never jumps.
    public var turn: Double
    /// Integrated phase of the streaks' brightness wave while listening. Its speed follows the voice level, so it
    /// is summed from each step (`phase += dt × speed(level)`) rather than computed from the total time, which made
    /// the wave jump whenever the level moved (#2358).
    public var listenPhase: Double
    /// True when the frame is a still picture (Reduce Motion or `motionScale` 0).
    public var isStill: Bool
}

/// The state machine. Pure and frame-rate independent: feed it the time since the last frame and the input, and it
/// blends speed, streak length, core light and ring order toward the state's values (about a third of a second), and
/// cross-fades each state's own effect. Nothing cuts, and a change of state mid-blend continues from where it is.
public struct JarvisFilamentOrbAnimator: Sendable {
    /// The pose every still picture is drawn at (`orb2.js` starts its clock there too).
    public static let stillTime = 2.6
    /// The level a still voiced orb is drawn at.
    public static let stillLevel = 0.62
    /// The longest step one frame may take, so a stall does not jump the picture.
    public static let maximumStep = 0.05
    /// Shape blend rate per second: 1 − e^(−3.2 × 0.33) ≈ two thirds of the way in a third of a second.
    public static let shapeRate = 3.2
    /// A state's own effect comes in a little faster than it leaves.
    public static let effectRise = 5.0
    public static let effectFall = 4.0
    /// The voice level attacks fast and releases slowly.
    public static let levelRise = 12.0
    public static let levelFall = 5.0
    /// `orb2.js` caps the ambient speed at 1.6 times, whatever `motionScale` is.
    public static let maximumSpeed = 1.6

    public private(set) var current: JarvisFilamentOrbFrame?

    public init() {}

    /// Exponential follower (`orb2.js` `follow`): frame-rate independent.
    static func follow(_ current: Double, _ goal: Double, step: Double, rise: Double, fall: Double) -> Double {
        current + (goal - current) * (1 - exp(-(goal > current ? rise : fall) * max(0, step)))
    }

    /// The steady synthetic voice `orb2.js` draws when it has no level.
    static func syntheticLevel(at time: Double) -> Double {
        let v = sin(time * 4.6) * sin(time * 1.7 + 1) + 0.3 * sin(time * 8.3) + 0.25
        return max(0.04, min(1, v * 0.9 + 0.3))
    }

    /// The speed of the listening wave's phase: 2.2 rad/s, up to 4.7 rad/s at full voice level.
    static func listenPhaseSpeed(level: Double) -> Double { 2.2 + level * 2.5 }

    /// The still picture of a state: what Reduce Motion, `motionScale` 0 and small places show.
    public static func still(_ input: JarvisFilamentOrbInput) -> JarvisFilamentOrbFrame {
        let mutes = input.isMicMuted && input.state == .listening
        let level = input.state.followsVoice && !mutes ? stillLevel : 0
        return JarvisFilamentOrbFrame(
            shape: .target(for: input.state), weights: .target(for: input.state),
            level: level,
            time: stillTime, turn: stillTime, listenPhase: stillTime * listenPhaseSpeed(level: level), isStill: true
        )
    }

    /// Advances by `delta` seconds of real time and returns the frame to draw.
    public mutating func advance(by delta: Double, _ input: JarvisFilamentOrbInput) -> JarvisFilamentOrbFrame {
        let scale = input.effectiveScale
        guard scale > 0 else {
            // A state is shown at once. The next moving frame continues from this one, so turning motion back on
            // blends from the still picture instead of cutting.
            let still = Self.still(input)
            current = still
            return still
        }
        // The first frame shows the state at once, as `orb2.js` does when it mounts.
        let previous = current ?? JarvisFilamentOrbFrame(
            shape: .target(for: input.state), weights: .target(for: input.state),
            level: 0, time: Self.stillTime, turn: Self.stillTime,
            listenPhase: Self.stillTime * Self.listenPhaseSpeed(level: 0), isStill: false
        )
        let real = current == nil ? 1.0 / 60 : min(Self.maximumStep, max(0, delta.isFinite ? delta : 0))
        // As `bundle.css` does: a transition's duration is multiplied by `motionScale` (the blend takes `scale` times
        // as long), while a loop's period is divided by it, so the ambient clock runs `scale` times as fast, capped at
        // `orb2.js`'s 1.6.
        let blend = real / scale
        let clock = real * min(Self.maximumSpeed, scale)
        let shape = previous.shape.following(.target(for: input.state), step: blend, rate: Self.shapeRate)
        let weights = previous.weights.following(.target(for: input.state), step: blend)
        let time = previous.time + clock
        let turn = previous.turn + clock * shape.spin
        var target = 0.0
        if let level = input.audioLevel {
            target = level.isFinite ? min(1, max(0, level)) : 0
        } else if input.state.followsVoice {
            target = Self.syntheticLevel(at: time)
        }
        var level = Self.follow(previous.level, target, step: clock, rise: Self.levelRise, fall: Self.levelFall)
        if input.isMicMuted && input.state == .listening { level = 0 }
        let listenPhase = previous.listenPhase + clock * Self.listenPhaseSpeed(level: level)
        let frame = JarvisFilamentOrbFrame(shape: shape, weights: weights, level: level, time: time, turn: turn,
                                           listenPhase: listenPhase, isStill: false)
        current = frame
        return frame
    }
}

/// The fixed body of the orb: the streaks and the dust, generated once from the same seed and in the same order as
/// `orb2.js`, so the native orb is the same picture.
public enum JarvisFilamentOrbBody {
    /// One orbiting streak (band 1 to 3) or core filament (band 0).
    public struct Streak: Sendable {
        public var radius: Double
        public var inclination: Double
        /// Orientation of the orbit's node, with its cosine and sine kept for the painter.
        public var node: Double, nodeCos: Double, nodeSin: Double
        public var phase: Double
        /// Angular speed; negative turns the other way.
        public var speed: Double
        public var length: Double
        public var brightness: Double
        /// Under 0.4 the streak is thrown out as a spark while acting.
        public var spark: Double
        /// Group 0 to 11: sparks, blinks and the error pattern act on groups.
        public var group: Int
        public var band: Int
        /// A short radial tick instead of a streak.
        public var isTick: Bool
        public var lineWidth: Double
    }

    /// A point of dust on the sphere: position on the unit sphere and brightness.
    public struct Dust: Sendable {
        public var x: Double, y: Double, z: Double, brightness: Double
    }

    /// Radii of the eight faint orbit guides.
    public static let guides: [Double] = [0.34, 0.42, 0.5, 0.6, 0.68, 0.76, 0.9, 0.96]
    public static let streakCount = 1150
    public static let dustCount = 1500

    public static let streaks: [Streak] = generated.streaks
    public static let dust: [Dust] = generated.dust

    /// `orb2.js` `rng`: a 32-bit linear congruential generator.
    struct Random {
        var seed: UInt32
        mutating func next() -> Double {
            seed = seed &* 1_664_525 &+ 1_013_904_223
            return Double(seed) / 4_294_967_296
        }
    }

    private static let generated: (streaks: [Streak], dust: [Dust]) = {
        var random = Random(seed: 1207)
        func r() -> Double { random.next() }
        var streaks: [Streak] = []
        streaks.reserveCapacity(streakCount)
        for index in 0..<streakCount {
            let u = r()
            let band = u < 0.22 ? 0 : u < 0.5 ? 1 : u < 0.8 ? 2 : 3
            var radius: Double
            switch band {
            case 0: radius = 0.04 + r() * 0.25
            case 1: radius = 0.3 + r() * 0.26
            case 2: radius = 0.56 + r() * 0.26
            default: radius = 0.86 + r() * 0.12
            }
            if band > 0 && r() < 0.62 {
                let first = band == 1 ? 0 : band == 2 ? 3 : 6
                let guide = guides[first + Int(r() * (band == 3 ? 2 : 3))]
                radius = guide + (r() - 0.5) * 0.014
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
            let node = r() * 6.2832
            let phase = r() * 6.2832
            let speed = direction * (0.22 + r() * 0.45) / (radius + 0.12).squareRoot()
            let length = band == 0 ? 0.5 + r() * 1.7 : 0.03 + r() * r() * 0.55
            let brightness = 0.3 + r() * 0.7
            let spark = r()
            let isTick = band > 0 && r() < 0.13
            let lineWidth = 0.55 + r() * 0.9
            streaks.append(Streak(radius: radius, inclination: inclination, node: node, nodeCos: cos(node),
                                  nodeSin: sin(node), phase: phase, speed: speed, length: length,
                                  brightness: brightness, spark: spark, group: index % 12, band: band,
                                  isTick: isTick, lineWidth: lineWidth))
        }
        var dust: [Dust] = []
        dust.reserveCapacity(dustCount)
        for index in 0..<dustCount {
            let y = 1 - 2 * (Double(index) + 0.5) / Double(dustCount)
            let ring = (1 - y * y).squareRoot()
            let angle = Double(index) * 2.399963
            dust.append(Dust(x: cos(angle) * ring, y: y, z: sin(angle) * ring, brightness: 0.3 + r() * 0.7))
        }
        return (streaks, dust)
    }()
}
