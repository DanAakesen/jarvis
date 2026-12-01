import JarvisCore
import SwiftUI
import WidgetKit

private func staleText(_ data: JarvisGymWidgetData, stale: Bool, language: JarvisAppLanguage) -> String? {
    stale ? JarvisWidgetFormat.updated(data.generatedAt, language: language) : nil
}

private func stepsDescription(_ data: JarvisGymWidgetData, language: JarvisAppLanguage) -> String {
    "\(JarvisWidgetCopy.steps.text(language: language)): \(data.dailySteps.map(String.init).joined(separator: ", ")). "
        + JarvisWidgetFormat.ofGoal(data.stepGoal, language: language)
}

private func lifts(_ data: JarvisGymWidgetData) -> String { "\(data.liftsDone)/\(data.liftsTarget)" }
private func runs(_ data: JarvisGymWidgetData) -> String { "\(data.runsDone)/\(data.runsTarget)" }

/// Steps (small): the chart fills the card.
struct JarvisGymStepsWidgetView: View {
    let entry: JarvisWidgetEntry

    var body: some View {
        let language = entry.language
        JarvisWidgetStateView(state: entry.gym, language: language, emptyCopy: .emptyGym) { data, stale in
            VStack(alignment: .leading, spacing: 4) {
                HStack(alignment: .firstTextBaseline, spacing: 4) {
                    Image(systemName: "figure.walk").foregroundStyle(JarvisWidgetPalette.lift).accessibilityHidden(true)
                    Text(JarvisWidgetFormat.count(data.stepsToday, language: language))
                        .font(.title.weight(.bold))
                        .lineLimit(1)
                        .minimumScaleFactor(0.6)
                    Text(JarvisWidgetFormat.ofGoal(data.stepGoal, language: language))
                        .font(.caption2)
                        .foregroundStyle(JarvisWidgetPalette.secondaryText)
                        .lineLimit(1)
                }
                JarvisWidgetBarChart(
                    values: data.dailySteps,
                    labels: JarvisWidgetFormat.dayLetters(endingOn: data.lastDay, language: language),
                    target: data.stepGoal,
                    accessibilityText: stepsDescription(data, language: language)
                )
                JarvisWidgetFreshnessLine(text: staleText(data, stale: stale, language: language))
            }
        }
        .jarvisWidgetSurface()
    }
}

/// Workouts (small): the week count sits in the free space, dots and day letters below.
struct JarvisGymWorkoutsWidgetView: View {
    let entry: JarvisWidgetEntry

    var body: some View {
        let language = entry.language
        JarvisWidgetStateView(state: entry.gym, language: language, emptyCopy: .emptyGym) { data, stale in
            VStack(alignment: .leading, spacing: 4) {
                VStack(alignment: .leading, spacing: 2) {
                    Text("\(data.workoutsDone)/\(data.workoutsTarget)")
                        .font(.largeTitle.weight(.bold))
                        .lineLimit(1)
                        .minimumScaleFactor(0.6)
                    Label(JarvisWidgetCopy.thisWeek.text(language: language), systemImage: "figure.strengthtraining.traditional")
                        .font(.caption)
                        .foregroundStyle(JarvisWidgetPalette.secondaryText)
                }
                Spacer(minLength: 0)
                JarvisWidgetWeekDots(
                    trained: data.trainedDays,
                    labels: JarvisWidgetFormat.dayLetters(endingOn: data.lastDay, language: language),
                    accessibilityText: "\(JarvisWidgetCopy.workouts.text(language: language)) \(data.workoutsDone)/\(data.workoutsTarget) \(JarvisWidgetCopy.thisWeek.text(language: language))"
                )
                JarvisWidgetFreshnessLine(text: staleText(data, stale: stale, language: language))
            }
        }
        .jarvisWidgetSurface()
    }
}

/// Medium: body trends, seven daily step counts, and rolling workout totals.
struct JarvisGymMediumWidgetView: View {
    let entry: JarvisWidgetEntry

