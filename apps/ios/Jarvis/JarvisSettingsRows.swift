import JarvisCore
import SwiftUI
import UIKit

/// Sizes of the Settings rows from the approved cards. Everything else comes from the theme and the palette.
enum JarvisSettingsLayout {
    static let dot: CGFloat = 6
    static let optionHeight: CGFloat = 36
    static let valueWidth: CGFloat = 44
    static let sliderMinimum: CGFloat = 100
    /// The least width a filling control gets beside the label.
    static let fillingMinimum: CGFloat = 140
    static let pickerSwatch: CGFloat = 30
    static let pickerRing: CGFloat = 38
    static let hexWidth: CGFloat = 96
    static let swatch: CGFloat = 20
    static let editorMinimum: CGFloat = 96
    static let insetOutline: CGFloat = 1.5
    static let backdropSample: CGFloat = 112
    /// The narrowest a note is squeezed to before the control moves below it.
    static let noteBesideControl: CGFloat = 150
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

/// One row: a title with an optional note and dot, then the control on its right. The control goes below the label at
/// accessibility text sizes and whenever it does not fit beside it, so nothing is squeezed or pushed off the screen.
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
        VStack(alignment: .leading, spacing: theme.spacing.xxSmall) {
            JarvisSettingsRowLayout(
                stacksAlways: dynamicTypeSize.isAccessibilitySize,
                trailingFills: trailingFills,
                spacing: theme.spacing.medium,
                stackSpacing: theme.spacing.xSmall,
                glyphWidth: theme.size.touchTarget
            ) {
                label
                HStack(spacing: theme.spacing.small) { trailing() }
            }
            if let error {
                Text(error)
                    .font(JarvisFont.font(size: 12))
                    .foregroundStyle(design.palette.critical)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(.horizontal, theme.spacing.large)
        .padding(.vertical, theme.spacing.small)
        .frame(maxWidth: .infinity, minHeight: theme.size.touchTarget, alignment: .leading)
        .overlay(alignment: .top) { if showsDivider { JarvisDivider() } }
        .accessibilityElement(children: .contain)
    }

    private var label: some View {
        VStack(alignment: .leading, spacing: theme.spacing.xxSmall) {
            HStack(spacing: theme.spacing.xSmall) {
                Text(title)
                    .font(JarvisFont.font(size: 14, weight: .medium))
                    .foregroundStyle(design.palette.ink)
                    .fixedSize(horizontal: false, vertical: true)
                if isUnsaved { JarvisSettingsDot() }
            }
            if let note {
                Text(note)
                    .font(JarvisFont.font(size: 12))
                    .foregroundStyle(design.palette.inkMuted)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(idealWidth: JarvisSettingsLayout.noteBesideControl, alignment: .leading)
            }
        }
    }
}

/// Places a row's label and control side by side, or the control below the label. Both views stay the same ones in
/// either arrangement, so a field keeps its focus and a drag keeps going when it changes. A control no wider than a
/// touch target (a chevron or an icon button) stays beside a label that wraps.
private struct JarvisSettingsRowLayout: Layout {
    var stacksAlways: Bool
    var trailingFills: Bool
    var spacing: CGFloat
    var stackSpacing: CGFloat
    var glyphWidth: CGFloat

    private struct Arrangement {
        var size: CGSize
        var label: (origin: CGPoint, proposal: ProposedViewSize)
        var trailing: (origin: CGPoint, proposal: ProposedViewSize)
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        arrange(width: proposal.width, subviews: subviews).size
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        let arrangement = arrange(width: bounds.width, subviews: subviews)
        for (index, part) in [arrangement.label, arrangement.trailing].enumerated() {
            subviews[index].place(at: CGPoint(x: bounds.minX + part.origin.x, y: bounds.minY + part.origin.y),
                                  proposal: part.proposal)
        }
    }

