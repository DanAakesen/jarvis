import JarvisCore
import SwiftUI

/// The week in progress for steps: finished days are filled, each day to come is a dashed outline at the amount it
/// needs for the week to reach its total, with that amount above it. With a daily target a dashed line marks it.
struct JarvisWeekCatchUpChart: View {
    let catchUp: JarvisWeekCatchUp
    let format: JarvisHealthFormat
    var dailyTarget: Double?
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    private var scale: Double {
        let recorded = catchUp.days.compactMap(\.value).max() ?? 0
        return max(recorded, catchUp.neededPerDay, dailyTarget ?? 0, 1)
    }

    private func height(_ value: Double) -> CGFloat {
        JarvisHealthLayout.weekBarHeight * CGFloat(min(1, max(0, value / scale)))
    }

    var body: some View {
        let palette = design.palette
        VStack(spacing: theme.spacing.xSmall) {
            ZStack(alignment: .bottomLeading) {
                HStack(alignment: .bottom, spacing: JarvisHealthLayout.weekBarGap) {
                    ForEach(catchUp.days) { day in
                        ZStack(alignment: .bottom) {
                            Color.clear.frame(height: JarvisHealthLayout.weekBarHeight + theme.spacing.large)
                            if day.isFuture || day.isToday, catchUp.neededPerDay > 0 {
                                VStack(spacing: theme.spacing.xxSmall) {
                                    if day.isFuture {
                                        Text(format.thousands(catchUp.neededPerDay))
                                            .jarvisType(.caption).foregroundStyle(palette.inkMuted).lineLimit(1)
                                            .minimumScaleFactor(0.7)
                                    }
                                    RoundedRectangle(cornerRadius: theme.radius.tiny, style: .continuous)
                                        .strokeBorder(palette.inkFaint, style: StrokeStyle(lineWidth: JarvisChartMetrics.lineWidth, dash: [JarvisHealthLayout.dashLength]))
                                        .frame(height: max(height(catchUp.neededPerDay), theme.spacing.small))
                                }
                            }
                            if let value = day.value {
                                RoundedRectangle(cornerRadius: theme.radius.tiny, style: .continuous)
                                    .fill(day.isToday ? palette.accent : palette.data1)
                                    .frame(height: max(height(value), theme.spacing.xxSmall))
                            }
                        }
                        .frame(maxWidth: .infinity)
                    }
                }
                if let dailyTarget, dailyTarget > 0 {
                    JarvisHealthHorizontalLine()
                        .stroke(palette.inkMuted, style: StrokeStyle(lineWidth: JarvisHealthLayout.targetLineWidth,
                                                                     dash: [JarvisHealthLayout.dashLength]))
                        .frame(height: JarvisHealthLayout.targetLineWidth)
                        .offset(y: -height(dailyTarget))
                        .allowsHitTesting(false)
                }
            }
            HStack(spacing: JarvisHealthLayout.weekBarGap) {
                ForEach(catchUp.days) { day in
                    Text(format.weekday(day.day))
                        .jarvisType(.caption)
                        .fontWeight(day.isToday ? .semibold : .regular)
                        .foregroundStyle(day.isToday ? palette.ink : palette.inkFaint)
                        .frame(maxWidth: .infinity)
                }
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(accessibility)
    }

    private var accessibility: String {
        let walked = catchUp.days.filter { !$0.isFuture }.compactMap(\.value)
        var text = "\(format.number(catchUp.total)) of \(format.number(catchUp.weeklyTarget)) steps over \(walked.count) days"
        if catchUp.isReached {
            text += ", weekly target reached"
        } else if catchUp.neededPerDay > 0 {
            text += ", \(format.number(catchUp.neededPerDay)) a day needed"
        }
        return text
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
        (JarvisSleepStage(rawValue: stage) ?? .deep).color(design.palette)
    }

    var body: some View {
        let rowHeight = JarvisHealthLayout.hypnogramHeight / CGFloat(Self.rows.count)
        let segments = timeline.segments.filter { Self.rows.contains($0.stage) }
        let start = segments.map(\.start).min() ?? Date()
        let span = max((segments.map(\.end).max() ?? start).timeIntervalSince(start), 1)
        HStack(alignment: .top, spacing: theme.spacing.small) {
            VStack(spacing: 0) {
                ForEach(Self.rows, id: \.self) { stage in
                    Text(rowTitle(stage)).jarvisType(.caption).foregroundStyle(design.palette.inkFaint)
                        .frame(width: JarvisHealthLayout.hypnogramLabelWidth, height: rowHeight, alignment: .leading)
                }
            }
            GeometryReader { proxy in
                ZStack(alignment: .topLeading) {
                    ForEach(Self.rows.indices, id: \.self) { index in
                        Rectangle().fill(design.palette.grid)
                            .frame(height: JarvisHealthLayout.targetLineWidth)
                            .offset(y: rowHeight * CGFloat(index) + rowHeight / 2)
                    }
                    ForEach(segments, id: \.id) { segment in
                        let row = Self.rows.firstIndex(of: segment.stage) ?? 0
                        let x = proxy.size.width * CGFloat(segment.start.timeIntervalSince(start) / span)
                        let width = proxy.size.width * CGFloat(segment.end.timeIntervalSince(segment.start) / span)
                        RoundedRectangle(cornerRadius: theme.radius.tiny, style: .continuous)
                            .fill(colour(segment.stage))
                            .frame(width: max(width, JarvisHealthLayout.targetLineWidth), height: rowHeight / 2)
                            .offset(x: x, y: rowHeight * CGFloat(row) + rowHeight / 4)
                    }
                }
            }
            .frame(height: JarvisHealthLayout.hypnogramHeight)
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Last night's sleep stages, \(format.hours(timeline.asleepHours)) asleep")
    }
}

/// The period's days as small squares: logged, not logged, and today outlined. One week is a row of its seven days;
/// longer periods are calendar weeks across and Monday to Sunday down, with the days outside the period left empty.
/// An unlogged day is empty, never zero.
struct JarvisLoggedSquares: View {
    /// Rows of days; nil where a day is outside the period.
    let rows: [[String?]]
    let logged: Set<String>
    let today: String
    let summary: String
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        let columns = rows.first?.count ?? 0
        // A year of weeks needs the narrow gap to keep each day visible.
        let gap = columns > 26 ? JarvisHealthLayout.targetLineWidth
            : (rows.count == 1 ? JarvisHealthLayout.weekBarGap : JarvisHealthLayout.squareGap)
        Grid(horizontalSpacing: gap, verticalSpacing: gap) {
            ForEach(rows.indices, id: \.self) { row in
                GridRow {
                    ForEach(rows[row].indices, id: \.self) { column in square(rows[row][column]) }
                }
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(summary)
    }

    private func square(_ day: String?) -> some View {
        let palette = design.palette
        let shape = RoundedRectangle(cornerRadius: theme.radius.tiny / 2, style: .continuous)
        return shape
            .fill(day == nil ? Color.clear : (logged.contains(day ?? "") ? palette.accent : palette.track))
            .overlay {
                if day == today {
                    shape.strokeBorder(palette.ink, style: StrokeStyle(lineWidth: JarvisHealthLayout.targetLineWidth,
                                                                       dash: [JarvisHealthLayout.dashLength]))
                }
            }
            .aspectRatio(1, contentMode: .fit)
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
        JarvisHealthLayout.trainingBarsHeight * CGFloat(minutes / scale)
    }

    var body: some View {
        let palette = design.palette
        HStack(alignment: .bottom, spacing: JarvisHealthLayout.targetLineWidth * 2) {
            ForEach(weeks) { week in
                VStack(spacing: 0) {
                    Rectangle().fill(palette.data2).frame(height: height(week.runMinutes))
                    Rectangle().fill(week.isCurrent ? palette.accent : palette.data1).frame(height: height(week.gymMinutes))
                }
                .frame(maxWidth: .infinity)
            }
        }
        .frame(height: JarvisHealthLayout.trainingBarsHeight, alignment: .bottom)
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
            .overlay { Circle().strokeBorder(isFilled ? design.palette.accent : design.palette.inkFaint, lineWidth: JarvisHealthLayout.targetLineWidth) }
            .frame(width: JarvisHealthLayout.dotSize, height: JarvisHealthLayout.dotSize)
            .accessibilityHidden(true)
    }
}
