import Foundation
import JarvisCore
import SwiftUI

enum JarvisTaskFormat {
    private static func formatter(_ format: String) -> DateFormatter {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = .current
        formatter.dateFormat = format
        return formatter
    }

    static func dateString(_ value: Date) -> String { formatter("yyyy-MM-dd").string(from: value) }
    static func timeString(_ value: Date) -> String { formatter("HH:mm").string(from: value) }
    static func date(_ value: String?) -> Date? { value.flatMap { formatter("yyyy-MM-dd").date(from: $0) } }
    static func time(_ value: String?) -> Date? { value.flatMap { formatter("HH:mm").date(from: $0) } }

    /// "Sun 15 Nov 2026" style day with the time when there is one; nil for a task without a date.
    static func due(date: String?, time: String?, today: String, language: JarvisAppLanguage) -> String? {
        let timeText = time.map { JarvisNotesLocalization.formattedDueTime($0, language: language) }
        guard let day = date else { return nil }
        if day == today { return timeText.map { "\(JarvisNotesLocalization.string(.today, language: language)) \($0)" } ?? JarvisNotesLocalization.string(.today, language: language) }
        let input = DateFormatter()
        input.locale = Locale(identifier: "en_US_POSIX")
        input.calendar = Calendar(identifier: .gregorian)
        input.timeZone = TimeZone(secondsFromGMT: 0)
        input.dateFormat = "yyyy-MM-dd"
        let text: String
        if let parsed = input.date(from: day) {
            let output = DateFormatter()
            output.locale = language.locale
            output.calendar = input.calendar
            output.timeZone = input.timeZone
            output.setLocalizedDateFormatFromTemplate(day.prefix(4) == today.prefix(4) ? "EEE d MMM" : "EEE d MMM yyyy")
            text = output.string(from: parsed)
        } else {
            text = day
        }
        return [text, timeText].compactMap { $0 }.joined(separator: ", ")
    }

    static func priority(_ value: VaultTask.Priority, copy: JarvisNotesCopy) -> String {
        switch value {
        case .high: copy.priorityHigh
        case .medium: copy.priorityMedium
        case .normal: copy.priorityNormal
        }
    }

    static func scope(_ value: VaultTaskScope, copy: JarvisNotesCopy) -> String {
        value == .work ? copy.work : copy.personal
    }

    static func sourceName(_ task: VaultTask) -> String { JarvisNoteTitle.fileTitle(path: task.path) }
}

/// A task row for the Tasks page and search: the open circle completes, the rest opens the task.
struct JarvisTaskRowContent: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    let task: VaultTask
    let copy: JarvisNotesCopy
    let today: String
    var isPinned = false
    var isBusy = false
    let onComplete: () -> Void

    private var due: String? { JarvisTaskFormat.due(date: task.dueDate, time: task.dueTime, today: today, language: copy.language) }
    private var overdue: Bool { task.dueDate.map { $0 < today } ?? false }

    var body: some View {
        HStack(alignment: .center, spacing: 4) {
            JarvisTaskRing(
                title: task.done ? copy.completed : copy.complete, isDone: task.done, isBusy: isBusy,
                identifier: "notes.task.ring.\(task.id)", action: task.done ? nil : onComplete
            )
            JarvisThemeVStack(alignment: .leading, spacing: .xSmall) {
                Text(JarvisTaskTitle.formatted(task.text))
                    .font(JarvisFont.font(.body))
                    .foregroundStyle(JarvisTextTone.primary.style)
                    .lineLimit(dynamicTypeSize.isAccessibilitySize ? nil : 2)
                    .fixedSize(horizontal: false, vertical: true)
                if dynamicTypeSize.isAccessibilitySize {
                    source
                    dueLabel
                } else {
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        source
                        Spacer(minLength: 8)
                        dueLabel
                    }
                }
                if task.priority != .normal {
                    Label(JarvisTaskFormat.priority(task.priority, copy: copy), systemImage: "flag")
                        .font(JarvisFont.font(.bodySmall))
                    .foregroundStyle(task.priority == .high ? JarvisStatusRole.highPriority.color : JarvisPalette.shared.primaryColor)
                }
            }
            .jarvisPadding(.vertical, .listRowVertical)
            if isPinned {
                JarvisIcon(.pinFill).foregroundStyle(JarvisTextTone.secondary.style).accessibilityHidden(true)
            }
        }
        .jarvisPadding(.leading, .xSmall)
        .jarvisPadding(.trailing, .large)
        .frame(maxWidth: .infinity, minHeight: JarvisNotesMetrics.rowMinimumHeight, alignment: .leading)
        .contentShape(Rectangle())
    }

    private var source: some View {
        Label(JarvisTaskFormat.sourceName(task), systemImage: JarvisTaskMetrics.sourceIcon)
            .font(JarvisFont.font(.bodySmall))
            .foregroundStyle(JarvisTextTone.secondary.style)
            .lineLimit(1)
    }

    @ViewBuilder
    private var dueLabel: some View {
        if let due {
            Text(due)
                .font(JarvisFont.font(.bodySmall))
                        .foregroundStyle(overdue ? JarvisStatusRole.overdue.color : Color.secondary)
        }
    }
}

