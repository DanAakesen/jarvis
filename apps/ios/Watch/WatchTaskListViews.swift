import Foundation
import JarvisCore
import SwiftUI

/// Tasks and the Today page: the circle that finishes a task and the task page. The list is read from the iPhone in up
/// to three pages at a time and replaced whole on every read. The Today page (`isTodayPage`) puts the next event above
/// today's tasks and adds tasks at the bottom; the full list keeps Today and Upcoming.
struct WatchTasksView: View {
    private enum Tab: Hashable { case today, upcoming }

    var isTodayPage = false

    @EnvironmentObject private var connection: WatchConnection
    @Environment(\.scenePhase) private var scenePhase
    @State private var tab = Tab.today
    @State private var tasks: [VaultTask] = []
    @State private var loading = false
    @State private var hasLoaded = false
    @State private var failure: String?
    @State private var showCreate = false
    @State private var previewDetail: VaultTask?
    @State private var readID = UUID()
    @State private var readAt: Date?
    @State private var taskDay: String?
    @State private var taskPages = WatchTaskPageCollection()
    @State private var hasMore = false
    /// The send count the rows were read at.
    @State private var readRevision: Int?

    private var rowsAreCurrent: Bool { readRevision == connection.taskRevision }
    /// Taps that did not complete. A row that is gone proves nothing, so these stay above the list until seen.
    private var stopped: [WatchTaskDoneEntry] { connection.taskDones.filter { !$0.isPending } }
    private var groups: JarvisTodayTaskLists {
        .init(tasks: tasks, today: taskDay ?? JarvisTodayTaskLists.dayKey(Date()))
    }
    private var undated: [VaultTask] {
        JarvisNotesLogic.taskGroups(tasks, today: taskDay ?? JarvisTodayTaskLists.dayKey(Date())).noDate
    }
    private var visible: [VaultTask] { tab == .today ? groups.today : groups.upcoming }
    private var tabCounts: [Tab: String] {
        guard hasLoaded, failure == nil, connection.reachable else { return [:] }
        return [.today: "\(groups.today.count)" + (hasMore ? "+" : "")]
    }

