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

    private weak var carScene: CPTemplateApplicationScene?
    private weak var controller: CPInterfaceController?
    private var dashboard: CPTabBarTemplate?
    private enum Tab: String, CaseIterable {
        case schedule = "Schedule", notes = "Notes", tasks = "Tasks"
        var symbol: String {
            switch self {
            case .schedule: "calendar"
            case .notes: "note.text"
            case .tasks: "checklist"
            }
        }
    }
    private var lists: [Tab: CPListTemplate] = [:]
    private var previews: [String: [String]] = [:]
    private var previewLoad: Task<Void, Never>?
    private var preferencePolling: Task<Void, Never>?
    private var noteListLoad: Task<Void, Never>?
    private var voiceTemplate: CPVoiceControlTemplate?
    private let voice = VoiceScreenModel.shared
    private var client: JarvisNotesClient?
    private var load: Task<Void, Never>?
    private var voiceGeneration = UUID()
    private var notes: [VaultNoteSummary] = []
    private var tasks: VaultTaskList?
    private var events: [JarvisTodayCalendarEntry] = []
    private var shortcutOrb: UIImage?
    private var calendarStatus: String?
    private var noteStatus: String?
    private var taskStatus: String?
    private var expanded: [String: [String]] = [:]
    private var later = false
    private var recent = false
    private var scope: VaultTaskScope = .work
    private var taskLimit = 3
    private var noteLimit = 3
    private var scheduleLimit = 3

    func templateApplicationScene(_ scene: CPTemplateApplicationScene, didConnect interfaceController: CPInterfaceController) {
        voice.carPlayConnected = true
        carScene = scene
        controller = interfaceController
        interfaceController.delegate = self
        let templates = Tab.allCases.map { tab in
            let list = CPListTemplate(title: tab.rawValue, sections: [])
            list.tabTitle = tab.rawValue
            list.tabImage = UIImage(systemName: tab.symbol)
            lists[tab] = list
            return list
        }
        let root = CPTabBarTemplate(templates: templates)
        root.delegate = self
        dashboard = root
        updateShortcuts()
        NotificationCenter.default.addObserver(self, selector: #selector(accountAccessChanged), name: .jarvisAccountAccessChanged, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(revoked), name: .jarvisSessionRevoked, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(notePinsChanged), name: .jarvisNotePinsChanged, object: nil)
        interfaceController.setRootTemplate(root, animated: false) { [weak self] success, _ in
            if success { Task { @MainActor in
                self?.refresh()
                self?.pollPreferences()
                self?.observePhoneVoice()
            } }
        }
    }

    func templateApplicationScene(_ scene: CPTemplateApplicationScene, didDisconnectInterfaceController interfaceController: CPInterfaceController) {
        preferencePolling?.cancel()
        NotificationCenter.default.removeObserver(self)
        voice.carPlayConnected = false
        carScene = nil
        controller = nil
        shortcutOrb = nil
        lists.removeAll()
        dashboard = nil
        clearData()
        endVoice()
    }

    func sceneDidBecomeActive(_ scene: UIScene) {
        if voiceTemplate == nil, controller?.rootTemplate === dashboard { refresh() }
        pollPreferences()
    }

    func sceneWillResignActive(_ scene: UIScene) { preferencePolling?.cancel() }

    private func pollPreferences() {
        preferencePolling?.cancel()
        preferencePolling = Task { [weak self] in
            while !Task.isCancelled {
                if let client = self?.client { await JarvisSharedNotes.shared.refresh(client) }
                do { try await Task.sleep(for: .seconds(30)) } catch { return }
            }
        }
    }

    @objc nonisolated private func notePinsChanged() {
        Task { @MainActor [weak self] in
            guard let self, self.dashboard != nil else { return }
            self.render()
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
        guard active, voiceTemplate == nil, !JarvisComposition.accountAccessSuspended else { return }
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
        calendarStatus = "Sign-in required"
        noteStatus = calendarStatus
        taskStatus = calendarStatus
        if controller?.presentedTemplate != nil { controller?.dismissTemplate(animated: false) { _, _ in } }
        render()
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
        expanded = [:]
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
        expanded = [:]
        render()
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
            render()
            do {
                let value = try await agenda
                try Task.checkCancellation()
                events = value.entries.filter { $0.start < end && $0.end > start }
                calendarStatus = value.truncated ? "Showing the first calendar results" : nil
                await updateTrackedEvent(from: start, to: end, truncated: value.truncated)
                try Task.checkCancellation()
            } catch { if Task.isCancelled { return }; calendarStatus = Self.errorText(error, for: "calendar") }
            render()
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
            render()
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

    private func render() {
        guard dashboard != nil else { return }
        let groups = tasks.map { JarvisNotesLogic.taskGroups($0.items, today: $0.today) }
        var schedule: [(key: String, item: CPListItem)] = []
        let dateKey = DateFormatter()
        dateKey.calendar = .init(identifier: .gregorian)
        dateKey.locale = Locale(identifier: "en_US_POSIX")
        dateKey.dateFormat = "yyyy-MM-dd HH:mm"
        for event in events {
            let time = event.allDay == true ? "All day" : event.start.formatted(date: .omitted, time: .shortened)
            let label = later ? event.start.formatted(date: .abbreviated, time: .omitted) + " · " + time : time
            let detail = [label, event.location].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
            schedule.append((dateKey.string(from: event.start), row(event.title, detail) { [weak self] in
                self?.eventDetails(event, label: label)
            }))
        }
        for task in (later ? groups?.upcoming : groups?.today) ?? [] {
            schedule.append(((task.dueDate ?? "") + " " + (task.dueTime ?? "24:00"), taskRow(task)))
        }
        var scheduleRows = schedule.sorted { $0.key < $1.key }.prefix(scheduleLimit).map(\.item)
        if schedule.count > scheduleLimit {
            scheduleRows.append(row("Show more schedule items") { [weak self] in self?.scheduleLimit += 3; self?.render() })
        }
        if let calendarStatus { scheduleRows.append(statusRow(calendarStatus)) }
        if let taskStatus { scheduleRows.append(statusRow(taskStatus)) }
        if scheduleRows.isEmpty { scheduleRows = [row("Nothing scheduled")] }

        var noteRows: [CPListItem] = []
        for note in notes.prefix(noteLimit) {
            let excerpt = expanded[note.path]
            let item = row(note.title, previews[note.path]?.first ?? note.directory) { [weak self] in
                self?.toggleNote(note)
            }
            item.setAccessoryImage(excerpt == nil ? JarvisIconName.chevronDown.uiImage : JarvisIconName.chevronUp.uiImage)
            noteRows.append(item)
            if let excerpt {
                for line in excerpt { noteRows.append(row(line)) }
            }
        }
        if let noteStatus { noteRows.append(statusRow(noteStatus)) }
        if notes.count > noteLimit {
            noteRows.append(row("Show more notes") { [weak self] in self?.noteLimit += 3; self?.render(); self?.loadVisiblePreviews() })
        }
        if noteRows.isEmpty { noteRows = [row(recent ? "No recent notes" : "No pinned notes")] }

        let preferences = JarvisSharedNotes.shared.current
        let filtered = tasks.map {
            JarvisNotesLogic.taskSections($0.items, today: $0.today, sort: preferences.taskSort,
                scope: scope == .work ? .work : .personal, pinned: preferences.pinnedTaskIds).flatMap(\.tasks)
        } ?? []
        var taskRows = filtered.prefix(taskLimit).map(taskRow)
        if filtered.count > taskLimit {
            taskRows.append(row("Show more tasks", "\(filtered.count - taskLimit) more") { [weak self] in
                self?.taskLimit += 3; self?.render()
            })
        }
        if let taskStatus { taskRows.append(statusRow(taskStatus)) }
        if taskRows.isEmpty { taskRows = [row("No open tasks")] }
        if let choice = trackingChoice(for: nil) { scheduleRows.append(row(choice.0, action: choice.1)) }
        lists[.schedule]?.updateSections([CPListSection(items: scheduleRows)])
        lists[.notes]?.updateSections([CPListSection(items: noteRows)])
        lists[.tasks]?.updateSections([CPListSection(items: taskRows)])
    }

    private func statusRow(_ status: String) -> CPListItem {
        if status.contains("retry") { return row(status) { [weak self] in self?.refresh() } }
        return row(status)
    }

    private func updateShortcuts() {
        if shortcutOrb == nil {
            let renderer = ImageRenderer(content: JarvisOrb(activity: .listening, size: 60, isStatic: true))
            renderer.scale = max(1, controller?.carTraitCollection.displayScale ?? 2)
            shortcutOrb = renderer.uiImage?.withRenderingMode(.alwaysOriginal)
        }
        for (tab, list) in lists {
            let voiceButton = CPGridButton(titleVariants: ["Voice"], image: shortcutOrb ?? JarvisIconName.micFill.uiImage!) { [weak self] _ in
                self?.startVoice()
            }
            let options: [(String, String, Bool)]
            switch tab {
            case .schedule: options = [("Today", "calendar.circle", !later), ("Later", "clock", later)]
            case .notes: options = [("Pinned", "pin", !recent), ("Recent", "clock", recent)]
            case .tasks: options = [("Work", "briefcase", scope == .work), ("Personal", "person", scope == .personal)]
            }
            let filters = options.enumerated().map { index, option in
                let (name, symbol, selected) = option
                let source = UIImage(systemName: selected ? symbol + ".fill" : symbol)!
                let image = selected ? source.withTintColor(UIColor(JarvisPalette.shared.primaryColor), renderingMode: .alwaysOriginal) : source
                return CPGridButton(titleVariants: [name], image: image) { [weak self] _ in
                    guard let self, !selected else { return }
                    switch tab {
                    case .schedule: later = index == 1; scheduleLimit = 3; refresh()
                    case .notes: recent = index == 1; noteLimit = 3; refresh()
                    case .tasks: scope = index == 1 ? .personal : .work; taskLimit = 3; render()
                    }
                    updateShortcuts()
                }
            }
            list.headerGridButtons = [voiceButton] + filters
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
            if !Task.isCancelled { render() }
        }
    }

    private var accountGeneration = UUID()
    private func toggleNote(_ note: VaultNoteSummary) {
        if expanded.removeValue(forKey: note.path) != nil { render(); return }
        guard let client else { return }
        if let lines = previews[note.path] {
            expanded[note.path] = lines
            render()
            Task { await JarvisSharedNotes.shared.change(.visit(note.path), client: client) }
            return
        }
        let generation = accountGeneration
        Task {
            do {
                let data = try await client.readNote(path: note.path)
                guard generation == accountGeneration, notes.contains(where: { $0.id == note.id }) else { return }
                previews[note.path] = JarvisCarPlayPresentation.noteExcerpt(data.content)
                expanded[note.path] = previews[note.path]
                render()
                await JarvisSharedNotes.shared.change(.visit(note.path), client: client)
            } catch {
                if generation == accountGeneration { message(note.title, Self.errorText(error, for: "note")) }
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
            } catch { self.message("Tracking unavailable", "The Live Activity could not start.") }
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
                if !opened { self?.message("Call unavailable", "Phone could not open this number.") }
            }
        })
    }

    private func eventDetails(_ event: JarvisTodayCalendarEntry, label: String) {
        let track = trackedEvent.map { $0.attributes.eventID != event.id } == true ? nil : trackingChoice(for: event)
        let choices = [callChoice(for: event), track].compactMap { $0 }
        let detail = [label, event.location].compactMap { $0 }.joined(separator: " · ")
        if choices.isEmpty { message(event.title, detail) } else { actions(event.title, detail, choices) }
    }

    private func taskRow(_ task: VaultTask) -> CPListItem {
        let detail = JarvisCarPlayPresentation.taskDeadline(date: task.dueDate, time: task.dueTime, today: tasks?.today) ?? task.scope.rawValue.capitalized
        let title = JarvisTaskTitle.plain(task.text)
        let item = row(title, detail) { [weak self] in
            self?.actions(title, detail, [
                ("Complete", { [weak self] in self?.write(task, complete: true) }),
                ("Move to tomorrow", { [weak self] in self?.write(task, complete: false) })
            ])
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
                if generation == accountGeneration { refresh(); message("Check task status", "The update could not be confirmed.") }
            }
        }
    }

    private func actions(_ title: String, _ detail: String?, _ choices: [(String, () -> Void)]) {
        var actions = choices.map { label, handler in CPAlertAction(title: label, style: .default) { _ in handler() } }
        actions.append(CPAlertAction(title: "Cancel", style: .cancel) { _ in })
        guard controller?.presentedTemplate == nil else { return }
        controller?.presentTemplate(CPActionSheetTemplate(title: title, message: detail, actions: actions), animated: true) { _, _ in }
    }

    private func message(_ title: String, _ detail: String) {
        let close = CPAlertAction(title: "Close", style: .cancel) { _ in }
        guard controller?.presentedTemplate == nil else { return }
        controller?.presentTemplate(CPActionSheetTemplate(title: title, message: detail, actions: [close]), animated: true) { _, _ in }
    }

    /// CarPlay scales the whole image slot. Keep breathing room around the symbol and leave the button target to CarPlay.
    private func voiceControlIcon(_ name: String, tint: Color, width: CGFloat = 15) -> UIImage {
        let canvas = CPButtonMaximumImageSize
        let format = UIGraphicsImageRendererFormat()
        format.scale = max(1, controller?.carTraitCollection.displayScale ?? 2)
        let symbol = UIImage(systemName: name, withConfiguration: UIImage.SymbolConfiguration(weight: .medium))!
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

    private func startVoice(startIfIdle: Bool = true) {
        guard let controller, voiceTemplate == nil, controller.presentedTemplate == nil, !JarvisComposition.accountAccessSuspended else { return }
        let generation = UUID()
        voiceGeneration = generation
        let accent = JarvisPalette.shared.primaryColor
        let end = CPButton(image: voiceControlIcon("phone.down", tint: Color.primary.mix(with: Color(uiColor: .systemRed), by: 0.6), width: 18)) { [weak self] _ in self?.endVoice() }
        end.title = "End"
        let mute = CPButton(image: voiceControlIcon("mic", tint: Color.primary.mix(with: accent, by: 0.65))) { [weak self] _ in
            guard let self, voice.canUseControls else { return }
            Task { try? await self.voice.performLiveActivityCommand(.setMuted(true)) }
        }
        mute.title = "Mute"
        let unmute = CPButton(image: voiceControlIcon("mic.slash", tint: accent)) { [weak self] _ in
            guard let self, voice.canUseControls else { return }
            Task { try? await self.voice.performLiveActivityCommand(.setMuted(false)) }
        }
        unmute.title = "Unmute"
        let retry = CPButton(image: voiceControlIcon("arrow.clockwise", tint: .primary)) { [weak self] _ in
            guard let self, self.voiceGeneration == generation else { return }
            Task {
                if self.voice.connectionPresentationState == .lost { await self.voice.retryNow() }
                else { await self.voice.retryIfNeeded() }
            }
        }
        retry.title = "Retry"
        let phases: [(String, JarvisOrbActivity)] = [
            ("Connecting", .calm), ("Listening", .listening), ("Thinking", .thinking), ("Speaking", .speaking),
            ("Muted", .muted), ("Reconnecting", .reconnecting), ("Voice unavailable", .offline),
            ("Sign-in required", .offline), ("Microphone unavailable", .offline)
        ]
        #if compiler(>=6.4)
        let background: UIImage?
        if #available(iOS 27.0, *) {
            let renderer = ImageRenderer(content: JarvisNeuralBackground(effects: .still, intensity: 0.35)
                .frame(width: Self.backgroundImageSize.width, height: Self.backgroundImageSize.height)
                .environment(\.colorScheme, .dark))
            background = renderer.uiImage
        } else { background = nil }
        #endif
        let states = phases.map { label, activity in
            let image = voiceImage(activity)
            let state: CPVoiceControlState
            #if compiler(>=6.4)
            if #available(iOS 27.0, *) {
                state = CPVoiceControlState(identifier: label, titleVariants: [label], image: image,
                    backgroundImage: background, repeats: true)
            } else {
                state = CPVoiceControlState(identifier: label, titleVariants: [label], image: image, repeats: true)
            }
            #else
            state = CPVoiceControlState(identifier: label, titleVariants: [label], image: image, repeats: true)
            #endif
            let controls: [CPButton]
            switch activity {
            case .muted: controls = [unmute, end]
            case .offline: controls = [retry, end]
            case .listening, .thinking, .speaking: controls = [mute, end]
            default: controls = [end]
            }
            state.actionButtons = Array(controls.suffix(CPVoiceControlState.maximumActionButtonCount))
            return state
        }
        let template = CPVoiceControlTemplate(voiceControlStates: states)
        voiceTemplate = template
        template.activateVoiceControlState(withIdentifier: "Connecting")
        controller.presentTemplate(template, animated: true) { [weak self] success, _ in
            Task { @MainActor in
                guard let self, self.voiceGeneration == generation else { return }
                guard success else {
                    self.voiceTemplate = nil
                    self.message("Voice unavailable", "Try opening Voice again.")
                    return
                }
                if !self.voice.isSessionActive {
                    guard startIfIdle else { self.endVoice(); return }
                    _ = self.voice.consumeReturnToChatRequest()
                    self.trackVoice(generation, starting: true)
                    await self.voice.performStart(fromCarPlay: true)
                } else { self.trackVoice(generation) }
            }
        }
    }

    private func voiceImage(_ activity: JarvisOrbActivity) -> UIImage? {
        let size: CGFloat = 112
        let scale = max(1, controller?.carTraitCollection.displayScale ?? 2)
        func image(_ frame: JarvisOrbFrame? = nil) -> UIImage? {
            let renderer = ImageRenderer(content: JarvisOrb(activity: activity, size: size, isStatic: true, snapshot: frame))
            renderer.scale = scale
            return renderer.uiImage
        }
        guard !UIAccessibility.isReduceMotionEnabled, [.listening, .thinking, .speaking].contains(activity) else { return image() }
        var animator = JarvisOrbAnimator()
        let interval = 1.0 / 10
        // Settle the wake transition before capturing the loop.
        for index in 0..<20 { _ = animator.advance(to: Double(index) * interval, activity: activity, reducedMotion: false) }
        let frames = (20..<36).compactMap { index in
            image(animator.advance(to: Double(index) * interval, activity: activity, reducedMotion: false))
        }
        guard frames.count > 1 else { return frames.first ?? image() }
        return UIImage.animatedImage(with: frames, duration: Double(frames.count) * interval)
    }

    private func trackVoice(_ generation: UUID, starting: Bool = false) {
        guard generation == voiceGeneration, let template = voiceTemplate else { return }
        let label: String = withObservationTracking {
            JarvisCarPlayPresentation.indicator(
                state: voice.voiceState, connection: voice.connectionPresentationState,
                starting: starting, muted: voice.isMuted, audioReady: voice.isAudioReady,
                signInRequired: voice.signInRequired, microphoneDenied: voice.microphoneDenied
            )
        } onChange: { [weak self] in
            Task { @MainActor in self?.trackVoice(generation) }
        }
        if label == "Ended" { endVoice(); return }
        if template.activeStateIdentifier != label { template.activateVoiceControlState(withIdentifier: label) }
    }

    private func endVoice() {
        guard voiceTemplate != nil else { return }
        voiceGeneration = UUID()
        voiceTemplate = nil
        let generation = voiceGeneration
        Task {
            if voice.isSessionActive || voice.liveActivitySessionID != nil { await voice.end(returnToChat: false) }
            guard voiceGeneration == generation, let controller, controller.presentedTemplate is CPVoiceControlTemplate else { return }
            controller.dismissTemplate(animated: true) { [weak self] success, _ in
                if success { Task { @MainActor in self?.refresh() } }
            }
        }
    }
}
