import JarvisCore
import SwiftUI

/// GPT-Live voice usage on the Tasks and agents tab, from the report's optional `liveUsage` (the shared Live
/// contract). It keeps four statements apart: the provider's reported duration (never called billed), the time Jarvis
/// measured (for comparison, never added), the cost (no amount unless the server sends one for a verified or
/// estimated rate; the Azure tab holds the only evidence of an actual charge) and whether the provider confirmed each
/// call closed. A missing figure reads "No figure", never zero, and a missing closure receipt reads as a possibility
/// ("may still be charging"), never as a charge or as stopped. A total that is not final, or that leaves calls out,
/// says so; that is about the duration and not about closure. What to say is decided in `JarvisLiveUsageModel`. When
/// the server could not query Live usage the panel says it is unavailable, never "no calls" or zero. A report with no
/// Live section still draws the panel and says none was reported. Two notes keep an end on this iPhone apart from the
/// provider's confirmation and say that Azure posts charges after a call and never ties one to a single Live call.
struct JarvisLiveUsagePanel: View {
    let section: JarvisLiveUsageSection
    let format: JarvisProviderUsageFormat
    let period: JarvisUsagePeriod
    /// What this surface's period control calls the period with no start date.
    let allPeriodTitle: String
    @Environment(\.jarvisDesign) private var design

    var body: some View {
        switch section {
        case .reported(let live):
            reportedBody(JarvisLiveUsageModel(live))
        case .unreadable:
            JarvisPanel(title: JarvisLiveUsageModel.title) {
                JarvisEmptyState(
                    title: JarvisLiveUsageModel.unreadableTitle,
                    message: JarvisLiveUsageModel.unreadableNote
                )
            }
            .accessibilityIdentifier("usage.live.unreadable")
        case .unavailable:
            JarvisPanel(title: JarvisLiveUsageModel.title) {
                JarvisEmptyState(
                    title: JarvisLiveUsageModel.unavailableTitle,
                    message: JarvisLiveUsageModel.unavailableNote
                )
            }
            .accessibilityIdentifier("usage.live.unavailable")
        case .notReported:
            JarvisPanel(title: JarvisLiveUsageModel.title) {
                JarvisEmptyState(
                    title: JarvisLiveUsageModel.notReportedTitle,
                    message: JarvisLiveUsageModel.notReportedMessage(period: period, allPeriodTitle: allPeriodTitle)
                )
            }
            .accessibilityIdentifier("usage.live.notReported")
        }
    }

    private func reportedBody(_ model: JarvisLiveUsageModel) -> some View {
        JarvisThemeVStack(alignment: .leading, spacing: .medium) {
            JarvisPanel(title: JarvisLiveUsageModel.title, subtitle: model.model) {
                if model.calls == 0 {
                    JarvisEmptyState(title: JarvisLiveUsageModel.noCalls)
                } else {
                    totals(model)
                }
            }
            .accessibilityIdentifier("usage.live")
            if !model.rows.isEmpty {
                JarvisPanel(title: JarvisLiveUsageModel.recentTitle, subtitle: model.recentSubtitle, isFlush: true) {
                    ForEach(model.rows) { row in
                        JarvisOpsRow(
                            title: row.recordedStart.map { format.instant($0) } ?? JarvisLiveUsageModel.dateNotRecorded,
                            note: row.note,
                            trailing: row.figure,
                            dot: tone(row.state == .closed),
                            showsTopDivider: row.id > 0,
                            identifier: "usage.live.call.\(row.id)"
                        )
                    }
                }
                .accessibilityIdentifier("usage.live.recent")
            }
        }
    }

    @ViewBuilder
    private func totals(_ model: JarvisLiveUsageModel) -> some View {
        if model.mayStillBeCharging {
            JarvisStatusBanner(
                systemImage: "questionmark.circle",
                title: JarvisLiveUsageModel.mayStillBeChargingTitle,
                message: JarvisLiveUsageModel.mayStillBeChargingNote
            )
            .accessibilityIdentifier("usage.live.mayStillBeCharging")
        }
        JarvisThemeVStack(alignment: .leading, spacing: .xSmall) {
            JarvisKeyValueRow(
                label: JarvisLiveUsageModel.callsLabel, value: format.number(Double(model.calls)), isMono: true
            )
            .accessibilityIdentifier("usage.live.calls")
            JarvisKeyValueRow(
                label: JarvisLiveUsageModel.closureLabel,
                value: model.closureValue,
                tone: tone(!model.mayStillBeCharging),
                showsTopDivider: true
            )
            .accessibilityIdentifier("usage.live.closure")
            if model.mayStillBeCharging {
                noteText(JarvisLiveUsageModel.endedHereNote)
            }
            JarvisKeyValueRow(
                label: JarvisLiveUsageModel.durationLabel, value: model.durationValue, isMono: true,
                showsTopDivider: true
            )
            .accessibilityIdentifier("usage.live.duration")
            noteText(model.durationNote)
            JarvisKeyValueRow(
                label: JarvisLiveUsageModel.elapsedLabel, value: model.elapsedValue, isMono: true,
                showsTopDivider: true
            )
            .accessibilityIdentifier("usage.live.elapsed")
            if let note = model.elapsedCompletenessNote {
                noteText(note)
            }
            if model.elapsedSeconds != nil {
                noteText(JarvisLiveUsageModel.elapsedNote)
            }
            costRows(model.cost)
        }
    }

    /// No amount unless the server sent one for a verified or estimated rate; "Unverified" is not a zero.
    @ViewBuilder
    private func costRows(_ cost: JarvisLiveUsageModel.Cost) -> some View {
        switch cost {
        case .unverified:
            JarvisKeyValueRow(
                label: JarvisLiveUsageModel.costLabel, value: JarvisLiveUsageModel.unverifiedCost, showsTopDivider: true
            )
            .accessibilityIdentifier("usage.live.cost")
            noteText(JarvisLiveUsageModel.unverifiedCostNote)
            noteText(JarvisLiveUsageModel.azureLagNote)
        case .amount(let value, let currencyCode, let isEstimate):
            let amount = format.money(value, currency: currencyCode)
            JarvisKeyValueRow(
                label: JarvisLiveUsageModel.costLabel, value: isEstimate ? "\(amount) est." : amount, isMono: true,
                showsTopDivider: true
            )
            .accessibilityIdentifier("usage.live.cost")
            noteText(JarvisLiveUsageModel.amountCostNote)
            noteText(JarvisLiveUsageModel.azureLagNote)
        }
    }

    /// The provider's own receipt is "ok"; anything unconfirmed is a caution, never a red fault: it is a possibility.
    private func tone(_ isConfirmed: Bool) -> JarvisStatusDot.Tone {
        isConfirmed ? .ok : .warn
    }

    private func noteText(_ value: String) -> some View {
        Text(value)
            .jarvisType(.caption)
            .foregroundStyle(design.palette.inkFaint)
            .fixedSize(horizontal: false, vertical: true)
    }
}
