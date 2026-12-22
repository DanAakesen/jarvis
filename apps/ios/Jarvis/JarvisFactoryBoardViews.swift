import JarvisCore
import SwiftUI

/// The Board: a strip with the six counts, then the columns as groups. Needs you, In progress and In review start
/// open; Ready, Backlog and Done start folded.
struct FactoryBoardView: View {
    let board: FactoryBoard
    let searchText: String
    let context: FactoryTaskContext
    @Binding var expandedTaskID: String?
    @Binding var collapsedColumns: Set<FactoryBoardColumnID>
    let onJump: (FactoryBoardColumnID) -> Void
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    static let foldedByDefault: Set<FactoryBoardColumnID> = [.ready, .backlog, .done]

    private var copy: JarvisFactoryCopy { context.copy }
    private var isSearching: Bool { !searchText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }

    var body: some View {
        let rows = FactoryFloor.boardRows(from: board, search: searchText)
        VStack(alignment: .leading, spacing: theme.spacing.medium) {
            strip
            if FactoryFloor.columnCounts(board).allSatisfy({ $0.count == 0 }) {
                JarvisEmptyState(title: copy.text(.emptyBoard))
            } else if rows.isEmpty {
                FactoryQuietLine(text: copy.text(.noSearchResults))
            } else {
                ForEach(JarvisFactoryPresentation.boardColumnOrder, id: \.self) { id in
                    let columnRows = rows.filter { $0.column == id }
                    if !columnRows.isEmpty { section(id, rows: columnRows) }
                }
            }
        }
    }

    private func title(_ id: FactoryBoardColumnID) -> String {
        id == .needsDan ? "Needs you" : copy.column(id)
    }

    private var strip: some View {
        let palette = design.palette
        let needs = FactoryFloor.boardRows(from: board).filter { $0.column == .needsDan }
        let tests = needs.filter(\.isAwaitingTest).count
        let decisions = needs.count - tests
        let factory = JarvisPalette.shared.factoryColors
        let needsTint = factory.color(decisions > 0 ? .decision : .test)
        return JarvisPanel(isFlush: true) {
            HStack(spacing: 0) {
                ForEach(FactoryFloor.columnCounts(board), id: \.column) { item in
                    let isNeeds = item.column == .needsDan && item.count > 0
                    let split = isNeeds
                        ? "\(FactoryAwaitingTest.tests(tests)), \(FactoryAwaitingTest.decisions(decisions))"
                        : nil
                    Button { onJump(item.column) } label: {
                        VStack(spacing: theme.spacing.xxSmall) {
                            Text("\(item.count)")
                                .jarvisType(.numMD)
                                .foregroundStyle(isNeeds ? needsTint : palette.ink)
                            Text(title(item.column))
                                .jarvisType(.micro)
                                .foregroundStyle(palette.inkMuted)
                                .lineLimit(1)
                                .minimumScaleFactor(0.7)
                            if isNeeds {
                                Text(FactoryAwaitingTest.tests(tests))
                                    .jarvisType(.micro)
                                    .foregroundStyle(tests > 0 ? factory.color(.test) : palette.inkMuted)
                                    .lineLimit(1)
                                    .minimumScaleFactor(0.7)
                                Text(FactoryAwaitingTest.decisions(decisions))
                                    .jarvisType(.micro)
                                    .foregroundStyle(decisions > 0 ? factory.color(.decision) : palette.inkMuted)
                                    .lineLimit(1)
                                    .minimumScaleFactor(0.7)
                            }
                        }
                        .padding(.vertical, theme.spacing.small)
                        .frame(maxWidth: .infinity, minHeight: JarvisFactoryLayout.stageHit)
                        .background(isNeeds ? needsTint.opacity(0.14) : Color.clear)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityElement(children: .combine)
                    .accessibilityLabel("\(title(item.column)), \(item.count)" + (split.map { ", \($0)" } ?? ""))
                    .accessibilityIdentifier("factory.count.\(item.column.rawValue)")
                }
            }
        }
        .accessibilityIdentifier("factory.boardStrip")
    }

    private func section(_ id: FactoryBoardColumnID, rows: [FactoryFloorRow]) -> some View {
        let expanded = isSearching || !collapsedColumns.contains(id)
        return VStack(alignment: .leading, spacing: theme.spacing.xSmall) {
            Button {
                if collapsedColumns.contains(id) { collapsedColumns.remove(id) } else { collapsedColumns.insert(id) }
            } label: {
                HStack(spacing: theme.spacing.small) {
                    JarvisGroupHeading(title: title(id), count: rows.count, isLate: rows.contains(where: \.needsDecision))
                    Image(systemName: expanded ? JarvisFactoryGlyph.chevronDown : JarvisFactoryGlyph.chevronRight)
                        .font(JarvisFont.font(size: 11, weight: .semibold))
                        .foregroundStyle(design.palette.inkFaint)
                        .accessibilityHidden(true)
                }
                .frame(minHeight: JarvisFactoryLayout.stageHit)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(isSearching)
            .accessibilityValue(expanded ? copy.text(.expanded) : copy.text(.collapsed))
            .accessibilityIdentifier("factory.column.\(id.rawValue)")
            if expanded {
                FactoryTaskRows(rows: rows, context: context, expandedTaskID: $expandedTaskID, showsLabels: true)
            }
        }
        .id("column-\(id.rawValue)")
        .jarvisMotion(.fast, value: collapsedColumns)
    }
}
