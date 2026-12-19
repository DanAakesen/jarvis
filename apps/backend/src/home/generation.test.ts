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
  let row: Awaited<ReturnType<BriefingStore['read']>> = null;
  const store: BriefingStore = {
    read: async () => structuredClone(row),
    async save(expected, state) {
      if ((row?.revision ?? null) !== expected) return false;
      row = { revision: randomUUID(), state: structuredClone(state) };
      return true;
    },
  };
  const generators: ReturnType<typeof createHomeGenerator>[] = [];
  const briefing = createHomeBriefing({
    store, situation, settings: () => proactive.settings.read(), preference: async () => 'Use short sentences.', now,
    budget: async () => (await generators[0]?.admission(at)) ?? 'unavailable',
    onRequested: () => generators[0]?.wake(),
  });
  const reply = () => ({
    text: JSON.stringify({ items: [{ ...item, expiresAt: new Date(at.getTime() + 6 * 60 * minute).toISOString() }] }), dispatched: true,
    usage: { inputTokens: 5000, outputTokens: 500, costDkk: 0.02 },
  }) as Awaited<ReturnType<HomeModel['complete']>>;
  const model = { worstCaseDkk: vi.fn(async () => 0.05), complete: vi.fn(async () => reply()) };
  const backend = createMemoryHomeBackend(proactive);
  const spendStore = createHomeGenerationStore(backend);
  const generator = (runId?: () => string) => {
    const created = createHomeGenerator({ briefing, store: spendStore, model, now, ...(runId ? { runId } : {}) });
    generators.push(created);
    return created;
  };
  return {
    briefing, situation, proactive, model, observe, item, generator, spendStore, backend, store, reply,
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
  await e.observe('');
  const empty = e.generator();
  expect(await empty.tick()).toEqual({ result: 'empty', trigger: 'never' });
  expect(e.model.complete).not.toHaveBeenCalled();
  expect(await e.home()).toBe(0);
  expect(await empty.status(signal)).toMatchObject({ assessment: 'empty', run: 'idle' });
});

it('bounds retries with backoff, blocks after repeated failures on one basis and lets a manual request through once', async () => {
  const f = await fixture();
  f.model.complete.mockResolvedValue({ dispatched: true });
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
  expect(await generator.status(signal)).toMatchObject({ run: 'failed', spentDkk: 0.15 });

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
  f.model.complete.mockResolvedValue({ dispatched: true });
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
    release = () => resolve({ text: JSON.stringify({ items: [f.item] }), dispatched: true,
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

it('drops a result that PI replaced mid-run, but still records what was spent', async () => {
  const f = await fixture();
  const generator = f.generator();
  f.model.complete.mockImplementationOnce(async () => {
    const view = await f.situation.read(signal);
    const wake = (await f.briefing.prepare(view, false, signal))!;
    wake.stage({ items: [f.item] });
    await wake.publish(signal);
    return { text: JSON.stringify({ items: [f.item] }), dispatched: true,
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
