import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { buildApp } from '../app.js';
import { loadConfig } from '../config.js';
import { createMemoryProactiveStore } from '../proactive/store.js';
import { createMemoryPiSituationStore, createPiSituationService } from '../pi/situation.js';
import { registerBriefingRoutes } from './briefing-routes.js';
import { createHomeBriefing, type BriefingStore } from './briefing.js';

const signal = new AbortController().signal;
const config = loadConfig({ STATIC_WEB_APP_ORIGIN: 'https://fixture.azurestaticapps.net' });
const owner = config.auth.ownerObjectId;

async function fixture() {
  let at = new Date('2026-07-14T05:30:00Z');
  const now = () => at;
  const proactive = createMemoryProactiveStore(owner, now);
  const provider = vi.fn(() => { throw new Error('unexpected provider read'); });
  const situation = createPiSituationService({ owner, proactive, now, store: createMemoryPiSituationStore(),
    sources: [{ id: 'mail', label: 'Mail', read: provider }] });
  const observe = async (text: string) => {
    const observedAt = at.toISOString();
    await situation.observe('mail', { source: 'mail', state: 'ok', reason: null, observedAt,
      facts: text ? [{ ref: 'message:42', kind: 'mail', text, label: 'Private trail confirmation', observedAt }] : [] }, signal);
  };
  await observe('A new walking trail opens tomorrow.');
  const ref = (await situation.read(signal)).state!.refs[0]!;
  const item = { headline: 'A new trail opens tomorrow', body: 'It connects the two routes you liked. Compare them?',
    highlights: ['new trail'], expiresAt: '2026-07-14T19:00:00Z',
    category: 'suggestion', scope: 'personal', refIds: [ref.id] };
  let row: Awaited<ReturnType<BriefingStore['read']>> = null;
  const store: BriefingStore = {
    read: async () => structuredClone(row),
    async save(expected, state) {
      if ((row?.revision ?? null) !== expected) return false;
      row = { revision: randomUUID(), state: structuredClone(state) };
      return true;
    },
  };
  const budget = vi.fn(async (): Promise<'ok' | 'budget'> => 'ok');
  const create = () => createHomeBriefing({ store, situation, settings: () => proactive.settings.read(),
    preference: async () => 'Use short sentences.', budget, now });
  const service = create();
  const prepare = async (changed = false) => service.prepare(await situation.read(signal), changed, signal);
  const publish = async () => {
    const assessment = await prepare();
    expect(assessment!.stage({ items: [item] })).toBe(true);
    await assessment!.publish(signal);
    return (await service.read(signal)).items[0]!;
  };
  return { create, situation, service, budget, observe, prepare, publish, provider, item, proactive, set: (iso: string) => { at = new Date(iso); } };
}

it('serves only owner data, rejects private fields, serializes competing feedback and queues one refresh without reading providers', async () => {
  const { service, publish, create, provider, prepare, item } = await fixture();
  const app = buildApp(config, undefined, { modules: [],
    auth: async () => ({ objectId: owner, tenantId: config.auth.tenantId, displayName: 'Fixture' }) });
  registerBriefingRoutes(app, owner, service);
  const headers = { authorization: ['Bearer', 'owner.token.fixture'].join(' ') };
  const url = '/home/briefing';
  const post = (path: string, payload: object) => app.inject({ method: 'POST', url: url + path, headers, payload });
  try {
    expect((await app.inject({ url })).statusCode).toBe(401);
    expect((await app.inject({ url: url + '?refresh=1', headers })).statusCode).toBe(400);
    expect((await post('/refresh', { force: true })).statusCode).toBe(400);
    const first = await publish();
    const response = await app.inject({ url, headers });
    expect(response.headers['cache-control']).toContain('no-store');
    expect(response.json()).toMatchObject({ state: 'ready', items: [first] });
    expect(response.body).not.toContain('refIds');
    const path = '/' + first.id + '/feedback';
    const feedback = { expectedRevision: first.revision, action: 'up' };
    expect((await post(path, { ...feedback, text: 'do this' })).statusCode).toBe(400);
    const votes = await Promise.all([post(path, feedback), post(path, feedback)]);
    expect(votes.map(r => r.statusCode).sort()).toEqual([200, 409]);
    expect(votes.find(r => r.statusCode === 409)!.json()).toMatchObject({ error: 'stale_briefing', current: { items: [{ feedback: 'up' }] } });
    const refreshed = await Promise.all([post('/refresh', {}), post('/refresh', {})]);
    expect(refreshed.map(r => r.json().outcome).sort()).toEqual(['coalesced', 'queued']);
    const assessment = (await prepare())!;
    expect(assessment.prompt).toContain('"up"');
    expect(assessment.stage({ items: [item] })).toBe(true);
    const current = (await create().read(signal)).items[0]!;
    expect((await post(path, { expectedRevision: current.revision, action: 'dismiss' })).json().state).toBe('empty');
    await assessment.publish(signal);
    expect((await create().read(signal)).items).toEqual([]);
    expect((await prepare())!.stage({ items: [{ ...item, headline: 'Reworded new trail' }] })).toBe(false);
    expect(provider).not.toHaveBeenCalled();
  } finally { await app.close(); }
});

