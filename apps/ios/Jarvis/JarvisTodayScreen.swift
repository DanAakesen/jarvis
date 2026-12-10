import JarvisCore
import SwiftUI

/// The Home header (`ScreenPhoneApp`): the date as the title, how fresh the page is, and the one magnifier. Nothing
/// else to press sits at the top, so the header draws only in the top slot and inline.
struct JarvisHomeHeader: View {
    let title: String
    let freshnessText: String?
    let freshnessState: JarvisFreshnessState
    @Environment(\.jarvisHeaderSlot) private var slot
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        if slot != .bottom {
            HStack(alignment: .center, spacing: theme.spacing.small) {
                Text(title)
                    .jarvisType(.title)
                    .foregroundStyle(design.palette.ink)
                    .lineLimit(1)
                    .frame(maxWidth: .infinity, minHeight: theme.size.touchTarget, alignment: .leading)
                    .accessibilityAddTraits(.isHeader)
                    .accessibilityIdentifier("page.title")
                if let freshnessText {
                    JarvisFreshness(state: freshnessState, text: freshnessText)
                        .accessibilityIdentifier("today.freshness")
                }
                JarvisHeaderSearchButton()
            }
            .padding(.horizontal, theme.spacing.large)
            .padding(.vertical, theme.spacing.small)
        }
    }
}

/// Home: the numbers of the day, the brief and the day line, what is due, and the composer that carries a draft into
/// Chat and Voice.
struct JarvisTodayScreen: View {
    private enum Sheet: Identifiable {
        case taskDetail(VaultTask), pinnedNote(VaultNote)

