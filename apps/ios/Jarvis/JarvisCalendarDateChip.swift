import SwiftUI

/// A date or time in the editor's rows, drawn as a small field like the design's "Mon 7 Dec" and "13:00". The system
/// picker lies over it, almost clear, so a tap opens the picker without its large pill showing.
struct JarvisCalendarDateChip: View {
    let title: String
    let text: String
    let selection: Binding<Date>
    var minimum: Date?
    let components: DatePickerComponents
    var identifier = ""

    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: theme.radius.control, style: .continuous)
        Text(text)
            .font(JarvisFont.font(size: 12, weight: .medium))
            .monospacedDigit()
            .foregroundStyle(design.palette.ink)
            .lineLimit(1)
            .fixedSize()
            .padding(.horizontal, JarvisCalendarMetrics.dateChipPadding)
            .frame(height: JarvisCalendarMetrics.dateChipHeight)
            .background(design.palette.fillSelected, in: shape)
            .overlay { picker.mask { shape } }
            .padding(.vertical, JarvisCalendarMetrics.chipHitInset)
            .accessibilityElement(children: .contain)
    }

    @ViewBuilder private var picker: some View {
        Group {
            if let minimum {
                DatePicker(title, selection: selection, in: minimum..., displayedComponents: components)
            } else {
                DatePicker(title, selection: selection, displayedComponents: components)
            }
        }
        .labelsHidden()
        .scaleEffect(JarvisCalendarMetrics.datePickerCover)
        .opacity(0.02)
        .accessibilityIdentifier(identifier)
    }
}
