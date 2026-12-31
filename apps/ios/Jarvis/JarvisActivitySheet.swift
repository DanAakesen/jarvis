import JarvisCore
import SwiftUI

private enum JarvisActivitySheetMetrics {
    static let titleSize: CGFloat = 20
    static let bodySize: CGFloat = 14.5
    static let noteSize: CGFloat = 12.5
}

struct JarvisActivitySheet: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.jarvisDesign) private var design
    @State private var expandedGroups = Set<String>()
    @State private var editingProposal: String?
    @State private var responses = [String: String]()
    @State private var tab: Tab = .needsYou
    @ObservedObject var model: JarvisChatModel
    let kind: ActivitySheetKind
    let onOpenTask: (String) -> Void

    private var appLanguage: JarvisAppLanguage {
        .default
    }

    private func copy(_ key: JarvisChatLocalizationKey) -> String {
        JarvisChatLocalization.string(key, language: appLanguage)
    }

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                header.jarvisTypeBoundary()
                ScrollView {
                    // Each part is its own type (#2454).
                    VStack(alignment: .leading, spacing: theme.spacing.medium) {
                        tabBar.jarvisTypeBoundary()
                        content.jarvisTypeBoundary()
                    }
                    .padding(.horizontal, theme.spacing.large)
                    .padding(.bottom, theme.spacing.large)
                }
                .scrollIndicators(.visible)
                .accessibilityIdentifier("activity.list")
                .refreshable { await model.refreshActivity() }
            }
            .jarvisAmbientBackground()
            .toolbar(.hidden, for: .navigationBar)
        }
        .task {
            await model.refreshActivity()
        }
        .onReceive(NotificationCenter.default.publisher(for: .jarvisApprovalActionCompleted)) { _ in
            Task { await model.refreshActivity() }
        }
    }

    private enum Tab: String, CaseIterable {
        case needsYou, running, updates
    }

    private static let needsYouCategories: Set<NowFeedActivityCategory> = [.attention, .credential, .alert]

    private var feedItems: [NowFeedActivityItem] { model.nowFeed?.items ?? [] }
    private var needsYouItems: [NowFeedActivityItem] {
        feedItems.filter { Self.needsYouCategories.contains($0.category) }
    }
    private var updateItems: [NowFeedActivityItem] {
        feedItems.filter { !Self.needsYouCategories.contains($0.category) }
    }
    private var confirmations: [PendingConfirmation] { model.nowFeed?.confirmations ?? [] }

    private var needsYouCount: Int { model.needsYouCount }
    private var runningCount: Int {
        (model.nowFeed?.running.count ?? 0) + model.backgroundPresentation.running.count
    }
    private var updatesCount: Int { updateItems.count + model.backgroundPresentation.quiet.count }

    /// The sheet title and its actions: Clear all (Updates tab only, update items only) and the accent Done. Items
    /// that need you, and pending approvals, are never cleared in bulk.
    private var header: some View {
        let palette = design.palette
        let items = updateItems
        return HStack(spacing: theme.spacing.small) {
            Text("Now")
                .font(JarvisFont.font(size: JarvisActivitySheetMetrics.titleSize, weight: .semibold))
                .foregroundStyle(palette.ink)
                .frame(maxWidth: .infinity, alignment: .leading)
                .accessibilityAddTraits(.isHeader)
                .accessibilityIdentifier("page.title")
            if tab == .updates {
                JarvisIconButton(
                    title: copy(.clearAll),
                    systemImage: "trash",
                    identifier: "activity.clearAll",
                    isDisabled: items.isEmpty || !model.dismissingActivityIDs.isEmpty
                ) { Task { await model.dismissActivities(items) } }
            }
            Button { dismiss() } label: {
                Text(copy(.done)).foregroundStyle(palette.accentInk)
            }
            .buttonStyle(JarvisDesignButtonStyle(.ghost))
            .accessibilityIdentifier("chat.notifications.done")
        }
        .padding(.horizontal, theme.spacing.large)
        .padding(.top, theme.spacing.small)
    }

    private var tabBar: some View {
        JarvisSegmentedBar(
            title: copy(.activityTitle),
            identifierPrefix: "activity.tab",
            items: [
                JarvisTabItem(tag: Tab.needsYou, title: "\(copy(.activityNeedsYou)) \(needsYouCount)",
                              identifier: "activity.tab.needsYou"),
                JarvisTabItem(tag: Tab.running, title: "\(copy(.activityRunning)) \(runningCount)",
                              identifier: "activity.tab.running"),
                JarvisTabItem(tag: Tab.updates, title: "\(copy(.activityUpdates)) \(updatesCount)",
                              identifier: "activity.tab.updates"),
            ],
            selection: $tab
        )
    }

    @ViewBuilder
    private var content: some View {
        let presentation = model.backgroundPresentation
        if let error = model.activityError, model.nowFeed == nil {
            JarvisFailureNotice(
                title: copy(.activityUnavailable),
                message: error,
                actionTitle: copy(.activityRetry)
            ) { Task { await model.refreshActivity() } }
            .accessibilityIdentifier("activity.error")
        } else if model.nowFeed == nil && presentation.isEmpty {
            JarvisLoadingPlaceholder(shape: .rows(4), label: copy(.activityLoading), isInset: true)
                .accessibilityIdentifier("notifications.loading")
        } else {
            if let error = model.activityError {
                JarvisFailureNotice(
                    title: copy(.activityUnavailable),
                    message: error,
                    actionTitle: copy(.activityRetry)
                ) { Task { await model.refreshActivity() } }
                .accessibilityIdentifier("activity.error")
            }
            if let message = model.activityMessage {
                Text(message)
                    .font(JarvisFont.font(size: JarvisActivitySheetMetrics.noteSize))
                    .foregroundStyle(design.palette.inkMuted)
                    .accessibilityAddTraits(.updatesFrequently)
            }
            switch tab {
            case .needsYou: needsYouContent(presentation).jarvisTypeBoundary()
            case .running: runningContent(presentation).jarvisTypeBoundary()
            case .updates: updatesContent(presentation).jarvisTypeBoundary()
            }
        }
    }

    @ViewBuilder
    private func needsYouContent(_ presentation: BackgroundTaskPresentation) -> some View {
        if needsYouCount == 0 {
            emptyState(title: "Nothing needs you.", message: "Jarvis lists it here when something does.",
                       identifier: "activity.empty")
        } else {
            ForEach(confirmations, id: \.id) { confirmation in approvalCard(confirmation) }
            ForEach(model.nowFeed?.questions ?? []) { question in questionCard(question) }
            if !presentation.actionable.isEmpty { failedTaskSection(presentation.actionable) }
            ForEach(NowFeedActivityCategory.allCases.filter { Self.needsYouCategories.contains($0) }, id: \.self) { category in
                let items = needsYouItems.filter { $0.category == category }
                if !items.isEmpty { activitySection(category, items: items) }
            }
        }
    }

    @ViewBuilder
    private func runningContent(_ presentation: BackgroundTaskPresentation) -> some View {
        if runningCount == 0 {
            emptyState(title: "Nothing is running.", message: "Work Jarvis does in the background shows here.",
                       identifier: "activity.empty")
        } else {
            if let running = model.nowFeed?.running, !running.isEmpty { runningSection(running) }
            if !presentation.running.isEmpty { backgroundTaskSection }
        }
    }

    @ViewBuilder
    private func updatesContent(_ presentation: BackgroundTaskPresentation) -> some View {
        if updatesCount == 0 {
            emptyState(title: "No updates.", message: "Releases and other finished work show here.",
                       identifier: "activity.empty")
        } else {
            ForEach(NowFeedActivityCategory.allCases.filter { !Self.needsYouCategories.contains($0) }, id: \.self) { category in
                let items = updateItems.filter { $0.category == category }
                if !items.isEmpty { activitySection(category, items: items) }
            }
            if !presentation.quiet.isEmpty { quietFailureGroup(presentation.quiet) }
        }
    }

    private func emptyState(title: String, message: String, identifier: String) -> some View {
        JarvisPanel(isFlush: true) {
            JarvisEmptyState(title: title, message: message)
        }
        .accessibilityIdentifier(identifier)
    }

    private func questionCard(_ question: JarvisNotificationQuestion) -> some View {
        let busy = model.answeringNotifications.contains(question.id)
        return JarvisPanel(title: "Question", subtitle: "Until " + timeOnlyString(question.expiresAt)) {
            Text(question.summary)
                .font(JarvisFont.font(size: JarvisActivitySheetMetrics.bodySize, weight: .medium))
                .foregroundStyle(design.palette.ink)
                .fixedSize(horizontal: false, vertical: true)
            ForEach(question.options, id: \.self) { option in
                Button(option) {
                    if let action = question.answer(option) { Task { await model.respond(action) } }
                }
                .buttonStyle(JarvisDesignButtonStyle(.standard))
                .disabled(busy || model.fixtureMode)
            }
            responseField(id: question.id, changing: false, busy: busy) { question.answer($0) }
        }
        .accessibilityIdentifier("activity.question." + question.id)
    }

    private func responseField(id: String, changing: Bool, busy: Bool,
                               action: @escaping (String) -> JarvisNotificationAction?) -> some View {
        let text = (responses[id] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let limit = changing ? 440 : 20_000
        return JarvisThemeVStack(spacing: .small) {
            JarvisField(label: changing ? "What should change?" : "Your answer",
                        text: Binding(get: { responses[id] ?? "" }, set: { responses[id] = $0 }),
                        placeholder: "Type or dictate", error: text.utf16.count > limit ? "Please shorten your response." : nil,
                        identifier: "activity.response." + id, isMultiline: true)
            HStack(spacing: theme.spacing.small) {
                if changing {
                    Button("Cancel") {
                        responses[id] = nil
                        editingProposal = nil
                    }.buttonStyle(JarvisDesignButtonStyle(.standard))
                }
                Spacer(minLength: 0)
                Button(busy ? "Sending…" : (changing ? "Request change" : "Send answer")) {
                    if let response = action(text) { Task { await model.respond(response) } }
                }
                .buttonStyle(JarvisDesignButtonStyle(.primary))
                .disabled(text.isEmpty || text.utf16.count > limit)
            }
        }
        .disabled(model.fixtureMode || busy)
    }

    /// Only a live proposal awaiting a response in its own turn can take a correction.
    private func approvalCard(_ confirmation: PendingConfirmation) -> some View {
        let palette = design.palette
        let busy = model.isResolving(confirmation)
        return JarvisPanel(
            title: approvalKindTitle(confirmation.actionKind),
            subtitle: String(format: JarvisApprovalLocalization.string(.expires, language: appLanguage),
                             locale: appLanguage.locale, arguments: [timeOnlyString(confirmation.expiresAt)])
        ) {
            Text(confirmation.summary)
                .font(JarvisFont.font(size: JarvisActivitySheetMetrics.bodySize, weight: .medium))
                .foregroundStyle(palette.ink)
                .fixedSize(horizontal: false, vertical: true)
            if editingProposal == confirmation.id, confirmation.canChange == true {
                responseField(id: confirmation.id, changing: true, busy: busy) { .change(confirmation.id, $0) }
            } else {
                approvalButtons(confirmation, busy: busy)
            }
            if model.fixtureMode {
                Text(copy(.activityFixtureApproval))
                    .font(JarvisFont.font(size: JarvisActivitySheetMetrics.noteSize))
                    .foregroundStyle(palette.inkFaint)
            }
        }
        .accessibilityIdentifier("activity.confirmation.\(confirmation.id)")
    }

    private func approvalButtons(_ confirmation: PendingConfirmation, busy: Bool) -> some View {
        JarvisThemeVStack(spacing: .small) {
            if confirmation.canChange == true {
                Button("Change it") { editingProposal = confirmation.id }
                    .buttonStyle(JarvisDesignButtonStyle(.standard))
                    .accessibilityIdentifier("activity.confirmation.change." + confirmation.id)
            }
            HStack(spacing: theme.spacing.small) {
                Spacer(minLength: 0)
                Button {
                    Task { await model.resolve(confirmation, decision: .reject) }
                } label: {
                    Text(model.isResolving(confirmation, decision: .reject)
                        ? JarvisApprovalLocalization.string(.sending, language: appLanguage)
                        : JarvisApprovalLocalization.string(.decline, language: appLanguage))
                }
                .buttonStyle(JarvisDesignButtonStyle(.standard))
                .accessibilityIdentifier("activity.confirmation.decline.\(confirmation.id)")
                Button {
                    Task { await model.resolve(confirmation, decision: .approve) }
                } label: {
                    Text(model.isResolving(confirmation, decision: .approve)
                        ? JarvisApprovalLocalization.string(.sending, language: appLanguage)
                        : JarvisApprovalLocalization.string(.approve, language: appLanguage))
                }
                .buttonStyle(JarvisDesignButtonStyle(.primary))
                .accessibilityIdentifier("activity.confirmation.approve.\(confirmation.id)")
            }
        }
        .disabled(model.fixtureMode || busy)
    }

    private func approvalKindTitle(_ kind: ConfirmationActionKind) -> String {
        switch kind {
        case .merge: "Merge"
        case .delete: "Delete"
        case .sendMail: "Send email"
        case .calendarChange: copy(.activityCalendarChange)
        case .createRepository: "Create repository"
        case .computerUse: "Computer use"
        case .spendMoney: "Spend money"
        case .modelDeployment: "Model deployment"
        case .other: "Approval"
        }
    }

    private var backgroundTaskSection: some View {
        let language = appLanguage
        let tasks = model.backgroundPresentation.running
        return JarvisThemeVStack(alignment: .leading, spacing: .small) {
            JarvisSectionHeadline(JarvisFactoryLocalization.string(.backgroundTask, language: language))
            JarvisRowGroup {
                ForEach(tasks) { task in
                    JarvisThemeVStack(alignment: .leading, spacing: .xSmall) {
                        Text(task.title).font(JarvisFont.font(.body))
                        if let detail = task.detail { Text(detail).font(JarvisFont.font(.bodySmall)).foregroundStyle(JarvisTextTone.secondary.style) }
                    }
                    .jarvisListRow(separator: task.id != tasks.last?.id)
                }
            }
        }
    }

    private func failedTaskSection(_ tasks: [BackgroundTaskRecord]) -> some View {
        JarvisThemeVStack(alignment: .leading, spacing: .small) {
            JarvisSectionHeadline(copy(.needsFailedTitle))
            JarvisRowGroup {
                ForEach(tasks) { task in failedTaskRow(task).jarvisListRow(separator: task.id != tasks.last?.id) }
            }
        }
    }

    private func quietFailureGroup(_ tasks: [BackgroundTaskRecord]) -> some View {
        DisclosureGroup {
            JarvisThemeVStack(alignment: .leading, spacing: .small) {
                ForEach(tasks) { task in
                    failedTaskRow(task)
                }
            }
            .jarvisPadding(.top, .small)
        } label: {
            JarvisThemeVStack(alignment: .leading, spacing: .xSmall) {
                Text(copy(.failedChecksTitle)).font(JarvisFont.font(.heading))
                Text(String(format: copy(.failedChecksSummary), tasks.count))
                    .font(JarvisFont.font(.bodySmall))
                    .foregroundStyle(JarvisTextTone.secondary.style)
            }
        }
        .jarvisPadding(.medium)
        .jarvisGlassSurface(cornerRadius: JarvisSwiftUITheme.baseline.radius.surface)
    }

    private func failedTaskRow(_ task: BackgroundTaskRecord) -> some View {
        HStack(alignment: .center, spacing: JarvisChatScreenMetrics.chatComposerSpacing) {
            JarvisThemeVStack(alignment: .leading, spacing: .xSmall) {
                Text(task.title).font(JarvisFont.font(.body))
                if let detail = task.detail {
                    Text(detail).font(JarvisFont.font(.bodySmall)).foregroundStyle(JarvisTextTone.secondary.style)
                }
            }
            Spacer(minLength: 0)
            JarvisLabelledButton(
                title: model.dismissingBackgroundTaskIDs.contains(task.id) ? copy(.dismissing) : copy(.dismiss),
                isDisabled: model.fixtureMode || model.dismissingBackgroundTaskIDs.contains(task.id),
                accessibilityTitle: String(format: copy(.dismissLabel), task.title)
            ) {
                Task { await model.dismissBackgroundTask(task) }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .jarvisSwipeRow(trailing: [
            .init(id: "activity.swipe.background.\(task.id)", title: copy(.dismiss), systemImage: "xmark",
                accessibilityTitle: String(format: copy(.dismissLabel), task.title)) {
                Task { await model.dismissBackgroundTask(task) }
            },
        ], isEnabled: !model.fixtureMode && !model.dismissingBackgroundTaskIDs.contains(task.id))
    }

    private func runningSection(_ tasks: [NowFeedRunningTask]) -> some View {
        JarvisThemeVStack(alignment: .leading, spacing: .small) {
            JarvisSectionHeadline(copy(.activityRunning))
            JarvisRowGroup {
                ForEach(tasks, id: \.id) { task in
                    taskLink(task.id, identifier: "activity.running.open.\(task.id)") {
                        JarvisThemeVStack(alignment: .leading, spacing: .xSmall) {
                            Text(task.title).font(JarvisFont.font(.body, weight: .medium))
                            Text(task.activity).font(JarvisFont.font(.bodySmall)).foregroundStyle(JarvisTextTone.secondary.style)
                            Text("\(task.project) · \(task.agent.capitalized)").font(JarvisFont.font(.caption)).foregroundStyle(JarvisTextTone.secondary.style)
                        }
                    }
                    .jarvisListRow(separator: task.id != tasks.last?.id)
                }
            }
        }
    }

    /// One row per category: the latest update, a count of older ones, and a disclosure for the rest. The older
    /// items load lazily so a list of 100 stays cheap, and the group can be cleared with one control.
    private func activitySection(
        _ category: NowFeedActivityCategory,
        items: [NowFeedActivityItem]
    ) -> some View {
        let group = NowFeedActivityGrouping.groups(items).first
        return JarvisThemeVStack(alignment: .leading, spacing: .small) {
            JarvisSectionHeadline(title(for: category))
            if let group { JarvisRowGroup { groupRow(group) } }
        }
    }

    private func groupRow(_ group: NowFeedActivityGroup) -> some View {
        let busy = group.items.contains { model.dismissingActivityIDs.contains($0.id) }
        let isGroup = group.olderCount > 0
        let dismissLabel = String(format: copy(isGroup ? .clearGroupLabel : .dismissLabel),
                                  isGroup ? title(for: group.category) : group.latest.title)
        return JarvisThemeVStack(alignment: .leading, spacing: .small) {
            HStack(alignment: .center, spacing: JarvisChatScreenMetrics.chatComposerSpacing) {
                taskLink(group.latest.factoryTaskID, identifier: "activity.open.\(group.latest.id)") {
                    JarvisThemeVStack(alignment: .leading, spacing: .xSmall) {
                        Text(group.latest.title).font(JarvisFont.font(.body))
                        JarvisThemeHStack(spacing: .small) {
                            Text(timeString(group.latest.at))
                            if group.olderCount > 0 {
                                Text(String(format: copy(.groupMore), group.olderCount))
                            }
                        }
                        .font(JarvisFont.font(.caption))
                        .foregroundStyle(JarvisTextTone.secondary.style)
                    }
                }
                Spacer(minLength: 0)
                if busy {
                    JarvisLoadingView()
                } else if group.olderCount > 0 {
                    JarvisIconButton(
                        title: String(format: copy(.clearGroupLabel), title(for: group.category)),
                        systemImage: "trash",
                        identifier: "activity.clear.\(group.id)"
                    ) { Task { await model.dismissActivities(group.items) } }
                } else {
                    JarvisIconButton(
                        title: String(format: copy(.dismissLabel), group.latest.title),
                        systemImage: "xmark",
                        identifier: "activity.dismiss.\(group.latest.id)"
                    ) { Task { await model.dismissActivity(group.latest) } }
                }
            }
            .jarvisSwipeRow(trailing: [
                .init(id: "activity.swipe.\(group.id)", title: isGroup ? copy(.clearGroup) : copy(.dismiss),
                    systemImage: isGroup ? "trash" : "xmark", accessibilityTitle: dismissLabel) {
                    if isGroup {
                        Task { await model.dismissActivities(group.items) }
                    } else {
                        Task { await model.dismissActivity(group.latest) }
                    }
                },
            ], isEnabled: !model.fixtureMode && !busy)
            if group.olderCount > 0 {
                JarvisRowButton(identifier: "activity.older.\(group.id)") {
                    JarvisMotion.animate(.snappy, profileScale: theme.motion.scale, reduceMotion: reduceMotion) {
                        if !expandedGroups.insert(group.id).inserted { expandedGroups.remove(group.id) }
                    }
                } content: {
                    HStack {
                        Text(String(format: copy(.groupMore), group.olderCount))
                        Spacer()
                        JarvisIcon(expandedGroups.contains(group.id) ? .chevronUp : .chevronDown)
                            .accessibilityHidden(true)
                    }
                }
                if expandedGroups.contains(group.id) {
                    LazyVStack(alignment: .leading, spacing: theme.spacing.small) {
                        ForEach(group.items.dropFirst(), id: \.id) { item in
                            HStack(alignment: .center) {
                                taskLink(item.factoryTaskID, identifier: "activity.open.\(item.id)") {
                                    JarvisThemeVStack(alignment: .leading, spacing: .xSmall) {
                                        Text(item.title).font(JarvisFont.font(.bodySmall))
                                        Text(timeString(item.at)).font(JarvisFont.font(.caption)).foregroundStyle(JarvisTextTone.secondary.style)
                                    }
                                }
                                Spacer(minLength: 0)
                                JarvisIconButton(
                                    title: String(format: copy(.dismissLabel), item.title),
                                    systemImage: "xmark",
                                    identifier: "activity.dismiss.\(item.id)",
                                    isDisabled: model.fixtureMode || model.dismissingActivityIDs.contains(item.id)
                                ) { Task { await model.dismissActivity(item) } }
                            }
                            .jarvisSwipeRow(trailing: [
                                .init(id: "activity.swipe.item.\(item.id)", title: copy(.dismiss), systemImage: "xmark",
                                    accessibilityTitle: String(format: copy(.dismissLabel), item.title)) {
                                    Task { await model.dismissActivity(item) }
                                },
                            ], isEnabled: !model.fixtureMode && !model.dismissingActivityIDs.contains(item.id))
                        }
                    }
                    .jarvisPadding(.top, .small)
                }
            }
        }
        .jarvisListRow(separator: false)
    }

    @ViewBuilder
    private func taskLink<Content: View>(
        _ taskID: String?, identifier: String, @ViewBuilder content: @escaping () -> Content
    ) -> some View {
        if let taskID {
            JarvisRowButton(identifier: identifier) { onOpenTask(taskID) } content: {
                HStack {
                    content()
                    Spacer(minLength: 0)
                    JarvisIcon(.chevronRight)
                        .font(JarvisFont.font(.caption, weight: .semibold))
                        .foregroundStyle(JarvisTextTone.secondary.style)
                        .accessibilityHidden(true)
                }
            }
        } else {
            content()
        }
    }

    private func title(for category: NowFeedActivityCategory) -> String {
        switch category {
        case .attention: copy(.activityAttention)
        case .release: copy(.activityRelease)
        case .credential: copy(.activityCredential)
        case .alert: copy(.activityAlert)
        }
    }

    private func timeOnlyString(_ value: String) -> String {
        var parser = ISO8601DateFormatter()
        let date = parser.date(from: value) ?? {
            parser.formatOptions.insert(.withFractionalSeconds)
            return parser.date(from: value)
        }()
        guard let date else { return value }
        return DateFormatter.localizedString(from: date, dateStyle: .none, timeStyle: .short)
    }

    private func timeString(_ value: String) -> String {
        var parser = ISO8601DateFormatter()
        let date = parser.date(from: value) ?? {
            parser.formatOptions.insert(.withFractionalSeconds)
            return parser.date(from: value)
        }()
        guard let date else { return value }
        return DateFormatter.localizedString(from: date, dateStyle: .short, timeStyle: .short)
    }
}
