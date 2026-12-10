import JarvisCore
import SwiftUI
import UIKit

/// Sizes of the Settings rows from the approved cards. Everything else comes from the theme and the palette.
enum JarvisSettingsLayout {
    static let dot: CGFloat = 6
    static let optionHeight: CGFloat = 36
    static let valueWidth: CGFloat = 44
    static let sliderMinimum: CGFloat = 72
    static let choiceMaximum: CGFloat = 220
    static let hueHeight: CGFloat = 8
    static let hueThumb: CGFloat = 20
    static let hexWidth: CGFloat = 96
    static let swatch: CGFloat = 20
    static let editorMinimum: CGFloat = 96
    static let insetOutline: CGFloat = 1.5
}

/// The mark on a field whose change is not saved yet: a small caution dot with a text label for assistive tech.
struct JarvisSettingsDot: View {
    @Environment(\.jarvisDesign) private var design

    var body: some View {
        Circle()
            .fill(design.palette.caution)
            .frame(width: JarvisSettingsLayout.dot, height: JarvisSettingsLayout.dot)
            .accessibilityLabel(JarvisSettingsCopy.notSaved)
    }
}

/// One row: a title with an optional note and dot, then the control on its right (below it at large text sizes).
struct JarvisSettingsRow<Trailing: View>: View {
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    let title: String
    var note: String?
    var isUnsaved = false
    var error: String?
    var trailingFills = false
    var showsDivider = true
    @ViewBuilder let trailing: () -> Trailing

