import JarvisCore
import SwiftUI

extension JarvisNoteTool {
    var title: String {
        switch self {
        case .undo: "Undo"
        case .redo: "Redo"
        case .linkNote: "Link to a note"
        case .embedNote: "Embed a note"
        case .tag: "Tag"
        case .attach: "Attach"
        case .heading: "Heading"
        case .bold: "Bold"
        case .italic: "Italic"
        case .strikethrough: "Strike through"
        case .highlight: "Highlight"
        case .code: "Code"
        case .quote: "Quote"
        case .comment: "Comment"
        case .link: "Link"
        case .bulletList: "List"
        case .numberedList: "Numbered list"
        case .task: "Task"
        case .indent: "Indent"
        case .outdent: "Outdent"
        case .table: "Table"
        }
    }

    var systemImage: String {
        switch self {
        case .undo: "arrow.uturn.backward"
        case .redo: "arrow.uturn.forward"
        case .linkNote: "link.badge.plus"
        case .embedNote: "doc.on.doc"
        case .tag: "number"
        case .attach: "paperclip"
        case .heading: "textformat.size"
        case .bold: "bold"
        case .italic: "italic"
        case .strikethrough: "strikethrough"
        case .highlight: "highlighter"
        case .code: "chevron.left.forwardslash.chevron.right"
        case .quote: "text.quote"
        case .comment: "text.bubble"
        case .link: "link"
        case .bulletList: "list.bullet"
        case .numberedList: "list.number"
        case .task: "checkmark.square"
        case .indent: "increase.indent"
        case .outdent: "decrease.indent"
        case .table: "tablecells"
        }
    }
}

/// The keyboard bar (ScreenPhoneNoteInsert): one long scrolling pill of tools and a separate round button that hides
/// the keyboard. The tool in use is lit in the accent colour. The last control opens the list of tools.
struct JarvisNoteKeyboardBar: View {
    let layout: JarvisNoteToolLayout
    let lit: Set<JarvisNoteTool>
    var showsSaveAction = false
    var saveTitle = "Save"
    var isSaving = false
    var isSaveDisabled = false
    let onTool: (JarvisNoteTool) -> Void
    let onCustomise: () -> Void
    let onHide: () -> Void
    var onSave: (() -> Void)?
    @Environment(\.jarvisDesign) private var design

    var body: some View {
        HStack(spacing: NoteSpace.s2) {
            JarvisNoteToolStrip(
                layout: layout, lit: lit, onTool: onTool, onCustomise: onCustomise
            )
            .frame(maxWidth: .infinity, minHeight: JarvisShellMetrics.floatingBarHeight)
            .clipShape(Capsule())
            .background { JarvisFloatingBarChrome() }
            if showsSaveAction, let onSave {
                JarvisIconButton(
                    title: saveTitle, systemImage: JarvisNoteGlyph.selected, identifier: "sheet.confirm",
                    isBusy: isSaving, isDisabled: isSaveDisabled, isPrimary: true, isFloating: true,
                    action: onSave
                )
            }
            Button(action: onHide) {
                Image(systemName: JarvisNoteGlyph.hideKeyboard)
                    .font(JarvisFont.font(size: 15, weight: .regular))
                    .foregroundStyle(design.palette.inkMuted)
                    .frame(
                        minWidth: JarvisShellMetrics.floatingBarHeight,
                        minHeight: JarvisShellMetrics.floatingBarHeight
                    )
                    .background { JarvisFloatingBarChrome() }
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Hide keyboard")
            .accessibilityIdentifier("note.keyboard.hide")
        }
        .environment(\.jarvisInsideFloatingSurface, true)
        .padding(.horizontal, NoteSpace.s3)
        .padding(.bottom, NoteSpace.s2)
    }
}

/// The scrolling row of formatting tools shared by `JarvisNoteKeyboardBar` and `JarvisNoteActionBar`.
struct JarvisNoteToolStrip: View {
    let layout: JarvisNoteToolLayout
    let lit: Set<JarvisNoteTool>
    let onTool: (JarvisNoteTool) -> Void
    let onCustomise: () -> Void

    var body: some View {
        ScrollView(.horizontal) {
            HStack(spacing: 0) {
                ForEach(layout.bar) { tool in
                    JarvisNoteToolStripButton(
                        title: tool.title, systemImage: tool.systemImage,
                        isLit: lit.contains(tool),
                        identifier: "note.tool." + tool.rawValue
                    ) { onTool(tool) }
                }
                JarvisNoteToolStripButton(
                    title: "Customise tools", systemImage: "wrench.adjustable",
                    isLit: false,
                    identifier: "note.tools.customise", action: onCustomise
                )
            }
            .padding(.horizontal, NoteSpace.s1)
        }
        .scrollIndicators(.hidden)
    }
}

/// One icon button inside `JarvisNoteToolStrip`.
struct JarvisNoteToolStripButton: View {
    let title: String
    let systemImage: String
    let isLit: Bool
    let identifier: String
    let action: () -> Void
    @Environment(\.jarvisDesign) private var design

