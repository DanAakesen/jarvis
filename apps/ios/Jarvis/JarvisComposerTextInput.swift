import JarvisCore
import os
import SwiftUI
import UIKit

private let composerSignposter = OSSignposter(subsystem: "dk.jarvis.app", category: "composer")

private enum JarvisComposerTextInputMetrics {
    static let maximumLines = 5
}

/// One native editor survives submission so clearing a draft does not dismiss the keyboard.
/// Return submits; a Return that confirms marked text remains an input-method operation.
struct JarvisComposerTextInput: UIViewRepresentable {
    @Binding var draft: ComposerDraft
    let isFocused: Binding<Bool>
    let placeholder: String
    let identifier: String
    let hint: String
    let isDisabled: Bool
    let isCompact: Bool
    let onSubmit: () -> Void
    /// Set only by a screen that takes pictures in its message field (Chat). Paste then offers a picture the owner
    /// copied, when the clipboard holds no text, and hands it over here after the owner's Paste; nil (Home, Voice) keeps
    /// the editor text-only.
    var onPasteImage: (([NSItemProvider]) -> Void)?
    /// The caret's horizontal place in window points, its line (counting wrapped lines) and whether a key just
    /// changed the text: the composer's lights follow it.
    var onCaret: ((CGFloat, Int, Bool) -> Void)?
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    func makeCoordinator() -> Coordinator { Coordinator(parent: self) }

    func makeUIView(context: Context) -> JarvisComposerTextView {
        let view = JarvisComposerTextView()
        view.delegate = context.coordinator
        view.onWindowReady = { [weak coordinator = context.coordinator] view in
            coordinator?.scheduleFocusUpdate(for: view)
        }
        view.onPasteImage = onPasteImage
        return view
    }

    func updateUIView(_ view: JarvisComposerTextView, context: Context) {
        _ = dynamicTypeSize
        let coordinator = context.coordinator
        coordinator.parent = self
        coordinator.isUpdatingView = true
        defer { coordinator.isUpdatingView = false }

        view.onPasteImage = onPasteImage
        let font = UIFont.preferredFont(forTextStyle: .body, compatibleWith: view.traitCollection)
        if view.font != font { view.font = font }
        view.tintColor = UIColor(JarvisPalette.shared.primaryColor)
        view.updatePresentation(compact: isCompact)
        if view.placeholderLabel.font != font { view.placeholderLabel.font = font }
        if view.placeholderLabel.text != placeholder { view.placeholderLabel.text = placeholder }
        if view.accessibilityLabel != placeholder { view.accessibilityLabel = placeholder }
        if view.accessibilityIdentifier != identifier { view.accessibilityIdentifier = identifier }
        if view.accessibilityHint != hint { view.accessibilityHint = hint }
        if view.isEditable == isDisabled { view.isEditable = !isDisabled }
        if view.isSelectable == isDisabled { view.isSelectable = !isDisabled }
        coordinator.reconcileText(in: view)
        coordinator.scheduleFocusUpdate(for: view)
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView: JarvisComposerTextView, context: Context) -> CGSize? {
        guard let width = proposal.width, width.isFinite, width > 0 else { return nil }
        return uiView.composerSize(for: width)
    }

    static func dismantleUIView(_ view: JarvisComposerTextView, coordinator: Coordinator) {
        coordinator.isDetached = true
        view.onWindowReady = nil
        view.onPasteImage = nil
        view.delegate = nil
        view.resignFirstResponder()
    }

    @MainActor
    final class Coordinator: NSObject, UITextViewDelegate {
        var parent: JarvisComposerTextInput
        var isUpdatingView = false
        var isDetached = false
        private var editorRevision: UUID
        private var isReconcilingText = false
        private var focusSync: ComposerFocusSync

        init(parent: JarvisComposerTextInput) {
            self.parent = parent
            editorRevision = parent.draft.revision
            focusSync = ComposerFocusSync(isFocused: parent.isFocused.wrappedValue)
        }