/// Task detail: one completion circle, title, source note, date, priority, scope and any task notes. Completing or
/// reopening is separate from editing and deleting, and a failure shows beside the circle it belongs to.
struct JarvisTaskDetailSheet: View {
    let today: String
    let copy: JarvisNotesCopy
    let client: JarvisNotesClient?
    let onOpenSource: ((String) -> Void)?
    let onChanged: () -> Void
    let onClose: () -> Void

    @State private var task: VaultTask
    @State private var completing = false
    @State private var deleting = false
    @State private var error: String?
    @State private var title: String
    @State private var due: String?
    @State private var time: String?
    @State private var priority: VaultTask.Priority
    @State private var scope: VaultTaskScope
    @State private var scopeExpanded = false
    @State private var saving = false
    @State private var needsReload = false
    @State private var discardPresented = false
    @State private var scheduleExpanded = false
    @FocusState private var titleFocused: Bool
    @State private var deletePresented = false

    init(
        task: VaultTask, today: String, copy: JarvisNotesCopy, client: JarvisNotesClient?,
        onOpenSource: ((String) -> Void)?, onChanged: @escaping () -> Void, onClose: @escaping () -> Void
    ) {
        self.today = today
        self.copy = copy
        self.client = client
        self.onOpenSource = onOpenSource
        self.onChanged = onChanged
        self.onClose = onClose
        _task = State(initialValue: task)
        _title = State(initialValue: JarvisTaskTitle.plain(task.text))
        _due = State(initialValue: task.dueDate)
        _time = State(initialValue: task.dueTime)
        _priority = State(initialValue: task.priority)
        _scope = State(initialValue: task.scope)
    }

    private var busy: Bool { completing || deleting || saving }
    private var editable: Bool { client != nil && !task.done && !needsReload }
    private var editedTitle: String {
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed == JarvisTaskTitle.plain(task.text) ? task.text : trimmed
    }
    private var dirty: Bool { editedTitle != task.text || due != task.dueDate || time != task.dueTime || priority != task.priority || scope != task.scope }
    private var validTitle: Bool { (1...400).contains(title.trimmingCharacters(in: .whitespacesAndNewlines).unicodeScalars.count) }

