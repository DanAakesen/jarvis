import JarvisCore
import SwiftUI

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
