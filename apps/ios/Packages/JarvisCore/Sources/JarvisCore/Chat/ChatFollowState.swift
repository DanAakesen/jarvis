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

        /// Converts SwiftUI `ScrollGeometry` measurements into 0-based scroll coordinates (`top == 0`,
        /// `bottom == max(0, contentSizeHeight + topInset + bottomInset - resolvedVisibleHeight)`).
        ///
        /// On iOS, `ScrollGeometry.containerSize` excludes `contentInsets` (top header/safeAreaBar and
        /// bottom composer/dock/keyboard safeAreaInset), while `visibleRect` spans the full scroll frame
        /// in content coordinates (`visibleRect.maxY == contentSize.height + contentInsets.bottom` at the
        /// resting bottom). Normalising by `topInset` keeps `distanceFromBottom` exact (`(contentSizeHeight
        /// + bottomInset) - visibleRect.maxY`) and puts `bottom` in the 0-based coordinate space
        /// `ScrollPosition.scrollTo(y:)` expects.
        public init(
            contentOffsetY: Double,
            contentSizeHeight: Double,
            topInset: Double,
            bottomInset: Double,
            containerHeight: Double,
            visibleOriginY: Double,
            visibleHeight: Double
        ) {
            let hasVisibleRect = visibleHeight > 0
            let resolvedOriginY = hasVisibleRect ? visibleOriginY : contentOffsetY
            let resolvedVisibleHeight = hasVisibleRect
                ? visibleHeight
                : containerHeight + topInset + bottomInset
            self.init(
                offset: resolvedOriginY + topInset,
                top: 0,
                bottom: contentSizeHeight + topInset + bottomInset - resolvedVisibleHeight
            )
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

    private enum OlderFocusProgress: Equatable, Sendable {
        case none
        case deferred(FocusTarget)
        case scheduled(FocusTarget, appliedFirstPass: Bool)
    }

    private enum Gesture: Equatable, Sendable { case none, touch, dragging, coasting }
    private enum ScrollDirection: Equatable, Sendable { case none, up, down }

    public private(set) var isFollowing = true
    public private(set) var hasNewMessages = false
    public private(set) var lastViewport: Viewport?
    public private(set) var isSceneActive = true
    public private(set) var isEnabled = true
    private var followsCarPlayVoice = false
    private var olderFocus = OlderFocusProgress.none
    private var gesture = Gesture.none
    private var gestureDirection = ScrollDirection.none
    private var awaitingPostIdleBottomSettle = false
    private var isProgrammaticScroll = false
    private var selectedMessages: Set<String> = []

    public init() {}

    /// Any older notification target that has not yet executed its first scroll pass (deferred while inactive,
    /// or scheduled and still awaiting pass 0).
    public var pendingOlderFocus: FocusTarget? {
        switch olderFocus {
        case .none:
            return nil
        case .deferred(let target):
            return target
        case .scheduled(let target, appliedFirstPass: false):
            return target
        case .scheduled(_, appliedFirstPass: true):
            return nil
        }
    }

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
            awaitingPostIdleBottomSettle = false
            gesture = .touch
            gestureDirection = .none
            olderFocus = .none
        case .dragging:
            isProgrammaticScroll = false
            awaitingPostIdleBottomSettle = false
            if gesture != .dragging {
                gestureDirection = .none
            }
            gesture = .dragging
            olderFocus = .none
        case .coasting:
            if isProgrammaticScroll {
                isProgrammaticScroll = false
                gesture = .none
                gestureDirection = .none
                awaitingPostIdleBottomSettle = false
            } else {
                // A fast flick can enter .coasting from .tracking or .idle without a separate .dragging phase.
                awaitingPostIdleBottomSettle = false
                if gesture != .dragging && gesture != .coasting {
                    gestureDirection = .none
                }
                gesture = .coasting
                olderFocus = .none
            }
        case .programmatic:
            isProgrammaticScroll = true
            gesture = .none
            gestureDirection = .none
            awaitingPostIdleBottomSettle = false
        case .idle:
            let hadScroll = gesture == .dragging || gesture == .coasting
            let hadGesture = gesture != .none
            let maySettleDownward = hadScroll && gestureDirection != .up
            gesture = .none
            gestureDirection = .none
            isProgrammaticScroll = false
            if maySettleDownward, let viewport = lastViewport, viewport.isAtBottom {
                isFollowing = true
                hasNewMessages = false
                awaitingPostIdleBottomSettle = false
            } else if shouldFollow {
                hasNewMessages = false
                awaitingPostIdleBottomSettle = false
            } else {
                // If SwiftUI delivers .idle one tick before the final settled downward geometry frame,
                // allow only the very next non-programmatic, non-shrinking downward frame to resume follow.
                awaitingPostIdleBottomSettle = maySettleDownward
            }
            return shouldFollow && (hadGesture || needsBottomAlignment)
        }
        return false
    }

    public mutating func viewportChanged(from old: Viewport, to new: Viewport) -> Bool {
        lastViewport = new
        let movedUp = new.visibleOffset < old.visibleOffset
        let movedDown = new.visibleOffset > old.visibleOffset
        let isBottomShrinkClamp = new.bottom < old.bottom && old.isAtBottom && new.isAtBottom
        if gesture == .touch || gesture == .dragging || gesture == .coasting {
            awaitingPostIdleBottomSettle = false
            if movedDown {
                if gesture == .touch {
                    gesture = .dragging
                }
                gestureDirection = .down
                if new.isAtBottom {
                    isFollowing = true
                    hasNewMessages = false
                }
            } else if movedUp && !isBottomShrinkClamp {
                // Only treat an upward offset delta as rubber-band bounce when bottom actually grew during late
                // LazyVStack/UITextView reflow and offset stayed near the prior bottom; constant-bottom reversals
                // (even within bottomTolerance or starting in .coasting) must switch direction to .up.
                let isBottomBounceDuringGrowth = new.bottom > old.bottom
                    && new.offset >= old.bottom - Self.followAlignmentTolerance
                    && (old.offset > old.bottom || (gesture == .coasting && gestureDirection == .down))
                if !isBottomBounceDuringGrowth {
                    if gesture == .touch {
                        gesture = .dragging
                    }
                    gestureDirection = .up
                    if !new.isAtBottom {
                        isFollowing = false
                    }
                }
            } else if gesture != .touch && new.isAtBottom && new.bottom >= old.bottom && gestureDirection == .down {
                isFollowing = true
                hasNewMessages = false
            }
        } else if awaitingPostIdleBottomSettle {
            awaitingPostIdleBottomSettle = false
            if !isProgrammaticScroll && new.bottom >= old.bottom && movedDown && new.isAtBottom {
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
        gestureDirection = .none
        awaitingPostIdleBottomSettle = false
        isProgrammaticScroll = false
        hasNewMessages = false
        olderFocus = .none
        selectedMessages.removeAll()
    }

    public mutating func jumpedToLatest() {
        messageSent()
    }

    public mutating func notificationMessageOpened() {
        isFollowing = false
        gesture = .none
        gestureDirection = .none
        awaitingPostIdleBottomSettle = false
        isProgrammaticScroll = false
        hasNewMessages = true
        selectedMessages.removeAll()
    }

    /// Resolves an explicit reply target (notification or shortcut) against live scene activity, enabled state, and
    /// CarPlay ownership. Every target, the newest row included, is scrolled to the start of its own row and leaves
    /// ordinary following off, so an answer is read from its first line; Jump to latest and a manual return to the
    /// bottom resume following. Targets requested while inactive are deferred once; targets requested while active
    /// enter the scheduled-unapplied state until pass 0 executes. (The "older focus" names below cover every
    /// explicit target.)
    @discardableResult
    public mutating func requestFocus(
        _ target: FocusTarget?,
        isSceneActive: Bool,
        isEnabled: Bool = true,
        followsCarPlayVoice: Bool
    ) -> FocusAction {
        self.isSceneActive = isSceneActive
        self.isEnabled = isEnabled
        self.followsCarPlayVoice = followsCarPlayVoice
        guard isEnabled, !followsCarPlayVoice else {
            olderFocus = .none
            return .none
        }
        guard let target else {
            olderFocus = .none
            return .none
        }
        notificationMessageOpened()
        if isSceneActive {
            olderFocus = .scheduled(target, appliedFirstPass: false)
            return .scrollToOlder(target)
        }
        olderFocus = .deferred(target)
        return .none
    }

    /// Handles live scene transitions. Deactivating before pass 0 re-defers the unapplied older target;
    /// deactivating after pass 0 ran clears it so future foregrounds never replay. Activating consumes any
    /// deferred target once.
    @discardableResult
    public mutating func scenePhaseChanged(
        isActive: Bool,
        isEnabled: Bool = true,
        followsCarPlayVoice: Bool
    ) -> FocusAction {
        self.isSceneActive = isActive
        self.isEnabled = isEnabled
        self.followsCarPlayVoice = followsCarPlayVoice
        guard isActive else {
            switch olderFocus {
            case .scheduled(let target, appliedFirstPass: false), .deferred(let target):
                olderFocus = (isEnabled && !followsCarPlayVoice && !isFollowing && gesture == .none)
                    ? .deferred(target)
                    : .none
            case .scheduled(_, appliedFirstPass: true), .none:
                olderFocus = .none
            }
            return .none
        }
        guard isEnabled else {
            olderFocus = .none
            return .none
        }
        if followsCarPlayVoice {
            olderFocus = .none
            return .followLatest
        }
        if case .deferred(let target) = olderFocus {
            olderFocus = .scheduled(target, appliedFirstPass: false)
            return .scrollToOlder(target)
        }
        return shouldFollow ? .followLatest : .none
    }

    /// Handles live `isEnabled` changes. Disabling cancels any pending or in-flight older focus; re-enabling
    /// resets follow state cleanly without replaying an obsolete target.
    @discardableResult
    public mutating func enabledChanged(
        isEnabled: Bool,
        isSceneActive: Bool,
        followsCarPlayVoice: Bool
    ) -> FocusAction {
        if !isEnabled {
            self.isEnabled = false
            self.isSceneActive = isSceneActive
            self.followsCarPlayVoice = followsCarPlayVoice
            olderFocus = .none
            return .none
        }
        self = ChatFollowState()
        self.isSceneActive = isSceneActive
        self.followsCarPlayVoice = followsCarPlayVoice
        return isSceneActive ? .followLatest : .none
    }

    /// Handles live CarPlay voice ownership changes. Entering CarPlay cancels any pending/in-flight older focus
    /// and resumes following the latest row.
    @discardableResult
    public mutating func carPlayVoiceChanged(
        isActive: Bool,
        isSceneActive: Bool,
        isEnabled: Bool
    ) -> FocusAction {
        self.followsCarPlayVoice = isActive
        self.isSceneActive = isSceneActive
        self.isEnabled = isEnabled
        guard isActive else { return .none }
        jumpedToLatest()
        return (isEnabled && isSceneActive) ? .followLatest : .none
    }

    /// Validates an in-flight older focus scroll pass against live state immediately before scrolling.
    /// Rejects stale, superseded, disabled, inactive, CarPlay, or user-interrupted tasks and records that
    /// pass 0 has executed so future foreground transitions cannot replay it.
    public mutating func beginOlderFocusPass(for target: FocusTarget) -> Bool {
        guard isSceneActive, isEnabled, !followsCarPlayVoice, !isFollowing, gesture == .none else {
            return false
        }
        guard case .scheduled(let current, _) = olderFocus, current == target else {
            return false
        }
        olderFocus = .scheduled(target, appliedFirstPass: true)
        return true
    }

    /// Clears a completed focus task without disturbing a newer superseding target. Following stays off: the reader
    /// resumes it by scrolling to the bottom or with Jump to latest.
    public mutating func finishOlderFocus(for target: FocusTarget) {
        if case .scheduled(let current, _) = olderFocus, current == target {
            olderFocus = .none
        }
    }

    /// Clears any scheduled or deferred older focus when the transcript disappears.
    public mutating func cancelOlderFocus() {
        olderFocus = .none
    }

    /// Prepending earlier history keeps the reader anchored to their current row instead of pulling back to bottom.
    public mutating func olderMessagesPrepended() {
        isFollowing = false
        gesture = .none
        gestureDirection = .none
        awaitingPostIdleBottomSettle = false
        isProgrammaticScroll = false
        olderFocus = .none
    }

    /// A rebuilt transcript returns to the reader's earlier place: ordinary following stays off until they go back down.
    public mutating func readingPlaceRestored() {
        olderMessagesPrepended()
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

    /// What the screen draws from the follow state. Everything else, the exact viewport included, only steers it.
    public struct Presentation: Equatable, Sendable {
        public let isFollowing: Bool
        public let showsJumpToLatest: Bool
    }

    public var presentation: Presentation {
        Presentation(isFollowing: isFollowing, showsJumpToLatest: shouldShowJumpToLatest)
    }
}

/// Holds the follow state outside SwiftUI's observation: a scroll frame records its exact viewport here without
/// invalidating a view, and each change says only when what the screen draws is now different (#2858).
@MainActor
public final class ChatFollowStore {
    public private(set) var state = ChatFollowState()
    /// The newest measured viewport, kept also after the state is reset.
    public private(set) var latestViewport: ChatFollowState.Viewport?
    /// Bounds the alignments one unchanged bottom can ask for.
    public var alignmentRetries = 0
    private var lastAlignedBottom: Double?
    private var presented = ChatFollowState().presentation

    public init() {}

    /// Applies a change and returns the new presentation only when it differs from the one shown.
    @discardableResult
    public func apply<Result>(
        _ change: (inout ChatFollowState) -> Result
    ) -> (result: Result, changed: ChatFollowState.Presentation?) {
        let result = change(&state)
        let next = state.presentation
        guard next != presented else { return (result, nil) }
        presented = next
        return (result, next)
    }

    /// One scroll geometry frame. `align` asks the screen to bring the latest line back to the bottom.
    public func viewportChanged(
        from old: ChatFollowState.Viewport, to new: ChatFollowState.Viewport, followsCarPlayVoice: Bool
    ) -> (align: Bool, changed: ChatFollowState.Presentation?) {
        latestViewport = new
        if new.distanceFromBottom <= ChatFollowState.followAlignmentTolerance
            || abs(new.bottom - (lastAlignedBottom ?? -.infinity)) > 0.5 {
            alignmentRetries = 0
        }
        let (needsScroll, changed) = apply { $0.viewportChanged(from: old, to: new) }
        let wantsCarPlayScroll = followsCarPlayVoice && new.distanceFromBottom > ChatFollowState.followAlignmentTolerance
        guard needsScroll || wantsCarPlayScroll, alignmentRetries < 3 else { return (false, changed) }
        alignmentRetries += 1
        lastAlignedBottom = new.bottom
        return (true, changed)
    }
}