    var body: some View {
        JarvisThemeVStack(alignment: .leading, spacing: .medium) {
            HStack {
                Text(copy[.taskTitle]).font(JarvisFont.font(.title, weight: .semibold)).accessibilityAddTraits(.isHeader)
                Spacer()
                JarvisMenuButton(title: copy[.more], systemImage: "ellipsis", identifier: "task.more", isDisabled: busy || dirty || needsReload || client == nil) {
                    Button(role: .destructive) { deletePresented = true } label: {
                        Label(copy[.deleteTask], systemImage: "trash")
                    }
                }
                JarvisSheetCloseButton(title: copy[.close], isDisabled: busy) {
                    if dirty { discardPresented = true } else { onClose() }
                }
                if dirty {
                    JarvisSheetConfirmButton(title: copy.save, isWorking: saving, isDisabled: busy || !editable || !validTitle) {
                        Task { await saveChanges() }
                    }
                }
            }
            ScrollView {
                JarvisThemeVStack(alignment: .leading, spacing: .medium) {
                    HStack(alignment: .top, spacing: 4) {
                        JarvisTaskRing(
                            title: task.done ? copy[.reopen] : copy.complete, isDone: task.done, isBusy: completing,
                            isDisabled: client == nil || busy || dirty || needsReload, diameter: 30, identifier: "task.ring"
                        ) { Task { await toggleDone() } }
                        Group {
                            if editable {
                                TextField(copy.titleField, text: $title, axis: .vertical)
                                    .focused($titleFocused)
                                    .disabled(busy)
                            } else {
                                Text(needsReload ? title : JarvisTaskTitle.plain(task.text))
                            }
                        }
                        .font(JarvisFont.font(.title))
                        .jarvisPadding(.top, .compact)
                        .fixedSize(horizontal: false, vertical: true)
                        .accessibilityIdentifier("task.title")
                    }
                    if let error {
                        Text(error).font(JarvisFont.font(.bodySmall)).foregroundStyle(JarvisStatusRole.failure.color).accessibilityIdentifier("task.error")
                    }
                    JarvisRowGroup {
                        JarvisDetailRow(
                            title: copy[.sourceNote],
                            subtitle: [JarvisTaskFormat.sourceName(task), task.path.contains("/") ? JarvisNoteTitle.location(path: task.path) : (task.heading ?? "")]
                                .filter { !$0.isEmpty }.joined(separator: "\n"),
                            systemImage: JarvisTaskMetrics.sourceIcon, identifier: "task.source", isDisabled: busy || dirty,
                            action: onOpenSource.map { open in { open(task.path) } }
                        )
                        Divider().jarvisPadding(.leading, .large)
                        JarvisDetailRow(
                            title: copy.dueDate,
                            value: JarvisTaskFormat.due(date: due, time: time, today: today, language: copy.language) ?? copy.noDate,
                            systemImage: "calendar", identifier: "task.due", isDisabled: busy,
                            action: editable ? { titleFocused = false; scheduleExpanded.toggle() } : nil
                        )
                        if scheduleExpanded && editable { scheduleFields.disabled(busy) }
                        Divider().jarvisPadding(.leading, .large)
                        if editable {
                            Menu {
                                ForEach([VaultTask.Priority.normal, .medium, .high], id: \.rawValue) { value in
                                    Button { priority = value } label: {
                                        if priority == value { Label(JarvisTaskFormat.priority(value, copy: copy), systemImage: "checkmark") }
                                        else { Text(JarvisTaskFormat.priority(value, copy: copy)) }
                                    }
                                }
                            } label: { priorityRow }
                            .buttonStyle(.plain)
                            .disabled(busy)
                        } else { priorityRow }
                        Divider().jarvisPadding(.leading, .large)
                        JarvisDetailRow(
                            title: copy.scope, value: JarvisTaskFormat.scope(scope, copy: copy),
                            systemImage: "folder", identifier: "task.scope", isDisabled: busy,
                            action: editable ? { titleFocused = false; scopeExpanded.toggle() } : nil
                        )
                        if scopeExpanded && editable {
                            ForEach([VaultTaskScope.personal, .work], id: \.rawValue) { value in
                                Divider().jarvisPadding(.leading, .large)
                                JarvisChoiceRow(
                                    title: JarvisTaskFormat.scope(value, copy: copy),
                                    systemImage: value == .work ? "briefcase" : "person",
                                    isSelected: scope == value, identifier: "task.scope.\(value.rawValue)"
                                ) {
                                    scope = value
                                    scopeExpanded = false
                                }
                                .disabled(busy)
                            }
                        }
                    }
                    if let notes = task.notes, !notes.isEmpty {
                        Text(notes)
                            .font(JarvisFont.font(.body))
                            .jarvisPadding(.medium)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .jarvisGlassSurface(cornerRadius: JarvisSwiftUITheme.baseline.radius.surface)
                            .accessibilityIdentifier("task.notes")
                    }
                }
            }

        }
        .jarvisPadding(.large)
        .jarvisAmbientBackground()
        .jarvisSheetChrome(detents: [.medium, .large], dragIndicator: .visible)
        .interactiveDismissDisabled(busy || dirty)
        .accessibilityIdentifier("task.detail")
        // More and Close sit at the top of the sheet; their choices open at the bottom edge, within reach (build 188).
        .jarvisBottomChoice { anchor in
            anchor
                .confirmationDialog(copy.discardTitle, isPresented: $discardPresented, titleVisibility: .visible) {
                    Button(copy.discard, role: .destructive, action: onClose)
                    Button(copy[.keepEditing], role: .cancel) {}
                }
                .confirmationDialog(copy[.deleteTaskTitle], isPresented: $deletePresented, titleVisibility: .visible) {
                    Button(copy[.deleteTask], role: .destructive) { Task { await delete() } }
                    Button(copy.cancel, role: .cancel) {}
                } message: {
                    Text(copy[.deleteTaskMessage])
                }
        }
    }

