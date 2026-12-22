// Joined hidden-Chromium case, backend side. `check-passage-handoff-parity.mjs --joined` stages this file beside the pinned
// backend and runs it with the backend's own vitest. It starts the real WindowsBrowserChannel, the real receipt route, the
// real hand-off and the real draft routes and append on a loopback port, then runs the existing hidden Electron fixture
// (`check-realtime-reading.mjs`, joined mode), whose real feed, panel and Chromium pages talk to that port over real HTTP.
//
// Real: channel, receipt and draft routes, schemas, hand-off, draft append, the Windows feed and panel, Chromium pages and
// their motion, a real HTTP request and event stream between them.
// Simulated: the /now/events route (frames go straight onto one event stream), the draft store (in memory, with the
// revision rule) and the two devices that edit it (real PUT routes, no phone), the recipient (the name on the draft's first
// line), the Chat and Voice grant carrying (the fixture passes the panel's grant), and the clock, which only moves when the
// fixture says so. Nothing is shown, focused, typed into, heard or sent to a live service.
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { windowsPassageReceiptSchema, windowsPassageRequestSchema } from '@jarvis/contracts';
import { handOffStoppedWindowsPassage } from './windows-passage.js';
import { WindowsBrowserChannel, registerWindowsBrowserReceipt } from './windows-browser.js';
import { appendToChatDraft, registerConversationDraftRoutes } from './conversation-drafts.js';

const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;
const fixture = JSON.parse(readFileSync(new URL('../../../../packages/contracts/src/windows-device-receipt.fixtures.json', import.meta.url), 'utf8'));
const { device, expected } = fixture;
const page = expected.references.page;
const passage: string = device.local.P120.text;
const owner = 'owner-joined';
const realStart = { at: Date.now(), tick: performance.now() };
const realNow = () => realStart.at + (performance.now() - realStart.tick);
const digestOf = (text: string) => createHash('sha256').update(text.replace(/\s+/g, ' ').trim()).digest('hex').slice(0, 32);

/** Whether any string the channel keeps, in its maps, sets and fields however nested, contains the text. */
const holds = (state: unknown, text: string, seen = new Set<unknown>()): boolean => {
  if (typeof state === 'string') return state.includes(text);
  if (!state || typeof state !== 'object' || seen.has(state)) return false;
  seen.add(state);
  const parts = state instanceof Map ? [...state.keys(), ...state.values()] : state instanceof Set || Array.isArray(state) ? [...state] : Object.values(state);
  return parts.some(part => holds(part, text, seen));
};

type Edit = { type: 'edit'; text: string } | { type: 'revoke'; grant: string };
type Arm = { beforeDeliver?: Edit[]; onPermit?: Edit[][]; afterWrite?: Edit[] };

