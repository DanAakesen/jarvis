import Foundation

public enum JarvisFactoryLocalizationKey: String, CaseIterable, Sendable {
    case title = "factory.title"
    case refresh = "factory.refresh"
    case refreshing = "factory.refreshing"
    case board = "factory.board"
    case needsDan = "factory.needsDan"
    case releases = "factory.releases"
    case project = "factory.project"
    case filters = "factory.filters"
    case agent = "factory.agent"
    case state = "factory.state"
    case all = "factory.all"
    case search = "factory.search"
    case searchAccessibility = "factory.searchAccessibility"
    case searchReleases = "factory.searchReleases"
    case searchReleasesAccessibility = "factory.searchReleasesAccessibility"
    case clearSearch = "factory.clearSearch"
    case cached = "factory.cached"
    case reconnecting = "factory.reconnecting"
    case offline = "factory.offline"
    case retry = "factory.retry"
    case loading = "factory.loading"
    case loadingTasks = "factory.loadingTasks"
    case loadingReleases = "factory.loadingReleases"
    case emptyProjects = "factory.emptyProjects"
    case emptyBoard = "factory.emptyBoard"
    case emptyReleases = "factory.emptyReleases"
    case noSearchResults = "factory.noSearchResults"
    case issueNumber = "factory.issueNumber"
    case blockedBy = "factory.blockedBy"
    case inProgress = "factory.inProgress"
    case inReview = "factory.inReview"
    case ready = "factory.ready"
    case backlog = "factory.backlog"
    case done = "factory.done"
    case running = "factory.running"
    case activityProgress = "factory.activityProgress"
    case liveActivitiesDisabled = "factory.liveActivitiesDisabled"
    case liveActivityUnavailable = "factory.liveActivityUnavailable"
    case liveActivityLocalOnly = "factory.liveActivityLocalOnly"
    case openSettings = "factory.openSettings"
    case waiting = "factory.waiting"
    case backgroundTask = "factory.backgroundTask"
    case open = "factory.open"
    case closed = "factory.closed"
    case pauseRequested = "factory.pauseRequested"
    case paused = "factory.paused"
    case needsAttention = "factory.needsAttention"
    case cancelled = "factory.cancelled"
    case codex = "factory.codex"
    case copilot = "factory.copilot"
    case taskDetail = "factory.taskDetail"
    case actions = "factory.actions"
    case steer = "factory.steer"
    case pause = "factory.pause"
    case resume = "factory.resume"
    case cancelTask = "factory.cancelTask"
    case recover = "factory.recover"
    case continueTask = "factory.continue"
    case openPullRequest = "factory.openPullRequest"
    case cancelConfirmationTitle = "factory.cancelConfirmationTitle"
    case cancelConfirmationMessage = "factory.cancelConfirmationMessage"
    case confirmationTitle = "factory.confirmationTitle"
    case confirm = "factory.confirm"
    case keepTask = "factory.keepTask"
    case confirmationIssueClosed = "factory.confirmation.issueClosed"
    case confirmationPullRequestMerged = "factory.confirmation.pullRequestMerged"
    case confirmationSuperseded = "factory.confirmation.superseded"
    case confirmationGeneric = "factory.confirmation.generic"
    case taskConflict = "factory.taskConflict"
    case actionFailed = "factory.actionFailed"
    case actionCompleted = "factory.actionCompleted"
    case steeringMessage = "factory.steeringMessage"
    case sendSteering = "factory.sendSteering"
    case request = "factory.request"
    case showMore = "factory.showMore"
    case showLess = "factory.showLess"
    case timelineHistory = "factory.timelineHistory"
    case timelineCount = "factory.timelineCount"
    case timelineAttentionCount = "factory.timelineAttentionCount"
    case agentUpdate = "factory.agentUpdate"
    case notifications = "factory.notifications"
    case eventCount = "factory.eventCount"
    case eventDiagnostics = "factory.eventDiagnostics"
    case historyLoadFailed = "factory.historyLoadFailed"
    case historyIncomplete = "factory.historyIncomplete"
    case eventCatchingUp = "factory.eventCatchingUp"
    case metadata = "factory.metadata"
    case timeline = "factory.timeline"
    case usage = "factory.usage"
    case disk = "factory.disk"
    case artifacts = "factory.artifacts"
    case noEvents = "factory.noEvents"
    case noUsage = "factory.noUsage"
    case noArtifacts = "factory.noArtifacts"
    case eventConnecting = "factory.eventConnecting"
    case eventReconnecting = "factory.eventReconnecting"
    case projectLabel = "factory.projectLabel"
    case focusDecisions = "factory.focus.decisions"
    case focusTests = "factory.focus.tests"
    case focusNoDecisions = "factory.focus.noDecisions"
    case focusNoTests = "factory.focus.noTests"
    case focusShowAll = "factory.focus.showAll"
    case focusUnlisted = "factory.focus.unlisted"
    case focusElsewhere = "factory.focus.elsewhere"
    case focusProjectUnavailable = "factory.focus.projectUnavailable"
    case focusProjectUnavailableMessage = "factory.focus.projectUnavailableMessage"
    case focusOtherProjects = "factory.focus.otherProjects"
    case focusSearchGitHub = "factory.focus.searchGitHub"
    case focusBroaderSearch = "factory.focus.broaderSearch"
    case agentLabel = "factory.agentLabel"
    case model = "factory.model"
    case reasoning = "factory.reasoning"
    case branch = "factory.branch"
    case pullRequest = "factory.pullRequest"
    case checks = "factory.checks"
    case prDraft = "factory.prDraft"
    case checksPending = "factory.checksPending"
    case checksNone = "factory.checksNone"
    case checksPassed = "factory.checksPassed"
    case checksFailed = "factory.checksFailed"
    case created = "factory.created"
    case started = "factory.started"
    case attempts = "factory.attempts"
    case newTask = "factory.newTask"
    case createTask = "factory.createTask"
    case titleField = "factory.titleField"
    case requestField = "factory.requestField"
    case modelOptional = "factory.modelOptional"
    case reasoningOptional = "factory.reasoningOptional"
    case defaultOption = "factory.defaultOption"
    case completionPolicy = "factory.completionPolicy"
    case deliverPullRequest = "factory.deliverPullRequest"
    case completeWithoutDeployment = "factory.completeWithoutDeployment"
    case save = "factory.save"
    case cancel = "factory.cancel"
    case taskCreated = "factory.taskCreated"
    case createFailed = "factory.createFailed"
    case policySaving = "factory.policySaving"
    case policySaveFailed = "factory.policySaveFailed"
    case commit = "factory.commit"
    case commits = "factory.commits"
    case workflowRuns = "factory.workflowRuns"
    case deployments = "factory.deployments"
    case linkedTasks = "factory.linkedTasks"
    case building = "factory.building"
    case deploying = "factory.deploying"
    case released = "factory.released"
    case failed = "factory.failed"
    case releaseCurrent = "factory.releaseCurrent"
    case releaseSuperseded = "factory.releaseSuperseded"
    case releaseUnconfirmed = "factory.releaseUnconfirmed"
    case releaseMerged = "factory.releaseMerged"
    case releaseUntitled = "factory.releaseUntitled"
    case releaseNoResult = "factory.releaseNoResult"
    case builtFrom = "factory.builtFrom"
    case queued = "factory.queued"
    case success = "factory.success"
    case failure = "factory.failure"
    case noCommits = "factory.noCommits"
    case noWorkflowRuns = "factory.noWorkflowRuns"
    case noDeployments = "factory.noDeployments"
    case noLinkedTasks = "factory.noLinkedTasks"
    case estimated = "factory.estimated"
    case minutes = "factory.minutes"
    case inputTokens = "factory.inputTokens"
    case outputTokens = "factory.outputTokens"
    case turns = "factory.turns"
    case premiumRequests = "factory.premiumRequests"
    case loadMore = "factory.loadMore"
    case eventPayload = "factory.eventPayload"
    case eventPayloadTruncated = "factory.eventPayloadTruncated"
    case voice = "factory.voice"
    case noDisk = "factory.noDisk"
    case freeDisk = "factory.freeDisk"
    case usedDisk = "factory.usedDisk"
    case totalDisk = "factory.totalDisk"
    case historyTruncated = "factory.historyTruncated"
    case sandbox = "factory.sandbox"
    case jarvisModel = "factory.jarvisModel"
    case openInGitHub = "factory.openInGitHub"
    case pipeline = "factory.pipeline"
    case tasks = "factory.tasks"
    case task = "factory.task"
    case stageTasks = "factory.stageTasks"
    case expanded = "factory.expanded"
    case collapsed = "factory.collapsed"
}