    private var priorityRow: some View {
        JarvisDetailRow(title: copy.priority, value: JarvisTaskFormat.priority(priority, copy: copy),
                        systemImage: "flag", identifier: "task.priority")
    }

    private var scheduleFields: some View {
        JarvisThemeVStack(alignment: .leading, spacing: .medium) {
            Toggle(copy.dueDate, isOn: Binding(get: { due != nil }, set: { enabled in
                due = enabled ? (due ?? todayDate) : nil
                if !enabled { time = nil }
            }))
            if due != nil {
                DatePicker(copy.dueDate, selection: Binding(
                    get: { JarvisTaskFormat.date(due) ?? Date() }, set: { due = JarvisTaskFormat.dateString($0) }
                ), displayedComponents: .date)
                Toggle(copy[.time], isOn: Binding(get: { time != nil }, set: {
                    time = $0 ? JarvisTaskFormat.timeString(Date()) : nil
                }))
                if time != nil {
                    DatePicker(copy.dueTime, selection: Binding(
                        get: { JarvisTaskFormat.time(time) ?? Date() }, set: { time = JarvisTaskFormat.timeString($0) }
                    ), displayedComponents: .hourAndMinute)
                    if priority == .high { Text(copy[.reminderAutoHint]).font(JarvisFont.font(.bodySmall)).foregroundStyle(JarvisTextTone.secondary.style) }
                }
            }
        }
        .jarvisPadding(.horizontal, .large)
        .jarvisPadding(.bottom, .medium)
    }

    private var todayDate: String { today.isEmpty ? JarvisTaskFormat.dateString(Date()) : today }

