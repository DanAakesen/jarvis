import { Writable } from 'node:stream';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../app.js';
import { loadConfig } from '../config.js';
import { InternalSettingConflict } from '../core/settings.js';
import { createLogger } from '../logging.js';
import { createPiArea } from '../pi/area.js';
import { memoryConversations, memoryVault, scriptedGateway } from '../pi/brain/brain.testkit.js';
import { createBrainComms } from '../pi/brain/comms.js';
import { createDecisionLog } from '../pi/brain/decision-log.js';
import { holdWhileRehearsing } from '../pi/brain/rehearsal.js';
import { createBrainRouteGate } from '../pi/brain/route.js';
import { createBrain } from '../pi/brain/runner.js';
import { createMemoryPiStore } from '../pi/store.js';
import { shutdown } from '../shutdown.js';
import { registerProactive } from './composition.js';
import { outreachRevision } from './feedback.js';
import { registerItemRoutes } from './item-routes.js';
import { createMemoryProactiveStore } from './store.js';
import type { EventConsumer } from './events/wiring.js';
import type { OutreachStore } from './events/outreach-store.js';

const OWNER = '11111111-1111-4111-8111-111111111111';
// 07:00 in Copenhagen on 16 November 2026.
const SLOT_TIME = new Date('2026-11-16T06:00:30.000Z');

type SweepClaim = Parameters<NonNullable<EventConsumer['runScheduled']>>[0];

async function build(options: {
  brain?: (runScheduled: (claim: SweepClaim) => Promise<void>) => EventConsumer;
  run?: (claim: SweepClaim) => Promise<void>;
  wakePreflightDkk?: () => number | null;
}) {
  const app = Fastify();
  app.decorateRequest('principal', null);
  app.addHook('onRequest', async (request) => { (request as unknown as { principal: unknown }).principal = { objectId: OWNER }; });
  const store = createMemoryProactiveStore(OWNER);
  // A sweep that ends normally leaves its run row finished, as the brain does.
  const finishing = async (claim: SweepClaim) => { await store.runs.finish(claim.run.id, claim.generation, 'done', null, 0, SLOT_TIME); };
  const runScheduled = vi.fn(options.run ?? finishing);
  const warn = vi.fn();
  registerProactive(app as never, {
    enabled: true, ownerObjectId: OWNER, store, now: () => SLOT_TIME, logger: { warn, info: vi.fn(), error: vi.fn() } as never,
    ...(options.brain ? { brain: () => options.brain!(runScheduled) } : {}),
    ...(options.wakePreflightDkk ? { piWakePreflightDkk: options.wakePreflightDkk } : {}),
  });
  await app.ready();
  return { app, store, runScheduled, warn };
}

const brainWith = (runScheduled: (claim: SweepClaim) => Promise<void>): EventConsumer => ({
  wake() {}, async start() {}, async tick() {}, runScheduled,
});

function bareApp(): FastifyInstance {
  const app = Fastify();
  app.decorateRequest('principal', null);
  app.addHook('onRequest', async (request) => { (request as unknown as { principal: unknown }).principal = { objectId: OWNER }; });
  return app;
}

/** The composition `index.ts` uses: the real brain, held while a rehearsal runs, behind the real route gate. */
async function buildHeldBrain(
  readRoute: () => Promise<string | undefined>, now = () => SLOT_TIME,
  prepare?: (store: ReturnType<typeof createMemoryProactiveStore>) => void,
  app = bareApp(),
) {
  const store = createMemoryProactiveStore(OWNER);
  prepare?.(store);
  const piStore = createMemoryPiStore(now);
  await piStore.writeBrainSwitch(OWNER, true, SLOT_TIME, new AbortController().signal);
  const comms = createBrainComms({
    conversations: memoryConversations().store, ownerObjectId: OWNER, push: () => {}, announce: () => {}, now,
  });
  const gateway = scriptedGateway(async () => ({ text: '{"message":"Good morning.","quiet":{}}' }));
  let brain: ReturnType<typeof holdWhileRehearsing> | undefined;
  registerProactive(app as never, {
    enabled: true, ownerObjectId: OWNER, store, now,
    brain: (queue) => (brain = holdWhileRehearsing(createBrain({
      queue, gateway, proactive: store, piStore, comms,
      decisionLog: createDecisionLog({ area: createPiArea({ vault: memoryVault() }) }), owner: OWNER, timeZone: 'Europe/Copenhagen', now,
      route: createBrainRouteGate({ readInternal: readRoute }, ['legacy']),
    }), () => false)),
  });
  // `index.ts` registers the database's close after this composition; Fastify runs close hooks last registered first.
  const database = { closed: false };
  app.addHook('onClose', async () => { database.closed = true; });
  await app.ready();
  const checkNow = () => app.inject({ method: 'POST', url: '/proactive/runs', headers: { authorization: 'Bearer owner.test.token' } });
  const manualRuns = async () => (await store.runs.list(10)).filter((run) => run.trigger === 'manual');
  return { app, store, checkNow, manualRuns, database, wakes: gateway.wakes, brainBusy: () => brain?.busy };
}

