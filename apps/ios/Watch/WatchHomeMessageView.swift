import JarvisCore
import SwiftUI

/// The full text of one Home briefing message, read from the copy of the briefing the iPhone last handed over
/// (`WatchDashboardSnapshot.homeBriefing`), opened from the Smart Stack's briefing card for exactly the message shown
/// there. It asks the iPhone for nothing and calls no model. The page is worked out again every minute
/// and whenever the copy changes (`WatchHomeBriefing.page`), so a message that is replaced, dismissed or expired while
/// it is open is never shown as current, and sign-out or another account removes it with the dashboard. Reading it
/// records it as seen (#2690) only for that exact id and revision, after its reading time with the Watch awake.
struct WatchHomeMessageView: View {
    @EnvironmentObject private var connection: WatchConnection
    @Environment(\.isLuminanceReduced) private var isDimmed
    @Environment(\.scenePhase) private var scenePhase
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
        }
        .background(WatchColor.ground)
        .navigationTitle("Home message")
        .navigationBarTitleDisplayMode(.inline)
        .accessibilityIdentifier("watch.homeMessage")
        .onAppear { pin() }
        .task(id: reading) { await recordReading() }
    }

    private func resolvedPage(now: Date) -> WatchHomeMessagePage {
        guard !connection.isSignedOut, let briefing = connection.dashboard?.homeBriefing else { return .notCurrent }
        return briefing.page(opened: opened, now: now)
    }

    private func pin() {
        guard opened == nil, case .current(let message) = resolvedPage(now: Date()) else { return }
        opened = message.ref
    }

    /// The exact message being read now: awake, in front, unchanged and with its full text on the page.
    private var reading: JarvisHomeBriefingRef? {
        guard scenePhase == .active, !isDimmed, case .current(let message) = resolvedPage(now: Date()),
              message.ref == opened, message.body != nil else { return nil }
        return message.ref
    }

    /// Any change of what is read, or leaving the page, cancels the wait. Sending nothing is always safe.
    private func recordReading() async {
        guard let ref = reading, case .current(let message) = resolvedPage(now: Date()) else { return }
        do { try await Task.sleep(for: .seconds(message.readingTime)) } catch { return }
        guard case .current(let still) = resolvedPage(now: Date()), still.ref == ref,
              let receipt = connection.dashboard?.homeBriefing?.receipt(for: ref) else { return }
        connection.sendSeen(receipt)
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
/// on screen is held by its id, so a new order or revision does not swap what Dan is reading. It records seen (#2690)
/// for that exact id and revision only after its reading time, fully shown, with the Watch awake and Jarvis in front.
struct WatchBriefingCards: View {
    @EnvironmentObject private var connection: WatchConnection
    @Environment(\.isLuminanceReduced) private var isDimmed
    @Environment(\.scenePhase) private var scenePhase
    @State private var selection: String?
    @State private var visible = false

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
                .onScrollVisibilityChange(threshold: 0.6) { visible = $0 }
                .onAppear { keepSelection(messages) }
                .onChange(of: messages.map(\.ref.id)) { _, _ in keepSelection(messages) }
            }
        }
        .task(id: reading) { await recordReading() }
    }

    private func liveMessages(at now: Date) -> [WatchHomeMessage] {
        guard !connection.isSignedOut else { return [] }
        return connection.dashboard?.homeBriefing?.messages(at: now) ?? []
    }

    private func keepSelection(_ messages: [WatchHomeMessage]) {
        if !messages.contains(where: { $0.ref.id == selection }) { selection = messages.first?.ref.id }
    }

    private func shown(at now: Date) -> WatchHomeMessage? {
        let messages = liveMessages(at: now)
        return messages.first { $0.ref.id == selection } ?? messages.first
    }

    private func card(_ message: WatchHomeMessage) -> some View {
        let runs = message.runs
        return WatchCard {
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
        }
        .privacySensitive()
        .accessibilityElement(children: .combine)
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

    private var reading: JarvisHomeBriefingRef? {
        guard visible, scenePhase == .active, !isDimmed, let message = shown(at: Date()), message.body != nil else { return nil }
        return message.ref
    }

    private func recordReading() async {
        guard let ref = reading, let message = shown(at: Date()) else { return }
        do { try await Task.sleep(for: .seconds(message.readingTime)) } catch { return }
        guard shown(at: Date())?.ref == ref, let receipt = connection.dashboard?.homeBriefing?.receipt(for: ref) else { return }
        connection.sendSeen(receipt)
    }
}
