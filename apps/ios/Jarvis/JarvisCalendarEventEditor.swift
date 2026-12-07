import JarvisCore
import SwiftUI

private enum CalendarEditScope: String, CaseIterable, Identifiable {
    case event
    case series

    var id: String { rawValue }
    var title: String { self == .event ? "This event" : "Entire series" }
}

struct CalendarEventDraft: Identifiable, Equatable {
    var id: String
    var version: String?
    var isNew: Bool
    var recurringEventId: String?
    var recurrence: [String]?
    var timeZone: String?
    var title: String
    var start: Date
    var end: Date
    var allDay: Bool
    var location: String
    var description: String
    var hasVersion: Bool { version?.isEmpty == false }

    init(_ event: JarvisTodayCalendarEntry) {
        id = event.id
        version = event.etag
        isNew = false
        recurringEventId = event.recurringEventId
        recurrence = event.recurrence
        timeZone = event.timeZone
        title = event.title
        start = event.start
        end = event.end
        allDay = event.allDay == true
        location = event.location ?? ""
        description = event.description ?? ""
    }

    init(start: Date) {
        id = UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased()
        version = nil
        isNew = true
        recurringEventId = nil
        recurrence = nil
        timeZone = nil
        title = ""
        self.start = start
        end = start.addingTimeInterval(3600)
        allDay = false
        location = ""
        description = ""
    }

    func valid(calendar: Calendar, repeatRule: JarvisCalendarRecurrenceDraft?) -> Bool {
        guard !title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return false }
        let validRange = allDay ? calendar.startOfDay(for: start) < calendar.startOfDay(for: end) : start < end
        return validRange && (repeatRule?.valid(anchor: start, calendar: calendar) ?? true)
    }
}

struct CalendarEventEditor: View {
    @Environment(\.dismiss) private var dismiss
    let source: JarvisBackendCalendarSource?
    let calendar: Calendar
    let onSaved: () async -> Void

    @State private var occurrence: CalendarEventDraft
    @State private var series = CalendarEventDraft(start: .now)
    @State private var scope: CalendarEditScope
    @State private var occurrenceBaseline: CalendarEventDraft?
    @State private var seriesBaseline: CalendarEventDraft?
    @State private var repeatRule = JarvisCalendarRecurrenceDraft()
    @State private var isLoading = false
    @State private var isLoadingSeries = false
    @State private var isSaving = false
    @State private var detailsLoaded = false
    @State private var seriesLoaded = false
    @State private var error: String?
    @State private var retryLoadAvailable = false
    @State private var conflict: CalendarEventDraft?
    @State private var conflictNeedsReload = false
    @State private var hasStaleVersion = false
    @State private var confirmsDelete = false

    init(initial: CalendarEventDraft, source: JarvisBackendCalendarSource?, calendar: Calendar,
         initialScope: String? = nil, onSaved: @escaping () async -> Void) {
        self.source = source
        self.calendar = calendar
        self.onSaved = onSaved
        _occurrence = State(initialValue: initial)
        _scope = State(initialValue: initialScope == "series" && initial.recurringEventId != nil ? .series : .event)
        _isLoading = State(initialValue: !initial.isNew)
        _detailsLoaded = State(initialValue: initial.isNew)
        _occurrenceBaseline = State(initialValue: initial.isNew ? initial : nil)
    }

    private var active: CalendarEventDraft { scope == .series ? series : occurrence }
    private var baseline: CalendarEventDraft? { scope == .series ? seriesBaseline : occurrenceBaseline }
    private var createsEvent: Bool { scope == .event && occurrence.isNew }
    private var canChooseSeries: Bool { occurrence.recurringEventId != nil }
    private var seriesId: String? { occurrence.recurringEventId }
    private var isMasterSeries: Bool { active.recurringEventId == nil && active.recurrence?.isEmpty == false }
    private var editsSeries: Bool { scope == .series || active.recurringEventId == nil }
    private var repeatCalendar: Calendar {
        calendar(in: active.timeZone)
    }