const realTimeout = setTimeout; // taken before any test fakes the clock

/** Unlike `vi.waitFor`, which moves a faked clock on every poll, this leaves the clock where the test put it. */
async function until(check: () => unknown) {
  const giveUp = Date.now() + 10_000;
  for (;;) {
    try {
      await check();
      return;
    } catch (error) {
      if (Date.now() > giveUp) throw error;
    }
    await new Promise((resolve) => realTimeout(resolve, 10));
  }
}

/** Past PI's minimum gap, with the next check's run unable to read the route after the claim. */
async function blockedNextCheck(intoInterval = 0, app = bareApp()) {
  const clock = { time: SLOT_TIME.getTime() };
  let reads = 0;
  let failingRead = 0;
  const built = await buildHeldBrain(async () => {
    reads += 1;
    if (reads === failingRead) throw new Error('database unavailable');
    return undefined;
  }, () => new Date(clock.time), undefined, app);
  await until(async () => expect(await built.store.runs.latest()).toMatchObject({ slot: '2026-11-16T07:00', status: 'done' }));
  await until(() => expect(built.brainBusy()).toBe(false)); // the next tick writes no release while the sweep's run is in flight
  clock.time += 60 * 60_000; // past PI's minimum gap after the morning sweep
  if (intoInterval) await vi.advanceTimersByTimeAsync(intoInterval); // into the scheduler's 30 s interval
  failingRead = reads + 2;
  return { ...built, clock };
}

/**
 * Check now whose run cannot read the route after the claim, while neither the run nor the route can write its release.
 * `recover` is the database answering again.
 */
async function lostRelease(intoInterval = 0, app = bareApp()) {
  const built = await blockedNextCheck(intoInterval, app);
  const { store, checkNow, manualRuns, wakes } = built;
  const write = store.runs.finish.bind(store.runs);
  const database = { up: false, write };
  const finish = vi.spyOn(store.runs, 'finish').mockImplementation(async (...args) => {
    if (!database.up || built.database.closed) throw new Error('database unavailable');
    return write(...args);
  });
  const wakesBefore = wakes.length;
  expect((await checkNow()).statusCode).toBe(202);
  await until(() => expect(finish).toHaveBeenCalledTimes(2)); // the run's own write, then the route's
  expect(wakes).toHaveLength(wakesBefore);
  const [refused] = await manualRuns();
  expect(refused).toMatchObject({ status: 'running' });
  return { ...built, finish, refused: refused!, wakesBefore, recover: () => { database.up = true; } };
}

const unanswered = <T = boolean>() => new Promise<T>(() => {});

/** The shutdown `index.ts` runs, with its own deadline; `outcome` says how it ended, if it has. */
function beginShutdown(app: unknown) {
  const state = { outcome: 'pending' };
  void shutdown(app as never).then(() => { state.outcome = 'stopped'; }, () => { state.outcome = 'timed out'; });
  return state;
}

/** The real app, where the reply notification pass ahead of the scheduler in the shutdown takes `stop`, by default for ever. */
function appStuckElsewhere(stop = () => unanswered<void>()) {
  const config = loadConfig({ STATIC_WEB_APP_ORIGIN: 'https://fixture.azurestaticapps.net' });
  const output = new Writable({ write(_chunk, _encoding, done) { done(); } });
  return buildApp(config, createLogger(config, undefined, output), {
    auth: async () => ({ objectId: OWNER, tenantId: OWNER, displayName: 'Owner' }),
    replyNotificationWorker: { notify() {}, runOnce: async () => 0, start() {}, stop },
  }) as unknown as FastifyInstance;
}

