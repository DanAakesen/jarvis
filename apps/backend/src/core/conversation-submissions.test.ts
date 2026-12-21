import { describe, expect, it } from 'vitest';
import type sql from 'mssql';
import { readSubmissionEvidence } from '../database/conversation-submissions.js';
import {
  ConversationSubmissionConflictError,
  ConversationSubmissionJoinError,
  ConversationSubmissionReceivedError,
  type ConversationMessage,
  type ConversationStore,
} from './conversation-store.js';
import {
  decideSubmission,
  decideTypedAnswer,
  decideUndispatched,
  decideVoiceJoin,
  submissionKey,
  submissionPayloadHash,
  typedAnswerSourceItemId,
  type SubmissionReceipt,
} from './conversation-submissions.js';
import {
  markVoicePressUndispatched, readVoicePress, saveTypedAnswer, saveVoicePress, voicePressContext, voicePressPayloadHash,
  type VoicePress, type VoicePressContextFields,
} from './voice-press.js';
import { WorkContext } from './work-context.js';

describe('client submission identity', () => {
  it('hashes the words and attachments of one press, not the order or case of its attachment IDs', () => {
    const a = '0f8fad5b-d9cb-469f-a165-70867728950e', b = '6b29fc40-ca47-1067-b31d-00dd010662da';
    expect(submissionPayloadHash('Add oat milk', [a, b])).toBe(submissionPayloadHash('Add oat milk', [b.toUpperCase(), a]));
    expect(submissionPayloadHash('Add oat milk', [a])).not.toBe(submissionPayloadHash('Add oat milk', [a, b]));
    expect(submissionPayloadHash('Add oat milk')).not.toBe(submissionPayloadHash('Add soy milk'));
    expect(submissionKey('0F8FAD5B-D9CB-469F-A165-70867728950E')).toBe('0f8fad5b-d9cb-469f-a165-70867728950e');
  });

  it('accepts a new ID, replays the same payload and refuses a different one', () => {
    const receipt = { kind: 'steer', payloadHash: submissionPayloadHash('Add oat milk'), sessionId: '7', messageId: '2', turnId: '1' } as const;
    expect(decideSubmission(undefined, receipt.payloadHash)).toEqual({ accept: true });
    expect(decideSubmission(receipt, receipt.payloadHash)).toEqual({ replay: receipt });
    expect(decideSubmission(receipt, submissionPayloadHash('Add soy milk'))).toEqual({ conflict: true, reason: 'payload' });
  });
});

const OWNER = '11111111-1111-4111-8111-111111111111';
const OTHER_OWNER = '22222222-2222-4222-8222-222222222222';
const PRESS_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CORRECTION_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const press = (overrides: Partial<VoicePress> = {}): VoicePress =>
  ({ owner: OWNER, id: PRESS_ID, sessionId: '7', text: 'Add oat milk', ...overrides });

/**
 * One in-memory store standing in for the SQL one: it applies the same shared decisions in the same order (receipt for the
 * owner and ID, then the join check, then the one answer per press), so what the transports see is what these tests assert.
 */
