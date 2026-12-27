import JarvisCore
import SwiftUI

/// The inline editor from ScreenPhoneCalendarEdit. In the Agenda it grows inside the list with every field; in the
/// day view and Month it is the short box at the event, with place, busy, notes and the note link behind one disclosure.
/// A new event always shows every field, wherever it was started, the same as Agenda's Create (build 191).
struct JarvisCalendarEditorBox: View {
    let session: JarvisCalendarEditSession
    let model: JarvisCalendarModel
    var isShort = false
    /// The tallest the box may be. The fields scroll inside it and the footer stays in view.
    var maxHeight: CGFloat?
    /// The day view lays the box over other events, so it stays solid there.
    var isFloating = false

    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    @State private var showsMore = false
    @State private var showsCalendarPicker = false
    @State private var confirmsDelete = false
    @State private var confirmsDiscardDraft = false
    @State private var fieldsHeight: CGFloat = 0
    @State private var footerHeight: CGFloat = 0
    /// Fits the longest field label ("Calendar", "Show as") at the reading size, growing with Dynamic Type.
    @ScaledMetric(relativeTo: .caption) private var labelWidth = JarvisCalendarMetrics.fieldLabelWidth

    private static let reminderPresets = [0, 5, 10, 30, 60, 1_440, 10_080]
    private static let weekdays: [(number: Int, letter: String, name: String)] = [
        (2, "M", "Monday"), (3, "T", "Tuesday"), (4, "W", "Wednesday"), (5, "T", "Thursday"),
        (6, "F", "Friday"), (7, "S", "Saturday"), (1, "S", "Sunday"),
    ]

