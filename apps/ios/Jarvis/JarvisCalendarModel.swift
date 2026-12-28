import JarvisCore
import SwiftUI

enum JarvisCalendarMode: String, CaseIterable, Identifiable {
    /// `days` shows `JarvisCalendarMetrics.spanDays` days side by side (#2455: it was a seven-day week).
    case agenda, days, month

    var id: String { rawValue }
    var title: String {
        switch self {
        case .agenda: "Agenda"
        case .days: "\(JarvisCalendarMetrics.spanDays) days"
        case .month: "Month"
        }
    }
}

/// What a load of the visible window ended in. `stale` keeps the earlier events on screen with their time.
enum JarvisCalendarLoadState: Equatable {
    case idle, loading, loaded
    case offline
    case failed
}

/// One short message above the bottom of the page, with an optional action (Undo, Retry).
struct JarvisCalendarToast: Identifiable {
    let id = UUID()
    var text: String
    var systemImage: String?
    var actionTitle: String?
    var action: (() -> Void)?
}

/// A moved repeating event waits here until the owner says whether the change is for this one or all.
struct JarvisCalendarPendingMove: Identifiable {
    let id = UUID()
    let entry: JarvisTodayCalendarEntry
    let start: Date
}

enum JarvisCalendarMoveScope { case occurrence, all }

/// Asked when a new event or a "this and later" change is still unsent and another editor is about to replace it.
struct JarvisCalendarUnsavedPrompt: Identifiable {
    let id = UUID()
    let title: String
    let isNew: Bool
}

enum JarvisCalendarUnsavedChoice { case save, discard, keepEditing }

/// The Calendar page's state: the window being shown, the calendars and which of them are on, the editor that is
/// open, search and the short messages. Reads and writes go through `JarvisBackendCalendarSource`.
@MainActor @Observable final class JarvisCalendarModel {
    private static let visibilityKey = "jarvis.calendar.visibility"
    private static let newEventKey = "jarvis.calendar.newEventCalendar"

    let source: JarvisBackendCalendarSource?
    let calendar: Calendar
    let format: JarvisCalendarFormat
    private let onChanged: () async -> Void

    var mode: JarvisCalendarMode = .agenda {
        // The day view opens on the selected day as its first column.
        didSet { if mode == .days, oldValue != .days { firstDay = calendar.startOfDay(for: selectedDay) } }
    }
    var selectedDay: Date {
        // Choosing a day the day view does not show starts its days there; a day it shows leaves them in place, so a
        // tap on a column's head or an event never moves the columns.
        didSet { if !isInSpan(selectedDay) { firstDay = calendar.startOfDay(for: selectedDay) } }
    }
    /// The first of the days the day view shows (`spanDays` from here).
    private(set) var firstDay: Date
    var now = Date()

    var calendars: [JarvisCalendarInfo] = []
    var needsConsent = false
    var calendarsLoaded = false
    var calendarsFailed = false
    private var visibility: [String: Bool]
    private var preferredNewCalendar: String?

    var events: [JarvisTodayCalendarEntry] = []
    var state = JarvisCalendarLoadState.idle
    var lastSynced: Date?
    var truncated = false
    var failedCalendarIds: [String] = []
    @ObservationIgnored private var loadToken = 0
    @ObservationIgnored private var calendarRead: Task<JarvisCalendarList, Error>?
    @ObservationIgnored private var displayedWindow: JarvisCalendarWindow?
    var refreshStamp = 0

    var isSearching = false
    var searchText = ""
    var searchResults: [JarvisTodayCalendarEntry] = []
    var searchState = JarvisCalendarLoadState.idle
    @ObservationIgnored private var searchToken = 0

    var editor: JarvisCalendarEditSession?
    /// True while the day view moves an event or holds an empty slot, so the sideways paging stands aside.
    var isHandlingEvent = false
    var isCompletingDelete = false
    var isUndoingDelete = false
    var toast: JarvisCalendarToast?
    var pendingMove: JarvisCalendarPendingMove?
    /// A new event or a "this and later" change is waiting for the owner to choose before another editor opens.
    var unsavedPrompt: JarvisCalendarUnsavedPrompt?
    var isCalendarsPresented = false
    @ObservationIgnored private var movingIds: Set<String> = []
    @ObservationIgnored private var consumedUndoTokens: Set<UUID> = []
    @ObservationIgnored private var unsavedAnswer: CheckedContinuation<JarvisCalendarUnsavedChoice, Never>?
    @ObservationIgnored private var toastTask: Task<Void, Never>?
    @ObservationIgnored private var isReplacingEditor = false
    /// DEBUG launch arguments run once, after the first load.
    @ObservationIgnored var launchApplied = false