        func reconcileText(in view: JarvisComposerTextView) {
            let current = parent.draft
            let submitted = editorRevision != current.revision
            guard submitted || (view.text != current.text && view.markedTextRange == nil) else { return }

            isReconcilingText = true
            defer { isReconcilingText = false }
            editorRevision = current.revision
            let selection = view.selectedRange
            let wasAtEnd = selection.length == 0 && selection.location == (view.text as NSString).length
            if submitted {
                // A deliberate submission ends the old composition and undo session.
                // No resign/become cycle is needed to clear the same first responder.
                view.unmarkText()
                view.undoManager?.removeAllActions()
            }
            view.text = current.text
            let length = (current.text as NSString).length
            if submitted || wasAtEnd {
                view.selectedRange = NSRange(location: length, length: 0)
            } else {
                let start = min(max(0, selection.location), length)
                view.selectedRange = NSRange(location: start, length: min(selection.length, length - start))
            }
            view.refreshPlaceholderAndSize()
            // The selection callbacks above were muted, so the lights still point at the old
            // caret: a send, dictation or a restored draft reports the new one exactly once,
            // after layout and outside the SwiftUI view update.
            Task { @MainActor [weak self, weak view] in
                guard let self, let view, !self.isDetached else { return }
                self.reportCaret(in: view, typed: false)
            }
        }

        func textView(_ textView: UITextView, shouldChangeTextIn range: NSRange, replacementText text: String) -> Bool {
            guard let view = textView as? JarvisComposerTextView,
                  !isDetached, !isUpdatingView, !isReconcilingText, !parent.isDisabled else { return false }
            // A callback queued before the button consumed the draft belongs to the old editor.
            guard editorRevision == parent.draft.revision else {
                reconcileText(in: view)
                return false
            }
            let length = (view.text as NSString).length
            guard range.location >= 0, range.length >= 0,
                  range.location <= length, range.length <= length - range.location else { return false }
            if text == "\n", !view.isPasting, view.markedTextRange == nil {
                parent.onSubmit()
                // Read through the live binding, not the pre-submit representable value.
                reconcileText(in: view)
                return false
            }
            return true
        }

        func textViewDidChange(_ textView: UITextView) {
            guard let view = textView as? JarvisComposerTextView,
                  !isDetached, !isUpdatingView, !isReconcilingText else { return }
            guard editorRevision == parent.draft.revision, !parent.isDisabled else {
                reconcileText(in: view)
                return
            }
            composerSignposter.emitEvent("Native draft edit")
            parent.draft.edit(view.text, revision: editorRevision)
            view.refreshPlaceholderAndSize()
            reportCaret(in: view, typed: true)
        }

        func textViewDidChangeSelection(_ textView: UITextView) {
            guard !isDetached, !isUpdatingView, !isReconcilingText else { return }
            reportCaret(in: textView, typed: false)
        }

        private func reportCaret(in view: UITextView, typed: Bool) {
            guard let onCaret = parent.onCaret, view.window != nil else { return }
            let rect = view.caretRect(for: view.selectedTextRange?.end ?? view.endOfDocument)
            guard rect.minX.isFinite, rect.minY.isFinite else { return }
            let lineHeight = max(1, view.font?.lineHeight ?? 20)
            let line = max(0, Int(((rect.minY - view.textContainerInset.top) / lineHeight).rounded()))
            onCaret(view.convert(rect, to: nil).midX, line, typed && !view.text.isEmpty)
        }

        func textViewDidBeginEditing(_ textView: UITextView) {
            guard !isDetached else { return }
            if isUpdatingView {
                // Defer rather than drop a tap that began editing while updateUIView was active.
                if let view = textView as? JarvisComposerTextView {
                    scheduleFocusUpdate(for: view)
                }
                return
            }
            focusSync.didSyncFocused()
            if !parent.isFocused.wrappedValue {
                parent.isFocused.wrappedValue = true
            }
        }

