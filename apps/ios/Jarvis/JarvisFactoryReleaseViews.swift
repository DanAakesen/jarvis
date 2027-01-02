import JarvisCore
import SwiftUI

enum FactoryReleaseTab: String, CaseIterable, Identifiable {
    case releases, commits, pullRequests, runs

    var id: String { rawValue }
}

/// Releases: the releases, the commits they were built from, the pull requests and the workflow runs. A release opens
/// in place with its deployments, runs and commits. Everything here only reads.
struct FactoryReleasesView: View {
    let project: FactoryProject
    let releaseView: FactoryReleaseView
    let language: JarvisAppLanguage
    let searchText: String
    @Binding var tab: FactoryReleaseTab
    @Binding var expandedReleaseID: String?
    var history = FactoryHistoryState.listed(behind: false)
    var onRetryHistory: () -> Void = {}
    let onOpenTask: (String) -> Void
    @Environment(\.openURL) private var openURL
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    private var copy: JarvisFactoryCopy { JarvisFactoryCopy(language: language) }
    private var query: String { searchText.trimmingCharacters(in: .whitespacesAndNewlines) }

    private var releases: [FactoryRelease] {
        guard !query.isEmpty else { return releaseView.releases }
        return releaseView.releases.filter { JarvisFactoryPresentation.releaseMatches($0, in: releaseView, query: query) }
    }