describe('proactive composition: a release the database did not take', () => {
  it('is written before the next check, which costs no allowance and runs at once', async () => {
    const { app, store, checkNow, manualRuns, wakes, wakesBefore, finish, refused, recover } = await lostRelease();
    recover();
    expect((await checkNow()).statusCode).toBe(202);
    await vi.waitFor(async () => expect((await manualRuns()).map((run) => run.status).sort()).toEqual(['done', 'skipped']));
    expect(await manualRuns()).toContainEqual(expect.objectContaining({ id: refused.id, status: 'skipped', reason: 'route_blocked' }));
    expect(finish.mock.calls.filter(([id]) => id === refused.id).map(([, generation, status]) => [generation, status]))
      .toEqual([[1, 'skipped'], [1, 'skipped'], [1, 'skipped']]);
    expect(wakes).toHaveLength(wakesBefore + 1);
    expect(await store.runs.countManualSince(new Date(0))).toBe(1);
    await app.close();
  });

  it('is retried by itself, with a longer wait each time, and stops once written', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { app, store, manualRuns, finish, recover } = await lostRelease();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(finish).toHaveBeenCalledTimes(3);
      recover();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(finish).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(finish).toHaveBeenCalledTimes(4);
      expect(await manualRuns()).toEqual([expect.objectContaining({ status: 'skipped', reason: 'route_blocked' })]);
      expect(await store.runs.countManualSince(new Date(0))).toBe(0);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(finish.mock.calls.length).toBe(4);
      await app.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('never moves a run that another holder has taken over meanwhile', async () => {
    const { app, store, checkNow, manualRuns, clock, refused, recover } = await lostRelease();
    clock.time += 11 * 60_000; // the lease ran out
    const successor = (await store.runs.claim({ trigger: 'manual', slot: null, now: new Date(clock.time) }))!;
    recover();
    expect((await checkNow()).json()).toMatchObject({ error: 'already_running', run: { id: successor.run.id } });
    expect(await manualRuns()).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: refused.id, status: 'skipped', reason: 'route_blocked' }),
      expect.objectContaining({ id: successor.run.id, status: 'running' }),
    ]));
    await app.close();
  });

  it.each([
    ['answers again, writing it while it is still open', true, 'skipped'],
    ['never answers, without holding the close', false, 'running'],
  ])('gets one last write at shutdown when the database %s', async (_name, answers, status) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { app, manualRuns, database, finish, recover } = await lostRelease();
      if (answers) {
        recover();
        const write = finish.getMockImplementation()!;
        finish.mockImplementation(async (...args) => {
          if (database.closed) throw new Error('connection closed');
          return write(...args);
        });
      } else {
        finish.mockImplementation(() => new Promise<boolean>(() => {}));
      }
      const closing = app.close();
      await until(() => expect(finish.mock.calls.length).toBeGreaterThan(2));
      await vi.advanceTimersByTimeAsync(2_000);
      await closing;
      expect(await manualRuns()).toEqual([expect.objectContaining({ status })]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['long after the shutdown began and the write is answered', 3_000, true, { status: 'skipped', reason: 'route_blocked' }],
    ['long after the shutdown began and the write is never answered', 3_000, false, { status: 'running' }],
    ['after every release wait has ended', 4_200, false, { status: 'running' }],
  ])('drains when a Check now releases %s', async (_name, releasedAt, answers, row) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const clock = { time: SLOT_TIME.getTime() };
      let reads = 0;
      let heldRead = 0;
      let fail!: (error: Error) => void;
      const held = new Promise<never>((_resolve, reject) => { fail = reject; });
      const { app, store, checkNow, manualRuns, database } = await buildHeldBrain(async () => {
        reads += 1;
        return reads === heldRead ? held : undefined;
      }, () => new Date(clock.time));
      await until(async () => expect(await store.runs.latest()).toMatchObject({ status: 'done' }));
      clock.time += 60 * 60_000;
      const write = store.runs.finish.bind(store.runs);
      // The run's own write is refused; the route's is not answered at once, if at all.
      const finish = vi.spyOn(store.runs, 'finish')
        .mockImplementation(async (...args) => {
          if (!answers) return unanswered();
          await new Promise((resolve) => setTimeout(resolve, 100));
          if (database.closed) throw new Error('connection closed');
          return write(...args);
        })
        .mockRejectedValueOnce(new Error('database unavailable'));
      heldRead = reads + 2;
      expect((await checkNow()).statusCode).toBe(202);
      await until(() => expect(reads).toBe(heldRead));
      const stopping = beginShutdown(app);
      await vi.advanceTimersByTimeAsync(releasedAt);
      fail(new Error('database unavailable'));
      await until(() => expect(finish).toHaveBeenCalledTimes(2));
      await vi.advanceTimersByTimeAsync(4_500 - releasedAt); // 4.5 s of the 5 s the shutdown has
      expect(stopping.outcome).toBe('stopped');
      expect(await manualRuns()).toEqual([expect.objectContaining(row)]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['the next check', 'shutdown'])('from a morning sweep is written by %s', async (next) => {
    let claimed = false;
    let up = false;
    let writes = 0;
    // Replaced by the built app's flag below; a sweep's write can happen before the build returns.
    let database = { closed: false };
    const built = await buildHeldBrain(async () => {
      if (!up && claimed) throw new Error('database unavailable');
      return undefined;
    }, () => SLOT_TIME, (store) => {
      const claim = store.runs.claim.bind(store.runs);
      store.runs.claim = async (input) => { const taken = await claim(input); claimed = true; return taken; };
      const finish = store.runs.finish.bind(store.runs);
      store.runs.finish = async (...args) => {
        writes += 1;
        if (!up || database.closed) throw new Error('database unavailable');
        return finish(...args);
      };
    });
    database = built.database;
    const { app, store, checkNow, manualRuns, wakes } = built;
    await vi.waitFor(() => expect(writes).toBe(2));
    expect(wakes).toEqual([]);
    up = true;
    if (next === 'shutdown') {
      await app.close();
    } else {
      expect((await checkNow()).statusCode).toBe(202);
      await vi.waitFor(async () => expect(await manualRuns()).toEqual([expect.objectContaining({ status: 'done' })]));
    }
    expect((await store.runs.list(10)).find((run) => run.slot !== null))
      .toMatchObject({ status: 'skipped', reason: 'route_blocked' });
    if (next !== 'shutdown') await app.close();
  });
});

