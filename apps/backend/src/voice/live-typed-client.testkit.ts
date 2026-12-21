import { voiceInputTextMaxChars, voiceInputTextRejectionReasons } from '@jarvis/contracts';

/*
 * A reference client for the typed handoff: one draft, one message in flight, never a blind retry. It is the oracle the fixture
 * (live-typed-handoff.fixture.json) is replayed against, written from the contract text because no client in this worktree
 * consumes `jarvis.voice.input_text` (T1 in live-typed-input.ts). A real client may differ in presentation, not in these rules:
 *  - one frame per saved message, matched by `clientMessageId` alone: accepted + messageId means saved, nothing more; rejected +
 *    reason leaves the draft exactly as Dan has it now, including edits made after Send;
 *  - the first terminal receipt for an id wins; a repeat is a no-op; a receipt for any other id is stale and ignored;
 *  - nothing else decides delivery: not a `jarvis.live.control.result`, not `jarvis.live.work.*`, not silence on the device;
 *  - a lost connection after Send leaves the message `uncertain`: the host may have saved it, so it is never sent again until
 *    History settles it or Dan says it is not there (which takes on the risk of a duplicate and uses a new id). This is the
 *    iPhone's "warn first, send under a new id second" (c41045da2) and the Windows `unconfirmed` message (04b44a9ce);
 *  - History settles an uncertain message only on the storage binding of 337a36814 (T6), read as the owner on the original
 *    conversation: a message of kind `voice` whose `submissionId` is the message's own id (a UUID, compared without regard to
 *    case) and that names a `sourceTurnId`. That proves the press is stored and nothing else: not a reply, not injected, not heard.
 *    The same words, an entry with no binding, another kind, conversation, owner or id, a missing entry, "not saved" without such an
 *    entry, a new call's silence, a repeated `ready` and any frame that is not this message's receipt settle nothing: the message
 *    stays `uncertain`, is not sent again, and only Dan's own decision (`confirmNotSaved`) releases it;
 *  - a receipt that did not arrive on a connection that is still up (`outcomeUnknown`) may be asked again with the SAME id and
 *    text (`resend`): the host answers from its record. Never under a new id, never on another connection, never another text;
 *  - the host stamps every frame it feeds in with the binding it came under (`{jarvisSessionId, epoch, grantId}`, never on the wire). A
 *    `ready` stamped with a new binding starts that call; any other frame stamped with another binding, or arriving with no call
 *    bound, is dropped (`stale`). A new call while a message is in flight leaves it `uncertain`: its receipt belongs to a call
 *    that is gone, and History settles it (T9);
 *  - `microphoneSuspended: true` is sent only when the latest `ready` carried `acceptsMicrophoneSuspended: true`, capture is
 *    suspended and Dan has not muted it (28fea0668, iPhone 00ff77641). It is a claim of one frame and is never remembered;
 *  - `jarvis.voice.reply.unavailable` follows the NEWEST accepted message once (any other id is stale, as in iPhone 55194c686) and
 *    means "saved, no reply came in time". Saved is not answered, an answer in Chat is not "no reply" (the host never sends it then),
 *    and nothing here ever says an answer was heard. No frame carries speech, so a client has no speech evidence: `speechEvidence`
 *    reads a host's report and gives `none` only for an explicit `none`, and `unknown` for everything else, absence included.
 */

export type TypedDraftPhase = 'editing' | 'sending' | 'uncertain';
export type TypedReceiveResult = 'applied' | 'duplicate' | 'stale' | 'ignored' | 'ready';
export type TypedSendResult = 'sent' | 'not_ready' | 'in_flight' | 'uncertain' | 'empty' | 'too_long';
export type TypedResendResult = 'sent' | 'not_resendable';
export type TypedReconcileResult = 'saved' | 'not_found' | 'ambiguous' | 'nothing_to_reconcile';

export interface TypedBinding {
  readonly jarvisSessionId: string;
  readonly epoch: number | undefined;
  /** The grant of the call: the epoch counts per transport, so two calls can share it. */
  readonly grantId: string | undefined;
}

export interface TypedCapture {
  readonly suspended: boolean;
  readonly muted: boolean;
}

export interface TypedSavedMessage {
  readonly messageId: string;
  readonly text: string;
}

/**
 * One message of an owner's History page (337a36814). `conversationId` is the page's `sessionId` for the message. The three
 * submission fields are only on a Dan message that a press stored with a submission id, and only the owner sees them. `submissionKind`
 * is any string: `turn`, `steer`, `voice` or a value this client does not know, which must not fail the page. `text` is shown, never matched.
 */
export interface TypedHistoryMessage {
  readonly messageId: string;
  readonly conversationId: string;
  readonly text: string;
  readonly submissionId?: string;
  readonly submissionKind?: string;
  readonly sourceTurnId?: string;
}

/** A History page and the account it was read as. */
export interface TypedHistoryPage {
  readonly owner: string;
  readonly messages: readonly TypedHistoryMessage[];
}