    init(source: JarvisBackendCalendarSource?, language: JarvisAppLanguage, calendar: Calendar,
         onChanged: @escaping () async -> Void) {
        self.source = source
        self.calendar = calendar
        self.format = JarvisCalendarFormat(calendar: calendar, language: language)
        self.onChanged = onChanged
        selectedDay = calendar.startOfDay(for: Date())
        firstDay = calendar.startOfDay(for: Date())
        visibility = UserDefaults.standard.dictionary(forKey: Self.visibilityKey) as? [String: Bool] ?? [:]
        preferredNewCalendar = UserDefaults.standard.string(forKey: Self.newEventKey)
    }

    // MARK: Window

    /// The days the current view needs, as a half-open interval.
    var window: DateInterval {
        switch mode {
        case .agenda:
            let first = format.weekStart(selectedDay)
            return DateInterval(start: first, end: format.addDays(JarvisCalendarMetrics.agendaDays, to: first))
        case .days:
            return DateInterval(start: firstDay, end: format.addDays(JarvisCalendarMetrics.spanDays, to: firstDay))
        case .month:
            let grid = format.monthGrid(of: selectedDay)
            let first = grid.first ?? selectedDay
            return DateInterval(start: first, end: format.addDays(grid.count, to: first))
        }
    }

    /// Changes whenever something the load depends on changes; the page reloads on it.
    var loadKey: String {
        "\(window.start.timeIntervalSince1970)-\(window.end.timeIntervalSince1970)-\(calendarsLoaded)-\(needsConsent)-\(visibleIdsKey)-\(refreshStamp)"
    }

    /// The days the day view shows, in order.
    var spanDays: [Date] { format.days(JarvisCalendarMetrics.spanDays, from: firstDay) }

    private func isInSpan(_ day: Date) -> Bool {
        let start = calendar.startOfDay(for: day)
        return start >= firstDay && start < format.addDays(JarvisCalendarMetrics.spanDays, to: firstDay)
    }

    /// Today, and in the day view today as the first column.
    func goToToday() {
        let today = calendar.startOfDay(for: Date())
        firstDay = today
        selectedDay = today
        now = Date()
    }

    func shift(by steps: Int) {
        switch mode {
        case .days:
            // The columns move by their own number of days and the selection moves with them.
            let days = steps * JarvisCalendarMetrics.spanDays
            firstDay = format.addDays(days, to: firstDay)
            selectedDay = format.addDays(days, to: selectedDay)
        case .agenda:
            selectedDay = format.addDays(steps * 7, to: selectedDay)
        case .month:
            selectedDay = calendar.date(byAdding: .month, value: steps, to: selectedDay) ?? selectedDay
        }
    }

    func entries(on day: Date) -> [JarvisTodayCalendarEntry] {
        events.filter { $0.covers(day, calendar: calendar) }
            .sorted { first, second in
                if first.isAllDay != second.isAllDay { return first.isAllDay }
                return (first.start, first.id) < (second.start, second.id)
            }
    }

    // MARK: Calendars

    var visibleCalendarIds: [String] {
        calendars.filter { isShown($0) }.map(\.id)
    }

    private var visibleIdsKey: String { visibleCalendarIds.joined(separator: ",") }

    func isShown(_ info: JarvisCalendarInfo) -> Bool {
        visibility[info.id] ?? info.selected
    }

    func setShown(_ info: JarvisCalendarInfo, _ shown: Bool) {
        visibility[info.id] = shown
        UserDefaults.standard.set(visibility, forKey: Self.visibilityKey)
    }

    var writableCalendars: [JarvisCalendarInfo] { calendars.filter { !$0.isReadOnly } }

