import JarvisCore
import SwiftUI

/// Everything beyond the session: Today, Health and Notes, each with one live line. Back returns to the session.
struct WatchMenuView: View {
    @EnvironmentObject private var connection: WatchConnection

    var body: some View {
        TimelineView(.everyMinute) { context in
            ScrollView {
                VStack(spacing: WatchDesignMetrics.gap) {
                    row("Today", icon: .calendar, detail: todayLine(context.date), route: .today)
                    row("Health", icon: .heart, detail: healthLine(context.date), route: .health)
                    row("Notes", icon: .noteText, detail: "Read your notes", route: .notes)
                }
                .padding(.horizontal, WatchDesignMetrics.pagePadding)
            }
        }
        .background(WatchColor.ground)
        .navigationTitle("")
        .navigationBarTitleDisplayMode(.inline)
        .task { if !connection.isSignedOut { await connection.refresh() } }
    }

    private func row(_ title: String, icon: JarvisIconName, detail: String, route: WatchRoute) -> some View {
        NavigationLink(value: route) {
            WatchRow {
                HStack(spacing: WatchDesignMetrics.gap) {
                    JarvisIcon(icon).font(WatchFonts.icon()).foregroundStyle(WatchColor.accentInk)
                        .accessibilityHidden(true)
                    VStack(alignment: .leading, spacing: 0) {
                        Text(title).watchType(.rowTitle).foregroundStyle(WatchColor.ink)
                        Text(detail).watchType(.caption).foregroundStyle(WatchColor.inkMuted)
                            .lineLimit(1).privacySensitive()
                    }
                }
            }
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("watch.menu.\(route.rawValue)")
    }

    /// The next event and the tasks left today, from the iPhone's counts; nothing is shown as zero when unknown.
    private func todayLine(_ now: Date) -> String {
        var parts: [String] = []
        if !connection.isSignedOut, let next = WatchNextEvent(agenda: connection.dashboard?.agenda ?? [], now: now) {
            parts.append("\(next.entry.title) \(WatchNextEventRow.time(next))")
        }
        if let left = WatchTaskRing(summary: connection.snapshot?.taskSummary, now: now)?.left {
            parts.append(left == 1 ? "1 task" : "\(left) tasks")
        }
        return parts.isEmpty ? "Agenda and tasks" : parts.joined(separator: " · ")
    }

    private func healthLine(_ now: Date) -> String {
        guard let health = connection.snapshot, Calendar.current.isDate(now, inSameDayAs: health.dayStart),
              let steps = health.steps,
              let goal = WatchStepGoal(target: health.stepGoal, weekSteps: health.weekSteps, now: now) else {
            return "Weight and steps"
        }
        return goal.toGo(steps) == 0 ? "Step goal reached" : "\(goal.toGo(steps).formatted()) steps to go"
    }
}

/// The next event on Today, or that the agenda is not known. It opens the read-only agenda.
struct WatchNextEventRow: View {
    @EnvironmentObject private var connection: WatchConnection

    /// The time beside an event's title: its start, "Now", "All day" or the day of a later one.
    static func time(_ next: WatchNextEvent) -> String {
        switch next.timing {
        case .upcoming: next.entry.start.formatted(.dateTime.hour().minute())
        case .now: "now"
        case .allDayToday: "all day"
        case .laterDay, .laterAllDay: next.entry.start.formatted(.dateTime.weekday(.abbreviated))
        }
    }

    var body: some View {
        TimelineView(.everyMinute) { context in
            NavigationLink(value: WatchRoute.agenda) {
                WatchCard { content(now: context.date) }
            }
            .buttonStyle(.plain)
            .accessibilityHint("Opens the agenda")
        }
    }

    @ViewBuilder
    private func content(now: Date) -> some View {
        if let dashboard = connection.dashboard, let agenda = dashboard.agenda {
            VStack(alignment: .leading, spacing: 2) {
                if let next = WatchNextEvent(agenda: agenda, now: now) {
                    Text("\(Self.time(next)) \(next.entry.title)").watchType(.rowTitle).foregroundStyle(WatchColor.ink)
                        .lineLimit(2)
                    let detail = [next.timing == .upcoming ? Self.until(next.entry.start, now: now) : nil,
                                  next.entry.location].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
                    if !detail.isEmpty {
                        Text(detail).watchType(.caption).foregroundStyle(WatchColor.inkMuted).lineLimit(1)
                    }
                } else {
                    Text("No more events today").watchType(.rowTitle).foregroundStyle(WatchColor.inkMuted)
                }
                if !dashboard.isCurrent(at: now) { WatchSnapshotAge(date: dashboard.generatedAt) }
            }
            .privacySensitive()
        } else {
            Text("Agenda unavailable").watchType(.rowTitle).foregroundStyle(WatchColor.inkMuted)
        }
    }

    private static func until(_ start: Date, now: Date) -> String {
        WatchHomeSummary.untilText(from: now, to: start)
    }
}
