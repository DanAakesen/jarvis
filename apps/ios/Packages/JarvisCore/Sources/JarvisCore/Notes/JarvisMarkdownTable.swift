import Foundation

/// Text, editable pipe tables and pictures in document order. An untouched block retains its original Markdown.
public struct JarvisMarkdownBlock: Identifiable, Equatable, Sendable {
    public let id = UUID()
    public var text: String
    public var table: JarvisMarkdownTable?
    /// The file a picture line shows (#2530). The block's text is still the line itself, so saving writes it back as
    /// it was.
    public var picture: String?
    public init(text: String, table: JarvisMarkdownTable? = nil, picture: String? = nil) {
        self.text = text
        self.table = table
        self.picture = picture
    }

    /// Plain text the owner types into, neither a table nor a picture.
    public var isText: Bool { table == nil && picture == nil }

    public static func document(_ blocks: [Self]) -> String {
        var source = ""
        var precedingTable = false
        for block in blocks where !block.text.isEmpty {
            if precedingTable || block.table != nil {
                // Obsidian needs a blank line between a table and surrounding prose.
                let trailing = source.reversed().prefix(while: \.isWhitespace)
                let leading = block.text.prefix(while: \.isWhitespace)
                if trailing.endIndex != source.reversed().endIndex, leading.endIndex != block.text.endIndex {
                    let breaks = trailing.filter(\.isNewline).count + leading.filter(\.isNewline).count
                    let newline = trailing.first(where: \.isNewline) ?? leading.first(where: \.isNewline) ?? "\n"
                    source += String(repeating: String(newline), count: max(0, 2 - breaks))
                }
            }
            source += block.text
            precedingTable = block.table != nil
        }
        return source
    }

    public static func parse(_ source: String) -> [Self] {
        let lines = source.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline)
        var result: [Self] = []
        var pending = ""
        var index = 0
        var fence: (Character, Int)?
        while index < lines.count {
            let slice = lines[index]
            let line = String(slice)
            let trimmed = line.drop(while: { $0 == " " })
            if let marker = trimmed.first, marker == "~" || marker == "\u{60}" {
                let count = trimmed.prefix(while: { $0 == marker }).count
                if let open = fence {
                    if open.0 == marker, count >= open.1, trimmed.dropFirst(count).allSatisfy(\.isWhitespace) { fence = nil }
                } else if count >= 3 { fence = (marker, count) }
            }
            if fence == nil, line.prefix(while: { $0 == " " }).count < 4, trimmed.first != "\t", index + 1 < lines.count,
               let header = JarvisMarkdownTable.cells(line),
               let dividers = JarvisMarkdownTable.cells(String(lines[index + 1])),
               header.count == dividers.count,
               dividers.allSatisfy({ $0.range(of: #"^:?-+:?$"#, options: .regularExpression) != nil }) {
                result.append(Self(text: pending))
                pending = ""
                let start = index
                index += 2
                var rows = [header]
                while index < lines.count, let cells = JarvisMarkdownTable.cells(String(lines[index])), cells.count == header.count {
                    rows.append(cells)
                    index += 1
                }
                let end = lines[index - 1].endIndex
                result.append(Self(text: String(source[lines[start].startIndex..<end]),
                                   table: JarvisMarkdownTable(rows: rows, dividers: dividers)))
                if end < source.endIndex { pending = String(source[end]) }
            } else if fence == nil, let picture = JarvisNoteAttachmentRules.pictureTarget(line: line) {
                // A line that holds only a picture embed becomes its own block, as a table does.
                result.append(Self(text: pending))
                pending = ""
                result.append(Self(text: line, picture: picture))
                index += 1
                if slice.endIndex < source.endIndex { pending = String(source[slice.endIndex]) }
            } else {
                pending += line
                index += 1
                if slice.endIndex < source.endIndex { pending.append(source[slice.endIndex]) }
            }
        }
        result.append(Self(text: pending))
        return result
    }
}

public extension JarvisMarkdownBlock {
    /// Writes a picture embed at the caret of a text block on a line of its own, so the note shows it as a picture
    /// (#2530). A line that is empty or holds only a list marker takes the embed as it is. Returns the blocks and the
    /// index of the picture.
    static func insertingPicture(
        _ embed: String, into blocks: [Self], at index: Int, replacing range: Range<String.Index>
    ) -> (blocks: [Self], picture: Int?) {
        guard blocks.indices.contains(index), blocks[index].isText else { return (blocks, nil) }
        let text = blocks[index].text
        let before = String(text[..<range.lowerBound])
        let after = String(text[range.upperBound...])
        let line = before.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline).last.map(String.init) ?? ""
        let bareLine = line.range(of: #"^\s*(?:(?:[-*+]|\d+[.)])\s+)?$"#, options: .regularExpression) != nil
        let head = bareLine ? before : before + "\n"
        let tail = after.isEmpty || after.first?.isNewline == true ? after : "\n" + after
        let replacement = parse(head + embed + tail)
        var result = blocks
        result.replaceSubrange(index...index, with: replacement)
        let picture = replacement.lastIndex(where: { $0.picture != nil }).map { index + $0 }
        return (result, picture)
    }