    /// Where a new event goes: the calendar Dan chose, else the main one.
    var newEventCalendar: JarvisCalendarInfo? {
        if let preferredNewCalendar, let match = writableCalendars.first(where: { $0.id == preferredNewCalendar }) {
            return match
        }
        return JarvisCalendarList(needsConsent: needsConsent, calendars: calendars).defaultWritable
    }

    func setNewEventCalendar(_ info: JarvisCalendarInfo) {
        preferredNewCalendar = info.id
        UserDefaults.standard.set(info.id, forKey: Self.newEventKey)
    }

    func info(for entry: JarvisTodayCalendarEntry) -> JarvisCalendarInfo? {
        if let id = entry.calendarId, let match = calendars.first(where: { $0.id == id }) { return match }
        return calendars.first(where: \.primary)
    }

    func colourSlot(for entry: JarvisTodayCalendarEntry) -> Int {
        let index = calendars.firstIndex { $0.id == (entry.calendarId ?? info(for: entry)?.id) } ?? 0
        return JarvisCalendarColour.slot(forHex: info(for: entry)?.colour, fallbackIndex: index)
    }

    func colourSlot(for info: JarvisCalendarInfo) -> Int {
        JarvisCalendarColour.slot(forHex: info.colour, fallbackIndex: calendars.firstIndex { $0.id == info.id } ?? 0)
    }

    func colourSlot(calendarId: String?) -> Int {
        guard let match = calendars.first(where: { $0.id == calendarId }) ?? calendars.first(where: \.primary) else {
            return 0
        }
        return colourSlot(for: match)
    }

    func discardEditor() {
        editor?.cancelPending()
        editor = nil
    }

    // MARK: Drafts

    /// Edits kept on this phone that the calendar has not confirmed yet, newest first.
    var waitingDrafts: [JarvisDraftRecord] = []
    private var draftedEvents: [(eventID: String, calendarID: String?)] = []

    func reloadDrafts() {
        waitingDrafts = JarvisDraftStore.shared.all(.event).sorted { $0.savedAt > $1.savedAt }
        draftedEvents = waitingDrafts.compactMap { record in
            record.body(JarvisEventDraftBody.self).map { (eventID: $0.occurrence.id, calendarID: $0.calendarID) }
        }
    }

    func hasDraft(_ entry: JarvisTodayCalendarEntry) -> Bool {
        draftedEvents.contains { $0.eventID == entry.id && isSameCalendar($0.calendarID, entry.calendarId) }
    }

    /// The open editor is this row's event: the same id in the same calendar.
    func isEditing(_ entry: JarvisTodayCalendarEntry) -> Bool {
        guard let editor, !editor.isNew, editor.occurrence.id == entry.id else { return false }
        return isSameCalendar(editor.occurrence.calendarId, entry.calendarId)
    }

    private var primaryCalendarID: String? { calendars.first(where: \.primary)?.id }

    private func isSameCalendar(_ first: String?, _ second: String?) -> Bool {
        JarvisCalendarIdentity.calendar(first, primary: primaryCalendarID)
            == JarvisCalendarIdentity.calendar(second, primary: primaryCalendarID)
    }

    /// Opens exactly this stored edit, under the name of its own calendar.
    @MainActor func openDraft(_ record: JarvisDraftRecord) async {
        guard let body = record.body(JarvisEventDraftBody.self) else { return }
        guard await prepareForNewEditor() else { return }
        let name: String?? = body.occurrence.isNew
            ? .none
            : .some(verifiedCalendar(for: body.calendarID ?? "primary")?.name)
        editor = makeSession(body.occurrence, readOnly: false, entry: nil, calendarNameOverride: name,
                             restoring: JarvisDraftStore.shared.read(.event, key: record.key))
    }

    /// Writes the open edit to disk before the page goes away or the app is suspended.
    func persistEditorDraft() {
        editor?.persistDraft()
    }

    /// Closes the editor and keeps what is stored; it stays open when the edit could not be stored.
    @MainActor func closeEditorKeepingDraft() {
        guard let session = editor else { return }
        session.cancelPending()
        guard session.keepDraft() else {
            show(JarvisCalendarToast(text: "Could not keep the change on this phone.",
                                     systemImage: "exclamationmark.circle"))
            return
        }
        editor = nil
        reloadDrafts()
    }

    /// Closes the editor and deletes the stored copy: the owner asked for it.
    @MainActor func closeEditorDiscarding() {
        editor?.discardDraft()
        discardEditor()
        reloadDrafts()
    }

