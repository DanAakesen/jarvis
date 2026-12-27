import JarvisCore
import SwiftUI

/// Interactive native sheet opened from a server-verified `nativeResults` link on a Chat or archived Voice block (#2588).
/// Each kind fetches fresh backend state only on explicit user open (never passively in Chat).
struct JarvisChatNativeResultSheet: View {
    let result: ChatNativeResult
    let client: JarvisClient
    let language: JarvisAppLanguage
    let onClose: () -> Void

    var body: some View {
        switch result.payload {
        case .task(let link):
            JarvisChatTaskResultSheet(link: link, client: client, language: language, onClose: onClose)
        case .calendar(let link):
            JarvisChatCalendarResultSheet(link: link, client: client, language: language, onClose: onClose)
        case .calendarSchedule(let link):
            JarvisChatCalendarResultSheet(link: link.calendarLink, schedule: link, client: client, language: language, onClose: onClose)
        case .training(let link):
            JarvisChatTrainingResultSheet(link: link, client: client, language: language, onClose: onClose)
        case .cost(let link):
            JarvisChatCostResultSheet(link: link, client: client, language: language, onClose: onClose)
        }
    }
}

// MARK: - Task

private enum ChatNativeTaskState {
    case loading
    case verified(VaultTask)
    case stale
    case failed(String)
}

struct JarvisChatTaskResultSheet: View {
    let link: ChatNativeResult.TaskLink
    let client: JarvisClient
    let language: JarvisAppLanguage
    let onClose: () -> Void

    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    @State private var state: ChatNativeTaskState = .loading
    @State private var reloadToken = 0

    private var notesClient: JarvisNotesClient { JarvisNotesClient(client: client) }
    private var copy: JarvisNotesCopy { JarvisNotesCopy(language: language) }

    var body: some View {
        Group {
            switch state {
            case .verified(let task):
                // Reuses the native Vault task editor and completion writer (expectedVersion enforced, no false Undo).
                JarvisTaskDetailSheet(
                    task: task,
                    today: JarvisHealthPeriod.make(.today).endDate,
                    copy: copy,
                    client: notesClient,
                    onOpenSource: nil,
                    onChanged: {
                        Task {
                            await JarvisAppCache.invalidateAll(.tasks)
                            await JarvisAppCache.invalidateAll(.notes)
                        }
                    },
                    onClose: onClose
                )
            case .loading, .stale, .failed:
                sheetStatusBody
            }
        }
        .background(JarvisSurfaceStyle(color: design.palette.surface))
        .task(id: reloadToken) {
            await loadFreshTask()
        }
        .accessibilityIdentifier("chat.native.task")
    }

    private var sheetStatusBody: some View {
        VStack(alignment: .leading, spacing: theme.spacing.medium) {
            HStack {
                Text("Task")
                    .jarvisType(.title)
                    .foregroundStyle(design.palette.ink)
                Spacer(minLength: 0)
                JarvisSheetCloseButton(title: copy[.close], action: onClose)
            }
            switch state {
            case .loading:
                JarvisPanel {
                    JarvisThemeVStack(alignment: .leading, spacing: .small) {
                        JarvisSkeletonLine(width: theme.spacing.large * 9)
                        JarvisSkeletonLine()
                        JarvisSkeletonLine(width: theme.spacing.large * 7)
                    }
                }
                .accessibilityIdentifier("chat.native.task.loading")
            case .stale:
                JarvisPanel {
                    JarvisEmptyState(
                        title: "Task changed or unavailable",
                        message: "This task no longer matches the confirmed state in Chat, so edit and completion controls are hidden.",
                        actionTitle: "Retry",
                        action: { reloadToken += 1 }
                    )
                }
                .accessibilityIdentifier("chat.native.task.stale")
            case .failed(let message):
                JarvisPanel {
                    JarvisFailureNotice(
                        title: "Could not load task",
                        message: message,
                        actionTitle: "Retry",
                        action: { reloadToken += 1 }
                    )
                }
                .accessibilityIdentifier("chat.native.task.error")
            case .verified:
                EmptyView()
            }
            Spacer(minLength: 0)
        }
        .jarvisPadding(.large)
    }

    @MainActor
    private func loadFreshTask() async {
        state = .loading
        do {
            let list = try await notesClient.tasks(state: link.freshQueryState)
            guard !Task.isCancelled else { return }
            if let verified = link.verifiedMatch(in: list.items) {
                state = .verified(verified)
            } else {
                state = .stale
            }
        } catch is CancellationError {
        } catch {
            guard !Task.isCancelled else { return }
            state = .failed(error.localizedDescription)
        }
    }
}

// MARK: - Calendar

private struct ChatVerifiedCalendarEvent: Identifiable {
    let link: ChatNativeResult.CalendarEventLink
    let entry: JarvisTodayCalendarEntry
    let calendarName: String?
    let isReadOnly: Bool

    var id: String { link.id }
}

private enum ChatNativeCalendarState {
    case loading
    case loaded(verified: [ChatVerifiedCalendarEvent], missingCount: Int)
    case failed(String)
}

