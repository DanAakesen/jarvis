import JarvisCore
import SwiftUI

/// Health: weight, body fat and lean mass with their 30-day lines, steps against today's goal, gym and run this week,
/// and the two ways to log. It shows what the iPhone last sent; a missing value is a dash, never zero.
struct WatchHealthPage: View {
    @EnvironmentObject private var connection: WatchConnection
    @State private var attempted = false
    @State private var loading = false

    private var hasData: Bool { connection.snapshot != nil || connection.dashboard?.composition != nil }

    var body: some View {
        WatchPage(
            hasLoaded: hasData || attempted, isEmpty: !hasData,
            isLoading: loading, failure: connection.healthError,
            empty: .empty("No health data yet", message: "Open Jarvis on your iPhone to send today's numbers.",
                          icon: .heart),
            reload: { await load() },
            clear: { attempted = false; loading = false }
        ) {
            TimelineView(.everyMinute) { context in
                VStack(alignment: .leading, spacing: WatchDesignMetrics.gap) {
                    HStack(spacing: WatchDesignMetrics.gap / 2) {
                        value("Weight", .weight, now: context.date)
                        value("Fat %", .fat, now: context.date)
                        value("Lean", .lean, now: context.date)
                    }
                    if let health = connection.snapshot { activity(health, now: context.date) }
                }
            }
            NavigationLink(value: WatchRoute.logLift) {
                WatchPillLabel(title: "Log lift", icon: .dumbbell, kind: .go)
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("watch.health.logLift")
            NavigationLink(value: WatchRoute.logSession) {
                WatchPillLabel(title: "Log muscles", icon: .plus)
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("watch.health.logMuscles")
        }
        .navigationTitle("Health")
        .navigationBarTitleDisplayMode(.inline)
        .watchCaptureReady("health")
    }

    private func value(_ title: String, _ metric: WatchBodyMetric, now: Date) -> some View {
        let composition = connection.dashboard?.composition
        let spark = WatchBodySparkline(metric.points(composition), generatedAt: composition?.generatedAt, now: now)
        let number = spark.map { $0.latest.formatted(.number.precision(.fractionLength(1))) }
        return VStack(spacing: 2) {
            Text(title).watchType(.small).foregroundStyle(WatchColor.inkMuted)
            Text(number ?? "\u{2013}").watchType(.rowTitle).monospacedDigit().foregroundStyle(WatchColor.ink)
            WatchSparkline(points: spark?.points ?? [])
                .frame(height: WatchDesignMetrics.sparklineHeight)
        }
        .lineLimit(1).minimumScaleFactor(0.7)
        .opacity(spark?.isStale == true ? WatchDesignMetrics.disabledOpacity : 1)
        .padding(.vertical, WatchDesignMetrics.gap)
        .padding(.horizontal, WatchDesignMetrics.gap / 2)
        .frame(maxWidth: .infinity)
        .background(WatchColor.surfaceRaised, in: RoundedRectangle(cornerRadius: WatchDesignMetrics.tileRadius))
        .privacySensitive()
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(metric.name)
        .accessibilityValue(number.map { "\($0) \(metric.unit)\(spark?.isStale == true ? ", not current" : "")" }
            ?? "Unavailable")
    }

    private func activity(_ health: WatchHealthSnapshot, now: Date) -> some View {
        let steps = Calendar.current.isDate(now, inSameDayAs: health.dayStart) ? health.steps : nil
        let goal = WatchStepGoal(target: health.stepGoal, weekSteps: health.weekSteps, now: now)
        let week = [training("Gym", health.gym, health.gymGoal), training("Run", health.runs, health.runGoal)]
            .compactMap { $0 }.joined(separator: " · ")
        return WatchCard {
            VStack(alignment: .leading, spacing: WatchDesignMetrics.gap) {
                HStack(alignment: .firstTextBaseline, spacing: WatchDesignMetrics.gap / 2) {
                    Text(steps.map { $0.formatted() } ?? "\u{2013}").watchType(.headline).monospacedDigit()
                        .foregroundStyle(WatchColor.ink)
                    Text(goal.map { "of \($0.today.formatted()) steps" } ?? "steps").watchType(.caption)
                        .foregroundStyle(WatchColor.inkMuted)
                }
                .lineLimit(1).minimumScaleFactor(0.7)
                if let steps, let goal {
                    WatchMeter(value: Double(steps), goal: Double(goal.today), color: WatchColor.data1)
                }
                if steps != nil, !health.stepsAreCurrent(at: now) {
                    WatchSnapshotAge(date: health.stepsAsOf)
                }
                if !week.isEmpty {
                    Text(week).watchType(.caption).foregroundStyle(WatchColor.inkMuted)
                }
                if health.trainingIncomplete == true { WatchNote.trainingNotUpdated }
            }
        }
        .privacySensitive()
        .accessibilityElement(children: .combine)
    }

    private func training(_ title: String, _ count: Int?, _ goal: Int?) -> String? {
        count.map { count in goal.map { "\(title) \(count) of \($0)" } ?? "\(title) \(count)" }
    }

    private func load() async {
        guard !loading else { return }
        loading = true
        await connection.refresh()
        loading = false
        attempted = true
    }
}