    private func calendar(in timeZoneIdentifier: String?) -> Calendar {
        var value = calendar
        if let timeZoneIdentifier, let timeZone = TimeZone(identifier: timeZoneIdentifier) { value.timeZone = timeZone }
        return value
    }
    private var activeRepeatRule: JarvisCalendarRecurrenceDraft? {
        editsSeries ? repeatRule : nil
    }
    private var hasChanges: Bool {
        if createsEvent { return true }
        return active != baseline || (editsSeries && repeatRule.wasEdited)
    }
    private var canSave: Bool {
        hasSource && detailsReady && conflict == nil && !hasStaleVersion && !isLoading && !isLoadingSeries && !isSaving &&
            active.valid(calendar: repeatCalendar, repeatRule: activeRepeatRule) && hasChanges
    }
    private var hasSource: Bool { if case .some = source { true } else { false } }

    var body: some View {
        NavigationStack {
            JarvisForm {
                Section {
                    TextField("Title", text: binding(\.title))
                        .textInputAutocapitalization(.sentences)
                        .accessibilityIdentifier("calendar.editor.title")
                    Toggle("All day", isOn: allDayBinding)
                    DatePicker("Starts", selection: dateBinding(\.start), displayedComponents: active.allDay ? [.date] : [.date, .hourAndMinute])
                    DatePicker(active.allDay ? "Ends before" : "Ends", selection: dateBinding(\.end), displayedComponents: active.allDay ? [.date] : [.date, .hourAndMinute])
                } header: {
                    Text("Event")
                }
                .disabled(isSaving || isLoading || isLoadingSeries || !detailsReady)

                if canChooseSeries {
                    Section {
                        Picker("Apply changes to", selection: $scope) {
                            Text(CalendarEditScope.event.title).tag(CalendarEditScope.event)
                            Text(CalendarEditScope.series.title).tag(CalendarEditScope.series)
                        }
                        .disabled(isSaving || isLoading || isLoadingSeries || conflict != nil || hasStaleVersion)
                        .accessibilityIdentifier("calendar.editor.scope")
                        .onChange(of: scope) { _, selected in
                            if selected == .series { Task { await loadSeries() } }
                        }
                        if isLoadingSeries { JarvisProgressIndicator() }
                    }
                }

                Section("Details") {
                    TextField("Location", text: binding(\.location))
                        .accessibilityIdentifier("calendar.editor.location")
                    TextField("Notes", text: binding(\.description), axis: .vertical)
                        .lineLimit(3...8)
                        .textInputAutocapitalization(.sentences)
                        .accessibilityIdentifier("calendar.editor.description")
                }
                .disabled(isSaving || isLoading || isLoadingSeries || !detailsReady)

                if editsSeries && (scope == .event || seriesLoaded) {
                    Section("Repeat") {
                        Picker("Repeat", selection: repeatChoiceBinding) {
                            Text("Never").tag(JarvisCalendarRecurrenceDraft.Choice.never)
                            Text("Daily").tag(JarvisCalendarRecurrenceDraft.Choice.daily)
                            Text("Weekly").tag(JarvisCalendarRecurrenceDraft.Choice.weekly)
                            Text("Monthly").tag(JarvisCalendarRecurrenceDraft.Choice.monthly)
                            Text("Yearly").tag(JarvisCalendarRecurrenceDraft.Choice.yearly)
                            if repeatRule.choice == .other { Text("Other schedule (preserved)").tag(JarvisCalendarRecurrenceDraft.Choice.other) }
                        }
                        if repeatRule.choice != .never && repeatRule.choice != .other {
                            Stepper(value: repeatIntervalBinding, in: 1...99) {
                                Text(repeatRule.interval == 1 ? "Every \(repeatRule.unitName)" : "Every \(repeatRule.interval) \(repeatRule.unitNamePlural)")
                            }
                            if repeatRule.choice == .weekly {
                                Text("Choose one or more days; keep at least one selected.")
                                    .font(.footnote)
                                    .foregroundStyle(JarvisTextTone.secondary.style)
                                CalendarWeekdaySelector(selection: repeatWeekdaysBinding)
                                if repeatRule.hasCustomWeekdayClauses && !repeatRule.weekdaysEdited {
                                    JarvisThemeVStack(alignment: .leading, spacing: .small) {
                                        Text("The current Google weekday pattern is custom and will stay unchanged unless you replace it.")
                                            .font(.footnote)
                                            .foregroundStyle(JarvisTextTone.secondary.style)
                                        JarvisLabelledButton(title: "Use selected days", isCompact: true) {
                                            repeatRule.replaceCustomWeekdays()
                                        }
                                    }
                                }
                            }
                            Picker("Ends", selection: repeatEndBinding) {
                                Text("Never").tag(JarvisCalendarRecurrenceDraft.End.never)
                                Text("On date").tag(JarvisCalendarRecurrenceDraft.End.onDate)
                                Text("After occurrences").tag(JarvisCalendarRecurrenceDraft.End.afterCount)
                                if repeatRule.end == .other { Text("Other end (preserved)").tag(JarvisCalendarRecurrenceDraft.End.other) }
                            }
                            if repeatRule.end == .onDate {
                                DatePicker("Last date", selection: repeatUntilBinding, displayedComponents: .date)
                                    .environment(\.calendar, repeatCalendar)
                                    .environment(\.timeZone, repeatCalendar.timeZone)
                            } else if repeatRule.end == .afterCount {
                                Stepper(value: repeatCountBinding, in: 1...999) {
                                    Text("\(repeatRule.count) occurrences")
                                }
                            }
                        }
                        if repeatRule.choice == .other {
                            Text("This Google schedule will stay unchanged unless you choose a new repeat pattern.")
                                .font(.footnote)
                                .foregroundStyle(JarvisTextTone.secondary.style)
                        }
                    }
                    .disabled(isSaving || isLoading || isLoadingSeries || !detailsReady)
                }

                if isLoading || isLoadingSeries {
                    Section { JarvisProgressIndicator() }
                }

                if case nil = source {
                    Section { Text("Calendar is unavailable. Reconnect before saving changes.").font(.footnote) }
                }
                if let error {
                    Section {
                        Text(error).font(.footnote).foregroundStyle(JarvisTextTone.secondary.style)
                        if retryLoadAvailable {
                            JarvisLabelledButton(title: "Retry loading event", systemImage: "arrow.clockwise", isDisabled: isLoading || isLoadingSeries || isSaving) {
                                Task {
                                    await loadDetails()
                                    if scope == .series { await loadSeries() }
                                }
                            }
                        }
                        if conflictNeedsReload {
                            JarvisLabelledButton(title: "Reload latest version", systemImage: "arrow.clockwise", isDisabled: isSaving) {
                                Task { await loadLatestAfterConflict() }
                            }
                        }
                    }
                }
                if let conflict {
                    Section("Google Calendar changed") {
                        Text("Latest: \(conflict.title) · \(conflict.start.formatted(date: .abbreviated, time: .shortened))")
                            .font(.footnote)
                        JarvisLabelledButton(title: "Use calendar version", identifier: "calendar.editor.useLatest") {
                            useLatest(conflict)
                        }
                        JarvisLabelledButton(title: "Keep my changes", identifier: "calendar.editor.keepChanges") {
                            keepMyChanges(using: conflict)
                        }
                    }
                }
                if !createsEvent, payloadLoaded, !active.hasVersion {
                    Section {
                        Text("Google Calendar did not return a current version for this event. Reload before editing or deleting.")
                            .font(.footnote)
                            .foregroundStyle(JarvisTextTone.secondary.style)
                        JarvisLabelledButton(title: "Reload event", systemImage: "arrow.clockwise", isDisabled: isLoading || isLoadingSeries || isSaving) {
                            Task {
                                if scope == .series { seriesLoaded = false; await loadSeries() }
                                else { await loadDetails() }
                            }
                        }
                    }
                }

                if !createsEvent, payloadLoaded {
                    Section {
                        JarvisLabelledButton(
                            title: deletesSeries ? "Delete entire series" : "Delete this event",
                            systemImage: "trash",
                            identifier: "calendar.editor.delete",
                            isDisabled: !detailsReady || hasStaleVersion || isSaving,
                            isDestructive: true
                        ) { confirmsDelete = true }
                    }
                }
            }
            .navigationTitle(createsEvent ? "New event" : "Edit event")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    JarvisSheetCloseButton(title: "Cancel", isDisabled: isSaving) { dismiss() }
                }.sharedBackgroundVisibility(.hidden)
                ToolbarItem(placement: .confirmationAction) {
                    JarvisSheetConfirmButton(title: "Save", isWorking: isSaving, isDisabled: !canSave) {
                        Task { await save() }
                    }
                }.sharedBackgroundVisibility(.hidden)
            }
            .confirmationDialog(deletesSeries ? "Delete the entire series?" : "Delete this event?",
                                isPresented: $confirmsDelete, titleVisibility: .visible) {
                Button(deletesSeries ? "Delete series" : "Delete event", role: .destructive) {
                    Task { await delete() }
                }
                Button("Cancel", role: .cancel) {}
            } message: {
                Text(deletesSeries ? "Every event in this Google Calendar series will be removed." : "This calendar event will be removed.")
            }
        }
        .interactiveDismissDisabled(isSaving)
        .environment(\.calendar, calendar)
        .environment(\.timeZone, calendar.timeZone)
        .jarvisSheetChrome(detents: [.large], dragIndicator: .visible)
        .task(id: occurrence.id) {
            if !occurrence.isNew { await loadDetails() }
            if scope == .series { await loadSeries() }
        }
    }

    private var payloadLoaded: Bool { scope == .series ? seriesLoaded : detailsLoaded }
    private var detailsReady: Bool {
        if scope == .series {
            return seriesLoaded && !series.isNew && series.hasVersion && series.id == seriesId
        }
        return detailsLoaded && (createsEvent || occurrence.hasVersion)
    }
    private var deletesSeries: Bool { scope == .series || isMasterSeries }

    private func binding(_ keyPath: WritableKeyPath<CalendarEventDraft, String>) -> Binding<String> {
        Binding(get: { active[keyPath: keyPath] }, set: { value in
            updateActive { $0[keyPath: keyPath] = value }
        })
    }

    private func dateBinding(_ keyPath: WritableKeyPath<CalendarEventDraft, Date>) -> Binding<Date> {
        Binding(get: { active[keyPath: keyPath] }, set: { value in
            updateActive { draft in
                draft[keyPath: keyPath] = draft.allDay ? calendar.startOfDay(for: value) : value
            }
        })
    }

    private var allDayBinding: Binding<Bool> {
        Binding(get: { active.allDay }, set: { enabled in
            updateActive { draft in
                guard draft.allDay != enabled else { return }
                draft.allDay = enabled
                if enabled {
                    draft.start = calendar.startOfDay(for: draft.start)
                    draft.end = calendar.startOfDay(for: draft.end)
                    if draft.end <= draft.start {
                        draft.end = calendar.date(byAdding: .day, value: 1, to: draft.start) ?? draft.start.addingTimeInterval(86400)
                    }
                } else if draft.end <= draft.start {
                    draft.end = draft.start.addingTimeInterval(3600)
                }
            }
        })
    }

    private var repeatChoiceBinding: Binding<JarvisCalendarRecurrenceDraft.Choice> {
        Binding(get: { repeatRule.choice }, set: { repeatRule.choose($0, anchor: active.start, calendar: repeatCalendar) })
    }
    private var repeatIntervalBinding: Binding<Int> {
        Binding(get: { repeatRule.interval }, set: { repeatRule.setInterval($0) })
    }
    private var repeatEndBinding: Binding<JarvisCalendarRecurrenceDraft.End> {
        Binding(get: { repeatRule.end }, set: { repeatRule.setEnd($0, anchor: active.start, calendar: repeatCalendar) })
    }
    private var repeatUntilBinding: Binding<Date> {
        Binding(get: { repeatRule.until ?? active.start }, set: { repeatRule.setUntil($0, calendar: repeatCalendar) })
    }
    private var repeatCountBinding: Binding<Int> {
        Binding(get: { repeatRule.count }, set: { repeatRule.setCount($0) })
    }
    private var repeatWeekdaysBinding: Binding<[Int]> {
        Binding(get: { repeatRule.weekdays }, set: { repeatRule.setWeekdays($0) })
    }

    private func updateActive(_ change: (inout CalendarEventDraft) -> Void) {
        if scope == .series { change(&series) } else { change(&occurrence) }
    }

    @MainActor private func loadDetails() async {
        guard let source else { error = "Calendar is unavailable."; return }
        isLoading = true
        error = nil
        defer { isLoading = false }
        do {
            let event = try await source.event(id: occurrence.id)
            var updated = CalendarEventDraft(event)
            updated.recurringEventId = event.recurringEventId ?? occurrence.recurringEventId
            occurrence = updated
            occurrenceBaseline = updated
            if updated.recurringEventId == nil, let rules = event.recurrence {
                repeatRule = JarvisCalendarRecurrenceDraft(rules: rules, anchor: event.start, calendar: repeatCalendar)
            }
            detailsLoaded = true
            retryLoadAvailable = false
            hasStaleVersion = false
        } catch {
            self.error = "Event details could not load. Retry before editing or deleting."
            detailsLoaded = false
            retryLoadAvailable = true
        }
    }

    @MainActor private func loadSeries() async {
        guard !seriesLoaded, !isLoadingSeries, let source, let seriesId else { return }
        isLoadingSeries = true
        error = nil
        defer { isLoadingSeries = false }
        do {
            let master = try await source.event(id: seriesId)
            guard master.id == seriesId else { throw JarvisTodayDataError.failed }
            series = CalendarEventDraft(master)
            seriesBaseline = series
            repeatRule = JarvisCalendarRecurrenceDraft(rules: master.recurrence ?? [], anchor: master.start, calendar: repeatCalendar)
            seriesLoaded = true
            retryLoadAvailable = false
            hasStaleVersion = false
        } catch {
            self.error = "The full series could not load. Retry before editing or deleting it."
            seriesLoaded = false
            retryLoadAvailable = true
        }
    }

    @MainActor private func save() async {
        guard canSave, let source else { return }
        isSaving = true
        defer { isSaving = false }
        let recurrence: [String]?
        if editsSeries {
            recurrence = repeatRule.payload(
                allDay: active.allDay, calendar: repeatCalendar,
                convertingDateKind: baseline.map { $0.allDay != active.allDay } ?? false
            )
        } else {
            recurrence = nil
        }
        do {
            try await source.save(
                id: active.id, title: active.title, start: active.start, end: active.end,
                allDay: active.allDay, calendar: calendar, version: active.version,
                location: active.location, description: active.description, recurrence: recurrence
            )
            dismiss()
            await onSaved()
        } catch JarvisCalendarSourceError.conflict {
            await loadLatestAfterConflict()
        } catch {
            self.error = "The event could not be saved. Refresh the Calendar before trying again."
            retryLoadAvailable = false
        }
    }

    @MainActor private func delete() async {
        guard !createsEvent, detailsReady, !hasStaleVersion, let version = active.version, !version.isEmpty, let source else { return }
        isSaving = true
        defer { isSaving = false }
        do {
            try await source.delete(id: active.id, version: version)
            dismiss()
            await onSaved()
        } catch JarvisCalendarSourceError.conflict {
            await loadLatestAfterConflict()
        } catch {
            self.error = "The event could not be deleted. Refresh the Calendar before trying again."
            retryLoadAvailable = false
        }
    }

    @MainActor private func loadLatestAfterConflict() async {
        hasStaleVersion = true
        conflictNeedsReload = true
        guard let source else {
            error = "Calendar is unavailable. Your draft is still here."
            return
        }
        do {
            let latest = try await source.event(id: active.id)
            conflict = CalendarEventDraft(latest)
            error = nil
            retryLoadAvailable = false
            conflictNeedsReload = false
        } catch {
            self.error = "Google Calendar changed, but its latest version could not load. Your draft is still here."
            retryLoadAvailable = false
        }
    }

    private func useLatest(_ latest: CalendarEventDraft) {
        if scope == .series {
            series = latest
            seriesBaseline = latest
            repeatRule = JarvisCalendarRecurrenceDraft(rules: latest.recurrence ?? [], anchor: latest.start, calendar: repeatCalendar)
        } else {
            occurrence = latest
            occurrenceBaseline = latest
            if editsSeries {
                repeatRule = JarvisCalendarRecurrenceDraft(rules: latest.recurrence ?? [], anchor: latest.start, calendar: repeatCalendar)
            }
        }
        conflict = nil
        conflictNeedsReload = false
        hasStaleVersion = false
        error = nil
    }

    private func keepMyChanges(using latest: CalendarEventDraft) {
        guard let baseline else { useLatest(latest); return }
        let previousCalendar = repeatCalendar
        let previousUntil = repeatRule.until
        let preserveEditedEndDate = repeatRule.endEdited
        let edited = active
        var current = latest
        if edited.title != baseline.title { current.title = edited.title }
        if edited.location != baseline.location { current.location = edited.location }
        if edited.description != baseline.description { current.description = edited.description }
        if edited.start != baseline.start || edited.end != baseline.end || edited.allDay != baseline.allDay {
            current.start = edited.start
            current.end = edited.end
            current.allDay = edited.allDay
        }
        if scope == .series {
            series = current
            seriesBaseline = latest
        } else {
            occurrence = current
            occurrenceBaseline = latest
        }
        if editsSeries {
            let latestCalendar = repeatCalendar
            repeatRule.rebase(rules: latest.recurrence ?? [], anchor: latest.start, calendar: latestCalendar)
            if preserveEditedEndDate, repeatRule.end == .onDate, let previousUntil {
                let date = previousCalendar.dateComponents([.year, .month, .day], from: previousUntil)
                if let rebasedUntil = latestCalendar.date(from: date) {
                    repeatRule.setUntil(rebasedUntil, calendar: latestCalendar)
                }
            }
        }
        conflict = nil
        conflictNeedsReload = false
        hasStaleVersion = false
        error = nil
    }
}

