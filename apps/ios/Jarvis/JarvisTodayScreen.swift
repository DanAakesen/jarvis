import JarvisCore
import SwiftUI

/// The Home header (`ScreenPhoneApp`): the shared transparent page header with the date as the title, how fresh the
/// page is, and the magnifier with the Edit button beside it (#2689). Nothing else to press sits at the top.
struct JarvisHomeHeader: View {
    let title: String
    let freshnessText: String?
    let freshnessState: JarvisFreshnessState
    var language: JarvisAppLanguage = .en
    var onEdit: (() -> Void)?

    var body: some View {
        JarvisPageHeader(title: title, language: language, info: freshnessText.map { text in
            AnyView(JarvisFreshness(state: freshnessState, text: text).accessibilityIdentifier("today.freshness"))
        }, topAction: onEdit.map { onEdit in
            AnyView(JarvisIconButton(
                title: JarvisTodayLocalization.string(.editHome, language: language),
                systemImage: "pencil",
                identifier: "home.edit",
                hint: JarvisTodayLocalization.string(.editHomeHint, language: language),
                action: onEdit
            ))
        }) { EmptyView() }
    }
}

/// Tasks and pins also change on other devices: read them again on return, and after a preferences sync while the card
/// disagrees with a pin change. A new visit also drops the just-added task from the folded card.
private struct HomeTaskUpdates: ViewModifier {
    let model: JarvisTodayModel
    @Binding var addedTask: VaultTaskWrite?
    @Environment(\.scenePhase) private var scenePhase
    @State private var leftAt: Date?

    func body(content: Content) -> some View {
        content
            .onChange(of: scenePhase) { _, phase in
                if phase == .background {
                    leftAt = Date()
                    addedTask = nil
                }
                if phase == .active, let leftAt {
                    self.leftAt = nil
                    Task { await model.refreshTasks(newerThan: leftAt) }
                }
            }
            // A sync that changed nothing also retries a required read that failed.
            .onReceive(NotificationCenter.default.publisher(for: .jarvisNotePreferencesSynced)) { _ in
                if JarvisSharedNotes.shared.taskPinChanges.readNeeded(for: model.taskData.value?.tasks) != nil {
                    Task { await model.refreshTasks(onlyIfRequired: true) }
                }
            }
    }
}

/// The opening's briefing tick and GitHub source, from the state Home already holds. A modifier so Home's own body type
/// does not grow.
private struct HomeOpeningUpdates: ViewModifier {
    let model: JarvisTodayModel
    @ObservedObject var delivery: FactoryDeliveryHomeModel
    let showsBriefing: Bool
    @Environment(\.jarvisOpening) private var opening

    func body(content: Content) -> some View {
        let status = JarvisOpeningStepStatus.briefing(
            server: model.briefing.server, failure: model.briefing.failure, isShown: showsBriefing)
        content
            .onChange(of: status, initial: true) { _, status in opening?.step(.briefing, status) }
            // The gate connects the shared briefing after unlock; read it then rather than at the next poll.
            .onChange(of: model.briefing.isConnected) { _, connected in
                if connected, opening != nil { Task { await model.briefing.ensure() } }
            }
            // Only a current report: a failed or saved copy is not evidence that GitHub is connected.
            .onChange(of: delivery.state.provesGitHub(at: Date()), initial: true) { _, proven in
                if proven {
                    JarvisOpeningEvidence.record(.github, connected: true, account: JarvisOpeningEvidence.account)
                }
            }
    }
}

/// Home: the numbers of the day, the Home briefing card (the same message the Windows Home and the Lock Screen show), the open tasks, and the composer that carries a draft into
/// Chat and Voice.
struct JarvisTodayScreen: View {
    enum Sheet: Identifiable {
        case taskDetail(VaultTask), newTask, pinnedNote(VaultNote), arrange

