import JarvisCore
import SwiftUI

/// The four numbers of the day in one panel (`ScreenPhoneApp`): steps, sleep, energy left and training, two by two
/// with hairlines between. A tile says what is missing when its source has nothing; nothing is invented.
struct JarvisTodayActivityCard: View {
    @ObservedObject var model: JarvisTodayModel
    let language: JarvisAppLanguage
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    private func copy(_ key: JarvisTodayLocalizationKey) -> String {
        JarvisTodayLocalization.string(key, language: language)
    }

    var body: some View {
        JarvisPanel(isFlush: true) {
            VStack(spacing: 0) {
                HStack(spacing: 0) {
                    cell { stepsTile }
                    verticalHairline
                    cell { sleepTile }
                }
                JarvisDivider()
                HStack(spacing: 0) {
                    cell { energyTile }
                    verticalHairline
                    cell { trainingTile }
                }
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("today.activity")
    }

    private func cell<Content: View>(@ViewBuilder _ content: () -> Content) -> some View {
        content()
            .padding(.horizontal, theme.spacing.large)
            .padding(.vertical, theme.spacing.medium)
            .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var verticalHairline: some View {
        Rectangle().fill(design.palette.line).frame(width: JarvisControlMetrics.hairline)
            .accessibilityHidden(true)
    }

    // MARK: Steps

    private var stepsTile: some View {
        let section = model.steps
        let snapshot = section.value
        let today = snapshot.map { JarvisTodayActivity.todaySteps($0, now: model.now, calendar: JarvisHealthSyncWindow.calendar) }
        return JarvisKpiTile(
            label: copy(.steps), systemImage: "figure.walk",
            value: today.map { $0.formatted(.number) } ?? "—",
            unit: today == nil ? nil : "/ " + JarvisTodayActivity.stepGoal.formatted(.number)
        ) {
            if let snapshot {
                JarvisHomeSparkBars(values: hourlyBars(snapshot))
            } else {
                missingFoot(section.isLoading, section.failure, copy(.steps))
            }
        }
        .jarvisStale(snapshot != nil && section.failure != nil)
        .accessibilityIdentifier("today.kpi.steps")
    }

    /// One bar per hour of the day window; hours that have not happened yet stay empty.
    private func hourlyBars(_ steps: JarvisStepsSnapshot) -> [Double?] {
        let currentHour = JarvisHealthSyncWindow.calendar.component(.hour, from: model.now)
        return (0..<JarvisHomeMetrics.sparkHours).map { hour in
            guard hour <= currentHour, steps.hourly.indices.contains(hour) else { return nil }
            return Double(steps.hourly[hour])
        }
    }

    // MARK: Sleep

    private var sleepTile: some View {
        let section = model.sleep
        let sleep = section.value
        return JarvisKpiTile(
            label: copy(.vitalSleep), systemImage: "moon",
            value: sleep?.last.total.map(JarvisHomeSleep.text(hours:)) ?? "—"
        ) {
            if let sleep {
                VStack(alignment: .leading, spacing: theme.spacing.xSmall) {
                    if let change = sleep.changeMinutes {
                        JarvisDelta(text: "\(abs(change)) min", isUp: change > 0, isGood: change > 0)
                    }
                    sleepStages(sleep)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            } else {
                missingFoot(section.isLoading, section.failure, copy(.vitalSleep))
            }
        }
        .jarvisStale(sleep != nil && section.failure != nil)
        .accessibilityIdentifier("today.kpi.sleep")
    }

    @ViewBuilder private func sleepStages(_ sleep: JarvisHomeSleep) -> some View {
        let stages = sleep.stageHours
        if stages.isEmpty {
            Text(copy(.noStages))
        } else {
            JarvisSplitBar(parts: stages.map { (value: $0.hours, color: stageColor($0.stage)) })
        }
    }

    private func stageColor(_ stage: JarvisHomeSleep.Stage) -> Color {
        let palette = design.palette
        switch stage {
        case .deep: return palette.data1
        case .core: return palette.data2
        case .rem: return palette.data3
        case .awake: return palette.critical
        }
    }

    // MARK: Energy

    private var energyTile: some View {
        let section = model.energy
        let kcal = section.value?.kcal
        let remaining = kcal?.remainingKcal
        var progress: Double?
        if let eaten = kcal?.eatenKcal, let allowance = kcal?.allowanceKcal, allowance > 0 {
            progress = eaten / allowance
        }
        return JarvisKpiTile(
            label: copy(.vitalEnergy), systemImage: "fork.knife",
            value: remaining.map { Int($0.rounded()).formatted(.number) } ?? "—",
            unit: remaining == nil ? nil : "kcal",
            progress: progress
        ) {
            if remaining == nil { missingFoot(section.isLoading, section.failure, copy(.vitalEnergy)) }
        }
        .jarvisStale(remaining != nil && section.failure != nil)
        .accessibilityIdentifier("today.kpi.energy")
    }

    // MARK: Training

    private var trainingTile: some View {
        let section = model.workouts
        let entries = section.value
        let week = entries.map {
            JarvisTodayActivity.countedEntriesInRange($0, range: .week, now: model.now, calendar: JarvisHealthSyncWindow.calendar)
        }
        return JarvisKpiTile(
            label: copy(.vitalTraining), systemImage: "dumbbell",
            value: week.map { String($0.count) } ?? "—",
            unit: week == nil ? nil : copy(.thisWeek)
        ) {
            if let entries {
                JarvisHomeSparkBars(values: weekBars(entries.filter(\.isCountedWorkout)), height: JarvisHomeMetrics.sparkTrainingHeight)
            } else {
                missingFoot(section.isLoading, section.failure, copy(.vitalTraining))
            }
        }
        .jarvisStale(entries != nil && section.failure != nil)
        .accessibilityIdentifier("today.kpi.training")
    }

    /// Sessions per day over the last seven days, today last.
    private func weekBars(_ entries: [JarvisGymLogEntry]) -> [Double?] {
        let calendar = JarvisHealthSyncWindow.calendar
        let today = calendar.startOfDay(for: model.now)
        return (0..<7).reversed().map { offset in
            guard let day = calendar.date(byAdding: .day, value: -offset, to: today) else { return nil }
            return Double(entries.filter { calendar.isDate($0.performedAt, inSameDayAs: day) }.count)
        }
    }

    // MARK: Missing data

    /// What a tile says when it has nothing to show: still loading, offline or failed. A failed or offline source
    /// offers a retry; a source that is not available does not.
    private func missingFoot(_ isLoading: Bool, _ failure: JarvisTodayFailure?, _ name: String) -> some View {
        let canRetry = !isLoading && (failure == .failed || failure == .offline)
        return HStack(spacing: theme.spacing.xSmall) {
            // The loading rule (#2424): a still-loading tile shows a shaped bar, not the word.
            if isLoading {
                HStack { JarvisSkeletonLine(width: theme.size.statMinimumWidth * 0.8) }
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel(missing(isLoading, failure, name))
            } else {
                Text(missing(isLoading, failure, name))
            }
            if canRetry {
                JarvisIconButton(title: copy(.retry), systemImage: "arrow.clockwise", identifier: "today.activity.retry") {
                    Task { await model.refresh(force: true) }
                }
            }
        }
    }

    private func missing(_ isLoading: Bool, _ failure: JarvisTodayFailure?, _ name: String) -> String {
        if isLoading { return copy(.loading) }
        switch failure {
        case .offline: return copy(.tileOffline)
        case .failed: return String(format: copy(.couldNotLoadNamed), name.lowercased())
        case .unavailable, nil: return copy(.notAvailable)
        }
    }
}
