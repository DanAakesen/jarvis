import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../config.js';
import { createLogger } from '../logging.js';
import { buildApp, type BuildAppOptions } from '../app.js';
import { createMemoryConversationStore } from '../voice/parity-memory-store.testkit.js';
import { createConversationModule } from './conversation.js';
import { createOwnerWork } from './owner-work.js';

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
    expect(await stopping).toEqual({ stopped: 2, partial: 1, failures: [expect.any(Error)] });
    expect(asked).toEqual(['slow', 'broken']);
    expect(registry.saysStop('dan')).toBe(false);
    expect(registry.saysStop('someone-else')).toBe(true);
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

      expect(await app.ownerWork.stopAll(owner)).toEqual({ stopped: 1, partial: 0, failures: [] });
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

  it('cancels running jobs, pauses running Factory tasks and stops moving scrolls, but nothing of another owner', async () => {
    const started = new Date(Date.now() - 60_000).toISOString();
    const controls: unknown[] = [];
    const list = vi.fn(async () => [
      { id: '1', state: 'Running', startedAt: started },
      { id: '2', state: 'Running', startedAt: new Date(Date.now() + 60_000).toISOString() },
      { id: '3', state: 'Running', startedAt: started },
    ]);
    const app = buildApp(config, createLogger({ ...config, logLevel: 'silent' }), {
      auth: async () => ({ objectId: owner, tenantId: config.auth.tenantId, displayName: 'Dan' }),
      taskStore: { list } as unknown as NonNullable<BuildAppOptions['taskStore']>,
      taskController: { control: async (id, command) => {
        controls.push([id, command]);
        return id === '3' ? { kind: 'invalid-transition' } : { kind: 'ok', task: {} as never };
      } },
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

      expect(await app.ownerWork.stopAll(other)).toEqual({ stopped: 1, partial: 0, failures: [] });
      expect([cancelled, controls]).toEqual([[], []]);
      expect(sent.map(frame => frame.owner)).toEqual([other]);
      sent.length = 0;

      const stopping = app.ownerWork.stopAll(owner);
      await app.backgroundJobs.start('image', 'Newer poster', 2, () => { cancelled.push('newer'); });
      // The task that refused the pause is reported as not wholly stopped, never as stopped.
      expect(await stopping).toEqual({ stopped: 3, partial: 1, failures: [] });
      expect(cancelled).toEqual(['poster']);
      expect(controls).toEqual([['1', { action: 'pause' }], ['3', { action: 'pause' }]]);
      expect(list).toHaveBeenCalledWith({ state: 'Running', limit: 100, offset: 0 });
      expect(sent).toEqual([{ owner, input: expect.objectContaining({ action: 'scroll', mode: 'stop' }) }]);
      expect((await app.backgroundJobs.list()).map(job => [job.title, job.status])).toEqual(
        expect.arrayContaining([['Poster', 'cancelled'], ['Newer poster', 'running']]));
    } finally {
      await app.close();
    }
  });
});
