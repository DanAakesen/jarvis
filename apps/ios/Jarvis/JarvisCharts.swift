import Charts
import JarvisCore
import SwiftUI

// The approved design's data components (Sparkline, BarChart, TimeSeries, BulletMeter, Heatmap cards). Series
// colours come from the theme in a fixed order (data-1, 2, 3, 5, 4, 6) and follow the entity, not its rank. Missing
// data is a gap or a hatched cell, never a zero. The area fade is the only gradient in a chart.

/// One point of a series; `value == nil` is a missing reading.
struct JarvisChartPoint: Identifiable, Hashable {
    let id: Int
    let label: String
    let date: Date?
    let value: Double?

    init(id: Int, label: String = "", date: Date? = nil, value: Double?) {
        self.id = id
        self.label = label
        self.date = date
        self.value = value
    }
}

// MARK: - Sparkline

/// The shape of a series beside its number, with no axis (Sparkline card): a 1.5 pt line in the series colour with
/// a faint area under it and a dot on the latest value. Gaps stay gaps.
struct JarvisSparkline: View {
    let values: [Double?]
    var color: Color?
    var height: CGFloat = 24
    @Environment(\.jarvisDesign) private var design

    var body: some View {
        let stroke = color ?? design.palette.data1
        let fade = design.gradient
        Canvas { context, size in
            let known = values.compactMap { $0 }
            guard values.count > 1, let low = known.min(), let high = known.max() else { return }
            let span = high > low ? high - low : 1
            let step = size.width / CGFloat(values.count - 1)
            func point(_ index: Int, _ value: Double) -> CGPoint {
                CGPoint(x: CGFloat(index) * step,
                        y: 1.5 + (size.height - 3) * CGFloat(1 - (value - low) / span))
            }
            var segments: [[CGPoint]] = [[]]
            for (index, value) in values.enumerated() {
                if let value {
                    segments[segments.count - 1].append(point(index, value))
                } else if !(segments.last?.isEmpty ?? true) {
                    segments.append([])
                }
            }
            for segment in segments where segment.count > 1 {
                var line = Path()
                line.addLines(segment)
                var area = line
                area.addLine(to: CGPoint(x: segment[segment.count - 1].x, y: size.height))
                area.addLine(to: CGPoint(x: segment[0].x, y: size.height))
                area.closeSubpath()
                context.fill(area, with: .linearGradient(
                    Gradient(colors: [stroke.opacity(0.22 * fade), stroke.opacity(0)]),
                    startPoint: .zero, endPoint: CGPoint(x: 0, y: size.height)))
                context.stroke(line, with: .color(stroke),
                               style: StrokeStyle(lineWidth: 1.5, lineCap: .round, lineJoin: .round))
            }
            if let lastIndex = values.lastIndex(where: { $0 != nil }), let last = values[lastIndex] {
                let p = point(lastIndex, last)
                context.fill(Path(ellipseIn: CGRect(x: p.x - 2, y: p.y - 2, width: 4, height: 4)), with: .color(stroke))
            }
        }
        .frame(height: height)
        .accessibilityHidden(true)
    }
}

// MARK: - Bar chart

/// Counts per period (BarChart card): bars from zero with 2 pt rounded tops, the current period at full strength
/// and the others softer, an optional goal line. A missing period is an empty slot.
struct JarvisBarChart: View {
    let points: [JarvisChartPoint]
    var goal: Double?
    var highlightsLast = true
    var unit = ""
    var height: CGFloat = 120
    @Environment(\.jarvisDesign) private var design

