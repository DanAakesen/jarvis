import JarvisCore
import SwiftUI
import WidgetKit

/// One list row in the Software Factory style: a small dot, the title and one muted line.
struct JarvisWidgetListRow: View {
    @Environment(\.jarvisTheme) private var theme
    let dot: Color
    let title: String
    var detail: String?

    var body: some View {
        HStack(spacing: theme.spacing.small) {
            Circle().fill(dot).jarvisThemeFrame(width: 7, height: 7)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: theme.spacing.xxSmall / 2) {
                Text(title).font(.subheadline.weight(.semibold)).lineLimit(2)
                if let detail {
                    Text(detail).font(.caption).foregroundStyle(JarvisWidgetPalette.secondaryText).lineLimit(1)
                }
            }
            Spacer(minLength: theme.spacing.xSmall)
        }
        .accessibilityElement(children: .combine)
    }
}

/// Rows inside one outlined, rounded container with hairline separators, as the Software Factory page lists them.
struct JarvisWidgetOutlinedList<Content: View>: View {
    @Environment(\.jarvisTheme) private var theme
    @ViewBuilder let content: Content

    var body: some View {
        VStack(alignment: .leading, spacing: theme.spacing.compact) { content }
            .padding(.horizontal, theme.spacing.listRowVertical)
            .padding(.vertical, theme.spacing.small)
            .frame(maxWidth: .infinity, alignment: .leading)
            .overlay {
                RoundedRectangle(cornerRadius: theme.radius.surface / 2)
                    .strokeBorder(Color.secondary.opacity(0.35), lineWidth: 0.5)
            }
            .jarvisPadding(.leading, .small)
    }
}

struct JarvisUpcomingWidgetView: View {
    let entry: JarvisWidgetEntry
    let family: WidgetFamily

    private var rowLimit: Int {
        switch family {
        case .systemSmall: 1
        case .systemLarge: 4
        default: 2
        }
    }

    var body: some View {
        Group {
            if case .empty = entry.notes {
                layout(nil)
            } else {
                JarvisWidgetStateView(state: entry.notes, language: entry.language, emptyCopy: .upToDate, skeletonRows: rowLimit) { data, stale in
                    layout(data)
                        .jarvisWidgetStaleAppearance(stale)
                }
            }
        }
        .jarvisWidgetSurface()
    }

    private func layout(_ data: JarvisNotesWidgetData?) -> some View {
        ViewThatFits(in: .vertical) {
            if family != .systemSmall, (data?.tasks.count ?? 0) > rowLimit {
                list(data, limit: rowLimit + 1, titleLines: 2).fixedSize(horizontal: false, vertical: true)
            }
            list(data, limit: rowLimit, titleLines: 2).fixedSize(horizontal: false, vertical: true)
            list(data, limit: rowLimit, titleLines: 1)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
    }

    private func list(_ data: JarvisNotesWidgetData?, limit: Int, titleLines: Int) -> some View {
        VStack(alignment: .leading, spacing: family == .systemSmall ? 8 : 10) {
            if let data, !data.tasks.isEmpty {
                ForEach(data.tasks.prefix(limit)) { task in row(task, future: false, titleLines: titleLines) }
            } else {
                Label {
                    Text(JarvisWidgetCopy.upToDate.text(language: entry.language)).font(.subheadline.weight(.semibold))
                } icon: {
                    JarvisIcon(.checkmark).foregroundStyle(JarvisPalette.shared.primaryColor)
                }
            }
            if let next = data?.futureTasks?.first {
                Divider()
                row(next, future: true, titleLines: titleLines)
            }
        }
    }

    private func row(_ task: JarvisNotesWidgetData.Task, future: Bool, titleLines: Int) -> some View {
        let title = Text(JarvisTaskTitle.plain(task.title)).font(.subheadline.weight(.semibold)).lineLimit(titleLines)
        let due = Text(JarvisWidgetPhrase.due(task, future: future, language: entry.language))
            .font(.caption).monospacedDigit().lineLimit(1).foregroundStyle(JarvisWidgetPalette.secondaryText)
        return Group {
            if family == .systemSmall {
                VStack(alignment: .leading, spacing: 1) {
                    title
                    due
                }
            } else {
                HStack(alignment: .firstTextBaseline, spacing: 7) {
                    JarvisIcon(future ? .circle : .circleFill)
                        .jarvisThemeFont(points: 6).foregroundStyle(JarvisPalette.shared.primaryColor)
                        .alignmentGuide(.firstTextBaseline) { $0[.bottom] + 2 }
                        .accessibilityHidden(true)
                    title.frame(maxWidth: .infinity, alignment: .leading)
                    due.layoutPriority(1)
                }
            }
        }
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("widget.tasks.row.\(task.id)")
    }
}