it('keeps a second item with a different primary when its supporting evidence was dismissed', async () => {
  const { situation, prepare, service, item } = await fixture();
  const observedAt = '2026-07-14T05:30:00Z';
  await situation.observe('calendar', { source: 'calendar', state: 'ok', reason: null, observedAt,
    facts: [{ ref: 'event:1', kind: 'event', text: 'Walk starts at 11', label: 'Walk', observedAt }] }, signal);
  const event = (await situation.read(signal)).state!.refs.find(ref => ref.source === 'calendar')!;
  const second = { ...item, headline: 'A new trail near your walk', refIds: [event.id, ...item.refIds] };
  const wake = (await prepare())!;
  expect(wake.stage({ items: [item, second] })).toBe(true);
  await wake.publish(signal);
  const [first, other] = (await service.read(signal)).items;
  const result = await service.feedback(first!.id, { expectedRevision: first!.revision, action: 'dismiss' }, signal);
  expect(result).toMatchObject({ items: [other] });
});

it('refuses invented references, copied labels, invalid highlights and duplicates, and discards a correction during composition', async () => {
  const { prepare, item, observe, service, set } = await fixture();
  const wake = (await prepare())!;
  for (const change of [{ refIds: ['mail:madeup'] }, { body: 'Private trail confirmation' },
    { highlights: ['New trail'] }, { body: 'https://fixture.invalid' }, { headline: 'A new trail costs 5,000 DKK' }, { expiresAt: '2026-07-13T21:00:00Z' }]) {
    expect(wake.stage({ items: [{ ...item, ...change }] })).toBe(false);
  }
  expect(wake.stage({ items: [item, item] })).toBe(false);
  expect(wake.stage({ items: [item] })).toBe(true);
  set('2026-07-14T05:31:00Z');
  await observe('Opening cancelled.');
  await wake.publish(signal);
  expect((await service.read(signal)).generatedAt).toBeNull();
});

it.each(['switch', 'category', 'stale', 'expiry', 'resolved', 'corrected'])('revalidates %s on display and follow-up', async reason => {
  const { publish, proactive, set, observe, service } = await fixture();
  const item = await publish();
  expect(await service.resolve(item, signal)).toEqual({ headline: item.headline, body: item.body });
  set('2026-07-14T06:00:00Z');
  if (reason === 'switch') await proactive.settings.patch({ sources: { mail: false } });
  if (reason === 'category') await proactive.settings.patch({ categories: { suggestion: false } });
  if (reason === 'expiry') set(item.expiresAt);
  if (reason === 'stale') await proactive.sources.upsert({ id: 'mail', label: 'Mail', enabled: true, state: 'stale',
    reason: 'source_stale', observedAt: '2026-07-14T06:00:00Z' });
  if (reason === 'resolved' || reason === 'corrected') await observe(reason === 'resolved' ? '' : 'Cancelled.');
  expect((await service.read(signal)).items).toEqual([]);
  expect(await service.resolve(item, signal)).toBe('stale');
});

it('uses Copenhagen windows across summer time and checks budget, pause, cooldown and admitted changes', async () => {
  const { service, budget, proactive, prepare, set, publish } = await fixture();
  await publish();
  expect(await prepare(true)).toBeUndefined();
  budget.mockResolvedValueOnce('budget');
  expect((await service.refresh(signal)).outcome).toBe('budget');
  await proactive.settings.patch({ paused: true });
  expect((await service.refresh(signal)).outcome).toBe('paused');
  expect(await prepare(true)).toBeUndefined();
  await proactive.settings.patch({ paused: false });
  expect((await service.refresh(signal)).outcome).toBe('queued');
  await publish();
  expect((await service.refresh(signal)).outcome).toBe('cooldown');
  set('2026-07-14T06:00:00Z');
  expect(await prepare()).toBeUndefined();
  expect(await prepare(true)).toBeDefined();
  set('2026-07-14T09:30:00Z');
  await publish();
  expect(await prepare()).toBeUndefined();
  set('2026-07-14T13:30:00Z');
  const late = (await prepare())!;
  expect(late.stage({ items: [] })).toBe(true);
  await late.publish(signal);
  expect((await service.read(signal)).items).toEqual([]);
});