    var body: some View {
        let palette = design.palette
        let lastID = points.last(where: { $0.value != nil })?.id
        Chart {
            ForEach(points) { point in
                if let value = point.value {
                    BarMark(x: .value("Period", point.label), y: .value("Value", value), width: .ratio(0.62))
                        .foregroundStyle(palette.data1.opacity(!highlightsLast || point.id == lastID ? 1 : 0.55))
                        .cornerRadius(2)
                } else {
                    BarMark(x: .value("Period", point.label), y: .value("Value", 0))
                        .foregroundStyle(Color.clear)
                }
            }
            if let goal {
                RuleMark(y: .value("Goal", goal))
                    .foregroundStyle(palette.ink)
                    .lineStyle(StrokeStyle(lineWidth: 1, dash: [3, 3]))
            }
        }
        .chartYAxis {
            AxisMarks(position: .leading) { _ in
                AxisGridLine().foregroundStyle(palette.grid)
                AxisValueLabel().font(JarvisFont.font(size: 11)).foregroundStyle(palette.inkFaint)
            }
        }
        .chartXAxis {
            AxisMarks { _ in
                AxisValueLabel().font(JarvisFont.font(size: 11)).foregroundStyle(palette.inkFaint)
            }
        }
        .frame(height: height)
    }
}

// MARK: - Time series

/// A series over time (TimeSeries card): a 1.5 pt line with the area fade (scaled by Gradient), an optional dashed
/// neutral comparison series and a goal line, one y axis with its unit, quiet gridlines. Gaps are gaps.
struct JarvisTimeSeries: View {
    let points: [JarvisChartPoint]
    var comparison: [JarvisChartPoint] = []
    var goal: Double?
    var unit = ""
    var height: CGFloat = 140
    @Environment(\.jarvisDesign) private var design

    /// The y range fits the readings and the goal with a little room, not zero: a weight of 82 kg reads as a line,
    /// not a flat bar at the top of an empty chart.
    private var domain: ClosedRange<Double> {
        var values: [Double] = []
        for point in points { if let value = point.value { values.append(value) } }
        for point in comparison { if let value = point.value { values.append(value) } }
        if let goal { values.append(goal) }
        guard let low = values.min(), let high = values.max() else { return 0...1 }
        let room = max((high - low) * 0.15, abs(high) * 0.01, 0.5)
        return (low - room)...(high + room)
    }

    var body: some View {
        let palette = design.palette
        let range = domain
        Chart {
            ForEach(comparison) { point in
                if let value = point.value, let date = point.date {
                    LineMark(x: .value("Date", date), y: .value("Previous", value), series: .value("Series", "previous"))
                        .foregroundStyle(palette.inkFaint)
                        .lineStyle(StrokeStyle(lineWidth: 1.25, dash: [4, 3]))
                }
            }
            ForEach(points) { point in
                if let value = point.value, let date = point.date {
                    AreaMark(x: .value("Date", date), yStart: .value("Base", range.lowerBound), yEnd: .value("Value", value))
                        .foregroundStyle(LinearGradient(colors: [palette.data1.opacity(0.24 * design.gradient), palette.data1.opacity(0)],
                                                        startPoint: .top, endPoint: .bottom))
                    LineMark(x: .value("Date", date), y: .value("Value", value), series: .value("Series", "current"))
                        .foregroundStyle(palette.data1)
                        .lineStyle(StrokeStyle(lineWidth: 1.5, lineCap: .round, lineJoin: .round))
                }
            }
            if let goal {
                RuleMark(y: .value("Goal", goal))
                    .foregroundStyle(palette.ink)
                    .lineStyle(StrokeStyle(lineWidth: 1, dash: [3, 3]))
            }
        }
        .chartYScale(domain: range)
        .chartYAxis {
            AxisMarks(position: .leading, values: .automatic(desiredCount: 4)) { _ in
                AxisGridLine().foregroundStyle(palette.grid)
                AxisValueLabel().font(JarvisFont.font(size: 11)).foregroundStyle(palette.inkFaint)
            }
        }
        .chartXAxis {
            AxisMarks(values: .automatic(desiredCount: 4)) { _ in
                AxisValueLabel().font(JarvisFont.font(size: 11)).foregroundStyle(palette.inkFaint)
            }
        }
        .frame(height: height)
    }
}

// MARK: - Legend

/// A chart legend (`.jv-legend`) that carries the values: a swatch, the name and the value in tabular figures.
struct JarvisLegendItem: Identifiable {
    let id: String
    let title: String
    let value: String?
    let color: Color
}

struct JarvisLegend: View {
    let items: [JarvisLegendItem]
    @Environment(\.jarvisDesign) private var design

