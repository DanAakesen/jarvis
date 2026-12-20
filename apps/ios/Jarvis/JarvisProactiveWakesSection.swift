import JarvisCore
import SwiftUI

/// Proactive's wake log on the Checks tab (#2294): every recent wake with what woke it and what came of it, a quiet
/// one included. A server without `GET /proactive/wakes` says so here and nothing else on the page changes.
struct JarvisProactiveWakesSection: View {
    let client: JarvisProactiveClient
    /// Raised by the page's refresh and Check now, so the log reads again with them.
    let reloadToken: Int
    let language: JarvisAppLanguage
    @Environment(\.jarvisTheme) private var theme

    @State private var wakes: [JarvisProactiveWake] = []
    @State private var loaded = false
    @State private var failure: JarvisInsightsFailure?
    @State private var showsAll = false

    var body: some View {
        JarvisThemeVStack(alignment: .leading, spacing: .small) {
            JarvisGroupHeading(title: "Recent wakes", count: loaded ? wakes.count : nil)
            content
        }
        .task(id: reloadToken) { await load() }
    }

    @ViewBuilder
    private var content: some View {
        if let failure, !loaded {
            JarvisPanel {
                if failure == .unavailable {
                    JarvisEmptyState(
                        title: "Not on this server yet",
                        message: "Update the Jarvis server to see every wake here, quiet ones too."
                    )
                } else {
                    JarvisFailureNotice(
                        title: "Could not load the wake log",
                        message: jarvisInsightsText(failure.localizationKey, language),
                        actionTitle: "Try again",
                        action: { Task { await load() } }
                    )
                }
            }
            .accessibilityIdentifier("proactive.wakes.error")
        } else if !loaded {
            JarvisPanel {
                JarvisThemeVStack(alignment: .leading, spacing: .small) {
                    JarvisSkeletonLine(width: theme.spacing.large * 9)
                    JarvisSkeletonLine()
                }
            }
            .accessibilityIdentifier("proactive.wakes.loading")
        } else if wakes.isEmpty {
            JarvisPanel {
                JarvisEmptyState(title: "No wakes yet", message: "Each time Jarvis wakes, what woke it and what came of it shows here.")
            }
            .accessibilityIdentifier("proactive.wakes.empty")
        } else {
            JarvisThemeVStack(alignment: .leading, spacing: .small) {
                if let failure {
                    JarvisStatusBanner(
                        systemImage: failure == .offline || failure == .timedOut ? "wifi.slash" : "exclamationmark.triangle",
                        title: "Could not refresh the wake log",
                        message: "Showing what was read before.",
                        isBad: failure != .offline && failure != .timedOut,
                        actionTitle: "Try again",
                        action: { Task { await load() } }
                    )
                }
                list.jarvisStale(failure != nil)
            }
        }
    }

    private var list: some View {
        let visible = showsAll ? wakes : Array(wakes.prefix(5))
        return JarvisPanel(isFlush: true) {
            VStack(alignment: .leading, spacing: 0) {
                ForEach(Array(visible.enumerated()), id: \.element.id) { index, wake in
                    JarvisProactiveWakeRow(wake: wake, language: language, showsTopDivider: index > 0)
                }
                if !showsAll, wakes.count > 5 {
                    JarvisOpsRow(
                        title: "\(wakes.count - 5) more wakes",
                        showsChevron: true,
                        showsTopDivider: true,
                        identifier: "proactive.wakes.more"
                    ) {
                        showsAll = true
                    }
                }
            }
        }
        .accessibilityIdentifier("proactive.wakes")
    }

    private func load() async {
        do {
            let value = try await client.wakes()
            guard !Task.isCancelled else { return }
            wakes = value
            loaded = true
            failure = nil
        } catch {
            guard !Task.isCancelled else { return }
            failure = JarvisInsightsFailure(error)
        }
    }
}

/// One wake: what woke it and when, then each outcome as the server words it, and the first message it sent.
struct JarvisProactiveWakeRow: View {
    let wake: JarvisProactiveWake
    let language: JarvisAppLanguage
    let showsTopDivider: Bool
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        let palette = design.palette
        VStack(alignment: .leading, spacing: 0) {
            if showsTopDivider { JarvisDivider() }
            JarvisThemeVStack(alignment: .leading, spacing: .xSmall) {
                HStack(alignment: .firstTextBaseline, spacing: theme.spacing.small) {
                    Text(title).jarvisType(.body).foregroundStyle(palette.ink).lineLimit(1)
                    Spacer(minLength: 0)
                    Text(time).jarvisType(.caption).monospacedDigit().foregroundStyle(palette.inkMuted)
                }
                if wake.outcomes.isEmpty {
                    outcomeLine("Nothing recorded for this wake", tone: .neutral)
                }
                ForEach(Array(wake.outcomes.enumerated()), id: \.offset) { _, outcome in
                    outcomeLine(JarvisProactiveWake.text(for: outcome), tone: tone(outcome.kind))
                }
                if let quiet = wake.quietReasonText {
                    outcomeLine(quiet, tone: .neutral)
                }
                if let message = wake.messages.first {
                    Text("“\(message.text)”")
                        .jarvisType(.caption)
                        .foregroundStyle(palette.inkMuted)
                        .lineLimit(2)
                }
            }
            .jarvisPadding(.horizontal, .large)
            .jarvisPadding(.vertical, .medium)
        }
        .accessibilityElement(children: .combine)
    }

    private var title: String {
        wake.eventCount > 1 ? "\(wake.triggerTitle) · \(wake.eventCount) changes" : wake.triggerTitle
    }

    private var time: String {
        guard let date = wake.date else { return wake.at }
        let isToday = Calendar.current.isDateInToday(date)
        return JarvisInsightsDates.format(date, language: language, dateStyle: isToday ? .none : .short, timeStyle: .short)
    }

    private func outcomeLine(_ text: String, tone: JarvisStatusDot.Tone) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: theme.spacing.small) {
            JarvisStatusDot(tone: tone)
            Text(text)
                .jarvisType(.caption)
                .foregroundStyle(design.palette.inkMuted)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    private func tone(_ kind: JarvisProactiveWake.OutcomeKind) -> JarvisStatusDot.Tone {
        switch kind {
        case .running: .accent
        case .done: .ok
        case .failed: .bad
        case .unverified: .warn
        case .quiet, .unknown, .other: .neutral
        }
    }
}