        func textViewDidEndEditing(_ textView: UITextView) {
            guard !isDetached else { return }
            focusSync.didEndEditing(duringUpdate: isUpdatingView)
            if isUpdatingView {
                if let view = textView as? JarvisComposerTextView {
                    scheduleFocusUpdate(for: view)
                }
                return
            }
            if parent.isFocused.wrappedValue {
                parent.isFocused.wrappedValue = false
            }
        }

        func scheduleFocusUpdate(for view: JarvisComposerTextView) {
            guard let request = focusSync.scheduleReconcile(
                wantsFocus: parent.isFocused.wrappedValue,
                isDisabled: parent.isDisabled,
                isFirstResponder: view.isFirstResponder
            ) else { return }
            // UIKit delegate callbacks must not write SwiftUI focus state during updateUIView.
            DispatchQueue.main.async { [weak self, weak view] in
                guard let self, let view, !self.isDetached, self.focusSync.isCurrent(request) else { return }
                switch request.action {
                case .none:
                    break
                case .becomeFirstResponder:
                    guard self.parent.isFocused.wrappedValue, !self.parent.isDisabled,
                          view.window != nil, !view.isFirstResponder else { return }
                    view.becomeFirstResponder()
                case .resignFirstResponder(let clearBinding):
                    guard self.parent.isDisabled || !self.parent.isFocused.wrappedValue else { return }
                    if clearBinding, self.parent.isFocused.wrappedValue {
                        self.parent.isFocused.wrappedValue = false
                    }
                    if view.isFirstResponder {
                        view.resignFirstResponder()
                    }
                case .syncBindingFocused:
                    guard !self.parent.isDisabled, view.isFirstResponder else { return }
                    self.focusSync.didSyncFocused()
                    if !self.parent.isFocused.wrappedValue {
                        self.parent.isFocused.wrappedValue = true
                    }
                case .syncBindingBlurred:
                    guard !view.isFirstResponder else { return }
                    self.focusSync.didEndEditing(duringUpdate: false)
                    if self.parent.isFocused.wrappedValue {
                        self.parent.isFocused.wrappedValue = false
                    }
                }
            }
        }
    }
}

/// UIKit owns selection, composition, dictation and scrolling inside the five-line editor.
final class JarvisComposerTextView: UITextView {
    let placeholderLabel = UILabel()
    var onWindowReady: ((JarvisComposerTextView) -> Void)?
    var onPasteImage: (([NSItemProvider]) -> Void)?
    private(set) var isPasting = false
    private var isCompact = false
    private var measured: (width: CGFloat, font: UIFont?, height: CGFloat)?

    init() {
        super.init(frame: .zero, textContainer: nil)
        backgroundColor = .clear
        textColor = .label
        isScrollEnabled = false
        showsVerticalScrollIndicator = false
        textContainerInset = .zero
        textContainer.lineFragmentPadding = 0
        contentInsetAdjustmentBehavior = .never
        adjustsFontForContentSizeCategory = true
        returnKeyType = .send
        setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        placeholderLabel.textColor = .placeholderText
        placeholderLabel.adjustsFontForContentSizeCategory = true
        placeholderLabel.isUserInteractionEnabled = false
        placeholderLabel.isAccessibilityElement = false
        placeholderLabel.accessibilityElementsHidden = true
        addSubview(placeholderLabel)
    }

    required init?(coder: NSCoder) { return nil }

    func updatePresentation(compact: Bool) {
        let inset = compact ? max(0, (JarvisSwiftUITheme.baseline.size.touchTarget - minimumHeight) / 2) : 0
        guard compact != isCompact || textContainerInset.top != inset else { return }
        isCompact = compact
        textContainer.maximumNumberOfLines = compact ? 1 : 0
        textContainer.lineBreakMode = compact ? .byTruncatingTail : .byWordWrapping
        textContainerInset = UIEdgeInsets(top: inset, left: 0, bottom: inset, right: 0)
        if compact {
            isScrollEnabled = false
            setContentOffset(.zero, animated: false)
        }
        measured = nil
        invalidateIntrinsicContentSize()
        setNeedsLayout()
    }