public enum JarvisFactoryLocalization {
    public static func string(_ key: JarvisFactoryLocalizationKey, language: JarvisAppLanguage) -> String {
        guard let url = Bundle.module.url(forResource: language.rawValue, withExtension: "lproj"),
              let bundle = Bundle(url: url) else {
            return key.rawValue
        }
        return bundle.localizedString(forKey: key.rawValue, value: key.rawValue, table: "JarvisFactory")
    }

    public static func formattedDate(_ value: String, language: JarvisAppLanguage) -> String {
        guard let date = date(value) else { return value }
        return date.formatted(.dateTime.year().month(.abbreviated).day().locale(language.locale))
    }

    public static func formattedDateTime(_ value: String, language: JarvisAppLanguage) -> String {
        guard let date = date(value) else { return value }
        return date.formatted(.dateTime.month(.abbreviated).day().hour().minute().locale(language.locale))
    }

    static func date(_ value: String) -> Date? {
        let formatter = ISO8601DateFormatter()
        return formatter.date(from: value) ?? {
            formatter.formatOptions.insert(.withFractionalSeconds)
            return formatter.date(from: value)
        }()
    }
}

public enum FactorySegment: String, CaseIterable, Identifiable, Sendable {
    case floor
    case board
    case tasks
    case releases