describe('proactive composition: a restart while a release write is never answered', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }); });
  afterEach(() => { vi.useRealTimers(); });

  it('keeps the allowance when the sweeps\' tick is waiting on that write', async () => {
    const { app, store, manualRuns, finish, recover } = await lostRelease(12_000);
    await vi.advanceTimersByTimeAsync(15_000); // refused again after 1, 3, 7 and 15 s
    expect(finish).toHaveBeenCalledTimes(6);
    recover();
    finish.mockImplementationOnce(() => unanswered());
    await vi.advanceTimersByTimeAsync(3_000); // the tick, 18 s after the check
    expect(finish).toHaveBeenCalledTimes(7);
    const stopping = beginShutdown(app);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(stopping.outcome).toBe('stopped');
    expect(await manualRuns()).toEqual([expect.objectContaining({ status: 'skipped', reason: 'route_blocked' })]);
    expect(await store.runs.countManualSince(new Date(0))).toBe(0);
  });

  it.each([
    ['stops in time', bareApp, 'stopped'],
    ['gets no further than its deadline because something else never ends', appStuckElsewhere, 'timed out'],
  ])('writes a sweep\'s release before the database closes, and the shutdown %s', async (_name, makeApp, outcome) => {
    let claimed = false;
    let writes = 0;
    let database = { closed: false };
    const built = await buildHeldBrain(async () => {
      if (claimed && !writes) throw new Error('database unavailable');
      return undefined;
    }, () => SLOT_TIME, (store) => {
      const claim = store.runs.claim.bind(store.runs);
      store.runs.claim = async (input) => { const taken = await claim(input); claimed = true; return taken; };
      const finish = store.runs.finish.bind(store.runs);
      // The run's own write is refused and the scheduler's is never answered.
      store.runs.finish = async (...args) => {
        writes += 1;
        if (writes === 1 || database.closed) throw new Error('database unavailable');
        return writes === 2 ? unanswered() : finish(...args);
      };
    }, makeApp());
    database = built.database;
    await until(() => expect(writes).toBe(2));
    const stopping = beginShutdown(built.app);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(await built.store.runs.latest()).toMatchObject({ status: 'skipped', reason: 'route_blocked' });
    expect(await built.store.runs.countManualSince(new Date(0))).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(stopping.outcome).toBe(outcome);
    expect(built.wakes).toEqual([]);
  });

  it.each([
    ['Check now makes', ['refused', 'unanswered']],
    ['the run itself makes', ['unanswered']],
  ])('keeps the allowance when the release write %s is never answered', async (_writer, answers) => {
    const { app, store, checkNow, manualRuns } = await blockedNextCheck();
    const finish = vi.spyOn(store.runs, 'finish');
    for (const answer of answers) {
      finish.mockImplementationOnce(() => answer === 'refused' ? Promise.reject(new Error('database unavailable')) : unanswered());
    }
    expect((await checkNow()).statusCode).toBe(202);
    await until(() => expect(finish).toHaveBeenCalledTimes(2));
    const stopping = beginShutdown(app);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(stopping.outcome).toBe('stopped');
    expect(await manualRuns()).toEqual([expect.objectContaining({ status: 'skipped', reason: 'route_blocked' })]);
    expect(await store.runs.countManualSince(new Date(0))).toBe(0);
  });

  it('writes it at a later close point when the database refuses the first', async () => {
    const { app, manualRuns, finish, recover } = await lostRelease();
    recover();
    const refusal = new Error('database unavailable');
    finish.mockRejectedValueOnce(refusal).mockRejectedValueOnce(refusal); // the first close point writes twice
    const stopping = beginShutdown(app);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(stopping.outcome).toBe('stopped');
    expect(await manualRuns()).toEqual([expect.objectContaining({ status: 'skipped', reason: 'route_blocked' })]);
  });

  it('claims no new sweep once the shutdown has begun', async () => {
    const clock = { time: SLOT_TIME.getTime() - 60_000 }; // a minute before 07:00
    const { app, store, wakes } = await buildHeldBrain(async () => undefined, () => new Date(clock.time), undefined, appStuckElsewhere());
    await vi.advanceTimersByTimeAsync(29_000);
    clock.time = SLOT_TIME.getTime();
    const read = vi.spyOn(store.settings, 'read');
    beginShutdown(app);
    await vi.advanceTimersByTimeAsync(2_000); // the next tick, before the shutdown has reached the scheduler
    expect(read).toHaveBeenCalled();
    expect(await store.runs.list(10)).toEqual([]);
    expect(wakes).toEqual([]);
  });

  it('ends every wait at one deadline when no write is answered, also with a close just before it', async () => {
    // The scheduler, and so its own close, is reached 1,999 ms into the shutdown; a tick fires before that.
    const app = appStuckElsewhere(() => new Promise<void>((resolve) => { setTimeout(resolve, 1_999); }));
    const { checkNow, manualRuns, finish } = await lostRelease(29_000, app);
    finish.mockImplementation(() => unanswered());
    const waiting = checkNow().then((response) => response.statusCode);
    await until(() => expect(finish).toHaveBeenCalledTimes(3));
    const stopping = beginShutdown(app);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(finish).toHaveBeenCalledTimes(5); // the first close's write and the tick's
    await vi.advanceTimersByTimeAsync(501);
    expect(stopping.outcome).toBe('stopped');
    expect(await waiting).toBe(409);
    expect(await manualRuns()).toEqual([expect.objectContaining({ status: 'running' })]);
  });

  it('answers a check still waiting on that write, and claims nothing for it', async () => {
    const { app, store, checkNow, manualRuns, finish, recover } = await lostRelease();
    recover();
    finish.mockImplementationOnce(() => unanswered());
    const waiting = checkNow().then((response) => response.statusCode);
    await until(() => expect(finish).toHaveBeenCalledTimes(3));
    const stopping = beginShutdown(app);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(stopping.outcome).toBe('stopped');
    expect(await waiting).toBe(503);
    expect(await manualRuns()).toEqual([expect.objectContaining({ status: 'skipped' })]);
    expect(await store.runs.countManualSince(new Date(0))).toBe(0);
  });
});

