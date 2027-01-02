import Combine
import JarvisCore
import SwiftUI

/// A tapped event alert asks Calendar to open one event. Each value opens once.
struct JarvisCalendarOpenRequest: Equatable {
    let id = UUID()
    let target: JarvisCalendarEventTarget
}

/// Calendar: Agenda, five days and Month over the owner's Google calendars, with create, edit, move and delete in place.
/// The title, view switch, Today, calendars and search sit in the page chrome; the plus floats above the bar.
struct JarvisCalendarPage: View {
    let language: JarvisAppLanguage

    /// The session's model, when the caller keeps one, so leaving and coming back keeps what was read and shown.
    private let sessionModel: JarvisCalendarModel?
    @State private var ownModel: JarvisCalendarModel
    private var model: JarvisCalendarModel { sessionModel ?? ownModel }
    /// A tapped event alert waiting to open its event; cleared once it has been opened.
    @Binding private var openRequest: JarvisCalendarOpenRequest?
    /// A quick action from Home (#2523): New event opens what this page's own + opens.
    @Binding private var quickAction: JarvisQuickAction?
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.scenePhase) private var scenePhase

    init(model: JarvisCalendarModel, language: JarvisAppLanguage,
         openRequest: Binding<JarvisCalendarOpenRequest?> = .constant(nil),
         quickAction: Binding<JarvisQuickAction?> = .constant(nil)) {
        self.language = language
        sessionModel = model
        _ownModel = State(initialValue: model)
        _openRequest = openRequest
        _quickAction = quickAction
    }

    init(source: JarvisBackendCalendarSource?, language: JarvisAppLanguage,
         openRequest: Binding<JarvisCalendarOpenRequest?> = .constant(nil),
         quickAction: Binding<JarvisQuickAction?> = .constant(nil),
         onChanged: @escaping () async -> Void) {
        self.language = language
        sessionModel = nil
        _openRequest = openRequest
        _quickAction = quickAction
        _ownModel = State(initialValue: JarvisCalendarModel(
            source: source, language: language, calendar: JarvisHealthSyncWindow.calendar, onChanged: onChanged
        ))
    }

    var body: some View {
        VStack(spacing: 0) {
            banners
            content
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .overlay(alignment: .bottom) { toast }
        .jarvisPageBackground()
        .jarvisPageHeader { JarvisCalendarHeader(model: model, language: language) }
        .toolbar(.hidden, for: .navigationBar)
        .environment(\.calendar, model.calendar)
        .environment(\.timeZone, model.calendar.timeZone)
        .task(id: scenePhase == .background ? nil : model.loadKey) {
            guard scenePhase != .background else { return }
            if !model.calendarsLoaded {
                await model.loadCalendars()
                return
            }
            await model.load()
#if DEBUG && targetEnvironment(simulator)
            await model.applyLaunchActions(ProcessInfo.processInfo.arguments)
#endif
        }
        .task(id: model.searchText) { await model.runSearch() }
        .task(id: openRequest?.id) {
            guard let request = openRequest else { return }
            await model.openEvent(request.target)
            if openRequest?.id == request.id { openRequest = nil }
        }
        .task { await keepNowCurrent() }
        .task(id: quickAction) {
            guard quickAction == .newEvent else { return }
            quickAction = nil
            model.create(on: model.selectedDay)
        }
        .onAppear {
            model.followToday()
            model.reloadDrafts()
        }
        .onReceive(NotificationCenter.default.publisher(for: JarvisDraftStore.didChange).receive(on: DispatchQueue.main)) { _ in
            model.reloadDrafts()
        }
        .onChange(of: scenePhase) { _, phase in
            if phase != .active { model.persistEditorDraft() }
            if phase == .active { model.followToday() }
        }
        .onDisappear {
            model.persistEditorDraft()
            Task { await model.closeEditor() }
        }
        .sheet(isPresented: Bindable(model).isCalendarsPresented) { JarvisCalendarsSheet(model: model) }
        .jarvisCalendarReview(model)
        // Leaving an edit and dropping a moved event have no button on screen: both choices open at the bottom edge.
        .jarvisBottomChoice { anchor in
            anchor
                .confirmationDialog(
                    unsavedTitle, isPresented: unsavedBinding, titleVisibility: .visible, presenting: model.unsavedPrompt
                ) { _ in
                    Button("Save") { model.answerUnsaved(.save) }
                    Button("Discard", role: .destructive) { model.answerUnsaved(.discard) }
                    Button("Keep editing", role: .cancel) { model.answerUnsaved(.keepEditing) }
                } message: { prompt in
                    Text(prompt.isNew
                         ? "This event has not been created yet."
                         : "This change to this and later events has not been applied yet.")
                }
                .confirmationDialog(
                    "Move a repeating event", isPresented: pendingMoveBinding, titleVisibility: .visible,
                    presenting: model.pendingMove
                ) { pending in
                    Button("This one") { Task { await model.move(pending.entry, to: pending.start, scope: .occurrence) } }
                    Button("All") { Task { await model.move(pending.entry, to: pending.start, scope: .all) } }
                    Button("Cancel", role: .cancel) {}
                } message: { _ in
                    Text("Move only this one, or every event of the series?")
                }
        }
    }

    private var pendingMoveBinding: Binding<Bool> {
        Binding(get: { model.pendingMove != nil }, set: { if !$0 { model.pendingMove = nil } })
    }

    private var unsavedTitle: String {
        model.unsavedPrompt.map { $0.isNew ? "Save this new event?" : "Apply this change?" } ?? "Unsaved changes"
    }

    /// Dismissing without a choice keeps editing; the hop lets a tapped button answer first.
    private var unsavedBinding: Binding<Bool> {
        Binding(
            get: { model.unsavedPrompt != nil },
            set: { if !$0 { Task { @MainActor in model.answerUnsaved(.keepEditing) } } }
        )
    }

    private func keepNowCurrent() async {
        while !Task.isCancelled {
            do { try await Task.sleep(for: .seconds(60)) } catch { return }
            if scenePhase == .active { model.now = Date() }
        }
    }

    // MARK: Content

    @ViewBuilder private var content: some View {
        if model.isSearching {
            JarvisCalendarSearchResults(model: model)
        } else if model.lastSynced == nil, model.state == .failed || model.state == .offline {
            ScrollView {
                JarvisFailureNotice(
                    title: model.state == .offline ? "You are offline" : "The calendar did not load",
                    message: model.state == .offline
                        ? "Connect to the internet and try again."
                        : "Nothing was changed. Try again in a moment.",
                    actionTitle: "Try again"
                ) { model.refresh() }
                .padding(.horizontal, theme.spacing.large)
            }
        } else if model.lastSynced == nil {
            JarvisLoadingPlaceholder(shape: .rows(4), label: "Loading calendar", isInset: true)
        } else {
            Group {
                switch model.mode {
                case .agenda: JarvisCalendarAgenda(model: model)
                case .days: JarvisCalendarDays(model: model)
                case .month: JarvisCalendarMonth(model: model)
                }
            }
            .jarvisCalendarPaging(model)
            .jarvisStale(model.isStale)
        }
    }

    @ViewBuilder private var banners: some View {
        VStack(spacing: theme.spacing.xSmall) {
            if model.isStale {
                let since = model.lastSynced.map { model.format.time($0) } ?? ""
                if model.state == .offline {
                    JarvisStatusBanner(
                        systemImage: "wifi.slash", title: "Offline.",
                        message: "Showing what was here at \(since). Changes cannot be saved until you are back."
                    )
                } else {
                    JarvisStatusBanner(
                        systemImage: "exclamationmark.circle", title: "Could not refresh.",
                        message: "Showing what was here at \(since).", isBad: true,
                        actionTitle: "Try again"
                    ) { model.refresh() }
                }
            }
            if model.needsConsent, model.calendarsLoaded {
                JarvisStatusBanner(
                    systemImage: "calendar", title: "Only your main calendar is connected.",
                    message: "Other calendars need one more permission."
                )
            }
            if model.calendarsFailed, model.calendarsLoaded {
                JarvisStatusBanner(
                    systemImage: "exclamationmark.circle", title: "Calendars did not load.",
                    message: "Showing your main calendar.", isBad: true, actionTitle: "Try again"
                ) { model.retryCalendars() }
            }
            if !model.failedCalendarIds.isEmpty {
                let names = model.failedCalendarIds
                    .map { id in model.calendars.first { $0.id == id }?.name ?? "a calendar" }
                    .joined(separator: ", ")
                JarvisStatusBanner(
                    systemImage: "exclamationmark.circle", title: "Did not load:", message: names, isBad: true,
                    actionTitle: "Try again"
                ) { model.refresh() }
            }
        }
        .padding(.horizontal, theme.spacing.large)
        .padding(.bottom, model.isStale || model.needsConsent || model.calendarsFailed || !model.failedCalendarIds.isEmpty
                 ? theme.spacing.small : 0)
    }

    @ViewBuilder private var toast: some View {
        VStack(spacing: theme.spacing.xSmall) {
            if model.toast == nil, let newest = model.waitingDrafts.first, model.editor == nil {
                draftsBanner(newest)
            }
            if let message = model.toast {
                JarvisToast(
                    text: message.text, systemImage: message.systemImage, actionTitle: message.actionTitle,
                    action: message.action != nil ? { model.triggerToastAction() } : nil
                )
                .transition(.opacity)
            }
        }
        .padding(.horizontal, theme.spacing.large)
        .padding(.bottom, theme.spacing.small)
    }

    private func draftsBanner(_ newest: JarvisDraftRecord) -> some View {
        let count = model.waitingDrafts.count
        return JarvisStatusBanner(
            systemImage: "tray.and.arrow.up",
            title: count == 1 ? "1 change waiting to be sent" : "\(count) changes waiting to be sent",
            message: "Kept on this phone. Open it to send it or discard it.",
            isFloating: true,
            actionTitle: "Review"
        ) { Task { await model.openDraft(newest) } }
    }
}

