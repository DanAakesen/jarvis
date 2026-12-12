import JarvisCore
import SwiftUI

/// One labelled figure on a Health card.
struct JarvisHealthFact: Identifiable {
    let label: String
    let value: String
    var unit: String?
    var id: String { label }
}

struct JarvisHealthReadout: View {
    let fact: JarvisHealthFact
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        let palette = design.palette
        VStack(alignment: .leading, spacing: theme.spacing.xxSmall) {
            Text(fact.label).jarvisType(.caption).foregroundStyle(palette.inkMuted)
            HStack(alignment: .firstTextBaseline, spacing: theme.spacing.xxSmall) {
                Text(fact.value).jarvisType(.numMD).foregroundStyle(palette.ink)
                if let unit = fact.unit {
                    Text(unit).jarvisType(.caption).foregroundStyle(palette.inkFaint)
                }
            }
        }
        .accessibilityElement(children: .combine)
    }
}

/// Figures in a grid that wraps instead of truncating at large text sizes.
struct JarvisHealthFacts: View {
    let facts: [JarvisHealthFact]
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        LazyVGrid(
            columns: [GridItem(.adaptive(minimum: theme.size.statMinimumWidth), spacing: theme.spacing.medium, alignment: .topLeading)],
            alignment: .leading, spacing: theme.spacing.medium
        ) {
            ForEach(facts) { JarvisHealthReadout(fact: $0) }
        }
    }
}

struct JarvisHealthNote: View {
    let text: String
    @Environment(\.jarvisDesign) private var design

    var body: some View {
        Text(text).jarvisType(.bodySmall).foregroundStyle(design.palette.inkMuted)
            .fixedSize(horizontal: false, vertical: true)
    }
}

/// A line of a table: a leading label, then right-aligned figures.
struct JarvisHealthTableRow<Content: View>: View {
    @ViewBuilder let content: Content
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        HStack(alignment: .center, spacing: theme.spacing.small) { content }
            .frame(minHeight: theme.size.touchTarget)
    }
}

/// What a card shows when its read has no rows: loading, not served, empty, or a failure with Retry.
struct JarvisHealthReadStatus: View {
    let read: JarvisHealthRead
    let emptyText: String
    let language: JarvisAppLanguage
    let retry: () -> Void
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        let copy = JarvisHealthCopy(language: language)
        switch read.state {
        case .loading:
            VStack(alignment: .leading, spacing: theme.spacing.small) {
                JarvisSkeletonLine(height: theme.size.skeletonLineHeight)
                JarvisSkeletonLine(width: theme.size.statMinimumWidth * 2, height: theme.size.skeletonLineHeight)
            }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(copy.text(.loading))
        case .notServed:
            JarvisHealthNote(text: "The server does not provide this reading yet.")
        case .empty, .available:
            JarvisHealthNote(text: emptyText)
        case .offline, .failed:
            JarvisFailureNotice(
                title: (read.failure ?? .failed).title(language: language),
                actionTitle: copy.text(.retry), action: retry
            )
        }
    }
}

/// A figure that is not available yet, said honestly instead of drawn from nothing.
struct JarvisHealthUnavailable: View {
    let title: String
    let message: String

    var body: some View {
        JarvisEmptyState(title: title, message: message)
    }
}