export interface TypedDraftView {
  readonly phase: TypedDraftPhase;
  readonly composer: string;
  readonly ready: boolean;
  /** Messages the host reported saved, in order. */
  readonly saved: readonly TypedSavedMessage[];
  readonly lastRejection?: { readonly clientMessageId: string; readonly reason: string };
  /** A message the client had given up on that the host saved after all: sending it again would duplicate it. */
  readonly lateSaved: readonly TypedSavedMessage[];
  /** Saved messages the host finally gave up answering aloud, once each. Saved, not answered. */
  readonly unanswered: readonly string[];
}

export interface TypedClient {
  /** Dan edits the composer. Always allowed, whatever is in flight. */
  type(text: string): void;
  send(capture?: TypedCapture): TypedSendResult;
  /** One frame from the Voice socket, with the host's binding for it (T9). */
  receive(frame: Readonly<Record<string, unknown>>, binding: TypedBinding): TypedReceiveResult;
  connectionLost(): void;
  reconnect(): void;
  /** The call ended: no binding, no Send, and a message in flight is uncertain. */
  callEnded(): void;
  /** The receipt wait ran out on a connection that is still up and still bound to the call the message was sent in. */
  outcomeUnknown(): void;
  /** The same id and text again, only after `outcomeUnknown`. */
  resend(): TypedResendResult;
  /**
   * `page` is History since the send; the caller bounds it. `saved` only for the full storage binding (T6); anything else is
   * `not_found`, which is not proof the message is not saved. Two different messages for one id are `ambiguous`.
   */
  reconcile(page: TypedHistoryPage): TypedReconcileResult;
  /** Dan's decision that the message is not there. It accepts the risk of a duplicate and releases the id. */
  confirmNotSaved(): boolean;
  view(): TypedDraftView;
}

const sameBinding = (a: TypedBinding | undefined, b: TypedBinding | undefined) =>
  a !== undefined && b !== undefined && a.jarvisSessionId === b.jarvisSessionId && a.epoch === b.epoch && a.grantId === b.grantId;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const named = (value: unknown): value is string => typeof value === 'string' && value.length > 0;

/** The whole storage binding of a typed Voice press (T6). `id` is the client's message id in lower case; History returns it lower-cased. */
const bindsPress = (message: TypedHistoryMessage, conversationId: string, id: string) => {
  const submission = typeof message.submissionId === 'string' ? message.submissionId.toLowerCase() : '';
  return named(message.messageId) && message.conversationId === conversationId && message.submissionKind === 'voice' &&
    UUID.test(submission) && submission === id && named(message.sourceTurnId);
};

/** What a host reports about speech. No frame carries it and no provider signal says it was spoken or heard, so only `none` is ever taken as given. */
export const speechEvidence = (reported: unknown): 'none' | 'unknown' => (reported === 'none' ? 'none' : 'unknown');

