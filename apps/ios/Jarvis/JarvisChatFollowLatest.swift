import JarvisCore
import SwiftUI

private struct ChatSelectionChangedKey: EnvironmentKey {
    static let defaultValue: (String, Bool) -> Void = { _, _ in }
}

extension EnvironmentValues {
    var chatSelectionChanged: (String, Bool) -> Void {
        get { self[ChatSelectionChangedKey.self] }
        set { self[ChatSelectionChangedKey.self] = newValue }
    }
}

struct JarvisChatFollowContent: Equatable {
    let historyRevision: Int
    let isSending: Bool
    let acknowledgment: String
    let progressUpdates: [String]
    let streamingText: String
    let tools: [ChatToolActivity]
    let isReconnecting: Bool
    let errors: [String?]
}

/// Non-message layout changes (expanding/collapsing tool trees, chart data tables, Now bar, composer dock) that must
/// keep the latest line clear when already pinned without creating a false unread badge when reading older messages.
struct JarvisChatFollowLayout: Equatable {
    let inspectedTurn: String?
    let expandedBlockDataIDs: Set<String>
    let selectedTimestampID: String?
    /// Nil while no Now bar is docked.
    let nowBarTitle: String?
    let pendingAttachmentCount: Int
    let composerFocused: Bool
}

extension ChatFollowState.Phase {
    init(_ phase: ScrollPhase) {
        switch phase {
        case .tracking: self = .tracking
        case .interacting: self = .dragging
        case .decelerating: self = .coasting
        case .animating: self = .programmatic
        case .idle: self = .idle
        @unknown default: self = .programmatic
        }
    }
}

extension ChatFollowState.Viewport {
    init(_ geometry: ScrollGeometry) {
        self.init(
            contentOffsetY: Double(geometry.contentOffset.y),
            contentSizeHeight: Double(geometry.contentSize.height),
            topInset: Double(geometry.contentInsets.top),
            bottomInset: Double(geometry.contentInsets.bottom),
            containerHeight: Double(geometry.containerSize.height),
            visibleOriginY: Double(geometry.visibleRect.minY),
            visibleHeight: Double(geometry.visibleRect.height)
        )
    }
}

/// Keep the transcript at the measured effective bottom after content or layout changes, except while the owner is
/// reading history or inspecting a notification target.
struct JarvisChatFollowLatest: ViewModifier {
    static let bottomAnchorID = "chat.bottomAnchor"

    let proxy: ScrollViewProxy
    let contentState: JarvisChatFollowContent
    var layoutState: JarvisChatFollowLayout?
    let sendRevision: Int
    /// Counts each time the keyboard opens, so the transcript scrolls to the latest message above it.
    var keyboardRevision = 0
    let jumpToLatestTitle: String
    var isEnabled = true
    var windowIsExpanded = false
    var focusRequest: JarvisChatFocusRequest?
    var prependAnchor: JarvisChatPrependAnchor?
    var followsCarPlayVoice = false
    @Binding var readingHistory: Bool
    /// Reading away from the latest message, so Chat's header docks its orb.
    @Binding var awayFromLatest: Bool
    /// True once the messages are taller than the space under the header row, so reading can move away from the latest.
    @Binding var overflows: Bool
    let headerRowHeight: CGFloat
    /// Type-erased page header attached directly to the transcript `ScrollView` so iOS 26's
    /// `.safeAreaBar(edge: .top)` applies its resting top content inset and does not swallow
    /// touches on top-of-transcript controls such as "Load earlier messages" (#91).
    let header: AnyView
    @Environment(\.scenePhase) private var scenePhase
    @State private var follow = ChatFollowState()
    @State private var position = ScrollPosition()
    @State private var latestViewport: ChatFollowState.Viewport?
    @State private var alignmentTask: Task<Void, Never>?
    @State private var prependTask: Task<Void, Never>?
    @State private var focusTask: Task<Void, Never>?
    @State private var alignmentRetries = 0
    @State private var lastAlignedBottom: Double?
    /// How far the messages are taller than the space under the header row.
    @State private var excess: CGFloat?

