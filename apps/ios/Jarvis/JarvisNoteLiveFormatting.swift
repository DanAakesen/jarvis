import CoreText
import JarvisCore
import SwiftUI
import UIKit

/// Layout-only Markdown decoration. The text storage's characters and all UIKit selection
/// offsets remain the original Markdown, including while copying, undoing or using the toolbar.
extension JarvisNoteTextView: NSLayoutManagerDelegate {
    private static let displayedGlyph = NSAttributedString.Key("JarvisNoteDisplayedGlyph")
    private static let blankLineSize: CGFloat = 8
    private static let checkboxGap: CGFloat = 6

    func formatDocument() {
        guard markedTextRange == nil, !isFormatting else { return }
        let source = textStorage.string
        let ns = source as NSString
        let selectedLines = isFirstResponder && selectedRange.location != NSNotFound
            ? ns.lineRange(for: selectedRange) : nil
        let sizeCategory = traitCollection.preferredContentSizeCategory
        guard source != lastSource || selectedLines != lastSelectedLines || sizeCategory != lastSizeCategory
                || findMarks != lastFindMarks else { return }
        isFormatting = true
        defer { isFormatting = false }
        lastSource = source
        lastSelectedLines = selectedLines
        lastSizeCategory = sizeCategory
        lastFindMarks = findMarks

        let palette = JarvisDesignPalette.current
        let baseFont = UIFont.preferredFont(forTextStyle: .body, compatibleWith: traitCollection)
        let base: [NSAttributedString.Key: Any] = [.font: baseFont, .foregroundColor: UIColor(palette.ink)]
        let whole = NSRange(location: 0, length: ns.length)
        textStorage.beginEditing()
        textStorage.setAttributes(base, range: whole)
        let document = JarvisNoteDocument(source)
        var start = document.metadata.utf16.count
        for block in document.blocks {
            let prefix = NSRange(location: start, length: block.prefix.utf16.count)
            let body = NSRange(location: NSMaxRange(prefix), length: block.text.utf16.count)
            let line = NSRange(location: start, length: prefix.length + body.length)
            let ending = NSRange(location: NSMaxRange(line), length: block.ending.utf16.count)
            start = NSMaxRange(ending)
            guard line.length > 0 else {
                // A blank line is only a short gap between blocks, until the caret is on it.
                let caretHere = selectedLines.map { NSIntersectionRange($0, ending).length > 0 } ?? false
                if ending.length > 0, !caretHere {
                    textStorage.addAttribute(.font, value: UIFont.systemFont(ofSize: Self.blankLineSize), range: ending)
                }
                continue
            }
            let showMarkup = selectedLines.map { NSIntersectionRange($0, line).length > 0 } ?? false
            if block.isCode {
                applyCode(to: line, font: baseFont)
                let trimmed = block.text.trimmingCharacters(in: .whitespaces)
                if !showMarkup, trimmed.hasPrefix("```") || trimmed.hasPrefix("~~~") {
                    hide(line)
                }
                continue
            }
            if block.headingLevel > 0 {
                let styles: [UIFont.TextStyle] = [.title1, .title2, .title3, .headline, .subheadline, .body]
                let font = UIFont.preferredFont(forTextStyle: styles[block.headingLevel - 1], compatibleWith: traitCollection)
                textStorage.addAttribute(.font, value: font, range: line)
                applyTrait(.traitBold, to: line)
            } else if block.isChecked {
                textStorage.addAttributes([.strikethroughStyle: NSUnderlineStyle.single.rawValue,
                                           .foregroundColor: UIColor(palette.inkMuted)], range: body)
            } else if block.prefix.trimmingCharacters(in: .whitespaces) == ">" {
                applyTrait(.traitItalic, to: body)
            }
            if !showMarkup, prefix.length > 0 {
                formatPrefix(block, range: prefix)
            }
            if block.isBullet || block.isChecklist {
                // A wrapped list line starts under the item's text, not under its marker (build 191).
                hangIndent(block, paragraph: NSRange(location: line.location, length: line.length + ending.length),
                           showsMarkup: showMarkup, font: baseFont)
            }
            for span in JarvisNoteInlineSpan.parse(block.text) {
                let inner = NSRange(location: body.location + span.content.location, length: span.content.length)
                switch span.style {
                case .bold: applyTrait(.traitBold, to: inner)
                case .italic: applyTrait(.traitItalic, to: inner)
                case .highlight: textStorage.addAttribute(.backgroundColor, value: UIColor(JarvisNotesMetrics.highlight), range: inner)
                case .code: applyCode(to: inner, font: baseFont)
                case .link: textStorage.addAttribute(.foregroundColor, value: tintColor ?? UIColor.link, range: inner)
                }
                if !showMarkup {
                    let left = body.location + span.range.location
                    let end = body.location + NSMaxRange(span.range)
                    hide(NSRange(location: left, length: inner.location - left))
                    hide(NSRange(location: NSMaxRange(inner), length: end - NSMaxRange(inner)))
                }
            }
        }
        styleMarkers(in: ns)
        applyFindMarks(palette: palette)
        textStorage.endEditing()
        layoutManager.invalidateGlyphs(forCharacterRange: whole, changeInLength: 0, actualCharacterRange: nil)
        typingAttributes = base
        invalidateIntrinsicContentSize()
        setNeedsDisplay()
    }

