import Foundation
import JarvisCore
import SwiftUI

struct WatchPersonalTaskEditor: View {
    let task: VaultTask?
    var saved: (VaultTask) -> Void
    @EnvironmentObject private var connection: WatchConnection
    @Environment(\.dismiss) private var dismiss
    @State private var draft = WatchTaskDraft()
    @State private var submissions = WatchTaskSubmissionState()
    @State private var update: WatchTaskUpdateRequest?
    @State private var source: VaultTask?
    @State private var refreshedSource: VaultTask?
    @State private var reapplying = false
    @State private var busy = false
    @State private var failure: String?
    @State private var requiresRefresh = false
    @State private var selectedDue = Date().addingTimeInterval(3_600)
    @State private var customDue = false
    @State private var includeTime = true
    @State private var remindAtDue = false
    @State private var storage: WatchTaskDraftStore?
    @State private var attempt: (id: UUID, body: Data)?
    @State private var storagePrepared = false
    @State private var storageAvailable = false
    @State private var storageFailure: String?
    @State private var savedResult: VaultTask?
    /// The draft file is never written while signed out: a save that fails because of sign-out resumes after the drafts were removed.
    private var store: WatchTaskDraftStore? { connection.isSignedOut ? nil : storage }
    private var locked: Bool {
        busy || !storageAvailable || submissions.request != nil || update != nil
    }
    private var editingTimeZone: TimeZone {
        source?.timeZone.flatMap(TimeZone.init(identifier:)) ?? .current
    }
    /// Something entered and not yet saved, or a save on its way. The text fields report themselves; this also covers
    /// a picker, a toggle or a choice changed on its own, which the draft shows as a difference from what the form opened with.
    private var holdsWork: Bool {
        savedResult == nil && (busy || draft.hasChanges(since: source, remindAtDue: remindAtDue))
    }
    private var validationMessage: String? {
        if task != nil, remindAtDue,
           draft.fields.due == nil || draft.fields.time == nil || draft.fields.priority != .high {
            return "A due-time reminder needs a date, time and High priority. Change those fields or turn the reminder off."
        }
        return draft.validationMessage
    }