    public var id: String { rawValue }
}

/// Preserve old Needs Dan links while showing those tasks in the Board's column.
public struct FactoryNavigationTarget: Equatable, Sendable {
    public let segment: FactorySegment
    public let column: FactoryBoardColumnID?

    public init(legacySegment: String) {
        let needsColumn = ["needs", "needsDan", "needs_dan"].contains(legacySegment)
        switch legacySegment {
        case "releases": segment = .releases
        case "tasks": segment = .tasks
        case "board": segment = .board
        default: segment = needsColumn ? .board : .floor
        }
        column = needsColumn ? .needsDan : nil
    }
}

public enum FactoryTaskControl: String, CaseIterable, Codable, Sendable {
    case steer
    case pause
    case resume
    case cancel
    case recover
}

public struct FactoryTaskSubmission: Codable, Equatable, Sendable {
    public let projectId: String
    public let submissionId: String
    public let title: String
    public let request: String
    public let agent: FactoryAgent
    public let modelOverride: String?
    public let reasoningOverride: String?

    public init(
        projectId: String,
        title: String,
        request: String,
        agent: FactoryAgent,
        modelOverride: String? = nil,
        reasoningOverride: String? = nil,
        submissionId: String = UUID().uuidString.lowercased()
    ) {
        self.projectId = projectId
        self.submissionId = submissionId
        self.title = title
        self.request = request
        self.agent = agent
        self.modelOverride = modelOverride
        self.reasoningOverride = reasoningOverride
    }

    public var isValid: Bool {
        isValidFactoryID(projectId) &&
            isValidSubmissionID(submissionId) &&
            !title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty &&
            title.utf16.count <= 200 &&
            !request.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty &&
            request.utf16.count <= 50_000 &&
            (modelOverride?.utf16.count ?? 0) <= 100 &&
            (reasoningOverride?.utf16.count ?? 0) <= 32
    }
}

public struct FactoryTaskControlRequest: Equatable, Sendable {
    public let taskId: String
    public let action: FactoryTaskControl
    public let message: String?

    public init(taskId: String, action: FactoryTaskControl, message: String? = nil) {
        self.taskId = taskId
        self.action = action
        self.message = message
    }

    public var isValid: Bool {
        guard isValidFactoryID(taskId) else { return false }
        if action == .steer {
            guard let message else { return false }
            return !message.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty &&
                message.utf16.count <= 65_536
        }
        return message == nil
    }
}

public enum JarvisFactoryPresentation {
    public static let boardColumnOrder: [FactoryBoardColumnID] = [
        .needsDan, .inProgress, .inReview, .ready, .backlog, .done,
    ]

