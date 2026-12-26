import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { ConversationStore, ProactiveOutreachHistoryEntry } from '../core/conversation-store.js';
import type { PiActionReceipt, PiActionReceiptStore } from './pi-action-receipts.js';

export type PiActionReceiptConversations = Pick<ConversationStore, 'createSession'> & {
  addProactiveMessage: NonNullable<ConversationStore['addProactiveMessage']>;
};
type Conversations = PiActionReceiptConversations;

/** One store pair over shared data. `open` is a new service view over that data, like a restarted process. */
export interface PiActionReceiptContractWorld {
  open(): { readonly receipts: PiActionReceiptStore; readonly conversations: Conversations };
}

const minutes = (count: number) => count * 60_000;

/**
 * The contract between the receipt store and the conversation store that delivers a receipt: the same cases run against the memory
 * pair (unit tests) and SQL Server (integration test), so the brain's recovery logic is tested against what SQL really does.
 */
export function describePiActionReceiptContract(
  name: string,
  create: (owner: string) => PiActionReceiptContractWorld | Promise<PiActionReceiptContractWorld>,
): void {
  async function start() {
    const owner = randomUUID();
    const world = await create(owner);
    const { receipts, conversations } = world.open();
    const session = await conversations.createSession({ channel: 'chat', language: 'en', ownerObjectId: owner });
    const action = (runId: string, label: string): PiActionReceipt => ({
      id: randomUUID(), runId, tool: 'calendar_add_travel_buffer', certainty: 'confirmed', confirmation: `Added synthetic block ${label}.`,
    });
    const deliver = (store: Conversations, input: {
      runId: string; hash?: string; actionReceipts?: { actionIds: string[]; claimToken?: string }; replyNotification?: boolean;
      actionReceipt?: boolean; maxMessages?: number; outreachHistory?: ProactiveOutreachHistoryEntry;
    }) => {
      const at = new Date();
      return store.addProactiveMessage({
        sessionId: session.id, text: 'Synthetic action notice', model: 'pi', language: 'en', ownerObjectId: owner,
        runId: input.runId, textHash: input.hash ?? randomUUID().replaceAll('-', '').padEnd(64, '0'), evidence: [], followUpIds: [],
        ...(input.actionReceipts ? { actionReceipts: input.actionReceipts } : {}),
        ...(input.replyNotification ? { replyNotification: { ownerObjectId: owner } } : {}),
        ...(input.actionReceipt ? { actionReceipt: true } : {}),
        ...(input.outreachHistory ? { outreachHistory: input.outreachHistory } : {}),
        at, dayStart: new Date(at.getTime() - 86_400_000), maxMessages: input.maxMessages ?? 100,
      });
    };
    const claim = (store: PiActionReceiptStore, at = new Date(), token = randomUUID(), leaseMs = minutes(1)) =>
      store.claimReady(owner, at, token, new Date(at.getTime() + leaseMs));
    return { owner, world, receipts, conversations, action, deliver, claim };
  }
  const ids = (group: { actions: readonly PiActionReceipt[] } | null) => (group?.actions ?? []).map(action => action.id).sort();

  describe(`PI action receipt delivery contract: ${name}`, () => {
    it('returns lowercase ids for a group that is ready, or old enough that its wake clearly died', async () => {
      const t = await start();
      expect(await t.claim(t.receipts)).toBeNull();
      const runId = randomUUID();
      const first = t.action(runId, 'one');
      const second = t.action(runId, 'two');
      await t.receipts.record({ ...first, id: first.id.toUpperCase(), runId: runId.toUpperCase() });
      await t.receipts.record(second);
      await t.receipts.record(second);
      expect(await t.claim(t.receipts)).toBeNull();
      const claimed = await t.claim(t.receipts, new Date(Date.now() + minutes(7)));
      expect(claimed).toMatchObject({ runId });
      expect(ids(claimed)).toEqual([first.id, second.id].sort());
      expect(claimed!.actions.every(action => action.runId === runId && action.id === action.id.toLowerCase())).toBe(true);
      expect(claimed!.actions.find(action => action.id === first.id)).toEqual(first);
    });

    it('matches a removed task across item numbers only after confirmation', async () => {
      const t = await start();
      const item = { ...t.action(randomUUID(), 'task'), tool: 'vault_task_create', jobKey: 'a'.repeat(64), taskDigest: 'b'.repeat(64) };
      await t.receipts.record({ ...item, certainty: 'unconfirmed' });
      const another = 'c'.repeat(64);
      expect(await t.receipts.wasTaskAdded!(another, item.taskDigest)).toBe(false);
      await t.receipts.settle(t.owner, item.id, item);
      expect(await t.receipts.wasTaskAdded!(another, item.taskDigest)).toBe(true);
      expect(await t.receipts.wasTaskAdded!(another)).toBe(false);
      expect(await t.receipts.wasTaskAdded!(item.jobKey)).toBe(true);
    });

    it('claims a ready group at once, and only one claimer gets it', async () => {
      const t = await start();
      const runId = randomUUID();
      const item = t.action(runId, 'ready');
      await t.receipts.record(item);
      await t.receipts.ready(t.owner, runId);
      const token = randomUUID();
      expect(await t.claim(t.receipts, new Date(), token)).toMatchObject({ runId, claimToken: token, actions: [item] });
      expect(await t.claim(t.receipts)).toBeNull();
    });

    it.each([true, false])('stores the message and covers the receipts in one write (reply notification: %s), and a retry adds nothing', async notify => {
      const t = await start();
      const runId = randomUUID();
      const item = t.action(runId, 'covered');
      await t.receipts.record(item);
      await t.receipts.ready(t.owner, runId);
      const token = randomUUID();
      expect(await t.claim(t.receipts, new Date(), token)).not.toBeNull();
      const hash = 'a'.repeat(64);
      const first = await t.deliver(t.conversations, { runId, hash, actionReceipts: { actionIds: [item.id], claimToken: token }, replyNotification: notify });
      expect(first.status).toBe('stored');
      expect(await t.claim(t.receipts, new Date(Date.now() + minutes(7)))).toBeNull();
      const retry = await t.deliver(t.conversations, { runId, hash, actionReceipts: { actionIds: [item.id], claimToken: token }, replyNotification: notify });
      expect(retry.status).toBe('existing');
      expect(retry.message?.id).toBe(first.message?.id);
    });

    it('refuses a claimed write from anyone but the lease holder, and stores nothing', async () => {
      const t = await start();
      const runId = randomUUID();
      const item = t.action(runId, 'leased');
      await t.receipts.record(item);
      await t.receipts.ready(t.owner, runId);
      const holder = randomUUID();
      expect(await t.claim(t.receipts, new Date(), holder)).not.toBeNull();
      const hash = 'b'.repeat(64);
      await expect(t.deliver(t.conversations, {
        runId, hash, actionReceipts: { actionIds: [item.id], claimToken: randomUUID() }, replyNotification: true,
      })).rejects.toMatchObject({ number: 51003 });
      // The refused write left no message behind, so the holder's own delivery is a new message and not an existing one.
      const delivered = await t.deliver(t.conversations, {
        runId, hash, actionReceipts: { actionIds: [item.id], claimToken: holder }, replyNotification: true,
      });
      expect(delivered.status).toBe('stored');
      expect(await t.claim(t.receipts, new Date(Date.now() + minutes(7)))).toBeNull();
    });

    it('covers only the listed pending receipts of the run when no claim is held, and ignores unknown ids', async () => {
      const t = await start();
      const runId = randomUUID();
      const otherRun = randomUUID();
      const listed = t.action(runId, 'listed');
      const unlisted = t.action(runId, 'unlisted');
      const elsewhere = t.action(otherRun, 'elsewhere');
      for (const item of [listed, unlisted, elsewhere]) await t.receipts.record(item);
      await t.receipts.ready(t.owner, runId);
      await t.receipts.ready(t.owner, otherRun);
      const stored = await t.deliver(t.conversations, { runId, actionReceipts: { actionIds: [listed.id, elsewhere.id, randomUUID()] } });
      expect(stored.status).toBe('stored');
      const later = new Date(Date.now() + minutes(7));
      const next = await t.claim(t.receipts, later);
      const rest = [next, await t.claim(t.receipts, later)];
      const remaining = rest.flatMap(group => ids(group)).sort();
      expect(remaining).toEqual([unlisted.id, elsewhere.id].sort());
      expect(await t.claim(t.receipts, later)).toBeNull();
    });

    it('lets a released or expired claim be recovered by a restarted service, and shuts out the old claimer', async () => {
      const t = await start();
      const runId = randomUUID();
      const item = t.action(runId, 'restart');
      await t.receipts.record(item);
      await t.receipts.ready(t.owner, runId);
      const first = randomUUID();
      const startedAt = new Date();
      expect(await t.claim(t.receipts, startedAt, first, minutes(1))).not.toBeNull();
      const restarted = t.world.open();
      expect(await t.claim(restarted.receipts, new Date(startedAt.getTime() + minutes(1) / 2))).toBeNull();
      const second = randomUUID();
      const recovered = await t.claim(restarted.receipts, new Date(startedAt.getTime() + minutes(2)), second, minutes(1));
      expect(recovered).toMatchObject({ runId, claimToken: second, actions: [item] });
      await expect(t.deliver(t.conversations, { runId, actionReceipts: { actionIds: [item.id], claimToken: first } }))
        .rejects.toMatchObject({ number: 51003 });
      const delivered = await t.deliver(restarted.conversations, { runId, actionReceipts: { actionIds: [item.id], claimToken: second } });
      expect(delivered.status).toBe('stored');
      await restarted.receipts.release(t.owner, runId, second);
      expect(await t.claim(restarted.receipts, new Date(startedAt.getTime() + minutes(9)))).toBeNull();

      const another = t.action(randomUUID(), 'released');
      await t.receipts.record(another);
      await t.receipts.ready(t.owner, another.runId);
      const held = randomUUID();
      expect(await t.claim(t.receipts, new Date(), held)).not.toBeNull();
      await t.receipts.release(t.owner, another.runId, held);
      expect(ids(await t.claim(restarted.receipts))).toEqual([another.id]);
    });

    it('writes a receipt ahead as unconfirmed, then settles it to what the result showed, and removes one that changed nothing', async () => {
      const t = await start();
      const runId = randomUUID();
      const ahead: PiActionReceipt = { ...t.action(runId, 'ahead'), certainty: 'unconfirmed', confirmation: 'I tried a change, but could not confirm it. Please check.' };
      const nothing = t.action(runId, 'nothing');
      await t.receipts.record(ahead);
      await t.receipts.record(nothing);
      await t.receipts.settle(t.owner, ahead.id.toUpperCase(), { certainty: 'confirmed', confirmation: 'Added settled block.' });
      await t.receipts.discard(t.owner, nothing.id.toUpperCase());
      await t.receipts.ready(t.owner, runId);
      const claimed = await t.claim(t.receipts);
      expect(claimed?.actions).toEqual([{ ...ahead, certainty: 'confirmed', confirmation: 'Added settled block.' }]);
    });

    it('leaves a receipt that a claim holds or a message covers as it is when it is settled or discarded late', async () => {
      const t = await start();
      const runId = randomUUID();
      const item = t.action(runId, 'held');
      await t.receipts.record(item);
      await t.receipts.ready(t.owner, runId);
      const token = randomUUID();
      const at = new Date();
      expect(await t.claim(t.receipts, at, token)).not.toBeNull();
      await t.receipts.discard(t.owner, item.id);
      const delivered = await t.deliver(t.conversations, { runId, actionReceipts: { actionIds: [item.id], claimToken: token } });
      expect(delivered.status).toBe('stored');
      await t.receipts.settle(t.owner, item.id, { certainty: 'unconfirmed', confirmation: 'Changed after delivery.' });
      await t.receipts.discard(t.owner, item.id);
      expect(await t.claim(t.receipts, new Date(at.getTime() + minutes(9)))).toBeNull();
    });

    it('counts a failed delivery, waits until the retry time, and stops offering a group that is given up', async () => {
      const t = await start();
      const runId = randomUUID();
      const item = t.action(runId, 'failing');
      await t.receipts.record(item);
      await t.receipts.ready(t.owner, runId);
      const at = new Date();
      const first = randomUUID();
      expect(await t.claim(t.receipts, at, first)).toMatchObject({ attempts: 0 });
      await t.receipts.release(t.owner, runId, first, { retryAt: new Date(at.getTime() + minutes(5)), abandon: false });
      expect(await t.claim(t.receipts, new Date(at.getTime() + minutes(1)))).toBeNull();
      const second = randomUUID();
      const retried = await t.claim(t.receipts, new Date(at.getTime() + minutes(6)), second);
      expect(retried).toMatchObject({ runId, attempts: 1 });
      expect(ids(retried)).toEqual([item.id]);
      await t.receipts.release(t.owner, runId, second, { retryAt: new Date(at.getTime() + minutes(9)), abandon: true });
      expect(await t.claim(t.receipts, new Date(at.getTime() + minutes(60)))).toBeNull();
    });

    it('does not count receipt messages toward the daily limit of proactive messages', async () => {
      const t = await start();
      for (let n = 0; n < 3; n += 1) {
        expect((await t.deliver(t.conversations, { runId: randomUUID(), actionReceipt: true, maxMessages: 1 })).status).toBe('stored');
      }
      expect((await t.deliver(t.conversations, { runId: randomUUID(), maxMessages: 1 })).status).toBe('stored');
      expect((await t.deliver(t.conversations, { runId: randomUUID(), maxMessages: 1 })).status).toBe('daily_limit');
    });

    it('adds one outreach-history row per stored message and none for a refused one', async () => {
      const t = await start();
      const history = { tier: 'medium' as const, title: 'Dentist moved', why: 'Sent by PI', category: 'status', eventIds: [] };
      const stored = await t.deliver(t.conversations, { runId: randomUUID(), maxMessages: 1, outreachHistory: history });
      expect(stored.status).toBe('stored');
      expect(stored.status === 'stored' ? typeof stored.outreachId : undefined).toBe('string');
      const refused = await t.deliver(t.conversations, { runId: randomUUID(), maxMessages: 1, outreachHistory: history });
      expect(refused).toMatchObject({ status: 'daily_limit', limit: 1 });
    });

    it('finds an earlier attempt at the same operation on an overlapping source, preferring a confirmed one', async () => {
      const t = await start();
      const operation = 'a'.repeat(64);
      const [source, other] = [randomUUID(), randomUUID()];
      const find = (sources: string[], except: string[] = [], key = operation) =>
        t.world.open().receipts.earlierAttempt!(t.owner, key, sources, except);
      const attempt: PiActionReceipt = { ...t.action(randomUUID(), 'attempt'), certainty: 'unconfirmed', operationKey: operation,
        sources: [source.toUpperCase(), randomUUID()] };
      await t.receipts.record(attempt);
      expect(await find([source])).toEqual({ certainty: 'unconfirmed', confirmation: attempt.confirmation });
      expect(await find([source], [attempt.id.toUpperCase()])).toBeUndefined();
      expect(await find([other])).toBeUndefined();
      expect(await find([source], [], 'b'.repeat(64))).toBeUndefined();

      // A delivered receipt still counts, and a confirmed one is preferred over a newer unconfirmed one.
      const confirmed: PiActionReceipt = { ...t.action(randomUUID(), 'confirmed'), operationKey: operation, sources: [source] };
      await t.receipts.record(confirmed);
      await t.deliver(t.conversations, { runId: confirmed.runId, actionReceipts: { actionIds: [confirmed.id] } });
      await t.receipts.record({ ...attempt, id: randomUUID() });
      expect(await find([other, source])).toEqual({ certainty: 'confirmed', confirmation: confirmed.confirmation });

      const failed: PiActionReceipt = { ...t.action(randomUUID(), 'failed'), certainty: 'failed', operationKey: 'c'.repeat(64),
        sources: [source] };
      await t.receipts.record(failed);
      expect(await find([source], [], 'c'.repeat(64))).toBeUndefined();
    });

    it('checks and writes in one step, so of two writers of the same effect only one is let through', async () => {
      const t = await start();
      const source = randomUUID();
      const operation = 'd'.repeat(64);
      const attempt = (key: string, sources: string[] = [source], runId: string = randomUUID()): PiActionReceipt =>
        ({ ...t.action(runId, 'atomic'), certainty: 'unconfirmed', operationKey: key, ...(sources.length ? { sources } : {}) });
      const write = (item: PiActionReceipt, check: { additive?: boolean; separateFrom?: string[]; except?: string[] } = {}) =>
        t.world.open().receipts.record({ ...item, check: { additive: true, separateFrom: [], except: [], ...check } });

      const racers = [attempt(operation), attempt(operation)];
      const results = await Promise.all(racers.map(item => write(item)));
      expect(results.filter(result => result === undefined)).toHaveLength(1);
      expect(results.find(result => result)).toMatchObject({ match: 'same', certainty: 'unconfirmed' });
      const winner = racers[results.indexOf(undefined)]!;
      expect(await t.receipts.earlierAttempt!(t.owner, operation, [source], [winner.id])).toBeUndefined();

      // The same run is the same work even on another source, and naming the earlier effect cannot override an identical one.
      expect(await write(attempt(operation, [randomUUID()], winner.runId), { separateFrom: [winner.id] }))
        .toMatchObject({ match: 'same' });

      // Another operation on the same source is only held back for effects that add something, until it is declared different.
      expect(await write(attempt('e'.repeat(64)))).toMatchObject({ match: 'similar', all: [{ id: winner.id }] });
      expect(await write(attempt('e'.repeat(64)), { separateFrom: [winner.id.toUpperCase()] })).toBeUndefined();
      expect(await write(attempt('f'.repeat(64)), { additive: false })).toBeUndefined();

      const failed: PiActionReceipt = { ...attempt('1'.repeat(64), [randomUUID()]), certainty: 'failed' };
      await t.receipts.record(failed);
      expect(await write(attempt('1'.repeat(64), [...failed.sources!]))).toBeUndefined();
      const own = attempt('2'.repeat(64), [randomUUID()]);
      await t.receipts.record(own);
      expect(await write(attempt('2'.repeat(64), [...own.sources!]), { except: [own.id] })).toBeUndefined();

      // Without sources nothing links two attempts, so the recent one stands in the way until it is declared different.
      const unsourced = attempt('3'.repeat(64), []);
      expect(await write(unsourced)).toBeUndefined();
      expect(await write(attempt('3'.repeat(64), []))).toMatchObject({ match: 'unlinked' });
      expect(await write(attempt('3'.repeat(64), []), { separateFrom: [unsourced.id] })).toBeUndefined();

      // Different sources are different work, even for the same arguments.
      expect(await write(attempt('4'.repeat(64), [randomUUID()]))).toBeUndefined();
      expect(await write(attempt('4'.repeat(64), [randomUUID()]))).toBeUndefined();
    });

    it('reports latest delivered receipts with createdAt and detects recent delivered successes', async () => {
      const t = await start();
      const before = new Date(Date.now() - minutes(5));
      const future = new Date(Date.now() + minutes(5));
      expect(await t.receipts.hasRecentSucceeded?.(t.owner, before)).toBe(false);

      const runId = randomUUID();
      const item = t.action(runId, 'recent');
      await t.receipts.record(item);
      // Undelivered receipts do not count as delivered.
      expect(await t.receipts.hasRecentSucceeded?.(t.owner, before)).toBe(false);

      await t.deliver(t.conversations, { runId, actionReceipts: { actionIds: [item.id] } });
      const latest = await t.receipts.latestDelivered?.(t.owner, [item.tool]);
      const delivered = latest?.get(item.tool);
      expect(delivered).toMatchObject({ certainty: 'confirmed', confirmation: item.confirmation });
      expect(delivered?.createdAt).toBeInstanceOf(Date);
      expect(await t.receipts.hasRecentSucceeded?.(t.owner, before)).toBe(true);
      expect(await t.receipts.hasRecentSucceeded?.(t.owner, future)).toBe(false);
    });
  });
}
