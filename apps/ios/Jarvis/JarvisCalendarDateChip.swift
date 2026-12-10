import SwiftUI

/// A date or time in the editor's rows, drawn as a small field like the design's "Mon 7 Dec" and "13:00". A tap opens
/// the system picker in a popover, so nothing of the picker shows behind the chip.
struct JarvisCalendarDateChip: View {
    let title: String
    let text: String
    let selection: Binding<Date>
    var minimum: Date?
    let components: DatePickerComponents
    var identifier = ""

    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    @State private var isOpen = false

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: theme.radius.control, style: .continuous)
        Button { isOpen = true } label: {
            Text(text)
                .font(JarvisFont.font(size: 12, weight: .medium))
                .monospacedDigit()
                .foregroundStyle(design.palette.ink)
                .lineLimit(1)
                .fixedSize()
                .padding(.horizontal, JarvisCalendarMetrics.dateChipPadding)
                .frame(height: JarvisCalendarMetrics.dateChipHeight)
                .background(design.palette.fillSelected, in: shape)
                .padding(.vertical, JarvisCalendarMetrics.chipHitInset)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(title)
        .accessibilityValue(text)
        .accessibilityIdentifier(identifier)
        .popover(isPresented: $isOpen) {
            picker
                .padding(theme.spacing.small)
                .presentationCompactAdaptation(.popover)
        }
    }

    @ViewBuilder private var picker: some View {
        if components == .hourAndMinute {
            field.datePickerStyle(.wheel)
        } else {
            field.datePickerStyle(.graphical)
        }
    }

    @ViewBuilder private var field: some View {
        Group {
            if let minimum {
                DatePicker(title, selection: selection, in: minimum..., displayedComponents: components)
            } else {
                DatePicker(title, selection: selection, displayedComponents: components)
            }
        }
        .labelsHidden()
    }
}
