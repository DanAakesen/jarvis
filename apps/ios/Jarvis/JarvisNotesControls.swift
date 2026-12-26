import JarvisCore
import SwiftUI

/// Shared controls of the Notes, Tasks and Graph pages and their sheets: the editor accessory, rows, banners,
/// task ring and swipe row. Screens compose these; the look (neutral smoked glass, amber text for primary labels,
/// no filled amber buttons) is changed here and nowhere else.
/// HIG: Toolbars, Buttons, Lists and tables, Context menus, Accessibility. API: safeAreaInset, Menu, DragGesture.

/// One icon action inside the editor accessory: a plain 44 pt target, no extra glass.
struct JarvisAccessoryToolButton: View {
    @Environment(\.jarvisDesign) private var design
    let title: String
    let systemImage: String
    var identifier: String
    var glyph: String?
    var isDisabled = false
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Group {
                if let glyph { Text(glyph).fontWeight(.semibold) }
                else { Image(systemName: systemImage) }
            }
                .font(.system(size: JarvisSwiftUITheme.baseline.size.icon, weight: .regular))
                .foregroundStyle(design.palette.ink.opacity(isDisabled ? 0.4 : 1))
                .frame(minWidth: JarvisSwiftUITheme.baseline.size.touchTarget, minHeight: JarvisSwiftUITheme.baseline.size.touchTarget)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(isDisabled)
        .accessibilityLabel(title)
        .accessibilityIdentifier(identifier)
    }
}

struct JarvisAccessoryToolMenu<Content: View>: View {
    @Environment(\.jarvisDesign) private var design
    let title: String
    let systemImage: String
    var identifier: String
    @ViewBuilder let content: () -> Content

    var body: some View {
        Menu {
            content()
        } label: {
            Image(systemName: systemImage)
                .font(.system(size: JarvisSwiftUITheme.baseline.size.icon, weight: .regular))
                .foregroundStyle(design.palette.ink)
                .frame(minWidth: JarvisSwiftUITheme.baseline.size.touchTarget, minHeight: JarvisSwiftUITheme.baseline.size.touchTarget)
                .contentShape(Rectangle())
        }
        .tint(design.palette.ink)
        .accessibilityLabel(title)
        .accessibilityIdentifier(identifier)
    }
}

/// The compact bar above the keyboard in every editor: Cancel on the left, Save on the right, tools between.
/// It sits in the bottom safe area, so it rides above the keyboard and stays reachable without one.
struct JarvisEditorAccessory<Tools: View>: View {
    let cancelTitle: String
    let saveTitle: String
    var isSaveDisabled = false
    var isSaving = false
    var isCancelDisabled = false
    var saveHint = ""
    let onCancel: () -> Void
    let onSave: () -> Void
    @ViewBuilder let tools: () -> Tools

    var body: some View {
        HStack(spacing: 4) {
            Button(action: onCancel) {
                Text(cancelTitle)
                    .font(JarvisFont.font(.body, weight: .medium))
                    .foregroundStyle(Color.primary.opacity(isCancelDisabled ? 0.4 : 1))
                    .lineLimit(1)
                    .jarvisPadding(.horizontal, .medium)
                    .frame(minHeight: JarvisSwiftUITheme.baseline.size.touchTarget)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(isCancelDisabled)
            .accessibilityIdentifier("editor.cancel")
            Spacer(minLength: 0)
            tools()
            Spacer(minLength: 0)
            Button(action: onSave) {
                Group {
                    if isSaving {
                        JarvisLoadingView(size: .inline)
                    } else {
                        Text(saveTitle)
                            .font(JarvisFont.font(.body, weight: .semibold))
                            .foregroundStyle(
                                isSaveDisabled ? Color.secondary.opacity(0.6) : JarvisPalette.shared.primaryColor
                            )
                            .lineLimit(1)
                    }
                }
                .jarvisPadding(.horizontal, .medium)
                .frame(minWidth: JarvisSwiftUITheme.baseline.size.touchTarget, minHeight: JarvisSwiftUITheme.baseline.size.touchTarget)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(isSaveDisabled || isSaving)
            .accessibilityLabel(saveTitle)
            .accessibilityHint(saveHint)
            .accessibilityIdentifier("editor.save")
        }
        .jarvisPadding(.horizontal, .small)
        .jarvisGlassSurface(cornerRadius: JarvisSwiftUITheme.baseline.radius.surface, isFloating: true)
        .jarvisPadding(.horizontal, .large)
        .jarvisPadding(.vertical, .compact)
    }
}

/// A message above the keyboard or inside a sheet, with its recovery actions. The icon and the words carry the
/// meaning; the tint only supports them.
struct JarvisInlineBanner<Actions: View>: View {
    let message: String
    var systemImage = "exclamationmark.triangle.fill"
    var identifier = "notes.banner"
    @ViewBuilder let actions: () -> Actions

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Image(systemName: systemImage).foregroundStyle(JarvisStatusRole.failure.color).accessibilityHidden(true)
                Text(message)
                    .font(JarvisFont.font(.bodySmall))
                    .foregroundStyle(JarvisTextTone.primary.style)
                    .fixedSize(horizontal: false, vertical: true)
            }
            HStack(spacing: 8) { actions() }
        }
        .jarvisPadding(.medium)
        .frame(maxWidth: .infinity, alignment: .leading)
        .jarvisGlassSurface(cornerRadius: JarvisSwiftUITheme.baseline.radius.surface, isFloating: true)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier(identifier)
    }
}

