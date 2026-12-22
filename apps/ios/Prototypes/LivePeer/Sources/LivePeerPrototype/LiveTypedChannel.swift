import Foundation
import JarvisCore

// Typed text during a Live call uses the real JarvisCore types: `VoiceTypedInput` (one message at a time, receipts by
// clientMessageId, no blind retry, draft handoff) and `VoiceClientMessage.inputText`. The session holds one
// `VoiceTypedInput`; there is no second state machine here.
//
// What the host must give the session, and what the broker owner must provide for typed words to reach the Live model.
// None of it exists today, and none of it is proven against a real server:
//
//  1. Association. The typed frame is `{type, clientMessageId, text}` and no key may be added. The server therefore has
//     to join the authenticated Voice connection to the Live grant by the signed-in principal and the grant's
//     `deviceInstanceId`, not by anything in the payload. The relay's own session id and `jarvisSessionId` / `grantId` /
//     `epoch` are different identifiers; only the host knows both, and it states the pairing to the session through
//     `LiveBinding` on every message it forwards.
//  2. No parallel conversation. Today an accepted typed message makes the relay's own Realtime session answer it. For a
//     Live call the saved message must be delivered into the Live session (a sideband item) and the relay must not
//     start or answer a Realtime response of its own. Until then `replyUnavailable` says nothing about the Live model.
//  3. Persisted id. The receipt's `messageId` is the persisted message. `resolveOwnerWords` returns `messageId` and
//     `typed: true`; that is the join to the same message. A receipt proves persistence only: it clears the draft and
//     nothing else.
//  4. Ordering. A call already running (a busy `ask_jarvis`) has resolved its words, so a constraint saved after it can
//     only shape calls made afterwards. The device must not claim more.
//  5. `interruptResponse` on the typed `ready`. It is the opt-in for cutting current speech once delivery is evidenced
//     (input 7). With no delivery into Live it would cut speech whose follow-up never hears the constraint (finding R1).
//  6. A speech-segment start signal on the device, so a cut is scoped to the speech that was playing (`speechStarted()`).
//  7. A delivery signal, per saved message: "the Live session received this message" (injection evidence). PROPOSED, not a
//     frame anyone sends, and never speech: no signal says a word was heard, and the phone never says it. It must be
//     keyed by the persisted message id and bound to the same `jarvisSessionId`, `epoch` and `grantId`
//     as the call. The host passes it to `typedReachedLive(messageID:binding:)`; the session cuts only if the message
//     was saved, the relay asked for interruption, and the segment that was open at Send is still the current one.
//     Whether a synchronous receipt may count as this evidence is the host's one-line choice and should be made
//     once the broker owner says whether the save and the delivery are one step. With the v2 typed fixture the relay
//     answers `interruptResponse: false` on Live, so this path stays dormant.
//
//  8. The optional microphone claim. JarvisCore's `VoiceSessionClient.sendInputText(... captureSuspended:)` (main from
//     00ff77641; absent from this branch's base) adds `microphoneSuspended: true` to the typed frame only when this
//     connection's `ready` advertised `acceptsMicrophoneSuspended`, and only when that client's own mute is off. The
//     Live session's mute and the Voice client's mute are two objects: the session passes the reading it has at Send
//     (an interruption or Apple Maps speaking, never while Dan has muted) and the host should mirror mute onto the
//     client as well. The Live relay is not known to advertise it (the broker fixture's `capture_not_advertised`), and
//     nothing here ever stops the Live microphone or changes mute because of it.
//  9. The host stamps the binding. The typed `ready` carries no epoch or grant, and a `ready` that arrives before the Live
//     answer has no binding to be stamped with and is dropped. A new epoch or a new grant is a new call here (`finish`,
//     then `start`); the host must deliver the relay's `ready` for it again under the new binding, and a receipt that
//     belongs to the earlier call must be stamped with the earlier binding, which then moves nothing. A `ready` whose
//     `maxChars` is not an integer from 1 to 4000 is ignored, as the shared fixture's reference client does.
// 10. Proof of a held press. PROPOSED, no wire carries it, and the production join stays open until the storage owner's
//     does: the signed-in owner, the conversation and the ORIGINAL press id with the persisted message id
//     (`LiveTypedProof`, passed to `reconcileTyped`). Matching the conversation's History by words, or by absence from one
//     page, is not that proof: the same words may have been saved by another press, and a message missing from one page
//     proves nothing. The shared History row (`submissionKind 'voice'`, `submissionId` = original `clientMessageId`,
//     `sourceTurnId` = root user message id) is matched by the continuity owner's shared matcher, reused here and not
//     rewritten, and it proves storage only, never that Live heard the message. "Warn, then send again under a fresh id"
//     is not proof either; the first press stays unresolved. No "not saved" proof is modelled. The phone never asks for
//     confirmation, replays a frame, or starts a second watchdog:
//     the host's receipt timer (`typedReceiptTimedOut`) and its `reply.unavailable` notice are the only two clocks. The
//     notice is told once per accepted message of this call, whichever message is newest (an earlier A whose notice
//     arrives after B was accepted is A's own and never B's): `timeout` says no reply came, `ambiguous` says the
//     host could not confirm its own storage, so the reply may exist and the conversation must be checked.
// 11. The actual end. The unsent words and the uncertainty are offered once to the same conversation's Chat
//     (`LiveTypedHandoffOffer`); the host confirms (`confirmTypedHandoff`) or refuses, and only a confirmation clears the
//     draft and releases the holds. It can only be told which end is actual: `abandonResumption()` when it stops resuming.
//
// None of inputs 1 to 7, 10 or 11 is a frame the broker sends; typed text never goes through `broker.fromClient` or the peer.

/// The existing authenticated Voice socket. Not the broker, not the peer's data channel. JarvisCore's
/// `VoiceSessionClient` already has this method: it writes nothing and throws `VoiceProtocolError.invalidState`
/// when the connection has not announced typed input, and any other error leaves the outcome unknown.
/// `captureSuspended` is the session's reading at Send time (input 8); an adapter over a JarvisCore without it ignores it.
@MainActor
public protocol LiveTypedChannel: AnyObject {
    func sendInputText(clientMessageID: String, text: String, captureSuspended: Bool) async throws
}