    var body: some View {
        WatchPage(
            hasLoaded: hasLoaded, isEmpty: !isTodayPage && tasks.isEmpty && !hasMore && stopped.isEmpty,
            isLoading: loading, failure: failure, loadingTitle: "Loading tasks",
            empty: .empty("No open tasks", message: "Add one with the plus button.", icon: .checklist),
            reload: { await load() },
            clear: { clearAll() }
        ) {
            ForEach(stopped) { done in
                WatchNote(text: "\(done.task.text): \(done.state.message)", kind: .critical)
            }
            if isTodayPage {
                WatchNextEventRow()
            } else {
                WatchChoiceBar(
                    choices: [(.today, "Today"), (.upcoming, "Upcoming")],
                    selection: $tab, compact: true, counts: tabCounts
                )
            }
            if visible.isEmpty && (tab == .today || undated.isEmpty) && !hasMore {
                WatchNote(text: tab == .today ? "No open tasks due today" : "No upcoming tasks")
            }
            ForEach(visible) { task in
                taskRow(task)
            }
            if tab == .upcoming && !undated.isEmpty {
                WatchSectionLabel(title: "No due date")
                ForEach(undated) { task in
                    taskRow(task)
                }
            }
            if hasMore {
                if visible.isEmpty {
                    WatchNote(text: "More tasks are available. Load more to continue.")
                }
                WatchPill(title: "Load more tasks", isSmall: true, isEnabled: !loading) {
                    Task { await load(more: true) }
                }
            }
            if isTodayPage {
                WatchPill(title: "Add task", icon: .plus, kind: .go, isEnabled: !connection.isSignedOut,
                          identifier: "watch.today.addTask") { showCreate = true }
                NavigationLink(value: WatchRoute.tasks) { WatchNavRowLabel(title: "Upcoming", icon: .checklist) }
                    .buttonStyle(.plain)
            }
            WatchFreshness(date: readAt)
        }
        .navigationTitle(isTodayPage ? "Today" : "Tasks")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if !isTodayPage {
                ToolbarItem(placement: .topBarTrailing) {
                    Button { showCreate = true } label: { WatchAddButtonLabel() }
                        .buttonStyle(.plain)
                        .disabled(connection.isSignedOut)
                        .accessibilityLabel("New task")
                }
            }
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active, connection.reachable { Task { await load() } }
        }
        // A settled send may have moved lines. A read that failed is tried again once the iPhone answers.
        .onChange(of: connection.taskRevision) { _, _ in Task { await load() } }
        .onChange(of: connection.dashboard?.generatedAt) { _, _ in
            if !rowsAreCurrent { Task { await load() } }
        }
        .onDisappear {
            if rowsAreCurrent, failure == nil { connection.dismissTaskDones(stopped.map(\.id)) }
        }
        .sheet(isPresented: $showCreate) {
            NavigationStack {
                WatchPersonalTaskEditor { task in
                    replace(task)
                    Task { await load(); await connection.refresh() }
                }
            }
        }
        .navigationDestination(isPresented: Binding(
            get: { previewDetail != nil }, set: { if !$0 { previewDetail = nil } }
        )) {
            if let task = previewDetail {
                WatchTaskDetailView(task: task, revision: readRevision, today: taskDay) { replace($0) }
            }
        }
    }

    private func taskRow(_ task: VaultTask) -> some View {
        let due = WatchTaskPresentation.due(task, today: taskDay)
        let isLate = due.hasPrefix("Overdue")
        let done = connection.taskDones.first { $0.id == task.id && $0.isPending }
        return VStack(alignment: .leading, spacing: WatchDesignMetrics.gap) {
            WatchRow {
                HStack(spacing: WatchDesignMetrics.gap) {
                    Button { Task { await complete(task) } } label: {
                        WatchTickCircle(done: done?.state == .uncertain)
                            .frame(width: WatchDesignMetrics.pillHeight, height: WatchDesignMetrics.pillHeight)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .disabled(done != nil || !rowsAreCurrent || !connection.reachable)
                    .accessibilityLabel("Complete \(task.text)")
                    NavigationLink {
                        WatchTaskDetailView(task: task, revision: readRevision, today: taskDay) { changed in
                            replace(changed)
                            Task { await load(); await connection.refresh() }
                        }
                    } label: {
                        HStack(spacing: WatchDesignMetrics.gap) {
                            VStack(alignment: .leading, spacing: 0) {
                                Text(task.text).watchType(.rowTitle).foregroundStyle(WatchColor.ink).lineLimit(2)
                                Text(due).watchType(.caption)
                                    .foregroundStyle(isLate ? WatchColor.critical : WatchColor.inkMuted).lineLimit(1)
                            }
                            Spacer(minLength: WatchDesignMetrics.gap)
                            JarvisIcon(.chevronRight).font(WatchFonts.icon(small: true))
                                .foregroundStyle(WatchColor.inkFaint).accessibilityHidden(true)
                        }
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityHint("Opens task details")
                }
            }
            if done?.state == .queued {
                WatchNote(text: WatchTaskDoneEntry.State.queued.message)
            }
        }
    }

    private func replace(_ task: VaultTask) {
        tasks.removeAll { $0.id == task.id }
        if !task.done { tasks.append(task) }
    }

    /// Drops everything this screen holds, including completions in flight, when the account signs out.
    private func clearAll() {
        readID = UUID()
        tasks = []
        hasLoaded = false
        loading = false
        failure = nil
        readAt = nil
        taskDay = nil
        taskPages = .init()
        hasMore = false
        readRevision = nil
        previewDetail = nil
        showCreate = false
    }

    private func complete(_ task: VaultTask) async {
        guard rowsAreCurrent, connection.reachable, let revision = readRevision else { return }
        // Only the server's confirmation takes the row away; after that the next read says what is open.
        if await connection.completeTask(task, readAt: revision) == .confirmed, !rowsAreCurrent {
            tasks.removeAll { $0.id == task.id }
        }
    }

    private func load(more: Bool = false) async {
        guard connection.reachable else { return }
        let read = UUID(); readID = read
        loading = true; failure = nil
        defer { if read == readID { loading = false } }
        do {
            let revision = connection.taskRevision
            // Pages read before the last send may hold moved lines, so loading more then starts over.
            let result = try await WatchPersonalTaskRead.load(
                connection, starting: more && rowsAreCurrent ? taskPages : .init())
            guard read == readID, !Task.isCancelled else { return }
            tasks = result.tasks.filter { !$0.done }
            taskPages = result; hasMore = result.nextOffset != nil
            hasLoaded = true; readAt = Date(); readRevision = revision
            if let date = result.dayStart, let zone = result.timeZoneID.flatMap(TimeZone.init(identifier:)) {
                var calendar = Calendar.current; calendar.timeZone = zone
                taskDay = JarvisTodayTaskLists.dayKey(date, calendar: calendar)
            }
            #if DEBUG
            let arguments = ProcessInfo.processInfo.arguments
            if arguments.contains("--watch-screen=personal-new-task") ||
                arguments.contains("--watch-screen=task-auto") || arguments.contains("--watch-screen=task-manual") {
                showCreate = true
            }
            if arguments.contains("--watch-screen=task-detail") || arguments.contains("--watch-screen=task-edit") {
                previewDetail = tasks.first
            }
            WatchPreview.captureReady("tasks")
            #endif
        } catch {
            guard read == readID, !Task.isCancelled else { return }
            failure = WatchFailureText.message(error, fallback: "Tasks could not refresh. Try again on your iPhone.")
        }
    }
}

struct WatchTaskDetailView: View {
    private struct Staleness: Equatable {
        let revision: Int
        let reachable: Bool
        let dashboardReadAt: Date?
    }

    @State var task: VaultTask
    /// The send count `task` was read at.
    @State var revision: Int?
    var today: String? = nil
    var saved: (VaultTask) -> Void
    @EnvironmentObject private var connection: WatchConnection
    @Environment(\.dismiss) private var dismiss
    @State private var showEdit = false
    @State private var busy = false
    @State private var failure: String?
    /// What this page's Done came to, when it did not complete the task.
    @State private var outcome: String?

    private var isCurrent: Bool { revision == connection.taskRevision }
    private var pending: WatchTaskDoneEntry? { connection.taskDones.first { $0.id == task.id && $0.isPending } }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: WatchDesignMetrics.gap) {
                Text(task.text).watchType(.headline).foregroundStyle(WatchColor.ink)
                    .fixedSize(horizontal: false, vertical: true)
                WatchPill(title: busy ? "Saving…" : task.done ? "Completed" : "Mark complete",
                          icon: task.done ? .checkmarkCircleFill : .checkmark, kind: .go,
                          isEnabled: !(busy || task.done || pending != nil || !isCurrent || !connection.reachable)) {
                    Task { await complete() }
                }
                WatchPill(title: "Edit", icon: .pencil, isEnabled: !busy && isCurrent) { showEdit = true }
                if let pending, pending.state == .queued {
                    WatchNote(text: pending.state.message)
                }
                if let outcome {
                    WatchNote(text: outcome, kind: .critical)
                }
                if let failure {
                    WatchNote(text: failure, kind: .critical)
                }
                if !isCurrent {
                    WatchPill(title: "Refresh task", icon: .arrowClockwise, isSmall: true,
                              isEnabled: !busy && connection.reachable) {
                        Task { await refreshTask() }
                    }
                }
                if !connection.reachable {
                    WatchNote(text: WatchFailure.unavailable.message, kind: .caution)
                }
                WatchFactRow(label: "Due", value: WatchTaskPresentation.due(task, today: today))
                WatchFactRow(label: "Priority", value: task.priority.watchLabel)
                WatchFactRow(label: "List", value: task.scope == .personal ? "Personal" : "Work")
                if let heading = task.heading, !heading.isEmpty {
                    WatchFactRow(label: "Heading", value: heading)
                }
                if let notes = task.notes, !notes.isEmpty {
                    WatchFactRow(label: "Notes", value: notes)
                }
                WatchFactRow(label: "Status", value: task.done ? "Completed" : "Open")
                if let reminder = task.watchReminderLabel {
                    WatchFactRow(label: "Reminder", value: reminder)
                }
                if let timeZone = task.timeZone {
                    WatchFactRow(label: "Time zone", value: timeZone)
                }
                NavigationLink { source } label: { WatchNavRowLabel(title: "Vault source") }
                    .buttonStyle(.plain)
            }
            .padding(.horizontal, WatchDesignMetrics.pagePadding)
            .padding(.bottom, WatchDesignMetrics.pagePadding)
        }
        .background(WatchColor.ground)
        .navigationTitle("Task")
        .navigationBarTitleDisplayMode(.inline)
        .watchDismissOnSignOut()
        .sheet(isPresented: $showEdit) {
            NavigationStack {
                WatchPersonalTaskEditor(task: task) { changed in task = changed; saved(changed) }
            }
        }
        // Reads again after any send, and once the iPhone answers again after a failed read.
        .task(id: Staleness(revision: connection.taskRevision, reachable: connection.reachable,
                            dashboardReadAt: connection.dashboard?.generatedAt)) {
            if !isCurrent { await refreshTask() }
        }
        .task {
            #if DEBUG
            if ProcessInfo.processInfo.arguments.contains("--watch-fixture") {
                if ProcessInfo.processInfo.arguments.contains("--watch-screen=task-edit") {
                    showEdit = true
                }
                if ProcessInfo.processInfo.arguments.contains("--watch-screen=task-detail") {
                    WatchPreview.captureReady("task-detail")
                }
            }
            #endif
        }
    }

    private var source: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: WatchDesignMetrics.gap) {
                WatchFactRow(label: "Path", value: task.path)
                WatchFactRow(label: "Line", value: String(task.line))
                if let dueAt = task.dueAt { WatchFactRow(label: "Due instant", value: dueAt) }
                WatchFactRow(label: "Task ID", value: task.id)
                WatchFactRow(label: "Version", value: task.version)
            }
            .padding(.horizontal, WatchDesignMetrics.pagePadding)
            .padding(.bottom, WatchDesignMetrics.pagePadding)
        }
        .background(WatchColor.ground)
        .navigationTitle("Vault source")
        .navigationBarTitleDisplayMode(.inline)
        .watchDismissOnSignOut()
    }

    private func refreshTask() async {
        guard connection.reachable else { return }
        let read = connection.taskRevision
        do {
            // Another task may have moved into this line; the page never changes into it.
            guard let fresh = try await WatchPersonalTaskRead.task(task.id, connection: connection),
                  fresh.text == task.text else {
                failure = "This task is no longer in the open list. Return to Tasks to see the latest."
                return
            }
            task = fresh; revision = read; failure = nil
        } catch {
            guard !Task.isCancelled else { return }
            failure = "The task could not refresh. \(WatchTaskPresentation.failure(error))"
        }
    }

    private func complete() async {
        guard !busy, isCurrent, !task.done, connection.reachable, let revision else { return }
        busy = true; outcome = nil; failure = nil; defer { busy = false }
        let tapped = task
        switch await connection.completeTask(tapped, readAt: revision) {
        case .confirmed?:
            saved(VaultTask(id: tapped.id, text: tapped.text, done: true,
                dueDate: tapped.dueDate, dueTime: tapped.dueTime, dueAt: tapped.dueAt,
                priority: tapped.priority, path: tapped.path, line: tapped.line, heading: tapped.heading,
                version: tapped.version, notes: tapped.notes, timeZone: tapped.timeZone,
                remindAtDue: tapped.remindAtDue, scope: tapped.scope))
            dismiss()
        case .unconfirmed?: outcome = WatchTaskDoneEntry.State.unconfirmed.message
        case .changed?: outcome = WatchTaskDoneEntry.State.changed.message
        case .failed?: outcome = WatchTaskDoneEntry.State.failed.message
        case .queued?, .uncertain?, nil: break
        }
    }
}
