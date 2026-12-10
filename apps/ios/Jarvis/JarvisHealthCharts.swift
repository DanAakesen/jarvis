import JarvisCore
import SwiftUI

/// The week in progress for steps: finished days are filled, each day to come is a dashed outline at the amount it
/// needs for the week to reach its total, with that amount above it.
struct JarvisWeekCatchUpChart: View {
    let catchUp: JarvisWeekCatchUp
    let format: JarvisHealthFormat
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    private var scale: Double {
        let recorded = catchUp.days.compactMap(\.value).max() ?? 0
        return max(recorded, catchUp.neededPerDay, 1)
    }

    private func height(_ value: Double) -> CGFloat {
        JarvisHealthMetrics.weekBarHeight * CGFloat(min(1, max(0, value / scale)))
    }

    var body: some View {
        let palette = design.palette
        HStack(alignment: .bottom, spacing: JarvisHealthMetrics.weekBarGap) {
            ForEach(catchUp.days) { day in
                VStack(spacing: theme.spacing.xSmall) {
                    ZStack(alignment: .bottom) {
                        Color.clear.frame(height: JarvisHealthMetrics.weekBarHeight + theme.spacing.large)
                        if day.isFuture || day.isToday, catchUp.neededPerDay > 0 {
                            VStack(spacing: theme.spacing.xxSmall) {
                                if day.isFuture {
                                    Text(format.thousands(catchUp.neededPerDay))
                                        .jarvisType(.micro).foregroundStyle(palette.inkFaint).lineLimit(1)
                                        .minimumScaleFactor(0.7)
                                }
                                RoundedRectangle(cornerRadius: theme.radius.tiny, style: .continuous)
                                    .strokeBorder(palette.inkFaint, style: StrokeStyle(lineWidth: 1, dash: [JarvisHealthMetrics.dashLength]))
                                    .frame(height: max(height(catchUp.neededPerDay), theme.spacing.small))
                            }
                        }
                        if let value = day.value {
                            RoundedRectangle(cornerRadius: theme.radius.tiny, style: .continuous)
                                .fill(day.isToday ? palette.accent : palette.data1)
                                .frame(height: max(height(value), theme.spacing.xxSmall))
                        }
                    }
                    Text(format.weekday(day.day))
                        .jarvisType(.micro)
                        .foregroundStyle(day.isToday ? palette.ink : palette.inkFaint)
                }
                .frame(maxWidth: .infinity)
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(accessibility)
    }

    private var accessibility: String {
        let walked = catchUp.days.filter { !$0.isFuture }.compactMap(\.value)
        return "\(format.number(catchUp.total)) of \(format.number(catchUp.weeklyTarget)) steps over \(walked.count) days"
    }
}

/// Seven small bars for one finished week. A day without a recording is a short track, never a zero bar.
struct JarvisWeekMiniBars: View {
    let days: [Double?]
    let scale: Double
    let isReached: Bool
    @Environment(\.jarvisDesign) private var design

    var body: some View {
        let palette = design.palette
        HStack(alignment: .bottom, spacing: JarvisHealthMetrics.targetLineWidth * 2) {
            ForEach(Array(days.enumerated()), id: \.offset) { _, value in
                if let value {
                    Rectangle()
                        .fill(isReached ? palette.accent : palette.inkFaint)
                        .frame(width: JarvisHealthMetrics.miniBarWidth,
                               height: max(JarvisHealthMetrics.targetLineWidth * 2,
                                           JarvisHealthMetrics.miniBarHeight * CGFloat(min(1, max(0, value / max(scale, 1))))))
                } else {
                    Rectangle().fill(palette.track)
                        .frame(width: JarvisHealthMetrics.miniBarWidth, height: JarvisHealthMetrics.targetLineWidth * 2)
                }
            }
        }
        .frame(height: JarvisHealthMetrics.miniBarHeight, alignment: .bottom)
        .accessibilityHidden(true)
    }
}

private struct JarvisHealthHorizontalLine: Shape {
    func path(in rect: CGRect) -> Path {
        var path = Path()
        path.move(to: CGPoint(x: rect.minX, y: rect.midY))
        path.addLine(to: CGPoint(x: rect.maxX, y: rect.midY))
        return path
    }
}

/// One stacked column per night, deep at the bottom, with a dashed line at the sleep target.
struct JarvisStackedNightsChart: View {
    struct Night: Identifiable {
        let day: String
        let deep: Double
        let core: Double
        let rem: Double
        let awake: Double
        var id: String { day }
        var total: Double { deep + core + rem + awake }
    }

    let nights: [Night]
    let target: Double?
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    private var scale: Double {
        max(nights.map(\.total).max() ?? 0, target ?? 0, 1)
    }

    private func height(_ hours: Double) -> CGFloat {
        JarvisHealthMetrics.nightsHeight * CGFloat(hours / scale)
    }

    var body: some View {
        let palette = design.palette
        ZStack(alignment: .bottom) {
            HStack(alignment: .bottom, spacing: JarvisHealthMetrics.targetLineWidth) {
                ForEach(nights) { night in
                    VStack(spacing: 0) {
                        Rectangle().fill(palette.data4).frame(height: height(night.awake))
                        Rectangle().fill(palette.data3).frame(height: height(night.rem))
                        Rectangle().fill(palette.data2).frame(height: height(night.core))
                        Rectangle().fill(palette.data1).frame(height: height(night.deep))
                    }
                    .frame(maxWidth: .infinity)
                }
            }
            if let target {
                JarvisHealthHorizontalLine()
                    .stroke(palette.ink, style: StrokeStyle(lineWidth: JarvisHealthMetrics.targetLineWidth, dash: [JarvisHealthMetrics.dashLength]))
                    .frame(height: JarvisHealthMetrics.targetLineWidth)
                    .offset(y: -height(target))
            }
        }
        .frame(height: JarvisHealthMetrics.nightsHeight, alignment: .bottom)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Sleep over \(nights.count) nights")
    }
}

/// The night as a hypnogram: one row per stage (awake, REM, core, deep), time running left to right.
struct JarvisHypnogram: View {
    let timeline: JarvisSleepTimeline
    let format: JarvisHealthFormat
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    private static let rows = ["awake", "rem", "core", "deep"]

    private func rowTitle(_ stage: String) -> String {
        switch stage {
        case "awake": "Awake"
        case "rem": "REM"
        case "core": "Core"
        default: "Deep"
        }
    }

    private func colour(_ stage: String) -> Color {
        let palette = design.palette
        switch stage {
        case "awake": return palette.data4
        case "rem": return palette.data3
        case "core": return palette.data2
        default: return palette.data1
        }
    }

    var body: some View {
        let rowHeight = JarvisHealthMetrics.hypnogramHeight / CGFloat(Self.rows.count)
        let segments = timeline.segments.filter { Self.rows.contains($0.stage) }
        let start = segments.map(\.start).min() ?? Date()
        let span = max((segments.map(\.end).max() ?? start).timeIntervalSince(start), 1)
        HStack(alignment: .top, spacing: theme.spacing.small) {
            VStack(spacing: 0) {
                ForEach(Self.rows, id: \.self) { stage in
                    Text(rowTitle(stage)).jarvisType(.micro).foregroundStyle(design.palette.inkFaint)
                        .frame(width: JarvisHealthMetrics.hypnogramLabelWidth, height: rowHeight, alignment: .leading)
                }
            }
            GeometryReader { proxy in
                ZStack(alignment: .topLeading) {
                    ForEach(Self.rows.indices, id: \.self) { index in
                        Rectangle().fill(design.palette.grid)
                            .frame(height: JarvisHealthMetrics.targetLineWidth)
                            .offset(y: rowHeight * CGFloat(index) + rowHeight / 2)
                    }
                    ForEach(segments, id: \.id) { segment in
                        let row = Self.rows.firstIndex(of: segment.stage) ?? 0
                        let x = proxy.size.width * CGFloat(segment.start.timeIntervalSince(start) / span)
                        let width = proxy.size.width * CGFloat(segment.end.timeIntervalSince(segment.start) / span)
                        RoundedRectangle(cornerRadius: theme.radius.tiny, style: .continuous)
                            .fill(colour(segment.stage))
                            .frame(width: max(width, JarvisHealthMetrics.targetLineWidth), height: rowHeight / 2)
                            .offset(x: x, y: rowHeight * CGFloat(row) + rowHeight / 4)
                    }
                }
            }
            .frame(height: JarvisHealthMetrics.hypnogramHeight)
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Last night's sleep stages, \(format.hours(timeline.asleepHours)) asleep")
    }
}

/// Twenty-six weeks of days as small squares: logged, not logged, and today. An unlogged day is empty, never zero.
struct JarvisLoggedSquares: View {
    let logged: Set<String>
    let today: String
    let weeks: Int
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    private func day(week: Int, row: Int) -> String? {
        guard let start = JarvisHealthDays.weekStart(of: today),
              let first = JarvisHealthDays.adding(-7 * (weeks - 1 - week), to: start) else { return nil }
        return JarvisHealthDays.adding(row, to: first)
    }

    var body: some View {
        let palette = design.palette
        let columns = Array(repeating: GridItem(.flexible(), spacing: JarvisHealthMetrics.squareGap), count: weeks)
        LazyVGrid(columns: columns, spacing: JarvisHealthMetrics.squareGap) {
            ForEach(0..<(7 * weeks), id: \.self) { index in
                let row = index / weeks
                let week = index % weeks
                let value = day(week: week, row: row)
                let isFuture = value.map { $0 > today } ?? true
                RoundedRectangle(cornerRadius: theme.radius.tiny / 2, style: .continuous)
                    .fill(isFuture ? Color.clear : (value.map { logged.contains($0) } == true ? palette.accent : palette.track))
                    .overlay {
                        if value == today {
                            RoundedRectangle(cornerRadius: theme.radius.tiny / 2, style: .continuous)
                                .strokeBorder(palette.ink, lineWidth: JarvisHealthMetrics.targetLineWidth)
                        }
                    }
                    .aspectRatio(1, contentMode: .fit)
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Days with a logged meal over \(weeks) weeks")
    }
}

/// Weekly gym and run minutes as stacked bars, oldest first; the week in progress is drawn in the accent.
struct JarvisTrainingBars: View {
    let weeks: [JarvisTrainingWeek]
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    private var scale: Double {
        max(weeks.map { $0.gymMinutes + $0.runMinutes }.max() ?? 0, 1)
    }

    private func height(_ minutes: Double) -> CGFloat {
        JarvisHealthMetrics.trainingBarsHeight * CGFloat(minutes / scale)
    }

    var body: some View {
        let palette = design.palette
        HStack(alignment: .bottom, spacing: JarvisHealthMetrics.targetLineWidth * 2) {
            ForEach(weeks) { week in
                VStack(spacing: 0) {
                    Rectangle().fill(palette.data2).frame(height: height(week.runMinutes))
                    Rectangle().fill(week.isCurrent ? palette.accent : palette.data1).frame(height: height(week.gymMinutes))
                }
                .frame(maxWidth: .infinity)
            }
        }
        .frame(height: JarvisHealthMetrics.trainingBarsHeight, alignment: .bottom)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Training minutes over \(weeks.count) weeks")
    }
}

/// Heart rate per minute of one workout is drawn by `JarvisTrainingSession`; this is the small dot used in tables.
struct JarvisHealthDot: View {
    let isFilled: Bool
    @Environment(\.jarvisDesign) private var design

    var body: some View {
        Circle()
            .fill(isFilled ? design.palette.accent : Color.clear)
            .overlay { Circle().strokeBorder(isFilled ? design.palette.accent : design.palette.inkFaint, lineWidth: JarvisHealthMetrics.targetLineWidth) }
            .frame(width: JarvisHealthMetrics.dotSize, height: JarvisHealthMetrics.dotSize)
            .accessibilityHidden(true)
    }
}