    var body: some View {
        let palette = design.palette
        FlowLayout(spacing: 16, lineSpacing: 4) {
            ForEach(items) { item in
                HStack(spacing: 6) {
                    RoundedRectangle(cornerRadius: 2).fill(item.color).frame(width: 8, height: 8)
                    Text(item.title).foregroundStyle(palette.inkMuted)
                    if let value = item.value {
                        Text(value).fontWeight(.semibold).monospacedDigit().foregroundStyle(palette.ink)
                    }
                }
                .font(JarvisFont.font(size: 12))
                .accessibilityElement(children: .combine)
            }
        }
    }
}

/// Wraps its children onto new lines like text.
private struct FlowLayout: Layout {
    var spacing: CGFloat
    var lineSpacing: CGFloat

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let rows = arrange(width: proposal.width ?? .infinity, subviews: subviews)
        let width = rows.map(\.width).max() ?? 0
        let height = rows.map(\.height).reduce(0, +) + lineSpacing * CGFloat(max(0, rows.count - 1))
        return CGSize(width: proposal.width.map { min($0, width) } ?? width, height: height)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var y = bounds.minY
        for row in arrange(width: bounds.width, subviews: subviews) {
            var x = bounds.minX
            for index in row.indices {
                let size = subviews[index].sizeThatFits(.unspecified)
                subviews[index].place(at: CGPoint(x: x, y: y), proposal: ProposedViewSize(size))
                x += size.width + spacing
            }
            y += row.height + lineSpacing
        }
    }

    private struct Row {
        var indices: [Int] = []
        var width: CGFloat = 0
        var height: CGFloat = 0
    }

    private func arrange(width: CGFloat, subviews: Subviews) -> [Row] {
        var rows: [Row] = [Row()]
        for index in subviews.indices {
            let size = subviews[index].sizeThatFits(.unspecified)
            let extra = rows[rows.count - 1].indices.isEmpty ? size.width : rows[rows.count - 1].width + spacing + size.width
            if extra > width, !rows[rows.count - 1].indices.isEmpty {
                rows.append(Row())
            }
            var row = rows[rows.count - 1]
            row.width = row.indices.isEmpty ? size.width : row.width + spacing + size.width
            row.height = max(row.height, size.height)
            row.indices.append(index)
            rows[rows.count - 1] = row
        }
        return rows
    }
}

// MARK: - Bullet meter and split bar

/// A value against a goal (BulletMeter card): the name, an 8 pt bar on the track with a 2 by 14 ink tick at the
/// goal, and the figure and goal written out on the right. The bar can pass the goal.
struct JarvisBulletMeter: View {
    let name: String
    let value: Double
    let goal: Double
    var maximum: Double?
    let valueText: String
    var goalText: String?
    var color: Color?
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        let palette = design.palette
        let top = max(maximum ?? max(value, goal) * 1.1, 0.0001)
        HStack(spacing: 12) {
            Text(name).font(JarvisFont.font(size: 12)).foregroundStyle(palette.inkMuted).lineLimit(1)
                .frame(minWidth: 64, alignment: .leading)
            GeometryReader { proxy in
                let width = proxy.size.width
                ZStack(alignment: .leading) {
                    RoundedRectangle(cornerRadius: theme.radius.scaled(2)).fill(palette.track)
                    RoundedRectangle(cornerRadius: theme.radius.scaled(2)).fill(color ?? palette.data1)
                        .frame(width: width * CGFloat(min(1, value / top)))
                    RoundedRectangle(cornerRadius: 1).fill(palette.ink)
                        .frame(width: 2, height: 14)
                        .offset(x: width * CGFloat(min(1, goal / top)) - 1)
                }
                .frame(height: 8)
                .frame(maxHeight: .infinity)
            }
            .frame(height: 14)
            (Text(valueText).font(JarvisFont.font(size: 13, weight: .semibold)).foregroundStyle(palette.ink)
                + Text(goalText.map { " / " + $0 } ?? "").font(JarvisFont.font(size: 12)).foregroundStyle(palette.inkFaint))
                .monospacedDigit()
                .lineLimit(1)
                .layoutPriority(1)
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(name), \(valueText)" + (goalText.map { ", goal \($0)" } ?? ""))
    }
}