function memoryStore() {
  const receipts = new Map<string, SubmissionReceipt & { owner: string }>();
  const messages: { id: string; sessionId: string; role: string; text: string; sourceItemId?: string; replyToTurnId?: string }[] = [];
  const asMessage = (row: (typeof messages)[number]) => ({ ...row, model: null, at: new Date(0) }) as ConversationMessage;
  const receiptOfMessage = (owner: string, messageId: string) =>
    [...receipts.values()].find(item => item.owner === owner && item.messageId === messageId);
  const answerFor = (sessionId: string, requestId: string) =>
    messages.find(item => item.role === 'jarvis' && item.sessionId === sessionId && item.sourceItemId === typedAnswerSourceItemId(requestId));

  const store = {
    readSubmission: async (owner: string, id: string) => receipts.get(`${owner}:${id}`) ?? null,
    addMessage: async (input: Parameters<ConversationStore['addMessage']>[0]) => {
      const submission = input.submission;
      if (!submission) throw new Error('Test store needs a submission');
      const key = `${submission.owner}:${submission.id}`;
      const decision = decideSubmission(receipts.get(key), submission.payloadHash,
        submission.kind === 'voice'
          ? { sessionId: input.sessionId, ...(submission.turnId === undefined ? {} : { joins: submission.turnId }) } : undefined);
      if ('replay' in decision) throw new ConversationSubmissionReceivedError(decision.replay);
      if ('conflict' in decision) throw new ConversationSubmissionConflictError(decision.reason);
      if (submission.kind === 'voice' && submission.turnId) {
        const root = receiptOfMessage(submission.owner, submission.turnId);
        const refusal = decideVoiceJoin(root, input.sessionId, answerFor(input.sessionId, submission.turnId) !== undefined);
        if (refusal) throw new ConversationSubmissionJoinError(refusal);
      }
      const row = { id: String(messages.length + 1), sessionId: input.sessionId, role: input.role, text: input.text,
        ...(input.sourceItemId === undefined ? {} : { sourceItemId: input.sourceItemId }) };
      messages.push(row);
      receipts.set(key, { owner: submission.owner, kind: submission.kind, payloadHash: submission.payloadHash,
        sessionId: input.sessionId, messageId: row.id, turnId: submission.turnId ?? row.id });
      return asMessage(row);
    },
    addTypedAnswer: async (input: Parameters<NonNullable<ConversationStore['addTypedAnswer']>>[0]) => {
      const refusal = decideTypedAnswer(receiptOfMessage(input.owner, input.requestMessageId), input.sessionId);
      if (refusal) return { status: 'unavailable', reason: refusal } as const;
      const existing = answerFor(input.sessionId, input.requestMessageId);
      if (existing) return { status: 'existing', message: asMessage(existing) } as const;
      const row = { id: String(messages.length + 1), sessionId: input.sessionId, role: 'jarvis', text: input.text,
        sourceItemId: typedAnswerSourceItemId(input.requestMessageId), replyToTurnId: input.requestMessageId };
      messages.push(row);
      return { status: 'stored', message: asMessage(row) } as const;
    },
    markPressUndispatched: async (input: Parameters<NonNullable<ConversationStore['markPressUndispatched']>>[0]) => {
      const key = [...receipts.entries()].find(([, item]) => item.owner === input.owner && item.messageId === input.requestMessageId)?.[0];
      const receipt = key === undefined ? undefined : receipts.get(key);
      const answered = receipt !== undefined && receipt.turnId === receipt.messageId && answerFor(input.sessionId, input.requestMessageId) !== undefined;
      const decision = decideUndispatched(receipt, input.sessionId, answered);
      if (decision === 'record') receipts.set(key!, { ...receipt!, undispatched: true });
      return decision === 'record' ? { status: 'stored' } as const
        : decision === 'already' ? { status: 'existing' } as const : { status: 'unavailable', reason: decision } as const;
    },
  };
  return { store, messages, receipts };
}

