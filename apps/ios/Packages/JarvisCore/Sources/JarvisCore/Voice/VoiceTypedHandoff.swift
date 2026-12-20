import Foundation

/// What a typed message that was not confirmed takes with it when the call ends or fails: the words and the
/// reason to check the conversation (#2498). Chat adopts it once and never overwrites a draft it already holds.
public struct VoiceTypedHandoff: Equatable, Sendable {
    public let text: String
    public let notice: VoiceTypedInput.Notice?

    /// Nil when there is nothing to hand over: no words and no uncertainty.
    public init?(draft: String, notice: VoiceTypedInput.Notice?) {
        let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        let carried: VoiceTypedInput.Notice? = switch notice {
        case .unconfirmed, .mayBeSent: notice
        default: nil
        }
        guard !text.isEmpty || carried != nil else { return nil }
        self.text = text
        self.notice = carried
    }

    /// The Chat draft with the typed words added. An existing draft stays first and untouched; the same words
    /// are never added twice.
    public func merged(into draft: ComposerDraft) -> ComposerDraft {
        guard !text.isEmpty else { return draft }
        let existing = draft.text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !existing.isEmpty else {
            var merged = draft
            merged.replace(with: text)
            return merged
        }
        guard existing != text else { return draft }
        var merged = draft
        merged.replace(with: draft.text + "\n" + text)
        return merged
    }
}
