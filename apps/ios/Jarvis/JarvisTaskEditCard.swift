import Foundation
import JarvisCore
import SwiftUI

// The two cards that open inside the Tasks list (ScreenPhoneTasks, `.jv-pedit`): an existing task, changed in
// place and saved as each change is made, and a new task written in plain words with its date, time and list
// picked out as chips.

/// Chips that wrap onto the next line.
private struct JarvisTaskWrap: Layout {
    var spacing: CGFloat = 4

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        arrange(proposal.width ?? .infinity, subviews).size
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        let result = arrange(bounds.width, subviews)
        for (index, origin) in result.origins.enumerated() {
            subviews[index].place(at: CGPoint(x: bounds.minX + origin.x, y: bounds.minY + origin.y), proposal: .unspecified)
        }
    }

    private func arrange(_ width: CGFloat, _ subviews: Subviews) -> (size: CGSize, origins: [CGPoint]) {
        var origins: [CGPoint] = []
        var x: CGFloat = 0
        var y: CGFloat = 0
        var rowHeight: CGFloat = 0
        var widest: CGFloat = 0
        for subview in subviews {
            let size = subview.sizeThatFits(.unspecified)
            if x > 0, x + size.width > width {
                x = 0
                y += rowHeight + spacing
                rowHeight = 0
            }
            origins.append(CGPoint(x: x, y: y))
            x += size.width + spacing
            rowHeight = max(rowHeight, size.height)
            widest = max(widest, x - spacing)
        }
        return (CGSize(width: widest, height: y + rowHeight), origins)
    }
}

/// A chip in an edit card, drawn at the card's size (28 high) with the touch target around it. With no words it is
/// the icon alone.
private struct JarvisTaskEditChip: View {
    let title: String
    var systemImage: String?
    var isOn = false
    var isAvailable = true
    var identifier = ""
    /// What VoiceOver says when the chip has no words.
    var label = ""
    let action: () -> Void

    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        let palette = design.palette
        let shape = RoundedRectangle(cornerRadius: theme.radius.control, style: .continuous)
        Button(action: action) {
            HStack(spacing: 4) {
                if let systemImage {
                    Image(systemName: systemImage).font(JarvisFont.font(size: 13, weight: .medium))
                }
                if !title.isEmpty {
                    Text(title).font(JarvisFont.font(size: 12, weight: .medium)).lineLimit(1)
                }
            }
            .foregroundStyle(isOn ? palette.ink : palette.inkMuted)
            .padding(.horizontal, JarvisTaskMetrics.editChipPadding)
            .frame(height: JarvisTaskMetrics.editChipHeight)
            .background {
                shape.fill(isOn ? palette.accentSoft : Color.clear)
                    .overlay { shape.strokeBorder(isOn ? Color.clear : palette.line, lineWidth: 1) }
            }
            .frame(minWidth: JarvisTaskMetrics.control, minHeight: JarvisTaskMetrics.control)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(!isAvailable)
        .opacity(isAvailable ? 1 : 0.45)
        .accessibilityAddTraits(isOn ? .isSelected : [])
        .accessibilityLabel(title.isEmpty ? label : title)
        .accessibilityIdentifier(identifier)
    }
}

/// A labelled row of an edit card (`.jv-pedit__row`), with a hairline above it.
private struct JarvisTaskEditRow<Content: View>: View {
    let label: String
    @ViewBuilder let content: Content
    @Environment(\.jarvisDesign) private var design

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            JarvisDivider()
            HStack(alignment: .top, spacing: JarvisTaskMetrics.editRowGap) {
                Text(label)
                    .font(JarvisFont.font(size: 12, weight: .medium))
                    .foregroundStyle(design.palette.inkFaint)
                    .frame(width: JarvisTaskMetrics.editLabelWidth, alignment: .leading)
                    .frame(minHeight: JarvisTaskMetrics.control)
                content
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            .padding(.horizontal, JarvisTaskMetrics.editRowInset)
            .padding(.vertical, JarvisTaskMetrics.editRowPadding)
        }
        .accessibilityElement(children: .contain)
    }
}
enum JarvisTaskDates {
    /// "27 Oct", or "27 Oct 2027" in another year: short enough to keep the date and time chips on one line.
    static func shortDay(_ day: String, today: String, language: JarvisAppLanguage) -> String {
        guard let date = JarvisTaskFormat.date(day) else { return day }
        let sameYear = day.prefix(4) == today.prefix(4)
        let formatter = DateFormatter()
        formatter.locale = language.locale
        formatter.setLocalizedDateFormatFromTemplate(sameYear ? "d MMM" : "d MMM yyyy")
        return formatter.string(from: date)
    }

