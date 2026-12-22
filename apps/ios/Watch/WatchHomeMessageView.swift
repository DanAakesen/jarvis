import JarvisCore
import SwiftUI

/// The page behind a tap on the glance's briefing: the full text of the same Home briefing message the glance showed,
/// read from the copy of the briefing the iPhone last handed over (`WatchDashboardSnapshot.homeBriefing`). It asks
/// the iPhone for nothing and calls no model. The page is worked out again every minute and whenever the copy changes
/// (`WatchHomeBriefing.page`), so a message that is replaced, dismissed or expired while it is open is never shown as
/// current, and sign-out or another account removes it with the dashboard. This is not the Daily brief
/// (`WatchHomeBriefView`), which the Home complication still opens. Back returns to the glance.
struct WatchHomeMessageView: View {
    @EnvironmentObject private var connection: WatchConnection
    @Environment(\.isLuminanceReduced) private var isDimmed
    /// The message that was current when the page opened. Until then the page follows the first current message.
    @State private var opened: JarvisHomeBriefingRef?

    var body: some View {
        TimelineView(.everyMinute) { context in
            let shown = resolvedPage(now: context.date)
            ScrollView {
                VStack(alignment: .leading, spacing: WatchDesignMetrics.gap) {
                    // The same rule as the glance: personal text stays hidden while the Watch is dimmed.
                    if WatchGlancePrivacy.visibility(isLuminanceReduced: isDimmed).showsBriefing {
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
    }

    private func resolvedPage(now: Date) -> WatchHomeMessagePage {
        guard !connection.isSignedOut, let briefing = connection.dashboard?.homeBriefing else { return .notCurrent }
        return briefing.page(opened: opened, now: now)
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

    private static func attributed(_ runs: [JarvisHomeBriefingSelection.Run]) -> AttributedString {
        var result = AttributedString()
        for run in runs {
            var piece = AttributedString(run.text)
            if run.isAccent { piece.foregroundColor = WatchColor.accentInk }
            result.append(piece)
        }
        return result
    }
}
