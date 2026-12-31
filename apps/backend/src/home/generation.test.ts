import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { buildApp } from '../app.js';
import { loadConfig } from '../config.js';
import { createMemoryProactiveStore } from '../proactive/store.js';
import { dayBudget } from '../proactive/budget.js';
import { createMemoryPiSituationStore, createPiSituationService } from '../pi/situation.js';
import { registerBriefingRoutes } from './briefing-routes.js';
import { createHomeBriefing, type BriefingStore } from './briefing.js';
import {
  createHomeGenerationStore, createHomeGenerator, createMemoryHomeBackend, homeFailureBlock, nilRevision, type HomeModel,
  type HomeQuote,
} from './generation.js';

const signal = new AbortController().signal;
const config = loadConfig({ STATIC_WEB_APP_ORIGIN: 'https://fixture.azurestaticapps.net' });
const owner = config.auth.ownerObjectId;
const minute = 60_000;

async function fixture(start = '2026-12-19T05:30:00Z') {
  let at = new Date(start);
  const now = () => at;
  const proactive = createMemoryProactiveStore(owner, now);
  const situation = createPiSituationService({ owner, proactive, now, store: createMemoryPiSituationStore(),
    sources: [{ id: 'mail', label: 'Mail', read: () => { throw new Error('unexpected provider read'); } }] });
  const observe = async (text = 'A new walking trail opens tomorrow.') => {
    await situation.observe('mail', { source: 'mail', state: 'ok', reason: null, observedAt: at.toISOString(),
      facts: text ? [{ ref: 'message:42', kind: 'mail', text, label: 'Private trail confirmation', observedAt: at.toISOString() }] : [] }, signal);
  };
  await observe();
  const ref = (await situation.read(signal)).state!.refs[0]!;
  const item = { headline: 'A new trail opens tomorrow', body: 'It connects the two routes you liked. Compare them?',
    highlights: ['new trail'], expiresAt: '2026-12-19T19:00:00Z', category: 'suggestion', scope: 'personal', refIds: [ref.id] };
  let row: { revision: string; state: Parameters<BriefingStore['save']>[1] } | null = null;
  const store: BriefingStore = {
    read: async () => row && { ...structuredClone(row), mark: (await situation.read(signal)).mark },
    async save(expected, state) {
      if ((row?.revision ?? null) !== expected) return false;
      row = { revision: randomUUID(), state: structuredClone(state) };
      return true;
    },
  };
  const generators: ReturnType<typeof createHomeGenerator>[] = [];
  const briefing = createHomeBriefing({
    store, situation, settings: () => proactive.settings.read(), instruction: async () => 'Use short sentences.', now,
    budget: async () => (await generators[0]?.admission(at)) ?? 'unavailable',
    onRequested: () => generators[0]?.wake(),
  });
  type Reply = Pick<Awaited<ReturnType<HomeModel['look']>>, 'dispatch' | 'usage'> & { text?: string };
  const reply = (): Reply => ({
    text: JSON.stringify({ items: [{ ...item, expiresAt: new Date(at.getTime() + 6 * 60 * minute).toISOString() }] }), dispatch: 'sent',
    usage: { inputTokens: 5000, outputTokens: 500, costDkk: 0.02 },
  });
  const complete = vi.fn<(prompt: string, quote: HomeQuote, abort: AbortSignal) => Promise<Reply>>(async () => reply());
  const model = {
    busy: vi.fn(() => false),
    quote: vi.fn<HomeModel['quote']>(async () => ({ worstCaseDkk: 0.05 })),
    complete,
    // Stands in for PI's look: the reply's items are what PI stages with its tool, published as the gateway does.
    look: vi.fn<HomeModel['look']>(async ({ assessment, quote }, abort) => {
      const { text, ...result } = await complete(assessment.prompt, quote, abort);
      if (text === undefined) return result;
      return { ...result, publication: assessment.stage(JSON.parse(text)) ? await assessment.publish(abort) : 'skipped' };
    }),
  };
  const backend = createMemoryHomeBackend(proactive);
  const spendStore = createHomeGenerationStore(backend);
  const generator = (runId?: () => string) => {
    const created = createHomeGenerator({ briefing, store: spendStore, model, now, ...(runId ? { runId } : {}) });
    generators.push(created);
    return created;
  };
  return {
    briefing, situation, proactive, model, observe, item, generator, spendStore, backend, store, reply, now,
    set: (iso: string) => { at = new Date(iso); }, advance: (ms: number) => { at = new Date(at.getTime() + ms); },
    home: () => proactive.spend.monthTotalOfKind('2026-12', 'home'),
  };
}

it('generates the first assessment when PI daily allowance is already spent, and keeps Home spend out of the daily allowance', async () => {
  const f = await fixture();
  await f.proactive.settings.patch({ monthlyBudgetDkk: 40 });
  for (let i = 0; i < 9; i++) {
    await f.proactive.spend.record({ runId: randomUUID(), month: '2026-12', inputTokens: 1, outputTokens: 1,
      estimatedDkk: 0.4051, createdAt: new Date('2026-12-19T04:00:00Z') });
  }
  const before = await f.proactive.spend.dayTotals('2026-12', new Date('2026-12-18T23:00:00Z'));
  expect(dayBudget(40, before, new Date('2026-12-19T05:30:00Z')).spent).toBe(true);
  const generator = f.generator();
  expect(await generator.status(signal)).toMatchObject({ assessment: 'never', run: 'idle', generatedAt: null, spentDkk: 0 });
  expect(await generator.tick()).toEqual({ result: 'published', trigger: 'never' });
  expect(f.model.complete).toHaveBeenCalledTimes(1);
  expect(await f.home()).toBeCloseTo(0.02, 4);
  const after = await f.proactive.spend.dayTotals('2026-12', new Date('2026-12-18T23:00:00Z'));
  expect(after.day).toBeCloseTo(before.day, 4);
  expect(await f.proactive.spend.monthTotal('2026-12')).toBeCloseTo(9 * 0.4051 + 0.02, 4);
  expect(await generator.status(signal)).toMatchObject({ assessment: 'ready', run: 'idle', spentDkk: 0.02, reservedDkk: 0 });
  expect((await f.briefing.read(signal)).items).toHaveLength(1);
  // Nothing changed: a later pass never calls the model again.
  f.advance(30 * minute);
  expect((await generator.tick()).result).toBe('skipped');
  expect(f.model.complete).toHaveBeenCalledTimes(1);
});

