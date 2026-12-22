import JarvisCore
import SwiftUI
import WidgetKit

private let toneOrder: [FactoryOverviewTone] = [.needsDan, .working, .queued, .done]

/// Green is done, yellow is working, grey is queued. What needs Dan is red with a decision and blue when it is only
/// a test.
private func dotColour(_ tone: FactoryOverviewTone, needs: Color?) -> Color {
    switch tone {
    case .needsDan: needs ?? JarvisWidgetTone.inkFaint
    case .working: JarvisWidgetTone.caution
    case .queued: JarvisWidgetTone.inkFaint
    case .done: JarvisWidgetTone.positive
    }
}

private func needsColour(_ data: JarvisDeliveryWidgetData) -> Color? {
    JarvisWidgetNeeds.colour(decisions: data.decisions, tests: data.tests)
}

/// Small: the four counts of the delivery overview, one row each.
struct JarvisDeliverySmallWidgetView: View {
    let entry: JarvisWidgetEntry

    var body: some View {
        let language = entry.language
        JarvisWidgetStateView(state: entry.delivery, language: language, emptyCopy: .emptyDelivery) { data, stale in
            VStack(alignment: .leading, spacing: 4) {
                JarvisWidgetHeader(
                    title: JarvisWidgetCopy.delivery.text(language: language),
                    trailing: JarvisWidgetPhrase.deliveryAsOf(data, isStale: stale, now: entry.date, language: language),
                    trailingIsAccent: false
                )
                ForEach(toneOrder, id: \.self) { tone in
                    let count = data.count(tone)
                    let needs = tone == .needsDan ? needsColour(data) : nil
                    VStack(alignment: .leading, spacing: 1) {
                        HStack(spacing: 8) {
                            Circle().fill(dotColour(tone, needs: needs))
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
                                .foregroundStyle(needs ?? JarvisWidgetTone.ink)
                        }
                        if tone == .needsDan,
                           let split = JarvisWidgetNeeds.split(tests: data.tests, decisions: data.decisions, language: language) {
                            split
                                .font(JarvisWidgetType.text(10.5))
                                .lineLimit(1)
                                .minimumScaleFactor(0.7)
                                .padding(.leading, 15)
                        }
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
                    trailingText: header(data, stale: stale, language: language)
                )
                HStack(spacing: 12) {
                    ForEach(toneOrder, id: \.self) { tone in
                        let needs = tone == .needsDan ? needsColour(data) : nil
                        HStack(spacing: 4) {
                            Circle().fill(dotColour(tone, needs: needs)).frame(width: 7, height: 7)
                                .accessibilityHidden(true)
                            Text("\(data.count(tone))")
                                .font(JarvisWidgetType.text(13, .semibold))
                                .foregroundStyle(needs ?? JarvisWidgetTone.ink)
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
                        JarvisDeliveryItemRow(item: item, language: language)
                            .frame(maxHeight: .infinity)
                    }
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            .jarvisWidgetStaleAppearance(stale)
        }
        .jarvisWidgetSurface()
    }

    /// The split of the tests and decisions, or the total when there is no test, and the age once it is not current.
    private func header(_ data: JarvisDeliveryWidgetData, stale: Bool, language: JarvisAppLanguage) -> Text? {
        let asOf = JarvisWidgetPhrase.deliveryAsOf(data, isStale: stale, now: entry.date, language: language)
        if let split = JarvisWidgetNeeds.split(tests: data.tests, decisions: data.decisions, language: language) {
            guard let asOf else { return split }
            return Text("\(split) \u{00b7} \(asOf)")
        }
        return (asOf ?? JarvisWidgetPhrase.deliveryNeedsYou(data, language: language)).map { Text(verbatim: $0) }
    }
}

/// One item: a status dot, "#N title" and one line saying what Dan must do, or where the work stands.
private struct JarvisDeliveryItemRow: View {
    let item: JarvisDeliveryWidgetData.Item
    let language: JarvisAppLanguage

    private var secondLine: String {
        if item.awaitsTest { return "\(JarvisWidgetCopy.awaitingTest.text(language: language)) \u{00b7} \(item.line)" }
        return item.tone == .needsDan ? item.line : (JarvisWidgetPhrase.deliveryDetail(item).isEmpty ? item.line : JarvisWidgetPhrase.deliveryDetail(item))
    }

    var body: some View {
        HStack(spacing: 9) {
            Circle().fill(dotColour(item.tone, needs: item.awaitsTest ? JarvisWidgetTone.info : JarvisWidgetTone.critical))
                .frame(width: 7, height: 7)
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
