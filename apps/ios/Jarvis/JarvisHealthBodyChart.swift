import Charts
import Foundation
import JarvisCore
import SwiftUI

private enum JarvisHealthChartMetrics {
    static let healthChartLineWidth: CGFloat = 2
}

/// Show the recorded dates and preserve their relative spacing.
struct JarvisHealthBodyChart: View {
    @Environment(\.jarvisTheme) private var theme
    let metric: JarvisHealthMetricSeries
    let period: JarvisHealthPeriod
    let client: JarvisHealthClient?
    let capabilities: JarvisHealthCapabilities?
    let language: JarvisAppLanguage
    var allBodyMetric: JarvisHealthLogic.BodyMetric? = nil
    @State private var selectedID: Int?

    private var copy: JarvisHealthCopy { JarvisHealthCopy(language: language) }
    private var trend: JarvisBodyTrend { JarvisBodyTrend(rows: metric.read.items, period: period) }
    private var reading: JarvisBodyTrend.Reading? {
        trend.readings.first { $0.id == selectedID } ?? trend.latest
    }
    private var identifier: String { "health.body.\(metric.metricName)" }

    var body: some View {
        JarvisThemeVStack(alignment: .leading, spacing: .medium) {
            NavigationLink {
                JarvisHealthDetailView(client: client, capabilities: capabilities,
                    kind: .metric(metric.metricName, metric.title, period), language: language, allBodyMetric: allBodyMetric)
            } label: {
                JarvisThemeVStack(alignment: .leading, spacing: .xSmall) {
                    HStack {
                        Text(copy.text(metric.title)).jarvisType(.subheading)
                        Spacer(minLength: theme.spacing.xSmall)
                        JarvisIcon(.chevronRight).jarvisType(.caption).fontWeight(.semibold)
                            .foregroundStyle(JarvisTextTone.secondary.style).accessibilityHidden(true)
                    }
                    if let reading {
                        ViewThatFits(in: .horizontal) {
                            HStack(alignment: .firstTextBaseline) {
                                value(reading)
                                Spacer(minLength: theme.spacing.xSmall)
                                dateLabel(reading)
                            }
                            JarvisThemeVStack(alignment: .leading, spacing: .xSmall) {
                                value(reading)
                                dateLabel(reading)
                            }
                        }
                        if let index = trend.readings.firstIndex(where: { $0.id == reading.id }), index > 0 {
                            let previous = trend.readings[index - 1]
                            let change = reading.value - previous.value
                            let unit = reading.unit == "%" ? "pp" : reading.unit
                            Text("\(change > 0 ? "+" : "")\(formatBodyMeasurement(change, language: language)) \(unit) since \(JarvisHealthLocalization.formattedDate(previous.day, language: language))")
                                .jarvisType(.bodySmall).foregroundStyle(JarvisTextTone.secondary.style)
                        }
                    }
                }
                .foregroundStyle(JarvisTextTone.primary.style)
                .frame(minHeight: JarvisSwiftUITheme.baseline.size.touchTarget)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityElement(children: .combine)
            .accessibilityHint(copy.text(.measurements))
            .accessibilityIdentifier("\(identifier).details")

            if trend.readings.isEmpty {
                JarvisHealthStateLine(state: metric.read.state == .available ? .empty : metric.read.state,
                                      language: language)
            } else {
                JarvisBodyTrendPlot(trend: trend, period: period, title: copy.text(metric.title),
                                    language: language, selectedID: $selectedID)
                    .accessibilityIdentifier("\(identifier).chart")
                HStack(alignment: .top) {
                    Text(String(format: copy.text(trend.readings.count == 1 ? .oneMeasurement : .measurementCount),
                                trend.readings.count))
                    Spacer(minLength: 0)
                    if metric.read.hasMore || trend.excludesOtherUnits { Text(copy.text(.partial)) }
                    if metric.read.isStale { Text(copy.text(.stale)) }
                }
                .jarvisType(.caption).foregroundStyle(JarvisTextTone.secondary.style)
            }
        }
        .onChange(of: period) { selectedID = nil }
        .onChange(of: metric.read.items) { previous, current in
            selectedID = JarvisBodyTrend(rows: current, period: period).selectionID(
                retaining: selectedID, from: JarvisBodyTrend(rows: previous, period: period)
            )
        }
    }

    private func value(_ reading: JarvisBodyTrend.Reading) -> some View {
        Text("\(formatBodyMeasurement(reading.value, language: language)) \(reading.unit)")
            .jarvisType(.numXL).foregroundStyle(JarvisPalette.shared.primaryColor).monospacedDigit()
            .fixedSize(horizontal: false, vertical: true)
    }

    private func dateLabel(_ reading: JarvisBodyTrend.Reading) -> some View {
        Text(JarvisHealthLocalization.formattedDate(reading.day, language: language))
            .jarvisType(.caption).foregroundStyle(JarvisTextTone.secondary.style)
            .fixedSize(horizontal: true, vertical: false)
    }
}

struct JarvisBodyTrendPlot: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @ScaledMetric(relativeTo: .caption) private var chartHeight = JarvisHealthMetrics.chartHeight
    let trend: JarvisBodyTrend
    let period: JarvisHealthPeriod
    let title: String
    let language: JarvisAppLanguage
    @Binding var selectedID: Int?