it('ends the run Dan stops before it publishes, and runs it again at the next window or when the material changes', async () => {
  const f = await fixture();
  const generator = f.generator();
  let signalled: AbortSignal | undefined;
  f.model.complete.mockImplementationOnce(async (_prompt, _quote, abort) => {
    signalled = abort;
    await new Promise<void>(resolve => abort.addEventListener('abort', () => resolve(), { once: true }));
    return f.reply();
  });
  const running = generator.tick();
  await vi.waitFor(() => expect(signalled).toBeDefined());
  expect(await generator.stopRunning()).toBe(1);
  expect(await running).toEqual({ result: 'skipped', reason: 'owner_stopped' });
  expect((await f.briefing.read(signal)).items).toEqual([]);
  // The paid request is still recorded as spend, and nothing is backing off.
  expect(await f.home()).toBeCloseTo(0.02, 4);
  f.advance(20 * minute);
  expect(await generator.tick()).toEqual({ result: 'skipped', reason: 'held' });
  expect(await generator.stopRunning()).toBe(0);
  await f.observe('The trail opening moved to the day after tomorrow.');
  expect((await generator.tick()).result).toBe('published');

  // Unchanged material still gets the next planned window.
  const g = await fixture();
  const second = g.generator();
  let stopping: Promise<unknown> | undefined;
  g.model.complete.mockImplementationOnce(async () => { stopping = Promise.resolve(second.stopRunning()); return g.reply(); });
  expect(await second.tick()).toEqual({ result: 'skipped', reason: 'owner_stopped' });
  await stopping;
  g.set('2026-12-19T10:00:00Z');
  expect((await second.tick()).result).toBe('published');
});

it('does not restart the due window look straight after Dan stops a refresh, and runs his next request', async () => {
  const f = await fixture();
  const generator = f.generator();
  await generator.tick();
  f.set('2026-12-19T10:05:00Z');
  f.model.complete.mockImplementationOnce(async (_prompt, _quote, abort) => {
    await new Promise<void>(resolve => abort.addEventListener('abort', () => resolve(), { once: true }));
    return f.reply();
  });
  expect(await f.briefing.refresh(signal)).toMatchObject({ outcome: 'queued' });
  await vi.waitFor(() => expect(f.model.complete).toHaveBeenCalledTimes(2));
  expect(await generator.stopRunning()).toBe(1);
  f.advance(minute);
  expect(await generator.tick()).toEqual({ result: 'skipped', reason: 'held' });
  f.advance(20 * minute);
  expect(await f.briefing.refresh(signal)).toMatchObject({ outcome: 'queued' });
  await vi.waitFor(async () => expect(generator.lastResult()).toEqual({ result: 'published', trigger: 'manual' }));
  expect(f.model.complete).toHaveBeenCalledTimes(3);
});

it('refreshes on a material change, renews after expiry and reports dismissal, expiry and empty states', async () => {
  const f = await fixture();
  const generator = f.generator();
  await generator.tick();
  f.advance(20 * minute);
  await f.observe('The trail opening moved to the day after tomorrow.');
  expect(await generator.tick()).toMatchObject({ result: 'published', trigger: 'material' });
  expect(f.model.complete).toHaveBeenCalledTimes(2);

  const [first] = (await f.briefing.read(signal)).items;
  await f.briefing.feedback(first!.id, { expectedRevision: first!.revision, action: 'dismiss' }, signal);
  expect(await generator.status(signal)).toMatchObject({ assessment: 'dismissed', run: 'idle' });
  expect(f.model.complete).toHaveBeenCalledTimes(2);

  const g = await fixture();
  const second = g.generator();
  await second.tick();
  g.set('2026-12-19T20:00:00Z');
  expect(await second.status(signal)).toMatchObject({ assessment: 'expired', run: 'idle' });
  await g.observe('The trail opening moved to the day after tomorrow.');
  expect(await second.tick()).toMatchObject({ result: 'published', trigger: 'scheduled' });
  expect(g.model.complete).toHaveBeenCalledTimes(2);

  const e = await fixture();
  await e.proactive.settings.patch({ sources: { news: false, x: false } });
  await e.observe('');
  const empty = e.generator();
  expect(await empty.tick()).toEqual({ result: 'empty', trigger: 'never' });
  expect(e.model.complete).not.toHaveBeenCalled();
  expect(await e.home()).toBe(0);
  expect(await empty.status(signal)).toMatchObject({ assessment: 'empty', run: 'idle' });
});

it('looks again in each planned window on a quiet day, and when Dan edits the instruction', async () => {
  const f = await fixture();
  let saved = 'Keep it short.';
  const briefing = createHomeBriefing({
    store: f.store, situation: f.situation, settings: () => f.proactive.settings.read(), instruction: async () => saved,
    budget: async () => 'ok', now: f.now,
  });
  const generator = createHomeGenerator({ briefing, store: f.spendStore, model: f.model, now: f.now });
  expect(await generator.tick()).toEqual({ result: 'published', trigger: 'never' });
  f.advance(20 * minute);
  expect((await generator.tick()).result).toBe('skipped');
  f.set('2026-12-19T10:00:00Z');
  expect(await generator.tick()).toEqual({ result: 'published', trigger: 'scheduled' });
  f.advance(20 * minute);
  saved = 'Ask me something.';
  expect(await generator.tick()).toEqual({ result: 'published', trigger: 'material' });
  expect(f.model.complete).toHaveBeenCalledTimes(3);
});

