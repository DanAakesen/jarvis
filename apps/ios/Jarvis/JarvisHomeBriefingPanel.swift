import JarvisCore
import SwiftUI
import UIKit.UIGestureRecognizerSubclass

/// The Home briefing card on Home: the same messages, in the same order, that the Windows Home and the Lock Screen
/// widget show. Dan swipes between them and presses the eye on the one he has seen; nothing turns or is marked on its
/// own. It draws what `JarvisHomeBriefingStore` holds and never asks for a new briefing: paging is local, and the seen
/// receipt is the one write.
struct JarvisHomeBriefingPanel: View {
    let store: JarvisHomeBriefingStore
    let language: JarvisAppLanguage
    let onRetry: () -> Void
    let onContinueInChat: (JarvisHomeBriefingItem) -> Void

    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.scenePhase) private var scenePhase
    @State private var page: String?
    @State private var pagePhase = ScrollPhase.idle
    @State private var hasLeft = false

    private func copy(_ key: JarvisTodayLocalizationKey) -> String {
        JarvisTodayLocalization.string(key, language: language)
    }

    /// The card has no title and no header row: the message starts at the top left and the eye lies over the top right
    /// corner, with the text wrapping around it and then using the full width. The notice sits under the message, so
    /// nothing but the message's own first lines is ever beside the eye. There is a footer only with a message to
    /// continue.
    var body: some View {
        // One container, so the panel with and without its footer is one view to the modifiers below.
        VStack(spacing: 0) {
            if store.phase == .ready {
                JarvisPanel(accessory: { EmptyView() }, content: { card.jarvisTypeBoundary() }, foot: {
                    Spacer(minLength: 0)
                    if let item = store.selected {
                        JarvisLabelledButton(
                            title: copy(.briefingContinueChat), systemImage: "bubble.left",
                            identifier: "today.briefing.chat", isDisabled: !store.canFollowUp(item), isCompact: true
                        ) { continueInChat(item) }
                    }
                })
            } else {
                JarvisPanel { card.jarvisTypeBoundary() }
            }
        }
        .overlay(alignment: .topTrailing) { overlayEye }
        // A finger on the card (reading, swiping or pressing) keeps a late read from moving it.
        .gesture(JarvisTouchObserver { if $0 { store.readerHolds() } })
        .task { await store.beginVisit() }
        .onChange(of: scenePhase) { _, phase in
            switch phase {
            case .active:
                store.expire()
                if hasLeft {
                    hasLeft = false
                    Task { await store.beginVisit() }
                }
            case .background:
                hasLeft = true
                settleSeen()
            default:
                break
            }
        }
        .onDisappear { settleSeen() }
        .accessibilityElement(children: .contain)
        .accessibilityLabel(copy(.panelBriefing))
        .accessibilityIdentifier("today.panel")
    }

    @ViewBuilder private var card: some View {
        content
        if let notice = store.notice {
            JarvisStatusBanner(
                systemImage: "info.circle", title: noticeText(notice), isBad: notice == .saveFailed || notice == .busy,
                actionTitle: copy(.gotIt), action: { store.clearNotice() }
            )
            .accessibilityIdentifier("today.briefing.notice")
        }
    }

    // MARK: Seen

    /// Leaving the card: a receipt may have changed the server's order, so it is read now, while nothing is on screen,
    /// and the next visit and the Lock Screen start from it. Leaving marks nothing.
    private func settleSeen() {
        let store = store
        var lease = UIBackgroundTaskIdentifier.invalid
        lease = UIApplication.shared.beginBackgroundTask(withName: "Home briefing seen") {
            UIApplication.shared.endBackgroundTask(lease)
            lease = .invalid
        }
        Task { @MainActor in
            await store.refreshAfterSeen()
            if lease != .invalid { UIApplication.shared.endBackgroundTask(lease) }
            lease = .invalid
        }
    }

    // MARK: States

    @ViewBuilder private var content: some View {
        switch store.phase {
        case .ready:
            if let item = store.selected { message(item) }
        case .loading:
            VStack(alignment: .leading, spacing: theme.spacing.small) {
                JarvisSkeletonLine(width: nil)
                JarvisSkeletonLine(width: nil)
            }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(copy(.loading))
            .accessibilityIdentifier("today.briefing.loading")
        case .empty:
            JarvisEmptyState(title: copy(.briefingEmpty), message: copy(.briefingEmptyMessage), isPadded: false)
                .accessibilityIdentifier("today.briefing.empty")
        case .unconfirmed:
            JarvisEmptyState(
                title: copy(.briefingUnconfirmed), message: copy(store.isHeld ? .briefingWait : .briefingUnconfirmedMessage),
                actionTitle: copy(.retry), action: onRetry, isActionDisabled: store.isHeld || store.isLoading,
                isPadded: false
            )
            .accessibilityIdentifier("today.briefing.unconfirmed")
        case .unavailable:
            JarvisEmptyState(title: copy(.briefingUnavailable), message: copy(.briefingUnavailableMessage), isPadded: false)
                .accessibilityIdentifier("today.briefing.unavailable")
        case .failed(.olderServer):
            JarvisEmptyState(title: copy(.briefingOldServer), message: copy(.briefingOldServerMessage), isPadded: false)
                .accessibilityIdentifier("today.briefing.oldServer")
        case .failed(let failure):
            let offline = failure == .offline
            JarvisFailureNotice(
                title: copy(offline ? .briefingOffline : .briefingReadFailed),
                message: store.isHeld ? copy(.briefingWait) : copy(offline ? .briefingOfflineMessage : .briefingReadFailedMessage),
                actionTitle: copy(.retry), action: onRetry, isActionDisabled: store.isHeld || store.isLoading,
                isPadded: false
            )
            .accessibilityIdentifier("today.briefing.failed")
        }
    }

    /// Messages that are older than the last attempt say so, so they never read as fresh. The line sits under the
    /// message at full width, where it wraps and never runs under the eye.
    @ViewBuilder private var issue: some View {
        if store.isShowingOldItems {
            JarvisFreshness(
                state: .stale,
                text: copy(store.failure == .offline ? .briefingStaleOffline : .briefingStaleError)
            )
            .frame(maxWidth: .infinity, alignment: .leading)
            .accessibilityIdentifier("today.briefing.issue")
        }
    }

    /// The eye lies over the card's top right corner, so a single message needs no row of its own. At accessibility
    /// text sizes it moves under the message and the text keeps the full width.
    private var showsOverlay: Bool { !typeSize.isAccessibilitySize && store.canMarkSeen }

    @ViewBuilder private var overlayEye: some View {
        if showsOverlay, case .ready = store.phase, let item = store.selected {
            eye(item)
                .padding(.top, overlayInset)
                .padding(.trailing, overlayInset)
        }
    }

    /// An icon button's 44 pt hit area reaches past its glyph, so the overlay sits that far into the card's own
    /// padding: the glyph then ends on the text's right edge and its top on the first line's top.
    private var overlayInset: CGFloat {
        max(0, theme.spacing.large - (JarvisControlMetrics.iconButtonDiameter - JarvisControlMetrics.iconButtonGlyph) / 2)
    }

    /// The rectangle of the eye's hit area in the text's coordinates (the text starts one padding in from the card's
    /// top and right), so the message keeps the full 44 pt tap target clear.
    private var corner: JarvisCornerFlow.Corner {
        guard showsOverlay else { return .none }
        let side = Double(JarvisControlMetrics.iconButtonDiameter + overlayInset - theme.spacing.large)
        return JarvisCornerFlow.Corner(width: side, height: side)
    }

    /// The one control on a message: Dan says he has seen it. It is filled only once the server has confirmed it.
    private func eye(_ item: JarvisHomeBriefingItem) -> some View {
        let state = store.seenState(of: item.ref)
        let title: JarvisTodayLocalizationKey
        let image: String
        switch state {
        case .unseen: (title, image) = (.briefingMarkSeen, "eye")
        case .saving: (title, image) = (.briefingMarkingSeen, "eye")
        case .seen: (title, image) = (.briefingSeen, "eye.fill")
        case .failed: (title, image) = (.briefingSeenRetry, "eye.trianglebadge.exclamationmark")
        }
        return JarvisIconButton(
            title: copy(title), systemImage: image, identifier: "today.briefing.seen",
            isBusy: state == .saving, isSelected: state == .seen, showsBackground: false
        ) { store.markSeen(item.ref) }
    }

    // MARK: Message

    private func message(_ item: JarvisHomeBriefingItem) -> some View {
        VStack(alignment: .leading, spacing: theme.spacing.small) {
            VStack(alignment: .leading, spacing: theme.spacing.small) {
                pages(item)
                footer(item)
            }
            .jarvisStale(store.isShowingOldItems)
            issue
        }
    }

    /// Dan swipes between the messages. All pages are laid out, so the card keeps the height of the longest and never
    /// jumps. Only the shown page is offered to assistive technology, which pages with the buttons, the position or a
    /// scroll.
    private func pages(_ item: JarvisHomeBriefingItem) -> some View {
        ScrollView(.horizontal) {
            HStack(alignment: .top, spacing: 0) {
                ForEach(store.items, id: \.id) { message in
                    let isShown = message.id == item.id
                    text(message, identifier: isShown ? "today.briefing.item" : "")
                        .containerRelativeFrame(.horizontal)
                        .accessibilityHidden(!isShown)
                }
            }
            .scrollTargetLayout()
        }
        .fixedSize(horizontal: false, vertical: true)
        .scrollTargetBehavior(.paging)
        .scrollIndicators(.hidden)
        .scrollDisabled(store.items.count < 2)
        .scrollPosition(id: $page)
        .jarvisMotion(.base, value: page)
        .onScrollPhaseChange { old, phase in
            pagePhase = phase
            guard phase == .idle else { return }
            // A swipe that has come to rest names the message; anything else returns to the selected one.
            store.pageShown(page, byReader: old == .interacting || old == .decelerating)
            page = store.selectedID
        }
        .onChange(of: page) { _, id in
            if pagePhase == .interacting || pagePhase == .decelerating {
                store.pageShown(id, byReader: true)
            } else if pagePhase == .idle, id != store.selectedID {
                page = store.selectedID
            }
        }
        .onChange(of: store.selectedID, initial: true) { _, id in page = id }
        .accessibilityScrollAction { edge in
            if edge == .leading { store.step(-1) } else if edge == .trailing { store.step(1) }
        }
    }

    private func text(_ item: JarvisHomeBriefingItem, identifier: String) -> some View {
        let runs = JarvisHomeBriefingSelection.accents(for: item)
        return JarvisCornerText(
            paragraphs: [
                .init(role: .heading, color: design.palette.ink, runs: runs.headline.map(cornerRun)),
                .init(role: .body, color: design.palette.inkMuted, runs: runs.body.map(cornerRun)),
            ],
            accent: design.palette.accentInk, corner: corner, paragraphSpacing: theme.spacing.xSmall,
            label: [runs.headline, runs.body].map { $0.map(\.text).joined() }.filter { !$0.isEmpty }
                .joined(separator: ", "),
            identifier: identifier
        )
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func cornerRun(_ run: JarvisHomeBriefingSelection.Run) -> JarvisCornerText.Run {
        .init(text: run.text, isAccent: run.isAccent)
    }

    /// Paging is shown only for more than one message, in its own compact row under the text. At accessibility text
    /// sizes the eye joins it there. The row starts where the icon button's glyph, not its 44 pt hit area, meets the
    /// text edge, so its first button lines up with the message above it.
    @ViewBuilder
    private func footer(_ item: JarvisHomeBriefingItem) -> some View {
        let stacked = typeSize.isAccessibilitySize && store.canMarkSeen
        if store.items.count > 1 || stacked {
            VStack(alignment: .leading, spacing: theme.spacing.xSmall) {
                if store.items.count > 1 { stepping }
                if stacked { eye(item) }
            }
            .padding(.leading, -(JarvisControlMetrics.iconButtonDiameter - JarvisControlMetrics.iconButtonGlyph) / 2)
        }
    }

    private var stepping: some View {
        HStack(spacing: theme.spacing.xSmall) {
            JarvisIconButton(
                title: copy(.briefingPrevious), systemImage: "chevron.left", identifier: "today.briefing.previous",
                showsBackground: false
            ) { store.step(-1) }
            Text(JarvisTodayLocalization.string(
                .briefingPosition, String(store.selectedIndex + 1), String(store.items.count), language: language
            ))
            .jarvisType(.bodySmall)
            .foregroundStyle(design.palette.inkMuted)
            .monospacedDigit()
            .accessibilityAdjustableAction { direction in store.step(direction == .increment ? 1 : -1) }
            .accessibilityIdentifier("today.briefing.position")
            JarvisIconButton(
                title: copy(.briefingNext), systemImage: "chevron.right", identifier: "today.briefing.next",
                showsBackground: false
            ) { store.step(1) }
        }
    }

    private func continueInChat(_ item: JarvisHomeBriefingItem) {
        guard store.canFollowUp(item) else { return }
        onContinueInChat(item)
    }

    private func noticeText(_ notice: JarvisHomeBriefingStore.Notice) -> String {
        switch notice {
        case .changed: copy(.briefingNoticeChanged)
        case .saveFailed: copy(.briefingNoticeSaveFailed)
        case .busy: copy(.briefingNoticeBusy)
        case .latest: copy(.briefingNoticeLatest)
        case .gone: copy(.briefingNoticeGone)
        }
    }
}

