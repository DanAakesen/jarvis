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
                JarvisWidgetHeader(
                    symbol: "figure.walk", title: JarvisWidgetCopy.steps.text(language: language),
                    staleText: staleText(data, stale: stale, language: language)
                )
                HStack(alignment: .firstTextBaseline, spacing: 4) {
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
                JarvisWidgetHeader(
                    symbol: "figure.strengthtraining.traditional",
                    title: JarvisWidgetCopy.workouts.text(language: language),
                    staleText: staleText(data, stale: stale, language: language)
                )
                Spacer(minLength: 0)
                VStack(alignment: .leading, spacing: 0) {
                    Text("\(data.workoutsDone)/\(data.workoutsTarget)")
                        .font(.largeTitle.weight(.bold))
                        .lineLimit(1)
                        .minimumScaleFactor(0.6)
                    Text(JarvisWidgetCopy.thisWeek.text(language: language))
                        .font(.caption)
                        .foregroundStyle(JarvisWidgetPalette.secondaryText)
                }
                Spacer(minLength: 0)
                JarvisWidgetWeekDots(
                    trained: data.trainedDays,
                    labels: JarvisWidgetFormat.dayLetters(endingOn: data.lastDay, language: language),
                    accessibilityText: "\(JarvisWidgetCopy.workouts.text(language: language)) \(data.workoutsDone)/\(data.workoutsTarget) \(JarvisWidgetCopy.thisWeek.text(language: language))"
                )
            }
        }
        .jarvisWidgetSurface()
    }
}

/// Medium: last 30 calendar days of body readings plus today's activity.
struct JarvisGymMediumWidgetView: View {
    let entry: JarvisWidgetEntry

    var body: some View {
        VStack(spacing: 4) {
            JarvisWidgetStateView(state: entry.composition, language: entry.language, emptyCopy: .emptyGym, skeletonRows: 3) { data, stale in
                HStack(spacing: 4) {
                    Rectangle().fill(.white.opacity(0.22)).frame(height: 0.5)
                    Text("30 days").font(.caption2.weight(.medium)).fixedSize()
                    Rectangle().fill(.white.opacity(0.22)).frame(height: 0.5)
                    if stale {
                        Text(JarvisWidgetFormat.updated(data.generatedAt, language: entry.language)).font(.caption2).fixedSize()
                    }
                }
                .foregroundStyle(.secondary)
                metric("Weight", symbol: "scalemass", unit: "kg", color: .blue, points: data.weight)
                metric("Lean mass", symbol: "figure.strengthtraining.traditional", unit: "kg", color: Color(red: 0.04, green: 0.85, blue: 0.82), points: data.leanMass)
                metric("Body fat", symbol: "drop", unit: "%", color: .orange, points: data.bodyFat)
            }
            Divider()
            HStack(spacing: 4) {
                footer("figure.walk", entry.dayActivity?.steps, "steps")
                Spacer(minLength: 1)
                footer("dumbbell", entry.dayActivity?.workouts, entry.dayActivity?.workouts == 1 ? "workout" : "workouts")
                Spacer(minLength: 1)
                footer("flame.fill", entry.dayActivity?.workoutKcal, "workout kcal", color: .orange)
            }
            .privacySensitive()
            if let updated = entry.staleDayActivityAt {
                JarvisWidgetFreshnessLine(text: "Activity \u{00B7} " + JarvisWidgetFormat.updated(updated, language: entry.language))
            }
        }
        .foregroundStyle(.white)
        .environment(\.colorScheme, .dark)
        .containerBackground(for: .widget) { Color.black }
    }

    private func metric(_ name: String, symbol: String, unit: String, color: Color,
                        points: [JarvisWidgetComposition.Point]) -> some View {
        let latest = points.last?.value.formatted(.number.precision(.fractionLength(1))) ?? "—"
        return HStack(spacing: 4) {
            Image(systemName: symbol).font(.caption).foregroundStyle(color).frame(width: 15)
            Text(name).font(.caption.weight(.semibold)).lineLimit(1).minimumScaleFactor(0.8)
                .frame(width: 53, alignment: .leading)
            GymWidgetTrend(points: points, color: color)
            (Text(latest).fontWeight(.bold) + Text(" " + unit).font(.caption2))
                .font(.subheadline).monospacedDigit().lineLimit(1).minimumScaleFactor(0.8)
                .frame(width: 61, alignment: .trailing)
        }
        .frame(maxHeight: .infinity)
        .privacySensitive()
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(name)
        .accessibilityValue(points.isEmpty ? "No measurements in 30 days" : "\(latest) \(unit)")
    }

    private func footer(_ symbol: String, _ value: Int?, _ label: String, color: Color = .white) -> some View {
        HStack(spacing: 3) {
            Image(systemName: symbol).foregroundStyle(color).accessibilityHidden(true)
            (Text(value?.formatted() ?? "—").bold() + Text(" " + label))
        }
        .font(.caption2).lineLimit(1).minimumScaleFactor(0.75)
        .accessibilityElement(children: .combine)
    }
}

private struct GymWidgetTrend: View {
    let points: [JarvisWidgetComposition.Point]
    let color: Color

    var body: some View {
        Canvas { context, size in
            guard let low = points.map(\.value).min(), let high = points.map(\.value).max(),
                  size.width > 4, size.height > 6 else { return }
            let padding = max((high - low) * 0.15, 0.1)
            let floor = low - padding
            let baseline = size.height - 1
            let coords = points.map { point in
                CGPoint(x: 2 + (size.width - 4) * CGFloat(point.day) / 29,
                        y: baseline - 2 - (size.height - 6) * CGFloat((point.value - floor) / (high + padding - floor)))
            }
            guard let first = coords.first, let last = coords.last else { return }
            var axis = Path()
            axis.move(to: CGPoint(x: 0, y: baseline))
            axis.addLine(to: CGPoint(x: size.width, y: baseline))
            context.stroke(axis, with: .color(.white.opacity(0.22)), lineWidth: 0.5)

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
                    JarvisWidgetHeader(
                        symbol: "figure.walk", title: JarvisWidgetCopy.steps.text(language: language),
                        staleText: staleText(data, stale: stale, language: language)
                    )
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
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
                    JarvisWidgetHeader(
                        symbol: "figure.strengthtraining.traditional",
                        title: JarvisWidgetCopy.workouts.text(language: language)
                    )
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