    var body: some View {
        let palette = design.palette
        Button(action: action) {
            Image(systemName: systemImage)
                .font(JarvisFont.font(size: 15, weight: .regular))
                .foregroundStyle(isLit ? palette.accentInk : palette.inkMuted)
                .frame(minWidth: NoteSize.touch, minHeight: NoteSize.control)
                .background(isLit ? palette.accentSoft : Color.clear, in: Capsule())
                .frame(minHeight: JarvisShellMetrics.touch)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(title)
        .accessibilityAddTraits(isLit ? .isSelected : [])
        .accessibilityIdentifier(identifier)
    }
}

/// Keeps the bar's tools on this device.
enum JarvisNoteToolStore {
    private static let key = "jarvis.notes.keyboardTools"

    static func load() -> JarvisNoteToolLayout {
        JarvisNoteToolLayout(stored: UserDefaults.standard.stringArray(forKey: key))
    }

    static func save(_ layout: JarvisNoteToolLayout) {
        if layout.isDefault { UserDefaults.standard.removeObject(forKey: key) }
        else { UserDefaults.standard.set(layout.stored, forKey: key) }
    }
}

/// The tool list behind the wrench: drag to reorder, minus moves a tool out of the bar, plus puts it back.
struct JarvisNoteToolListSheet: View {
    let copy: JarvisNotesCopy
    @Binding var layout: JarvisNoteToolLayout
    let onClose: () -> Void
    @Environment(\.jarvisDesign) private var design

    var body: some View {
        let palette = design.palette
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text("Keyboard tools").jarvisType(.heading).foregroundStyle(palette.ink)
                    .accessibilityAddTraits(.isHeader)
                Spacer()
                JarvisSheetCloseButton(title: "Done", action: onClose)
            }
            .padding(.horizontal, NoteSpace.s4).padding(.top, NoteSpace.s4)
            Text(copy.toolsInBar(layout.bar.count, of: JarvisNoteTool.allCases.count))
                .font(JarvisFont.font(size: 12.5)).foregroundStyle(palette.inkMuted)
                .padding(.horizontal, NoteSpace.s4)
            List { // design-guard: allow nativeListForm — drag handles for reordering come from the native List
                Section {
                    ForEach(layout.bar) { tool in
                        row(tool, isIn: true)
                    }
                    .onMove { source, destination in
                        layout.move(from: source, to: destination)
                        JarvisNoteToolStore.save(layout)
                    }
                }
                if !layout.notInBar.isEmpty {
                    Section {
                        ForEach(layout.notInBar) { tool in row(tool, isIn: false) }
                    } header: {
                        Text("Not in the bar").font(JarvisFont.font(size: 12, weight: .medium)).foregroundStyle(palette.inkMuted)
                    }
                }
            }
            .listStyle(.plain)
            .scrollContentBackground(.hidden)
            .environment(\.editMode, .constant(.active))
            Button("Reset") {
                layout.reset()
                JarvisNoteToolStore.save(layout)
            }
            .buttonStyle(JarvisDesignButtonStyle(.ghost))
            .disabled(layout.isDefault)
            .padding(.horizontal, NoteSpace.s4).padding(.bottom, NoteSpace.s3)
        }
        .jarvisAmbientBackground()
        .jarvisSheetChrome(detents: [.medium, .large], dragIndicator: .visible)
        .accessibilityIdentifier("note.tools.sheet")
    }

    private func row(_ tool: JarvisNoteTool, isIn: Bool) -> some View {
        let palette = design.palette
        return HStack(spacing: 10) {
            Button {
                if isIn { layout.remove(tool) } else { layout.add(tool) }
                JarvisNoteToolStore.save(layout)
            } label: {
                Image(systemName: isIn ? JarvisNoteGlyph.toolRemove : JarvisNoteGlyph.toolAdd)
                    .font(JarvisFont.font(size: 18, weight: .regular))
                    .foregroundStyle(isIn ? palette.critical : palette.positive)
                    .frame(minWidth: JarvisShellMetrics.touch, minHeight: JarvisShellMetrics.touch)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel((isIn ? "Remove " : "Add ") + tool.title)
            Image(systemName: tool.systemImage).font(JarvisFont.font(size: 15, weight: .regular))
                .foregroundStyle(palette.inkMuted).frame(width: NoteSpace.s6).accessibilityHidden(true)
            Text(tool.title).font(JarvisFont.font(size: 14)).foregroundStyle(palette.ink)
        }
        .listRowBackground(Rectangle().fill(JarvisSurfaceStyle(color: palette.surface)))
        .listRowSeparatorTint(palette.line)
    }
}
