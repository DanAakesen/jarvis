import JarvisCore
import SwiftUI

/// A task opened in place on the Floor: the body of the expanded card under the row. The row, its close button
/// and the accent outline come from the area. Every action here starts only from an explicit tap.
struct JarvisFactoryTaskDetailView: View {
    let client: JarvisFactoryClient
    let taskID: String
    let language: JarvisAppLanguage
    var issueURL: URL?
    var liveUpdatesEnabled = true
    var showSteeringAtLaunch = false

    @State private var task: FactoryTaskRecord?
    @State private var history: FactoryTaskHistory?
    @State private var usage: [FactoryTaskUsage] = []
    @State private var delivery: FactoryDeliverySummary?
    @State private var deliveryFailed = false
    @State private var deliveryRequestActive = false
    @State private var deliveryRequest = UUID()
    @State private var pendingCancel = false
    @State private var selectedStageID: String?
    @State private var pullRequestSheet: FactoryPRDetailSheet?
    @State private var pullRequestText: String?
    @State private var pullRequestLoading = false
    @State private var pullRequestFailed = false
    @State private var pendingDeliveryAction: FactoryDeliveryAction?
    @State private var deliveryActionBusy = false
    @State private var deliveryActionFailed = false
    @State private var deliveryActionCompleted = false
    @State private var loadFailed = false
    @State private var actionFailed = false
    @State private var taskConnection: FactoryTaskConnection = .catchingUp
    @State private var eventRetryCount = 0
    @State private var loadingMoreEvents = false
    @State private var historyFailed = false
    @State private var historyPresented = false
    @State private var detailsPresented = false
    @State private var busyAction: FactoryTaskControl?
    @State private var steerText = ""
    @State private var steerSending = false
    @State private var actionCompleted = false
    @State private var loadRequest = UUID()
    @State private var loadedTaskID: String?
    @FocusState private var steerFocused: Bool

    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.openURL) private var openURL
    @Environment(\.scenePhase) private var scenePhase

    private var palette: JarvisDesignPalette { design.palette }
    private var copy: JarvisFactoryCopy { JarvisFactoryCopy(language: language) }
    private var streamIdentity: String { loadedTaskID == taskID ? "ready-\(taskID)" : "waiting-\(taskID)" }
    private var events: [FactoryTaskEvent] { history?.taskID == taskID ? history?.events ?? [] : [] }
    private var timeline: [FactoryTimelineEntry] {
        FactoryTaskTimeline.entries(events: events, taskID: taskID, language: language)
    }
    private var deliveryLoading: Bool { deliveryRequestActive }

    private static let stopAgentTitle = "Stop agent"

    private var isTaskFinished: Bool { task?.state == .done || task?.state == .cancelled }

    /// Merge needs the server's say-so and a task that is still in a state where merging makes sense. A cancelled or
    /// paused task never shows it, even while a refreshed status is still on its way.
    private var mergeAllowed: Bool {
        guard delivery?.canMerge == true, let state = task?.state else { return false }
        return ![.cancelled, .paused, .pauseRequested].contains(state)
    }

    var body: some View {
        detailContent(loadedTaskID == taskID ? task : nil)
            .environment(\.locale, language.locale)
            .task(id: taskID) { await loadTask() }
            .task(id: scenePhase == .background ? nil : streamIdentity) {
                guard scenePhase != .background else { return }
                if liveUpdatesEnabled, !isTaskFinished { taskConnection = .catchingUp }
                await listenForEvents()
            }
            .sheet(isPresented: $historyPresented) {
                timelineHistory.jarvisTypeBoundary()
                    .environment(\.locale, language.locale)
            }
            .sheet(isPresented: $detailsPresented) {
                detailsSheet.jarvisTypeBoundary()
                    .environment(\.locale, language.locale)
            }
            .sheet(item: $pullRequestSheet) { sheet in
                FactoryPullRequestDetailSheet(
                    title: sheet.title,
                    text: pullRequestText,
                    isLoading: pullRequestLoading,
                    failed: pullRequestFailed,
                    closeTitle: copy.text(.showLess),
                    retry: { Task { await loadPullRequestDetails(sheet) } },
                    close: { pullRequestSheet = nil }
                )
                .environment(\.locale, language.locale)
                .task(id: sheet.id) { await loadPullRequestDetails(sheet) }
            }
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("factory.taskDetail")
    }

    // MARK: - Layout

    @ViewBuilder
    private func detailContent(_ task: FactoryTaskRecord?) -> some View {
        VStack(alignment: .leading, spacing: theme.spacing.medium) {
            if loadFailed {
                JarvisFailureNotice(
                    title: "Could not load this task",
                    message: "Nothing is lost.",
                    actionTitle: copy.text(.retry)
                ) { Task { await loadTask() } }
            }
            if let task {
                loaded(task)
            } else if !loadFailed {
                placeholder
            }
        }
        .padding(.horizontal, theme.spacing.medium)
        .padding(.top, theme.spacing.small)
        .padding(.bottom, theme.spacing.medium)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var placeholder: some View {
        VStack(alignment: .leading, spacing: theme.spacing.small) {
            JarvisSkeletonLine(height: JarvisFactoryLayout.factLabel)
            JarvisSkeletonLine(height: JarvisFactoryLayout.factLabel)
            JarvisSkeletonLine(width: JarvisFactoryLayout.noteWidth, height: JarvisFactoryLayout.factLabel)
        }
        .padding(.vertical, theme.spacing.small)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(copy.text(.loadingTasks))
        .accessibilityIdentifier("factory.taskDetail.loading")
    }

    @ViewBuilder
    private func loaded(_ task: FactoryTaskRecord) -> some View {
        // Each block is its own type (#2454): as one type the task detail came close to the size that overflowed
        // the phone's main-thread stack on other pages.
        statusBlock(task).jarvisTypeBoundary()
        progressBlock(task).jarvisTypeBoundary()
        if let pull = delivery?.pullRequest {
            pullRequestBlock(task, pull: pull).jarvisTypeBoundary()
        }
        FactoryFacts(items: factItems(task))
        if let branch = task.branch, !branch.isEmpty {
            HStack(spacing: theme.spacing.small) {
                Text(copy.text(.branch)).jarvisType(.micro).foregroundStyle(palette.inkMuted)
                Text(branch)
                    .font(JarvisFont.font(size: 12, mono: true))
                    .foregroundStyle(palette.ink)
                    .lineLimit(1)
                    .truncationMode(.middle)
            }
        }
        doingNow(task).jarvisTypeBoundary()
        timelineBlock(task).jarvisTypeBoundary()
        if JarvisFactoryPresentation.availableControls(
            state: task.state, latestSessionEndReason: task.latestSessionEndReason
        ).contains(.steer) {
            steerBlock(task).jarvisTypeBoundary()
        }
        controlsRow(task).jarvisTypeBoundary()
        feedback.jarvisTypeBoundary()
    }

    // MARK: - Status and progress

    private func statusBlock(_ task: FactoryTaskRecord) -> some View {
        VStack(alignment: .leading, spacing: theme.spacing.small) {
            HStack(alignment: .center, spacing: theme.spacing.small) {
                if mergeAllowed, let pull = delivery?.pullRequest {
                    JarvisStatusMark(kind: .positive, title: delivery?.headline ?? copy.state(task.state))
                    Text(verbatim: "PR #\(pull.number) into \(delivery?.baseBranch ?? "the base branch")")
                        .font(JarvisFont.font(size: 12))
                        .foregroundStyle(palette.inkMuted)
                        .lineLimit(1)
                } else {
                    Text(delivery?.headline ?? copy.state(task.state))
                        .font(JarvisFont.font(size: 13.5, weight: .semibold))
                        .foregroundStyle(palette.ink)
                        .lineLimit(2)
                        .fixedSize(horizontal: false, vertical: true)
                }
                Spacer(minLength: 0)
                JarvisIconButton(
                    title: "Refresh Factory progress",
                    systemImage: "arrow.clockwise",
                    identifier: "factory.progress.refresh",
                    isBusy: deliveryLoading,
                    isDisabled: deliveryLoading,
                    showsBackground: false
                ) { Task { await refreshDeliveryStatus(taskID: task.id, task: task) } }
            }
            if let explanation = delivery?.explanation, !explanation.isEmpty {
                Text(explanation)
                    .font(JarvisFont.font(size: 12))
                    .foregroundStyle(palette.inkMuted)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if deliveryLoading {
                noteLine("Checking pull request status…", glyph: "clock", tint: palette.inkMuted)
            } else if deliveryFailed {
                HStack(spacing: theme.spacing.small) {
                    noteLine("Live delivery status is unavailable. Showing task progress.",
                             glyph: "exclamationmark.circle", tint: palette.critical)
                    Spacer(minLength: 0)
                    JarvisLabelledButton(title: "Retry", isCompact: true) {
                        Task { await refreshDeliveryStatus(taskID: task.id, task: task) }
                    }
                }
            }
            if liveUpdatesEnabled && taskConnection != .connected {
                noteLine(
                    copy.text(taskConnection == .offline ? .offline :
                        taskConnection == .catchingUp ? .eventCatchingUp : .eventReconnecting),
                    glyph: taskConnection == .offline ? "wifi.slash" : "arrow.triangle.2.circlepath",
                    tint: palette.inkMuted
                )
            }
        }
    }

    private func noteLine(_ text: String, glyph: String, tint: Color) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: theme.spacing.compact) {
            Image(systemName: glyph)
                .font(JarvisFont.font(size: 12, weight: .medium))
                .foregroundStyle(tint)
                .accessibilityHidden(true)
            Text(text)
                .font(JarvisFont.font(size: 12))
                .foregroundStyle(palette.inkMuted)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    private func progressBlock(_ task: FactoryTaskRecord) -> some View {
        let stages = progressStages(for: task)
        let selected = stages.first(where: { $0.id == selectedStageID }) ??
            stages.first(where: { $0.state == "current" || $0.state == "blocked" }) ??
            stages.last(where: { $0.state == "complete" }) ?? stages.first
        return VStack(alignment: .leading, spacing: theme.spacing.small) {
            FactoryStageLine(stages: stages, selectedID: selected?.id) { selectedStageID = $0 }
            if let selected {
                stageDetail(selected)
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("factory.progressRail")
    }

    @ViewBuilder
    private func stageDetail(_ stage: FactoryFlowStage) -> some View {
        let detail = stage.detail ?? ""
        let related = stage.id == "pull_request" ? nil : copy.safeGitHubURL(stage.url)
        if !detail.isEmpty || related != nil {
            VStack(alignment: .leading, spacing: theme.spacing.xSmall) {
                Text(stage.label)
                    .font(JarvisFont.font(size: 12, weight: .semibold))
                    .foregroundStyle(palette.ink)
                if !detail.isEmpty {
                    Text(detail)
                        .font(JarvisFont.font(size: 12))
                        .foregroundStyle(palette.inkMuted)
                        .fixedSize(horizontal: false, vertical: true)
                }
                if let related {
                    Button { openURL(related) } label: {
                        Text("Open related GitHub item")
                            .font(JarvisFont.font(size: 12, weight: .semibold))
                            .foregroundStyle(palette.accentInk)
                            .frame(minHeight: theme.size.touchTarget, alignment: .leading)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                }
            }
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("factory.progressDetail.\(stage.id)")
        }
    }

    // MARK: - Pull request (a task that needs the owner)

    @ViewBuilder
    private func pullRequestBlock(_ task: FactoryTaskRecord, pull: FactoryDeliverySummary.PullRequest) -> some View {
        let runs = Array(pull.checkRuns.prefix(8))
        VStack(alignment: .leading, spacing: theme.spacing.medium) {
            FactorySectionTitle(
                title: "Changes",
                trailing: "All changes",
                trailingAction: { openPullRequestDetails(FactoryPRDetailSheet(view: "diff", title: "Pull request changes")) },
                trailingIdentifier: "factory.pullRequest.changes"
            )
            if !runs.isEmpty {
                VStack(alignment: .leading, spacing: 0) {
                    FactorySectionTitle(
                        title: copy.text(.checks),
                        count: pull.checkRuns.count,
                        trailing: checksNote
                    )
                    ForEach(Array(runs.enumerated()), id: \.offset) { _, check in
                        checkRow(check)
                    }
                }
            }
            actionRow(pull: pull)
            if mergeAllowed, let sha = pull.headSha {
                Text("Merge applies to the head you see here, \(String(sha.prefix(7))). If the branch has moved, it stops and nothing is merged.")
                    .font(JarvisFont.font(size: 12))
                    .foregroundStyle(palette.inkFaint)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    private var checksNote: String {
        var parts: [String] = []
        if let checkedAt = delivery?.checkedAt { parts.append("GitHub \(JarvisFactoryTime.clock(checkedAt, language: language))") }
        if delivery?.rulesVerified == true {
            parts.append("rules verified")
        } else if delivery?.rulesVerified == false {
            parts.append("rules not verified")
        }
        return parts.joined(separator: " · ")
    }

    private func checkRow(_ check: FactoryDeliverySummary.Check) -> some View {
        let glyph = check.state == "passed" ? "checkmark.circle.fill" : check.state == "failed" ? "xmark.octagon.fill" : "clock"
        let tint = check.state == "failed" ? palette.critical : check.state == "passed" ? palette.positive : palette.inkMuted
        return HStack(spacing: theme.spacing.small) {
            Image(systemName: glyph)
                .font(JarvisFont.font(size: 13, weight: .semibold))
                .foregroundStyle(tint)
                .accessibilityHidden(true)
            Text(check.name)
                .font(JarvisFont.font(size: 13))
                .foregroundStyle(palette.ink)
                .lineLimit(1)
            Spacer(minLength: theme.spacing.xSmall)
            Text(check.conclusion ?? check.state)
                .font(JarvisFont.font(size: 12))
                .foregroundStyle(tint)
            if check.state == "failed", let runId = check.runId {
                textButton("Log", disabled: pullRequestLoading, identifier: "factory.check.log.\(runId)") {
                    openPullRequestDetails(FactoryPRDetailSheet(view: "log", runId: runId, title: "CI log · \(check.name)"))
                }
            }
            if check.state == "failed", delivery?.canRerun == true, let runId = check.runId,
               let sha = delivery?.pullRequest?.headSha {
                textButton("Run again", disabled: deliveryActionBusy, identifier: "factory.check.rerun.\(runId)") {
                    pendingDeliveryAction = FactoryDeliveryAction(kind: "rerun", headSha: sha, runId: runId)
                }
                .modifier(deliveryConfirmation { $0.kind == "rerun" && $0.runId == runId })
            }
        }
        .frame(minHeight: theme.size.touchTarget)
        .overlay(alignment: .bottom) { JarvisDivider() }
        .accessibilityElement(children: .contain)
    }

    /// The confirmation of a pull request action, put on the button that asked for it so it opens by that button. On the
    /// whole page it could open far from it (build 188).
    private func deliveryConfirmation(_ asks: @escaping (FactoryDeliveryAction) -> Bool) -> FactoryDeliveryConfirmation {
        FactoryDeliveryConfirmation(
            pending: $pendingDeliveryAction, asks: asks, cancelTitle: copy.text(.cancel),
            perform: { action in Task { await performDeliveryAction(action) } }
        )
    }

    private func textButton(_ title: String, disabled: Bool, identifier: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(title)
                .font(JarvisFont.font(size: 12, weight: .semibold))
                .foregroundStyle(disabled ? palette.inkFaint : palette.accentInk)
                .padding(.horizontal, theme.spacing.xSmall)
                .frame(minHeight: theme.size.touchTarget)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(disabled)
        .accessibilityIdentifier(identifier)
    }

    @ViewBuilder
    private func actionRow(pull: FactoryDeliverySummary.PullRequest) -> some View {
        HStack(spacing: theme.spacing.small) {
            if mergeAllowed, let sha = pull.headSha {
                JarvisLabelledButton(
                    title: "Merge",
                    systemImage: "arrow.triangle.merge",
                    identifier: "factory.merge",
                    isBusy: deliveryActionBusy,
                    isDisabled: deliveryActionBusy,
                    isEmphasised: true
                ) { pendingDeliveryAction = FactoryDeliveryAction(kind: "merge", headSha: sha) }
                .modifier(deliveryConfirmation { $0.kind == "merge" })
            }
            JarvisLabelledButton(title: "Reviews", systemImage: "text.bubble", identifier: "factory.pullRequest.reviews") {
                openPullRequestDetails(FactoryPRDetailSheet(view: "reviews", title: "Pull request reviews"))
            }
            if let url = copy.safeGitHubURL(pull.url) {
                JarvisLabelledButton(
                    title: copy.text(.openPullRequest),
                    systemImage: "arrow.up.right",
                    identifier: "factory.pullRequest.open"
                ) { openURL(url) }
            }
        }
    }

    // MARK: - Facts, doing now, timeline

    private func factItems(_ task: FactoryTaskRecord) -> [(label: String, value: String)] {
        let cost = task.usageSummary?.costDkk.map {
            $0.formatted(.currency(code: "DKK").locale(language.locale))
        } ?? "—"
        if let pull = delivery?.pullRequest {
            let runs = pull.checkRuns
            let passed = runs.filter { $0.state == "passed" }.count
            let checks = runs.isEmpty
                ? checkLabel(pull.checks ?? task.checkConclusion ?? task.checks ?? "none")
                : "\(passed) of \(runs.count)"
            return [
                (copy.text(.pullRequest), "#\(pull.number)"),
                (copy.text(.checks), checks),
                ("Open threads", "—"),
                ("Cost", cost),
            ]
        }
        let tokens = task.usageSummary.map { summary -> String in
            let total = (summary.inputTokens ?? 0) + (summary.outputTokens ?? 0)
            return total == 0 ? "—" : total.formatted(.number.notation(.compactName).locale(language.locale))
        } ?? "—"
        return [
            (copy.text(.agentLabel), copy.agent(task.agent)),
            ("Running", task.state == .running ? JarvisFactoryTime.elapsed(since: task.startedAt) ?? "—" : copy.state(task.state)),
            ("Tokens", tokens),
            ("Cost", cost),
        ]
    }

    @ViewBuilder
    private func doingNow(_ task: FactoryTaskRecord) -> some View {
        if task.state == .running, let activity = task.activity, !activity.isEmpty {
            VStack(alignment: .leading, spacing: theme.spacing.xxSmall) {
                Text("Doing now").jarvisType(.micro).foregroundStyle(palette.inkMuted)
                Text(activity)
                    .font(JarvisFont.font(size: 13, weight: .medium))
                    .foregroundStyle(palette.ink)
                    .fixedSize(horizontal: false, vertical: true)
                    .jarvisShimmer(isActive: liveUpdatesEnabled)
            }
            .accessibilityElement(children: .combine)
        }
    }

    private func timelineBlock(_ task: FactoryTaskRecord) -> some View {
        let entries = timeline
        return VStack(alignment: .leading, spacing: 0) {
            FactorySectionTitle(
                title: copy.text(.timeline),
                trailing: !events.isEmpty || history?.canLoadMore == true ? "All \(entries.count)" : nil,
                trailingAction: { historyPresented = true },
                trailingIdentifier: "factory.timeline.history"
            )
            if history?.hasMore == true {
                incompleteHistoryNotice
            }
            if events.isEmpty {
                Text(copy.text(.noEvents))
                    .font(JarvisFont.font(size: 12))
                    .foregroundStyle(palette.inkFaint)
                    .padding(.vertical, theme.spacing.small)
            } else {
                if entries.contains(where: \.needsAttention) {
                    noteLine(
                        String(
                            format: copy.text(.timelineAttentionCount), locale: language.locale,
                            entries.filter(\.needsAttention).reduce(0) { $0 + $1.events.count }
                        ),
                        glyph: "exclamationmark.triangle",
                        tint: palette.caution
                    )
                    .accessibilityIdentifier("factory.timeline.attention")
                }
                ForEach(FactoryTaskTimeline.preview(entries)) { entry in
                    FactoryTimelineRow(entry: entry, copy: copy, language: language)
                }
            }
        }
    }

    private var incompleteHistoryNotice: some View {
        noteLine(copy.text(.historyIncomplete), glyph: "clock.badge.exclamationmark", tint: palette.caution)
            .padding(.vertical, theme.spacing.xSmall)
            .accessibilityIdentifier("factory.timeline.incomplete")
    }

    // MARK: - Steering and controls

    private func steerBlock(_ task: FactoryTaskRecord) -> some View {
        let shape = RoundedRectangle(cornerRadius: theme.radius.control, style: .continuous)
        let isEmpty = steerText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        return HStack(alignment: .bottom, spacing: theme.spacing.small) {
            TextField(copy.text(.steeringMessage), text: $steerText, axis: .vertical)
                .lineLimit(1...JarvisFactoryMetrics.multilineMaximumLines)
                .font(JarvisFont.font(size: 14))
                .foregroundStyle(palette.ink)
                .focused($steerFocused)
                .padding(.horizontal, theme.spacing.medium)
                .padding(.vertical, theme.spacing.small)
                .frame(minHeight: JarvisFactoryLayout.fieldMinHeight)
                .background(palette.fillField, in: shape)
                .overlay { shape.strokeBorder(steerFocused ? palette.focus : palette.line, lineWidth: JarvisFactoryLayout.hairline) }
                .accessibilityLabel(copy.text(.steeringMessage))
                .accessibilityIdentifier("factory.steer.field")
            JarvisIconButton(
                title: copy.text(.sendSteering),
                systemImage: JarvisFactoryGlyph.send,
                identifier: "factory.steer.send",
                isBusy: steerSending,
                isDisabled: isEmpty || busyAction != nil,
                isPrimary: true
            ) { Task { await sendSteer() } }
        }
    }

    private func controlsRow(_ task: FactoryTaskRecord) -> some View {
        let controls = JarvisFactoryPresentation.availableControls(
            state: task.state, latestSessionEndReason: task.latestSessionEndReason
        )
        let menuControls = controls.filter { $0 == .resume || $0 == .recover }
        return HStack(spacing: theme.spacing.small) {
            if controls.contains(.pause) {
                JarvisLabelledButton(
                    title: copy.text(.pause),
                    systemImage: "pause",
                    identifier: "factory.pause",
                    isBusy: busyAction == .pause,
                    isDisabled: busyAction != nil
                ) { Task { await perform(FactoryTaskControlRequest(taskId: task.id, action: .pause)) } }
            }
            if controls.contains(.cancel) {
                JarvisLabelledButton(
                    title: Self.stopAgentTitle,
                    systemImage: "xmark.circle",
                    identifier: "factory.stop",
                    isBusy: busyAction == .cancel,
                    isDisabled: busyAction != nil,
                    isDestructive: true
                ) { pendingCancel = true }
                .confirmationDialog(
                    Self.stopAgentTitle,
                    isPresented: $pendingCancel,
                    titleVisibility: .visible
                ) {
                    Button(Self.stopAgentTitle, role: .destructive) {
                        Task { await perform(FactoryTaskControlRequest(taskId: task.id, action: .cancel)) }
                    }
                    Button(copy.text(.cancel), role: .cancel) { pendingCancel = false }
                } message: {
                    Text(task.state == .running
                        ? "The agent stops now and the paid run ends. The GitHub issue, pull request and branch are left as they are."
                        : "The GitHub issue, pull request and branch are left as they are.")
                }
            }
            if let issueURL {
                JarvisLabelledButton(title: "Issue", systemImage: "arrow.up.right", identifier: "factory.issue") {
                    openURL(issueURL)
                }
            }
            Spacer(minLength: 0)
            JarvisMenuButton(
                title: "More",
                systemImage: JarvisFactoryGlyph.more,
                identifier: "factory.more",
                showsBackground: false
            ) {
                ForEach(menuControls, id: \.rawValue) { action in
                    Button {
                        Task { await perform(FactoryTaskControlRequest(taskId: task.id, action: action)) }
                    } label: {
                        Label(actionTitle(action), systemImage: actionSymbol(action))
                    }
                    .disabled(busyAction != nil)
                }
                Button { detailsPresented = true } label: {
                    Label("Details", systemImage: "info.circle")
                }
            }
        }
    }

    @ViewBuilder
    private var feedback: some View {
        if actionFailed {
            JarvisFailureNotice(title: copy.text(.actionFailed), message: "Nothing was changed on the task you sent.")
        } else if actionCompleted {
            noteLine(copy.text(.actionCompleted), glyph: "checkmark.circle", tint: palette.positive)
        }
        if deliveryActionFailed {
            JarvisFailureNotice(title: "Action failed", message: "Refresh status before retrying.")
        } else if deliveryActionCompleted {
            noteLine("Action completed. Refreshing status.", glyph: "checkmark.circle", tint: palette.positive)
        }
    }

    // MARK: - Sheets

    private var timelineHistory: some View {
        let timeline = self.timeline
        return VStack(spacing: 0) {
            FactorySheetHeader(
                title: copy.text(.timeline),
                note: String(format: copy.text(.timelineCount), locale: language.locale, events.count, timeline.count),
                closeTitle: copy.text(.showLess)
            ) { historyPresented = false }
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    if history?.hasMore == true {
                        incompleteHistoryNotice
                    }
                    ForEach(timeline) { entry in
                        FactoryTimelineRow(entry: entry, copy: copy, language: language)
                    }
                    if historyFailed {
                        JarvisFailureNotice(title: copy.text(.historyLoadFailed))
                    }
                    if history?.canLoadMore == true {
                        JarvisLabelledButton(
                            title: copy.text(historyFailed ? .retry : .loadMore),
                            identifier: "factory.timeline.loadMore",
                            isBusy: loadingMoreEvents,
                            isFullWidth: true
                        ) { Task { await loadMoreEvents() } }
                        .padding(.vertical, theme.spacing.medium)
                    } else if history?.hasMore == true {
                        Text(copy.text(.historyTruncated))
                            .font(JarvisFont.font(size: 12))
                            .foregroundStyle(palette.inkMuted)
                    }
                }
                .padding(.horizontal, theme.spacing.large)
            }
            .scrollIndicators(.hidden)
        }
        .jarvisAmbientBackground()
        .jarvisSheetChrome(detents: [.medium, .large], dragIndicator: .visible)
        .accessibilityIdentifier("factory.timeline.detail")
    }

    private var detailsSheet: some View {
        VStack(spacing: 0) {
            FactorySheetHeader(
                title: copy.text(.taskDetail),
                note: task.map { "#\($0.issueNumber.map(String.init) ?? $0.id)" },
                closeTitle: copy.text(.showLess)
            ) { detailsPresented = false }
            ScrollView {
                VStack(alignment: .leading, spacing: theme.spacing.large) {
                    if let task {
                        VStack(alignment: .leading, spacing: theme.spacing.small) {
                            FactorySectionTitle(title: copy.text(.request))
                            JarvisFactoryRequestView(request: task.request, copy: copy)
                                .id(task.id)
                        }
                        VStack(alignment: .leading, spacing: 0) {
                            FactorySectionTitle(title: copy.text(.metadata))
                            ForEach(Array(metadataRows(task).enumerated()), id: \.offset) { _, row in
                                metaRow(row.label, row.value)
                            }
                        }
                    }
                    VStack(alignment: .leading, spacing: 0) {
                        FactorySectionTitle(title: copy.text(.usage))
                        if usage.isEmpty {
                            Text(copy.text(.noUsage))
                                .font(JarvisFont.font(size: 12)).foregroundStyle(palette.inkFaint)
                                .padding(.vertical, theme.spacing.small)
                        } else {
                            ForEach(usage, id: \.stableID) { item in
                                FactoryUsageRow(item: item, copy: copy, language: language)
                            }
                        }
                    }
                    VStack(alignment: .leading, spacing: 0) {
                        FactorySectionTitle(title: copy.text(.artifacts))
                        if artifactEvents.isEmpty {
                            Text(copy.text(.noArtifacts))
                                .font(JarvisFont.font(size: 12)).foregroundStyle(palette.inkFaint)
                                .padding(.vertical, theme.spacing.small)
                        } else {
                            ForEach(artifactEvents) { event in
                                metaRow(copy.text(.artifacts), event.summary ?? copy.text(.artifacts))
                            }
                        }
                    }
                }
                .padding(.horizontal, theme.spacing.large)
                .padding(.bottom, theme.spacing.large)
            }
            .scrollIndicators(.hidden)
        }
        .jarvisAmbientBackground()
        .jarvisSheetChrome(detents: [.large], dragIndicator: .visible)
        .accessibilityIdentifier("factory.taskDetail.details")
    }

    private func metadataRows(_ task: FactoryTaskRecord) -> [(label: String, value: String)] {
        var rows: [(label: String, value: String)] = [
            (copy.text(.projectLabel), task.projectId),
            (copy.text(.agentLabel), copy.agent(task.agent)),
            (copy.text(.state), copy.state(task.state)),
        ]
        if let model = task.modelOverride, !model.isEmpty { rows.append((copy.text(.model), model)) }
        if let reasoning = task.reasoningOverride, !reasoning.isEmpty { rows.append((copy.text(.reasoning), reasoning)) }
        rows.append((copy.text(.created), JarvisFactoryLocalization.formattedDate(task.createdAt, language: language)))
        if let startedAt = task.startedAt {
            rows.append((copy.text(.started), JarvisFactoryLocalization.formattedDate(startedAt, language: language)))
        }
        rows.append((copy.text(.attempts), task.attemptCount.formatted(.number.locale(language.locale))))
        return rows
    }

    private func metaRow(_ label: String, _ value: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: theme.spacing.small) {
            Text(label).font(JarvisFont.font(size: 13)).foregroundStyle(palette.inkMuted)
            Spacer(minLength: theme.spacing.small)
            Text(value)
                .font(JarvisFont.font(size: 13, weight: .medium))
                .foregroundStyle(palette.ink)
                .multilineTextAlignment(.trailing)
        }
        .padding(.vertical, theme.spacing.small)
        .overlay(alignment: .bottom) { JarvisDivider() }
        .accessibilityElement(children: .combine)
    }

    // MARK: - Stages

    private func progressStages(for task: FactoryTaskRecord) -> [FactoryFlowStage] {
        if let stages = delivery?.flowStages, !stages.isEmpty { return stages }
        let ids = ["queued", "working", "pull_request", "checks", "review", "merge_queue", "merged"]
        let labels = [
            "queued": "Queued", "working": "Working", "pull_request": "Pull request",
            "checks": "Checks", "review": "Review", "merge_queue": "Merge queue", "merged": "Merged",
        ]
        let currentID = delivery?.flowStep ?? {
            if delivery?.pullRequest?.state == "merged" || task.pullRequest?.state == "merged" { return "merged" }
            if task.pullRequest != nil {
                let checks = delivery?.pullRequest?.checks ?? task.checkConclusion ?? task.checks
                guard let checks else { return "pull_request" }
                return ["passed", "success", "successful"].contains(checks.lowercased()) ? "review" : "checks"
            }
            if task.state == .ready || task.startedAt == nil { return "queued" }
            return "working"
        }()
        var visibleCount = 3
        if currentID == "checks" { visibleCount = 4 }
        if currentID == "review" { visibleCount = 5 }
        if currentID == "merge_queue" { visibleCount = 6 }
        if currentID == "merged" { visibleCount = 4 }
        if delivery?.flowStep == nil, task.pullRequest != nil,
           let checks = delivery?.pullRequest?.checks ?? task.checkConclusion ?? task.checks {
            visibleCount = max(visibleCount, ["passed", "success", "successful"].contains(checks.lowercased()) ? 5 : 4)
        }
        let visibleIDs = currentID == "merged"
            ? ["queued", "working", "pull_request", "merged"]
            : Array(ids.prefix(visibleCount))
        let current = visibleIDs.firstIndex(of: currentID) ?? 1
        return visibleIDs.enumerated().map { index, id in
            let state: String
            if currentID == "merged" {
                state = "complete"
            } else if (task.state == .needsAttention || task.latestSessionEndReason == .crashed), index == current {
                state = "blocked"
            } else if task.state == .done, currentID == "working", index == current {
                state = "complete"
            } else if index < current {
                state = "complete"
            } else if index == current {
                state = "current"
            } else {
                state = "pending"
            }
            return FactoryFlowStage(id: id, label: labels[id] ?? id, state: state)
        }
    }

    // MARK: - Loading and actions

    private func refreshDeliveryStatus(
        taskID requestedID: String, task: FactoryTaskRecord, force: Bool = false
    ) async {
        guard requestedID == taskID, loadedTaskID == requestedID, force || !deliveryRequestActive else { return }
        let token = UUID()
        deliveryRequest = token
        deliveryRequestActive = true
        deliveryActionFailed = false
        defer { if deliveryRequest == token { deliveryRequestActive = false } }
        do {
            let status = try await client.deliveryStatus(taskId: requestedID)
            guard !Task.isCancelled, taskID == requestedID, loadedTaskID == requestedID,
                  deliveryRequest == token else { return }
            if let pending = pendingDeliveryAction {
                let headChanged = status.pullRequest?.headSha != pending.headSha
                let failedRunStillMatches = pending.runId.map { runID in
                    status.canRerun && status.pullRequest?.checkRuns.contains {
                        $0.runId == runID && $0.state == "failed"
                    } == true
                } ?? true
                if headChanged || !failedRunStillMatches {
                    pendingDeliveryAction = nil
                    deliveryActionFailed = true
                }
            }
            delivery = status
            deliveryFailed = false
            if selectedStageID == nil || !progressStages(for: task).contains(where: { $0.id == selectedStageID }) {
                selectedStageID = status.flowStages?.first(where: { $0.state == "current" || $0.state == "blocked" })?.id
                    ?? status.flowStep
            }
            await JarvisFactoryLiveActivityController.update(
                task: task,
                flowStages: JarvisFactoryLiveActivityController.activityFlowStages(
                    status, fallbackPullRequestState: task.pullRequest?.state
                ),
                activityText: status.headline,
                language: language
            )
        } catch {
            guard !Task.isCancelled, taskID == requestedID, loadedTaskID == requestedID,
                  deliveryRequest == token else { return }
            deliveryFailed = true
            await JarvisFactoryLiveActivityController.update(task: task, language: language)
        }
    }

    private func openPullRequestDetails(_ sheet: FactoryPRDetailSheet) {
        pullRequestText = nil
        pullRequestFailed = false
        pullRequestSheet = sheet
    }

    private func loadPullRequestDetails(_ sheet: FactoryPRDetailSheet) async {
        guard pullRequestSheet == sheet, !pullRequestLoading else { return }
        let requestedTaskID = taskID
        pullRequestLoading = true
        pullRequestFailed = false
        defer { pullRequestLoading = false }
        do {
            let text = try await client.pullRequestDetails(taskId: requestedTaskID, view: sheet.view, runId: sheet.runId)
            guard !Task.isCancelled, taskID == requestedTaskID, pullRequestSheet == sheet else { return }
            pullRequestText = text
        } catch {
            guard !Task.isCancelled, taskID == requestedTaskID, pullRequestSheet == sheet else { return }
            pullRequestFailed = true
        }
    }

    private func performDeliveryAction(_ action: FactoryDeliveryAction) async {
        guard !deliveryActionBusy, let status = delivery,
              status.pullRequest?.headSha == action.headSha else {
            deliveryActionFailed = true
            pendingDeliveryAction = nil
            return
        }
        let targetStillMatches = action.runId.map { runID in
            status.canRerun && status.pullRequest?.checkRuns.contains {
                $0.runId == runID && $0.state == "failed"
            } == true
        } ?? mergeAllowed
        guard targetStillMatches else {
            deliveryActionFailed = true
            pendingDeliveryAction = nil
            return
        }
        pendingDeliveryAction = nil
        let requestedTaskID = taskID
        deliveryActionBusy = true
        deliveryActionFailed = false
        deliveryActionCompleted = false
        defer { deliveryActionBusy = false }
        do {
            try await client.performDeliveryAction(
                taskId: requestedTaskID, kind: action.kind, headSha: action.headSha, runId: action.runId
            )
            guard !Task.isCancelled, taskID == requestedTaskID else { return }
            deliveryActionCompleted = true
            if let task { await refreshDeliveryStatus(taskID: requestedTaskID, task: task) }
        } catch {
            guard taskID == requestedTaskID else { return }
            deliveryActionFailed = true
        }
    }

    private func loadTask() async {
        let requestedTaskID = taskID
        let request = UUID()
        loadRequest = request
        if loadedTaskID != requestedTaskID {
            task = nil
            delivery = nil
            selectedStageID = nil
            pullRequestSheet = nil
            deliveryFailed = false
            deliveryActionFailed = false
            deliveryActionCompleted = false
            pendingDeliveryAction = nil
            pullRequestText = nil
            history = FactoryTaskHistory(taskID: requestedTaskID)
            usage = []
            historyFailed = false
            historyPresented = false
            detailsPresented = false
            steerText = ""
            actionFailed = false
            actionCompleted = false
            taskConnection = .catchingUp
            eventRetryCount = 0
        }
        loadFailed = false
        do {
            let detail = try await client.task(id: requestedTaskID)
            guard !Task.isCancelled, loadRequest == request, taskID == requestedTaskID else { return }
            let firstLoad = loadedTaskID != requestedTaskID
            task = detail.task
            loadedTaskID = requestedTaskID
            history?.mergePage(detail.events, offset: 0)
            usage = detail.usage
            await refreshDeliveryStatus(taskID: requestedTaskID, task: detail.task)
            if firstLoad && showSteeringAtLaunch {
                steerFocused = true
            }
        } catch {
            guard !Task.isCancelled, loadRequest == request, taskID == requestedTaskID else { return }
            loadFailed = true
        }
    }

    private func loadMoreEvents() async {
        guard !loadingMoreEvents, let history, history.taskID == taskID, history.canLoadMore else { return }
        let requestedTaskID = taskID
        let offset = history.nextOffset
        loadingMoreEvents = true
        historyFailed = false
        defer { loadingMoreEvents = false }
        do {
            let detail = try await client.task(id: requestedTaskID, eventLimit: 100, eventOffset: offset)
            guard !Task.isCancelled, loadedTaskID == requestedTaskID, taskID == requestedTaskID else { return }
            self.history?.mergePage(detail.events, offset: offset)
        } catch {
            guard !Task.isCancelled, loadedTaskID == requestedTaskID, taskID == requestedTaskID else { return }
            historyFailed = true
        }
    }

    private func listenForEvents() async {
        guard liveUpdatesEnabled, task != nil, loadedTaskID == taskID else { return }
        let requestedTaskID = taskID
        var retrySeconds = 1
        while !Task.isCancelled, !isTaskFinished {
            do {
                try await client.listenForTaskEventBatches(
                    taskId: requestedTaskID,
                    after: history?.streamCursor,
                    onReplayComplete: {
                        let current = await MainActor.run {
                            guard !Task.isCancelled, taskID == requestedTaskID,
                                  loadedTaskID == requestedTaskID else { return false }
                            taskConnection = .connected
                            eventRetryCount = 0
                            return true
                        }
                        if current { await refreshTaskAfterEvents(taskID: requestedTaskID) }
                    }
                ) { batch, replaying in
                    let (stateChanged, currentTask) = await MainActor.run {
                        guard !Task.isCancelled, taskID == requestedTaskID, loadedTaskID == requestedTaskID,
                              var updatedHistory = history else {
                            return (false, Optional<FactoryTaskRecord>.none)
                        }
                        var stateChanged = false
                        for event in batch {
                            let inserted = updatedHistory.receive(event)
                            stateChanged = stateChanged || (inserted && event.type == "state_changed")
                        }
                        history = updatedHistory
                        return (!replaying && stateChanged, replaying ? nil : task)
                    }
                    if let currentTask {
                        await JarvisFactoryLiveActivityController.update(
                            task: currentTask,
                            flowStages: delivery?.flowStages,
                            activityText: batch.last?.summary,
                            language: language
                        )
                    }
                    if stateChanged {
                        await refreshTaskAfterEvents(taskID: requestedTaskID)
                    }
                }
                guard !Task.isCancelled, taskID == requestedTaskID, loadedTaskID == requestedTaskID else { return }
                if isTaskFinished { taskConnection = .connected; return }
                eventRetryCount += 1
                taskConnection = .reconnecting
            } catch {
                guard !Task.isCancelled, taskID == requestedTaskID, loadedTaskID == requestedTaskID else { return }
                if isTaskFinished { return }
                eventRetryCount += 1
                taskConnection = JarvisFactoryConnectionPolicy.isNetworkFailure(error) && eventRetryCount >= 3
                    ? .offline
                    : .reconnecting
            }
            do {
                try await Task.sleep(for: .seconds(retrySeconds))
            } catch {
                return
            }
            retrySeconds = min(retrySeconds * 2, 15)
        }
    }

    private func refreshTaskAfterEvents(taskID requestedTaskID: String) async {
        let refreshRequest = loadRequest
        do {
            let detail = try await client.task(id: requestedTaskID)
            let applied = await MainActor.run {
                guard !Task.isCancelled, taskID == requestedTaskID,
                      loadedTaskID == requestedTaskID, loadRequest == refreshRequest else { return false }
                task = detail.task
                usage = detail.usage
                history?.mergePage(detail.events, offset: 0)
                return true
            }
            if applied {
                await refreshDeliveryStatus(taskID: requestedTaskID, task: detail.task)
            }
        } catch {
            await MainActor.run {
                guard !Task.isCancelled, taskID == requestedTaskID,
                      loadedTaskID == requestedTaskID, loadRequest == refreshRequest else { return }
                actionFailed = true
            }
        }
    }

    private func perform(_ request: FactoryTaskControlRequest) async {
        guard busyAction == nil, taskID == request.taskId, loadedTaskID == request.taskId else { return }
        loadRequest = UUID()
        busyAction = request.action
        actionFailed = false
        actionCompleted = false
        defer { busyAction = nil }
        do {
            let result = try await client.controlTask(request, confirm: false)
            guard !Task.isCancelled, taskID == request.taskId, loadedTaskID == request.taskId else { return }
            loadRequest = UUID()
            task = result
            actionCompleted = true
            await refreshDeliveryStatus(taskID: request.taskId, task: result, force: true)
        } catch {
            guard !Task.isCancelled, taskID == request.taskId, loadedTaskID == request.taskId else { return }
            actionFailed = true
        }
    }

    private func sendSteering(_ message: String) async -> Bool {
        guard let task, task.id == taskID, loadedTaskID == taskID else { return false }
        await perform(FactoryTaskControlRequest(taskId: task.id, action: .steer, message: message))
        return !actionFailed
    }

    /// Sends the typed message once. The text stays in the field when the send fails.
    private func sendSteer() async {
        let message = steerText
        guard !steerSending, !message.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
        steerSending = true
        defer { steerSending = false }
        if await sendSteering(message) { steerText = "" }
    }

    private var artifactEvents: [FactoryTaskEvent] {
        events.filter { $0.type.localizedCaseInsensitiveContains("artifact") }
    }

    private func actionTitle(_ action: FactoryTaskControl) -> String {
        switch action {
        case .steer: copy.text(.steer)
        case .pause: copy.text(.pause)
        case .resume: copy.text(.resume)
        case .cancel: Self.stopAgentTitle
        case .recover:
            task?.latestSessionEndReason == .idleExpired
                ? copy.text(.continueTask)
                : copy.text(.recover)
        }
    }

    private func actionSymbol(_ action: FactoryTaskControl) -> String {
        switch action {
        case .steer: "text.bubble"
        case .pause: "pause.circle"
        case .resume: "play.circle"
        case .cancel: "xmark.circle"
        case .recover: "arrow.clockwise.circle"
        }
    }

    private func checkLabel(_ value: String) -> String {
        switch FactoryChecksOutcome(value) {
        case .passed: copy.text(.checksPassed)
        case .failed: copy.text(.checksFailed)
        case .none: copy.text(.checksNone)
        case .pending: copy.text(.checksPending)
        }
    }
}

private enum FactoryTaskConnection: Equatable {
    case catchingUp
    case connected
    case reconnecting
    case offline
}

/// One timeline entry: the time, the text and, opened, the events behind it.
private struct FactoryTimelineRow: View {
    let entry: FactoryTimelineEntry
    let copy: JarvisFactoryCopy
    let language: JarvisAppLanguage
    @State private var expanded = false
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        let palette = design.palette
        let glyph = entry.needsAttention ? "exclamationmark.triangle" : "text.bubble"
        VStack(alignment: .leading, spacing: theme.spacing.xSmall) {
            Button { expanded.toggle() } label: {
                HStack(alignment: .firstTextBaseline, spacing: theme.spacing.small) {
                    Text(JarvisFactoryTime.clock(entry.events.first?.at ?? "", language: language))
                        .font(JarvisFont.font(size: 11, mono: true))
                        .foregroundStyle(palette.inkFaint)
                        .frame(width: JarvisFactoryLayout.timeColumn, alignment: .leading)
                    Image(systemName: glyph)
                        .font(JarvisFont.font(size: 12))
                        .foregroundStyle(entry.needsAttention ? palette.caution : palette.inkFaint)
                        .accessibilityHidden(true)
                    Text(verbatim: entry.text)
                        .font(JarvisFont.font(size: 13))
                        .foregroundStyle(palette.ink)
                        .multilineTextAlignment(.leading)
                        .lineLimit(expanded ? nil : 2)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                .padding(.vertical, theme.spacing.small)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityHint(copy.text(expanded ? .collapsed : .expanded))
            .accessibilityIdentifier("factory.timeline.entry.\(entry.id)")
            if expanded {
                VStack(alignment: .leading, spacing: theme.spacing.xSmall) {
                    Text(copy.text(.eventDiagnostics))
                        .font(JarvisFont.font(size: 11, weight: .semibold))
                        .foregroundStyle(palette.inkMuted)
                    ForEach(entry.events) { event in
                        VStack(alignment: .leading, spacing: theme.spacing.xxSmall) {
                            Text(verbatim: "#\(event.id) · \(event.type) · \(event.source.rawValue)")
                                .font(JarvisFont.font(size: 11, mono: true))
                                .foregroundStyle(palette.inkMuted)
                                .textSelection(.enabled)
                            Text(JarvisFactoryTime.stamp(event.at, language: language))
                                .font(JarvisFont.font(size: 11))
                                .foregroundStyle(palette.inkFaint)
                            if FactoryTaskTimeline.payloadUnavailable(event) {
                                Text(copy.text(.eventPayloadTruncated))
                                    .font(JarvisFont.font(size: 11))
                                    .foregroundStyle(palette.inkFaint)
                            }
                        }
                    }
                }
                .padding(.leading, JarvisFactoryLayout.timeColumn + theme.spacing.small)
                .padding(.bottom, theme.spacing.small)
            }
        }
        .overlay(alignment: .bottom) { JarvisDivider() }
    }
}

private struct FactoryUsageRow: View {
    let item: FactoryTaskUsage
    let copy: JarvisFactoryCopy
    let language: JarvisAppLanguage
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        let palette = design.palette
        VStack(alignment: .leading, spacing: theme.spacing.xxSmall) {
            HStack {
                Text(sourceName).font(JarvisFont.font(size: 13, weight: .medium)).foregroundStyle(palette.ink)
                Spacer()
                Text(item.quantity.formatted(.number.precision(.fractionLength(0...2)).locale(language.locale)))
                    .font(JarvisFont.font(size: 13, mono: true))
                    .foregroundStyle(palette.ink)
            }
            HStack {
                Text(metricName)
                Spacer()
                if let cost = item.costDkk {
                    Text(cost.formatted(.currency(code: "DKK").locale(language.locale)))
                }
            }
            .font(JarvisFont.font(size: 12))
            .foregroundStyle(palette.inkMuted)
            if item.estimated {
                Text(copy.text(.estimated)).font(JarvisFont.font(size: 12)).foregroundStyle(palette.inkFaint)
            }
        }
        .padding(.vertical, theme.spacing.small)
        .overlay(alignment: .bottom) { JarvisDivider() }
        .accessibilityElement(children: .combine)
    }

    private var sourceName: String {
        switch item.source {
        case .sandbox: copy.text(.sandbox)
        case .jarvisModel: copy.text(.jarvisModel)
        case .voice: copy.text(.voice)
        case .codex: copy.text(.codex)
        case .copilot: copy.text(.copilot)
        }
    }

    private var metricName: String {
        switch item.metric {
        case .minutes: copy.text(.minutes)
        case .inputTokens: copy.text(.inputTokens)
        case .outputTokens: copy.text(.outputTokens)
        case .turns: copy.text(.turns)
        case .premiumRequests: copy.text(.premiumRequests)
        }
    }
}

private struct FactoryPRDetailSheet: Identifiable, Equatable {
    let view: String
    var runId: Int? = nil
    let title: String

    var id: String { "\(view)-\(runId.map(String.init) ?? "all")" }
}

private struct FactoryDeliveryConfirmation: ViewModifier {
    @Binding var pending: FactoryDeliveryAction?
    let asks: (FactoryDeliveryAction) -> Bool
    let cancelTitle: String
    let perform: (FactoryDeliveryAction) -> Void

    func body(content: Content) -> some View {
        content.confirmationDialog(
            pending?.confirmationTitle ?? "Confirm Factory action",
            isPresented: Binding(
                get: { pending.map(asks) ?? false },
                set: { if !$0 { pending = nil } }
            ),
            titleVisibility: .visible
        ) {
            if let action = pending {
                Button(action.confirmationTitle, role: action.kind == "merge" ? .destructive : nil) { perform(action) }
            }
            Button(cancelTitle, role: .cancel) { pending = nil }
        } message: {
            Text("The action applies only to the current pull request head. Refresh status if it has changed.")
        }
    }
}

private struct FactoryDeliveryAction {
    let kind: String
    let headSha: String
    var runId: Int? = nil

    var confirmationTitle: String {
        kind == "merge" ? "Merge pull request" : "Rerun failed workflow"
    }
}

/// The text of a pull request's changes, reviews or a CI log, as plain text.
private struct FactoryPullRequestDetailSheet: View {
    let title: String
    let text: String?
    let isLoading: Bool
    let failed: Bool
    let closeTitle: String
    let retry: () -> Void
    let close: () -> Void
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        VStack(spacing: 0) {
            FactorySheetHeader(title: title, closeTitle: closeTitle, onClose: close)
            Group {
                if failed {
                    JarvisFailureNotice(
                        title: "Details unavailable",
                        message: "Check the connection and try again.",
                        actionTitle: "Retry",
                        action: retry
                    )
                    .padding(.horizontal, theme.spacing.large)
                    .accessibilityIdentifier("factory.pullRequest.error")
                } else if !isLoading, let text {
                    ScrollView {
                        Text(verbatim: text)
                            .font(JarvisFont.font(size: 12, mono: true))
                            .foregroundStyle(design.palette.ink)
                            .textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(.horizontal, theme.spacing.large)
                            .padding(.bottom, theme.spacing.large)
                    }
                    .scrollIndicators(.hidden)
                } else {
                    JarvisLoadingPlaceholder(shape: .rows(3), label: "Loading pull request details", isInset: true)
                        .accessibilityIdentifier("factory.pullRequest.loading")
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        }
        .jarvisAmbientBackground()
        .jarvisSheetChrome(detents: [.medium, .large], dragIndicator: .visible)
    }
}