it('waits for a running wake, and a look in flight is not offered to another wake', async () => {
  const f = await fixture();
  const generator = f.generator();
  f.model.busy.mockReturnValueOnce(true);
  expect(await generator.tick()).toEqual({ result: 'skipped', reason: 'wake_running' });
  expect(f.model.quote).not.toHaveBeenCalled();
  let invited: unknown = 'not asked';
  const briefing = createHomeBriefing({
    store: f.store, situation: f.situation, settings: () => f.proactive.settings.read(), instruction: async () => '',
    budget: async () => 'ok', now: f.now, invitationHeld: () => generator.looking(),
  });
  f.model.complete.mockImplementationOnce(async () => {
    invited = await briefing.prepare(await f.situation.read(signal), true, signal);
    return f.reply();
  });
  expect(await generator.tick()).toMatchObject({ result: 'published' });
  expect(invited).toBeUndefined();
  expect(generator.looking()).toBe(false);
});

it('raises a look’s reservation only within the Home ceiling and charges what was observed', async () => {
  const f = await fixture();
  await f.backend.patchSettings(nilRevision, 0.5, signal);
  const asked: boolean[] = [];
  let reserved: number | undefined;
  f.model.look.mockImplementationOnce(async ({ authorize, holdsLease }) => {
    asked.push(await authorize(0.6), await authorize(0.4), await holdsLease());
    reserved = (await f.backend.peek('2026-12', signal)).run.reservedDkk;
    return { dispatch: 'sent', usage: { inputTokens: 1, outputTokens: 1, costDkk: 0.3 }, reason: 'not_staged' };
  });
  expect(await f.generator().tick()).toEqual({ result: 'failed', trigger: 'never', reason: 'not_staged' });
  expect(asked).toEqual([false, true, true]);
  expect(reserved).toBe(0.4);
  expect(await f.home()).toBeCloseTo(0.3, 4);
});

it('bounds retries with backoff, blocks after repeated failures on one basis and lets a manual request through once', async () => {
  const f = await fixture();
  f.model.complete.mockResolvedValue({ dispatch: 'sent' });
  const generator = f.generator();
  expect(await generator.tick()).toMatchObject({ result: 'failed', reason: 'no_result' });
  expect(await generator.status(signal)).toMatchObject({ assessment: 'never', run: 'failed', retryAfterSeconds: 900 });
  f.advance(minute);
  expect(await generator.tick()).toEqual({ result: 'refused', reason: 'backoff' });
  f.advance(minute);
  expect(await generator.tick()).toEqual({ result: 'skipped', reason: 'held' });
  f.advance(14 * minute);
  expect((await generator.tick()).result).toBe('failed');
  f.advance(61 * minute);
  expect((await generator.tick()).result).toBe('failed');
  f.advance(5 * 60 * minute);
  await f.observe();
  expect(await generator.tick()).toEqual({ result: 'refused', reason: 'backoff' });
  expect(f.model.complete).toHaveBeenCalledTimes(homeFailureBlock);
  expect(await f.home()).toBeCloseTo(0.05 * homeFailureBlock, 4);
  expect(await generator.status(signal)).toMatchObject({ run: 'failed', spentDkk: 0, reservedDkk: 0.15 });

  f.model.complete.mockImplementation(async () => f.reply());
  expect((await f.briefing.refresh(signal)).outcome).toBe('queued');
  await vi.waitFor(() => expect(f.model.complete).toHaveBeenCalledTimes(4));
  await vi.waitFor(async () => expect((await generator.status(signal)).assessment).toBe('ready'));
  expect(await generator.status(signal)).toMatchObject({ run: 'idle' });
});

it('answers a failed manual request through status without leaving it pending or retrying it', async () => {
  const f = await fixture();
  const generator = f.generator();
  await generator.tick();
  f.advance(20 * minute);
  f.model.complete.mockResolvedValue({ dispatch: 'sent' });
  expect((await f.briefing.refresh(signal)).outcome).toBe('queued');
  await vi.waitFor(() => expect(f.model.complete).toHaveBeenCalledTimes(2));
  await vi.waitFor(async () => expect(await f.briefing.inspect(signal)).toMatchObject({ queued: false }));
  f.advance(minute);
  await generator.tick();
  expect(f.model.complete).toHaveBeenCalledTimes(2);
  expect((await f.briefing.refresh(signal)).outcome).toBe('cooldown');
});

it('runs a manual request at once and coalesces it with the automatic trigger', async () => {
  const f = await fixture();
  const generator = f.generator();
  let release!: () => void;
  f.model.complete.mockImplementationOnce(() => new Promise(resolve => {
    release = () => resolve({ text: JSON.stringify({ items: [f.item] }), dispatch: 'sent',
      usage: { inputTokens: 1, outputTokens: 1, costDkk: 0.01 } });
  }));
  const automatic = generator.tick();
  await vi.waitFor(() => expect(f.model.complete).toHaveBeenCalledTimes(1));
  expect((await f.briefing.refresh(signal)).outcome).toBe('queued');
  expect(await generator.status(signal)).toMatchObject({ run: 'running' });
  release();
  await automatic;
  await vi.waitFor(async () => expect(await generator.status(signal)).toMatchObject({ run: 'idle', assessment: 'ready' }));
  expect(f.model.complete.mock.calls.length).toBeLessThanOrEqual(2);
});