    static func tomorrow(of today: String) -> String {
        let base = JarvisTaskFormat.date(today.isEmpty ? nil : today) ?? Date()
        return JarvisTaskFormat.dateString(Calendar.current.date(byAdding: .day, value: 1, to: base) ?? base)
    }
}

// MARK: - An existing task

/// The values of an open task that can change; `scope` is nil when it did not.
struct JarvisTaskEdit {
    let text: String
    let due: String?
    let time: String?
    let priority: VaultTask.Priority
    let scope: VaultTaskScope?
}

struct JarvisTaskInlineEditor: View {
    let task: VaultTask
    let today: String
    let copy: JarvisNotesCopy
    let isLocked: Bool
    let onSave: (JarvisTaskEdit) -> Void
    let onComplete: () -> Void
    let onDelete: () -> Void
    let onOpenSource: () -> Void
    let onClose: () -> Void

    @Environment(\.jarvisDesign) private var design
    @State private var title: String
    @State private var due: String?
    @State private var time: String?
    @State private var priority: VaultTask.Priority
    @State private var scope: VaultTaskScope
    @State private var dateOpen = false
    @State private var timeOpen = false
    @State private var timeDraft = Date()
    @State private var pendingCommit = false
    @State private var finished = false
    @FocusState private var titleFocused: Bool

    init(
        task: VaultTask, today: String, copy: JarvisNotesCopy, isLocked: Bool, onSave: @escaping (JarvisTaskEdit) -> Void,
        onComplete: @escaping () -> Void, onDelete: @escaping () -> Void, onOpenSource: @escaping () -> Void,
        onClose: @escaping () -> Void
    ) {
        self.task = task
        self.today = today
        self.copy = copy
        self.isLocked = isLocked
        self.onSave = onSave
        self.onComplete = onComplete
        self.onDelete = onDelete
        self.onOpenSource = onOpenSource
        self.onClose = onClose
        _title = State(initialValue: JarvisTaskTitle.plain(task.text))
        _due = State(initialValue: task.dueDate)
        _time = State(initialValue: task.dueTime)
        _priority = State(initialValue: task.priority)
        _scope = State(initialValue: task.scope)
    }

