import JarvisCore
import SwiftUI

private enum JarvisActivitySheetMetrics {
    static let chatSheetRowSpacing: CGFloat = 16
}

struct JarvisActivitySheet: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.jarvisTheme) private var theme
    @State private var expandedGroups = Set<String>()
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
                ScrollView {
                VStack(alignment: .leading, spacing: JarvisActivitySheetMetrics.chatSheetRowSpacing) {
                    pageHead(model.nowFeed)
                    let presentation = model.backgroundPresentation
                    if model.nowFeed == nil {
                        if !presentation.actionable.isEmpty { failedTaskSection(presentation.actionable) }
                        if !presentation.running.isEmpty { backgroundTaskSection }
                        if !presentation.quiet.isEmpty { quietFailureGroup(presentation.quiet) }
                    }
                    if let error = model.activityError, model.nowFeed == nil {
                        JarvisStateView(
                            title: copy(.activityUnavailable),
                            detail: error,
                            systemImage: "wifi.slash",
                            identifier: "activity.error",
                            action: AnyView(JarvisIconButton(
                                title: copy(.activityRetry),
                                systemImage: "arrow.clockwise",
                                identifier: "activity.retry"
                            ) { Task { await model.refreshActivity() } }
                            )
                        )
                    } else if let feed = model.nowFeed {
                        let hasActivity = model.shouldShowNowBar
                        if let error = model.activityError {
                            HStack {
                                Text(error)
                                    .font(.footnote)
                                    .foregroundStyle(JarvisStatusRole.failure.color)
                                Spacer()
                                JarvisIconButton(
                                    title: copy(.activityRetry),
                                    systemImage: "arrow.clockwise",
                                    identifier: "activity.retry"
                                ) { Task { await model.refreshActivity() } }
                            }
                        }
                        if let message = model.activityMessage {
                            Text(message)
                                .font(.footnote)
                                .foregroundStyle(JarvisTextTone.secondary.style)
                                .accessibilityAddTraits(.updatesFrequently)
                        }
                        if !feed.running.isEmpty {
                            runningSection(feed.running)
                        }
                        if !presentation.actionable.isEmpty { failedTaskSection(presentation.actionable) }
                        if !presentation.running.isEmpty { backgroundTaskSection }
                        ForEach(NowFeedActivityCategory.allCases, id: \.self) { category in
                            let items = feed.items.filter { $0.category == category }
                            if !items.isEmpty {
                                activitySection(category, items: items)
                            }
                        }
                        if !presentation.quiet.isEmpty {
                            quietFailureGroup(presentation.quiet)
                        }
                        if !hasActivity {
                            JarvisStateView(
                                title: copy(.activityEmpty),
                                systemImage: "checkmark.circle",
                                identifier: "activity.empty"
                            )
                        }
                    } else {
                        JarvisLoadingView(title: copy(.activityLoading))
                            .accessibilityIdentifier("notifications.loading")
                    }
                }
                .padding(JarvisDesignTokens.chatHorizontalInset)
            }
            .scrollIndicators(.visible)
            .accessibilityIdentifier("activity.list")
            .refreshable { await model.refreshActivity() }
            .jarvisPageHeader { header }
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

    /// Title level with the shared glass buttons, inside the content so the sheet has one background and the
    /// close button sits centred in its own circle rather than in a second toolbar capsule.
    private var header: some View {
        JarvisThemeHStack(alignment: .center, spacing: .medium) {
            Text(copy(.activityTitle))
                .font(.system(size: JarvisSwiftUITheme.baseline.typography.title, weight: .bold))
                .foregroundStyle(JarvisTextTone.primary.style)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, minHeight: JarvisSwiftUITheme.baseline.size.touchTarget, alignment: .leading)
                .accessibilityAddTraits(.isHeader)
                .accessibilityIdentifier("page.title")
            JarvisThemeHStack(spacing: .small) {
                let items = model.nowFeed?.items ?? []
                JarvisIconButton(
                    title: copy(.clearAll),
                    systemImage: "trash",
                    identifier: "activity.clearAll",
                    isDisabled: items.isEmpty || !model.dismissingActivityIDs.isEmpty
                ) { Task { await model.dismissActivities(items) } }
                .accessibilityHint(model.nowFeed == nil
                    ? copy(model.activityError == nil ? .activityLoading : .activityUnavailable)
                    : (items.isEmpty ? copy(.activityEmpty) : ""))
                JarvisIconButton(
                    title: copy(.done),
                    systemImage: "xmark",
                    identifier: "chat.notifications.done"
                ) { dismiss() }
            }
        }
        .jarvisPadding(.horizontal, .large)
        .jarvisPadding(.vertical, .small)
    }

    private func pageHead(_ feed: JarvisNowFeed?) -> some View {
        JarvisThemeVStack(alignment: .leading, spacing: .medium) {
            if let feed {
                JarvisPageHeadline(phrase: JarvisNotificationsPagePhrase.make(
                    needsYou: model.backgroundPresentation.actionable.count,
                    running: feed.running.count + model.backgroundPresentation.running.count,
                    updates: feed.items.count,
                    language: appLanguage
                ))
            }
            JarvisPageHeroCard(title: copy(.activityOverview)) {
                JarvisPageStatGrid(
                    stats: [
                        JarvisPageStat(id: "needs", value: feed.map { _ in model.backgroundPresentation.actionable.count }, label: copy(.activityNeedsYou), systemImage: "bell", tint: JarvisPalette.shared.primaryColor, isLoading: model.activityError == nil),
                        JarvisPageStat(id: "running", value: feed.map { $0.running.count + model.backgroundPresentation.running.count }, label: copy(.activityRunning), systemImage: "bolt", tint: JarvisPalette.shared.primaryColor, isLoading: model.activityError == nil),
                        JarvisPageStat(id: "updates", value: feed.map { $0.items.count }, label: copy(.activityUpdates), systemImage: "tray", isLoading: model.activityError == nil),
                    ],
                    language: appLanguage
                )
            }
            .accessibilityIdentifier("notifications.hero")
        }
    }

    private var backgroundTaskSection: some View {
        let language = appLanguage
        let tasks = model.backgroundPresentation.running
        return VStack(alignment: .leading, spacing: JarvisDesignTokens.chatMessageSpacing) {
            JarvisSectionHeadline(JarvisFactoryLocalization.string(.backgroundTask, language: language))
            JarvisRowGroup {
                ForEach(tasks) { task in
                    JarvisThemeVStack(alignment: .leading, spacing: .xSmall) {
                        Text(task.title).font(.body)
                        if let detail = task.detail { Text(detail).font(.footnote).foregroundStyle(JarvisTextTone.secondary.style) }
                    }
                    .jarvisListRow(separator: task.id != tasks.last?.id)
                }
            }
        }
    }

    private func failedTaskSection(_ tasks: [BackgroundTaskRecord]) -> some View {
        VStack(alignment: .leading, spacing: JarvisDesignTokens.chatMessageSpacing) {
            JarvisSectionHeadline(copy(.needsFailedTitle))
            JarvisRowGroup {
                ForEach(tasks) { task in failedTaskRow(task).jarvisListRow(separator: task.id != tasks.last?.id) }
            }
        }
    }

    private func quietFailureGroup(_ tasks: [BackgroundTaskRecord]) -> some View {
        DisclosureGroup {
            VStack(alignment: .leading, spacing: JarvisDesignTokens.chatMessageSpacing) {
                ForEach(tasks) { task in
                    failedTaskRow(task)
                }
            }
            .padding(.top, JarvisDesignTokens.chatMessageSpacing)
        } label: {
            JarvisThemeVStack(alignment: .leading, spacing: .xSmall) {
                Text(copy(.failedChecksTitle)).font(.headline)
                Text(String(format: copy(.failedChecksSummary), tasks.count))
                    .font(.footnote)
                    .foregroundStyle(JarvisTextTone.secondary.style)
            }
        }
        .padding(JarvisDesignTokens.chatGlassInset)
        .jarvisGlassSurface(cornerRadius: JarvisSwiftUITheme.baseline.radius.surface)
    }

    private func failedTaskRow(_ task: BackgroundTaskRecord) -> some View {
        HStack(alignment: .center, spacing: JarvisDesignTokens.chatComposerSpacing) {
            JarvisThemeVStack(alignment: .leading, spacing: .xSmall) {
                Text(task.title).font(.body)
                if let detail = task.detail {
                    Text(detail).font(.callout).foregroundStyle(JarvisTextTone.secondary.style)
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
        VStack(alignment: .leading, spacing: JarvisDesignTokens.chatMessageSpacing) {
            JarvisSectionHeadline(copy(.activityRunning))
            JarvisRowGroup {
                ForEach(tasks, id: \.id) { task in
                    taskLink(task.id, identifier: "activity.running.open.\(task.id)") {
                        JarvisThemeVStack(alignment: .leading, spacing: .xSmall) {
                            Text(task.title).font(.body.weight(.medium))
                            Text(task.activity).font(.subheadline).foregroundStyle(JarvisTextTone.secondary.style)
                            Text("\(task.project) · \(task.agent.capitalized)").font(.caption).foregroundStyle(JarvisTextTone.secondary.style)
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
        return VStack(alignment: .leading, spacing: JarvisDesignTokens.chatMessageSpacing) {
            JarvisSectionHeadline(title(for: category))
            if let group { JarvisRowGroup { groupRow(group) } }
        }
    }

    private func groupRow(_ group: NowFeedActivityGroup) -> some View {
        let busy = group.items.contains { model.dismissingActivityIDs.contains($0.id) }
        let isGroup = group.olderCount > 0
        let dismissLabel = String(format: copy(isGroup ? .clearGroupLabel : .dismissLabel),
                                  isGroup ? title(for: group.category) : group.latest.title)
        return VStack(alignment: .leading, spacing: JarvisDesignTokens.chatMessageSpacing) {
            HStack(alignment: .center, spacing: JarvisDesignTokens.chatComposerSpacing) {
                taskLink(group.latest.factoryTaskID, identifier: "activity.open.\(group.latest.id)") {
                    JarvisThemeVStack(alignment: .leading, spacing: .xSmall) {
                        Text(group.latest.title).font(.body)
                        HStack(spacing: JarvisDesignTokens.chatMessageSpacing) {
                            Text(timeString(group.latest.at))
                            if group.olderCount > 0 {
                                Text(String(format: copy(.groupMore), group.olderCount))
                            }
                        }
                        .font(.caption)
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
                    LazyVStack(alignment: .leading, spacing: JarvisDesignTokens.chatMessageSpacing) {
                        ForEach(group.items.dropFirst(), id: \.id) { item in
                            HStack(alignment: .center) {
                                taskLink(item.factoryTaskID, identifier: "activity.open.\(item.id)") {
                                    JarvisThemeVStack(alignment: .leading, spacing: .xSmall) {
                                        Text(item.title).font(.callout)
                                        Text(timeString(item.at)).font(.caption).foregroundStyle(JarvisTextTone.secondary.style)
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
                    .padding(.top, JarvisDesignTokens.chatMessageSpacing)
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
                        .font(.caption.weight(.semibold))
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