export function createTypedClient(options: {
  readonly newId: () => string;
  readonly send: (frame: Readonly<Record<string, unknown>>) => void;
  /** The account this client is signed in as: a page read as another account settles nothing. */
  readonly owner: string;
  /** The conversation the call confirmed, as History names it: the only one that can hold this client's press. */
  readonly conversationId: string;
}): TypedClient {
  let phase: TypedDraftPhase = 'editing';
  let composer = '';
  let ready = false;
  let acceptsSuspended = false;
  let maxChars: number = voiceInputTextMaxChars;
  let connected = true;
  let bound: TypedBinding | undefined;
  // True only while the message was sent on this connection and this call: the one case where the same id may be asked again.
  let resendable = false;
  let inFlight: { readonly id: string; readonly text: string } | undefined;
  let lastRejection: { clientMessageId: string; reason: string } | undefined;
  // The newest accepted message: the only one a `reply.unavailable` can be about (iPhone 55194c686).
  let latestAccepted: string | undefined;
  const saved: TypedSavedMessage[] = [];
  const lateSaved: TypedSavedMessage[] = [];
  const unanswered: string[] = [];
  // Terminal receipts by id, so a repeat is a no-op and a contradicting one is ignored.
  const settled = new Map<string, string>();
  const abandoned = new Map<string, string>();

  const settle = (id: string, key: string) => settled.set(id, key);

  const savedBy = (messageId: string) => {
    if (!inFlight) return;
    saved.push({ messageId, text: inFlight.text.trim() });
    latestAccepted = messageId;
    // A later edit is Dan's next message, not the one just saved.
    if (composer === inFlight.text) composer = '';
    inFlight = undefined;
    resendable = false;
    phase = 'editing';
  };

  const uncertain = () => {
    ready = false;
    resendable = false;
    if (phase === 'sending') phase = 'uncertain';
  };

  const validReceipt = (frame: Readonly<Record<string, unknown>>) =>
    frame.status === 'accepted'
      ? typeof frame.messageId === 'string' && frame.messageId.length > 0 && frame.messageId.length <= 200 && frame.reason === undefined
      : frame.status === 'rejected' &&
        frame.messageId === undefined &&
        typeof frame.reason === 'string' &&
        (voiceInputTextRejectionReasons as readonly string[]).includes(frame.reason);

  return {
    type(text) {
      composer = text;
    },

    send(capture) {
      if (phase === 'uncertain') return 'uncertain';
      if (phase === 'sending') return 'in_flight';
      if (!ready || !connected || bound === undefined) return 'not_ready';
      if (composer.trim().length === 0) return 'empty';
      if (composer.length > maxChars) return 'too_long';
      const id = options.newId();
      inFlight = { id, text: composer };
      lastRejection = undefined;
      phase = 'sending';
      resendable = true;
      options.send({
        type: 'jarvis.voice.input_text',
        clientMessageId: id,
        text: composer,
        ...(acceptsSuspended && capture?.suspended === true && !capture.muted ? { microphoneSuspended: true } : {}),
      });
      return 'sent';
    },

    receive(frame, binding) {
      if (frame.type === 'jarvis.voice.input_text.ready') {
        const max = frame.maxChars;
        if (typeof max !== 'number' || !Number.isInteger(max) || max <= 0 || max > voiceInputTextMaxChars) return 'ignored';
        if (!sameBinding(bound, binding)) {
          // A new call: what was in flight belongs to the old one.
          if (bound !== undefined) uncertain();
          bound = binding;
        }
        ready = connected;
        acceptsSuspended = frame.acceptsMicrophoneSuspended === true;
        maxChars = max;
        return 'ready';
      }
      if (!sameBinding(bound, binding)) return 'stale';
      if (frame.type === 'jarvis.voice.reply.unavailable') {
        if ((frame.reason !== 'timeout' && frame.reason !== 'ambiguous') || typeof frame.messageId !== 'string') return 'ignored';
        if (frame.messageId !== latestAccepted) return 'stale';
        if (unanswered.includes(frame.messageId)) return 'duplicate';
        unanswered.push(frame.messageId);
        return 'applied';
      }
      if (frame.type !== 'jarvis.voice.input_text.receipt' || typeof frame.clientMessageId !== 'string') return 'ignored';
      if (!validReceipt(frame)) return 'ignored';
      const id = frame.clientMessageId.toLowerCase();
      const key = frame.status === 'accepted' ? `accepted:${String(frame.messageId)}` : `rejected:${String(frame.reason)}`;
      const earlier = settled.get(id);
      if (earlier !== undefined) return earlier === key ? 'duplicate' : 'stale';
      const lateText = abandoned.get(id);
      if (lateText !== undefined) {
        if (frame.status !== 'accepted' || typeof frame.messageId !== 'string') return 'stale';
        abandoned.delete(id);
        settle(id, key);
        lateSaved.push({ messageId: frame.messageId, text: lateText.trim() });
        latestAccepted = frame.messageId;
        return 'applied';
      }
      if (!inFlight || inFlight.id.toLowerCase() !== id) return 'stale';
      settle(id, key);
      if (frame.status === 'accepted' && typeof frame.messageId === 'string') {
        savedBy(frame.messageId);
        return 'applied';
      }
      lastRejection = { clientMessageId: inFlight.id, reason: String(frame.reason) };
      inFlight = undefined;
      resendable = false;
      phase = 'editing';
      return 'applied';
    },

    connectionLost() {
      connected = false;
      bound = undefined;
      uncertain();
    },

    reconnect() {
      // A new connection has not said ready yet, and an uncertain message stays uncertain.
      connected = true;
      ready = false;
    },

    callEnded() {
      bound = undefined;
      uncertain();
    },

    outcomeUnknown() {
      if (phase === 'sending') phase = 'uncertain';
    },

    resend() {
      if (phase !== 'uncertain' || !inFlight || !resendable || !connected || bound === undefined) return 'not_resendable';
      phase = 'sending';
      options.send({ type: 'jarvis.voice.input_text', clientMessageId: inFlight.id, text: inFlight.text });
      return 'sent';
    },

    reconcile(page) {
      if (phase !== 'uncertain' || !inFlight) return 'nothing_to_reconcile';
      if (page.owner !== options.owner) return 'not_found';
      const id = inFlight.id.toLowerCase();
      const stored = new Set(page.messages.filter(message => bindsPress(message, options.conversationId, id)).map(message => message.messageId));
      if (stored.size === 0) return 'not_found';
      if (stored.size > 1) return 'ambiguous';
      const [messageId] = [...stored];
      settle(id, `accepted:${messageId!}`);
      savedBy(messageId!);
      return 'saved';
    },

    confirmNotSaved() {
      if (phase !== 'uncertain' || !inFlight) return false;
      abandoned.set(inFlight.id.toLowerCase(), inFlight.text);
      inFlight = undefined;
      resendable = false;
      phase = 'editing';
      return true;
    },

    view() {
      return {
        phase,
        composer,
        ready,
        saved: [...saved],
        ...(lastRejection ? { lastRejection: { ...lastRejection } } : {}),
        lateSaved: [...lateSaved],
        unanswered: [...unanswered],
      };
    },
  };
}