    private var trimmedTitle: String { title.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var validTitle: Bool { (1...JarvisTaskMetrics.titleLimit).contains(trimmedTitle.unicodeScalars.count) }
    private var isTooLong: Bool { trimmedTitle.unicodeScalars.count > JarvisTaskMetrics.titleLimit }
    private var editedText: String { trimmedTitle == JarvisTaskTitle.plain(task.text) ? task.text : trimmedTitle }
    private var tomorrow: String { JarvisTaskDates.tomorrow(of: today) }
    private var isDirty: Bool {
        editedText != task.text || due != task.dueDate || time != task.dueTime || priority != task.priority || scope != task.scope
    }

    var body: some View {
        let palette = design.palette
        let shape = RoundedRectangle(cornerRadius: JarvisTaskMetrics.cardRadius, style: .continuous)
        VStack(alignment: .leading, spacing: JarvisTaskMetrics.outerInset) {
            titleRow
            titleMessage
            VStack(alignment: .leading, spacing: 0) {
                dueRow
                repeatRow
                priorityRow
                listRow
                noteRow
            }
            .disabled(isLocked)
            footRow
        }
        .padding(JarvisTaskMetrics.inset)
        .background { shape.fill(palette.accent.opacity(0.05)) }
        .overlay { shape.strokeBorder(palette.accent.opacity(0.55), lineWidth: 1) }
        .padding(JarvisTaskMetrics.outerInset)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("notes.task.edit.\(task.id)")
        .onChange(of: titleFocused) { _, focused in
            if !focused { commitTitle() }
        }
        .onChange(of: isLocked) { _, locked in
            // A title typed while a chip was being saved goes out as soon as the row is free again.
            if !locked, pendingCommit { commitTitle() }
        }
        .onChange(of: task.text) { old, new in
            if title == JarvisTaskTitle.plain(old) { title = JarvisTaskTitle.plain(new) }
        }
        .onChange(of: task.version) {
            due = task.dueDate
            time = task.dueTime
            priority = task.priority
            scope = task.scope
        }
        .onDisappear { commitTitle() }
    }

    // MARK: Rows

    private var titleRow: some View {
        HStack(spacing: 8) {
            Button(action: finish(onComplete)) {
                JarvisCheckMark(isChecked: false, size: JarvisTaskMetrics.checkboxEdit)
                    .frame(width: JarvisTaskMetrics.control, height: JarvisTaskMetrics.touch)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(copy.complete)
            TextField(copy.titleField, text: $title)
                .font(JarvisFont.font(size: 15, weight: .semibold))
                .foregroundStyle(design.palette.ink)
                .tint(design.palette.accent)
                .focused($titleFocused)
                .submitLabel(.done)
                .onSubmit { titleFocused = false }
                .accessibilityIdentifier("notes.task.edit.title")
        }
        // A title typed while a write is in flight would be lost, so the whole row waits for the write.
        .disabled(isLocked)
    }

    @ViewBuilder
    private var titleMessage: some View {
        if isTooLong {
            Text(copy.titleTooLong())
                .font(JarvisFont.font(size: 12))
                .foregroundStyle(design.palette.critical)
                .padding(.leading, JarvisTaskMetrics.newChipsIndent)
                .accessibilityIdentifier("notes.task.edit.titleTooLong")
        }
    }

    /// The task is done or gone: leaving the card must not write the title again.
    private func finish(_ action: @escaping () -> Void) -> () -> Void {
        { finished = true; action() }
    }

    private var dueRow: some View {
        JarvisTaskEditRow(label: copy[.dueRow]) {
            JarvisTaskWrap(spacing: 4) {
                JarvisTaskEditChip(title: copy.today, isOn: due == today) { setDue(due == today ? nil : today) }
                JarvisTaskEditChip(title: copy[.tomorrow], isOn: due == tomorrow) { setDue(due == tomorrow ? nil : tomorrow) }
                JarvisTaskEditChip(
                    title: otherDayTitle ?? "", systemImage: JarvisTaskMetrics.calendar, isOn: otherDayTitle != nil,
                    identifier: "notes.task.edit.date", label: copy.dueDate
                ) { dateOpen = true }
                    .popover(isPresented: $dateOpen) { datePicker }
                JarvisTaskEditChip(
                    title: time.map { JarvisNotesLocalization.formattedDueTime($0, language: copy.language) } ?? "",
                    systemImage: JarvisTaskMetrics.clock, isOn: time != nil, identifier: "notes.task.edit.time",
                    label: copy.dueTime
                ) {
                    timeDraft = JarvisTaskFormat.time(time) ?? JarvisTaskFormat.time("09:00") ?? Date()
                    timeOpen = true
                }
                .popover(isPresented: $timeOpen) { timePicker }
            }
        }
    }

    /// The day when it is neither today nor tomorrow, so the calendar chip says which day is set.
    private var otherDayTitle: String? {
        guard let due, due != today, due != tomorrow else { return nil }
        return JarvisTaskDates.shortDay(due, today: today, language: copy.language)
    }

    private var repeatRow: some View {
        JarvisTaskEditRow(label: copy[.repeatTitle]) {
            VStack(alignment: .leading, spacing: 2) {
                JarvisTaskWrap(spacing: 4) {
                    JarvisTaskEditChip(title: copy[.repeatNever], isOn: true) {}
                    ForEach([JarvisNotesLocalizationKey.repeatDaily, .repeatWeekly, .repeatMonthly, .repeatCustom], id: \.rawValue) { key in
                        JarvisTaskEditChip(title: copy[key], isAvailable: false) {}
                    }
                }
                Text(copy[.repeatUnavailable])
                    .font(JarvisFont.font(size: 12))
                    .foregroundStyle(design.palette.inkFaint)
            }
        }
    }

    private var priorityRow: some View {
        JarvisTaskEditRow(label: copy.priority) {
            JarvisTaskWrap(spacing: 4) {
                JarvisTaskEditChip(title: copy[.priorityNone], isOn: priority == .normal) { setPriority(.normal) }
                JarvisTaskEditChip(title: copy[.priorityLow], isAvailable: false) {}
                JarvisTaskEditChip(title: copy.priorityMedium, isOn: priority == .medium) { setPriority(.medium) }
                JarvisTaskEditChip(title: copy.priorityHigh, isOn: priority == .high) { setPriority(.high) }
            }
        }
    }

    private var listRow: some View {
        JarvisTaskEditRow(label: copy[.list]) {
            VStack(alignment: .leading, spacing: 0) {
                HStack(spacing: 4) {
                    JarvisTaskEditChip(title: copy.work, isOn: scope == .work) { setScope(.work) }
                    JarvisTaskEditChip(title: copy.personal, isOn: scope == .personal) { setScope(.personal) }
                }
                JarvisTaskEditChip(title: JarvisTaskFormat.sourceName(task), systemImage: JarvisTaskMetrics.sourceIcon, action: onOpenSource)
                    .frame(maxWidth: JarvisTaskMetrics.sourceChipWidth, alignment: .leading)
            }
        }
    }

    private var noteText: String? {
        guard let notes = task.notes, !notes.isEmpty else { return nil }
        return notes
    }

    private var noteRow: some View {
        JarvisTaskEditRow(label: copy[.noteRow]) {
            Text(noteText ?? copy[.noNote])
                .font(JarvisFont.font(size: 13))
                .foregroundStyle(noteText == nil ? design.palette.inkFaint : design.palette.ink)
                .frame(maxWidth: .infinity, minHeight: JarvisTaskMetrics.control, alignment: .leading)
        }
    }

    private var footRow: some View {
        HStack(spacing: 8) {
            Button(action: finish(onDelete)) {
                Label(copy[.delete], systemImage: JarvisTaskMetrics.trash)
            }
            .buttonStyle(JarvisDesignButtonStyle(.danger))
            .disabled(isLocked)
            .accessibilityIdentifier("notes.task.edit.delete")
            Spacer(minLength: 0)
            Button(copy.done) {
                commitTitle()
                onClose()
            }
            .buttonStyle(JarvisDesignButtonStyle(.primary))
            .accessibilityIdentifier("notes.task.edit.done")
        }
    }

    // MARK: Pickers

    private var datePicker: some View {
        DatePicker(copy.dueDate, selection: Binding(
            get: { JarvisTaskFormat.date(due) ?? Date() },
            set: { setDue(JarvisTaskFormat.dateString($0)) }
        ), displayedComponents: .date)
            .datePickerStyle(.graphical)
            .labelsHidden()
            .padding(JarvisTaskMetrics.inset)
            .frame(minWidth: JarvisTaskMetrics.datePopoverWidth)
            .presentationCompactAdaptation(.popover)
    }

    private var timePicker: some View {
        VStack(spacing: JarvisTaskMetrics.gap) {
            DatePicker(copy.dueTime, selection: $timeDraft, displayedComponents: .hourAndMinute)
                .datePickerStyle(.wheel)
                .labelsHidden()
            HStack {
                if time != nil {
                    Button(copy[.removeDate]) {
                        timeOpen = false
                        setTime(nil)
                    }
                    .buttonStyle(JarvisDesignButtonStyle(.ghost, isSmall: true))
                }
                Spacer(minLength: 0)
                Button(copy.done) {
                    timeOpen = false
                    setTime(JarvisTaskFormat.timeString(timeDraft))
                }
                .buttonStyle(JarvisDesignButtonStyle(.primary, isSmall: true))
            }
        }
        .padding(JarvisTaskMetrics.inset)
        .frame(minWidth: JarvisTaskMetrics.timePopoverWidth)
        .presentationCompactAdaptation(.popover)
    }

    // MARK: Changes

    private func setDue(_ value: String?) {
        guard !isLocked else { return }
        due = value
        if value == nil { time = nil }
        save()
    }

    private func setTime(_ value: String?) {
        guard !isLocked else { return }
        time = value
        if value != nil, due == nil { due = today.isEmpty ? JarvisTaskFormat.dateString(Date()) : today }
        save()
    }

    private func setPriority(_ value: VaultTask.Priority) {
        guard !isLocked else { return }
        priority = value
        save()
    }

    private func setScope(_ value: VaultTaskScope) {
        guard !isLocked else { return }
        scope = value
        save()
    }

    /// Saves a changed title. An empty one goes back to the saved words; one over the limit stays, with the message
    /// showing why it is not saved. While a write is in flight it waits for the row to be free.
    private func commitTitle() {
        guard !finished else { return }
        if isLocked { pendingCommit = isDirty; return }
        pendingCommit = false
        if trimmedTitle.isEmpty { title = JarvisTaskTitle.plain(task.text); return }
        save()
    }

    private func save() {
        guard isDirty, validTitle else { return }
        onSave(JarvisTaskEdit(text: editedText, due: due, time: time, priority: priority,
                              scope: scope == task.scope ? nil : scope))
    }
}

// MARK: - A new task

/// What is typed for a new task, with any date, time or list the user changed by hand over what the words say.
struct JarvisTaskDraft: Equatable {
    struct Resolved: Equatable {
        let title: String
        let due: String?
        let time: String?
        let scope: VaultTaskScope
        let priority: VaultTask.Priority
    }

    var text = ""
    var due: String?
    var dueTouched = false
    var time: String?
    var timeTouched = false
    var scope: VaultTaskScope
    var scopeTouched = false
    var priority = VaultTask.Priority.normal

    func resolved(today: String) -> Resolved {
        // A day, time or list set by hand leaves the words that said it in the title: the owner's typing is never
        // dropped behind their back.
        var parts: JarvisTaskQuickAdd.Parts = .all
        if dueTouched { parts.remove(.date) }
        if timeTouched { parts.remove(.time) }
        if scopeTouched { parts.remove(.scope) }
        let parsed = JarvisTaskQuickAdd.parse(text, today: today, extracting: parts)
        let time = timeTouched ? self.time : parsed.time
        var due = dueTouched ? self.due : parsed.due
        if time != nil, due == nil { due = today }
        return Resolved(title: parsed.title, due: due, time: time,
                        scope: scopeTouched ? scope : (parsed.scope ?? scope), priority: priority)
    }

    func isValid(today: String) -> Bool {
        (2...JarvisTaskMetrics.titleLimit).contains(resolved(today: today).title.unicodeScalars.count)
    }

    /// Why Add is off, when it is the title that is wrong.
    func isTooLong(today: String) -> Bool {
        resolved(today: today).title.unicodeScalars.count > JarvisTaskMetrics.titleLimit
    }
}

struct JarvisTaskNewCard: View {
    @Binding var draft: JarvisTaskDraft
    let today: String
    let copy: JarvisNotesCopy
    let isSaving: Bool
    var focus: FocusState<Bool>.Binding
    let onSubmit: () -> Void
    let onCancel: () -> Void

    @Environment(\.jarvisDesign) private var design
    @State private var dateOpen = false
    @State private var timeOpen = false
    @State private var timeDraft = Date()

    var body: some View {
        let palette = design.palette
        let shape = RoundedRectangle(cornerRadius: JarvisTaskMetrics.cardRadius, style: .continuous)
        let resolved = draft.resolved(today: today)
        VStack(alignment: .leading, spacing: JarvisTaskMetrics.outerInset) {
            HStack(spacing: JarvisTaskMetrics.gap) {
                JarvisCheckMark(isChecked: false, size: JarvisTaskMetrics.checkboxEdit)
                    .frame(width: JarvisTaskMetrics.control, height: JarvisTaskMetrics.touch)
                    .accessibilityHidden(true)
                TextField(copy.titleField, text: $draft.text)
                    .font(JarvisFont.font(size: 15, weight: .semibold))
                    .foregroundStyle(palette.ink)
                    .tint(palette.accent)
                    .focused(focus)
                    .submitLabel(.done)
                    .onSubmit(onSubmit)
                    .disabled(isSaving)
                    .accessibilityIdentifier("notes.task.new.title")
                Button(action: onCancel) {
                    Image(systemName: JarvisTaskMetrics.close)
                        .font(JarvisFont.font(size: JarvisTaskMetrics.closeIcon, weight: .semibold))
                        .foregroundStyle(palette.inkMuted)
                        .frame(width: JarvisTaskMetrics.touch, height: JarvisTaskMetrics.touch)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(isSaving)
                .accessibilityLabel(copy.cancel)
                .accessibilityIdentifier("notes.task.new.cancel")
            }
            if draft.isTooLong(today: today) {
                Text(copy.titleTooLong())
                    .font(JarvisFont.font(size: 12))
                    .foregroundStyle(palette.critical)
                    .padding(.leading, JarvisTaskMetrics.newChipsIndent)
                    .accessibilityIdentifier("notes.task.new.titleTooLong")
            }
            JarvisTaskWrap(spacing: 4) {
                if let due = resolved.due {
                    JarvisTaskEditChip(
                        title: JarvisTaskFormat.due(date: due, time: nil, today: today, language: copy.language) ?? due,
                        systemImage: JarvisTaskMetrics.calendar, isOn: true, identifier: "notes.task.new.date"
                    ) { dateOpen = true }
                        .popover(isPresented: $dateOpen) { datePicker(current: due) }
                }
                if let time = resolved.time {
                    JarvisTaskEditChip(
                        title: JarvisNotesLocalization.formattedDueTime(time, language: copy.language),
                        systemImage: JarvisTaskMetrics.clock, isOn: true, identifier: "notes.task.new.time"
                    ) {
                        timeDraft = JarvisTaskFormat.time(time) ?? Date()
                        timeOpen = true
                    }
                    .popover(isPresented: $timeOpen) { timePicker }
                }
                JarvisTaskEditChip(
                    title: resolved.scope == .work ? copy.work : copy.personal, isOn: true,
                    identifier: "notes.task.new.scope"
                ) {
                    draft.scope = resolved.scope == .work ? .personal : .work
                    draft.scopeTouched = true
                }
            }
            .padding(.leading, JarvisTaskMetrics.newChipsIndent)
            .disabled(isSaving)
        }
        .padding(JarvisTaskMetrics.inset)
        .background { shape.fill(palette.accent.opacity(0.05)) }
        .overlay { shape.strokeBorder(palette.accent.opacity(0.55), lineWidth: 1) }
        .padding(JarvisTaskMetrics.outerInset)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("notes.task.new")
    }

    private func datePicker(current: String) -> some View {
        VStack(spacing: JarvisTaskMetrics.gap) {
            DatePicker(copy.dueDate, selection: Binding(
                get: { JarvisTaskFormat.date(current) ?? Date() },
                set: {
                    draft.due = JarvisTaskFormat.dateString($0)
                    draft.dueTouched = true
                }
            ), displayedComponents: .date)
                .datePickerStyle(.graphical)
                .labelsHidden()
            Button(copy[.removeDate]) {
                dateOpen = false
                draft.due = nil
                draft.dueTouched = true
                draft.time = nil
                draft.timeTouched = true
            }
            .buttonStyle(JarvisDesignButtonStyle(.ghost, isSmall: true))
        }
        .padding(JarvisTaskMetrics.inset)
        .frame(minWidth: JarvisTaskMetrics.datePopoverWidth)
        .presentationCompactAdaptation(.popover)
    }

    private var timePicker: some View {
        VStack(spacing: JarvisTaskMetrics.gap) {
            DatePicker(copy.dueTime, selection: $timeDraft, displayedComponents: .hourAndMinute)
                .datePickerStyle(.wheel)
                .labelsHidden()
            HStack {
                Button(copy[.removeDate]) {
                    timeOpen = false
                    draft.time = nil
                    draft.timeTouched = true
                }
                .buttonStyle(JarvisDesignButtonStyle(.ghost, isSmall: true))
                Spacer(minLength: 0)
                Button(copy.done) {
                    timeOpen = false
                    draft.time = JarvisTaskFormat.timeString(timeDraft)
                    draft.timeTouched = true
                }
                .buttonStyle(JarvisDesignButtonStyle(.primary, isSmall: true))
            }
        }
        .padding(JarvisTaskMetrics.inset)
        .frame(minWidth: JarvisTaskMetrics.timePopoverWidth)
        .presentationCompactAdaptation(.popover)
    }
}

/// The bar above the keyboard while a task is being written (`.jv-pkb__tools`): the pill from Notes with Today,
/// Repeat, priority and note, and Add beside it. Repeat and note are drawn but off until the backend has them.
struct JarvisTaskKeyboardBar: View {
    @Binding var draft: JarvisTaskDraft
    let today: String
    let copy: JarvisNotesCopy
    let isSaving: Bool
    /// An earlier Add ended without a clear answer, so a second one could duplicate the task.
    let isUnconfirmed: Bool
    let onAdd: () -> Void

    var body: some View {
        let isToday = draft.resolved(today: today).due == today
        HStack(spacing: JarvisTaskMetrics.gap) {
            JarvisFloatingBar(isHug: true, showsSearch: false) {
                JarvisFloatingBarButton(title: copy.today, systemImage: JarvisTaskMetrics.calendar, showsTitle: true, isExpanded: isToday,
                                        identifier: "notes.task.new.today") {
                    draft.due = isToday ? nil : today
                    draft.dueTouched = true
                    if isToday { draft.time = nil; draft.timeTouched = true }
                }
                JarvisFloatingBarButton(title: copy[.repeatTitle], systemImage: JarvisTaskMetrics.repeatIcon, showsTitle: true) {}
                    .disabled(true)
                    .opacity(0.4)
                JarvisFloatingBarButton(title: copy.priority, systemImage: JarvisTaskMetrics.priorityIcon, isExpanded: draft.priority != .normal,
                                        identifier: "notes.task.new.priority") {
                    switch draft.priority {
                    case .normal: draft.priority = .medium
                    case .medium: draft.priority = .high
                    case .high: draft.priority = .normal
                    }
                }
                JarvisFloatingBarButton(title: copy[.noteRow], systemImage: JarvisTaskMetrics.noteIcon) {}
                    .disabled(true)
                    .opacity(0.4)
            }
            Spacer(minLength: 0)
            Button(copy[.addTask], action: onAdd)
                .buttonStyle(JarvisDesignButtonStyle(.primary))
                .disabled(isSaving || isUnconfirmed || !draft.isValid(today: today))
                .accessibilityIdentifier("notes.task.new.add")
        }
        .padding(.horizontal, JarvisTaskMetrics.cardGutter)
        .padding(.vertical, JarvisTaskMetrics.outerInset)
    }
}