describe('proactive composition: Check now while PI\'s route is blocked', () => {
  it.each([
    ['unreadable', async (): Promise<string> => { throw new Error('database unavailable'); }],
    ['unsupported', async (): Promise<string> => JSON.stringify({ route: 'direct', epoch: 1 })],
    ['paused by a switch', async (): Promise<string> => JSON.stringify({ route: 'paused', from: 'legacy', epoch: 0, id: 'switch' })],
  ])('answers 503 while the route is %s, with no run and no allowance used, then runs once it is back', async (_name, blocked) => {
    let read: () => Promise<string | undefined> = blocked;
    const { app, store, checkNow, manualRuns } = await buildHeldBrain(() => read());
    const refused = await checkNow();
    expect(refused.statusCode).toBe(503);
    expect(refused.json()).toEqual({ error: 'not_available' });
    expect(await store.runs.list(10)).toEqual([]);
    expect(await store.runs.countManualSince(new Date(0))).toBe(0);

    read = async () => undefined;
    expect((await checkNow()).statusCode).toBe(202);
    await vi.waitFor(async () => expect(await manualRuns()).toEqual([expect.objectContaining({ status: 'done' })]));
    await app.close();
  });

  it('releases an accepted check whose own route read fails, even when the run cannot write it, and takes the next one', async () => {
    let time = SLOT_TIME.getTime();
    let reads = 0;
    let failingRead = 0;
    const { app, store, checkNow, manualRuns } = await buildHeldBrain(async () => {
      reads += 1;
      if (reads === failingRead) throw new Error('database unavailable');
      return undefined;
    }, () => new Date(time));
    await vi.waitFor(async () => expect(await store.runs.latest()).toMatchObject({ slot: '2026-11-16T07:00', status: 'done' }));
    // The route handler's check is read one and succeeds; the run's own read is read two and fails, and so does its write.
    failingRead = reads + 2;
    vi.spyOn(store.runs, 'finish').mockRejectedValueOnce(new Error('database unavailable'));
    expect((await checkNow()).statusCode).toBe(202);
    await vi.waitFor(async () => expect(await manualRuns()).toEqual([
      expect.objectContaining({ status: 'skipped', reason: 'route_blocked' }),
    ]));
    expect(await store.runs.countManualSince(new Date(0))).toBe(0);

    time += 60 * 60_000; // past PI's minimum gap after the morning sweep
    expect((await checkNow()).statusCode).toBe(202);
    await vi.waitFor(async () => expect((await manualRuns()).map((run) => run.status).sort()).toEqual(['done', 'skipped']));
    expect(await store.runs.countManualSince(new Date(0))).toBe(1);
    await app.close();
  });

  it('frees a check whose lapsed lease another revision closed before the model ran, though its first release write fails', async () => {
    let time = SLOT_TIME.getTime();
    let reads = 0;
    let stallingRead = 0;
    const built = await buildHeldBrain(async () => {
      reads += 1;
      if (reads === stallingRead) {
        time += 11 * 60_000;
        await built.store.runs.markInterruptedOnStartup(new Date(time));
      }
      return undefined;
    }, () => new Date(time));
    const { app, store, checkNow, manualRuns, wakes } = built;
    await vi.waitFor(async () => expect(await store.runs.latest()).toMatchObject({ slot: '2026-11-16T07:00', status: 'done' }));
    time += 60 * 60_000; // past PI's minimum gap after the morning sweep
    const wakesBefore = wakes.length;
    stallingRead = reads + 2; // the run's own route read
    vi.spyOn(store.runs, 'finish').mockRejectedValueOnce(new Error('database unavailable'));
    expect((await checkNow()).statusCode).toBe(202);
    await vi.waitFor(async () => expect(await manualRuns()).toEqual([
      expect.objectContaining({ status: 'skipped', reason: 'route_blocked' }),
    ]));
    expect(wakes).toHaveLength(wakesBefore);
    expect(await store.runs.countManualSince(new Date(0))).toBe(0);

    expect((await checkNow()).statusCode).toBe(202);
    await vi.waitFor(async () => expect((await manualRuns()).map((run) => run.status).sort()).toEqual(['done', 'skipped']));
    expect(wakes).toHaveLength(wakesBefore + 1);
    await app.close();
  });
});

