import JarvisCore
import SwiftUI

/// The look of a chip in the editor's rows: the shared `JarvisChip` drawing, but with a 32 pt row instead of the 44 pt
/// touch minimum, so the short editor stays short.
struct JarvisCalendarChipLabel: View {
    let title: String
    var systemImage: String?
    var trailingImage: String?
    var isOn = false

    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        let palette = design.palette
        let shape = RoundedRectangle(cornerRadius: theme.radius.control, style: .continuous)
        HStack(spacing: theme.spacing.xSmall) {
            if let systemImage { JarvisIcon(systemName: systemImage) }
            Text(title).font(JarvisFont.font(size: 12, weight: .medium)).lineLimit(1)
            if let trailingImage { JarvisIcon(systemName: trailingImage) }
        }
        .foregroundStyle(isOn ? palette.ink : palette.inkMuted)
        .padding(.horizontal, theme.spacing.compact)
        .frame(height: JarvisCalendarMetrics.chipHeight)
        .background {
            shape.fill(isOn ? palette.accentSoft : Color.clear)
                .overlay { shape.strokeBorder(isOn ? Color.clear : palette.line, lineWidth: 1) }
        }
        .padding(.vertical, JarvisCalendarMetrics.chipHitInset)
        .contentShape(Rectangle())
    }
}

struct JarvisCalendarChip: View {
    let title: String
    var systemImage: String?
    var isOn = false
    var identifier = ""
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            JarvisCalendarChipLabel(title: title, systemImage: systemImage, isOn: isOn)
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(isOn ? .isSelected : [])
        .accessibilityIdentifier(identifier)
    }
}
