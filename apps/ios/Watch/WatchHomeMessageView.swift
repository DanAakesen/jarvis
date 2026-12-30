import JarvisCore
import SwiftUI

/// The full text of one Home briefing message, read from the copy of the briefing the iPhone last handed over
/// (`WatchDashboardSnapshot.homeBriefing`), opened from the Smart Stack's briefing card for exactly the message shown
/// there. It asks the iPhone for nothing and calls no model. The page is worked out again every minute
/// and whenever the copy changes (`WatchHomeBriefing.page`), so a message that is replaced, dismissed or expired while
/// it is open is never shown as current, and sign-out or another account removes it with the dashboard. Reading it
/// marks nothing; only its eye does (#2690), for the id and revision on screen.
struct WatchHomeMessageView: View {
    @EnvironmentObject private var connection: WatchConnection
    @Environment(\.isLuminanceReduced) private var isDimmed
    /// The message the page was opened for, or the first current one once shown.
    @State private var opened: JarvisHomeBriefingRef?

    init(opened: JarvisHomeBriefingRef? = nil) {
        _opened = State(initialValue: opened)
    }

    var body: some View {
        TimelineView(.everyMinute) { context in
            let shown = resolvedPage(now: context.date)
            ScrollView {
                VStack(alignment: .leading, spacing: WatchDesignMetrics.gap) {
                    // Personal text stays hidden while the Watch is dimmed.
                    if !isDimmed {
                        content(shown)
                    }
                }
                .padding(.horizontal, WatchDesignMetrics.pagePadding)
                .padding(.bottom, WatchDesignMetrics.pagePadding)
            }
            // Its eye, or the iPhone's, just marked the message on screen: move to the next unread one.
            .onChange(of: message(shown)) { old, new in
                if let old, let new, old.ref == new.ref, !old.isSeen, new.isSeen {
                    opened = connection.dashboard?.homeBriefing?.messages(at: context.date).first?.ref
                }
            }
        }
        .background(WatchColor.ground)
        .navigationTitle("Home message")
        .navigationBarTitleDisplayMode(.inline)
        .accessibilityIdentifier("watch.homeMessage")
        .onAppear { pin() }
    }

    private func resolvedPage(now: Date) -> WatchHomeMessagePage {
        guard !connection.isSignedOut, let briefing = connection.dashboard?.homeBriefing else { return .notCurrent }
        return briefing.page(opened: opened, now: now)
    }

    private func message(_ page: WatchHomeMessagePage) -> WatchHomeMessage? {
        switch page {
        case .current(let message), .revised(let message): message
        case .gone, .empty, .allSeen, .notCurrent: nil
        }
    }

    private func pin() {
        guard opened == nil, case .current(let message) = resolvedPage(now: Date()) else { return }
        opened = message.ref
    }

    @ViewBuilder
    private func content(_ page: WatchHomeMessagePage) -> some View {
        switch page {
        case .current(let message):
            text(message)
        case .revised(let message):
            WatchNote(text: "Showing the latest version of this message.")
            text(message)
        case .gone(let current):
            if let current {
                WatchNote(text: "No longer current. This is what is current now.", kind: .caution)
                text(current)
            } else {
                WatchStateView.empty("No longer current", message: "This message has expired or been replaced.", icon: .clock)
            }
        case .empty:
            WatchStateView.empty("No message right now", message: "Nothing in your Home briefing is current.", icon: .sunrise)
        case .allSeen:
            WatchStateView.empty("All caught up", message: "You have seen every message.", icon: .checkmarkCircleFill)
        case .notCurrent:
            WatchStateView.empty("Not current", message: "Open Jarvis on your iPhone to refresh your briefing.", icon: .clock)
        }
    }

    @ViewBuilder
    private func text(_ message: WatchHomeMessage) -> some View {
        let runs = message.runs
        Text(Self.attributed(runs.headline)).watchType(.headline).foregroundStyle(WatchColor.ink)
            .fixedSize(horizontal: false, vertical: true)
        if message.body != nil {
            Text(Self.attributed(runs.body)).watchType(.reply).foregroundStyle(WatchColor.ink)
                .fixedSize(horizontal: false, vertical: true)
        } else {
            WatchNote(text: "The full message is on your iPhone.")
        }
        WatchSeenButton(message: message)
    }

    static func attributed(_ runs: [JarvisHomeBriefingSelection.Run]) -> AttributedString {
        var result = AttributedString()
        for run in runs {
            var piece = AttributedString(run.text)
            if run.isAccent { piece.foregroundColor = WatchColor.accentInk }
            result.append(piece)
        }
        return result
    }
}

/// The Home briefing in the session: one card, swiped sideways through the live items in the server's order. The item
/// on screen is held by its id, so a new order or revision does not swap what Dan is reading. Browsing marks nothing;
/// only a card's eye does (#2690).
struct WatchBriefingCards: View {
    @EnvironmentObject private var connection: WatchConnection
    @State private var selection: String?

