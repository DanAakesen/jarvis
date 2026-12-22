import Foundation
import JarvisCore

// What the phone knows about typed words during a Live call, and how it knows it. Four different things, never one:
//
//  - pressed: Dan pressed Send. The phone wrote a frame, or tried to.
//  - saved:   the relay's receipt (or authoritative proof) says the message is persisted. Nothing more.
//  - injected: the host's own evidence that the stored answer was written to this Live session. It may have been
//    acknowledged "accepted for injection". It is a handoff, never speech (`LivePeerSession.typedReachedLive`).
//  - spoken:  no signal exists for it, so the phone never says it. Speech is `unknown` once a message is saved, and
//    `none` only on the host's evidence that nothing was stored or injected (its real timeout notice).
//
// The words "stored" (the answer is in Chat) and "heard" are the host's and Live's; no frame carries them to the phone.

/// One typed press whose outcome the phone has not confirmed: the original press id, the words, the conversation and
/// the call they were pressed in. It leaves only when a receipt of that same call names that id, or when authoritative
/// proof does (`LiveTypedProof`). Identical words, a later call, a resend under a fresh id, or not finding the words on
/// one page of History never settle it.
public struct LiveTypedHold: Equatable, Sendable {
    public let clientMessageID: String
    public let text: String
    /// `jarvisSessionId` of the call it was pressed in: the conversation whose Chat owns it. Nil before any call answered.
    public let conversationID: String?
    /// The call it was pressed in. A call that replaced it can never claim it, and its own receipt is stale.
    public let binding: LiveBinding?
    /// The Chat the owner left to start the conversation this press was made in, when that Chat said so (`stageLaunchOrigin`).
    /// Never inferred, and a retry of the press keeps the one it was first made with.
    public let launchOrigin: VoiceHeldPress.LaunchOrigin?

    init(
        clientMessageID: String, text: String, conversationID: String?, binding: LiveBinding?,
        launchOrigin: VoiceHeldPress.LaunchOrigin? = nil
    ) {
        self.clientMessageID = clientMessageID
        self.text = text
        self.conversationID = conversationID
        self.binding = binding
        self.launchOrigin = launchOrigin
    }
}

/// What the owner of the stored messages would have to say for the phone to call a held press saved: the signed-in
/// owner, the conversation and the ORIGINAL press id, with the persisted message id they resolve to, the root user
/// message the server stored it under and the signed-in session (epoch) it was read for. The root and the epoch are
/// required: a proof without them is not a receipt and settles nothing. PROPOSED, and no wire carries it today: the
/// storage owner is working on one, and the production join stays open until it exists.
/// A History page read by matching words, or by a message missing from one page, is not this and proves nothing.
///
/// Where the shared storage History (337a36814) does carry the original identity, it is `submissionKind 'voice'`, a
/// `submissionId` equal to the original `clientMessageId` (a UUID) and a `sourceTurnId` that is the root user message
/// id in the original conversation (a standalone root is its own message). The iPhone continuity owner's shared matcher
/// (`VoiceHeldPress`, `VoicePressReceipt`) reads exactly these fields; the session settles through it and does not
/// rewrite it here, so there is one matcher and one handoff.
/// A matching row proves storage only. It never says Live heard the message, so it never marks `typedReachedLive` or
/// playback, and it never settles a press whose original id it does not name.
public struct LiveTypedProof: Equatable, Sendable {
    public let owner: String
    public let conversationID: String
    public let clientMessageID: String
    public let messageID: String
    /// The root message the server stored the press under, from the server. Never made up here.
    public let sourceTurnID: String?
    /// The signed-in session the owner's store was read for.
    public let epoch: Int?
    /// The server's own record that the words were stored but never handed to the model. Only that positive record counts;
    /// nil means the server does not say. A proof that carries it settles nothing: the press stays uncertain and goes to
    /// Chat with the call, where the owner decides, and nothing is resent here.
    public let dispatch: ChatStoredSubmissionDispatch?

    public init(
        owner: String, conversationID: String, clientMessageID: String, messageID: String,
        sourceTurnID: String? = nil, epoch: Int? = nil, dispatch: ChatStoredSubmissionDispatch? = nil
    ) {
        self.owner = owner
        self.conversationID = conversationID
        self.clientMessageID = clientMessageID
        self.messageID = messageID
        self.sourceTurnID = sourceTurnID
        self.epoch = epoch
        self.dispatch = dispatch
    }
}

/// What a typed message did, as far as any signal says. There is no signal for speech: it is never reported as
/// spoken, and never as unspoken without evidence.
public enum LiveTypedSpeech: Equatable, Sendable {
    /// Saved, so an answer may have been stored and written to Live, and nothing says whether it was voiced.
    case unknown
    /// The host said nothing was stored or injected for this message (its real timeout notice).
    case none
}

/// The unsent words and the uncertainty an actual end hands to the same conversation's Chat, once. The session keeps
/// Dan's draft and the holds until `confirmTypedHandoff` says Chat has them, so a handoff nobody received loses nothing.
public struct LiveTypedHandoffOffer: Equatable, Sendable {
    public let id: Int
    /// Only this conversation's Chat takes it. Nil when no call of the conversation ever answered.
    public let conversationID: String?
    public let handoff: VoiceTypedHandoff
    /// The presses its notice speaks for, by original press id, oldest first and one each (two sends of the same words are
    /// two presses). They leave the session once Chat has them. `handoff.presses` carries the same presses in the same
    /// order, each with the signed-in session, conversation and press id the call knew.
    public let holds: [LiveTypedHold]
    /// The draft the offer was made from, exactly. Confirming clears the draft only while it is still this one.
    let draftAtOffer: ComposerDraft
}

extension VoiceServerMessage {
    /// The `maxChars` a typed `ready` announces, read by label so this prototype builds against a JarvisCore with and
    /// without the later `acceptsMicrophoneSuspended` payload field.
    var typedReadyMaxChars: Int? {
        guard case .inputTextReady = self,
              let payload = Mirror(reflecting: self).children.first?.value else { return nil }
        return Mirror(reflecting: payload).children.first { $0.label == "maxChars" }?.value as? Int
    }
}
