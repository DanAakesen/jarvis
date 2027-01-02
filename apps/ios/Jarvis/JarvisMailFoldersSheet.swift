import JarvisCore
import SwiftUI

private enum JarvisMailFoldersMetrics {
    static let rowVertical: CGFloat = 10
    static let icon: CGFloat = 19
    static let iconColumn: CGFloat = 22
}

/// Folders, Jarvis's suggestions and the Gmail labels.
struct JarvisMailFoldersSheet: View {
    let store: JarvisMailStore
    let onClose: () -> Void

    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    private struct Entry: Identifiable {
        let place: JarvisMailPlace
        let symbol: String
        var id: String {
            switch place {
            case .folder(let folder): folder.rawValue
            case .label(let id): id
            }
        }
    }

    private static let folders = [
        Entry(place: .folder(.inbox), symbol: "tray"),
        Entry(place: .folder(.starred), symbol: "star"),
        Entry(place: .folder(.sent), symbol: "paperplane"),
        Entry(place: .folder(.drafts), symbol: "doc"),
        Entry(place: .folder(.archive), symbol: "archivebox"),
        Entry(place: .folder(.spam), symbol: "xmark.octagon"),
        Entry(place: .folder(.trash), symbol: "trash")
    ]

    private static let suggestions = [
        Entry(place: .folder(.needsReply), symbol: "arrowshape.turn.up.left"),
        Entry(place: .folder(.waiting), symbol: "clock")
    ]

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: theme.spacing.small) {
                group(Self.folders)
                heading("Suggestions")
                group(Self.suggestions)
                if !store.labels.isEmpty {
                    heading("Labels")
                    group(store.labels.map { Entry(place: .label($0.id), symbol: "tag") })
                }
            }
            .padding(.horizontal, theme.spacing.medium)
            .padding(.vertical, theme.spacing.large)
        }
        .jarvisSheetChrome(detents: [.medium, .large], dragIndicator: .visible)
        .task {
            await store.loadLabels()
            await store.loadNeedsReplyCount()
        }
        .accessibilityIdentifier("mail.foldersSheet")
    }

    private func heading(_ text: String) -> some View {
        Text(text)
            .jarvisType(.caption)
            .foregroundStyle(design.palette.inkFaint)
            .padding(.horizontal, theme.spacing.small)
            .padding(.top, theme.spacing.small)
            .accessibilityAddTraits(.isHeader)
    }

    private func group(_ entries: [Entry]) -> some View {
        JarvisRowGroup {
            ForEach(entries) { entry in
                if entry.id != entries.first?.id { JarvisDivider() }
                row(entry)
            }
        }
    }

    private func count(_ place: JarvisMailPlace) -> Int? {
        let value: Int? = switch place {
        case .folder(.inbox): store.unreadCounts["INBOX"]
        case .folder(.spam): store.unreadCounts["SPAM"]
        case .folder(.needsReply): store.needsReplyCount
        default: nil
        }
        return value.flatMap { $0 > 0 ? $0 : nil }
    }

    private func row(_ entry: Entry) -> some View {
        let palette = design.palette
        let isCurrent = store.place == entry.place
        let title = JarvisMailFormat.title(entry.place, labels: store.labels)
        let number = count(entry.place)
        return JarvisRowButton(identifier: "mail.folder." + entry.id, action: {
            onClose()
            Task { await store.show(entry.place) }
        }) {
            HStack(spacing: theme.spacing.medium) {
                JarvisIcon(systemName: entry.symbol)
                    .font(JarvisFont.glyph(size: JarvisMailFoldersMetrics.icon))
                    .foregroundStyle(isCurrent ? palette.accentInk : palette.inkMuted)
                    .frame(width: JarvisMailFoldersMetrics.iconColumn)
                    .accessibilityHidden(true)
                Text(title)
                    .jarvisType(.body)
                    .foregroundStyle(palette.ink)
                    .frame(maxWidth: .infinity, alignment: .leading)
                if let number {
                    Text("\(number)")
                        .jarvisType(.caption)
                        .monospacedDigit()
                        .foregroundStyle(palette.inkFaint)
                }
            }
            .padding(.horizontal, theme.spacing.medium)
            .padding(.vertical, JarvisMailFoldersMetrics.rowVertical)
            .background(isCurrent ? palette.accentSoft : Color.clear)
        }
        .accessibilityAddTraits(isCurrent ? .isSelected : [])
    }
}
