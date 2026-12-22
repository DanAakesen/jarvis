import Foundation

/// Pure rules for what the open note writes and under what name: opening a note never writes, and a new note with
/// text is never thrown away because it has no title.
public enum JarvisNoteSavePolicy {
    /// The note as the editor writes it back: the body goes through the block parser the page uses, which can add a
    /// blank line between a table and the text next to it. A note that already differs only in this way is not edited.
    public static func editorForm(of content: String) -> String {
        var parts = JarvisNoteParts(content)
        parts.body = JarvisMarkdownBlock.document(JarvisMarkdownBlock.parse(parts.body))
        return parts.content
    }

    /// True only when the draft holds a change the owner made: it differs from what was read and from what the editor
    /// would write for the unchanged note.
    public static func isOwnerEdit(draft: String, baseline: String) -> Bool {
        draft != baseline && draft != editorForm(of: baseline)
    }

    /// The title of a note written without one: its first line without the Markdown marks, shortened, or `untitled`.
    public static func fallbackTitle(body: String, untitled: String = "Untitled", maximumLength: Int = 80) -> String {
        for line in body.split(whereSeparator: \.isNewline) {
            var text = Substring(line.trimmingCharacters(in: .whitespaces))
            while let first = text.first, "#>-*+ \t".contains(first) { text = text.dropFirst() }
            for mark in ["[ ] ", "[x] ", "[X] "] where text.hasPrefix(mark) { text = text.dropFirst(mark.count) }
            let cleaned = text.replacingOccurrences(of: "**", with: "").replacingOccurrences(of: "==", with: "")
                .replacingOccurrences(of: "`", with: "").trimmingCharacters(in: .whitespacesAndNewlines)
            guard !cleaned.isEmpty else { continue }
            return cleaned.count > maximumLength ? String(cleaned.prefix(maximumLength)) : cleaned
        }
        return untitled
    }

    public struct Naming: Equatable, Sendable {
        public let title: String
        public let path: String
    }

    /// The heading and file a new note is created under. While the owner is still writing, a note without a usable
    /// title waits (nil). When the owner is leaving, it is saved anyway: under the typed title, or one taken from the
    /// first line. A name made up here gets a time stamp in the file name so it cannot collide with another note.
    public static func naming(
        folder: String, typedTitle: String, body: String, leaving: Bool, stamp: String
    ) -> Naming? {
        let typed = typedTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        if !typed.isEmpty, let path = JarvisNotesLogic.notePath(folder: folder, title: typed) {
            return Naming(title: typed, path: path)
        }
        guard leaving else { return nil }
        let title = typed.isEmpty ? fallbackTitle(body: body) : typed
        guard let path = JarvisNotesLogic.notePath(folder: folder, title: (typed.isEmpty ? title : "Untitled") + " " + stamp)
        else { return nil }
        return Naming(title: title, path: path)
    }

    /// A create that may have landed (the response was lost or the read after it failed) keeps its file: the retry
    /// aims at the same path instead of making a second note, even if the title or first line changed meanwhile.
    public static func keepingCreated(_ naming: Naming?, unconfirmedPath: String?, body: String) -> Naming? {
        guard let unconfirmedPath else { return naming }
        return Naming(title: naming?.title ?? fallbackTitle(body: body), path: unconfirmedPath)
    }

    public static func stamp(_ date: Date = Date()) -> String {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.dateFormat = "yyyyMMdd-HHmmss"
        return formatter.string(from: date)
    }

    public enum EditBlockReason: Equatable, Sendable {
        case missingTitle
        case invalidContent
    }

    /// Why an explicit-save edit cannot be sent yet, keeping the owner's draft intact.
    public static func editBlockReason(draftTitle: String, draftContent: String) -> EditBlockReason? {
        if draftTitle.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return .missingTitle }
        return JarvisNotesLogic.validNoteText(draftContent) ? nil : .invalidContent
    }

    public enum EditStatusKind: Equatable, Sendable {
        case saving, refused, failed, needsTitle, invalidContent, unsaved, saved
    }

    /// Header status for an explicit-save note editor, separating a missing/whitespace title from rejected body text.
    public static func editStatus(
        saving: Bool,
        failureRefused: Bool,
        hasFailure: Bool,
        blockReason: EditBlockReason?,
        isDirty: Bool
    ) -> EditStatusKind {
        if saving { return .saving }
        if failureRefused { return .refused }
        if hasFailure { return .failed }
        if let blockReason, isDirty {
            switch blockReason {
            case .missingTitle: return .needsTitle
            case .invalidContent: return .invalidContent
            }
        }
        if isDirty { return .unsaved }
        return .saved
    }

    /// Missing-title already appears in the header freshness slot; only rejected body text needs a separate footer line.
    public static func showsFooterBlockReason(blockReason: EditBlockReason?, isDirty: Bool) -> Bool {
        blockReason == .invalidContent && isDirty
    }
}