it('runs the model once when two replicas race, and charges a reclaimed lease exactly once', async () => {
  const f = await fixture();
  const a = f.generator(() => '11111111-1111-4111-8111-111111111111');
  const b = f.generator(() => '22222222-2222-4222-8222-222222222222');
  const results = await Promise.all([a.tick(), b.tick()]);
  expect(results.map(r => r.result).sort()).toEqual(['published', 'refused']);
  expect(f.model.complete).toHaveBeenCalledTimes(1);
  expect(await f.home()).toBeCloseTo(0.02, 4);

  const lease = await fixture();
  const claim = (runId: string, minutes: number) => lease.spendStore.claim(
    { runId, trigger: 'never', basis: 'x', now: new Date(Date.parse('2026-12-19T05:30:00Z') + minutes * minute), worstCaseDkk: 0.05 }, signal);
  expect(await claim('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 0)).toEqual({ ok: true });
  expect(await claim('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 1)).toEqual({ ok: false, reason: 'running' });
  // The first holder stalled past its lease. Its reservation is charged once and the run backs off.
  expect(await claim('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 6)).toMatchObject({ ok: false, reason: 'backoff' });
  expect(await lease.home()).toBeCloseTo(0.05, 4);
  const late = await lease.spendStore.settle({ runId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', now: new Date('2026-12-19T05:40:00Z'),
    outcome: 'published', basis: 'x', spend: { inputTokens: 1, outputTokens: 1, costDkk: 0.02 } }, signal);
  expect(late).toBe('lost');
  expect(await lease.home()).toBeCloseTo(0.05, 4);
});

it.each([[0.882924, false], [0.8829, true], [0.882901, false]] as const)(
  'uses the stored four-place quote for Home status, preflight and admission with %s already spent', async (spent, allowed) => {
    const f = await fixture();
    const now = new Date('2026-12-19T05:30:00Z');
    await f.proactive.settings.patch({ monthlyBudgetDkk: 1 });
    await f.proactive.spend.record({ runId: randomUUID(), month: '2026-12', estimatedDkk: spent, inputTokens: 1, outputTokens: 1, createdAt: now });
    f.model.quote.mockResolvedValue({ worstCaseDkk: 0.1170758 });
    const generator = f.generator();
    expect(await generator.admission(now)).toBe(allowed ? 'ok' : 'budget');
    expect((await generator.status(signal)).run === 'budget').toBe(!allowed);
    const claim = await f.spendStore.claim({ runId: randomUUID(), trigger: 'never', basis: 'a', now, worstCaseDkk: 0.1170758 }, signal);
    expect(claim.ok).toBe(allowed);
    expect((await f.backend.peek('2026-12', signal)).run.reservedDkk).toBe(allowed ? 0.1171 : 0);
  });

it('enforces the pause, a zero ceiling, the Home ceiling and the shared cap before any model call', async () => {
  const f = await fixture();
  const generator = f.generator();
  const patch = async (ceiling: number | null) => {
    const current = (await f.backend.peek('2026-12', signal)).settings.revision;
    const result = await f.backend.patchSettings(current, ceiling, signal);
    expect(result).not.toBe('conflict');
  };

  await f.proactive.settings.patch({ paused: true });
  expect((await generator.tick()).result).toBe('skipped');
  expect(await generator.status(signal)).toMatchObject({ run: 'paused' });
  await f.proactive.settings.patch({ paused: false });

  await patch(0);
  expect(await generator.tick()).toEqual({ result: 'refused', reason: 'disabled' });
  expect(await generator.status(signal)).toMatchObject({ run: 'budget', monthlyCeilingDkk: 0 });

  await patch(0.04);
  f.advance(11 * minute);
  expect(await generator.tick()).toEqual({ result: 'refused', reason: 'ceiling' });
  await patch(null);
  await f.proactive.settings.patch({ monthlyBudgetDkk: 0.04 });
  f.advance(11 * minute);
  expect(await generator.tick()).toEqual({ result: 'refused', reason: 'budget' });
  expect(f.model.complete).not.toHaveBeenCalled();
  expect(await f.home()).toBe(0);

  // A null ceiling inherits the shared cap and never raises it: a cap that fits the worst case lets the run through.
  await f.proactive.settings.patch({ monthlyBudgetDkk: 40 });
  f.advance(11 * minute);
  expect((await generator.tick()).result).toBe('published');
});

const headlines = async (f: Awaited<ReturnType<typeof fixture>>) => (await f.briefing.read(signal)).items.map(i => i.headline);
/** A PI wake's assessment, prepared now and published whenever the test says PI has finished. */
async function piAssessment(f: Awaited<ReturnType<typeof fixture>>, items: unknown[]) {
  const wake = (await f.briefing.prepare(await f.situation.read(signal), true, signal))!;
  expect(wake.stage({ items })).toBe(true);
  expect(wake.items()).toBe(items.length);
  return wake;
}

it('lands PI’s card after a quiet refresh published while PI was still thinking, without another paid run', async () => {
  const f = await fixture();
  const generator = f.generator();
  const wake = await piAssessment(f, [f.item]);
  f.model.complete.mockResolvedValue(emptyReply());
  expect(await generator.tick()).toMatchObject({ result: 'published' });
  expect(await wake.publish(signal)).toBe('published');
  expect(await headlines(f)).toEqual([f.item.headline]);
  f.advance(20 * minute);
  expect((await generator.tick()).result).toBe('skipped');
  expect(f.model.complete).toHaveBeenCalledTimes(1);
});

// PI publishes while the generator's own call is in flight. Only cards supersede cards.
it.each([
  { pi: 'cards', generator: 'nothing', result: 'published' },
  { pi: 'nothing', generator: 'cards', result: 'published' },
  { pi: 'cards', generator: 'cards', result: 'superseded' },
] as const)('PI publishes $pi while the generator returns $generator: the generator is $result', async expected => {
  const f = await fixture();
  const generator = f.generator();
  const theirs = { ...f.item, headline: 'PI noticed a new trail' };
  f.model.complete.mockImplementationOnce(async () => {
    expect(await (await piAssessment(f, expected.pi === 'cards' ? [theirs] : [])).publish(signal)).toBe('published');
    return expected.generator === 'cards' ? f.reply() : emptyReply();
  });
  expect(await generator.tick()).toMatchObject({ result: expected.result });
  expect(await headlines(f)).toEqual([expected.pi === 'cards' ? theirs.headline : f.item.headline]);
  f.advance(20 * minute);
  expect((await generator.tick()).result).toBe('skipped');
  expect(f.model.complete).toHaveBeenCalledTimes(1);
});

it('keeps newer cards over a PI result planned before them', async () => {
  const f = await fixture();
  const wake = await piAssessment(f, [{ ...f.item, headline: 'PI noticed a new trail' }]);
  await f.generator().tick();
  expect(await wake.publish(signal)).toBe('superseded');
  expect(await headlines(f)).toEqual([f.item.headline]);
});

it.each(['dismiss', 'down', 'source off', 'newer evidence'] as const)(
  'applies a later %s to what PI publishes after a quiet refresh', async change => {
    const f = await fixture();
    const generator = f.generator();
    await generator.tick();
    const see = async (text: string) => {
      const observedAt = new Date(Date.parse('2026-12-19T05:50:00Z')).toISOString();
      await f.situation.observe('calendar', { source: 'calendar', state: 'ok', reason: null, observedAt,
        facts: [{ ref: 'event:walk', kind: 'event', text, label: 'Walk', observedAt }] }, signal);
    };
    f.advance(20 * minute);
    await see('Walk at 14');
    const refId = (await f.situation.read(signal)).state!.refs.find(r => r.source === 'calendar')!.id;
    const walk = { ...f.item, headline: 'A walk fits the afternoon', body: 'Your walk is on today.', highlights: ['walk'],
      refIds: [refId] };
    const wake = await piAssessment(f, [walk, f.item]);
    if (change === 'newer evidence') await see('Walk moved to 16');
    f.model.complete.mockResolvedValue(emptyReply());
    await f.briefing.refresh(signal);
    await vi.waitFor(async () => expect((await f.briefing.inspect(signal)).queued).toBe(false));
    const [shown] = (await f.briefing.read(signal)).items;
    if (change === 'dismiss' || change === 'down') {
      await f.briefing.feedback(shown!.id, { expectedRevision: shown!.revision, action: change }, signal);
    }
    if (change === 'source off') await f.proactive.settings.patch({ sources: { calendar: false } });
    expect(await wake.publish(signal)).toBe('published');
    expect(await headlines(f)).toEqual({
      dismiss: [walk.headline], down: [walk.headline, f.item.headline],
      'source off': [f.item.headline], 'newer evidence': [f.item.headline],
    }[change]);
    if (change === 'down') expect((await f.briefing.read(signal)).items[1]!.feedback).toBe('down');
    // PI's older view never counts as news again; only the permission Dan changed afterwards does.
    f.advance(20 * minute);
    if (change !== 'source off') expect((await generator.tick()).result).toBe('skipped');
    expect(f.model.complete).toHaveBeenCalledTimes(2);
  });

it('leaves a refresh Dan asks for while PI is thinking to its own run', async () => {
  const f = await fixture();
  const generator = f.generator();
  const wake = await piAssessment(f, [f.item]);
  let release!: () => void;
  f.model.complete.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve(emptyReply()); }));
  expect((await f.briefing.refresh(signal)).outcome).toBe('queued');
  await vi.waitFor(() => expect(f.model.complete).toHaveBeenCalledTimes(1));
  expect(await wake.publish(signal)).toBe('published');
  expect((await f.briefing.inspect(signal)).queued).toBe(true);
  release();
  await vi.waitFor(async () => expect((await f.briefing.inspect(signal)).queued).toBe(false));
  expect(await headlines(f)).toEqual([f.item.headline]);
  expect(await generator.tick()).toMatchObject({ result: 'skipped' });
});

it('drops a result that PI replaced mid-run, but still records what was spent', async () => {
  const f = await fixture();
  const generator = f.generator();
  f.model.complete.mockImplementationOnce(async () => {
    const view = await f.situation.read(signal);
    const wake = (await f.briefing.prepare(view, false, signal))!;
    wake.stage({ items: [f.item] });
    await wake.publish(signal);
    return { text: JSON.stringify({ items: [f.item] }), dispatch: 'sent',
      usage: { inputTokens: 1, outputTokens: 1, costDkk: 0.02 } };
  });
  const outcome = await generator.tick();
  expect(outcome, JSON.stringify(outcome)).toMatchObject({ result: 'superseded' });
  expect((await f.briefing.read(signal)).items[0]!.headline).toBe(f.item.headline);
  expect(await f.home()).toBeCloseTo(0.02, 4);
  expect(await generator.status(signal)).toMatchObject({ run: 'idle', assessment: 'ready' });
});

it('serves status and settings on the strict routes without a model call', async () => {
  const f = await fixture();
  const generator = f.generator();
  const app = buildApp(config, undefined, { modules: [],
    auth: async () => ({ objectId: owner, tenantId: config.auth.tenantId, displayName: 'Fixture' }) });
  registerBriefingRoutes(app, owner, f.briefing, generator);
  const headers = { authorization: ['Bearer', 'owner.token.fixture'].join(' ') };
  try {
    expect((await app.inject({ url: '/home/briefing/status' })).statusCode).toBe(401);
    expect((await app.inject({ url: '/home/briefing/status?x=1', headers })).statusCode).toBe(400);
    const status = await app.inject({ url: '/home/briefing/status', headers });
    expect(status.headers['cache-control']).toContain('no-store');
    expect(status.json()).toEqual({ assessment: 'never', run: 'idle', generatedAt: null, retryAfterSeconds: null,
      revision: nilRevision, monthlyCeilingDkk: null, spentDkk: 0, reservedDkk: 0 });
    expect((await app.inject({ url: '/home/briefing', headers })).statusCode).toBe(200);
    expect(f.model.complete).not.toHaveBeenCalled();

    const patch = (payload: object) => app.inject({ method: 'PATCH', url: '/home/briefing/settings', headers, payload });
    expect((await patch({ expectedRevision: nilRevision, monthlyCeilingDkk: 5, extra: true })).statusCode).toBe(400);
    expect((await patch({ expectedRevision: nilRevision, monthlyCeilingDkk: 1001 })).statusCode).toBe(400);
    const ok = await patch({ expectedRevision: nilRevision, monthlyCeilingDkk: 5 });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ monthlyCeilingDkk: 5 });
    expect(ok.json().revision).not.toBe(nilRevision);
    const stale = await patch({ expectedRevision: nilRevision, monthlyCeilingDkk: 6 });
    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toMatchObject({ error: 'stale_settings', current: { monthlyCeilingDkk: 5, revision: ok.json().revision } });
    const cleared = await patch({ expectedRevision: ok.json().revision, monthlyCeilingDkk: null });
    expect(cleared.json()).toMatchObject({ monthlyCeilingDkk: null });
    expect((await app.inject({ method: 'POST', url: '/home/briefing/refresh', headers, payload: { force: true } })).statusCode).toBe(400);
  } finally { await app.close(); }
});

const emptyReply = () => ({ text: JSON.stringify({ items: [] }), dispatch: 'sent' as const,
  usage: { inputTokens: 5000, outputTokens: 500, costDkk: 0.02 } });

async function refreshWith(f: Awaited<ReturnType<typeof fixture>>, calls: number) {
  expect((await f.briefing.refresh(signal)).outcome).toBe('queued');
  await vi.waitFor(() => expect(f.model.complete).toHaveBeenCalledTimes(calls));
  await vi.waitFor(async () => expect(await f.briefing.inspect(signal)).toMatchObject({ queued: false }));
}

it('keeps a still-valid briefing through an empty assessment, advancing only generatedAt and never moving backwards', async () => {
  const f = await fixture();
  const generator = f.generator();
  await generator.tick();
  const before = await f.briefing.read(signal);
  f.advance(20 * minute);
  f.model.complete.mockImplementation(async () => emptyReply());
  await refreshWith(f, 2);
  const after = await f.briefing.read(signal);
  expect(after.items).toEqual(before.items);
  expect(Date.parse(after.generatedAt!)).toBeGreaterThan(Date.parse(before.generatedAt!));
  expect(await generator.status(signal)).toMatchObject({ assessment: 'ready', run: 'idle', generatedAt: after.generatedAt });

  // A replica whose clock lags still moves generatedAt strictly forward.
  f.advance(20 * minute);
  f.model.complete.mockImplementationOnce(async () => {
    f.set('2026-12-19T05:40:00Z');
    return emptyReply();
  });
  await refreshWith(f, 3);
  const skewed = await f.briefing.read(signal);
  expect(Date.parse(skewed.generatedAt!)).toBeGreaterThan(Date.parse(after.generatedAt!));
  expect(skewed.items).toEqual(before.items);

  // A failure or a skip leaves generatedAt alone.
  f.set('2026-12-19T07:00:00Z');
  f.model.complete.mockResolvedValue({ dispatch: 'sent' });
  await refreshWith(f, 4);
  expect((await f.briefing.read(signal)).generatedAt).toBe(skewed.generatedAt);
  expect(await generator.status(signal)).toMatchObject({ assessment: 'ready', run: 'failed' });
  expect((await f.briefing.read(signal)).items).toEqual(before.items);
});

it('publishes an empty assessment when nothing valid remains and respects a dismissal or revocation made mid-run', async () => {
  const f = await fixture();
  const generator = f.generator();
  await generator.tick();
  f.advance(20 * minute);
  const [item] = (await f.briefing.read(signal)).items;
  f.model.complete.mockImplementationOnce(async () => {
    await f.briefing.feedback(item!.id, { expectedRevision: item!.revision, action: 'dismiss' }, signal);
    return emptyReply();
  });
  await refreshWith(f, 2);
  expect((await f.briefing.read(signal)).items).toEqual([]);
  expect(await generator.status(signal)).toMatchObject({ assessment: 'empty', run: 'idle' });

  const g = await fixture();
  const second = g.generator();
  await second.tick();
  g.advance(20 * minute);
  g.model.complete.mockImplementationOnce(async () => {
    await g.proactive.settings.patch({ sources: { mail: false } });
    return emptyReply();
  });
  await refreshWith(g, 2);
  await g.proactive.settings.patch({ sources: { mail: true } });
  expect((await g.briefing.read(signal)).items).toEqual([]);
});

it('plans one bounded assessment before the last valid item lapses and keeps serving it when budget refuses', async () => {
  // Published in the late window, so no planned window opens before the item lapses at 21:30 Copenhagen.
  const f = await fixture('2026-12-19T14:30:00Z');
  const generator = f.generator();
  await generator.tick();
  const [item] = (await f.briefing.read(signal)).items;
  f.set('2026-12-19T19:50:00Z');
  expect((await generator.tick()).result).toBe('skipped');

  const current = (await f.backend.peek('2026-12', signal)).settings.revision;
  await f.backend.patchSettings(current, 0, signal);
  f.set('2026-12-19T20:05:00Z');
  expect(await generator.tick()).toEqual({ result: 'refused', reason: 'disabled' });
  expect((await f.briefing.read(signal)).items).toEqual([item]);
  expect(await generator.status(signal)).toMatchObject({ assessment: 'ready', run: 'budget' });
  expect(f.model.complete).toHaveBeenCalledTimes(1);

  await f.backend.patchSettings((await f.backend.peek('2026-12', signal)).settings.revision, null, signal);
  f.advance(11 * minute);
  expect(await generator.tick()).toMatchObject({ result: 'published', trigger: 'scheduled' });
  expect(f.model.complete).toHaveBeenCalledTimes(2);
  f.advance(minute);
  expect((await generator.tick()).result).toBe('skipped');
  expect(f.model.complete).toHaveBeenCalledTimes(2);
});

it('orders run states: pause over budget, a running run over its own reservation, unserviceable requests as unavailable', async () => {
  const f = await fixture();
  const generator = f.generator();
  let release!: () => void;
  f.model.complete.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve(f.reply()); }));
  await f.backend.patchSettings((await f.backend.peek('2026-12', signal)).settings.revision, 0.05, signal);
  const running = generator.tick();
  await vi.waitFor(() => expect(f.model.complete).toHaveBeenCalledTimes(1));
  // The ceiling equals the worst case, so the run's own reservation leaves no room, yet it is running.
  expect(await generator.status(signal)).toMatchObject({ run: 'running', reservedDkk: 0.05 });
  await f.proactive.settings.patch({ paused: true });
  expect(await generator.status(signal)).toMatchObject({ run: 'paused' });
  release();
  expect(await running).toMatchObject({ result: 'superseded' });
  expect((await f.briefing.read(signal)).items).toEqual([]);
  expect(await f.home()).toBeCloseTo(0.02, 4);
  await f.proactive.settings.patch({ paused: false });
  expect((await f.briefing.inspect(signal)).generatedAt).toBeNull();

  const g = await fixture();
  const idle = g.generator();
  g.advance(minute);
  await g.proactive.sources.upsert({ id: 'mail', label: 'Mail', enabled: true, state: 'stale', reason: 'source_stale',
    observedAt: '2026-12-19T05:30:00Z' });
  expect((await g.briefing.refresh(signal)).outcome).toBe('queued');
  expect(await idle.status(signal)).toMatchObject({ run: 'unavailable', assessment: 'never' });
  expect(g.model.complete).not.toHaveBeenCalled();

  const h = await fixture();
  const reader = h.generator();
  await reader.tick();
  expect(await reader.status(signal)).toMatchObject({ run: 'idle', assessment: 'ready' });
  const read = vi.spyOn(h.store, 'read').mockRejectedValue(new Error('sql down'));
  expect(await reader.status(signal)).toMatchObject({ run: 'unavailable', assessment: 'ready', spentDkk: null });
  read.mockRestore();
  expect(await reader.status(signal)).toMatchObject({ run: 'idle', spentDkk: 0.02 });
});

