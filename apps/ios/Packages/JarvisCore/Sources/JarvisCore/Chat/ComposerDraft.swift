import Foundation
import Observation

/// A submitted editor is a different input session from the next draft. Text-input
/// systems may deliver a final edit after submit; that edit must not restore it.
public struct ComposerDraft: Equatable, Sendable {
    public private(set) var text: String
    public private(set) var revision = UUID()

    public init(text: String = "") { self.text = text }

    public mutating func replace(with text: String) { self.text = text }

    public mutating func appendDictation(_ transcript: String) {
        guard !transcript.isEmpty else { return }
        if let last = text.last, !last.isWhitespace { text.append(" ") }
        text.append(transcript)
    }

    public mutating func edit(_ text: String, revision: UUID) {
        guard revision == self.revision else { return }
        self.text = text
    }

    public mutating func consume() -> String {
        let submitted = text
        revision = UUID()
        text = ""
        return submitted
    }

    /// Put back an unacknowledged send without overwriting a newer draft.
    @discardableResult
    public mutating func restore(_ submitted: String, revision: UUID) -> Bool {
        guard revision == self.revision, text.isEmpty else { return false }
        text = submitted
        return true
    }
}

/// Chat observes text edits in the composer, not through its transcript model.
@MainActor
@Observable
public final class ChatComposerDraft {
    public var value = ComposerDraft() {
        didSet {
            if oldValue.revision == value.revision, oldValue.text != value.text { onEdit?(value.text) }
            let containsText = value.text.unicodeScalars.contains { !CharacterSet.whitespacesAndNewlines.contains($0) }
            if containsText != hasMessage { hasMessage = containsText }
        }
    }

    @ObservationIgnored public var onEdit: ((String) -> Void)?

    // Send and the composer rim observe only transitions between empty and sendable.
    public private(set) var hasMessage = false

    public init() {}
}
