import JarvisCore
import SwiftUI
import WidgetKit

/// Each state takes its Factory colour from Settings (by default green done, yellow working, grey queued, blue test and
/// red decision). The decision colour appears only while a decision waits.
private func dotColour(_ tone: FactoryOverviewTone) -> Color {
    let role: JarvisFactoryColorRole = switch tone {
    case .needsDan: .decision
    case .test: .test
    case .working: .working
    case .queued: .queued
    case .done: .done
    }
    return JarvisWidgetTone.factory(role)
}

private func countColour(_ tone: FactoryOverviewTone, _ count: Int) -> Color {
    count > 0 && (tone == .needsDan || tone == .test) ? dotColour(tone) : JarvisWidgetTone.ink
}

private func needsYouColour(_ data: JarvisDeliveryWidgetData) -> Color {
    JarvisWidgetNeedsYou.colour(decisions: data.needsDan, tests: data.count(.test))
}

/// Small: the total that needs Dan, its two parts and the other counts, one row each.
struct JarvisDeliverySmallWidgetView: View {
    let entry: JarvisWidgetEntry

    var body: some View {
        let language = entry.language
        JarvisWidgetStateView(state: entry.delivery, language: language, emptyCopy: .emptyDelivery) { data, stale in
            VStack(alignment: .leading, spacing: 0) {
                JarvisWidgetHeader(
                    title: JarvisWidgetCopy.delivery.text(language: language),
                    trailing: JarvisWidgetPhrase.deliveryAsOf(data, isStale: stale, now: entry.date, language: language)
                )
                row(
                    JarvisWidgetCopy.needsYou.text(language: language), count: data.needsYouTotal,
                    dot: data.needsYouTotal > 0 ? needsYouColour(data) : JarvisWidgetTone.inkFaint,
                    number: needsYouColour(data), weight: .semibold
                )
                .accessibilityIdentifier("widget.delivery.count.needsYou")
                ForEach([FactoryOverviewTone.test, .needsDan, .working, .queued, .done], id: \.self) { tone in
                    let count = data.count(tone)
                    row(
                        JarvisWidgetPhrase.label(tone, language: language), count: count,
                        dot: count == 0 && tone == .needsDan ? JarvisWidgetTone.inkFaint : dotColour(tone),
                        number: countColour(tone, count)
                    )
                    .accessibilityIdentifier("widget.delivery.count.\(tone.rawValue)")
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            .jarvisWidgetStaleAppearance(stale)
        }
        .jarvisWidgetSurface()
    }

    private func row(
        _ label: String, count: Int, dot: Color, number: Color, weight: JarvisWidgetType.Weight = .regular
    ) -> some View {
        HStack(spacing: 8) {
            Circle().fill(dot).frame(width: 7, height: 7)
                .accessibilityHidden(true)
            Text(label)
                .font(JarvisWidgetType.text(11.5, weight))
                .foregroundStyle(JarvisWidgetTone.ink)
                .lineLimit(1)
                .minimumScaleFactor(0.8)
            Spacer(minLength: 2)
            Text("\(count)")
                .font(JarvisWidgetType.text(13, .semibold))
                .foregroundStyle(number)
                .lineLimit(1)
                .minimumScaleFactor(0.8)
        }
        .frame(maxHeight: .infinity)
        .accessibilityElement(children: .combine)
    }
}

/// Medium: the counts on one line and the items that most need a look, with where each one stands.
struct JarvisDeliveryMediumWidgetView: View {
    let entry: JarvisWidgetEntry

    var body: some View {
        let language = entry.language
        JarvisWidgetStateView(state: entry.delivery, language: language, emptyCopy: .emptyDelivery) { data, stale in
            VStack(alignment: .leading, spacing: 6) {
                header(data, stale: stale, language: language)
                // The line can outgrow a narrow phone, so finished and then queued give way.
                ViewThatFits(in: .horizontal) {
                    countsLine(data, [.working, .queued, .done])
                    countsLine(data, [.working, .queued])
                    countsLine(data, [.working])
                }
                if data.items.isEmpty {
                    Text(JarvisWidgetCopy.deliveryNothingOpen.text(language: language))
                        .font(JarvisWidgetType.text(12))
                        .foregroundStyle(JarvisWidgetTone.ink)
                    Spacer(minLength: 0)
                } else {
                    JarvisWidgetDivider()
                    ForEach(data.items) { item in
                        Link(destination: JarvisWidgetLink.url(for: FactoryWorkFocus(
                            projectID: item.projectId, tone: item.tone, issue: item.id
                        ))) {
                            JarvisDeliveryItemRow(item: item)
                        }
                        .frame(maxHeight: .infinity)
                    }
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            .jarvisWidgetStaleAppearance(stale)
        }
        .jarvisWidgetSurface()
    }

    /// While something needs Dan the header also says what the total is made of.
    private func header(
        _ data: JarvisDeliveryWidgetData, stale: Bool, language: JarvisAppLanguage
    ) -> JarvisWidgetHeader {
        let name = JarvisWidgetCopy.delivery.text(language: language)
        let age = JarvisWidgetPhrase.deliveryAsOf(data, isStale: stale, now: entry.date, language: language)
        guard data.needsYouTotal > 0 else { return JarvisWidgetHeader(title: name, trailing: age) }
        return JarvisWidgetHeader(
            title: age.map { "\(name) \u{00b7} \($0)" } ?? name,
            trailingText: JarvisWidgetNeedsYou.breakdown(decisions: data.needsDan, tests: data.count(.test))
        )
    }

    private func countsLine(_ data: JarvisDeliveryWidgetData, _ tones: [FactoryOverviewTone]) -> some View {
        HStack(spacing: 10) {
            JarvisWidgetNeedsYou.count(
                data.needsYouTotal, JarvisWidgetCopy.needsYou.text(language: entry.language),
                dot: data.needsYouTotal > 0 ? needsYouColour(data) : JarvisWidgetTone.inkFaint,
                number: needsYouColour(data)
            )
            .accessibilityIdentifier("widget.delivery.count.needsYou")
            ForEach(tones, id: \.self) { tone in
                JarvisWidgetNeedsYou.count(
                    data.count(tone), JarvisWidgetPhrase.label(tone, language: entry.language),
                    dot: dotColour(tone), number: countColour(tone, data.count(tone))
                )
                .accessibilityIdentifier("widget.delivery.count.\(tone.rawValue)")
            }
            Spacer(minLength: 0)
        }
    }
}

/// One item: a status dot, "#N title" and one line saying what Dan must do, or where the work stands.
private struct JarvisDeliveryItemRow: View {
    let item: JarvisDeliveryWidgetData.Item

    private var secondLine: String {
        item.tone == .needsDan || item.tone == .test
            ? item.line
            : (JarvisWidgetPhrase.deliveryDetail(item).isEmpty ? item.line : JarvisWidgetPhrase.deliveryDetail(item))
    }

    var body: some View {
        HStack(spacing: 9) {
            Circle().fill(dotColour(item.tone)).frame(width: 7, height: 7)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 1) {
                Text(verbatim: "#\(item.id) \(item.title)")
                    .font(JarvisWidgetType.text(12.5, .semibold))
                    .foregroundStyle(JarvisWidgetTone.ink)
                    .lineLimit(1)
                Text(secondLine)
                    .font(JarvisWidgetType.text(11))
                    .foregroundStyle(JarvisWidgetTone.ink)
                    .lineLimit(1)
            }
            .privacySensitive()
            .accessibilityElement(children: .combine)
            .accessibilityIdentifier("widget.delivery.item.\(item.id)")
            Spacer(minLength: 4)
        }
    }
}