it('briefs on a day with health data and nothing due, and reads a restart that has not yet seen the text as unavailable, not quiet', async () => {
  const f = await fixture();
  await f.observe('');
  const observedAt = '2026-12-19T05:30:00Z';
  await f.situation.observe('health', { source: 'health', state: 'ok', reason: null, observedAt, facts: [
    { ref: 'health:training', identity: 'health:training', kind: 'health', label: 'training · progress', text: 'Squat up five kilos since June.', observedAt }] }, signal);
  const ref = (await f.situation.read(signal)).state!.refs.find(r => r.source === 'health')!;
  const item = { ...f.item, headline: 'Your squat keeps climbing', body: 'The progress since June is steady. Keep the next session light?',
    highlights: ['squat'], category: 'status', refIds: [ref.id] };
  f.model.complete.mockImplementationOnce(async () => ({
    text: JSON.stringify({ items: [{ ...item, expiresAt: '2026-12-19T11:30:00Z' }] }), dispatch: 'sent', usage: { inputTokens: 5000, outputTokens: 500, costDkk: 0.02 },
  }));

  // A process that has just started has the refs but not the text, so it neither guesses nor claims the day is quiet.
  const cold = createHomeBriefing({
    store: f.store, situation: { read: async s => ({ ...(await f.situation.read(s)), observed: new Map() }) },
    settings: () => f.proactive.settings.read(), instruction: async () => '', budget: async () => 'ok', now: () => new Date(observedAt),
  });
  const waiting = createHomeGenerator({ briefing: cold, store: f.spendStore, model: f.model, now: () => new Date(observedAt) });
  expect(await waiting.status(signal)).toMatchObject({ run: 'unavailable', assessment: 'never' });
  expect((await waiting.tick()).result).toBe('skipped');
  expect(f.model.complete).not.toHaveBeenCalled();

  const generator = f.generator();
  expect(await generator.status(signal)).toMatchObject({ run: 'idle' });
  expect(await generator.tick()).toEqual({ result: 'published', trigger: 'never' });
  expect(JSON.parse(f.model.complete.mock.calls[0]![0]).candidates).toEqual([
    expect.objectContaining({ source: 'health', evidence: 'Squat up five kilos since June.' })]);
  expect((await f.briefing.read(signal)).items).toMatchObject([{ headline: 'Your squat keeps climbing' }]);
});

