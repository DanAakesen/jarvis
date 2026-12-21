import JarvisCore
import SwiftUI

/// The Home briefing card on Home: the same message, in the same order, that the Windows Home and the Lock Screen
/// widget show. It replaces the old Today card. It draws what `JarvisHomeBriefingStore` holds and never asks for a new
/// briefing: stepping between messages is local, and a vote or a dismissal is the one write.
struct JarvisHomeBriefingPanel: View {
    let store: JarvisHomeBriefingStore
    let language: JarvisAppLanguage
    let onRetry: () -> Void

    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.dynamicTypeSize) private var typeSize

    private func copy(_ key: JarvisTodayLocalizationKey) -> String {
        JarvisTodayLocalization.string(key, language: language)
    }

    var body: some View {
        JarvisPanel(title: copy(.panelBriefing), accessory: { headerActions }) {
            if let notice = store.notice {
                JarvisStatusBanner(
                    systemImage: "info.circle", title: noticeText(notice), isBad: notice == .saveFailed || notice == .busy,
                    actionTitle: copy(.gotIt), action: { store.clearNotice() }
                )
                .accessibilityIdentifier("today.briefing.notice")
            }
            content
        }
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

    /// Messages that are older than the last attempt say so, so they never read as fresh. The line sits above the
    /// message at full width, where it wraps instead of competing with the header buttons.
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

    /// Helpful, Not helpful and Dismiss sit in the card header, so a single message has no footer. At accessibility
    /// text sizes the title would not fit beside them, so they stack under the message instead.
    @ViewBuilder private var headerActions: some View {
        if !typeSize.isAccessibilitySize, case .ready = store.phase, let item = store.selected {
            answering(item)
        }
    }

    // MARK: Message

    private func message(_ item: JarvisHomeBriefingItem) -> some View {
        let runs = JarvisHomeBriefingSelection.accents(for: item)
        return VStack(alignment: .leading, spacing: theme.spacing.small) {
            issue
            VStack(alignment: .leading, spacing: theme.spacing.small) {
                VStack(alignment: .leading, spacing: theme.spacing.xSmall) {
                    Text(attributed(runs.headline))
                        .jarvisType(.heading)
                        .foregroundStyle(design.palette.ink)
                        .fixedSize(horizontal: false, vertical: true)
                        .accessibilityAddTraits(.isHeader)
                    Text(attributed(runs.body))
                        .jarvisType(.body)
                        .foregroundStyle(design.palette.inkMuted)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .accessibilityElement(children: .combine)
                .accessibilityIdentifier("today.briefing.item")
                footer(item)
            }
            .jarvisStale(store.isShowingOldItems)
        }
    }

    private func attributed(_ runs: [JarvisHomeBriefingSelection.Run]) -> AttributedString {
        var result = AttributedString()
        for run in runs {
            var part = AttributedString(run.text)
            if run.isAccent {
                part.foregroundColor = design.palette.accentInk
                part.inlinePresentationIntent = .stronglyEmphasized
            }
            result.append(part)
        }
        return result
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
