import ActivityKit
import CarPlay
import JarvisCore
import Observation
import SwiftUI

/// CarPlay owns the template layout. The phone and car use the same authenticated clients and call.
@available(iOS 26.4, *)
@MainActor
final class JarvisCarPlayScene: UIResponder, CPTemplateApplicationSceneDelegate, CPInterfaceControllerDelegate, CPTabBarTemplateDelegate {
    private static let backgroundImageSize = CGSize(width: 800, height: 400)
    nonisolated private static let orbImageSize = CGSize(width: 150, height: 150)
    nonisolated private static let orbRenderScale: CGFloat = 1
    nonisolated private static let orbLoopFrameCount = 10
    private static let markImageSize = CGSize(width: 88, height: 88)

    private struct OrbCacheKey: Equatable, Sendable {
        let selection: JarvisThemeSelection
        let reduceMotion: Bool
        let motionScale: Double
    }

    private weak var carScene: CPTemplateApplicationScene?
    private weak var controller: CPInterfaceController?
    private var dashboard: CPTabBarTemplate?
    private enum Tab: String, CaseIterable {
        case today = "Today"
        case tasks = "Tasks"
        case notes = "Notes"

        var icon: JarvisIconName {
            switch self {
            case .today: .calendar
            case .tasks: .checklist
            case .notes: .bookClosed
            }
        }
    }
    private var lists: [Tab: CPListTemplate] = [:]
    private var previews: [String: [String]] = [:]
    private var previewLoad: Task<Void, Never>?
    private var preferencePolling: Task<Void, Never>?
    private var noteListLoad: Task<Void, Never>?
    private var voiceTemplate: CPVoiceControlTemplate?
    private var voiceStateMap: [JarvisCarPlayPresentation.VoiceState: CPVoiceControlState] = [:]
    private var voiceButtons: [JarvisCarPlayPresentation.VoiceActionKind: CPButton] = [:]
    private var lastAppliedMuted: Bool?
    private var isPreparingVoice = false
    private var voiceStartingGeneration: UUID?
    private var isPushingDetail = false
    private var lastTodaySubtitle: String?
    private var orbCacheKey: OrbCacheKey?
    private var orbAssets: [JarvisCarPlayPresentation.VoiceState: UIImageAsset] = [:]
    private var orbPrewarmTask: Task<Void, Never>?
    private var stillMarkSelection: JarvisThemeSelection?
    private var stillMarkAsset: UIImageAsset?
    private let voice = VoiceScreenModel.shared
    private var client: JarvisNotesClient?
    private var load: Task<Void, Never>?
    private var voiceGeneration = UUID()
    private var notes: [VaultNoteSummary] = []
    private var tasks: VaultTaskList?
    private var events: [JarvisTodayCalendarEntry] = []
    private var calendarStatus: String?
    private var noteStatus: String?
    private var taskStatus: String?
    private var later = false
    private var recent = false
    private var scope: VaultTaskScope = .work
    private var taskLimit = 6
    private var noteLimit = 6
    private var scheduleLimit = 6
    private var dueTaskLimit = 6