it('charges nothing and releases the hold when no request left the process', async () => {
  const f = await fixture();
  const record = vi.spyOn(f.proactive.spend, 'record');
  f.model.complete.mockResolvedValue({ dispatch: 'none' });
  const generator = f.generator();
  expect(await generator.tick()).toMatchObject({ result: 'failed', reason: 'not_dispatched' });
  expect(await f.home()).toBe(0);
  expect(record).not.toHaveBeenCalled();
  expect(await generator.status(signal)).toMatchObject({ spentDkk: 0, reservedDkk: 0 });
  // The same holds for a port that threw before sending, once it reports so: the next attempt is only delayed by the backoff.
  f.advance(16 * minute);
  f.model.complete.mockImplementation(async () => f.reply());
  expect(await generator.tick()).toMatchObject({ result: 'published' });
  expect(await f.home()).toBeCloseTo(0.02, 4);
});

it('keeps the reservation as the charge, with no invented token counts, when a request may have been sent', async () => {
  for (const outcome of ['throws', 'unknown', 'sent'] as const) {
    const f = await fixture();
    const record = vi.spyOn(f.proactive.spend, 'record');
    if (outcome === 'throws') f.model.complete.mockRejectedValue(new Error('socket closed'));
    else f.model.complete.mockResolvedValue({ dispatch: outcome });
    const generator = f.generator();
    expect((await generator.tick()).result).toBe('failed');
    expect(await f.home()).toBeCloseTo(0.05, 4);
    expect(record).toHaveBeenCalledTimes(1);
    expect(record.mock.calls[0]![0]).toMatchObject({ inputTokens: 0, outputTokens: 0, estimatedDkk: 0.05, kind: 'home' });
    expect(await generator.status(signal)).toMatchObject({ spentDkk: 0, reservedDkk: 0.05 });
  }
});

