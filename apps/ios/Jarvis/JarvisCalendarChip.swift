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
}

/// The one event block (#2436): day-view events and all-day chips, the new-event block and Month's pills. The
/// text keeps `JarvisCalendarMetrics.blockInset` from every edge, so it never touches the block; the title and time
/// are the `event` role (11 pt, the Calendar grid's exception to the size floor, regular, #2455) and a
/// short block still holds one readable line (`minimumEventHeight`). `height` nil hugs the text. A block narrower than
/// `narrowBlockWidth` (events side by side) keeps only `narrowBlockInset` at the sides and shows its title in whole
/// lines (`JarvisNarrowTitle`, #2449): words stay whole where they fit, a longer word breaks in as few pieces of at
/// least three letters as fit (the last at least two), and only the lines that fit the block's height are drawn, so
/// no line is cut in half. A block too narrow for three letters cuts the word with "…" and shows no more (#2455).
struct JarvisCalendarEventBlock: View {
    let title: String
    var detail: String?
    let tone: JarvisCalendarBlockTone
    var height: CGFloat?
    var titleLines = 1
    /// Keeps the fill opaque over a personal backdrop, for a block lying over another event.
    var isSolid = false
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    @State private var width: CGFloat = .infinity
    /// The title's size at the current text size, to measure the narrow lines with the face it is drawn in.
    @ScaledMetric(relativeTo: JarvisFont.textStyle(.event))
    private var titleSize = CGFloat(JarvisDesignTokens.typeStyle(.event).size)

    private var isNarrow: Bool { width < JarvisCalendarMetrics.narrowBlockWidth }

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: theme.radius.scaled(JarvisCalendarMetrics.eventRadius), style: .continuous)
        VStack(alignment: .leading, spacing: 0) {
            if isNarrow {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(narrowLines.enumerated()), id: \.offset) { _, line in
                        Text(line).jarvisType(.event).lineLimit(1).fixedSize()
                    }
                }
                .foregroundStyle(ink)
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(title)
            } else {
                Text(title)
                    .jarvisType(.event)
                    .foregroundStyle(ink)
                    .lineLimit(titleLines)
            }
            if let detail, !isNarrow {
                Text(detail)
                    .jarvisType(.event)
                    .monospacedDigit()
                    .foregroundStyle(design.palette.inkMuted)
                    .lineLimit(1)
            }
        }
        .padding(.horizontal, isNarrow ? JarvisCalendarMetrics.narrowBlockInset : JarvisCalendarMetrics.blockInset.horizontal)
        .padding(.vertical, JarvisCalendarMetrics.blockInset.vertical)
        .frame(maxWidth: .infinity, alignment: .topLeading)
        .frame(height: height, alignment: .topLeading)
        .background { ground(shape) }
        .overlay(shape.strokeBorder(ring.color, lineWidth: ring.width))
        .clipShape(shape)
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width = $0 }
    }

    /// The title's lines in a narrow block: as many whole lines as the block's height holds (`titleLines` when it hugs
    /// the text), each measured in the title's face and tracking against the room between the narrow insets.
    private var narrowLines: [String] {
        let style = JarvisDesignTokens.typeStyle(.event)
        let font = UIFont(name: JarvisFont.name(style.weight, mono: style.isMono), size: titleSize)
            ?? UIFont.systemFont(ofSize: titleSize)
        let attributes: [NSAttributedString.Key: Any] = [.font: font, .kern: CGFloat(style.size * style.tracking)]
        let room = width - 2 * JarvisCalendarMetrics.narrowBlockInset
        let maxLines = height.map { height in
            max(1, Int(((height - 2 * JarvisCalendarMetrics.blockInset.vertical) / font.lineHeight).rounded(.down)))
        } ?? titleLines
        return JarvisNarrowTitle.lines(title, maxLines: maxLines) { line in
            ceil((line as NSString).size(withAttributes: attributes).width) <= room
        }
    }

    private var ink: Color {
        let palette = design.palette
        switch tone {
        case .calendar: return palette.ink
        case .draft: return palette.accentInk
        }
    }

    @ViewBuilder private func ground(_ shape: RoundedRectangle) -> some View {
        let palette = design.palette
        switch tone {
        case .calendar(let colour):
            let tinted = colour.mix(with: palette.surface, by: 1 - JarvisCalendarMetrics.blockMix)
            if isSolid {
                // Hides the event underneath, but follows the backdrop like its neighbours.
                JarvisFloatingFill(shape: shape, color: tinted)
            } else {
                shape.fill(JarvisSurfaceStyle(color: tinted))
            }
        case .draft:
            // Already see-through by its own opacity.
            shape.fill(palette.accent.opacity(JarvisCalendarMetrics.blockMix + 0.04))
        }
    }

    private var ring: (color: Color, width: CGFloat) {
        let palette = design.palette
        switch tone {
        case .calendar(let colour): return (colour.opacity(JarvisCalendarMetrics.blockRing), JarvisCalendarMetrics.eventRing)
        case .draft: return (palette.accent, JarvisCalendarMetrics.nowLineHeight)
        }
    }
}