/// Reports whether a finger is on the view and never claims the touch, so buttons and scrolling work as before.
private struct JarvisTouchObserver: UIGestureRecognizerRepresentable {
    let onChange: @MainActor (Bool) -> Void

    final class Recognizer: UIGestureRecognizer {
        var onChange: (@MainActor (Bool) -> Void)?

        override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) { onChange?(true) }
        override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent) { finishIfLifted(event) }
        override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent) { finishIfLifted(event) }

        private func finishIfLifted(_ event: UIEvent) {
            let touches = event.touches(for: self) ?? []
            if touches.allSatisfy({ $0.phase == .ended || $0.phase == .cancelled }) { state = .failed }
        }

        override func reset() {
            super.reset()
            onChange?(false)
        }

        override func canPrevent(_ other: UIGestureRecognizer) -> Bool { false }
        override func canBePrevented(by other: UIGestureRecognizer) -> Bool { false }
    }

    func makeUIGestureRecognizer(context: Context) -> Recognizer {
        let recognizer = Recognizer(target: nil, action: nil)
        recognizer.cancelsTouchesInView = false
        recognizer.delaysTouchesEnded = false
        recognizer.onChange = onChange
        return recognizer
    }

    func updateUIGestureRecognizer(_ recognizer: Recognizer, context: Context) {
        recognizer.onChange = onChange
    }
}