    override func canPerformAction(_ action: Selector, withSender sender: Any?) -> Bool {
        let canPerform = super.canPerformAction(action, withSender: sender)
        guard action == #selector(UIResponderStandardEditActions.paste(_:)) else { return canPerform }
        return pasteRoute(textCanPaste: canPerform) != .none
    }

    override func paste(_ sender: Any?) {
        // The owner's Paste is the only moment the clipboard's picture is read, and the words, the cursor and the
        // selection are left exactly as they are.
        if let onPasteImage,
           pasteRoute(textCanPaste: super.canPerformAction(#selector(UIResponderStandardEditActions.paste(_:)), withSender: sender)) == .image {
            onPasteImage(UIPasteboard.general.itemProviders)
            return
        }
        // A pasted newline is content, even when it is the entire pasteboard string.
        isPasting = true
        defer { isPasting = false }
        super.paste(sender)
    }

    /// The system decides whether text can be pasted. A picture is offered only where a screen opted in, and the
    /// clipboard is asked only whether it holds one, never what is in it.
    private func pasteRoute(textCanPaste: Bool) -> ComposerPasteRoute {
        ComposerPasteRoute.route(
            acceptsImages: onPasteImage != nil,
            isEditable: isEditable,
            textCanPaste: textCanPaste,
            hasImages: UIPasteboard.general.hasImages
        )
    }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        if window != nil { onWindowReady?(self) }
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        placeholderLabel.frame = CGRect(x: 0, y: textContainerInset.top, width: bounds.width, height: minimumHeight)
        guard bounds.width > 0 else { return }
        let needsScrolling = !isCompact && naturalHeight(for: bounds.width) > maximumHeight
        if isScrollEnabled != needsScrolling { isScrollEnabled = needsScrolling }
    }

    func refreshPlaceholderAndSize() {
        placeholderLabel.isHidden = !text.isEmpty
        guard !isCompact else { return }
        let previous = measured
        measured = nil
        if let previous, bounds.width > 0, previous.width == bounds.width, previous.font == font {
            let height = naturalHeight(for: bounds.width)
            if (height > maximumHeight) != isScrollEnabled { setNeedsLayout() }
            if editorHeight(for: previous.height) == editorHeight(for: height) { return }
        }
        invalidateIntrinsicContentSize()
        setNeedsLayout()
    }

    func composerSize(for width: CGFloat) -> CGSize {
        let height = isCompact ? max(minimumHeight, JarvisSwiftUITheme.baseline.size.touchTarget) : editorHeight(for: naturalHeight(for: width))
        return CGSize(width: width, height: height)
    }

    private func editorHeight(for height: CGFloat) -> CGFloat { min(maximumHeight, max(minimumHeight, height)) }

    private var minimumHeight: CGFloat { ceil((font ?? UIFont.preferredFont(forTextStyle: .body)).lineHeight) }
    private var maximumHeight: CGFloat {
        ceil((font ?? UIFont.preferredFont(forTextStyle: .body)).lineHeight * CGFloat(JarvisComposerTextInputMetrics.maximumLines))
    }

    private func naturalHeight(for width: CGFloat) -> CGFloat {
        if let measured, measured.width == width, measured.font == font { return measured.height }
        let interval = composerSignposter.beginInterval("Measure composer text", id: composerSignposter.makeSignpostID())
        defer { composerSignposter.endInterval("Measure composer text", interval) }
        let height = ceil(super.sizeThatFits(CGSize(width: width, height: .greatestFiniteMagnitude)).height)
        measured = (width, font, height)
        return height
    }
}
