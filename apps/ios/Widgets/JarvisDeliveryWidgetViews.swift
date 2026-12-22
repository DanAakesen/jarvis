import JarvisCore
import SwiftUI
import WidgetKit

private let toneOrder: [FactoryOverviewTone] = [.needsDan, .test, .working, .queued, .done]

/// The test row exists only while something waits for a test, so the cards keep their four rows otherwise.
private func tones(_ data: JarvisDeliveryWidgetData) -> [FactoryOverviewTone] {
    data.count(.test) > 0 ? toneOrder : toneOrder.filter { $0 != .test }
}

/// Green is done, yellow is working, grey is queued and blue is a test. Red appears only while a decision waits.
private func dotColour(_ tone: FactoryOverviewTone) -> Color {
    switch tone {
    case .needsDan: JarvisWidgetTone.critical
    case .test: JarvisWidgetTone.info
    case .working: JarvisWidgetTone.caution
    case .queued: JarvisWidgetTone.inkFaint
    case .done: JarvisWidgetTone.positive
    }
}

private func countColour(_ tone: FactoryOverviewTone, _ count: Int) -> Color {
    count > 0 && (tone == .needsDan || tone == .test) ? dotColour(tone) : JarvisWidgetTone.ink
}

/// Small: the counts of the delivery overview, one row each.
struct JarvisDeliverySmallWidgetView: View {
    let entry: JarvisWidgetEntry

    var body: some View {
        let language = entry.language
        JarvisWidgetStateView(state: entry.delivery, language: language, emptyCopy: .emptyDelivery) { data, stale in
            // The header counts everything that waits on Dan; the rows below separate decisions from tests.
            let waiting = data.count(.needsDan) + data.count(.test)
            VStack(alignment: .leading, spacing: data.count(.test) > 0 ? 3 : 6) {
                JarvisWidgetHeader(
                    title: JarvisWidgetCopy.delivery.text(language: language),
                    trailing: JarvisWidgetPhrase.deliveryAsOf(data, isStale: stale, now: entry.date, language: language)
                        ?? (waiting > 0 ? JarvisWidgetPhrase.needsYou(waiting, language: language) : nil),
                    trailingIsAccent: false
                )
                ForEach(tones(data), id: \.self) { tone in
                    let count = data.count(tone)
                    HStack(spacing: 8) {
                        Circle().fill(count == 0 && tone == .needsDan ? JarvisWidgetTone.inkFaint : dotColour(tone))
                            .frame(width: 7, height: 7)
                            .accessibilityHidden(true)
                        Text(JarvisWidgetPhrase.label(tone, in: data, language: language))
                            .font(JarvisWidgetType.text(12))
                            .foregroundStyle(JarvisWidgetTone.ink)
                            .lineLimit(1)
                            .minimumScaleFactor(0.8)
                        Spacer(minLength: 2)
                        Text("\(count)")
                            .font(JarvisWidgetType.text(14, .semibold))
                            .foregroundStyle(countColour(tone, count))
                    }
                    .frame(maxHeight: .infinity)
                    .accessibilityElement(children: .combine)
                    .accessibilityIdentifier("widget.delivery.count.\(tone.rawValue)")
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            .jarvisWidgetStaleAppearance(stale)
        }
        .jarvisWidgetSurface()
    }
}

/// Medium: the counts on one line and the items that most need a look, with where each one stands.
struct JarvisDeliveryMediumWidgetView: View {
    let entry: JarvisWidgetEntry

    var body: some View {
        let language = entry.language
        JarvisWidgetStateView(state: entry.delivery, language: language, emptyCopy: .emptyDelivery) { data, stale in
            VStack(alignment: .leading, spacing: 6) {
                JarvisWidgetHeader(
                    title: JarvisWidgetCopy.delivery.text(language: language),
                    trailing: JarvisWidgetPhrase.deliveryAsOf(data, isStale: stale, now: entry.date, language: language)
                        ?? JarvisWidgetPhrase.deliveryNeedsYou(data, language: language)
                )
                // With a test count the line can outgrow a narrow phone, so finished and then queued give way.
                ViewThatFits(in: .horizontal) {
                    countsLine(data, tones(data))
                    countsLine(data, tones(data).filter { $0 != .done })
                    countsLine(data, tones(data).filter { $0 != .done && $0 != .queued })
                }
                if data.items.isEmpty {
                    Text(JarvisWidgetCopy.deliveryNothingOpen.text(language: language))
                        .font(JarvisWidgetType.text(12))
                        .foregroundStyle(JarvisWidgetTone.ink)
                    Spacer(minLength: 0)
                } else {
                    JarvisWidgetDivider()
                    ForEach(data.items) { item in
                        JarvisDeliveryItemRow(item: item)
                            .frame(maxHeight: .infinity)
                    }
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            .jarvisWidgetStaleAppearance(stale)
        }
        .jarvisWidgetSurface()
    }

    private func countsLine(_ data: JarvisDeliveryWidgetData, _ tones: [FactoryOverviewTone]) -> some View {
        HStack(spacing: 12) {
            ForEach(tones, id: \.self) { tone in
                HStack(spacing: 4) {
                    Circle().fill(dotColour(tone)).frame(width: 7, height: 7)
                        .accessibilityHidden(true)
                    Text("\(data.count(tone))")
                        .font(JarvisWidgetType.text(13, .semibold))
                        .foregroundStyle(countColour(tone, data.count(tone)))
                    Text(JarvisWidgetPhrase.label(tone, in: data, language: entry.language))
                        .font(JarvisWidgetType.text(11))
                        .foregroundStyle(JarvisWidgetTone.ink)
                        .lineLimit(1)
                }
                .accessibilityElement(children: .combine)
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
                Text("#\(item.id) \(item.title)")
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
