import JarvisCore
import SwiftUI

enum JarvisMailRowMetrics {
    static let dotColumn: CGFloat = 30
    static let dotColumnSelecting: CGFloat = 24
    static let dot: CGFloat = 9
    static let pickColumn: CGFloat = 34
    static let pick: CGFloat = 20
    static let pickRing: CGFloat = 1.5
    static let lineSpacing: CGFloat = 1
    static let trailing: CGFloat = 16
    static let dividerHeight: CGFloat = 1
    static let tagPadding: CGFloat = 5
    static let tagRadius: CGFloat = 4
    static let mark: CGFloat = 14
}

/// One conversation in the list: unread dot, sender, time, subject, marks and preview.
struct JarvisMailRowView: View {
    let row: JarvisMailRow
    let time: String
    var tag: String?
    var isSelecting = false
    var isSelected = false
    var showsDivider = true
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        let palette = design.palette
        HStack(alignment: .top, spacing: 0) {
            if isSelecting {
                pick.frame(width: JarvisMailRowMetrics.pickColumn, alignment: .trailing)
            }
            Circle()
                .fill(palette.accent)
                .frame(width: JarvisMailRowMetrics.dot, height: JarvisMailRowMetrics.dot)
                .scaleEffect(row.isUnread ? 1 : 0)
                .frame(width: isSelecting ? JarvisMailRowMetrics.dotColumnSelecting : JarvisMailRowMetrics.dotColumn,
                       height: JarvisMailRowMetrics.pick)
            VStack(alignment: .leading, spacing: JarvisMailRowMetrics.lineSpacing) {
                firstLine
                HStack(spacing: theme.spacing.small) {
                    Text(row.subject.isEmpty ? "No subject" : row.subject)
                        .font(JarvisFont.font(.bodySmall, weight: row.isUnread ? .medium : .regular))
                        .foregroundStyle(row.isUnread ? palette.ink : palette.inkMuted)
                        .lineLimit(1)
                    Spacer(minLength: 0)
                    marks
                }
                HStack(spacing: theme.spacing.xSmall) {
                    if let tag {
                        Text(tag)
                            .jarvisType(.micro)
                            .foregroundStyle(palette.inkMuted)
                            .padding(.horizontal, JarvisMailRowMetrics.tagPadding)
                            .background(palette.fillControl,
                                        in: RoundedRectangle(cornerRadius: theme.radius.scaled(JarvisMailRowMetrics.tagRadius)))
                            .lineLimit(1)
                    }
                    Text(row.snippet)
                        .font(JarvisFont.font(.caption, weight: .regular))
                        .foregroundStyle(palette.inkFaint)
                        .lineLimit(1)
                }
            }
        }
        .padding(.vertical, theme.spacing.listRowVertical)
        .padding(.trailing, JarvisMailRowMetrics.trailing)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(isSelected ? palette.accentSoft : Color.clear)
        .overlay(alignment: .top) {
            if showsDivider {
                Rectangle().fill(palette.line)
                    .frame(height: JarvisMailRowMetrics.dividerHeight)
                    .padding(.leading, JarvisMailRowMetrics.dotColumn)
            }
        }
        .contentShape(Rectangle())
        .jarvisMotion(.base, value: row.isUnread)
        .jarvisMotion(.base, value: isSelecting)
    }

    private var pick: some View {
        let palette = design.palette
        return ZStack {
            if isSelected {
                Circle().fill(palette.accent)
                JarvisIcon(.checkmark).font(JarvisFont.glyph(size: 11, weight: .semibold)).foregroundStyle(palette.onAccent)
            } else {
                Circle().strokeBorder(palette.lineStrong, lineWidth: JarvisMailRowMetrics.pickRing)
            }
        }
        .frame(width: JarvisMailRowMetrics.pick, height: JarvisMailRowMetrics.pick)
        .accessibilityHidden(true)
    }

    private var firstLine: some View {
        let palette = design.palette
        return HStack(alignment: .firstTextBaseline, spacing: theme.spacing.small) {
            HStack(alignment: .firstTextBaseline, spacing: theme.spacing.xSmall) {
                if row.isDraft {
                    Text("Draft ·")
                        .font(JarvisFont.font(.body, weight: .medium))
                        .foregroundStyle(palette.critical)
                }
                Text(row.sender)
                    .font(JarvisFont.font(.body, weight: row.isUnread ? .semibold : .regular))
                    .foregroundStyle(palette.ink)
                    .lineLimit(1)
                if row.count > 1 {
                    Text("\(row.count)").jarvisType(.caption).foregroundStyle(palette.inkFaint)
                }
            }
            Spacer(minLength: 0)
            Text(time)
                .font(JarvisFont.font(.micro, weight: row.isUnread ? .medium : .regular))
                .foregroundStyle(row.isUnread ? palette.accentInk : palette.inkFaint)
                .monospacedDigit()
        }
    }

    @ViewBuilder private var marks: some View {
        let palette = design.palette
        if row.hasAttachments {
            JarvisIcon(.paperclip)
                .font(JarvisFont.glyph(size: JarvisMailRowMetrics.mark))
                .foregroundStyle(palette.inkFaint)
        }
        if row.isStarred {
            JarvisIcon(.starFill)
                .font(JarvisFont.glyph(size: JarvisMailRowMetrics.mark))
                .foregroundStyle(palette.accentInk)
        }
    }
}