    private func arrange(width proposed: CGFloat?, subviews: Subviews) -> Arrangement {
        let label = subviews[0], trailing = subviews[1]
        let labelIdeal = label.sizeThatFits(.unspecified).width
        let needed = trailingFills
            ? max(trailing.sizeThatFits(ProposedViewSize(width: 0, height: nil)).width, JarvisSettingsLayout.fillingMinimum)
            : trailing.sizeThatFits(.unspecified).width
        let width = proposed.flatMap { $0.isFinite ? $0 : nil } ?? labelIdeal + spacing + needed

        if JarvisSettingsRowPlacement.isBeside(labelWidth: labelIdeal, controlWidth: needed, rowWidth: width,
                                               spacing: spacing, glyphWidth: glyphWidth, stacksAlways: stacksAlways) {
            let labelProposal = ProposedViewSize(width: max(0, width - spacing - needed), height: nil)
            let labelSize = label.sizeThatFits(labelProposal)
            let trailingProposal = trailingFills
                ? ProposedViewSize(width: max(needed, width - spacing - labelSize.width), height: nil)
                : .unspecified
            let trailingSize = trailing.sizeThatFits(trailingProposal)
            let height = max(labelSize.height, trailingSize.height)
            return Arrangement(
                size: CGSize(width: width, height: height),
                label: (CGPoint(x: 0, y: (height - labelSize.height) / 2), labelProposal),
                trailing: (CGPoint(x: width - trailingSize.width, y: (height - trailingSize.height) / 2), trailingProposal)
            )
        }

        let full = ProposedViewSize(width: width, height: nil)
        let labelHeight = label.sizeThatFits(full).height
        let trailingHeight = trailing.sizeThatFits(full).height
        let top = labelHeight + (trailingHeight > 0 ? stackSpacing : 0)
        return Arrangement(
            size: CGSize(width: width, height: top + trailingHeight),
            label: (CGPoint.zero, full),
            trailing: (CGPoint(x: 0, y: top), full)
        )
    }
}

/// A read-only line of fixed text, such as one of the rules behind Home. It cannot be edited and has no control.
struct JarvisSettingsReadOnlyLine: View {
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    let text: String
    var showsDivider = true

    var body: some View {
        Text(text)
            .font(JarvisFont.font(size: 13))
            .foregroundStyle(design.palette.inkMuted)
            .fixedSize(horizontal: false, vertical: true)
            .padding(.horizontal, theme.spacing.large)
            .padding(.vertical, theme.spacing.small)
            .frame(maxWidth: .infinity, alignment: .leading)
            .overlay(alignment: .top) { if showsDivider { JarvisDivider() } }
            .textSelection(.enabled)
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
                            .fixedSize(horizontal: false, vertical: true)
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

/// The choice row for up to four short options: a segmented control beside the title, below it when there is no room,
/// and one option per line when the options do not fit the row. It never scrolls.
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
                selection: Binding(get: { selection }, set: { onSelect($0) }),
                stacksWhenNarrow: true
            )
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
    /// Shown while nothing is selected.
    var placeholder: String?
    var isUnsaved = false
    var isDisabled = false
    var showsDivider = true
    var identifier = ""
    /// Also reports a tap on the value already shown.
    var reportsReselection = false
    let onSelect: (String) -> Void

    private var selectedTitle: String {
        options.first { $0.id == selection }?.title ?? (selection.isEmpty ? placeholder ?? selection : selection)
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
                            .fixedSize(horizontal: false, vertical: true)
                        JarvisIcon(isOpen ? .chevronUp : .chevronDown)
                            .font(JarvisFont.font(size: 11, weight: .medium))
                            .foregroundStyle(palette.inkMuted)
                    }
                    .padding(.horizontal, theme.spacing.small)
                    .padding(.vertical, theme.spacing.xxSmall)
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
                            if reportsReselection || option.id != selection { onSelect(option.id) }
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

/// A slider row: the title, a slider and its value. The value is shown live while the thumb is dragged, and
/// `onChange` is called once, on release, so a drag is one change.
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

    @State private var live: Double?