    func isReadOnly(_ entry: JarvisTodayCalendarEntry) -> Bool {
        entry.readOnly == true || info(for: entry)?.isReadOnly == true
    }

    func name(of entry: JarvisTodayCalendarEntry) -> String? { info(for: entry)?.name }

    @MainActor func loadCalendars() async {
        guard let source else {
            state = .failed
            calendarsLoaded = true
            return
        }
        // A notification, the calendar picker and the list can open together.
        let read = calendarRead ?? Task { try await source.calendars() }
        calendarRead = read
        defer { if calendarRead == read { calendarRead = nil } }
        do {
            let list = try await read.value
            guard calendarRead == read else { return }
            calendars = list.calendars
            needsConsent = list.needsConsent
            calendarsFailed = false
        } catch {
            guard calendarRead == read else { return }
            calendarsFailed = true
        }
        calendarsLoaded = true
    }

    func retryCalendars() {
        calendarsLoaded = false
    }

    func stopLoading() {
        calendarRead?.cancel()
        calendarRead = nil
        loadToken += 1
    }
    // MARK: Events

    @MainActor func load() async {
        guard let source else {
            state = .failed
            return
        }
        guard calendarsLoaded, !Task.isCancelled else { return }
        let range = window
        let ids = needsConsent ? [] : visibleCalendarIds
        loadToken += 1
        let token = loadToken
        let allHidden = !needsConsent && !calendars.isEmpty && ids.isEmpty
        if allHidden || displayedWindow?.matches(range: range, calendars: ids) != true {
            displayedWindow = nil
            events = []
            lastSynced = nil
            truncated = false
            failedCalendarIds = []
        }
        if allHidden {
            state = .loaded
            lastSynced = Date()
            return
        }
        state = .loading
        let repository: JarvisRepository<JarvisCalendarWindow> = await JarvisAppCache.repository(.calendar, scope: "window") { _ in
            let page = try await source.fetch(from: range.start, to: range.end, calendarIds: ids)
            return .modified(.init(range: range, calendars: ids, page: page, readAt: Date()), validator: nil)
        }
        guard !Task.isCancelled, token == loadToken else { return }
        // Keep external edits visible on every open, including a return inside the normal freshness window.
        for await update in repository.updates(force: true) {
            guard !Task.isCancelled, token == loadToken, range == window,
                  ids == (needsConsent ? [] : visibleCalendarIds) else { return }
            switch update {
            case .cached(let copy, _):
                if displayedWindow == nil, copy.matches(range: range, calendars: ids) { showWindow(copy) }
            case .fresh(let copy):
                showWindow(copy)
                state = .loaded
            case .failed(let error, _):
                if case JarvisTodayDataError.offline = error { state = .offline } else { state = .failed }
            case .refreshing: break
            }
        }
    }

    private func showWindow(_ copy: JarvisCalendarWindow) {
        displayedWindow = copy
        events = copy.page.entries
        truncated = copy.page.truncated
        failedCalendarIds = copy.page.failedCalendarIds
        lastSynced = copy.readAt
    }

    /// Events from an earlier load are on screen but the last try failed.
    var isStale: Bool { (state == .offline || state == .failed) && lastSynced != nil }

    func refresh() { refreshStamp += 1 }

    func didChange() async {
        loadToken += 1
        await onChanged()
        refresh()
    }

    // MARK: Search

    func beginSearch() {
        isSearching = true
        searchText = ""
        searchResults = []
        searchState = .idle
    }

    func endSearch() {
        isSearching = false
        searchText = ""
        searchResults = []
        searchState = .idle
        searchToken += 1
    }

    @MainActor func runSearch() async {
        let query = searchText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let source, !query.isEmpty else {
            searchResults = []
            searchState = .idle
            return
        }
        try? await Task.sleep(for: .milliseconds(350))
        if Task.isCancelled { return }
        searchToken += 1
        let token = searchToken
        searchState = .loading
        let today = calendar.startOfDay(for: Date())
        let from = format.addDays(-JarvisCalendarMetrics.searchDaysBefore, to: today)
        let to = format.addDays(JarvisCalendarMetrics.searchDays, to: from)
        do {
            let page = try await source.fetch(from: from, to: to, query: query,
                                              calendarIds: needsConsent ? [] : visibleCalendarIds)
            guard token == searchToken, !Task.isCancelled else { return }
            searchResults = page.entries.sorted { $0.start < $1.start }
            searchState = .loaded
        } catch {
            if Task.isCancelled || token != searchToken { return }
            if case JarvisTodayDataError.offline = error { searchState = .offline } else { searchState = .failed }
        }
    }