    private func formatPrefix(_ block: JarvisNoteDocument.Block, range: NSRange) {
        let token = block.prefix.trimmingCharacters(in: .whitespaces)
        if block.isChecklist || (block.isBullet && token.first?.isNumber == false) {
            // Keep indentation and the final space. Use the marker's glyph slot for the visual bullet.
            let leading = block.prefix.prefix(while: { $0.isWhitespace }).utf16.count
            let marker = range.location + leading
            let markerRange = NSRange(location: marker, length: 1)
            let font = UIFont.preferredFont(forTextStyle: .body, compatibleWith: traitCollection)
            if block.isChecklist {
                // The layout manager draws the box over this slot (JarvisNoteLayoutManager), so the slot is a space made as
                // wide as the box; no font has to carry a box glyph.
                let space = (" " as NSString).size(withAttributes: [.font: font]).width
                textStorage.addAttributes([Self.displayedGlyph: 0x20,
                                           JarvisNoteLayoutManager.checkbox: block.isChecked,
                                           .kern: max(0, JarvisNoteLayoutManager.side + Self.checkboxGap - space)], range: markerRange)
            } else {
                var chosen = font as CTFont
                var unit = UniChar(0x2022)
                var glyph: CGGlyph = 0
                if !CTFontGetGlyphsForCharacters(chosen, &unit, &glyph, 1) {
                    chosen = CTFontCreateForString(font as CTFont, "\u{2022}" as CFString, CFRange(location: 0, length: 1))
                }
                textStorage.addAttributes([.font: chosen as UIFont, Self.displayedGlyph: 0x2022], range: markerRange)
            }
            hide(NSRange(location: marker + 1, length: max(0, NSMaxRange(range) - marker - 2)))
        } else if !block.isBullet {
            hide(range)
        }
    }

    /// The hanging indent of a list item: the width its marker takes as drawn, so the second and later lines of a
    /// wrapped item line up with its text. With the caret on the line the raw marker shows, so that width is used.
    private func hangIndent(_ block: JarvisNoteDocument.Block, paragraph: NSRange, showsMarkup: Bool, font: UIFont) {
        let width: (String) -> CGFloat = { ($0 as NSString).size(withAttributes: [.font: font]).width }
        let token = block.prefix.trimmingCharacters(in: .whitespaces)
        let leading = width(String(block.prefix.prefix(while: { $0.isWhitespace })))
        let indent: CGFloat
        if showsMarkup || (!block.isChecklist && token.first?.isNumber == true) {
            indent = width(block.prefix)
        } else if block.isChecklist {
            indent = leading + JarvisNoteLayoutManager.side + Self.checkboxGap + width(" ")
        } else {
            indent = leading + width("\u{2022} ")
        }
        let style = NSMutableParagraphStyle()
        style.headIndent = ceil(indent)
        textStorage.addAttribute(.paragraphStyle, value: style, range: paragraph)
    }

