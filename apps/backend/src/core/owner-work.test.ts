import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../config.js';
import { createLogger } from '../logging.js';
import { buildApp, type BuildAppOptions } from '../app.js';
import { createMemoryConversationStore } from '../voice/parity-memory-store.testkit.js';
import { createConversationModule } from './conversation.js';
import { createOwnerWork, addBackgroundOwnerWork, stopNotice, stopOtherOwnerWork, STOP_NOTICE_QUIET_MS } from './owner-work.js';
import { WindowsBrowserChannel } from './windows-browser.js';
import { BackgroundJobRegistry } from './jobs.js';
import type { BackgroundJobStore } from '../database/background-job-store.js';

const config = loadConfig({ NODE_ENV: 'test' });
const owner = config.auth.ownerObjectId;
const other = '99999999-9999-4999-8999-999999999999';

describe('a Stop ends the work running for one owner (#2762)', () => {
  it('asks every source before any answers, leaves later work and another owner alone, and reports what failed', async () => {
    const registry = createOwnerWork();
    const asked: string[] = [];
    let release!: () => void;
    const slow = new Promise<number>(resolve => { release = () => resolve(2); });
    const mine = { stop: (key: string) => { asked.push('mine'); return key === 'dan' ? 1 : 0; } };
    registry.add({ stop: key => { asked.push('slow'); return key === 'dan' ? slow : 0; } });
    registry.add(mine);
    registry.add({ stop: () => { asked.push('broken'); throw new Error('broken'); } });
      registry.add({ stop: key => (key === 'someone-else' ? 5 : 0), saysStop: key => key === 'someone-else' });
    registry.add({ stop: () => ({ stopped: 0, partial: 1 }) });
    const stopping = registry.stopAll('DAN', mine);
    registry.add({ stop: () => { asked.push('newer'); return 1; } });
    release();
      expect(await stopping).toEqual({
        stopped: 2, partial: 1, unconfirmed: [expect.objectContaining({ key: 'other' })], failures: [expect.any(Error)],
      });
    expect(asked).toEqual(['slow', 'broken']);
    expect(registry.saysStop('dan')).toBe(false);
    expect(registry.saysStop('someone-else')).toBe(true);
  });

  it('tells each unconfirmed thing once, also when a source never answers, and nothing when all stopped', async () => {
      let at = 0;
      const registry = createOwnerWork({ answerMs: 20, now: () => at });
      let task: 'stuck' | 'stopped' = 'stuck';
      registry.add({
        gap: { key: 'jobs', en: 'background jobs', da: 'baggrundsjob' },
        stop: () => (task === 'stuck' ? new Promise<number>(() => {}) : 1),
      });
      registry.add({ stop: () => ({ stopped: 0, unconfirmed: [{ key: 'task:7', en: 'the Factory task “Login”', da: 'x' }] }) });
      const tell = vi.fn(async () => {});
      const log = { info: vi.fn(), warn: vi.fn() };
      // Two devices heard the same word at once.
      await Promise.all([
        stopOtherOwnerWork(registry, 'dan', undefined, log, 'en', tell),
        stopOtherOwnerWork(registry, 'DAN', undefined, log, 'en', tell),
      ]);
      expect(tell.mock.calls).toEqual([[
        'Your Stop is not confirmed for background jobs, the Factory task “Login”. It may still be running.',
      ]]);
      expect(log.warn).toHaveBeenCalledWith({ where: 'owner_stop', failure: 'StopUnanswered' }, 'voice.live_entry.error');
      at += STOP_NOTICE_QUIET_MS;
      task = 'stopped';
      await stopOtherOwnerWork(registry, 'dan', undefined, log, 'en', tell);
      expect(tell).toHaveBeenLastCalledWith(
        'Your Stop is not confirmed for the Factory task “Login”. It may still be running.');
      expect(stopNotice(['a', 'b', 'c', 'd'].map(key => ({ key, en: key, da: key })), 'da'))
        .toBe('Dit stop er ikke bekræftet for a, b, c og 1 mere. Det kan stadig være i gang.');

      const quiet = createOwnerWork();
      quiet.add({ stop: () => 3 });
      tell.mockClear();
      await stopOtherOwnerWork(quiet, 'dan', undefined, log, 'en', tell);
      expect(tell).not.toHaveBeenCalled();
  });

  it('ends a job still being saved, and says which running job it could not end', async () => {
      let save!: () => void;
      const saving = new Promise<void>(resolve => { save = resolve; });
      let creates = 0;
      const registry = new BackgroundJobRegistry({ publish: () => {} } as never, Date.now, {
        create: async () => { creates += 1; if (creates === 2) await saving; },
        update: async job => job,
      } as BackgroundJobStore);
      await registry.start('image', 'Immovable', 1);
      const cancel = vi.fn();
      const late = registry.start('image', 'Still saving', 1, cancel);
      await expect(registry.cancelRunning()).resolves.toEqual({
        stopped: 0, unconfirmed: [expect.objectContaining({ title: 'Immovable' })],
      });
      save();
      await late;
      expect(cancel).toHaveBeenCalledOnce();
      const newer = vi.fn();
      await registry.start('image', 'After the Stop', 1, newer);
      expect(newer).not.toHaveBeenCalled();
  });

  it('ends the owner\'s Chat turn and never another principal\'s, and the next turn runs', async () => {
    const releases = new Map<string, () => void>();
    const app = buildApp(config, createLogger({ ...config, logLevel: 'silent' }), {
      auth: async token => ({ objectId: token === 'a.a.a' ? owner : other, tenantId: config.auth.tenantId, displayName: 'Someone' }),
      conversationStore: createMemoryConversationStore(),
      piAgent: {
        async *stream(input: { readonly text: string }, _authorization: string, signal: AbortSignal) {
          await new Promise<void>((resolve, reject) => {
            releases.set(input.text, resolve);
            signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
          });
          yield `Done: ${input.text}`;
        },
      } as unknown as NonNullable<BuildAppOptions['piAgent']>,
      modules: [createConversationModule()],
    });
    try {
      const turn = async (token: string, text: string) => {
        const session = await app.conversationStore!.createSession({ channel: 'chat', language: 'en' });
        return app.inject({ method: 'POST', url: `/conversation/sessions/${session.id}/turns`,
          headers: { authorization: `Bearer ${token}` }, payload: { text } });
      };
      const mine = turn('a.a.a', 'Mine');
      const theirs = turn('b.b.b', 'Theirs');
      await vi.waitFor(() => expect(releases.size).toBe(2), { timeout: 10_000 });

      expect(await app.ownerWork.stopAll(owner)).toEqual({ stopped: 1, partial: 0, unconfirmed: [], failures: [] });
      expect((await mine).body).toContain('"code":"stopped"');
      releases.get('Theirs')!();
      expect((await theirs).body).toContain('Done: Theirs');

      const next = turn('a.a.a', 'Next');
      await vi.waitFor(() => expect(releases.has('Next')).toBe(true), { timeout: 10_000 });
      releases.get('Next')!();
      expect((await next).body).toContain('Done: Next');
    } finally {
      await app.close();
    }
  });

  it('cancels running jobs, pauses every running Factory task and stops moving scrolls, but nothing of another owner', async () => {
    const started = new Date(Date.now() - 60_000).toISOString();
    const task = (id: string, state = 'Running', startedAt = started) => ({ id, title: `T${id}`, state, startedAt });
    // More than one page, so nothing beyond the first is left running.
    const tasks = [task('1'), task('2', 'Running', new Date(Date.now() + 60_000).toISOString()), task('3'), task('4'), task('9'),
      ...Array.from({ length: 500 }, (_, index) => task(String(100 + index))), task('50', 'PauseRequested')];
    const controls: string[] = [];
    const list = vi.fn(async ({ state, limit, offset }: { state?: string; limit: number; offset: number }) =>
      tasks.filter(entry => entry.state === state).slice(offset, offset + limit));
    const app = buildApp(config, createLogger({ ...config, logLevel: 'silent' }), {
      auth: async () => ({ objectId: owner, tenantId: config.auth.tenantId, displayName: 'Dan' }),
      taskStore: { list, get: async (id: string) => (id === '3' ? { state: 'Done' } : null) } as unknown as
        NonNullable<BuildAppOptions['taskStore']>,
      taskController: {
        pauseStarting: () => ({ starting: ['9'], claimed: Promise.resolve(null), startedSince: id => id === '2' }),
        control: async id => {
          controls.push(id);
          return id === '3' ? { kind: 'invalid-transition' }
            : { kind: 'ok', task: { state: id === '4' ? 'PauseRequested' : 'Paused' } as never };
        },
      },
    });
    try {
      await app.ready();
      const cancelled: string[] = [];
      await app.backgroundJobs.start('image', 'Poster', 2, () => { cancelled.push('poster'); });
      const sent: Array<{ readonly owner: string; readonly input: unknown }> = [];
      const channel = app.workspaceCommands.windowsBrowser;
      const scrolling = async (who: string) => {
        const session = randomUUID();
        const tab = `web-${randomUUID()}`;
        const grant = randomUUID();
        channel.connect(who, session, frame => {
          if (frame.kind === 'cancel') return true;
          sent.push({ owner: who, input: frame.input });
          setImmediate(() => channel.receipt(who, session, frame.id, frame.tabId, true,
            { acted: true, action: 'scroll', scrollState: frame.kind === 'act' && frame.input.mode === 'stop' ? 'stopped' : 'running' }));
          return true;
        });
        channel.recordSnapshot(who, session, tab, grant, { supportsContinuousScroll: true, snapshotId: 'snap', url: 'https://example.test/' });
        await channel.request(who, session, {
          kind: 'act', tabId: tab, input: { tabId: tab, snapshotId: 'snap', elementIndex: 0, action: 'scroll', direction: 'down', mode: 'continuous' },
        }, new AbortController().signal, grant);
      };
      await scrolling(owner);
      await scrolling(other);
      sent.length = 0;

      expect(await app.ownerWork.stopAll(other)).toEqual({ stopped: 1, partial: 0, unconfirmed: [], failures: [] });
      expect([cancelled, controls]).toEqual([[], []]);
      expect(sent.map(frame => frame.owner)).toEqual([other]);
      sent.length = 0;

      const stopping = app.ownerWork.stopAll(owner);
      await app.backgroundJobs.start('image', 'Newer poster', 2, () => { cancelled.push('newer'); });
      const outcome = await stopping;
      // The job, the scroll and the tasks read as Paused. Task 3 had already finished, so none of it runs.
      expect(outcome).toMatchObject({ stopped: 1 + 501 + 1, partial: 1, failures: [] });
      expect(outcome.unconfirmed.map(gap => gap.en).sort()).toEqual(
        ['the Factory task “T4”', 'the Factory task “T50”', 'the Factory task “T9”']);
      expect(cancelled).toEqual(['poster']);
      // Not the newer task, the one still starting or the one already asked to pause.
      expect(controls.filter(id => ['2', '9', '50'].includes(id))).toEqual([]);
      expect(sent).toEqual([{ owner, input: expect.objectContaining({ action: 'scroll', mode: 'stop' }) }]);
      expect((await app.backgroundJobs.list()).map(job => [job.title, job.status])).toEqual(
        expect.arrayContaining([['Poster', 'cancelled'], ['Newer poster', 'running']]));
    } finally {
      await app.close();
    }
  });
});

