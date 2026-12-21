// Joined offline parity: the real Windows feed (electron/workspace-feed.mjs) against the real backend channel, schemas, receipt
// route and hand-off at the pinned commit. `check-passage-handoff-parity.mjs` stages both and runs this file with the backend's
// own vitest; it is not collected by the Windows app's tests.
//
// Real here: WindowsBrowserChannel, registerWindowsBrowserReceipt (Fastify, injected), handOffWindowsPassage, appendToChatDraft,
// the contract schemas and fixture, and the Windows feed with its validation, stop evidence and receipts.
// Simulated here: the page and the browser panel (what a stop records, what one read returns), the SSE transport (frames go
// straight into the feed's event stream), the recipient and draft store (an in-memory stand-in with the backend test's
// revision rule), and the clock. No window, no input, no network, no device.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readWindowsStoppedPassage, windowsPassageReceiptSchema, windowsPassageRequestSchema } from '@jarvis/contracts';
import { handOffStoppedWindowsPassage, handOffWindowsPassage } from './windows-passage.js';
import { WindowsBrowserChannel, registerWindowsBrowserReceipt } from './windows-browser.js';
import { appendToChatDraft } from './conversation-drafts.js';

const issued = vi.hoisted(() => [] as string[]);
vi.mock('node:crypto', async importOriginal => {
  const actual = await importOriginal<typeof import('node:crypto')>();
  return { ...actual, randomUUID: () => issued.shift() ?? actual.randomUUID() };
});

const fixture = JSON.parse(readFileSync(new URL('../../../../packages/contracts/src/windows-device-receipt.fixtures.json', import.meta.url), 'utf8'));
const feedDir = process.env.PARITY_FEED_DIR as string;
const { workspaceFeed, passageRequest } = await import(pathToFileURL(join(feedDir, 'electron', 'workspace-feed.mjs')).href);

const { device, expected } = fixture;
const { G1, G2 } = device.grants;
const { M1, M2 } = device.motions;
const session = device.workspaceSessionId;
const owner = 'owner-device-receipt';
const lease = '11111111-1111-4111-8111-111111111111';
const passage = device.local.P120.text;
const page = expected.references.page;
const withPassage = fixture.receipts.stopM1.find((entry: { name: string }) => entry.name === 'with_passage').result;
const frameId = fixture.handoff.frame.request.id;
const draftBefore = `To: ${fixture.task.organizers.B}\n\nCould you confirm the agenda before Friday?`;
const draftAfter = `${draftBefore}\n\n${passage}`;
const flush = async (turns = 8) => { for (let i = 0; i < turns; i++) await new Promise(resolve => setImmediate(resolve)); };
const digestOf = (text: string) => createHash('sha256').update(text.replace(/\s+/g, ' ').trim()).digest('hex').slice(0, 32);

let teardown: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  for (const close of teardown) await close();
  teardown = [];
  vi.useRealTimers();
  issued.length = 0;
});