    init(task: VaultTask? = nil, saved: @escaping (VaultTask) -> Void) {
        self.task = task; self.saved = saved
        _source = State(initialValue: task)
        if let task {
            _draft = State(initialValue: WatchTaskDraft(editing: task))
            _customDue = State(initialValue: task.dueDate != nil)
            _includeTime = State(initialValue: task.dueTime != nil)
            _remindAtDue = State(initialValue: task.remindAtDue == true)
            if let date = WatchTaskPresentation.date(task) { _selectedDue = State(initialValue: date) }
        }
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: WatchDesignMetrics.gap) {
                if let savedResult {
                    WatchStateView(icon: .checkmarkCircleFill, title: task == nil ? "Task saved" : "Changes saved",
                                   message: savedResult.text)
                    WatchPill(title: task == nil ? "Create another task" : "Done", kind: .go,
                              isEnabled: storageAvailable) {
                        if task == nil { startAnother() }
                        else { saved(savedResult); dismiss() }
                    }
                } else {
                    form
                }
                if let storageFailure { WatchNote(text: storageFailure, kind: .critical) }
            }
            .padding(.horizontal, WatchDesignMetrics.pagePadding)
            .padding(.bottom, WatchDesignMetrics.pagePadding)
        }
        .background(WatchColor.ground)
        .navigationTitle(task == nil ? "New task" : "Edit task")
        .navigationBarTitleDisplayMode(.inline)
        .interactiveDismissDisabled(busy)
        .watchDismissOnSignOut()
        .watchKeepsOpen(.editing, when: holdsWork)
        .onChange(of: connection.signOutGeneration) { _, _ in
            storage = nil; draft = WatchTaskDraft(); failure = nil; refreshedSource = nil
        }
        .task {
            prepareStorage()
        }
    }

    @ViewBuilder private var form: some View {
        if task == nil {
            WatchChoiceBar(choices: [(.auto, "Auto"), (.manual, "Manual")], selection: modeBinding)
                .disabled(locked)
        }
        if task == nil && draft.mode == .auto {
            WatchTextInput(title: "Describe your task…", text: inputBinding, multiline: true)
                .disabled(locked)
            WatchNote(text: "English or Danish. Missing due date/time defaults to one hour after Save; priority defaults to Low.")
        } else {
            manualFields
        }
        if !connection.reachable {
            WatchNote(text: WatchFailure.unavailable.message, kind: .caution)
        }
        if let failure {
            WatchNote(text: failure, kind: .critical)
            if submissions.canRevise {
                WatchPill(title: "Edit draft", isSmall: true) { reviseRejectedCreate() }
            }
            if requiresRefresh {
                WatchPill(title: "Refresh task", icon: .arrowClockwise, isSmall: true,
                          isEnabled: !busy && storageAvailable && connection.reachable) {
                    Task { await refreshSource() }
                }
            }
        }
        if let refreshedSource {
            NavigationLink { currentSaved(refreshedSource) } label: { WatchNavRowLabel(title: "Current saved task") }
                .buttonStyle(.plain)
        }
        if let validation = validationMessage, hasEnteredContent, !locked {
            WatchNote(text: validation, kind: .caution)
        }
        if submissions.request != nil && !submissions.canRevise {
            WatchNote(text: "Retry keeps the original task, submission time and time zone. Check Tasks before starting another task.")
        }
        WatchPill(title: busy ? "Saving…" : reapplying ? "Save my edits" :
                    submissions.request != nil || update != nil ? "Retry save" : "Save",
                  kind: .go,
                  isEnabled: !(busy || !storageAvailable || requiresRefresh || !connection.reachable
                               || validationMessage != nil)) {
            Task { await save() }
        }
        if requiresRefresh {
            WatchNote(text: "Refresh the saved task before trying again. Your entered details are kept.")
        }
    }

    private func currentSaved(_ value: VaultTask) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: WatchDesignMetrics.gap) {
                Text(value.text).watchType(.headline).foregroundStyle(WatchColor.ink)
                WatchFactRow(label: "Due", value: WatchTaskPresentation.due(value))
                WatchFactRow(label: "Priority", value: value.priority.watchLabel)
                if let notes = value.notes, !notes.isEmpty { WatchFactRow(label: "Notes", value: notes) }
                WatchFactRow(label: "Reminder", value: value.watchReminderLabel ?? "Not recorded")
            }
            .padding(.horizontal, WatchDesignMetrics.pagePadding)
            .padding(.bottom, WatchDesignMetrics.pagePadding)
        }
        .background(WatchColor.ground)
        .navigationTitle("Current saved task")
        .navigationBarTitleDisplayMode(.inline)
        .watchDismissOnSignOut()
    }

    @ViewBuilder private var manualFields: some View {
        WatchTextInput(title: "Title", text: fieldTextBinding).disabled(locked)
        WatchToggleRow(title: task == nil ? "Choose due date" : "Due date", isOn: customDueBinding)
            .disabled(locked)
        if customDue {
            WatchRow {
                DatePicker("Due", selection: selectedDueBinding,
                           displayedComponents: includeTime ? [.date, .hourAndMinute] : [.date])
                    .environment(\.timeZone, editingTimeZone)
                    .watchType(.body)
            }
            .disabled(locked)
            if task != nil {
                WatchToggleRow(title: "Include time", isOn: includeTimeBinding).disabled(locked)
            }
        } else if task == nil {
            WatchNote(text: "No due date")
        }
        WatchSectionLabel(title: "Priority")
        WatchChoiceBar(
            choices: [(.normal, "Low"), (.medium, "Medium"), (.high, "High")],
            selection: priorityBinding, compact: true
        ).disabled(locked)
        if task == nil {
            WatchSectionLabel(title: "List")
            WatchChoiceBar(
                choices: [(.personal, "Personal"), (.work, "Work")], selection: scopeBinding
            ).disabled(locked)
        } else {
            WatchFactRow(label: "List", value: draft.fields.scope == .personal ? "Personal" : "Work")
            WatchNote(text: "Edits stay in the existing vault source.")
        }
        if task != nil {
            WatchToggleRow(title: "Remind at due time", isOn: remindAtDueBinding).disabled(locked)
        }
        WatchTextInput(title: "Notes", text: notesBinding, multiline: true).disabled(locked)
    }
    private var modeBinding: Binding<WatchTaskMode> {
        Binding(get: { draft.mode }, set: { draft.mode = $0; persistEditing() })
    }
    private var inputBinding: Binding<String> {
        Binding(get: { draft.input }, set: { draft.input = $0; persistEditing() })
    }
    private var fieldTextBinding: Binding<String> {
        Binding(get: { draft.fields.text }, set: { draft.fields.text = $0; persistEditing() })
    }
    private var notesBinding: Binding<String> {
        Binding(get: { draft.fields.notes }, set: { draft.fields.notes = $0; persistEditing() })
    }
    private var priorityBinding: Binding<VaultTask.Priority> {
        Binding(get: { draft.fields.priority }, set: { draft.fields.priority = $0; persistEditing() })
    }
    private var scopeBinding: Binding<VaultTaskScope> {
        Binding(get: { draft.fields.scope }, set: { draft.fields.scope = $0; persistEditing() })
    }
    private var selectedDueBinding: Binding<Date> {
        Binding(get: { selectedDue }, set: {
            selectedDue = $0
            setDue($0)
            persistEditing()
        })
    }
    private var customDueBinding: Binding<Bool> {
        Binding(get: { customDue }, set: {
            customDue = $0
            if $0 { setDue(selectedDue) }
            else { draft.fields.due = nil; draft.fields.time = nil }
            persistEditing()
        })
    }
    private var includeTimeBinding: Binding<Bool> {
        Binding(get: { includeTime }, set: {
            includeTime = $0
            setDue(selectedDue)
            persistEditing()
        })
    }
    private var remindAtDueBinding: Binding<Bool> {
        Binding(get: { remindAtDue }, set: { remindAtDue = $0; persistEditing() })
    }
    private var hasEnteredContent: Bool {
        draft.mode == .auto ? !draft.input.isEmpty : !draft.fields.text.isEmpty || !draft.fields.notes.isEmpty
    }
    private func setDue(_ date: Date) {
        var calendar = Calendar.current; calendar.timeZone = editingTimeZone
        draft.fields.due = JarvisTodayTaskLists.dayKey(date, calendar: calendar)
        let parts = calendar.dateComponents([.hour, .minute], from: date)
        draft.fields.time = includeTime ? String(format: "%02d:%02d", parts.hour ?? 0, parts.minute ?? 0) : nil
    }
    private var isFixture: Bool {
        #if DEBUG
        ProcessInfo.processInfo.arguments.contains("--watch-fixture")
        #else
        false
        #endif
    }
    private func prepareStorage() {
        guard !storagePrepared else { return }
        storagePrepared = true
        if isFixture {
            storageAvailable = true
            #if DEBUG
            guard task == nil else {
                WatchPreview.captureReady("task-edit")
                return
            }
            let arguments = ProcessInfo.processInfo.arguments
            let manual = arguments.contains("--watch-screen=task-manual") ||
                (arguments.contains("--watch-screen=personal-new-task") &&
                 arguments.contains("--watch-task-mode=manual"))
            if manual {
                draft.mode = .manual
                draft.fields.text = "Call dentist"
                draft.fields.notes = "Ask about the next check-up."
            }
            if arguments.contains("--watch-screen=task-auto") ||
                (arguments.contains("--watch-screen=personal-new-task") && !manual) {
                draft.input = "Call the dentist tomorrow at 9. Ask about the next check-up."
            }
            for screen in ["personal-new-task", "task-auto", "task-manual"]
            where arguments.contains("--watch-screen=\(screen)") {
                WatchPreview.captureReady(screen)
                break
            }
            #endif
            return
        }
        do {
            let directory = try FileManager.default.url(
                for: .applicationSupportDirectory, in: .userDomainMask,
                appropriateFor: nil, create: true
            )
            let value: WatchTaskDraftStore
            if let task {
                value = try WatchTaskDraftStore(
                    fileURL: directory.appendingPathComponent("watch-task-edit-\(task.id).json"),
                    editing: task
                )
            } else {
                value = try WatchTaskDraftStore(
                    fileURL: directory.appendingPathComponent("watch-task-create.json"),
                    createSelectedDue: selectedDue
                )
            }
            storage = value
            storageAvailable = true
            apply(value.record)
        } catch {
            storageUnavailable()
        }
    }
    private func apply(_ record: WatchTaskEditorRecord) {
        draft = record.draft
        submissions = record.submissions
        update = record.update
        source = record.source
        selectedDue = record.selectedDue
        customDue = record.customDue
        includeTime = record.includeTime
        remindAtDue = record.remindAtDue
        reapplying = record.reapplying
        refreshedSource = record.reapplying ? record.source : nil
        requiresRefresh = record.phase == .requiresRefresh
        savedResult = record.savedTask
        switch record.phase {
        case .uncertain:
            failure = "Could not confirm the save. Retry keeps the exact original task."
        case .rejected:
            failure = "The task was not saved. Choose Edit draft to revise it, or retry the exact request."
        case .requiresRefresh:
            failure = "The previous edit may have been saved. Refresh the task before reviewing or retrying your edits."
        default:
            break
        }
    }
    private func persistEditing() {
        guard storageAvailable, !isFixture else { return }
        do {
            try store?.update(
                draft: draft, selectedDue: selectedDue, customDue: customDue,
                includeTime: includeTime, remindAtDue: remindAtDue
            )
        } catch {
            storageUnavailable()
        }
    }
    private func storageUnavailable() {
        storageAvailable = false
        storageFailure = "Could not preserve this task draft safely. Restart Jarvis on your Watch before saving. The stored draft has not been replaced."
    }
    private func reviseRejectedCreate() {
        if isFixture {
            submissions.reviseRejectedDraft()
            failure = nil
            return
        }
        do {
            try store?.reviseRejectedCreate()
            if let store { apply(store.record) }
            failure = nil
        } catch {
            storageUnavailable()
        }
    }
    private func startAnother() {
        guard task == nil else { return }
        if isFixture {
            draft = .init()
            submissions = .init()
            savedResult = nil
            return
        }
        do {
            try store?.startAnotherCreate()
            if let store { apply(store.record) }
            failure = nil
        } catch {
            storageUnavailable()
        }
    }
    private func save() async {
        guard !busy, storageAvailable, !requiresRefresh, !connection.isSignedOut,
              connection.reachable, validationMessage == nil else { return }
        busy = true; failure = nil; defer { busy = false }
        var requestDispatched = false
        do {
            let request: WatchRequest
            if let task = source {
                let scheduleChanged = draft.fields.due != task.dueDate || draft.fields.time != task.dueTime
                let zone = scheduleChanged ? editingTimeZone : task.timeZone.flatMap(TimeZone.init(identifier:))
                let reminderOverride = remindAtDue != (task.remindAtDue == true) ? remindAtDue : nil
                let value = update ?? WatchTaskUpdateRequest(task: task, fields: draft.fields,
                                                           timeZone: zone, remindAtDue: reminderOverride)
                if isFixture {
                   update = value
                } else {
                   do {
                       guard let store else { throw WatchFailure.failed }
                       try store.beginEdit(value)
                       apply(store.record)
                   } catch {
                       storageUnavailable()
                       return
                   }
                }
                let body = try WatchCodec.encode(value)
                // One id per attempt, kept only while the outcome is unknown and the content is the same, so the iPhone
                // bridge recognises a retry. A finished attempt never lends its id: the same content sent again later (an
                // edit reverted and made again) is a new write.
                let id = attempt?.body == body ? attempt!.id : UUID()
                attempt = (id, body)
                request = .init(action: .updateWatchTask, itemID: task.id, data: body, id: id)
            } else {
                let value: WatchTaskCreateRequest
                if isFixture {
                   value = try submissions.begin(draft)
                } else {
                   do {
                       guard let store else { throw WatchFailure.failed }
                       value = try store.beginCreate()
                       apply(store.record)
                   } catch {
                       storageUnavailable()
                       return
                   }
                }
                guard let id = UUID(uuidString: value.submissionId) else { throw WatchFailure.invalidRequest }
                request = .init(action: .createWatchTask, data: try WatchCodec.encode(value),
                               id: id)
            }
            requestDispatched = true
            let reply = try await connection.request(request)
            if let detail = reply.taskError { throw detail }
            guard let data = reply.data, let value = try? JSONDecoder().decode(VaultTask.self, from: data),
                  WatchTaskValidation.task(value) else { throw WatchTaskMutationFailure.unknown }
            let result = VaultTask(id: value.id, text: value.text, done: value.done,
                dueDate: value.dueDate, dueTime: value.dueTime, dueAt: value.dueAt,
                priority: value.priority, path: value.path, line: value.line,
                heading: value.heading ?? source?.heading, version: value.version,
                notes: value.notes, timeZone: value.timeZone, remindAtDue: value.remindAtDue, scope: value.scope)
            if isFixture {
                submissions.finish()
            } else {
                do {
                   try store?.saveResult(result)
                   if let store { apply(store.record) }
                } catch {
                   storageUnavailable()
                   return
                }
            }
            saved(result); dismiss()
        } catch {
            // A failure caused by signing out is not a draft state: nothing is written and the screen is going away.
            if connection.isSignedOut || (error as? WatchFailure) == .signInRequired { return }
            let detail = error as? WatchTaskMutationFailure
            let definitelyRejected = !requestDispatched || detail?.outcomeUnknown == false
            if definitelyRejected { attempt = nil }
            if isFixture {
                if task == nil { submissions.finish(rejectedWithoutSaving: definitelyRejected) }
                if task != nil {
                   requiresRefresh = !definitelyRejected || detail?.code == "task_conflict" ||
                       detail?.code == "http_409"
                   if !requiresRefresh { update = nil }
                }
            } else if store?.record.phase == .submitting {
                do {
                   let editConflict = task != nil &&
                       (detail?.code == "task_conflict" || detail?.code == "http_409")
                   try store?.finishFailure(
                       rejectedWithoutSaving: definitelyRejected,
                       editRequiresRefresh: editConflict
                   )
                   if let store { apply(store.record) }
                } catch {
                   storageUnavailable()
                   return
                }
            }
            failure = WatchTaskPresentation.failure(error)
        }
    }
    private func refreshSource() async {
        guard !busy, storageAvailable, let source, connection.reachable else { return }
        busy = true; defer { busy = false }
        do {
            guard let fresh = try await WatchPersonalTaskRead.task(source.id, connection: connection) else {
                failure = "This task is no longer in the open list. Your edits are kept; return to Tasks to check its status."
                return
            }
            if isFixture {
                if fresh.text == draft.fields.text, fresh.dueDate == draft.fields.due,
                   fresh.dueTime == draft.fields.time, fresh.priority == draft.fields.priority,
                   (fresh.notes ?? "") == draft.fields.notes, (fresh.remindAtDue == true) == remindAtDue {
                    saved(fresh); dismiss()
                    return
                }
                self.source = fresh
                refreshedSource = fresh
                update = nil
                requiresRefresh = false
                reapplying = true
            } else {
                do {
                    guard let store else { throw WatchFailure.failed }
                    let alreadySaved = try store.refreshEdit(with: fresh)
                    apply(store.record)
                    if alreadySaved {
                        saved(fresh)
                        dismiss()
                        return
                    }
                } catch {
                    storageUnavailable()
                    return
                }
            }
            refreshedSource = fresh
            failure = "Latest task loaded. Your edits are kept. Review the current saved task before saving your edits."
        } catch { failure = "The saved task could not refresh. " + WatchTaskPresentation.failure(error) }
    }
}

