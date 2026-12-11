import JarvisCore
import SwiftUI

/// "More" from Home: every page, in groups. Nothing here is read from the iPhone, so it has no loading or offline
/// state; each page it opens has its own.
struct WatchMenuView: View {
    private struct Item: Identifiable {
        let title: String
        let icon: JarvisIconName
        let route: WatchRoute
        var id: String { title }
    }

    private static let daily = [
        Item(title: "Agenda", icon: .calendar, route: .agenda),
        Item(title: "Tasks", icon: .checklist, route: .tasks),
        Item(title: "Notes", icon: .noteText, route: .notes),
        Item(title: "Home brief", icon: .sunrise, route: .home),
    ]
    private static let health = [
        Item(title: "Log lift", icon: .plusCircle, route: .logLift),
        Item(title: "Workouts", icon: .figureRun, route: .workouts),
        Item(title: "Manage lifts", icon: .dumbbell, route: .lifts),
        Item(title: "Nutrition", icon: .forkKnife, route: .nutrition),
        Item(title: "Body fat", icon: .chartLineUptrendXyaxis, route: .bodyFat),
        Item(title: "Health summary", icon: .heart, route: .health),
    ]
    private static let factory = [
        Item(title: "Factory", icon: .chevronLeftForwardslashChevronRight, route: .factory),
    ]

    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: WatchDesignMetrics.gap) {
                group("Daily", Self.daily)
                group("Health", Self.health)
                group("Software Factory", Self.factory)
            }
            .padding(.horizontal, WatchDesignMetrics.pagePadding)
            .padding(.bottom, WatchDesignMetrics.pagePadding)
        }
        .background(WatchColor.ground)
        .navigationTitle("Menu")
        .navigationBarTitleDisplayMode(.inline)
    }

    private func group(_ title: String, _ items: [Item]) -> some View {
        VStack(alignment: .leading, spacing: WatchDesignMetrics.gap) {
            WatchSectionLabel(title: title)
            LazyVGrid(
                columns: Array(repeating: GridItem(.flexible(), spacing: WatchDesignMetrics.gap),
                               count: typeSize.isAccessibilitySize ? 1 : 2),
                spacing: WatchDesignMetrics.gap
            ) {
                ForEach(items) { item in
                    NavigationLink(value: item.route) { WatchTile(title: item.title, icon: item.icon) }
                        .buttonStyle(.plain)
                }
            }
        }
    }
}

/// Health: today's steps, the week against target and the pages that go deeper. It shows what the iPhone last sent;
/// a part the snapshot does not carry is left out.
struct WatchHealthPage: View {
    @EnvironmentObject private var connection: WatchConnection
    @State private var attempted = false
    @State private var loading = false

    var body: some View {
        WatchPage(
            hasLoaded: connection.snapshot != nil || attempted, isEmpty: connection.snapshot == nil,
            isLoading: loading, failure: connection.healthError,
            empty: .empty("No health data yet", message: "Open Jarvis on your iPhone to send today's numbers.",
                          icon: .heart),
            reload: { await load() },
            clear: { attempted = false; loading = false }
        ) {
            if let health = connection.snapshot {
                steps(health)
                week(health)
                if let daily = health.dailyKcal { WatchFactRow(label: "Active energy today", value: "\(daily) kcal") }
                if let weekly = health.weeklyKcal { WatchFactRow(label: "Active energy this week", value: "\(weekly) kcal") }
                WatchSectionLabel(title: "More")
                link("Workouts", .figureRun, .workouts)
                link("Log lift", .plusCircle, .logLift)
                link("Manage lifts", .dumbbell, .lifts)
                link("Nutrition", .forkKnife, .nutrition)
                link("Body fat", .chartLineUptrendXyaxis, .bodyFat)
            }
        }
        .navigationTitle("Health")
        .navigationBarTitleDisplayMode(.inline)
        .watchCaptureReady("health")
    }

    @ViewBuilder
    private func steps(_ health: WatchHealthSnapshot) -> some View {
        if let steps = health.steps {
            let now = Date()
            WatchCard {
                VStack(alignment: .leading, spacing: WatchDesignMetrics.gap) {
                    HStack(spacing: WatchDesignMetrics.gap) {
                        JarvisIcon(.figureWalk).font(WatchFonts.icon(small: true)).foregroundStyle(WatchColor.accentInk)
                        Text("Steps").watchType(.label).foregroundStyle(WatchColor.inkMuted)
                    }
                    Text(steps.formatted()).watchType(.number).foregroundStyle(WatchColor.ink)
                    if let goal = health.stepGoal, goal > 0 {
                        WatchMeter(value: Double(steps), goal: Double(goal), color: WatchColor.data1)
                        Text("Goal \(goal.formatted())").watchType(.caption).foregroundStyle(WatchColor.inkMuted)
                    }
                    if Calendar.current.isDate(now, inSameDayAs: health.dayStart), !health.stepsAreCurrent(at: now) {
                        WatchSnapshotAge(date: health.stepsAsOf)
                    }
                }
            }
            .accessibilityElement(children: .combine)
        }
    }

    @ViewBuilder
    private func week(_ health: WatchHealthSnapshot) -> some View {
        if health.gym != nil || health.runs != nil {
            WatchCard {
                VStack(alignment: .leading, spacing: WatchDesignMetrics.gap) {
                    Text("This week").watchType(.label).foregroundStyle(WatchColor.inkMuted)
                    if let gym = health.gym { meter("Gym", gym, health.gymGoal, WatchColor.data1) }
                    if let runs = health.runs { meter("Run", runs, health.runGoal, WatchColor.data2) }
                }
            }
        }
    }

    private func meter(_ title: String, _ count: Int, _ goal: Int?, _ color: Color) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack {
                Text(title).watchType(.body).foregroundStyle(WatchColor.ink)
                Spacer(minLength: WatchDesignMetrics.gap)
                Text(goal.map { "\(count) of \($0)" } ?? "\(count)").watchType(.time).foregroundStyle(WatchColor.inkMuted)
            }
            if let goal, goal > 0 { WatchMeter(value: Double(count), goal: Double(goal), color: color) }
        }
        .accessibilityElement(children: .combine)
    }

    private func link(_ title: String, _ icon: JarvisIconName, _ route: WatchRoute) -> some View {
        NavigationLink(value: route) { WatchNavRowLabel(title: title, icon: icon) }
            .buttonStyle(.plain)
    }

    private func load() async {
        guard !loading else { return }
        loading = true
        await connection.refresh()
        loading = false
        attempted = true
    }
}
