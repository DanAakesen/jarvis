import JarvisCore
import SwiftUI
import UIKit

/// Text that flows around a free rectangle at its top right corner, the way text wraps a floated image: lines that start
/// beside the corner stop short of it, lines below it use the full width, and a word that is too wide for the room beside
/// the corner starts below it whole. The Home briefing card lays its answer buttons over that corner so the message uses
/// the whole card (#2690). SwiftUI `Text` cannot wrap around a view, so the lines are laid out by TextKit; the rule for
/// each line is `JarvisCornerFlow`. Text and sizes follow the type scale and Dynamic Type exactly like `.jarvisType`.
/// Left-to-right text only: the app's languages are Danish and English.
struct JarvisCornerText: UIViewRepresentable {
    struct Run: Equatable {
        let text: String
        var isAccent = false
    }

    /// One block of text in a role of the type scale, `color` for its plain runs.
    struct Paragraph: Equatable {
        let role: JarvisFont.Role
        let color: Color
        let runs: [Run]
    }

    let paragraphs: [Paragraph]
    /// The colour of the accent runs, which are also set in the semibold face (the heaviest Geist face the app bundles).
    let accent: Color
    /// The rectangle at the top right, in this view's coordinates, that no text may enter.
    let corner: JarvisCornerFlow.Corner
    /// The space between two paragraphs.
    let paragraphSpacing: CGFloat
    let label: String
    let identifier: String
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    func makeUIView(context: Context) -> JarvisCornerTextView {
        let view = JarvisCornerTextView()
        view.isAccessibilityElement = true
        view.accessibilityTraits = [.staticText, .header]
        view.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        return view
    }

    func updateUIView(_ view: JarvisCornerTextView, context: Context) {
        apply(to: view)
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView: JarvisCornerTextView, context: Context) -> CGSize? {
        guard let width = proposal.width, width.isFinite, width > 0 else { return nil }
        apply(to: uiView)
        return CGSize(width: width, height: uiView.height(for: width))
    }

    private func apply(to view: JarvisCornerTextView) {
        view.update(text: attributedText(), corner: corner)
        view.accessibilityLabel = label
        view.accessibilityIdentifier = identifier
    }

    private func attributedText() -> NSAttributedString {
        let category = sizeCategory
        let visible = paragraphs.filter { paragraph in paragraph.runs.contains { !$0.text.isEmpty } }
        let result = NSMutableAttributedString()
        for (index, paragraph) in visible.enumerated() {
            let style = JarvisDesignTokens.typeStyle(paragraph.role)
            let plain = JarvisFont.uiFont(paragraph.role, category: category)
            let strong = JarvisFont.uiFont(paragraph.role, weight: .semibold, category: category)
            let isLast = index == visible.count - 1
            let spacing = NSMutableParagraphStyle()
            spacing.paragraphSpacing = isLast ? 0 : paragraphSpacing
            let kern = CGFloat(style.size * style.tracking)
            for run in paragraph.runs {
                result.append(NSAttributedString(string: run.text, attributes: [
                    .font: run.isAccent ? strong : plain,
                    .foregroundColor: UIColor(run.isAccent ? accent : paragraph.color),
                    .kern: kern,
                    .paragraphStyle: spacing,
                ]))
            }
            if !isLast {
                result.append(NSAttributedString(string: "\n", attributes: [.font: plain, .paragraphStyle: spacing]))
            }
        }
        return result
    }

    /// The Dynamic Type size the card is drawn at, as the category `UIFontMetrics` scales for.
    private var sizeCategory: UIContentSizeCategory {
        switch dynamicTypeSize {
        case .xSmall: .extraSmall
        case .small: .small
        case .medium: .medium
        case .large: .large
        case .xLarge: .extraLarge
        case .xxLarge: .extraExtraLarge
        case .xxxLarge: .extraExtraExtraLarge
        case .accessibility1: .accessibilityMedium
        case .accessibility2: .accessibilityLarge
        case .accessibility3: .accessibilityExtraLarge
        case .accessibility4: .accessibilityExtraExtraLarge
        case .accessibility5: .accessibilityExtraExtraExtraLarge
        @unknown default: .large
        }
    }
}

/// Draws the text with one TextKit stack. It is never shorter than the corner, so whatever follows it starts below
/// the controls that sit over the corner.
final class JarvisCornerTextView: UIView {
    private let storage = NSTextStorage()
    private let manager = NSLayoutManager()
    private let container = JarvisCornerContainer()

    override init(frame: CGRect) {
        super.init(frame: frame)
        storage.addLayoutManager(manager)
        manager.addTextContainer(container)
        container.lineFragmentPadding = 0
        backgroundColor = .clear
        contentMode = .redraw
        isUserInteractionEnabled = false
    }

