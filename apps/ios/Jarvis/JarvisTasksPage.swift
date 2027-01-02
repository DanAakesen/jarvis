import Foundation
import JarvisCore
import SwiftUI

/// The Tasks page (ScreenPhoneTasks): the list as groups of rows in panels, a task that opens in place, a new task
/// written in plain words, swipe actions, an Undo for delete and the states of the list (loading, empty, offline,
/// failed). The Notes area owns the data and the dock; this page owns what happens inside the list.
struct JarvisTasksPage: View {
    let client: JarvisNotesClient?
    let copy: JarvisNotesCopy
    let list: VaultTaskList?
    let loadError: String?
    let retryUnavailable: Bool
    @Binding var scope: JarvisTaskScopeFilter
    let sort: JarvisTaskSort
    let pinned: [String]
    let onSort: (JarvisTaskSort) -> Void
    let onPin: (VaultTask, Bool) -> Void
    let onChanged: () -> Void
    /// Puts a list the page read itself on screen.
    let onListRead: (VaultTaskList) -> Void
    let onRefresh: () async -> Void
    /// Reads the tasks again if the copy at hand predates that moment or disagrees with a pin change; nil reads only
    /// what pin changes require, however old the copy is.
    let onRevalidate: (Date?) async -> Void
    let onRetry: () -> Void
    let onOpenSource: (VaultTask) -> Void

    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.jarvisShell) private var shell
    @ObservedObject var controller: JarvisTasksController
    let onLeave: () -> Void
    private var openID: String? {
        get { controller.openID }
        nonmutating set { controller.openID = newValue }
    }
    private var draft: JarvisTaskDraft? {
        get { controller.draft }
        nonmutating set { controller.draft = newValue }
    }
    private var isCreating: Bool { controller.isCreating }
    @State private var openSwipe: JarvisOpenSwipeRow?
    @State private var leftAt: Date?
    @State private var editingGroceries = false
    @FocusState private var composing: Bool
    #if DEBUG && targetEnvironment(simulator)
    @State private var fixtureApplied = false
    #endif

    // MARK: Data

    private var context: JarvisTasksContext {
        JarvisTasksContext(client: client, copy: copy, onChanged: onChanged)
    }

    /// The screenshot states change what the page shows without touching the data; they never exist in a release.
    private var fixtureState: String? {
        #if DEBUG && targetEnvironment(simulator)
        let arguments = ProcessInfo.processInfo.arguments
        guard arguments.contains("--ui-test-navigation") else { return nil }
        let prefix = "--screenshot-tasks-state="
        return arguments.first { $0.hasPrefix(prefix) }.map { String($0.dropFirst(prefix.count)) }
        #else
        return nil
        #endif
    }

    /// The tasks on screen, or nil while nothing has loaded.
    private var shownItems: [VaultTask]? {
        switch fixtureState {
        case "loading": return nil
        case "empty": return list.map { _ in [] }
        default: return list?.items
        }
    }

    private var shownError: String? {
        switch fixtureState {
        case "offline": return copy.offline
        case "failed": return copy.unavailable
        case "loading", "empty": return nil
        default: return loadError
        }
    }

    private static let newTaskAnchor = "new-task"

    private var today: String { list?.today ?? JarvisTaskFormat.dateString(Date()) }

    private var sections: [JarvisTaskSection] {
        guard let shownItems else { return [] }
        let visible = shownItems.filter { !controller.hidden.contains($0.id) }
        return JarvisNotesLogic.taskSections(visible, today: today, sort: sort, scope: scope, pinned: pinned)
    }

    // MARK: Body

    var body: some View {
        let sections = self.sections
        // The plus and the toast float over the list, as on Notes: rows run on under them and under the floating bar
        // with the page's bottom fade. The list's end leaves room for the plus, so the last row scrolls clear of it.
        // (A row of their own under the list ended the scroll view at a hard edge high above the bar, build 188.)
        VStack(spacing: 0) {
            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: JarvisTaskMetrics.inset) {
                        filterRow
                        notices
                        // The shared Apple list is personal and stays apart from the Vault tasks.
                        if scope != .work {
                            JarvisGrocerySection(groceries: .shared) { editingGroceries = $0 }.jarvisTypeBoundary()
                        }
                        if draft != nil { newTaskGroup.id(Self.newTaskAnchor) }
                        content(sections)
                    }
                    .padding(.horizontal, JarvisTaskMetrics.pageGutter)
                    // While the call dock is shown, its room already ends the rows above the floating add button.
                    .padding(.bottom, showsFloating && shell?.callDockTop == nil
                        ? JarvisTaskMetrics.touch + JarvisTaskMetrics.inset * 2 : 0)
                    .environment(\.jarvisOpenSwipeRow, $openSwipe)
                }
                .jarvisDockArea()
                .jarvisRememberScroll(controller.scroll, key: scope.rawValue, ready: list != nil)
                .overlay(alignment: .bottom) {
                    if showsFloating { floating }
                }
                .scrollDismissesKeyboard(.interactively)
                .refreshable {
                    await onRefresh()
                    await JarvisGroceryCoordinator.shared.resume()
                }
                // The keyboard takes room from the list, so the new card is brought to the top of what is left.
                .onChange(of: composing) { _, isComposing in
                    if isComposing, draft != nil { proxy.scrollTo(Self.newTaskAnchor, anchor: .top) }
                }
                .onChange(of: draft != nil) { _, hasDraft in
                    if hasDraft { proxy.scrollTo(Self.newTaskAnchor, anchor: .top) }
                }
            }
            if draft != nil, composing {
                JarvisTaskKeyboardBar(
                    draft: draftBinding, today: today, copy: copy, isSaving: isCreating,
                    isUnconfirmed: controller.createUnconfirmed, onAdd: submit
                )
            }
        }
        .onChange(of: controller.listRevision) { onChanged() }
        .onChange(of: list?.items.map(\.id), initial: true) { _, ids in
            guard let ids else { return }
            controller.prune(keeping: Set(ids))
            if let id = openID, !ids.contains(id) { openID = nil }
        }
        .onChange(of: scenePhase) { _, phase in
            // A complete or delete that is still waiting for its Undo is sent before the app can be closed.
            if phase == .background {
                controller.flushPendingForBackground()
                leftAt = Date()
            }
            // Another device may have changed tasks and pins while the app was away.
            if phase == .active, let since = leftAt {
                leftAt = nil
                Task { await onRevalidate(since) }
            }
        }
        // Also after an unchanged sync, so a required read that failed is retried while the page is open.
        .onReceive(NotificationCenter.default.publisher(for: .jarvisNotePreferencesSynced)) { _ in
            if JarvisSharedNotes.shared.taskPinChanges.readNeeded(for: list?.items) != nil {
                Task { await onRevalidate(nil) }
            }
        }
        .onDisappear {
            onLeave()
            controller.flushPending()
        }
        .task {
            await JarvisGroceryCoordinator.shared.reload()
            await JarvisGroceryCoordinator.shared.resume()
        }
        .accessibilityIdentifier("notes.tasks.list")
        #if DEBUG && targetEnvironment(simulator)
        .task(id: list?.items.isEmpty == false) { await applyFixture() }
        #endif
    }

    private var draftBinding: Binding<JarvisTaskDraft> {
        Binding(get: { draft ?? JarvisTaskDraft(scope: .work) }, set: { draft = $0 })
    }

    // MARK: Filters and notices

    private var filterRow: some View {
        HStack(spacing: JarvisTaskMetrics.gapSmall) {
            filterChip(copy.all, .all)
            filterChip(copy.work, .work)
            filterChip(copy.personal, .personal)
            Spacer(minLength: JarvisTaskMetrics.gap)
            JarvisChip(
                title: sort == .due ? copy[.sortByDate] : copy[.sortByPriority], identifier: "notes.tasks.sort"
            ) { onSort(sort == .due ? .priority : .due) }
        }
    }

    private func filterChip(_ title: String, _ value: JarvisTaskScopeFilter) -> some View {
        JarvisChip(title: title, isOn: scope == value, identifier: "notes.tasks.scope.\(value.rawValue)") {
            scope = value
        }
    }

    private var isStale: Bool { shownError != nil && shownItems != nil }

    @ViewBuilder private var notices: some View {
        let retryTitle: String? = retryUnavailable ? nil : copy.retry
        let retry: (() -> Void)? = retryUnavailable ? nil : { onRetry() }
        if let message = shownError {
            if message == copy.offline {
                JarvisStatusBanner(
                    systemImage: JarvisTaskMetrics.offline, title: message, message: staleText,
                    actionTitle: retryTitle, action: retry
                )
            } else {
                JarvisFailureNotice(title: message, message: staleText, actionTitle: retryTitle, action: retry)
            }
        }
        if let text = controller.errorText {
            JarvisStatusBanner(
                systemImage: JarvisTaskMetrics.problem, title: text, isBad: true,
                actionTitle: copy.ok, action: controller.dismissError
            )
        }
    }

    /// "As of 09:41" when the list on screen was read earlier than now; nil when the time cannot be read.
    private var staleText: String? {
        guard let readAt = list?.readAt else { return nil }
        let plain = ISO8601DateFormatter()
        let fractional = ISO8601DateFormatter()
        fractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        guard let date = plain.date(from: readAt) ?? fractional.date(from: readAt) else { return nil }
        let formatter = DateFormatter()
        formatter.locale = copy.language.locale
        formatter.setLocalizedDateFormatFromTemplate("HHmm")
        return copy.asOf(formatter.string(from: date))
    }

    // MARK: List

    @ViewBuilder private func content(_ sections: [JarvisTaskSection]) -> some View {
        if shownItems == nil {
            if shownError == nil { loading }
        } else if sections.isEmpty {
            if draft == nil {
                JarvisPanel(isFlush: true) {
                    JarvisEmptyState(
                        title: copy.emptyTasks, message: copy[.emptyTasksHint], actionTitle: copy.newTask,
                        actionImage: JarvisTaskMetrics.plus, action: startDraft
                    )
                }
                .accessibilityIdentifier("notes.tasks.empty")
            }
        } else {
            LazyVStack(alignment: .leading, spacing: JarvisTaskMetrics.inset) {
                ForEach(sections) { section in
                    group(section)
                }
            }
            .jarvisStale(isStale)
        }
    }

    private var loading: some View {
        VStack(alignment: .leading, spacing: JarvisTaskMetrics.gap) {
            JarvisSkeletonLine(width: JarvisTaskMetrics.skeletonShort)
            JarvisPanel(isFlush: true) {
                ForEach(0..<JarvisTaskMetrics.skeletonRows, id: \.self) { index in
                    if index > 0 { JarvisDivider() }
                    VStack(alignment: .leading, spacing: JarvisTaskMetrics.gapSmall) {
                        JarvisSkeletonLine(width: JarvisTaskMetrics.skeletonLong)
                        JarvisSkeletonLine(width: JarvisTaskMetrics.skeletonShort)
                    }
                    .padding(.horizontal, JarvisTaskMetrics.inset)
                    .frame(minHeight: JarvisTaskMetrics.rowHeight, alignment: .leading)
                }
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(copy.loading)
    }

    private func group(_ section: JarvisTaskSection) -> some View {
        VStack(alignment: .leading, spacing: JarvisTaskMetrics.gapSmall) {
            JarvisGroupHeading(title: title(for: section.kind), count: section.tasks.count, isLate: section.kind == .overdue)
                .accessibilityIdentifier("notes.task.group.\(section.kind.rawValue)")
            JarvisPanel(isFlush: true) {
                ForEach(section.tasks) { task in
                    VStack(spacing: 0) {
                        if task.id != section.tasks.first?.id { JarvisDivider() }
                        row(task, isLate: section.kind == .overdue)
                    }
                }
            }
        }
    }

    private func title(for kind: JarvisTaskSection.Kind) -> String {
        switch kind {
        case .pinned: copy.pinned
        case .overdue: copy.overdue
        case .today: copy.today
        case .upcoming: copy.upcoming
        case .noDate: copy.noDate
        case .high: copy.priorityHigh
        case .medium: copy.priorityMedium
        case .normal: copy.priorityNormal
        }
    }

    @ViewBuilder private func row(_ task: VaultTask, isLate: Bool) -> some View {
        let locked = controller.isLocked(task)
        if openID == task.id {
            JarvisTaskInlineEditor(
                task: task, today: today, copy: copy, isLocked: locked,
                onSave: { change in
                    Task {
                        await controller.edit(task, text: change.text, due: change.due, time: change.time,
                                              priority: change.priority, scope: change.scope, context)
                    }
                },
                onComplete: {
                    close()
                    controller.requestComplete(task, title: JarvisTaskTitle.plain(task.text), context)
                },
                onDelete: {
                    close()
                    controller.requestDelete(task, title: JarvisTaskTitle.plain(task.text), context)
                },
                onOpenSource: { onOpenSource(task) },
                onClose: close
            )
            .id(task.id)
        } else {
            let isPinned = pinned.contains(task.pinKey)
            let pinTitle = isPinned ? copy.unpinTask : copy.pinTask
            JarvisTaskListRow(
                task: task,
                detail: JarvisTaskFormat.scope(task.scope, copy: copy),
                meta: JarvisTaskMeta.text(for: task, today: today, language: copy.language),
                isLate: isLate, isLocked: locked, completeLabel: copy.complete,
                identifier: "notes.task.row.\(task.id)",
                onToggle: { controller.requestComplete(task, title: JarvisTaskTitle.plain(task.text), context) },
                onOpen: { open(task) },
                pin: JarvisTaskPinControl(
                    isPinned: isPinned, title: pinTitle, identifier: "notes.task.row.\(task.id).pin",
                    isDisabled: locked
                ) { onPin(task, !isPinned) }
            )
            .jarvisTaskSwipe(leading: leadingActions(task), trailing: trailingActions(task), isEnabled: !locked)
            .contextMenu {
                Button(pinTitle, systemImage: isPinned ? JarvisTaskMetrics.unpin : JarvisTaskMetrics.pin) {
                    onPin(task, !isPinned)
                }
                Button(copy.openNote, systemImage: JarvisTaskMetrics.sourceIcon) { onOpenSource(task) }
            }
        }
    }

    // MARK: Swipe actions

    private func trailingActions(_ task: VaultTask) -> [JarvisTaskSwipeAction] {
        [JarvisTaskSwipeAction(
            id: "notes.task.\(task.id).done", title: copy.done, systemImage: JarvisTaskMetrics.check, tone: .positive
        ) {
            controller.requestComplete(task, title: JarvisTaskTitle.plain(task.text), context)
        }]
    }

    /// From the edge in: Delete (a full swipe does it), Priority, Tomorrow.
    private func leadingActions(_ task: VaultTask) -> [JarvisTaskSwipeAction] {
        [
            JarvisTaskSwipeAction(
                id: "notes.task.\(task.id).delete", title: copy[.delete], systemImage: JarvisTaskMetrics.trash,
                tone: .critical
            ) {
                controller.requestDelete(task, title: JarvisTaskTitle.plain(task.text), context)
            },
            JarvisTaskSwipeAction(
                id: "notes.task.\(task.id).priority", title: copy.priority, systemImage: JarvisTaskMetrics.priorityIcon
            ) {
                Task {
                    await controller.edit(task, text: task.text, due: task.dueDate, time: task.dueTime,
                                          priority: Self.next(task.priority), scope: nil, context)
                }
            },
            JarvisTaskSwipeAction(
                id: "notes.task.\(task.id).tomorrow", title: copy[.tomorrow], systemImage: JarvisTaskMetrics.tomorrowIcon
            ) {
                Task {
                    await controller.edit(task, text: task.text, due: JarvisTaskDates.tomorrow(of: today), time: task.dueTime,
                                          priority: task.priority, scope: nil, context)
                }
            },
        ]
    }
    private static func next(_ priority: VaultTask.Priority) -> VaultTask.Priority {
        switch priority {
        case .normal: .medium
        case .medium: .high
        case .high: .normal
        }
    }

    // MARK: Open and new

    private func animate(_ changes: () -> Void) {
        JarvisMotion.animate(.snappy, profileScale: theme.motion.scale, reduceMotion: reduceMotion, changes: changes)
    }

    private func open(_ task: VaultTask) {
        openSwipe = nil
        animate { openID = task.id }
    }

    private func close() {
        animate { openID = nil }
    }

    private func startDraft() {
        close()
        controller.resetCreate()
        animate { draft = JarvisTaskDraft(scope: scope == .personal ? .personal : .work) }
        Task { @MainActor in composing = true }
    }

    private func cancelDraft() {
        controller.resetCreate()
        composing = false
        animate { draft = nil }
    }

    private func submit() {
        guard var value = draft else { return }
        // Return on an empty or too short title leaves the card and its keyboard bar as they are.
        guard !isCreating, value.isValid(today: today), !controller.createUnconfirmed else { return }
        value.sentOn = value.sentOn ?? today
        draft = value
        let result = value.resolved(today: today)
        Task {
            let created = await controller.create(
                text: result.title, scope: result.scope, due: result.due, time: result.time,
                priority: result.priority == .normal ? nil : result.priority, context
            )
            if created { cancelDraft() }
        }
    }

    @ViewBuilder private var newTaskGroup: some View {
        VStack(alignment: .leading, spacing: JarvisTaskMetrics.gapSmall) {
            JarvisGroupHeading(title: copy.newTask)
            if controller.createUnconfirmed { unconfirmedNotice }
            JarvisPanel(isFlush: true) {
                JarvisTaskNewCard(
                    draft: draftBinding, today: today, copy: copy, isSaving: isCreating, focus: $composing,
                    onSubmit: submit, onCancel: cancelDraft
                )
            }
        }
    }

    /// The way out of an unclear Add: look at a freshly read list first, then choose to send it once more.
    private var unconfirmedNotice: some View {
        let canAdd = controller.add.canAddAgain(showing: list, filter: scope)
        let isChecking = controller.add.isChecking
        let hint: JarvisNotesLocalizationKey = list?.truncated == true ? .addListPartial : .addUnconfirmedHint
        return JarvisStatusBanner(
            systemImage: JarvisTaskMetrics.problem,
            title: copy[canAdd ? .addCheckedTitle : isChecking ? .addChecking : .addUnconfirmedTitle],
            message: canAdd ? copy[.addCheckedHint] : controller.checkFailure ?? copy[hint],
            actionTitle: isChecking ? nil : copy[canAdd ? .addAgain : .checkList],
            action: {
                guard canAdd else { return checkList() }
                guard draft?.isValid(today: today) == true else { return }
                controller.allowAnotherAdd(showing: list, filter: scope)
                submit()
            }
        )
        .accessibilityIdentifier("notes.task.new.unconfirmed")
    }

    /// The task may be a Work or a Personal one, so the fresh list is shown with both and without the keyboard.
    private func checkList() {
        Task {
            await controller.checkAdd(context) { fresh in
                scope = .all
                composing = false
                onListRead(fresh)
            }
        }
    }

    // MARK: Floating layer

    private var showsFloating: Bool {
        controller.toast != nil || (draft == nil && openID == nil && !editingGroceries)
    }

    @ViewBuilder private var floating: some View {
        HStack(alignment: .bottom, spacing: JarvisTaskMetrics.gap) {
            if let toast = controller.toast {
                toastView(toast).jarvisDockRaised()
            } else {
                Spacer(minLength: 0)
            }
            if draft == nil, openID == nil, !editingGroceries {
                addButton.jarvisScreenPanel()
            }
        }
        .padding(.horizontal, JarvisTaskMetrics.pageGutter)
        .padding(.bottom, JarvisTaskMetrics.inset)
    }

    private func toastView(_ toast: JarvisTasksController.Toast) -> some View {
        let actionTitle: String? = toast.canUndo ? copy.undo : nil
        let action: (() -> Void)? = toast.canUndo ? { controller.undo() } : nil
        return JarvisToast(text: toast.text, systemImage: toast.systemImage, actionTitle: actionTitle, action: action)
            .transition(.opacity)
    }

    /// The shared floating plus, the same as on Notes, Factory and Calendar.
    private var addButton: some View {
        JarvisIconButton(
            title: copy.newTask, systemImage: JarvisTaskMetrics.plus, identifier: "notes.tasks.add",
            isPrimary: true, isFloating: true, action: startDraft
        )
    }


    // MARK: Screenshot fixture

    #if DEBUG && targetEnvironment(simulator)
    /// `--screenshot-tasks-state=open|new|undo` opens the first task, starts a draft or shows the Undo toast once the list has loaded.
    private func applyFixture() async {
        guard !fixtureApplied, list?.items.isEmpty == false, let state = fixtureState else { return }
        fixtureApplied = true
        try? await Task.sleep(for: .seconds(1))
        switch state {
        case "open":
            if let first = sections.first?.tasks.first { openID = first.id }
        case "new":
            var value = JarvisTaskDraft(scope: .work)
            value.text = "Book dentist friday 9:30 #personal"
            draft = value
            composing = true
        case "undo":
            if let task = (sections.dropFirst().first ?? sections.first)?.tasks.first {
                controller.showFixtureDeleted(id: task.id, title: JarvisTaskTitle.plain(task.text), copy: copy)
            }
        default: break
        }
    }
    #endif
}
