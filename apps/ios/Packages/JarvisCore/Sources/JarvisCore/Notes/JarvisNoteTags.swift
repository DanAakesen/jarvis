import Foundation

/// The tags one note carries, read the way the vault counts them (`GET /notes/tags`): `#tag` in the text (letters,
/// digits, `_`, `-` and `/` for nesting, not only digits), never in fenced, indented, block-quoted or inline code or in
/// a heading line, plus the `tags`/`tag` frontmatter property (`[a, b]`, `a b` or a `- a` list). Capital letters are
/// ignored; the first spelling is kept.
public enum JarvisNoteTags {
    public static func tags(in content: String) -> [String] {
        var found: [String] = []
        var seen = Set<String>()
        func add(_ raw: String) {
            let name = raw.hasPrefix("#") ? String(raw.dropFirst()) : raw
            guard isTagName(name), seen.insert(name.lowercased()).inserted else { return }
            found.append(name)
        }
        var lines = content.components(separatedBy: "\n").map { $0.hasSuffix("\r") ? String($0.dropLast()) : $0 }
        if lines.first == "---", let end = lines.dropFirst().firstIndex(of: "---") {
            frontmatterTags(Array(lines[1..<end])).forEach(add)
            lines = Array(lines[(end + 1)...])
        }
        var fence: String?
        for line in lines {
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if let open = fence {
                if trimmed.hasPrefix(open) { fence = nil }
                continue
            }
            if trimmed.hasPrefix("```") || trimmed.hasPrefix("~~~") {
                fence = String(trimmed.prefix(3))
                continue
            }
            if line.hasPrefix("    ") || line.hasPrefix("\t") || trimmed.hasPrefix(">") { continue }
            if trimmed.range(of: #"^#{1,6}(\s|$)"#, options: .regularExpression) != nil { continue }
            inlineTags(withoutInlineCode(line)).forEach(add)
        }
        return found
    }

    static func isTagName(_ name: String) -> Bool {
        guard !name.isEmpty, name.count <= 100,
              name.unicodeScalars.allSatisfy({ CharacterSet.alphanumerics.contains($0) || "_-/".unicodeScalars.contains($0) })
        else { return false }
        return !name.unicodeScalars.allSatisfy { CharacterSet.decimalDigits.contains($0) }
    }

    private static let inlinePattern = try? NSRegularExpression(pattern: #"(?:^|[^\p{L}\p{N}_#/&])#([\p{L}\p{N}_/\-]+)"#)

    private static func inlineTags(_ line: String) -> [String] {
        guard let inlinePattern else { return [] }
        let text = line as NSString
        return inlinePattern.matches(in: line, range: NSRange(location: 0, length: text.length)).map {
            text.substring(with: $0.range(at: 1))
        }
    }

    private static func withoutInlineCode(_ line: String) -> String {
        line.replacingOccurrences(of: #"`[^`]*`"#, with: " ", options: .regularExpression)
    }

    private static func frontmatterTags(_ lines: [String]) -> [String] {
        var result: [String] = []
        var inList = false
        for line in lines {
            let uncommented = line.components(separatedBy: " #").first ?? line
            if inList {
                let item = uncommented.trimmingCharacters(in: .whitespaces)
                if item.hasPrefix("- ") {
                    result.append(clean(String(item.dropFirst(2))))
                    continue
                }
                inList = false
            }
            let parts = uncommented.split(separator: ":", maxSplits: 1).map(String.init)
            guard parts.count == 2, ["tags", "tag"].contains(parts[0].trimmingCharacters(in: .whitespaces).lowercased())
            else { continue }
            let value = parts[1].trimmingCharacters(in: .whitespaces)
            if value.isEmpty {
                inList = true
            } else if value.hasPrefix("["), value.hasSuffix("]") {
                result += value.dropFirst().dropLast().split(separator: ",").map { clean(String($0)) }
            } else {
                result += value.split(whereSeparator: { $0 == " " || $0 == "," }).map { clean(String($0)) }
            }
        }
        return result.filter { !$0.isEmpty }
    }

    private static func clean(_ value: String) -> String {
        value.trimmingCharacters(in: CharacterSet.whitespaces.union(CharacterSet(charactersIn: "\"'")))
    }
}
