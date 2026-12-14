public struct ChatFollowState: Equatable, Sendable {
    /// Settled distance from the measured effective bottom (including dock, safe area, Now bar, composer and
    /// keyboard insets) shared by follow resume/pause detection and jump-to-bottom arrow visibility.
    public static let bottomTolerance: Double = 28
    /// Maximum tolerated residual offset while pinned so final reply lines never remain clipped under the dock.
    public static let followAlignmentTolerance: Double = 1.5

    public enum Phase: Sendable {
        case tracking, dragging, coasting, programmatic, idle
    }

    public struct Viewport: Equatable, Sendable {
        public let offset: Double
        public let top: Double
        public let bottom: Double

        public init(offset: Double, top: Double, bottom: Double) {
            self.offset = offset
            self.top = top
            self.bottom = max(top, bottom)
        }

        public var visibleOffset: Double { min(max(offset, top), bottom) }
        public var distanceFromBottom: Double { bottom - visibleOffset }
        public var isAtBottom: Bool { distanceFromBottom <= ChatFollowState.bottomTolerance }
    }

    public struct FocusTarget: Equatable, Sendable {
        public let revision: Int
        public let messageID: String

        public init(revision: Int, messageID: String) {
            self.revision = revision
            self.messageID = messageID
        }
    }

    public enum FocusAction: Equatable, Sendable {
        case none
        case followLatest
        case scrollToOlder(FocusTarget)
    }

    private enum Gesture: Equatable, Sendable { case none, touch, scroll }

    public private(set) var isFollowing = true
    public private(set) var hasNewMessages = false
    public private(set) var lastViewport: Viewport?
    public private(set) var pendingOlderFocus: FocusTarget?
    private var gesture = Gesture.none
    private var isProgrammaticScroll = false
    private var selectedMessages: Set<String> = []

    public init() {}

    public var shouldFollow: Bool {
        isFollowing && gesture == .none && selectedMessages.isEmpty
    }

    public var isAtBottom: Bool {
        lastViewport?.isAtBottom ?? true
    }

    public var needsBottomAlignment: Bool {
        guard shouldFollow, let viewport = lastViewport else { return false }
        return viewport.distanceFromBottom > Self.followAlignmentTolerance
    }

    public var shouldShowJumpToLatest: Bool {
        // Never show a false jump-to-bottom arrow when the settled effective viewport is already at true bottom
        // (including short lists, notifications targeting the latest row, or after coasting to the end).
        if let viewport = lastViewport, viewport.isAtBottom {
            return false
        }
        if !isFollowing {
            return true
        }
        return hasNewMessages && !selectedMessages.isEmpty
    }

    @discardableResult
    public mutating func scrollPhaseChanged(_ phase: Phase) -> Bool {
        switch phase {
        case .tracking:
            isProgrammaticScroll = false
            gesture = .touch
            pendingOlderFocus = nil
        case .dragging:
            isProgrammaticScroll = false
            gesture = .scroll
            pendingOlderFocus = nil
        case .coasting:
            isProgrammaticScroll = false
            if gesture != .scroll { gesture = .none }
        case .programmatic:
            isProgrammaticScroll = true
            gesture = .none
        case .idle:
            let hadScroll = gesture == .scroll
            let hadGesture = gesture != .none
            gesture = .none
            isProgrammaticScroll = false
            if hadScroll, let viewport = lastViewport, viewport.isAtBottom {
                isFollowing = true
                hasNewMessages = false
            } else if shouldFollow {
                hasNewMessages = false
            }
            return shouldFollow && (hadGesture || needsBottomAlignment)
        }
        return false
    }

    public mutating func viewportChanged(from old: Viewport, to new: Viewport) -> Bool {
        lastViewport = new
        if gesture == .scroll {
            if new.visibleOffset < old.visibleOffset && !new.isAtBottom {
                isFollowing = false
            } else if new.isAtBottom && new.visibleOffset >= old.visibleOffset {
                isFollowing = true
                hasNewMessages = false
            }
        }
        if old.top != new.top || old.bottom != new.bottom {
            // Layout or bottom inset changes (Now bar, composer, keyboard, tools, late charts/images) can move the
            // effective bottom without the reader scrolling. Follow after layout, never while reading history.
            return shouldFollow && new.distanceFromBottom > Self.followAlignmentTolerance
        }
        if !isProgrammaticScroll && shouldFollow && new.distanceFromBottom > Self.followAlignmentTolerance {
            // Offset drifted upward during LazyVStack reflow or settled short while pinned: align back to true bottom.
            return true
        }
        return false
    }

    @discardableResult
    public mutating func messageArrived() -> Bool {
        hasNewMessages = !shouldFollow
        return shouldFollow
    }

    public mutating func messageSent() {
        isFollowing = true
        gesture = .none
        isProgrammaticScroll = false
        hasNewMessages = false
        pendingOlderFocus = nil
        selectedMessages.removeAll()
    }

    public mutating func jumpedToLatest() {
        messageSent()
    }

    public mutating func notificationMessageOpened() {
        isFollowing = false
        gesture = .none
        isProgrammaticScroll = false
        hasNewMessages = true
        selectedMessages.removeAll()
    }

    /// Resolves a notification focus target against current scene activity and CarPlay ownership.
    /// Older targets requested while inactive are queued once and superseded by any newer target,
    /// manual scroll, jump/send/keyboard, prepend, or CarPlay activation.
    @discardableResult
    public mutating func requestFocus(
        _ target: FocusTarget?,
        latestMessageID: String?,
        isSceneActive: Bool,
        followsCarPlayVoice: Bool
    ) -> FocusAction {
        guard !followsCarPlayVoice else {
            pendingOlderFocus = nil
            return .none
        }
        guard let target else {
            pendingOlderFocus = nil
            return .none
        }
        if target.messageID == latestMessageID {
            pendingOlderFocus = nil
            jumpedToLatest()
            return isSceneActive ? .followLatest : .none
        }
        notificationMessageOpened()
        if isSceneActive {
            pendingOlderFocus = nil
            return .scrollToOlder(target)
        }
        pendingOlderFocus = target
        return .none
    }

    /// Consumes any deferred older notification focus exactly once when the scene becomes active,
    /// never replaying it on subsequent background/foreground transitions.
    @discardableResult
    public mutating func sceneActivated(followsCarPlayVoice: Bool) -> FocusAction {
        if followsCarPlayVoice {
            pendingOlderFocus = nil
            return .followLatest
        }
        if let target = pendingOlderFocus {
            pendingOlderFocus = nil
            return .scrollToOlder(target)
        }
        return shouldFollow ? .followLatest : .none
    }

    /// Re-queues an older focus if the scene turned inactive during a layout yield before the first scroll ran.
    public mutating func deferOlderFocusIfUnapplied(_ target: FocusTarget, followsCarPlayVoice: Bool) {
        guard !followsCarPlayVoice, !isFollowing, gesture == .none else { return }
        pendingOlderFocus = target
    }

    /// Prepending earlier history keeps the reader anchored to their current row instead of pulling back to bottom.
    public mutating func olderMessagesPrepended() {
        isFollowing = false
        gesture = .none
        isProgrammaticScroll = false
        pendingOlderFocus = nil
    }

    /// The keyboard came up under the composer: the owner is writing, so the latest message must stay in view.
    public mutating func keyboardOpened() {
        messageSent()
    }

    public mutating func selectionChanged(messageID: String, isSelected: Bool) {
        if isSelected {
            selectedMessages.insert(messageID)
        } else {
            selectedMessages.remove(messageID)
            if shouldFollow { hasNewMessages = false }
        }
    }
}