    var body: some View {
        TimelineView(.everyMinute) { context in
            let messages = liveMessages(at: context.date)
            if !messages.isEmpty {
                VStack(spacing: WatchDesignMetrics.gap / 2) {
                    ScrollView(.horizontal) {
                        HStack(alignment: .top, spacing: WatchDesignMetrics.gap) {
                            ForEach(messages, id: \.ref.id) { message in
                                card(message).containerRelativeFrame(.horizontal)
                            }
                        }
                        .scrollTargetLayout()
                    }
                    .scrollTargetBehavior(.viewAligned)
                    .scrollPosition(id: $selection)
                    .scrollIndicators(.hidden)
                    if messages.count > 1 { dots(messages) }
                }
                .onAppear { keepSelection(messages.map(\.ref.id), previous: []) }
                .onChange(of: messages.map(\.ref.id)) { old, new in keepSelection(new, previous: old) }
            }
        }
    }

    private func liveMessages(at now: Date) -> [WatchHomeMessage] {
        guard !connection.isSignedOut else { return [] }
        return connection.dashboard?.homeBriefing?.messages(at: now) ?? []
    }

    /// A card that left (seen, expired) hands over to the one that took its place, else the one before.
    private func keepSelection(_ ids: [String], previous: [String]) {
        guard !ids.isEmpty, !ids.contains(where: { $0 == selection }) else { return }
        let index = selection.flatMap { previous.firstIndex(of: $0) } ?? 0
        selection = ids[min(index, ids.count - 1)]
    }

    private func card(_ message: WatchHomeMessage) -> some View {
        let runs = message.runs
        return WatchCard {
            VStack(alignment: .leading, spacing: 2) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(WatchHomeMessageView.attributed(runs.headline)).watchType(.rowTitle)
                        .foregroundStyle(WatchColor.ink)
                        .fixedSize(horizontal: false, vertical: true)
                    if message.body != nil {
                        Text(WatchHomeMessageView.attributed(runs.body)).watchType(.caption)
                            .foregroundStyle(WatchColor.inkMuted)
                            .fixedSize(horizontal: false, vertical: true)
                    } else {
                        Text("The full message is on your iPhone.").watchType(.caption)
                            .foregroundStyle(WatchColor.inkMuted)
                    }
                }
                .accessibilityElement(children: .combine)
                WatchSeenButton(message: message)
            }
        }
        .privacySensitive()
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("watch.session.briefing")
    }

    private func dots(_ messages: [WatchHomeMessage]) -> some View {
        HStack(spacing: WatchDesignMetrics.gap / 2) {
            ForEach(messages, id: \.ref.id) { message in
                Circle().fill(message.ref.id == (selection ?? messages.first?.ref.id) ? WatchColor.accent : WatchColor.track)
                    .frame(width: WatchDesignMetrics.pageDot, height: WatchDesignMetrics.pageDot)
            }
        }
        .accessibilityHidden(true)
    }
}

/// The eye: the only way the Watch says Dan has seen a message, for exactly the revision drawn. It is filled once
/// pressed, says so while the briefing has not caught up, and is offered again when the mark could not be recorded.
struct WatchSeenButton: View {
    @EnvironmentObject private var connection: WatchConnection
    let message: WatchHomeMessage

    var body: some View {
        // A copy that names no sign-in cannot say who saw it, so it offers no eye.
        if let receipt = connection.dashboard?.homeBriefing?.receipt(for: message.ref) {
            let state = connection.seenMarks.state(of: message, receipt: receipt)
            HStack(spacing: WatchDesignMetrics.gap) {
                Spacer(minLength: 0)
                if let note = Self.note(state) {
                    Text(note).watchType(.small)
                        .foregroundStyle(WatchColor.inkMuted).accessibilityHidden(true)
                }
                Button { connection.sendSeen(receipt) } label: {
                    JarvisIcon(systemName: Self.icon(state))
                        .font(WatchFonts.icon())
                        .foregroundStyle(state == .unmarked || state == .failed ? WatchColor.ink : WatchColor.accentInk)
                        .frame(width: WatchDesignMetrics.ringButton, height: WatchDesignMetrics.ringButton)
                        .background(WatchColor.fillControl, in: Circle())
                        .contentShape(Circle())
                }
                .buttonStyle(.plain)
                .disabled(state == .waiting || state == .seen)
                .accessibilityLabel(Self.label(state))
                .accessibilityIdentifier("watch.briefing.seen")
            }
        }
    }

    private static func icon(_ state: WatchSeenState) -> String {
        switch state {
        case .unmarked: "eye"
        case .waiting, .seen: "eye.fill"
        case .failed: "eye.trianglebadge.exclamationmark"
        }
    }

    private static func note(_ state: WatchSeenState) -> String? {
        switch state {
        case .unmarked: nil
        case .waiting: "Waiting for sync"
        case .failed: "Not saved"
        case .seen: "Seen"
        }
    }

    private static func label(_ state: WatchSeenState) -> String {
        switch state {
        case .unmarked: "Mark as seen"
        case .waiting: "Marked as seen, waiting for sync"
        case .failed: "Not saved. Mark as seen again"
        case .seen: "Seen"
        }
    }
}
