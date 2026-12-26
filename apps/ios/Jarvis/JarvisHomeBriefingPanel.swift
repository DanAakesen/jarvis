import JarvisCore
import SwiftUI

/// The Home briefing card on Home: the same message, in the same order, that the Windows Home and the Lock Screen
/// widget show. It replaces the old Today card. It draws what `JarvisHomeBriefingStore` holds and never asks for a new
/// briefing: stepping between messages is local, and a vote or a dismissal is the one write.
struct JarvisHomeBriefingPanel: View {
    let store: JarvisHomeBriefingStore
    let language: JarvisAppLanguage
    let onRetry: () -> Void
    let openHealth: () -> Void

    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.dynamicTypeSize) private var typeSize

    private func copy(_ key: JarvisTodayLocalizationKey) -> String {
        JarvisTodayLocalization.string(key, language: language)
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
            JarvisLabelledButton(title: copy(.openHealthBriefing), trailingSystemImage: "chevron.right",
                                 identifier: "today.briefing.openHealth", isCompact: true, action: openHealth)
        })
        .overlay(alignment: .topTrailing) { overlayActions }
        .accessibilityElement(children: .contain)
        .accessibilityLabel(copy(.panelBriefing))
        .accessibilityIdentifier("today.panel")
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
        let runs = JarvisHomeBriefingSelection.accents(for: item)
        return VStack(alignment: .leading, spacing: theme.spacing.small) {
            VStack(alignment: .leading, spacing: theme.spacing.small) {
                JarvisCornerText(
                    paragraphs: [
                        .init(role: .heading, color: design.palette.ink, runs: runs.headline.map(cornerRun)),
                        .init(role: .body, color: design.palette.inkMuted, runs: runs.body.map(cornerRun)),
                    ],
                    accent: design.palette.accentInk, corner: corner, paragraphSpacing: theme.spacing.xSmall,
                    label: [runs.headline, runs.body].map { $0.map(\.text).joined() }.filter { !$0.isEmpty }
                        .joined(separator: ", "),
                    identifier: "today.briefing.item"
                )
                .frame(maxWidth: .infinity, alignment: .leading)
                footer(item)
            }
            .jarvisStale(store.isShowingOldItems)
            issue
        }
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
            ) { store.step(-1) }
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
            ) { store.step(1) }
        }
    }

    private func answering(_ item: JarvisHomeBriefingItem) -> some View {
        let canAnswer = store.isCurrent(item)
        let busy = store.pending.contains(item.id)
        return HStack(spacing: theme.spacing.xSmall) {
            JarvisIconButton(
                title: copy(.briefingHelpful), systemImage: item.feedback == .up ? "hand.thumbsup.fill" : "hand.thumbsup",
                identifier: "today.briefing.up", isDisabled: !canAnswer || busy, isSelected: item.feedback == .up,
                showsBackground: false
            ) { Task { await store.act(.up, on: item.id) } }
            JarvisIconButton(
                title: copy(.briefingNotHelpful),
                systemImage: item.feedback == .down ? "hand.thumbsdown.fill" : "hand.thumbsdown",
                identifier: "today.briefing.down", isDisabled: !canAnswer || busy, isSelected: item.feedback == .down,
                showsBackground: false
            ) { Task { await store.act(.down, on: item.id) } }
            JarvisIconButton(
                title: copy(.briefingDismiss), systemImage: "xmark", identifier: "today.briefing.dismiss",
                isDisabled: !canAnswer || busy, showsBackground: false
            ) { Task { await store.act(.dismiss, on: item.id) } }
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