private struct CalendarWeekdaySelector: View {
    private struct Day: Identifiable {
        let weekday: Int
        let shortName: String
        let fullName: String
        var id: Int { weekday }
    }

    @Binding var selection: [Int]
    private static let days = [
        Day(weekday: 2, shortName: "Mo", fullName: "Monday"),
        Day(weekday: 3, shortName: "Tu", fullName: "Tuesday"),
        Day(weekday: 4, shortName: "We", fullName: "Wednesday"),
        Day(weekday: 5, shortName: "Th", fullName: "Thursday"),
        Day(weekday: 6, shortName: "Fr", fullName: "Friday"),
        Day(weekday: 7, shortName: "Sa", fullName: "Saturday"),
        Day(weekday: 1, shortName: "Su", fullName: "Sunday"),
    ]

    var body: some View {
        LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 6), count: 4), spacing: 6) {
            ForEach(Self.days) { day in
                JarvisLabelledButton(
                    title: day.shortName,
                    identifier: "calendar.editor.weekday.\(day.weekday)",
                    isSelected: selection.contains(day.weekday),
                    isCompact: true
                ) {
                    if selection.contains(day.weekday) {
                        guard selection.count > 1 else { return }
                        selection.removeAll { $0 == day.weekday }
                    } else {
                        selection.append(day.weekday)
                    }
                }
                .frame(maxWidth: .infinity)
                .accessibilityLabel(day.fullName)
            }
        }
        .accessibilityElement(children: .contain)
    }
}