/// The page header in both slots: the month and passive information at the top; the view switch, Today, calendars
/// and search in the floating bar at the bottom, with the plus floating above it.
private struct JarvisCalendarHeader: View {
    let model: JarvisCalendarModel
    let language: JarvisAppLanguage

    @Environment(\.jarvisHeaderSlot) private var slot
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        switch slot {
        case .bottom: bottom
        case .top, .inline: top
        }
    }

    private var top: some View {
        let format = model.format
        let info = switch model.mode {
        case .month: format.year(model.selectedDay)
        case .days: format.weekLabel(model.spanDays)
        case .agenda: "Week \(format.weekNumber(model.selectedDay))"
        }
        return JarvisPageHeader(title: format.monthName(model.selectedDay), language: language)
            .overlay(alignment: .trailing) {
                Text(info)
                    .font(JarvisFont.font(size: 13))
                    .foregroundStyle(design.palette.inkMuted)
                    .padding(.trailing, theme.spacing.large)
                    .accessibilityIdentifier("calendar.info")
            }
    }

    private var bottom: some View {
        VStack(alignment: .trailing, spacing: theme.spacing.small) {
            if !model.isSearching, model.editor == nil {
                JarvisIconButton(
                    title: "New event", systemImage: "plus", identifier: "calendar.add", isPrimary: true,
                    isFloating: true
                ) { model.create(on: model.selectedDay) }
                .padding(.trailing, theme.spacing.large)
            }
            if model.isSearching {
                JarvisSearchBar(
                    text: Bindable(model).searchText, placeholder: "Search events", onClose: { model.endSearch() }
                )
                .padding(.horizontal, theme.spacing.xSmall)
            } else {
                JarvisFloatingBar(isHug: true, showsSearch: false) {
                    JarvisFloatingBarTabs(
                        title: "Calendar view",
                        items: JarvisCalendarMode.allCases.map {
                            JarvisTabItem(tag: $0, title: $0.title, identifier: "calendar.mode.\($0.rawValue)")
                        },
                        selection: Bindable(model).mode
                    )
                    JarvisFloatingBarSeparator()
                    JarvisFloatingBarButton(title: "Today", systemImage: nil, identifier: "calendar.today") {
                        model.goToToday()
                    }
                    .lineLimit(1)
                    .fixedSize(horizontal: true, vertical: false)
                    JarvisFloatingBarButton(
                        title: "Calendars", systemImage: "square.3.layers.3d", identifier: "calendar.layers"
                    ) { model.isCalendarsPresented = true }
                    JarvisFloatingBarButton(
                        title: "Search", systemImage: "magnifyingglass", identifier: "calendar.search"
                    ) { model.beginSearch() }
                }
                // The page's identifier for UI tests sits on its floating bar, a container VoiceOver does not stop
                // on: on the page itself it would replace every identifier inside it.
                .accessibilityIdentifier("calendar.page")
            }
        }
        .padding(.bottom, theme.spacing.small)
    }
}