enum WatchPersonalTaskRead {
    @MainActor static func load(
        _ connection: WatchConnection, starting: WatchTaskPageCollection = .init()
    ) async throws -> WatchTaskPageCollection {
        let clock = ContinuousClock()
        let deadline = clock.now.advanced(by: .seconds(45))
        var result = starting
        // Keep each explicit load short; the list exposes remaining pages rather than silently dropping them.
        for _ in 0..<3 {
            guard let offset = result.nextOffset else { break }
            try Task.checkCancellation()
            guard clock.now < deadline else { throw WatchFailure.unavailable }
            let reply = try await connection.request(.init(action: .tasks,
                data: WatchCodec.encode(WatchPageRequest(offset: offset))))
            guard let data = reply.data, data.count <= WatchLimits.payloadBytes,
                  let page = try? JSONDecoder().decode(WatchTaskPage.self, from: data) else { throw WatchFailure.failed }
            try result.append(page)
        }
        return result
    }

    @MainActor static func task(_ id: String, connection: WatchConnection) async throws -> VaultTask? {
        let reply = try await connection.request(.init(action: .tasks, itemID: id))
        guard let data = reply.data, data.count <= WatchTaskValidation.responseBytes else { throw WatchFailure.failed }
        let task = try JSONDecoder().decode(VaultTask?.self, from: data)
        if let task {
            guard task.id == id, WatchTaskValidation.task(task) else { throw WatchFailure.failed }
        }
        return task
    }
}