    func templateApplicationScene(_ scene: CPTemplateApplicationScene, didConnect interfaceController: CPInterfaceController) {
        voice.carPlayConnected = true
        carScene = scene
        controller = interfaceController
        interfaceController.delegate = self
        let templates = Tab.allCases.map { tab in
            let list = CPListTemplate(title: tab.rawValue, sections: [])
            list.tabTitle = tab.rawValue
            list.tabImage = tab.icon.uiImage
            lists[tab] = list
            return list
        }
        let root = CPTabBarTemplate(templates: templates)
        root.delegate = self
        dashboard = root
        updateNavigationChrome()
        NotificationCenter.default.addObserver(self, selector: #selector(accountAccessChanged), name: .jarvisAccountAccessChanged, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(revoked), name: .jarvisSessionRevoked, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(notePinsChanged), name: .jarvisNotePinsChanged, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(didReceiveMemoryWarning), name: UIApplication.didReceiveMemoryWarningNotification, object: nil)
        interfaceController.setRootTemplate(root, animated: false) { [weak self] success, _ in
            if success { Task { @MainActor in
                self?.refresh()
                self?.pollPreferences()
                self?.observePhoneVoice()
                self?.prewarmOrbImages(prioritizing: .connecting)
            } }
        }
    }

    func templateApplicationScene(_ scene: CPTemplateApplicationScene, didDisconnectInterfaceController interfaceController: CPInterfaceController) {
        preferencePolling?.cancel()
        NotificationCenter.default.removeObserver(self)
        voice.carPlayConnected = false
        carScene = nil
        controller = nil
        clearOrbCache()
        isPushingDetail = false
        lastTodaySubtitle = nil
        lists.removeAll()
        dashboard = nil
        clearData()
        endVoice()
    }

    func sceneDidBecomeActive(_ scene: UIScene) {
        if voiceTemplate == nil, controller?.rootTemplate === dashboard { refresh() }
        pollPreferences()
        prewarmOrbImages(prioritizing: .connecting)
    }

    func sceneWillResignActive(_ scene: UIScene) { preferencePolling?.cancel() }

    private func pollPreferences() {
        preferencePolling?.cancel()
        preferencePolling = Task { [weak self] in
            while !Task.isCancelled {
                if let self {
                    if let client = self.client { await JarvisSharedNotes.shared.refresh(client) }
                    self.refreshTodayHeaderIfNeeded()
                }
                do { try await Task.sleep(for: .seconds(30)) } catch { return }
            }
        }
    }

    @objc private func didReceiveMemoryWarning() {
        clearOrbCache()
    }

    private func clearOrbCache() {
        orbPrewarmTask?.cancel()
        orbPrewarmTask = nil
        orbCacheKey = nil
        orbAssets.removeAll()
        stillMarkSelection = nil
        stillMarkAsset = nil
    }

    @objc nonisolated private func notePinsChanged() {
        Task { @MainActor [weak self] in
            guard let self, self.dashboard != nil else { return }
            self.renderNotes()
            if let client = self.client { self.refreshNoteRows(client) }
        }
    }

    @objc private func accountAccessChanged() {
        if JarvisComposition.accountAccessSuspended { revoked() } else { refresh() }
    }

    private func observePhoneVoice() {
        guard let controller else { return }
        let active = withObservationTracking { voice.isSessionActive } onChange: { [weak self] in
            Task { @MainActor in self?.observePhoneVoice() }
        }
        guard active, voiceTemplate == nil, !isPreparingVoice, !JarvisComposition.accountAccessSuspended else { return }
        if controller.presentedTemplate != nil {
            controller.dismissTemplate(animated: false) { [weak self] success, _ in
                Task { @MainActor in
                    if success, self?.voice.isSessionActive == true { self?.startVoice(startIfIdle: false) }
                }
            }
        } else { startVoice(startIfIdle: false) }
    }

    func tabBarTemplate(_ tabBarTemplate: CPTabBarTemplate, didSelect selectedTemplate: CPTemplate) {
        if selectedTemplate === lists[.notes] { loadVisiblePreviews() }
        else { previewLoad?.cancel() }
    }

    func templateDidDisappear(_ aTemplate: CPTemplate, animated: Bool) {
        guard aTemplate === voiceTemplate, controller?.presentedTemplate !== aTemplate else { return }
        endVoice()
    }

    @objc private func revoked() {
        clearData()
        endVoice()
        isPushingDetail = false
        calendarStatus = "Sign-in required"
        noteStatus = calendarStatus
        taskStatus = calendarStatus
        if let controller {
            if controller.templates.count > 1 {
                controller.popToRootTemplate(animated: false) { _, _ in }
            }
            if controller.presentedTemplate != nil {
                controller.dismissTemplate(animated: false) { _, _ in }
            }
        }
        renderAll()
    }

    private func clearData() {
        accountGeneration = UUID()
        load?.cancel()
        load = nil
        noteListLoad?.cancel()
        client = nil
        previewLoad?.cancel()
        previews.removeAll()
        notes = []
        events = []
        tasks = nil
    }

    private func refresh() {
        guard controller != nil else { return }
        guard !JarvisComposition.accountAccessSuspended else { revoked(); return }
        load?.cancel()
        guard let http = try? JarvisComposition.makeClient(accessTokenProvider: JarvisUnavailableAccessTokenProvider()) else {
            revoked()
            return
        }
        let api = JarvisNotesClient(client: http)
        client = api
        calendarStatus = "Loading schedule…"
        taskStatus = "Loading tasks…"
        noteStatus = "Loading notes…"
        events = []
        tasks = nil
        previewLoad?.cancel()
        previews.removeAll()
        notes = []
        renderAll()
        let calendar = Calendar.autoupdatingCurrent
        let today = calendar.startOfDay(for: Date())
        let start = later ? calendar.date(byAdding: .day, value: 1, to: today)! : today
        let end = calendar.date(byAdding: .day, value: later ? 30 : 1, to: start)!
        refreshNoteRows(api)
        load = Task { [weak self] in
            guard let self else { return }
            async let agenda = api.calendarSource.page(from: start, to: end)
            async let open = api.tasks()
            do {
                let value = try await open
                try Task.checkCancellation()
                tasks = value
                taskStatus = nil
            } catch { if Task.isCancelled { return }; taskStatus = Self.errorText(error, for: "tasks") }
            renderTasks()
            renderToday()
            do {
                let value = try await agenda
                try Task.checkCancellation()
                events = value.entries.filter { $0.start < end && $0.end > start }
                calendarStatus = value.truncated ? "Showing the first calendar results" : nil
                await updateTrackedEvent(from: start, to: end, truncated: value.truncated)
                try Task.checkCancellation()
            } catch { if Task.isCancelled { return }; calendarStatus = Self.errorText(error, for: "calendar") }
            renderToday()
        }
    }

    private func refreshScheduleOnly() {
        guard let api = client else { refresh(); return }
        load?.cancel()
        calendarStatus = "Loading schedule…"
        events = []
        renderToday()
        let calendar = Calendar.autoupdatingCurrent
        let today = calendar.startOfDay(for: Date())
        let start = later ? calendar.date(byAdding: .day, value: 1, to: today)! : today
        let end = calendar.date(byAdding: .day, value: later ? 30 : 1, to: start)!
        load = Task { [weak self] in
            guard let self else { return }
            do {
                let value = try await api.calendarSource.page(from: start, to: end)
                try Task.checkCancellation()
                events = value.entries.filter { $0.start < end && $0.end > start }
                calendarStatus = value.truncated ? "Showing the first calendar results" : nil
                await updateTrackedEvent(from: start, to: end, truncated: value.truncated)
                try Task.checkCancellation()
            } catch { if Task.isCancelled { return }; calendarStatus = Self.errorText(error, for: "calendar") }
            renderToday()
        }
    }

    private func refreshNoteRows(_ api: JarvisNotesClient) {
        noteListLoad?.cancel()
        let showRecent = recent
        noteListLoad = Task {
            await JarvisSharedNotes.shared.prepare()
            let shared = JarvisSharedNotes.shared.current
            let paths = showRecent ? shared.recentVisits.map(\.path) : shared.pinnedNotePaths
            do {
                let value = try await Self.noteSummaries(api, paths: paths)
                try Task.checkCancellation()
                notes = value
                noteStatus = nil
                loadVisiblePreviews()
            } catch {
                if Task.isCancelled { return }
                noteStatus = Self.errorText(error, for: "notes")
            }
            renderNotes()
        }
    }

    private static func noteSummaries(_ api: JarvisNotesClient, paths: [String]) async throws -> [VaultNoteSummary] {
        guard !paths.isEmpty else { return [] }
        let summaries: [VaultNoteSummary]
        do {
            summaries = try await api.noteSummaries(paths: paths)
        } catch JarvisClientError.signInRequired {
            throw JarvisClientError.signInRequired
        } catch JarvisClientError.notOwner {
            throw JarvisClientError.notOwner
        } catch {
            try Task.checkCancellation()
            summaries = []
        }
        return paths.map { path in
            summaries.first { $0.path == path } ?? VaultNoteSummary(path: path, title: JarvisNoteTitle.fileTitle(path: path),
                folder: "", directory: JarvisNoteTitle.location(path: path), updatedAt: "")
        }
    }

    private static func errorText(_ error: Error, for source: String) -> String {
        if let error = error as? JarvisClientError {
            switch error {
            case .signInRequired, .notOwner: return "Sign-in required"
            default: break
            }
        }
        return "Couldn’t load \(source). Refresh to retry."
    }

    private func row(_ title: String, _ detail: String? = nil, action: (() -> Void)? = nil) -> CPListItem {
        let item = CPListItem(text: title, detailText: detail)
        item.isEnabled = action != nil
        if let action { item.handler = { _, done in action(); done() } }
        return item
    }

    private func applySections(
        _ sections: [JarvisCarPlayPresentation.ListSection<CPListItem>],
        to list: CPListTemplate?
    ) {
        guard let list else { return }
        let clamped = JarvisCarPlayPresentation.clampSections(sections, maximumItemCount: CPListTemplate.maximumItemCount)
        list.updateSections(clamped.map { CPListSection(items: $0.items, header: $0.header, sectionIndexTitle: nil) })
    }

    private func renderAll() {
        renderToday()
        renderTasks()
        renderNotes()
    }

    private func computeTodaySubtitle(dueTasks: [VaultTask], now: Date) -> String {
        let nextEvent = events.sorted { $0.start < $1.start }.first { later || $0.end > now } ?? events.first
        let nextEventTime: String? = nextEvent.map { event in
            event.allDay == true ? "All day" : event.start.formatted(date: .omitted, time: .shortened)
        }
        let headerStatus = calendarStatus ?? taskStatus
        return JarvisCarPlayPresentation.todayHeaderSubtitle(
            nextEventTitle: nextEvent?.title,
            nextEventTime: nextEventTime,
            dueTaskCount: dueTasks.count,
            isLater: later,
            status: (events.isEmpty && dueTasks.isEmpty) ? headerStatus : nil
        )
    }

    private func refreshTodayHeaderIfNeeded() {
        guard dashboard != nil, !JarvisComposition.accountAccessSuspended else { return }
        let groups = tasks.map { JarvisNotesLogic.taskGroups($0.items, today: $0.today) }
        let dueTasks = (later ? groups?.upcoming : groups?.today) ?? []
        let subtitle = computeTodaySubtitle(dueTasks: dueTasks, now: Date())
        guard subtitle != lastTodaySubtitle else { return }
        renderToday()
    }

    private func renderToday() {
        guard let list = lists[.today] else { return }
        let groups = tasks.map { JarvisNotesLogic.taskGroups($0.items, today: $0.today) }
        let dueTasks = (later ? groups?.upcoming : groups?.today) ?? []
        let subtitle = computeTodaySubtitle(dueTasks: dueTasks, now: Date())
        lastTodaySubtitle = subtitle
        list.listHeader = makeTodayDetailsHeader(subtitle: subtitle)

        var scheduleItems: [CPListItem] = []
        let sortedEvents = events.sorted { $0.start < $1.start }
        for event in sortedEvents.prefix(scheduleLimit) {
            let time = event.allDay == true ? "All day" : event.start.formatted(date: .omitted, time: .shortened)
            let label = later ? event.start.formatted(date: .abbreviated, time: .omitted) + " · " + time : time
            let detail = [label, event.location].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
            let item = row(event.title, detail) { [weak self] in
                self?.openEventDetail(event, label: label)
            }
            item.accessoryType = .disclosureIndicator
            scheduleItems.append(item)
        }
        if sortedEvents.count > scheduleLimit {
            scheduleItems.append(row("Show more schedule items") { [weak self] in
                self?.scheduleLimit += 4
                self?.renderToday()
            })
        }
        if let choice = trackingChoice(for: nil) {
            scheduleItems.append(row(choice.0, action: choice.1))
        }
        if let calendarStatus { scheduleItems.append(statusRow(calendarStatus)) }

        var dueItems = dueTasks.prefix(dueTaskLimit).map(taskRow)
        if dueTasks.count > dueTaskLimit {
            dueItems.append(row("Show more tasks", "\(dueTasks.count - dueTaskLimit) more") { [weak self] in
                self?.dueTaskLimit += 4
                self?.renderToday()
            })
        }
        if let taskStatus { dueItems.append(statusRow(taskStatus)) }

        var sections: [JarvisCarPlayPresentation.ListSection<CPListItem>] = []
        if !scheduleItems.isEmpty {
            sections.append(.init(header: later ? "Upcoming" : "Schedule", items: scheduleItems))
        }
        if !dueItems.isEmpty {
            sections.append(.init(header: later ? "Upcoming tasks" : "Due today", items: dueItems))
        }
        if sections.isEmpty {
            sections = [.init(items: [row(later ? "Nothing upcoming" : "Nothing scheduled")])]
        }
        applySections(sections, to: list)
    }

    private func renderTasks() {
        guard let list = lists[.tasks] else { return }
        let preferences = JarvisSharedNotes.shared.current
        let filtered = tasks.map {
            JarvisNotesLogic.taskSections($0.items, today: $0.today, sort: preferences.taskSort,
                scope: scope == .work ? .work : .personal, pinned: preferences.pinnedTaskIds).flatMap(\.tasks)
        } ?? []
        var taskRows = filtered.prefix(taskLimit).map(taskRow)
        if filtered.count > taskLimit {
            taskRows.append(row("Show more tasks", "\(filtered.count - taskLimit) more") { [weak self] in
                self?.taskLimit += 4
                self?.renderTasks()
            })
        }
        if let taskStatus { taskRows.append(statusRow(taskStatus)) }
        if taskRows.isEmpty { taskRows = [row("No open tasks")] }
        applySections([.init(header: scope == .work ? "Work" : "Personal", items: taskRows)], to: list)
    }

    private func renderNotes() {
        guard let list = lists[.notes] else { return }
        var noteRows: [CPListItem] = []
        for note in notes.prefix(noteLimit) {
            let item = row(note.title, previews[note.path]?.first ?? note.directory) { [weak self] in
                self?.openNoteDetail(note)
            }
            item.accessoryType = .disclosureIndicator
            noteRows.append(item)
        }
        if let noteStatus { noteRows.append(statusRow(noteStatus)) }
        if notes.count > noteLimit {
            noteRows.append(row("Show more notes") { [weak self] in
                self?.noteLimit += 4
                self?.renderNotes()
                self?.loadVisiblePreviews()
            })
        }
        if noteRows.isEmpty { noteRows = [row(recent ? "No recent notes" : "No pinned notes")] }
        applySections([.init(header: recent ? "Recent" : "Pinned", items: noteRows)], to: list)
    }

    private func makeTodayDetailsHeader(subtitle: String) -> CPListTemplateDetailsHeader {
        let palette = JarvisDesignPalette.current
        let talk = CPButton(image: voiceControlIcon(JarvisIconName.micFill.rawValue, tint: palette.accent)) { [weak self] _ in
            self?.startVoice()
        }
        talk.title = "Talk"
        let thumbnail = CPThumbnailImage(image: stillMarkImage())
        let header = CPListTemplateDetailsHeader(
            thumbnail: thumbnail,
            title: "Jarvis",
            subtitle: subtitle,
            actionButtons: [talk]
        )
        header.wantsAdaptiveBackgroundStyle = false
        return header
    }

    private func statusRow(_ status: String) -> CPListItem {
        if status.contains("retry") { return row(status) { [weak self] in self?.refresh() } }
        return row(status)
    }

    private func updateNavigationChrome() {
        if let todayList = lists[.today] {
            let filter = CPBarButton(title: later ? "Today" : "Later") { [weak self] _ in
                guard let self else { return }
                self.later.toggle()
                self.scheduleLimit = 6
                self.dueTaskLimit = 6
                self.updateNavigationChrome()
                self.refreshScheduleOnly()
            }
            todayList.trailingNavigationBarButtons = [filter]
        }
        if let tasksList = lists[.tasks] {
            let talk = CPBarButton(title: "Talk") { [weak self] _ in self?.startVoice() }
            let filter = CPBarButton(title: scope == .work ? "Personal" : "Work") { [weak self] _ in
                guard let self else { return }
                self.scope = self.scope == .work ? .personal : .work
                self.taskLimit = 6
                self.updateNavigationChrome()
                self.renderTasks()
            }
            tasksList.trailingNavigationBarButtons = [talk, filter]
        }
        if let notesList = lists[.notes] {
            let talk = CPBarButton(title: "Talk") { [weak self] _ in self?.startVoice() }
            let filter = CPBarButton(title: recent ? "Pinned" : "Recent") { [weak self] _ in
                guard let self else { return }
                self.recent.toggle()
                self.noteLimit = 6
                self.updateNavigationChrome()
                if let client = self.client { self.refreshNoteRows(client) } else { self.refresh() }
            }
            notesList.trailingNavigationBarButtons = [talk, filter]
        }
    }

    private func loadVisiblePreviews() {
        guard let client, dashboard?.selectedTemplate === lists[.notes] else { return }
        previewLoad?.cancel()
        let visible = notes.prefix(noteLimit).filter { previews[$0.path] == nil }
        previewLoad = Task {
            for note in visible {
                guard !Task.isCancelled else { return }
                guard let content = try? await client.readNote(path: note.path).content else { continue }
                guard !Task.isCancelled else { return }
                previews[note.path] = JarvisCarPlayPresentation.noteExcerpt(content)
            }
            if !Task.isCancelled { renderNotes() }
        }
    }

    private var accountGeneration = UUID()

    private func pushInformationTemplate(_ template: CPInformationTemplate) {
        guard !JarvisComposition.accountAccessSuspended, let controller, !isPushingDetail, controller.templates.count < 2 else { return }
        isPushingDetail = true
        controller.pushTemplate(template, animated: true) { [weak self] _, _ in
            Task { @MainActor in self?.isPushingDetail = false }
        }
    }

    private func makeInformationItems(_ rows: [JarvisCarPlayPresentation.DetailRow]) -> [CPInformationItem] {
        rows.map { CPInformationItem(title: $0.title, detail: $0.detail) }
    }

    private func openNoteDetail(_ note: VaultNoteSummary) {
        guard !JarvisComposition.accountAccessSuspended, let client, !isPushingDetail, (controller?.templates.count ?? 0) < 2 else { return }
        let talk = CPTextButton(title: "Talk", textStyle: .confirm) { [weak self] _ in
            self?.controller?.popTemplate(animated: false) { _, _ in
                Task { @MainActor in self?.startVoice() }
            }
        }
        if let lines = previews[note.path] {
            let rows = JarvisCarPlayPresentation.noteDetailItems(
                title: note.title,
                location: note.directory,
                excerptLines: lines
            )
            let template = CPInformationTemplate(
                title: "Note",
                layout: .leading,
                items: makeInformationItems(rows),
                actions: [talk]
            )
            pushInformationTemplate(template)
            Task { await JarvisSharedNotes.shared.change(.visit(note.path), client: client) }
            return
        }
        let loadingRows = JarvisCarPlayPresentation.noteDetailItems(
            title: note.title,
            location: note.directory,
            excerptLines: ["Loading note…"]
        )
        let template = CPInformationTemplate(
            title: "Note",
            layout: .leading,
            items: makeInformationItems(loadingRows),
            actions: [talk]
        )
        pushInformationTemplate(template)
        let generation = accountGeneration
        Task {
            do {
                let data = try await client.readNote(path: note.path)
                guard generation == accountGeneration, !JarvisComposition.accountAccessSuspended else { return }
                let excerpt = JarvisCarPlayPresentation.noteExcerpt(data.content)
                previews[note.path] = excerpt
                let updated = JarvisCarPlayPresentation.noteDetailItems(
                    title: note.title,
                    location: note.directory,
                    excerptLines: excerpt
                )
                template.items = makeInformationItems(updated)
                renderNotes()
                await JarvisSharedNotes.shared.change(.visit(note.path), client: client)
            } catch {
                guard generation == accountGeneration, !JarvisComposition.accountAccessSuspended else { return }
                let failed = JarvisCarPlayPresentation.noteDetailItems(
                    title: note.title,
                    location: note.directory,
                    excerptLines: [Self.errorText(error, for: "note")]
                )
                template.items = makeInformationItems(failed)
            }
        }
    }

    private var trackedEvent: Activity<CarScheduleActivityAttributes>? {
        Activity<CarScheduleActivityAttributes>.activities.first
    }

    private func updateTrackedEvent(from start: Date, to end: Date, truncated: Bool) async {
        guard let activity = trackedEvent else { return }
        let previous = activity.content.state
        if let event = events.first(where: { $0.id == activity.attributes.eventID }), event.end > Date() {
            let state = CarScheduleActivityAttributes.ContentState(title: event.title, starts: event.start, ends: event.end)
            if state != previous { await activity.update(ActivityContent(state: state, staleDate: event.end)) }
        } else if previous.ends <= Date() || (!truncated && previous.starts < end && previous.ends > start) {
            await activity.end(nil, dismissalPolicy: .immediate)
        }
    }

    private func trackingChoice(for event: JarvisTodayCalendarEntry?) -> (String, () -> Void)? {
        guard !JarvisComposition.accountAccessSuspended else { return nil }
        if let activity = trackedEvent {
            return ("Stop tracking " + activity.content.state.title, {
                Task { await activity.end(nil, dismissalPolicy: .immediate) }
            })
        }
        guard let event, event.end > Date(), event.allDay != true,
              ActivityAuthorizationInfo().areActivitiesEnabled else { return nil }
        return ("Track " + event.title, { [weak self] in
            guard let self, !JarvisComposition.accountAccessSuspended, self.trackedEvent == nil else { return }
            do {
                let state = CarScheduleActivityAttributes.ContentState(title: event.title, starts: event.start, ends: event.end)
                _ = try Activity.request(attributes: CarScheduleActivityAttributes(eventID: event.id),
                    content: ActivityContent(state: state, staleDate: event.end), pushType: nil)
            } catch { self.presentAlert(.init(titleVariants: ["Tracking unavailable"], canRetry: false)) }
        })
    }

    private func callChoice(for event: JarvisTodayCalendarEntry?) -> (String, () -> Void)? {
        guard let event, let location = event.location,
              let detector = try? NSDataDetector(types: NSTextCheckingResult.CheckingType.phoneNumber.rawValue),
              let match = detector.firstMatch(in: location, range: NSRange(location.startIndex..., in: location)),
              let number = match.phoneNumber else { return nil }
        let dial = number.filter { $0.isNumber || $0 == "+" }
        guard let url = URL(string: "tel:" + dial) else { return nil }
        return ("Call " + number, { [weak self] in
            guard let self, !JarvisComposition.accountAccessSuspended else { return }
            self.carScene?.open(url, options: nil) { [weak self] opened in
                if !opened { self?.presentAlert(.init(titleVariants: ["Phone could not open this number"], canRetry: false)) }
            }
        })
    }

    private func openEventDetail(_ event: JarvisTodayCalendarEntry, label: String) {
        guard !JarvisComposition.accountAccessSuspended else { return }
        let track = trackedEvent.map { $0.attributes.eventID != event.id } == true ? nil : trackingChoice(for: event)
        var buttons: [CPTextButton] = []
        if let call = callChoice(for: event) {
            buttons.append(CPTextButton(title: call.0, textStyle: .normal) { [weak self] _ in
                self?.controller?.popTemplate(animated: true) { _, _ in }
                call.1()
            })
        }
        if let track {
            buttons.append(CPTextButton(title: track.0, textStyle: .confirm) { [weak self] _ in
                self?.controller?.popTemplate(animated: true) { _, _ in }
                track.1()
            })
        }
        let rows = JarvisCarPlayPresentation.eventDetailItems(
            title: event.title,
            timeLabel: label,
            location: event.location
        )
        let template = CPInformationTemplate(
            title: "Event",
            layout: .leading,
            items: makeInformationItems(rows),
            actions: buttons
        )
        pushInformationTemplate(template)
    }

    private func openTaskDetail(_ task: VaultTask) {
        guard !JarvisComposition.accountAccessSuspended else { return }
        let title = JarvisTaskTitle.plain(task.text)
        let deadline = JarvisCarPlayPresentation.taskDeadline(date: task.dueDate, time: task.dueTime, today: tasks?.today)
        let priority = task.priority == .normal ? nil : task.priority.rawValue.capitalized
        let rows = JarvisCarPlayPresentation.taskDetailItems(
            title: title,
            deadline: deadline,
            scopeLabel: task.scope.rawValue.capitalized,
            priorityLabel: priority
        )
        let completeButton = CPTextButton(title: "Complete", textStyle: .confirm) { [weak self] _ in
            self?.controller?.popTemplate(animated: true) { _, _ in }
            self?.write(task, complete: true)
        }
        let tomorrowButton = CPTextButton(title: "Tomorrow", textStyle: .normal) { [weak self] _ in
            self?.controller?.popTemplate(animated: true) { _, _ in }
            self?.write(task, complete: false)
        }
        let template = CPInformationTemplate(
            title: "Task",
            layout: .leading,
            items: makeInformationItems(rows),
            actions: [completeButton, tomorrowButton]
        )
        pushInformationTemplate(template)
    }

    private func taskRow(_ task: VaultTask) -> CPListItem {
        let detail = JarvisCarPlayPresentation.taskDeadline(date: task.dueDate, time: task.dueTime, today: tasks?.today) ?? task.scope.rawValue.capitalized
        let title = JarvisTaskTitle.plain(task.text)
        let item = row(title, detail) { [weak self] in
            self?.openTaskDetail(task)
        }
        item.setImage(JarvisIconName.circle.uiImage)
        item.accessoryType = .disclosureIndicator
        return item
    }

    private func write(_ task: VaultTask, complete: Bool) {
        guard let client, let today = tasks?.today else { return }
        let generation = accountGeneration
        Task {
            do {
                if complete {
                    _ = try await client.setTaskDone(task, done: true)
                    await JarvisSharedNotes.shared.change(.init(.unpinTask, id: task.pinKey), client: client)
                }
                else {
                    let format = DateFormatter()
                    format.locale = Locale(identifier: "en_US_POSIX")
                    format.calendar = Calendar(identifier: .gregorian)
                    format.dateFormat = "yyyy-MM-dd"
                    guard let date = format.date(from: today), let next = format.calendar.date(byAdding: .day, value: 1, to: date) else { return }
                    let write = try await client.editTask(task, text: task.text, due: format.string(from: next), time: task.dueTime, priority: task.priority)
                    await JarvisSharedNotes.shared.change(.init(.replaceTask, from: task.pinKey, to: "\(write.path)#\(write.version)"), client: client)
                }
                guard generation == accountGeneration else { return }
                await JarvisAppCache.invalidateAll(.tasks)
                if generation == accountGeneration { refresh() }
            } catch {
                if generation == accountGeneration {
                    refresh()
                    presentAlert(.init(titleVariants: ["Check task status. Update not confirmed."], canRetry: false))
                }
            }
        }
    }

    private func presentAlert(_ alert: JarvisCarPlayPresentation.VoiceAlert) {
        guard let controller, controller.presentedTemplate == nil else { return }
        var actions: [CPAlertAction] = []
        if alert.canRetry {
            actions.append(CPAlertAction(title: "Retry", style: .default) { [weak self] _ in
                Task { @MainActor in
                    guard let self, let controller = self.controller else { return }
                    if controller.presentedTemplate != nil {
                        controller.dismissTemplate(animated: false) { [weak self] _, _ in
                            Task { @MainActor in self?.startVoice(startIfIdle: true) }
                        }
                    } else {
                        self.startVoice(startIfIdle: true)
                    }
                }
            })
        }
        actions.append(CPAlertAction(title: "OK", style: .cancel) { _ in })
        let template = CPAlertTemplate(titleVariants: alert.titleVariants, actions: actions)
        controller.presentTemplate(template, animated: true) { _, _ in }
    }

    /// CarPlay scales the whole image slot. Keep breathing room around the symbol and leave the button target to CarPlay.
    private func voiceControlIcon(_ name: String, tint: Color, width: CGFloat = 15) -> UIImage {
        let canvas = CPButtonMaximumImageSize
        let format = UIGraphicsImageRendererFormat()
        format.scale = max(1, controller?.carTraitCollection.displayScale ?? 2)
        let symbol = JarvisIcon(systemName: name).uiImage(withConfiguration: UIImage.SymbolConfiguration(weight: .medium))
            ?? JarvisIconName.micFill.uiImage!
        let scale = min(width / symbol.size.width, 16 / symbol.size.height)
        let size = CGSize(width: symbol.size.width * scale, height: symbol.size.height * scale)
        let rect = CGRect(x: (canvas.width - size.width) / 2, y: (canvas.height - size.height) / 2,
                          width: size.width, height: size.height)
        let asset = UIImageAsset()
        for style in [UIUserInterfaceStyle.light, .dark] {
            let traits = UITraitCollection(traitsFrom: [.init(userInterfaceStyle: style), .init(displayScale: format.scale)])
            let color = UIColor(tint).resolvedColor(with: traits)
            let image = UIGraphicsImageRenderer(size: canvas, format: format).image { _ in
                symbol.withTintColor(color, renderingMode: .alwaysOriginal).draw(in: rect)
            }
            asset.register(image.withRenderingMode(.alwaysOriginal), with: traits)
        }
        return asset.image(with: controller?.carTraitCollection ?? .current)
    }

    private func stillMarkImage() -> UIImage {
        let palette = JarvisDesignPalette.current
        if stillMarkSelection == palette.selection, let cached = stillMarkAsset {
            return cached.image(with: controller?.carTraitCollection ?? .current)
        }
        let scale = min(2, max(1, controller?.carTraitCollection.displayScale ?? 2))
        let stillFrame = JarvisFilamentOrbAnimator.still(
            JarvisFilamentOrbInput(state: .idle, motionScale: 0, reduceMotion: true)
        )
        let asset = UIImageAsset()
        for style in [UIUserInterfaceStyle.light, .dark] {
            let scheme: ColorScheme = style == .light ? .light : .dark
            let colors = JarvisFilamentOrbColors(tokens: palette.tokens(scheme))
            if let cg = JarvisFilamentOrbImageRenderer.renderCGImage(
                primary: stillFrame,
                colors: colors,
                size: Self.markImageSize,
                scale: scale
            ) {
                let image = UIImage(cgImage: cg, scale: scale, orientation: .up).withRenderingMode(.alwaysOriginal)
                let traits = UITraitCollection(traitsFrom: [.init(userInterfaceStyle: style), .init(displayScale: scale)])
                asset.register(image, with: traits)
            }
        }
        stillMarkSelection = palette.selection
        stillMarkAsset = asset
        return asset.image(with: controller?.carTraitCollection ?? .current)
    }

    #if compiler(>=6.4)
    @available(iOS 27.0, *)
    private func flatVoiceBackground(palette: JarvisDesignPalette) -> UIImage {
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        let asset = UIImageAsset()
        let lightColor = UIColor(palette.tokens(.light).page.color)
        for (style, fill) in [(UIUserInterfaceStyle.dark, UIColor.black), (UIUserInterfaceStyle.light, lightColor)] {
            let image = UIGraphicsImageRenderer(size: Self.backgroundImageSize, format: format).image { context in
                fill.setFill()
                context.fill(CGRect(origin: .zero, size: Self.backgroundImageSize))
            }
            let traits = UITraitCollection(traitsFrom: [.init(userInterfaceStyle: style), .init(displayScale: 1)])
            asset.register(image.withRenderingMode(.alwaysOriginal), with: traits)
        }
        return asset.image(with: controller?.carTraitCollection ?? .current)
    }
    #endif

    private func buildVoiceButtons(generation: UUID, palette: JarvisDesignPalette) -> [JarvisCarPlayPresentation.VoiceActionKind: CPButton] {
        let mute = CPButton(image: voiceControlIcon(JarvisCarPlayPresentation.VoiceActionKind.mute.symbolName, tint: palette.ink)) { [weak self] _ in
            guard let self, self.voice.canUseControls else { return }
            Task { await self.voice.toggleMute() }
        }
        mute.title = JarvisCarPlayPresentation.VoiceActionKind.mute.title

        let unmute = CPButton(image: voiceControlIcon(JarvisCarPlayPresentation.VoiceActionKind.unmute.symbolName, tint: palette.caution)) { [weak self] _ in
            guard let self, self.voice.canUseControls else { return }
            Task { await self.voice.toggleMute() }
        }
        unmute.title = JarvisCarPlayPresentation.VoiceActionKind.unmute.title

        let retry = CPButton(image: voiceControlIcon(JarvisCarPlayPresentation.VoiceActionKind.retry.symbolName, tint: palette.ink)) { [weak self] _ in
            guard let self, self.voiceGeneration == generation else { return }
            Task {
                if self.voice.connectionPresentationState == .lost { await self.voice.retryNow() }
                else { await self.voice.retryIfNeeded(requestedByDan: true) }
            }
        }
        retry.title = JarvisCarPlayPresentation.VoiceActionKind.retry.title

        let end = CPButton(image: voiceControlIcon(JarvisCarPlayPresentation.VoiceActionKind.end.symbolName, tint: palette.critical, width: 18)) { [weak self] _ in
            self?.endVoice()
        }
        end.title = JarvisCarPlayPresentation.VoiceActionKind.end.title

        return [.mute: mute, .unmute: unmute, .retry: retry, .end: end]
    }

    private func applyMuteButtons(isMuted: Bool) {
        let maxButtons = CPVoiceControlState.maximumActionButtonCount
        for voiceState in [JarvisCarPlayPresentation.VoiceState.listening, .thinking, .speaking] {
            guard let cpState = voiceStateMap[voiceState] else { continue }
            let buttons = voiceState.actionKinds(isMuted: isMuted).compactMap { voiceButtons[$0] }
            cpState.actionButtons = Array(buttons.suffix(maxButtons))
        }
        lastAppliedMuted = isMuted
    }

    private static func currentOrbCacheKey(palette: JarvisDesignPalette) -> OrbCacheKey {
        OrbCacheKey(
            selection: palette.selection,
            reduceMotion: UIAccessibility.isReduceMotionEnabled,
            motionScale: JarvisSharedThemeProfile.load().motionScale
        )
    }

    nonisolated private static func renderOrbFramesOffMain(
        for voiceState: JarvisCarPlayPresentation.VoiceState,
        darkColors: JarvisFilamentOrbColors,
        lightColors: JarvisFilamentOrbColors,
        reduceMotion: Bool,
        motionScale: Double
    ) -> (dark: [CGImage], light: [CGImage], duration: Double?) {
        let size = orbImageSize
        let scale = orbRenderScale
        if reduceMotion || motionScale <= 0 {
            let still = JarvisFilamentOrbAnimator.still(
                JarvisFilamentOrbInput(
                    state: voiceState.orbState,
                    audioLevel: voiceState.warmupAudioLevel,
                    motionScale: 0,
                    reduceMotion: true
                )
            )
            let dark = JarvisFilamentOrbImageRenderer.renderCGImage(
                primary: still, colors: darkColors, size: size, scale: scale
            ).map { [$0] } ?? []
            let light = JarvisFilamentOrbImageRenderer.renderCGImage(
                primary: still, colors: lightColors, size: size, scale: scale
            ).map { [$0] } ?? []
            return (dark, light, nil)
        }
        let pairs = voiceState.loopFramePairs(frameCount: orbLoopFrameCount)
        var darkFrames: [CGImage] = []
        var lightFrames: [CGImage] = []
        darkFrames.reserveCapacity(pairs.count)
        lightFrames.reserveCapacity(pairs.count)
        for pair in pairs {
            if let dark = JarvisFilamentOrbImageRenderer.renderCGImage(
                primary: pair.primary,
                secondary: pair.secondary,
                blend: pair.blend,
                colors: darkColors,
                size: size,
                scale: scale
            ) {
                darkFrames.append(dark)
            }
            if let light = JarvisFilamentOrbImageRenderer.renderCGImage(
                primary: pair.primary,
                secondary: pair.secondary,
                blend: pair.blend,
                colors: lightColors,
                size: size,
                scale: scale
            ) {
                lightFrames.append(light)
            }
        }
        return (darkFrames, lightFrames, voiceState.loopDuration(motionScale: motionScale))
    }

    private static func makeDualAppearanceOrbAsset(
        dark: [CGImage],
        light: [CGImage],
        duration: Double?
    ) -> UIImageAsset? {
        func build(_ frames: [CGImage]) -> UIImage? {
            let uiFrames = frames.map {
                UIImage(cgImage: $0, scale: orbRenderScale, orientation: .up).withRenderingMode(.alwaysOriginal)
            }
            if let duration, uiFrames.count > 1 {
                return UIImage.animatedImage(with: uiFrames, duration: duration)
            }
            return uiFrames.first
        }
        guard let darkImage = build(dark), let lightImage = build(light) else { return nil }
        let asset = UIImageAsset()
        let scale = orbRenderScale
        asset.register(darkImage, with: UITraitCollection(traitsFrom: [.init(userInterfaceStyle: .dark), .init(displayScale: scale)]))
        asset.register(lightImage, with: UITraitCollection(traitsFrom: [.init(userInterfaceStyle: .light), .init(displayScale: scale)]))
        return asset
    }

    private func prewarmOrbImages(prioritizing activeState: JarvisCarPlayPresentation.VoiceState = .connecting) {
        let palette = JarvisDesignPalette.current
        let key = Self.currentOrbCacheKey(palette: palette)
        if orbCacheKey != key {
            orbPrewarmTask?.cancel()
            orbPrewarmTask = nil
            orbCacheKey = key
            orbAssets.removeAll()
        }
        let orderedStates = [activeState] + JarvisCarPlayPresentation.VoiceState.allCases.filter { $0 != activeState }
        let missing = orderedStates.filter { orbAssets[$0] == nil }
        guard !missing.isEmpty else { return }
        if orbPrewarmTask != nil, orbAssets[activeState] != nil {
            return
        }
        orbPrewarmTask?.cancel()
        let darkColors = JarvisFilamentOrbColors(tokens: palette.tokens(.dark))
        let lightColors = JarvisFilamentOrbColors(tokens: palette.tokens(.light))
        let reduceMotion = key.reduceMotion
        let motionScale = key.motionScale
        orbPrewarmTask = Task { @MainActor [weak self] in
            for state in missing {
                guard let self, !Task.isCancelled, self.orbCacheKey == key else { return }
                if self.orbAssets[state] != nil { continue }
                let rendered = await Task.detached(priority: .utility) {
                    Self.renderOrbFramesOffMain(
                        for: state,
                        darkColors: darkColors,
                        lightColors: lightColors,
                        reduceMotion: reduceMotion,
                        motionScale: motionScale
                    )
                }.value
                guard !Task.isCancelled, self.orbCacheKey == key else { return }
                if let asset = Self.makeDualAppearanceOrbAsset(
                    dark: rendered.dark,
                    light: rendered.light,
                    duration: rendered.duration
                ) {
                    self.orbAssets[state] = asset
                }
            }
            if let self, self.orbCacheKey == key {
                self.orbPrewarmTask = nil
            }
        }
    }

    private func initialVoiceState() -> JarvisCarPlayPresentation.VoiceState {
        guard voice.isSessionActive else { return .connecting }
        let outcome = JarvisCarPlayPresentation.voiceOutcome(
            state: voice.voiceState,
            connection: voice.connectionPresentationState,
            starting: false,
            audioReady: voice.isAudioReady,
            signInRequired: voice.signInRequired,
            microphoneDenied: voice.microphoneDenied
        )
        if case .active(let state) = outcome { return state }
        return .connecting
    }

    private func startVoice(startIfIdle: Bool = true) {
        guard let controller, voiceTemplate == nil, !isPreparingVoice, controller.presentedTemplate == nil else { return }
        if JarvisComposition.accountAccessSuspended {
            presentAlert(.signInRequired)
            return
        }
        let generation = UUID()
        voiceGeneration = generation
        let palette = JarvisDesignPalette.current
        let activeState = initialVoiceState()
        let key = Self.currentOrbCacheKey(palette: palette)
        if orbCacheKey == key, orbAssets.count == JarvisCarPlayPresentation.VoiceState.allCases.count {
            presentVoiceTemplate(generation: generation, palette: palette, initialState: activeState, startIfIdle: startIfIdle)
            return
        }
        isPreparingVoice = true
        prewarmOrbImages(prioritizing: activeState)
        let warmTask = orbPrewarmTask
        Task { @MainActor [weak self] in
            await warmTask?.value
            guard let self,
                  self.voiceGeneration == generation,
                  self.isPreparingVoice,
                  self.voiceTemplate == nil,
                  self.controller?.presentedTemplate == nil else { return }
            self.isPreparingVoice = false
            self.presentVoiceTemplate(generation: generation, palette: palette, initialState: activeState, startIfIdle: startIfIdle)
        }
    }

    private func presentVoiceTemplate(
        generation: UUID,
        palette: JarvisDesignPalette,
        initialState: JarvisCarPlayPresentation.VoiceState,
        startIfIdle: Bool
    ) {
        guard let controller, voiceGeneration == generation, voiceTemplate == nil, controller.presentedTemplate == nil else { return }
        let buttons = buildVoiceButtons(generation: generation, palette: palette)
        voiceButtons = buttons
        let initialMuted = voice.isMuted
        let maxButtons = CPVoiceControlState.maximumActionButtonCount
        let style = controller.carTraitCollection.userInterfaceStyle
        let imageTraits = UITraitCollection(traitsFrom: [
            .init(userInterfaceStyle: style),
            .init(displayScale: Self.orbRenderScale),
        ])
        #if compiler(>=6.4)
        let background: UIImage?
        if #available(iOS 27.0, *) {
            background = flatVoiceBackground(palette: palette)
        } else {
            background = nil
        }
        #endif
        var stateMap: [JarvisCarPlayPresentation.VoiceState: CPVoiceControlState] = [:]
        let states = JarvisCarPlayPresentation.VoiceState.allCases.map { voiceState in
            let image = orbAssets[voiceState]?.image(with: imageTraits)
            let state: CPVoiceControlState
            #if compiler(>=6.4)
            if #available(iOS 27.0, *) {
                state = CPVoiceControlState(
                    identifier: voiceState.identifier,
                    titleVariants: voiceState.titleVariants,
                    image: image,
                    backgroundImage: background,
                    repeats: true
                )
            } else {
                state = CPVoiceControlState(
                    identifier: voiceState.identifier,
                    titleVariants: voiceState.titleVariants,
                    image: image,
                    repeats: true
                )
            }
            #else
            state = CPVoiceControlState(
                identifier: voiceState.identifier,
                titleVariants: voiceState.titleVariants,
                image: image,
                repeats: true
            )
            #endif
            let controls = voiceState.actionKinds(isMuted: initialMuted).compactMap { buttons[$0] }
            state.actionButtons = Array(controls.suffix(maxButtons))
            stateMap[voiceState] = state
            return state
        }
        voiceStateMap = stateMap
        lastAppliedMuted = initialMuted
        let template = CPVoiceControlTemplate(voiceControlStates: states)
        voiceTemplate = template
        template.activateVoiceControlState(withIdentifier: initialState.identifier)
        controller.presentTemplate(template, animated: true) { [weak self] success, _ in
            Task { @MainActor in
                guard let self, self.voiceGeneration == generation else { return }
                guard success else {
                    self.clearVoicePresentation()
                    self.presentAlert(.voiceUnavailable)
                    return
                }
                if !self.voice.isSessionActive {
                    guard startIfIdle else { self.endVoice(); return }
                    _ = self.voice.consumeReturnToChatRequest()
                    self.voiceStartingGeneration = generation
                    self.trackVoice(generation, starting: true)
                    await self.voice.performStart(fromCarPlay: true)
                    if self.voiceStartingGeneration == generation {
                        self.voiceStartingGeneration = nil
                    }
                    guard self.voiceGeneration == generation else { return }
                    self.trackVoice(generation, starting: false)
                } else {
                    self.trackVoice(generation)
                }
            }
        }
    }

    private func trackVoice(_ generation: UUID, starting: Bool = false) {
        guard generation == voiceGeneration, let template = voiceTemplate else { return }
        let isStartingCall = starting || voiceStartingGeneration == generation
        let snapshot: (outcome: JarvisCarPlayPresentation.VoiceOutcome, muted: Bool) = withObservationTracking {
            (
                JarvisCarPlayPresentation.voiceOutcome(
                    state: voice.voiceState,
                    connection: voice.connectionPresentationState,
                    starting: isStartingCall,
                    audioReady: voice.isAudioReady,
                    signInRequired: voice.signInRequired,
                    microphoneDenied: voice.microphoneDenied
                ),
                voice.isMuted
            )
        } onChange: { [weak self] in
            Task { @MainActor in self?.trackVoice(generation) }
        }
        switch snapshot.outcome {
        case .ended:
            endVoice()
        case .alert(let alert):
            presentVoiceAlert(alert)
        case .active(let activeState):
            let muteChanged = lastAppliedMuted != snapshot.muted
            if muteChanged { applyMuteButtons(isMuted: snapshot.muted) }
            if template.activeStateIdentifier != activeState.identifier || muteChanged {
                template.activateVoiceControlState(withIdentifier: activeState.identifier)
            }
        }
    }

    private func clearVoicePresentation() {
        isPreparingVoice = false
        voiceStartingGeneration = nil
        voiceTemplate = nil
        voiceStateMap.removeAll()
        voiceButtons.removeAll()
        lastAppliedMuted = nil
    }

    private func presentVoiceAlert(_ alert: JarvisCarPlayPresentation.VoiceAlert) {
        voiceGeneration = UUID()
        let generation = voiceGeneration
        let hadVoiceTemplate = voiceTemplate != nil
        let shouldEnd = voice.isSessionActive || voice.liveActivitySessionID != nil
        clearVoicePresentation()
        Task {
            guard voiceGeneration == generation else { return }
            if shouldEnd {
                await voice.end(returnToChat: false)
            }
            guard voiceGeneration == generation, let controller else { return }
            if hadVoiceTemplate, controller.presentedTemplate is CPVoiceControlTemplate {
                controller.dismissTemplate(animated: true) { [weak self] _, _ in
                    Task { @MainActor in
                        guard let self, self.voiceGeneration == generation else { return }
                        self.presentAlert(alert)
                    }
                }
            } else {
                presentAlert(alert)
            }
        }
    }

    private func endVoice() {
        guard voiceTemplate != nil || isPreparingVoice else { return }
        voiceGeneration = UUID()
        let generation = voiceGeneration
        let hadVoiceTemplate = voiceTemplate != nil
        let shouldEnd = voice.isSessionActive || voice.liveActivitySessionID != nil
        clearVoicePresentation()
        Task {
            guard voiceGeneration == generation else { return }
            if shouldEnd { await voice.end(returnToChat: false) }
            guard voiceGeneration == generation, hadVoiceTemplate, let controller, controller.presentedTemplate is CPVoiceControlTemplate else { return }
            controller.dismissTemplate(animated: true) { [weak self] success, _ in
                if success { Task { @MainActor in self?.refresh() } }
            }
        }
    }
}