    @MainActor
    private func saveChanges() async {
        guard let client, editable, dirty, validTitle, !busy else { return }
        titleFocused = false
        saving = true
        error = nil
        defer { saving = false }
        do {
            let write = try await client.editTask(task, text: editedTitle, due: due, time: time, priority: priority,
                                          scope: scope == task.scope ? nil : scope)
            await JarvisSharedNotes.shared.change(.init(.replaceTask, from: task.pinKey, to: "\(write.path)#\(write.version)"), client: client)
            await JarvisAppCache.invalidateAll(.tasks)
            onChanged()
            onClose()
        } catch {
            if let issue = error as? JarvisNotesClientError {
                switch issue {
                case .taskConflict: needsReload = true; self.error = copy.taskChanged
                case .writeOutcomeUnknown: needsReload = true; self.error = copy.unknownWrite
                default: self.error = Self.message(error, copy: copy, fallback: copy[.saveFailed])
                }
                if needsReload { await JarvisAppCache.invalidateAll(.tasks); onChanged() }
            } else {
                self.error = Self.message(error, copy: copy, fallback: copy[.saveFailed])
            }
        }
    }

    @MainActor
    private func toggleDone() async {
        guard let client, !busy else { return }
        completing = true
        error = nil
        defer { completing = false }
        do {
            let write = try await client.setTaskDone(task, done: !task.done)
            await JarvisSharedNotes.shared.change(.init(.unpinTask, id: task.pinKey), client: client)
            task = VaultTask(
                id: task.id, text: task.text, done: write.done, dueDate: task.dueDate, dueTime: task.dueTime,
                dueAt: task.dueAt, priority: task.priority, path: task.path, line: task.line, heading: task.heading,
                version: write.version, notes: task.notes, timeZone: task.timeZone, remindAtDue: task.remindAtDue, scope: task.scope
            )
            await JarvisAppCache.invalidateAll(.tasks)
            onChanged()
        } catch {
            self.error = Self.message(error, copy: copy, fallback: copy[.taskCompleteFailed])
        }
    }

    @MainActor
    private func delete() async {
        guard let client, !busy else { return }
        deleting = true
        error = nil
        defer { deleting = false }
        do {
            try await client.deleteTask(task)
            await JarvisSharedNotes.shared.change(.init(.unpinTask, id: task.pinKey), client: client)
            await JarvisAppCache.invalidateAll(.tasks)
            onChanged()
            onClose()
        } catch {
            self.error = Self.message(error, copy: copy, fallback: copy[.deleteFailed])
        }
    }

    static func message(_ error: Error, copy: JarvisNotesCopy, fallback: String) -> String {
        if let error = error as? JarvisNotesClientError {
            switch error {
            case .taskConflict: return copy[.deleteChanged]
            case .writeOutcomeUnknown: return copy.unknownWrite
            default: return fallback
            }
        }
        if let error = error as? JarvisClientError {
            switch error {
            case .signInRequired: return copy.signIn
            case .notOwner: return copy.notOwner
            default: return fallback
            }
        }
        return fallback
    }
}

/// New-task composer. Existing tasks edit directly on their detail sheet.
struct JarvisTaskEditorSheet: View {
    private enum Problem: Equatable {
        case changed, unknown, failed(String)
    }

    let client: JarvisNotesClient
    let copy: JarvisNotesCopy
    let onSaved: (VaultTaskWrite) -> Void

    @Environment(\.dismiss) private var dismiss
    @FocusState private var titleFocused: Bool
    @State private var title: String
    @State private var scope: VaultTaskScope
    @State private var priority: VaultTask.Priority
    @State private var dueDateEnabled: Bool
    @State private var dueTimeEnabled: Bool
    @State private var dueDate: Date
    @State private var dueTime: Date
    @State private var saving = false
    @State private var problem: Problem?
    @State private var scheduleOpen = false
    @State private var optionsOpen = false
    @State private var discardPresented = false

    init(client: JarvisNotesClient, copy: JarvisNotesCopy, scope: VaultTaskScope, onSaved: @escaping (VaultTaskWrite) -> Void) {
        self.client = client
        self.copy = copy
        self.onSaved = onSaved
        _title = State(initialValue: "")
        _scope = State(initialValue: scope)
        _priority = State(initialValue: .normal)
        _dueDateEnabled = State(initialValue: false)
        _dueTimeEnabled = State(initialValue: false)
        _dueDate = State(initialValue: Date())
        _dueTime = State(initialValue: Date())
    }