    var body: some View {
        let activity = entry.rollingActivity
        let steps = activity?.dailySteps ?? []
        let today = steps.last ?? nil
        VStack(alignment: .leading, spacing: 6) {
            Grid(alignment: .leading, horizontalSpacing: 7, verticalSpacing: 4) {
                if case .content(let data, _) = entry.composition {
                    metric(.weight, symbol: "scalemass", unit: "kg", color: JarvisPalette.shared.primaryColor, points: data.weight)
                    metric(.leanMass, symbol: "figure.strengthtraining.traditional", unit: "kg", color: JarvisPalette.shared.secondaryColor, points: data.leanMass)
                    metric(.bodyFat, symbol: "drop", unit: "%", color: JarvisPalette.shared.primaryColor, points: data.bodyFat)
                } else {
                    JarvisWidgetStateView(state: entry.composition, language: entry.language, emptyCopy: .emptyGym, skeletonRows: 3) { _, _ in EmptyView() }
                }
                GridRow {
                    Image(systemName: "figure.walk").font(.caption).foregroundStyle(JarvisPalette.shared.secondaryColor).accessibilityHidden(true)
                    Text(JarvisTodayLocalization.string(.dailySteps, language: entry.language))
                        .font(.caption.weight(.semibold)).fixedSize(horizontal: true, vertical: false)
                        .accessibilityValue(Text(today.map { "Today, \($0.formatted()) steps" } ?? "No reading today"))
                    GymDailyStepChart(values: steps)
                    Text(today?.formatted() ?? "—")
                        .font(.subheadline.bold()).monospacedDigit().foregroundStyle(JarvisPalette.shared.secondaryColor)
                        .gridColumnAlignment(.trailing)
                        .accessibilityHidden(true)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .privacySensitive()
            Divider()
            HStack(spacing: 4) {
                VStack(alignment: .leading, spacing: 0) {
                    Text("7d").font(.caption.weight(.semibold)).accessibilityLabel("Last seven days")
                    if let updated = staleDate {
                        Text(updated, style: .time).font(.system(size: 9))
                            .accessibilityLabel(JarvisWidgetFormat.updated(updated, language: entry.language))
                    }
                }
                .foregroundStyle(JarvisWidgetPalette.secondaryText)
                Spacer(minLength: 1)
                footer("dumbbell", activity?.workouts, activity?.workouts == 1 ? "workout" : "workouts", color: JarvisPalette.shared.secondaryColor)
                Spacer(minLength: 1)
                footer("flame.fill", activity?.workoutKcal, "workout kcal", color: JarvisPalette.shared.primaryColor)
            }
            .privacySensitive()
        }
        .jarvisWidgetSurface()
    }

    private var staleDate: Date? {
        if case .content(let data, true) = entry.composition {
            return min(data.generatedAt, entry.staleRollingActivityAt ?? data.generatedAt)
        }
        return entry.staleRollingActivityAt
    }

    private func metric(_ key: JarvisHealthLocalizationKey, symbol: String, unit: String, color: Color,
                        points: [JarvisWidgetComposition.Point]) -> some View {
        let name = JarvisHealthLocalization.string(key, language: entry.language)
        let latest = points.last?.value.formatted(.number.precision(.fractionLength(1))) ?? "—"
        return GridRow {
            Image(systemName: symbol).font(.caption).foregroundStyle(color).gridColumnAlignment(.center)
                .accessibilityHidden(true)
            Text(name).font(.caption.weight(.semibold)).fixedSize(horizontal: true, vertical: false)
                .accessibilityValue(points.isEmpty ? "No measurements in 30 days" : "\(latest) \(unit)")
            GymWidgetTrend(points: points, color: color)
            (Text(latest).fontWeight(.bold) + Text(" " + unit).font(.caption2))
                .font(.subheadline).monospacedDigit().foregroundStyle(color).fixedSize(horizontal: true, vertical: false)
                .gridColumnAlignment(.trailing)
                .accessibilityHidden(true)
        }
    }

    private func footer(_ symbol: String, _ value: Int?, _ label: String, color: Color) -> some View {
        HStack(spacing: 3) {
            Image(systemName: symbol).accessibilityHidden(true)
            (Text(value?.formatted() ?? "—").bold() + Text(" " + label))
        }
        .foregroundStyle(color).font(.caption2).lineLimit(1).minimumScaleFactor(0.75)
        .accessibilityElement(children: .combine)
    }
}

/// One bar per calendar day. The last slot is today; a missing reading leaves its slot blank.
private struct GymDailyStepChart: View {
    let values: [Int?]

    var body: some View {
        Canvas { context, size in
            guard !values.isEmpty, size.height > 4 else { return }
            let peak = CGFloat(max(1, values.compactMap { $0 }.max() ?? 1))
            let slot = size.width / CGFloat(values.count)
            let width = min(slot * 0.62, 10)
            for (index, value) in values.enumerated() {
                guard let value else { continue }
                let height = max(1, CGFloat(value) / peak * (size.height - 3))
                let rect = CGRect(x: (CGFloat(index) + 0.5) * slot - width / 2,
                                  y: size.height - height - 1, width: width, height: height)
                let color = JarvisPalette.shared.secondaryColor.opacity(index == values.count - 1 ? 1 : 0.6)
                context.fill(Path(roundedRect: rect, cornerRadius: min(height / 2, 2)), with: .color(color))
            }
        }
        .accessibilityLabel("Daily steps, last seven days")
        .accessibilityValue(values.map { $0?.formatted() ?? "No reading" }.joined(separator: ", "))
    }
}

private struct GymWidgetTrend: View {
    let points: [JarvisWidgetComposition.Point]
    let color: Color

    var body: some View {
        Canvas { context, size in
            guard let firstDay = points.first?.day, let lastDay = points.last?.day,
                  let low = points.map(\.value).min(), let high = points.map(\.value).max(),
                  size.width > 4, size.height > 6 else { return }
            // Fit the measured dates to the chart width while keeping the spacing between readings.
            let daySpan = CGFloat(max(1, lastDay - firstDay))
            let padding = max((high - low) * 0.15, 0.1)
            let floor = low - padding
            let baseline = size.height - 1
            let coords = points.map { point in
                CGPoint(x: 2 + (size.width - 4) * CGFloat(point.day - firstDay) / daySpan,
                        y: baseline - 2 - (size.height - 6) * CGFloat((point.value - floor) / (high + padding - floor)))
            }
            guard let first = coords.first, let last = coords.last else { return }
            var axis = Path()
            axis.move(to: CGPoint(x: 0, y: baseline))
            axis.addLine(to: CGPoint(x: size.width, y: baseline))
            context.stroke(axis, with: .color(.secondary.opacity(0.4)), lineWidth: 0.5)

            var trace = Path()
            trace.move(to: first)
            var x = first.x
            for (a, b) in zip(coords, coords.dropFirst()) where b.x > a.x {
                trace.addLine(to: b)
                // Screen-space spacing adds texture between measurements without adding data points.
                while x <= b.x {
                    let y = a.y + (b.y - a.y) * (x - a.x) / (b.x - a.x)
                    let top = CGPoint(x: x, y: y)
                    let foot = CGPoint(x: x, y: baseline)
                    var stem = Path()
                    stem.move(to: top)
                    stem.addLine(to: foot)
                    context.stroke(stem, with: .linearGradient(
                        Gradient(colors: [color.opacity(0.96), color.opacity(0.04)]),
                        startPoint: top, endPoint: foot), lineWidth: 0.7)
                    x += 2.2
                }
            }
            context.stroke(trace, with: .color(color), style: StrokeStyle(lineWidth: 1.35, lineCap: .round, lineJoin: .round))
            let dot = Path(ellipseIn: CGRect(x: last.x - 1.8, y: last.y - 1.8, width: 3.6, height: 3.6))
            context.fill(dot, with: .color(.white))
            context.stroke(dot, with: .color(color), lineWidth: 0.8)
        }
        .accessibilityHidden(true)
    }
}

/// Large: the steps section, then the workouts section with the seven-week stacked chart.
struct JarvisGymLargeWidgetView: View {
    let entry: JarvisWidgetEntry

    var body: some View {
        let language = entry.language
        JarvisWidgetStateView(state: entry.gym, language: language, emptyCopy: .emptyGym) { data, stale in
            VStack(alignment: .leading, spacing: 12) {
                VStack(alignment: .leading, spacing: 4) {
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        Image(systemName: "figure.walk").foregroundStyle(JarvisWidgetPalette.lift).accessibilityHidden(true)
                        Text(JarvisWidgetFormat.count(data.averageSteps, language: language))
                            .font(.title.weight(.bold))
                        Text(JarvisWidgetCopy.average.text(language: language))
                            .font(.caption)
                            .foregroundStyle(JarvisWidgetPalette.secondaryText)
                        Spacer()
                        Text(JarvisWidgetFormat.ofGoal(data.stepGoal, language: language))
                            .font(.caption)
                            .foregroundStyle(JarvisWidgetPalette.secondaryText)
                    }
                    JarvisWidgetBarChart(
                        values: data.dailySteps,
                        labels: JarvisWidgetFormat.dayLetters(endingOn: data.lastDay, language: language),
                        target: data.stepGoal,
                        accessibilityText: stepsDescription(data, language: language)
                    )
                }
                VStack(alignment: .leading, spacing: 4) {
                    HStack(spacing: 18) {
                        headline(.lift, lifts(data), JarvisWidgetPalette.lift)
                        headline(.run, runs(data), JarvisWidgetPalette.run)
                        Spacer()
                    }
                    JarvisWidgetStackedChart(
                        weeks: data.weeks,
                        target: data.liftsTarget + data.runsTarget,
                        accessibilityText: "\(JarvisWidgetCopy.lift.text(language: language)) \(lifts(data)), \(JarvisWidgetCopy.run.text(language: language)) \(runs(data))"
                    )
                }
                JarvisWidgetFreshnessLine(text: staleText(data, stale: stale, language: language))
            }
        }
        .jarvisWidgetSurface()
    }

    private func headline(_ copy: JarvisWidgetCopy, _ value: String, _ color: Color) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 5) {
            Circle().fill(color).frame(width: 7, height: 7).accessibilityHidden(true)
            Text(copy.text(language: entry.language)).font(.caption).foregroundStyle(JarvisWidgetPalette.secondaryText)
            Text(value).font(.title2.weight(.bold))
        }
        .accessibilityElement(children: .combine)
    }
}
