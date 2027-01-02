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
    /// The previous period, point for point, drawn dashed on the same scale.
    var comparison: [Double?] = []
    var color: Color?
    var height: CGFloat = 24
    @Environment(\.jarvisDesign) private var design

    var body: some View {
        let stroke = color ?? design.palette.data1
        let faint = design.palette.inkFaint
        let fade = design.gradient
        Canvas { context, size in
            let known = values.compactMap { $0 } + comparison.compactMap { $0 }
            let count = max(values.count, comparison.count)
            guard count > 1, let low = known.min(), let high = known.max() else { return }
            let span = high > low ? high - low : 1
            let step = size.width / CGFloat(count - 1)
            func point(_ index: Int, _ value: Double) -> CGPoint {
                CGPoint(x: CGFloat(index) * step,
                        y: 1.5 + (size.height - 3) * CGFloat(1 - (value - low) / span))
            }
            func segments(_ series: [Double?]) -> [[CGPoint]] {
                var result: [[CGPoint]] = [[]]
                for (index, value) in series.enumerated() {
                    if let value {
                        result[result.count - 1].append(point(index, value))
                    } else if !(result.last?.isEmpty ?? true) {
                        result.append([])
                    }
                }
                return result.filter { $0.count > 1 }
            }
            for segment in segments(comparison) {
                var line = Path()
                line.addLines(segment)
                context.stroke(line, with: .color(faint), style: StrokeStyle(lineWidth: 1.25, dash: [4, 3]))
            }
            for segment in segments(values) {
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
    /// A dot on the newest reading, ringed in the surface colour.
    var marksLatest = false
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
            if marksLatest, let last = points.last(where: { $0.value != nil && $0.date != nil }),
               let value = last.value, let date = last.date {
                PointMark(x: .value("Date", date), y: .value("Value", value))
                    .symbol {
                        Circle().fill(palette.data1)
                            .overlay { Circle().strokeBorder(palette.surface, lineWidth: 2) }
                            .frame(width: 10, height: 10)
                    }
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
    /// How the item's mark is drawn, so the legend shows what the chart shows.
    enum Mark {
        case swatch, dashedOutline, dashedLine
    }

    let id: String
    let title: String
    let value: String?
    let color: Color
    var mark: Mark = .swatch
}

struct JarvisLegend: View {
    let items: [JarvisLegendItem]
    @Environment(\.jarvisDesign) private var design

    var body: some View {
        let palette = design.palette
        FlowLayout(spacing: 16, lineSpacing: 4) {
            ForEach(items) { item in
                HStack(spacing: 6) {
                    mark(item)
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

extension JarvisLegend {
    @ViewBuilder private func mark(_ item: JarvisLegendItem) -> some View {
        let swatch = JarvisChartMetrics.swatch
        let stroke = StrokeStyle(lineWidth: JarvisChartMetrics.lineWidth, dash: JarvisChartMetrics.dash)
        switch item.mark {
        case .swatch:
            RoundedRectangle(cornerRadius: 2).fill(item.color).frame(width: swatch, height: swatch)
        case .dashedOutline:
            RoundedRectangle(cornerRadius: 2).strokeBorder(item.color, style: stroke).frame(width: swatch, height: swatch)
        case .dashedLine:
            Path { path in
                path.move(to: CGPoint(x: 0, y: swatch / 2))
                path.addLine(to: CGPoint(x: JarvisChartMetrics.lineSwatchWidth, y: swatch / 2))
            }
            .stroke(item.color, style: stroke)
            .frame(width: JarvisChartMetrics.lineSwatchWidth, height: swatch)
        }
    }
}

/// Wraps its children onto new lines like text.
struct FlowLayout: Layout {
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

// MARK: - Queue flow

/// Work through a queue (ScreenPhoneFactory `.flow`): what waits, the stages it passes with a column each and failing
/// work in red on top, and what is done. A stage not counted reads a dash.
struct JarvisQueueFlow: View {
    struct Stage: Identifiable {
        let id: String
        let title: String
        let count: Int?
        var failing = 0
    }

    let queued: Int
    let stages: [Stage]
    let done: Int
    let doneTitle: String
    let accessibilityText: String
    @Environment(\.jarvisDesign) private var design
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    var body: some View {
        let palette = design.palette
        Group {
            if dynamicTypeSize.isAccessibilitySize {
                VStack(spacing: 0) {
                    JarvisKeyValueRow(label: "Queued", value: String(queued))
                    ForEach(stages) { stage in
                        JarvisKeyValueRow(
                            label: stage.title, value: stage.count.map(String.init) ?? "–",
                            tone: stage.failing > 0 ? .bad : nil)
                    }
                    JarvisKeyValueRow(label: doneTitle, value: String(done))
                }
                .padding(.horizontal, 12)
            } else {
                HStack(alignment: .top, spacing: 0) {
                    end(queued, title: "Queued", color: palette.ink)
                    divider
                    HStack(alignment: .top, spacing: 0) {
                        ForEach(stages) { column($0) }
                    }
                    .frame(maxWidth: .infinity)
                    divider
                    end(done, title: doneTitle, color: palette.positive)
                }
                .padding(.horizontal, 4)
                .padding(.vertical, 9)
                .fixedSize(horizontal: false, vertical: true)
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(accessibilityText)
    }

    private var divider: some View {
        Rectangle().fill(design.palette.line).frame(width: 1)
    }

    private func end(_ value: Int, title: String, color: Color) -> some View {
        let palette = design.palette
        return VStack(spacing: 2) {
            Spacer(minLength: 0)
            Text(String(value))
                .font(JarvisFont.font(size: 17, weight: value == 0 ? .regular : .semibold))
                .monospacedDigit()
                .foregroundStyle(value == 0 ? palette.inkFaint : color)
            Spacer(minLength: 0)
            Text(title).font(JarvisFont.font(size: 10.5)).foregroundStyle(palette.inkFaint).lineLimit(1)
                .minimumScaleFactor(0.8)
        }
        .frame(width: 62)
    }

    private func column(_ stage: Stage) -> some View {
        let palette = design.palette
        let largest = max(stages.compactMap(\.count).max() ?? 0, 1)
        let count = stage.count ?? 0
        let failing = min(stage.failing, count)
        func height(_ value: Int) -> CGFloat { value == 0 ? 0 : max(CGFloat(value) / CGFloat(largest), 0.09) * 28 }
        return VStack(spacing: 0) {
            Text(stage.count.map(String.init) ?? "–")
                .font(JarvisFont.font(size: 12.5, weight: count == 0 ? .regular : .semibold))
                .monospacedDigit()
                .foregroundStyle(count == 0 ? palette.inkFaint : palette.ink)
            VStack(spacing: 1) {
                Spacer(minLength: 0)
                if failing > 0 {
                    UnevenRoundedRectangle(topLeadingRadius: 3, topTrailingRadius: 3).fill(palette.critical)
                        .frame(width: 22, height: height(failing))
                }
                UnevenRoundedRectangle(topLeadingRadius: failing > 0 ? 0 : 3, topTrailingRadius: failing > 0 ? 0 : 3)
                    .fill(palette.accent)
                    .frame(width: 22, height: height(count - failing))
            }
            .frame(height: 30)
            .frame(maxWidth: .infinity)
            .overlay(alignment: .bottom) { Rectangle().fill(palette.lineStrong).frame(height: 1) }
            .padding(.top, 2)
            .padding(.bottom, 4)
            Text(stage.title).font(JarvisFont.font(size: 10.5)).foregroundStyle(palette.inkFaint)
                .lineLimit(1).minimumScaleFactor(0.7)
        }
        .frame(maxWidth: .infinity)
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
    /// The bar is still filling up (today, or the week holding today), so it is drawn faint, never as a drop.
    var isInProgress = false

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
    /// A dashed ink-muted line at this value, on the same scale as the bars.
    var goal: Double?
    /// The goal's value written just above its line at the trailing end; the scale leaves room for it.
    var goalLabel: String?
    @Environment(\.jarvisDesign) private var design

    private var peak: Double {
        let room = goalLabel == nil ? 1 : JarvisChartMetrics.goalHeadroom
        return max(buckets.map(\.total).max() ?? 0, (goal ?? 0) * room, 0.0001)
    }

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
                if let goal, goal > 0 {
                    GeometryReader { proxy in
                        let y = proxy.size.height - (proxy.size.height - 6) * CGFloat(min(1, goal / peak))
                        Path { path in
                            path.move(to: CGPoint(x: 0, y: y))
                            path.addLine(to: CGPoint(x: proxy.size.width, y: y))
                        }
                        .stroke(palette.inkMuted, style: StrokeStyle(lineWidth: 1, dash: [3, 4]))
                        if let goalLabel {
                            Text(goalLabel).jarvisType(.caption).monospacedDigit().foregroundStyle(palette.inkMuted)
                                .frame(width: proxy.size.width, height: max(0, y - JarvisChartMetrics.lineWidth),
                                       alignment: .bottomTrailing)
                        }
                    }
                    .allowsHitTesting(false)
                }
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
        .opacity(isDimmed ? 0.35 : (bucket.isInProgress ? JarvisChartMetrics.inProgressOpacity : 1))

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

// MARK: - Progress track

/// The named sizes of the week charts (progress track, session strip, ring, dot week, legend marks). Spacing comes
/// from the theme; these are the marks' own sizes, so no chart writes a bare number.
enum JarvisChartMetrics {
    static let trackHeight: CGFloat = 10
    static let markerSize: CGFloat = 20
    static let markerRing: CGFloat = 3
    static let ringLine: CGFloat = 12
    static let ringDiameter: CGFloat = 118
    static let dotSize: CGFloat = 12
    static let dotRing: CGFloat = 2
    static let stemWidth: CGFloat = 2
    static let lineWidth: CGFloat = 1
    static let outlineWidth: CGFloat = 1.5
    static let dash: [CGFloat] = [3, 3]
    static let swatch: CGFloat = 8
    static let lineSwatchWidth: CGFloat = 14
    static let dotWeekHeight: CGFloat = 70
    /// Space above a dot week's highest mark, for its value.
    static let dotHeadroom = 1.35
    /// How strongly a bar still in progress is drawn.
    static let inProgressOpacity = 0.45
    /// The share of a goal line's height kept above it, so the goal's label never sits on the line.
    static let goalHeadroom = 1.3
}

/// A flat progress line (the Health goal tracks): the share of a target reached, with no marker or labels. The figures
/// beside it carry the values, so it is hidden from VoiceOver.
struct JarvisProgressLine: View {
    /// 0 to 1; anything outside is clamped.
    let fraction: Double
    var color: Color?
    @Environment(\.jarvisDesign) private var design

    var body: some View {
        let palette = design.palette
        let share = CGFloat(min(1, max(0, fraction)))
        Capsule().fill(palette.track)
            .overlay(alignment: .leading) {
                GeometryReader { proxy in
                    Capsule().fill(color ?? palette.data1).frame(width: proxy.size.width * share)
                }
            }
            .frame(height: 6)
            .accessibilityHidden(true)
    }
}

/// A position on a track (Health overview, body fat): a track, an optional fill from the start to the marker (only
/// when the track runs to a goal), a marker ringed in the surface colour, and the end values written under it in
/// ink-faint. Never a second scale: the track is one line from `leading` to `trailing`.
struct JarvisProgressTrack: View {
    /// 0 at the leading end, 1 at the trailing end.
    let fraction: Double
    let leadingLabel: String
    let trailingLabel: String
    var middleLabel: String?
    /// Fill from the start to the marker; off for a range that has no goal.
    var isFilled = true
    var color: Color?
    /// What VoiceOver says for the whole track.
    let summary: String
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        let palette = design.palette
        let mark = color ?? palette.data1
        let position = CGFloat(min(1, max(0, fraction)))
        let marker = JarvisChartMetrics.markerSize
        let track = JarvisChartMetrics.trackHeight
        VStack(spacing: theme.spacing.xSmall) {
            GeometryReader { proxy in
                let width = proxy.size.width
                ZStack(alignment: .leading) {
                    Capsule().fill(palette.track).frame(height: track)
                    if isFilled {
                        Capsule().fill(mark).frame(width: max(track, width * position), height: track)
                    }
                    Circle().fill(mark)
                        .overlay { Circle().strokeBorder(palette.surface, lineWidth: JarvisChartMetrics.markerRing) }
                        .frame(width: marker, height: marker)
                        .offset(x: min(max(0, width * position - marker / 2), width - marker))
                }
                .frame(maxHeight: .infinity)
            }
            .frame(height: marker)
            HStack {
                Text(leadingLabel)
                Spacer(minLength: theme.spacing.xSmall)
                if let middleLabel {
                    Text(middleLabel)
                    Spacer(minLength: theme.spacing.xSmall)
                }
                Text(trailingLabel)
            }
            .jarvisType(.caption)
            .monospacedDigit()
            .foregroundStyle(palette.inkFaint)
            .lineLimit(1)
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(summary)
    }
}

// MARK: - Session strip

/// Seven days side by side (Health overview, training): a touch-target-high block per day filled in its session
/// colour with the session's short name, a dashed outline for a planned session, an empty track for a rest day,
/// today ringed in ink. Always shown with a legend.
struct JarvisSessionStrip: View {
    struct Day: Identifiable {
        let id: String
        let label: String
        let isToday: Bool
        /// The day's sessions in order; empty for a rest day.
        let blocks: [Block]
    }

    struct Block: Identifiable {
        let id: String
        let title: String
        let color: Color
        /// The name's colour on the block; the theme's text-on-accent when nil.
        var labelColor: Color?
        var isPlanned = false
    }

    let days: [Day]
    let summary: String
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        let palette = design.palette
        let shape = RoundedRectangle(cornerRadius: theme.radius.control, style: .continuous)
        let inset = theme.spacing.xxSmall
        HStack(alignment: .top, spacing: theme.spacing.xSmall) {
            ForEach(days) { day in
                VStack(spacing: theme.spacing.xSmall) {
                    VStack(spacing: inset) {
                        if day.blocks.isEmpty {
                            shape.fill(palette.track)
                        } else {
                            ForEach(day.blocks) { block in
                                if block.isPlanned {
                                    shape.strokeBorder(palette.inkFaint, style: StrokeStyle(
                                        lineWidth: JarvisChartMetrics.outlineWidth, dash: JarvisChartMetrics.dash
                                    ))
                                    .overlay { label(block.title, color: palette.inkMuted) }
                                } else {
                                    shape.fill(block.color).overlay { label(block.title, color: block.labelColor ?? palette.onAccent) }
                                }
                            }
                        }
                    }
                    .frame(height: theme.size.touchTarget)
                    .padding(inset)
                    .overlay {
                        if day.isToday {
                            RoundedRectangle(cornerRadius: theme.radius.control + inset, style: .continuous)
                                .strokeBorder(palette.ink, lineWidth: JarvisChartMetrics.outlineWidth)
                        }
                    }
                    Text(day.label)
                        .jarvisType(day.isToday ? .subheading : .caption)
                        .foregroundStyle(day.isToday ? palette.ink : palette.inkFaint)
                }
                .frame(maxWidth: .infinity)
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(summary)
    }

    private func label(_ title: String, color: Color) -> some View {
        Text(title)
            .jarvisType(.caption)
            .foregroundStyle(color)
            .lineLimit(1)
            .minimumScaleFactor(0.6)
            .padding(.horizontal, theme.spacing.xxSmall)
    }
}

// MARK: - Ring

/// A share of a whole as a ring (Health overview, energy): a track, the share in the mark colour from the top,
/// clockwise, and the figure with its caption in the middle in ink. With no share the ring is the track alone.
struct JarvisRing: View {
    /// 0 to 1; nil draws the empty track.
    let progress: Double?
    let value: String
    let caption: String
    var color: Color?
    var diameter: CGFloat = JarvisChartMetrics.ringDiameter
    let summary: String
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        let palette = design.palette
        let line = JarvisChartMetrics.ringLine
        ZStack {
            Circle().stroke(palette.track, lineWidth: line)
            if let progress, progress > 0 {
                Circle()
                    .trim(from: 0, to: CGFloat(min(1, progress)))
                    .stroke(color ?? palette.data1, style: StrokeStyle(lineWidth: line, lineCap: .round))
                    .rotationEffect(.degrees(-90))
            }
            VStack(spacing: theme.spacing.xxSmall) {
                Text(value).jarvisType(.numLG)
                    .foregroundStyle(palette.ink).lineLimit(1).minimumScaleFactor(0.6)
                Text(caption).jarvisType(.caption).foregroundStyle(palette.inkMuted)
                    .lineLimit(1).minimumScaleFactor(0.7)
            }
            .padding(.horizontal, line + theme.spacing.xSmall)
        }
        .frame(width: diameter, height: diameter)
        .jarvisMotion(.base, value: progress)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(summary)
    }
}

// MARK: - Dot week

/// The days of a week as dots on stems from zero (Health overview, sleep): one dot per recorded day in the mark
/// colour with its value written above it, nothing for a day without a recording or still to come, an optional
/// dashed target line with its label, and the day letters under it with today in ink. One axis, from zero.
struct JarvisDotWeek: View {
    /// Seven values, Monday first; nil leaves the day empty.
    let values: [Double?]
    let labels: [String]
    /// The text over each dot (a value's short form); none when nil.
    var valueLabels: [String?]?
    var todayIndex: Int?
    var target: Double?
    var targetLabel: String?
    var color: Color?
    var height: CGFloat = JarvisChartMetrics.dotWeekHeight
    let summary: String
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        let palette = design.palette
        let mark = color ?? palette.data1
        let top = max(values.compactMap { $0 }.max() ?? 0, target ?? 0, 0.0001) * JarvisChartMetrics.dotHeadroom
        let dot = JarvisChartMetrics.dotSize
        VStack(spacing: theme.spacing.xxSmall) {
            GeometryReader { proxy in
                let size = proxy.size
                let column = size.width / CGFloat(max(1, values.count))
                let y: (Double) -> CGFloat = { size.height * CGFloat(1 - min(1, $0 / top)) }
                ZStack(alignment: .topLeading) {
                    if let target {
                        Path { path in
                            path.move(to: CGPoint(x: 0, y: y(target)))
                            path.addLine(to: CGPoint(x: size.width, y: y(target)))
                        }
                        .stroke(palette.inkMuted, style: StrokeStyle(lineWidth: JarvisChartMetrics.lineWidth,
                                                                     dash: JarvisChartMetrics.dash))
                        if let targetLabel {
                            Text(targetLabel).jarvisType(.caption)
                                .foregroundStyle(palette.inkFaint)
                                .frame(width: size.width, height: max(0, y(target) - JarvisChartMetrics.lineWidth),
                                       alignment: .bottomTrailing)
                        }
                    }
                    ForEach(Array(values.enumerated()), id: \.offset) { index, value in
                        if let value {
                            let x = column * (CGFloat(index) + 0.5)
                            Path { path in
                                path.move(to: CGPoint(x: x, y: size.height))
                                path.addLine(to: CGPoint(x: x, y: y(value)))
                            }
                            .stroke(palette.lineStrong, style: StrokeStyle(lineWidth: JarvisChartMetrics.stemWidth, lineCap: .round))
                            Circle().fill(mark)
                                .overlay { Circle().strokeBorder(palette.surface, lineWidth: JarvisChartMetrics.dotRing) }
                                .frame(width: dot, height: dot)
                                .position(x: x, y: y(value))
                            if let text = valueLabels?[safe: index] ?? nil {
                                Text(text).jarvisType(.caption).monospacedDigit()
                                    .foregroundStyle(palette.inkMuted).lineLimit(1).minimumScaleFactor(0.7)
                                    .frame(width: column, height: max(0, y(value) - dot / 2), alignment: .bottom)
                                    .offset(x: column * CGFloat(index))
                            }
                        }
                    }
                }
            }
            .frame(height: height)
            HStack(spacing: 0) {
                ForEach(Array(labels.enumerated()), id: \.offset) { index, label in
                    Text(label)
                        .jarvisType(index == todayIndex ? .subheading : .caption)
                        .foregroundStyle(index == todayIndex ? palette.ink : palette.inkFaint)
                        .frame(maxWidth: .infinity)
                }
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(summary)
    }
}

private extension Array {
    subscript(safe index: Int) -> Element? { indices.contains(index) ? self[index] : nil }
}

// MARK: - Sleep stages

/// Sleep stage colours: one ramp of the second series hue from light (REM, the hue mixed with the surface) to dark
/// (deep), with awake in the accent so it stands apart. Every chart and legend of sleep stages uses these, in this order.
enum JarvisSleepStage: String, CaseIterable, Identifiable {
    case awake, rem, core, deep

    var id: String { rawValue }

    var title: String {
        switch self {
        case .awake: "Awake"
        case .rem: "REM"
        case .core: "Core"
        case .deep: "Deep"
        }
    }

    func color(_ palette: JarvisDesignPalette) -> Color {
        switch self {
        case .awake: palette.accent
        case .rem: palette.accent2.mix(with: palette.surface, by: 0.45, in: .perceptual)
        case .core: palette.accent2
        case .deep: palette.data2
        }
    }
}
