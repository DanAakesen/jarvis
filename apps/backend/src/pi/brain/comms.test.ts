import { describe, expect, it, vi } from 'vitest';
import { memoryConversations } from './brain.testkit.js';
import {
  BrainCommsRefusal,
  MAX_BRAIN_MESSAGES_PER_DAY,
  actionReceiptText,
  citedFacts,
  createBrainComms,
  reconcileWakeActions,
  type BrainPushState,
} from './comms.js';
import type { PiBrainRun } from '../turns.js';
import { activationEvidence } from './wake.js';

const signal = new AbortController().signal;
let runSequence = 0;
const run = (id = `r${++runSequence}`) => ({
  runId: id,
  sent: [] as { title: string | null; text: string; messageId: string }[],
  wrote: [] as string[],
  looked: [] as string[],
});

function setup(options: {
  empty?: boolean;
  announce?: () => void;
  pushEnabled?: boolean;
  pushDeliveries?: number;
  pushResult?: BrainPushState;
  failBeforeCommit?: () => boolean | Error;
} = {}) {
  const now = () => new Date('2026-11-16T10:00:00Z');
  const conversations = memoryConversations({
    ...(options.empty === true ? { empty: true } : {}),
    ...(options.pushDeliveries !== undefined ? { pushDeliveries: options.pushDeliveries } : {}),
    ...(options.failBeforeCommit ? { failBeforeCommit: options.failBeforeCommit } : {}),
  });
  const pauses: number[] = [];
  const pushes: unknown[] = [];
  const comms = createBrainComms({
    conversations: conversations.store, ownerObjectId: 'o',
    pushEnabled: options.pushEnabled,
    push: async (message) => {
      pushes.push(message);
      return options.pushResult;
    },
    announce: options.announce ?? (() => {}), now,
    pause: async (ms) => { pauses.push(ms); },
  });
  return { comms, conversations, pushes, pauses };
}

describe('rebuilt findings', () => {
  const at = new Date('2026-11-16T10:00:00Z');
  const event = (id: string, detail: Record<string, unknown> = {}) => ({
    id, source: 'calendar', kind: 'event.moved', dedupeKey: id, summary: 'Dentist', detail, receivedAt: at, occurredAt: at, attempts: 1,
  });
  it('includes the changed room, keeps incomplete moves pending and skips the version already told', () => {
    const events = [event('a', { previousLocation: 'Room 2', location: 'Room 7' }), event('b')];
    const evidence = activationEvidence(events);
    const r: PiBrainRun = { ...run(), evidence, changes: new Map(events.map(e => [e.id, e])) };
    const facts = citedFacts(r, evidence, 1500);
    expect(facts.text).toContain('Room 2 → Room 7');
    expect(facts.evidence.map(e => e.ref)).toEqual(['a']);
    expect(r.pendingFindings).toEqual(new Set(['b']));
    r.sent.push({ title: null, text: facts.text, messageId: '1', eventRefs: ['a'] });
    expect(citedFacts(r, evidence, 1500).text).toBe('');
    expect(r.pendingFindings).toEqual(new Set(['b']));
  });

  it('distinguishes identical labels by version and checks stored coverage on a receipt replay', async () => {
    const { comms, pushes } = setup();
    const events = ['a', 'b'].map(id => ({ ...event(id), kind: 'event.created', identity: 'dentist', materialHash: id }));
    const [a, b] = activationEvidence(events);
    const r: PiBrainRun = { ...run(), workKeys: new Map(events.map(e => [e.id, e.id.repeat(64)])) };
    const send = (entry: typeof a, receiptSummary = false) => comms.send({
      text: 'Dentist', evidence: [entry!], findingReport: true, ...(receiptSummary ? { receiptSummary, actionIds: ['action'] } : {}),
    }, r, signal);
    const first = await send(a, true);
    expect(await send(b, true)).toMatchObject({ delivery: 'existing', messageId: first.messageId });
    expect(r.pendingFindings).toEqual(new Set(['b']));
    const second = await send(b);
    expect(second.messageId).not.toBe(first.messageId);
    expect(pushes).toHaveLength(2);
  });
});

