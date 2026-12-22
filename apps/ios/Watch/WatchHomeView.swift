import JarvisCore
import SwiftUI

/// Home: the glance, then one scroll with the next event, the rest of today, tasks, this week's training, recent
/// notes and the pages. The glance (`WatchGlanceView`) is the top of the page and the rest scrolls beneath it. The
/// round chat button sits top left in the toolbar; the system draws the time top right. Everything shown
/// comes from the dashboard and health snapshots the iPhone already sends; a part the snapshot does not carry is
/// left out, never filled in.
struct WatchHomeView: View {
    let voiceActive: Bool
    /// Counts the returns to the glance (the Jarvis orb complication, the idle return); each one scrolls Home back to
    /// its top. See `WatchRoot`.
    var returnToGlance = 0
    @EnvironmentObject private var connection: WatchConnection
    @State private var loading = false
    @State private var scrollsToGlance = false
    @State private var workoutRows: [[String: JSONValue]]?
    @State private var workoutFailed = false

    private struct Page: Identifiable {
        let title: String
        let icon: JarvisIconName
        let route: WatchRoute
        var id: String { title }
    }

    private static let pages = [
        Page(title: "Agenda", icon: .calendar, route: .agenda),
        Page(title: "Tasks", icon: .checklist, route: .tasks),
        Page(title: "Notes", icon: .noteText, route: .notes),
        Page(title: "Health", icon: .dumbbell, route: .health),
        Page(title: "Factory", icon: .chevronLeftForwardslashChevronRight, route: .factory),
        Page(title: "Chat", icon: .ellipsisBubble, route: .startChat),
        Page(title: "More", icon: .squareGrid2x2, route: .menu),
    ]

