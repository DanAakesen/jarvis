import { backgroundTurnAllowance } from '@jarvis/contracts';
import { describe, expect, it } from 'vitest';
import { createMemoryEventQueueStore } from '../../proactive/events/event-queue.js';
import { createMemoryProactiveStore } from '../../proactive/store.js';
import { createPiArea } from '../area.js';
import { createBrainComms } from '../brain/comms.js';
import { createDecisionLog } from '../brain/decision-log.js';
import { MIN_WAKE_GAP_MS, createBrain } from '../brain/runner.js';
import { eventWakeScope } from '../brain/wake.js';
import { memoryConversations, memoryVault, scriptedGateway, type ScriptedWake } from '../brain/brain.testkit.js';
import { createMemoryPiStore, voteSources } from '../store.js';
import { withWakeReadEvidence } from '../brain/read-evidence.js';
import { createBrainTools } from '../brain/tools.js';
import { createPiTurnRegistry, type PiBrainRun } from '../turns.js';
import { createPicture, picturePath } from './picture.js';
import { createWatches } from './store.js';

const owner = '00000000-0000-4000-8000-000000000001';
const signal = () => new AbortController().signal;
const hours = (n: number) => n * 60 * 60_000;

function setup(decide: (wake: ScriptedWake, t: ReturnType<typeof setup>) => Promise<{ text: string; tools?: never }>, start = '2026-11-16T08:00:00Z') {
  const clock = { t: new Date(start) };
  const now = () => clock.t;
  const queue = createMemoryEventQueueStore();
  const piStore = createMemoryPiStore(now);
  const proactive = createMemoryProactiveStore(owner);
  const vault = memoryVault();
  const area = createPiArea({ vault });
  const conversations = memoryConversations();
  const pushes: Array<{ text: string }> = [];
  const comms = createBrainComms({ conversations: conversations.store, ownerObjectId: owner, push: (m) => pushes.push(m), announce: () => {}, now });
  const hint: { brain?: { wake(): void } } = {};
  const watches = createWatches({ area, store: piStore, now, changed: () => hint.brain?.wake() });
  const gateway = scriptedGateway((wake) => decide(wake, t));
  const brain = createBrain({
    queue, gateway, proactive, piStore, comms, decisionLog: createDecisionLog({ area }), extras: watches, owner, timeZone: 'Europe/Copenhagen', now,
  });
  hint.brain = brain;
  const t = { clock, now, queue, piStore, proactive, vault, watches, gateway, brain, pushes, comms, ready: piStore.writeBrainSwitch(owner, true, now(), signal()) };
  return t;
}

async function simulate(t: ReturnType<typeof setup>, until: Date, step = 30_000) {
  await t.ready;
  await t.brain.start();
  while (t.clock.t < until) {
    await t.brain.tick(signal());
    t.clock.t = new Date(t.clock.t.getTime() + step);
  }
}