describe('typed Voice press persistence', () => {
  it('binds the words and the voice context, whatever the order of the context fields', () => {
    const context = { windowsOrigin: { app: 'mail', item: 'x' }, mailSelection: ['a', 'b'] };
    expect(voicePressPayloadHash('Add oat milk', context))
      .toBe(voicePressPayloadHash('Add oat milk', { mailSelection: ['a', 'b'], windowsOrigin: { item: 'x', app: 'mail' } }));
    expect(voicePressPayloadHash('Add oat milk', context)).not.toBe(voicePressPayloadHash('Add soy milk', context));
    expect(voicePressPayloadHash('Add oat milk', context)).not.toBe(voicePressPayloadHash('Add oat milk', { ...context, mailSelection: ['a'] }));
    expect(voicePressPayloadHash('Add oat milk', {})).toBe(voicePressPayloadHash('Add oat milk'));
    expect(voicePressPayloadHash('Add oat milk')).not.toBe(submissionPayloadHash('Add oat milk'));
    expect(() => voicePressPayloadHash('Add oat milk', { at: new Date() })).toThrow('not plain data');
  });

  it('tells a fresh press from a saved one before any effect and returns one message for a repeat', async () => {
    const { store, messages } = memoryStore();
    expect(await readVoicePress(store, press())).toEqual({ status: 'fresh' });

    const first = await saveVoicePress(store, press({ sourceItemId: 'input_a' }));
    expect(first).toMatchObject({ status: 'stored', message: { id: '1', text: 'Add oat milk' } });
    expect(await readVoicePress(store, press())).toEqual({ status: 'saved', saved: { messageId: '1', sessionId: '7', turnId: '1' } });

    // A reconnect or another replica carries a new group ID, an upper-case ID and the same press.
    const again = await saveVoicePress(store, press({ id: PRESS_ID.toUpperCase(), owner: OWNER.toUpperCase(), sourceItemId: 'input_b' }));
    expect(again).toEqual({ status: 'saved', saved: { messageId: '1', sessionId: '7', turnId: '1' } });
    expect(messages).toHaveLength(1);
  });

  it('never turns a reused ID into a success for other words, other context, another conversation or a Chat press', async () => {
    const { store, messages } = memoryStore();
    await saveVoicePress(store, press({ context: { windowsOrigin: 'm1' } }));

    for (const [changed, reason] of [
      [press({ text: 'Add soy milk', context: { windowsOrigin: 'm1' } }), 'payload'],
      [press({ context: { windowsOrigin: 'm2' } }), 'payload'],
      [press(), 'payload'],
      [press({ sessionId: '8', context: { windowsOrigin: 'm1' } }), 'conversation'],
    ] as const) {
      expect(await saveVoicePress(store, changed)).toEqual({ status: 'conflict', reason });
      expect(await readVoicePress(store, changed)).toEqual({ status: 'conflict', reason });
    }

    // A Chat route reusing the ID finds a Voice receipt, and a Voice press reusing a Chat ID finds a Chat one: neither replays.
    const chatHash = submissionPayloadHash('Add oat milk');
    expect(decideSubmission((await store.readSubmission(OWNER, PRESS_ID)) ?? undefined, chatHash)).toEqual({ conflict: true, reason: 'kind' });
    await store.addMessage({ sessionId: '7', role: 'dan', text: 'Add oat milk', model: null,
      submission: { owner: OWNER, id: CORRECTION_ID, kind: 'turn', payloadHash: chatHash } });
    expect(await saveVoicePress(store, press({ id: CORRECTION_ID }))).toEqual({ status: 'conflict', reason: 'kind' });
    expect(messages).toHaveLength(2);
  });

  it('keeps one owner\'s press from replaying to another owner', async () => {
    const { store, messages } = memoryStore();
    await saveVoicePress(store, press());
    expect(await readVoicePress(store, press({ owner: OTHER_OWNER }))).toEqual({ status: 'fresh' });
    expect(await saveVoicePress(store, press({ owner: OTHER_OWNER }))).toMatchObject({ status: 'stored', message: { id: '2' } });
    expect(messages).toHaveLength(2);
  });

  it('stores one answer per press whichever attempt or replica asks, for that owner and conversation only', async () => {
    const { store, messages } = memoryStore();
    await saveVoicePress(store, press());
    const answer = { owner: OWNER, sessionId: '7', requestMessageId: '1', text: 'Added.', model: 'm' };

    expect(await saveTypedAnswer(store, answer)).toMatchObject({ status: 'stored', message: { id: '2', sourceItemId: 'typed-answer:1' } });
    expect(await saveTypedAnswer(store, { ...answer, owner: OWNER.toUpperCase(), text: 'Added again.' }))
      .toMatchObject({ status: 'existing', message: { id: '2', text: 'Added.' } });
    expect(messages.filter(item => item.role === 'jarvis')).toHaveLength(1);

    for (const foreign of [{ owner: OTHER_OWNER }, { sessionId: '8' }, { requestMessageId: '99' }]) {
      expect(await saveTypedAnswer(store, { ...answer, ...foreign })).toEqual({ status: 'unavailable', reason: 'no_press' });
    }
    expect(messages.filter(item => item.role === 'jarvis')).toHaveLength(1);
    expect(await saveTypedAnswer({}, answer)).toEqual({ status: 'unavailable', reason: 'no_store' });
  });

  it('joins a correction to the running press, refuses it once answered, and gives it no answer of its own', async () => {
    const { store, messages } = memoryStore();
    await saveVoicePress(store, press());

    const correction = press({ id: CORRECTION_ID, text: 'Actually soy milk', joins: '1' });
    expect(await saveVoicePress(store, correction)).toMatchObject({ status: 'stored', message: { id: '2' } });
    expect(await readVoicePress(store, correction)).toEqual({ status: 'saved', saved: { messageId: '2', sessionId: '7', turnId: '1' } });
    expect(await saveTypedAnswer(store, { owner: OWNER, sessionId: '7', requestMessageId: '2', text: 'x', model: null }))
      .toEqual({ status: 'unavailable', reason: 'joined' });

    expect(await saveTypedAnswer(store, { owner: OWNER, sessionId: '7', requestMessageId: '1', text: 'Soy milk added.', model: null }))
      .toMatchObject({ status: 'stored' });
    const late = press({ id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', text: 'And bread', joins: '1' });
    expect(await saveVoicePress(store, late)).toEqual({ status: 'join_refused', reason: 'turn_answered' });
    expect(await readVoicePress(store, late)).toEqual({ status: 'fresh' });

    const spare = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    expect(await saveVoicePress(store, press({ id: spare, joins: '2' }))).toEqual({ status: 'join_refused', reason: 'no_turn' });
    expect(await saveVoicePress(store, press({ id: spare, joins: '1', sessionId: '8' }))).toEqual({ status: 'join_refused', reason: 'no_turn' });
    expect(await saveVoicePress(store, press({ id: spare, joins: '1', owner: OTHER_OWNER }))).toEqual({ status: 'join_refused', reason: 'no_turn' });
    expect(messages).toHaveLength(3);
  });

  it('rejects malformed identity before it reaches the store', async () => {
    const { store } = memoryStore();
    for (const bad of [{ owner: 'not-a-uuid' }, { id: 'x' }, { sessionId: '0' }, { text: '  ' }, { joins: 'abc' }]) {
      await expect(saveVoicePress(store, press(bad))).rejects.toThrow('Invalid voice press');
    }
  });

  describe('the evidence that a stored press was never handed to the model', () => {
    const mark = (store: Pick<ConversationStore, 'markPressUndispatched'>, overrides: { owner?: string; sessionId?: string; requestMessageId?: string } = {}) =>
      markVoicePressUndispatched(store, { owner: OWNER, sessionId: '7', requestMessageId: '1', ...overrides });
    const saved = { messageId: '1', sessionId: '7', turnId: '1' };

    it('is written once by the first writer after a save that finished past the end of the call, and read back by a reconnect', async () => {
      const { store, messages } = memoryStore();
      expect(await saveVoicePress(store, press())).toMatchObject({ status: 'stored' });
      // Before the first writer records anything, a reconnect sees a saved press and nothing more: unknown, not "sent" and not "never sent".
      expect(await readVoicePress(store, press())).toEqual({ status: 'saved', saved });

      expect(await mark(store)).toEqual({ status: 'stored' });
      expect(await mark(store, { owner: OWNER.toUpperCase() })).toEqual({ status: 'existing' });
      expect(await readVoicePress(store, press())).toEqual({ status: 'saved', saved: { ...saved, dispatch: 'undispatched' } });
      expect(await saveVoicePress(store, press({ sourceItemId: 'input_b' }))).toEqual({ status: 'saved', saved: { ...saved, dispatch: 'undispatched' } });
      // Evidence only: no message, answer or second press was stored, and nothing was dispatched or retried by recording it.
      expect(messages).toHaveLength(1);
    });

    it('is never written for a press that already has its own answer, and leaves the answer and the press as they were', async () => {
      const { store, messages, receipts } = memoryStore();
      await saveVoicePress(store, press());
      await saveTypedAnswer(store, { owner: OWNER, sessionId: '7', requestMessageId: '1', text: 'Added.', model: 'm' });

      expect(await mark(store)).toEqual({ status: 'unavailable', reason: 'answered' });
      expect([...receipts.values()].some(receipt => receipt.undispatched)).toBe(false);
      expect(await readVoicePress(store, press())).toEqual({ status: 'saved', saved });
      expect(messages.filter(item => item.role === 'jarvis')).toHaveLength(1);
    });

    it('marks a correction on its own receipt whether or not the press it joined was answered, and never marks that press', async () => {
      const { store, receipts } = memoryStore();
      await saveVoicePress(store, press());
      const correction = press({ id: CORRECTION_ID, text: 'Actually soy milk', joins: '1' });
      await saveVoicePress(store, correction);
      await saveTypedAnswer(store, { owner: OWNER, sessionId: '7', requestMessageId: '1', text: 'Added.', model: 'm' });

      expect(await mark(store, { requestMessageId: '2' })).toEqual({ status: 'stored' });
      expect(await readVoicePress(store, correction)).toEqual({ status: 'saved', saved: { messageId: '2', sessionId: '7', turnId: '1', dispatch: 'undispatched' } });
      expect(await readVoicePress(store, press())).toEqual({ status: 'saved', saved });
      expect([...receipts.values()].filter(receipt => receipt.undispatched)).toHaveLength(1);
    });

    it('writes nothing for another owner, another conversation, a message that is not a press or a Chat message', async () => {
      const { store, receipts } = memoryStore();
      await saveVoicePress(store, press());
      await store.addMessage({ sessionId: '7', role: 'dan', text: 'Add oat milk', model: null,
        submission: { owner: OWNER, id: CORRECTION_ID, kind: 'turn', payloadHash: submissionPayloadHash('Add oat milk') } });

      for (const foreign of [{ owner: OTHER_OWNER }, { sessionId: '8' }, { requestMessageId: '99' }, { requestMessageId: '2' }]) {
        expect(await mark(store, foreign)).toEqual({ status: 'unavailable', reason: 'no_press' });
      }
      expect([...receipts.values()].some(receipt => receipt.undispatched)).toBe(false);
      expect(await mark({})).toEqual({ status: 'unavailable', reason: 'no_store' });
      expect(decideUndispatched(undefined, '7', false)).toBe('no_press');
    });

    it('is absent from a receipt an older server wrote, so a reconnect reads unknown', async () => {
      const { store, receipts } = memoryStore();
      await saveVoicePress(store, press());
      for (const [key, receipt] of receipts) receipts.set(key, { ...receipt, undispatched: undefined } as typeof receipt);
      expect(await readVoicePress(store, press())).toEqual({ status: 'saved', saved });
    });
  });

  describe('the press a correction joined is part of its identity', () => {
    const SECOND_ROOT_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    // Two unanswered presses of one owner in one conversation (messages 1 and 2) and a correction saved onto the first (message 3).
    const setup = async () => {
      const { store, messages } = memoryStore();
      await saveVoicePress(store, press());
      await saveVoicePress(store, press({ id: SECOND_ROOT_ID, text: 'Add bread' }));
      const correction = press({ id: CORRECTION_ID, text: 'Actually soy milk', joins: '1' });
      expect(await saveVoicePress(store, correction)).toMatchObject({ status: 'stored', message: { id: '3' } });
      return { store, messages, correction };
    };

    it('is a conflict, not a success, when a correction ID with the same words names the other unanswered press', async () => {
      const { store, messages, correction } = await setup();
      const elsewhere = { ...correction, joins: '2' };

      expect(await saveVoicePress(store, elsewhere)).toEqual({ status: 'conflict', reason: 'target' });
      expect(await readVoicePress(store, elsewhere)).toEqual({ status: 'conflict', reason: 'target' });
      // Nothing was stored or answered and the receipt still binds the first press: no second request exists to resend.
      expect(messages).toHaveLength(3);
      expect(messages.some(item => item.role === 'jarvis')).toBe(false);
      expect(await readVoicePress(store, correction)).toEqual({ status: 'saved', saved: { messageId: '3', sessionId: '7', turnId: '1' } });

      // The correction cannot join itself either, and other words still conflict on the words first.
      expect(await saveVoicePress(store, { ...correction, joins: '3' })).toEqual({ status: 'conflict', reason: 'target' });
      expect(await saveVoicePress(store, { ...elsewhere, text: 'Actually oat milk' })).toEqual({ status: 'conflict', reason: 'payload' });
      expect(messages).toHaveLength(3);
    });

    it('answers a reconnect that lost the target, or repeats the right one, with the actual binding even after the press was answered', async () => {
      const { store, messages, correction } = await setup();
      const withoutTarget: VoicePress = { owner: OWNER, id: CORRECTION_ID, sessionId: '7', text: 'Actually soy milk' };

      expect(await saveVoicePress(store, withoutTarget)).toEqual({ status: 'saved', saved: { messageId: '3', sessionId: '7', turnId: '1' } });
      expect(await readVoicePress(store, withoutTarget)).toEqual({ status: 'saved', saved: { messageId: '3', sessionId: '7', turnId: '1' } });
      expect(await saveVoicePress(store, correction)).toEqual({ status: 'saved', saved: { messageId: '3', sessionId: '7', turnId: '1' } });

      await saveTypedAnswer(store, { owner: OWNER, sessionId: '7', requestMessageId: '1', text: 'Soy milk added.', model: null });
      expect(await saveVoicePress(store, correction)).toEqual({ status: 'saved', saved: { messageId: '3', sessionId: '7', turnId: '1' } });
      expect(await saveVoicePress(store, { ...correction, joins: '2' })).toEqual({ status: 'conflict', reason: 'target' });
      expect(messages).toHaveLength(4);
    });

    it('is a conflict when a press saved on its own is reused as a correction, for the other press or for itself', async () => {
      const { store, messages } = await setup();

      for (const joins of ['1', '2', '3']) {
        const asCorrection = press({ joins });
        expect(await saveVoicePress(store, asCorrection)).toEqual({ status: 'conflict', reason: 'target' });
        expect(await readVoicePress(store, asCorrection)).toEqual({ status: 'conflict', reason: 'target' });
      }
      expect(await saveVoicePress(store, press())).toEqual({ status: 'saved', saved: { messageId: '1', sessionId: '7', turnId: '1' } });
      expect(messages).toHaveLength(3);
    });

    it('keeps a Chat steer retry as it was: only a typed Voice press carries a target', () => {
      const steer = { kind: 'steer', payloadHash: submissionPayloadHash('Add oat milk'), sessionId: '7', messageId: '2', turnId: '1' } as const;
      expect(decideSubmission(steer, steer.payloadHash)).toEqual({ replay: steer });
      const voice = { kind: 'voice', payloadHash: 'h', sessionId: '7', messageId: '2', turnId: '1' } as const;
      expect(decideSubmission(voice, 'h', { sessionId: '7' })).toEqual({ replay: voice });
      expect(decideSubmission(voice, 'h', { sessionId: '7', joins: '1' })).toEqual({ replay: voice });
      expect(decideSubmission(voice, 'h', { sessionId: '7', joins: '9' })).toEqual({ conflict: true, reason: 'target' });
    });
  });

  describe('the context every transport hashes', () => {
    const windowsOrigin = { sessionId: '0f8fad5b-d9cb-469f-a165-70867728950e', surface: 'browser', tabId: 'web-6b29fc40-ca47-1067-b31d-00dd010662da' } as const;
    const mailSelection = { accountId: 'a1', threadId: 't1', messageId: 'm1', revision: 'r1' };

    it('is the Windows origin and mail selection as sent, so a reconnect with new per-call ids still finds its press', () => {
      const sent = voicePressContext({ windowsOrigin, mailSelection });
      const reconnect = voicePressContext({
        windowsOrigin: { ...windowsOrigin, grant: 'grant-2', epoch: 9 },
        mailSelection: { ...mailSelection, callId: 'call-2' },
        windowsTabGrant: 'grant-2', liveGrantId: 'live-2', sourceItemId: 'item-2',
      } as unknown as VoicePressContextFields);
      expect(reconnect).toEqual(sent);
      expect(sent).toEqual({ windowsOrigin, mailSelection });
      expect(voicePressPayloadHash('Add oat milk', reconnect)).toBe(voicePressPayloadHash('Add oat milk', sent));

      expect(voicePressContext({})).toBeUndefined();
      expect(voicePressPayloadHash('Add oat milk', voicePressContext({}))).toBe(voicePressPayloadHash('Add oat milk'));
      const widget = { sessionId: windowsOrigin.sessionId, surface: 'widget' } as const;
      expect(voicePressPayloadHash('Add oat milk', voicePressContext({ windowsOrigin: widget })))
        .toBe(voicePressPayloadHash('Add oat milk', { windowsOrigin: widget }));
      expect(voicePressPayloadHash('Add oat milk', voicePressContext({ windowsOrigin, mailSelection: { ...mailSelection, revision: 'r2' } })))
        .not.toBe(voicePressPayloadHash('Add oat milk', sent));
    });
  });

  describe('the stop in view when a typed press was accepted', () => {
    const stopOn = (context: WorkContext, owner: string, motionId: string) =>
      context.recordScrollStop(owner, { motion: { workspaceSessionId: 'ws-1', tabId: 'web-1', motionId }, stopId: `stop-${motionId}` });
    // The order a transport follows: take the view first, save, and bind it only when this attempt stored the message.
    const attempt = async (context: WorkContext, store: Pick<ConversationStore, 'addMessage'>, voice: VoicePress) => {
      const view = context.acceptRequest(voice.owner);
      const saved = await saveVoicePress(store, voice);
      return { saved, pin: saved.status === 'stored' ? context.noteRequest(voice.owner, saved.message.id, view) : undefined };
    };
    const meant = (context: WorkContext, owner: string, messageId: string, mayStopItself = false) => {
      const requested = context.stopForRequest(owner, messageId, { mayStopItself });
      return requested.kind === 'stop' ? requested.entry.stopId : requested.kind;
    };

    it('keeps the stop that was in view, or that there was none, while the write is held, for the attempt that stored the press only', async () => {
      const { store } = memoryStore();
      const context = new WorkContext();
      const released = Promise.withResolvers<void>();
      const entered = Promise.withResolvers<void>();
      const held: Pick<ConversationStore, 'addMessage'> = {
        addMessage: async input => { entered.resolve(); await released.promise; return store.addMessage(input); },
      };
      stopOn(context, OWNER, 'm1');
      const storing = attempt(context, held, press());
      await entered.promise;
      stopOn(context, OWNER, 'm2');
      released.resolve();
      expect(await storing).toMatchObject({ saved: { status: 'stored', message: { id: '1' } }, pin: 'pinned' });
      expect(meant(context, OWNER, '1')).toBe('stop-m1');
      expect(meant(context, OWNER, '1', true)).toBe('moved');

      // A reconnect, another replica, a changed payload and a refused join stored nothing, so none of them binds or moves anything.
      expect((await attempt(context, store, press({ id: PRESS_ID.toUpperCase() }))).pin).toBeUndefined();
      expect(await attempt(context, store, press({ text: 'Add soy milk' }))).toMatchObject({ saved: { status: 'conflict' } });
      expect(await attempt(context, store, press({ id: CORRECTION_ID, joins: '9' }))).toMatchObject({ saved: { status: 'join_refused' } });
      expect(meant(context, OWNER, '1')).toBe('stop-m1');

      // No stop was in view for this owner when the press arrived: the stop that lands while it is saved is not taken for it.
      const quiet = Promise.withResolvers<void>();
      const reached = Promise.withResolvers<void>();
      const slow: Pick<ConversationStore, 'addMessage'> = {
        addMessage: async input => { reached.resolve(); await quiet.promise; return store.addMessage(input); },
      };
      const other = attempt(context, slow, press({ owner: OTHER_OWNER }));
      await reached.promise;
      stopOn(context, OTHER_OWNER, 'm3');
      quiet.resolve();
      const stored = await other;
      expect(stored).toMatchObject({ saved: { status: 'stored' }, pin: 'pinned' });
      if (stored.saved.status !== 'stored') throw new Error('expected a stored press');
      expect(meant(context, OTHER_OWNER, stored.saved.message.id)).toBe('none');
      expect(meant(context, OTHER_OWNER, stored.saved.message.id, true)).toBe('none');
      // One owner's stop is never another owner's: the first owner's message still means its own stop.
      expect(meant(context, OWNER, '1')).toBe('stop-m1');
    });
  });
});

describe('the stored evidence read for one press', () => {
  const read = async (row: Record<string, unknown> | undefined) => {
    const seen = { command: '', inputs: {} as Record<string, unknown> };
    const request = {
      input: (name: string, _type: unknown, value: unknown) => { seen.inputs[name] = value; return request; },
      query: async (command: string) => { seen.command = command; return { recordset: row ? [row] : [] }; },
    };
    const evidence = await readSubmissionEvidence({ request: () => request } as unknown as sql.ConnectionPool, OWNER, PRESS_ID);
    return { evidence, ...seen };
  };
  const stored = { kind: 'voice', sessionId: '9', channel: 'voice', messageId: '4', turnId: '4' };

  it('reports a recorded non-dispatch and a stored answer only when the rows hold them, and never "sent" for their absence', async () => {
    expect((await read({ ...stored, undispatched: false, answerMessageId: null })).evidence).toEqual(stored);
    expect((await read({ ...stored, undispatched: true, answerMessageId: '6' })).evidence)
      .toEqual({ ...stored, undispatched: true, answerMessageId: '6' });
    expect((await read(undefined)).evidence).toBeNull();
  });

  it('asks for the owner\'s own receipt by ID, never in a test conversation, and never selects the hash or the words', async () => {
    const { command, inputs } = await read(stored);
    expect(command).toContain('r.owner_object_id = @owner AND r.submission_id = @id');
    expect(command).toContain('NOT EXISTS (SELECT 1 FROM dbo.session_runtime_tests');
    expect(command).not.toMatch(/payload_hash|m\.text/u);
    // A Voice correction has no answer of its own, and a Chat answer is found by its stored link to the turn and never by its words.
    expect(command).toContain("r.kind = N'voice' AND r.turn_message_id = r.message_id");
    expect(command).toContain("JSON_VALUE(m.metadata, N'$.replyToTurnId') = CONVERT(nvarchar(20), r.turn_message_id)");
    expect(inputs).toEqual({ owner: OWNER, id: PRESS_ID, answerPrefix: typedAnswerSourceItemId('') });
  });
});