    // MARK: Editing

    func open(_ entry: JarvisTodayCalendarEntry) {
        Task { await openEditor(entry) }
    }

    /// A tapped event alert: reads that one event and opens it, or says why it could not be opened.
    @MainActor func openEvent(_ target: JarvisCalendarEventTarget) async {
        guard let source else { return }
        do {
            let entry = try await source.event(id: target.eventID, calendarId: target.calendarID)
            if let expected = target.calendarID, let actual = entry.calendarId, expected != actual {
                throw JarvisCalendarSourceError.notFound
            }
            // Which calendar is the main one decides whose stored edit this is.
            if !calendarsLoaded { await loadCalendars() }
            guard !Task.isCancelled else { return }
            await openEditor(entry, fromDetail: true)
        } catch {
            if Task.isCancelled { return }
            show(JarvisCalendarToast(
                text: "This event could not be opened. It may have been moved or deleted.",
                systemImage: "exclamationmark.circle"))
        }
    }

    func create(on day: Date, minutes: Int? = nil, endMinutes: Int? = nil) {
        Task { await createEditor(on: day, minutes: minutes, endMinutes: endMinutes) }
    }

    @MainActor func openEditor(_ entry: JarvisTodayCalendarEntry, fromDetail: Bool = false) async {
        if isEditing(entry) { return }
        guard await prepareForNewEditor() else { return }
        let day = calendar.startOfDay(for: entry.start)
        let shown: Bool = switch mode {
        case .agenda: true
        case .days: spanDays.contains(day)
        case .month: format.monthGrid(of: selectedDay).contains(day)
        }
        if shown { selectedDay = day }
        editor = makeSession(CalendarEventDraft(entry), readOnly: isReadOnly(entry), entry: entry, fromDetail: fromDetail)
    }

    /// Opens a fresh event confirmed by exact `eventId` + `calendarId` from a Chat native result (#2588).
    /// Never falls back to a primary or default-writable calendar when resolving identity or permissions.
    @MainActor func openVerifiedEditor(
        _ entry: JarvisTodayCalendarEntry,
        calendarId: String,
        forceReadOnly: Bool
    ) async {
        guard await prepareForNewEditor() else { return }
        var draft = CalendarEventDraft(entry)
        draft.calendarId = calendarId
        let matchedCalendar = verifiedCalendar(for: calendarId)
        let effectiveReadOnly: Bool = {
            if forceReadOnly || entry.readOnly == true { return true }
            if let matchedCalendar, matchedCalendar.isReadOnly { return true }
            if entry.readOnly == nil {
                guard let matchedCalendar else { return true }
                return matchedCalendar.isReadOnly
            }
            return false
        }()
        editor = makeSession(
            draft,
            readOnly: effectiveReadOnly,
            entry: entry,
            fromDetail: true,
            calendarNameOverride: .some(matchedCalendar?.name)
        )
    }

    @MainActor func createEditor(on day: Date, minutes: Int? = nil, endMinutes: Int? = nil) async {
        guard await prepareForNewEditor() else { return }
        let start = format.dateSetting(day: day, minutes: minutes ?? JarvisCalendarMetrics.creationHour * 60)
        var draft = CalendarEventDraft(start: start)
        if let endMinutes { draft.end = format.dateSetting(day: day, minutes: endMinutes) }
        draft.calendarId = newEventCalendar?.id
        // The work calendar mirror is set up when the calendar marks events for it: a new busy event on the main
        // calendar then goes there unless the owner turns the switch off, as on the desktop.
        if events.contains(where: { $0.workMirror != nil }) { draft.workMirror = true }
        editor = makeSession(draft, readOnly: false, entry: nil)
    }