    private var palette: JarvisDesignPalette { design.palette }
    private var format: JarvisCalendarFormat { model.format }
    private var shape: RoundedRectangle {
        RoundedRectangle(cornerRadius: theme.radius.card, style: .continuous)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: theme.spacing.medium) {
            if session.phase == .loading {
                HStack { Spacer(); JarvisLoadingView(size: .inline); Spacer() }
            } else if session.readOnly {
                readOnlyBody.jarvisTypeBoundary()
            } else {
                editBody.jarvisTypeBoundary()
            }
        }
        .padding(theme.spacing.medium)
        .background {
            // The floating box hides the events under it, but follows the backdrop.
            if isFloating {
                JarvisFloatingFill(shape: shape)
            } else {
                shape.fill(JarvisSurfaceStyle(color: palette.surfaceRaised))
            }
        }
        .overlay(shape.strokeBorder(palette.lineStrong, lineWidth: 1))
        .environment(\.calendar, session.calendar)
        .environment(\.timeZone, session.calendar.timeZone)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("calendar.editor")
        .task(id: session.occurrence.id) { await session.load() }
        .sheet(isPresented: $showsCalendarPicker) {
            JarvisCalendarPickerSheet(model: model, selectedId: session.active.calendarId) { info in
                session.update { $0.calendarId = info.id }
                model.setNewEventCalendar(info)
            }
        }
    }

    private var deleteTitle: String {
        switch session.scope {
        case .event: "Delete this event"
        case .following: "Delete this and later events"
        case .all: "Delete the whole series"
        }
    }

    // MARK: Read only

    private var readOnlyBody: some View {
        let draft = session.occurrence
        return VStack(alignment: .leading, spacing: theme.spacing.small) {
            Text(draft.title)
                .font(JarvisFont.font(size: 15, weight: .semibold))
                .foregroundStyle(palette.ink)
                .accessibilityIdentifier("calendar.editor.title")
            Text(whenText(draft))
                .font(JarvisFont.font(size: 13))
                .foregroundStyle(palette.inkMuted)
            if !draft.location.isEmpty { plainLine("mappin.and.ellipse", draft.location) }
            if let name = session.calendarName { plainLine("calendar", name) }
            if !draft.description.isEmpty {
                Text(draft.description)
                    .font(JarvisFont.font(size: 13))
                    .foregroundStyle(palette.ink)
                    .fixedSize(horizontal: false, vertical: true)
            }
            JarvisStatusBanner(systemImage: "lock", title: "This calendar is read only.",
                               message: "Change the event where it was made.")
            HStack {
                Spacer()
                JarvisLabelledButton(title: "Done", identifier: "calendar.editor.done", isCompact: true, role: .primary) {
                    Task { await model.closeEditor() }
                }
            }
        }
    }

    private func plainLine(_ icon: String, _ text: String) -> some View {
        HStack(spacing: theme.spacing.xSmall) {
            JarvisIcon(systemName: icon).foregroundStyle(palette.inkFaint)
            Text(text).font(JarvisFont.font(size: 13)).foregroundStyle(palette.inkMuted)
        }
    }

    private func whenText(_ draft: CalendarEventDraft) -> String {
        if draft.allDay { return "\(format.fullDay(draft.start)) · All day" }
        return "\(format.fullDay(draft.start)) · \(format.time(draft.start)) to \(format.time(draft.end))"
    }

    // MARK: Editing

    private var editBody: some View {
        VStack(alignment: .leading, spacing: theme.spacing.xSmall) {
            fieldsArea
            JarvisDivider()
            footer
                .jarvisTypeBoundary()
                .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { footerHeight = $0 }
        }
    }

    /// The fields. With a `maxHeight` (the day view's box) they scroll inside the box when they do not fit, and the
    /// footer stays below them.
    @ViewBuilder private var fieldsArea: some View {
        if let limit = fieldsLimit {
            ScrollView {
                fields
                    .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { fieldsHeight = $0 }
            }
            .scrollIndicators(.hidden)
            .scrollBounceBehavior(.basedOnSize)
            .frame(height: fieldsHeight > 0 ? min(fieldsHeight, limit) : nil)
        } else {
            fields
        }
    }

    private var fieldsLimit: CGFloat? {
        maxHeight.map { cap in
            let chrome = theme.spacing.medium * 2 + theme.spacing.xSmall * 2 + JarvisCalendarMetrics.eventRing + footerHeight
            return max(JarvisCalendarMetrics.editorMinimumFields, cap - chrome)
        }
    }

    /// Each group of rows is its own type (`jarvisTypeBoundary`, #2454): as one type the fields overflowed the phone's
    /// main-thread stack when an event opened.
    private var fields: some View {
        VStack(alignment: .leading, spacing: theme.spacing.xSmall) {
            titleField.jarvisTypeBoundary()
            JarvisDivider()
            if session.isInstance { applyTo.jarvisTypeBoundary() }
            whenRows.jarvisTypeBoundary()
            if session.showsRepeat { repeatRows.jarvisTypeBoundary() } else { reminderRow.jarvisTypeBoundary() }
            calendarRow.jarvisTypeBoundary()
            if !isShort || showsMore || session.isNew {
                Group {
                    placeField
                    busyRow
                    workRow.jarvisTypeBoundary()
                    notesField
                    noteLink
                }
                .jarvisTypeBoundary()
            } else {
                JarvisTextButton(title: "Place, notes and more", identifier: "calendar.editor.more") { showsMore = true }
            }
            notices.jarvisTypeBoundary()
        }
        .disabled(session.fieldsLocked)
        .jarvisTypeBoundary()
    }

    private var titleField: some View {
        HStack(spacing: theme.spacing.small) {
            Capsule()
                .fill(JarvisCalendarPalette.colour(slot: model.colourSlot(calendarId: session.active.calendarId), palette: palette))
                .frame(width: JarvisCalendarMetrics.colourBar, height: JarvisCalendarMetrics.rowBarHeight / 2)
            TextField("Title", text: text(\.title), prompt: Text("Title").foregroundStyle(palette.inkFaint))
                .font(JarvisFont.font(size: 15, weight: .semibold))
                .foregroundStyle(palette.ink)
                .tint(palette.accent)
                .accessibilityIdentifier("calendar.editor.title")
        }
        .frame(minHeight: JarvisCalendarMetrics.fieldRowHeight + JarvisCalendarMetrics.chipHitInset)
    }

    private func fieldRow<Content: View>(_ label: String, @ViewBuilder content: () -> Content) -> some View {
        HStack(alignment: .top, spacing: theme.spacing.small) {
            Text(label)
                .font(JarvisFont.font(size: 12))
                .foregroundStyle(palette.inkMuted)
                .lineLimit(1)
                .frame(width: labelWidth, height: JarvisCalendarMetrics.fieldRowHeight, alignment: .leading)
            content()
            Spacer(minLength: 0)
        }
    }

    private func text(_ keyPath: WritableKeyPath<CalendarEventDraft, String>) -> Binding<String> {
        Binding(get: { session.active[keyPath: keyPath] }, set: { value in session.update { $0[keyPath: keyPath] = value } })
    }

    private var applyTo: some View {
        VStack(alignment: .leading, spacing: theme.spacing.xSmall) {
            Text("Apply to").font(JarvisFont.font(size: 12)).foregroundStyle(palette.inkMuted)
            JarvisSegmentedBar(
                title: "Apply to", identifierPrefix: "calendar.editor.scope",
                items: JarvisCalendarApplyScope.allCases.map {
                    JarvisTabItem(tag: $0, title: $0.title, identifier: "calendar.editor.scope.\($0.rawValue)")
                },
                selection: Binding(get: { session.scope }, set: { value in Task { await session.choose(value) } })
            )
        }
    }

    // MARK: When

    private var toLabel: some View {
        Text("to")
            .font(JarvisFont.font(size: 12))
            .foregroundStyle(palette.inkFaint)
            .frame(height: JarvisCalendarMetrics.fieldRowHeight)
    }

    private var whenRows: some View {
        let draft = session.active
        let dateChip = JarvisCalendarDateChip(
            title: "Date", text: format.dayMonthYear(draft.start),
            selection: Binding(get: { draft.start }, set: { session.setStart($0) }),
            components: .date, identifier: "calendar.editor.date"
        )
        let allDayChip = JarvisCalendarChip(title: "All day", isOn: draft.allDay, identifier: "calendar.editor.allDay") {
            session.setAllDay(!draft.allDay)
        }
        let sameDay = format.isSameDay(draft.start, draft.end)
        let timed = Group {
            JarvisCalendarDateChip(
                title: "Start", text: format.time(draft.start),
                selection: Binding(get: { draft.start }, set: { session.setStart($0) }),
                components: .hourAndMinute, identifier: "calendar.editor.start"
            )
            toLabel
            JarvisCalendarDateChip(
                title: "End", text: sameDay ? format.time(draft.end) : format.dayMonthYear(draft.end) + " " + format.time(draft.end),
                selection: Binding(get: { draft.end }, set: { session.setEnd($0) }), minimum: draft.start,
                components: sameDay ? .hourAndMinute : [.date, .hourAndMinute], identifier: "calendar.editor.end"
            )
        }
        return VStack(alignment: .leading, spacing: theme.spacing.xSmall) {
            if draft.allDay {
                fieldRow("When") {
                    dateChip
                    toLabel
                    JarvisCalendarDateChip(
                        title: "Last day", text: format.dayMonthYear(format.addDays(-1, to: draft.end)),
                        selection: Binding(
                            get: { format.addDays(-1, to: draft.end) },
                            set: { session.setEnd(format.addDays(1, to: $0)) }
                        ), minimum: format.startOfDay(draft.start), components: .date, identifier: "calendar.editor.lastDay"
                    )
                    allDayChip
                }
            } else {
                ViewThatFits(in: .horizontal) {
                    fieldRow("When") { dateChip; timed; allDayChip }
                    VStack(alignment: .leading, spacing: theme.spacing.xSmall) {
                        fieldRow("When") { dateChip; allDayChip }
                        fieldRow("Time") { timed }
                    }
                }
            }
        }
    }

    // MARK: Repeat

    private var isCustomRepeat: Bool {
        let rule = session.repeatRule
        guard rule.choice != .never else { return false }
        return rule.choice == .other || session.customRepeatOpen || rule.interval != 1 || rule.end != .never
            || (rule.choice == .weekly && rule.weekdays.count > 1)
    }

    private var repeatRows: some View {
        let rule = session.repeatRule
        let custom = isCustomRepeat
        let summary: String = switch (rule.choice, custom) {
        case (.never, _): "Does not repeat"
        case (.other, _): "Repeats"
        case (_, true): "Custom"
        case (.daily, _): "Daily"
        case (.weekly, _): "Weekly"
        case (.monthly, _): "Monthly"
        default: "Yearly"
        }
        // The repeat summary is never cut short: when it and the reminder do not fit on one row, the reminder takes
        // its own row (#2436).
        return VStack(alignment: .leading, spacing: theme.spacing.xSmall) {
            ViewThatFits(in: .horizontal) {
                fieldRow("Repeat") {
                    repeatMenu(summary: summary, rule: rule)
                    Spacer(minLength: theme.spacing.small)
                    reminderMenu
                }
                VStack(alignment: .leading, spacing: theme.spacing.xSmall) {
                    fieldRow("Repeat") { repeatMenu(summary: summary, rule: rule) }
                    fieldRow("Remind") { reminderMenu }
                }
            }
            if custom { repeatBox }
        }
    }

    private func repeatMenu(summary: String, rule: JarvisCalendarRecurrenceDraft) -> some View {
        Menu {
            repeatOption("Never", .never)
            repeatOption("Daily", .daily)
            repeatOption("Weekly", .weekly)
            repeatOption("Monthly", .monthly)
            repeatOption("Yearly", .yearly)
            Button("Custom") {
                if rule.choice == .never {
                    session.updateRepeat { rule, start, calendar in rule.choose(.weekly, anchor: start, calendar: calendar) }
                }
                session.customRepeatOpen = true
            }
            .accessibilityIdentifier("calendar.editor.repeat.custom")
        } label: {
            JarvisCalendarChipLabel(title: summary, systemImage: "repeat", trailingImage: "chevron.down",
                                    isOn: rule.choice != .never)
        }
        .menuIndicator(.hidden)
        .accessibilityIdentifier("calendar.editor.repeat.menu")
    }

    private func repeatOption(_ title: String, _ choice: JarvisCalendarRecurrenceDraft.Choice) -> some View {
        Button(title) {
            session.customRepeatOpen = false
            session.updateRepeat { rule, start, calendar in rule.choose(choice, anchor: start, calendar: calendar) }
        }
        .accessibilityIdentifier("calendar.editor.repeat.\(choice.rawValue)")
    }

    @ViewBuilder private var repeatBox: some View {
        let rule = session.repeatRule
        VStack(alignment: .leading, spacing: theme.spacing.small) {
            if rule.choice == .other {
                Text("This repeat stays as it is. Choose one above to replace it.")
                    .font(JarvisFont.font(size: 12))
                    .foregroundStyle(palette.inkMuted)
            } else {
                Stepper(value: Binding(get: { rule.interval }, set: { value in
                    session.updateRepeat { rule, _, _ in rule.setInterval(value) }
                }), in: 1...99) {
                    Text(rule.interval == 1 ? "Every \(rule.unitName)" : "Every \(rule.interval) \(rule.unitNamePlural)")
                        .font(JarvisFont.font(size: 13))
                        .foregroundStyle(palette.ink)
                }
                if rule.choice == .weekly { weekdayCircles(rule) }
                HStack(spacing: theme.spacing.xSmall) {
                    Text("Ends").font(JarvisFont.font(size: 12)).foregroundStyle(palette.inkMuted)
                    endChip("Never", .never, rule)
                    endChip("On date", .onDate, rule)
                    endChip("After", .afterCount, rule)
                }
                if rule.end == .onDate {
                    DatePicker("Last date", selection: Binding(
                        get: { rule.until ?? session.active.start },
                        set: { value in session.updateRepeat { rule, _, calendar in rule.setUntil(value, calendar: calendar) } }
                    ), displayedComponents: .date)
                        .environment(\.calendar, session.repeatCalendar)
                        .environment(\.timeZone, session.repeatCalendar.timeZone)
                } else if rule.end == .afterCount {
                    Stepper(value: Binding(get: { rule.count }, set: { value in
                        session.updateRepeat { rule, _, _ in rule.setCount(value) }
                    }), in: 1...999) {
                        Text("\(rule.count) times").font(JarvisFont.font(size: 13)).foregroundStyle(palette.ink)
                    }
                }
                if rule.hasCustomWeekdayClauses && !rule.weekdaysEdited {
                    Text("The weekday pattern of this series is custom and stays unless you pick days.")
                        .font(JarvisFont.font(size: 12))
                        .foregroundStyle(palette.inkMuted)
                }
                nextDates(rule)
            }
        }
        .padding(theme.spacing.small)
        .background(palette.fillField, in: RoundedRectangle(cornerRadius: theme.radius.control, style: .continuous))
    }

    private func endChip(_ title: String, _ end: JarvisCalendarRecurrenceDraft.End, _ rule: JarvisCalendarRecurrenceDraft) -> some View {
        JarvisCalendarChip(title: title, isOn: rule.end == end, identifier: "calendar.editor.ends.\(end.rawValue)") {
            session.updateRepeat { rule, start, calendar in rule.setEnd(end, anchor: start, calendar: calendar) }
        }
    }

    private func weekdayCircles(_ rule: JarvisCalendarRecurrenceDraft) -> some View {
        HStack(spacing: theme.spacing.xSmall) {
            ForEach(Self.weekdays, id: \.number) { day in
                let on = rule.weekdays.contains(day.number)
                Button {
                    var days = rule.weekdays
                    if on {
                        guard days.count > 1 else { return }
                        days.removeAll { $0 == day.number }
                    } else {
                        days.append(day.number)
                    }
                    session.updateRepeat { rule, _, _ in rule.setWeekdays(days) }
                } label: {
                    Text(day.letter)
                        .font(JarvisFont.font(size: 12, weight: .medium))
                        .foregroundStyle(on ? palette.onAccent : palette.ink)
                        .frame(width: JarvisCalendarMetrics.weekdayCircle, height: JarvisCalendarMetrics.weekdayCircle)
                        .background(on ? palette.accent : palette.fillControl, in: Circle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(day.name)
                .accessibilityAddTraits(on ? .isSelected : [])
                .accessibilityIdentifier("calendar.editor.weekday.\(day.number)")
            }
        }
    }

    @ViewBuilder private func nextDates(_ rule: JarvisCalendarRecurrenceDraft) -> some View {
        let dates = rule.nextDates(after: session.active.start, count: 3, calendar: session.repeatCalendar)
        if !dates.isEmpty {
            Text("Next: " + dates.map { format.dayMonthYear($0) }.joined(separator: ", "))
                .font(JarvisFont.font(size: 12))
                .foregroundStyle(palette.inkMuted)
        }
    }

    // MARK: Reminders, calendar, busy

    private func reminderTitle(_ minutes: Int) -> String {
        switch minutes {
        case 0: return "At the start"
        case 1..<60: return "\(minutes) min before"
        case 60..<1_440: return minutes % 60 == 0 ? "\(minutes / 60) h before" : "\(minutes) min before"
        case 1_440..<10_080 where minutes % 1_440 == 0: return minutes / 1_440 == 1 ? "1 day before" : "\(minutes / 1_440) days before"
        default:
            let weeks = minutes / 10_080
            return minutes % 10_080 == 0 ? (weeks == 1 ? "1 week before" : "\(weeks) weeks before") : "\(minutes / 60) h before"
        }
    }

    private var reminderRow: some View {
        fieldRow("Remind") { reminderMenu }
    }

    private func reminderSummary(_ reminders: JarvisCalendarReminders) -> String {
        if reminders.useDefault { return "Default" }
        let sorted = reminders.minutes.sorted()
        switch sorted.count {
        case 0: return "No reminder"
        case 1: return reminderTitle(sorted[0]).replacingOccurrences(of: " before", with: "")
        default: return "\(sorted.count) reminders"
        }
    }

    private var reminderMenu: some View {
        let reminders = session.active.reminders
        let options = Array(Set(Self.reminderPresets + reminders.minutes)).sorted()
        return Menu {
            Toggle("Calendar default", isOn: Binding(
                get: { reminders.useDefault },
                set: { on in session.update { $0.reminders = JarvisCalendarReminders(useDefault: on, minutes: []) } }
            ))
            .accessibilityIdentifier("calendar.editor.remind.default")
            Toggle("No reminder", isOn: Binding(
                get: { !reminders.useDefault && reminders.minutes.isEmpty },
                set: { _ in session.update { $0.reminders = JarvisCalendarReminders(useDefault: false, minutes: []) } }
            ))
            .accessibilityIdentifier("calendar.editor.remind.none")
            ForEach(options, id: \.self) { minutes in
                let on = reminders.minutes.contains(minutes)
                Toggle(reminderTitle(minutes), isOn: Binding(
                    get: { on },
                    set: { value in
                        session.update { draft in
                            let rest = draft.reminders.minutes.filter { $0 != minutes }
                            draft.reminders = JarvisCalendarReminders(useDefault: false, minutes: value ? rest + [minutes] : rest)
                        }
                    }
                ))
                .disabled(!on && reminders.minutes.count >= JarvisCalendarReminders.maximumCount)
                .accessibilityIdentifier("calendar.editor.remind.\(minutes)")
            }
        } label: {
            JarvisCalendarChipLabel(title: reminderSummary(reminders), systemImage: "bell", trailingImage: "chevron.down",
                                    isOn: !reminders.useDefault && !reminders.minutes.isEmpty)
        }
        .menuIndicator(.hidden)
        .accessibilityIdentifier("calendar.editor.remind.menu")
    }

    @ViewBuilder private var calendarRow: some View {
        let writable = model.writableCalendars
        if session.isNew && writable.count > 1 {
            fieldRow("Calendar") {
                if writable.count <= 3 {
                    // Whole names in a row that scrolls sideways, never pills cut off at the card's edge.
                    ScrollView(.horizontal) {
                        HStack(spacing: theme.spacing.xSmall) {
                            ForEach(writable) { info in
                                JarvisCalendarChip(title: info.name, isOn: session.active.calendarId == info.id,
                                                   identifier: "calendar.editor.calendar.\(info.id)") {
                                    session.update { $0.calendarId = info.id }
                                    model.setNewEventCalendar(info)
                                }
                            }
                        }
                    }
                    .scrollIndicators(.hidden)
                } else {
                    JarvisCalendarChip(title: writable.first { $0.id == session.active.calendarId }?.name ?? "Choose",
                                       systemImage: "chevron.up.chevron.down", isOn: true,
                                       identifier: "calendar.editor.calendar.pick") { showsCalendarPicker = true }
                }
            }
        } else if let name = session.calendarName {
            fieldRow("Calendar") {
                HStack(spacing: theme.spacing.xSmall) {
                    Circle()
                        .fill(JarvisCalendarPalette.colour(slot: model.colourSlot(calendarId: session.active.calendarId), palette: palette))
                        .frame(width: JarvisCalendarMetrics.calendarDot, height: JarvisCalendarMetrics.calendarDot)
                    Text(name).font(JarvisFont.font(size: 13)).foregroundStyle(palette.ink)
                }
                .frame(height: JarvisCalendarMetrics.fieldRowHeight)
            }
        }
    }

    private var busyRow: some View {
        fieldRow("Show as") {
            JarvisCalendarChip(title: "Busy", isOn: session.active.busy, identifier: "calendar.editor.busy") {
                session.update { $0.busy = true }
            }
            JarvisCalendarChip(title: "Free", isOn: !session.active.busy, identifier: "calendar.editor.free") {
                session.update { $0.busy = false }
            }
        }
    }

    /// "Add to work calendar" (#2443), as on the desktop: shown only when the calendar says whether the event goes to
    /// the work calendar, and off and locked, with one line why, while the event shows as free.
    @ViewBuilder private var workRow: some View {
        switch session.workMirrorSwitch {
        case .hidden:
            EmptyView()
        case .lockedFree:
            fieldRow("Work") {
                VStack(alignment: .leading, spacing: theme.spacing.xxSmall) {
                    Toggle("Add to work calendar", isOn: .constant(false))
                        .toggleStyle(JarvisToggleStyle())
                        .disabled(true)
                        .accessibilityIdentifier("calendar.editor.work")
                    Text(JarvisWorkMirrorSwitch.freeExplanation)
                        .font(JarvisFont.font(size: 12))
                        .foregroundStyle(palette.inkMuted)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        case .editable(let isOn):
            fieldRow("Work") {
                Toggle("Add to work calendar", isOn: Binding(get: { isOn }, set: { session.setWorkMirror($0) }))
                    .toggleStyle(JarvisToggleStyle())
                    .accessibilityIdentifier("calendar.editor.work")
            }
        }
    }

    private var placeField: some View {
        fieldRow("Place") {
            TextField("Place", text: text(\.location), prompt: Text("Add a place").foregroundStyle(palette.inkFaint))
                .font(JarvisFont.font(size: 13))
                .foregroundStyle(palette.ink)
                .tint(palette.accent)
                .accessibilityIdentifier("calendar.editor.location")
                .frame(height: JarvisCalendarMetrics.fieldRowHeight)
        }
    }

    private var notesField: some View {
        fieldRow("Notes") {
            TextField("Notes", text: text(\.description), prompt: Text("Add notes").foregroundStyle(palette.inkFaint),
                      axis: .vertical)
                .font(JarvisFont.font(size: 13))
                .foregroundStyle(palette.ink)
                .tint(palette.accent)
                .lineLimit(1...8)
                .accessibilityIdentifier("calendar.editor.description")
                .frame(minHeight: JarvisCalendarMetrics.fieldRowHeight, alignment: .top)
        }
    }

    @ViewBuilder private var noteLink: some View {
        if session.active.noteId != nil {
            HStack(spacing: theme.spacing.xSmall) {
                JarvisIcon(systemName: "doc.text").foregroundStyle(palette.inkMuted)
                Text("Linked Jarvis note").font(JarvisFont.font(size: 13)).foregroundStyle(palette.ink)
                Spacer()
                JarvisTextButton(title: "Remove link", identifier: "calendar.editor.note.remove") {
                    session.update { $0.noteId = nil }
                }
            }
        }
    }

    // MARK: Notices and footer

    @ViewBuilder private var notices: some View {
        if let invalid = session.invalid {
            JarvisFailureNotice(title: invalid)
        }
        if let scopeNotice = session.scopeNotice {
            JarvisFailureNotice(title: scopeNotice)
        }
        if let refusal = session.refusal {
            JarvisFailureNotice(title: "This change was refused", message: refusal)
        }
        if session.canKeepOriginal {
            JarvisFailureNotice(
                title: "Check Apple Calendar",
                message: "Check this date and later dates for a second series. If only the original remains, keep it and leave your edits unsaved.",
                actionTitle: "Keep original"
            ) { Task { await session.keepOriginal() } }
        }
        if let notice = session.recoveryNotice {
            JarvisStatusBanner(systemImage: "calendar", title: notice)
        }
        if let failure = session.failure {
            JarvisFailureNotice(
                title: failure, message: session.phase == .failed || !session.draftStored ? nil : "Kept on this phone until it is sent.",
                actionTitle: "Retry"
            ) { Task { if session.phase == .failed { await session.load() } else { await session.save() } } }
        }
        if session.deletedOnServer {
            JarvisStatusBanner(
                systemImage: "trash", title: "This event was deleted in the calendar",
                message: "Your changes are kept on this phone. Discard them, or create the event again yourself.",
                isBad: true
            )
        }
        if session.draftStored, !session.isNew, session.failure == nil, session.conflict == nil, !session.deletedOnServer,
           !session.canKeepOriginal, session.recoveryNotice == nil {
            JarvisInlineTag(title: "Kept on this phone, waiting to be sent", isAccent: true)
        }
        if let latest = session.conflict {
            VStack(alignment: .leading, spacing: theme.spacing.xSmall) {
                JarvisStatusBanner(systemImage: "arrow.triangle.2.circlepath", title: "The calendar changed",
                                   message: "Latest: \(latest.title) · \(format.time(latest.start))")
                HStack(spacing: theme.spacing.small) {
                    JarvisLabelledButton(title: "Use calendar version", identifier: "calendar.editor.useLatest",
                                         isCompact: true) { session.useLatest() }
                    JarvisLabelledButton(title: "Keep my changes", identifier: "calendar.editor.keepChanges",
                                         isCompact: true) { session.keepMyChanges() }
                }
            }
        }
    }

    private var footer: some View {
        HStack(spacing: theme.spacing.small) {
            if !session.isNew, session.offersDelete {
                JarvisLabelledButton(title: "Delete", systemImage: "trash", identifier: "calendar.editor.delete",
                                     isBusy: false, isDisabled: !session.canDelete,
                                     isDestructive: true, isCompact: true) {
                    if session.isRepeating { confirmsDelete = true } else { Task { await session.delete() } }
                }
                // On the button, so the choice opens by it rather than at the middle of the editor (build 188).
                .confirmationDialog(deleteTitle, isPresented: $confirmsDelete, titleVisibility: .visible) {
                    Button(deleteTitle, role: .destructive) { Task { await session.delete() } }
                    Button("Cancel", role: .cancel) {}
                }
            } else if !session.isNew {
                Text("Delete in Apple Calendar").font(JarvisFont.font(size: 12)).foregroundStyle(palette.inkFaint)
            }
            if session.isSaving {
                Text("Saving").font(JarvisFont.font(size: 12)).foregroundStyle(palette.inkFaint)
            }
            Spacer()
            if session.draftStored {
                JarvisTextButton(title: "Discard changes", identifier: "calendar.editor.discardDraft") {
                    confirmsDiscardDraft = true
                }
                .confirmationDialog(
                    "Discard the unsaved changes?", isPresented: $confirmsDiscardDraft, titleVisibility: .visible
                ) {
                    Button("Discard changes", role: .destructive) { model.closeEditorDiscarding() }
                    Button("Cancel", role: .cancel) {}
                } message: {
                    Text("The copy kept on this phone is deleted. The event in the calendar does not change.")
                }
                .disabled(session.isDeleting)
                // A new event has nothing in the calendar to keep: Discard changes or Done are the only exits.
                if !session.isNew {
                    JarvisTextButton(title: "Close", identifier: "calendar.editor.keep") {
                        model.closeEditorKeepingDraft()
                    }
                    .disabled(session.isDeleting)
                }
            } else if session.isNew || session.needsDone || session.failure != nil || session.refusal != nil
                || session.invalid != nil || session.scopeNotice != nil {
                JarvisTextButton(title: session.isNew ? "Discard changes" : "Close without saving",
                                 identifier: "calendar.editor.discard") {
                    model.closeEditorDiscarding()
                }
                .disabled(session.isDeleting)
            }
            JarvisLabelledButton(title: "Done", identifier: "calendar.editor.done", isBusy: session.isSaving,
                                 isCompact: true, role: .primary) {
                Task { await model.closeEditor(confirmed: true) }
            }
        }
    }
}
