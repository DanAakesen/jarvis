import JarvisCore
import SwiftUI

/// The Graph's words. English only, like the rest of the app.
enum JarvisNotesGraphStrings {
    static let openInNotes = "Open in Notes"
    static let note = "Note"
    static let hint = "Drag to turn, pinch to zoom, tap a point to select it"
    static let shown = "Shown"
    static let hidden = "Hidden"
    static let allHidden = "Every folder is hidden"
    static let allHiddenMessage = "Tap a folder to show it again."
    static let showAll = "Show all"
    static let turnLeft = "Turn left"
    static let turnRight = "Turn right"

    static func links(_ count: Int) -> String { count == 1 ? "1 link" : "\(count) links" }
    static func edited(_ when: String) -> String { "edited \(when)" }
    static func moreLinks(_ count: Int) -> String { "+\(count)" }

    static func label(notes: Int, folders: Int) -> String {
        "Graph of the vault, \(notes) \(notes == 1 ? "note" : "notes") in \(folders) \(folders == 1 ? "folder" : "folders")"
    }

    /// "edited 14:05" today, the weekday within the last week, otherwise the date.
    static func when(_ value: String, now: Date = Date()) -> String? {
        let fractional = ISO8601DateFormatter()
        fractional.formatOptions.insert(.withFractionalSeconds)
        guard let date = fractional.date(from: value) ?? ISO8601DateFormatter().date(from: value) else { return nil }
        let calendar = Calendar.current
        let locale = JarvisAppLanguage.default.locale
        if calendar.isDate(date, inSameDayAs: now) {
            return date.formatted(.dateTime.hour(.twoDigits(amPM: .omitted)).minute().locale(locale))
        }
        if let days = calendar.dateComponents([.day], from: date, to: now).day, days >= 0, days < 7 {
            return date.formatted(.dateTime.weekday(.abbreviated).locale(locale))
        }
        if calendar.isDate(date, equalTo: now, toGranularity: .year) {
            return date.formatted(.dateTime.day().month(.abbreviated).locale(locale))
        }
        return date.formatted(.dateTime.day().month(.abbreviated).year().locale(locale))
    }
}

/// Sizes from the card (`.jv-pchips .jv-chip`, `.jv-pgsel` in `bundle.css`) that the shared tokens do not name.
private enum JarvisNotesGraphMetrics {
    /// Phone filter chips are 28 pt high; the folder chips pad 8 pt.
    static let chipHeight: CGFloat = 28
    static let chipPadding = CGFloat(JarvisDesignTokens.Space.s2)
    static let chipGap: CGFloat = 5
    static let swatch = CGFloat(JarvisDesignTokens.Space.s2)
    static let linkChipLimit = 8
}

/// A folder or link chip of the Graph (`.jv-chip` with a colour swatch, and the folder's count in ink-faint). Pressed
/// is accent-soft, as `JarvisChip`. Drawn 28 pt high inside a 44 pt touch target.
struct JarvisNotesGraphChip: View {
    let title: String
    let swatch: Color
    var count: Int?
    var isOn = true
    var isToggle = true
    var identifier = ""
    let action: () -> Void
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    /// The row spacing that leaves the design's compact gap between the drawn chips; the touch targets overlap.
    static func rowSpacing(_ theme: JarvisSwiftUITheme) -> CGFloat {
        theme.spacing.compact - (theme.size.touchTarget - JarvisNotesGraphMetrics.chipHeight)
    }

    var body: some View {
        let palette = design.palette
        let shape = RoundedRectangle(cornerRadius: theme.radius.control, style: .continuous)
        let pressed = isToggle && isOn
        Button(action: action) {
            HStack(spacing: JarvisNotesGraphMetrics.chipGap) {
                Circle().fill(swatch)
                    .frame(width: JarvisNotesGraphMetrics.swatch, height: JarvisNotesGraphMetrics.swatch)
                    .opacity(isOn ? 1 : 0.45)
                    .accessibilityHidden(true)
                Text(verbatim: title).jarvisType(.caption).lineLimit(1)
                if let count {
                    Text(verbatim: count.formatted()).jarvisType(.caption).monospacedDigit()
                        .foregroundStyle(palette.inkFaint)
                }
            }
            .foregroundStyle(pressed ? palette.ink : palette.inkMuted)
            .padding(.horizontal, JarvisNotesGraphMetrics.chipPadding)
            .frame(height: JarvisNotesGraphMetrics.chipHeight)
            .background {
                shape.fill(pressed ? palette.accentSoft : Color.clear)
                    .overlay { shape.strokeBorder(pressed ? Color.clear : palette.line, lineWidth: 1) }
            }
            .frame(minHeight: theme.size.touchTarget)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(pressed ? .isSelected : [])
        .accessibilityIdentifier(identifier)
    }
}

/// Chips that wrap onto more rows, centred or leading. Rows sit `rowSpacing` apart inside their touch targets.
struct JarvisNotesGraphChipFlow: Layout {
    var spacing: CGFloat
    var rowSpacing: CGFloat
    var centred = true