    required init?(coder: NSCoder) { nil }

    func update(text: NSAttributedString, corner: JarvisCornerFlow.Corner) {
        var changed = false
        if !storage.isEqual(to: text) {
            storage.setAttributedString(text)
            changed = true
        }
        if container.corner != corner {
            container.corner = corner
            changed = true
        }
        guard changed else { return }
        manager.invalidateLayout(forCharacterRange: NSRange(location: 0, length: storage.length), actualCharacterRange: nil)
        setNeedsDisplay()
    }

    func height(for width: CGFloat) -> CGFloat {
        if container.size.width != width { container.size = CGSize(width: width, height: .greatestFiniteMagnitude) }
        manager.ensureLayout(for: container)
        return max(ceil(manager.usedRect(for: container).maxY), CGFloat(container.corner.height))
    }

    override func draw(_ rect: CGRect) {
        _ = height(for: bounds.width)
        let glyphs = manager.glyphRange(for: container)
        manager.drawBackground(forGlyphRange: glyphs, at: .zero)
        manager.drawGlyphs(forGlyphRange: glyphs, at: .zero)
    }
}

/// Asks `JarvisCornerFlow` for the room of every line that starts above the corner's bottom edge.
final class JarvisCornerContainer: NSTextContainer {
    var corner = JarvisCornerFlow.Corner.none

    override func lineFragmentRect(
        forProposedRect proposedRect: CGRect, at characterIndex: Int, writingDirection baseWritingDirection: NSWritingDirection,
        remaining remainingRect: UnsafeMutablePointer<CGRect>?
    ) -> CGRect {
        var proposed = proposedRect
        if Double(proposedRect.minY) < corner.height {
            switch JarvisCornerFlow.room(
                top: Double(proposedRect.minY), containerWidth: Double(size.width), corner: corner,
                firstWord: firstWordWidth(at: characterIndex)
            ) {
            case .width(let width): proposed.size.width = min(proposedRect.width, CGFloat(width))
            case .below(let top): proposed.origin.y = CGFloat(top)
            }
        }
        return super.lineFragmentRect(
            forProposedRect: proposed, at: characterIndex, writingDirection: baseWritingDirection, remaining: remainingRect
        )
    }

    /// The width of the first word that starts at or after `index`, up to the next space or hyphen (a line may break
    /// after a hyphen). A word that is wider than the room beside the corner would otherwise be broken in the middle.
    private func firstWordWidth(at index: Int) -> Double {
        guard let storage = layoutManager?.textStorage, index < storage.length else { return 0 }
        let text = storage.string as NSString
        let spaces = CharacterSet.whitespacesAndNewlines
        let hyphens = CharacterSet(charactersIn: "-\u{2010}")
        let start = text.rangeOfCharacter(
            from: spaces.inverted, options: [], range: NSRange(location: index, length: text.length - index)
        )
        guard start.location != NSNotFound else { return 0 }
        let separator = text.rangeOfCharacter(
            from: spaces.union(hyphens), options: [], range: NSRange(location: start.location, length: text.length - start.location)
        )
        var end = text.length
        if separator.location != NSNotFound {
            let isHyphen = text.substring(with: separator).rangeOfCharacter(from: hyphens) != nil
            end = isHyphen ? NSMaxRange(separator) : separator.location
        }
        let word = storage.attributedSubstring(from: NSRange(location: start.location, length: end - start.location))
        return Double(ceil(word.size().width))
    }
}

extension JarvisFont {
    /// A role of the scale as a UIKit font, for text that is laid out by UIKit. The face and size are those of
    /// `font(_:)`, scaled with Dynamic Type by the same text style, so it measures and draws as SwiftUI text would.
    static func uiFont(_ role: Role, weight: JarvisFontWeight? = nil, category: UIContentSizeCategory) -> UIFont {
        let style = JarvisDesignTokens.typeStyle(role)
        let size = CGFloat(style.size)
        let base = UIFont(name: name(weight ?? style.weight, mono: style.isMono), size: size) ?? UIFont.systemFont(ofSize: size)
        return UIFontMetrics(forTextStyle: uiTextStyle(role))
            .scaledFont(for: base, compatibleWith: UITraitCollection(preferredContentSizeCategory: category))
    }

    private static func uiTextStyle(_ role: Role) -> UIFont.TextStyle {
        switch textStyle(role) {
        case .largeTitle: .largeTitle
        case .title: .title1
        case .title2: .title2
        case .title3: .title3
        case .headline: .headline
        case .subheadline: .subheadline
        case .body: .body
        case .callout: .callout
        case .footnote: .footnote
        case .caption: .caption1
        case .caption2: .caption2
        @unknown default: .body
        }
    }
}
