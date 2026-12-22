import Fastify, { type FastifyRequest } from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { ToolRefusal } from '../core/tool-registry.js';
import { registerPushRoutes } from '../push/routes.js';
import {
  createProactiveConversationContext, findingMaterial, inboxSubjectInput, type AttachedSubject,
  type ConversationSelection, type ProactiveConversationContext,
} from './conversation-context.js';
import { noBindings, savedBindings, type SavedMessage } from './conversation-selections.testkit.js';
import { createItemFeedbackCapability } from './feedback-tool.js';
import { createMemoryOutreachStore, type OutreachStore } from './events/outreach-store.js';
import type { FeedbackAction, ProactiveStore } from './store.js';
import type { Item } from './types.js';

const owner = '11111111-1111-4111-8111-111111111111';
const otherOwner = '22222222-2222-4222-8222-222222222222';
const findingA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const findingB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const signal = new AbortController().signal;

function makeFinding(overrides: Partial<Item> = {}): Item {
  return {
    id: findingA,
    kind: 'finding',
    category: 'deadline',
    urgency: 'normal',
    title: 'Renew passport',
    body: 'Passport expires next month.',
    dueAt: null,
    dedupeKey: 'passport',
    evidence: [],
    state: 'new',
    snoozedUntil: null,
    feedback: null,
    createdAt: new Date(Date.now() - 60_000).toISOString(),
    updatedAt: new Date(Date.now() - 60_000).toISOString(),
    ...overrides,
  };
}

interface HarnessOptions {
  channel?: 'chat' | 'voice' | 'phone';
  endedAt?: string | null;
  messageAgeMs?: number;
  jarvisPi?: 'turn' | 'wake';
  principalObjectId?: string;
  useAgentPrincipal?: boolean;
  includeMessageId?: boolean;
  attached?: AttachedSubject | undefined;
}

type HarnessMessage = SavedMessage & { role: 'dan' | 'jarvis'; text: string };

function createHarness(
  initialItems: Item[] = [makeFinding(), makeFinding({ id: findingB, title: 'Flight check-in', dedupeKey: 'flight' })],
  proactiveConversationContext?: ProactiveConversationContext,
  outreachOf?: (items: Map<string, Item>, findings: ProactiveStore['items']) => Parameters<typeof createItemFeedbackCapability>[2],
  // Shared between harnesses to stand in for the message table across a restart.
  messages = new Map<string, HarnessMessage>(),
) {
  const items = new Map<string, Item>(initialItems.map((item) => [item.id, structuredClone(item)]));
  const sessions = new Map<string, { id: string; channel: 'chat' | 'voice' | 'phone'; endedAt: string | null }>();

  const applyFeedback = vi.fn(async (
    id: string,
    action: FeedbackAction,
    snoozeUntil?: string,
    expected?: { state: Item['state']; snoozedUntil: string | null; feedback: Item['feedback']; title: string; body: string; dueAt: string | null; urgency: Item['urgency'] },
  ) => {
    const current = items.get(id);
    if (!current || current.kind !== 'finding') return undefined;
    if (expected && (
      current.state !== expected.state ||
      current.snoozedUntil !== expected.snoozedUntil ||
      current.feedback !== expected.feedback ||
      current.title !== expected.title ||
      current.body !== expected.body ||
      current.dueAt !== expected.dueAt ||
      current.urgency !== expected.urgency
    )) return undefined;
    const updated: Item = {
      ...current,
      state: action === 'dismiss' ? 'dismissed' : action === 'snooze' ? 'snoozed' : action === 'seen' ? 'seen' : current.state,
      snoozedUntil: action === 'snooze' ? (snoozeUntil ?? null) : null,
      feedback: action === 'useful' || action === 'wrong' ? action : current.feedback,
      updatedAt: new Date().toISOString(),
    };
    items.set(id, updated);
    return structuredClone(updated);
  });

  const store = {
    items: {
      get: vi.fn(async (id: string) => {
        const found = items.get(id);
        return found ? structuredClone(found) : undefined;
      }),
      list: vi.fn(async () => Array.from(items.values()).map((item) => structuredClone(item))),
      applyFeedback,
    },
  } as unknown as ProactiveStore;

  const capability = createItemFeedbackCapability(store, owner, outreachOf?.(items, store.items));

  function addTurn(text: string, opts: HarnessOptions = {}) {
    const id = String(messages.size + 1);
    const sessionId = 'session-1';
    const channel = opts.channel ?? 'chat';
    sessions.set(sessionId, { id: sessionId, channel, endedAt: opts.endedAt ?? null });
    const at = new Date(Date.now() - (opts.messageAgeMs ?? 5_000));
    messages.set(id, { id, sessionId, role: 'dan', text, at, ...inboxSubjectInput(opts.attached) });
    const headers: Record<string, string> = {};
    if (opts.includeMessageId !== false) headers['x-jarvis-message-id'] = id;
    const useAgent = opts.useAgentPrincipal ?? true;
    const request = {
      ...(useAgent ? { agentPrincipal: { kind: 'jarvis-agent' } } : {}),
      ...(opts.principalObjectId ? { principal: { objectId: opts.principalObjectId } } : {}),
      ...(opts.jarvisPi ? { jarvisPi: opts.jarvisPi } : {}),
      headers,
      server: {
        ownerObjectId: owner,
        ...(proactiveConversationContext ? { proactiveConversationContext } : {}),
        conversationStore: {
          getHistory: async ({ before }: { before?: string }) => ({
            messages: Array.from(messages.values()).filter((m) => !before || BigInt(m.id) < BigInt(before)),
          }),
          getSession: async (sid: string) => sessions.get(sid) ?? null,
        },
      },
    } as unknown as FastifyRequest;
    return { id, request };
  }

  return { capability, items, messages, applyFeedback, addTurn };
}

