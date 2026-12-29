import Foundation
import JarvisCore
import SwiftUI

/// Tasks and the Today page: the circle that finishes a task and the task page. The list is read from the iPhone in up
/// to three pages at a time and replaced whole on every read. The Today page (`isTodayPage`) puts the next event above
/// today's tasks and adds tasks at the bottom; the full list keeps Today and Upcoming.
struct WatchTasksView: View {
    private enum Tab: Hashable { case today, upcoming }

    /// A completion sent from the list. A retry sends this same request again, with its original id, so the
    /// iPhone can tell it is the same attempt. It is dropped once the task changes underneath it.
    private struct Tick {
        let request: WatchRequest
        let version: String
    }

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
    @State private var ticks: [String: Tick] = [:]
    @State private var completing: Set<String> = []
    @State private var tickFailures: [String: String] = [:]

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
            hasLoaded: hasLoaded, isEmpty: !isTodayPage && tasks.isEmpty && !hasMore, isLoading: loading,
            failure: failure, loadingTitle: "Loading tasks",
            empty: .empty("No open tasks", message: "Add one with the plus button.", icon: .checklist),
            reload: { await load() },
            clear: { clearAll() }
        ) {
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
            if let task = previewDetail { WatchTaskDetailView(task: task, today: taskDay) { replace($0) } }
        }
    }

    private func taskRow(_ task: VaultTask) -> some View {
        let due = WatchTaskPresentation.due(task, today: taskDay)
        let isLate = due.hasPrefix("Overdue")
        return VStack(alignment: .leading, spacing: WatchDesignMetrics.gap) {
            WatchRow {
                HStack(spacing: WatchDesignMetrics.gap) {
                    Button { Task { await complete(task) } } label: {
                        WatchTickCircle(done: completing.contains(task.id))
                            .frame(width: WatchDesignMetrics.pillHeight, height: WatchDesignMetrics.pillHeight)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .disabled(completing.contains(task.id) || !connection.reachable)
                    .accessibilityLabel("Complete \(task.text)")
                    NavigationLink {
                        WatchTaskDetailView(task: task, today: taskDay) { changed in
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
            if let message = tickFailures[task.id] {
                WatchNote(text: message, kind: .critical)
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
        ticks = [:]
        completing = []
        tickFailures = [:]
        previewDetail = nil
        showCreate = false
    }

    private func complete(_ task: VaultTask) async {
        guard !completing.contains(task.id), connection.reachable else { return }
        completing.insert(task.id)
        tickFailures[task.id] = nil
        defer { completing.remove(task.id) }
        do {
            // A stored attempt is only reused for the same version; a changed task is a new attempt.
            let sent: Tick
            if let stored = ticks[task.id], stored.version == task.version { sent = stored } else {
                sent = try Tick(
                    request: .init(action: .completeWatchTask, itemID: task.id, data: WatchCodec.encode(task), flag: true),
                    version: task.version
                )
            }
            ticks[task.id] = sent
            let reply = try await connection.request(sent.request)
            if let detail = reply.taskError { throw detail }
            guard let data = reply.data,
                  let write = try? JSONDecoder().decode(VaultTaskWrite.self, from: data),
                  write.id == task.id, write.path == task.path, write.line == task.line,
                  write.done else { throw WatchTaskMutationFailure.unknown }
            ticks[task.id] = nil
            tasks.removeAll { $0.id == task.id }
            Task { await connection.refresh() }
        } catch {
            if error is CancellationError { return }
            guard !connection.isSignedOut else { return }
            let message = WatchTaskPresentation.failure(error)
            let detail = error as? WatchTaskMutationFailure
            if detail?.code == "task_conflict" || detail?.code == "http_409" {
                ticks[task.id] = nil
                await load()
                if tasks.contains(where: { $0.id == task.id }) { tickFailures[task.id] = message }
            } else {
                tickFailures[task.id] = message + " Tap the circle to try again."
            }
        }
    }

    private func load(more: Bool = false) async {
        guard connection.reachable else { return }
        let read = UUID(); readID = read
        loading = true; failure = nil
        defer { if read == readID { loading = false } }
        do {
            let result = try await WatchPersonalTaskRead.load(connection, starting: more ? taskPages : .init())
            guard read == readID, !Task.isCancelled else { return }
            tasks = result.tasks.filter { !$0.done }
            taskPages = result; hasMore = result.nextOffset != nil
            hasLoaded = true; readAt = Date()
            if let date = result.dayStart, let zone = result.timeZoneID.flatMap(TimeZone.init(identifier:)) {
                var calendar = Calendar.current; calendar.timeZone = zone
                taskDay = JarvisTodayTaskLists.dayKey(date, calendar: calendar)
            }
            ticks = ticks.filter { id, tick in tasks.first { $0.id == id }?.version == tick.version }
            tickFailures = tickFailures.filter { id, _ in ticks[id] != nil }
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
    @State var task: VaultTask
    var today: String? = nil
    var saved: (VaultTask) -> Void
    @EnvironmentObject private var connection: WatchConnection
    @Environment(\.dismiss) private var dismiss
    @State private var showEdit = false
    @State private var busy = false
    @State private var failure: String?
    @State private var needsRefresh = false
    @State private var completion: (version: String, id: UUID)?

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: WatchDesignMetrics.gap) {
                Text(task.text).watchType(.headline).foregroundStyle(WatchColor.ink)
                    .fixedSize(horizontal: false, vertical: true)
                WatchPill(title: busy ? "Saving…" : task.done ? "Completed" : "Mark complete",
                          icon: task.done ? .checkmarkCircleFill : .checkmark, kind: .go,
                          isEnabled: !(busy || task.done || needsRefresh || !connection.reachable)) {
                    Task { await complete() }
                }
                WatchPill(title: "Edit", icon: .pencil, isEnabled: !(busy || needsRefresh)) { showEdit = true }
                if let failure {
                    WatchNote(text: failure, kind: .critical)
                    if needsRefresh {
                        WatchPill(title: "Refresh task", icon: .arrowClockwise, isSmall: true,
                                  isEnabled: !busy && connection.reachable) {
                            Task { await refreshTask() }
                        }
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
        guard !busy, connection.reachable else { return }
        busy = true; defer { busy = false }
        do {
            guard let fresh = try await WatchPersonalTaskRead.task(task.id, connection: connection) else {
                failure = "This task is no longer in the open list. Return to Tasks to see the latest."
                return
            }
            task = fresh; failure = nil; needsRefresh = false
        } catch { failure = "The task could not refresh. \(WatchTaskPresentation.failure(error))" }
    }

    private func complete() async {
        guard !busy, !needsRefresh, !task.done, connection.reachable else { return }
        busy = true; failure = nil; defer { busy = false }
        // A retry of the same version carries the first attempt's request id.
        let attempt = completion?.version == task.version ? completion!.id : UUID()
        completion = (task.version, attempt)
        do {
            let reply = try await connection.request(.init(action: .completeWatchTask,
                itemID: task.id, data: WatchCodec.encode(task), flag: true, id: attempt))
            if let detail = reply.taskError { throw detail }
            guard let data = reply.data,
                  let write = try? JSONDecoder().decode(VaultTaskWrite.self, from: data),
                  write.id == task.id, write.path == task.path, write.line == task.line,
                  write.done else { throw WatchTaskMutationFailure.unknown }
            saved(VaultTask(id: task.id, text: task.text, done: true,
                dueDate: task.dueDate, dueTime: task.dueTime, dueAt: task.dueAt,
                priority: task.priority, path: task.path, line: task.line, heading: task.heading,
                version: write.version, notes: task.notes, timeZone: task.timeZone, remindAtDue: task.remindAtDue, scope: task.scope))
            dismiss()
        } catch {
            failure = WatchTaskPresentation.failure(error)
            needsRefresh = true
            // A rejection is final; only an unknown outcome keeps the id for the retry.
            if (error as? WatchTaskMutationFailure)?.outcomeUnknown == false { completion = nil }
        }
    }
}
