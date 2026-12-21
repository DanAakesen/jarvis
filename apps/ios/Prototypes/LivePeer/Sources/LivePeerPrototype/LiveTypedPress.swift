import Foundation
import JarvisCore

// The one place the session meets the shared press API (VoiceHeldPress, VoicePressClaim, VoiceTypedInput.DraftOrigin).
// It uses the core's own types and rules and has no matcher of its own: a press is never told from its words, and a draft
// is cleared only while it is still exactly as the press left it.

/// Where a press is made: the signed-in session and the conversation the relay confirmed.
typealias LivePressScope = VoiceHeldPress.Scope

/// Dan's typed draft and the claim each press has on it. A press claims the draft exactly as it was when Send was pressed
/// (its revision and edit count), so a receipt or proof for that press clears the draft only while it is still that
/// press's own, and a draft that was edited away and back to the same words is a new message that nothing earlier owns.
struct LiveTypedComposer: Equatable {
    private(set) var composer = ComposerDraft()
    private var claims: [String: VoicePressClaim] = [:]

    var text: String { composer.text }

    mutating func replace(with text: String) { composer.replace(with: text) }

    /// The draft is exactly as the press `id` left it.
    func isUnchanged(since id: String) -> Bool {
        claims[id]?.holds(clientMessageID: id, composer: composer) ?? false
    }

    /// Whether the draft is exactly the copy of one of these presses, so that its words are carried by that press and
    /// must not travel a second time as unsent text.
    func isCopyOfAny(_ ids: [String]) -> Bool {
        ids.contains { isUnchanged(since: $0) }
    }

    /// Records that press `id` was made from the draft as it is now. A newer press supersedes any older claim on the very
    /// same draft state, so only the latest press of a draft can clear it.
    mutating func claim(_ id: String) {
        claims = claims.filter { $0.key == id || !$0.value.holds(clientMessageID: $0.key, composer: composer) }
        claims[id] = VoicePressClaim(clientMessageID: id, composer: composer)
    }

    mutating func release(_ id: String) {
        claims[id] = nil
    }

    /// Clears the draft only while it is still press `id`'s own. Returns whether it did.
    @discardableResult
    mutating func clearIfUnchanged(since id: String) -> Bool {
        guard isUnchanged(since: id) else { return false }
        clear()
        return true
    }

    mutating func clear() {
        _ = composer.consume()
        claims = [:]
    }

    /// What the draft is to the core: the retry of a press while it is exactly as that press left it, otherwise a new message.
    var origin: VoiceTypedInput.DraftOrigin {
        for claim in claims.values {
            if let id = claim.untouchedPressID(in: composer) { return .untouched(pressID: id) }
        }
        return .edited
    }
}

extension VoiceTypedInput {
    /// One Send. The scope and the draft origin are always passed, so a retry is the press the draft is still exactly as,
    /// never the same words typed again.
    mutating func submitPress(
        of draft: LiveTypedComposer, scope: LivePressScope?, launchOrigin: VoiceHeldPress.LaunchOrigin? = nil
    ) -> Submission? {
        submit(draft: draft.text, scope: scope, launchOrigin: launchOrigin, origin: draft.origin)
    }
}