describe('the Windows feed, panel and Chromium pages against the real channel, receipt route, hand-off and draft', () => {
  it('carries the stopped passage into the draft, and delivers nothing once it must not', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const sync = () => vi.setSystemTime(realNow());
    sync();
    const channel = new WindowsBrowserChannel();
    const frames: any[] = [];
    const hits: Array<{ path: string; status: number; body: any }> = [];
    const snapshots = new Map<string, string>();
    const tickets = new Map<string, Promise<unknown>>();
    const draft = { text: '', revision: 0, appends: 0 };
    let session = '';
    let arm: Arm = {};
    let permitChecks = 0;

    const app = Fastify();
    app.decorate('ownerObjectId', owner);
    app.decorate('workspaceCommands', { windowsBrowser: channel } as never);
    app.decorate('conversationStore', {
      readDraft: async () => ({ text: draft.text, revision: draft.revision }),
      writeDraft: async (_owner: string, text: string, expectedRevision: number) => {
        if (expectedRevision !== draft.revision) return { applied: false, draft: { text: draft.text, revision: draft.revision } };
        draft.text = text; draft.revision += 1;
        return { applied: true, draft: { text: draft.text, revision: draft.revision } };
      },
    } as never);
    app.addHook('onRequest', async request => {
      const identity = request.headers.authorization;
      request.principal = identity ? { objectId: identity, tabId: 'fixture', displayName: 'Fixture' } as never : null;
    });
    app.addHook('onResponse', async (request, reply) => {
      if (/\/now\/windows\/browser\//.test(request.url)) hits.push({ path: request.url, status: reply.statusCode, body: request.body });
    });
    registerWindowsBrowserReceipt(app);
    registerConversationDraftRoutes(app);

    // Another device types more at the end of the one shared draft, through the real route and its revision check.
    const perform = async (edit: Edit) => {
      if (edit.type === 'revoke') { channel.revokeGrant(edit.grant); return; }
      const response = await app.inject({ method: 'PUT', url: '/conversation/draft', headers: { authorization: owner }, payload: { expectedRevision: draft.revision, text: draft.text + edit.text } });
      expect(response.statusCode).toBe(200);
    };
    // The same edit made in the middle of a synchronous check, where the hand-off cannot yield: the store's own rule, no route.
    const performNow = (edit: Edit) => {
      if (edit.type === 'revoke') { channel.revokeGrant(edit.grant); return; }
      draft.text += edit.text; draft.revision += 1;
    };

    app.get('/now/events', async (request, reply) => {
      reply.hijack();
      const raw = reply.raw;
      raw.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
      const write = (name: string, data: unknown) => raw.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
      session = randomUUID();
      const dispose = channel.connect(owner, session, frame => {
        frames.push(frame);
        write(frame.kind === 'cancel' ? 'windows-browser-cancel' : 'windows-browser', frame);
        return true;
      });
      write('workspace-ready', { sessionId: session, windowsTurnOrigin: true, windowsVoiceTab: true });
      request.raw.on('close', dispose);
    });

    // The fixture's controls: what the app and the owner's other device do on the server side, always on one clock.
    type Body = Record<string, any>;
    const ctl = (path: string, handler: (body: Body) => unknown | Promise<unknown>) =>
      app.route({ method: path.startsWith('GET ') ? 'GET' : 'POST', url: '/ctl/' + path.replace(/^GET /, ''), handler: async request => handler((request.body ?? {}) as Body) });
    ctl('GET fixture', () => ({ owner, passage, anchorId: page.anchor.id, digest: page.digest, organizer: fixture.task.organizers.B }));
    ctl('GET session', () => ({ session }));
    ctl('inspect', async ({ tabId, grant, url }) => {
      sync();
      const read = await channel.request(owner, session, { kind: 'inspect', tabId } as never, new AbortController().signal, grant) as any;
      channel.recordSnapshot(owner, session, tabId, grant, { snapshotId: read.snapshotId, supportsContinuousScroll: read.supportsContinuousScroll, url });
      snapshots.set(tabId, read.snapshotId);
      return { snapshotId: read.snapshotId, supportsContinuousScroll: read.supportsContinuousScroll };
    });
    ctl('act', async ({ tabId, grant, mode }) => {
      sync();
      const input = { tabId, snapshotId: snapshots.get(tabId), action: 'scroll', mode, ...(mode === 'continuous' ? { direction: 'down', elementIndex: 0 } : {}) };
      const before = frames.length;
      const done = channel.request(owner, session, { kind: 'act', tabId, input } as never, new AbortController().signal, grant);
      const id = frames[before]?.id as string;
      try { return { id, result: await done }; } catch (error) { return { id, error: String(error) }; }
    });
    ctl('latest', ({ tabId, grant }) => ({ stop: channel.latestStoppedPassage(owner, session, tabId, grant) ?? null }));
    ctl('revoke', ({ grant }) => { channel.revokeGrant(grant); return { revoked: channel.isRevoked(grant) }; });
    ctl('churn', ({ count }) => { for (let n = 0; n < count; n += 1) channel.revokeGrant(randomUUID()); return {}; });
    ctl('isRevoked', ({ grant }) => ({ revoked: channel.isRevoked(grant) }));
    ctl('advance', async ({ ms }) => { await vi.advanceTimersByTimeAsync(ms); return {}; });
    ctl('arm', body => { arm = body as Arm; permitChecks = 0; return {}; });
    ctl('draft/reset', ({ text }) => { Object.assign(draft, { text, revision: 3, appends: 0 }); arm = {}; return {}; });
    ctl('GET draft', () => ({ text: draft.text, revision: draft.revision, appends: draft.appends }));
    ctl('GET frames', () => frames.map(frame => ({ id: frame.id, kind: frame.kind, tabId: frame.tabId, reference: frame.reference })));
    ctl('GET hits', () => hits);
    ctl('edit', async ({ text }) => { await perform({ type: 'edit', text }); return {}; });
    ctl('handoff/start', ({ stopId }) => {
      sync();
      const ticket = randomUUID();
      const armed = arm; arm = {}; permitChecks = 0;
      const deliver = async (text: string, permitted: () => boolean) => {
        for (const edit of armed.beforeDeliver ?? []) await perform(edit);
        // The store the hand-off writes through counts only its own writes, and runs the edits armed for after one.
        const store = {
          readDraft: (o: string) => (app.conversationStore as any).readDraft(o),
          writeDraft: async (o: string, next: string, expectedRevision: number) => {
            const written = await (app.conversationStore as any).writeDraft(o, next, expectedRevision);
            if (written.applied) { draft.appends += 1; for (const edit of armed.afterWrite ?? []) await perform(edit); }
            return written;
          },
        };
        return appendToChatDraft(store as never, owner, text, () => {
          const edits = armed.onPermit?.[permitChecks] ?? [];
          permitChecks += 1;
          for (const edit of edits) performNow(edit);
          return permitted();
        });
      };
      tickets.set(ticket, handOffStoppedWindowsPassage({ owner, stopId, signal: new AbortController().signal, channel, deliver } as never).catch(error => ({ error: String(error) })));
      return { ticket };
    });
    ctl('handoff/await', async ({ ticket }) => await tickets.get(ticket));

    await app.listen({ port: 0, host: '127.0.0.1' });
    const address = app.server.address() as { port: number };
    const base = `http://127.0.0.1:${address.port}`;

    const electron = process.env.PARITY_ELECTRON as string;
    const script = process.env.PARITY_REALTIME_SCRIPT as string;
    const realTimeout = realSetTimeout;
    const code = await new Promise<number | null>(resolve => {
      const child = spawn(electron, [script], {
        stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true,
        env: { ...process.env, JARVIS_JOINED_BACKEND: base, ELECTRON_ENABLE_LOGGING: '' },
      });
      // Only this spawned fixture is ever stopped, by its own pid and its own process tree.
      const stop = () => { try { spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* gone */ } };
      const alive = () => child.exitCode === null && child.signalCode === null;
      let passed = false;
      // A fixture that neither passes nor ends must not outlive the test.
      const watchdog = realTimeout(() => { if (alive()) { console.warn('[joined] the hidden Chromium fixture did not finish within 240 s and was stopped by pid ' + child.pid); stop(); } }, 240_000);
      child.stdout!.on('data', chunk => {
        process.stdout.write(chunk);
        // Electron has been seen to hang while quitting after a pass; the pass line is the result, so the tree is stopped by pid.
        if (!passed && String(chunk).includes('Joined passage check passed')) {
          passed = true;
          realTimeout(() => { if (alive()) { console.warn('[joined] quit hang: Electron had not exited 8 s after the pass and was stopped by pid ' + child.pid); stop(); } }, 8000);
        }
      });
      child.on('exit', status => { realClearTimeout(watchdog); resolve(passed ? 0 : status); });
      child.on('error', () => { realClearTimeout(watchdog); resolve(-1); });
    });
    expect(code, 'the hidden Chromium fixture passed against the real backend').toBe(0);

    // Whatever the fixture did, this is what the real server saw, and it must agree with the pinned contract.
    const passageFrames = frames.filter(frame => frame.kind === 'passage');
    expect(passageFrames.length).toBeGreaterThan(5);
    for (const frame of passageFrames) {
      expect(windowsPassageRequestSchema.safeParse(frame).success).toBe(true);
      expect(Object.keys(frame).sort()).toEqual([...Object.keys(fixture.handoff.frame.request)].sort());
      expect(frame.reference.digest).toBe(page.digest);
      expect(frame.reference.anchor).toEqual(page.anchor);
    }
    const answers = hits.filter(hit => /\/receipt$/.test(hit.path) && ['resolved', 'unavailable'].includes(hit.body?.result?.status));
    expect(answers.length).toBeGreaterThan(5);
    for (const { body, status } of answers) {
      expect(windowsPassageReceiptSchema.safeParse(body).success).toBe(true);
      expect([204, 409]).toContain(status);
      expect(body.result).toEqual(body.result.status === 'resolved' ? { status: 'resolved', text: passage } : { status: 'unavailable' });
    }
    expect(answers.filter(hit => hit.status === 204 && hit.body.result.status === 'resolved').length).toBeGreaterThan(0);
    expect(answers.some(hit => hit.status === 409)).toBe(true);
    // The text left the app only inside those answers (a page read for Chat carries the page, so only the commands that act and
    // end a scroll are checked), and the server kept none of it.
    const frameOf = (path: string) => frames.find(frame => path.includes(frame.id));
    const elsewhere = hits.filter(hit => !answers.includes(hit) && (/scroll-ended$/.test(hit.path) || frameOf(hit.path)?.kind === 'act'));
    expect(elsewhere.length).toBeGreaterThan(5);
    expect(JSON.stringify(elsewhere)).not.toContain(passage);
    expect(digestOf(passage)).toBe(page.digest);
    expect(holds(channel, passage)).toBe(false);
    vi.useRealTimers();
    await app.close();
  }, 300_000);
});
