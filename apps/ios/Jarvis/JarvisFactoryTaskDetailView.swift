import JarvisCore
import SwiftUI

private enum JarvisFactoryTaskDetailMetrics {
    static let separatorThickness: CGFloat = 1
    /// Stage symbols stay fixed inside their 30 pt status dots.
    static let stageSymbolSize: CGFloat = 12
    static let stageDotSize: CGFloat = 30
    static let stageRailThickness: CGFloat = 3
}

struct JarvisFactoryTaskDetailView: View {
    let client: JarvisFactoryClient
    let taskID: String
    let language: JarvisAppLanguage
    var liveUpdatesEnabled = true
    var showSteeringAtLaunch = false

    @State private var task: FactoryTaskRecord?
    @State private var history: FactoryTaskHistory?
    @State private var usage: [FactoryTaskUsage] = []
    @State private var delivery: FactoryDeliverySummary?
    @State private var deliveryFailed = false
    @State private var deliveryRequestActive = false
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
    @State private var busyAction: FactoryTaskControl?
    @State private var steeringPresented = false
    @State private var actionCompleted = false
    @State private var loadRequest = UUID()
    @State private var loadedTaskID: String?

    private var copy: JarvisFactoryCopy { JarvisFactoryCopy(language: language) }
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.jarvisTheme) private var theme
    private var streamIdentity: String { loadedTaskID == taskID ? "ready-\(taskID)" : "waiting-\(taskID)" }
    private var events: [FactoryTaskEvent] { history?.taskID == taskID ? history?.events ?? [] : [] }
    private var timeline: [FactoryTimelineEntry] {
        FactoryTaskTimeline.entries(events: events, taskID: taskID, language: language)
    }

    var body: some View {
        detailContent(loadedTaskID == taskID ? task : nil)
        .jarvisPageBackground()
        .navigationTitle(loadedTaskID == taskID ? task?.title ?? copy.text(.taskDetail) : copy.text(.taskDetail))
        .navigationBarTitleDisplayMode(.inline)
        .toolbar(.visible, for: .navigationBar)
        .environment(\.locale, language.locale)
        .task(id: taskID) { await loadTask() }
        .task(id: streamIdentity) { await listenForEvents() }
        .sheet(isPresented: $steeringPresented) {
            JarvisFactorySteerSheet(copy: copy) { message in
                await sendSteering(message)
            }
            .jarvisSheetChrome(detents: [.medium, .large], dragIndicator: .visible)
        }
        .sheet(isPresented: $historyPresented) {
            timelineHistory
                .environment(\.locale, language.locale)
        }
        .sheet(item: $pullRequestSheet) { sheet in
            FactoryPullRequestDetailSheet(
                title: sheet.title,
                text: pullRequestText,
                isLoading: pullRequestLoading,
                failed: pullRequestFailed,
                retry: { Task { await loadPullRequestDetails(sheet) } }
            )
            .environment(\.locale, language.locale)
            .task(id: sheet.id) { await loadPullRequestDetails(sheet) }
        }
        .confirmationDialog(
            pendingDeliveryAction?.confirmationTitle ?? "Confirm Factory action",
            isPresented: Binding(
                get: { pendingDeliveryAction != nil },
                set: { if !$0 { pendingDeliveryAction = nil } }
            ),
            titleVisibility: .visible
        ) {
            if let action = pendingDeliveryAction {
                Button(action.confirmationTitle, role: action.kind == "merge" ? .destructive : nil) {
                    Task { await performDeliveryAction(action) }
                }
            }
            Button(copy.text(.cancel), role: .cancel) { pendingDeliveryAction = nil }
        } message: {
            Text("The action applies only to the current pull request head. Refresh status if it has changed.")
        }
        .accessibilityIdentifier("factory.taskDetail")
    }

    private func factoryProgress(task: FactoryTaskRecord) -> some View {
        let stages = progressStages(for: task)
        let selected = stages.first(where: { $0.id == selectedStageID }) ??
            stages.first(where: { $0.state == "current" || $0.state == "blocked" }) ??
            stages.last(where: { $0.state == "complete" }) ?? stages.first
        return VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(delivery?.headline ?? copy.state(task.state))
                    .font(.subheadline.weight(.semibold))
                    .lineLimit(2)
                    .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 0)
                Button {
                    Task { await refreshDeliveryStatus(taskID: task.id, task: task) }
                } label: {
                    if deliveryLoading {
                        JarvisProgressIndicator(controlSize: .small)
                    } else {
                        JarvisIcon(.arrowClockwise)
                            .jarvisThemeFont(points: theme.typography.small, weight: .semibold)
                    }
                }
                .buttonStyle(.plain)
                .frame(minWidth: theme.size.touchTarget, minHeight: theme.size.touchTarget)
                .accessibilityLabel("Refresh Factory progress")
                .disabled(deliveryLoading)
            }
            if let explanation = delivery?.explanation, !explanation.isEmpty {
                Text(explanation)
                    .font(.caption)
                    .foregroundStyle(JarvisTextTone.secondary.style)
                    .fixedSize(horizontal: false, vertical: true)
            }
            GeometryReader { geometry in
                let count = max(stages.count, 1)
                let usesLargerLabels = dynamicTypeSize >= .xxxLarge
                let touchTarget = theme.size.touchTarget
                let itemWidth = usesLargerLabels ? 64 : max(touchTarget, geometry.size.width / CGFloat(count))
                let labelHeight: CGFloat = dynamicTypeSize.isAccessibilitySize ? 78 : 30
                let layoutHeight = touchTarget + labelHeight + theme.spacing.xSmall
                let railThickness = JarvisFactoryTaskDetailMetrics.stageRailThickness
                ScrollView(.horizontal, showsIndicators: false) {
                    ZStack(alignment: .top) {
                        HStack(spacing: 0) {
                            ForEach(0..<max(stages.count - 1, 0), id: \.self) { index in
                                Capsule()
                                    .fill(stages[index + 1].state == "pending"
                                        ? Color.secondary.opacity(0.24)
                                        : JarvisPalette.shared.secondaryColor.opacity(0.75))
                                    .frame(height: railThickness).frame(maxWidth: .infinity)
                            }
                        }
                        .padding(.horizontal, itemWidth / 2) // design-guard: allow numericPadding — rail inset follows resolved stage width
                        .padding(.top, ((touchTarget - railThickness) / 2).rounded())
                        HStack(spacing: 0) {
                            ForEach(stages) { stage in
                                VStack(spacing: 3) {
                                    Button {
                                        selectedStageID = stage.id
                                    } label: {
                                        ZStack {
                                            Circle().fill(stageFill(stage.state))
                                                .frame(width: JarvisFactoryTaskDetailMetrics.stageDotSize, height: JarvisFactoryTaskDetailMetrics.stageDotSize)
                                            Circle().strokeBorder(stageColor(stage.state).opacity(0.7), lineWidth: 1)
                                                .frame(width: JarvisFactoryTaskDetailMetrics.stageDotSize, height: JarvisFactoryTaskDetailMetrics.stageDotSize)
                                            Image(systemName: stageSymbol(stage.state))
                                                .jarvisThemeFont(points: JarvisFactoryTaskDetailMetrics.stageSymbolSize, weight: .bold)
                                                .foregroundStyle(stageColor(stage.state))
                                        }
                                    }
                                    .buttonStyle(.plain)
                                    .frame(width: touchTarget, height: touchTarget)
                                    .accessibilityLabel("\(stage.label), \(stage.state)")
                                    .accessibilityAddTraits(selected?.id == stage.id ? .isSelected : [])
                                    Text(stage.label)
                                        .font(.caption2.weight(stage.state == "current" ? .semibold : .regular))
                                        .foregroundStyle(stage.state == "current" ? JarvisPalette.shared.primaryColor : Color.secondary)
                                        .lineLimit(dynamicTypeSize.isAccessibilitySize ? 3 : 2)
                                        .multilineTextAlignment(.center)
                                        .fixedSize(horizontal: false, vertical: true)
                                        .frame(width: itemWidth, height: labelHeight, alignment: .top)
                                }
                                .frame(width: itemWidth)
                            }
                        }
                    }
                    .frame(width: itemWidth * CGFloat(count), height: layoutHeight)
                }
                .scrollDisabled(itemWidth * CGFloat(count) <= geometry.size.width)
            }
            .frame(height: theme.size.touchTarget + (dynamicTypeSize.isAccessibilitySize ? 78 : 30) + theme.spacing.xSmall)
            if let selected {
                factoryProgressDetail(selected)
            }
            if deliveryLoading {
                Text("Checking pull request status…")
                    .font(.caption)
                    .foregroundStyle(JarvisTextTone.secondary.style)
            } else if deliveryFailed {
                HStack(spacing: 8) {
                    Text("Live delivery status is unavailable. Showing task progress.")
                        .font(.caption)
                        .foregroundStyle(JarvisTextTone.secondary.style)
                    Button("Retry") { Task { await refreshDeliveryStatus(taskID: task.id, task: task) } }
                        .font(.caption.weight(.semibold))
                }
            }
            if deliveryActionFailed {
                Label("Action failed. Refresh status before retrying.", systemImage: "exclamationmark.triangle")
                    .font(.caption)
                    .foregroundStyle(JarvisStatusRole.failure.color)
            } else if deliveryActionCompleted {
                Label("Action completed. Refreshing status.", systemImage: "checkmark.circle")
                    .font(.caption)
                    .foregroundStyle(JarvisTextTone.secondary.style)
            }
        }
        .padding(theme.spacing.medium + theme.spacing.xxSmall)
        .jarvisDashboardSurface()
        .accessibilityIdentifier("factory.progressRail")
    }

    @ViewBuilder
    private func factoryProgressDetail(_ stage: FactoryFlowStage) -> some View {
        VStack(alignment: .leading, spacing: 7) {
            Text(stage.label)
                .font(.subheadline.weight(.semibold))
            if let detail = stage.detail, !detail.isEmpty {
                Text(detail).font(.caption).foregroundStyle(JarvisTextTone.secondary.style)
            }
            if stage.id != "pull_request", let url = stage.url, let githubURL = safeGitHubURL(url) {
                Link("Open related GitHub item", destination: githubURL)
                    .font(.caption.weight(.semibold))
            }
            if stage.id == "pull_request", let pull = delivery?.pullRequest {
                if let baseBranch = delivery?.baseBranch {
                    LabeledContent("Base branch", value: baseBranch)
                        .font(.caption)
                }
                HStack(spacing: 8) {
                    if let url = safeGitHubURL(pull.url) {
                        Link(destination: url) {
                            Label("#\(pull.number) · \(copy.text(.openPullRequest))", systemImage: "arrow.up.right.square")
                        }
                        .font(.callout.weight(.semibold))
                        .frame(minHeight: theme.size.touchTarget)
                    }
                    JarvisLabelledButton(title: "Changes", systemImage: "doc.text.magnifyingglass") {
                        openPullRequestDetails(FactoryPRDetailSheet(view: "diff", title: "Pull request changes"))
                    }
                    JarvisLabelledButton(title: "Reviews", systemImage: "text.bubble") {
                        openPullRequestDetails(FactoryPRDetailSheet(view: "reviews", title: "Pull request reviews"))
                    }
                }
            }
            if stage.id == "checks", let runs = delivery?.pullRequest?.checkRuns, !runs.isEmpty {
                ForEach(Array(runs.prefix(8).enumerated()), id: \.offset) { _, check in
                    HStack(spacing: 7) {
                        JarvisIcon(check.state == "passed" ? .checkmarkCircleFill : check.state == "failed" ? .xmarkOctagonFill : .clock)
                            .foregroundStyle(check.state == "failed" ? JarvisStatusRole.failure.color : check.state == "passed" ? JarvisPalette.shared.secondaryColor : .secondary)
                        Text(check.name).font(.caption).lineLimit(1)
                        Spacer(minLength: 4)
                        Text(check.conclusion ?? check.state).font(.caption2).foregroundStyle(JarvisTextTone.secondary.style)
                        if check.state == "failed", let runId = check.runId {
                            Button("Log") {
                                openPullRequestDetails(FactoryPRDetailSheet(view: "log", runId: runId, title: "CI log · \(check.name)"))
                            }
                            .font(.caption.weight(.semibold))
                            .frame(minWidth: theme.size.touchTarget, minHeight: theme.size.touchTarget)
                            .contentShape(Rectangle())
                            .disabled(pullRequestLoading)
                        }
                        if check.state == "failed", delivery?.canRerun == true, let runId = check.runId,
                           let sha = delivery?.pullRequest?.headSha {
                            Button("Rerun") { pendingDeliveryAction = FactoryDeliveryAction(kind: "rerun", headSha: sha, runId: runId) }
                                .font(.caption.weight(.semibold))
                                .frame(minWidth: theme.size.touchTarget, minHeight: theme.size.touchTarget)
                                .contentShape(Rectangle())
                                .disabled(deliveryActionBusy)
                        }
                    }
                }
            }
            if ["pull_request", "review", "merge_queue"].contains(stage.id), delivery?.canMerge == true,
               let sha = delivery?.pullRequest?.headSha {
                JarvisLabelledButton(
                    title: "Merge pull request",
                    systemImage: "arrow.triangle.merge",
                    isBusy: deliveryActionBusy,
                    isDisabled: deliveryActionBusy
                ) {
                    pendingDeliveryAction = FactoryDeliveryAction(kind: "merge", headSha: sha)
                }
            }
            if delivery?.rulesVerified == true {
                Label("Repository rules verified", systemImage: "checkmark.shield")
                    .font(.caption)
                    .foregroundStyle(JarvisTextTone.secondary.style)
            } else if delivery?.rulesVerified == false {
                Label("Repository rules could not be verified", systemImage: "exclamationmark.shield")
                    .font(.caption)
                    .foregroundStyle(JarvisTextTone.secondary.style)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .jarvisPadding(.top, .listRowVertical)
        .overlay(alignment: .top) { Rectangle().fill(.primary.opacity(0.1)).frame(height: JarvisFactoryTaskDetailMetrics.separatorThickness) }
        .accessibilityIdentifier("factory.progressDetail.\(stage.id)")
    }

    private var deliveryLoading: Bool { deliveryRequestActive }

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

    private func stageColor(_ state: String) -> Color {
        switch state {
        case "complete": JarvisPalette.shared.secondaryColor
        case "current": JarvisPalette.shared.primaryColor
        case "blocked": .red
        default: Color.secondary
        }
    }

    private func stageFill(_ state: String) -> Color {
        switch state {
        case "complete": JarvisPalette.shared.secondaryColor.opacity(0.16)
        case "current": JarvisPalette.shared.primaryColor.opacity(0.17)
        case "blocked": .red.opacity(0.17)
        default: Color.secondary.opacity(0.12)
        }
    }

    private func stageSymbol(_ state: String) -> String {
        switch state {
        case "complete": "checkmark"
        case "blocked": "exclamationmark"
        case "current": "circle.fill"
        default: "circle"
        }
    }

    private func refreshDeliveryStatus(taskID requestedID: String, task: FactoryTaskRecord) async {
        guard requestedID == taskID, loadedTaskID == requestedID, !deliveryRequestActive else { return }
        deliveryRequestActive = true
        deliveryActionFailed = false
        defer { deliveryRequestActive = false }
        do {
            let status = try await client.deliveryStatus(taskId: requestedID)
            guard !Task.isCancelled, taskID == requestedID, loadedTaskID == requestedID else { return }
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
            guard !Task.isCancelled, taskID == requestedID, loadedTaskID == requestedID else { return }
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
        } ?? status.canMerge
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

    @ViewBuilder
    private func detailContent(_ task: FactoryTaskRecord?) -> some View {
        let events = self.events
        let timeline = FactoryTaskTimeline.entries(events: events, taskID: taskID, language: language)
        JarvisList {
            JarvisTaskActivityNotice(language: language)
            if loadFailed {
                FactoryStateMessage(
                    title: copy.text(.actionFailed),
                    actionTitle: copy.text(.retry),
                    action: { Task { await loadTask() } }
                )
            }
            Section(copy.text(.actions)) {
                if let task {
                if JarvisFactoryPresentation.availableControls(
                    state: task.state,
                    latestSessionEndReason: task.latestSessionEndReason
                ).isEmpty {
                    if task.state == .pauseRequested {
                        Text(copy.state(task.state))
                            .foregroundStyle(JarvisTextTone.secondary.style)
                    } else {
                        Text(copy.state(task.state))
                            .foregroundStyle(JarvisTextTone.secondary.style)
                    }
                } else {
                    ForEach(
                        JarvisFactoryPresentation.availableControls(
                            state: task.state,
                            latestSessionEndReason: task.latestSessionEndReason
                        ),
                        id: \.rawValue
                    ) { action in
                        actionButton(action, task: task)
                    }
                }
                if let pullRequestURL = safeGitHubURL(task.pullRequest?.url) {
                    Link(destination: pullRequestURL) {
                        Label(copy.text(.openPullRequest), systemImage: "arrow.up.right.square")
                    }
                }
                if actionFailed {
                    Label(copy.text(.actionFailed), systemImage: "exclamationmark.triangle")
                        .foregroundStyle(JarvisStatusRole.failure.color)
                }
                if actionCompleted {
                    Label(copy.text(.actionCompleted), systemImage: "checkmark.circle")
                        .foregroundStyle(JarvisTextTone.secondary.style)
                }
                if liveUpdatesEnabled && taskConnection != .connected {
                    Label(
                        copy.text(taskConnection == .offline ? .offline :
                            taskConnection == .catchingUp ? .eventCatchingUp : .eventReconnecting),
                        systemImage: taskConnection == .offline ? "wifi.slash" : "arrow.triangle.2.circlepath"
                    )
                    .foregroundStyle(JarvisTextTone.secondary.style)
                }
                } else {
                    detailPlaceholder
                }
            }

            if let task {
                Section("Factory Progress") {
                    factoryProgress(task: task)
                }
            }

            Section(copy.text(.metadata)) {
                if let task {
                LabeledContent(copy.text(.projectLabel), value: task.projectId)
                LabeledContent(copy.text(.agentLabel), value: copy.agent(task.agent))
                LabeledContent(copy.text(.state), value: copy.state(task.state))
                if let issueNumber = task.issueNumber {
                    Text(String(format: copy.text(.issueNumber), issueNumber))
                }
                if let branch = task.branch, !branch.isEmpty {
                    LabeledContent(copy.text(.branch), value: branch)
                }
                if let pullRequest = task.pullRequest {
                    LabeledContent(copy.text(.pullRequest), value: "#\(pullRequest.number)")
                }
                if let checkConclusion = task.checkConclusion ?? task.checks {
                    LabeledContent(copy.text(.checks), value: checkLabel(checkConclusion))
                }
                if let model = task.modelOverride, !model.isEmpty {
                    LabeledContent(copy.text(.model), value: model)
                }
                if let reasoning = task.reasoningOverride, !reasoning.isEmpty {
                    LabeledContent(copy.text(.reasoning), value: reasoning)
                }
                LabeledContent(
                    copy.text(.created),
                    value: JarvisFactoryLocalization.formattedDate(task.createdAt, language: language)
                )
                if let startedAt = task.startedAt {
                    LabeledContent(
                        copy.text(.started),
                        value: JarvisFactoryLocalization.formattedDate(startedAt, language: language)
                    )
                }
                LabeledContent(copy.text(.attempts), value: task.attemptCount.formatted(.number.locale(language.locale)))
                } else {
                    ForEach([JarvisFactoryLocalizationKey.projectLabel, .agentLabel, .state, .created, .attempts], id: \.self) { key in
                        LabeledContent(copy.text(key), value: "—")
                    }
                }
            }

            Section(copy.text(.request)) {
                if let task {
                    JarvisFactoryRequestView(request: task.request, copy: copy)
                        .id(task.id)
                } else {
                    detailPlaceholder
                }
            }

            Section(copy.text(.timeline)) {
                if task != nil, history?.hasMore == true {
                    incompleteHistoryNotice
                }
                if task == nil {
                    detailPlaceholder
                } else if events.isEmpty {
                    Text(copy.text(.noEvents))
                        .foregroundStyle(JarvisTextTone.secondary.style)
                } else {
                    Text(String(format: copy.text(.timelineCount), locale: language.locale, events.count, timeline.count))
                        .font(.caption)
                        .foregroundStyle(JarvisTextTone.secondary.style)
                    if timeline.contains(where: \.needsAttention) {
                        Label(
                            String(
                                format: copy.text(.timelineAttentionCount), locale: language.locale,
                                timeline.filter(\.needsAttention).reduce(0) { $0 + $1.events.count }
                            ),
                            systemImage: "exclamationmark.triangle"
                        )
                        .accessibilityIdentifier("factory.timeline.attention")
                    }
                    ForEach(FactoryTaskTimeline.preview(timeline)) { entry in
                        FactoryTimelineRow(entry: entry, copy: copy)
                    }
                }
                if task != nil, !events.isEmpty || history?.canLoadMore == true {
                    JarvisLabelledButton(
                        title: copy.text(.timelineHistory),
                        identifier: "factory.timeline.history",
                        isFullWidth: true
                    ) { historyPresented = true }
                }
            }

            Section(copy.text(.usage)) {
                if task == nil {
                    detailPlaceholder
                } else if usage.isEmpty {
                    Text(copy.text(.noUsage))
                        .foregroundStyle(JarvisTextTone.secondary.style)
                } else {
                    ForEach(usage, id: \.stableID) { item in
                        FactoryUsageRow(item: item, copy: copy, language: language)
                    }
                }
            }

            Section(copy.text(.artifacts)) {
                if task == nil {
                    detailPlaceholder
                } else if artifactEvents.isEmpty {
                    Text(copy.text(.noArtifacts))
                        .foregroundStyle(JarvisTextTone.secondary.style)
                } else {
                    ForEach(artifactEvents) { event in
                        Label(event.summary ?? copy.text(.artifacts), systemImage: "doc")
                    }
                }
            }
        }
        .listStyle(.insetGrouped)
        .refreshable { await loadTask() }
    }

    @ViewBuilder
    private var detailPlaceholder: some View {
        if loadFailed {
            Text(copy.text(.actionFailed)).foregroundStyle(JarvisTextTone.secondary.style)
        } else {
            JarvisLoadingView(title: copy.text(.loadingTasks), size: .inline)
        }
    }

    private var incompleteHistoryNotice: some View {
        Label(copy.text(.historyIncomplete), systemImage: "clock.badge.exclamationmark")
            .font(.callout)
            .fixedSize(horizontal: false, vertical: true)
            .accessibilityIdentifier("factory.timeline.incomplete")
    }

    private var timelineHistory: some View {
        let timeline = self.timeline
        return JarvisPageScaffold(
            title: copy.text(.timeline),
            language: language,
            actions: {
                JarvisSheetCloseButton(title: copy.text(.showLess)) { historyPresented = false }
            },
            headline: { EmptyView() },
            hero: { EmptyView() }
        ) {
            LazyVStack(alignment: .leading, spacing: theme.spacing.small) {
                if history?.hasMore == true {
                    incompleteHistoryNotice
                }
                ForEach(timeline) { entry in
                    FactoryTimelineRow(entry: entry, copy: copy)
                    Divider()
                }
                if historyFailed {
                    Label(copy.text(.historyLoadFailed), systemImage: "exclamationmark.triangle")
                }
                if history?.canLoadMore == true {
                    JarvisLabelledButton(
                        title: copy.text(historyFailed ? .retry : .loadMore),
                        identifier: "factory.timeline.loadMore",
                        isBusy: loadingMoreEvents,
                        isFullWidth: true
                    ) { Task { await loadMoreEvents() } }
                } else if history?.hasMore == true {
                    Text(copy.text(.historyTruncated)).foregroundStyle(JarvisTextTone.secondary.style)
                }
            }
        }
        .accessibilityIdentifier("factory.timeline.detail")
    }

    @ViewBuilder
    private func actionButton(_ action: FactoryTaskControl, task: FactoryTaskRecord) -> some View {
        if action == .cancel {
            JarvisLabelledButton(
                title: copy.text(.cancelTask),
                systemImage: "xmark.circle",
                isDisabled: busyAction != nil,
                isFullWidth: true,
                isLeading: true,
                isDestructive: true
            ) { Task { await perform(FactoryTaskControlRequest(taskId: task.id, action: .cancel)) } }
        } else if action == .steer {
            JarvisLabelledButton(
                title: copy.text(.steer),
                systemImage: "text.bubble",
                isDisabled: busyAction != nil,
                isFullWidth: true,
                isLeading: true
            ) { steeringPresented = true }
        } else {
            JarvisLabelledButton(
                title: actionTitle(action),
                systemImage: actionSymbol(action),
                isBusy: busyAction == action,
                isDisabled: busyAction != nil,
                isFullWidth: true,
                isLeading: true
            ) {
                Task {
                    await perform(FactoryTaskControlRequest(taskId: task.id, action: action))
                }
            }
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
            steeringPresented = false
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
                steeringPresented = true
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
        while !Task.isCancelled {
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
                eventRetryCount += 1
                taskConnection = .reconnecting
            } catch {
                guard !Task.isCancelled, taskID == requestedTaskID, loadedTaskID == requestedTaskID else { return }
                eventRetryCount += 1
                taskConnection = eventRetryCount >= 3 ? .offline : .reconnecting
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

    private var artifactEvents: [FactoryTaskEvent] {
        events.filter { $0.type.localizedCaseInsensitiveContains("artifact") }
    }

    private func actionTitle(_ action: FactoryTaskControl) -> String {
        switch action {
        case .steer: copy.text(.steer)
        case .pause: copy.text(.pause)
        case .resume: copy.text(.resume)
        case .cancel: copy.text(.cancelTask)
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
        switch value.lowercased() {
        case "success", "successful", "passed", "passing", "completed": copy.text(.checksPassed)
        case "failure", "failed", "failing", "error": copy.text(.checksFailed)
        case "none": copy.text(.checksNone)
        default: copy.text(.checksPending)
        }
    }

    private func safeGitHubURL(_ value: String?) -> URL? {
        guard let value,
              let url = URL(string: value),
              url.scheme == "https",
              url.host == "github.com" else { return nil }
        return url
    }
}

private enum FactoryTaskConnection: Equatable {
    case catchingUp
    case connected
    case reconnecting
    case offline
}

private struct FactoryTimelineRow: View {
    let entry: FactoryTimelineEntry
    let copy: JarvisFactoryCopy
    @State private var expanded = false

    var body: some View {
        JarvisThemeVStack(alignment: .leading, spacing: .small) {
            DisclosureGroup(isExpanded: $expanded) {
                Text(verbatim: entry.text)
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
                DisclosureGroup(copy.text(.eventDiagnostics)) {
                    ForEach(entry.events) { event in
                        VStack(alignment: .leading) {
                            Text(verbatim: "#\(event.id) · \(event.type) · \(event.source.rawValue)")
                                .font(.caption.monospaced())
                                .textSelection(.enabled)
                            Text(timestamp(event.at))
                                .font(.caption)
                            if FactoryTaskTimeline.payloadUnavailable(event) {
                                Text(copy.text(.eventPayloadTruncated)).font(.caption)
                            }
                        }
                    }
                }
            } label: {
                Label {
                    Text(verbatim: entry.text)
                        .lineLimit(3)
                } icon: {
                    JarvisIcon(entry.needsAttention ? .exclamationmarkTriangle : .textBubble)
                }
                .font(.body)
            }
            .accessibilityIdentifier("factory.timeline.entry.\(entry.id)")
            Text(timestamp(entry.events.first?.at ?? ""))
                .font(.caption)
                .foregroundStyle(JarvisTextTone.secondary.style)
            if let last = entry.events.last, last.at != entry.events.first?.at {
                Text("– \(timestamp(last.at))")
                    .font(.caption).foregroundStyle(JarvisTextTone.secondary.style)
            }
            if entry.events.count > 1 {
                Text(String(format: copy.text(.eventCount), locale: copy.language.locale, entry.events.count))
                    .font(.caption).foregroundStyle(JarvisTextTone.secondary.style)
            }
        }
        .jarvisPadding(.vertical, .small)
    }

    private func timestamp(_ value: String) -> String {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions.insert(.withFractionalSeconds)
        let date = formatter.date(from: value) ?? ISO8601DateFormatter().date(from: value)
        return date?.formatted(
            .dateTime.year().month(.abbreviated).day().hour().minute().second().locale(copy.language.locale)
        ) ?? value
    }
}

private struct FactoryUsageRow: View {
    let item: FactoryTaskUsage
    let copy: JarvisFactoryCopy
    let language: JarvisAppLanguage

    var body: some View {
        JarvisThemeVStack(alignment: .leading, spacing: .small) {
            HStack {
                Text(sourceName)
                Spacer()
                Text(item.quantity.formatted(.number.precision(.fractionLength(0...2)).locale(language.locale)))
            }
            HStack {
                Text(metricName)
                Spacer()
                if let cost = item.costDkk {
                    Text(cost.formatted(.currency(code: "DKK").locale(language.locale)))
                }
            }
            .font(.caption)
            .foregroundStyle(JarvisTextTone.secondary.style)
            if item.estimated {
                Text(copy.text(.estimated))
                    .font(.caption)
                    .foregroundStyle(JarvisTextTone.secondary.style)
            }
        }
        .jarvisPadding(.vertical, .small)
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

private struct FactoryDeliveryAction {
    let kind: String
    let headSha: String
    var runId: Int? = nil

    var confirmationTitle: String {
        kind == "merge" ? "Merge pull request" : "Rerun failed workflow"
    }
}

private struct FactoryPullRequestDetailSheet: View {
    let title: String
    let text: String?
    let isLoading: Bool
    let failed: Bool
    let retry: () -> Void

    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            Group {
                if isLoading {
                    JarvisStateView(
                        title: "Loading pull request details…",
                        isLoading: true,
                        loadingSize: .inline,
                        loadingTitleInside: true,
                        fillsAvailableHeight: true,
                        identifier: "factory.pullRequest.loading"
                    )
                } else if failed {
                    JarvisStateView(
                        title: "Details unavailable",
                        detail: "Check the connection and try again.",
                        systemImage: "exclamationmark.triangle",
                        identifier: "factory.pullRequest.error",
                        action: AnyView(Button("Retry", action: retry).buttonStyle(.borderedProminent))
                    )
                } else if let text {
                    ScrollView {
                        Text(verbatim: text)
                            .font(.system(.caption, design: .monospaced))
                            .textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding()
                    }
                } else {
                    JarvisStateView(
                        title: "Loading pull request details…",
                        isLoading: true,
                        loadingSize: .inline,
                        loadingTitleInside: true,
                        fillsAvailableHeight: true,
                        identifier: "factory.pullRequest.loading"
                    )
                }
            }
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Done") { dismiss() }
                }
            }
        }
        .jarvisSheetChrome(detents: [.medium, .large], dragIndicator: .visible)
    }
}

private struct JarvisFactorySteerSheet: View {
    let copy: JarvisFactoryCopy
    let onSend: (String) async -> Bool

    @Environment(\.dismiss) private var dismiss
    @State private var message = ""
    @State private var sending = false
    @State private var failed = false

    var body: some View {
        NavigationStack {
            JarvisForm {
                Section {
                    TextField(copy.text(.steeringMessage), text: $message, axis: .vertical)
                        .lineLimit(JarvisFactoryMetrics.multilineMinimumLines...JarvisFactoryMetrics.multilineMaximumLines)
                        .accessibilityLabel(copy.text(.steeringMessage))
                }
                if failed {
                    Text(copy.text(.actionFailed))
                        .foregroundStyle(JarvisStatusRole.failure.color)
                }
            }
            .navigationTitle(copy.text(.steer))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                JarvisSheetToolbar(
                    confirmTitle: copy.text(.sendSteering),
                    closeTitle: copy.text(.cancel),
                    isWorking: sending,
                    isConfirmDisabled: message.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                    onConfirm: { Task { await send() } },
                    onClose: { dismiss() }
                )
            }
            .environment(\.locale, copy.language.locale)
        }
        .interactiveDismissDisabled(sending)
    }

    private func send() async {
        guard !sending else { return }
        sending = true
        failed = false
        let succeeded = await onSend(message)
        sending = false
        if succeeded {
            dismiss()
        } else {
            failed = true
        }
    }
}