const running = { acted: true, action: 'scroll', scrollState: 'running' };
const stopped = { acted: true, action: 'scroll', scrollState: 'stopped' };
type Reply = readonly [success: boolean, value: unknown];

/** The real Windows channel with scrolls moving on it; `reply` answers each stop, or holds it when it returns nothing. */
async function scrolls(reply: () => Reply | undefined) {
  const registry = createOwnerWork();
  const channel = new WindowsBrowserChannel({ startReceiptWaitMs: 200 });
  addBackgroundOwnerWork({
    ownerWork: registry, ownerObjectId: owner, workspaceCommands: { windowsBrowser: channel },
    backgroundJobs: { cancelRunning: async () => ({ stopped: 0, unconfirmed: [] }) },
  } as never);
  /** The tab of every stop frame the PC was sent. */
  const stops: string[] = [];
  const held: Array<(answer: Reply) => void> = [];
  /** A shared tab. While `holdStart` is set the PC does not answer its starts until `answer` is called. */
  const share = (who: string, holdStart: boolean) => {
    const session = randomUUID();
    const tab = `web-${randomUUID()}`;
    const grant = randomUUID();
    let answer: ((value: Reply) => boolean) | undefined;
    const close = channel.connect(who, session, frame => {
      if (frame.kind !== 'act') return true;
      const receipt = ([success, value]: Reply) => channel.receipt(who, session, frame.id, frame.tabId, success, value);
      const stop = 'mode' in frame.input && frame.input.mode === 'stop';
      if (stop) stops.push(tab);
      else if (holdStart) { answer = receipt; return true; }
      const value = stop ? reply() : [true, running] as const;
      if (value) setImmediate(() => receipt(value));
      else held.push(receipt);
      return true;
    });
    channel.recordSnapshot(who, session, tab, grant, { supportsContinuousScroll: true, snapshotId: 'snap', url: 'https://example.test/' });
    const cancel = new AbortController();
    const start = channel.request(who, session, {
      kind: 'act', tabId: tab, input: { tabId: tab, snapshotId: 'snap', elementIndex: 0, action: 'scroll', direction: 'down', mode: 'continuous' },
    }, cancel.signal, grant);
    return { session, tab, grant, close, start, cancel: () => cancel.abort(), answer: (value: Reply) => answer!(value) };
  };
  const scroll = async (who = owner) => {
    const { session, tab, grant, close, start } = share(who, false);
    await start;
    const motionId = channel.scrollState(who, session, tab, grant)!.motion!.motionId;
    return {
      tab, close,
      moving: () => channel.isMotionRunning(who, session, tab, grant, motionId),
      /** The stop a Live call sends for its own motion just before the owner-wide one, fired and only logged. */
      stopOwn: () => { void channel.stopMotion(who, { session, tabId: tab, grant, motionId }, new AbortController().signal).catch(() => {}); },
    };
  };
  /** A start the PC has not answered yet. */
  const starting = () => {
    const page = share(owner, true);
    page.start.catch(() => undefined);
    return { ...page, moving: () => channel.scrollState(owner, page.session, page.tab, page.grant)?.continuousScrollActive === true };
  };
  const tell = vi.fn<(text: string) => Promise<void>>(async () => {});
  const log = { info: vi.fn(), warn: vi.fn() };
  const stop = () => stopOtherOwnerWork(registry, owner, undefined, log, 'en', tell);
  return { registry, scroll, starting, stops, held, tell, log, stop };
}