describe('finding detail in the production composition', () => {
  const finding = (dedupeKey: string) => ({
    dedupeKey, title: 'Deploy failed', body: 'Main is red', category: 'status' as const, suggestionScope: 'unknown' as const,
    urgency: 'normal' as const, dueAt: null, evidence: [], runId: null,
  });

  it.each([true, false])('reads the linked vote and guards both thumbs with push enabled %s', async (pushEnabled) => {
    const app = bareApp();
    const store = createMemoryProactiveStore(OWNER);
    const read = vi.spyOn(store.items, 'get');
    let outreach: OutreachStore | undefined;
    // `index.ts` order: the item routes first, then the composition that creates the outreach store.
    registerItemRoutes(app, { ownerObjectId: OWNER, items: store.items, outreach: () => outreach });
    registerProactive(app as never, {
      enabled: true, ownerObjectId: OWNER, store, now: () => SLOT_TIME, pushEnabled,
      brain: () => brainWith(async (claim) => { await store.runs.finish(claim.run.id, claim.generation, 'done', null, 0, SLOT_TIME); }),
      registerOutreachStore: (created) => { outreach = created; },
    });
    await app.ready();
    try {
      const linked = await store.items.upsertFinding(finding('linked'));
      const loose = await store.items.upsertFinding(finding('loose'));
      await outreach!.create({
        decision: { eventIds: ['e'], tier: 'medium', title: 'Deploy failed', body: 'Main is red', why: 'w', category: 'status' },
        batchId: 'b', itemId: linked.id,
      }, SLOT_TIME);
      const detail = (id: string) => app.inject({ method: 'GET', url: `/proactive/items/${id}` });
      const rate = (id: string, action: string, expectedRevision: unknown) => app.inject({
        method: 'POST', url: `/proactive/items/${id}/feedback`, payload: { action, expectedRevision },
      });

      const first = await detail(linked.id);
      expect(first.headers['cache-control']).toBe('private, no-store');
      const token = first.json().outreachRevision as string;
      expect(token).toBe(outreachRevision({ rating: null, ratingNote: null }));
      expect(read).toHaveBeenLastCalledWith(linked.id, true);

      const down = await rate(linked.id, 'wrong', token);
      expect(down.json()).toMatchObject({ feedback: 'wrong', outreachRevision: outreachRevision({ rating: 'down', ratingNote: null }) });
      const stale = await rate(linked.id, 'useful', token);
      expect(stale.statusCode).toBe(409);
      expect(stale.json().current).toMatchObject({ rating: 'down' });
      expect((await detail(linked.id)).json().outreachRevision).toBe(down.json().outreachRevision);
      expect((await rate(linked.id, 'useful', stale.json().current.revision)).json()).toMatchObject({ feedback: 'useful' });
      expect(await outreach!.getByItem(linked.id)).toMatchObject({ rating: 'up' });

      expect((await detail(loose.id)).json()).toHaveProperty('outreachRevision', null);
      expect((await rate(loose.id, 'wrong', null)).json()).toMatchObject({ feedback: 'wrong', outreachRevision: null });
      expect((await rate(loose.id, 'useful', null)).json()).toMatchObject({ feedback: 'useful', outreachRevision: null });

      vi.spyOn(outreach!, 'getByItem').mockRejectedValueOnce(new Error('database unavailable'));
      const unknown = (await detail(linked.id)).json();
      expect(unknown).toMatchObject({ id: linked.id, outreachRevisionUnavailable: true });
      expect(unknown).not.toHaveProperty('outreachRevision');
    } finally {
      await app.close();
    }
  });

  it('serves alerts through the delivery read, without a linked vote, when no findings or outreach store exist', async () => {
    const app = bareApp();
    const item = { ...finding('alert'), id: '22222222-2222-4222-8222-222222222222' };
    const readItem = vi.fn(async () => item as never);
    registerItemRoutes(app, { ownerObjectId: OWNER, delivery: { readItem }, outreach: () => undefined });
    const response = await app.inject({ method: 'GET', url: `/proactive/items/${item.id}` });
    expect(response.json()).toEqual(item);
    expect(readItem).toHaveBeenCalledWith(OWNER, item.id);
    await app.close();
  });
});