/// One bar divided into parts of a whole (`.jv-split`): 10 pt high with 2 pt gaps. Always shown with a legend
/// that gives each part's value.
struct JarvisSplitBar: View {
    let parts: [(value: Double, color: Color)]
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        GeometryReader { proxy in
            let total = max(parts.map(\.value).reduce(0, +), 0.0001)
            let gaps = CGFloat(max(0, parts.count - 1)) * 2
            HStack(spacing: 2) {
                ForEach(Array(parts.enumerated()), id: \.offset) { _, part in
                    RoundedRectangle(cornerRadius: theme.radius.scaled(2)).fill(part.color)
                        .frame(width: max(2, (proxy.size.width - gaps) * CGFloat(part.value / total)))
                }
            }
        }
        .frame(height: 10)
        .accessibilityHidden(true)
    }
}

// MARK: - Heatmap

/// Magnitude over two dimensions (Heatmap card): one hue from the track to data-1, 16 pt cells with radius 2, row
/// and column labels in 11 pt ink-faint, and a hatched cell for a missing reading.
struct JarvisHeatmap: View {
    /// Rows of values from 0 to 1; nil is a missing reading.
    let rows: [[Double?]]
    var rowLabels: [String] = []
    var columnLabels: [String] = []
    var cellHeight: CGFloat = 16
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    /// The row-label column; labels scale down rather than wrap or widen the page.
    private static let labelWidth: CGFloat = 30

    var body: some View {
        let palette = design.palette
        let hasLabels = !rowLabels.isEmpty
        VStack(alignment: .leading, spacing: 2) {
            ForEach(Array(rows.enumerated()), id: \.offset) { rowIndex, row in
                HStack(spacing: 2) {
                    if hasLabels {
                        Text(rowIndex < rowLabels.count ? rowLabels[rowIndex] : "")
                            .font(JarvisFont.font(size: 11)).foregroundStyle(palette.inkFaint)
                            .lineLimit(1)
                            .minimumScaleFactor(0.7)
                            .frame(width: Self.labelWidth, alignment: .leading)
                            .padding(.trailing, 4)
                    }
                    ForEach(Array(row.enumerated()), id: \.offset) { _, value in
                        cell(value)
                    }
                }
            }
            if !columnLabels.isEmpty {
                HStack(spacing: 2) {
                    if hasLabels { Color.clear.frame(width: Self.labelWidth).padding(.trailing, 4) }
                    ForEach(Array(columnLabels.enumerated()), id: \.offset) { _, label in
                        // Each label starts at its column and may run into the next, empty, one.
                        Color.clear
                            .frame(maxWidth: .infinity, minHeight: 14)
                            .overlay(alignment: .leading) {
                                Text(label).font(JarvisFont.font(size: 11)).foregroundStyle(palette.inkFaint)
                                    .lineLimit(1)
                                    .fixedSize()
                            }
                    }
                }
            }
        }
        .accessibilityElement(children: .ignore)
    }

    @ViewBuilder private func cell(_ value: Double?) -> some View {
        let palette = design.palette
        let shape = RoundedRectangle(cornerRadius: theme.radius.scaled(2), style: .continuous)
        if let value {
            shape.fill(palette.track.mix(with: palette.data1, by: min(1, max(0, value)), in: .perceptual))
                .frame(height: cellHeight)
                .frame(maxWidth: .infinity)
        } else {
            shape.fill(.clear)
                .overlay {
                    Canvas { context, size in
                        var path = Path()
                        var x: CGFloat = -size.height
                        while x < size.width {
                            path.move(to: CGPoint(x: x, y: size.height))
                            path.addLine(to: CGPoint(x: x + size.height, y: 0))
                            x += 4
                        }
                        context.stroke(path, with: .color(palette.track), lineWidth: 1.4)
                    }
                    .clipShape(shape)
                }
                .frame(height: cellHeight)
                .frame(maxWidth: .infinity)
        }
    }
}

// MARK: - Stacked bar chart

struct JarvisStackedBarSegment: Identifiable, Equatable {
    let id: String
    let value: Double
    let color: Color
}