    private func rows(_ subviews: Subviews, width: CGFloat) -> [[(Int, CGSize)]] {
        var rows: [[(Int, CGSize)]] = [[]]
        var used: CGFloat = 0
        for (index, subview) in subviews.enumerated() {
            let size = subview.sizeThatFits(.unspecified)
            if !rows[rows.count - 1].isEmpty && used + spacing + size.width > width {
                rows.append([])
                used = 0
            }
            used += (rows[rows.count - 1].isEmpty ? 0 : spacing) + size.width
            rows[rows.count - 1].append((index, size))
        }
        return rows
    }

    private func rowWidth(_ row: [(Int, CGSize)]) -> CGFloat {
        var total: CGFloat = 0
        for (_, size) in row { total += size.width }
        return total + spacing * CGFloat(max(0, row.count - 1))
    }

    private func rowHeight(_ row: [(Int, CGSize)]) -> CGFloat {
        var tallest: CGFloat = 0
        for (_, size) in row { tallest = max(tallest, size.height) }
        return tallest
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let all = rows(subviews, width: proposal.width ?? .infinity)
        var height: CGFloat = rowSpacing * CGFloat(max(0, all.count - 1))
        var widest: CGFloat = 0
        for row in all {
            height += rowHeight(row)
            widest = max(widest, rowWidth(row))
        }
        return CGSize(width: proposal.width ?? widest, height: height)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var y = bounds.minY
        for row in rows(subviews, width: bounds.width) {
            let width = rowWidth(row), height = rowHeight(row)
            var x = centred ? bounds.minX + (bounds.width - width) / 2 : bounds.minX
            for (index, size) in row {
                subviews[index].place(at: CGPoint(x: x, y: y + (height - size.height) / 2), anchor: .topLeading,
                                      proposal: ProposedViewSize(size))
                x += size.width + spacing
            }
            y += height + rowSpacing
        }
    }
}

/// A tapped point (ScreenPhoneGraph, third phone): its folder colour and title with Open in Notes, then what it is,
/// where it is, how many links and when it was edited, then its links as chips. Tapping a link goes to that point.
struct JarvisNotesGraphSelectionCard: View {
    let node: KnowledgeGraphNode
    let swatch: Color
    let linkCount: Int
    let links: [(node: KnowledgeGraphNode, swatch: Color)]
    let onOpen: () -> Void
    let onSelect: (KnowledgeGraphNode) -> Void
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    private var meta: String {
        let path = node.path.split(separator: "/").joined(separator: " / ")
        var parts = [JarvisNotesGraphStrings.note, path, JarvisNotesGraphStrings.links(linkCount)]
        if let when = JarvisNotesGraphStrings.when(node.updatedAt) { parts.append(JarvisNotesGraphStrings.edited(when)) }
        return parts.joined(separator: " · ")
    }

    var body: some View {
        let palette = design.palette
        let shown = links.prefix(JarvisNotesGraphMetrics.linkChipLimit)
        JarvisPanel(isFlush: true) {
            VStack(alignment: .leading, spacing: theme.spacing.small) {
                HStack(spacing: theme.spacing.small) {
                    Circle().fill(swatch)
                        .frame(width: JarvisNotesGraphMetrics.swatch, height: JarvisNotesGraphMetrics.swatch)
                        .accessibilityHidden(true)
                    Text(verbatim: node.title).jarvisType(.heading).foregroundStyle(palette.ink).lineLimit(2)
                        .accessibilityAddTraits(.isHeader)
                    Spacer(minLength: theme.spacing.small)
                    Button(JarvisNotesGraphStrings.openInNotes, action: onOpen)
                        .buttonStyle(JarvisDesignButtonStyle(.standard, isSmall: true))
                        .accessibilityIdentifier("notes.graph.open")
                }
                Text(verbatim: meta)
                    .font(JarvisFont.font(size: CGFloat(JarvisDesignTokens.typeStyle(.caption).size)))
                    .foregroundStyle(palette.inkMuted)
                    .fixedSize(horizontal: false, vertical: true)
                if !shown.isEmpty {
                    JarvisNotesGraphChipFlow(spacing: theme.spacing.compact, rowSpacing: JarvisNotesGraphChip.rowSpacing(theme),
                                             centred: false) {
                        ForEach(Array(shown.enumerated()), id: \.element.node.id) { _, link in
                            JarvisNotesGraphChip(title: link.node.title, swatch: link.swatch, isToggle: false,
                                                 identifier: "notes.graph.link.\(link.node.id)") { onSelect(link.node) }
                        }
                        if links.count > shown.count {
                            Text(verbatim: JarvisNotesGraphStrings.moreLinks(links.count - shown.count))
                                .jarvisType(.caption).foregroundStyle(palette.inkFaint)
                                .frame(minHeight: theme.size.touchTarget)
                        }
                    }
                }
            }
            .padding(theme.spacing.medium)
        }
        .accessibilityIdentifier("notes.graph.selection")
    }
}
