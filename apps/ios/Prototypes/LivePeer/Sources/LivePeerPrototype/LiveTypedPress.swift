import Foundation
import JarvisCore

// The one place the session meets the shared press API (VoiceHeldPress, VoicePressClaim, VoiceTypedInput.DraftOrigin).
// The API reached JarvisCore in three steps (see Package.swift); this file gives the session one way to use it on every
// core. On a core that has a step the session uses the core's own type and rule. On an older core the same call does
// what the prototype always did (a press is told from words, and a draft is cleared when it still has the press's
// words), so there is no second matcher on a core that has the first one.

#if JARVISCORE_PRESS_RECEIPT
/// Where a press is made: the signed-in session and the conversation the relay confirmed.
typealias LivePressScope = VoiceHeldPress.Scope
#else
/// An older core has no press scope, so none can be made.
struct LivePressScope: Equatable, Sendable {
    init?(epoch: Int?, sessionID: String?) { nil }
}
#endif

/// Dan's typed draft and the claim each press has on it. A press claims the draft exactly as it was when Send was pressed
/// (its revision and edit count), so a receipt or proof for that press clears the draft only while it is still that
/// press's own, and a draft that was edited away and back to the same words is a new message that nothing earlier owns.
struct LiveTypedComposer: Equatable {
    private(set) var composer = ComposerDraft()
    #if JARVISCORE_PRESS_CLAIM
    private var claims: [String: VoicePressClaim] = [:]
    #else
    private var words: [String: String] = [:]
    #endif

    var text: String { composer.text }

    mutating func replace(with text: String) { composer.replace(with: text) }

    /// The draft is exactly as the press `id` left it, never judged by its words where the core can tell.
    func isUnchanged(since id: String) -> Bool {
        #if JARVISCORE_PRESS_CLAIM
        claims[id]?.holds(clientMessageID: id, composer: composer) ?? false
        #else
        words[id] == composer.text.trimmingCharacters(in: .whitespacesAndNewlines)
        #endif
    }

    /// Whether the draft is exactly the copy of one of these presses, so that its words are carried by that press and
    /// must not travel a second time as unsent text.
    func isCopyOfAny(_ ids: [String]) -> Bool {
        ids.contains { isUnchanged(since: $0) }
    }

    /// Records that press `id` was made from the draft as it is now. A newer press supersedes any older claim on the very
    /// same draft state, so only the latest press of a draft can clear it.
    mutating func claim(_ id: String, words text: String) {
        #if JARVISCORE_PRESS_CLAIM
        claims = claims.filter { $0.key == id || !$0.value.holds(clientMessageID: $0.key, composer: composer) }
        claims[id] = VoicePressClaim(clientMessageID: id, composer: composer)
        #else
        words[id] = text.trimmingCharacters(in: .whitespacesAndNewlines)
        #endif
    }

    mutating func release(_ id: String) {
        #if JARVISCORE_PRESS_CLAIM
        claims[id] = nil
        #else
        words[id] = nil
        #endif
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
        #if JARVISCORE_PRESS_CLAIM
        claims = [:]
        #else
        words = [:]
        #endif
    }

    #if JARVISCORE_DRAFT_ORIGIN
    /// What the draft is to the core: the retry of a press while it is exactly as that press left it, otherwise a new message.
    var origin: VoiceTypedInput.DraftOrigin {
        for claim in claims.values {
            if let id = claim.untouchedPressID(in: composer) { return .untouched(pressID: id) }
        }
        return .edited
    }
    #endif
}

extension VoiceTypedInput {
    /// One Send. The scope and the draft origin are passed on a core that takes them, so a retry is the press the draft is
    /// still exactly as, never the same words typed again.
    mutating func submitPress(of draft: LiveTypedComposer, scope: LivePressScope?) -> Submission? {
        #if JARVISCORE_DRAFT_ORIGIN
        submit(draft: draft.text, scope: scope, origin: draft.origin)
        #elseif JARVISCORE_PRESS_RECEIPT
        submit(draft: draft.text, scope: scope)
        #else
        submit(draft: draft.text)
        #endif
    }
}
