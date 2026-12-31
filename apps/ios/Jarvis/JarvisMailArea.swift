import JarvisCore
import Network
import SwiftUI

private enum JarvisMailAreaMetrics {
    /// How far the list shifts under an open conversation, as a share of the width.
    static let parallax: CGFloat = 0.26
    static let backShare: CGFloat = 0.3
    static let backSpeed: CGFloat = 500
    static let skeletonRows = 7
    static let skeletonShort: CGFloat = 120
    static let skeletonLong: CGFloat = 240
    static let emptyTop: CGFloat = 120
    static let barTravel: CGFloat = 10
    static let composeTrailing: CGFloat = 14
    static let refreshEvery: Duration = .seconds(60)
    static let searchDebounce: Duration = .milliseconds(300)
}

/// Mail, as approved: folders, All, Unread and Needs reply, swipes, search, bulk actions, the conversation drawn over
/// the list, and compose. The store keeps the place, the draft and the open conversation while Dan is elsewhere.
struct JarvisMailArea: View {
    let store: JarvisMailStore
    let language: JarvisAppLanguage
    /// A `mailto:` link tapped in Jarvis, opened as a new mail once Mail is connected.
    @Binding var pendingLink: JarvisMailLink?
    /// Hands the exact message Dan is reading to Chat.
    let onSummarize: (JarvisMailChatRequest) -> Void

    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.scenePhase) private var scenePhase
    @State private var searchText = ""
    @State private var showsFolders = false
    @State private var backOffset: CGFloat = 0
    @State private var width: CGFloat = 0

    private enum BarMode: Equatable { case list, search, select, message }

    private var barMode: BarMode {
        if store.conversation != nil { return .message }
        if store.selection != nil { return .select }
        return store.query == nil ? .list : .search
    }

    var body: some View {
        let isOpen = store.conversation != nil
        ZStack {
            listPage
                .jarvisDockHidden(isOpen)
                .offset(x: isOpen ? -width * JarvisMailAreaMetrics.parallax * (1 - backProgress) : 0)
                .allowsHitTesting(!isOpen)
                .accessibilityHidden(isOpen)
            if let conversation = store.conversation {
                JarvisMailMessagePage(store: store, conversation: conversation, onSummarize: summarize)
                    .offset(x: backOffset)
                    .jarvisEdgeDrag(isEnabled: true, onChange: { backOffset = $0 }, onEnd: endBackDrag)
                    .accessibilityAction(.escape) { store.closeConversation() }
                    .transition(.move(edge: .trailing))
                    .zIndex(1)
            }
        }
        .onGeometryChange(for: CGFloat.self, of: { $0.size.width }, action: { width = $0 })
        .jarvisMotion(.slow, value: isOpen)
        .jarvisPageFooter { dock }
        .sheet(isPresented: $showsFolders) {
            JarvisMailFoldersSheet(store: store) { showsFolders = false }
        }
        .sheet(item: composer) { composer in
            JarvisMailComposeSheet(store: store, composer: composer)
        }
        .task {
            await JarvisAppCache.bindIfNeeded()
            await store.activate()
        }
        // A new session resets the store while the page stays up.
        .onChange(of: store.phase == .idle) { _, isIdle in
            if isIdle { Task { await store.activate() } }
        }
        .task(id: scenePhase == .active) {
            guard scenePhase == .active else { return }
            while !Task.isCancelled {
                try? await Task.sleep(for: JarvisMailAreaMetrics.refreshEvery)
                if !Task.isCancelled { await store.sync() }
            }
        }
        .task {
            for await online in JarvisMailReachability.updates() { await store.setOnline(online) }
        }
        .task(id: searchText) {
            // Coming back with the same words keeps the results as they are.
            guard store.query != nil, searchText.isEmpty || searchText != store.query else { return }
            try? await Task.sleep(for: JarvisMailAreaMetrics.searchDebounce)
            if !Task.isCancelled { await store.search(searchText) }
        }
        .onAppear { if let query = store.query { searchText = query } }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active { Task { await store.activate() } } else { store.composer?.persist() }
        }
        .onChange(of: store.conversation?.id) { backOffset = 0 }
        .onChange(of: pendingLink, initial: true) { _, _ in openPendingLink() }
        .onChange(of: store.isConnected) { _, _ in openPendingLink() }
    }

    private var composer: Binding<JarvisMailComposer?> {
        Binding(get: { store.composer }, set: { if $0 == nil { store.closeComposer() } })
    }

    private var backProgress: CGFloat { width > 0 ? min(1, backOffset / width) : 0 }

    private func openPendingLink() {
        guard store.isConnected, let link = pendingLink else { return }
        store.composeNew(link)
        pendingLink = nil
    }

    private func endBackDrag(_ offset: CGFloat, _ velocity: CGFloat) {
        if offset > width * JarvisMailAreaMetrics.backShare || velocity > JarvisMailAreaMetrics.backSpeed {
            store.closeConversation()
        } else {
            JarvisMotion.animate(.snappy, profileScale: theme.motion.scale, reduceMotion: false) { backOffset = 0 }
        }
    }

    private func summarize(_ message: JarvisMailMessage) {
        Task {
            if let request = await store.chatRequest(summarizing: message) { onSummarize(request) }
        }
    }

    // MARK: List

    private var listPage: some View {
        JarvisPageChromeScaffold(
            header: {
                JarvisPageHeader(title: store.title, language: language, info: {
                    if let savedAt = store.savedAt {
                        Text(JarvisMailFormat.clock(savedAt))
                            .jarvisType(.micro)
                            .foregroundStyle(design.palette.inkFaint)
                            .monospacedDigit()
                            .accessibilityLabel("Mail read at \(JarvisMailFormat.clock(savedAt))")
                    }
                })
                .beside(store.headerInfo)
            },
            content: { list }
        )
    }

    private var list: some View {
        let visible = store.visibleRows
        return ScrollView {
            LazyVStack(spacing: 0) {
                banners
                content(visible)
            }
            .scrollTargetLayout()
            .jarvisMotion(.slow, value: visible.map(\.id))
        }
        .scrollPosition(id: Binding(get: { store.listPosition }, set: { store.listPosition = $0 }), anchor: .top)
        .refreshable { await store.refresh() }
        .scrollDismissesKeyboard(.immediately)
        .accessibilityIdentifier("mail.list")
    }

    @ViewBuilder private var banners: some View {
        if store.isOffline {
            let saved = store.savedAt.map { "Mail saved at \(JarvisMailFormat.clock($0))." } ?? "No saved mail."
            JarvisStatusBanner(systemImage: "wifi.slash", title: "Offline.",
                               message: saved + " Changes need a connection.")
                .padding(.horizontal, theme.spacing.large)
                .padding(.bottom, theme.spacing.small)
        } else if let error = store.listError, !store.isLoading {
            JarvisStatusBanner(systemImage: "exclamationmark.circle", title: error, isBad: true,
                               actionTitle: "Try again", action: retry)
                .padding(.horizontal, theme.spacing.large)
                .padding(.bottom, theme.spacing.small)
        }
    }

    @ViewBuilder private func content(_ visible: [JarvisMailRow]) -> some View {
        switch store.phase {
        case .reconnect:
            JarvisFailureNotice(title: "Google needs you to sign in again",
                                message: "Mail stays paused until the connection is renewed. Nothing was lost.",
                                actionTitle: "Check again", action: retry)
        case .notConnected:
            JarvisFailureNotice(title: "Mail is not connected for this account",
                                message: "Jarvis has no mail connection to show here.",
                                actionTitle: "Check again", action: retry)
        case .failed(let message):
            JarvisFailureNotice(title: "Mail could not be loaded", message: message,
                                actionTitle: "Try again", action: retry)
        case .idle:
            skeleton
        case .loading, .ready:
            if visible.isEmpty && store.isLoading {
                skeleton
            } else if visible.isEmpty {
                JarvisEmptyState(title: JarvisMailFormat.emptyText(
                    place: store.place, filter: store.filter, isSearch: store.query?.isEmpty == false,
                    labels: store.labels
                ), symbol: "envelope.open")
                .padding(.top, JarvisMailAreaMetrics.emptyTop)
            } else {
                rows(visible)
            }
        }
    }

    @ViewBuilder private func rows(_ visible: [JarvisMailRow]) -> some View {
        ForEach(visible) { row in
            rowView(row, showsDivider: row.id != visible.first?.id)
                .transition(.move(edge: .top).combined(with: .opacity))
        }
        if store.canLoadMore {
            JarvisProgressIndicator(controlSize: .small)
                .padding(theme.spacing.large)
                .onAppear { Task { await store.loadMore() } }
        }
        if store.isPartialSearch {
            footnote("Older mail may not be included yet.")
        }
        if let hint = JarvisMailFormat.hint(place: store.place, filter: store.filter) {
            footnote(hint)
        }
    }

    private func footnote(_ text: String) -> some View {
        Text(text)
            .jarvisType(.micro)
            .foregroundStyle(design.palette.inkFaint)
            .multilineTextAlignment(.center)
            .padding(theme.spacing.large)
    }

    private var skeleton: some View {
        VStack(alignment: .leading, spacing: 0) {
            ForEach(0..<JarvisMailAreaMetrics.skeletonRows, id: \.self) { _ in
                VStack(alignment: .leading, spacing: theme.spacing.small) {
                    JarvisSkeletonLine(width: JarvisMailAreaMetrics.skeletonShort)
                    JarvisSkeletonLine(width: JarvisMailAreaMetrics.skeletonLong)
                    JarvisSkeletonLine()
                }
                .padding(.vertical, theme.spacing.listRowVertical)
                .padding(.leading, JarvisMailRowMetrics.dotColumn)
                .padding(.trailing, JarvisMailRowMetrics.trailing)
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Loading mail")
    }

    private func retry() {
        Task {
            if store.isConnected { await store.reload() } else { await store.connect() }
        }
    }

    // MARK: Rows

    private func rowView(_ row: JarvisMailRow, showsDivider: Bool) -> some View {
        let time = JarvisMailFormat.listTime(row.date)
        let isSelecting = store.selection != nil
        let isSelected = store.selection?.contains(row.id) == true
        return JarvisMailRowView(row: row, time: time, tag: tag(row), isSelecting: isSelecting,
                                 isSelected: isSelected, showsDivider: showsDivider)
            .onTapGesture { tap(row) }
            .jarvisSwipeThrough(
                isEnabled: !isSelecting && row.draftId == nil,
                offset: { CGFloat(JarvisMailSwipe.offset(translation: Double($0), isOffline: store.isOffline)) },
                stage: { stage(row, offset: Double($0)) },
                release: { release(row, offset: Double($0), velocity: Double($1)) }
            )
            .contextMenu { menu(row) }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(JarvisMailFormat.rowLabel(row, time: time))
            .accessibilityAddTraits(isSelected ? [.isButton, .isSelected] : .isButton)
            .accessibilityAction { tap(row) }
            .accessibilityActions {
                if !isSelecting && row.draftId == nil { accessibleActions(row) }
            }
            .accessibilityIdentifier("mail.row." + row.threadId)
    }

    private func tag(_ row: JarvisMailRow) -> String? {
        guard store.place == .folder(.inbox) else { return nil }
        return store.labels.first { row.labelIds.contains($0.id) }?.name
    }

    private func tap(_ row: JarvisMailRow) {
        if store.selection != nil {
            store.toggleSelection(row.id)
        } else if let draftId = row.draftId {
            store.openDraft(draftId)
        } else {
            store.open(row)
        }
    }

    private func stage(_ row: JarvisMailRow, offset: Double) -> JarvisSwipeStage? {
        guard offset != 0 else { return nil }
        let armed = JarvisMailSwipe.armed(offset: offset, row: row, isOffline: store.isOffline)
        if offset > 0 {
            let move = JarvisMailSwipe.leading(row)
            return JarvisSwipeStage(title: move.title, systemImage: move.symbolName,
                                    tone: armed == .leading ? .accent : .plain)
        }
        let move = armed == .long ? JarvisMailSwipe.long(row) : JarvisMailSwipe.short(row)
        let tone: JarvisSwipeStage.Tone = switch armed {
        case .long: .critical
        case .short: .ink
        default: .plain
        }
        return JarvisSwipeStage(title: move.title, systemImage: move.symbolName, tone: tone,
                                isStretched: armed == .long)
    }

    private func release(_ row: JarvisMailRow, offset: Double, velocity: Double) -> JarvisSwipeRelease {
        if store.isOffline {
            // Offline the row barely moves; a clear attempt says why.
            guard abs(offset) > 8 else { return .stay }
            return .perform { store.perform(JarvisMailSwipe.short(row).action, on: [row.id]) }
        }
        guard let move = JarvisMailSwipe.released(offset: offset, velocity: velocity, row: row) else { return .stay }
        let act = { _ = store.perform(move.action, on: [row.id]) }
        return move == .read || move == .unread ? .perform(act) : .flyOut(act)
    }

    @ViewBuilder private func accessibleActions(_ row: JarvisMailRow) -> some View {
        let short = JarvisMailSwipe.short(row)
        let long = JarvisMailSwipe.long(row)
        Button(short.spokenTitle) { store.perform(short.action, on: [row.id]) }
        if long != short {
            Button(long.spokenTitle) { store.perform(long.action, on: [row.id]) }
        }
        Button(JarvisMailSwipe.leading(row).spokenTitle) { store.toggleRead([row.id]) }
        Button(row.isStarred ? "Remove star" : "Star") { store.toggleStar([row.id]) }
    }

    @ViewBuilder private func menu(_ row: JarvisMailRow) -> some View {
        if let draftId = row.draftId {
            Button("Open draft", systemImage: "pencil") { store.openDraft(draftId) }
        } else {
            Button("Reply", systemImage: "arrowshape.turn.up.left") { Task { await store.reply(.reply, row: row) } }
            Button("Forward", systemImage: "arrowshape.turn.up.right") {
                Task { await store.reply(.forward, row: row) }
            }
            Button(row.isUnread ? "Mark as read" : "Mark as unread",
                   systemImage: row.isUnread ? "envelope.open" : "envelope") { store.toggleRead([row.id]) }
            Button(row.isStarred ? "Remove star" : "Star", systemImage: "star") { store.toggleStar([row.id]) }
            Menu("Label", systemImage: "tag") { labelButtons([row.id]) }
            Button("Report spam", systemImage: "xmark.octagon") { store.perform(.spam, on: [row.id]) }
            Divider()
            Button("Select", systemImage: "checklist") { store.beginSelecting(row.id) }
            if !row.labelIds.contains("TRASH") {
                Button("Move to Trash", systemImage: "trash", role: .destructive) {
                    store.perform(.trash, on: [row.id])
                }
            }
        }
    }

    @ViewBuilder private func labelButtons(_ ids: [String]) -> some View {
        if store.labels.isEmpty {
            Button("No labels in Gmail") {}.disabled(true)
        }
        ForEach(store.labels) { label in
            let has = ids.allSatisfy { id in
                (store.rows.first { $0.id == id } ?? store.conversation?.row)?.labelIds.contains(label.id) == true
            }
            Button(label.name, systemImage: has ? "checkmark" : "tag") { store.toggleLabel(label.id, ids) }
        }
    }

    // MARK: Dock

    private var dock: some View {
        VStack(spacing: theme.spacing.small) {
            if let notice = store.sendNotice { toast(notice, dismiss: store.dismissSendNotice) }
            if let notice = store.notice { toast(notice, dismiss: store.dismissNotice) }
            bar
        }
        .padding(.bottom, theme.spacing.small)
        .jarvisMotion(.base, value: store.notice?.id)
        .jarvisMotion(.base, value: store.sendNotice?.id)
    }

    private func toast(_ notice: JarvisMailNotice, dismiss: @escaping (UUID) -> Void) -> some View {
        let action: (() -> Void)? = notice.action == nil ? nil : { Task { await store.performNoticeAction(notice) } }
        return JarvisToast(text: notice.text, actionTitle: notice.actionTitle, action: action,
                           countdown: notice.countsDown ? notice.duration : nil)
            .id(notice.id)
            .padding(.horizontal, theme.spacing.large)
            .transition(.move(edge: .bottom).combined(with: .opacity))
            .task(id: notice.id) {
                try? await Task.sleep(for: .seconds(notice.duration))
                if !Task.isCancelled { dismiss(notice.id) }
            }
    }

    private var bar: some View {
        let mode = barMode
        return HStack(spacing: 0) {
            if mode == .search {
                JarvisSearchBar(text: $searchText, placeholder: "Search mail") {
                    searchText = ""
                    Task { await store.endSearch() }
                }
                .padding(.horizontal, theme.spacing.medium)
            } else {
                JarvisFloatingBar(showsSearch: false) {
                    Group {
                        switch mode {
                        case .list, .search: listBar
                        case .select: selectionBar
                        case .message: messageBar
                        }
                    }
                    .id(mode)
                    .transition(.opacity.combined(with: .offset(y: JarvisMailAreaMetrics.barTravel)))
                }
            }
            if mode == .list || mode == .message {
                composeButton(mode)
                    .padding(.trailing, JarvisMailAreaMetrics.composeTrailing)
            }
        }
        .jarvisMotion(.base, value: mode)
    }

    private func composeButton(_ mode: BarMode) -> some View {
        let isReply = mode == .message
        return JarvisIconButton(
            title: isReply ? "Reply" : "Compose",
            systemImage: isReply ? "arrowshape.turn.up.left" : "pencil",
            identifier: "mail.compose",
            isDisabled: !store.canCompose || isReply && store.conversation?.latest == nil,
            isPrimary: true, isFloating: true, isLarge: true
        ) {
            if isReply, let latest = store.conversation?.latest {
                store.reply(.reply, to: latest)
            } else {
                store.composeNew()
            }
        }
        .contentTransition(.symbolEffect(.replace))
    }

    @ViewBuilder private var listBar: some View {
        JarvisFloatingBarButton(title: "Folders", systemImage: "tray", identifier: "mail.folders",
                                showsDisclosure: true) { showsFolders = true }
        JarvisFloatingBarSeparator()
        JarvisFloatingBarTabs(
            title: "Filter",
            items: JarvisMailStore.Filter.allCases.map {
                JarvisTabItem(tag: $0, title: $0.title, identifier: "mail.filter.\($0.rawValue)")
            },
            selection: Binding(get: { store.filter }, set: { next in Task { await store.setFilter(next) } })
        )
        JarvisFloatingBarButton(title: "Search mail", systemImage: "magnifyingglass", identifier: "mail.search") {
            searchText = ""
            store.beginSearch()
        }
    }

    @ViewBuilder private var selectionBar: some View {
        let ids = Array(store.selection ?? [])
        let none = ids.isEmpty
        JarvisFloatingBarButton(title: "Done selecting", systemImage: "xmark", identifier: "mail.select.done") {
            store.endSelecting()
        }
        Spacer(minLength: 0)
        JarvisFloatingBarButton(title: "Archive", systemImage: "archivebox", isDisabled: none) {
            store.perform(.archive, on: ids)
        }
        JarvisFloatingBarButton(title: "Mark read or unread", systemImage: "envelope.open", isDisabled: none) {
            store.toggleRead(ids)
        }
        JarvisFloatingBarButton(title: "Star", systemImage: "star", isDisabled: none) { store.toggleStar(ids) }
        JarvisFloatingBarMenu(title: "Label", systemImage: "tag") { labelButtons(ids) }
            .disabled(none)
        JarvisFloatingBarButton(title: "Report spam", systemImage: "xmark.octagon", isDisabled: none) {
            store.perform(.spam, on: ids)
        }
        JarvisFloatingBarButton(title: "Move to Trash", systemImage: "trash", isDisabled: none) {
            store.perform(.trash, on: ids)
        }
    }

    @ViewBuilder private var messageBar: some View {
        if let conversation = store.conversation {
            let row = conversation.row
            let file = JarvisMailSwipe.short(row)
            JarvisFloatingBarButton(title: "Back to the list", systemImage: "chevron.left", identifier: "mail.back") {
                store.closeConversation()
            }
            JarvisFloatingBarSeparator()
            Spacer(minLength: 0)
            JarvisFloatingBarButton(title: file.spokenTitle, systemImage: file.symbolName) { move(file.action, row) }
            Spacer(minLength: 0)
            JarvisFloatingBarButton(title: "Move to Trash", systemImage: "trash",
                                    isDisabled: row.labelIds.contains("TRASH")) { move(.trash, row) }
            Spacer(minLength: 0)
            JarvisFloatingBarButton(title: row.isUnread ? "Mark as read" : "Mark as unread",
                                    systemImage: row.isUnread ? "envelope.open" : "envelope") {
                store.toggleRead([row.id])
            }
            Spacer(minLength: 0)
            JarvisFloatingBarMenu(title: "More actions", systemImage: "ellipsis") {
                if let latest = conversation.latest {
                    Button("Reply all", systemImage: "arrowshape.turn.up.left.2") {
                        store.reply(.replyAll, to: latest)
                    }
                    Button("Forward", systemImage: "arrowshape.turn.up.right") { store.reply(.forward, to: latest) }
                }
                Button(row.isStarred ? "Remove star" : "Star", systemImage: "star") { store.toggleStar([row.id]) }
                Menu("Label", systemImage: "tag") { labelButtons([row.id]) }
                if !row.labelIds.contains("INBOX") && file.action != .inbox {
                    Button("Move to Inbox", systemImage: "tray") { move(.inbox, row) }
                }
                if !row.labelIds.contains("SPAM") {
                    Button("Report spam", systemImage: "xmark.octagon") { move(.spam, row) }
                }
            }
        }
    }

    /// A move from the conversation goes back to the list, where the row leaves and Undo waits.
    private func move(_ action: JarvisMailAction, _ row: JarvisMailRow) {
        if store.perform(action, on: [row.id]) != nil { store.closeConversation() }
    }
}

/// Whether the phone has a network path, so changes are refused at once while it has none.
enum JarvisMailReachability {
    static func updates() -> AsyncStream<Bool> {
        AsyncStream { continuation in
            let monitor = NWPathMonitor()
            monitor.pathUpdateHandler = { continuation.yield($0.status == .satisfied) }
            monitor.start(queue: .global(qos: .utility))
            continuation.onTermination = { _ in monitor.cancel() }
        }
    }
}
