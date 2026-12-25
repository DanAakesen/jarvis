import JarvisCore
import SwiftUI
import WidgetKit

private func stepsDescription(_ data: JarvisGymWidgetData, language: JarvisAppLanguage) -> String {
    let steps = "\(JarvisWidgetCopy.steps.text(language: language)): \(data.dailySteps.map(String.init).joined(separator: ", "))"
    guard let goal = data.stepTarget else { return steps }
    return "\(steps). \(JarvisWidgetFormat.ofGoal(goal, language: language))"
}

private func lifts(_ data: JarvisGymWidgetData) -> String {
    JarvisWidgetFormat.progress(data.liftsDone, of: data.liftsTarget)
}
private func runs(_ data: JarvisGymWidgetData) -> String {
    JarvisWidgetFormat.progress(data.runsDone, of: data.runsTarget)
}

/// Steps (small): today's count with the goal, and the week as bars.
struct JarvisGymStepsWidgetView: View {
    let entry: JarvisWidgetEntry

    var body: some View {
        let language = entry.language
        JarvisWidgetStateView(state: entry.gym, language: language, emptyCopy: .emptyGym) { data, stale in
            VStack(alignment: .leading, spacing: 6) {
                JarvisWidgetHeader(
                    title: JarvisWidgetCopy.steps.text(language: language),
                    trailing: data.stepTarget.map { JarvisWidgetFormat.ofGoal($0, language: language) }
                )
                Text(JarvisWidgetFormat.count(data.stepsToday, language: language))
                    .font(JarvisWidgetType.text(30, .semibold))
                    .tracking(-0.6)
                    .foregroundStyle(JarvisWidgetTone.ink)
                    .lineLimit(1)
                    .minimumScaleFactor(0.6)
                JarvisWidgetBarChart(
                    values: data.dailySteps,
                    labels: JarvisWidgetFormat.dayLetters(endingOn: data.lastDay, language: language),
                    target: data.stepGoal,
                    accessibilityText: stepsDescription(data, language: language)
                )
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            .jarvisWidgetStaleAppearance(stale)
        }
        .jarvisWidgetSurface()
    }
}

/// Training (small): the week count, and one dot per day below.
struct JarvisGymWorkoutsWidgetView: View {
    let entry: JarvisWidgetEntry

    var body: some View {
        let language = entry.language
        JarvisWidgetStateView(state: entry.gym, language: language, emptyCopy: .emptyGym) { data, stale in
            VStack(alignment: .leading, spacing: 6) {
                JarvisWidgetHeader(
                    title: JarvisWidgetCopy.workouts.text(language: language),
                    trailing: JarvisWidgetCopy.thisWeek.text(language: language)
                )
                Spacer(minLength: 0)
                Text(JarvisWidgetFormat.progress(data.workoutsDone, of: data.workoutsTarget))
                    .font(JarvisWidgetType.text(30, .semibold))
                    .tracking(-0.6)
                    .foregroundStyle(JarvisWidgetTone.ink)
                    .lineLimit(1)
                    .minimumScaleFactor(0.6)
                Spacer(minLength: 0)
                JarvisWidgetWeekDots(
                    trained: data.trainedDays,
                    labels: JarvisWidgetFormat.dayLetters(endingOn: data.lastDay, language: language),
                    accessibilityText: "\(JarvisWidgetCopy.workouts.text(language: language)) \(JarvisWidgetFormat.progress(data.workoutsDone, of: data.workoutsTarget)) \(JarvisWidgetCopy.thisWeek.text(language: language))"
                )
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            .jarvisWidgetStaleAppearance(stale)
        }
        .jarvisWidgetSurface()
    }
}

/// Health (medium): weight, body fat and lean mass over 30 days, each with its change and a thin line, and one line of
/// training and steps below.
struct JarvisGymMediumWidgetView: View {
    let entry: JarvisWidgetEntry