describe('proactive_item_feedback interactive owner PI', () => {
  it.each([
    { channel: 'chat' as const, text: 'Let us revisit that passport thing tomorrow morning', action: 'snooze' as const },
    { channel: 'voice' as const, text: 'Skub den her til i morgen formiddag', action: 'snooze' as const },
    { channel: 'chat' as const, text: 'Never mind, drop that one', action: 'dismiss' as const },
    { channel: 'voice' as const, text: 'Bare glem den der', action: 'dismiss' as const },
    { channel: 'chat' as const, text: 'Yeah that was actually really helpful', action: 'useful' as const },
    { channel: 'voice' as const, text: 'Det passer altså ikke', action: 'wrong' as const },
    { channel: 'chat' as const, text: 'Got it, thanks', action: 'seen' as const },
  ])('handles natural %s follow-up (%s) on an authenticated interactive PI turn after prior recall without requiring spoken IDs', async ({ channel, text, action }) => {
    const { capability, items, applyFeedback, addTurn } = createHarness();
    const recallTurn = addTurn('What findings do I have?', { channel, jarvisPi: 'turn' });
    await capability.remember(recallTurn.request, signal, [items.get(findingA)!]);

    const snoozeUntil = new Date(Date.now() + 2 * 3_600_000).toISOString();
    const { request } = addTurn(text, { channel, jarvisPi: 'turn' });
    const result = await capability.tool.execute(
      action === 'snooze' ? { itemId: findingA, action, snoozeUntil } : { itemId: findingA, action },
      request,
      signal,
    );
    expect(result).toMatchObject({
      itemId: findingA,
      action,
      saved: true,
      ...(action === 'snooze' ? { state: 'snoozed', snoozedUntil: snoozeUntil } : {}),
      ...(action === 'dismiss' ? { state: 'dismissed' } : {}),
      ...(action === 'seen' ? { state: 'seen' } : {}),
      ...(action === 'useful' || action === 'wrong' ? { feedback: action } : {}),
    });
    expect(applyFeedback).toHaveBeenCalledOnce();
  });

  it('allows an explicit finding UUID in the owner message without prior recall', async () => {
    const { capability, applyFeedback, addTurn } = createHarness();
    const { request } = addTurn(`Dismiss ${findingA}`, { jarvisPi: 'turn' });
    const result = await capability.tool.execute({ itemId: findingA, action: 'dismiss' }, request, signal);
    expect(result).toMatchObject({ itemId: findingA, action: 'dismiss', saved: true, state: 'dismissed' });
    expect(applyFeedback).toHaveBeenCalledOnce();
  });

  it('refuses absent or expired recall on natural interactive PI follow-ups', async () => {
    const { capability, items, applyFeedback, addTurn } = createHarness();

    // No prior recall and no explicit UUID in owner text.
    const withoutRecall = addTurn('Never mind, drop that one', { jarvisPi: 'turn' });
    await expect(
      capability.tool.execute({ itemId: findingA, action: 'dismiss' }, withoutRecall.request, signal),
    ).rejects.toThrow(/Recall the current findings/u);

    // Expired recall (> 15 minutes) cannot skip material freshness.
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-12-01T10:00:00Z'));
      const expiredHarness = createHarness();
      const recallTurn = expiredHarness.addTurn('What findings do I have?', { jarvisPi: 'turn' });
      await expiredHarness.capability.remember(recallTurn.request, signal, [expiredHarness.items.get(findingA)!]);
      vi.advanceTimersByTime(16 * 60_000);
      const lateFollowUp = expiredHarness.addTurn('Drop that one', { jarvisPi: 'turn' });
      await expect(
        expiredHarness.capability.tool.execute({ itemId: findingA, action: 'dismiss' }, lateFollowUp.request, signal),
      ).rejects.toThrow(/Recall the current findings/u);
      expect(expiredHarness.applyFeedback).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }

    expect(items.get(findingA)?.state).toBe('new');
    expect(applyFeedback).not.toHaveBeenCalled();
  });

  it('replays the same feedback idempotently and refuses a changed target or action on the same owner message', async () => {
    const { capability, items, applyFeedback, addTurn } = createHarness();
    const recallTurn = addTurn('Show findings', { jarvisPi: 'turn' });
    await capability.remember(recallTurn.request, signal, [items.get(findingA)!, items.get(findingB)!]);

    const { request } = addTurn('Drop the passport alert', { jarvisPi: 'turn' });
    const first = await capability.tool.execute({ itemId: findingA, action: 'dismiss' }, request, signal);
    expect(first).toMatchObject({ itemId: findingA, saved: true, state: 'dismissed' });

    const replay = await capability.tool.execute({ itemId: findingA, action: 'dismiss' }, request, signal);
    expect(replay).toMatchObject({ itemId: findingA, saved: false, alreadyApplied: true, state: 'dismissed' });
    expect(applyFeedback).toHaveBeenCalledOnce();

    await expect(
      capability.tool.execute({ itemId: findingB, action: 'dismiss' }, request, signal),
    ).rejects.toBeInstanceOf(ToolRefusal);
    await expect(
      capability.tool.execute({ itemId: findingA, action: 'useful' }, request, signal),
    ).rejects.toBeInstanceOf(ToolRefusal);
    expect(applyFeedback).toHaveBeenCalledOnce();
  });

  it('refuses when the recalled finding changed and does not let a same-turn reread mask the change or substitute for prior recall', async () => {
    const { capability, items, applyFeedback, addTurn } = createHarness();
    const recallTurn = addTurn('What findings do I have?', { jarvisPi: 'turn' });
    await capability.remember(recallTurn.request, signal, [items.get(findingA)!]);

    const current = items.get(findingA)!;
    const mutated = { ...current, title: 'Renew passport urgently', urgency: 'high' as const };
    items.set(findingA, mutated);

    const followup = addTurn('Sure, dismiss that one', { jarvisPi: 'turn' });
    // Even if PI silently re-reads the mutated finding on the same turn, the earlier user-visible recall governs freshness.
    await capability.remember(followup.request, signal, [mutated]);
    await expect(
      capability.tool.execute({ itemId: findingA, action: 'dismiss' }, followup.request, signal),
    ).rejects.toThrow(/changed since recall/u);

    // A same-turn reread with no prior user-visible recall is also refused.
    const freshHarness = createHarness();
    const singleTurn = freshHarness.addTurn('Dismiss that finding', { jarvisPi: 'turn' });
    await freshHarness.capability.remember(singleTurn.request, signal, [freshHarness.items.get(findingA)!]);
    await expect(
      freshHarness.capability.tool.execute({ itemId: findingA, action: 'dismiss' }, singleTurn.request, signal),
    ).rejects.toThrow(/Recall the current findings/u);
    expect(freshHarness.applyFeedback).not.toHaveBeenCalled();
    expect(applyFeedback).not.toHaveBeenCalled();
  });

  it('votes a finding that has an outreach through the outreach store, so Chat cannot leave the two apart', async () => {
    const rateByItem = vi.fn(async (id: string, rating: 'up' | 'down') => {
      const found = h.items.get(id)!;
      h.items.set(id, { ...found, feedback: rating === 'up' ? 'useful' : 'wrong' });
      return true;
    });
    const rateUnlinked = vi.fn(async (id: string, rating: 'up' | 'down') => {
      const found = h.items.get(id)!;
      h.items.set(id, { ...found, feedback: rating === 'up' ? 'useful' : 'wrong' });
      return true;
    });
    const getByItem = vi.fn(async (id: string) => (id === findingA ? { rating: null, ratingNote: null } as never : undefined));
    const h = createHarness(undefined, undefined, () => () => ({ getByItem, rateByItem, rateUnlinked }));
    const linked = h.addTurn(`Mark ${findingA} useful`, { jarvisPi: 'turn' });
    expect(await h.capability.tool.execute({ itemId: findingA, action: 'useful' }, linked.request, signal))
      .toMatchObject({ itemId: findingA, saved: true, feedback: 'useful' });
    // The write is conditional on the linked rating and note this request read; an unrated link is an expected "no vote".
    expect(rateByItem).toHaveBeenCalledWith(findingA, 'up', { rating: null, note: null });
    expect(h.applyFeedback).not.toHaveBeenCalled();
    // A finding without an outreach is rated under the store's absence lock, guarded by the finding it read.
    const unlinked = h.addTurn(`Mark ${findingB} wrong`, { jarvisPi: 'turn' });
    await h.capability.tool.execute({ itemId: findingB, action: 'wrong' }, unlinked.request, signal);
    expect(rateUnlinked).toHaveBeenCalledWith(findingB, 'down', expect.objectContaining({ state: 'new', feedback: null, title: 'Flight check-in' }));
    // Any other action keeps the direct finding write.
    const dismiss = h.addTurn(`Dismiss ${findingA}`, { jarvisPi: 'turn' });
    await h.capability.tool.execute({ itemId: findingA, action: 'dismiss' }, dismiss.request, signal);
    expect(rateByItem).toHaveBeenCalledOnce();
    expect(rateUnlinked).toHaveBeenCalledOnce();
    expect(h.applyFeedback).toHaveBeenCalledOnce();
  });

  it('does not report a saved outreach vote as unchanged when the finding became hidden meanwhile', async () => {
    const h = createHarness(undefined, undefined, () => () => ({
      getByItem: async () => ({} as never),
      rateByItem: async (id: string) => { h.items.delete(id); return true; },
      rateUnlinked: async () => false,
    }));
    const turn = h.addTurn(`Mark ${findingA} wrong`, { jarvisPi: 'turn' });
    await expect(h.capability.tool.execute({ itemId: findingA, action: 'wrong' }, turn.request, signal))
      .rejects.toThrow(/rating was saved/u);
  });

  it('reports an outreach write that failed as unconfirmed and saves nothing', async () => {
    const h = createHarness(undefined, undefined, () => () => ({
      getByItem: async () => ({} as never),
      rateByItem: async () => { throw new Error('database unavailable'); },
      rateUnlinked: async () => false,
    }));
    const turn = h.addTurn(`Mark ${findingA} wrong`, { jarvisPi: 'turn' });
    await expect(h.capability.tool.execute({ itemId: findingA, action: 'wrong' }, turn.request, signal))
      .rejects.toThrow(/could not be verified or saved/u);
    expect(h.items.get(findingA)?.feedback).toBeNull();
  });

  describe('against a newer vote from the other device while the request is in flight', () => {
    const decision = { eventIds: ['e1'], tier: 'medium' as const, title: 'Renew passport', body: 'Soon.', why: 'deadline', category: 'status' as const };
    const conflict = /changed while your request was in flight/u;

    // A real memory outreach store. `beforeWrite` runs after the tool has read the link and the finding, just before it writes.
    function linkedHarness() {
      const hooks: { beforeWrite?: () => Promise<void> } = {};
      let outreach!: OutreachStore;
      const h = createHarness(undefined, undefined, (_items, findings) => {
        outreach = createMemoryOutreachStore(() => new Date(), findings);
        const run = async () => { const hook = hooks.beforeWrite; hooks.beforeWrite = undefined; await hook?.(); };
        return () => ({
          getByItem: (id) => outreach.getByItem(id),
          rateByItem: async (...args) => { await run(); return outreach.rateByItem(...args); },
          rateUnlinked: async (...args) => { await run(); return outreach.rateUnlinked(...args); },
        });
      });
      const rate = (id: string, action: 'useful' | 'wrong') => {
        const turn = h.addTurn(`Mark ${id} ${action}`, { jarvisPi: 'turn' });
        return h.capability.tool.execute({ itemId: id, action }, turn.request, signal);
      };
      return { h, hooks, outreach: () => outreach, rate };
    }

    it('refuses an iPhone rating that a newer Windows vote beat, and keeps the Windows vote', async () => {
      const { h, hooks, outreach, rate } = linkedHarness();
      const row = await outreach().create({ decision, batchId: 'b', itemId: findingA }, new Date());
      hooks.beforeWrite = async () => { await outreach().rate(row.id, 'up', 'Windows note'); };
      await expect(rate(findingA, 'wrong')).rejects.toThrow(conflict);
      expect(await outreach().getByItem(findingA)).toMatchObject({ rating: 'up', ratingNote: 'Windows note' });
      expect(h.items.get(findingA)?.feedback).toBe('useful');
      // Reading the new state and asking again is a new request, and it succeeds against what it read.
      expect(await rate(findingA, 'wrong')).toMatchObject({ saved: true, feedback: 'wrong' });
      expect(await outreach().getByItem(findingA)).toMatchObject({ rating: 'down', ratingNote: null });
      expect(h.items.get(findingA)?.feedback).toBe('wrong');
    });

    it('refuses when only the note changed on the same rating, which the finding alone cannot show', async () => {
      const { h, hooks, outreach, rate } = linkedHarness();
      const row = await outreach().create({ decision, batchId: 'b', itemId: findingA }, new Date());
      await outreach().rate(row.id, 'up', 'first note');
      hooks.beforeWrite = async () => { await outreach().rate(row.id, 'up', 'edited on Windows'); };
      await expect(rate(findingA, 'wrong')).rejects.toThrow(conflict);
      expect(await outreach().getByItem(findingA)).toMatchObject({ rating: 'up', ratingNote: 'edited on Windows' });
      expect(h.items.get(findingA)?.feedback).toBe('useful');
    });

    it('refuses when the link changed to a newer outreach row, and writes neither row', async () => {
      const { h, hooks, outreach, rate } = linkedHarness();
      const older = await outreach().create({ decision, batchId: 'b', itemId: findingA }, new Date(Date.now() - 60_000));
      await outreach().rate(older.id, 'up', 'seen on the old row');
      hooks.beforeWrite = async () => { await outreach().create({ decision, batchId: 'c', itemId: findingA }, new Date()); };
      await expect(rate(findingA, 'wrong')).rejects.toThrow(conflict);
      expect(await outreach().get(older.id)).toMatchObject({ rating: 'up', ratingNote: 'seen on the old row' });
      expect((await outreach().getByItem(findingA))?.rating).toBeNull();
      expect(h.items.get(findingA)?.feedback).toBe('useful');
    });

    it('refuses an unlinked finding that gained a link before the write, and writes nothing', async () => {
      const { h, hooks, outreach, rate } = linkedHarness();
      hooks.beforeWrite = async () => { await outreach().create({ decision, batchId: 'b', itemId: findingA }, new Date()); };
      await expect(rate(findingA, 'wrong')).rejects.toThrow(conflict);
      expect((await outreach().getByItem(findingA))?.rating).toBeNull();
      expect(h.items.get(findingA)?.feedback).toBeNull();
      expect(h.applyFeedback).not.toHaveBeenCalled();
    });

    it('refuses an unlinked finding that another device rated before the write, and keeps that rating', async () => {
      const { h, hooks, outreach, rate } = linkedHarness();
      hooks.beforeWrite = async () => { await outreach().rateUnlinked(findingA, 'up'); };
      await expect(rate(findingA, 'wrong')).rejects.toThrow(/changed, is missing or is hidden/u);
      expect(h.items.get(findingA)?.feedback).toBe('useful');
    });

    it('refuses when the link disappeared before the write, and never rates the finding alone', async () => {
      const rateByItem = vi.fn(async () => false);
      const h = createHarness(undefined, undefined, () => () => ({
        getByItem: async () => ({ rating: 'up', ratingNote: null } as never), rateByItem, rateUnlinked: async () => true,
      }));
      const turn = h.addTurn(`Mark ${findingA} wrong`, { jarvisPi: 'turn' });
      await expect(h.capability.tool.execute({ itemId: findingA, action: 'wrong' }, turn.request, signal)).rejects.toThrow(conflict);
      expect(rateByItem).toHaveBeenCalledWith(findingA, 'down', { rating: 'up', note: null });
      expect(h.applyFeedback).not.toHaveBeenCalled();
      expect(h.items.get(findingA)?.feedback).toBeNull();
    });
  });

  it('refuses when the finding mutates concurrently right before persistence', async () => {
    const harness = createHarness();
    const recallTurn = harness.addTurn('Show findings', { jarvisPi: 'turn' });
    await harness.capability.remember(recallTurn.request, signal, [harness.items.get(findingA)!]);
    harness.applyFeedback.mockResolvedValueOnce(undefined);
    const turn = harness.addTurn('Drop it', { jarvisPi: 'turn' });

    await expect(
      harness.capability.tool.execute({ itemId: findingA, action: 'dismiss' }, turn.request, signal),
    ).rejects.toThrow(/changed, is missing or is hidden/u);
  });

  it('enforces snooze time bounds and refuses missing or non-finding targets', async () => {
    const { capability, items, applyFeedback, addTurn } = createHarness();
    const recallTurn = addTurn('Show findings', { jarvisPi: 'turn' });
    await capability.remember(recallTurn.request, signal, [items.get(findingA)!]);

    const { request } = addTurn('Push it to next month', { jarvisPi: 'turn' });
    const tooFar = new Date(Date.now() + 9 * 24 * 3_600_000).toISOString();
    const inPast = new Date(Date.now() - 60_000).toISOString();
    await expect(capability.tool.execute({ itemId: findingA, action: 'snooze', snoozeUntil: tooFar }, request, signal)).rejects.toBeInstanceOf(ToolRefusal);
    await expect(capability.tool.execute({ itemId: findingA, action: 'snooze', snoozeUntil: inPast }, request, signal)).rejects.toBeInstanceOf(ToolRefusal);
    await expect(capability.tool.execute({ itemId: findingA, action: 'snooze' }, request, signal)).rejects.toBeInstanceOf(ToolRefusal);
    await expect(capability.tool.execute({ itemId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', action: 'dismiss' }, request, signal)).rejects.toBeInstanceOf(ToolRefusal);
    items.set(findingA, makeFinding({ kind: 'event' as unknown as Item['kind'] }));
    await expect(capability.tool.execute({ itemId: findingA, action: 'dismiss' }, request, signal)).rejects.toBeInstanceOf(ToolRefusal);
    expect(applyFeedback).not.toHaveBeenCalled();
  });

  it('refuses background wakes, phone sessions, ended sessions, stale messages, unauthorized callers, and keeps non-PI parsing intact', async () => {
    const { capability, applyFeedback, addTurn } = createHarness();

    const wake = addTurn('Drop that finding', { jarvisPi: 'wake' });
    await expect(capability.tool.execute({ itemId: findingA, action: 'dismiss' }, wake.request, signal)).rejects.toThrow(/background wake/u);

    const phone = addTurn('Drop that finding', { channel: 'phone', jarvisPi: 'turn' });
    await expect(capability.tool.execute({ itemId: findingA, action: 'dismiss' }, phone.request, signal)).rejects.toBeInstanceOf(ToolRefusal);

    const ended = addTurn('Drop that finding', { endedAt: new Date().toISOString(), jarvisPi: 'turn' });
    await expect(capability.tool.execute({ itemId: findingA, action: 'dismiss' }, ended.request, signal)).rejects.toBeInstanceOf(ToolRefusal);

    const stale = addTurn('Drop that finding', { messageAgeMs: 20 * 60_000, jarvisPi: 'turn' });
    await expect(capability.tool.execute({ itemId: findingA, action: 'dismiss' }, stale.request, signal)).rejects.toBeInstanceOf(ToolRefusal);

    const unauthorized = addTurn('Drop that finding', { useAgentPrincipal: false, principalObjectId: otherOwner, jarvisPi: 'turn' });
    await expect(capability.tool.execute({ itemId: findingA, action: 'dismiss' }, unauthorized.request, signal)).rejects.toBeInstanceOf(ToolRefusal);

    const noMessageId = addTurn('Drop that finding', { includeMessageId: false, jarvisPi: 'turn' });
    await expect(capability.tool.execute({ itemId: findingA, action: 'dismiss' }, noMessageId.request, signal)).rejects.toBeInstanceOf(ToolRefusal);

    // Non-PI caller (no jarvisPi) keeps existing explicit command/intent requirement.
    const nonPi = addTurn('Never mind, drop that one');
    await expect(capability.tool.execute({ itemId: findingA, action: 'dismiss' }, nonPi.request, signal)).rejects.toThrow(/Directly request/u);

    expect(applyFeedback).not.toHaveBeenCalled();
  });

  it('supports immediate natural replies in Chat and Voice from the real push route -> proactiveConversationContext -> openedFinding path with stale, supersession, expiry, cross-owner, wrong-target, CAS, and replay protections', async () => {
    let clock = new Date();
    let storedSelection: ConversationSelection | undefined;
    const items = new Map<string, Item>([
      [findingA, makeFinding()],
      [findingB, makeFinding({ id: findingB, title: 'Flight check-in', dedupeKey: 'flight' })],
    ]);
    const context = createProactiveConversationContext(
      owner,
      { async get(id) { const item = items.get(id); return item ? structuredClone(item) : undefined; } },
      {
        async read() { return storedSelection; },
        async select(sel) { storedSelection = sel; return true; },
        ...noBindings,
      },
      undefined,
      () => clock,
    );

    const app = Fastify();
    app.decorate('proactiveConversationContext', context);
    app.addHook('preHandler', async (req) => {
      const caller = req.headers['x-test-owner'];
      if (typeof caller === 'string') req.principal = { objectId: caller } as never;
    });
    registerPushRoutes(app, true, () => ({
      store: {} as never,
      publicOrigin: 'https://jarvis.test',
    }));
    await app.ready();

    try {
      // Cross-owner open via real push route is rejected with 404 and selects nothing.
      const crossOpen = await app.inject({
        method: 'POST',
        url: `/proactive/items/${findingA}/conversation`,
        headers: { 'x-test-owner': otherOwner },
      });
      expect(crossOpen.statusCode).toBe(404);
      expect(await context.openedFinding?.(owner)).toBeUndefined();

      // Owner opens finding A via the real push route -> selects server-side -> live turn read -> Chat immediate natural snooze.
      const openA = await app.inject({
        method: 'POST',
        url: `/proactive/items/${findingA}/conversation`,
        headers: { 'x-test-owner': owner },
      });
      expect(openA.statusCode).toBe(204);
      const renderedContext = await context.read(owner);
      expect(renderedContext).toContain(findingA);
      expect(renderedContext).toContain('Renew passport');

      const harness = createHarness(Array.from(items.values()), context);
      const snoozeUntil = new Date(Date.now() + 2 * 3_600_000).toISOString();
      const chatTurn = harness.addTurn('snooze this for two hours', { channel: 'chat', jarvisPi: 'turn' });
      const snoozed = await harness.capability.tool.execute(
        { itemId: findingA, action: 'snooze', snoozeUntil },
        chatTurn.request,
        signal,
      );
      expect(snoozed).toMatchObject({ itemId: findingA, action: 'snooze', saved: true, state: 'snoozed', snoozedUntil: snoozeUntil });

      // Idempotent replay on the same owner turn returns alreadyApplied without re-writing.
      const replayed = await harness.capability.tool.execute(
        { itemId: findingA, action: 'snooze', snoozeUntil },
        chatTurn.request,
        signal,
      );
      expect(replayed).toMatchObject({ itemId: findingA, saved: false, alreadyApplied: true });
      expect(harness.applyFeedback).toHaveBeenCalledOnce();

      // Wrong target while finding A is opened is refused.
      const wrongTarget = harness.addTurn('snooze this for two hours', { channel: 'chat', jarvisPi: 'turn' });
      await expect(
        harness.capability.tool.execute({ itemId: findingB, action: 'snooze', snoozeUntil }, wrongTarget.request, signal),
      ).rejects.toThrow(/Which finding do you mean/u);

      // Voice immediate reply on opened finding succeeds without prior recall or UUID.
      const voiceTurn = harness.addTurn('dismiss this', { channel: 'voice', jarvisPi: 'turn' });
      expect(await harness.capability.tool.execute(
        { itemId: findingA, action: 'dismiss' },
        voiceTurn.request,
        signal,
      )).toMatchObject({ itemId: findingA, action: 'dismiss', saved: true, state: 'dismissed' });

      // Material change after opening is rejected even if PI calls proactive_items (same-turn reread).
      const mutated = { ...harness.items.get(findingA)!, title: 'Renew passport urgently', urgency: 'high' as const };
      harness.items.set(findingA, mutated);
      items.set(findingA, mutated);
      const staleTurn = harness.addTurn('mark this useful', { channel: 'chat', jarvisPi: 'turn' });
      await harness.capability.remember(staleTurn.request, signal, [mutated]);
      await expect(
        harness.capability.tool.execute({ itemId: findingA, action: 'useful' }, staleTurn.request, signal),
      ).rejects.toThrow(/changed since it was opened/u);

      // Supersession: opening finding B via real push route invalidates finding A as openedFinding and binds finding B.
      clock = new Date(clock.getTime() + 60_000);
      const openB = await app.inject({
        method: 'POST',
        url: `/proactive/items/${findingB}/conversation`,
        headers: { 'x-test-owner': owner },
      });
      expect(openB.statusCode).toBe(204);
      const supersededTurn = harness.addTurn('dismiss this', { channel: 'chat', jarvisPi: 'turn' });
      await expect(
        harness.capability.tool.execute({ itemId: findingA, action: 'dismiss' }, supersededTurn.request, signal),
      ).rejects.toThrow(/Which finding do you mean/u);
      expect(await harness.capability.tool.execute(
        { itemId: findingB, action: 'dismiss' },
        supersededTurn.request,
        signal,
      )).toMatchObject({ itemId: findingB, action: 'dismiss', saved: true, state: 'dismissed' });

      // CAS conflict during persistence on opened finding is refused.
      harness.applyFeedback.mockResolvedValueOnce(undefined);
      const casTurn = harness.addTurn('mark this useful', { channel: 'chat', jarvisPi: 'turn' });
      await expect(
        harness.capability.tool.execute({ itemId: findingB, action: 'useful' }, casTurn.request, signal),
      ).rejects.toThrow(/changed, is missing or is hidden/u);

      // Expiry past 24h refuses generic opened-finding feedback.
      clock = new Date(clock.getTime() + 24 * 60 * 60_000 + 1);
      const expiredTurn = harness.addTurn('snooze this for two hours', { channel: 'chat', jarvisPi: 'turn' });
      await expect(
        harness.capability.tool.execute({ itemId: findingB, action: 'snooze', snoozeUntil }, expiredTurn.request, signal),
      ).rejects.toThrow(/Which finding do you mean/u);
    } finally {
      await app.close();
    }
  });

  it('removes only the selection that is still current, through the real push route', async () => {
    let stored: ConversationSelection | undefined;
    const removeBindings = vi.fn<(id: string, since: Date) => Promise<void>>(async () => {});
    const context = createProactiveConversationContext(
      owner,
      { async get(id) { return makeFinding(id === findingB ? { id } : {}); } },
      {
        async read() { return stored; },
        async select(selection) { stored = selection; return true; },
        async clear(itemId) {
          if (stored?.itemId !== itemId) return false;
          stored = undefined;
          return true;
        },
        async markAsked() {},
        binding: noBindings.binding,
        removeBindings,
      },
    );
    const refresh = vi.fn(async () => {});
    context.subscribe!(refresh);
    const app = Fastify();
    app.decorate('proactiveConversationContext', context);
    app.addHook('preHandler', async (req) => {
      const caller = req.headers['x-test-owner'];
      if (typeof caller === 'string') req.principal = { objectId: caller } as never;
    });
    registerPushRoutes(app, true, () => ({ store: {} as never, publicOrigin: 'https://jarvis.test' }));
    const remove = async (itemId: string, caller?: string) => (await app.inject({
      method: 'DELETE', url: `/proactive/items/${itemId}/conversation`,
      headers: caller ? { 'x-test-owner': caller } : {},
    })).statusCode;
    try {
      expect(await context.select(owner, findingA)).toBe(true);
      refresh.mockClear();
      expect(await remove(findingA)).toBe(401);
      expect(await remove(findingA, otherOwner)).toBe(404);
      expect(await remove('not-an-id', owner)).toBe(404);
      expect(await remove(findingB, owner)).toBe(204);
      expect(stored?.itemId).toBe(findingA);
      expect(refresh).not.toHaveBeenCalled();

      expect(await remove(findingA, owner)).toBe(204);
      expect(stored).toBeUndefined();
      expect(await context.openedFinding!(owner)).toBeUndefined();
      expect(refresh).toHaveBeenCalledOnce();
      expect(await remove(findingA, owner)).toBe(204);

      // A note's card has no finding selection; what was saved with messages is still removed.
      expect(await remove('abcdef0123456789', owner)).toBe(204);
      expect(removeBindings).toHaveBeenLastCalledWith('abcdef0123456789', expect.any(Date));
      removeBindings.mockRejectedValueOnce(new Error('database unavailable'));
      expect(await remove(findingA, owner)).toBe(503);
    } finally {
      await app.close();
    }
  });

  it('acts on the subject attached to the message, never on the hidden selection', async () => {
    const messages = new Map<string, HarnessMessage>();
    const context = createProactiveConversationContext(
      owner,
      { async get(id) { return makeFinding(id === findingB ? { id, title: 'Flight check-in' } : {}); } },
      { async read() { return { itemId: findingB, selectedAt: new Date() }; }, async select() { return true; },
        ...savedBindings(() => messages.values()) },
    );
    const { capability, applyFeedback, addTurn } = createHarness(undefined, context, undefined, messages);
    const dismiss = (itemId: string, request: FastifyRequest) =>
      capability.tool.execute({ itemId, action: 'dismiss' }, request, signal);
    const turn = (attached?: AttachedSubject) => {
      const added = addTurn('dismiss this', { jarvisPi: 'turn', attached });
      context.bindTurn!(added.id);
      return added.request;
    };

    await expect(dismiss(findingB, turn())).rejects.toThrow(ToolRefusal);
    await expect(dismiss(findingB, turn({ data: {}, captureId: 'abcdef0123456789' }))).rejects.toThrow(ToolRefusal);
    expect(applyFeedback).not.toHaveBeenCalled();

    const attached = turn({ data: {}, finding: { itemId: findingA, material: findingMaterial(makeFinding()) } });
    await expect(dismiss(findingB, attached)).rejects.toThrow(/Which finding do you mean/u);
    expect(await dismiss(findingA, attached)).toMatchObject({ itemId: findingA, saved: true });
  });

  it('keeps "snooze it" on the attached item across a restart, newer messages and a recall, until it is removed', async () => {
    const messages = new Map<string, HarnessMessage>();
    const snoozeUntil = new Date(Date.now() + 2 * 3_600_000).toISOString();
    // A new process: empty memory, the same saved messages, and B still the older hidden selection.
    const start = () => {
      const context = createProactiveConversationContext(
        owner,
        { async get(id) { return makeFinding(id === findingB ? { id, title: 'Flight check-in' } : {}); } },
        {
          async read() { return { itemId: findingB, selectedAt: new Date(Date.now() - 60 * 60_000) }; },
          async select() { return true; }, async clear() { return false; }, async markAsked() {},
          ...savedBindings(() => messages.values()),
        },
      );
      return { context, ...createHarness(undefined, context, undefined, messages) };
    };
    let running = start();
    const turn = (text: string, attached?: AttachedSubject) => {
      const added = running.addTurn(text, { jarvisPi: 'turn', attached });
      running.context.bindTurn!(added.id);
      return added.request;
    };
    const act = (itemId: string, action: 'snooze' | 'dismiss', request: FastifyRequest) =>
      running.capability.tool.execute(
        { itemId, action, ...(action === 'snooze' ? { snoozeUntil } : {}) }, request, signal);
    const refused = /Which finding do you mean/u;

    const asked = turn('why this?', { data: {}, finding: { itemId: findingA, material: findingMaterial(makeFinding()) } });
    // A recall made while answering lists the other finding.
    await running.capability.remember(asked, signal, [running.items.get(findingB)!]);
    turn('what is the weather tomorrow?');
    await expect(act(findingB, 'snooze', turn('snooze it'))).rejects.toThrow(refused);

    running = start();
    await expect(act(findingB, 'snooze', turn('snooze it'))).rejects.toThrow(refused);
    running.items.set(findingA, makeFinding({ title: 'Renew passport today' }));
    await expect(act(findingA, 'snooze', turn('snooze it'))).rejects.toThrow(/changed since it was opened/u);
    expect(running.applyFeedback).not.toHaveBeenCalled();
    running.items.set(findingA, makeFinding());
    expect(await act(findingA, 'snooze', turn('snooze it')))
      .toMatchObject({ itemId: findingA, saved: true, state: 'snoozed' });

    // Pointing into a list Dan was shown is an explicit other choice.
    await running.capability.remember(turn('show my alerts'), signal,
      [running.items.get(findingA)!, running.items.get(findingB)!]);
    expect(await act(findingB, 'dismiss', turn('dismiss the second one')))
      .toMatchObject({ itemId: findingB, saved: true });

    await running.context.clear!(owner, findingA);
    running = start();
    for (const itemId of [findingA, findingB]) {
      await expect(act(itemId, 'dismiss', turn('dismiss it'))).rejects.toThrow(refused);
    }
    expect(running.applyFeedback).not.toHaveBeenCalled();
  });

  it('never reaches behind newer recall or opened context for generic replies, refreshes intentional re-opens, and fails closed across restarts', async () => {
    const findingC = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const snoozeUntil = new Date(Date.now() + 2 * 3_600_000).toISOString();
    let clock = new Date(Date.now() - 60_000);
    let storedSelection: ConversationSelection | undefined;
    const itemA = makeFinding({ id: findingA, title: 'Renew passport', dedupeKey: 'passport' });
    const itemB = makeFinding({ id: findingB, title: 'Flight check-in', dedupeKey: 'flight' });
    const itemC = makeFinding({ id: findingC, title: 'Dentist appointment', dedupeKey: 'dentist' });
    const items = new Map<string, Item>([[findingA, itemA], [findingB, itemB], [findingC, itemC]]);
    const selections = {
      async read() { return storedSelection; },
      async select(sel: ConversationSelection) { storedSelection = sel; return true; },
      ...noBindings,
    };
    const context = createProactiveConversationContext(
      owner,
      { async get(id) { const found = items.get(id); return found ? structuredClone(found) : undefined; } },
      selections,
      undefined,
      () => clock,
    );

    const app = Fastify();
    app.decorate('proactiveConversationContext', context);
    app.addHook('preHandler', async (req) => {
      const caller = req.headers['x-test-owner'];
      if (typeof caller === 'string') req.principal = { objectId: caller } as never;
    });
    registerPushRoutes(app, true, () => ({ store: {} as never, publicOrigin: 'https://jarvis.test' }));
    await app.ready();

    try {
      // 1. Open A (older) -> recall [B] (newer) -> "snooze that" with proposed A must NOT mutate A in Chat or Voice; B succeeds.
      expect((await app.inject({
        method: 'POST', url: `/proactive/items/${findingA}/conversation`, headers: { 'x-test-owner': owner },
      })).statusCode).toBe(204);
      const harness = createHarness(Array.from(items.values()), context);
      const listBTurn = harness.addTurn('Show my flight alerts', { channel: 'chat', jarvisPi: 'turn' });
      await harness.capability.remember(listBTurn.request, signal, [itemB]);

      for (const channel of ['chat', 'voice'] as const) {
        const wrongSnooze = harness.addTurn('snooze that for two hours', { channel, jarvisPi: 'turn' });
        await expect(
          harness.capability.tool.execute({ itemId: findingA, action: 'snooze', snoozeUntil }, wrongSnooze.request, signal),
        ).rejects.toThrow(/Which finding do you mean/u);
      }
      expect(harness.applyFeedback).not.toHaveBeenCalled();

      const rightSnooze = harness.addTurn('snooze that for two hours', { channel: 'voice', jarvisPi: 'turn' });
      expect(await harness.capability.tool.execute({ itemId: findingB, action: 'snooze', snoozeUntil }, rightSnooze.request, signal))
        .toMatchObject({ itemId: findingB, action: 'snooze', saved: true, state: 'snoozed' });

      // 2. Explicitly re-opening A (even after intervening recall [B] AND after A mutated) refreshes selection time & snapshot -> succeeds.
      const mutatedA = { ...itemA, title: 'Renew passport urgently', urgency: 'high' as const, conversationState: 'asked_in_chat' as const };
      items.set(findingA, mutatedA);
      harness.items.set(findingA, mutatedA);
      clock = new Date(Date.now() + 30_000);
      expect((await app.inject({
        method: 'POST', url: `/proactive/items/${findingA}/conversation`, headers: { 'x-test-owner': owner },
      })).statusCode).toBe(204);
      const reopenedTurn = harness.addTurn('dismiss this', { channel: 'chat', jarvisPi: 'turn' });
      expect(await harness.capability.tool.execute({ itemId: findingA, action: 'dismiss' }, reopenedTurn.request, signal))
        .toMatchObject({ itemId: findingA, action: 'dismiss', saved: true, state: 'dismissed' });

      // 3. Recall [A, B] -> newer recall [C] -> "dismiss that" with proposed A must NOT reach behind [C] in Chat or Voice; C succeeds.
      const recallHarness = createHarness([itemA, itemB, itemC]);
      const olderRecall = recallHarness.addTurn('Show my alerts', { channel: 'chat', jarvisPi: 'turn' });
      await recallHarness.capability.remember(olderRecall.request, signal, [itemA, itemB]);
      const newerRecall = recallHarness.addTurn('What about my dentist alert?', { channel: 'chat', jarvisPi: 'turn' });
      await recallHarness.capability.remember(newerRecall.request, signal, [itemC]);

      for (const channel of ['chat', 'voice'] as const) {
        const behindTurn = recallHarness.addTurn('dismiss that', { channel, jarvisPi: 'turn' });
        await expect(
          recallHarness.capability.tool.execute({ itemId: findingA, action: 'dismiss' }, behindTurn.request, signal),
        ).rejects.toThrow(/Which finding do you mean/u);
      }
      expect(recallHarness.applyFeedback).not.toHaveBeenCalled();

      const latestRecallTurn = recallHarness.addTurn('dismiss that', { channel: 'chat', jarvisPi: 'turn' });
      expect(await recallHarness.capability.tool.execute({ itemId: findingC, action: 'dismiss' }, latestRecallTurn.request, signal))
        .toMatchObject({ itemId: findingC, action: 'dismiss', saved: true, state: 'dismissed' });

      // 4. Restart/replica clearing memory: read() must NOT synthesize a trusted snapshot after material change; feedback fails closed until re-open or recall.
      const mutatedAfterRestart = { ...mutatedA, title: 'Renew passport before Friday' };
      items.set(findingA, mutatedAfterRestart);
      const restartedContext = createProactiveConversationContext(
        owner,
        { async get(id) { const found = items.get(id); return found ? structuredClone(found) : undefined; } },
        selections,
        undefined,
        () => clock,
      );
      await restartedContext.read(owner);
      const restartedHarness = createHarness(Array.from(items.values()), restartedContext);
      const postRestartTurn = restartedHarness.addTurn('snooze this for two hours', { channel: 'chat', jarvisPi: 'turn' });
      await expect(
        restartedHarness.capability.tool.execute({ itemId: findingA, action: 'snooze', snoozeUntil }, postRestartTurn.request, signal),
      ).rejects.toThrow(/cannot be verified after a restart/u);
      expect(restartedHarness.applyFeedback).not.toHaveBeenCalled();

      // Re-opening on the restarted replica refreshes the snapshot and allows feedback.
      clock = new Date(clock.getTime() + 5_000);
      expect(await restartedContext.select(owner, findingA)).toBe(true);
      const afterReopenTurn = restartedHarness.addTurn('snooze this for two hours', { channel: 'voice', jarvisPi: 'turn' });
      expect(await restartedHarness.capability.tool.execute({ itemId: findingA, action: 'snooze', snoozeUntil }, afterReopenTurn.request, signal))
        .toMatchObject({ itemId: findingA, action: 'snooze', saved: true, state: 'snoozed' });
    } finally {
      await app.close();
    }
  });

  it('supports directly uniquely named current alerts in a fresh session while rejecting ambiguity, wrong targets, and stale prior recalls', async () => {
    const snoozeUntil = new Date(Date.now() + 2 * 3_600_000).toISOString();

    // Fresh session (no prior recall, no openedFinding): uniquely named current alert succeeds in Chat & Voice.
    const fresh = createHarness([
      makeFinding({ id: findingA, title: 'Dentist appointment on Friday' }),
      makeFinding({ id: findingB, title: 'Flight to Oslo' }),
    ]);
    const chatNamed = fresh.addTurn('Dismiss the dentist alert', { channel: 'chat', jarvisPi: 'turn' });
    expect(await fresh.capability.tool.execute({ itemId: findingA, action: 'dismiss' }, chatNamed.request, signal))
      .toMatchObject({ itemId: findingA, action: 'dismiss', saved: true, state: 'dismissed' });

    const voiceNamed = fresh.addTurn('Snooze the flight to Oslo reminder for two hours', { channel: 'voice', jarvisPi: 'turn' });
    expect(await fresh.capability.tool.execute({ itemId: findingB, action: 'snooze', snoozeUntil }, voiceNamed.request, signal))
      .toMatchObject({ itemId: findingB, action: 'snooze', saved: true, state: 'snoozed' });

    // Wrong destination ("flight to London" vs "Flight to Oslo") and wrong itemId are refused.
    const wrongDestination = fresh.addTurn('Dismiss the flight to London alert', { channel: 'chat', jarvisPi: 'turn' });
    await expect(
      fresh.capability.tool.execute({ itemId: findingB, action: 'dismiss' }, wrongDestination.request, signal),
    ).rejects.toThrow(/Which finding do you mean/u);

    const wrongId = fresh.addTurn('Dismiss the dentist alert', { channel: 'chat', jarvisPi: 'turn' });
    await expect(
      fresh.capability.tool.execute({ itemId: findingB, action: 'dismiss' }, wrongId.request, signal),
    ).rejects.toThrow(/Which finding do you mean/u);

    // Ambiguous name across two current findings is refused, while exact title resolves uniquely.
    const ambiguous = createHarness([
      makeFinding({ id: findingA, title: 'Dentist appointment' }),
      makeFinding({ id: findingB, title: 'Dentist invoice' }),
    ]);
    const ambiguousTurn = ambiguous.addTurn('Dismiss the dentist alert', { channel: 'chat', jarvisPi: 'turn' });
    await expect(
      ambiguous.capability.tool.execute({ itemId: findingA, action: 'dismiss' }, ambiguousTurn.request, signal),
    ).rejects.toThrow(/Which finding do you mean/u);
    expect(ambiguous.applyFeedback).not.toHaveBeenCalled();

    const exactTitleTurn = ambiguous.addTurn('Dismiss the dentist invoice', { channel: 'chat', jarvisPi: 'turn' });
    expect(await ambiguous.capability.tool.execute({ itemId: findingB, action: 'dismiss' }, exactTitleTurn.request, signal))
      .toMatchObject({ itemId: findingB, action: 'dismiss', saved: true, state: 'dismissed' });

    // Naming the alert does NOT bypass a stale prior-turn recall (even with a same-turn reread).
    const staleNamed = createHarness([makeFinding({ id: findingA, title: 'Dentist appointment' })]);
    const priorRecall = staleNamed.addTurn('Show my findings', { channel: 'chat', jarvisPi: 'turn' });
    await staleNamed.capability.remember(priorRecall.request, signal, [staleNamed.items.get(findingA)!]);
    const updated = { ...staleNamed.items.get(findingA)!, body: 'Moved to 16:00', urgency: 'high' as const };
    staleNamed.items.set(findingA, updated);
    const followUp = staleNamed.addTurn('Dismiss the dentist appointment', { channel: 'chat', jarvisPi: 'turn' });
    await staleNamed.capability.remember(followUp.request, signal, [updated]);
    await expect(
      staleNamed.capability.tool.execute({ itemId: findingA, action: 'dismiss' }, followUp.request, signal),
    ).rejects.toThrow(/changed since recall/u);
    expect(staleNamed.applyFeedback).not.toHaveBeenCalled();
  });
});