    var body: some View {
        let shown = live ?? value
        JarvisSettingsRow(title: title, note: note, isUnsaved: isUnsaved, trailingFills: true, showsDivider: showsDivider) {
            HStack(spacing: JarvisSwiftUITheme.baseline.spacing.small) {
                JarvisSlider(
                    title: title,
                    value: Binding(get: { live ?? value }, set: { live = $0 }),
                    range: range,
                    step: step,
                    identifier: identifier,
                    onEnded: { final in
                        live = nil
                        onChange(final)
                    },
                    onCancelled: { live = nil }
                )
                .frame(minWidth: JarvisSettingsLayout.sliderMinimum)
                .disabled(isDisabled)
                Text(shown, format: .number.precision(.fractionLength(fractionDigits)))
                    .font(JarvisFont.font(size: 13, weight: .semibold, mono: true))
                    .monospacedDigit()
                    .foregroundStyle(design.palette.ink)
                    .frame(minWidth: JarvisSettingsLayout.valueWidth, alignment: .trailing)
                    .accessibilityHidden(true)
            }
        }
    }
}

/// A text entry in the style of `JarvisField` that exposes its focus, so a row can save when the field is left.
struct JarvisSettingsTextEntry: View {
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    @Binding var text: String
    var placeholder = ""
    var hasError = false
    var identifier = ""
    var focus: FocusState<Bool>.Binding

    var body: some View {
        let palette = design.palette
        let shape = RoundedRectangle(cornerRadius: theme.radius.control, style: .continuous)
        TextField("", text: $text, prompt: Text(placeholder).foregroundStyle(palette.inkFaint))
            .font(JarvisFont.font(size: 14))
            .foregroundStyle(palette.ink)
            .focused(focus)
            .submitLabel(.done)
            .padding(.horizontal, theme.spacing.small)
            .frame(minHeight: CGFloat(JarvisDesignTokens.Size.control))
            .background {
                shape.fill(palette.fillField)
                    .overlay {
                        shape.strokeBorder(hasError ? palette.critical : focus.wrappedValue ? palette.focus : palette.line,
                                           lineWidth: focus.wrappedValue ? 1.5 : 1)
                    }
            }
            .frame(minHeight: theme.size.touchTarget)
            .accessibilityIdentifier(identifier)
    }
}

private extension View {
    /// A Done button above the keyboard while `focused` is true: the way out of a field with no Return key.
    func settingsKeyboardDone(_ focused: FocusState<Bool>.Binding) -> some View {
        toolbar {
            ToolbarItemGroup(placement: .keyboard) {
                if focused.wrappedValue {
                    Spacer()
                    Button(JarvisSettingsCopy.done) { focused.wrappedValue = false }
                }
            }
        }
    }
}

/// A text row: the title with a count of the limit, and the field under it. What is typed stays on screen, marked
/// as not saved, and is handed to `onCommit` when the field is left or Done is pressed, never on a timer. A text
/// that was emptied (`awaitsEmptyConfirmation`) asks before it is saved empty.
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
    var awaitsEmptyConfirmation = false
    let onChange: (String) -> Void
    var onCommit: () -> Void = {}
    var onConfirmEmpty: () -> Void = {}
    var onKeep: () -> Void = {}
    var isKept = false
    var onEmptyNow: () -> Void = {}
    var onDismissKept: () -> Void = {}
    var onFocusChange: (Bool) -> Void = { _ in }

    @FocusState private var focused: Bool
    @State private var askingEmpty = false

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
                    .focused($focused)
                    .padding(theme.spacing.xSmall)
                    .frame(minHeight: JarvisSettingsLayout.editorMinimum)
                    .background {
                        shape.fill(palette.fillField)
                            .overlay {
                                shape.strokeBorder(error != nil ? palette.critical : focused ? palette.focus : palette.line,
                                                   lineWidth: focused ? 1.5 : 1)
                            }
                    }
                    .disabled(isDisabled)
                    .accessibilityLabel(title)
                    .accessibilityIdentifier(identifier)
            } else {
                JarvisSettingsTextEntry(text: binding, placeholder: placeholder, hasError: error != nil,
                                    identifier: identifier, focus: $focused)
                    .disabled(isDisabled)
                    .accessibilityLabel(title)
            }
            if let error {
                Text(error).font(JarvisFont.font(size: 12)).foregroundStyle(palette.critical)
            }
            if isKept {
                JarvisStatusMark(kind: .caution, title: JarvisSettingsCopy.keptNotice(title))
                    .font(JarvisFont.font(size: 12))
                JarvisFlowChips {
                    Button(JarvisSettingsCopy.emptyNow, action: onEmptyNow)
                        .buttonStyle(JarvisDesignButtonStyle(.ghost, isSmall: true))
                    Button(JarvisSettingsCopy.dismissNotice, action: onDismissKept)
                        .buttonStyle(JarvisDesignButtonStyle(.ghost, isSmall: true))
                }
            }
        }
        .padding(.horizontal, theme.spacing.large)
        .padding(.vertical, theme.spacing.small)
        .frame(maxWidth: .infinity, alignment: .leading)
        .overlay(alignment: .top) { if showsDivider { JarvisDivider() } }
        .settingsKeyboardDone($focused)
        .onSubmit { focused = false }
        .onChange(of: focused) { _, isFocused in
            onFocusChange(isFocused)
            guard !isFocused else { return }
            if awaitsEmptyConfirmation { askingEmpty = true } else { onCommit() }
        }
        .confirmationDialog(JarvisSettingsCopy.emptyTitle(title), isPresented: $askingEmpty, titleVisibility: .visible) {
            Button(JarvisSettingsCopy.saveEmpty, role: .destructive) { onConfirmEmpty() }
            Button(JarvisSettingsCopy.keepText, role: .cancel) { onKeep() }
        }
    }
}

