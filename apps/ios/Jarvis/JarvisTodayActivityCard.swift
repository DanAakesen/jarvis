import JarvisCore
import SwiftUI

/// Today's activity in one panel: energy burned so far, the calorie budget, the protein, step and sleep goals and
/// today's workout. Workout energy is already inside active energy, so it is never shown here. A figure that was not
/// read shows a dash.
struct JarvisTodayActivityCard: View {
    @ObservedObject var model: JarvisTodayModel
    let language: JarvisAppLanguage
    let openTraining: () -> Void
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.dynamicTypeSize) private var typeSize

    private var palette: JarvisDesignPalette { design.palette }
    private var calendar: Calendar { JarvisHealthSyncWindow.calendar }
    private var todayKey: String { JarvisTodayTaskLists.dayKey(model.now, calendar: calendar) }

    private func copy(_ key: JarvisTodayLocalizationKey) -> String {
        JarvisTodayLocalization.string(key, language: language)
    }

    private func copy(_ key: JarvisTodayLocalizationKey, _ arguments: String...) -> String {
        String(format: copy(key), locale: language.locale, arguments: arguments)
    }

    private func number(_ value: Double?) -> String {
        value.map { Int($0.rounded()).formatted(.number.locale(language.locale)) } ?? "—"
    }

    var body: some View {
        JarvisPanel(title: copy(.activityTitle), accessory: { caption(timeText) }, content: {
            burned
            sourceNotice
            budget
            JarvisDivider()
            proteinRow
            stepsRow
            sleepRow
        }, foot: {
            workoutFoot
        })
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("today.activity")
    }

    private var timeText: String {
        model.now.formatted(
            Date.FormatStyle(locale: language.locale, calendar: calendar, timeZone: calendar.timeZone)
                .weekday(.abbreviated).day().month(.abbreviated).hour().minute()
        )
    }

    private func caption(_ text: String) -> some View {
        Text(text).jarvisType(.caption).foregroundStyle(palette.inkMuted)
            .fixedSize(horizontal: false, vertical: true)
    }

    // MARK: Energy

    private var energy: JarvisDailyEnergy {
        let calories = JarvisDailyEnergy.calories(progress: progress, progressFailed: model.progress.failure != nil,
                                                  budget: model.energy.value, today: todayKey)
        return JarvisDailyEnergy(calories: calories, burn: progress?.todayBurn)
    }

    private var burned: some View {
        let energy = energy
        let isLoading = model.progress.isLoading && model.progress.value == nil
        return VStack(alignment: .leading, spacing: theme.spacing.xSmall) {
            HStack(alignment: .firstTextBaseline, spacing: theme.spacing.small) {
                caption(copy(.burnedSoFar))
                Spacer(minLength: 0)
                if isLoading {
                    JarvisSkeletonLine(width: theme.size.statMinimumWidth, height: theme.size.skeletonLineHeight)
                } else {
                    Text(energy.burned.map { "\(number($0)) kcal" } ?? "—")
                        .jarvisType(.numMD).foregroundStyle(palette.ink)
                }
            }
            if let resting = energy.restingBurned, let active = energy.activeBurned, resting + active > 0 {
                JarvisSplitBar(parts: [(value: resting, color: palette.inkFaint), (value: active, color: palette.data1)])
            }
            HStack {
                caption(copy(.restingBurn, number(energy.restingBurned)))
                Spacer(minLength: 0)
                caption(copy(.activeBurnSoFar, number(energy.activeBurned)))
            }
        }
        .jarvisStale(model.progress.value != nil && model.progress.failure != nil)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("today.activity.burned")
    }

    private var budget: some View {
        let energy = energy
        let isOver = energy.left.map { $0 < 0 } == true
        let left = number(energy.left.map { abs($0) })
        let leftCaption = copy(isOver ? .kcalOver : .kcalLeft)
        var budgetFraction: Double?
        if let eaten = energy.eaten, let allowance = energy.budget, allowance > 0 { budgetFraction = eaten / allowance }
        let layout = typeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: theme.spacing.medium))
            : AnyLayout(HStackLayout(alignment: .center, spacing: theme.spacing.large))
        return layout {
            JarvisRing(progress: budgetFraction, value: left, caption: leftCaption,
                       color: isOver ? palette.critical : palette.accent, summary: "\(left) \(leftCaption)")
            VStack(spacing: 0) {
                JarvisKeyValueRow(label: copy(.restingTarget), value: number(energy.restingTarget))
                JarvisKeyValueRow(label: copy(.activeBurnRow), value: energy.budgetActive.map { "+\(number($0))" } ?? "—")
                JarvisKeyValueRow(label: copy(.deficitGoal), value: energy.deficit.map { "\u{2212}\(number($0))" } ?? "—")
                JarvisKeyValueRow(label: copy(.calorieBudget), value: number(energy.budget), showsTopDivider: true)
                JarvisKeyValueRow(label: copy(.calorieEaten), value: number(energy.eaten))
            }
        }
        .jarvisStale(model.energy.failure != nil
                     && (model.progress.failure != nil || progress?.todayBudget.kcal == nil))
        .accessibilityIdentifier("today.activity.budget")
    }

    // MARK: Goals

    private var progress: JarvisHealthProgress? {
        model.progress.value.flatMap { $0.date == todayKey ? $0 : nil }
    }

    private func goalRow(
        _ key: JarvisTodayLocalizationKey, systemImage: String, color: Color, value: String, fraction: Double,
        detail: String, isStale: Bool, identifier: String
    ) -> some View {
        VStack(alignment: .leading, spacing: theme.spacing.xxSmall) {
            HStack(spacing: theme.spacing.small) {
                Image(systemName: systemImage).foregroundStyle(color).accessibilityHidden(true)
                Text(copy(key)).jarvisType(.bodySmall).foregroundStyle(palette.ink)
                Spacer(minLength: 0)
                Text(value).jarvisType(.numSM).foregroundStyle(color)
            }
            JarvisProgressLine(fraction: fraction, color: color)
            caption(detail)
        }
        .jarvisStale(isStale)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("today.activity.\(identifier)")
    }

    private var proteinRow: some View {
        let protein = JarvisDailyProtein(progress: progress?.todayBudget.protein,
                                         fallbackTarget: model.progress.value?.targets.proteinGrams)
        var value = "—"
        var detail = copy(.notAvailable)
        var fraction = 0.0
        if let eaten = protein.eaten {
            let eatenText = (protein.unknownMeals > 0 ? "\u{2265} " : "") + number(eaten)
            if let target = protein.target {
                value = eaten >= target ? copy(.goalReached) : copy(.amountLeft, "\(number(target - eaten)) g")
                detail = copy(.amountOfGoal, eatenText, "\(number(target)) g")
                fraction = eaten / target
            } else {
                value = "\(eatenText) g"
                detail = copy(.noGoal)
            }
        }
        return goalRow(.protein, systemImage: "fish", color: palette.data2, value: value, fraction: fraction,
                       detail: detail, isStale: model.progress.value != nil && model.progress.failure != nil,
                       identifier: "protein")
    }

    private var stepsRow: some View {
        let steps = model.steps.value.map {
            Double(JarvisTodayActivity.todaySteps($0, now: model.now, calendar: calendar))
        }
        let target: Double? = progress.map(\.targets.steps) ?? model.trainingTargets?.targets.dailySteps
        let goal = target.flatMap { $0 > 0 ? $0 : nil }
        var value = "—"
        var detail = copy(.notAvailable)
        var fraction = 0.0
        if let steps {
            if let goal {
                value = steps >= goal ? copy(.goalReached) : copy(.amountLeft, number(goal - steps))
                detail = copy(.amountOfGoal, number(steps), number(goal))
                fraction = steps / goal
            } else {
                value = number(steps)
                detail = copy(.noGoal)
            }
        }
        return goalRow(.steps, systemImage: "figure.walk", color: palette.data3, value: value, fraction: fraction,
                       detail: detail, isStale: steps != nil && model.steps.failure != nil, identifier: "steps")
    }

    private var sleepRow: some View {
        let night = model.sleep.value?.last
        let total = JarvisHealthProgress.nightHours(
            on: todayKey, in: [progress], stored: night?.date == todayKey ? night?.total : nil
        )
        let failure = progress != nil ? model.progress.failure : model.sleep.failure
        let goal = model.sleepGoal
        var detail = copy(.notRecorded)
        var fraction = 0.0
        if let total {
            if let hours = goal?.hours {
                let short = hours - total
                detail = short >= 1.0 / 60
                    ? copy(.sleepShort, JarvisHomeSleep.text(hours: short), JarvisHomeSleep.text(hours: hours))
                    : copy(.goalReached)
                fraction = JarvisSleepGoal.fraction(total: total, goal: hours)
            } else if let goal {
                detail = copy(goal.isUnavailable ? .goalUnavailable : .noSleepGoal)
            } else {
                // No answer about the goal yet, so nothing is claimed about it.
                detail = copy(.lastNight)
            }
        }
        return goalRow(.vitalSleep, systemImage: "moon", color: palette.data4,
                       value: total.map(JarvisHomeSleep.text(hours:)) ?? "—", fraction: fraction, detail: detail,
                       isStale: total != nil && failure != nil, identifier: "sleep")
    }

    // MARK: Failures

    /// A failed or offline source offers a retry; a source that is not available does not.
    @ViewBuilder private var sourceNotice: some View {
        let failures = [model.energy.failure, model.progress.failure, model.dailyActivity.failure, model.steps.failure,
                        model.sleep.failure, model.workouts.failure]
        let failure: JarvisTodayFailure? = failures.contains(.offline) ? .offline
            : failures.contains(.failed) ? .failed : nil
        if let failure {
            HStack(spacing: theme.spacing.xSmall) {
                caption(failure == .offline ? copy(.tileOffline)
                    : copy(.couldNotLoadNamed, copy(.activityTitle).lowercased()))
                Spacer(minLength: 0)
                JarvisIconButton(title: copy(.retry), systemImage: "arrow.clockwise", identifier: "today.activity.retry") {
                    Task { await model.refresh(force: true) }
                }
            }
        }
    }

    // MARK: Workout

    @ViewBuilder private var workoutFoot: some View {
        let today = model.workouts.value?.filter { calendar.isDate($0.performedAt, inSameDayAs: model.now) } ?? []
        let latest = today.filter(\.isCountedWorkout).max { $0.performedAt < $1.performedAt }
        if let latest {
            VStack(alignment: .leading, spacing: 0) {
                Text(workoutName(latest)).foregroundStyle(palette.ink).lineLimit(1)
                Text(copy(.includedInActive))
            }
            Spacer(minLength: 0)
            JarvisLabelledButton(title: copy(.viewWorkout), trailingSystemImage: "chevron.right",
                                 identifier: "today.activity.viewWorkout", isCompact: true, action: openTraining)
        } else if model.workouts.value != nil {
            let muscles = JarvisMuscleDays(today).groups(on: model.now)
            VStack(alignment: .leading, spacing: 0) {
                if !muscles.isEmpty {
                    Text(muscles.map(\.title).joined(separator: ", ")).foregroundStyle(palette.ink).lineLimit(1)
                }
                Text(copy(.noWorkoutToday))
            }
        }
    }

    /// A traditional strength workout is named by the muscles logged that day.
    private func workoutName(_ entry: JarvisGymLogEntry) -> String {
        let groups = entry.workoutKind == .gym
            ? JarvisMuscleDays(model.workouts.value ?? []).groups(for: entry)
            : entry.muscleGroups
        return groups.isEmpty
            ? entry.title ?? entry.session.title(language: language)
            : groups.map(\.title).joined(separator: ", ")
    }
}