        var id: String {
            switch self {
            case .taskDetail(let task): "task.detail.\(task.id)"
            case .pinnedNote(let note): "note." + note.path
            }
        }
    }

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.jarvisDesign) private var design
    @Environment(\.scenePhase) private var scenePhase
    @ObservedObject var model: JarvisTodayModel
    let language: JarvisAppLanguage
    let fixtureMode: Bool
    var dictationClient: JarvisClient? = nil
    let onChat: (JarvisChatHandoff) -> Void
    let onVoice: () -> Void
    /// The voice call: while it is minimised its bar stands in the composer's place.
    var voiceModel: VoiceScreenModel? = nil
    var onRestoreVoice: () -> Void = {}
    var onCalendar: () -> Void = {}
    var onSyncAppleHealth: (() async -> JarvisHealthSyncState?)? = nil

    @State private var healthSyncState: JarvisHealthSyncState?
    @State private var listExpanded = false
    @State private var sheet: Sheet?
    @State private var composerDraft = ComposerDraft()
    private var draft: String {
        get { composerDraft.text }
        nonmutating set { composerDraft.replace(with: newValue) }
    }
    @StateObject private var dictation = ChatDictation()
    @State private var dictationFailed = false
    @State private var flyingText: String?
    @State private var flightRisen = false
    /// Counts sends from Home, for the composer's send moment.
    @State private var sendCount = 0
    @State private var successConfirmation: JarvisSuccessConfirmation?
    @State private var pendingTaskIDs = Set<String>()
    @State private var taskCompletionFailed = false
    @State private var taskCompletionError = ""
    @Environment(\.dynamicTypeSize) private var typeSize
    private enum PinAction: Equatable {
        case open(String), delete(String)

        var path: String {
            switch self {
            case .open(let path), .delete(let path): path
            }
        }
    }
    @State private var pinAction: PinAction?
    @State private var pendingPinDeletion: VaultNote?
    @State private var deletingPin: String?
    @State private var pinError: String?
    @State private var composerFocused = false

    private var calendar: Calendar { JarvisHealthSyncWindow.calendar }

    private func copy(_ key: JarvisTodayLocalizationKey) -> String {
        JarvisTodayLocalization.string(key, language: language)
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: theme.spacing.medium) {
                JarvisHealthSyncIssue(state: healthSyncState, language: language)
                JarvisTodayActivityCard(model: model, language: language)
                todayPanel
                duePanel
                pinnedNotes
                if model.isShowingOfflineCopy {
                    Text(copy(.offline))
                        .font(JarvisFont.font(size: 12))
                        .foregroundStyle(design.palette.inkFaint)
                        .accessibilityIdentifier("today.offline")
                }
            }
            .padding(.horizontal, theme.spacing.large)
            .padding(.bottom, theme.spacing.medium)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .scrollIndicators(.hidden)
        .jarvisPageHeader {
            JarvisHomeHeader(title: dateTitle, freshnessText: freshnessText, freshnessState: freshnessState)
        }
        .environment(\.timeZone, calendar.timeZone)
        .accessibilityIdentifier("today.list")
        .refreshable {
            async let pins: Void = model.refreshPinnedNotes(force: true)
            healthSyncState = await onSyncAppleHealth?()
            guard !Task.isCancelled else { return }
            await model.refresh(force: true)
            await pins
        }
        .scrollDismissesKeyboard(.interactively)
        .safeAreaInset(edge: .bottom, spacing: 0) { composer }
        .toolbar(.hidden, for: .navigationBar)
        .jarvisPageBackground()
        .jarvisSuccessFeedback($successConfirmation)
        .alert(JarvisNotesCopy(language: language).tasks, isPresented: $taskCompletionFailed) {
            Button(JarvisNotesCopy(language: language).ok, role: .cancel) {}
        } message: {
            Text(taskCompletionError)
        }
        .onDisappear { dictation.stop(); pinAction = nil; pendingPinDeletion = nil }
        .task(id: JarvisSharedNotes.shared.current.pinnedNotePaths) {
            await model.refreshPinnedNotes()
        }
        .task(id: pinAction) {
            guard let action = pinAction, let client = model.notesClient else { return }
            do {
                let note = try await client.readNote(path: action.path)
                guard !Task.isCancelled, pinAction == action else { return }
                switch action {
                case .open: if sheet == nil { sheet = .pinnedNote(note) }
                case .delete: pendingPinDeletion = note
                }
            } catch {
                guard !Task.isCancelled, pinAction == action else { return }
                pinError = JarvisNotesCopy(language: language).message(for: error)
            }
            if pinAction == action { pinAction = nil }
        }
        .task {
            await model.refresh()
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active { Task { await model.refresh() } }
        }
        .task {
            guard !fixtureMode else { return }
            while !Task.isCancelled {
                do { try await Task.sleep(for: .seconds(60)) } catch { return }
                guard scenePhase == .active else { continue }
                await model.refresh()
            }
        }
        .jarvisComposerCovered(sheet != nil)
        .sheet(item: $sheet) { presented in
            sheetContent(presented)
        }
    }

    // MARK: Header

    private var dateTitle: String {
        let formatter = DateFormatter()
        formatter.locale = language.locale
        formatter.calendar = calendar
        formatter.timeZone = calendar.timeZone
        formatter.setLocalizedDateFormatFromTemplate("EEEdMMM")
        return formatter.string(from: model.now).replacingOccurrences(of: ",", with: "").replacingOccurrences(of: ".", with: "")
    }

    private var freshnessText: String? {
        guard let loaded = model.lastLoadedAt else { return nil }
        return JarvisTodayGreeting.timeText(loaded, language: language, calendar: calendar)
    }

    private var freshnessState: JarvisFreshnessState {
        if model.isShowingOfflineCopy { return .stale }
        let failed = (model.calendar.value == nil && model.calendar.failure == .failed)
            || (model.taskData.value == nil && model.taskData.failure == .failed)
        return failed ? .failed : .live
    }

    // MARK: Today panel

    private var calendarSection: JarvisTodaySection<[JarvisTodayCalendarEntry]> { model.calendar }

    private var taskLists: JarvisTodayTaskLists? { model.taskData.value?.lists }

    private var todayKey: String { JarvisTodayTaskLists.dayKey(model.now, calendar: calendar) }

    private var todaysEntries: [JarvisTodayCalendarEntry] {
        (calendarSection.value ?? []).filter { calendar.isDate($0.start, inSameDayAs: model.now) }
    }

    /// Entries and timed tasks of today, in hour order, for the day line.
    private var dayBlocks: [JarvisHomeDayBlock] {
        let entries = todaysEntries.filter { $0.allDay != true }.map {
            JarvisHomeDayBlock(id: "entry." + $0.id, title: $0.title, start: $0.start,
                               end: max($0.end, $0.start.addingTimeInterval(JarvisHomeMetrics.dayMinimumDuration)), isTask: false)
        }
        let tasks: [JarvisHomeDayBlock] = (taskLists?.today ?? []).compactMap { task in
            guard task.dueDate == todayKey, let start = timedDate(task) else { return nil }
            return JarvisHomeDayBlock(id: "task." + task.id, title: JarvisTaskTitle.plain(task.text), start: start,
                                      end: start.addingTimeInterval(JarvisHomeMetrics.dayMinimumDuration), isTask: true)
        }
        return entries + tasks
    }

    private func timedDate(_ task: VaultTask) -> Date? {
        guard let day = task.dueDate, let time = task.dueTime else { return nil }
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = calendar.timeZone
        formatter.dateFormat = "yyyy-MM-dd HH:mm"
        return formatter.date(from: day + " " + String(time.prefix(5)))
    }

    private var briefIsToday: Bool {
        guard let value = model.brief.value, value.state == "generated" else { return false }
        return JarvisHealthLogic.day(value.generatedAt) == JarvisHealthPeriod.make(.today, now: model.now).startDate
    }

    private var briefTime: String? {
        guard briefIsToday, let value = model.brief.value else { return nil }
        let plain = ISO8601DateFormatter()
        let fractional = ISO8601DateFormatter()
        fractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        guard let date = plain.date(from: value.generatedAt) ?? fractional.date(from: value.generatedAt) else { return nil }
        return JarvisTodayGreeting.timeText(date, language: language, calendar: calendar)
    }

    /// The brief of the day when there is one; otherwise a sentence built from the real next event and due count.
    private var summary: JarvisTodayGreeting {
        if briefIsToday { return model.greeting(language: language) }
        return JarvisTodayGreeting.make(
            timeOfDay: JarvisTimeOfDay(date: model.now, calendar: calendar),
            nextEvent: JarvisTodayAgenda.nextEntry(calendarSection.value ?? [], now: model.now, calendar: calendar),
            tasksDueToday: taskLists?.today.count ?? 0,
            language: language,
            calendar: calendar
        )
    }

    private var summaryText: Text {
        summary.segments.reduce(Text("")) { text, segment in
            text + (segment.isKey
                ? Text(segment.text).font(JarvisFont.font(size: 13, weight: .semibold)).foregroundStyle(design.palette.ink)
                : Text(segment.text).font(JarvisFont.font(size: 13)).foregroundStyle(design.palette.inkMuted))
        }
    }

    private var eventsSubtitle: String? {
        let count = todaysEntries.count
        guard calendarSection.value != nil, count > 0 else { return nil }
        return count == 1 ? copy(.eventsOne) : String(format: copy(.eventsMany), count)
    }

    private var todayPanel: some View {
        JarvisPanel(title: copy(.panelToday), subtitle: eventsSubtitle) {
            panelFreshness
        } content: {
            VStack(alignment: .leading, spacing: theme.spacing.medium) {
                if calendarSection.value != nil || taskLists != nil {
                    summaryText
                        .lineSpacing(JarvisHomeMetrics.summaryLineSpacing)
                        .fixedSize(horizontal: false, vertical: true)
                        .accessibilityIdentifier("today.brief")
                }
                dayContent
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .accessibilityIdentifier("today.panel")
    }

    @ViewBuilder private var panelFreshness: some View {
        if calendarSection.value != nil, calendarSection.failure != nil {
            JarvisFreshness(state: .stale, text: calendarSection.failure == .offline ? copy(.offline) : copy(.loadFailed))
        } else if let briefTime {
            JarvisFreshness(state: .partial, text: String(format: copy(.briefAt), briefTime))
        }
    }

    private var allDayEntries: [JarvisTodayCalendarEntry] { todaysEntries.filter { $0.allDay == true } }

    private func allDayRow(_ entry: JarvisTodayCalendarEntry) -> some View {
        Button(action: onCalendar) {
            HStack(spacing: theme.spacing.small) {
                Text(copy(.allDay))
                    .font(JarvisFont.font(size: JarvisHomeMetrics.dayLabelSize, weight: .medium))
                    .foregroundStyle(design.palette.accentInk)
                    .padding(.horizontal, theme.spacing.xSmall)
                    .frame(minHeight: JarvisHomeMetrics.dayLaneHeight)
                    .background(design.palette.accentSoft, in: RoundedRectangle(cornerRadius: theme.radius.tiny, style: .continuous))
                Text(entry.title)
                    .font(JarvisFont.font(size: JarvisHomeMetrics.allDayTitleSize))
                    .foregroundStyle(design.palette.ink)
                    .lineLimit(1)
                Spacer(minLength: 0)
            }
            .frame(minHeight: theme.size.touchTarget)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(copy(.allDay) + ", " + entry.title)
        .accessibilityHint(copy(.openCalendar))
        .accessibilityIdentifier("today.allday." + entry.id)
    }

    private func selectBlock(_ block: JarvisHomeDayBlock) {
        if block.isTask {
            let id = String(block.id.dropFirst("task.".count))
            if let task = dueTasks.first(where: { $0.id == id }) { present(.taskDetail(task)) }
        } else {
            onCalendar()
        }
    }

    @ViewBuilder private var dayContent: some View {
        if calendarSection.value != nil {
            if dayBlocks.isEmpty && allDayEntries.isEmpty {
                JarvisEmptyState(title: copy(.nothingToday), message: copy(.nothingTodayMessage))
            } else {
                VStack(alignment: .leading, spacing: theme.spacing.small) {
                    ForEach(allDayEntries, id: \.id) { allDayRow($0) }
                    if !dayBlocks.isEmpty {
                        JarvisHomeDayTimeline(blocks: dayBlocks, now: model.now, calendar: calendar, onSelect: selectBlock)
                    }
                }
            }
        } else if calendarSection.isLoading {
            VStack(alignment: .leading, spacing: theme.spacing.small) {
                JarvisSkeletonLine(width: nil)
                JarvisSkeletonLine(width: JarvisHomeMetrics.skeletonShortWidth)
            }
            .accessibilityLabel(copy(.loading))
        } else if calendarSection.failure == .unavailable {
            JarvisEmptyState(title: copy(.calendarUnavailable))
        } else {
            JarvisFailureNotice(title: copy(.loadFailed), message: copy(.calendarFailed),
                                actionTitle: copy(.retry)) { Task { await model.refresh(force: true) } }
        }
    }

    // MARK: Due panel

    private var dueTasks: [VaultTask] { taskLists?.today ?? [] }

    private var duePanel: some View {
        let tasks = dueTasks
        let expansion = JarvisTodayExpansion(total: tasks.count, isExpanded: listExpanded)
        let section = model.taskData
        return JarvisPanel(title: copy(.panelDue), isFlush: true) {
            if section.value != nil { JarvisCount(tasks.count) }
        } content: {
            VStack(spacing: 0) {
                if section.value != nil {
                    if tasks.isEmpty {
                        JarvisEmptyState(title: copy(.nothingDue), message: copy(.nothingDueMessage))
                            .padding(theme.spacing.large)
                    }
                    ForEach(Array(tasks.prefix(expansion.visible).enumerated()), id: \.element.id) { index, task in
                        if index > 0 { JarvisDivider() }
                        taskRow(task)
                    }
                    if expansion.hidden > 0 {
                        JarvisDivider()
                        Button(listExpanded ? copy(.showLess) : copy(.showMore)) { listExpanded.toggle() }
                            .buttonStyle(JarvisDesignButtonStyle(.ghost, isSmall: true))
                            .frame(maxWidth: .infinity, minHeight: theme.size.touchTarget)
                            .accessibilityIdentifier("today.list.expand")
                    }
                } else if section.isLoading {
                    JarvisSkeletonLine(width: nil).padding(theme.spacing.large).accessibilityLabel(copy(.loading))
                } else if section.failure == .unavailable {
                    JarvisEmptyState(title: copy(.tasksUnavailable)).padding(theme.spacing.large)
                } else {
                    JarvisFailureNotice(title: copy(.loadFailed), message: copy(.tasksFailed),
                                        actionTitle: copy(.retry)) { Task { await model.refreshTasks() } }
                        .padding(theme.spacing.large)
                }
            }
        }
        .jarvisStale(section.value != nil && section.failure != nil)
        .accessibilityIdentifier("today.due")
    }

    private func taskRow(_ task: VaultTask) -> some View {
        let strings = JarvisNotesCopy(language: language)
        let due = dueMeta(task)
        let priority: JarvisTaskPriority = task.priority == .high ? .high : task.priority == .medium ? .medium : .normal
        return JarvisTaskRow(
            title: JarvisTaskTitle.plain(task.text),
            detail: task.scope == .work ? strings.work : strings.personal,
            meta: due.text,
            priority: priority,
            isLate: due.isLate,
            identifier: "today.task.done." + task.id,
            onToggle: { Task { await completeTask(task) } }
        )
        .opacity(pendingTaskIDs.contains(task.id) ? 0.55 : 1)
        .contentShape(Rectangle())
        .onTapGesture { present(.taskDetail(task)) }
        .accessibilityAction(named: copy(.markDone)) { Task { await completeTask(task) } }
        .accessibilityIdentifier("today.task." + task.id)
    }

    private func dueMeta(_ task: VaultTask) -> (text: String?, isLate: Bool) {
        guard let day = task.dueDate else { return (nil, false) }
        if day < todayKey {
            let yesterday = calendar.date(byAdding: .day, value: -1, to: model.now)
                .map { JarvisTodayTaskLists.dayKey($0, calendar: calendar) }
            if day == yesterday { return (copy(.dueYesterday), true) }
            return (Self.shortDay(day), true)
        }
        if let time = task.dueTime {
            return (JarvisNotesLocalization.formattedDueTime(time, language: language), false)
        }
        return (nil, false)
    }

    private static func shortDay(_ day: String) -> String? {
        guard let date = parseDate(day) else { return nil }
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_GB")
        formatter.timeZone = TimeZone(secondsFromGMT: 0)
        formatter.setLocalizedDateFormatFromTemplate("dMMM")
        return formatter.string(from: date)
    }

    // MARK: Pinned notes

    @ViewBuilder private var pinnedNotes: some View {
        if !model.pinnedNotePaths.isEmpty, model.notesClient != nil {
            let strings = JarvisNotesCopy(language: language)
            VStack(alignment: .leading, spacing: theme.spacing.small) {
                JarvisGroupHeading(title: copy(.pinnedNotes), count: model.pinnedNotePaths.count)
                LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: theme.spacing.small),
                                         count: typeSize.isAccessibilitySize ? 1 : 2), spacing: theme.spacing.small) {
                    ForEach(model.pinnedNotePaths, id: \.self) { path in
                        let location = JarvisNoteTitle.location(path: path)
                        Button {
                            pinError = nil
                            pinAction = .open(path)
                        } label: {
                            JarvisPinnedNoteTile(title: model.pinnedNoteTitles[path] ?? JarvisNoteTitle.fileTitle(path: path),
                                                 location: location.isEmpty ? strings.vaultRoot : location,
                                                 opening: pinAction?.path == path || deletingPin == path)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .jarvisDashboardSurface()
                        .jarvisPinnedNoteMenu(copy: strings, onUnpin: {
                            pinError = nil
                            Task {
                                await JarvisSharedNotes.shared.change(.init(.unpinNote, path: path), client: model.notesClient)
                                await model.refreshPinnedNotes()
                            }
                        }, onDelete: {
                            pinError = nil
                            pinAction = .delete(path)
                        })
                        .disabled(deletingPin != nil || pinAction?.path == path)
                        .accessibilityIdentifier("today.pin." + path)
                    }
                }
                if let pinError {
                    Text(pinError).font(JarvisFont.font(size: 12)).foregroundStyle(design.palette.inkMuted)
                }
            }
            .confirmationDialog(strings[.deleteNoteTitle], isPresented: Binding(
                get: { pendingPinDeletion != nil }, set: { if !$0 { pendingPinDeletion = nil } }
            ), titleVisibility: .visible, presenting: pendingPinDeletion) { note in
                Button(strings[.deleteNote], role: .destructive) { Task { await deletePin(note) } }
                Button(strings.cancel, role: .cancel) {}
            } message: { note in
                Text(JarvisNoteTitle.title(content: note.content, path: note.path) + "\n" + strings[.deleteNoteMessage])
            }
        }
    }

    private func deletePin(_ note: VaultNote) async {
        guard let client = model.notesClient, deletingPin == nil else { return }
        deletingPin = note.path
        defer { deletingPin = nil }
        let strings = JarvisNotesCopy(language: language)
        do {
            try await client.deleteNote(path: note.path, sha: note.sha)
            await JarvisAppCache.removeDeletedNote(path: note.path, client: model.notesClient)
            successConfirmation = JarvisSuccessConfirmation(message: strings[.noteDeleted])
            await model.refreshPinnedNotes()
            await model.refreshTasks()
        } catch JarvisNotesClientError.noteConflict {
            pinError = strings[.deleteChanged]
        } catch {
            pinError = strings.message(for: error)
        }
    }

    // MARK: Tasks

    private func present(_ value: Sheet) {
        Task { @MainActor in
            await Task.yield()
            sheet = value
        }
    }

    private func completeTask(_ task: VaultTask) async {
        guard !pendingTaskIDs.contains(task.id) else { return }
        pendingTaskIDs.insert(task.id)
        defer { pendingTaskIDs.remove(task.id) }
        do {
            try await model.complete(task)
            successConfirmation = JarvisSuccessConfirmation(message: JarvisNotesCopy(language: language).completed)
        } catch {
            guard !Task.isCancelled else { return }
            let notesCopy = JarvisNotesCopy(language: language)
            switch error {
            case JarvisNotesClientError.writeOutcomeUnknown: taskCompletionError = notesCopy.unknownWrite
            case JarvisNotesClientError.taskConflict: taskCompletionError = notesCopy.taskChanged
            case JarvisClientError.signInRequired: taskCompletionError = notesCopy.signIn
            case JarvisClientError.notOwner: taskCompletionError = notesCopy.notOwner
            default: taskCompletionError = copy(.saveFailed)
            }
            taskCompletionFailed = true
        }
    }

    // MARK: Composer

    private var canSend: Bool {
        !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    private func sendDraft() {
        guard canSend else { return }
        dictation.stop()
        let text = composerDraft.consume()
        sendCount += 1
        composerFocused = false
        guard !reduceMotion else {
            onChat(JarvisChatHandoff(text: text))
            return
        }
        flightRisen = false
        flyingText = text
        let duration = theme.motion.duration(0.45, reduceMotion: reduceMotion) ?? 0
        JarvisMotion.animate(.easeOut(duration: 0.45), profileScale: theme.motion.scale,
                             reduceMotion: reduceMotion) { flightRisen = true }
        Task { @MainActor in
            try? await Task.sleep(for: .seconds(duration))
            flyingText = nil
            onChat(JarvisChatHandoff(text: text))
        }
    }

    /// The message lifts off the composer and fades while Chat opens, so sending reads as sending.
    @ViewBuilder
    private var flyingBubble: some View {
        if let flyingText {
            Text(flyingText)
                .font(JarvisFont.font(size: 14))
                .foregroundStyle(design.palette.ink)
                .lineLimit(2)
                .padding(.horizontal, theme.spacing.large)
                .padding(.vertical, theme.spacing.small)
                .background(design.palette.fillSelected, in: Capsule())
                .offset(y: flightRisen ? JarvisHomeMetrics.flightRise : 0)
                .opacity(flightRisen ? 0 : 1)
                .scaleEffect(flightRisen ? 0.92 : 1)
                .allowsHitTesting(false)
                .accessibilityHidden(true)
        }
    }

    private func handOffPlusAction(_ action: JarvisComposerPlusAction) {
        let text = composerDraft.consume()
        composerFocused = false
        onChat(JarvisChatHandoff(text: text, action: action))
    }

    private var usesCameraStub: Bool {
#if targetEnvironment(simulator)
        fixtureMode && ProcessInfo.processInfo.arguments.contains("--ui-test-camera-sheet")
#else
        false
#endif
    }

    private func chatCopy(_ key: JarvisChatLocalizationKey) -> String {
        JarvisChatLocalization.string(key, language: language)
    }

    private func toggleDictation() {
        dictationFailed = false
        dictation.toggle(client: dictationClient) {
            composerDraft.appendDictation($0)
        } failed: {
            dictationFailed = true
        }
    }

    /// The Chat composer itself (`JarvisComposerBar`), the same component with the same lights: plus on the left,
    /// dictation and the voice or send ring on the right. Sending moves to Chat. A minimised call takes its place.
    private var composer: some View {
        VStack(spacing: JarvisChatScreenMetrics.chatComposerSpacing) {
            if dictationFailed {
                Text(chatCopy(.dictationUnavailable))
                    .font(JarvisFont.font(size: 12))
                    .foregroundStyle(design.palette.critical)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, theme.spacing.large)
                    .accessibilityIdentifier("today.dictation.error")
            }
            JarvisComposerBar(
                placeholder: chatCopy(.messagePlaceholder),
                draft: $composerDraft,
                isFocused: $composerFocused,
                inputIdentifier: "today.input",
                collapsesWhenUnfocused: true,
                rimState: dictation.isListening ? .listening : (canSend ? .typing : .idle),
                isRimAnimated: !fixtureMode,
                waveformLevels: dictation.isListening ? dictation.levels : nil,
                voice: voiceModel,
                announcesVoiceStatus: sheet == nil,
                onRestoreVoice: onRestoreVoice,
                sends: sendCount,
                onSubmit: sendDraft,
                header: { EmptyView() },
                leading: {
                    JarvisComposerPlusMenu(
                        title: chatCopy(.plusMenuLabel),
                        hint: chatCopy(.plusMenuHint),
                        identifier: "today.composer.plus",
                        copy: chatCopy,
                        screenShareDisabled: fixtureMode,
                        videoDisabled: fixtureMode,
                        attachDisabled: fixtureMode,
                        cameraDisabled: fixtureMode && !usesCameraStub,
                        onAction: handOffPlusAction
                    )
                },
                actions: {
                    JarvisComposerIconButton(
                        title: chatCopy(dictation.buttonTitle),
                        systemImage: dictation.buttonImage,
                        identifier: "today.dictate",
                        isDisabled: fixtureMode || dictation.isTranscribing,
                        action: toggleDictation
                    )
                    JarvisComposerTrailingButton(
                        slot: canSend ? .send : .voice,
                        title: chatCopy(canSend ? .sendMessage : .voiceMode),
                        identifier: canSend ? "today.send" : "today.voice",
                        action: {
                            dictation.stop()
                            if canSend { sendDraft() } else { onVoice() }
                        }
                    )
                }
            )
        }
        .overlay(alignment: .top) { flyingBubble }
    }

    // MARK: Sheets

    @ViewBuilder
    private func sheetContent(_ presented: Sheet) -> some View {
        switch presented {
        case .taskDetail(let task):
            JarvisTaskDetailSheet(
                task: task,
                today: model.taskData.value?.today ?? "",
                copy: JarvisNotesCopy(language: language),
                client: model.notesClient,
                onOpenSource: nil,
                onChanged: { Task { await model.refreshTasks() } },
                onClose: { sheet = nil }
            )
        case .pinnedNote(let note):
            if let client = model.notesClient {
                JarvisNoteEditorSheet(client: client, copy: JarvisNotesCopy(language: language), mode: .edit(note)) { _ in
                    sheet = nil
                    Task { await model.refreshPinnedNotes(force: true) }
                }
            }
        }
    }
}