    func body(content: Content) -> some View {
        content
            .environment(\.chatSelectionChanged) { id, selected in
                follow.selectionChanged(messageID: id, isSelected: selected)
                if !selected {
                    alignmentRetries = 0
                    scheduleFollowBottom(materialize: false)
                }
            }
            .scrollPosition($position)
            .defaultScrollAnchor(isEnabled && focusRequest == nil ? .bottom : nil, for: .initialOffset)
            .onScrollPhaseChange { _, new in
                let phase = ChatFollowState.Phase(new)
                if phase == .tracking || phase == .dragging {
                    alignmentTask?.cancel()
                    prependTask?.cancel()
                    focusTask?.cancel()
                    alignmentRetries = 0
                }
                if follow.scrollPhaseChanged(phase) {
                    alignmentRetries = 0
                    scheduleFollowBottom(materialize: false)
                }
            }
            .onScrollGeometryChange(for: ChatFollowState.Viewport.self) { .init($0) } action: { old, new in
                latestViewport = new
                if new.distanceFromBottom <= ChatFollowState.followAlignmentTolerance
                    || abs(new.bottom - (lastAlignedBottom ?? -.infinity)) > 0.5 {
                    alignmentRetries = 0
                }
                var updated = follow
                let needsScroll = updated.viewportChanged(from: old, to: new)
                if updated != follow { follow = updated }
                let wantsCarPlayScroll = followsCarPlayVoice
                    && new.distanceFromBottom > ChatFollowState.followAlignmentTolerance
                if (needsScroll || wantsCarPlayScroll), alignmentRetries < 3 {
                    alignmentRetries += 1
                    lastAlignedBottom = new.bottom
                    scheduleFollowBottom(materialize: false)
                }
            }
            // Chat's header draws its own soft backdrop, which follows the stage; the system's edge effect would
            // blur its own fixed band over the transcript as well (#2858).
            .scrollEdgeEffectHidden(true, for: .top)
            .jarvisPageHeader(erased: header)
            // Messages and composer only, never the header's own room, so that room cannot feed back into this.
            .onScrollGeometryChange(for: CGFloat.self) { [headerRowHeight] geometry in
                geometry.visibleRect.height > 0 ? geometry.contentSize.height
                    - (geometry.visibleRect.height - geometry.contentInsets.bottom - headerRowHeight) : 0
            } action: { _, value in
                let isFirst = excess == nil
                excess = value
                // The room only changes while following, so nothing moves under Dan while he reads.
                if isFirst || follow.isFollowing { overflows = value > 0 }
            }
            .onChange(of: follow.isFollowing) { _, follows in
                readingHistory = !follows
                if follows, let excess { overflows = excess > 0 }
            }
            .onChange(of: follow.shouldShowJumpToLatest) { _, away in awayFromLatest = away }
            .onChange(of: followsCarPlayVoice, initial: true) { _, active in
                if active {
                    focusTask?.cancel()
                    alignmentRetries = 0
                }
                if follow.carPlayVoiceChanged(
                    isActive: active,
                    isSceneActive: scenePhase == .active,
                    isEnabled: isEnabled
                ) == .followLatest {
                    scheduleFollowBottom(materialize: true)
                }
            }
            .onChange(of: scenePhase) { _, phase in
                alignmentRetries = 0
                if phase != .active {
                    alignmentTask?.cancel()
                    prependTask?.cancel()
                    focusTask?.cancel()
                }
                switch follow.scenePhaseChanged(
                    isActive: phase == .active,
                    isEnabled: isEnabled,
                    followsCarPlayVoice: followsCarPlayVoice
                ) {
                case .none:
                    break
                case .followLatest:
                    scheduleFollowBottom(materialize: latestViewport == nil)
                case .scrollToOlder(let target):
                    scheduleOlderFocus(target)
                }
            }
            .onChange(of: contentState) { _, _ in
                alignmentRetries = 0
                if follow.messageArrived() || followsCarPlayVoice {
                    scheduleFollowBottom(materialize: true)
                }
            }
            .onChange(of: layoutState) { _, _ in
                alignmentRetries = 0
                if follow.shouldFollow || followsCarPlayVoice {
                    scheduleFollowBottom(materialize: false)
                }
            }
            .onChange(of: sendRevision) { _, _ in
                focusTask?.cancel()
                alignmentRetries = 0
                follow.messageSent()
                scheduleFollowBottom(materialize: true)
            }
            .onChange(of: keyboardRevision) { _, _ in
                focusTask?.cancel()
                alignmentRetries = 0
                follow.keyboardOpened()
                scheduleFollowBottom(materialize: false)
            }
            .onChange(of: isEnabled) { _, enabled in
                alignmentTask?.cancel()
                prependTask?.cancel()
                focusTask?.cancel()
                alignmentRetries = 0
                if follow.enabledChanged(
                    isEnabled: enabled,
                    isSceneActive: scenePhase == .active,
                    followsCarPlayVoice: followsCarPlayVoice
                ) == .followLatest {
                    scheduleFollowBottom(materialize: true)
                }
            }
            .onChange(of: focusRequest, initial: true) { _, request in
                handleFocusRequest(request)
            }
            .onChange(of: prependAnchor) { _, anchor in
                guard let anchor else { return }
                alignmentTask?.cancel()
                prependTask?.cancel()
                focusTask?.cancel()
                follow.olderMessagesPrepended()
                scrollToPrependAnchor(anchor.messageID)
                prependTask = Task { @MainActor in
                    await Task.yield()
                    guard !Task.isCancelled, follow.isEnabled, follow.isSceneActive, !follow.shouldFollow else { return }
                    scrollToPrependAnchor(anchor.messageID)
                }
            }
            .onDisappear {
                alignmentTask?.cancel()
                prependTask?.cancel()
                focusTask?.cancel()
                follow.cancelOlderFocus()
            }
            .overlay(alignment: .bottomTrailing) {
                if isEnabled && !followsCarPlayVoice && (readingHistory || follow.shouldShowJumpToLatest) {
                    JarvisLabelledButton(
                        title: jumpToLatestTitle, systemImage: "arrow.down",
                        identifier: "chat.jumpToLatest", isCompact: true
                    ) {
                        focusTask?.cancel()
                        alignmentRetries = 0
                        follow.jumpedToLatest()
                        scheduleFollowBottom(materialize: true)
                    }
                    .jarvisPadding(.trailing, .large)
                    .jarvisPadding(.bottom, .medium)
                }
            }
    }

