import Foundation

/// The composer's Send pressed while dictation is still listening or writing the words down. The request is taken once,
/// when the transcript arrives; a cancelled or failed dictation drops it, so only a finished transcript can send.
public struct DictationSendRequest: Equatable, Sendable {
    public private(set) var isRequested = false

    public init() {}

    /// False when a send is already waiting or nothing is being dictated, so a second tap cannot queue a second send.
    @discardableResult
    public mutating func request(isDictating: Bool) -> Bool {
        guard isDictating, !isRequested else { return false }
        isRequested = true
        return true
    }

    public mutating func take() -> Bool {
        defer { isRequested = false }
        return isRequested
    }

    public mutating func cancel() { isRequested = false }
}

extension ComposerDraft {
    /// Adds the transcript to the draft. True when the caller must now send the draft, which is only after a real
    /// transcript was added to a request to send; an empty transcript never sends, even if the draft has text.
    public mutating func applyDictation(_ transcript: String, sends: Bool) -> Bool {
        guard !transcript.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return false }
        appendDictation(transcript)
        return sends
    }
}