    /// An open editor is saved before another one replaces it; when it cannot be saved it stays and says why. A new
    /// event or a "this and later" change is not sent on its own: the owner chooses Save, Discard or Keep editing.
    private func prepareForNewEditor() async -> Bool {
        guard !isReplacingEditor else { return false }
        isReplacingEditor = true
        defer { isReplacingEditor = false }
        if isSearching { endSearch() }
        // A new event with nothing typed has nothing to lose.
        if let current = editor, current.isNew,
           current.occurrence.title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            discardEditor()
        }
        if let current = editor, current.needsDone {
            current.cancelPending()
            // A change that is safe on disk needs no question: the owner finds it again in the list.
            if current.keepDraft() {
                let kept = current.draftStored
                discardEditor()
                if kept { show(JarvisCalendarToast(text: "Kept on this phone", systemImage: "tray.and.arrow.down")) }
                return await closeEditor()
            }
            switch await askAboutUnsaved(current) {
            case .keepEditing:
                return false
            case .discard:
                current.discardDraft()
                discardEditor()
            case .save:
                guard await current.save() else { return false }
            }
        }
        return await closeEditor()
    }

    private func askAboutUnsaved(_ session: JarvisCalendarEditSession) async -> JarvisCalendarUnsavedChoice {
        await withCheckedContinuation { continuation in
            unsavedAnswer = continuation
            unsavedPrompt = JarvisCalendarUnsavedPrompt(
                title: session.occurrence.title.trimmingCharacters(in: .whitespacesAndNewlines), isNew: session.isNew
            )
        }
    }

    func answerUnsaved(_ choice: JarvisCalendarUnsavedChoice) {
        unsavedPrompt = nil
        let waiting = unsavedAnswer
        unsavedAnswer = nil
        waiting?.resume(returning: choice)
    }

    private func makeSession(_ draft: CalendarEventDraft, readOnly: Bool,
                             entry: JarvisTodayCalendarEntry?,
                             fromDetail: Bool = false,
                             calendarNameOverride: String?? = nil,
                             restoring: JarvisDraftRecord? = nil) -> JarvisCalendarEditSession {
        let resolvedCalendarName: String? = switch calendarNameOverride {
        case .some(let exact): exact
        case .none: entry.flatMap { name(of: $0) } ?? newEventCalendar?.name
        }
        let session = JarvisCalendarEditSession(
            draft: draft, source: source, calendar: calendar, readOnly: readOnly,
            calendarName: resolvedCalendarName, drafts: JarvisDraftStore.shared, restoring: restoring,
            primaryCalendarID: primaryCalendarID, openingDetail: fromDetail ? entry : nil,
            onSaved: { [weak self] in await self?.didChange() },
            onDeleted: { [weak self] undo in
                guard let self else { return }
                self.isCompletingDelete = true
                defer { self.isCompletingDelete = false }
                self.editor = nil
                if let undo {
                    let undoToken = UUID()
                    self.show(JarvisCalendarToast(
                        text: "Event deleted. Undo brings it back without guests.", systemImage: "trash",
                        actionTitle: "Undo", action: { [weak self] in
                            guard let self,
                                  !self.isUndoingDelete,
                                  self.consumedUndoTokens.insert(undoToken).inserted else { return }
                            self.isUndoingDelete = true
                            self.toastTask?.cancel()
                            self.toastTask = nil
                            let restoringToast = JarvisCalendarToast(
                                text: "Restoring event…",
                                systemImage: "arrow.uturn.backward"
                            )
                            let restoringId = restoringToast.id
                            self.toast = restoringToast
                            Task { @MainActor in
                                defer { self.isUndoingDelete = false }
                                do {
                                    try await undo()
                                    await self.didChange()
                                    if self.toast?.id == restoringId {
                                        self.dismissToast()
                                    }
                                } catch {
                                    self.show(JarvisCalendarToast(
                                        text: "Could not bring the event back.",
                                        systemImage: "exclamationmark.circle"
                                    ))
                                }
                            }
                        }))
                }
                await self.didChange()
            }
        )
        return session
    }

    /// Saves what is pending and closes the editor. False means it stays open: the change could not be saved, or it is
    /// a new event or a "this and later" change that waits for the owner's Done (`confirmed`).
    @discardableResult
    func closeEditor(confirmed: Bool = false) async -> Bool {
        guard let session = editor else { return true }
        let closes = await session.finish(confirmed: confirmed)
        if closes {
            if editor === session { editor = nil }
            await didChange()
        }
        return closes
    }

    // MARK: Move

    func requestMove(_ entry: JarvisTodayCalendarEntry, to start: Date) {
        guard !isReadOnly(entry), start != entry.start else { return }
        if entry.isRepeating {
            pendingMove = JarvisCalendarPendingMove(entry: entry, start: start)
        } else {
            Task { await move(entry, to: start, scope: .occurrence) }
        }
    }

    @MainActor func move(_ entry: JarvisTodayCalendarEntry, to start: Date, scope: JarvisCalendarMoveScope) async {
        guard let source else { return }
        let key = entry.recurringEventId ?? entry.id
        guard movingIds.insert(key).inserted else { return }
        defer { movingIds.remove(key) }
        let delta = JarvisCalendarWallClock.delta(from: entry.start, to: start, calendar: calendar)
        let record: JarvisCalendarMoveRecord
        do {
            record = try await source.move(
                id: entry.id, seriesId: scope == .all ? entry.recurringEventId : nil, calendarId: entry.calendarId,
                expectedStart: entry.start, expectedEnd: entry.end, by: delta, calendar: calendar
            )
        } catch {
            await moveFailed(error, fallback: "Could not move the event.")
            return
        }
        await didChange()
        show(JarvisCalendarToast(
            text: "Moved to \(format.time(start))", systemImage: "arrow.uturn.backward", actionTitle: "Undo",
            action: { [weak self] in
                guard let self else { return }
                Task { await self.undoMove(record, key: key) }
            }))
    }

    /// Undo puts the event back to the exact times it had, not to a shift by the opposite amount.
    @MainActor private func undoMove(_ record: JarvisCalendarMoveRecord, key: String) async {
        guard let source, movingIds.insert(key).inserted else { return }
        defer { movingIds.remove(key) }
        do {
            try await source.undo(record, calendar: calendar)
            await didChange()
        } catch {
            await moveFailed(error, fallback: "Could not undo the move.")
        }
    }

    /// A move is never offered again: if its answer was lost it may already have happened, and sending it twice would
    /// move the event twice. The page is read again so it shows where the event is now.
    private func moveFailed(_ error: Error, fallback: String) async {
        refresh()
        var text = Self.reason(error, fallback: fallback)
        switch error {
        case JarvisCalendarSourceError.refused, JarvisCalendarSourceError.readOnly, JarvisCalendarSourceError.conflict,
             JarvisCalendarSourceError.notFound, JarvisCalendarSourceError.changed:
            break
        default:
            text += " Check where it is now."
        }
        show(JarvisCalendarToast(text: text, systemImage: "exclamationmark.circle"))
    }

    static func reason(_ error: Error, fallback: String) -> String {
        switch error {
        case JarvisCalendarSourceError.refused(let reason): return reason
        case JarvisCalendarSourceError.readOnly: return "This calendar is read only."
        case JarvisCalendarSourceError.conflict: return "The event changed in the calendar. Open it again."
        case JarvisCalendarSourceError.changed: return "The event is not where it was. Nothing was moved."
        case JarvisCalendarSourceError.notFound: return "The event is gone from the calendar."
        case JarvisTodayDataError.offline: return fallback + " You are offline."
        default: return fallback
        }
    }

    // MARK: Toast

    func show(_ message: JarvisCalendarToast, seconds: Double = 6) {
        toast = message
        toastTask?.cancel()
        let id = message.id
        toastTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(seconds))
            if !Task.isCancelled, self?.toast?.id == id { self?.toast = nil }
        }
    }

    func verifiedCalendar(for calendarId: String) -> JarvisCalendarInfo? {
        guard calendarsLoaded, !calendarsFailed else { return nil }
        if let exact = calendars.first(where: { $0.id == calendarId }) {
            return exact
        }
        if calendarId == "primary" {
            return calendars.first(where: \.primary)
        }
        return nil
    }

    func dismissToast() {
        toastTask?.cancel()
        toastTask = nil
        toast = nil
    }

    func triggerToastAction() {
        guard let current = toast, let action = current.action else { return }
        let originalId = current.id
        action()
        if toast?.id == originalId {
            dismissToast()
        }
    }
}