struct JarvisStackedBarBucket: Identifiable, Equatable {
    let id: String
    let label: String
    let segments: [JarvisStackedBarSegment]

    var total: Double { segments.reduce(0) { $0 + max(0, $1.value) } }
}

/// Stacked vertical bar chart (ScreenPhoneUsage): flat columns built from `palette.data1..data4`, subtle gridlines,
/// tabular Y-axis top/bottom ticks and start/end X-axis labels. Optional tap selection dims non-selected bars.
struct JarvisStackedBarChart: View {
    let buckets: [JarvisStackedBarBucket]
    var height: CGFloat = 104
    var selectedID: String?
    var topAxisLabel: String?
    var bottomAxisLabel = "0"
    var onSelect: ((String?) -> Void)?
    @Environment(\.jarvisDesign) private var design

    private var peak: Double { max(buckets.map(\.total).max() ?? 0, 0.0001) }

    var body: some View {
        let palette = design.palette
        VStack(alignment: .leading, spacing: 6) {
            ZStack(alignment: .bottom) {
                VStack(spacing: 0) {
                    gridLine(palette: palette)
                    Spacer(minLength: 0)
                    gridLine(palette: palette)
                    Spacer(minLength: 0)
                    Rectangle().fill(palette.lineStrong).frame(height: 1)
                }
                HStack(alignment: .bottom, spacing: buckets.count > 20 ? 2 : 4) {
                    ForEach(buckets) { bucket in
                        barColumn(bucket: bucket)
                    }
                }
                .padding(.top, 4)
            }
            .frame(height: height)
            .overlay(alignment: .topTrailing) {
                if let topAxisLabel {
                    Text(topAxisLabel)
                        .font(JarvisFont.font(size: 10.5))
                        .monospacedDigit()
                        .foregroundStyle(palette.inkFaint)
                        .allowsHitTesting(false)
                }
            }
            HStack {
                if let first = buckets.first {
                    Text(first.label).font(JarvisFont.font(size: 10.5)).monospacedDigit().foregroundStyle(palette.inkFaint)
                }
                Spacer(minLength: 0)
                if buckets.count > 2 {
                    Text(buckets[buckets.count / 2].label)
                        .font(JarvisFont.font(size: 10.5)).monospacedDigit().foregroundStyle(palette.inkFaint)
                    Spacer(minLength: 0)
                }
                if let last = buckets.last, buckets.count > 1 {
                    Text(last.label).font(JarvisFont.font(size: 10.5)).monospacedDigit().foregroundStyle(palette.inkFaint)
                }
            }
        }
    }

    private func gridLine(palette: JarvisDesignPalette) -> some View {
        Rectangle().fill(palette.line).frame(height: 1)
    }

    @ViewBuilder
    private func barColumn(bucket: JarvisStackedBarBucket) -> some View {
        let isDimmed = selectedID != nil && selectedID != bucket.id
        let column = GeometryReader { proxy in
            let maxBarHeight = max(0, proxy.size.height - 2)
            let visibleSegments = bucket.segments.filter { $0.value > 0 }
            VStack(spacing: 0) {
                Spacer(minLength: 0)
                if visibleSegments.isEmpty {
                    Rectangle().fill(Color.clear).frame(height: 1)
                } else {
                    VStack(spacing: 0) {
                        ForEach(visibleSegments.reversed()) { segment in
                            let h = max(1, CGFloat(segment.value / peak) * maxBarHeight)
                            Rectangle().fill(segment.color).frame(height: h)
                        }
                    }
                    .clipShape(UnevenRoundedRectangle(
                        topLeadingRadius: 2, bottomLeadingRadius: 0, bottomTrailingRadius: 0, topTrailingRadius: 2
                    ))
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottom)
        }
        .opacity(isDimmed ? 0.35 : 1)

        if let onSelect {
            Button {
                onSelect(selectedID == bucket.id ? nil : bucket.id)
            } label: {
                column.contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(bucket.label)
            .accessibilityAddTraits(selectedID == bucket.id ? .isSelected : [])
        } else {
            column
        }
    }
}
