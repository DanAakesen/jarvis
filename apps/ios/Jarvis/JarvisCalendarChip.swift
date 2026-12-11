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
            Text(title).jarvisType(.tag).lineLimit(1)
            if let trailingImage { JarvisIcon(systemName: trailingImage) }
        }
        .foregroundStyle(isOn ? palette.ink : palette.inkMuted)
        .padding(.horizontal, theme.spacing.compact)
        .frame(minHeight: JarvisCalendarMetrics.chipHeight)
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

/// What an event block is drawn for. Colour carries the calendar; the words carry the meaning.
enum JarvisCalendarBlockTone {
    /// An event in its calendar's colour.
    case calendar(Color)
    /// The new event being created.
    case draft
    /// An event on Home's day line.
    case accent
    /// A task on Home's day line.
    case task
}

/// The one event block (#2436): Week events and all-day chips, the new-event block, Month's pills and the blocks on
/// Home's day line. The text keeps `JarvisCalendarMetrics.blockInset` from every edge, so it never touches the
/// block; the title is the `micro` role (12 pt) and a short block still holds one readable line
/// (`minimumEventHeight`). `height` nil hugs the text. A block narrower than `narrowBlockWidth` (events side by side)
/// keeps only `narrowBlockInset` at the sides and wraps its title at any character, clipped by the block, so it shows
/// the first letters and never only "…".
struct JarvisCalendarEventBlock: View {
    let title: String
    var detail: String?
    let tone: JarvisCalendarBlockTone
    var height: CGFloat?
    var titleLines = 1
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    @State private var width: CGFloat = .infinity

    private var isNarrow: Bool { width < JarvisCalendarMetrics.narrowBlockWidth }

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: theme.radius.scaled(JarvisCalendarMetrics.eventRadius), style: .continuous)
        VStack(alignment: .leading, spacing: 0) {
            if isNarrow {
                // A break opportunity after every character: the title fills the narrow block line by line and the
                // block clips what does not fit, instead of truncating to an ellipsis.
                Text(title.map(String.init).joined(separator: "\u{200B}"))
                    .jarvisType(.micro)
                    .foregroundStyle(ink)
                    .lineLimit(height == nil ? titleLines : nil)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityLabel(title)
            } else {
                Text(title)
                    .jarvisType(.micro)
                    .foregroundStyle(ink)
                    .lineLimit(titleLines)
            }
            if let detail, !isNarrow {
                Text(detail)
                    .font(JarvisFont.font(size: 11))
                    .monospacedDigit()
                    .foregroundStyle(design.palette.inkMuted)
                    .lineLimit(1)
            }
        }
        .padding(.horizontal, isNarrow ? JarvisCalendarMetrics.narrowBlockInset : JarvisCalendarMetrics.blockInset.horizontal)
        .padding(.vertical, JarvisCalendarMetrics.blockInset.vertical)
        .frame(maxWidth: .infinity, alignment: .topLeading)
        .frame(height: height, alignment: .topLeading)
        .background(fill, in: shape)
        .overlay(shape.strokeBorder(ring.color, lineWidth: ring.width))
        .clipShape(shape)
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width = $0 }
    }

    private var ink: Color {
        let palette = design.palette
        switch tone {
        case .calendar: return palette.ink
        case .draft, .accent: return palette.accentInk
        case .task: return palette.inkMuted
        }
    }

    private var fill: Color {
        let palette = design.palette
        switch tone {
        case .calendar(let colour): return colour.mix(with: palette.surface, by: 1 - JarvisCalendarMetrics.blockMix)
        case .draft: return palette.accent.opacity(JarvisCalendarMetrics.blockMix + 0.04)
        case .accent: return palette.accentSoft
        case .task: return palette.fillSelected
        }
    }

    private var ring: (color: Color, width: CGFloat) {
        let palette = design.palette
        switch tone {
        case .calendar(let colour): return (colour.opacity(JarvisCalendarMetrics.blockRing), JarvisCalendarMetrics.eventRing)
        case .draft: return (palette.accent, JarvisCalendarMetrics.nowLineHeight)
        case .accent: return (palette.accent.opacity(0.45), JarvisCalendarMetrics.eventRing)
        case .task: return (palette.inkMuted, JarvisCalendarMetrics.eventRing)
        }
    }
}