it('releases the hold on an outright provider rejection but keeps it for an unknown outcome and counts observed usage as spent', async () => {
  const f = await fixture();
  const record = vi.spyOn(f.proactive.spend, 'record');
  f.model.complete.mockResolvedValue({ dispatch: 'rejected' });
  const generator = f.generator();
  expect(await generator.tick()).toMatchObject({ result: 'failed', reason: 'rejected' });
  expect(record).not.toHaveBeenCalled();
  expect(await f.home()).toBe(0);
  expect(await generator.status(signal)).toMatchObject({ spentDkk: 0, reservedDkk: 0 });

  // A later 5xx-style failure holds the cap but is not shown as billed cost, in status or in the reported total.
  f.advance(16 * minute);
  f.model.complete.mockResolvedValue({ dispatch: 'sent' });
  expect(await generator.tick()).toMatchObject({ result: 'failed', reason: 'no_result' });
  expect(await generator.status(signal)).toMatchObject({ spentDkk: 0, reservedDkk: 0.05 });
  expect(await f.proactive.spend.monthTotal('2026-12', 'reported')).toBe(0);

  // Observed usage after that is spent, and the hold stays separate.
  f.advance(61 * minute);
  f.model.complete.mockImplementation(async () => f.reply());
  expect(await generator.tick()).toMatchObject({ result: 'published' });
  expect(await generator.status(signal)).toMatchObject({ spentDkk: 0.02, reservedDkk: 0.05 });
  expect(await f.home()).toBeCloseTo(0.07, 4);
  expect(await f.proactive.spend.monthTotal('2026-12', 'reported')).toBeCloseTo(0.02, 4);
  expect(await f.proactive.spend.monthTotal('2026-12')).toBeCloseTo(0.07, 4);
});