    /// Takes a picture out of the note. The line goes with its line break, so no empty line is left, and the text on
    /// either side becomes one block again. The file stays in the vault.
    static func removingPicture(_ id: UUID, from blocks: [Self]) -> [Self] {
        guard let index = blocks.firstIndex(where: { $0.id == id && $0.picture != nil }) else { return blocks }
        var result = blocks
        result.remove(at: index)
        if result.indices.contains(index), result[index].isText, result[index].text.first?.isNewline == true {
            result[index].text.removeFirst()
        } else if index > 0, result[index - 1].isText, result[index - 1].text.last?.isNewline == true,
                  !result.indices.contains(index) || result[index].text.isEmpty {
            result[index - 1].text.removeLast()
        }
        if index > 0, result.indices.contains(index), result[index - 1].isText, result[index].isText {
            result[index - 1].text += result[index].text
            result.remove(at: index)
        }
        return result
    }
}

public struct JarvisMarkdownTable: Equatable, Sendable {
    public private(set) var rows: [[String]]
    private var dividers: [String]
    public init() {
        rows = [["", ""], ["", ""]]
        dividers = ["---", "---"]
    }
    fileprivate init(rows: [[String]], dividers: [String]) {
        self.rows = rows
        self.dividers = dividers
    }
    public mutating func addRow() { rows.append(Array(repeating: "", count: dividers.count)) }
    public mutating func addColumn() {
        dividers.append("---")
        for row in rows.indices { rows[row].append("") }
    }
    public mutating func set(_ value: String, row: Int, column: Int) {
        guard rows.indices.contains(row), rows[row].indices.contains(column) else { return }
        rows[row][column] = value.replacingOccurrences(of: "\n", with: "<br>")
    }

    fileprivate static func cells(_ line: String) -> [String]? {
        let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.contains("|"), !trimmed.isEmpty else { return nil }
        var result: [String] = [], cell = "", slashes = 0
        for char in trimmed {
            if char == "|", slashes.isMultiple(of: 2) {
                result.append(cell.trimmingCharacters(in: .whitespaces))
                cell = ""
            } else if char == "|" {
                cell.removeLast(slashes / 2 + 1)
                cell.append(char)
            } else { cell.append(char) }
            slashes = char == "\\" ? slashes + 1 : 0
        }
        result.append(cell.trimmingCharacters(in: .whitespaces))
        if trimmed.first == "|" { result.removeFirst() }
        if result.last == "", trimmed.last == "|" { result.removeLast() }
        return result.isEmpty ? nil : result
    }

    public var markdown: String {
        func line(_ cells: [String]) -> String {
            let encoded = cells.map { cell in
                var value = "", slashes = 0
                for character in cell {
                    if character == "|" { value += String(repeating: "\\", count: slashes + 1) }
                    value.append(character)
                    slashes = character == "\\" ? slashes + 1 : 0
                }
                return value
            }
            return "| " + encoded.joined(separator: " | ") + " |"
        }
        return ([line(rows[0]), line(dividers)] + rows.dropFirst().map(line)).joined(separator: "\n")
    }
}