    public static func cards(
        from board: FactoryBoard,
        segment: FactorySegment,
        search: String = "",
        agent: FactoryAgent? = nil,
        state: FactoryTaskState? = nil
    ) -> [(column: FactoryBoardColumnID, card: FactoryBoardCard)] {
        let columns = segment == .releases ? [] : board.columns
        let normalizedSearch = search.trimmingCharacters(in: .whitespacesAndNewlines)
        let issueNumber = normalizedSearch.hasPrefix("#")
            ? Int(normalizedSearch.dropFirst())
            : nil
        let matched = columns
            .sorted { order(of: $0.id) < order(of: $1.id) }
            .flatMap { column in
                column.cards.compactMap { card -> (FactoryBoardColumnID, FactoryBoardCard)? in
                    if let agent {
                        let taskAgent = card.task?.agent
                        let workerAgent = FactoryAgent(rawValue: card.issue.worker?.lowercased() ?? "")
                        if taskAgent != agent && workerAgent != agent { return nil }
                    }
                    if let state, card.task?.state != state || FactoryAwaitingTest.marks(card.issue) { return nil }
                    if !normalizedSearch.isEmpty {
                        if normalizedSearch.hasPrefix("#") {
                            guard issueNumber == card.issue.number else { return nil }
                        } else if !card.issue.title.localizedCaseInsensitiveContains(normalizedSearch) {
                            return nil
                        }
                    }
                    return (column.id, card)
                }
            }
        // Tests move into Needs Dan wherever the server put them, after the decisions; the rest keeps its order.
        return matched.enumerated()
            .map { offset, row in
                let isTest = FactoryAwaitingTest.marks(row.1.issue)
                return (offset: offset, isTest: isTest, column: isTest ? .needsDan : row.0, card: row.1)
            }
            .sorted { (order(of: $0.column), $0.isTest ? 1 : 0, $0.offset) < (order(of: $1.column), $1.isTest ? 1 : 0, $1.offset) }
            .map { (column: $0.column, card: $0.card) }
    }

    public static func defaultCollapsedColumns() -> Set<FactoryBoardColumnID> {
        Set(FactoryBoardColumnID.allCases)
    }

    public static func availableControls(
        state: FactoryTaskState,
        latestSessionEndReason: FactorySessionEndReason?
    ) -> [FactoryTaskControl] {
        switch state {
        case .ready:
            return [.cancel]
        case .running:
            return [
                .steer,
                .pause,
            ] + (latestSessionEndReason == .idleExpired ? [.recover] : []) + [.cancel]
        case .paused:
            return [.resume, .cancel]
        case .needsAttention:
            let canRecover = latestSessionEndReason == .crashed || latestSessionEndReason == .idleExpired
            return (canRecover ? [.recover, .cancel] : [.cancel])
        case .pauseRequested, .done, .cancelled:
            return []
        }
    }