/// A row on a quiet surface: leading symbol, title, optional detail line and value, chevron when it opens something.
struct JarvisDetailRow: View {
    private static let leadingSymbolWidth: CGFloat = 24

    let title: String
    var subtitle: String?
    var value: String?
    var systemImage: String?
    var identifier = ""
    var isDisabled = false
    var action: (() -> Void)?

    private var label: some View {
        HStack(spacing: 12) {
            if let systemImage {
                Image(systemName: systemImage)
                    .font(JarvisFont.font(.body))
                    .foregroundStyle(JarvisPalette.shared.secondaryColor)
                    .frame(width: Self.leadingSymbolWidth)
                    .accessibilityHidden(true)
            }
            VStack(alignment: .leading, spacing: 2) {
                Text(title).font(JarvisFont.font(.body)).foregroundStyle(JarvisTextTone.primary.style).fixedSize(horizontal: false, vertical: true)
                if let subtitle {
                    Text(subtitle).font(JarvisFont.font(.bodySmall)).foregroundStyle(JarvisTextTone.secondary.style).fixedSize(horizontal: false, vertical: true)
                }
            }
            Spacer(minLength: 8)
            if let value {
                Text(value).font(JarvisFont.font(.body)).foregroundStyle(JarvisTextTone.secondary.style).multilineTextAlignment(.trailing)
            }
            if action != nil {
                JarvisIcon(.chevronRight)
                    .font(JarvisFont.font(.bodySmall, weight: .semibold))
                    .foregroundStyle(JarvisTextTone.tertiary.style)
                    .accessibilityHidden(true)
            }
        }
        .jarvisPadding(.horizontal, .large)
        .jarvisPadding(.vertical, .listRowVertical)
        .frame(maxWidth: .infinity, minHeight: JarvisNotesMetrics.rowMinimumHeight, alignment: .leading)
        .contentShape(Rectangle())
    }

    @ViewBuilder
    var body: some View {
        if let action {
            Button(action: action) { label }
                .buttonStyle(.plain)
                .disabled(isDisabled)
                .opacity(isDisabled ? 0.5 : 1)
                .accessibilityValue(value ?? "")
                .accessibilityIdentifier(identifier)
        } else {
            label
                .accessibilityElement(children: .combine)
                .accessibilityIdentifier(identifier)
        }
    }
}

/// A single choice with a clear selection indicator (symbol and trait, not colour alone).
struct JarvisChoiceRow: View {
    let title: String
    var subtitle: String?
    var systemImage: String?
    var isSelected: Bool
    var isDisabled = false
    var identifier = ""
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 12) {
                JarvisIcon(isSelected ? .checkmarkCircleFill : .circle)
                    .font(JarvisFont.font(.heading))
                    .foregroundStyle(isSelected ? JarvisPalette.shared.primaryColor : Color.secondary)
                    .accessibilityHidden(true)
                if let systemImage {
                    Image(systemName: systemImage).foregroundStyle(JarvisPalette.shared.secondaryColor).accessibilityHidden(true)
                }
                VStack(alignment: .leading, spacing: 2) {
                    Text(title).font(JarvisFont.font(.body)).foregroundStyle(JarvisTextTone.primary.style)
                    if let subtitle { Text(subtitle).font(JarvisFont.font(.bodySmall)).foregroundStyle(JarvisTextTone.secondary.style) }
                }
                Spacer(minLength: 0)
            }
            .jarvisPadding(.horizontal, .large)
            .jarvisPadding(.vertical, .listRowVertical)
            .frame(maxWidth: .infinity, minHeight: JarvisNotesMetrics.rowMinimumHeight, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(isDisabled)
        .opacity(isDisabled ? 0.5 : 1)
        .accessibilityAddTraits(isSelected ? .isSelected : [])
        .accessibilityIdentifier(identifier)
    }
}

