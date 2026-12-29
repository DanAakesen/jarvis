import JarvisCore
import SwiftUI

/// Where a reply reports its text selection. One instance for the transcript, so handing it down never re-evaluates
/// the replies.
@MainActor
final class ChatSelectionReporter {
    var report: @MainActor (String, Bool) -> Void = { _, _ in }
}

private struct ChatSelectionReporterKey: EnvironmentKey {
    static let defaultValue: ChatSelectionReporter? = nil
}

extension EnvironmentValues {
    var chatSelectionReporter: ChatSelectionReporter? {
        get { self[ChatSelectionReporterKey.self] }
        set { self[ChatSelectionReporterKey.self] = newValue }
    }
}

/// The follow's pending scrolls and whether the messages exceed the room, kept outside view state so changing them
/// draws nothing.
@MainActor
private final class JarvisChatFollowWork {
    var alignment: Task<Void, Never>?
    var prepend: Task<Void, Never>?
    var focus: Task<Void, Never>?
    var restore: Task<Void, Never>?
    var exceedsRoom: Bool?

    func cancel() {
        alignment?.cancel()
        prepend?.cancel()
        focus?.cancel()
        restore?.cancel()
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
    let rows: ChatRowPositions
    /// Where the reader left a kept conversation; the transcript opens there instead of at the latest message.
    var returnsTo: ChatReadingPlace?
    var onReadingPlaceChange: (ChatReadingPlace?) -> Void = { _ in }
    @Environment(\.scenePhase) private var scenePhase
    // The state and the measured viewport live in a reference SwiftUI does not observe, so a scroll frame never
    // re-evaluates the transcript; `shown` changes only when something drawn changes (#2858).
    @State private var follow = ChatFollowStore()
    @State private var shown = ChatFollowState().presentation
    @State private var work = JarvisChatFollowWork()
    @State private var position = ScrollPosition()
    @State private var selection = ChatSelectionReporter()
    @State private var selectionReleases = 0
    @State private var hasAppeared = false
    /// Hidden for the few frames a return takes to reach the earlier place, so the latest message never flashes by.
    @State private var isReturning = false

    func body(content: Content) -> some View {
        content
            .environment(\.chatSelectionReporter, selection)
            .onAppear {
                // Captures the storage only, so the reporter keeps neither an old modifier value nor itself.
                selection.report = { [follow, shown = $shown, releases = $selectionReleases] id, selected in
                    let change = follow.apply { $0.selectionChanged(messageID: id, isSelected: selected) }
                    if let changed = change.changed { shown.wrappedValue = changed }
                    if !selected { releases.wrappedValue += 1 }
                }
                returnToReadingPlace()
            }
            .opacity(isReturning || (!hasAppeared && returnsTo != nil) ? 0 : 1)
            .onChange(of: selectionReleases) { _, _ in
                follow.alignmentRetries = 0
                scheduleFollowBottom(materialize: false)
            }
            .scrollPosition($position)
            .defaultScrollAnchor(isEnabled && focusRequest == nil ? .bottom : nil, for: .initialOffset)
            .onScrollPhaseChange { _, new in
                let phase = ChatFollowState.Phase(new)
                if phase == .tracking || phase == .dragging {
                    work.cancel()
                    follow.alignmentRetries = 0
                }
                if update({ $0.scrollPhaseChanged(phase) }) {
                    follow.alignmentRetries = 0
                    scheduleFollowBottom(materialize: false)
                }
                if phase == .idle { recordReadingPlace() }
            }
            .onScrollGeometryChange(for: ChatFollowState.Viewport.self) { .init($0) } action: { old, new in
                let frame = follow.viewportChanged(from: old, to: new, followsCarPlayVoice: followsCarPlayVoice)
                if let changed = frame.changed { shown = changed }
                if frame.align { scheduleFollowBottom(materialize: false) }
                if !follow.state.isFollowing { recordReadingPlace() }
            }
            // Chat's header draws its own soft backdrop, which follows the stage; the system's edge effect would
            // blur its own fixed band over the transcript as well (#2858).
            .scrollEdgeEffectHidden(true, for: .top)
            .jarvisPageHeader(erased: header)
            // Messages and composer only, never the header's own room, so that room cannot feed back into this.
            .onScrollGeometryChange(for: Bool.self) { [headerRowHeight] geometry in
                geometry.visibleRect.height > 0 && geometry.contentSize.height
                    > geometry.visibleRect.height - geometry.contentInsets.bottom - headerRowHeight
            } action: { _, exceeds in
                let isFirst = work.exceedsRoom == nil
                work.exceedsRoom = exceeds
                // The room only changes while following, so nothing moves under Dan while he reads.
                if isFirst || follow.state.isFollowing { overflows = exceeds }
            }
            .onChange(of: shown.isFollowing) { _, follows in
                readingHistory = !follows
                if follows, let exceeds = work.exceedsRoom { overflows = exceeds }
                if follows { recordReadingPlace() }
            }
            .onChange(of: shown.showsJumpToLatest) { _, away in awayFromLatest = away }
            .onChange(of: followsCarPlayVoice, initial: true) { _, active in
                if active {
                    work.focus?.cancel()
                    follow.alignmentRetries = 0
                }
                let action = update {
                    $0.carPlayVoiceChanged(isActive: active, isSceneActive: scenePhase == .active, isEnabled: isEnabled)
                }
                if action == .followLatest { scheduleFollowBottom(materialize: true) }
            }
            .onChange(of: scenePhase) { _, phase in
                follow.alignmentRetries = 0
                if phase != .active { work.cancel() }
                let action = update {
                    $0.scenePhaseChanged(
                        isActive: phase == .active, isEnabled: isEnabled, followsCarPlayVoice: followsCarPlayVoice)
                }
                switch action {
                case .none:
                    break
                case .followLatest:
                    scheduleFollowBottom(materialize: follow.latestViewport == nil)
                case .scrollToOlder(let target):
                    scheduleOlderFocus(target)
                }
            }
            .onChange(of: contentState) { _, _ in
                follow.alignmentRetries = 0
                if update({ $0.messageArrived() }) || followsCarPlayVoice {
                    scheduleFollowBottom(materialize: true)
                }
            }
            .onChange(of: layoutState) { _, _ in
                follow.alignmentRetries = 0
                if follow.state.shouldFollow || followsCarPlayVoice {
                    scheduleFollowBottom(materialize: false)
                }
            }
            .onChange(of: sendRevision) { _, _ in
                work.focus?.cancel()
                follow.alignmentRetries = 0
                update { $0.messageSent() }
                scheduleFollowBottom(materialize: true)
            }
            .onChange(of: keyboardRevision) { _, _ in
                work.focus?.cancel()
                follow.alignmentRetries = 0
                update { $0.keyboardOpened() }
                scheduleFollowBottom(materialize: false)
            }
            .onChange(of: focusRequest, initial: true) { _, request in
                handleFocusRequest(request)
            }
            .onChange(of: prependAnchor) { _, anchor in
                guard let anchor else { return }
                work.cancel()
                update { $0.olderMessagesPrepended() }
                scrollToRow(anchor.messageID)
                work.prepend = Task { @MainActor in
                    await Task.yield()
                    let state = follow.state
                    guard !Task.isCancelled, state.isEnabled, state.isSceneActive, !state.shouldFollow else { return }
                    scrollToRow(anchor.messageID)
                }
            }
            .onDisappear {
                work.cancel()
                update { $0.cancelOlderFocus() }
            }
            .overlay(alignment: .bottomTrailing) {
                if isEnabled && !followsCarPlayVoice && (readingHistory || shown.showsJumpToLatest) {
                    JarvisLabelledButton(
                        title: jumpToLatestTitle, systemImage: "arrow.down",
                        identifier: "chat.jumpToLatest", isCompact: true
                    ) {
                        work.focus?.cancel()
                        follow.alignmentRetries = 0
                        update { $0.jumpedToLatest() }
                        scheduleFollowBottom(materialize: true)
                    }
                    .jarvisPadding(.trailing, .large)
                    .jarvisPadding(.bottom, .medium)
                }
            }
    }

    /// Every change of the follow state goes through here, so `shown` follows it.
    @discardableResult
    private func update<Result>(_ change: (inout ChatFollowState) -> Result) -> Result {
        let (result, changed) = follow.apply(change)
        if let changed { shown = changed }
        return result
    }

    private func handleFocusRequest(_ request: JarvisChatFocusRequest?) {
        work.focus?.cancel()
        if request != nil && isEnabled && !followsCarPlayVoice {
            work.alignment?.cancel()
            work.prepend?.cancel()
            work.restore?.cancel()
        }
        let target = request.map { ChatFollowState.FocusTarget(revision: $0.revision, messageID: $0.messageID) }
        let action = update {
            $0.requestFocus(
                target, isSceneActive: scenePhase == .active, isEnabled: isEnabled,
                followsCarPlayVoice: followsCarPlayVoice)
        }
        switch action {
        case .none:
            break
        case .followLatest:
            follow.alignmentRetries = 0
            scheduleFollowBottom(materialize: true)
        case .scrollToOlder(let olderTarget):
            scheduleOlderFocus(olderTarget)
        }
    }

    private func scheduleOlderFocus(_ target: ChatFollowState.FocusTarget) {
        work.cancel()
        // Run two layout passes so LazyVStack finishes measuring target row heights after cold mount
        // or cross-page loads instead of settling at an estimated offset. The target row's top is pinned
        // to the top edge, so a tall answer opens at its start and short ones sit where they always did.
        // Check live `follow` on every pass instead of captured modifier values so deactivation,
        // disabling, supersession, manual scrolling, or CarPlay always stop a stale task immediately.
        work.focus = Task { @MainActor in
            for _ in 0..<2 {
                await Task.yield()
                guard !Task.isCancelled, update({ $0.beginOlderFocusPass(for: target) }) else { return }
                var transaction = Transaction(animation: nil)
                transaction.disablesAnimations = true
                withTransaction(transaction) {
                    proxy.scrollTo(target.messageID, anchor: .top)
                }
            }
            if !Task.isCancelled {
                update { $0.finishOlderFocus(for: target) }
            }
        }
    }

    /// Nothing is recorded while returning, or the rows laid out on the way would replace the place being restored.
    private func recordReadingPlace() {
        guard hasAppeared, !isReturning, isEnabled else { return }
        if follow.state.isFollowing {
            onReadingPlaceChange(nil)
        } else if let place = rows.readingPlace {
            onReadingPlaceChange(place)
        }
    }

    private func returnToReadingPlace() {
        guard !hasAppeared else { return }
        hasAppeared = true
        guard let place = returnsTo, isEnabled, focusRequest == nil, !followsCarPlayVoice else { return }
        isReturning = true
        update { $0.readingPlaceRestored() }
        work.restore = Task { @MainActor in
            // Always shown again, also when something else cancels the return.
            defer { isReturning = false }
            // Two passes so LazyVStack measures the rows around the target, then close the remaining distance.
            for _ in 0..<2 {
                await Task.yield()
                guard !Task.isCancelled else { return }
                scrollToRow(place.messageID)
            }
            for _ in 0..<3 {
                try? await Task.sleep(for: .milliseconds(16))
                guard !Task.isCancelled, let top = rows.top(of: place.messageID),
                      let viewport = follow.latestViewport else { return }
                let distance = place.correction(currentTop: top)
                if abs(distance) <= ChatFollowState.followAlignmentTolerance { return }
                var transaction = Transaction(animation: nil)
                transaction.disablesAnimations = true
                withTransaction(transaction) { position.scrollTo(y: CGFloat(viewport.offset + distance)) }
            }
        }
    }

    private func scrollToRow(_ messageID: String) {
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
        work.alignment?.cancel()
        work.alignment = Task { @MainActor in
            await Task.yield()
            guard !Task.isCancelled, canFollowBottom else { return }
            if let viewport = follow.latestViewport,
               viewport.distanceFromBottom > ChatFollowState.followAlignmentTolerance {
                applyFollowBottom(materialize: materialize)
            } else if materialize {
                applyFollowBottom(materialize: false)
            }
        }
    }

    private var canFollowBottom: Bool {
        isEnabled && follow.state.isEnabled && !windowIsExpanded
            && (followsCarPlayVoice || follow.state.shouldFollow)
            && scenePhase == .active && follow.state.isSceneActive
    }

    private func applyFollowBottom(materialize: Bool) {
        var transaction = Transaction(animation: nil)
        transaction.disablesAnimations = true
        withTransaction(transaction) {
            if materialize {
                proxy.scrollTo(Self.bottomAnchorID, anchor: .bottom)
            }
            if let viewport = follow.latestViewport {
                // Target the measured effective bottom directly so repeated follow passes after inset or visual
                // reflow never no-op the way repeated ScrollPosition.scrollTo(edge: .bottom) calls can.
                position.scrollTo(y: CGFloat(viewport.bottom))
            } else {
                position.scrollTo(edge: .bottom)
            }
        }
    }
}
