import JarvisCore
import SwiftUI

/// What the rows on the Floor, Board and Tasks need to open a task in place.
struct FactoryTaskContext {
    let client: JarvisFactoryClient
    let copy: JarvisFactoryCopy
    let liveUpdatesEnabled: Bool
    let showsSteeringAtLaunch: Bool

    var language: JarvisAppLanguage { copy.language }
}

/// A panel of task rows. Tapping a row with a task opens it in place; tapping a row without one opens its issue.
/// Opening a row only reads; nothing is started or changed by it. The open card stands on its own with its one
/// outline; the rows around it share a panel.
struct FactoryTaskRows: View {
    let rows: [FactoryFloorRow]
    let context: FactoryTaskContext
    @Binding var expandedTaskID: String?
    /// Off in a section that already says the kind.
    var showsKind = true
    @Environment(\.openURL) private var openURL
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    private enum Chunk: Identifiable {
        case rows(id: Int, [FactoryFloorRow])
        case open(FactoryFloorRow)

        var id: Int {
            switch self {
            case .rows(let id, _): id
            case .open(let row): row.id
            }
        }
    }

    private var chunks: [Chunk] {
        var result: [Chunk] = []
        var pending: [FactoryFloorRow] = []
        for row in rows {
            if let task = row.card.task, expandedTaskID == task.id {
                if let first = pending.first { result.append(.rows(id: first.id, pending)) }
                pending = []
                result.append(.open(row))
            } else {
                pending.append(row)
            }
        }
        if let first = pending.first { result.append(.rows(id: first.id, pending)) }
        return result
    }

    var body: some View {
        VStack(spacing: theme.spacing.small) {
            ForEach(chunks) { chunk in
                switch chunk {
                case .rows(_, let group):
                    JarvisPanel(isFlush: true) {
                        ForEach(Array(group.enumerated()), id: \.element.id) { index, row in
                            if index > 0 { JarvisDivider() }
                            rowButton(row).id(Self.anchor(row))
                        }
                    }
                case .open(let row):
                    openCard(row).id(Self.anchor(row))
                }
            }
        }
        .jarvisMotion(.fast, value: expandedTaskID)
    }

    static func anchor(_ row: FactoryFloorRow) -> String {
        "task-\(row.card.task?.id ?? "issue-\(row.card.issue.number)")"
    }

    @ViewBuilder
    private func openCard(_ row: FactoryFloorRow) -> some View {
        if let task = row.card.task {
            FactoryExpandedCard(
                header: AnyView(
                    FactoryRowLabel(
                        row: row, copy: context.copy, showsNote: false, showsKind: showsKind, showsReference: true)
                        .padding(.vertical, theme.spacing.small)
                ),
                closeTitle: context.copy.text(.showLess),
                identifier: "factory.taskCard",
                onClose: { expandedTaskID = nil }
            ) {
                JarvisFactoryTaskDetailView(
                    client: context.client,
                    taskID: task.id,
                    language: context.language,
                    issueURL: context.copy.safeGitHubURL(row.card.issue.url),
                    liveUpdatesEnabled: context.liveUpdatesEnabled,
                    showSteeringAtLaunch: context.showsSteeringAtLaunch
                )
            }
        }
    }

    @ViewBuilder
    private func rowButton(_ row: FactoryFloorRow) -> some View {
        let issueURL = context.copy.safeGitHubURL(row.card.issue.url)
        let label = FactoryRowLabel(row: row, copy: context.copy, showsKind: showsKind)
            .padding(.horizontal, theme.spacing.medium)
            .padding(.vertical, JarvisFactoryLayout.rowVertical)
            .frame(minHeight: JarvisFactoryLayout.stageHit, alignment: .leading)
            .frame(maxWidth: .infinity, alignment: .leading)
            .contentShape(Rectangle())
        if let task = row.card.task {
            Button { expandedTaskID = task.id } label: { label }
                .buttonStyle(.plain)
                .accessibilityElement(children: .combine)
                .accessibilityIdentifier("factory.row.open.\(row.card.issue.number)")
        } else if let issueURL {
            Button { openURL(issueURL) } label: { label }
                .buttonStyle(.plain)
                .accessibilityElement(children: .combine)
                .accessibilityHint(context.copy.text(.openInGitHub))
                .accessibilityIdentifier("factory.row.open.\(row.card.issue.number)")
        } else {
            label
                .accessibilityElement(children: .combine)
                .accessibilityIdentifier("factory.row.\(row.card.issue.number)")
        }
    }
}

/// The page-level filter chips: All and one chip per choice, with the project's name quietly at the right.
struct FactoryChipRow: View {
    struct Option: Identifiable {
        let id: String
        let title: String
    }

