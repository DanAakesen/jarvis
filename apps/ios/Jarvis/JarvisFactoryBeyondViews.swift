import JarvisCore
import SwiftUI

/// What the Overview needs to show issues its report does not list, from the project's Board read.
struct FactoryBeyondData {
    /// The server's report, before answered tests were taken out, so an answered one is not listed again.
    let report: FactoryOverview?
    let board: FactoryBoard?
    let isReading: Bool
    let failed: Bool
    let context: FactoryTaskContext?
    /// Says whether these rows are on screen, so the store reads them, again after changes, only then.
    let want: (Bool) -> Void
    /// Reads it again now.
    let retry: () -> Void
}

/// Issues the report does not list (#2761): closed ones older than its window, or those a long list left out. Rows are
/// the Board's own; one without a task opens its issue. One loading or failure state covers every part.
struct FactoryBeyondSection: View {
    let parts: [(title: String, rows: [FactoryFloorRow])]
    let emptyText: String
    let data: FactoryBeyondData
    @Binding var expandedTaskID: String?
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        let shown = parts.filter { !$0.rows.isEmpty }
        VStack(alignment: .leading, spacing: theme.spacing.xSmall) {
            if let board = data.board, let context = data.context {
                if shown.isEmpty { FactoryQuietLine(text: emptyText) }
                ForEach(shown, id: \.title) { part in
                    JarvisGroupHeading(title: part.title, count: part.rows.count)
                    FactoryTaskRows(rows: part.rows, context: context, expandedTaskID: $expandedTaskID)
                }
                if data.failed && !data.isReading {
                    FactoryQuietLine(text: "Could not read these again; some may be missing.")
                    JarvisLabelledButton(
                        title: context.copy.text(.retry), identifier: "factory.beyond.retry", isCompact: true,
                        action: data.retry)
                } else if board.stale {
                    FactoryQuietLine(text: "GitHub could not be fully read; some may be missing.")
                }
            } else if data.failed && !data.isReading {
                JarvisFailureNotice(
                    title: "These issues did not load", message: "Only the listed issues are shown.",
                    actionTitle: "Retry", action: data.retry)
            } else {
                JarvisLoadingPlaceholder(shape: .rows(2), label: parts.first?.title ?? "Issues")
                    .accessibilityIdentifier("factory.beyond.loading")
            }
        }
    }
}
