/// Mail is pinned to the bottom bar once, taking the oldest pin's place when the bar is full. Unpinning it stays.
public enum JarvisMailPin {
    public static let flagKey = "jarvis.navigation.mailPinned.v1"

    /// The pins to store the first time Mail exists, or `nil` when that already happened.
    public static func firstPins(_ pins: [JarvisDestination], maximum: Int,
                                 isDone: Bool) -> [JarvisDestination]? {
        guard !isDone else { return nil }
        return Array((pins.filter { $0 != .mail } + [.mail]).suffix(maximum))
    }
}