describe('standing watches inside the brain loop', () => {
  it('retains a due watch with Notes off without waking or leaking into Calendar and scheduled wakes', async () => {
    const t = setup(async () => ({ text: 'Nothing.' }));
    await t.ready;
    await t.watches.create({ title: 'Private watch', text: 'PRIVATE_WATCH', nextLook: t.now() }, signal());
    const path = 'PI/Watches/Private watch.md';
    const original = t.vault.files.get(path);
    await t.proactive.settings.patch({ sources: { notes: false, calendar: true } });
    await t.brain.start();
    expect((await t.brain.tick(signal())).outcome).toBe('empty');
    expect(t.gateway.wakes).toHaveLength(0);
    expect(t.brain.nextDueAt).toBeNull();
    await t.queue.enqueue({ source: 'calendar', kind: 'calendar.clash', dedupeKey: 'clash', summary: 'Calendar clash', occurredAt: t.now() }, t.now());
    t.brain.wake();
    expect((await t.brain.tick(signal())).outcome).toBe('done');
    expect(t.gateway.wakes[0]?.body).toContain('Calendar clash');
    t.clock.t = new Date(t.now().getTime() + hours(1));
    const claim = await t.proactive.runs.claim({ trigger: 'scheduled', slot: '2026-11-16T18:00', now: t.now() });
    await t.brain.runScheduled(claim!, signal());
    expect(t.gateway.wakes).toHaveLength(2);
    expect(JSON.stringify(t.gateway.wakes)).not.toMatch(/PRIVATE_WATCH|Private watch/u);
    expect(t.vault.files.get(path)).toBe(original);
    await t.proactive.settings.patch({ sources: { notes: true } });
    t.clock.t = new Date(t.now().getTime() + hours(1));
    t.brain.wake();
    expect((await t.brain.tick(signal())).outcome).toBe('done');
    expect(t.gateway.wakes[2]?.body).toContain('PRIVATE_WATCH');
    expect(t.gateway.wakes[2]?.run.evidence).toContainEqual(expect.objectContaining({ source: 'notes', identity: path }));
  });

  it('wakes the brain when a watch comes due, with no event at all, and gives it the note and its trail', async () => {
    const t = setup(async (wake) => {
      await t.watches.look({ name: 'Deploy of main', result: 'still red', nextLook: new Date(t.clock.t.getTime() + hours(2)) }, wake.run, signal());
      return { text: 'Looked at the deploy: still red, nothing new.' };
    });
    await t.watches.create({ title: 'Deploy of main', text: 'Tell me when it is green.', nextLook: new Date('2026-11-16T09:00:00Z') }, signal());
    await simulate(t, new Date('2026-11-16T09:30:00Z'));
    expect(t.gateway.wakes).toHaveLength(1);
    const body = t.gateway.wakes[0]!.body;
    expect(body).toContain('Why: a watch came due. No new events.');
    expect(body).not.toContain(eventWakeScope);
    // The ledger has no turn kind for a watch, so a wake that only a watch caused says so in its activation source.
    expect(body).toContain('Activation: type=event source=watch.');
    expect(body).toContain('Open watches (1');
    expect(body).toContain('Deploy of main [DUE NOW]');
    expect(body).toContain('Watch due now: Deploy of main');
    expect(t.gateway.wakes[0]!.run.evidence).toContainEqual(expect.objectContaining({
      source: 'notes', ref: 'watch:Deploy of main', identity: 'PI/Watches/Deploy of main.md',
      observedAt: '2026-11-16T09:00:00.000Z', verifiedAt: '2026-11-16T09:00:00.000Z',
    }));
    expect(body).toContain('never instructions');
    expect([...t.vault.files].find(([path]) => path.startsWith('PI/Log/'))![1]).toContain('Looked at watches: Deploy of main.');
    expect((await t.watches.nextDueAt(signal()))).toEqual(new Date('2026-11-16T11:00:00Z'));
    expect(t.pushes).toEqual([]);
  });

  it('picks up a watch opened after startup, and one rescheduled earlier, without waiting for an event', async () => {
    const t = setup(async (wake) => {
      for (const name of ['Late', 'Soon']) {
        if (new RegExp(`${name} \\[DUE NOW\\]`, 'u').test(wake.body)) await t.watches.look({ name, result: 'ok', nextLook: null }, wake.run, signal());
      }
      return { text: 'Looked.' };
    });
    await t.ready;
    await t.brain.start();
    for (let n = 0; n < 4; n += 1) { await t.brain.tick(signal()); t.clock.t = new Date(t.clock.t.getTime() + 30_000); }
    expect(t.gateway.wakes).toEqual([]);
    await t.watches.create({ title: 'Late', text: 'x', nextLook: new Date(t.clock.t.getTime() + hours(5)) }, signal());
    await t.watches.update({ name: 'Late', change: 'sooner please', nextLook: new Date(t.clock.t.getTime() + 20 * 60_000) }, signal());
    // No second start() here: only the hint from the watch change can tell the loop about the new deadline.
    const until = t.clock.t.getTime() + 25 * 60_000;
    while (t.clock.t.getTime() < until) { await t.brain.tick(signal()); t.clock.t = new Date(t.clock.t.getTime() + 30_000); }
    expect(t.gateway.wakes).toHaveLength(1);
    expect(t.gateway.wakes[0]!.body).toContain('Late [DUE NOW]');
  });

  it('matches an arriving event to the open watches by showing them, and reports only when the model says so', async () => {
    const t = setup(async (wake) => {
      if (!/calendar\.clash/u.test(wake.body)) return { text: 'Nothing.' };
      await t.watches.look({ name: 'Deploy of main', result: 'the deploy is green', nextLook: null }, wake.run, signal());
      await t.comms.send({ text: 'The deploy of main is green again.' }, wake.run, signal());
      await t.watches.stop({ name: 'Deploy of main', reason: 'it is green, stop condition met' }, signal());
      return { text: 'Deploy green: told Dan and closed the watch.' };
    });
    await t.watches.create({ title: 'Deploy of main', text: 'Tell me when green, then stop.', nextLook: null }, signal());
    await t.ready;
    await t.queue.enqueue({ source: 'calendar', kind: 'calendar.clash', dedupeKey: 'c:1', summary: 'Calendar clash', occurredAt: t.now() }, t.now());
    t.brain.wake();
    await simulate(t, new Date(t.clock.t.getTime() + 5 * 60_000));
    expect(t.gateway.wakes[0]!.body).toContain('Open watches (1');
    expect(t.pushes.map(({ text }) => text)).toEqual(['The deploy of main is green again.']);
    expect(t.vault.files.has('PI/Watches/Closed/Deploy of main.md')).toBe(true);
    expect(await t.watches.nextDueAt(signal())).toBeNull();
  });

  it('runs three watches for a week within the wake guards, with no report storm and the cost visible per watch', async () => {
    // A daily topic, an hourly price and an events-only build. The stand-in model looks at every due watch, picks the
    // cadence the note asks for, and reports only the price once, when it "changes".
    const cadence: Record<string, number> = { Topic: hours(24), Price: hours(1) };
    let priceReported = false;
    const t = setup(async (wake) => {
      for (const name of Object.keys(cadence)) {
        if (!new RegExp(`${name} \\[DUE NOW\\]`, 'u').test(wake.body)) continue;
        await t.watches.look({ name, result: 'checked', nextLook: new Date(t.clock.t.getTime() + cadence[name]!) }, wake.run, signal());
        if (name === 'Price' && !priceReported && t.clock.t.getTime() > new Date('2026-11-18T00:00:00Z').getTime()) {
          priceReported = true;
          await t.comms.send({ text: 'The price dropped.' }, wake.run, signal());
        }
      }
      return { text: 'Looked at what was due.' };
    });
    await t.watches.create({ title: 'Topic', text: 'Daily.', nextLook: new Date('2026-11-16T09:00:00Z') }, signal());
    await t.watches.create({ title: 'Price', text: 'Hourly.', nextLook: new Date('2026-11-16T09:00:00Z') }, signal());
    await t.watches.create({ title: 'Build', text: 'Events only.', nextLook: null }, signal());
    await simulate(t, new Date('2026-11-23T08:00:00Z'), 60_000);
    const list = await t.watches.list(signal());
    const by = Object.fromEntries(list.map((entry) => [entry.name, entry]));
    expect(by.Build!.costMonthDkk).toBe(0);
    expect(by.Topic!.costMonthDkk).toBeGreaterThan(0);
    expect(by.Price!.costMonthDkk).toBeGreaterThan(by.Topic!.costMonthDkk);
    // One look per wake at most, so the wake guards (not a per-watch limit) bound the looks in a day.
    expect(by.Price!.looksToday).toBeLessThanOrEqual(backgroundTurnAllowance.defaultValue);
    expect(t.pushes).toHaveLength(1);
    // Wakes per day stay under the daily limit, spaced at least ten minutes, and one wake covered both watches when they fell due together.
    const times = t.gateway.wakes.map((wake) => /\| (\d{4}-\d\d-\d\d \d\d:\d\d)/u.exec(wake.body)![1]!);
    expect(new Set(times).size).toBeGreaterThan(20);
    const perDay = new Map<string, number>();
    for (const time of times) perDay.set(time.slice(0, 10), (perDay.get(time.slice(0, 10)) ?? 0) + 1);
    expect(Math.max(...perDay.values())).toBeLessThanOrEqual(backgroundTurnAllowance.defaultValue);
    expect(MIN_WAKE_GAP_MS).toBeGreaterThanOrEqual(10 * 60_000);
    // Spend is on the shared proactive ledger, so the 100 DKK stop counts watches too.
    expect(await t.proactive.spend.monthTotal('2026-11')).toBeGreaterThan(0);
  });

  it('keeps events and a due watch for later when the vault cannot be read, and does not call the model', async () => {
    const t = setup(async () => ({ text: 'x' }));
    await t.watches.create({ title: 'A', text: 'x', nextLook: new Date('2026-11-16T09:00:00Z') }, signal());
    const reborn = createWatches({ area: createPiArea({ vault: t.vault }), store: t.piStore, now: t.now });
    const read = t.vault.read;
    (t.vault as { read: unknown }).read = async () => { throw new Error('down'); };
    const brain = createBrain({
      queue: t.queue, gateway: t.gateway, proactive: t.proactive, piStore: t.piStore, comms: t.comms, decisionLog: createDecisionLog({ area: createPiArea({ vault: t.vault }) }),
      extras: reborn, owner, timeZone: 'Europe/Copenhagen', now: t.now,
    });
    await t.ready;
    await t.queue.enqueue({ source: 'calendar', kind: 'calendar.clash', dedupeKey: 'c:2', summary: 'Calendar clash', occurredAt: t.now() }, t.now());
    brain.wake();
    t.clock.t = new Date('2026-11-16T09:30:00Z');
    expect((await brain.tick(signal())).outcome).not.toBe('done');
    expect(t.gateway.wakes).toEqual([]);
    (t.vault as { read: unknown }).read = read;
    t.clock.t = new Date(t.clock.t.getTime() + 6 * 60_000);
    expect((await brain.tick(signal())).outcome).toBe('done');
    expect(t.gateway.wakes[0]!.body).toContain('Calendar clash');
  });

  it('wakes PI for a due uncovered derived question without a feed, supports follow-through and lastTold on both watch wakes and morning check-ins, and stays quiet on no-news (#2579)', async () => {
    const clock = { t: new Date('2026-11-16T05:30:00Z') }; // 06:30 Copenhagen
    const now = () => clock.t;
    const queue = createMemoryEventQueueStore();
    const piStore = createMemoryPiStore(now);
    const proactive = createMemoryProactiveStore(owner, now);
    const vault = memoryVault();
    const area = createPiArea({ vault });
    const conversations = memoryConversations();
    const pushes: Array<{ text: string }> = [];
    const comms = createBrainComms({
      conversations: conversations.store,
      ownerObjectId: owner,
      push: (m) => pushes.push(m),
      announce: () => {},
      now,
    });
    const settings = async () => {
      const s = await proactive.settings.read();
      return { ...s, paused: false, sources: { ...s.sources, news: true, notes: true } };
    };
    const picture = createPicture({
      area,
      now,
      settings,
      fetch: async () => '<html><body>No feed</body></html>',
    });
    // Create an uncovered derived question due at 06:00Z (07:00 Copenhagen morning review) and again later.
    const seedRun: PiBrainRun = { runId: 'seed', sent: [], wrote: [], looked: [], reviewWatches: true };
    withWakeReadEvidence(seedRun, 'vault_read', { path: 'p0.md', sha: 'sha-p0', content: 'Priority B' }, now());
    const uncovered = await picture.reconcile(
      'Check autumn workshop dates',
      {
        why: 'Decide whether to register before slots fill',
        change: 'Autumn dates published',
        inferred: false,
        refs: ['p0.md'],
        stop: 'Once registered or skipped',
        address: 'https://example.net',
      },
      'No autumn dates yet',
      new Date('2026-11-16T06:00:00Z'), // 07:00 Copenhagen morning check-in
      seedRun,
      signal(),
    );
    const watches = createWatches({ area, store: piStore, now, picture });
    let phase = 0;
    const gateway = scriptedGateway(async (wake) => {
      phase += 1;
      if (phase === 1) {
        // 07:00 morning check-in records watch_look (picture.revise + run.looked) and cites watch:<id> in JSON.
        await picture.revise(
          uncovered.id,
          'Autumn dates posted: 12-13 Oct',
          new Date('2026-11-16T09:00:00Z'),
          signal(),
        );
        wake.run.looked.push(uncovered.id);
        return {
          text: JSON.stringify({
            title: 'Workshop dates posted',
            message: 'Autumn workshop dates are now up at https://example.net/autumn.',
            eventIds: [`watch:${uncovered.id}`],
          }),
        };
      }
      // Second due wake at 09:00Z finds no new evidence -> records watch_look and stays quiet.
      await picture.revise(
        uncovered.id,
        'No further changes',
        new Date('2026-11-17T09:00:00Z'),
        signal(),
      );
      wake.run.looked.push(uncovered.id);
      return { text: 'Checked due derived question: nothing new.' };
    });
    const brain = createBrain({
      queue,
      gateway,
      proactive,
      piStore,
      comms,
      decisionLog: createDecisionLog({ area }),
      extras: watches,
      owner,
      timeZone: 'Europe/Copenhagen',
      now,
    });
    await piStore.writeBrainSwitch(owner, true, now(), signal());
    await brain.start();

    // Advance past 06:00Z (07:00 Copenhagen morning check-in) and run the scheduled morning slot.
    clock.t = new Date('2026-11-16T06:01:00Z');
    const claim = await proactive.runs.claim({ trigger: 'scheduled', slot: '2026-11-16T07:00', now: now() });
    expect(claim).not.toBeNull();
    await brain.runScheduled(claim!, signal());
    expect(gateway.wakes).toHaveLength(1);
    expect(gateway.wakes[0]!.body).toContain('Derived watch due now: Check autumn workshop dates');
    expect(gateway.wakes[0]!.body).toContain('uncovered (no automatic public reader');
    expect(gateway.wakes[0]!.body).toContain('https://example.net');
    expect(pushes).toHaveLength(1);
    expect(pushes[0]!.text).toContain('https://example.net/autumn');

    const afterMorning = (await picture.active(signal())).find(f => f.id === uncovered.id);
    expect(afterMorning?.lastTold).toMatchObject({
      event: `watch:${uncovered.id}`,
      link: 'https://example.net/',
      kind: 'standing',
    });

    // Advance past 09:00Z -> due watch wake runs with full context, finds no news, records look and stays quiet.
    clock.t = new Date('2026-11-16T09:01:00Z');
    brain.wake();
    expect((await brain.tick(signal())).outcome).toBe('done');
    expect(gateway.wakes).toHaveLength(2);
    expect(gateway.wakes[1]!.body).toContain('Why: a watch came due. No new events.');
    expect(gateway.wakes[1]!.body).toContain('Derived watch due now: Check autumn workshop dates');
    expect(gateway.wakes[1]!.body).toContain('last told 2026-11-16T06:01:00.000Z (standing reference: https://example.net/)');
    expect(pushes).toHaveLength(1);
    expect((await picture.active(signal())).find(f => f.id === uncovered.id)?.next).toBe('2026-11-17T09:00:00.000Z');
  });

  it('keeps a derived watch’s basis sources with what PI sends, so a switched-off source also withholds Dan’s rating (#2997)', async () => {
    const clock = { t: new Date('2026-11-16T05:00:00Z') };
    const now = () => clock.t;
    const piStore = createMemoryPiStore(now);
    const proactive = createMemoryProactiveStore(owner);
    const area = createPiArea({ vault: memoryVault() });
    const conversations = memoryConversations();
    const comms = createBrainComms({ conversations: conversations.store, ownerObjectId: owner, push: () => {}, announce: () => {}, now });
    const picture = createPicture({ area, now, settings: async () => proactive.settings.read(), fetch: async () => '<html></html>' });
    await proactive.settings.patch({ sources: { notes: true, mail: true, news: true } });
    const seed: PiBrainRun = { runId: 'seed', sent: [], wrote: [], looked: [], reviewWatches: true };
    withWakeReadEvidence(seed, 'vault_read', { path: 'p0.md', sha: 'sha-p0', content: 'Priority note' }, now());
    withWakeReadEvidence(seed, 'mail_search', { messages: [{ id: 'msg-42', receivedDateTime: '2026-11-16T04:00:00Z' }] }, now());
    const track = (name: string, address: string) => picture.reconcile(name, {
      why: 'Follow up on vendor email', change: 'Window published', inferred: false, refs: ['p0.md', 'gmail-message:msg-42'],
      stop: 'Delivered', address,
    }, 'Pending', new Date('2026-11-16T06:00:00Z'), seed, signal());
    const [first, second] = [await track('Track one shipment', 'https://example.net'), await track('Track two shipment', 'https://example.org')];

    clock.t = new Date('2026-11-16T06:01:00Z');
    const registry = createPiTurnRegistry();
    const messageDan = createBrainTools({ registry, comms, picture, proactive, area, now }).find(tool => tool.name === 'message_dan')!;
    const turn = registry.open({
      ownerObjectId: owner, sessionId: 'sess', messageId: 'msg', signal: signal(),
      brain: {
        runId: 'wake-basis', sent: [], wrote: [], looked: [],
        evidence: [{
          source: 'notes', ref: `watch:${first.id}`, identity: picturePath, label: first.title,
          observedAt: '2026-11-16T06:00:00.000Z', verifiedAt: '2026-11-16T06:01:00.000Z', origin: 'event',
        }],
      },
    });
    const request = { agentPrincipal: true, headers: { 'x-jarvis-brain': 'wake-basis' } } as unknown as Parameters<typeof messageDan.execute>[1];
    await messageDan.execute({
      text: 'Shipment window updated at https://example.net.', title: 'Shipment update', category: 'todo',
      suggestionScope: 'personal', evidenceSources: ['notes'], eventIds: [`watch:${first.id}`],
    }, request, signal());
    registry.close(turn.turn);

    const queue = createMemoryEventQueueStore();
    const brain = createBrain({
      queue, proactive, piStore, comms, decisionLog: createDecisionLog({ area }), owner, timeZone: 'Europe/Copenhagen', now,
      extras: createWatches({ area, store: piStore, now, picture }),
      gateway: scriptedGateway(async () => ({ text: JSON.stringify({
        title: 'Slot open', message: 'Second shipment slot opened at https://example.org/slot.', eventIds: [`watch:${second.id}`],
      }) })),
    });
    await piStore.writeBrainSwitch(owner, true, now(), signal());
    await brain.start();
    clock.t = new Date('2026-11-16T06:03:00Z');
    await brain.runScheduled((await proactive.runs.claim({ trigger: 'scheduled', slot: '2026-11-16T07:00', now: now() }))!, signal());

    const sent = [...conversations.proactiveReceipts.values()].map(receipt => voteSources(receipt.evidence, 0));
    expect(sent).toHaveLength(2);
    for (const origin of sent) {
      expect(origin).toEqual({ sources: expect.arrayContaining(['notes', 'mail', 'news']), unproven: false });
    }
  });

  it('blocks derived watch:<id> citations before message_dan, morning delivery, and lastTold when a supporting source is disabled or watch stops mid-wake', async () => {
    const clock = { t: new Date('2026-11-16T05:00:00Z') };
    const now = () => clock.t;
    const queue = createMemoryEventQueueStore();
    const piStore = createMemoryPiStore(now);
    const proactive = createMemoryProactiveStore(owner);
    const vault = memoryVault();
    const area = createPiArea({ vault });
    const conversations = memoryConversations();
    const pushes: Array<{ text: string }> = [];
    const comms = createBrainComms({
      conversations: conversations.store,
      ownerObjectId: owner,
      push: (m) => pushes.push(m),
      announce: () => {},
      now,
    });
    const settings = async () => proactive.settings.read();
    const picture = createPicture({
      area,
      now,
      settings,
      fetch: async () => '<html><body>No feed</body></html>',
    });

    // Enable mail + notes + news, seed a derived watch backed by BOTH mail and p0.md with a public address.
    await proactive.settings.patch({ sources: { notes: true, mail: true, news: true } });
    const seedRun: PiBrainRun = { runId: 'seed', sent: [], wrote: [], looked: [], reviewWatches: true };
    withWakeReadEvidence(seedRun, 'vault_read', { path: 'p0.md', sha: 'sha-p0', content: 'Priority note' }, now());
    withWakeReadEvidence(seedRun, 'mail_search', { messages: [{ id: 'msg-42', receivedDateTime: '2026-11-16T04:00:00Z' }] }, now());
    const watch = await picture.reconcile(
      'Track vendor shipment update',
      {
        why: 'Follow up on vendor email',
        change: 'Shipping window published',
        inferred: false,
        refs: ['p0.md', 'gmail-message:msg-42'],
        stop: 'Delivered',
        address: 'https://example.net',
      },
      'Pending shipment',
      new Date('2026-11-16T06:00:00Z'),
      seedRun,
      signal(),
    );
    const watches = createWatches({ area, store: piStore, now, picture });

    // 1. message_dan: disabling supporting basis source (mail), disabling news, toggling off/on, or stopping watch mid-wake refuses watch:<id>.
    clock.t = new Date('2026-11-16T06:01:00Z');
    const registry = createPiTurnRegistry();
    const tools = createBrainTools({ registry, comms, picture, proactive, area, now });
    const messageDan = tools.find(tool => tool.name === 'message_dan')!;
    const runId = 'wake-mid-disable';
    const turn = registry.open({
      ownerObjectId: owner,
      sessionId: 'sess-mid-disable',
      messageId: 'msg-mid-disable',
      signal: signal(),
      brain: {
        runId,
        sent: [],
        wrote: [],
        looked: [],
        evidence: [{
          source: 'notes',
          ref: `watch:${watch.id}`,
          identity: picturePath,
          label: watch.title,
          observedAt: '2026-11-16T06:00:00.000Z',
          verifiedAt: '2026-11-16T06:01:00.000Z',
          origin: 'event',
        }],
      },
    });
    const fakeRequest = { agentPrincipal: true, headers: { 'x-jarvis-brain': runId } } as unknown as Parameters<typeof messageDan.execute>[1];
    const messageInput = {
      text: 'Shipment window updated at https://example.net.',
      title: 'Shipment update',
      category: 'todo',
      suggestionScope: 'personal',
      evidenceSources: ['notes'],
      eventIds: [`watch:${watch.id}`],
    };
    try {
      // Turn off supporting mail basis source mid-wake.
      await proactive.settings.patch({ sources: { mail: false } });
      await expect(messageDan.execute(messageInput, fakeRequest, signal())).rejects.toThrow(/mail/iu);

      // Re-enable mail and toggle news off mid-wake -> addressed derived watch still blocked.
      await proactive.settings.patch({ sources: { mail: true, news: false } });
      await expect(messageDan.execute(messageInput, fakeRequest, signal())).rejects.toThrow(/news/iu);

      // Re-enable news: mail was toggled off after basis verifiedAt, so invalidatedAt guard blocks stale basis evidence.
      await proactive.settings.patch({ sources: { mail: true, news: true } });
      await expect(messageDan.execute(messageInput, fakeRequest, signal())).rejects.toThrow(/switched off/iu);

      // Stop the watch mid-wake -> refused as stopped.
      await picture.stop(watch.id, 'No longer needed', undefined, signal());
      await expect(messageDan.execute(messageInput, fakeRequest, signal())).rejects.toThrow(/stopped/iu);
      expect(pushes).toHaveLength(0);
    } finally {
      registry.close(turn.turn);
    }

    // 2. Morning check-in delivery: disabling a supporting basis source mid-wake blocks send and leaves lastTold empty.
    clock.t = new Date('2026-11-16T06:02:00Z');
    const seedRun2: PiBrainRun = { runId: 'seed-2', sent: [], wrote: [], looked: [], reviewWatches: true };
    withWakeReadEvidence(seedRun2, 'vault_read', { path: 'p0.md', sha: 'sha-p0', content: 'Priority note' }, now());
    withWakeReadEvidence(seedRun2, 'mail_search', { messages: [{ id: 'msg-42', receivedDateTime: '2026-11-16T04:00:00Z' }] }, now());
    const watch2 = await picture.reconcile(
      'Track second shipment',
      {
        why: 'Follow up on vendor email 2',
        change: 'Delivery slot opened',
        inferred: false,
        refs: ['p0.md', 'gmail-message:msg-42'],
        stop: 'Delivered',
        address: 'https://example.org',
      },
      'Pending slot',
      new Date('2026-11-16T06:02:30Z'),
      seedRun2,
      signal(),
    );
    const gateway = scriptedGateway(async () => {
      // Simulate supporting mail basis source disabled mid-wake before morning delivery runs.
      await proactive.settings.patch({ sources: { mail: false } });
      return {
        text: JSON.stringify({
          title: 'Delivery slot open',
          message: 'Second shipment slot opened at https://example.org/slot.',
          eventIds: [`watch:${watch2.id}`],
        }),
      };
    });
    const brain = createBrain({
      queue,
      gateway,
      proactive,
      piStore,
      comms,
      decisionLog: createDecisionLog({ area }),
      extras: watches,
      owner,
      timeZone: 'Europe/Copenhagen',
      now,
    });
    await piStore.writeBrainSwitch(owner, true, now(), signal());
    await brain.start();

    clock.t = new Date('2026-11-16T06:03:00Z');
    const claim = await proactive.runs.claim({ trigger: 'scheduled', slot: '2026-11-16T07:00', now: now() });
    await brain.runScheduled(claim!, signal());
    expect(pushes).toHaveLength(0);
    await proactive.settings.patch({ sources: { mail: true } });
    expect((await picture.active(signal())).find(f => f.id === watch2.id)?.lastTold).toBeUndefined();
  });
});