    var body: some View {
        let language = entry.language
        VStack(alignment: .leading, spacing: 8) {
            JarvisWidgetHeader(
                title: JarvisWidgetCopy.healthPeriod.text(language: language),
                trailing: composition.map {
                    JarvisWidgetCopy.healthAt.formatted(
                        JarvisWidgetPhrase.time($0.generatedAt, language: language), language: language
                    )
                }
            )
            trends(language: language)
            Spacer(minLength: 0)
            if let line = JarvisWidgetAgenda.healthLine(entry) {
                JarvisWidgetFooter(text: line)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .privacySensitive()
        .jarvisWidgetSurface()
    }

    private var composition: JarvisWidgetComposition? {
        if case .content(let data, _) = entry.composition { return data }
        return nil
    }

    /// The three trends when the composition is cached; otherwise one line, so the training line below still shows.
    @ViewBuilder
    private func trends(language: JarvisAppLanguage) -> some View {
        if case .content(let data, let stale) = entry.composition {
            HStack(alignment: .top, spacing: 10) {
                tile(.weight, unit: "kg", points: data.weight, lowerIsBetter: true)
                tile(.bodyFat, unit: "%", points: data.bodyFat, lowerIsBetter: true)
                tile(.leanMass, unit: "kg", points: data.leanMass, lowerIsBetter: false)
            }
            .jarvisWidgetStaleAppearance(stale)
        } else {
            Text(compositionMessage(language: language))
                .font(JarvisWidgetType.text(12))
                .foregroundStyle(JarvisWidgetTone.ink)
                .frame(maxWidth: .infinity, alignment: .topLeading)
        }
    }

    private func compositionMessage(language: JarvisAppLanguage) -> String {
        switch entry.composition {
        case .loading: JarvisWidgetCopy.loading.text(language: language)
        case .empty: JarvisWidgetCopy.emptyGym.text(language: language)
        case .error: JarvisWidgetCopy.error.text(language: language)
        case .offline: JarvisWidgetCopy.offline.text(language: language)
        case .content: ""
        }
    }

    private func tile(
        _ key: JarvisHealthLocalizationKey, unit: String, points: [JarvisWidgetComposition.Point], lowerIsBetter: Bool
    ) -> some View {
        let name = JarvisHealthLocalization.string(key, language: entry.language)
        let latest = points.last?.value
        let change = points.count > 1 ? (points.last?.value ?? 0) - (points.first?.value ?? 0) : nil
        let improved = change.map { lowerIsBetter ? $0 < 0 : $0 > 0 }
        return VStack(alignment: .leading, spacing: 2) {
            Text(name)
                .font(JarvisWidgetType.text(11))
                .foregroundStyle(JarvisWidgetTone.ink)
                .lineLimit(1)
            HStack(alignment: .firstTextBaseline, spacing: 2) {
                Text(latest.map { $0.formatted(.number.precision(.fractionLength(1))) } ?? "\u{2013}")
                    .font(JarvisWidgetType.text(20, .semibold))
                    .foregroundStyle(JarvisWidgetTone.ink)
                    .lineLimit(1)
                    .minimumScaleFactor(0.7)
                Text(unit)
                    .font(JarvisWidgetType.text(11))
                    .foregroundStyle(JarvisWidgetTone.ink)
            }
            Text(change.map { deltaText($0, unit: unit) } ?? " ")
                .font(JarvisWidgetType.text(11, .medium))
                .foregroundStyle(improved == true ? JarvisWidgetTone.positive : JarvisWidgetTone.ink)
                .lineLimit(1)
            JarvisWidgetSparkline(values: points.map(\.value), color: JarvisWidgetTone.data1)
                .padding(.top, 3)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(name)
        .accessibilityValue(latest.map { "\($0.formatted(.number.precision(.fractionLength(1)))) \(unit)" } ?? "")
    }

    private func deltaText(_ change: Double, unit: String) -> String {
        let sign = change < 0 ? "\u{2212}" : "+"
        let value = abs(change).formatted(.number.precision(.fractionLength(1)))
        return "\(sign)\(value) \(unit == "%" ? "pt" : unit)"
    }
}

/// Large: the steps section, then the workouts section with the seven-week stacked chart.
struct JarvisGymLargeWidgetView: View {
    let entry: JarvisWidgetEntry

    var body: some View {
        let language = entry.language
        JarvisWidgetStateView(state: entry.gym, language: language, emptyCopy: .emptyGym) { data, stale in
            VStack(alignment: .leading, spacing: 10) {
                JarvisWidgetHeader(
                    title: JarvisWidgetCopy.displayNameGym.text(language: language),
                    trailing: data.stepTarget.map { JarvisWidgetFormat.ofGoal($0, language: language) }
                )
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Text(JarvisWidgetFormat.count(data.averageSteps, language: language))
                        .font(JarvisWidgetType.text(30, .semibold))
                        .tracking(-0.6)
                        .foregroundStyle(JarvisWidgetTone.ink)
                    Text("\(JarvisWidgetCopy.average.text(language: language)) \(JarvisWidgetCopy.steps.text(language: language).lowercased())")
                        .font(JarvisWidgetType.text(12))
                        .foregroundStyle(JarvisWidgetTone.ink)
                }
                JarvisWidgetBarChart(
                    values: data.dailySteps,
                    labels: JarvisWidgetFormat.dayLetters(endingOn: data.lastDay, language: language),
                    target: data.stepGoal,
                    accessibilityText: stepsDescription(data, language: language)
                )
                JarvisWidgetDivider()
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
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            .jarvisWidgetStaleAppearance(stale)
        }
        .jarvisWidgetSurface()
    }

    private func headline(_ copy: JarvisWidgetCopy, _ value: String, _ color: Color) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 5) {
            Circle().fill(color).frame(width: 7, height: 7).accessibilityHidden(true)
            Text(copy.text(language: entry.language))
                .font(JarvisWidgetType.text(12))
                .foregroundStyle(JarvisWidgetTone.ink)
            Text(value)
                .font(JarvisWidgetType.text(17, .semibold))
                .foregroundStyle(JarvisWidgetTone.ink)
        }
        .accessibilityElement(children: .combine)
    }
}
