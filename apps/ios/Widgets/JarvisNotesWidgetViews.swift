import JarvisCore
import SwiftUI
import WidgetKit

private func freshness(_ date: Date, stale: Bool, language: JarvisAppLanguage) -> String? {
    stale ? JarvisWidgetFormat.updated(date, language: language) : nil
}

/// The "Updated HH:mm" line a stale widget shows under its content.
struct JarvisWidgetFreshnessLine: View {
    let text: String?

    var body: some View {
        if let text {
            Text(text)
                .font(.caption2)
                .foregroundStyle(JarvisWidgetPalette.secondaryText)
                .lineLimit(1)
                .minimumScaleFactor(0.7)
        }
    }
}

/// One list row in the Software Factory style: a small dot, the title and one muted line.
struct JarvisWidgetListRow: View {
    let dot: Color
    let title: String
    var detail: String?

    var body: some View {
        HStack(spacing: 8) {
            Circle().fill(dot).frame(width: 7, height: 7)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 1) {
                Text(title).font(.subheadline.weight(.semibold)).lineLimit(1)
                if let detail {
                    Text(detail).font(.caption).foregroundStyle(JarvisWidgetPalette.secondaryText).lineLimit(1)
                }
            }
            Spacer(minLength: 4)
        }
        .accessibilityElement(children: .combine)
    }
}

/// Rows inside one outlined, rounded container with hairline separators, as the Software Factory page lists them.
struct JarvisWidgetOutlinedList<Content: View>: View {
    @ViewBuilder let content: Content

    var body: some View {
        VStack(alignment: .leading, spacing: 6) { content }
            .padding(.horizontal, 10)
            .padding(.vertical, 8)
            .frame(maxWidth: .infinity, alignment: .leading)
            .overlay {
                RoundedRectangle(cornerRadius: 12)
                    .strokeBorder(Color.secondary.opacity(0.35), lineWidth: 0.5)
            }
            .padding(.leading, 8)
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
                layout(nil, stale: false)
            } else {
                JarvisWidgetStateView(state: entry.notes, language: entry.language, emptyCopy: .upToDate, skeletonRows: rowLimit) { data, stale in
                    layout(data, stale: stale)
                        .jarvisWidgetStaleAppearance(stale)
                }
            }
        }
        .jarvisWidgetSurface()
    }

    private func layout(_ data: JarvisNotesWidgetData?, stale: Bool) -> some View {
        ViewThatFits(in: .vertical) {
            if family != .systemSmall, (data?.tasks.count ?? 0) > rowLimit {
                list(data, stale: stale, limit: rowLimit + 1, titleLines: 2).fixedSize(horizontal: false, vertical: true)
            }
            list(data, stale: stale, limit: rowLimit, titleLines: 2).fixedSize(horizontal: false, vertical: true)
            list(data, stale: stale, limit: rowLimit, titleLines: 1)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
    }

    private func list(_ data: JarvisNotesWidgetData?, stale: Bool, limit: Int, titleLines: Int) -> some View {
        VStack(alignment: .leading, spacing: family == .systemSmall ? 8 : 10) {
            if let data, !data.tasks.isEmpty {
                ForEach(data.tasks.prefix(limit)) { task in row(task, future: false, titleLines: titleLines) }
            } else {
                Label {
                    Text(JarvisWidgetCopy.upToDate.text(language: entry.language)).font(.subheadline.weight(.semibold))
                } icon: {
                    Image(systemName: "checkmark").foregroundStyle(JarvisPalette.shared.primaryColor)
                }
            }
            if let next = data?.futureTasks?.first {
                Divider()
                row(next, future: true, titleLines: titleLines)
            }
            if let data, stale {
                JarvisWidgetFreshnessLine(text: freshness(data.generatedAt, stale: true, language: entry.language))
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
                    Image(systemName: future ? "circle" : "circle.fill")
                        .font(.system(size: 6)).foregroundStyle(JarvisPalette.shared.primaryColor)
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