struct JarvisChatCalendarResultSheet: View {
    let link: ChatNativeResult.CalendarLink
    let schedule: ChatNativeResult.CalendarScheduleLink?
    let client: JarvisClient
    let language: JarvisAppLanguage
    let onClose: () -> Void

    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.scenePhase) private var scenePhase
    @State private var calendarModel: JarvisCalendarModel
    @State private var state: ChatNativeCalendarState = .loading
    @State private var reloadToken = 0
    @State private var openedEditor = false
    @State private var selection: ChatVerifiedCalendarEvent?

    private let source: JarvisBackendCalendarSource

    init(
        link: ChatNativeResult.CalendarLink,
        schedule: ChatNativeResult.CalendarScheduleLink? = nil,
        client: JarvisClient,
        language: JarvisAppLanguage,
        onClose: @escaping () -> Void
    ) {
        self.link = link
        self.schedule = schedule
        self.client = client
        self.language = language
        self.onClose = onClose
        let backendSource = JarvisBackendCalendarSource(client: client)
        self.source = backendSource
        _calendarModel = State(
            initialValue: JarvisCalendarModel(
                source: backendSource,
                language: language,
                calendar: .current,
                onChanged: { await JarvisAppCache.invalidateAll(.calendar) }
            )
        )
    }

    var body: some View {
        VStack(alignment: .leading, spacing: theme.spacing.medium) {
            if let session = calendarModel.editor {
                ScrollView {
                    JarvisCalendarEditorBox(session: session, model: calendarModel)
                }
            } else {
                headerBar
                // The picker predates the edit. Never offer its old rows while waiting for Delete or Undo.
                if !openedEditor { contentBody }
            }
            if let message = calendarModel.toast {
                JarvisToast(
                    text: message.text,
                    systemImage: message.systemImage,
                    actionTitle: message.actionTitle,
                    action: message.action != nil ? { calendarModel.triggerToastAction() } : nil
                )
            }
        }
        .jarvisPadding(.large)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(JarvisSurfaceStyle(color: design.palette.surface))
        .jarvisBottomChoice { anchor in
            anchor.confirmationDialog(
                unsavedTitle,
                isPresented: unsavedBinding,
                titleVisibility: .visible,
                presenting: calendarModel.unsavedPrompt
            ) { _ in
                Button("Save") { calendarModel.answerUnsaved(.save) }
                Button("Discard", role: .destructive) { calendarModel.answerUnsaved(.discard) }
                Button("Keep editing", role: .cancel) { calendarModel.answerUnsaved(.keepEditing) }
            } message: { prompt in
                Text(prompt.isNew
                     ? "You have unsaved details for this event."
                     : "You have unsaved changes to this event.")
            }
        }
        .onChange(of: shouldReturnToChat) { _, shouldDismiss in
            if shouldDismiss {
                onClose()
            }
        }
        // Delete and Undo answer here, so the sheet stays until they have.
        .interactiveDismissDisabled(calendarModel.editor?.isDeleting == true || calendarModel.isUndoingDelete)
        .onChange(of: scenePhase) { _, phase in
            if phase != .active { calendarModel.persistEditorDraft() }
        }
        // The last keystrokes reach the disk and a pending change is sent; a failed send is not repeated.
        .onDisappear {
            let model = calendarModel
            model.stopLoading()
            model.persistEditorDraft()
            Task { await model.editor?.leave() }
        }
        .task(id: reloadToken) {
            await loadFreshEvents()
        }
        .task(id: selection?.id) {
            guard let selection else { return }
            await openEvent(selection)
        }
        .accessibilityIdentifier("chat.native.calendar")
    }

    private var shouldReturnToChat: Bool {
        openedEditor
            && calendarModel.editor == nil
            && calendarModel.toast == nil
            && !calendarModel.isUndoingDelete
            && !calendarModel.isCompletingDelete
    }

    private var headerBar: some View {
        HStack {
            Text(link.events.count == 1 ? "Event" : "Events")
                .jarvisType(.title)
                .foregroundStyle(design.palette.ink)
            Spacer(minLength: 0)
            JarvisSheetCloseButton(title: "Close", isDisabled: calendarModel.isUndoingDelete, action: onClose)
        }
    }

    @ViewBuilder
    private var contentBody: some View {
        switch state {
        case .loading:
            JarvisPanel {
                JarvisThemeVStack(alignment: .leading, spacing: .small) {
                    JarvisSkeletonLine(width: theme.spacing.large * 9)
                    JarvisSkeletonLine()
                    JarvisSkeletonLine(width: theme.spacing.large * 7)
                }
            }
            .accessibilityIdentifier("chat.native.calendar.loading")
        case .failed(let message):
            JarvisPanel {
                JarvisFailureNotice(
                    title: "Could not load event",
                    message: message,
                    actionTitle: "Retry",
                    action: { reloadToken += 1 }
                )
            }
            .accessibilityIdentifier("chat.native.calendar.error")
        case .loaded(let verified, let missingCount):
            if verified.isEmpty {
                JarvisPanel {
                    JarvisEmptyState(
                        title: link.events.count == 1 ? "Event no longer available" : "Events no longer available",
                        message: "None of the confirmed calendar events could be found with their exact calendar and event IDs.",
                        actionTitle: "Retry",
                        action: { reloadToken += 1 }
                    )
                }
                .accessibilityIdentifier("chat.native.calendar.empty")
            } else {
                ScrollView {
                    JarvisThemeVStack(alignment: .leading, spacing: .medium) {
                        if missingCount > 0 {
                            JarvisStatusBanner(
                                systemImage: "info.circle",
                                title: missingCount == 1 ? "1 event couldn’t be verified." : "\(missingCount) events couldn’t be verified.",
                                message: "Only verified events are shown.", actionTitle: "Retry"
                            ) { reloadToken += 1 }
                        }
                        JarvisPanel(title: "Confirmed events") {
                            VStack(spacing: 0) {
                                ForEach(Array(verified.enumerated()), id: \.element.id) { index, item in
                                    if index > 0 { JarvisDivider() }
                                    JarvisRowButton(
                                        identifier: "chat.native.calendar.event.\(item.link.eventId)",
                                        action: { selection = item }
                                    ) {
                                        HStack(alignment: .center, spacing: theme.spacing.small) {
                                            VStack(alignment: .leading, spacing: theme.spacing.xxSmall) {
                                                Text(item.entry.title.isEmpty ? "Untitled event" : item.entry.title)
                                                    .jarvisType(.body)
                                                    .foregroundStyle(design.palette.ink)
                                                Text(eventScheduleSummary(item.entry))
                                                    .jarvisType(.caption)
                                                    .foregroundStyle(design.palette.inkMuted)
                                                if let name = item.calendarName, !name.isEmpty {
                                                    Text(name)
                                                        .jarvisType(.caption)
                                                        .foregroundStyle(design.palette.inkFaint)
                                                }
                                            }
                                            Spacer(minLength: 0)
                                            if item.isReadOnly {
                                                JarvisInlineTag(title: "Read only")
                                            }
                                            JarvisIcon(systemName: "chevron.right")
                                                .jarvisType(.caption)
                                                .foregroundStyle(design.palette.inkFaint)
                                                .accessibilityHidden(true)
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    private var unsavedTitle: String {
        calendarModel.unsavedPrompt.map { $0.isNew ? "Save this new event?" : "Apply this change?" } ?? "Unsaved changes"
    }

    private var unsavedBinding: Binding<Bool> {
        Binding(
            get: { calendarModel.unsavedPrompt != nil },
            set: { if !$0 { Task { @MainActor in calendarModel.answerUnsaved(.keepEditing) } } }
        )
    }

    @MainActor
    private func loadFreshEvents() async {
        guard !openedEditor else { return }
        state = .loading
        async let reads = link.readEvents(from: source, schedule: schedule)
        await calendarModel.loadCalendars()
        let results: [Result<JarvisTodayCalendarEntry, Error>]
        do {
            results = try await reads
        } catch {
            if !Task.isCancelled { state = .failed("Could not check the calendar. Try again.") }
            return
        }
        guard !Task.isCancelled else { return }

        var verified: [ChatVerifiedCalendarEvent] = []
        var missingCount = 0
        var firstError: Error?

        for (item, result) in zip(link.events, results) {
            do {
                let entry = try result.get()
                guard !Task.isCancelled else { return }
                guard item.matches(entry) else {
                    missingCount += 1
                    continue
                }
                let matchedCalendar = calendarModel.verifiedCalendar(for: item.calendarId)
                verified.append(ChatVerifiedCalendarEvent(
                    link: item,
                    entry: entry,
                    calendarName: matchedCalendar?.name,
                    isReadOnly: item.effectiveReadOnly(
                        entry: entry,
                        calendar: matchedCalendar,
                        calendarsLoaded: calendarModel.calendarsLoaded,
                        calendarsFailed: calendarModel.calendarsFailed
                    )
                ))
            } catch is CancellationError {
                return
            } catch JarvisCalendarSourceError.notFound {
                missingCount += 1
            } catch {
                firstError = firstError ?? error
                missingCount += 1
            }
        }

        if verified.isEmpty, let firstError {
            state = .failed(firstError.localizedDescription)
            return
        }

        state = .loaded(verified: verified, missingCount: missingCount)

        if link.events.count == 1, let only = verified.first {
            await openEvent(only)
        }
    }

    @MainActor
    private func openEvent(_ item: ChatVerifiedCalendarEvent) async {
        guard !Task.isCancelled, !openedEditor, calendarModel.editor == nil else { return }
        defer { selection = nil }
        var entry = item.entry
        if link.events.count > 1 {
            // Only the detail response includes the full description, recurrence and reminders.
            state = .loading
            async let detail = source.event(id: item.link.eventId, calendarId: item.link.calendarId)
            await calendarModel.loadCalendars()
            do {
                entry = try await detail
                guard item.link.matches(entry) else { throw JarvisCalendarSourceError.notFound }
            } catch {
                if !Task.isCancelled { state = .failed("This event could not be verified. Reload the schedule and try again.") }
                return
            }
        }
        guard !Task.isCancelled else { return }
        await calendarModel.openVerifiedEditor(
            entry,
            calendarId: item.link.calendarId,
            forceReadOnly: item.isReadOnly
        )
        openedEditor = calendarModel.editor != nil
    }

    private func eventScheduleSummary(_ entry: JarvisTodayCalendarEntry) -> String {
        let formatter = DateFormatter()
        formatter.locale = language.locale
        if entry.allDay == true {
            formatter.dateStyle = .medium
            formatter.timeStyle = .none
            return "\(formatter.string(from: entry.start)) · All day"
        }
        formatter.dateStyle = .medium
        formatter.timeStyle = .short
        let startText = formatter.string(from: entry.start)
        let timeFormatter = DateFormatter()
        timeFormatter.locale = language.locale
        timeFormatter.dateStyle = .none
        timeFormatter.timeStyle = .short
        return "\(startText) – \(timeFormatter.string(from: entry.end))"
    }
}

// MARK: - Training

private enum ChatNativeTrainingLoadState {
    case loading
    case loaded(sessions: [JarvisHealthSession], muscleLogs: [JarvisGymLogEntry], targets: JarvisHealthTargets?,
                supportsSamples: Bool)
    case failed(String)
}

struct JarvisChatTrainingResultSheet: View {
    let link: ChatNativeResult.TrainingLink
    let client: JarvisClient
    let language: JarvisAppLanguage
    let onClose: () -> Void

    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    @State private var loadState: ChatNativeTrainingLoadState = .loading
    @State private var reloadToken = 0
    @State private var startDate: Date
    @State private var endDate: Date
    @State private var filter: JarvisHealthTrainingState.Filter = .all
    @State private var expandedSessionID: String?
    @State private var editingWorkout: JarvisEditableWorkout?
    @State private var confirmingDelete: JarvisEditableWorkout?
    @State private var deletingWorkoutID: String?
    @State private var actionError: String?

    private let healthClient: JarvisHealthClient
    private let boundsStart: Date
    private let boundsEnd: Date

    init(
        link: ChatNativeResult.TrainingLink,
        client: JarvisClient,
        language: JarvisAppLanguage,
        onClose: @escaping () -> Void
    ) {
        self.link = link
        self.client = client
        self.language = language
        self.onClose = onClose
        self.healthClient = JarvisHealthClient(client: client)
        let start = Self.localDate(fromDay: link.startDate) ?? Date()
        let end = max(start, Self.localDate(fromDay: link.endDate) ?? start)
        self.boundsStart = start
        self.boundsEnd = end
        _startDate = State(initialValue: start)
        _endDate = State(initialValue: end)
    }

    private var format: JarvisHealthFormat { JarvisHealthFormat(language: language) }
    private var selectedStartDay: String { Self.localDayString(from: startDate) }
    private var selectedEndDay: String { Self.localDayString(from: endDate) }
    private var isDateNarrowed: Bool {
        selectedStartDay != link.startDate || selectedEndDay != link.endDate
    }

    var body: some View {
        VStack(alignment: .leading, spacing: theme.spacing.medium) {
            HStack {
                Text("Training")
                    .jarvisType(.title)
                    .foregroundStyle(design.palette.ink)
                Spacer(minLength: 0)
                JarvisSheetCloseButton(title: "Close", action: onClose)
            }
            contentBody
        }
        .jarvisPadding(.large)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(JarvisSurfaceStyle(color: design.palette.surface))
        .sheet(item: $editingWorkout) { workout in
            JarvisWorkoutEditorSheet(workout: workout) { edit in
                try await healthClient.updateWorkout(id: workout.id, edit: edit)
                await JarvisAppCache.invalidateAll(.health)
                reloadToken += 1
            }
        }
        .task(id: reloadToken) {
            await loadTraining()
        }
        .accessibilityIdentifier("chat.native.training")
    }

    @ViewBuilder
    private var contentBody: some View {
        switch loadState {
        case .loading:
            JarvisPanel {
                JarvisThemeVStack(alignment: .leading, spacing: .small) {
                    JarvisSkeletonLine(width: theme.spacing.large * 8)
                    JarvisSkeletonLine(height: theme.spacing.large * 5)
                    JarvisSkeletonLine()
                }
            }
            .accessibilityIdentifier("chat.native.training.loading")
        case .failed(let message):
            JarvisPanel {
                JarvisFailureNotice(
                    title: "Could not load training",
                    message: message,
                    actionTitle: "Retry",
                    action: { reloadToken += 1 }
                )
            }
            .accessibilityIdentifier("chat.native.training.error")
        case .loaded(let allSessions, let muscleLogs, let targets, let supportsSamples):
            let inRange = allSessions.filter { $0.day >= selectedStartDay && $0.day <= selectedEndDay }
            let countedInRange = inRange.filter { $0.kind.isCountedWorkout }
            let filtered = applyFilter(to: inRange)
            let chartSessions = filter == .activities
                ? countedInRange
                : filtered.filter { $0.kind.isCountedWorkout }
            let rangeDays = Self.days(from: selectedStartDay, through: selectedEndDay)
            ScrollView {
                JarvisThemeVStack(alignment: .leading, spacing: .medium) {
                    if let actionError {
                        JarvisStatusBanner(
                            systemImage: "exclamationmark.triangle",
                            title: "Update failed",
                            message: actionError,
                            isBad: true
                        )
                    }
                    filtersPanel
                    chartPanel(sessions: chartSessions, rangeDays: rangeDays, targets: targets)
                    sessionsPanel(sessions: filtered, totalCountedInRange: countedInRange.count, supportsSamples: supportsSamples)
                    musclesPanel(logs: muscleLogs.filter { log in
                        let day = JarvisMuscleDays.day(log.performedAt)
                        return day >= selectedStartDay && day <= selectedEndDay
                    })
                }
            }
        }
    }

    private var filtersPanel: some View {
        let palette = design.palette
        return JarvisPanel(title: "Filters") {
            JarvisThemeVStack(alignment: .leading, spacing: .small) {
                HStack(spacing: theme.spacing.small) {
                    DatePicker(
                        "From",
                        selection: Binding(
                            get: { startDate },
                            set: { picked in
                                let clamped = min(max(picked, boundsStart), boundsEnd)
                                startDate = clamped
                                if endDate < clamped { endDate = clamped }
                            }
                        ),
                        in: boundsStart...boundsEnd,
                        displayedComponents: .date
                    )
                    .jarvisType(.bodySmall)
                    .foregroundStyle(palette.ink)
                    .accessibilityIdentifier("chat.native.training.from")
                }
                HStack(spacing: theme.spacing.small) {
                    DatePicker(
                        "To",
                        selection: Binding(
                            get: { endDate },
                            set: { picked in
                                let clamped = min(max(picked, boundsStart), boundsEnd)
                                endDate = clamped
                                if startDate > clamped { startDate = clamped }
                            }
                        ),
                        in: boundsStart...boundsEnd,
                        displayedComponents: .date
                    )
                    .jarvisType(.bodySmall)
                    .foregroundStyle(palette.ink)
                    .accessibilityIdentifier("chat.native.training.to")
                }
                if isDateNarrowed {
                    JarvisLabelledButton(
                        title: "Reset range",
                        identifier: "chat.native.training.resetDates",
                        isCompact: true
                    ) {
                        startDate = boundsStart
                        endDate = boundsEnd
                    }
                }
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: theme.spacing.small) {
                        ForEach(JarvisHealthTrainingState.Filter.options) { option in
                            JarvisChip(
                                title: option.title,
                                isOn: filter == option,
                                isLarge: false,
                                identifier: option.accessibilityIdentifier(prefix: "chat.native.training.filter")
                            ) {
                                filter = option
                            }
                        }
                    }
                }
            }
        }
    }

    private func chartPanel(
        sessions: [JarvisHealthSession],
        rangeDays: [String],
        targets: JarvisHealthTargets?
    ) -> some View {
        let palette = design.palette
        let totalMinutes = sessions.compactMap(\.minutes).reduce(0, +)
        let gymCount = sessions.filter { $0.kind == .gym }.count
        let runCount = sessions.filter { $0.kind == .run }.count
        let facts: [JarvisHealthFact] = [
            JarvisHealthFact(label: "Sessions", value: "\(sessions.count)"),
            JarvisHealthFact(label: "Gym", value: "\(gymCount)"),
            JarvisHealthFact(label: "Runs", value: "\(runCount)"),
            JarvisHealthFact(label: "Minutes", value: format.number(totalMinutes)),
        ]
        let entries = JarvisHealthSeries.trainingEntries(sessions)
        let weekCount = max(1, min(52, Int(ceil(Double(max(rangeDays.count, 1)) / 7.0))))
        let weeks = JarvisTrainingWeeks.weeks(
            entries: entries,
            today: selectedEndDay,
            count: weekCount,
            gymTarget: targets?.targets.gymSessionsPerWeek,
            runTarget: targets?.targets.runSessionsPerWeek
        )
        let todayDay = JarvisHealthPeriod.make(.today).endDate

        return JarvisPanel(title: "\(format.day(selectedStartDay)) – \(format.day(selectedEndDay))") {
            JarvisThemeVStack(alignment: .leading, spacing: .medium) {
                if rangeDays.count <= 7, !rangeDays.isEmpty {
                    JarvisSessionStrip(
                        days: rangeDays.map { day in
                            let blocks = sessions.filter { $0.day == day }.reversed().map { session -> JarvisSessionStrip.Block in
                                switch session.kind {
                                case .gym: JarvisSessionStrip.Block(id: session.id, title: "Gym", color: palette.accent, labelColor: palette.onAccent)
                                case .run: JarvisSessionStrip.Block(id: session.id, title: "Run", color: palette.accent2, labelColor: palette.onAccent2)
                                case .other: JarvisSessionStrip.Block(id: session.id, title: "Other", color: palette.data4, labelColor: palette.ink)
                                }
                            }
                            return JarvisSessionStrip.Day(
                                id: day,
                                label: format.weekday(day),
                                isToday: day == todayDay,
                                blocks: Array(blocks)
                            )
                        },
                        summary: "\(sessions.count) \(sessions.count == 1 ? "session" : "sessions") in selected range"
                    )
                } else if !weeks.isEmpty {
                    JarvisTrainingBars(weeks: weeks)
                    JarvisLegend(items: [
                        JarvisLegendItem(id: "gym", title: "Gym minutes", value: nil, color: palette.data1),
                        JarvisLegendItem(id: "run", title: "Run minutes", value: nil, color: palette.data2),
                        JarvisLegendItem(id: "current", title: "Gym, latest week", value: nil, color: palette.accent),
                    ])
                }
                JarvisHealthFacts(facts: facts)
            }
        }
    }

    private func sessionsPanel(
        sessions: [JarvisHealthSession],
        totalCountedInRange: Int,
        supportsSamples: Bool
    ) -> some View {
        let palette = design.palette
        let subtitle = filter == .activities
            ? "\(sessions.count) \(sessions.count == 1 ? "activity" : "activities")"
            : "\(sessions.count) of \(totalCountedInRange)"
        return JarvisPanel(title: "Sessions", subtitle: subtitle) {
            if sessions.isEmpty {
                JarvisEmptyState(
                    title: "No sessions match",
                    message: "Try a wider date window or a different muscle filter."
                )
            } else {
                VStack(spacing: 0) {
                    JarvisHealthTableRow {
                        Spacer(minLength: 0)
                        Text("Min").frame(minWidth: JarvisHealthLayout.numberColumnWidth, alignment: .trailing)
                        Text("Avg bpm").frame(minWidth: JarvisHealthLayout.numberColumnWidth, alignment: .trailing)
                        Text("Kcal").frame(minWidth: JarvisHealthLayout.numberColumnWidth, alignment: .trailing)
                    }
                    .jarvisType(.caption)
                    .foregroundStyle(palette.inkFaint)
                    JarvisDivider()
                    ForEach(sessions) { session in
                        sessionRow(session, supportsSamples: supportsSamples)
                        JarvisDivider()
                    }
                }
            }
        }
    }

    private func sessionRow(_ session: JarvisHealthSession, supportsSamples: Bool) -> some View {
        let palette = design.palette
        let isOpen = expandedSessionID == session.id
        let editable = session.editable
        let isBusy = editable.map { deletingWorkoutID == $0.id } ?? false

        return VStack(alignment: .leading, spacing: theme.spacing.small) {
            JarvisRowButton(
                identifier: "chat.native.training.session.\(session.id)",
                action: { expandedSessionID = isOpen ? nil : session.id }
            ) {
                HStack(spacing: theme.spacing.small) {
                    VStack(alignment: .leading, spacing: theme.spacing.xxSmall) {
                        Text(session.name).jarvisType(.body).foregroundStyle(palette.ink)
                        Text(format.day(session.day)).jarvisType(.caption).foregroundStyle(palette.inkMuted)
                        if !session.muscleGroups.isEmpty {
                            Text(session.muscleGroups.map(\.title).joined(separator: ", "))
                                .jarvisType(.caption)
                                .foregroundStyle(palette.inkMuted)
                        }
                    }
                    Spacer(minLength: 0)
                    Text(session.minutes.map { format.number($0) } ?? "–")
                        .frame(minWidth: JarvisHealthLayout.numberColumnWidth, alignment: .trailing)
                    Text(session.averageHeartRate.map { format.number($0) } ?? "–")
                        .frame(minWidth: JarvisHealthLayout.numberColumnWidth, alignment: .trailing)
                    Text(session.kcal.map { format.number($0) } ?? "–")
                        .frame(minWidth: JarvisHealthLayout.numberColumnWidth, alignment: .trailing)
                }
                .jarvisType(.numSM)
                .foregroundStyle(palette.ink)
            }
            .disabled(isBusy)
            .confirmationDialog(
                "Delete this workout?",
                isPresented: Binding(
                    get: { editable != nil && confirmingDelete?.id == editable?.id },
                    set: { if !$0 { confirmingDelete = nil } }
                ),
                titleVisibility: .visible,
                presenting: confirmingDelete
            ) { workout in
                Button("Delete workout", role: .destructive) {
                    Task { await deleteWorkout(workout.id) }
                }
                Button("Cancel", role: .cancel) {}
            } message: { _ in
                Text("\(session.name), \(format.day(session.day)). This cannot be undone.")
            }

            if isOpen {
                JarvisTrainingSession(
                    rows: [session.row],
                    name: { JarvisHealthSeries.workoutName($0, language: language) },
                    language: language,
                    client: healthClient,
                    supportsSamples: supportsSamples
                )
                .id(session.id)
                if let editable {
                    HStack(spacing: theme.spacing.small) {
                        JarvisLabelledButton(
                            title: "Edit",
                            systemImage: "pencil",
                            identifier: "chat.native.training.edit.\(editable.id)",
                            isBusy: isBusy,
                            isCompact: true
                        ) {
                            editingWorkout = editable
                        }
                        JarvisLabelledButton(
                            title: "Delete",
                            systemImage: "trash",
                            identifier: "chat.native.training.delete.\(editable.id)",
                            isBusy: isBusy,
                            isCompact: true,
                            role: .danger
                        ) {
                            confirmingDelete = editable
                        }
                    }
                }
            }
        }
    }

    @ViewBuilder private func musclesPanel(logs: [JarvisGymLogEntry]) -> some View {
        let shown: [JarvisGymLogEntry] = switch filter {
        case .all, .gym: logs
        case .group(let group): logs.filter { $0.muscleGroups.contains(group) }
        case .run, .activities: []
        }
        if !shown.isEmpty {
            let days = JarvisMuscleDays(shown).dayCounts()
            let counts = JarvisMuscleGroup.allCases.compactMap { group -> (group: JarvisMuscleGroup, count: Int)? in
                if case .group(let selected) = filter, selected != group { return nil }
                return days[group].map { (group: group, count: $0) }
            }
            .sorted { $0.count > $1.count }
            let most = counts.first?.count ?? 1
            JarvisPanel(title: "Muscles trained", subtitle: "Days by muscle") {
                ForEach(counts, id: \.group) { item in
                    JarvisShareBarRow(title: item.group.title, value: "\(item.count)",
                                      share: Double(item.count) / Double(most))
                }
                VStack(spacing: 0) {
                    JarvisDivider()
                    ForEach(shown.sorted { $0.performedAt > $1.performedAt }, id: \.manualWorkoutID) { log in
                        muscleLogRow(log)
                        JarvisDivider()
                    }
                }
            }
        }
    }

    @ViewBuilder private func muscleLogRow(_ log: JarvisGymLogEntry) -> some View {
        if let id = log.manualWorkoutID {
            let editable = JarvisEditableWorkout(id: id, muscleGroups: log.muscleGroups,
                                                 durationMinutes: log.manualDurationMinutes, isMuscleLog: true)
            let day = format.day(JarvisMuscleDays.day(log.performedAt))
            let muscles = log.muscleGroups.map(\.title).joined(separator: ", ")
            JarvisEditableRow(
                identifier: "chat.native.training.muscleLog." + id, editTitle: "Edit", deleteTitle: "Delete",
                isBusy: deletingWorkoutID == id,
                onEdit: { editingWorkout = editable },
                onDelete: { confirmingDelete = editable }
            ) {
                VStack(alignment: .leading, spacing: theme.spacing.xxSmall) {
                    Text(muscles).jarvisType(.body).foregroundStyle(design.palette.ink)
                    Text(day).jarvisType(.caption).foregroundStyle(design.palette.inkMuted)
                }
                .accessibilityElement(children: .combine)
            }
            .confirmationDialog(
                "Delete this muscle log?",
                isPresented: Binding(
                    get: { confirmingDelete?.id == id },
                    set: { if !$0 { confirmingDelete = nil } }
                ),
                titleVisibility: .visible
            ) {
                Button("Delete muscle log", role: .destructive) {
                    Task { await deleteWorkout(id) }
                }
                Button("Cancel", role: .cancel) {}
            } message: {
                Text("\(muscles), \(day). This cannot be undone.")
            }
        }
    }

    private func applyFilter(to sessions: [JarvisHealthSession]) -> [JarvisHealthSession] {
        let counted = sessions.filter { $0.kind.isCountedWorkout }
        switch filter {
        case .all: return counted
        case .gym: return counted.filter { $0.kind == .gym }
        case .run: return counted.filter { $0.kind == .run }
        case .activities: return sessions.filter { !$0.kind.isCountedWorkout }
        case .group(let group): return counted.filter { $0.muscleGroups.contains(group) }
        }
    }

    @MainActor
    private func loadTraining() async {
        loadState = .loading
        actionError = nil
        guard let period = link.period else {
            loadState = .failed("Invalid training date range.")
            return
        }
        do {
            async let workoutsTask = healthClient.queryAll(JarvisHealthQuery(source: .workouts, period: period, limit: 500))
            // A day earlier, so a log whose Copenhagen day starts the range is read whatever the device time zone.
            let logsFrom = boundsStart.addingTimeInterval(-86_400)
            async let manualTask: [JarvisGymLogEntry]? = try? await JarvisManualWorkoutSource(client: healthClient).entries(since: logsFrom)
            async let targetsTask: JarvisHealthTargets? = try? await healthClient.trainingTargets()
            async let capabilitiesTask: JarvisHealthCapabilities? = try? await healthClient.capabilities()

            let workouts = try await workoutsTask.items
            let manual = await manualTask ?? []
            let targets = await targetsTask
            let capabilities = await capabilitiesTask
            guard !Task.isCancelled else { return }

            let muscleLogs = manual.filter(\.isMuscleLog)
            let mergedRows = Self.attachMuscleDays(
                muscleLogs, to: Self.mergeManualWorkouts(manual.filter { !$0.isMuscleLog }, into: workouts)
            )
            let sessions = JarvisHealthSeries.sessions(mergedRows, language: language)
            let supportsSamples = capabilities?.availableSources.contains(JarvisHealthSource.heartRate.rawValue) == true
            loadState = .loaded(sessions: sessions, muscleLogs: muscleLogs, targets: targets, supportsSamples: supportsSamples)
        } catch is CancellationError {
        } catch {
            guard !Task.isCancelled else { return }
            loadState = .failed(error.localizedDescription)
        }
    }

    @MainActor
    private func deleteWorkout(_ id: String) async {
        deletingWorkoutID = id
        actionError = nil
        defer { deletingWorkoutID = nil }
        do {
            try await healthClient.deleteWorkout(id: id)
            await JarvisAppCache.invalidateAll(.health)
            expandedSessionID = nil
            reloadToken += 1
        } catch {
            actionError = error.localizedDescription
        }
    }

    private static func instant(_ raw: String?) -> Date? {
        guard let raw else { return nil }
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let date = formatter.date(from: raw) { return date }
        formatter.formatOptions = [.withInternetDateTime]
        return formatter.date(from: raw)
    }

    /// Each traditional strength workout shows the muscles logged on its day.
    private static func attachMuscleDays(
        _ logs: [JarvisGymLogEntry],
        to rows: [[String: JSONValue]]
    ) -> [[String: JSONValue]] {
        let muscles = JarvisMuscleDays(logs)
        return rows.map { row in
            guard JarvisHealthLogic.workoutKind(row: row) == .gym,
                  let day = instant(row["start_at"]?.stringValue).map(JarvisMuscleDays.day)
                    ?? row["workout_date"]?.stringValue
            else { return row }
            var row = row
            let groups = muscles.groups(on: day)
            row["muscle_groups"] = groups.isEmpty ? nil : .array(groups.map { .string($0.rawValue) })
            return row
        }
    }

    private static func mergeManualWorkouts(
        _ manual: [JarvisGymLogEntry],
        into rows: [[String: JSONValue]]
    ) -> [[String: JSONValue]] {
        guard !manual.isEmpty else { return rows }
        var result = rows
        let formatter = ISO8601DateFormatter()
        var identities: [JarvisHealthWorkoutIdentity?] = result.map { row in
            guard let start = instant(row["start_at"]?.stringValue) else { return nil }
            let kind = JarvisHealthLogic.workoutKind(row: row)
            let healthKitID = row["healthkit_id"]?.stringValue
                ?? (row["manual_workout_id"] == nil ? row["id"]?.stringValue : nil)
            return JarvisHealthWorkoutIdentity(
                id: row["id"]?.stringValue,
                start: start,
                kind: kind,
                source: row["manual_workout_id"] == nil ? .healthKit : .manual,
                healthKitID: healthKitID
            )
        }
        for entry in manual {
            guard let manualID = entry.manualWorkoutID else { continue }
            let identity = JarvisHealthWorkoutIdentity(
                id: entry.healthKitID ?? manualID,
                start: entry.performedAt,
                kind: entry.workoutKind,
                source: .manual,
                healthKitID: entry.healthKitID
            )
            let matchedIndex: Int?
            if let hkID = entry.healthKitID?.lowercased(),
               let exact = identities.indices.first(where: { identities[$0]?.healthKitID?.lowercased() == hkID }) {
                matchedIndex = exact
            } else {
                let candidates = identities.indices.filter { index in
                    guard let existing = identities[index], existing.matches(identity) else { return false }
                    return result[index]["manual_workout_id"] == nil
                }
                matchedIndex = candidates.min {
                    abs((identities[$0]?.start ?? .distantPast).timeIntervalSince(entry.performedAt))
                        < abs((identities[$1]?.start ?? .distantPast).timeIntervalSince(entry.performedAt))
                }
            }
            if let index = matchedIndex {
                result[index]["manual_workout_id"] = .string(manualID)
                // As on the server, a joined session counts on the log's day, also across midnight.
                result[index]["workout_date"] = .string(
                    JarvisHealthPeriod.make(.today, now: entry.performedAt).endDate
                )
                result[index]["muscle_groups"] = .array(entry.muscleGroups.map { .string($0.rawValue) })
                if let title = entry.title?.trimmingCharacters(in: .whitespacesAndNewlines), !title.isEmpty,
                   result[index]["title"] == nil {
                    result[index]["title"] = .string(title)
                }
                if let minutes = entry.manualDurationMinutes {
                    result[index]["manual_workout_minutes"] = .number(Double(minutes))
                }
            } else {
                formatter.formatOptions = [.withInternetDateTime]
                var row: [String: JSONValue] = [
                    "id": .string(manualID),
                    "workout_type": .string(entry.workoutType),
                    "session": .string(entry.session.rawValue.capitalized),
                    "start_at": .string(formatter.string(from: entry.performedAt)),
                    "duration_seconds": .number(entry.durationMinutes * 60),
                    "manual_workout_id": .string(manualID),
                    "muscle_groups": .array(entry.muscleGroups.map { .string($0.rawValue) }),
                ]
                if let identifier = entry.healthActivityIdentifier {
                    row["activity_identifier"] = .string(identifier)
                }
                if let title = entry.title?.trimmingCharacters(in: .whitespacesAndNewlines), !title.isEmpty {
                    row["title"] = .string(title)
                }
                if let minutes = entry.manualDurationMinutes {
                    row["manual_workout_minutes"] = .number(Double(minutes))
                }
                result.append(row)
                identities.append(identity)
            }
        }
        return result
    }

    private static func localDate(fromDay day: String) -> Date? {
        let parts = day.split(separator: "-").compactMap { Int($0) }
        guard parts.count == 3 else { return nil }
        var components = DateComponents()
        components.year = parts[0]
        components.month = parts[1]
        components.day = parts[2]
        return Calendar.current.date(from: components)
    }

    private static func localDayString(from date: Date) -> String {
        let parts = Calendar.current.dateComponents([.year, .month, .day], from: date)
        return String(format: "%04d-%02d-%02d", parts.year ?? 0, parts.month ?? 0, parts.day ?? 0)
    }

    private static func days(from start: String, through end: String) -> [String] {
        guard start <= end else { return [] }
        var result: [String] = []
        var cursor = start
        while cursor <= end && result.count < 366 {
            result.append(cursor)
            guard let next = JarvisHealthDays.adding(1, to: cursor) else { break }
            cursor = next
        }
        return result
    }
}

// MARK: - Cost (read-only)

private enum ChatNativeUsageLoadState {
    case loading
    case loaded(JarvisUsageSummary)
    case failed(String)
}

struct JarvisChatCostResultSheet: View {
    let link: ChatNativeResult.CostLink
    let client: JarvisClient
    let language: JarvisAppLanguage
    let onClose: () -> Void

    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    @State private var selectedPeriod: JarvisUsagePeriod
    @State private var currency: JarvisUsageCurrency = .dkk
    @State private var breakdownTab: JarvisUsageBreakdownTab = .feature
    @State private var selectedBucketID: String?
    @State private var usageState: ChatNativeUsageLoadState = .loading
    @State private var usageReloadToken = 0

    @State private var azureGroupBy = "service"
    @State private var providers = JarvisProviderUsageStore()
    @State private var azureReloadToken = 0
    @State private var azureForce = false

    private let usageClient: JarvisUsageClient

    init(
        link: ChatNativeResult.CostLink,
        client: JarvisClient,
        language: JarvisAppLanguage,
        onClose: @escaping () -> Void
    ) {
        self.link = link
        self.client = client
        self.language = language
        self.onClose = onClose
        self.usageClient = JarvisUsageClient(client: client)
        _selectedPeriod = State(initialValue: link.period)
    }

    private var azureKey: JarvisProviderUsageStore.AzureKey {
        JarvisProviderUsageStore.AzureKey(period: selectedPeriod, groupBy: azureGroupBy)
    }

    private var selectablePeriods: [JarvisUsagePeriod] {
        link.allowedPeriods
    }

    var body: some View {
        VStack(alignment: .leading, spacing: theme.spacing.medium) {
            HStack(alignment: .center, spacing: theme.spacing.small) {
                Text(link.source == .usage ? "Estimated usage" : "Azure billing")
                    .jarvisType(.title)
                    .foregroundStyle(design.palette.ink)
                JarvisInlineTag(
                    title: link.source == .usage ? "Estimate" : "Actual billing",
                    isAccent: link.source == .usage
                )
                Spacer(minLength: 0)
                JarvisSheetCloseButton(title: "Close", action: onClose)
            }
            Text(link.source == .usage
                 ? "Read-only estimate from recorded Jarvis usage. Not actual Azure billing."
                 : "Read-only actual Azure billing from Azure Cost Management. Separate from Jarvis usage estimates.")
                .jarvisType(.caption)
                .foregroundStyle(design.palette.inkMuted)
                .fixedSize(horizontal: false, vertical: true)

            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: theme.spacing.small) {
                    ForEach(selectablePeriods) { option in
                        JarvisChip(
                            title: periodTitle(option),
                            isOn: selectedPeriod == option,
                            isLarge: false,
                            identifier: "chat.native.cost.period.\(option.rawValue)"
                        ) {
                            selectedPeriod = option
                            selectedBucketID = nil
                        }
                    }
                }
            }

            ScrollView {
                switch link.source {
                case .usage:
                    usageBody
                case .azure:
                    JarvisAzureUsageTab(
                        store: providers,
                        client: usageClient,
                        key: azureKey,
                        format: JarvisProviderUsageFormat(language: language, now: Date()),
                        onGroupBy: { azureGroupBy = $0 },
                        onRetry: {
                            azureForce = true
                            azureReloadToken += 1
                        }
                    )
                }
            }
        }
        .jarvisPadding(.large)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(JarvisSurfaceStyle(color: design.palette.surface))
        .task(id: "\(link.source.rawValue):\(selectedPeriod.rawValue):\(azureGroupBy):\(usageReloadToken):\(azureReloadToken)") {
            await loadSelectedSource()
        }
        .accessibilityIdentifier("chat.native.cost.\(link.source.rawValue)")
    }

    @ViewBuilder
    private var usageBody: some View {
        switch usageState {
        case .loading:
            JarvisPanel {
                JarvisThemeVStack(alignment: .leading, spacing: .small) {
                    JarvisSkeletonLine(width: theme.spacing.large * 8)
                    JarvisSkeletonLine(height: theme.spacing.large * 5)
                    JarvisSkeletonLine()
                }
            }
            .accessibilityIdentifier("chat.native.cost.usage.loading")
        case .failed(let message):
            JarvisPanel {
                JarvisFailureNotice(
                    title: "Could not load usage",
                    message: message,
                    actionTitle: "Retry",
                    action: { usageReloadToken += 1 }
                )
            }
            .accessibilityIdentifier("chat.native.cost.usage.error")
        case .loaded(let summary):
            JarvisThemeVStack(alignment: .leading, spacing: .medium) {
                costsWithheldBanner(summary)
                JarvisLiveUsagePanel(
                    section: summary.liveUsage,
                    format: JarvisProviderUsageFormat(language: language, now: Date()),
                    period: summary.period,
                    allPeriodTitle: periodTitle(.all)
                )
                .jarvisTypeBoundary()
                if let note = summary.partialTotalsNote(language: language) {
                    JarvisStatusBanner(
                        systemImage: "info.circle",
                        title: insightsText(.usagePartialTotalsTitle),
                        message: note
                    )
                    .accessibilityIdentifier("chat.native.cost.usage.partial")
                }
                if !summary.isEmpty {
                    usageSummaryPanels(summary).jarvisTypeBoundary()
                } else if !summary.hasLiveCalls {
                    JarvisPanel {
                        JarvisEmptyState(
                            title: summary.costsWithheld
                                ? insightsText(.usageCostsWithheldNoActivity)
                                : "No Jarvis usage entries in this period"
                        )
                    }
                }
            }
        }
    }

    /// Why no cost is shown when the stored estimates cannot be vouched for; nothing when costs are shown.
    @ViewBuilder
    private func costsWithheldBanner(_ summary: JarvisUsageSummary) -> some View {
        if let key = summary.costsWithheldNoteKey {
            JarvisStatusBanner(
                systemImage: "info.circle",
                title: insightsText(.usageCostsWithheldTitle),
                message: insightsText(key)
            )
            .accessibilityIdentifier("chat.native.cost.usage.costNote")
        }
    }

    private func insightsText(_ key: JarvisInsightsLocalizationKey) -> String {
        JarvisInsightsLocalization.string(key, language: language)
    }

    private func usageSummaryPanels(_ summary: JarvisUsageSummary) -> some View {
        let palette = design.palette
        let selectedBucket = selectedBucketID.flatMap { id in summary.buckets.first { $0.id == id } }
        let canRenderCurrency = currency == .dkk || summary.hasUsdCosts
        let sourceBuckets = canRenderCurrency ? summary.sourceBuckets(currency: currency) : []
        let activeSources = orderedSources(in: sourceBuckets)
        let chartBuckets = sourceBuckets.map { bucket in
            JarvisStackedBarBucket(
                id: bucket.id,
                label: shortBucketLabel(bucket.startKey),
                segments: activeSources.compactMap { source in
                    guard let value = bucket.bySource[source], value > 0 else { return nil }
                    return JarvisStackedBarSegment(id: source, value: value, color: sourceColor(source))
                }
            )
        }
        let maxValue = sourceBuckets.map(\.total).max() ?? 0
        let totalAmount = summary.value(in: selectedBucket, currency: currency)
        let slices = summary.breakdownSlices(tab: breakdownTab, currency: currency, in: selectedBucket)
        let models = summary.modelRows(in: selectedBucket)
        let totals = summary.totals(in: selectedBucket)

        return JarvisThemeVStack(alignment: .leading, spacing: .medium) {
            if !summary.costsWithheld {
            JarvisPanel {
                JarvisThemeVStack(alignment: .leading, spacing: .medium) {
                    HStack(alignment: .top, spacing: theme.spacing.small) {
                        JarvisThemeVStack(alignment: .leading, spacing: .xSmall) {
                            Text(totalAmount.map { formatAmount($0, usesCost: summary.usesCost) } ?? "–")
                                .jarvisType(.numXL)
                                .foregroundStyle(palette.ink)
                                .accessibilityIdentifier("chat.native.cost.usage.total")
                            Text(periodTitle(summary.period))
                                .jarvisType(.caption)
                                .foregroundStyle(palette.inkMuted)
                        }
                        Spacer(minLength: 0)
                        if summary.usesCost {
                            HStack(spacing: theme.spacing.xSmall) {
                                ForEach(JarvisUsageCurrency.allCases) { option in
                                    JarvisChip(
                                        title: option.code,
                                        isOn: currency == option,
                                        isLarge: false,
                                        identifier: "chat.native.cost.currency.\(option.rawValue)"
                                    ) {
                                        currency = option
                                    }
                                }
                            }
                        }
                    }

                    if !chartBuckets.isEmpty && maxValue > 0 {
                        JarvisStackedBarChart(
                            buckets: chartBuckets,
                            selectedID: selectedBucketID,
                            topAxisLabel: formatAmount(maxValue, usesCost: summary.usesCost),
                            bottomAxisLabel: "0",
                            onSelect: { tapped in
                                selectedBucketID = tapped
                            }
                        )
                        if !activeSources.isEmpty {
                            JarvisLegend(items: activeSources.map { source in
                                let sum = sourceBuckets.reduce(0) { $0 + ($1.bySource[source] ?? 0) }
                                return JarvisLegendItem(
                                    id: source,
                                    title: source.capitalized,
                                    value: formatAmount(sum, usesCost: summary.usesCost),
                                    color: sourceColor(source)
                                )
                            })
                        }
                    }
                }
            }
            }

            JarvisPanel(title: "Breakdown") {
                JarvisThemeVStack(alignment: .leading, spacing: .medium) {
                    JarvisSegmentedBar(
                        title: "Breakdown",
                        identifierPrefix: "chat.native.cost.breakdown",
                        items: JarvisUsageBreakdownTab.allCases.map {
                            JarvisTabItem(tag: $0, title: $0.title(language: language))
                        },
                        selection: $breakdownTab
                    )
                    if slices.isEmpty {
                        JarvisEmptyState(
                            title: "No breakdown available",
                            message: summary.usesCost && currency == .usd && !summary.hasUsdCosts
                                ? "Switch to DKK to view the breakdown for this period."
                                : "No entries match this breakdown."
                        )
                    } else {
                        JarvisThemeVStack(alignment: .leading, spacing: .small) {
                            let measured = slices.filter(\.hasValue)
                            ForEach(Array(measured.enumerated()), id: \.element.id) { index, slice in
                                JarvisShareBarRow(
                                    title: slice.name ?? slice.id,
                                    note: [
                                        slice.shareText,
                                        summary.breakdownMeasure == .tokens
                                            ? String(format: insightsText(.usageRecordsCount), slice.records) : nil,
                                    ].compactMap { $0 }.joined(separator: " · "),
                                    value: summary.breakdownMeasure == .tokens
                                        ? String(format: insightsText(.usageTokensValue), formatCompact(slice.value))
                                        : formatAmount(slice.value, usesCost: summary.usesCost),
                                    share: slice.fraction ?? 0,
                                    tint: index == 0 ? palette.accent : nil
                                )
                            }
                            ForEach(slices.filter { !$0.hasValue }) { slice in
                                JarvisKeyValueRow(
                                    label: slice.name ?? slice.id,
                                    value: "\(insightsText(.usageNoTokensReported)) · "
                                        + String(format: insightsText(.usageRecordsCount), slice.records),
                                    isMono: true,
                                    showsTopDivider: true
                                )
                            }
                            Text(insightsText(summary.breakdownMeasure == .tokens ? .usageShareOfTokens : .usageShareOfCost))
                                .jarvisType(.caption)
                                .foregroundStyle(palette.inkFaint)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                }
            }

            if !models.isEmpty {
                JarvisPanel(title: "By model", isFlush: true) {
                    JarvisOpsTable(
                        leadingHeader: "Model",
                        columnHeaders: summary.costsWithheld ? ["Tokens"] : ["Tokens", currency.code],
                        rows: models.map { row -> JarvisOpsTableRow in
                            let tokenCell = row.hasTokens ? formatCompact(row.inputTokens + row.outputTokens) : "–"
                            if summary.costsWithheld {
                                return JarvisOpsTableRow(id: row.id, leading: row.model, columns: [tokenCell])
                            }
                            let costCell = row.cost(in: currency).map { formatAmount($0, usesCost: true) } ?? "–"
                            return JarvisOpsTableRow(id: row.id, leading: row.model, columns: [tokenCell, costCell])
                        },
                        isLeadingMono: true
                    )
                    .jarvisPadding(.horizontal, .large)
                    .jarvisPadding(.bottom, .medium)
                }
            }

            let resourceRows = resourceSummaryRows(totals)
            if !resourceRows.isEmpty {
                JarvisPanel(title: "Resources") {
                    VStack(alignment: .leading, spacing: 0) {
                        ForEach(Array(resourceRows.enumerated()), id: \.offset) { index, row in
                            JarvisKeyValueRow(
                                label: row.0,
                                value: row.1,
                                isMono: true,
                                showsTopDivider: index > 0
                            )
                        }
                    }
                }
            }
        }
    }

    @MainActor
    private func loadSelectedSource() async {
        switch link.source {
        case .usage:
            usageState = .loading
            do {
                let period = selectedPeriod
                let report = try await usageClient.report(period: period)
                guard !Task.isCancelled else { return }
                let summary = await JarvisUsageSummary.prepare(report: report, period: period)
                guard !Task.isCancelled, selectedPeriod == period else { return }
                usageState = .loaded(summary)
            } catch is CancellationError {
            } catch {
                guard !Task.isCancelled else { return }
                usageState = .failed(error.localizedDescription)
            }
        case .azure:
            let force = azureForce
            azureForce = false
            await providers.loadAzure(azureKey, client: usageClient, force: force, now: Date())
        }
    }

    private func periodTitle(_ period: JarvisUsagePeriod) -> String {
        switch period {
        case .today: "Today"
        case .currentMonth: "This month"
        case .lastMonth: "Last month"
        case .sevenDays: "7d"
        case .thirtyDays: "30d"
        case .ninetyDays: "90d"
        case .all: "All time"
        }
    }

    private func orderedSources(in buckets: [JarvisUsageSourceBucket]) -> [String] {
        var totals: [String: Double] = [:]
        for bucket in buckets {
            for (source, value) in bucket.bySource {
                totals[source, default: 0] += value
            }
        }
        return totals.keys.sorted { (totals[$0] ?? 0) > (totals[$1] ?? 0) }
    }

    private func sourceColor(_ source: String) -> Color {
        let palette = design.palette
        switch source.lowercased() {
        case "chat", "foundry": return palette.accent
        case "voice": return palette.data2
        case "factory", "runner", "github": return palette.data3
        default: return palette.data4
        }
    }

    private func shortBucketLabel(_ key: String) -> String {
        if key.count >= 10 { return String(key.suffix(2)) }
        return key
    }

    private func formatAmount(_ value: Double, usesCost: Bool) -> String {
        if usesCost {
            let formatted = value.formatted(.number.precision(.fractionLength(2)).locale(language.locale))
            return "\(formatted) \(currency.code)"
        }
        return value.formatted(.number.precision(.fractionLength(0)).locale(language.locale))
    }

    private func formatCompact(_ value: Double) -> String {
        JarvisUsageCount.compact(value, locale: language.locale)
    }

    private func formatExact(_ value: Double) -> String {
        value.formatted(.number.precision(.fractionLength(0)).locale(language.locale))
    }

    private func resourceSummaryRows(_ totals: JarvisUsageTotals) -> [(String, String)] {
        var rows: [(String, String)] = []
        if totals.tokens > 0 { rows.append(("Tokens", formatCompact(totals.tokens))) }
        if totals.turns > 0 { rows.append(("Turns", formatExact(totals.turns))) }
        for (source, value) in totals.minutesBySource.sorted(by: { $0.key < $1.key }) {
            let minutes = value.formatted(.number.precision(.fractionLength(1)).locale(language.locale))
            rows.append((JarvisStatusLogic.readable(source), "\(minutes) min"))
        }
        if totals.premiumRequests > 0 { rows.append(("Premium requests", formatExact(totals.premiumRequests))) }
        return rows
    }
}
