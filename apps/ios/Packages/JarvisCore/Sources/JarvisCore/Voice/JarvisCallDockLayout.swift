/// What the shell shows of a minimised call. Home and Chat show it and its notices in their composer's place; the
/// shell does on every other page, and for those two while global Search covers their composer.
public struct JarvisCallDockOwnership: Equatable, Sendable {
    public let showsBar: Bool
    public let showsNotice: Bool
    /// Search took the rows over from Home or Chat, which have already announced them.
    public let isTakenOver: Bool

    public init(destination: JarvisDestination, isSearchPresented: Bool, isMinimized: Bool, hasNotice: Bool) {
        let hasComposer = destination == .chat || destination == .today
        let shellOwns = !hasComposer || isSearchPresented
        isTakenOver = hasComposer && isSearchPresented
        showsBar = shellOwns && isMinimized
        // The Voice screen says this itself.
        showsNotice = shellOwns && destination != .voice && hasNotice
    }
}

/// Where the minimised call, or the notice left when it stopped, sits, and the room pages leave for it. A page's own
/// panels and floating buttons stay where they are above the navigation; the dock stacks above the highest of them.
/// Positions are on screen, growing downward, so a smaller number is higher up.
public struct JarvisCallDockLayout: Equatable, Sendable {
    /// From the shell's bottom to the dock's bottom edge.
    public let bottomPadding: Double
    /// The dock's top edge; nil while nothing is shown.
    public let top: Double?
    /// How far panels, then the dock, reach above the navigation or the keyboard. Other notices go above this.
    public let stackHeight: Double

    /// `shellBottom` is the screen edge at rest and the keyboard's top while one is up, when the navigation is hidden
    /// behind it. `panelTops` are where each page panel and floating button begins.
    public init(height: Double, shellBottom: Double, safeAreaBottom: Double, navigationHeight: Double,
                isKeyboardVisible: Bool, panelTops: [Double], gap: Double) {
        let navigation = isKeyboardVisible ? 0 : safeAreaBottom + navigationHeight
        // Before the shell is measured, nothing is moved for the dock.
        guard shellBottom > 0 else {
            bottomPadding = navigation + gap
            top = nil
            stackHeight = 0
            return
        }
        let pageBottom = shellBottom - navigation
        let highest = panelTops.reduce(pageBottom, min)
        bottomPadding = shellBottom - highest + gap
        top = height > 0 ? highest - gap - height : nil
        stackHeight = pageBottom - (top ?? highest)
    }

    /// The room content ending at `floor` leaves so its last rows stay above the dock.
    public static func room(below floor: Double, dockTop: Double?) -> Double {
        dockTop.map { max(0, floor - $0) } ?? 0
    }
}