    private var copy: JarvisHealthCopy { JarvisHealthCopy(language: language) }
    private var start: Date { trend.readings.first?.date ?? parseDate(period.startDate)! }
    private var end: Date { trend.latest?.date ?? parseDate(period.endDate)! }
    private var ticks: [Date] {
        if start == end { return [start] }
        return trend.readings.count <= 2 || dynamicTypeSize.isAccessibilitySize ? [start, end]
            : [start, start.addingTimeInterval(end.timeIntervalSince(start) / 2), end]
    }

    var body: some View {
        Chart {
            ForEach(trend.readings) { point in
                if trend.readings.count > 1 {
                    LineMark(x: .value(copy.text(.date), point.date), y: .value(title, point.value))
                        .interpolationMethod(.linear)
                        .lineStyle(StrokeStyle(lineWidth: JarvisHealthChartMetrics.healthChartLineWidth,
                                               lineCap: .round, lineJoin: .round))
                        .foregroundStyle(JarvisPalette.shared.primaryColor)
                }
                PointMark(x: .value(copy.text(.date), point.date), y: .value(title, point.value))
                    .symbolSize(point.id == selectedID ? 64 : 28)
                    .foregroundStyle(JarvisPalette.shared.primaryColor)
            }
            if let point = trend.readings.first(where: { $0.id == selectedID }) {
                RuleMark(x: .value(copy.text(.date), point.date))
                    .foregroundStyle(JarvisTextTone.mutedSecondary)
                    .lineStyle(StrokeStyle(lineWidth: 1, dash: [3, 3]))
            }
        }
        .chartXScale(domain: start...max(end, start.addingTimeInterval(86_400)))
        .chartYScale(domain: trend.domain)
        .chartXAxis {
            AxisMarks(values: ticks) { axis in
                if let date = axis.as(Date.self) {
                    AxisValueLabel(anchor: date == start ? .topLeading : date == end ? .topTrailing : .top) {
                        Text(shortDate(date))
                            .fixedSize(horizontal: true, vertical: false)
                    }
                }
            }
        }
        .chartYAxis {
            AxisMarks(position: .leading, values: .automatic(desiredCount: 3)) { axis in
                AxisGridLine().foregroundStyle(Color.secondary.opacity(0.15))
                AxisValueLabel {
                    if let value = axis.as(Double.self) {
                        Text(formatBodyMeasurement(value, language: language))
                    }
                }
            }
        }
        .chartOverlay { proxy in
            GeometryReader { geometry in
                Rectangle().fill(.clear).contentShape(Rectangle())
                    .onTapGesture(coordinateSpace: .local) { location in
                        guard let frame = proxy.plotFrame else { return }
                        let plot = geometry[frame]
                        guard plot.contains(location),
                              let date: Date = proxy.value(atX: location.x - plot.minX),
                              let point = trend.nearest(to: date) else { return }
                        selectedID = selectedID == point.id ? nil : point.id
                    }
            }
        }
        .frame(height: chartHeight)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(title)
        .accessibilityValue(accessibilitySummary)
        .accessibilityAdjustableAction { direction in
            guard !trend.readings.isEmpty else { return }
            let index = trend.readings.firstIndex { $0.id == selectedID } ?? trend.readings.count - 1
            switch direction {
            case .increment: selectedID = trend.readings[min(index + 1, trend.readings.count - 1)].id
            case .decrement: selectedID = trend.readings[max(index - 1, 0)].id
            @unknown default: break
            }
        }
    }
    private var accessibilitySummary: String {
        guard let point = trend.readings.first(where: { $0.id == selectedID }) ?? trend.latest else {
            return copy.text(.empty)
        }
        return "\(JarvisHealthLocalization.formattedDate(point.day, language: language)): \(formatBodyMeasurement(point.value, language: language)) \(point.unit)"
    }

    private func shortDate(_ date: Date) -> String {
        let formatter = DateFormatter()
        formatter.locale = language.locale
        formatter.timeZone = TimeZone(secondsFromGMT: 0)
        formatter.setLocalizedDateFormatFromTemplate("d MMM")
        return formatter.string(from: date)
    }

}

/// Body readings need decimal precision; compact activity counts round below one thousand.
func formatBodyMeasurement(_ value: Double, language: JarvisAppLanguage) -> String {
    value.formatted(.number.locale(language.locale).precision(.fractionLength(0...2)).grouping(.never))
}
