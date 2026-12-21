import JarvisCore
import SwiftUI
import WidgetKit

private let toneOrder: [FactoryOverviewTone] = [.needsDan, .working, .queued, .done]

/// Green is done, yellow is working, grey is queued. Red appears only while something waits for Dan.
private func dotColour(_ tone: FactoryOverviewTone) -> Color {
    switch tone {
    case .needsDan: JarvisWidgetTone.critical
    case .working: JarvisWidgetTone.caution
    case .queued: JarvisWidgetTone.inkFaint
    case .done: JarvisWidgetTone.positive
    }
}

private func headerTrailing(_ data: JarvisDeliveryWidgetData, language: JarvisAppLanguage) -> String? {
    if data.isStale {
        return JarvisWidgetCopy.deliveryAsOf.formatted(
            data.generatedAt.formatted(date: .omitted, time: .shortened), language: language
        )
    }
    return JarvisWidgetPhrase.deliveryNeedsYou(data, language: language)
}

/// Small: the four counts of the delivery overview, one row each.
struct JarvisDeliverySmallWidgetView: View {
    let entry: JarvisWidgetEntry

    var body: some View {
        let language = entry.language
        JarvisWidgetStateView(state: entry.delivery, language: language, emptyCopy: .emptyDelivery) { data, stale in
            VStack(alignment: .leading, spacing: 6) {
                JarvisWidgetHeader(
                    title: JarvisWidgetCopy.delivery.text(language: language),
                    trailing: headerTrailing(data, language: language),
                    trailingIsAccent: false
                )
                ForEach(toneOrder, id: \.self) { tone in
                    let count = data.count(tone)
                    HStack(spacing: 8) {
                        Circle().fill(count == 0 && tone == .needsDan ? JarvisWidgetTone.inkFaint : dotColour(tone))
                            .frame(width: 7, height: 7)
                            .accessibilityHidden(true)
                        Text(JarvisWidgetPhrase.label(tone, language: language))
                            .font(JarvisWidgetType.text(12))
                            .foregroundStyle(JarvisWidgetTone.ink)
                            .lineLimit(1)
                            .minimumScaleFactor(0.8)
                        Spacer(minLength: 2)
                        Text("\(count)")
                            .font(JarvisWidgetType.text(14, .semibold))
                            .foregroundStyle(tone == .needsDan && count > 0 ? JarvisWidgetTone.critical : JarvisWidgetTone.ink)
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
                    trailing: headerTrailing(data, language: language)
                )
                HStack(spacing: 12) {
                    ForEach(toneOrder, id: \.self) { tone in
                        HStack(spacing: 4) {
                            Circle().fill(dotColour(tone)).frame(width: 7, height: 7)
                                .accessibilityHidden(true)
                            Text("\(data.count(tone))")
                                .font(JarvisWidgetType.text(13, .semibold))
                                .foregroundStyle(tone == .needsDan && data.count(tone) > 0 ? JarvisWidgetTone.critical : JarvisWidgetTone.ink)
                            Text(JarvisWidgetPhrase.label(tone, language: language))
                                .font(JarvisWidgetType.text(11))
                                .foregroundStyle(JarvisWidgetTone.ink)
                                .lineLimit(1)
                        }
                        .accessibilityElement(children: .combine)
                        .accessibilityIdentifier("widget.delivery.count.\(tone.rawValue)")
                    }
                    Spacer(minLength: 0)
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
}

/// One item: a status dot, "#N title" and one line saying what Dan must do, or where the work stands.
private struct JarvisDeliveryItemRow: View {
    let item: JarvisDeliveryWidgetData.Item

    private var secondLine: String {
        item.tone == .needsDan ? item.line : (JarvisWidgetPhrase.deliveryDetail(item).isEmpty ? item.line : JarvisWidgetPhrase.deliveryDetail(item))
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