    private var trimmed: String { title.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var validTitle: Bool { (2...400).contains(trimmed.unicodeScalars.count) }

    private var editedDue: String? { dueDateEnabled ? JarvisTaskFormat.dateString(dueDate) : nil }
    private var editedTime: String? { dueDateEnabled && dueTimeEnabled ? JarvisTaskFormat.timeString(dueTime) : nil }

    private var isDirty: Bool {
        !trimmed.isEmpty || dueDateEnabled || priority != .normal
    }

    private var blockedReason: String? {
        if problem == .changed || problem == .unknown { return copy.taskChanged }
        if !validTitle { return copy[.saveNeedsTitle] }
        return nil
    }

    private var dateChip: String {
        dueDateEnabled
            ? JarvisTaskFormat.due(date: editedDue, time: editedTime, today: "", language: copy.language) ?? copy[.addDate]
            : copy[.addDate]
    }

    var body: some View {
        JarvisThemeVStack(alignment: .leading, spacing: .medium) {
            HStack {
                Text(copy.newTask).font(JarvisFont.font(.title, weight: .semibold)).accessibilityAddTraits(.isHeader)
                Spacer()
                JarvisSheetCloseButton(title: copy.cancel, isDisabled: saving) { cancel() }
            }
            TextField(copy.titleField, text: $title, axis: .vertical)
                .font(JarvisFont.font(.heading))
                .lineLimit(1...4)
                .focused($titleFocused)
                .submitLabel(.done)
                .disabled(saving)
                .jarvisPadding(.medium)
                .jarvisGlassSurface(cornerRadius: JarvisSwiftUITheme.baseline.radius.surface)
                .accessibilityIdentifier("taskeditor.title")
            JarvisRowGroup {
                JarvisDetailRow(
                    title: copy.scope, value: JarvisTaskFormat.scope(scope, copy: copy), systemImage: "folder",
                    identifier: "taskeditor.scope", isDisabled: saving, action: { optionsOpen = true }
                )
            }
            JarvisThemeHStack(spacing: .medium) {
                JarvisLabelledButton(
                    title: dateChip, systemImage: "calendar", trailingSystemImage: "chevron.right",
                    identifier: "taskeditor.date", isDisabled: saving, isEmphasised: dueDateEnabled
                ) { titleFocused = false; scheduleOpen = true }
                JarvisLabelledButton(
                    title: JarvisTaskFormat.priority(priority, copy: copy), systemImage: "flag",
                    trailingSystemImage: "chevron.right", identifier: "taskeditor.priority", isDisabled: saving
                ) { titleFocused = false; optionsOpen = true }
            }
            if let blockedReason {
                Text(blockedReason).font(JarvisFont.font(.bodySmall)).foregroundStyle(JarvisTextTone.secondary.style).accessibilityIdentifier("taskeditor.blocked")
            }
            if let problem { banner(problem) }
            Spacer(minLength: 0)
        }
        .jarvisPadding(.large)
        .safeAreaInset(edge: .bottom, spacing: 0) {
            JarvisEditorAccessory(
                cancelTitle: copy.cancel, saveTitle: copy.save, isSaveDisabled: blockedReason != nil, isSaving: saving,
                isCancelDisabled: saving, saveHint: blockedReason ?? "",
                onCancel: cancel, onSave: { Task { await save() } }
            ) { EmptyView() }
        }
        .jarvisAmbientBackground()
        .jarvisSheetChrome(detents: [.large])
        .interactiveDismissDisabled(isDirty || saving)
        // Cancel is in the bar at the bottom; the choice opens at the bottom edge, by it (build 188).
        .jarvisBottomChoice { anchor in
            anchor.confirmationDialog(copy.discardTitle, isPresented: $discardPresented, titleVisibility: .visible) {
                Button(copy.discard, role: .destructive) { dismiss() }
                Button(copy[.keepEditing], role: .cancel) {}
            }
        }
        .sheet(isPresented: $scheduleOpen) {
            JarvisTaskScheduleSheet(
                copy: copy, priority: priority, dateEnabled: $dueDateEnabled, date: $dueDate,
                timeEnabled: $dueTimeEnabled, time: $dueTime, onDone: { scheduleOpen = false }
            )
        }
        .sheet(isPresented: $optionsOpen) {
            JarvisTaskOptionsSheet(
                copy: copy, scope: $scope, priority: $priority, onDone: { optionsOpen = false }
            )
        }
        .task {
            try? await Task.sleep(for: .milliseconds(300))
            titleFocused = true
        }
        .accessibilityIdentifier("taskeditor.sheet")
    }

    @ViewBuilder
    private func banner(_ current: Problem) -> some View {
        switch current {
        // A changed or unconfirmed write blocks Save for good: sending it again could duplicate a task that
        // already landed, so the owner cancels, refreshes and checks the list first.
        case .changed:
            JarvisInlineBanner(message: copy.taskChanged, identifier: "taskeditor.failure") { EmptyView() }
        case .unknown:
            JarvisInlineBanner(message: copy.unknownWrite, identifier: "taskeditor.failure") { EmptyView() }
        case let .failed(message):
            JarvisInlineBanner(message: message, identifier: "taskeditor.failure") {
                JarvisLabelledButton(title: copy[.continueEditing], isCompact: true) { problem = nil }
                JarvisLabelledButton(title: copy.retry, identifier: "taskeditor.retry", isEmphasised: true, isCompact: true) {
                    Task { await save() }
                }
            }
        }
    }

    private func cancel() {
        guard !saving else { return }
        if isDirty { discardPresented = true } else { dismiss() }
    }

    @MainActor
    private func save() async {
        guard !saving, validTitle, problem != .changed, problem != .unknown else { return }
        saving = true
        problem = nil
        titleFocused = false
        defer { saving = false }
        do {
            let added = try await client.createTask(
                text: trimmed, scope: scope, due: editedDue, time: editedTime, priority: priority)
            await JarvisAppCache.invalidateAll(.tasks)
            onSaved(added)
            dismiss()
        } catch {
            guard !Task.isCancelled else { return }
            if let error = error as? JarvisNotesClientError {
                switch error {
                case .taskConflict: problem = .changed
                case .writeOutcomeUnknown:
                    problem = .unknown
                    // The task may exist now, so the lists read it again.
                    await JarvisAppCache.invalidateAll(.tasks)
                default: problem = .failed(copy[.saveFailed])
                }
            } else {
                problem = .failed(JarvisTaskDetailSheet.message(error, copy: copy, fallback: copy[.saveFailed]))
            }
        }
    }
}

/// Date & time: a native date selector, an optional time and a clear Remove date action. The reminder line only
/// appears where the backend really sends one: high priority tasks with a time.
struct JarvisTaskScheduleSheet: View {
    let copy: JarvisNotesCopy
    let priority: VaultTask.Priority
    @Binding var dateEnabled: Bool
    @Binding var date: Date
    @Binding var timeEnabled: Bool
    @Binding var time: Date
    let onDone: () -> Void