    private var commits: [FactoryCommit] {
        let all = releaseView.graph?.commits ?? []
        guard !query.isEmpty else { return all }
        return all.filter {
            $0.message.localizedCaseInsensitiveContains(query) || $0.sha.localizedCaseInsensitiveContains(query)
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: theme.spacing.medium) {
            FactoryChipRow(
                options: FactoryReleaseTab.allCases.map { FactoryChipRow.Option(id: $0.rawValue, title: title($0)) },
                selectedID: tab.rawValue,
                identifierPrefix: "factory.releaseTab"
            ) { tab = FactoryReleaseTab(rawValue: $0) ?? .releases }
            switch tab {
            case .releases: releasesList
            case .commits: commitsList
            case .pullRequests: pullRequestsList
            case .runs: runsList
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("factory.releases")
    }

    private func title(_ tab: FactoryReleaseTab) -> String {
        switch tab {
        case .releases: copy.text(.releases)
        case .commits: copy.text(.commits)
        case .pullRequests: "Pull requests"
        case .runs: "Runs"
        }
    }

    // MARK: - Releases

    @ViewBuilder
    private var releasesList: some View {
        if releases.isEmpty {
            JarvisEmptyState(title: copy.text(query.isEmpty ? .emptyReleases : .noSearchResults))
        } else {
            JarvisGroupHeading(title: copy.text(.releases), count: releases.count)
            VStack(spacing: theme.spacing.small) {
                ForEach(releaseChunks) { chunk in
                    switch chunk {
                    case .rows(_, let group):
                        JarvisPanel(isFlush: true) {
                            ForEach(Array(group.enumerated()), id: \.element.id) { index, release in
                                if index > 0 { JarvisDivider() }
                                releaseButton(release)
                            }
                        }
                    case .open(let release):
                        expandedRelease(release)
                    }
                }
            }
            .jarvisMotion(.fast, value: expandedReleaseID)
        }
    }

    private enum ReleaseChunk: Identifiable {
        case rows(id: String, [FactoryRelease])
        case open(FactoryRelease)

        var id: String {
            switch self {
            case .rows(let id, _): id
            case .open(let release): release.id
            }
        }
    }

    /// The open release stands on its own with its one outline; the rows around it share a panel.
    private var releaseChunks: [ReleaseChunk] {
        var result: [ReleaseChunk] = []
        var pending: [FactoryRelease] = []
        for release in releases {
            if expandedReleaseID == release.id {
                if let first = pending.first { result.append(.rows(id: first.id, pending)) }
                pending = []
                result.append(.open(release))
            } else {
                pending.append(release)
            }
        }
        if let first = pending.first { result.append(.rows(id: first.id, pending)) }
        return result
    }

    private func releaseButton(_ release: FactoryRelease) -> some View {
        Button { expandedReleaseID = release.id } label: {
            releaseRow(release)
                .padding(.horizontal, theme.spacing.medium)
                .padding(.vertical, JarvisFactoryLayout.rowVertical)
                .frame(minHeight: JarvisFactoryLayout.stageHit, alignment: .leading)
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("factory.release.\(release.id)")
    }

    private func statusKind(_ state: FactoryReleaseState) -> JarvisStatusKind {
        switch state {
        case .current, .released: .positive
        case .deploying: .running
        case .failed: .critical
        case .unconfirmed: .caution
        case .superseded, .cancelled, .merged: .neutral
        }
    }

    private func releaseRow(_ release: FactoryRelease) -> some View {
        let palette = design.palette
        let state = JarvisFactoryPresentation.releaseState(release, in: releaseView)
        let layout = dynamicTypeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: theme.spacing.xxSmall))
            : AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: theme.spacing.small))
        return layout {
            VStack(alignment: .leading, spacing: theme.spacing.xxSmall) {
                Text(JarvisFactoryPresentation.releaseName(release, in: releaseView, language: language))
                    .font(JarvisFont.font(size: 14, weight: .semibold))
                    .foregroundStyle(palette.ink)
                    .fixedSize(horizontal: false, vertical: true)
                if JarvisFactoryPresentation.releaseTitle(release, in: releaseView) != nil {
                    Text(JarvisFactoryLocalization.formattedDateTime(
                        release.deliveredAt ?? release.createdAt, language: language
                    ))
                    .font(JarvisFont.font(size: 12, mono: true))
                    .foregroundStyle(palette.inkFaint)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            JarvisStatusMark(
                kind: statusKind(state),
                title: copy.text(JarvisFactoryPresentation.releaseStateKey(state))
            )
            .fixedSize()
        }
    }

    private func expandedRelease(_ release: FactoryRelease) -> some View {
        let runs = releaseView.workflowRuns.filter { $0.releaseId == release.id }
        let deployments = releaseView.deployments.filter { $0.releaseId == release.id }
        let linked = JarvisFactoryPresentation.linkedTaskIDs(for: release, in: releaseView)
        let url = commitURL(release.sha)
        let message = releaseView.graph?.commits
            .first { $0.sha.caseInsensitiveCompare(release.sha) == .orderedSame }?.message
        let state = JarvisFactoryPresentation.releaseState(release, in: releaseView)
        let reason = release.detail ?? (state == .unconfirmed ? copy.text(.releaseNoResult) : nil)
        var facts: [(label: String, value: String)] = [
            (label: copy.text(.created), value: JarvisFactoryLocalization.formattedDate(release.createdAt, language: language)),
        ]
        if let deliveredAt = release.deliveredAt ?? (state == .released ? release.releasedAt : nil) {
            facts.append((
                label: copy.text(.released),
                value: JarvisFactoryLocalization.formattedDate(deliveredAt, language: language)
            ))
        }
        return FactoryExpandedCard(
            header: AnyView(releaseRow(release).padding(.vertical, theme.spacing.small)),
            closeTitle: copy.text(.showLess),
            identifier: "factory.releaseCard",
            onClose: { expandedReleaseID = nil }
        ) {
            VStack(alignment: .leading, spacing: theme.spacing.medium) {
                if let reason {
                    Text(reason)
                        .font(JarvisFont.font(size: 13))
                        .foregroundStyle(design.palette.inkMuted)
                        .fixedSize(horizontal: false, vertical: true)
                }
                FactoryFacts(items: facts)
                section(copy.text(.deployments), count: deployments.count, empty: copy.text(.noDeployments)) {
                    ForEach(deployments) { deployment in
                        line(
                            deployment.environment,
                            detail: JarvisFactoryLocalization.formattedDate(deployment.at, language: language),
                            kind: deploymentKind(deployment.status),
                            status: deploymentTitle(deployment.status)
                        )
                    }
                }
                section(copy.text(.workflowRuns), count: runs.count, empty: copy.text(.noWorkflowRuns)) {
                    ForEach(runs) { run in runLine(run) }
                }
                VStack(alignment: .leading, spacing: theme.spacing.xxSmall) {
                    FactorySectionTitle(title: copy.text(.builtFrom))
                    if let message {
                        Text(message.prefix { $0 != "\n" })
                            .font(JarvisFont.font(size: 14))
                            .foregroundStyle(design.palette.ink)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    Text(release.sha)
                        .font(JarvisFont.font(size: 12, mono: true))
                        .foregroundStyle(design.palette.inkFaint)
                        .fixedSize(horizontal: false, vertical: true)
                        .textSelection(.enabled)
                }
                HStack(spacing: theme.spacing.small) {
                    ForEach(linked, id: \.self) { taskID in
                        JarvisLabelledButton(
                            title: "Open task #\(taskID)",
                            identifier: "factory.release.openTask.\(taskID)",
                            isCompact: true,
                            role: .standard
                        ) { onOpenTask(taskID) }
                    }
                    if let url {
                        JarvisLabelledButton(
                            title: "GitHub",
                            trailingSystemImage: JarvisFactoryGlyph.github,
                            identifier: "factory.release.github",
                            isCompact: true,
                            role: .ghost
                        ) { openURL(url) }
                    }
                }
            }
            .padding(.horizontal, theme.spacing.medium)
            .padding(.top, theme.spacing.small)
            .padding(.bottom, theme.spacing.medium)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private func section<Content: View>(
        _ title: String, count: Int, empty: String, @ViewBuilder content: () -> Content
    ) -> some View {
        VStack(alignment: .leading, spacing: theme.spacing.small) {
            FactorySectionTitle(title: title, count: count)
            if count == 0 {
                Text(empty)
                    .font(JarvisFont.font(size: 13))
                    .foregroundStyle(design.palette.inkMuted)
            } else {
                content()
            }
        }
    }

    // MARK: - Commits, pull requests and runs

    @ViewBuilder
    private var commitsList: some View {
        switch history {
        case .loading:
            JarvisLoadingPlaceholder(shape: .rows(3), label: copy.text(.commits))
                .accessibilityIdentifier("factory.history.loading")
        case .unavailable:
            JarvisFailureNotice(
                title: "History did not load", message: "Releases are shown; their commits are not.",
                actionTitle: copy.text(.retry), action: onRetryHistory)
        case .listed(let behind):
            if behind {
                FactoryQuietLine(text: "Newer commits did not load.")
                JarvisLabelledButton(
                    title: copy.text(.retry), identifier: "factory.history.retry", isCompact: true,
                    action: onRetryHistory)
            }
            if commits.isEmpty {
                JarvisEmptyState(title: copy.text(query.isEmpty ? .noCommits : .noSearchResults))
            } else {
                JarvisGroupHeading(title: copy.text(.commits), count: commits.count)
                JarvisPanel(isFlush: true) {
                    ForEach(Array(commits.enumerated()), id: \.element.id) { index, commit in
                        if index > 0 { JarvisDivider() }
                        commitLine(commit)
                            .padding(.horizontal, theme.spacing.medium)
                            .padding(.vertical, JarvisFactoryLayout.rowVertical)
                    }
                }
                if releaseView.graph?.truncated == true {
                    FactoryQuietLine(text: copy.text(.historyTruncated))
                }
            }
        }
    }

    private func commitLine(_ commit: FactoryCommit) -> some View {
        let palette = design.palette
        return VStack(alignment: .leading, spacing: theme.spacing.xxSmall) {
            Text(commit.message)
                .font(JarvisFont.font(size: 14))
                .foregroundStyle(palette.ink)
                .lineLimit(2)
                .frame(maxWidth: .infinity, alignment: .leading)
            Text("\(String(commit.sha.prefix(7))) · \(commit.author) · \(JarvisFactoryLocalization.formattedDate(commit.committedAt, language: language))")
                .font(JarvisFont.font(size: 12, mono: true))
                .foregroundStyle(palette.inkFaint)
                .lineLimit(1)
        }
        .accessibilityElement(children: .combine)
    }

    @ViewBuilder
    private var pullRequestsList: some View {
        let pulls = releaseView.pullRequests.filter {
            query.isEmpty || $0.branch.localizedCaseInsensitiveContains(query) || "#\($0.number)".contains(query)
        }
        if pulls.isEmpty {
            JarvisEmptyState(title: query.isEmpty ? "No pull requests." : copy.text(.noSearchResults))
        } else {
            JarvisGroupHeading(title: "Pull requests", count: pulls.count)
            JarvisPanel(isFlush: true) {
                ForEach(Array(pulls.enumerated()), id: \.element.id) { index, pull in
                    if index > 0 { JarvisDivider() }
                    line(
                        "#\(pull.number) \(pull.branch)",
                        detail: String(pull.headSha.prefix(7)),
                        kind: checksKind(pull.checks),
                        status: checksTitle(pull.checks)
                    )
                    .padding(.horizontal, theme.spacing.medium)
                    .padding(.vertical, JarvisFactoryLayout.rowVertical)
                }
            }
        }
    }

    @ViewBuilder
    private var runsList: some View {
        let runs = releaseView.workflowRuns.filter {
            query.isEmpty || $0.workflow.localizedCaseInsensitiveContains(query)
                || $0.headSha.localizedCaseInsensitiveContains(query)
        }
        if runs.isEmpty {
            JarvisEmptyState(title: copy.text(query.isEmpty ? .noWorkflowRuns : .noSearchResults))
        } else {
            JarvisGroupHeading(title: copy.text(.workflowRuns), count: runs.count)
            JarvisPanel(isFlush: true) {
                ForEach(Array(runs.enumerated()), id: \.element.id) { index, run in
                    if index > 0 { JarvisDivider() }
                    runLine(run)
                        .padding(.horizontal, theme.spacing.medium)
                        .padding(.vertical, JarvisFactoryLayout.rowVertical)
                }
            }
        }
    }

    // MARK: - Shared lines

    private func line(_ title: String, detail: String, kind: JarvisStatusKind, status: String) -> some View {
        let palette = design.palette
        return HStack(alignment: .firstTextBaseline, spacing: theme.spacing.small) {
            VStack(alignment: .leading, spacing: theme.spacing.xxSmall) {
                Text(title)
                    .font(JarvisFont.font(size: 14, weight: .medium))
                    .foregroundStyle(palette.ink)
                    .lineLimit(1)
                Text(detail)
                    .font(JarvisFont.font(size: 12, mono: true))
                    .foregroundStyle(palette.inkFaint)
                    .lineLimit(1)
            }
            Spacer(minLength: theme.spacing.small)
            JarvisStatusMark(kind: kind, title: status)
        }
        .accessibilityElement(children: .combine)
    }

    private func runLine(_ run: FactoryWorkflowRun) -> some View {
        let state = runState(run)
        return line(
            run.workflow,
            detail: String(run.headSha.prefix(7)),
            kind: state.kind,
            status: state.title
        )
    }

    private func runState(_ run: FactoryWorkflowRun) -> (kind: JarvisStatusKind, title: String) {
        if run.status == "completed", run.conclusion == "success" { return (.positive, copy.text(.success)) }
        if run.status == "completed", run.conclusion == "cancelled" { return (.neutral, copy.text(.cancelled)) }
        if run.status == "completed" { return (.critical, copy.text(.failure)) }
        if run.status == "queued" || run.status == "waiting" { return (.neutral, copy.text(.queued)) }
        if run.status == "in_progress" { return (.running, copy.text(.running)) }
        return (.neutral, copy.text(.loading))
    }

    private func deploymentKind(_ status: String) -> JarvisStatusKind {
        switch status.lowercased() {
        case "success", "succeeded", "completed": .positive
        case "failed", "failure", "error": .critical
        case "queued", "waiting": .neutral
        default: .running
        }
    }

    private func deploymentTitle(_ status: String) -> String {
        switch status.lowercased() {
        case "success", "succeeded", "completed": copy.text(.success)
        case "failed", "failure", "error": copy.text(.failure)
        case "queued", "waiting": copy.text(.queued)
        default: copy.text(.deploying)
        }
    }

    private func checksKind(_ checks: String) -> JarvisStatusKind {
        switch checks.lowercased() {
        case "success", "passed": .positive
        case "failure", "failed": .critical
        case "pending": .running
        default: .neutral
        }
    }

    private func checksTitle(_ checks: String) -> String {
        switch checks.lowercased() {
        case "success", "passed": copy.text(.checksPassed)
        case "failure", "failed": copy.text(.checksFailed)
        case "pending": copy.text(.checksPending)
        default: copy.text(.checksNone)
        }
    }

    /// The commit page on GitHub, only for a repository and a sha of the expected shape.
    private func commitURL(_ sha: String) -> URL? {
        guard project.repo.range(of: #"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"#, options: .regularExpression) != nil,
              sha.range(of: #"^[0-9a-fA-F]{7,64}$"#, options: .regularExpression) != nil else {
            return nil
        }
        return URL(string: "https://github.com/\(project.repo)/commit/\(sha)")
    }
}