const unconfirmedScroll = 'Your Stop is not confirmed for scrolling on your PC. It may still be running.';

describe('a Stop says when the PC may still be scrolling (#2762)', () => {
  it('stops a scroll whose start the PC answers after Stop', async () => {
    const pc = await scrolls(() => [true, stopped]);
    const page = pc.starting();
    const stopping = pc.stop();
    expect(page.answer([true, running])).toBe(true);
    await stopping;
    expect(pc.stops).toEqual([page.tab]);
    expect(page.moving()).toBe(false);
    expect(pc.tell).not.toHaveBeenCalled();
  });

  it.each<[string, Reply | undefined, Reply, number, boolean]>([
    ['moved before the cancel reached it', [true, running], [true, stopped], 1, false],
    ['was cancelled before it moved', [false, { reason: 'cancelled' }], [true, stopped], 0, false],
    ['never answers, but the stop is confirmed', undefined, [true, stopped], 1, false],
    ['never answers and the stop finds nothing to confirm', undefined, [false, { reason: 'failed' }], 1, true],
  ])('a start cancelled beside the Stop that %s', async (_case, receipt, reply, stops, warned) => {
    const pc = await scrolls(() => reply);
    const page = pc.starting();
    page.cancel();
    const stopping = pc.stop();
    if (receipt) page.answer(receipt);
    await stopping;
    expect(pc.stops).toHaveLength(stops);
    expect(page.moving()).toBe(false);
    expect(pc.tell.mock.calls).toEqual(warned ? [[unconfirmedScroll]] : []);
  });

  it('stops a scroll whose cancelled start said before Stop that it had moved, though that receipt stays refused', async () => {
    const pc = await scrolls(() => [true, stopped]);
    const page = pc.starting();
    page.cancel();
    expect(page.answer([true, running])).toBe(false);
    await pc.stop();
    expect(pc.stops).toEqual([page.tab]);
    expect(pc.tell).not.toHaveBeenCalled();
  });

  it.each<[string, Reply]>([
    ['refused', [false, { reason: 'covered' }]],
    ['answered without acting', [true, { acted: false }]],
  ])('sends nothing for a start the PC %s before Stop', async (_case, receipt) => {
    const pc = await scrolls(() => [true, stopped]);
    const page = pc.starting();
    page.answer(receipt);
    await page.start.catch(() => undefined);
    await pc.stop();
    expect(pc.stops).toEqual([]);
    expect(pc.tell).not.toHaveBeenCalled();
  });

  describe.each([['beside the call\'s own stop', true], ['on its own', false]] as const)('%s', (_name, ownStop) => {
    it.each<[string, Reply, boolean]>([
      ['refuses', [false, { reason: 'covered' }], true],
      ['answers without acting', [true, { acted: false }], true],
      ['still reports it running', [true, running], true],
      ['confirms', [true, stopped], false],
    ])('sends one stop and tells only when the PC %s', async (_case, reply, unconfirmed) => {
      const pc = await scrolls(() => reply);
      const page = await pc.scroll();
      if (ownStop) page.stopOwn();
      await pc.stop();
      expect(pc.stops).toEqual([page.tab]);
      expect(page.moving()).toBe(unconfirmed);
      expect(pc.tell.mock.calls).toEqual(unconfirmed ? [[unconfirmedScroll]] : []);
    });
  });

  it('does not take a closed connection for a stopped scroll', async () => {
    const pc = await scrolls(() => undefined);
    const page = await pc.scroll();
    page.stopOwn();
    const stopping = pc.stop();
    page.close();
    await stopping;
    expect(pc.tell.mock.calls).toEqual([[unconfirmedScroll]]);
  });

  it('waits for the stop on its way without delaying other work, and leaves a newer scroll and another owner moving', async () => {
    const pc = await scrolls(() => undefined);
    const page = await pc.scroll();
    const theirs = await pc.scroll(other);
    page.stopOwn();
    const elsewhere = vi.fn(() => 0);
    pc.registry.add({ stop: elsewhere });
    const stopping = pc.stop();
    expect(elsewhere).toHaveBeenCalledOnce();
    const newer = await pc.scroll();
    pc.held[0]!([true, stopped]);
    await stopping;
    expect(pc.stops).toEqual([page.tab]);
    expect([page.moving(), newer.moving(), theirs.moving()]).toEqual([false, true, true]);
    expect(pc.tell).not.toHaveBeenCalled();
  });

  it('keeps one notice for two Stops, and sends it again when the first could not be written', async () => {
    const pc = await scrolls(() => [true, { acted: false }]);
    await pc.scroll();
    pc.tell.mockRejectedValueOnce(new Error('offline'));
    await Promise.all([pc.stop(), pc.stop()]);
    expect(pc.tell.mock.calls).toEqual([[unconfirmedScroll], [unconfirmedScroll]]);
    expect(pc.log.warn).toHaveBeenCalledWith({ where: 'owner_stop_notice', failure: 'Error' }, 'voice.live_entry.error');
    await pc.stop();
    expect(pc.tell).toHaveBeenCalledTimes(2);
  });
});