    var body: some View {
        JarvisThemeVStack(alignment: .leading, spacing: .medium) {
            HStack {
                Text(copy[.dateAndTime]).font(JarvisFont.font(.title, weight: .semibold)).accessibilityAddTraits(.isHeader)
                Spacer()
                JarvisSheetCloseButton(title: copy.done, action: onDone)
            }
            ScrollView {
                JarvisThemeVStack(alignment: .leading, spacing: .medium) {
                    DatePicker(copy.dueDate, selection: Binding(get: { date }, set: { date = $0; dateEnabled = true }), displayedComponents: .date)
                        .datePickerStyle(.graphical)
                        .accessibilityIdentifier("schedule.date")
                    Toggle(copy[.time], isOn: Binding(get: { timeEnabled }, set: { timeEnabled = $0; if $0 { dateEnabled = true } }))
                        .accessibilityIdentifier("schedule.timeToggle")
                    if timeEnabled {
                        DatePicker(copy.dueTime, selection: $time, displayedComponents: .hourAndMinute)
                            .datePickerStyle(.wheel)
                            .labelsHidden()
                            .accessibilityLabel(copy.dueTime)
                    }
                    if timeEnabled && priority == .high {
                        JarvisRowGroup {
                            JarvisDetailRow(
                                title: copy[.reminderAuto], subtitle: copy[.reminderAutoHint], systemImage: "bell",
                                identifier: "schedule.reminder"
                            )
                        }
                    }
                }
            }
            JarvisThemeHStack(spacing: .medium) {
                JarvisLabelledButton(
                    title: copy[.removeDate], identifier: "schedule.remove", isDisabled: !dateEnabled, isFullWidth: true
                ) {
                    dateEnabled = false
                    timeEnabled = false
                    onDone()
                }
                JarvisLabelledButton(title: copy.done, identifier: "schedule.done", isFullWidth: true, isEmphasised: true) {
                    dateEnabled = true
                    onDone()
                }
            }
        }
        .jarvisPadding(.large)
        .jarvisAmbientBackground()
        .jarvisSheetChrome(detents: [.large], dragIndicator: .visible)
        .accessibilityIdentifier("schedule.sheet")
    }
}

/// Scope and priority options for a new task.
struct JarvisTaskOptionsSheet: View {
    let copy: JarvisNotesCopy
    @Binding var scope: VaultTaskScope
    @Binding var priority: VaultTask.Priority
    let onDone: () -> Void

