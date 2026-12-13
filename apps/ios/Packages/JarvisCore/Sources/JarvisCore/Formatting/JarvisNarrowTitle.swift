import Foundation

/// The lines of a title in a block too narrow for its words (overlapping Calendar events side by side, #2449): whole
/// words where they fit, a word wider than the line in as few pieces as fit, and at most `maxLines` lines, so the
/// block shows only whole lines and never a line cut in half. `fits` says whether a piece of text fits one line.
/// A word is broken only into pieces of at least `minimumPiece` letters, the last one at least two (#2455); in a block
/// too narrow for that, the word is cut with an ellipsis to what fits and the title ends there, instead of standing
/// one or two letters a line.
public enum JarvisNarrowTitle {
    public static let minimumPiece = 3

    public static func lines(_ title: String, maxLines: Int, fits: (String) -> Bool) -> [String] {
        guard maxLines > 0 else { return [] }
        var lines: [String] = []
        var current = ""
        for word in title.split(whereSeparator: \.isWhitespace).map(String.init) {
            let joined = current.isEmpty ? word : current + " " + word
            if fits(joined) {
                current = joined
                continue
            }
            if !current.isEmpty { lines.append(current) }
            if fits(word) {
                current = word
                continue
            }
            // A word wider than the line starts on its own line and fills each line before breaking.
            let broken = pieces(of: word, fits: fits)
            guard isReadable(broken) else {
                current = ""
                lines.append(cut(word, fits: fits))
                break
            }
            lines.append(contentsOf: broken.dropLast())
            current = broken.last ?? ""
        }
        if !current.isEmpty { lines.append(current) }
        return Array(lines.prefix(maxLines))
    }

    /// A word in as few pieces as fit. A last piece of one letter takes a letter from the piece before it ("Mark",
    /// "et" rather than "Marke", "t") when that piece keeps `minimumPiece` letters.
    static func pieces(of word: String, fits: (String) -> Bool) -> [String] {
        var pieces: [String] = []
        var piece = ""
        for character in word {
            if piece.isEmpty || fits(piece + String(character)) {
                piece.append(character)
            } else {
                pieces.append(piece)
                piece = String(character)
            }
        }
        if !piece.isEmpty { pieces.append(piece) }
        let last = pieces.count - 1
        if last > 0, pieces[last].count == 1, pieces[last - 1].count > minimumPiece {
            var previous = pieces[last - 1]
            let moved = previous.removeLast()
            let orphan = String(moved) + pieces[last]
            if fits(orphan) {
                pieces[last - 1] = previous
                pieces[last] = orphan
            }
        }
        return pieces
    }

    /// Every piece but the last holds `minimumPiece` letters, the last at least two.
    static func isReadable(_ pieces: [String]) -> Bool {
        guard let last = pieces.last else { return false }
        return last.count >= 2 && pieces.dropLast().allSatisfy { $0.count >= minimumPiece }
    }

    /// The longest start of `word` that fits with an ellipsis; at least its first letter.
    static func cut(_ word: String, fits: (String) -> Bool) -> String {
        let letters = Array(word)
        for count in stride(from: letters.count - 1, through: 1, by: -1) {
            let start = String(letters.prefix(count)) + "\u{2026}"
            if fits(start) { return start }
        }
        return String(letters.prefix(1))
    }
}