/// A number row typed in a field. The text stays as typed; a comma or a dot is accepted as the decimal separator.
/// A valid number is handed to `onChange` while typing (held as not saved) and to `onCommit` when the field is
/// left; an invalid entry is flagged, calls `onInvalid` and is never sent.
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
    var onCommit: () -> Void = {}
    var onInvalid: () -> Void = {}

    @State private var text = ""
    @State private var didLoad = false
    @State private var typingError: String?
    @FocusState private var focused: Bool

    private func format(_ value: JarvisSettingsValue?) -> String {
        guard let number = value?.numberValue else { return "" }
        if let whole = value?.integerValue { return String(whole) }
        return JarvisSettingsInput.display(number)
    }

    var body: some View {
        JarvisSettingsRow(title: title, note: note, isUnsaved: isUnsaved, error: typingError, trailingFills: false,
                          showsDivider: showsDivider) {
            JarvisSettingsTextEntry(text: $text, hasError: typingError != nil, identifier: identifier, focus: $focused)
                .frame(width: JarvisSettingsLayout.hexWidth)
                .keyboardType(isInteger ? .numberPad : .decimalPad)
                .disabled(isDisabled)
                .accessibilityLabel(title)
        }
        .settingsKeyboardDone($focused)
        .onAppear {
            guard !didLoad else { return }
            didLoad = true
            text = format(value)
        }
        .onChange(of: value) { _, new in
            // "2,5" and 2.5 are the same number: only a different number replaces what is typed.
            guard !focused, JarvisSettingsInput.number(from: text, integer: isInteger) != new?.numberValue else { return }
            text = format(new)
        }
        .onChange(of: text) { _, new in
            guard didLoad, focused else { return }
            let trimmed = new.trimmingCharacters(in: .whitespaces)
            guard let number = JarvisSettingsInput.number(from: trimmed, integer: isInteger) else {
                typingError = trimmed.isEmpty ? JarvisSettingsCopy.enterNumber : JarvisSettingsCopy.notANumber
                onInvalid()
                return
            }
            guard range.contains(number), !isInteger || number.rounded() == number else {
                typingError = "Use \(isInteger ? "a whole number" : "a number") from \(range.lowerBound.formatted()) to \(range.upperBound.formatted())."
                onInvalid()
                return
            }
            typingError = nil
            if isInteger, let whole = Int(exactly: number) { onChange(.integer(whole)) } else { onChange(.number(number)) }
        }
        .onChange(of: focused) { _, isFocused in
            guard !isFocused else { return }
            if typingError == nil {
                onCommit()
            } else {
                typingError = nil
            }
            text = format(value)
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
            case .failed(let failure):
                JarvisStatusMark(kind: .critical, title: JarvisSettingsCopy.message(failure))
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

/// One colour, as a row that opens its picker in place, so the page it colours stays in view: direct swatches
/// (black, white and greys first), hue, saturation and brightness, and the exact hex value. `drawn` says what a
/// readability rule draws instead, without changing the stored choice.
struct JarvisSettingsColourPicker: View {
    struct Drawn {
        let mode: JarvisThemeMode
        let hex: String
    }

    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    let title: String
    let hex: String
    var isUnset = false
    var note: String?
    var role: JarvisFactoryColorRole?
    var isUnsaved = false
    var isDisabled = false
    let identifier: String
    var drawn: ((String) -> [Drawn])?
    /// `delayed` is true for a released slider, so quick adjustments save once.
    let onChange: (_ hex: String, _ delayed: Bool) -> Void

    @State private var isOpen = false
    // Held so black, white and grey keep the hue and saturation that led to them.
    @State private var held: JarvisHSB?
    @State private var live: JarvisHSB?

    private static let rainbow: [Color] = stride(from: 0.0, through: 1.0, by: 1.0 / 6.0).map {
        Color(hue: $0, saturation: 1, brightness: 1)
    }

    private var current: String { hex.uppercased() }

    private var shown: JarvisHSB {
        if let live { return live }
        if let held, held.hex == current { return held }
        return JarvisHSB(hex: current) ?? JarvisHSB(hue: 0, saturation: 0, brightness: 0)
    }

    private var shownHex: String { live?.hex ?? current }

    var body: some View {
        VStack(alignment: .leading, spacing: theme.spacing.xSmall) {
            header
            if isOpen && !isDisabled {
                panel.jarvisTypeBoundary()
            } else if let note {
                caption(note)
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier(identifier)
    }

    private var header: some View {
        let value = isUnset && live == nil ? JarvisSettingsCopy.colourDefault : shownHex
        return Button { isOpen.toggle() } label: {
            adaptiveLine {
                HStack(spacing: theme.spacing.xSmall) {
                    if let role {
                        JarvisStatusTag(tone: .factory(role), title: title)
                    } else {
                        Text(title)
                            .font(JarvisFont.font(size: 14, weight: .medium))
                            .foregroundStyle(design.palette.ink)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    if isUnsaved { JarvisSettingsDot() }
                }
            } trailing: {
                HStack(spacing: theme.spacing.xSmall) {
                    dot(shownHex, size: JarvisSettingsLayout.swatch)
                    Text(value)
                        .font(JarvisFont.font(size: 13, weight: .medium, mono: true))
                        .foregroundStyle(design.palette.inkMuted)
                        .lineLimit(1)
                        .minimumScaleFactor(0.5)
                    JarvisIcon(isOpen && !isDisabled ? .chevronUp : .chevronDown)
                        .font(JarvisFont.font(.micro))
                        .foregroundStyle(design.palette.inkFaint)
                }
            }
            .frame(maxWidth: .infinity, minHeight: theme.size.touchTarget, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(isDisabled)
        .accessibilityLabel(title)
        .accessibilityValue(isUnsaved ? "\(value), \(JarvisSettingsCopy.notSaved)" : value)
        .accessibilityHint(isOpen ? JarvisSettingsCopy.colourClose : JarvisSettingsCopy.colourOpen)
    }

    private var panel: some View {
        let colour = shown
        let adjusted = (drawn?(current) ?? []).filter { $0.hex.uppercased() != current }
        return VStack(alignment: .leading, spacing: theme.spacing.small) {
            swatches(JarvisColourChoice.neutrals).jarvisTypeBoundary()
            swatches(JarvisColourChoice.colours).jarvisTypeBoundary()
            slider("Hue", \.hue, 0...360, unit: "°", accessibilityStep: 10, track: Self.rainbow).jarvisTypeBoundary()
            slider("Saturation", \.saturation, 0...100, unit: "%", accessibilityStep: 5, track: [
                JarvisHSB(hue: colour.hue, saturation: 0, brightness: colour.brightness).hex,
                JarvisHSB(hue: colour.hue, saturation: 100, brightness: colour.brightness).hex,
            ].map { swiftColor($0) }).jarvisTypeBoundary()
            slider("Brightness", \.brightness, 0...100, unit: "%", accessibilityStep: 5, track: [
                "#000000", JarvisHSB(hue: colour.hue, saturation: colour.saturation, brightness: 100).hex,
            ].map { swiftColor($0) }).jarvisTypeBoundary()
            adaptiveLine {
                Text(JarvisSettingsCopy.colourHex)
                    .font(JarvisFont.font(size: 13))
                    .foregroundStyle(design.palette.inkMuted)
            } trailing: {
                JarvisSettingsHexField(title: "\(title) \(JarvisSettingsCopy.colourHex)",
                                       hex: isUnset && live == nil ? "" : shownHex) { onChange($0, false) }
            }
            if !adjusted.isEmpty {
                caption(JarvisSettingsCopy.colourAdjusted)
                ForEach(adjusted, id: \.mode) { item in
                    HStack(spacing: theme.spacing.xSmall) {
                        dot(item.hex, size: JarvisSettingsLayout.swatch)
                        caption(JarvisSettingsCopy.colourShows(item.mode, item.hex))
                    }
                    .accessibilityElement(children: .combine)
                }
            }
        }
        .padding(.bottom, theme.spacing.xSmall)
    }

    /// A label and its value on one line, the value below when both do not fit (always at accessibility sizes).
    private func adaptiveLine<Label: View, Trailing: View>(
        @ViewBuilder _ label: () -> Label, @ViewBuilder trailing: () -> Trailing
    ) -> some View {
        JarvisSettingsRowLayout(
            stacksAlways: dynamicTypeSize.isAccessibilitySize, trailingFills: false, spacing: theme.spacing.medium,
            stackSpacing: theme.spacing.xxSmall, glyphWidth: theme.size.touchTarget
        ) {
            label()
            trailing()
        }
    }

    private func swiftColor(_ hex: String) -> Color { JarvisRGBA(hex: hex)?.color ?? design.palette.track }

    private func dot(_ hex: String, size: CGFloat) -> some View {
        Circle()
            .fill(swiftColor(hex))
            .overlay { Circle().strokeBorder(design.palette.lineStrong, lineWidth: 1) }
            .frame(width: size, height: size)
            .accessibilityHidden(true)
    }

    private func caption(_ text: String) -> some View {
        Text(text)
            .font(JarvisFont.font(size: 12))
            .foregroundStyle(design.palette.inkMuted)
            .fixedSize(horizontal: false, vertical: true)
    }

    private func swatches(_ choices: [JarvisColourChoice.Swatch]) -> some View {
        LazyVGrid(columns: [GridItem(.adaptive(minimum: theme.size.touchTarget), spacing: theme.spacing.xSmall)],
                  alignment: .leading, spacing: theme.spacing.xSmall) {
            ForEach(choices, id: \.hex) { choice in
                let isSelected = !isUnset && choice.hex == current
                Button {
                    held = JarvisHSB(hex: choice.hex)
                    onChange(choice.hex, false)
                } label: {
                    ZStack {
                        dot(choice.hex, size: JarvisSettingsLayout.pickerSwatch)
                        if isSelected {
                            Circle()
                                .strokeBorder(design.palette.ink, lineWidth: JarvisSettingsLayout.insetOutline)
                                .frame(width: JarvisSettingsLayout.pickerRing, height: JarvisSettingsLayout.pickerRing)
                        }
                    }
                    .frame(minWidth: theme.size.touchTarget, minHeight: theme.size.touchTarget)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(choice.name)
                .accessibilityAddTraits(isSelected ? .isSelected : [])
            }
        }
    }

    private func slider(_ name: String, _ part: WritableKeyPath<JarvisHSB, Double>, _ range: ClosedRange<Double>,
                        unit: String, accessibilityStep: Double, track: [Color]) -> some View {
        let text = "\(Int(shown[keyPath: part].rounded()))\(unit)"
        let value = Binding(get: { shown[keyPath: part] }, set: { new in
            var next = shown
            next[keyPath: part] = new
            live = next
        })
        return VStack(alignment: .leading, spacing: 0) {
            adaptiveLine {
                Text(name).foregroundStyle(design.palette.inkMuted)
            } trailing: {
                Text(text).monospacedDigit().foregroundStyle(design.palette.ink)
            }
            .font(JarvisFont.font(size: 13))
            .accessibilityHidden(true)
            JarvisSlider(
                title: "\(title) \(name.lowercased())", value: value, range: range, step: 1,
                identifier: "\(identifier).\(name.lowercased())",
                onEnded: { end in
                    var next = shown
                    next[keyPath: part] = end
                    held = next
                    live = nil
                    onChange(next.hex, true)
                },
                onCancelled: { live = nil },
                trackColors: track, setsOnTap: true, valueText: text, adjustmentStep: accessibilityStep
            )
        }
    }
}
