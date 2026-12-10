import JarvisCore
import SwiftUI

/// Last night's sleep and the night before, read from the health query for the Home Sleep tile.
struct JarvisHomeSleep: Equatable {
    let last: JarvisHealthSleepNight
    let previousTotal: Double?

    /// "6 h 54" from hours.
    static func text(hours: Double) -> String {
        let minutes = Int((hours * 60).rounded())
        return "\(minutes / 60) h \(String(format: "%02d", minutes % 60))"
    }

    /// The change against the night before, in whole minutes; nil when it is under a minute or there is no earlier night.
    var changeMinutes: Int? {
        guard let total = last.total, let previousTotal else { return nil }
        let minutes = Int(((total - previousTotal) * 60).rounded())
        return minutes == 0 ? nil : minutes
    }

    /// Deep, core, REM and awake in hours; empty when the source recorded no stages.
    var stageHours: [(stage: Stage, hours: Double)] {
        var result: [(stage: Stage, hours: Double)] = []
        let recorded: [(Stage, Double?)] = [(.deep, last.deep), (.core, last.light), (.rem, last.rem), (.awake, last.awake)]
        for (stage, value) in recorded {
            if let value, value > 0 { result.append((stage: stage, hours: value)) }
        }
        return result
    }

    enum Stage: String {
        case deep = "Deep", core = "Core", rem = "REM", awake = "Awake"
    }
}

/// Drawing measures taken from the Home card (`ScreenPhoneApp`): the KPI sparks and the day timeline.
enum JarvisHomeMetrics {
    static let sparkHeight: CGFloat = 22
    static let sparkTrainingHeight: CGFloat = 14
    static let sparkWidth: CGFloat = 132
    static let sparkHours = 24
    static let sparkGap: CGFloat = 1
    static let sparkBaseline: CGFloat = 1
    static let sparkMutedOpacity = 0.7
    static let dayLabelSize: CGFloat = 11
    static let dayLabelSafety: CGFloat = 1.06
    static let dayBlockGap: CGFloat = 2
    static let allDayTitleSize: CGFloat = 13
    static let dayLaneHeight: CGFloat = 22
    static let dayLanePitch: CGFloat = 26
    static let dayEventInset: CGFloat = 3
    static let dayNowWidth: CGFloat = 1.5
    static let dayNowDot: CGFloat = 6.5
    static let dayHourLabelHeight: CGFloat = 16
    static let dayDefaultStart = 8
    static let dayDefaultEnd = 20
    static let dayLabelEvery = 4
    static let dayLabelInset: CGFloat = 8
    static let dayMinBlockWidth: CGFloat = 24
    static let dayMinimumDuration: TimeInterval = 1800
    static let summaryLineSpacing: CGFloat = 5
    static let skeletonShortWidth: CGFloat = 160
    static let flightRise: CGFloat = -240
}

/// A row of small bars (`.jv-spark`): one bar per slot, the latest at full strength. A missing slot is a flat dash.
struct JarvisHomeSparkBars: View {
    let values: [Double?]
    var height: CGFloat = JarvisHomeMetrics.sparkHeight
    var highlightsLast = true
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        let palette = design.palette
        let top = max(values.compactMap { $0 }.max() ?? 0, 0.0001)
        let lastIndex = values.lastIndex { $0 != nil && ($0 ?? 0) > 0 }
        let slotCount = CGFloat(max(values.count, 1))
        let barWidth = max(JarvisHomeMetrics.sparkBaseline,
                           (JarvisHomeMetrics.sparkWidth - JarvisHomeMetrics.sparkGap * (slotCount - 1)) / slotCount)
        HStack(alignment: .bottom, spacing: JarvisHomeMetrics.sparkGap) {
            ForEach(Array(values.enumerated()), id: \.offset) { index, value in
                if let value, value > 0 {
                    let barHeight = max(JarvisHomeMetrics.sparkBaseline, height * CGFloat(value / top))
                    Rectangle()
                        .fill(palette.data1.opacity(!highlightsLast || index == lastIndex ? 1 : JarvisHomeMetrics.sparkMutedOpacity))
                        .frame(width: barWidth, height: barHeight)
                } else {
                    Rectangle().fill(palette.inkFaint)
                        .frame(width: barWidth, height: JarvisHomeMetrics.sparkBaseline)
                }
            }
        }
        .frame(width: JarvisHomeMetrics.sparkWidth, height: height, alignment: .bottomLeading)
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityHidden(true)
    }
}