    private func handleFocusRequest(_ request: JarvisChatFocusRequest?) {
        focusTask?.cancel()
        if request != nil && isEnabled && !followsCarPlayVoice {
            alignmentTask?.cancel()
            prependTask?.cancel()
        }
        let target = request.map { ChatFollowState.FocusTarget(revision: $0.revision, messageID: $0.messageID) }
        switch follow.requestFocus(
            target,
            isSceneActive: scenePhase == .active,
            isEnabled: isEnabled,
            followsCarPlayVoice: followsCarPlayVoice
        ) {
        case .none:
            break
        case .followLatest:
            alignmentRetries = 0
            scheduleFollowBottom(materialize: true)
        case .scrollToOlder(let olderTarget):
            scheduleOlderFocus(olderTarget)
        }
    }

    private func scheduleOlderFocus(_ target: ChatFollowState.FocusTarget) {
        alignmentTask?.cancel()
        prependTask?.cancel()
        focusTask?.cancel()
        // Run two layout passes so LazyVStack finishes measuring target row heights after cold mount
        // or cross-page loads instead of settling at an estimated offset. The target row's top is pinned
        // to the top edge, so a tall answer opens at its start and short ones sit where they always did.
        // Check live @State `follow` on every pass instead of captured modifier values so deactivation,
        // disabling, supersession, manual scrolling, or CarPlay always stop a stale task immediately.
        focusTask = Task { @MainActor in
            for _ in 0..<2 {
                await Task.yield()
                guard !Task.isCancelled, follow.beginOlderFocusPass(for: target) else { return }
                var transaction = Transaction(animation: nil)
                transaction.disablesAnimations = true
                withTransaction(transaction) {
                    proxy.scrollTo(target.messageID, anchor: .top)
                }
            }
            if !Task.isCancelled {
                follow.finishOlderFocus(for: target)
            }
        }
    }

    private func scrollToPrependAnchor(_ messageID: String) {
        var transaction = Transaction(animation: nil)
        transaction.disablesAnimations = true
        withTransaction(transaction) {
            proxy.scrollTo(messageID, anchor: .top)
        }
    }

    private func scheduleFollowBottom(materialize: Bool) {
        guard canFollowBottom else { return }
        applyFollowBottom(materialize: materialize)
        // Yield once so LazyVStack and bottom safeAreaInset changes (Now bar, composer, keyboard, charts, images)
        // finish laying out and report their measured effective bottom without any timer guessing.
        alignmentTask?.cancel()
        alignmentTask = Task { @MainActor in
            await Task.yield()
            guard !Task.isCancelled, canFollowBottom else { return }
            if let viewport = latestViewport,
               viewport.distanceFromBottom > ChatFollowState.followAlignmentTolerance {
                applyFollowBottom(materialize: materialize)
            } else if materialize {
                applyFollowBottom(materialize: false)
            }
        }
    }

    private var canFollowBottom: Bool {
        isEnabled && follow.isEnabled && !windowIsExpanded
            && (followsCarPlayVoice || follow.shouldFollow)
            && scenePhase == .active && follow.isSceneActive
    }

    private func applyFollowBottom(materialize: Bool) {
        var transaction = Transaction(animation: nil)
        transaction.disablesAnimations = true
        withTransaction(transaction) {
            if materialize {
                proxy.scrollTo(Self.bottomAnchorID, anchor: .bottom)
            }
            if let viewport = latestViewport {
                // Target the measured effective bottom directly so repeated follow passes after inset or visual
                // reflow never no-op the way repeated ScrollPosition.scrollTo(edge: .bottom) calls can.
                position.scrollTo(y: CGFloat(viewport.bottom))
            } else {
                position.scrollTo(edge: .bottom)
            }
        }
    }
}