/// The open-task circle. Tapping it completes or reopens the task, separately from editing or deleting it.
struct JarvisTaskRing: View {
    var title: String
    var isDone = false
    var isBusy = false
    var isDisabled = false
    var diameter: CGFloat = 26
    var identifier = ""
    var action: (() -> Void)?

    private var glyph: some View {
        ZStack {
            if isBusy {
                JarvisLoadingView(size: .inline)
            } else if isDone {
                JarvisIconName.checkmarkCircleFill.image
                    .resizable().scaledToFit()
                    .foregroundStyle(JarvisPalette.shared.primaryColor)
            } else {
                Circle().strokeBorder(JarvisPalette.shared.primaryColor, lineWidth: 2.5)
            }
        }
        .frame(width: diameter, height: diameter)
    }

    @ViewBuilder
    var body: some View {
        if let action {
            Button(action: action) {
                glyph
                    .frame(width: JarvisSwiftUITheme.baseline.size.touchTarget, height: JarvisSwiftUITheme.baseline.size.touchTarget)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(isDisabled || isBusy)
            .accessibilityLabel(title)
            .accessibilityAddTraits(isDone ? .isSelected : [])
            .accessibilityIdentifier(identifier)
        } else {
            glyph.accessibilityHidden(true)
        }
    }
}

extension View {
    func jarvisPinnedNoteMenu(copy: JarvisNotesCopy, onUnpin: @escaping () -> Void,
                              onDelete: @escaping () -> Void) -> some View {
        contextMenu {
            Button(action: onUnpin) { Label(copy.unpin, systemImage: "pin.slash") }
            Button(role: .destructive, action: onDelete) { Label(copy[.delete], systemImage: "trash") }
        }
    }
}

/// Notes and task rows share the same open, pin and confirmed-delete interactions.
struct JarvisNoteActionRow<Content: View>: View {
    let title: String
    var accessibilityValue = ""
    let identifier: String
    let pinTitle: String
    let pinImage: String
    let deleteTitle: String
    var isPinned = false
    var isDisabled = false
    var extraActionTitle: String?
    var onExtra: (() -> Void)?
    let onOpen: () -> Void
    let onPin: () -> Void
    let onDelete: () -> Void
    @ViewBuilder let content: () -> Content

    private var actions: [JarvisSwipeAction] {
        let pin = JarvisSwipeAction(id: identifier + ".pin", title: pinTitle, systemImage: pinImage, perform: onPin)
        if isPinned { return [pin] }
        return [pin, .init(id: identifier + ".delete", title: deleteTitle, systemImage: "trash",
                            isDestructive: true, perform: onDelete)]
    }

    var body: some View {
        JarvisRowButton(identifier: identifier, action: onOpen, content: content)
            .accessibilityLabel(title)
            .accessibilityValue(accessibilityValue)
            .modifier(JarvisOptionalAccessibilityAction(title: isPinned ? deleteTitle : nil, action: isDisabled ? nil : onDelete))
            .modifier(JarvisOptionalAccessibilityAction(title: extraActionTitle, action: isDisabled ? nil : onExtra))
            .disabled(isDisabled)
            .jarvisSwipeRow(trailing: actions, isEnabled: !isDisabled)
    }
}

/// An accessibility action that exists only when the row has one, such as Complete on a task row.
private struct JarvisOptionalAccessibilityAction: ViewModifier {
    let title: String?
    let action: (() -> Void)?

    @ViewBuilder
    func body(content: Content) -> some View {
        if let title, let action {
            content.accessibilityAction(named: Text(title), action)
        } else {
            content
        }
    }
}

/// A horizontal hairline for row separators drawn in an overlay, where `Divider` would pick the wrong axis.
struct JarvisHairline: View {
    var body: some View {
        Rectangle().fill(Color.primary.opacity(0.12)).frame(height: JarvisNotesMetrics.hairlineThickness).accessibilityHidden(true)
    }
}