    var body: some View {
        TimelineView(.periodic(from: .now, by: 60)) { context in
            ScrollViewReader { proxy in
                ScrollView {
                    VStack(alignment: .leading, spacing: CGFloat(WatchDesignMetrics.gap)) {
                        WatchGlanceView(health: connection.snapshot, dashboard: displayedDashboard,
                                        isSignedOut: glanceSignedOut, voiceActive: voiceActive)
                            .id("glance")
                        if let state = blockingState {
                            state
                        } else {
                            sections(now: context.date)
                        }
                    }
                    .padding(.horizontal, CGFloat(WatchDesignMetrics.pagePadding))
                    .padding(.bottom, CGFloat(WatchDesignMetrics.pagePadding))
                }
                .task { await captureReady(proxy) }
                .onChange(of: returnToGlance) { _, _ in
                    // The page may be covered while it returns, so it scrolls now and again when it is shown.
                    scrollsToGlance = true
                    Task { await Task.yield(); proxy.scrollTo("glance", anchor: .top) }
                }
                .onAppear {
                    guard scrollsToGlance else { return }
                    scrollsToGlance = false
                    proxy.scrollTo("glance", anchor: .top)
                }
            }
        }
        .background(WatchColor.ground)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarLeading) {
                NavigationLink(value: voiceActive ? WatchRoute.chat : WatchRoute.startChat) {
                    WatchChatButtonLabel()
                }
                .buttonStyle(.plain)
                .disabled(connection.isSignedOut)
                .accessibilityLabel(voiceActive ? "Resume voice" : "Start a chat")
                .accessibilityIdentifier("watch.home.chat")
            }
        }
        .task(id: connection.reachable) { await refresh() }
        .task(id: connection.reachable) { await refreshWorkouts() }
        .onChange(of: connection.dashboardError) { _, error in
            if error == WatchFailure.signInRequired.message { workoutRows = nil; workoutFailed = false }
        }
        .refreshable { await refresh() }
    }

    // MARK: Sections

    @ViewBuilder
    private func sections(now: Date) -> some View {
        let snapshot = displayedDashboard
        let summary = WatchHomeSummary(dashboard: snapshot, now: now)
        if let snapshot, !snapshot.isCurrent(at: now) {
            WatchSnapshotAge(date: snapshot.generatedAt)
        }
        if !connection.reachable {
            HStack(spacing: CGFloat(WatchDesignMetrics.gap)) {
                WatchStatusMark(kind: .caution)
                Text("iPhone not reachable").watchType(.small).foregroundStyle(WatchColor.inkMuted)
            }
            .accessibilityElement(children: .combine)
        }
        NavigationLink(value: WatchRoute.agenda) { nowCard(summary, agendaKnown: snapshot?.agenda != nil, now: now) }
            .buttonStyle(.plain)
        today(summary)
        tasks(summary, snapshot: snapshot, now: now)
        training(now: now)
        notes(snapshot?.notes)
        allPages
    }

    private func nowCard(_ summary: WatchHomeSummary, agendaKnown: Bool, now: Date) -> some View {
        WatchCard(fill: WatchColor.nowCard) {
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: CGFloat(WatchDesignMetrics.gap)) {
                    JarvisIcon(.calendar).font(WatchFonts.icon(small: true)).foregroundStyle(WatchColor.accentInk)
                    Text("Now").watchType(.label).foregroundStyle(WatchColor.accentInk)
                    Spacer(minLength: CGFloat(WatchDesignMetrics.gap))
                    if let next = summary.next {
                        Text(WatchHomeSummary.untilText(from: now, to: next.start))
                            .watchType(.label).foregroundStyle(WatchColor.inkMuted)
                    }
                }
                if let next = summary.next {
                    Text(next.title).watchType(.headline).foregroundStyle(WatchColor.ink).lineLimit(2)
                    let detail = [next.location, WatchHomeSummary.durationText(from: next.start, to: next.end)]
                        .compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
                    Text(detail).watchType(.caption).foregroundStyle(WatchColor.inkMuted).lineLimit(1)
                } else {
                    Text(agendaKnown ? "Nothing planned" : "Agenda unavailable")
                        .watchType(.headline).foregroundStyle(WatchColor.ink)
                }
                if let late = WatchHomeSummary.lateText(count: summary.lateCount, isLowerBound: summary.lateCountIsLowerBound) {
                    HStack(spacing: CGFloat(WatchDesignMetrics.gap)) {
                        WatchStatusMark(kind: .critical)
                        Text(late).watchType(.small).foregroundStyle(WatchColor.critical)
                    }
                    .accessibilityElement(children: .combine)
                }
            }
        }
        .accessibilityElement(children: .combine)
        .accessibilityHint("Opens your agenda")
    }

    @ViewBuilder
    private func today(_ summary: WatchHomeSummary) -> some View {
        if !summary.later.isEmpty {
            WatchSectionLabel(title: "Today")
            let colors = [WatchColor.data1, WatchColor.data2, WatchColor.data3, WatchColor.data4]
            ForEach(Array(summary.later.prefix(3).enumerated()), id: \.element.id) { index, event in
                NavigationLink(value: WatchRoute.agenda) {
                    WatchRow {
                        HStack(spacing: CGFloat(WatchDesignMetrics.gap)) {
                            Text(event.start.formatted(.dateTime.hour().minute()))
                                .watchType(.time).foregroundStyle(WatchColor.inkMuted).lineLimit(1)
                                .frame(minWidth: CGFloat(WatchDesignMetrics.timeColumn), alignment: .leading)
                            Capsule().fill(colors[index % colors.count])
                                .frame(width: CGFloat(WatchDesignMetrics.dataBarWidth),
                                       height: CGFloat(WatchDesignMetrics.dataBarHeight))
                            Text(event.title).watchType(.rowTitle).foregroundStyle(WatchColor.ink).lineLimit(1)
                            Spacer(minLength: 0)
                            Text(WatchHomeSummary.durationText(from: event.start, to: event.end))
                                .watchType(.small).foregroundStyle(WatchColor.inkMuted).lineLimit(1)
                        }
                    }
                }
                .buttonStyle(.plain)
            }
        }
    }

    @ViewBuilder
    private func tasks(_ summary: WatchHomeSummary, snapshot: WatchDashboardSnapshot?, now: Date) -> some View {
        let todayKey = JarvisTodayTaskLists.dayKey(now)
        let open = summary.tasks.filter { !$0.done }
        if snapshot?.todayTasks != nil {
            WatchSectionLabel(title: "Tasks", trailing: summary.taskTotal > 0 ? "\(summary.taskTotal) left" : nil)
            if open.isEmpty {
                WatchRow { Text("No tasks due today").watchType(.rowTitle).foregroundStyle(WatchColor.inkMuted) }
            }
            ForEach(open.prefix(3)) { task in
                NavigationLink(value: WatchRoute.tasks) {
                    WatchRow {
                        HStack(spacing: CGFloat(WatchDesignMetrics.gap)) {
                            WatchTickCircle(done: false)
                            Text(task.text).watchType(.rowTitle).foregroundStyle(WatchColor.ink).lineLimit(1)
                            Spacer(minLength: 0)
                            if let due = task.dueDate, due < todayKey {
                                Text("Late").watchType(.small).foregroundStyle(WatchColor.critical)
                            }
                        }
                    }
                }
                .buttonStyle(.plain)
            }
        } else if let count = connection.snapshot?.tasksToday, count > 0 {
            WatchSectionLabel(title: "Tasks")
            NavigationLink(value: WatchRoute.tasks) {
                WatchRow { Text("\(count) due today").watchType(.rowTitle).foregroundStyle(WatchColor.ink) }
            }
            .buttonStyle(.plain)
        }
    }

    @ViewBuilder
    private func training(now: Date) -> some View {
        if let health = connection.snapshot, health.gym != nil || health.runs != nil || health.steps != nil {
            NavigationLink(value: WatchRoute.workouts) {
                WatchCard {
                    VStack(alignment: .leading, spacing: CGFloat(WatchDesignMetrics.gap)) {
                        HStack(spacing: CGFloat(WatchDesignMetrics.gap)) {
                            JarvisIcon(.dumbbell).font(WatchFonts.icon(small: true)).foregroundStyle(WatchColor.accentInk)
                            Text("This week").watchType(.label).foregroundStyle(WatchColor.ink)
                            Spacer(minLength: CGFloat(WatchDesignMetrics.gap))
                            if let rows = workoutRows, let minutes = WatchHomeSummary.trainingMinutes(rows, now: now) {
                                Text("\(minutes) min").watchType(.time).foregroundStyle(WatchColor.inkMuted)
                            }
                        }
                        if let gym = health.gym { meter("Gym", count: gym, goal: health.gymGoal, color: WatchColor.data1) }
                        if let runs = health.runs { meter("Run", count: runs, goal: health.runGoal, color: WatchColor.data2) }
                        if let steps = health.steps {
                            HStack(spacing: CGFloat(WatchDesignMetrics.gap)) {
                                JarvisIcon(.figureWalk).font(WatchFonts.icon(small: true)).foregroundStyle(WatchColor.inkMuted)
                                Text("\(steps.formatted()) steps").watchType(.caption).foregroundStyle(WatchColor.inkMuted)
                            }
                            .accessibilityElement(children: .combine)
                        }
                        if workoutFailed && workoutRows == nil {
                            Text("Workouts unavailable").watchType(.small).foregroundStyle(WatchColor.inkMuted)
                        }
                    }
                }
            }
            .buttonStyle(.plain)
            WatchLogLiftShortcut()
            WatchLogSessionShortcut()
        }
    }

    private func meter(_ title: String, count: Int, goal: Int?, color: Color) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            HStack {
                Text(title).watchType(.caption).foregroundStyle(WatchColor.ink)
                Spacer(minLength: CGFloat(WatchDesignMetrics.gap))
                Text(goal.map { "\(count) of \($0)" } ?? "\(count)").watchType(.time).foregroundStyle(WatchColor.inkMuted)
            }
            if let goal, goal > 0 { WatchMeter(value: Double(count), goal: Double(goal), color: color) }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(title + " this week")
        .accessibilityValue(goal.map { "\(count) of \($0)" } ?? "\(count)")
    }

    @ViewBuilder
    private func notes(_ notes: [VaultNoteSummary]?) -> some View {
        if let notes, !notes.isEmpty {
            WatchSectionLabel(title: "Recent notes")
            ForEach(notes.prefix(3)) { note in
                NavigationLink {
                    WatchNoteReaderView(note: note)
                } label: {
                    WatchRow {
                        HStack(spacing: CGFloat(WatchDesignMetrics.gap)) {
                            JarvisIcon(.noteText).font(WatchFonts.icon(small: true)).foregroundStyle(WatchColor.accentInk)
                            Text(note.title).watchType(.rowTitle).foregroundStyle(WatchColor.ink).lineLimit(1)
                        }
                    }
                }
                .buttonStyle(.plain)
            }
        }
    }

    private var allPages: some View {
        VStack(alignment: .leading, spacing: CGFloat(WatchDesignMetrics.gap)) {
            WatchSectionLabel(title: "All pages")
            ForEach(Self.pages) { page in
                NavigationLink(value: page.route) { WatchTile(title: page.title, icon: page.icon) }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("watch.home.page.\(page.title.lowercased())")
            }
        }
        .id("pages")
    }

    // MARK: State

    /// The whole screen is one state while there is no dashboard to show.
    private var blockingState: WatchStateView? {
        #if DEBUG
        if let forced = Self.forcedState { return forced }
        #endif
        guard connection.dashboard == nil else { return nil }
        if let error = connection.dashboardError, error == WatchFailure.signInRequired.message {
            return WatchStateView.signedOut(retry: retry)
        }
        if !connection.reachable {
            if connection.connecting { return WatchStateView.loading("Connecting to iPhone") }
            return WatchStateView.offline(retry: retry)
        }
        if let error = connection.dashboardError { return WatchStateView.failed(error, retry: retry) }
        return WatchStateView.loading("Loading today")
    }

    /// The glance leaves its personal parts out while signed out, including in the `signedout` fixture state.
    private var glanceSignedOut: Bool {
        #if DEBUG
        if Self.forcedStateName == "signedout" { return true }
        #endif
        return connection.isSignedOut
    }

    private var displayedDashboard: WatchDashboardSnapshot? {
        #if DEBUG
        if Self.forcedStateName == "empty" {
            var value = WatchDashboardSnapshot(now: Date())
            value.agenda = []
            value.todayTasks = .init(tasks: [])
            value.notes = []
            return value
        }
        #endif
        return connection.dashboard
    }

    private func retry() { Task { await refresh() } }

    private func refresh() async {
        guard !loading else { return }
        loading = true
        defer { loading = false }
        await connection.refresh()
    }

    private func refreshWorkouts() async {
        guard connection.reachable else {
            workoutFailed = !connection.connecting
            return
        }
        while !Task.isCancelled {
            do {
                let rows: [[String: JSONValue]] = try await connection.load(.workouts)
                guard !Task.isCancelled else { return }
                workoutRows = rows
                workoutFailed = false
            } catch {
                guard !Task.isCancelled else { return }
                workoutFailed = true
            }
            do { try await Task.sleep(for: .seconds(workoutFailed ? 15 : 300)) } catch { return }
        }
    }

    private func captureReady(_ proxy: ScrollViewProxy) async {
        #if DEBUG
        let arguments = ProcessInfo.processInfo.arguments
        if arguments.contains("--watch-fixture"), arguments.contains("--watch-dashboard-section=pages") {
            await Task.yield()
            proxy.scrollTo("pages", anchor: .top)
        }
        WatchPreview.captureReady("dashboard")
        #endif
    }

    #if DEBUG
    /// Simulator captures of the states that need no connection: `--watch-home-state=loading|offline|signedout|failed|empty`.
    private static var forcedStateName: String? {
        guard ProcessInfo.processInfo.arguments.contains("--watch-fixture") else { return nil }
        return ProcessInfo.processInfo.arguments.first { $0.hasPrefix("--watch-home-state=") }
            .map { String($0.dropFirst("--watch-home-state=".count)) }
    }

    private static var forcedState: WatchStateView? {
        switch forcedStateName ?? "" {
        case "loading": return WatchStateView.loading("Loading today")
        case "offline": return WatchStateView.offline(retry: {})
        case "signedout": return WatchStateView.signedOut(retry: {})
        case "failed": return WatchStateView.failed("Today could not load. Try again.", retry: {})
        default: return nil
        }
    }
    #endif
}