    let options: [Option]
    let selectedID: String
    var trailing: String?
    let identifierPrefix: String
    let onSelect: (String) -> Void
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        HStack(spacing: theme.spacing.small) {
            ScrollView(.horizontal) {
                HStack(spacing: theme.spacing.compact) {
                    ForEach(options) { option in
                        JarvisChip(
                            title: option.title,
                            isOn: option.id == selectedID,
                            identifier: "\(identifierPrefix).\(option.id.isEmpty ? "all" : option.id)"
                        ) { onSelect(option.id) }
                    }
                }
            }
            .scrollIndicators(.hidden)
            .scrollBounceBehavior(.basedOnSize, axes: .horizontal)
            if let trailing {
                Text(trailing)
                    .font(JarvisFont.font(size: 12))
                    .foregroundStyle(design.palette.inkFaint)
                    .lineLimit(1)
                    .truncationMode(.tail)
                    .layoutPriority(1)
            }
        }
    }
}

/// Says that a filter or search is hiding tasks that need the owner, and clears the filter when tapped.
struct FactoryHiddenNeedsLine: View {
    let decisions: Int
    let tests: Int
    let onClear: () -> Void
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        Button(action: onClear) {
            Text(FactoryAwaitingTest.hiddenLine(decisions: decisions, tests: tests))
                .font(JarvisFont.font(size: 13, weight: .medium))
                .foregroundStyle(JarvisPalette.shared.factoryColors.color(decisions > 0 ? .decision : .test))
                .multilineTextAlignment(.leading)
                .padding(.horizontal, theme.spacing.xSmall)
                .frame(maxWidth: .infinity, minHeight: JarvisFactoryLayout.closeTouch, alignment: .leading)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("factory.hiddenNeeds")
    }
}

/// A line of quiet text in the place of a group that has nothing in it.
struct FactoryQuietLine: View {
    let text: String
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        Text(text)
            .font(JarvisFont.font(size: 13))
            .foregroundStyle(design.palette.inkMuted)
            .padding(.horizontal, theme.spacing.xSmall)
            .frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// Tasks: every card that has a task behind it, the ones that need the owner first.
struct FactoryTasksView: View {
    let board: FactoryBoard
    var report: FactoryOverview?
    let searchText: String
    @Binding var selectedAgent: String
    @Binding var selectedState: String
    let context: FactoryTaskContext
    @Binding var expandedTaskID: String?
    let onClearFilters: () -> Void
    @Environment(\.jarvisTheme) private var theme

    private var copy: JarvisFactoryCopy { context.copy }

    var body: some View {
        let all = FactoryFloor.taskRows(from: board, report: report)
        let shown = FactoryFloor.taskRows(
            from: board, report: report, search: searchText, agent: FactoryAgent(rawValue: selectedAgent),
            state: FactoryTaskState(rawValue: selectedState)
        )
        let agents = FactoryFloor.agentCounts(all).filter { $0.count > 0 }
        let hidden = all.filter { row in row.needsYou && !shown.contains { $0.id == row.id } }
        VStack(alignment: .leading, spacing: theme.spacing.medium) {
            if all.isEmpty {
                JarvisEmptyState(
                    title: "No tasks yet.",
                    message: "Cards without a task are on the Board."
                )
            } else {
                if agents.count > 1 {
                    FactoryChipRow(
                        options: [FactoryChipRow.Option(id: "", title: "\(copy.text(.all)) \(all.count)")]
                            + agents.map {
                                FactoryChipRow.Option(id: $0.agent.rawValue, title: "\(copy.agent($0.agent)) \($0.count)")
                            },
                        selectedID: selectedAgent,
                        trailing: nil,
                        identifierPrefix: "factory.agent"
                    ) { selectedAgent = $0 }
                }
                FactoryChipRow(
                    options: [FactoryChipRow.Option(id: "", title: "\(copy.text(.all)) \(all.count)")]
                        + FactoryTaskState.allCases.compactMap { state -> FactoryChipRow.Option? in
                            let count = all.filter { !$0.isAwaitingTest && $0.card.task?.state == state }.count
                            return count > 0
                                ? FactoryChipRow.Option(id: state.rawValue, title: "\(copy.state(state)) \(count)")
                                : nil
                        },
                    selectedID: selectedState,
                    trailing: nil,
                    identifierPrefix: "factory.state"
                ) { selectedState = $0 }
                if shown.isEmpty {
                    FactoryQuietLine(text: copy.text(.noSearchResults))
                } else {
                    JarvisGroupHeading(title: "Tasks", count: shown.count)
                    FactoryTaskRows(rows: shown, context: context, expandedTaskID: $expandedTaskID)
                }
                if !hidden.isEmpty {
                    FactoryHiddenNeedsLine(
                        decisions: hidden.filter(\.needsDecision).count,
                        tests: hidden.filter(\.isAwaitingTest).count,
                        onClear: onClearFilters
                    )
                }
            }
        }
    }
}