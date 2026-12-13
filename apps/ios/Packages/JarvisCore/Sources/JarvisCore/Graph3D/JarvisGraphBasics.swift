import Foundation

/// What is left of the first Graph model, still used by the Graph sphere and the Notes overview.

public struct JarvisVec3: Equatable, Sendable {
    public var x: Double
    public var y: Double
    public var z: Double

    public init(_ x: Double, _ y: Double, _ z: Double) {
        self.x = x
        self.y = y
        self.z = z
    }

    public static let zero = JarvisVec3(0, 0, 0)

    public var length: Double { (x * x + y * y + z * z).squareRoot() }

    public static func + (a: JarvisVec3, b: JarvisVec3) -> JarvisVec3 { JarvisVec3(a.x + b.x, a.y + b.y, a.z + b.z) }
    public static func - (a: JarvisVec3, b: JarvisVec3) -> JarvisVec3 { JarvisVec3(a.x - b.x, a.y - b.y, a.z - b.z) }
    public static func * (a: JarvisVec3, k: Double) -> JarvisVec3 { JarvisVec3(a.x * k, a.y * k, a.z * k) }
}

/// A stable hash for layout and motion. Swift's own `hashValue` changes on every launch, which would move every note.
enum JarvisGraphHash {
    static func hash(_ string: String) -> UInt64 {
        var value: UInt64 = 0xCBF2_9CE4_8422_2325
        for byte in string.utf8 {
            value ^= UInt64(byte)
            value = value &* 0x0000_0100_0000_01B3
        }
        return mix(value)
    }

    static func mix(_ input: UInt64) -> UInt64 {
        var z = input &+ 0x9E37_79B9_7F4A_7C15
        z = (z ^ (z >> 30)) &* 0xBF58_476D_1CE4_E5B9
        z = (z ^ (z >> 27)) &* 0x94D0_49BB_1331_11EB
        return z ^ (z >> 31)
    }

    /// A value in 0..<1 for a seed and a salt, so one hash gives several independent numbers.
    static func unit(_ seed: UInt64, _ salt: UInt64) -> Double {
        Double(mix(seed &+ salt &* 0xD1B5_4A32_D192_ED03) >> 11) / Double(1 << 53)
    }
}

/// The colour family of a folder cluster. Labels carry the meaning; colour only supports them.
public enum JarvisGraphScope: Equatable, Sendable {
    case work
    case personal
    case general
    case other

    public init(clusterKey: String) {
        switch clusterKey.lowercased() {
        case "work": self = .work
        case "personal": self = .personal
        case "general": self = .general
        default: self = .other
        }
    }
}

public enum JarvisGraphTaskSummary: Equatable, Sendable {
    case open(Int)
    case none
    /// The service did not report a count for this note; nothing is guessed.
    case unavailable

    public init(openTaskCount: Int?) {
        switch openTaskCount {
        case .some(let count) where count > 0: self = .open(count)
        case .some: self = .none
        case .none: self = .unavailable
        }
    }
}