    private func applyTrait(_ trait: UIFontDescriptor.SymbolicTraits, to range: NSRange) {
        textStorage.enumerateAttribute(.font, in: range) { value, run, _ in
            guard let font = value as? UIFont,
                  let descriptor = font.fontDescriptor.withSymbolicTraits(font.fontDescriptor.symbolicTraits.union(trait)) else { return }
            textStorage.addAttribute(.font, value: UIFont(descriptor: descriptor, size: font.pointSize), range: run)
        }
    }

    private func applyCode(to range: NSRange, font: UIFont) {
        textStorage.addAttributes([.font: UIFont.monospacedSystemFont(ofSize: font.pointSize, weight: .regular),
                                   .backgroundColor: UIColor(JarvisDesignPalette.current.fillControl)], range: range)
    }

    /// Comments (`%% … %%`) are faint and slanted; an embedded note (`![[…]]`) is a bold accent token.
    private func styleMarkers(in text: NSString) {
        let palette = JarvisDesignPalette.current
        let full = NSRange(location: 0, length: text.length)
        if let comments = try? NSRegularExpression(pattern: "%%[^%]*%%") {
            for match in comments.matches(in: text as String, range: full) {
                textStorage.addAttribute(.foregroundColor, value: UIColor(palette.inkFaint), range: match.range)
                applyTrait(.traitItalic, to: match.range)
            }
        }
        if let embeds = try? NSRegularExpression(pattern: "!\\[\\[[^\\]\\n]+\\]\\]") {
            for match in embeds.matches(in: text as String, range: full) {
                textStorage.addAttributes([.foregroundColor: UIColor(palette.accentInk),
                                           .backgroundColor: UIColor(palette.accentSoft)], range: match.range)
                applyTrait(.traitBold, to: match.range)
            }
        }
    }

    private func applyFindMarks(palette: JarvisDesignPalette) {
        let length = textStorage.length
        for range in findMarks.ranges where NSMaxRange(range) <= length {
            textStorage.addAttribute(.backgroundColor, value: UIColor(palette.accentSoft), range: range)
        }
        if let current = findMarks.current, NSMaxRange(current) <= length {
            textStorage.addAttributes([.backgroundColor: UIColor(palette.accent),
                                       .foregroundColor: UIColor(palette.onAccent)], range: current)
        }
    }

    private func hide(_ range: NSRange) {
        if range.length > 0 { textStorage.addAttribute(Self.displayedGlyph, value: 0, range: range) }
    }

    func layoutManager(_ layoutManager: NSLayoutManager, shouldGenerateGlyphs glyphs: UnsafePointer<CGGlyph>,
                       properties: UnsafePointer<NSLayoutManager.GlyphProperty>, characterIndexes: UnsafePointer<Int>,
                       font: UIFont, forGlyphRange range: NSRange) -> Int {
        var replacements: [CGGlyph] = []
        var flags: [NSLayoutManager.GlyphProperty] = []
        for i in 0..<range.length {
            guard let value = textStorage.attribute(Self.displayedGlyph, at: characterIndexes[i], effectiveRange: nil) as? Int else { continue }
            if replacements.isEmpty {
                replacements = Array(UnsafeBufferPointer(start: glyphs, count: range.length))
                flags = Array(UnsafeBufferPointer(start: properties, count: range.length))
            }
            if value == 0 {
                flags[i].insert(.null)
            } else {
                var character = UniChar(value)
                var replacement: CGGlyph = 0
                if CTFontGetGlyphsForCharacters(font as CTFont, &character, &replacement, 1) {
                    replacements[i] = replacement
                }
            }
        }
        guard !replacements.isEmpty else { return 0 }
        layoutManager.setGlyphs(replacements, properties: flags, characterIndexes: characterIndexes, font: font, forGlyphRange: range)
        return range.length
    }
}
