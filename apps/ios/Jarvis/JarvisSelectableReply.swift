import JarvisCore
import SwiftUI
import UIKit

/// A single native selection range spans the whole reply, including paragraphs and lists.
struct JarvisSelectableReply: UIViewRepresentable {
    let text: String
    let identifier: String
    var rendersMarkdown = true
    /// Muted ink for text that stands beside a written reply.
    var isSecondary = false
    var onTap: (() -> Void)? = nil
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.chatSelectionReporter) private var selectionReporter

    // Shared by every reply, so one that scrolls back into view is not parsed or laid out again (#2858).
    private static let texts = ChatRenderCache<Coordinator.Rendered, NSAttributedString>()
    private static let sizes = ChatRenderCache<SizeKey, CGSize>(limit: 400)

    private struct SizeKey: Hashable {
        let rendered: Coordinator.Rendered
        /// The size the text view draws at now, which UIKit can change before the next update.
        let textSize: UIContentSizeCategory
        let width: CGFloat
    }

    /// The streaming reply changes with every update, so keeping its versions would only cost memory.
    private var isKept: Bool { identifier != "chat.reply.streaming" }

    func makeUIView(context: Context) -> UITextView {
        let view = UITextView()
        view.backgroundColor = .clear
        view.isEditable = false
        view.isSelectable = true
        view.isScrollEnabled = false
        view.textContainerInset = .zero
        view.textContainer.lineFragmentPadding = 0
        view.adjustsFontForContentSizeCategory = true
        view.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        view.delegate = context.coordinator
        let tap = UITapGestureRecognizer(target: context.coordinator, action: #selector(Coordinator.tapped))
        tap.cancelsTouchesInView = false
        tap.delaysTouchesBegan = false
        tap.delaysTouchesEnded = false
        tap.delegate = context.coordinator
        view.addGestureRecognizer(tap)
        return view
    }

    func makeCoordinator() -> Coordinator { Coordinator() }

    final class Coordinator: NSObject, UIGestureRecognizerDelegate, UITextViewDelegate {
        /// Everything the attributed text is built from; an unchanged value keeps the text already shown.
        struct Rendered: Hashable {
            let text: String
            let rendersMarkdown: Bool
            let textSize: UIContentSizeCategory
            let legibilityWeight: UILegibilityWeight
            let paragraphSpacing: CGFloat
            let isSecondary: Bool
        }

        var rendered: Rendered?
        var linkPalette: JarvisPaletteSelection?
        var onTap: (() -> Void)?
        var selectionChanged: ((Bool) -> Void)?
        var isUpdatingView = false
        var isDetached = false
        private var hasSelection = false
        private var touchBeganAt: TimeInterval = 0
        func textViewDidChangeSelection(_ textView: UITextView) {
            guard !isUpdatingView, !isDetached else { return }
            let selected = textView.selectedRange.length > 0
            guard selected != hasSelection else { return }
            hasSelection = selected
            selectionChanged?(selected)
        }

        func clearSelection() {
            if hasSelection { selectionChanged?(false) }
            hasSelection = false
        }

        @objc func tapped() {
            // A long press belongs to UIKit text selection. Do not reflow the
            // reply by revealing its timestamp when the selection touch ends.
            guard ProcessInfo.processInfo.systemUptime - touchBeganAt < 0.35 else { return }
            onTap?()
        }
        func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer,
                               shouldRequireFailureOf otherGestureRecognizer: UIGestureRecognizer) -> Bool {
            otherGestureRecognizer is UILongPressGestureRecognizer
        }
        func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer,
                               shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer) -> Bool { true }
        func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
            touchBeganAt = touch.timestamp
            guard let view = gestureRecognizer.view as? UITextView else { return false }
            if view.selectedRange.length > 0 { return false }
            let point = touch.location(in: view)
            if let position = view.closestPosition(to: point) {
                let index = view.offset(from: view.beginningOfDocument, to: position)
                if index < view.attributedText.length,
                   view.attributedText.attribute(.link, at: index, effectiveRange: nil) != nil { return false }
            }
            return true
        }
    }

    func updateUIView(_ view: UITextView, context: Context) {
        context.coordinator.onTap = onTap
        context.coordinator.selectionChanged = { [selectionReporter] in selectionReporter?.report(identifier, $0) }
        _ = dynamicTypeSize
        view.accessibilityIdentifier = identifier
        // Assigning link attributes redraws the text, so only a new palette does it. Comparing the colours would not:
        // each dynamic colour is its own object.
        let palette = JarvisPalette.shared.selection
        if context.coordinator.linkPalette != palette {
            context.coordinator.linkPalette = palette
            view.linkTextAttributes = [.foregroundColor: UIColor(palette.primaryColor)]
        }
        // Every Chat update reaches every visible reply: parsing its Markdown again each time held the main thread
        // while another reply streamed in (#2858).
        let rendered = Coordinator.Rendered(
            text: text, rendersMarkdown: rendersMarkdown, textSize: view.traitCollection.preferredContentSizeCategory,
            legibilityWeight: view.traitCollection.legibilityWeight, paragraphSpacing: theme.spacing.small,
            isSecondary: isSecondary
        )
        guard context.coordinator.rendered != rendered else { return }
        context.coordinator.rendered = rendered
        let value = isKept
            ? Self.texts.value(for: rendered) { attributedText(traits: view.traitCollection) }
            : attributedText(traits: view.traitCollection)
        // Activity updates must not reset the owner's selection.
        if !view.attributedText.isEqual(to: value) {
            let selection = view.selectedRange
            let previous = view.attributedText.string as NSString
            let updated = value.string as NSString
            context.coordinator.isUpdatingView = true
            view.attributedText = value
            if selection.length > 0, NSMaxRange(selection) <= updated.length,
               NSMaxRange(selection) <= previous.length,
               previous.substring(with: selection) == updated.substring(with: selection) {
                view.selectedRange = selection
            }
            context.coordinator.isUpdatingView = false
            // Programmatic text replacement need not deliver a selection delegate callback.
            DispatchQueue.main.async { [weak view, weak coordinator = context.coordinator] in
                if let view { coordinator?.textViewDidChangeSelection(view) }
            }
        }
    }

    static func dismantleUIView(_ uiView: UITextView, coordinator: Coordinator) {
        coordinator.isDetached = true
        coordinator.clearSelection()
        uiView.delegate = nil
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView: UITextView, context: Context) -> CGSize? {
        let proposedWidth = proposal.width ?? JarvisChatScreenMetrics.chatMessageMaximumWidth
        guard isKept, let rendered = context.coordinator.rendered else { return measure(uiView, width: proposedWidth) }
        let key = SizeKey(
            rendered: rendered, textSize: uiView.traitCollection.preferredContentSizeCategory, width: proposedWidth)
        return Self.sizes.value(for: key) { measure(uiView, width: proposedWidth) }
    }

    private func measure(_ uiView: UITextView, width proposedWidth: CGFloat) -> CGSize {
        let width: CGFloat
        if rendersMarkdown {
            width = proposedWidth
        } else {
            // Plain user bubbles still fit short text rather than stretching across the chat.
            width = min(proposedWidth, max(1, ceil(uiView.attributedText.boundingRect(
                with: CGSize(width: proposedWidth, height: .greatestFiniteMagnitude),
                options: [.usesLineFragmentOrigin, .usesFontLeading], context: nil
            ).width)))
        }
        return CGSize(width: width, height: ceil(uiView.sizeThatFits(
            CGSize(width: width, height: .greatestFiniteMagnitude)
        ).height))
    }

    private func attributedText(traits: UITraitCollection) -> NSAttributedString {
        let ink: UIColor = isSecondary ? .secondaryLabel : .label
        if !rendersMarkdown {
            return NSAttributedString(string: text, attributes: [
                .font: UIFont.preferredFont(forTextStyle: .body, compatibleWith: traits),
                .foregroundColor: ink,
            ])
        }
        let result = NSMutableAttributedString(string: "")
        for (index, block) in ChatMarkdownBlock.parse(text).enumerated() {
            if index > 0 { result.append(NSAttributedString(string: "\n")) }
            let content: String
            let style: UIFont.TextStyle
            let prefix: String
            switch block {
            case .heading(let level, let value):
                content = value
                style = level == 1 ? .title2 : (level == 2 ? .title3 : .headline)
                prefix = ""
            case .paragraph(let value):
                content = value
                style = .body
                prefix = ""
            case .listItem(let marker, let value):
                content = value
                style = .body
                prefix = marker + "  "
            }
            let font = UIFont.preferredFont(forTextStyle: style, compatibleWith: traits)
            let paragraph = NSMutableParagraphStyle()
            paragraph.paragraphSpacing = theme.spacing.small
            paragraph.headIndent = (prefix as NSString).size(withAttributes: [.font: font]).width
            let segment = NSMutableAttributedString(string: prefix, attributes: [.font: font, .foregroundColor: ink])
            let attributed = (try? AttributedString(markdown: content)) ?? AttributedString(content)
            for run in attributed.runs {
                var runFont = font
                var fontTraits: UIFontDescriptor.SymbolicTraits = []
                if run.inlinePresentationIntent?.contains(.stronglyEmphasized) == true || style != .body { fontTraits.insert(.traitBold) }
                if run.inlinePresentationIntent?.contains(.emphasized) == true { fontTraits.insert(.traitItalic) }
                if let descriptor = font.fontDescriptor.withSymbolicTraits(fontTraits) { runFont = UIFont(descriptor: descriptor, size: font.pointSize) }
                if run.inlinePresentationIntent?.contains(.code) == true { runFont = .monospacedSystemFont(ofSize: font.pointSize, weight: .regular) }
                var attributes: [NSAttributedString.Key: Any] = [.font: runFont, .foregroundColor: ink]
                if let link = run.link { attributes[.link] = link }
                if run.inlinePresentationIntent?.contains(.strikethrough) == true { attributes[.strikethroughStyle] = NSUnderlineStyle.single.rawValue }
                segment.append(NSAttributedString(string: String(attributed[run.range].characters), attributes: attributes))
            }
            segment.addAttribute(.paragraphStyle, value: paragraph, range: NSRange(location: 0, length: segment.length))
            result.append(segment)
        }
        return result
    }
}
