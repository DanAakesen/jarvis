import type { FastifyRequest } from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { ToolRefusal } from '../core/tool-registry.js';
import { createItemFeedbackCapability } from './feedback-tool.js';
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
}

function createHarness(initialItems: Item[] = [makeFinding(), makeFinding({ id: findingB, title: 'Flight check-in', dedupeKey: 'flight' })]) {
  const items = new Map<string, Item>(initialItems.map((item) => [item.id, structuredClone(item)]));
  const messages = new Map<string, { id: string; sessionId: string; role: 'dan' | 'jarvis'; text: string; at: Date }>();
  const sessions = new Map<string, { id: string; channel: 'chat' | 'voice' | 'phone'; endedAt: string | null }>();
  let nextId = 1;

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

  const capability = createItemFeedbackCapability(store, owner);

  function addTurn(text: string, opts: HarnessOptions = {}) {
    const id = String(nextId++);
    const sessionId = 'session-1';
    const channel = opts.channel ?? 'chat';
    sessions.set(sessionId, { id: sessionId, channel, endedAt: opts.endedAt ?? null });
    const at = new Date(Date.now() - (opts.messageAgeMs ?? 5_000));
    messages.set(id, { id, sessionId, role: 'dan', text, at });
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
});
