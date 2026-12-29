import JarvisCore
import SwiftUI
import UIKit.UIGestureRecognizerSubclass

/// The Home briefing card on Home: the same message, in the same order, that the Windows Home and the Lock Screen
/// widget show. It replaces the old Today card. It draws what `JarvisHomeBriefingStore` holds and never asks for a new
/// briefing: stepping and turning between messages is local, and a vote or a dismissal is the one write.
struct JarvisHomeBriefingPanel: View {
    let store: JarvisHomeBriefingStore
    let language: JarvisAppLanguage
    /// True while something else on Home has Dan's attention (a sheet, typing, a call): the message stays.
    var holdsMessage = false
    let onRetry: () -> Void
    let openHealth: () -> Void
    let onContinueInChat: (JarvisHomeBriefingItem) -> Void

    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.accessibilityVoiceOverEnabled) private var voiceOver
    @Environment(\.accessibilitySwitchControlEnabled) private var switchControl
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.jarvisBackgroundPaused) private var backgroundPaused
    @Environment(\.jarvisComposerCovered) private var covered
    @State private var isTouched = false
    @State private var isInView = true
    @State private var hasLeft = false

    private func copy(_ key: JarvisTodayLocalizationKey) -> String {
        JarvisTodayLocalization.string(key, language: language)
    }

    // MARK: Turning

    private var motionOff: Bool { reduceMotion || theme.motion.scale <= 0 }

    /// Under VoiceOver or Switch Control a turn would move what the next double tap acts on, so it never turns there.
    private var isAssisted: Bool { voiceOver || switchControl }

    private var wantsTurns: Bool { store.wantsTurns(motionOff: motionOff) }

    private var isTurning: Bool {
        store.items.count > 1 && wantsTurns && !isAssisted && !holdsMessage && !covered && !backgroundPaused
            && scenePhase == .active && isInView && !isTouched && store.pending.isEmpty && store.notice == nil
    }

    /// Restarts the reading time whenever a hold ends or another message is shown.
    private struct Turn: Equatable {
        let isTurning: Bool
        let ref: JarvisHomeBriefingRef?
    }

    /// The card has no title and no header row: the message starts at the top left and the answer buttons lie over the
    /// top right corner, with the text wrapping around them and then using the full width. The notice sits under the
    /// message, so nothing but the message's own first lines is ever beside the buttons.
    var body: some View {
        JarvisPanel(accessory: { EmptyView() }, content: {
            content
            if let notice = store.notice {
                JarvisStatusBanner(
                    systemImage: "info.circle", title: noticeText(notice), isBad: notice == .saveFailed || notice == .busy,
                    actionTitle: copy(.gotIt), action: { store.clearNotice() }
                )
                .accessibilityIdentifier("today.briefing.notice")
            }
        }, foot: {
            Spacer(minLength: 0)
            if store.phase == .ready, let item = store.selected, store.canFollowUp(item) {
                JarvisLabelledButton(title: copy(.briefingContinueChat), systemImage: "bubble.left",
                                     identifier: "today.briefing.chat", isCompact: true) { continueInChat(item) }
            }
            JarvisLabelledButton(title: copy(.openHealthBriefing), trailingSystemImage: "chevron.right",
                                 identifier: "today.briefing.openHealth", isCompact: true, action: openHealth)
        })
        .overlay(alignment: .topTrailing) { overlayActions }
        // A finger on the card (reading, scrolling or pressing) holds the message.
        .gesture(JarvisTouchObserver {
            isTouched = $0
            if $0 { store.readerHolds() }
        })
        .onScrollVisibilityChange(threshold: 0.5) { isInView = $0 }
        .task(id: Turn(isTurning: isTurning, ref: store.selected?.ref)) {
            if isTurning { await store.turnAfterDwell() }
        }
        // A message in view for its whole reading time is seen, whether or not the card turns.
        .task(id: Exposure(isExposed: isExposed, ref: store.selected?.ref)) {
            if isExposed { await store.readSelected() }
        }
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

    // MARK: Seen

    private struct Exposure: Equatable {
        let isExposed: Bool
        let ref: JarvisHomeBriefingRef?
    }

    private var isExposed: Bool {
        !holdsMessage && !covered && !backgroundPaused && scenePhase == .active && isInView
    }

    /// Leaving the card: a receipt may have changed the server's order, so it is read now, while nothing is on screen,
    /// and the next visit and the Lock Screen start from it.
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
    /// message at full width, where it wraps and never runs under the answer buttons.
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

    /// Helpful, Not helpful and Dismiss lie over the card's top right corner, so a single message has no footer. At
    /// accessibility text sizes three 44 pt buttons would take too much of the line, so they stack under the message
    /// instead and the text keeps the full width.
    private var showsOverlay: Bool { !typeSize.isAccessibilitySize }

    @ViewBuilder private var overlayActions: some View {
        if showsOverlay, case .ready = store.phase, let item = store.selected {
            answering(item)
                .padding(.top, overlayInset)
                .padding(.trailing, overlayInset)
        }
    }

    /// An icon button's 44 pt hit area reaches past its glyph, so the overlay sits that far into the card's own
    /// padding: the last glyph then ends on the text's right edge and the glyphs' tops on the first line's top.
    private var overlayInset: CGFloat {
        max(0, theme.spacing.large - (JarvisControlMetrics.iconButtonDiameter - JarvisControlMetrics.iconButtonGlyph) / 2)
    }

    /// The rectangle of the three hit areas in the text's coordinates (the text starts one padding in from the card's
    /// top and right), so the message keeps the full 44 pt tap targets clear.
    private var corner: JarvisCornerFlow.Corner {
        guard showsOverlay else { return .none }
        let diameter = JarvisControlMetrics.iconButtonDiameter
        let buttons = 3 * diameter + 2 * theme.spacing.xSmall
        let padding = theme.spacing.large
        return JarvisCornerFlow.Corner(width: Double(buttons + overlayInset - padding), height: Double(diameter + overlayInset - padding))
    }

    // MARK: Message

    private func message(_ item: JarvisHomeBriefingItem) -> some View {
        VStack(alignment: .leading, spacing: theme.spacing.small) {
            VStack(alignment: .leading, spacing: theme.spacing.small) {
                // The other messages are measured unseen, so a turn never changes the card's height or moves what
                // is under it.
                ZStack(alignment: .topLeading) {
                    ForEach(store.items.filter { $0.id != item.id }, id: \.id) { other in
                        text(other, identifier: "").hidden().accessibilityHidden(true)
                    }
                    text(item, identifier: "today.briefing.item")
                        .id(item.id)
                        .transition(.opacity)
                }
                .jarvisMotion(.base, value: item.id)
                footer(item)
            }
            .jarvisStale(store.isShowingOldItems)
            issue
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
    /// sizes the answer buttons join it there. The row starts where the icon button's glyph, not its 44 pt hit area,
    /// meets the text edge, so its first button lines up with the message above it.
    @ViewBuilder
    private func footer(_ item: JarvisHomeBriefingItem) -> some View {
        let stacked = typeSize.isAccessibilitySize
        if store.items.count > 1 || stacked {
            VStack(alignment: .leading, spacing: theme.spacing.xSmall) {
                if store.items.count > 1 { stepping }
                if stacked { answering(item) }
            }
            .padding(.leading, -(JarvisControlMetrics.iconButtonDiameter - JarvisControlMetrics.iconButtonGlyph) / 2)
        }
    }

    private var stepping: some View {
        HStack(spacing: theme.spacing.xSmall) {
            JarvisIconButton(
                title: copy(.briefingPrevious), systemImage: "chevron.left", identifier: "today.briefing.previous",
                showsBackground: false
            ) { step(-1) }
            Text(JarvisTodayLocalization.string(
                .briefingPosition, String(store.selectedIndex + 1), String(store.items.count), language: language
            ))
            .jarvisType(.bodySmall)
            .foregroundStyle(design.palette.inkMuted)
            .monospacedDigit()
            .accessibilityIdentifier("today.briefing.position")
            JarvisIconButton(
                title: copy(.briefingNext), systemImage: "chevron.right", identifier: "today.briefing.next",
                showsBackground: false
            ) { step(1) }
            if !isAssisted {
                JarvisIconButton(
                    title: copy(wantsTurns ? .briefingPause : .briefingPlay),
                    systemImage: wantsTurns ? "pause" : "play", identifier: "today.briefing.turns", showsBackground: false
                ) {
                    let turns = !wantsTurns
                    store.settleRecentTurn()
                    store.setTurns(turns)
                }
            }
        }
    }

    private func step(_ offset: Int) {
        store.settleRecentTurn()
        store.step(offset)
    }

    private func continueInChat(_ rendered: JarvisHomeBriefingItem) {
        let item = store.settleRecentTurn() ? store.selected ?? rendered : rendered
        guard store.canFollowUp(item) else { return }
        store.markSeen(item.ref)
        onContinueInChat(item)
    }

    /// A press right after a turn lands on the message that was there before (see `settleRecentTurn`). A vote is sent
    /// only for the revision that was on screen.
    private func answer(_ action: JarvisHomeBriefingAction, _ item: JarvisHomeBriefingItem) {
        let shown = store.settleRecentTurn() ? store.selected ?? item : item
        Task { await store.act(action, on: shown.id, revision: shown.revision) }
    }

    private func answering(_ item: JarvisHomeBriefingItem) -> some View {
        let canAnswer = store.isCurrent(item)
        let busy = store.pending.contains(item.id)
        return HStack(spacing: theme.spacing.xSmall) {
            JarvisIconButton(
                title: copy(.briefingHelpful), systemImage: item.feedback == .up ? "hand.thumbsup.fill" : "hand.thumbsup",
                identifier: "today.briefing.up", isDisabled: !canAnswer || busy, isSelected: item.feedback == .up,
                showsBackground: false
            ) { answer(.up, item) }
            JarvisIconButton(
                title: copy(.briefingNotHelpful),
                systemImage: item.feedback == .down ? "hand.thumbsdown.fill" : "hand.thumbsdown",
                identifier: "today.briefing.down", isDisabled: !canAnswer || busy, isSelected: item.feedback == .down,
                showsBackground: false
            ) { answer(.down, item) }
            JarvisIconButton(
                title: copy(.briefingDismiss), systemImage: "xmark", identifier: "today.briefing.dismiss",
                isDisabled: !canAnswer || busy, showsBackground: false
            ) { answer(.dismiss, item) }
        }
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