enum WatchTaskPresentation {
    static func due(_ task: VaultTask, now: Date = Date(), calendar: Calendar = .current, today: String? = nil) -> String {
        guard let due = task.dueDate else { return "No due date" }
        let day = today ?? JarvisTodayTaskLists.dayKey(now, calendar: calendar)
        let label = due == day ? "Today" : JarvisNotesLocalization.formattedDueDate(due, language: .en)
        let time = task.dueTime.map { ", " + $0 } ?? ""
        return (due < day ? "Overdue · " : "") + label + time
    }
    static func date(_ task: VaultTask) -> Date? {
        guard let due = task.dueDate else { return nil }
        let formatter = DateFormatter(); formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = task.timeZone.flatMap(TimeZone.init(identifier:)) ?? .current
        formatter.dateFormat = "yyyy-MM-dd HH:mm"; formatter.isLenient = false
        return formatter.date(from: due + " " + (task.dueTime ?? "12:00"))
    }
    static func failure(_ error: Error) -> String {
        if let detail = error as? WatchTaskMutationFailure { return detail.message }
        if let failure = error as? WatchFailure { return failure.message }
        if error is WatchTaskSubmissionError { return "The original submission is kept. Retry it without changing the task." }
        return WatchTaskMutationFailure.unknown.message
    }
}