describe('proactive composition: the brain is the only scheduled path', () => {
  it('starts the 07:00 sweep through the brain and nothing else', async () => {
    const { app, store, runScheduled } = await build({ brain: brainWith });
    await vi.waitFor(() => expect(runScheduled).toHaveBeenCalledTimes(1));
    expect(runScheduled.mock.calls[0]![0].run).toMatchObject({ slot: '2026-11-16T07:00', trigger: 'scheduled' });
    expect((await store.runs.latest())?.slot).toBe('2026-11-16T07:00');
    await app.close();
  });

  it('answers Check now through the brain', async () => {
    const { app, runScheduled } = await build({ brain: brainWith });
    await vi.waitFor(() => expect(runScheduled).toHaveBeenCalledTimes(1));
    await vi.waitFor(async () => expect((await app.inject({ method: 'POST', url: '/proactive/runs' })).statusCode).toBe(202));
    await vi.waitFor(() => expect(runScheduled).toHaveBeenCalledTimes(2));
    expect(runScheduled.mock.calls[1]![0].run).toMatchObject({ slot: null, trigger: 'manual' });
    await app.close();
  });

  it('claims no slot and refuses Check now when there is no brain to run it', async () => {
    const { app, store } = await build({});
    expect(await store.runs.latest()).toBeNull();
    const response = await app.inject({ method: 'POST', url: '/proactive/runs' });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ error: 'not_available' });
    await app.close();
  });

  it('logs a sweep that throws with its stage and class, through the logger it was given', async () => {
    class RequestError extends Error {}
    const { app, store, warn } = await build({ brain: brainWith, run: async () => { throw new RequestError('private message'); } });
    await vi.waitFor(() => expect(warn).toHaveBeenCalledWith({ reason: 'internal_error', stage: 'run', errorClass: 'RequestError' }, 'proactive.failed'));
    await vi.waitFor(async () => expect(await store.runs.latest()).toMatchObject({ status: 'failed', reason: 'internal_error' }));
    expect(JSON.stringify(warn.mock.calls)).not.toContain('private');
    await app.close();
  });

  it('mounts /proactive/outreach under the PI brain path and reports live xDailyPosts cap, remaining, and pausedByCap', async () => {
    const app = Fastify();
    app.decorateRequest('principal', null);
    app.addHook('onRequest', async (request) => { (request as unknown as { principal: unknown }).principal = { objectId: OWNER }; });
    const store = createMemoryProactiveStore(OWNER);
    let xCap = 200;
    const settingsStore = {
      read: async () => ({ 'global.x_daily_post_cap': xCap }),
      write: async () => undefined,
    };
    registerProactive(app as never, {
      enabled: true,
      ownerObjectId: OWNER,
      store,
      settingsStore: settingsStore as never,
      xDailyPosts: () => null,
      xReadsOnDay: async () => 37,
      now: () => SLOT_TIME,
      brain: () => brainWith(async (claim) => { await store.runs.finish(claim.run.id, claim.generation, 'done', null, 0, SLOT_TIME); }),
    });
    await app.ready();
    try {
      const outreach = await app.inject({ method: 'GET', url: '/proactive/outreach' });
      expect(outreach.statusCode).toBe(200);
      expect(outreach.headers['cache-control']).toBe('private, no-store');
      expect(outreach.json()).toEqual({ outreach: [] });

      const status = await app.inject({ method: 'GET', url: '/proactive/status' });
      expect(status.statusCode).toBe(200);
      expect(status.json().xDailyPosts).toEqual({
        utcDay: '2026-11-16',
        received: 37,
        cap: 200,
        remaining: 163,
        resetPeriod: 'utc_day',
        pausedByCap: false,
      });

      // Lowering cap to 0 pauses reading without resetting today's persistent received count.
      xCap = 0;
      const paused = await app.inject({ method: 'GET', url: '/proactive/status' });
      expect(paused.json().xDailyPosts).toEqual({
        utcDay: '2026-11-16',
        received: 37,
        cap: 0,
        remaining: 0,
        resetPeriod: 'utc_day',
        pausedByCap: true,
      });
    } finally {
      await app.close();
    }
  });

  it('serves GET and PATCH /proactive/settings and /proactive/status from one X cap setting and one counter (#2611 R8)', async () => {
    const app = Fastify();
    app.decorateRequest('principal', null);
    app.decorate('nowEventHub', { publish: vi.fn() } as never);
    app.addHook('onRequest', async (request) => { (request as unknown as { principal: unknown }).principal = { objectId: OWNER }; });
    const store = createMemoryProactiveStore(OWNER);
    let stored = 100;
    const writes: unknown[] = [];
    let received = 40;
    registerProactive(app as never, {
      enabled: true,
      ownerObjectId: OWNER,
      store,
      settingsStore: {
        read: async () => ({ 'global.x_daily_post_cap': stored }),
        write: async (_patch: unknown, _a: unknown, _b: unknown, _c: unknown, internalWrites: { key: string; value: string; expected?: string | null }[] = []) => {
          writes.push(internalWrites);
          for (const write of internalWrites) {
            if (write.expected !== undefined && write.expected !== String(stored)) throw new InternalSettingConflict(write.key);
            stored = Number(write.value);
          }
        },
      } as never,
      xDailyPosts: () => ({ utcDay: '2026-11-16', received, cap: stored }),
      now: () => SLOT_TIME,
      brain: () => brainWith(async (claim) => { await store.runs.finish(claim.run.id, claim.generation, 'done', null, 0, SLOT_TIME); }),
    });
    await app.ready();
    try {
      const viaSettings = async () => (await app.inject({ method: 'GET', url: '/proactive/settings' })).json();
      const viaStatus = async () => (await app.inject({ method: 'GET', url: '/proactive/status' })).json().xDailyPosts;
      expect(await viaSettings()).toMatchObject({ xDailyPostCap: 100, xDailyPosts: { received: 40, cap: 100, remaining: 60 } });
      expect(await viaStatus()).toMatchObject({ received: 40, cap: 100, remaining: 60 });

      const patched = await app.inject({ method: 'PATCH', url: '/proactive/settings', payload: { xDailyPostCap: 40, expectedXDailyPostCap: 100 } });
      expect(patched.statusCode).toBe(200);
      expect(writes).toEqual([[{ key: 'global.x_daily_post_cap', value: '40', expected: '100' }]]);
      // The same setting and the same counter now show on every endpoint, and the counter was not reset by the change.
      for (const view of [patched.json().xDailyPosts, (await viaSettings()).xDailyPosts, await viaStatus()]) {
        expect(view).toMatchObject({ received: 40, cap: 40, remaining: 0, pausedByCap: true });
      }
      received = 41;
      expect((await viaSettings()).xDailyPosts.received).toBe(41);
      expect((await viaStatus()).received).toBe(41);

      const stale = await app.inject({ method: 'PATCH', url: '/proactive/settings', payload: { xDailyPostCap: 0, expectedXDailyPostCap: 100 } });
      expect(stale.statusCode).toBe(409);
      expect(writes).toHaveLength(1);
    } finally {
      await app.close();
    }
  });

  it('lets only one of two competing X cap saves win, leaves usage alone and publishes once (#2611)', async () => {
    const app = Fastify();
    app.decorateRequest('principal', null);
    const publish = vi.fn();
    app.decorate('nowEventHub', { publish } as never);
    app.addHook('onRequest', async (request) => { (request as unknown as { principal: unknown }).principal = { objectId: OWNER }; });
    const store = createMemoryProactiveStore(OWNER);
    let stored: string | undefined; // The row is absent, so the cap is the default of 100.
    registerProactive(app as never, {
      enabled: true, ownerObjectId: OWNER, store,
      settingsStore: {
        read: async () => (stored === undefined ? {} : { 'global.x_daily_post_cap': stored }),
        write: async (_patch: unknown, _a: unknown, _b: unknown, _c: unknown, internalWrites: { key: string; value: string; expected?: string | null }[] = []) => {
          for (const write of internalWrites) {
            if (write.expected !== undefined && (write.expected ?? undefined) !== stored) throw new InternalSettingConflict(write.key);
            stored = write.value;
          }
        },
      } as never,
      xDailyPosts: () => ({ utcDay: '2026-11-16', received: 40, cap: Number(stored ?? 100) }),
      now: () => SLOT_TIME,
      brain: () => brainWith(async (claim) => { await store.runs.finish(claim.run.id, claim.generation, 'done', null, 0, SLOT_TIME); }),
    });
    await app.ready();
    try {
      const save = (xDailyPostCap: number) => app.inject({
        method: 'PATCH', url: '/proactive/settings', payload: { xDailyPostCap, expectedXDailyPostCap: 100 },
      });
      const [first, second] = await Promise.all([save(0), save(60)]);
      expect([first.statusCode, second.statusCode].sort()).toEqual([200, 409]);
      const loser = first.statusCode === 409 ? first : second;
      const winner = first.statusCode === 200 ? first : second;
      const winningCap = Number(stored);
      expect(winner.json()).toMatchObject({ xDailyPostCap: winningCap, xDailyPosts: { received: 40, cap: winningCap } });
      expect(loser.json()).toEqual({ error: 'settings_changed', current: { xDailyPostCap: winningCap } });
      expect(publish).toHaveBeenCalledTimes(1);
      expect(publish).toHaveBeenCalledWith({ type: 'settings_changed' });
    } finally {
      await app.close();
    }
  });

  it('returns 503 pricing_unavailable instead of 409 budget_exhausted on POST /proactive/runs when active PI pricing is unverifiable', async () => {
    const { app, runScheduled } = await build({ brain: brainWith, wakePreflightDkk: () => null });
    await vi.waitFor(() => expect(runScheduled).toHaveBeenCalledTimes(1));
    const response = await app.inject({ method: 'POST', url: '/proactive/runs' });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({ error: 'pricing_unavailable' });
    expect(runScheduled).toHaveBeenCalledTimes(1);
    await app.close();
  });
});