        var id: String {
            switch self {
            case .taskDetail(let task): "task.detail.\(task.id)"
            case .newTask: "task.new"
            case .pinnedNote(let note): "note." + note.path
            case .arrange: "home.arrange"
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
    @Environment(\.jarvisOpening) private var opening
    var dictationClient: JarvisClient? = nil
    let onChat: (JarvisChatHandoff) -> Void
    let onVoice: () -> Void
    /// The voice call: while it is minimised its bar stands in the composer's place.
    var voiceModel: VoiceScreenModel? = nil
    var onRestoreVoice: () -> Void = {}
    var onSyncAppleHealth: (() async -> JarvisHealthSyncState?)? = nil
    /// Dictate (#2301): one thing said, filed as a task, a note or an order. Owned by the root view.
    let capture: JarvisDictateCapture
    @ObservedObject var captureDictation: ChatDictation
    /// Set by the Dictate widget or control; Home starts listening and clears it.
    @Binding var startCapture: Bool
    var onOpenChat: () -> Void = {}
    /// The Tasks card's way to the whole list.
    var onOpenTasks: () -> Void = {}
    /// The + above Dictate (#2523): the root opens the page that owns the action.
    var onQuickAction: (JarvisQuickAction) -> Void = { _ in }
    /// The delivery overview (#2688). Without a Factory client the card stays off Home.
    var factoryClient: JarvisFactoryClient? = nil
    @ObservedObject var delivery: FactoryDeliveryHomeModel
    /// nil opens the Factory as it is; otherwise the decisions or tests asked for.
    var onOpenFactory: (FactoryWorkFocus?) -> Void = { _ in }
    /// Home opens Health at a tab; the briefing opens Overview.
    var onOpenHealth: (JarvisHealthTab) -> Void = { _ in }

    /// Fixture runs never read delivery: the Factory page's fixture answers each request once, in order.
    private var deliveryClient: JarvisFactoryClient? { fixtureMode ? nil : factoryClient }

    private func reloadDelivery() async {
        await delivery.load(client: deliveryClient, force: true)
    }

    @State private var healthSyncState: JarvisHealthSyncState?
    @State private var taskScope = VaultTaskScope.personal
    @State private var listExpanded = false
    /// The task added from this card, kept in view until the next visit.
    @State private var addedTask: VaultTaskWrite?
    @State private var sheet: Sheet?
    /// The card order on this device (#2689). The arrange sheet edits a draft that is saved only on Done.
    @State private var layout = JarvisHomeLayoutStore().load()
    @State private var draftOrder: [String]?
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
    enum PinAction: Equatable {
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
                ForEach(visibleSections) { section in
                    card(section).modifier(JarvisOpeningTarget(id: section.rawValue))
                }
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
        .accessibilityIdentifier("today.list")
        .jarvisPageHeader {
            JarvisHomeHeader(title: dateTitle, freshnessText: freshnessText, freshnessState: freshnessState,
                             language: language, onEdit: openArrange)
        }
        .environment(\.timeZone, calendar.timeZone)
        .refreshable {
            async let pins: Void = refreshPins()
            async let overview: Void = reloadDelivery()
            healthSyncState = await onSyncAppleHealth?()
            guard !Task.isCancelled else { return }
            await model.refresh(force: true)
            await pins
            await overview
        }
        .modifier(HomeDeliveryUpdates(delivery: delivery, client: deliveryClient, fixtureMode: fixtureMode))
        .modifier(HomeTaskUpdates(model: model, addedTask: $addedTask))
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
        .onDisappear {
            dictation.stop()
            capture.cancel(dictation: captureDictation)
            pinAction = nil
            pendingPinDeletion = nil
        }
        .onAppear(perform: startRequestedCapture)
        .onChange(of: startCapture) { _, _ in startRequestedCapture() }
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
        .modifier(HomeOpeningUpdates(model: model, delivery: delivery,
                                     showsBriefing: visibleSections.contains(.briefing)))
        .task(id: scenePhase == .active) {
            guard scenePhase == .active else { return }
            await model.refresh(force: opening != nil && !fixtureMode, opening: opening)
            guard !Task.isCancelled, !fixtureMode else { return }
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

    // MARK: Card order

    private var hasPinnedNotes: Bool { !model.pinnedNotePaths.isEmpty && model.notesClient != nil }

    /// The cards that have something to show now; the single place that decides it.
    private var availableSections: Set<JarvisHomeSection> {
        var sections: Set<JarvisHomeSection> = [.activity, .briefing, .due]
        if hasPinnedNotes { sections.insert(.pinnedNotes) }
        if delivery.isAvailable { sections.insert(.delivery) }
        return sections
    }

    private var visibleSections: [JarvisHomeSection] { layout.visible(available: availableSections) }

    @ViewBuilder private func card(_ section: JarvisHomeSection) -> some View {
        switch section {
        case .activity:
            JarvisTodayActivityCard(model: model, language: language, openTraining: { onOpenHealth(.training) })
        case .briefing: todayPanel
        case .delivery:
            FactoryDeliveryHomeCard(model: delivery, language: language, onOpen: onOpenFactory) {
                Task { await delivery.load(client: deliveryClient, force: true) }
            }
        case .due: tasksPanel
        case .pinnedNotes: pinnedNotes
        }
    }

    private func title(of section: JarvisHomeSection) -> String {
        switch section {
        case .activity: copy(.sectionActivity)
        case .briefing: copy(.sectionBriefing)
        case .delivery: copy(.sectionDelivery)
        case .due: copy(.panelTasks)
        case .pinnedNotes: copy(.pinnedNotes)
        }
    }

    private func openArrange() {
        draftOrder = nil
        sheet = .arrange
    }

    /// Done keeps the draft. Cancel, and dismissing the sheet by swiping it down, leave the saved order as it was.
    private func finishArrange(keep: Bool) {
        if keep, let draftOrder {
            var arranged = layout
            arranged.apply(visibleOrder: draftOrder.compactMap(JarvisHomeSection.init(rawValue:)),
                           available: availableSections)
            if arranged != layout {
                layout = arranged
                JarvisHomeLayoutStore().save(arranged)
            }
        }
        draftOrder = nil
        sheet = nil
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
        let failed = model.taskData.value == nil && model.taskData.failure == .failed
        return failed ? .failed : .live
    }

    // MARK: Today panel

    /// The Home briefing card: the shared store's message, the one the Windows Home and the Lock Screen show.
    private var todayPanel: some View {
        JarvisHomeBriefingPanel(
            store: model.briefing,
            language: language,
            onRetry: { Task { await model.briefing.reload() } },
            onContinueInChat: continueInChat
        )
    }

    /// Chat takes the message as a chip for the next Send. Words typed here go with it, unsent.
    private func continueInChat(_ item: JarvisHomeBriefingItem) {
        dictation.stop()
        let words = composerDraft.consume()
        composerFocused = false
        onChat(JarvisChatHandoff(text: words, homeFollowUp: ChatHomeFollowUp(ref: item.ref, headline: item.headline)))
    }

    /// The Home message a Live call opened from here is for: the one Dan has selected on the card, only while the card is
    /// shown and the message is true now. A card he hid, an expired message and a read that failed offer nothing, so the
    /// call is a plain one. Its id and revision go to Live; its text never does.
    private var briefingToDiscuss: JarvisHomeBriefingRef? {
        guard visibleSections.contains(.briefing), let item = model.briefing.selected,
              model.briefing.canFollowUp(item) else { return nil }
        return item.ref
    }

    /// Voice from Home. The message is staged just before Voice opens; only a call that is about to start in Live takes
    /// it, and the root clears it when the navigation is refused. A refusal reads the briefing again. Talking about a
    /// message does not mark it seen.
    private func openVoice() {
        let briefing = model.briefing
        voiceModel?.stageHomeBriefing(briefingToDiscuss, onRefused: {
            Task { await briefing.reloadAfterRefusal() }
        })
        onVoice()
    }

    // MARK: Tasks and pinned notes

    private var tasksPanel: some View {
        JarvisHomeTasksCard(
            model: model, language: language, scope: $taskScope, listExpanded: $listExpanded, addedTask: addedTask,
            pendingTaskIDs: pendingTaskIDs, onNewTask: { sheet = .newTask },
            onOpenTask: { present(.taskDetail($0)) }, onToggle: { await completeTask($0) },
            onPin: { await setPinned($0, $1) }, onOpenTasks: onOpenTasks
        )
    }

    @ViewBuilder private var pinnedNotes: some View {
        if hasPinnedNotes {
            JarvisHomePinnedNotes(
                model: model, language: language, pinAction: $pinAction, pendingPinDeletion: $pendingPinDeletion,
                pinError: $pinError, deletingPin: deletingPin, onDelete: { await deletePin($0) }
            )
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

    private func setPinned(_ task: VaultTask, _ pinned: Bool) async {
        if await JarvisSharedNotes.shared.setTaskPinned(task.pinKey, pinned: pinned, client: model.notesClient) { return }
        taskCompletionError = copy(.saveFailed)
        taskCompletionFailed = true
    }

    /// Pins made on another device arrive with the pull, before the pinned notes are read again.
    private func refreshPins() async {
        if !fixtureMode, let client = model.notesClient { await JarvisSharedNotes.shared.refresh(client) }
        await model.refreshPinnedNotes(force: true)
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

    private func handOffPlusAction(_ action: JarvisComposerPlusAction) {
        let text = composerDraft.consume()
        composerFocused = false
        onChat(JarvisChatHandoff(text: text, action: action))
    }

    /// The standalone capture cannot start: a fixture, the composer's own dictation, or a capture already running.
    private var dictateUnavailable: Bool {
        fixtureMode || dictation.isListening || dictation.isTranscribing || capture.isBusy
    }

    /// Dictate in the quick actions: the menu is already closed. The state is checked again because it may have
    /// changed while the menu was open.
    private func startCaptureFromMenu() {
        guard !dictateUnavailable, voiceModel?.isMinimized != true else { return }
        startCaptureNow()
    }

    private func startCaptureNow() {
        dictation.stop()
        dictationFailed = false
        composerFocused = false
        capture.start(dictation: captureDictation, client: fixtureMode ? nil : dictationClient)
    }

    private func startRequestedCapture() {
        guard startCapture else { return }
        startCapture = false
        guard !fixtureMode, voiceModel?.isMinimized != true else { return }
        startCaptureNow()
    }

    private func toggleDictation() {
        dictationFailed = false
        dictation.dictate(client: dictationClient) { transcript, sends in
            if composerDraft.applyDictation(transcript, sends: sends) { sendDraft() }
        } failed: {
            dictationFailed = true
        }
    }

    private var composer: some View {
        JarvisHomeComposer(
            language: language, fixtureMode: fixtureMode, draft: $composerDraft, isFocused: $composerFocused,
            dictation: dictation, capture: capture, captureDictation: captureDictation, voiceModel: voiceModel,
            dictationClient: dictationClient, dictationFailed: dictationFailed, canSend: canSend,
            isDictateDisabled: dictateUnavailable, announcesVoiceStatus: sheet == nil, sends: sendCount,
            flyingText: flyingText, flightRisen: flightRisen, onRestoreVoice: onRestoreVoice,
            onSubmit: sendDraft, onPlusAction: handOffPlusAction, onToggleDictation: toggleDictation,
            onTrailingAction: composerTrailingAction, onDictateFromMenu: startCaptureFromMenu,
            onQuickAction: onQuickAction, onOpenChat: onOpenChat
        )
    }

    /// The right-hand button: finish a sending dictation, else send the draft or open Voice.
    private func composerTrailingAction() {
        if dictation.isListening || (dictation.isTranscribing && canSend) {
            dictation.finishAndSend()
            return
        }
        dictation.stop()
        // As in Chat, Voice ends dictation; a capture not yet filed is dropped.
        capture.cancel(dictation: captureDictation)
        if canSend { sendDraft() } else { openVoice() }
    }

    // MARK: Sheets

    private func sheetContent(_ presented: Sheet) -> some View {
        JarvisHomeSheetContent(
            presented: presented, model: model, language: language,
            arrangeItems: visibleSections.map { JarvisReorderItem(path: $0.rawValue, title: title(of: $0), location: "") },
            onArrangeChanged: { draftOrder = $0 }, onArrangeFinished: { finishArrange(keep: $0) },
            onClose: { sheet = nil },
            taskScope: taskScope,
            onTaskAdded: { added in
                addedTask = added
                // The scope can be changed in the editor: Home follows it, so the new task is in view.
                if let scope = added.scope { taskScope = scope }
                successConfirmation = JarvisSuccessConfirmation(message: JarvisNotesCopy(language: language).saved)
            }
        )
    }
}

// MARK: - Home's parts

// Separate view types keep Home's own body type short enough for the runtime (`JarvisViewTypeProbe`). Home keeps their
// state, so folding, pins, pending rows and the draft survive a card moving or a sheet opening.

/// Home's open tasks card, one scope at a time.
struct JarvisHomeTasksCard: View {
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.jarvisDesign) private var design
    @Environment(\.dynamicTypeSize) private var typeSize
    @ObservedObject var model: JarvisTodayModel
    let language: JarvisAppLanguage
    /// The scope on show. Switching it filters the tasks already read; nothing is read again.
    @Binding var scope: VaultTaskScope
    @Binding var listExpanded: Bool
    let addedTask: VaultTaskWrite?
    let pendingTaskIDs: Set<String>
    let onNewTask: () -> Void
    let onOpenTask: (VaultTask) -> Void
    let onToggle: (VaultTask) async -> Void
    let onPin: (VaultTask, Bool) async -> Void
    let onOpenTasks: () -> Void

    private func copy(_ key: JarvisTodayLocalizationKey) -> String {
        JarvisTodayLocalization.string(key, language: language)
    }

    /// The scope's overdue, today and pinned tasks, then its upcoming and undated work: every loaded one, each once.
    private var homeTasks: JarvisHomeTaskList {
        JarvisNotesLogic.homeTasks(model.taskData.value?.tasks ?? [], scope: scope,
                                   total: model.taskData.value?.total ?? 0, today: model.taskData.value?.today ?? "",
                                   pinned: JarvisSharedNotes.shared.current.pinnedTaskIds, added: addedTask)
    }

    var body: some View {
        let list = homeTasks
        let section = model.taskData
        let visible = listExpanded ? list.tasks : Array(list.tasks.prefix(list.folded))
        return JarvisPanel(title: copy(.panelTasks), isFlush: true) {
            JarvisHomeTasksAccessory(scope: $scope, count: section.value == nil ? nil : list.tasks.count,
                                     isMinimum: list.unlisted > 0, language: language)
        } content: {
            VStack(spacing: 0) {
                // With accessibility text sizes the header cannot hold the toggle, so it takes a row of its own.
                if typeSize.isAccessibilitySize {
                    JarvisHomeTaskScopeToggle(scope: $scope, language: language)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.horizontal, theme.spacing.medium)
                        .padding(.vertical, theme.spacing.small)
                    JarvisDivider()
                }
                if section.value != nil {
                    if list.tasks.isEmpty {
                        emptyScope(unlisted: list.unlisted)
                        taskFooter(hidden: 0, unlisted: 0)
                    } else {
                        ForEach(visible) { task in
                            if task.id != visible.first?.id { JarvisDivider() }
                            taskRow(task)
                        }
                        // The server cuts very long lists, so the scope can hold more than any list shows.
                        taskFooter(hidden: list.tasks.count - list.folded, unlisted: list.unlisted)
                    }
                } else if section.isLoading {
                    JarvisSkeletonLine(width: nil).padding(theme.spacing.large).accessibilityLabel(copy(.loading))
                } else if section.failure == .unavailable {
                    JarvisEmptyState(title: copy(.tasksUnavailable)).padding(theme.spacing.large)
                } else {
                    JarvisFailureNotice(title: copy(section.failure == .offline ? .tileOffline : .loadFailed),
                                        message: copy(.tasksFailed),
                                        actionTitle: copy(.retry)) { Task { await model.refreshTasks() } }
                        .padding(theme.spacing.large)
                }
            }
            .jarvisMotion(.base, value: visible.map(\.id))
        }
        .jarvisStale(section.value != nil && section.failure != nil)
        .onChange(of: scope) { _, _ in listExpanded = false }
        .accessibilityIdentifier("today.due")
    }

    /// A cut list cannot prove that the scope has nothing open, so it only says that none is listed.
    private func emptyScope(unlisted: Int) -> some View {
        let notes = JarvisNotesCopy(language: language)
        return JarvisEmptyState(
            title: JarvisTodayLocalization.string(unlisted > 0 ? .tasksNoneListed : .tasksNoneOpen,
                                                  text: scope == .work ? notes.work : notes.personal,
                                                  language: language),
            message: unlisted > 0
                ? JarvisTodayLocalization.string(.tasksUnlisted, count: unlisted, language: language)
                : copy(.noOpenTasksMessage)
        )
    }

    @ViewBuilder private func taskFooter(hidden: Int, unlisted: Int) -> some View {
        if unlisted > 0, listExpanded || hidden == 0 {
            JarvisDivider()
            Text(JarvisTodayLocalization.string(.tasksUnlisted, count: unlisted, language: language))
                .font(JarvisFont.font(size: 12))
                .foregroundStyle(design.palette.inkMuted)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, theme.spacing.medium)
                .padding(.vertical, theme.spacing.small)
                .accessibilityIdentifier("today.task.unlisted")
        }
        JarvisDivider()
        // With accessibility text sizes the three actions stand under each other.
        let layout = typeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: 0))
            : AnyLayout(HStackLayout(spacing: theme.spacing.small))
        layout {
            if hidden > 0 {
                Button(listExpanded ? copy(.showLess)
                       : JarvisTodayLocalization.string(.showMore, count: hidden, language: language)) {
                    listExpanded.toggle()
                }
                .buttonStyle(JarvisDesignButtonStyle(.ghost, isSmall: true))
                .frame(minHeight: theme.size.touchTarget)
                .accessibilityIdentifier("today.list.expand")
            }
            Button(copy(.allTasks), action: onOpenTasks)
                .buttonStyle(JarvisDesignButtonStyle(.ghost, isSmall: true))
                .frame(minHeight: theme.size.touchTarget)
                .accessibilityIdentifier("today.task.all")
            if !typeSize.isAccessibilitySize { Spacer(minLength: 0) }
            if model.notesClient != nil {
                Button(action: onNewTask) {
                    Label(JarvisNotesCopy(language: language).newTask, systemImage: JarvisTaskMetrics.plus)
                }
                .buttonStyle(JarvisDesignButtonStyle(.ghost, isSmall: true))
                .frame(minHeight: theme.size.touchTarget)
                .accessibilityIdentifier("today.task.new")
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, theme.spacing.small)
    }

    private func taskRow(_ task: VaultTask) -> some View {
        let strings = JarvisNotesCopy(language: language)
        let today = model.taskData.value?.today ?? ""
        let priority: JarvisTaskPriority = task.priority == .high ? .high : task.priority == .medium ? .medium : .normal
        let isPinned = JarvisSharedNotes.shared.current.pinnedTaskIds.contains(task.pinKey)
        let isPending = pendingTaskIDs.contains(task.id)
        return JarvisTaskRow(
            title: JarvisTaskTitle.plain(task.text),
            meta: JarvisTaskMeta.text(for: task, today: today, language: language),
            priority: priority,
            isLate: task.dueDate.map { $0 < today } ?? false,
            identifier: "today.task.done." + task.id,
            onToggle: { Task { await onToggle(task) } },
            onOpen: { onOpenTask(task) },
            openIdentifier: "today.task." + task.id,
            pin: JarvisTaskPinControl(
                isPinned: isPinned, title: isPinned ? strings.unpinTask : strings.pinTask,
                identifier: "today.task.pin." + task.id, isDisabled: isPending
            ) { Task { await onPin(task, !isPinned) } },
            isRoomy: true
        )
        .opacity(isPending ? 0.55 : 1)
        .accessibilityAction(named: copy(.markDone)) { Task { await onToggle(task) } }
    }
}

/// The Tasks card's header: how many open tasks the shown scope has, and the scope toggle.
struct JarvisHomeTasksAccessory: View {
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.dynamicTypeSize) private var typeSize
    @Binding var scope: VaultTaskScope
    /// Nil while no tasks are loaded.
    let count: Int?
    /// The server cut the list, so the scope can hold more than `count`.
    let isMinimum: Bool
    let language: JarvisAppLanguage

    var body: some View {
        HStack(spacing: theme.spacing.small) {
            if let count {
                JarvisCount(count, isMinimum: isMinimum)
                    .accessibilityLabel(isMinimum
                        ? JarvisTodayLocalization.string(.tasksAtLeast, count: count, language: language)
                        : count.formatted())
                    .accessibilityIdentifier("today.tasks.count")
            }
            if !typeSize.isAccessibilitySize {
                // At its own width: offered a share of the header, the selector would take its scrolling form.
                JarvisHomeTaskScopeToggle(scope: $scope, language: language).fixedSize(horizontal: true, vertical: false)
            }
        }
    }
}

/// Personal or Work, for Home's Tasks card only.
struct JarvisHomeTaskScopeToggle: View {
    @Binding var scope: VaultTaskScope
    let language: JarvisAppLanguage

    var body: some View {
        let strings = JarvisNotesCopy(language: language)
        JarvisPeriodSelector(title: strings.scope, identifierPrefix: "today.tasks.scope", items: [
            JarvisTabItem(tag: VaultTaskScope.personal, title: strings.personal, identifier: "today.tasks.scope.personal"),
            JarvisTabItem(tag: VaultTaskScope.work, title: strings.work, identifier: "today.tasks.scope.work"),
        ], selection: $scope)
    }
}

/// Home's pinned notes.
struct JarvisHomePinnedNotes: View {
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.jarvisDesign) private var design
    @Environment(\.dynamicTypeSize) private var typeSize
    @ObservedObject var model: JarvisTodayModel
    let language: JarvisAppLanguage
    @Binding var pinAction: JarvisTodayScreen.PinAction?
    @Binding var pendingPinDeletion: VaultNote?
    @Binding var pinError: String?
    let deletingPin: String?
    let onDelete: (VaultNote) async -> Void

    var body: some View {
        let strings = JarvisNotesCopy(language: language)
        VStack(alignment: .leading, spacing: theme.spacing.small) {
            JarvisGroupHeading(title: JarvisTodayLocalization.string(.pinnedNotes, language: language),
                               count: model.pinnedNotePaths.count)
            LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: theme.spacing.small),
                                     count: typeSize.isAccessibilitySize ? 1 : 2), spacing: theme.spacing.small) {
                ForEach(model.pinnedNotePaths, id: \.self) { path in
                    let location = JarvisNoteTitle.location(path: path)
                    let title = model.pinnedNoteTitles[path] ?? JarvisNoteTitle.fileTitle(path: path)
                    let locationLabel = location.isEmpty ? strings.vaultRoot : location
                    Button {
                        pinError = nil
                        pinAction = .open(path)
                    } label: {
                        JarvisPinnedNoteTile(title: title,
                                             location: locationLabel,
                                             opening: pinAction?.path == path || deletingPin == path)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("\(title), \(locationLabel)")
                    .accessibilityIdentifier("today.pin." + path)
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
                    // On the tile whose menu asked for it, so it opens there (build 188).
                    .confirmationDialog(strings[.deleteNoteTitle], isPresented: Binding(
                        get: { pendingPinDeletion?.path == path }, set: { if !$0 { pendingPinDeletion = nil } }
                    ), titleVisibility: .visible, presenting: pendingPinDeletion) { note in
                        Button(strings[.deleteNote], role: .destructive) { Task { await onDelete(note) } }
                        Button(strings.cancel, role: .cancel) {}
                    } message: { note in
                        Text(JarvisNoteTitle.title(content: note.content, path: note.path) + "\n" + strings[.deleteNoteMessage])
                    }
                }
            }
            if let pinError {
                Text(pinError).font(JarvisFont.font(size: 12)).foregroundStyle(design.palette.inkMuted)
            }
        }
    }
}

