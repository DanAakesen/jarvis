import JarvisCore
import SwiftUI

/// The Board as named sections with one count each; decisions and tests are apart, so none mixes them. Tapping a
/// section shows its rows and brings it to the top. The delivery report places what waits for Dan.
struct FactoryBoardView: View {
    let board: FactoryBoard
    var report: FactoryOverview?
    let searchText: String
    let context: FactoryTaskContext
    @Binding var expandedTaskID: String?
    @Binding var expandedSections: Set<FactoryBoardSectionID>
    let onJump: (FactoryBoardSectionID) -> Void
    let onClearSearch: () -> Void
    @Environment(\.jarvisTheme) private var theme

    static func anchor(_ id: FactoryBoardSectionID) -> String { "section-\(id.rawValue)" }

    private var copy: JarvisFactoryCopy { context.copy }
    private var isSearching: Bool { !searchText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }

    var body: some View {
        let all = FactoryFloor.rows(from: board, report: report)
        let rows = FactoryFloor.rows(from: board, report: report, search: searchText)
        let hidden = all.filter { row in row.needsYou && !rows.contains { $0.id == row.id } }
        VStack(alignment: .leading, spacing: theme.spacing.small) {
            if all.isEmpty {
                JarvisEmptyState(title: copy.text(.emptyBoard))
            } else if rows.isEmpty {
                FactoryQuietLine(text: copy.text(.noSearchResults))
            } else {
                ForEach(FactoryFloor.sections(rows), id: \.id) { section($0.id, rows: $0.rows) }
            }
            if !hidden.isEmpty {
                FactoryHiddenNeedsLine(
                    decisions: hidden.filter(\.needsDecision).count,
                    tests: hidden.filter(\.isAwaitingTest).count,
                    onClear: onClearSearch
                )
            }
        }
        .accessibilityIdentifier("factory.board")
    }

    private func title(_ id: FactoryBoardSectionID) -> String {
        switch id {
        case .decisions: FactoryOverviewCopy.group(.needsDan)
        case .tests: FactoryOverviewCopy.group(.test)
        case .inProgress: copy.column(.inProgress)
        case .inReview: copy.column(.inReview)
        case .ready: copy.column(.ready)
        case .backlog: copy.column(.backlog)
        case .done: copy.column(.done)
        }
    }

    private func dot(_ id: FactoryBoardSectionID) -> JarvisStatusDot.Tone {
        switch id {
        case .decisions: .factory(.decision)
        case .tests: .factory(.test)
        case .inProgress, .inReview: .neutral
        case .ready, .backlog, .done: .off
        }
    }

    private func countColour(_ id: FactoryBoardSectionID) -> Color? {
        switch id {
        case .decisions: JarvisPalette.shared.factoryColors.color(.decision)
        case .tests: JarvisPalette.shared.factoryColors.color(.test)
        default: nil
        }
    }

    private func section(_ id: FactoryBoardSectionID, rows: [FactoryFloorRow]) -> some View {
        let isExpanded = isSearching || expandedSections.contains(id)
        return VStack(alignment: .leading, spacing: theme.spacing.xSmall) {
            FactoryGroupHeader(
                title: title(id), count: rows.count, dot: dot(id), countColour: countColour(id),
                isExpanded: isExpanded, identifier: "factory.column.\(id.rawValue)", isDisabled: isSearching
            ) {
                if expandedSections.contains(id) {
                    expandedSections.remove(id)
                } else {
                    expandedSections.insert(id)
                    onJump(id)
                }
            }
            if isExpanded {
                FactoryTaskRows(
                    rows: rows, context: context, expandedTaskID: $expandedTaskID,
                    showsKind: id != .tests
                )
            }
        }
        .id(Self.anchor(id))
        .jarvisMotion(.fast, value: expandedSections)
    }
}