    var body: some View {
        JarvisThemeVStack(alignment: .leading, spacing: .medium) {
            HStack {
                Text(copy[.taskOptions]).font(JarvisFont.font(.title, weight: .semibold)).accessibilityAddTraits(.isHeader)
                Spacer()
                JarvisSheetCloseButton(title: copy.done, action: onDone)
            }
            Text(copy.scope).font(JarvisFont.font(.heading)).accessibilityAddTraits(.isHeader)
            JarvisRowGroup {
                JarvisChoiceRow(
                    title: copy.work, systemImage: "briefcase", isSelected: scope == .work,
                    identifier: "options.scope.work"
                ) { scope = .work }
                Divider().jarvisPadding(.leading, .large)
                JarvisChoiceRow(
                    title: copy.personal, systemImage: "person", isSelected: scope == .personal,
                    identifier: "options.scope.personal"
                ) { scope = .personal }
            }
            Text(copy.priority).font(JarvisFont.font(.heading)).accessibilityAddTraits(.isHeader)
            JarvisRowGroup {
                JarvisChoiceRow(title: copy.priorityNormal, isSelected: priority == .normal, identifier: "options.priority.normal") { priority = .normal }
                Divider().jarvisPadding(.leading, .large)
                JarvisChoiceRow(title: copy.priorityMedium, systemImage: "flag", isSelected: priority == .medium, identifier: "options.priority.medium") { priority = .medium }
                Divider().jarvisPadding(.leading, .large)
                JarvisChoiceRow(title: copy.priorityHigh, systemImage: "flag.fill", isSelected: priority == .high, identifier: "options.priority.high") { priority = .high }
            }
            Spacer(minLength: 0)
            JarvisLabelledButton(title: copy.done, identifier: "options.done", isFullWidth: true, isEmphasised: true, action: onDone)
        }
        .jarvisPadding(.large)
        .jarvisAmbientBackground()
        .jarvisSheetChrome(detents: [.medium, .large], dragIndicator: .visible)
        .accessibilityIdentifier("options.sheet")
    }
}