/// The Chat composer itself (`JarvisComposerBar`), the same component with the same lights: plus on the left,
/// dictation and the voice or send ring on the right. Sending moves to Chat. A minimised call takes its place.
/// Dictate listens inside it too: the level dots replace the text row and the dictation button becomes its Stop.
/// Its answer line and the dictation error sit above it as the bar's notices, clear of the + (#2498).
struct JarvisHomeComposer: View {
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.jarvisDesign) private var design
    let language: JarvisAppLanguage
    let fixtureMode: Bool
    @Binding var draft: ComposerDraft
    @Binding var isFocused: Bool
    @ObservedObject var dictation: ChatDictation
    let capture: JarvisDictateCapture
    @ObservedObject var captureDictation: ChatDictation
    let voiceModel: VoiceScreenModel?
    let dictationClient: JarvisClient?
    let dictationFailed: Bool
    let canSend: Bool
    let isDictateDisabled: Bool
    let announcesVoiceStatus: Bool
    let sends: Int
    let flyingText: String?
    let flightRisen: Bool
    let onRestoreVoice: () -> Void
    let onSubmit: () -> Void
    let onPlusAction: (JarvisComposerPlusAction) -> Void
    let onToggleDictation: () -> Void
    let onTrailingAction: () -> Void
    let onDictateFromMenu: () -> Void
    let onQuickAction: (JarvisQuickAction) -> Void
    let onOpenChat: () -> Void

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

    /// Dictate (the capture) is listening: it shows in the composer exactly as Chat's dictation does.
    private var captureListening: Bool {
        capture.phase == .dictating && captureDictation.isListening
    }

    var body: some View {
        let listening = dictation.isListening || captureListening
        let sendsAfterDictation = dictation.isSendRequested
        return JarvisComposerBar(
            placeholder: chatCopy(.messagePlaceholder),
            draft: $draft,
            isFocused: $isFocused,
            inputIdentifier: "today.input",
            collapsesWhenUnfocused: true,
            rimState: listening ? .listening : (canSend ? .typing : .idle),
            isRimAnimated: !fixtureMode,
            waveformLevels: dictation.isListening ? dictation.levels
                : (captureListening ? captureDictation.levels : nil),
            voice: voiceModel,
            announcesVoiceStatus: announcesVoiceStatus,
            onRestoreVoice: onRestoreVoice,
            sends: sends,
            onSubmit: onSubmit,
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
                    onAction: onPlusAction
                )
            },
            actions: {
                if captureListening {
                    JarvisComposerIconButton(
                        title: "Stop and file",
                        systemImage: "stop.circle.fill",
                        identifier: "today.capture.stop",
                        action: { capture.finish(dictation: captureDictation) }
                    )
                } else {
                    JarvisComposerIconButton(
                        title: chatCopy(dictation.buttonTitle),
                        systemImage: dictation.buttonImage,
                        identifier: "today.dictate",
                        isDisabled: fixtureMode || dictation.isTranscribing || capture.isBusy,
                        action: onToggleDictation
                    )
                }
                JarvisComposerTrailingButton(
                    slot: sendsAfterDictation || canSend || dictation.isListening ? .send : .voice,
                    title: sendsAfterDictation ? chatCopy(.sendingDictation)
                        : chatCopy(canSend || dictation.isListening ? .sendMessage : .voiceMode),
                    identifier: canSend || dictation.isListening ? "today.send" : "today.voice",
                    hint: dictation.isListening ? chatCopy(.sendDictationHint) : "",
                    isDisabled: sendsAfterDictation,
                    isBusy: sendsAfterDictation,
                    action: onTrailingAction
                )
            },
            compactAccessory: {
                // The one + beside the folded composer; Dictate is its first row (#2523). While listening the
                // composer opens and Stop and file stays in its actions row.
                JarvisQuickActionsButton(
                    isDisabled: capture.isBusy,
                    isBusy: (capture.phase == .dictating && captureDictation.isTranscribing) || capture.phase == .sending,
                    isDictateDisabled: isDictateDisabled,
                    onDictate: onDictateFromMenu,
                    onAction: onQuickAction
                )
            },
            notices: {
                JarvisDictateStatus(capture: capture, client: dictationClient, onOpenChat: onOpenChat)
                if dictationFailed {
                    Text(chatCopy(.dictationUnavailable))
                        .font(JarvisFont.font(size: 12))
                        .foregroundStyle(design.palette.critical)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .accessibilityIdentifier("today.dictation.error")
                }
            }
        )
        .overlay(alignment: .top) { flyingBubble }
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
}

