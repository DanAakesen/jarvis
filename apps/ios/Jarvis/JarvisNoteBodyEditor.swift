import JarvisCore
import SwiftUI
import UIKit

/// Matches of Find in note inside one text block: all of them are marked, the current one is filled.
struct JarvisNoteFindMarks: Equatable {
    var ranges: [NSRange] = []
    var current: NSRange?
}

/// Draws a task's box over the slot the formatter left for it, as in ScreenPhoneNoteOpen: an outlined rounded square,
/// or the accent square with a check. The stored Markdown is not touched.
final class JarvisNoteLayoutManager: NSLayoutManager {
    static let checkbox = NSAttributedString.Key("JarvisNoteCheckbox")
    static let side: CGFloat = 18
    private static let radius: CGFloat = 5
    private static let stroke: CGFloat = 1.5
    private static let checkStroke: CGFloat = 2

    override func drawGlyphs(forGlyphRange glyphsToShow: NSRange, at origin: CGPoint) {
        super.drawGlyphs(forGlyphRange: glyphsToShow, at: origin)
        guard let storage = textStorage, let container = textContainers.first else { return }
        let characters = characterRange(forGlyphRange: glyphsToShow, actualGlyphRange: nil)
        guard NSMaxRange(characters) <= storage.length else { return }
        storage.enumerateAttribute(Self.checkbox, in: characters) { value, range, _ in
            guard let checked = value as? Bool, range.length > 0 else { return }
            let glyphs = glyphRange(forCharacterRange: NSRange(location: range.location, length: 1), actualCharacterRange: nil)
            guard glyphs.length > 0 else { return }
            let slot = boundingRect(forGlyphRange: glyphs, in: container)
            let line = lineFragmentUsedRect(forGlyphAt: glyphs.location, effectiveRange: nil)
            let frame = CGRect(x: origin.x + slot.minX, y: origin.y + line.midY - Self.side / 2, width: Self.side, height: Self.side)
            Self.drawBox(in: frame, checked: checked)
        }
    }

    private static func drawBox(in frame: CGRect, checked: Bool) {
        let palette = JarvisDesignPalette.current
        let box = UIBezierPath(roundedRect: frame.insetBy(dx: stroke / 2, dy: stroke / 2), cornerRadius: radius)
        if checked {
            UIColor(palette.accent).setFill()
            box.fill()
            let check = UIBezierPath()
            check.move(to: CGPoint(x: frame.minX + frame.width * 0.26, y: frame.minY + frame.height * 0.52))
            check.addLine(to: CGPoint(x: frame.minX + frame.width * 0.43, y: frame.minY + frame.height * 0.69))
            check.addLine(to: CGPoint(x: frame.minX + frame.width * 0.75, y: frame.minY + frame.height * 0.33))
            check.lineWidth = checkStroke
            check.lineCapStyle = .round
            check.lineJoinStyle = .round
            UIColor(palette.onAccent).setStroke()
            check.stroke()
        } else {
            box.lineWidth = stroke
            UIColor(palette.inkMuted).setStroke()
            box.stroke()
        }
    }
}

/// Handles Return at the keyboard boundary to leave pasted Markdown and toolbar edits intact.
final class JarvisNoteTextView: UITextView {
    private var pasting = false
    var lastSource: String?
    var lastSelectedLines: NSRange?
    var lastSizeCategory: UIContentSizeCategory?
    var isFormatting = false
    var findMarks = JarvisNoteFindMarks()
    var lastFindMarks = JarvisNoteFindMarks()
    /// The layout manager does not retain its text storage, so the view keeps it.
    private var ownedStorage: NSTextStorage?

    /// A text view on TextKit 1 with the layout manager that draws the task boxes.
    static func make() -> JarvisNoteTextView {
        let storage = NSTextStorage()
        let manager = JarvisNoteLayoutManager()
        storage.addLayoutManager(manager)
        let container = NSTextContainer(size: CGSize(width: 0, height: CGFloat.greatestFiniteMagnitude))
        container.widthTracksTextView = true
        manager.addTextContainer(container)
        let view = JarvisNoteTextView(frame: .zero, textContainer: container)
        view.ownedStorage = storage
        return view
    }

    override func paste(_ sender: Any?) {
        pasting = true
        defer { pasting = false }
        super.paste(sender)
    }

    override func insertText(_ input: String) {
        guard input == "\n", !pasting, markedTextRange == nil,
              let edit = JarvisMarkdownList.returnEdit(in: text, selection: selectedRange) else {
            super.insertText(input)
            return
        }
        if edit.replacement.isEmpty {
            selectedRange = edit.range
            super.deleteBackward()
        } else {
            super.insertText(edit.replacement)
        }
    }
}

struct JarvisNoteBodyEditor: UIViewRepresentable {
    @Binding var text: String
    @Binding var selection: NSRange?
    @Binding var focused: Bool
    let label: String
    var findMarks = JarvisNoteFindMarks()
    @Environment(\.isEnabled) private var isEnabled

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeUIView(context: Context) -> JarvisNoteTextView {
        let view = JarvisNoteTextView.make()
        view.layoutManager.delegate = view
        view.backgroundColor = .clear
        view.font = .preferredFont(forTextStyle: .body)
        view.adjustsFontForContentSizeCategory = true
        view.isScrollEnabled = false
        view.accessibilityIdentifier = "editor.body"
        view.delegate = context.coordinator
        return view
    }

    func updateUIView(_ view: JarvisNoteTextView, context: Context) {
        let coordinator = context.coordinator
        coordinator.parent = self
        coordinator.updating = true
        defer { coordinator.updating = false }
        view.accessibilityLabel = label
        view.isEditable = isEnabled
        view.tintColor = UIColor(JarvisDesignPalette.current.accent)
        view.findMarks = findMarks
        if view.markedTextRange == nil {
            if view.text != text { view.text = text }
            if let selection, view.selectedRange != selection, Range(selection, in: text) != nil {
                view.selectedRange = selection
            }
            view.formatDocument()
        }
        if view.isFirstResponder != focused {
            DispatchQueue.main.async { [weak view] in
                guard let view, view.window != nil, view.isFirstResponder != coordinator.parent.focused else { return }
                if coordinator.parent.focused { view.becomeFirstResponder() } else { view.resignFirstResponder() }
            }
        }
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView: JarvisNoteTextView, context: Context) -> CGSize? {
        guard let width = proposal.width, width.isFinite, width > 0 else { return nil }
        return uiView.sizeThatFits(CGSize(width: width, height: .greatestFiniteMagnitude))
    }

    @MainActor final class Coordinator: NSObject, UITextViewDelegate {
        var parent: JarvisNoteBodyEditor
        var updating = false

        init(_ parent: JarvisNoteBodyEditor) { self.parent = parent }

        func textViewDidChange(_ view: UITextView) {
            guard !updating, (view as? JarvisNoteTextView)?.isFormatting != true else { return }
            parent.text = view.text
            parent.selection = view.selectedRange
            view.invalidateIntrinsicContentSize()
        }

        func textViewDidChangeSelection(_ view: UITextView) {
            if !updating, view.isFirstResponder, (view as? JarvisNoteTextView)?.isFormatting != true {
                parent.selection = view.selectedRange
            }
        }

        func textViewDidBeginEditing(_ view: UITextView) {
            parent.focused = true
            (view as? JarvisNoteTextView)?.formatDocument()
        }

        func textViewDidEndEditing(_ view: UITextView) {
            parent.focused = false
            (view as? JarvisNoteTextView)?.formatDocument()
        }
    }
}
