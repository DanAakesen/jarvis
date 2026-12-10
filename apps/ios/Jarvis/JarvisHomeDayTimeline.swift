import JarvisCore
import SwiftUI

/// One block on the day line: a calendar event, or a task that has a time.
struct JarvisHomeDayBlock: Identifiable, Equatable {
    let id: String
    let title: String
    let start: Date
    let end: Date
    let isTask: Bool
}

/// The day line of Home (`.jv-day`): hour grid, event blocks in lanes, and a now-line. Hours run from 08 to 20 and
/// widen only when an event falls outside them. Past blocks are dimmed.
struct JarvisHomeDayTimeline: View {
    let blocks: [JarvisHomeDayBlock]
    let now: Date
    let calendar: Calendar
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    private struct Placed: Identifiable {
        let block: JarvisHomeDayBlock
        let lane: Int
        var id: String { block.id }
    }

    private func hours(_ date: Date) -> Double {
        let parts = calendar.dateComponents([.hour, .minute], from: date)
        return Double(parts.hour ?? 0) + Double(parts.minute ?? 0) / 60
    }

    private var window: (start: Int, end: Int) {
        var start = JarvisHomeMetrics.dayDefaultStart
        var end = JarvisHomeMetrics.dayDefaultEnd
        for block in blocks {
            start = min(start, Int(hours(block.start).rounded(.down)))
            end = max(end, Int(hours(block.end).rounded(.up)))
        }
        return (max(0, start), min(24, end))
    }

    private var placed: [Placed] {
        var laneEnds: [Date] = []
        return blocks.sorted { ($0.start, $0.id) < ($1.start, $1.id) }.map { block in
            if let lane = laneEnds.firstIndex(where: { $0 <= block.start }) {
                laneEnds[lane] = block.end
                return Placed(block: block, lane: lane)
            }
            laneEnds.append(block.end)
            return Placed(block: block, lane: laneEnds.count - 1)
        }
    }

    var body: some View {
        let span = window
        let items = placed
        let lanes = max(1, (items.map(\.lane).max() ?? 0) + 1)
        let gridHeight = CGFloat(lanes) * JarvisHomeMetrics.dayLanePitch
        VStack(spacing: theme.spacing.xxSmall) {
            GeometryReader { proxy in
                let width = proxy.size.width
                let range = Double(max(1, span.end - span.start))
                let x: (Date) -> CGFloat = { date in
                    CGFloat(min(max((hours(date) - Double(span.start)) / range, 0), 1)) * width
                }
                ZStack(alignment: .topLeading) {
                    ForEach(hourMarks(span), id: \.self) { hour in
                        Rectangle().fill(design.palette.grid)
                            .frame(width: JarvisControlMetrics.hairline)
                            .offset(x: CGFloat(Double(hour - span.start) / range) * width)
                    }
                    ForEach(items) { item in
                        let left = x(item.block.start)
                        let blockWidth = max(JarvisHomeMetrics.dayMinBlockWidth, x(item.block.end) - left)
                        blockView(item.block, width: min(blockWidth, max(width - left, JarvisHomeMetrics.dayMinBlockWidth)))
                            .offset(x: min(left, max(0, width - blockWidth)),
                                    y: CGFloat(item.lane) * JarvisHomeMetrics.dayLanePitch + JarvisHomeMetrics.dayEventInset)
                    }
                    if hours(now) >= Double(span.start), hours(now) <= Double(span.end) {
                        nowLine(height: gridHeight).offset(x: x(now) - JarvisHomeMetrics.dayNowDot / 2)
                    }
                }
            }
            .frame(height: gridHeight)
            hourLabels(span)
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(accessibilitySummary)
        .accessibilityIdentifier("today.timeline")
    }

    private func hourMarks(_ span: (start: Int, end: Int)) -> [Int] {
        (span.start...span.end).filter { $0 % JarvisHomeMetrics.dayLabelEvery == 0 }
    }

    private func hourLabels(_ span: (start: Int, end: Int)) -> some View {
        let marks = hourMarks(span)
        let range = Double(max(1, span.end - span.start))
        return GeometryReader { proxy in
            ForEach(marks, id: \.self) { hour in
                Text(String(format: "%02d", hour))
                    .font(JarvisFont.font(size: 11)).monospacedDigit()
                    .foregroundStyle(design.palette.inkFaint)
                    .fixedSize()
                    .position(x: min(max(CGFloat(Double(hour - span.start) / range) * proxy.size.width,
                                         JarvisHomeMetrics.dayLabelInset), proxy.size.width - JarvisHomeMetrics.dayLabelInset),
                              y: JarvisHomeMetrics.dayHourLabelHeight / 2)
            }
        }
        .frame(height: JarvisHomeMetrics.dayHourLabelHeight)
        .accessibilityHidden(true)
    }

    private func blockView(_ block: JarvisHomeDayBlock, width: CGFloat) -> some View {
        let palette = design.palette
        let shape = RoundedRectangle(cornerRadius: theme.radius.tiny, style: .continuous)
        let isPast = block.end <= now
        return Text(block.title)
            .font(JarvisFont.font(size: 11, weight: .medium))
            .foregroundStyle(block.isTask ? palette.inkMuted : palette.accentInk)
            .lineLimit(1)
            .padding(.horizontal, theme.spacing.xSmall)
            .frame(width: width, height: JarvisHomeMetrics.dayLaneHeight, alignment: .leading)
            .background(block.isTask ? palette.fillSelected : palette.accentSoft, in: shape)
            .overlay {
                shape.strokeBorder(block.isTask ? palette.inkMuted : palette.accent.opacity(0.45), lineWidth: JarvisControlMetrics.hairline)
            }
            .opacity(isPast ? 0.5 : 1)
    }

    private func nowLine(height: CGFloat) -> some View {
        let color = design.palette.critical
        return ZStack(alignment: .top) {
            Rectangle().fill(color).frame(width: JarvisHomeMetrics.dayNowWidth, height: height)
            Circle().fill(color).frame(width: JarvisHomeMetrics.dayNowDot, height: JarvisHomeMetrics.dayNowDot)
                .offset(y: -JarvisHomeMetrics.dayNowDot / 2)
        }
        .frame(width: JarvisHomeMetrics.dayNowDot)
        .accessibilityHidden(true)
    }

    private var accessibilitySummary: String {
        let list = blocks.sorted { $0.start < $1.start }.map { block in
            JarvisTodayGreeting.timeText(block.start, language: .en, calendar: calendar) + " " + block.title
        }
        return "Day line. " + (list.isEmpty ? "Nothing scheduled." : list.joined(separator: ", "))
    }
}