    var body: some View {
        let palette = design.palette
        let stacked = dynamicTypeSize.isAccessibilitySize
        let layout = stacked
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: theme.spacing.xSmall))
            : AnyLayout(HStackLayout(spacing: theme.spacing.medium))
        VStack(alignment: .leading, spacing: theme.spacing.xxSmall) {
            layout {
                VStack(alignment: .leading, spacing: theme.spacing.xxSmall) {
                    HStack(spacing: theme.spacing.xSmall) {
                        Text(title)
                            .font(JarvisFont.font(size: 14, weight: .medium))
                            .foregroundStyle(palette.ink)
                            .fixedSize(horizontal: false, vertical: true)
                        if isUnsaved { JarvisSettingsDot() }
                    }
                    if let note {
                        Text(note)
                            .font(JarvisFont.font(size: 12))
                            .foregroundStyle(palette.inkMuted)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                .layoutPriority(1)
                if !stacked && !trailingFills { Spacer(minLength: theme.spacing.xSmall) }
                trailing()
            }
            if let error {
                Text(error)
                    .font(JarvisFont.font(size: 12))
                    .foregroundStyle(palette.critical)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(.horizontal, theme.spacing.large)
        .padding(.vertical, theme.spacing.small)
        .frame(maxWidth: .infinity, minHeight: theme.size.touchTarget, alignment: .leading)
        .overlay(alignment: .top) { if showsDivider { JarvisDivider() } }
        .accessibilityElement(children: .contain)
    }
}

/// A switch row. The note sits under the title inside the switch's label, so one tap target covers the row.
struct JarvisSettingsSwitchRow: View {
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    let title: String
    var note: String?
    @Binding var isOn: Bool
    var isUnsaved = false
    var isDisabled = false
    var showsDivider = true
    var identifier = ""

    var body: some View {
        let palette = design.palette
        Toggle(isOn: $isOn) {
            VStack(alignment: .leading, spacing: theme.spacing.xxSmall) {
                HStack(spacing: theme.spacing.xSmall) {
                    Text(title).font(JarvisFont.font(size: 14, weight: .medium))
                    if isUnsaved { JarvisSettingsDot() }
                }
                if let note {
                    Text(note).font(JarvisFont.font(size: 12)).foregroundStyle(palette.inkMuted)
                }
            }
            .fixedSize(horizontal: false, vertical: true)
        }
        .toggleStyle(JarvisToggleStyle())
        .disabled(isDisabled)
        .padding(.horizontal, theme.spacing.large)
        .padding(.vertical, theme.spacing.xSmall)
        .frame(maxWidth: .infinity, alignment: .leading)
        .overlay(alignment: .top) { if showsDivider { JarvisDivider() } }
        .accessibilityIdentifier(identifier)
    }
}

/// A row that opens a page or shows a value: title, note, optional value and a chevron.
struct JarvisSettingsNavRow: View {
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    let title: String
    var note: String?
    var value: String?
    var isDisabled = false
    var showsChevron = true
    var showsDivider = true
    var identifier = ""
    let action: () -> Void

    var body: some View {
        let palette = design.palette
        Button(action: action) {
            JarvisSettingsRow(title: title, note: note, showsDivider: showsDivider) {
                HStack(spacing: theme.spacing.xSmall) {
                    if let value {
                        Text(value)
                            .font(JarvisFont.font(size: 12))
                            .foregroundStyle(palette.inkMuted)
                            .lineLimit(1)
                    }
                    if showsChevron {
                        JarvisIcon(.chevronRight)
                            .font(JarvisFont.font(size: 12, weight: .medium))
                            .foregroundStyle(palette.inkFaint)
                            .accessibilityHidden(true)
                    }
                }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(isDisabled)
        .opacity(isDisabled ? 0.55 : 1)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier(identifier)
    }
}

/// The choice row for up to four short options, as a segmented control beside the title.
struct JarvisSettingsChoiceRow: View {
    @Environment(\.jarvisTheme) private var theme
    let title: String
    var note: String?
    let options: [(value: String, title: String)]
    let selection: String
    var isUnsaved = false
    var isDisabled = false
    var showsDivider = true
    var identifier = ""
    let onSelect: (String) -> Void

    var body: some View {
        JarvisSettingsRow(title: title, note: note, isUnsaved: isUnsaved, showsDivider: showsDivider) {
            JarvisSegmentedBar(
                title: title,
                identifierPrefix: identifier,
                items: options.map { JarvisTabItem(tag: $0.value, title: $0.title, identifier: "\(identifier).\($0.value)") },
                selection: Binding(get: { selection }, set: { onSelect($0) })
            )
            .frame(maxWidth: JarvisSettingsLayout.choiceMaximum)
            .disabled(isDisabled)
        }
    }
}

/// The dropdown row: the current value in a button; the options open in place under the row.
struct JarvisSettingsDropdownRow: View {
    struct Option: Identifiable {
        let id: String
        let title: String
        var note: String?
    }

    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    @State private var isOpen = false
    let title: String
    var note: String?
    let options: [Option]
    let selection: String
    var isUnsaved = false
    var isDisabled = false
    var showsDivider = true
    var identifier = ""
    let onSelect: (String) -> Void

    private var selectedTitle: String {
        options.first { $0.id == selection }?.title ?? selection
    }

    var body: some View {
        let palette = design.palette
        let shape = RoundedRectangle(cornerRadius: theme.radius.control, style: .continuous)
        VStack(spacing: 0) {
            JarvisSettingsRow(title: title, note: note, isUnsaved: isUnsaved, showsDivider: showsDivider) {
                Button {
                    isOpen.toggle()
                } label: {
                    HStack(spacing: theme.spacing.xSmall) {
                        Text(selectedTitle)
                            .font(JarvisFont.font(size: 13, weight: .semibold))
                            .foregroundStyle(palette.ink)
                            .lineLimit(1)
                        JarvisIcon(isOpen ? .chevronUp : .chevronDown)
                            .font(JarvisFont.font(size: 11, weight: .medium))
                            .foregroundStyle(palette.inkMuted)
                    }
                    .padding(.horizontal, theme.spacing.small)
                    .frame(minHeight: theme.size.touchTarget)
                    .background {
                        shape.fill(palette.fillControl)
                            .overlay { shape.strokeBorder(isOpen ? palette.accent : palette.line, lineWidth: 1) }
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(isDisabled || options.isEmpty)
                .accessibilityLabel(title)
                .accessibilityValue(selectedTitle)
                .accessibilityHint(isOpen ? "Closes the list" : "Opens the list")
                .accessibilityIdentifier(identifier)
            }
            if isOpen {
                JarvisSettingsInPlaceBox {
                    ForEach(options) { option in
                        Button {
                            isOpen = false
                            if option.id != selection { onSelect(option.id) }
                        } label: {
                            HStack(spacing: theme.spacing.small) {
                                JarvisIcon(.checkmark)
                                    .font(JarvisFont.font(size: 12, weight: .semibold))
                                    .foregroundStyle(palette.accentInk)
                                    .opacity(option.id == selection ? 1 : 0)
                                    .accessibilityHidden(true)
                                Text(option.title)
                                    .font(JarvisFont.font(size: 13, weight: option.id == selection ? .semibold : .regular))
                                    .foregroundStyle(palette.ink)
                                    .fixedSize(horizontal: false, vertical: true)
                                Spacer(minLength: theme.spacing.small)
                                if let note = option.note {
                                    Text(note)
                                        .font(JarvisFont.font(size: 12))
                                        .foregroundStyle(palette.inkMuted)
                                        .multilineTextAlignment(.trailing)
                                }
                            }
                            .padding(.horizontal, theme.spacing.medium)
                            .frame(maxWidth: .infinity, minHeight: max(JarvisSettingsLayout.optionHeight, theme.size.touchTarget),
                                   alignment: .leading)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityAddTraits(option.id == selection ? .isSelected : [])
                    }
                }
                .padding(.horizontal, theme.spacing.medium)
                .padding(.bottom, theme.spacing.small)
            }
        }
        .jarvisMotion(.fast, value: isOpen)
    }
}

/// The in-place box of the design: an accent wash with an accent outline, for what opens inside a list.
struct JarvisSettingsInPlaceBox<Content: View>: View {
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    @ViewBuilder let content: () -> Content

    var body: some View {
        let palette = design.palette
        let shape = RoundedRectangle(cornerRadius: theme.radius.card, style: .continuous)
        VStack(alignment: .leading, spacing: 0) { content() }
            .frame(maxWidth: .infinity, alignment: .leading)
            .background {
                shape.fill(palette.accentSoft.opacity(0.5))
                    .overlay { shape.strokeBorder(palette.accent.opacity(0.5), lineWidth: JarvisSettingsLayout.insetOutline) }
            }
            .clipShape(shape)
    }
}

/// A whole-number stepper row: minus, the value, plus.
struct JarvisSettingsStepperRow: View {
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    let title: String
    var note: String?
    let value: Int
    let range: ClosedRange<Int>
    var unit: String?
    var isUnsaved = false
    var isDisabled = false
    var showsDivider = true
    var identifier = ""
    let onChange: (Int) -> Void

    var body: some View {
        let palette = design.palette
        let shape = RoundedRectangle(cornerRadius: theme.radius.control, style: .continuous)
        JarvisSettingsRow(title: title, note: note, isUnsaved: isUnsaved, showsDivider: showsDivider) {
            HStack(spacing: 0) {
                stepButton(.minus, label: "Decrease \(title)", enabled: value > range.lowerBound) {
                    onChange(max(range.lowerBound, value - 1))
                }
                HStack(spacing: theme.spacing.xxSmall) {
                    Text(value, format: .number)
                        .font(JarvisFont.font(size: 14, weight: .semibold, mono: true))
                        .monospacedDigit()
                        .foregroundStyle(palette.ink)
                    if let unit {
                        Text(unit).font(JarvisFont.font(size: 11)).foregroundStyle(palette.inkMuted)
                    }
                }
                .frame(minWidth: JarvisSettingsLayout.valueWidth)
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(title)
                .accessibilityValue("\(value)")
                stepButton(.plus, label: "Increase \(title)", enabled: value < range.upperBound) {
                    onChange(min(range.upperBound, value + 1))
                }
            }
            .background { shape.fill(palette.fillControl).overlay { shape.strokeBorder(palette.line, lineWidth: 1) } }
            .disabled(isDisabled)
            .accessibilityIdentifier(identifier)
        }
    }

    private func stepButton(_ icon: JarvisIconName, label: String, enabled: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            JarvisIcon(icon)
                .font(JarvisFont.font(size: 14, weight: .semibold))
                .foregroundStyle(design.palette.ink)
                .frame(width: theme.size.touchTarget, height: theme.size.touchTarget)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(!enabled)
        .opacity(enabled ? 1 : 0.4)
        .accessibilityLabel(label)
    }
}

/// A slider row: the title, a slider and its value.
struct JarvisSettingsSliderRow: View {
    @Environment(\.jarvisDesign) private var design
    let title: String
    var note: String?
    let value: Double
    let range: ClosedRange<Double>
    var step: Double?
    var fractionDigits = 0
    var isUnsaved = false
    var isDisabled = false
    var showsDivider = true
    var identifier = ""
    let onChange: (Double) -> Void

    var body: some View {
        JarvisSettingsRow(title: title, note: note, isUnsaved: isUnsaved, trailingFills: true, showsDivider: showsDivider) {
            HStack(spacing: JarvisSwiftUITheme.baseline.spacing.small) {
                JarvisSlider(
                    title: title,
                    value: Binding(get: { value }, set: { onChange($0) }),
                    range: range,
                    step: step,
                    identifier: identifier
                )
                .frame(minWidth: JarvisSettingsLayout.sliderMinimum)
                .disabled(isDisabled)
                Text(value, format: .number.precision(.fractionLength(fractionDigits)))
                    .font(JarvisFont.font(size: 13, weight: .semibold, mono: true))
                    .monospacedDigit()
                    .foregroundStyle(design.palette.ink)
                    .frame(minWidth: JarvisSettingsLayout.valueWidth, alignment: .trailing)
                    .accessibilityHidden(true)
            }
        }
    }
}

/// A text row: the title with a count of the limit, and the field under it.
struct JarvisSettingsTextRow: View {
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    let title: String
    let text: String
    var placeholder = ""
    var limit: Int?
    var multiline = false
    var error: String?
    var isUnsaved = false
    var isDisabled = false
    var showsDivider = true
    var identifier = ""
    let onChange: (String) -> Void

    var body: some View {
        let palette = design.palette
        let shape = RoundedRectangle(cornerRadius: theme.radius.control, style: .continuous)
        let binding = Binding(get: { text }, set: { onChange($0) })
        VStack(alignment: .leading, spacing: theme.spacing.xSmall) {
            HStack(spacing: theme.spacing.xSmall) {
                Text(title).font(JarvisFont.font(size: 14, weight: .medium)).foregroundStyle(palette.ink)
                if isUnsaved { JarvisSettingsDot() }
                Spacer(minLength: theme.spacing.small)
                if let limit {
                    Text("\(text.count.formatted()) of \(limit.formatted())")
                        .font(JarvisFont.font(size: 12))
                        .foregroundStyle(text.count > limit ? palette.critical : palette.inkMuted)
                        .monospacedDigit()
                }
            }
            if multiline {
                TextEditor(text: binding)
                    .font(JarvisFont.font(size: 14))
                    .foregroundStyle(palette.ink)
                    .scrollContentBackground(.hidden)
                    .padding(theme.spacing.xSmall)
                    .frame(minHeight: JarvisSettingsLayout.editorMinimum)
                    .background {
                        shape.fill(palette.fillField)
                            .overlay { shape.strokeBorder(error != nil ? palette.critical : palette.line, lineWidth: 1) }
                    }
                    .disabled(isDisabled)
                    .accessibilityLabel(title)
                    .accessibilityIdentifier(identifier)
            } else {
                JarvisField(label: "", text: binding, placeholder: placeholder, error: nil, identifier: identifier)
                    .disabled(isDisabled)
                    .accessibilityLabel(title)
            }
            if let error {
                Text(error).font(JarvisFont.font(size: 12)).foregroundStyle(palette.critical)
            }
        }
        .padding(.horizontal, theme.spacing.large)
        .padding(.vertical, theme.spacing.small)
        .frame(maxWidth: .infinity, alignment: .leading)
        .overlay(alignment: .top) { if showsDivider { JarvisDivider() } }
    }
}

/// A number row typed in a field: the text stays as typed until it is a valid number, and an invalid entry is
/// flagged and never sent.
struct JarvisSettingsNumberRow: View {
    let title: String
    var note: String?
    let value: JarvisSettingsValue?
    let range: ClosedRange<Double>
    var isInteger = true
    var isUnsaved = false
    var isDisabled = false
    var showsDivider = true
    var identifier = ""
    let onChange: (JarvisSettingsValue) -> Void

    @State private var text = ""
    @State private var didLoad = false
    @State private var typingError: String?

    private func format(_ value: JarvisSettingsValue?) -> String {
        guard let number = value?.numberValue else { return "" }
        if let whole = value?.integerValue { return String(whole) }
        return number.formatted(.number.precision(.fractionLength(0...2)).grouping(.never))
    }

    var body: some View {
        JarvisSettingsRow(title: title, note: note, isUnsaved: isUnsaved, error: typingError, trailingFills: false,
                          showsDivider: showsDivider) {
            JarvisField(label: "", text: $text, placeholder: "", identifier: identifier)
                .frame(maxWidth: JarvisSettingsLayout.hexWidth)
                .keyboardType(isInteger ? .numberPad : .decimalPad)
                .disabled(isDisabled)
                .accessibilityLabel(title)
        }
        .onAppear {
            guard !didLoad else { return }
            didLoad = true
            text = format(value)
        }
        .onChange(of: value) { _, new in
            if Double(text) != new?.numberValue { text = format(new) }
        }
        .onChange(of: text) { _, new in
            guard didLoad else { return }
            let trimmed = new.trimmingCharacters(in: .whitespaces)
            guard let number = Double(trimmed), number.isFinite else {
                typingError = trimmed.isEmpty ? "Enter a number." : "Not a number."
                return
            }
            guard range.contains(number), !isInteger || number.rounded() == number else {
                typingError = "Use \(isInteger ? "a whole number" : "a number") from \(range.lowerBound.formatted()) to \(range.upperBound.formatted())."
                return
            }
            typingError = nil
            if isInteger, let whole = Int(exactly: number) { onChange(.integer(whole)) } else { onChange(.number(number)) }
        }
    }
}

/// A short status line for a page: what the last change did, with Retry when a change is waiting offline.
struct JarvisSettingsStatusLine: View {
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    let model: JarvisSettingsSaveModel
    var tag: String?

    private var savedText: String? {
        guard let date = model.savedAt else { return nil }
        return "\(JarvisSettingsCopy.savedChange) \(date.formatted(date: .omitted, time: .shortened))"
    }

    var body: some View {
        let palette = design.palette
        HStack(spacing: theme.spacing.small) {
            if let tag {
                JarvisStatusMark(kind: .neutral, title: tag)
            }
            Spacer(minLength: 0)
            switch model.status {
            case .saving:
                Text(JarvisSettingsCopy.saving).foregroundStyle(palette.inkMuted)
            case .unsaved:
                JarvisStatusMark(kind: .caution, title: JarvisSettingsCopy.offlineNotSaved)
                Button(JarvisSettingsCopy.retry) { model.retry() }
                    .buttonStyle(JarvisDesignButtonStyle(.ghost, isSmall: true))
            case .failed(let message):
                JarvisStatusMark(kind: .critical, title: message)
            case .saved, .idle:
                if let savedText { Text(savedText).foregroundStyle(palette.inkMuted) }
            }
        }
        .font(JarvisFont.font(size: 12))
        .frame(minHeight: theme.size.touchTarget)
        .padding(.horizontal, theme.spacing.xSmall)
        .accessibilityElement(children: .contain)
        .accessibilityAddTraits(.updatesFrequently)
    }
}

/// A hue strip with a thumb (the Custom theme's colour pickers): dragging changes the hue and keeps the colour's
/// saturation and brightness.
struct JarvisSettingsHueStrip: View {
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    let title: String
    let hex: String
    var isDisabled = false
    let onChange: (String) -> Void

    private static let stops: [Color] = stride(from: 0.0, through: 1.0, by: 1.0 / 6.0).map {
        Color(hue: $0, saturation: 0.85, brightness: 1)
    }

    private var hsb: (h: Double, s: Double, b: Double) {
        guard let rgba = JarvisRGBA(hex: hex) else { return (0.1, 0.64, 1) }
        var h: CGFloat = 0, s: CGFloat = 0, b: CGFloat = 0, a: CGFloat = 0
        UIColor(rgba.color).getHue(&h, saturation: &s, brightness: &b, alpha: &a)
        return (Double(h), Double(s), Double(b))
    }

    static func hex(hue: Double, saturation: Double, brightness: Double) -> String {
        var r: CGFloat = 0, g: CGFloat = 0, b: CGFloat = 0, a: CGFloat = 0
        UIColor(hue: CGFloat(hue), saturation: CGFloat(saturation), brightness: CGFloat(brightness), alpha: 1)
            .getRed(&r, green: &g, blue: &b, alpha: &a)
        return String(format: "#%02X%02X%02X", Int((r * 255).rounded()), Int((g * 255).rounded()), Int((b * 255).rounded()))
    }

    var body: some View {
        let palette = design.palette
        let current = hsb
        GeometryReader { proxy in
            let width = max(1, proxy.size.width - JarvisSettingsLayout.hueThumb)
            ZStack(alignment: .leading) {
                Capsule()
                    .fill(LinearGradient(colors: Self.stops, startPoint: .leading, endPoint: .trailing))
                    .frame(height: JarvisSettingsLayout.hueHeight)
                Circle()
                    .fill(JarvisRGBA(hex: hex)?.color ?? palette.accent)
                    .overlay { Circle().strokeBorder(palette.ink, lineWidth: JarvisSettingsLayout.insetOutline) }
                    .frame(width: JarvisSettingsLayout.hueThumb, height: JarvisSettingsLayout.hueThumb)
                    .offset(x: width * current.h)
            }
            .frame(maxHeight: .infinity)
            .contentShape(Rectangle())
            .gesture(DragGesture(minimumDistance: 0).onChanged { drag in
                let fraction = min(1, max(0, (drag.location.x - JarvisSettingsLayout.hueThumb / 2) / width))
                onChange(Self.hex(hue: fraction, saturation: max(current.s, 0.35), brightness: max(current.b, 0.6)))
            })
        }
        .frame(height: theme.size.touchTarget)
        .disabled(isDisabled)
        .accessibilityElement()
        .accessibilityLabel(title)
        .accessibilityValue(hex)
        .accessibilityAdjustableAction { direction in
            let step = direction == .increment ? 0.05 : -0.05
            let next = (current.h + step).truncatingRemainder(dividingBy: 1)
            onChange(Self.hex(hue: next < 0 ? next + 1 : next, saturation: max(current.s, 0.35), brightness: max(current.b, 0.6)))
        }
    }
}