/// Home's sheets: arrange the cards, a task, a new task and a pinned note.
struct JarvisHomeSheetContent: View {
    let presented: JarvisTodayScreen.Sheet
    @ObservedObject var model: JarvisTodayModel
    let language: JarvisAppLanguage
    let arrangeItems: [JarvisReorderItem]
    let onArrangeChanged: ([String]) -> Void
    let onArrangeFinished: (_ keep: Bool) -> Void
    let onClose: () -> Void
    /// The Tasks card's scope, preselected for a new task; the editor can still change it.
    let taskScope: VaultTaskScope
    let onTaskAdded: (VaultTaskWrite) -> Void

    var body: some View {
        switch presented {
        case .arrange:
            JarvisReorderSheet(
                title: JarvisTodayLocalization.string(.arrangeHome, language: language),
                identifierPrefix: "home.arrange",
                copy: JarvisNotesCopy(language: language),
                items: arrangeItems,
                onChanged: onArrangeChanged,
                onClose: { onArrangeFinished(true) },
                onCancel: { onArrangeFinished(false) }
            )
        case .taskDetail(let task):
            JarvisTaskDetailSheet(
                task: task,
                today: model.taskData.value?.today ?? "",
                copy: JarvisNotesCopy(language: language),
                client: model.notesClient,
                onOpenSource: nil,
                onChanged: { Task { await model.refreshTasks() } },
                onClose: onClose
            )
        case .newTask:
            if let client = model.notesClient {
                JarvisTaskEditorSheet(client: client, copy: JarvisNotesCopy(language: language), scope: taskScope,
                                      onSaved: onTaskAdded)
                    // Also after Cancel: an unconfirmed save may have added the task.
                    .onDisappear { Task { await model.refreshTasks() } }
            }
        case .pinnedNote(let note):
            if let client = model.notesClient {
                JarvisNoteEditorSheet(
                    client: client, copy: JarvisNotesCopy(language: language), mode: .edit(note),
                    onSaved: { _ in
                        onClose()
                        Task {
                            await model.refreshPinnedNotes(force: true)
                            await model.refreshTasks()
                        }
                    },
                    onDeleted: { _ in
                        onClose()
                        Task {
                            await model.refreshPinnedNotes(force: true)
                            await model.refreshTasks()
                        }
                    },
                    onRelatedChanged: {
                        Task {
                            await model.refreshPinnedNotes(force: true)
                            await model.refreshTasks()
                        }
                    }
                )
            }
        }
    }
}
