/// Mail is pinned to the bottom bar once, taking the oldest pin's place when the bar is full. Unpinning it stays.
public enum JarvisMailPin {
    public static let flagKey = "jarvis.navigation.mailPinned.v1"

    /// The bar to store the first time Mail exists, or `nil` when that already happened.
    public static func firstBar(_ bar: JarvisNavigationBar, isDone: Bool) -> JarvisNavigationBar? {
        guard !isDone else { return nil }
        guard bar.isFull, !bar.pins.contains(.mail), let oldest = bar.pins.first else { return bar.pinning(.mail) }
        return bar.removing(oldest).pinning(.mail)
    }
}