it('invites an admitted PI wake to surface new evidence right after an empty routine refresh, in both orders without rework', async () => {
  const f = await fixture('2026-12-19T10:00:00Z');
  await f.proactive.settings.patch({ sources: { news: false, x: false } });
  await f.observe('');
  const generator = f.generator();
  expect(await generator.tick()).toEqual({ result: 'empty', trigger: 'never' });
  const wake = async () => f.briefing.prepare(await f.situation.read(signal), true, signal);
  f.advance(minute);
  expect(await wake()).toBeUndefined();

  await f.observe();
  const assessment = (await wake())!;
  const [ref] = (await f.situation.read(signal)).state!.refs;
  expect(assessment.stage({ items: [{ ...f.item, refIds: [ref!.id] }] })).toBe(true);
  expect(await assessment.publish(signal)).toBe('published');
  expect((await f.briefing.read(signal)).items).toHaveLength(1);
  f.advance(20 * minute);
  expect(await generator.tick()).toEqual({ result: 'skipped', reason: 'idle' });
  expect(f.model.complete).not.toHaveBeenCalled();
});

it('spends no automatic run on a changing night and keeps the day\'s windows and manual refresh', async () => {
  const f = await fixture('2026-12-18T23:00:00Z'); // 00:00 Copenhagen
  const generator = f.generator();
  for (let k = 0; k < 11; k += 1) {
    await f.observe(`Trail update ${k}.`);
    expect((await generator.tick()).result).not.toBe('published');
    f.advance(30 * minute);
  }
  expect(f.model.complete).not.toHaveBeenCalled();
  f.set('2026-12-19T05:00:00Z'); // 06:00, one refresh for the whole night
  expect(await generator.tick()).toMatchObject({ result: 'published' });
  f.advance(31 * minute);
  await f.observe('Trail update 12.');
  expect(await generator.tick()).toEqual({ result: 'published', trigger: 'material' });
  f.advance(20 * minute);
  await f.observe('Trail update 13.');
  expect(await generator.tick()).toEqual({ result: 'refused', reason: 'paced' });
  expect(await generator.status(signal)).toMatchObject({ run: 'idle' });
  expect((await f.briefing.refresh(signal)).outcome).toBe('queued');
  await vi.waitFor(() => expect(f.model.complete).toHaveBeenCalledTimes(3));
  await vi.waitFor(async () => expect((await generator.status(signal)).run).toBe('idle'));
  f.set('2026-12-19T10:00:00Z'); // 11:00 opens the next window
  await f.observe('Trail update 14.');
  expect(await generator.tick()).toMatchObject({ result: 'published', trigger: 'scheduled' });
});

it('does not pay for a plan that another replica or PI made obsolete before the claim', async () => {
  const f = await fixture();
  const first = f.generator();
  const stale = await f.briefing.plan(signal);
  expect(stale.kind).toBe('run');
  expect(await first.tick()).toEqual({ result: 'published', trigger: 'never' });
  expect(f.model.complete).toHaveBeenCalledTimes(1);
  const spent = await f.home();

  // Replica B planned before A published, and only now reaches its claim, in a later window.
  const replicaB = createHomeGenerator({ briefing: { ...f.briefing, plan: async () => stale }, store: f.spendStore, model: f.model, now: () => new Date('2026-12-19T10:00:00Z') });
  const record = vi.spyOn(f.proactive.spend, 'record');
  expect(await replicaB.tick()).toEqual({ result: 'skipped_stale', trigger: 'never' });
  expect(f.model.complete).toHaveBeenCalledTimes(1);
  expect(record).not.toHaveBeenCalled();
  expect(await f.home()).toBe(spent);
  expect(await replicaB.status(signal)).toMatchObject({ reservedDkk: 0, assessment: 'ready' });
  expect(f.model.quote).toHaveBeenCalled();
});

it('does not treat an unpriced model as free on a cold start, and a first status failure stays an error', async () => {
  const f = await fixture();
  await f.proactive.settings.patch({ monthlyBudgetDkk: 40 });
  // 0.03 DKK is left under the shared cap: less than one worst-case run, more than zero.
  await f.proactive.spend.record({ runId: randomUUID(), month: '2026-12', inputTokens: 1, outputTokens: 1,
    estimatedDkk: 39.97, createdAt: new Date('2026-12-19T04:00:00Z') });
  const cold = f.generator();
  expect(await cold.admission(new Date('2026-12-19T05:30:00Z'))).toBe('budget');
  expect(f.model.quote).toHaveBeenCalled();

  const unknown = await fixture();
  unknown.model.quote.mockResolvedValue('unavailable');
  const noModel = unknown.generator();
  expect(await noModel.admission(new Date('2026-12-19T05:30:00Z'))).toBe('unavailable');
  expect((await unknown.briefing.refresh(signal)).outcome).not.toBe('queued');

  const failing = await fixture();
  failing.model.quote.mockRejectedValue(new Error('catalogue down'));
  const first = failing.generator();
  expect(await first.admission(new Date('2026-12-19T05:30:00Z'))).toBe('unavailable');
  vi.spyOn(failing.store, 'read').mockRejectedValue(new Error('sql down'));
  await expect(first.status(signal)).rejects.toThrow('sql down');
});