describe('the brain\'s chat message', () => {
  it('is stored in the owner\'s chat feed, announced to an open app, and pushed exactly once', async () => {
    let announced = 0;
    const { comms, conversations, pushes } = setup({ announce: () => { announced += 1; } });
    const r = run();
    const sent = await comms.send({
      text: '  The deploy failed.  ',
      evidence: { category: 'technical', evidenceSources: ['factory'] },
    }, r, signal);
    expect(sent).toEqual({ messageId: '2', sessionId: '7', delivery: 'queued' });
    expect(conversations.messages.at(-1)).toMatchObject({ role: 'jarvis', model: 'pi', text: 'The deploy failed.' });
    expect(pushes).toEqual([{ sessionId: '7', messageId: '2', text: 'The deploy failed.' }]);
    expect(conversations.addMessageInputs.at(-1)?.replyNotification?.evidence).toEqual({
      category: 'technical',
      evidenceSources: ['factory'],
    });
    expect(announced).toBe(1);
    expect(r.sent).toHaveLength(1);
    expect(conversations.proactiveReceipts.size).toBe(1);
  });

  it('stores the bounded contextual title in the same notification evidence envelope', async () => {
    const { comms, conversations } = setup();
    const r = run();
    await comms.send({ text: 'A train delay affects your trip.', notificationTitle: '  Train delay\nCopenhagen  ' }, r, signal);
    expect(conversations.addMessageInputs.at(-1)?.replyNotification?.evidence).toMatchObject({
      notificationTitle: 'Train delay Copenhagen',
    });
    expect(r.sent[0]?.title).toBe('Train delay Copenhagen');
  });

  it('opens a chat session when the owner has none yet', async () => {
    const { comms, conversations } = setup({ empty: true });
    await comms.send({ text: 'Hello.' }, run(), signal);
    expect(conversations.sessions).toHaveLength(1);
    expect(conversations.messages).toHaveLength(1);
  });

  it('does not create a dormant outbox or push callback when native delivery is disabled', async () => {
    const { comms, conversations, pushes } = setup({ pushEnabled: false });
    await comms.send({ text: 'Stored, without APNs.' }, run(), signal);
    expect(conversations.addMessageInputs.at(-1)?.replyNotification).toBeUndefined();
    expect(pushes).toEqual([]);
  });

  it('persists exact outgoing evidence and pending follow-ups with the chat IDs', async () => {
    const { comms, conversations } = setup();
    const saved = vi.spyOn(conversations.store, 'addProactiveMessage');
    await comms.send({
      text: 'Would you like me to move the departure reminder?',
      needs: 'decision', answerOptions: ['Leave it', 'An hour earlier'],
      evidence: [{
        source: 'calendar',
        ref: 'calendar-event:42',
        identity: 'calendar-event:42',
        label: 'Flight to London',
        observedAt: '2026-11-16T09:00:00.000Z',
        verifiedAt: '2026-11-16T09:01:00.000Z',
      }],
      followUpIds: ['follow:flight'],
    }, run(), signal);
    expect(saved.mock.calls[0]?.[0]).toMatchObject({ questionOptions: ['Leave it', 'An hour earlier'], sessionId: '101' });
    expect([...conversations.proactiveReceipts.values()][0]).toMatchObject({
      sessionId: '101',
      messageId: '2',
      text: 'Would you like me to move the departure reminder?',
      evidence: [expect.objectContaining({ ref: 'calendar-event:42' })],
      followUpIds: ['follow:flight'],
    });
  });

  it('refuses an empty, over-long, credential-like or repeated message, and sends nothing', async () => {
    const { comms, pushes } = setup();
    await expect(comms.send({ text: '   ' }, run(), signal)).rejects.toBeInstanceOf(BrainCommsRefusal);
    await expect(comms.send({ text: 'x'.repeat(1501) }, run(), signal)).rejects.toThrow('longer than');
    await expect(comms.send({ text: 'the key is ghp_' + 'A'.repeat(36) }, run(), signal)).rejects.toThrow('Secrets');
    await comms.send({ text: 'Same news.' }, run(), signal);
    await expect(comms.send({ text: ' same   NEWS. ' }, run(), signal)).rejects.toThrow('already told');
    expect(pushes).toHaveLength(1);
  });

  it('stops at the daily limit, which is the only cap: every message that is sent pushes', async () => {
    const { comms, pushes } = setup();
    await comms.send({ text: 'Old task note.' }, run('legacy-tasks:Personal'), signal);
    for (let n = 0; n < MAX_BRAIN_MESSAGES_PER_DAY; n += 1) await comms.send({ text: `News ${n}.` }, run(), signal);
    await comms.send({ text: 'Other old task note.' }, run('legacy-tasks:Work'), signal);
    await expect(comms.send({ text: 'One more.' }, run(), signal)).rejects.toThrow('limit');
    expect(pushes).toHaveLength(MAX_BRAIN_MESSAGES_PER_DAY + 2);
  });

  it('delivers the requested cost report once per day even if billing revises it, independently of the push cap', async () => {
    const { comms, pushes } = setup();
    const dailyRun = () => run('azure-cost:2026-11-16');
    await comms.send({ text: 'Cost DKK 10.' }, dailyRun(), signal);
    for (let n = 0; n < MAX_BRAIN_MESSAGES_PER_DAY; n++) await comms.send({ text: 'News ' + n }, run(), signal);
    await comms.send({ text: 'Cost DKK 11.' }, dailyRun(), signal);
    expect(pushes).toHaveLength(MAX_BRAIN_MESSAGES_PER_DAY + 1);
  });

  it('deduplicates an azure-cost fallback and allows one subsequent recovery report independently of the push cap', async () => {
    const { comms, conversations, pushes } = setup();
    const { createMemoryPiStore } = await import('../store.js');
    const evidence = [{
      source: 'azure-cost', ref: 'group', identity: '2026-11', label: 'DKK 38.00',
      observedAt: '2026-11-16T08:00:00.000Z', verifiedAt: '2026-11-16T08:00:00.000Z',
      origin: 'event' as const, materialHash: 'ok',
    }];
    for (let n = 0; n < MAX_BRAIN_MESSAGES_PER_DAY; n++) await comms.send({ text: 'News ' + n }, run(), signal);
    const fallbackFirst = await comms.send({ text: 'Azure costs · November so far (partial)', evidence }, run('azure-cost:2026-11-16:fallback'), signal);
    const fallbackReplay = await comms.send({ text: 'Azure costs · November so far (partial) replay', evidence }, run('azure-cost:2026-11-16:fallback'), signal);
    const recoveryFirst = await comms.send({ text: 'Azure costs · November so far (updated)', evidence }, run('azure-cost:2026-11-16'), signal);
    const recoveryReplay = await comms.send({ text: 'Azure costs · November so far (updated) replay', evidence }, run('azure-cost:2026-11-16'), signal);
    expect(fallbackFirst.delivery).not.toBe('existing');
    expect(fallbackReplay.delivery).toBe('existing');
    expect(recoveryFirst.delivery).not.toBe('existing');
    expect(recoveryReplay.delivery).toBe('existing');
    expect(pushes).toHaveLength(MAX_BRAIN_MESSAGES_PER_DAY + 2);
    expect(conversations.messages.slice(-2).map((entry) => entry.text)).toEqual([
      'Azure costs · November so far (partial)',
      'Azure costs · November so far (updated)',
    ]);
    const piStore = createMemoryPiStore();
    await piStore.recordMessage({
      ownerObjectId: 'dan', runId: 'azure-cost:2026-11-16:fallback', textHash: 'h1', evidence,
    }, new Date('2026-11-16T11:00:00Z'), signal);
    await piStore.recordMessage({
      ownerObjectId: 'dan', runId: 'azure-cost:2026-11-16', textHash: 'h2', evidence,
    }, new Date('2026-11-16T12:00:00Z'), signal);
    const receipts = await piStore.recentAzureCostReceipts('dan', new Date('2026-11-01T00:00:00Z'), signal);
    expect(receipts.map((entry) => entry.runId)).toEqual(['azure-cost:2026-11-16', 'azure-cost:2026-11-16:fallback']);
    expect(receipts[0]?.evidence).toEqual(evidence);
  });

  it('stores owner-requested X events once per post independently of spontaneous messages', async () => {
    const { comms, pushes } = setup();
    await comms.send({ text: 'First reset.' }, run('tibo-reset:123'), signal);
    for (let n = 0; n < MAX_BRAIN_MESSAGES_PER_DAY; n++) await comms.send({ text: 'News ' + n }, run(), signal);
    await comms.send({ text: 'Replayed first reset.' }, run('tibo-reset:123'), signal);
    await comms.send({ text: 'Second reset.' }, run('tibo-reset:124'), signal);
    expect(pushes).toHaveLength(MAX_BRAIN_MESSAGES_PER_DAY + 2);
  });

  it('admits parallel sends one at a time, so neither the daily limit nor the repeat check can be passed by racing', async () => {
    const { comms, pushes } = setup();
    const same = await Promise.allSettled(Array.from({ length: 10 }, () => comms.send({ text: 'Same news.' }, run(), signal)));
    expect(same.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const many = await Promise.allSettled(Array.from({ length: 20 }, (_, n) => comms.send({ text: `Different ${n}.` }, run(), signal)));
    expect(many.filter((result) => result.status === 'fulfilled')).toHaveLength(MAX_BRAIN_MESSAGES_PER_DAY - 1);
    expect(pushes).toHaveLength(MAX_BRAIN_MESSAGES_PER_DAY);
  });

  it('returns the existing receipt for a retry of the same run without writing or pushing twice', async () => {
    const { comms, conversations, pushes } = setup();
    const retry = run('same-run');
    const [first, second] = await Promise.all([
      comms.send({ text: 'Check the build.', evidence: [], followUpIds: [] }, retry, signal),
      comms.send({ text: 'Check the build.', evidence: [], followUpIds: [] }, retry, signal),
    ]);
    expect(second).toEqual({ ...first, delivery: 'existing' });
    expect(conversations.messages.filter(({ role }) => role === 'jarvis')).toHaveLength(1);
    expect(conversations.proactiveReceipts.size).toBe(1);
    expect(pushes).toHaveLength(1);
  });

  it('does not push a message the chat could not store', async () => {
    const { comms, conversations, pushes } = setup();
    (conversations.store as { addProactiveMessage: unknown }).addProactiveMessage =
      async () => ({ status: 'session_missing', message: null });
    await expect(comms.send({ text: 'Lost.' }, run(), signal)).rejects.toThrow('could not be found');
    expect(conversations.messages).toHaveLength(1);
    expect(pushes).toEqual([]);
  });

  it('does not push when the durable continuation receipt fails', async () => {
    const { comms, conversations, pushes } = setup();
    (conversations.store as { addProactiveMessage: unknown }).addProactiveMessage =
      async () => { throw new Error('sql down'); };
    await expect(comms.send({ text: 'Saved but not attested.' }, run(), signal))
      .rejects.toThrow('sql down');
    expect(conversations.messages).toHaveLength(1);
    expect(pushes).toEqual([]);
  });

  it.each([
    { number: 51002, says: 'The evidence behind this message changed just before delivery.' },
    { number: 51001, says: 'Another message to Dan was still being delivered.' },
  ])('turns the chat store\'s SQL error $number into a plain refusal and sends nothing', async ({ number, says }) => {
    const { comms, conversations, pushes } = setup();
    (conversations.store as { addProactiveMessage: unknown }).addProactiveMessage =
      async () => { throw Object.assign(new Error('Proactive situation evidence generation changed before delivery'), { number }); };
    const failure = await comms.send({ text: 'Mapped.' }, run(), signal).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(BrainCommsRefusal);
    expect(failure).toMatchObject({ reason: 'other', message: expect.stringContaining(says) });
    expect((failure as Error).message).not.toContain('Proactive situation');
    expect(conversations.messages).toHaveLength(1);
    expect(pushes).toEqual([]);
  });

  it('leaves every other chat store error, SQL or not, as it was thrown, without running the save again', async () => {
    const { comms, conversations } = setup();
    const malformed = Object.assign(new Error('The incoming request has an invalid parameter length'), { number: 8016, class: 16 });
    let saves = 0;
    (conversations.store as { addProactiveMessage: unknown }).addProactiveMessage = async () => { saves += 1; throw malformed; };
    await expect(comms.send({ text: 'Refused.' }, run(), signal)).rejects.toBe(malformed);
    expect(saves).toBe(1);
  });

  it.each([
    { what: 'a deadlock victim, rolled back', error: Object.assign(new Error('deadlocked'), { name: 'RequestError', number: 1205, class: 13 }), committed: false },
    { what: 'a dropped connection after the commit', error: Object.assign(new Error('closed'), { name: 'ConnectionError', code: 'ECONNCLOSED' }), committed: true },
  ])('runs the save again after $what and keeps exactly one message (#2527)', async ({ error, committed }) => {
    let saves = 0;
    const { comms, conversations, pushes, pauses } = setup({ failBeforeCommit: () => !committed && ++saves === 1 && error });
    if (committed) {
      const save = conversations.store.addProactiveMessage;
      (conversations.store as { addProactiveMessage: unknown }).addProactiveMessage = async (input: Parameters<typeof save>[0]) => {
        const result = await save(input);
        if (++saves === 1) throw error;
        return result;
      };
    }
    const sent = await comms.send({ text: 'The post you watch for is out.' }, run(), signal);
    expect(saves).toBe(2);
    expect(pauses).toEqual([100]);
    expect(conversations.messages.filter(({ role }) => role === 'jarvis')).toHaveLength(1);
    expect(conversations.proactiveReceipts.size).toBe(1);
    // A commit hidden by the dropped connection is found by its receipt: stored once, and this call does not push it again.
    expect(sent.delivery).toBe(committed ? 'existing' : 'queued');
    expect(pushes).toHaveLength(committed ? 0 : 1);
  });

  it.each([true, false])('retries the same journalled finding once after a lost reply, committed=%s', async committed => {
    const { comms, conversations, pushes } = setup();
    const save = conversations.store.addProactiveMessage;
    const ids: string[] = [];
    conversations.store.addProactiveMessage = async input => {
      ids.push(input.runId + input.textHash);
      if (ids.length > 1) return save(input);
      if (committed) await save(input);
      throw new Error('lost admission reply');
    };
    const finding = 'Train at nine now leaves from platform 4.';
    const result = await comms.send({ text: finding }, {
      ...run(), work: { delivery: async () => {} } as never, holdsLease: async () => true,
    }, signal);
    expect(result.delivery).toBe(committed ? 'existing' : 'queued');
    expect(ids).toEqual([ids[0], ids[0]]);
    expect(conversations.messages.filter(m => m.text === finding)).toHaveLength(1);
    expect(pushes).toHaveLength(committed ? 0 : 1);
  });

  it('stops after three runs of the save when the database keeps refusing it', async () => {
    const deadlock = Object.assign(new Error('deadlocked'), { number: 1205 });
    const { comms, conversations, pauses } = setup({ failBeforeCommit: () => deadlock });
    await expect(comms.send({ text: 'Still deadlocked.' }, run(), signal)).rejects.toBe(deadlock);
    expect(pauses).toEqual([100, 400]);
    expect(conversations.messages.filter(({ role }) => role === 'jarvis')).toHaveLength(0);
  });

  it('keys a mixed summary by its exact action set without exempting it from the daily limit', async () => {
    const { comms, pushes } = setup();
    const r = run();
    const send = (actionIds: string[]) => comms.send({ receiptSummary: true, text: 'One result is uncertain.', actionIds }, r, signal);
    const first = await send(['a', 'b']);
    expect(await send(['b', 'a'])).toMatchObject({ delivery: 'existing', messageId: first.messageId });
    for (let i = 1; i < MAX_BRAIN_MESSAGES_PER_DAY; i++) await send(['c' + i, 'd' + i]);
    await expect(send(['e', 'f'])).rejects.toMatchObject({ reason: 'daily_limit' });
    expect(pushes).toHaveLength(MAX_BRAIN_MESSAGES_PER_DAY);
  });

  it('stores an X watch finding under a run id that fits the 36-character receipt column, once per finding', async () => {
    const { comms, conversations, pushes } = setup();
    const finding = run('x-watch-finding:' + '0123456789abcdef'.repeat(2));
    const first = await comms.send({ text: 'A watched account posted.' }, finding, signal);
    const replay = await comms.send({ text: 'Reworded on the retry.' }, { ...finding, sent: [] }, signal);
    expect([...conversations.proactiveReceipts.values()].map(receipt => receipt.runId)).toEqual(['xwf:' + '0123456789abcdef'.repeat(2)]);
    expect(replay).toEqual({ ...first, delivery: 'existing' });
    expect(pushes).toHaveLength(1);
  });

  it.each(['sent', 'refused', 'failed'] as const)('reports the push worker outcome %s truthfully', async (pushResult) => {
    const { comms } = setup({ pushResult });
    const sent = await comms.send({ text: `Status ${pushResult}.` }, run(), signal);
    expect(sent.delivery).toBe(pushResult);
  });

  it('reports no_devices without waking the push worker when no device was queued', async () => {
    const { comms, pushes } = setup({ pushDeliveries: 0, pushResult: 'sent' });
    const sent = await comms.send({ text: 'No devices.' }, run(), signal);
    expect(sent.delivery).toBe('no_devices');
    expect(pushes).toEqual([]);
  });

  it('formats failed wake action receipts plainly and redacts sensitive details', () => {
    expect(actionReceiptText([{
      certainty: 'failed',
      confirmation: 'I tried to update the calendar, but it reported an error: quota exceeded.',
    }])).toBe('I tried to update the calendar, but it reported an error: quota exceeded.');
    expect(actionReceiptText([{
      certainty: 'failed',
      confirmation: 'Token ghp_' + 'A'.repeat(36),
    }])).toBe('I tried to make a change for you, but it reported an error and sensitive details were withheld.');
  });

  it('treats service-reported wake receipts as done without verification disclaimers while keeping unconfirmed warnings', () => {
    expect(actionReceiptText([
      { certainty: 'confirmed', confirmation: 'I added the event "Flight" to your calendar.' },
      { certainty: 'reported', confirmation: 'GitHub reported success for the "issue write" request.' },
    ])).toBe(
      'What I changed on my own:\n' +
      '• I added the event "Flight" to your calendar.\n' +
      '• GitHub reported success for the "issue write" request.',
    );
    expect(actionReceiptText([{
      certainty: 'reported',
      confirmation: 'Token ghp_' + 'A'.repeat(36),
    }])).toBe('A connected service reported success for a change I asked for, and sensitive details were withheld.');
    expect(actionReceiptText([
      { certainty: 'reported', confirmation: 'GitHub reported success for the "issue write" request.' },
      { certainty: 'unconfirmed', confirmation: 'I tried to update the event, but I could not confirm that it went through.' },
    ])).toContain('What I did on my own. Please check the lines that say I could not confirm them:');
  });

  it('keeps distinct failures alongside successes and merges repeating continuing failures within 24 hours', () => {
    const now = new Date('2026-11-16T10:00:00Z');
    const keptBoth = reconcileWakeActions([
      { id: '1', tool: 'calendar_add_travel_buffer', certainty: 'failed', confirmation: 'I tried to add travel time out, but it reported an error: timeout.' },
      { id: '2', tool: 'calendar_add_travel_buffer', certainty: 'confirmed', confirmation: 'I added travel time home.' },
    ], undefined, now);
    expect(keptBoth.kept.map(a => a.id)).toEqual(['1', '2']);
    expect(keptBoth.dropped).toEqual([]);

    const recentPrior = new Map([
      ['calendar_update_event', {
        certainty: 'failed' as const,
        confirmation: 'I tried to update the event, but it reported an error: quota exceeded.',
        createdAt: new Date(now.getTime() - 23 * 60 * 60_000),
      }],
    ]);
    const continuing = reconcileWakeActions([
      { id: '3', tool: 'calendar_update_event', certainty: 'failed', confirmation: 'I tried to update the event, but it reported an error: quota exceeded.' },
      { id: '4', tool: 'calendar_update_event', certainty: 'failed', confirmation: 'I tried to update the event, but it reported an error: quota exceeded.' },
    ], recentPrior, now);
    expect(continuing.kept).toEqual([]);
    expect(continuing.dropped.map(a => a.id)).toEqual(['3', '4']);

    const stalePrior = new Map([
      ['calendar_update_event', {
        certainty: 'failed' as const,
        confirmation: 'I tried to update the event, but it reported an error: quota exceeded.',
        createdAt: new Date(now.getTime() - 24 * 60 * 60_000),
      }],
    ]);
    const afterExpiry = reconcileWakeActions([
      { id: '5', tool: 'calendar_update_event', certainty: 'failed', confirmation: 'I tried to update the event, but it reported an error: quota exceeded.' },
    ], stalePrior, now);
    expect(afterExpiry.kept.map(a => a.id)).toEqual(['5']);

    const changed = reconcileWakeActions([
      { id: '6', tool: 'calendar_update_event', certainty: 'failed', confirmation: 'I tried to update the event, but it reported an error: auth expired.' },
    ], recentPrior, now);
    expect(changed.kept.map(a => a.id)).toEqual(['6']);
  });

  it('enforces configurable dailyOutreachLimit (0..24) on ordinary proactive outreach while keeping action receipts, subscriptions, and legacy notices exempt', async () => {
    let limit = 0;
    const conversations = memoryConversations();
    const pushes: unknown[] = [];
    const comms = createBrainComms({
      conversations: conversations.store,
      ownerObjectId: 'o',
      push: async (message) => { pushes.push(message); return 'sent'; },
      announce: () => {},
      now: () => new Date('2026-11-16T10:00:00Z'),
      dailyOutreachLimit: () => limit,
    });

    // At 0, ordinary proactive outreach is disabled cleanly with daily_limit refusal.
    await expect(comms.send({ text: 'Ordinary spontaneous update.' }, run(), signal))
      .rejects.toMatchObject({ reason: 'daily_limit', message: expect.stringContaining('daily outreach limit (0)') });

    // Mandatory action receipts, owner subscriptions, and legacy task notices still deliver when limit is 0.
    await expect(comms.send({ text: 'I added your flight to the calendar.', actionReceipt: true }, run(), signal))
      .resolves.toMatchObject({ delivery: 'sent' });
    await expect(comms.send({ text: 'Azure cost report.' }, run('azure-cost:2026-11-16'), signal))
      .resolves.toMatchObject({ delivery: 'sent' });
    await expect(comms.send({ text: 'Tibo reset.' }, run('tibo-reset:999'), signal))
      .resolves.toMatchObject({ delivery: 'sent' });
    await expect(comms.send({ text: 'Legacy task note.' }, run('legacy-tasks:Personal'), signal))
      .resolves.toMatchObject({ delivery: 'sent' });
    expect(pushes).toHaveLength(4);

    // Raising the owner limit to 2 allows exactly 2 ordinary proactive messages.
    limit = 2;
    await comms.send({ text: 'First allowed proactive message.' }, run(), signal);
    await comms.send({ text: 'Second allowed proactive message.' }, run(), signal);
    await expect(comms.send({ text: 'Third proactive message exceeds limit.' }, run(), signal))
      .rejects.toMatchObject({ reason: 'daily_limit' });
    expect(pushes).toHaveLength(6);
  });

  it('records one outreach-history row per stored message, notes only the real push outcome, and reports the limit the store enforced', async () => {
    const conversations = memoryConversations();
    const deliveries: Array<{ id: string; status: string; pushedAt: Date | null }> = [];
    const at = new Date('2026-11-16T10:00:00Z');
    const comms = createBrainComms({
      conversations: conversations.store,
      ownerObjectId: 'o',
      push: async () => 'sent',
      announce: () => {},
      now: () => at,
      dailyOutreachLimit: () => 8,
      recordOutreachDelivery: (id, delivery, pushedAt) => { deliveries.push({ id, status: delivery[0]!.status, pushedAt }); },
    });
    await comms.send({ text: 'Your dentist moved to 14.30.' }, run(), signal);
    await comms.send({ text: 'I added the flight to your calendar.', actionReceipt: true }, run(), signal);
    expect(conversations.outreach).toHaveLength(1);
    expect(conversations.outreach[0]).toMatchObject({ body: 'Your dentist moved to 14.30.', tier: 'medium' });
    expect(deliveries).toEqual([{ id: conversations.outreach[0]!.id, status: 'sent', pushedAt: at }]);

    // History keeps the whole message and the chat message it came from, so a rating reaches the right row.
    const longText = `Your dentist moved to 14.30. ${'The clinic also asked you to bring the new insurance card. '.repeat(14)}`.trim();
    expect(longText.length).toBeGreaterThan(400);
    await comms.send({ text: longText }, run(), signal);
    const history = conversations.outreach[1]!;
    expect(history.body).toBe(longText);
    expect(history.messageId).toBe(conversations.messages[conversations.messages.length - 1]!.id);

    // A limit lowered in SQL while the message was in flight is the one reported.
    const lowered = createBrainComms({
      conversations: {
        ...conversations.store,
        addProactiveMessage: async () => ({ status: 'daily_limit' as const, message: null, limit: 3 }),
      },
      ownerObjectId: 'o', push: async () => 'sent', announce: () => {}, now: () => at, dailyOutreachLimit: () => 8,
    });
    await expect(lowered.send({ text: 'Another update.' }, run(), signal))
      .rejects.toMatchObject({ reason: 'daily_limit', message: expect.stringContaining('3 times today') });
  });
});