    /// The service says what the evidence shows, and its state always wins. A service or saved copy from before it has
    /// only a stored status, which any successful deployment sets, staging and TestFlight receipts included. So
    /// "released" needs a successful production deploy and nothing else recorded failed, cancelled or unfinished.
    public static func releaseState(
        _ release: FactoryRelease, in view: FactoryReleaseView, now: Date = Date()
    ) -> FactoryReleaseState {
        if let reported = release.state { return FactoryReleaseState(rawValue: reported) ?? .unconfirmed }
        // The newest result of each deploy workflow, environment and TestFlight upload; nil while it runs.
        var newest: [String: (at: Date, result: String?)] = [:]
        func record(_ target: String, _ result: String?, at: String?) {
            let time = at.flatMap(JarvisFactoryLocalization.date) ?? .distantPast
            if newest[target].map({ time >= $0.at }) != false { newest[target] = (time, result) }
        }
        for run in view.workflowRuns where run.releaseId == release.id {
            let name = run.workflow.lowercased()
            let isUpload = name.hasPrefix("upload testflight build ")
            guard isUpload || name.range(of: #"\bdeploy\b"#, options: .regularExpression) != nil else { continue }
            record(
                isUpload ? "upload" : "run:\(name)", run.status == "completed" ? run.conclusion ?? "unknown" : nil,
                at: run.completedAt ?? run.startedAt)
        }
        for deployment in view.deployments where deployment.releaseId == release.id {
            let environment = deployment.environment.lowercased()
            // Receipt checks recorded the current main commit, not the build's source.
            guard environment != "ios-testflight" else { continue }
            record(
                "environment:\(environment)",
                ["success", "failure"].contains(deployment.status) ? deployment.status : nil, at: deployment.at)
        }
        if newest.values.contains(where: { $0.result == "failure" }) { return .failed }
        if newest.contains(where: {
            $0.key != "upload" && $0.value.result == nil && now.timeIntervalSince($0.value.at) <= 3 * 60 * 60
        }) { return .deploying }
        let production = ["run:deploy", "run:runner deploy", "environment:production"]
        if production.contains(where: { newest[$0] != nil }), newest.values.allSatisfy({ $0.result == "success" }) {
            return .released
        }
        return release.status == .failed ? .failed : .unconfirmed
    }

    public static func releaseStateKey(_ state: FactoryReleaseState) -> JarvisFactoryLocalizationKey {
        switch state {
        case .current: .releaseCurrent
        case .released: .released
        case .superseded: .releaseSuperseded
        case .deploying: .deploying
        case .failed: .failed
        case .cancelled: .cancelled
        case .unconfirmed: .releaseUnconfirmed
        case .merged: .releaseMerged
        }
    }

    /// The service's title, else a recorded tag or the commit subject. Never the commit hash.
    public static func releaseTitle(_ release: FactoryRelease, in view: FactoryReleaseView) -> String? {
        if let title = release.title { return title }
        let version = release.version.trimmingCharacters(in: .whitespacesAndNewlines)
        if !version.isEmpty && version.caseInsensitiveCompare(release.sha) != .orderedSame {
            return version.allSatisfy(\.isNumber) ? "Release \(version)" : version
        }
        let message = view.graph?.commits.first { $0.sha.caseInsensitiveCompare(release.sha) == .orderedSame }?.message
        return message?.split(whereSeparator: \.isNewline).first.map(String.init)
    }

    /// The release's title, or when it happened.
    public static func releaseName(
        _ release: FactoryRelease, in view: FactoryReleaseView, language: JarvisAppLanguage
    ) -> String {
        releaseTitle(release, in: view) ?? String(
            format: JarvisFactoryLocalization.string(.releaseUntitled, language: language),
            JarvisFactoryLocalization.formattedDateTime(release.createdAt, language: language)
        )
    }

    public static func releaseMatches(_ release: FactoryRelease, in view: FactoryReleaseView, query: String) -> Bool {
        [releaseTitle(release, in: view) ?? "", release.version, release.sha]
            .contains { $0.localizedCaseInsensitiveContains(query) }
    }

    public static func linkedTaskIDs(for release: FactoryRelease, in view: FactoryReleaseView) -> [String] {
        let runs = view.workflowRuns.filter { $0.releaseId == release.id }
        let linkedPullRequests = Set(runs.compactMap(\.pullRequestNumber))
        let pullRequestTasks = view.pullRequests
            .filter { $0.headSha.caseInsensitiveCompare(release.sha) == .orderedSame || linkedPullRequests.contains($0.number) }
            .compactMap(\.taskId)
        let runTasks = runs.compactMap(\.taskId)
        return Array(Set(pullRequestTasks + runTasks)).sorted()
    }

    private static func order(of id: FactoryBoardColumnID) -> Int {
        boardColumnOrder.firstIndex(of: id) ?? boardColumnOrder.count
    }
}

func isValidFactoryID(_ value: String) -> Bool {
    value.range(of: #"^[1-9][0-9]{0,18}$"#, options: .regularExpression) != nil &&
        Int64(value) != nil
}

private func isValidSubmissionID(_ value: String) -> Bool {
    value.range(
        of: #"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$"#,
        options: .regularExpression
    ) != nil
}

/// What the Factory page may call "offline". Only a real network failure counts: a server error, a rejected token
/// or an event stream the server closed while the phone was online must not show the offline notice.
public enum JarvisFactoryConnectionPolicy {
    public static func isNetworkFailure(_ error: Error) -> Bool {
        if let error = error as? JarvisClientError {
            return error == .networkFailure || error == .timedOut
        }
        if let error = error as? URLError {
            return [.notConnectedToInternet, .networkConnectionLost, .dataNotAllowed, .timedOut, .cannotConnectToHost,
                    .cannotFindHost, .dnsLookupFailed].contains(error.code)
        }
        return false
    }

    /// Consecutive failed connection attempts before the live-update stream is called offline.
    public static let offlineAfterFailures = 3
}

/// The optional Model and Reasoning choices on the new-task sheet, taken from the deployed models.
public enum JarvisFactoryModelOptions {
    private static let effortOrder = ["minimal", "low", "medium", "high", "xhigh", "max"]

    /// Deployed model names, in the order the backend lists them, without repeats.
    public static func modelNames(_ deployments: [JarvisModelDeployment]) -> [String] {
        var seen = Set<String>()
        return deployments.map(\.name).filter { seen.insert($0).inserted }
    }

    /// The reasoning efforts the chosen model supports, or every deployed model's efforts while none is chosen,
    /// from lightest to heaviest.
    public static func reasoningEfforts(_ deployments: [JarvisModelDeployment], selectedModel: String) -> [String] {
        let source = selectedModel.isEmpty ? deployments : deployments.filter { $0.name == selectedModel }
        let efforts = Set(source.flatMap(\.reasoningEfforts))
        return efforts.sorted { left, right in
            let l = effortOrder.firstIndex(of: left) ?? effortOrder.count
            let r = effortOrder.firstIndex(of: right) ?? effortOrder.count
            return l == r ? left < right : l < r
        }
    }
}