/** Dan's Windows app (the real feed over a simulated page), the real channel and route, and one shared draft. */
async function world(initialDraft = draftBefore) {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  vi.setSystemTime(fixture.handoff.frame.now);
  const channel = new WindowsBrowserChannel();
  const sent: Array<{ id: string; kind: string }> = [];
  const app = Fastify();
  app.decorate('ownerObjectId', owner);
  app.decorate('workspaceCommands', { windowsBrowser: channel } as never);
  app.addHook('onRequest', async request => {
    const identity = request.headers.authorization;
    request.principal = identity ? { objectId: identity, tabId: 'fixture', displayName: 'Fixture' } as never : null;
  });
  registerWindowsBrowserReceipt(app);
  teardown.push(() => app.close());

  // The simulated page and panel.
  const shares = new Map<string, string>([[M1.tabId, G1], [M2.tabId, G1]]);
  const motions = new Map<string, string>();
  const reads: string[] = [];
  const gates: Promise<unknown>[] = [];
  const hooks = { afterRead: undefined as undefined | (() => unknown), text: undefined as undefined | (() => unknown) };
  const runs: string[] = [];
  // What the page shows at the top edge of a tab when it is stopped; the read answers for the anchor a stop recorded.
  const tops = new Map<string, { anchorId: string; text: string }>();
  const topOf = (tabId: string) => tops.get(tabId) ?? { anchorId: page.anchor.id, text: passage };
  const runBrowser = async (frame: any, _signal: AbortSignal, _end: () => void, place: (record: unknown) => void) => {
    runs.push(frame.id);
    if (frame.input.mode === 'continuous') { motions.set(frame.tabId, frame.id); return { acted: true, action: 'scroll', scrollState: 'running' }; }
    const top = topOf(frame.tabId);
    place({
      tabId: frame.tabId, motionId: motions.get(frame.tabId), stopId: frame.id, grant: shares.get(frame.tabId), url: device.local.D.url,
      load: page.load, passage: { anchor: { id: top.anchorId }, digest: digestOf(top.text) },
    });
    return { acted: true, action: 'scroll', scrollState: 'stopped' };
  };
  const sharedTab = (tabId: string, grant?: string) => shares.get(tabId) && (!grant || grant === shares.get(tabId)) ? { windowsTab: { id: tabId, grant: shares.get(tabId) } } : undefined;
  const readPassage = async (_tabId: string, record: { passage: { anchor: { id: string } } }) => {
    reads.push('read');
    for (const gate of gates) await gate;
    await hooks.afterRead?.();
    if (hooks.text) return hooks.text();
    return [...tops.values(), { anchorId: page.anchor.id, text: passage }].find(top => top.anchorId === record.passage.anchor.id)?.text;
  };

  // The feed's one line to the server: the event stream in, and the receipt routes into the real Fastify app.
  const posts: Array<{ path: string; payload: any; status: number }> = [];
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const push = (name: string, data: unknown) => controller.enqueue(new TextEncoder().encode(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`));
  const request = async (method: string, path: string, payload: unknown, _headers: unknown, allow: number[] = [], _raw: boolean, signal?: AbortSignal) => {
    if (path === '/now/events') {
      const body = new ReadableStream<Uint8Array>({ start(c) { controller = c; } });
      signal?.addEventListener('abort', () => { try { controller.close(); } catch { /* closed */ } }, { once: true });
      return new Response(body);
    }
    signal?.throwIfAborted();
    const response = await app.inject({ method: method as 'POST', url: path, headers: { authorization: owner }, payload: payload as object });
    posts.push({ path, payload, status: response.statusCode });
    if (response.statusCode >= 400 && !allow.includes(response.statusCode)) throw new Error(`HTTP ${response.statusCode}`);
    return new Response(null, { status: response.statusCode });
  };
  const feed = workspaceFeed(request, () => {}, runBrowser, sharedTab, undefined, readPassage);
  feed.start(lease);
  teardown.push(() => feed.stop());
  await flush();

  const connectApp = (workspaceSession = session) => channel.connect(owner, workspaceSession, frame => {
    sent.push(frame as never);
    push(frame.kind === 'cancel' ? 'windows-browser-cancel' : 'windows-browser', frame);
    return true;
  });
  const disconnect = connectApp();
  push('workspace-ready', { sessionId: session, windowsTurnOrigin: true });
  await flush();

  const snapshot = (name: 'M1' | 'M2', url: string) =>
    channel.recordSnapshot(owner, session, device.motions[name].tabId, G1, { supportsContinuousScroll: true, snapshotId: `snap-${name}`, url });
  const act = (name: 'M1' | 'M2', mode: 'continuous' | 'stop') => channel.request(owner, session, {
    kind: 'act', tabId: device.motions[name].tabId,
    input: { tabId: device.motions[name].tabId, snapshotId: `snap-${name}`, action: 'scroll', ...(mode === 'continuous' ? { direction: 'down' } : {}), mode },
  } as never, new AbortController().signal, G1);
  const active = (name: 'M1' | 'M2') => channel.scrollState(owner, session, device.motions[name].tabId, G1)?.continuousScrollActive;
  for (const [name, url] of [['M1', device.local.D.url], ['M2', device.local.M2Page.url]] as const) {
    snapshot(name, url);
    issued.push(device.motions[name].motionId);
    await act(name, 'continuous');
  }
  const stop = async (name: 'M1' | 'M2', stopId?: string) => {
    if (stopId) issued.push(stopId);
    return await act(name, 'stop') as { scrollState: string; stoppedPassage?: unknown };
  };

  const drafts = { draft: { text: initialDraft, revision: 3 }, writes: 0, afterWrite: undefined as undefined | (() => void) };
  const store = {
    readDraft: async () => ({ ...drafts.draft }),
    writeDraft: async (_owner: string, text: string, expectedRevision: number) => {
      if (expectedRevision !== drafts.draft.revision) return { applied: false, draft: { ...drafts.draft } };
      drafts.draft = { text, revision: expectedRevision + 1 };
      drafts.writes += 1;
      drafts.afterWrite?.();
      return { applied: true, draft: { ...drafts.draft } };
    },
  };
  let firstAsk = true;
  // Only the first ask carries the fixture's id; the feed never answers one id twice, so later asks use fresh ones.
  const nextFrameId = () => { if (firstAsk) issued.push(frameId); firstAsk = false; };
  const deliver = (text: string, permitted: () => boolean) => appendToChatDraft(store as never, owner, text, permitted);
  const handOff = (extra: Record<string, unknown> = {}) => {
    nextFrameId();
    return handOffWindowsPassage({
      owner, grant: G1, reference: page, signal: new AbortController().signal, channel, deliver, ...extra,
    } as never);
  };
  /** The owner's choice of one stop by its id: the grant and the reference are the ones the server recorded from that stop's receipt. */
  const handOffStop = (stopId: string, extra: Record<string, unknown> = {}) => {
    nextFrameId();
    return handOffStoppedWindowsPassage({ owner, stopId, signal: new AbortController().signal, channel, deliver, ...extra } as never);
  };
  const untouched = () => {
    expect(drafts.draft).toEqual({ text: initialDraft, revision: 3 });
    expect(drafts.writes).toBe(0);
  };
  const passagePosts = () => posts.filter(post => post.path.endsWith('/receipt') && ['resolved', 'unavailable'].includes(post.payload?.result?.status));
  return { channel, feed, sent, shares, reads, gates, hooks, runs, posts, push, flush, active, stop, drafts, handOff, handOffStop, tops, untouched, passagePosts, disconnect, connectApp, snapshot, act, app };
}

/** The reference the real server reads from the feed's real stop receipt: the only thing that ties a later request to it. */
async function stoppedOnM1(w: Awaited<ReturnType<typeof world>>) {
  const result = await w.stop('M1', M1.stopId);
  expect(readWindowsStoppedPassage((result as never as { stoppedPassage?: unknown }).stoppedPassage, {
    sessionId: session, stopId: M1.stopId, tabId: M1.tabId, motionId: M1.motionId,
  })).toEqual(page);
  return result;
}

describe('the Windows feed against the real channel, receipt route and hand-off', () => {
  it('stops M1 with the pinned reference, leaves M2 running, then carries the passage into the unsent draft', async () => {
    const w = await world();
    const result = await stoppedOnM1(w);
    expect(result.scrollState).toBe('stopped');
    expect(result.stoppedPassage).toEqual(withPassage.stoppedPassage);
    expect(w.active('M1')).toBe(false);
    expect(w.active('M2')).toBe(true);
    expect(w.reads).toEqual([]);
    const pending = w.handOff();
    expect(await pending).toEqual({ status: 'delivered', from: 'windows' });
    expect(w.sent.at(-1)).toEqual(expect.objectContaining({ id: frameId, kind: 'passage' }));
    expect(w.drafts.draft).toEqual({ text: draftAfter, revision: 4 });
    expect(w.drafts.draft.text).toContain(fixture.task.organizers.B);
    expect(w.reads).toHaveLength(1);
    expect(w.active('M2')).toBe(true);
    // The feed answered once, with exactly the receipt the pinned schema accepts, and nothing else carried the text.
    expect(w.passagePosts().map(post => [post.status, windowsPassageReceiptSchema.safeParse(post.payload).success])).toEqual([[204, true]]);
    expect(JSON.stringify(w.posts.filter(post => !w.passagePosts().includes(post)))).not.toContain(passage);
    // Asking again reads the page once more, never replays the old answer, and the draft does not gain the passage twice.
    expect(await w.handOff()).toEqual({ status: 'delivered', from: 'windows' });
    expect(w.reads).toHaveLength(2);
    expect(w.drafts.draft).toEqual({ text: draftAfter, revision: 4 });
    expect(w.drafts.writes).toBe(1);
  });

  it('keeps an immediate stop independent of a passage read that is still in flight', async () => {
    const w = await world();
    await stoppedOnM1(w);
    let release!: () => void;
    w.gates.push(new Promise<void>(resolve => { release = resolve; }));
    const pending = w.handOff();
    await w.flush();
    expect(w.reads).toHaveLength(1);
    const second = await w.stop('M2');
    expect(second.scrollState).toBe('stopped');
    expect(w.active('M2')).toBe(false);
    expect(w.passagePosts()).toEqual([]);
    release(); w.gates.length = 0;
    expect(await pending).toEqual({ status: 'delivered', from: 'windows' });
    expect(w.drafts.draft.text).toBe(draftAfter);
  });

  it('accepts the fixture frame and refuses every invalid variant in both the real schema and the feed', () => {
    const base = fixture.handoff.frame.request;
    expect(windowsPassageRequestSchema.safeParse(base).success).toBe(true);
    expect(passageRequest(base, fixture.handoff.frame.now)).toEqual(base);
    for (const variant of fixture.handoff.frame.invalid as Array<{ name: string; set?: Record<string, any>; remove?: string[] }>) {
      const frame: Record<string, any> = { ...base, ...(variant.set ?? {}) };
      if (variant.set?.reference) frame.reference = { ...base.reference, ...variant.set.reference };
      for (const key of variant.remove ?? []) delete frame[key];
      expect(windowsPassageRequestSchema.safeParse(frame).success, variant.name).toBe(false);
      expect(passageRequest(frame, fixture.handoff.frame.now), variant.name).toBeUndefined();
    }
    const timing = [{ ...base, expiresAt: fixture.handoff.frame.now }, { ...base, expiresAt: fixture.handoff.frame.now + 31_000 }];
    for (const frame of timing) expect(passageRequest(frame, fixture.handoff.frame.now)).toBeUndefined();
  });

  it('sends only receipts the pinned schema accepts: unavailable for a page that no longer matches, never a reason or text', async () => {
    const w = await world();
    await stoppedOnM1(w);
    for (const text of [undefined, '', 'x'.repeat(4001)]) {
      w.hooks.text = () => text;
      expect(await w.handOff()).toEqual({ status: 'unavailable', offerReshare: true });
      const [post] = w.passagePosts().slice(-1);
      expect(post!.payload.result).toEqual({ status: 'unavailable' });
      expect(windowsPassageReceiptSchema.safeParse(post!.payload).success).toBe(true);
    }
    // Another text for the same place is a different passage: the real server's digest gate refuses it.
    w.hooks.text = () => 'Agenda item 120: approve the Q3 budget.';
    expect(await w.handOff()).toEqual({ status: 'unavailable', offerReshare: true });
    w.untouched();
  });

  describe('revocation, rotation and reload leave the draft and its recipient alone', () => {
    it('before the request: nothing is asked of the app and nothing is read', async () => {
      const w = await world();
      await stoppedOnM1(w);
      w.channel.revokeGrant(G1);
      const frames = w.sent.length;
      expect(await w.handOff()).toEqual({ status: 'unavailable', offerReshare: true });
      expect(w.sent).toHaveLength(frames);
      expect(w.reads).toEqual([]);
      w.untouched();
    });

    it('when the app already lost the share the server still counts live: unavailable, no read', async () => {
      const w = await world();
      await stoppedOnM1(w);
      w.shares.delete(M1.tabId);
      expect(await w.handOff()).toEqual({ status: 'unavailable', offerReshare: true });
      expect(w.reads).toEqual([]);
      expect(w.passagePosts().map(post => post.payload.result)).toEqual([{ status: 'unavailable' }]);
      w.untouched();
    });

    it('during the read: the cancel stops the feed, whatever the read returns is thrown away and nothing is posted', async () => {
      const w = await world();
      await stoppedOnM1(w);
      let release!: () => void;
      w.gates.push(new Promise<void>(resolve => { release = resolve; }));
      const pending = w.handOff();
      await w.flush();
      expect(w.reads).toHaveLength(1);
      w.channel.revokeGrant(G1);
      w.shares.delete(M1.tabId);
      await w.flush();
      expect(w.sent.at(-1)).toEqual({ id: frameId, kind: 'cancel' });
      release(); w.gates.length = 0;
      await w.flush();
      expect(await pending).toEqual({ status: 'unavailable', offerReshare: true });
      expect(w.passagePosts()).toEqual([]);
      w.untouched();
    });

    it('after the read, before the transfer: the feed re-checks its own share, and the server re-checks its own', async () => {
      const app = await world();
      await stoppedOnM1(app);
      app.hooks.afterRead = () => app.shares.delete(M1.tabId);
      expect(await app.handOff()).toEqual({ status: 'unavailable', offerReshare: true });
      expect(app.passagePosts().map(post => post.payload.result)).toEqual([{ status: 'unavailable' }]);
      app.untouched();

      const server = await world();
      await stoppedOnM1(server);
      server.hooks.afterRead = () => server.channel.revokeGrant(G1);
      expect(await server.handOff()).toEqual({ status: 'unavailable', offerReshare: true });
      expect(server.passagePosts().every(post => post.status === 409 || post.payload.result.status === 'unavailable')).toBe(true);
      server.untouched();
    });

    it('after the transfer: what was handed over stays, and the old share answers nothing more', async () => {
      const w = await world();
      await stoppedOnM1(w);
      w.drafts.afterWrite = () => { w.channel.revokeGrant(G1); w.shares.delete(M1.tabId); };
      expect(await w.handOff()).toEqual({ status: 'delivered', from: 'windows' });
      expect(w.drafts.draft).toEqual({ text: draftAfter, revision: 4 });
      const frames = w.sent.length, reads = w.reads.length;
      expect(await w.handOff()).toEqual({ status: 'unavailable', offerReshare: true });
      expect([w.sent.length, w.reads.length]).toEqual([frames, reads]);
      expect(w.drafts.draft).toEqual({ text: draftAfter, revision: 4 });
    });

    it('after a rotation: the later share G2 is not the stop\'s share, so the old reference reads nothing', async () => {
      const w = await world();
      await stoppedOnM1(w);
      w.shares.set(M1.tabId, G2);
      expect(await w.handOff()).toEqual({ status: 'unavailable', offerReshare: true });
      expect(await w.handOff({ grant: G2 })).toEqual({ status: 'unavailable', offerReshare: true });
      expect(w.reads).toEqual([]);
      w.untouched();
    });

    it('after a reload: another page load or another workspace session never answers for the old stop', async () => {
      const loaded = await world();
      await stoppedOnM1(loaded);
      loaded.hooks.text = () => undefined;
      expect(await loaded.handOff()).toEqual({ status: 'unavailable', offerReshare: true });
      loaded.untouched();

      const w = await world();
      await stoppedOnM1(w);
      w.disconnect();
      w.push('workspace-ready', { sessionId: device.staleWorkspaceSessionId, windowsTurnOrigin: true });
      await w.flush();
      const frames = w.sent.length;
      expect(await w.handOff()).toEqual({ status: 'unavailable', offerReshare: true });
      expect(w.sent).toHaveLength(frames);
      // The same frame replayed straight into the new session is unavailable too, and reads nothing.
      w.push('windows-browser', { ...fixture.handoff.frame.request, expiresAt: Date.now() + 9000 });
      await w.flush();
      expect(w.reads).toEqual([]);
      w.untouched();
    });

    it('late: an answer that was not given in time is not sent after the server gave up', async () => {
      const w = await world();
      await stoppedOnM1(w);
      let release!: () => void;
      w.gates.push(new Promise<void>(resolve => { release = resolve; }));
      const pending = w.handOff();
      await w.flush();
      await vi.advanceTimersByTimeAsync(10_001);
      expect(await pending).toEqual({ status: 'unavailable', offerReshare: true });
      expect(w.sent.at(-1)).toEqual({ id: frameId, kind: 'cancel' });
      release(); w.gates.length = 0;
      await w.flush();
      expect(w.passagePosts()).toEqual([]);
      w.untouched();
    });

    it('leaves another motion alone: a request that names M2\'s tab, or M1\'s stop from M2, says only unavailable', async () => {
      const w = await world();
      await stoppedOnM1(w);
      expect(w.active('M2')).toBe(true);
      expect(await w.handOff({ reference: { ...page, tabId: M2.tabId, motionId: M2.motionId } })).toEqual({ status: 'unavailable', offerReshare: true });
      expect(w.reads).toEqual([]);
      expect(w.active('M2')).toBe(true);
      w.untouched();
    });
  });

  it('falls back by the fixture order after the share ended: the conversation\'s own text, and no source for a page', async () => {
    const w = await world();
    await stoppedOnM1(w);
    w.channel.revokeGrant(G1);
    w.shares.delete(M1.tabId);
    const source = vi.fn(async () => fixture.handoff.afterRevocation.source.cases[0].answer);
    const frames = w.sent.length;
    expect(await w.handOff({ conversationText: () => passage })).toEqual({ status: 'delivered', from: 'conversation' });
    expect(w.drafts.draft).toEqual({ text: draftAfter, revision: 4 });
    expect(await w.handOff({ sourcePassage: source })).toEqual({ status: 'unavailable', offerReshare: true });
    expect(source).not.toHaveBeenCalled();
    expect(w.sent).toHaveLength(frames);
    expect(w.reads).toEqual([]);
    expect(w.drafts.draft).toEqual({ text: draftAfter, revision: 4 });
  });
});

/** The channel and route alone, with the receipts posted by hand so that each stale, replayed or crossed one can be crafted. */
async function bare() {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  vi.setSystemTime(fixture.handoff.frame.now);
  const channel = new WindowsBrowserChannel();
  const frames: any[] = [];
  channel.connect(owner, session, frame => { frames.push(frame); return true; });
  const app = Fastify();
  app.decorate('ownerObjectId', owner);
  app.decorate('workspaceCommands', { windowsBrowser: channel } as never);
  app.addHook('onRequest', async request => {
    request.principal = request.headers.authorization ? { objectId: request.headers.authorization, tabId: 'fixture', displayName: 'Fixture' } as never : null;
  });
  registerWindowsBrowserReceipt(app);
  teardown.push(() => app.close());
  const post = async (id: string, tabId: string, result: unknown, sessionId = session) =>
    (await app.inject({ method: 'POST', url: `/now/windows/browser/${id}/receipt`, headers: { authorization: owner }, payload: { sessionId, tabId, success: true, result } })).statusCode;
  const tabs = { M1: M1.tabId, M2: M2.tabId };
  const ask = async (name: 'M1' | 'M2', mode: 'continuous' | 'stop') => {
    const tabId = tabs[name];
    channel.recordSnapshot(owner, session, tabId, G1, { supportsContinuousScroll: true, snapshotId: `snap-${name}`, url: device.local.D.url });
    const done = channel.request(owner, session, {
      kind: 'act', tabId, input: { tabId, snapshotId: `snap-${name}`, action: 'scroll', ...(mode === 'continuous' ? { direction: 'down' } : {}), mode },
    } as never, new AbortController().signal, G1) as Promise<any>;
    await flush();
    return { id: frames.at(-1).id as string, tabId, done };
  };
  const start = async (name: 'M1' | 'M2') => {
    const asked = await ask(name, 'continuous');
    expect(await post(asked.id, asked.tabId, { acted: true, action: 'scroll', scrollState: 'running' })).toBe(204);
    await asked.done;
    return asked.id;
  };
  const claim = (tabId: string, motionId: string, anchorId: string, text: string) => ({
    motionId, tabId, load: page.load, anchor: { id: anchorId }, digest: digestOf(text),
  });
  const stopped = (stoppedPassage?: unknown) => ({ acted: true, action: 'scroll', scrollState: 'stopped', ...(stoppedPassage ? { stoppedPassage } : {}) });
  return { channel, frames, post, ask, start, claim, stopped, tabs };
}

describe('the receipt consumer records a stop from its accepted receipt only', () => {
  it('keys the record by the stop frame id and names the start frame id as the motion', async () => {
    const b = await bare();
    const startId = await b.start('M1');
    const stop = await b.ask('M1', 'stop');
    expect(stop.id).not.toBe(startId);
    expect(b.channel.stoppedPassage(owner, stop.id)).toBeUndefined();
    expect(await b.post(stop.id, stop.tabId, b.stopped(b.claim(M1.tabId, startId, page.anchor.id, passage)))).toBe(204);
    expect((await stop.done).scrollState).toBe('stopped');
    const record = b.channel.stoppedPassage(owner, stop.id)!;
    expect(record).toEqual({ stopId: stop.id, grant: G1, reference: { sessionId: session, stopId: stop.id, motionId: startId, tabId: M1.tabId, load: page.load, anchor: { id: page.anchor.id }, digest: page.digest } });
    expect(digestOf(passage)).toBe(page.digest);
    expect(JSON.stringify(record)).not.toMatch(/url|text|source/);
    expect(b.channel.latestStoppedPassage(owner, session, M1.tabId, G1)).toEqual(record);
    expect(b.channel.stoppedPassage('another-owner', stop.id)).toBeUndefined();
  });

  it('never rewrites it from a replayed, crossed or late receipt, and never records one for a refused or revoked stop', async () => {
    const b = await bare();
    const startId = await b.start('M1');
    const stop = await b.ask('M1', 'stop');
    const first = b.claim(M1.tabId, startId, page.anchor.id, passage);
    expect(await b.post(stop.id, stop.tabId, b.stopped(first))).toBe(204);
    await stop.done;
    const record = b.channel.stoppedPassage(owner, stop.id);
    // A repeat of the same receipt, one naming another passage, the start's id, another session and another tab: all refused, nothing changes.
    expect(await b.post(stop.id, stop.tabId, b.stopped(first))).toBe(409);
    expect(await b.post(stop.id, stop.tabId, b.stopped(b.claim(M1.tabId, startId, 'another-anchor', 'another text')))).toBe(409);
    expect(await b.post(startId, stop.tabId, b.stopped(first))).toBe(409);
    expect(await b.post(stop.id, stop.tabId, b.stopped(first), device.staleWorkspaceSessionId)).toBe(409);
    expect(await b.post(stop.id, M2.tabId, b.stopped(first))).toBe(409);
    expect(b.channel.stoppedPassage(owner, stop.id)).toEqual(record);

    // Late: the server gave up after 10 s, so the receipt is refused and records nothing.
    await b.start('M1');
    const late = await b.ask('M1', 'stop');
    const lateEnd = late.done.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(10_001);
    await lateEnd;
    expect(await b.post(late.id, late.tabId, b.stopped(b.claim(M1.tabId, startId, page.anchor.id, passage)))).toBe(409);
    expect(b.channel.stoppedPassage(owner, late.id)).toBeUndefined();

    // Revoked before the receipt: the pending stop is cancelled, the receipt is refused and records nothing.
    await b.start('M2');
    const revoked = await b.ask('M2', 'stop');
    const revokedEnd = revoked.done.catch(() => undefined);
    b.channel.revokeGrant(G1);
    await revokedEnd;
    expect(await b.post(revoked.id, revoked.tabId, b.stopped(b.claim(M2.tabId, device.motions.M2.motionId, 'm2-anchor', 'm2 text')))).toBe(409);
    expect(b.channel.stoppedPassage(owner, revoked.id)).toBeUndefined();
    // What was recorded earlier outlives the revocation (the fallbacks need its digest) and is never read again: see the hand-off tests.
    expect(b.channel.stoppedPassage(owner, stop.id)).toEqual(record);
  });

  it('keeps the stop confirmed but records nothing for evidence of another motion, another tab or a malformed one', async () => {
    const b = await bare();
    const otherMotion = await b.start('M2');
    const cases: Array<[string, (startId: string) => unknown]> = [
      ['another motion', () => b.claim(M1.tabId, otherMotion, page.anchor.id, passage)],
      ['a motion nobody started', () => b.claim(M1.tabId, '99999999-9999-4999-8999-999999999999', page.anchor.id, passage)],
      ['another tab', startId => b.claim(M2.tabId, startId, page.anchor.id, passage)],
      ['no stable anchor', startId => ({ motionId: startId, tabId: M1.tabId, load: page.load, digest: page.digest })],
      ['a digest of the wrong shape', startId => ({ ...b.claim(M1.tabId, startId, page.anchor.id, passage), digest: 'not-a-digest' })],
    ];
    for (const [name, build] of cases) {
      const startId = await b.start('M1');
      const stop = await b.ask('M1', 'stop');
      expect(await b.post(stop.id, stop.tabId, b.stopped(build(startId))), name).toBe(204);
      expect((await stop.done).scrollState, name).toBe('stopped');
      expect(b.channel.stoppedPassage(owner, stop.id), name).toBeUndefined();
    }
    expect(b.channel.latestStoppedPassage(owner, session, M1.tabId, G1)).toBeUndefined();
  });

  it('keeps nothing of an address, text or source the app should never have sent: the record is exactly the pinned reference', async () => {
    const b = await bare();
    for (const extra of [{ url: device.local.D.url }, { text: passage }, { source: { documentId: 'doc', revision: 'r1' } }]) {
      const startId = await b.start('M1');
      const stop = await b.ask('M1', 'stop');
      expect(await b.post(stop.id, stop.tabId, b.stopped({ ...b.claim(M1.tabId, startId, page.anchor.id, passage), ...extra }))).toBe(204);
      expect((await stop.done).scrollState).toBe('stopped');
      const record = b.channel.stoppedPassage(owner, stop.id);
      expect(record!.reference).toEqual({ sessionId: session, stopId: stop.id, motionId: startId, tabId: M1.tabId, load: page.load, anchor: { id: page.anchor.id }, digest: page.digest });
    }
  });

  it('keeps interleaved motions apart: each stop names its own tab and start, and a restart is another stop', async () => {
    const b = await bare();
    const m1 = await b.start('M1');
    const m2 = await b.start('M2');
    const stopM2 = await b.ask('M2', 'stop');
    const stopM1 = await b.ask('M1', 'stop');
    // The receipts cross on the way: M1's evidence on M2's stop is refused as another tab, and nothing is recorded by it.
    const evidence1 = b.claim(M1.tabId, m1, page.anchor.id, passage);
    const evidence2 = b.claim(M2.tabId, m2, 'm2-anchor', 'the M2 page');
    expect(await b.post(stopM2.id, M1.tabId, b.stopped(evidence1))).toBe(409);
    expect(b.channel.stoppedPassage(owner, stopM2.id)).toBeUndefined();
    expect(await b.post(stopM2.id, M2.tabId, b.stopped(evidence2))).toBe(204);
    expect(await b.post(stopM1.id, M1.tabId, b.stopped(evidence1))).toBe(204);
    await Promise.all([stopM1.done, stopM2.done]);
    expect(b.channel.stoppedPassage(owner, stopM1.id)!.reference).toMatchObject({ stopId: stopM1.id, motionId: m1, tabId: M1.tabId, digest: page.digest });
    expect(b.channel.stoppedPassage(owner, stopM2.id)!.reference).toMatchObject({ stopId: stopM2.id, motionId: m2, tabId: M2.tabId, digest: digestOf('the M2 page') });

    const m1Again = await b.start('M1');
    const stopAgain = await b.ask('M1', 'stop');
    expect(await b.post(stopAgain.id, M1.tabId, b.stopped(b.claim(M1.tabId, m1Again, 'later-anchor', 'the later passage')))).toBe(204);
    await stopAgain.done;
    // The older stop still names its own passage; the newest one is the one the stop's caller learns.
    expect(b.channel.stoppedPassage(owner, stopM1.id)!.reference).toMatchObject({ motionId: m1, anchor: { id: page.anchor.id } });
    expect(b.channel.stoppedPassage(owner, stopAgain.id)!.reference).toMatchObject({ motionId: m1Again, anchor: { id: 'later-anchor' } });
    expect(b.channel.latestStoppedPassage(owner, session, M1.tabId, G1)!.stopId).toBe(stopAgain.id);
    expect(b.channel.latestStoppedPassage(owner, session, M2.tabId, G1)!.stopId).toBe(stopM2.id);
    expect(b.channel.stoppedPassage(owner, '99999999-9999-4999-8999-999999999999')).toBeUndefined();
  });
});

describe('the Windows feed carries a stop the owner named by its id, from the real consumer\'s record', () => {
  const framesFor = (w: Awaited<ReturnType<typeof world>>, name: 'M1' | 'M2', mode: 'continuous' | 'stop') =>
    (w.sent as any[]).filter(frame => frame.kind === 'act' && frame.tabId === device.motions[name].tabId && frame.input.mode === mode).map(frame => frame.id as string);
  const asked = (w: Awaited<ReturnType<typeof world>>) => (w.sent as any[]).filter(frame => frame.kind === 'passage');

  it('asks with the ids of the very stop and start frames the feed answered, and delivers that passage', async () => {
    const w = await world();
    const [startId] = framesFor(w, 'M1', 'continuous');
    await w.stop('M1');
    const [stopId] = framesFor(w, 'M1', 'stop');
    // The feed's own stop receipt went to the stop frame's id.
    expect(w.posts.some(post => post.path === `/now/windows/browser/${stopId}/receipt` && post.payload.result.stoppedPassage?.motionId === startId && post.status === 204)).toBe(true);
    const record = w.channel.stoppedPassage(owner, stopId)!;
    expect(record.reference).toMatchObject({ stopId, motionId: startId, tabId: M1.tabId, anchor: { id: page.anchor.id }, digest: page.digest });
    expect(w.channel.latestStoppedPassage(owner, session, M1.tabId, G1)!.stopId).toBe(stopId);
    expect(await w.handOffStop(stopId)).toEqual({ status: 'delivered', from: 'windows' });
    expect(asked(w)).toEqual([expect.objectContaining({ kind: 'passage', tabId: M1.tabId, grant: G1, reference: record.reference })]);
    expect(w.drafts.draft).toEqual({ text: draftAfter, revision: 4 });
    expect(w.active('M2')).toBe(true);
    // A stop the server never recorded has no digest to check text against: the draft is kept and no app is asked.
    const frames = w.sent.length;
    expect(await w.handOffStop('99999999-9999-4999-8999-999999999999')).toEqual({ status: 'unavailable', offerReshare: true });
    expect(await w.handOffStop(startId)).toEqual({ status: 'unavailable', offerReshare: true });
    expect(w.sent).toHaveLength(frames);
    expect(w.drafts.draft).toEqual({ text: draftAfter, revision: 4 });
  });

  it('never delivers another passage across interleaved stops, restarts and swapped answers', async () => {
    const w = await world();
    const t1 = passage, t2 = 'Calendar line 44: move the review to Thursday.', t3 = 'Agenda item 150: close the Q2 actions.';
    w.tops.set(M2.tabId, { anchorId: 'line-44', text: t2 });
    await w.stop('M2');
    await w.stop('M1');
    const [s2] = framesFor(w, 'M2', 'stop'), [s1] = framesFor(w, 'M1', 'stop');
    // M1 restarts and stops somewhere else: another stop, another passage.
    w.tops.set(M1.tabId, { anchorId: 'line-150', text: t3 });
    w.snapshot('M1', device.local.D.url);
    await w.act('M1', 'continuous');
    await w.stop('M1');
    const s1b = framesFor(w, 'M1', 'stop')[1]!;
    expect(new Set([s1, s2, s1b]).size).toBe(3);

    expect(await w.handOffStop(s2)).toEqual({ status: 'delivered', from: 'windows' });
    expect(w.drafts.draft.text).toBe(`${draftBefore}\n\n${t2}`);
    expect(await w.handOffStop(s1)).toEqual({ status: 'delivered', from: 'windows' });
    expect(await w.handOffStop(s1b)).toEqual({ status: 'delivered', from: 'windows' });
    expect(w.drafts.draft.text).toBe(`${draftBefore}\n\n${t2}\n\n${t1}\n\n${t3}`);
    expect(asked(w).map((frame: any) => [frame.reference.stopId, frame.reference.tabId, frame.reference.anchor.id])).toEqual([
      [s2, M2.tabId, 'line-44'], [s1, M1.tabId, page.anchor.id], [s1b, M1.tabId, 'line-150'],
    ]);
    expect(new Set(asked(w).map((frame: any) => frame.reference.motionId)).size).toBe(3);
    expect(w.drafts.writes).toBe(3);

    // An answer for another passage than the stop named is a different digest: refused, and the draft is left as it was.
    const before = { ...w.drafts.draft };
    for (const [stopId, wrong] of [[s1, t2], [s2, t1], [s1b, t1]] as const) {
      w.hooks.text = () => wrong;
      expect(await w.handOffStop(stopId)).toEqual({ status: 'unavailable', offerReshare: true });
    }
    expect(w.drafts.draft).toEqual(before);
    expect(w.active('M2')).toBe(false);
  });

  it('delivers nothing from a stop after its share was revoked, and asks no one', async () => {
    const before = await world();
    await before.stop('M1');
    const [stopId] = framesFor(before, 'M1', 'stop');
    before.channel.revokeGrant(G1);
    const frames = before.sent.length;
    expect(await before.handOffStop(stopId)).toEqual({ status: 'unavailable', offerReshare: true });
    expect(before.sent).toHaveLength(frames);
    expect(before.reads).toEqual([]);
    // The server keeps the record (the fallbacks need its digest); only the share's read is gone.
    expect(before.channel.stoppedPassage(owner, stopId)).toBeDefined();
    before.untouched();
  });

  it('delivers nothing from a stop whose tab was shared again under a new grant', async () => {
    const rotated = await world();
    await rotated.stop('M1');
    const [rotatedStop] = framesFor(rotated, 'M1', 'stop');
    rotated.shares.set(M1.tabId, G2);
    expect(await rotated.handOffStop(rotatedStop)).toEqual({ status: 'unavailable', offerReshare: true });
    expect(rotated.reads).toEqual([]);
    rotated.untouched();
  });

  it('delivers nothing when the share is revoked while the read is in flight: the cancel wins and nothing is posted', async () => {
    const during = await world();
    await during.stop('M1');
    const [duringStop] = framesFor(during, 'M1', 'stop');
    let release!: () => void;
    during.gates.push(new Promise<void>(resolve => { release = resolve; }));
    const pending = during.handOffStop(duringStop);
    await during.flush();
    expect(asked(during)).toHaveLength(1);
    during.channel.revokeGrant(G1);
    during.shares.delete(M1.tabId);
    await during.flush();
    release(); during.gates.length = 0;
    await during.flush();
    expect(await pending).toEqual({ status: 'unavailable', offerReshare: true });
    expect(during.sent.at(-1)).toEqual({ id: frameId, kind: 'cancel' });
    expect(during.passagePosts()).toEqual([]);
    during.untouched();
  });

  it('answers a repeated or late request for one stop at most once, and a late answer to a gave-up read is dropped', async () => {
    const w = await world();
    await w.stop('M1');
    const [stopId] = framesFor(w, 'M1', 'stop');
    expect(await w.handOffStop(stopId)).toEqual({ status: 'delivered', from: 'windows' });
    // The same request frame replayed by the stream is not answered twice.
    const frame = asked(w)[0];
    w.push('windows-browser', { ...frame, expiresAt: Date.now() + 9000 });
    await w.flush();
    expect(w.passagePosts()).toHaveLength(1);
    expect(await w.handOffStop(stopId)).toEqual({ status: 'delivered', from: 'windows' });
    expect(w.drafts.draft).toEqual({ text: draftAfter, revision: 4 });

    let release!: () => void;
    w.gates.push(new Promise<void>(resolve => { release = resolve; }));
    const pending = w.handOffStop(stopId);
    await w.flush();
    await vi.advanceTimersByTimeAsync(10_001);
    expect(await pending).toEqual({ status: 'unavailable', offerReshare: true });
    const posts = w.passagePosts().length;
    release(); w.gates.length = 0;
    await w.flush();
    expect(w.passagePosts()).toHaveLength(posts);
    expect(w.drafts.draft).toEqual({ text: draftAfter, revision: 4 });
  });
});