/// Search: events from 90 days back to a year ahead whose title, place or notes match.
private struct JarvisCalendarSearchResults: View {
    let model: JarvisCalendarModel

    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    private var palette: JarvisDesignPalette { design.palette }
    private var format: JarvisCalendarFormat { model.format }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: theme.spacing.small) {
                if model.searchText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    JarvisEmptyState(
                        title: "Search your calendar",
                        message: "Titles, places and notes, from 90 days back to a year ahead."
                    )
                } else {
                    switch model.searchState {
                    case .idle, .loading:
                        JarvisLoadingView(title: "Searching", size: .inline)
                    case .failed, .offline:
                        JarvisFailureNotice(
                            title: model.searchState == .offline ? "You are offline" : "The search did not run",
                            message: "Try again in a moment.", actionTitle: "Try again"
                        ) { Task { await model.runSearch() } }
                    case .loaded:
                        if model.searchResults.isEmpty {
                            JarvisEmptyState(
                                title: "No matching events",
                                message: "Nothing in the connected calendars matches this."
                            )
                        } else {
                            JarvisGroupHeading(title: "Results", count: model.searchResults.count)
                            JarvisPanel(isFlush: true) {
                                VStack(spacing: 0) {
                                    ForEach(Array(model.searchResults.enumerated()), id: \.element.calendarEventKey) { index, entry in
                                        row(entry, isLast: index == model.searchResults.count - 1)
                                    }
                                }
                            }
                        }
                    }
                }
            }
            .padding(.horizontal, theme.spacing.large)
            .padding(.bottom, theme.spacing.xxLarge)
        }
        .scrollIndicators(.hidden)
        .scrollDismissesKeyboard(.interactively)
        .accessibilityIdentifier("calendar.search.results")
    }

    private func row(_ entry: JarvisTodayCalendarEntry, isLast: Bool) -> some View {
        let colour = JarvisCalendarPalette.colour(slot: model.colourSlot(for: entry), palette: palette)
        let when = entry.isAllDay ? "All day" : format.time(entry.start)
        return Button {
            model.selectedDay = format.startOfDay(entry.start)
            model.open(entry)
        } label: {
            HStack(spacing: theme.spacing.small) {
                VStack(alignment: .leading, spacing: theme.spacing.xxSmall) {
                    Text(format.weekdayShort(entry.start) + " " + format.text(entry.start, .dateTime.month(.abbreviated)))
                        .font(JarvisFont.font(size: 11)).foregroundStyle(palette.inkMuted).lineLimit(1)
                    Text(format.dayNumber(entry.start))
                        .font(JarvisFont.font(size: 16, weight: .semibold)).foregroundStyle(palette.ink)
                }
                .frame(width: JarvisCalendarMetrics.timeColumn, alignment: .leading)
                Capsule().fill(colour)
                    .frame(width: JarvisCalendarMetrics.colourBar, height: JarvisCalendarMetrics.rowBarHeight)
                VStack(alignment: .leading, spacing: theme.spacing.xxSmall) {
                    Text(entry.title)
                        .font(JarvisFont.font(size: 13, weight: .medium)).foregroundStyle(palette.ink).lineLimit(1)
                    Text([when, model.name(of: entry), entry.location].compactMap { $0 }.filter { !$0.isEmpty }
                        .joined(separator: " · "))
                        .font(JarvisFont.font(size: 12)).foregroundStyle(palette.inkFaint).lineLimit(1)
                }
                Spacer(minLength: 0)
            }
            .padding(.vertical, JarvisCalendarMetrics.rowVertical)
            .padding(.horizontal, theme.spacing.large)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .overlay(alignment: .bottom) { if !isLast { JarvisDivider() } }
        .accessibilityIdentifier("calendar.search.event.\(entry.id)")
    }
}
