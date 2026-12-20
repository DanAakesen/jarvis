import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  readWindowsStoppedPassage,
  windowsPassageReceiptSchema,
  windowsPassageRequestSchema,
  windowsScrollStopReceiptSchema,
  type WindowsPassageReference,
} from '@jarvis/contracts';
import { ToolFailure, ToolRefusal } from './tool-registry.js';
import {
  acceptResolvedPassage, acceptSourcePassage, handOffStoppedWindowsPassage, handOffWindowsPassage,
  type PassageChannel, type PassageHandoff, type StoppedPassageHandoff,
} from './windows-passage.js';
import { WindowsBrowserChannel, registerWindowsBrowserReceipt, type WindowsBrowserFrame } from './windows-browser.js';
import { appendToChatDraft } from './conversation-drafts.js';

// The channel names each command with randomUUID(), so the test hands it the fixture's ids and the clients' ids are the proof.
const issued = vi.hoisted(() => [] as string[]);
vi.mock('node:crypto', async importOriginal => {
  const actual = await importOriginal<typeof import('node:crypto')>();
  return { ...actual, randomUUID: () => issued.shift() ?? actual.randomUUID() };
});

type Reads = 'page' | 'document' | null;
interface StopCase { name: string; wire: 'valid' | 'invalid'; result: Record<string, unknown>; reads: Reads; authoritativeSource?: boolean }
interface Source { documentId: string; revision: string }
interface Fixture {
  device: {
    workspaceSessionId: string;
    staleWorkspaceSessionId: string;
    grants: { G1: string; G2: string };
    motions: { M1: { tabId: string; motionId: string; stopId: string }; M2: { tabId: string; motionId: string } };
    local: { D: { url: string }; M2Page: { url: string }; P120: { text: string } };
  };
  source: { D: { authoritative: Source } };
  task: { organizers: { A: string; B: string } };
  receipts: { stopM1: StopCase[] };
  resolve: { reference: 'page' | 'document'; cases: Array<{ name: string; resolution: unknown; accepted: boolean }> };
  handoff: {
    frame: { now: number; request: Record<string, unknown> & { id: string }; receipt: Record<string, unknown> };
    cases: Array<{ name: string; revokedAt: string | null; windowsAnswer: unknown; delivered: boolean; offerReshare: boolean; laterWindowsAnswer?: unknown }>;
    afterRevocation: {
      source: {
        cases: Array<{ name: string; answer: unknown; accepted: boolean }>;
        withoutAuthoritativeSource: { reference: 'page' | 'document'; answer: unknown; accepted: boolean };
      };
    };
  };
  expected: { stop: { confirmedFor: 'M1'; stillRunning: Array<'M1' | 'M2'> }; references: { page: WindowsPassageReference; document: WindowsPassageReference } };
}
// The same fixture the contracts package, and the Windows and iPhone clients, are tested against.
const fixture = JSON.parse(readFileSync(new URL('../../../../packages/contracts/src/windows-device-receipt.fixtures.json', import.meta.url), 'utf8')) as Fixture;
const { device, source, expected } = fixture;
const session = device.workspaceSessionId;
const owner = 'owner-device-receipt';
const grant = randomUUID();
const running = { acted: true, action: 'scroll', scrollState: 'running' };

/** Dan's Windows app with the shared document D (motion M1) and an independent page (motion M2), both scrolling. */
async function scrollingPages() {
  const channel = new WindowsBrowserChannel();
  const frames: WindowsBrowserFrame[] = [];
  const disconnect = channel.connect(owner, session, frame => {
    if (frame.kind !== 'cancel') frames.push(frame);
    return true;
  });
  const tabs = { M1: device.motions.M1.tabId, M2: device.motions.M2.tabId };
  const motions = {} as Record<'M1' | 'M2', string>;
  for (const [name, url] of [['M1', device.local.D.url], ['M2', device.local.M2Page.url]] as const) {
    const tabId = tabs[name];
    channel.recordSnapshot(owner, session, tabId, grant, { supportsContinuousScroll: true, snapshotId: `snap-${name}`, url });
    issued.push(device.motions[name].motionId);
    const started = channel.request(owner, session, {
      kind: 'act', tabId, input: { tabId, snapshotId: `snap-${name}`, action: 'scroll', direction: 'down', mode: 'continuous' },
    } as never, new AbortController().signal, grant);
    motions[name] = frames.at(-1)!.id;
    expect(channel.receipt(owner, session, motions[name], tabId, true, running)).toBe(true);
    await started;
  }
  const active = (tabId: string) => channel.scrollState(owner, session, tabId, grant)?.continuousScrollActive;
  const stopM1 = () => {
    issued.push(device.motions.M1.stopId);
    const stop = channel.request(owner, session, {
      kind: 'act', tabId: tabs.M1, input: { tabId: tabs.M1, snapshotId: 'snap-M1', action: 'scroll', mode: 'stop' },
    } as never, new AbortController().signal, grant);
    return { stop, stopId: frames.at(-1)!.id };
  };
  return { channel, frames, motions, tabs, active, stopM1, disconnect };
}

/** What the server reads from an accepted stop receipt: the passage it can name later, or nothing. */
function passageOf(result: unknown, stopId: string, authoritativeSource?: boolean) {
  return readWindowsStoppedPassage((result as { stoppedPassage?: unknown }).stoppedPassage, {
    sessionId: session, stopId, tabId: device.motions.M1.tabId, motionId: device.motions.M1.motionId,
    ...(authoritativeSource ? { source: source.D.authoritative } : {}),
  });
}

const stopCase = (name: string) => fixture.receipts.stopM1.find(entry => entry.name === name)!;
const withPassage = stopCase('with_passage_and_source');

/** The part of the Windows app's own handler these tests drive; the app's page and share are stood in for. */
interface WindowsFeed {
  stoppedPassageWire?: unknown;
  workspaceFeed(
    request: (method: string, path: string, payload: unknown, headers: unknown, allow: unknown, raw: unknown, signal: AbortSignal) => Promise<Response>,
    emit: (event: unknown) => void,
    runBrowser: (frame: { id: string; input: { mode: string } }, signal: AbortSignal, end: () => void, place: (record: Record<string, unknown>) => void) => Promise<unknown>,
    sharedTab: (tabId: string, grant?: string) => { windowsTab: { id: string; grant: string } } | undefined,
  ): { start(lease: string): void; stop(): void };
}
// The app's real handler, when this checkout has the build that puts `result.stoppedPassage` on the stop receipt; until then those tests are skipped.
const windowsFeed = await import(/* @vite-ignore */ new URL('../../../windows/electron/workspace-feed.mjs', import.meta.url).href)
  .then((module: WindowsFeed) => (typeof module.stoppedPassageWire === 'function' ? module : undefined));

describe('the Windows device receipt for a stop while another motion and a lookup continue', () => {
  afterEach(() => {
    vi.useRealTimers();
    issued.length = 0;
  });

  it('confirms the stop of M1 on D with the passage the app named, and leaves M2 running', async () => {
    const pages = await scrollingPages();
    expect(pages.motions).toEqual({ M1: device.motions.M1.motionId, M2: device.motions.M2.motionId });
    expect(pages.active(pages.tabs.M1)).toBe(true);
    expect(pages.active(pages.tabs.M2)).toBe(true);
    const { stop, stopId } = pages.stopM1();
    expect(stopId).toBe(device.motions.M1.stopId);
    // Issued is not applied: until the receipt arrives the motion is still running and no stop is claimed.
    expect(pages.active(pages.tabs.M1)).toBe(true);
    expect(pages.channel.receipt(owner, session, stopId, pages.tabs.M1, true, withPassage.result)).toBe(true);
    const result = await stop as { scrollState: string };
    expect(result.scrollState).toBe('stopped');
    expect(passageOf(result, stopId, true)).toEqual(expected.references.document);
    // A stop copies nothing and asks the app for nothing more: only the two starts and the stop were ever sent.
    expect(pages.frames.map(({ kind }) => kind)).toEqual(['act', 'act', 'act']);
    expect(pages.active(pages.tabs[fixture.expected.stop.confirmedFor])).toBe(false);
    for (const motion of fixture.expected.stop.stillRunning) expect(pages.active(pages.tabs[motion])).toBe(true);
    // The three commands are different: the motion is the start, not its stop, and M2 is not M1.
    expect(new Set([pages.motions.M1, pages.motions.M2, stopId]).size).toBe(3);
  });

  it('still stops, and claims no passage it cannot trust, for every receipt the app might send', async () => {
    for (const { name, result: receiptResult, reads, authoritativeSource } of fixture.receipts.stopM1) {
      const pages = await scrollingPages();
      const { stop, stopId } = pages.stopM1();
      // The route accepts any body the app sends; only the passage the server can verify is kept.
      expect(pages.channel.receipt(owner, session, stopId, pages.tabs.M1, true, receiptResult), name).toBe(true);
      const result = await stop;
      expect(pages.active(pages.tabs.M1), name).toBe(false);
      expect(pages.active(pages.tabs.M2), name).toBe(true);
      const passage = passageOf(result, stopId, authoritativeSource);
      expect(passage, name).toEqual(reads === null ? undefined : expected.references[reads]);
      for (const secret of [device.local.D.url, device.local.P120.text]) expect(JSON.stringify(passage ?? {}), name).not.toContain(secret);
      issued.length = 0;
    }
  });

  it('accepts exactly the receipts the wire schema accepts, and the server reads no more than the schema allows', () => {
    for (const { name, wire, result } of fixture.receipts.stopM1) {
      const body = { sessionId: session, tabId: device.motions.M1.tabId, success: true, result };
      expect(windowsScrollStopReceiptSchema.safeParse(body).success, name).toBe(wire === 'valid');
    }
  });

  it('rejects a receipt for another session, tab, owner or command, and keeps the stop issued until the right one arrives', async () => {
    const pages = await scrollingPages();
    const { stop, stopId } = pages.stopM1();
    const wrong: Array<[string, boolean]> = [
      ['stale session', pages.channel.receipt(owner, device.staleWorkspaceSessionId, stopId, pages.tabs.M1, true, withPassage.result)],
      ['the other motion\'s tab', pages.channel.receipt(owner, session, stopId, pages.tabs.M2, true, withPassage.result)],
      ['another owner', pages.channel.receipt('someone-else', session, stopId, pages.tabs.M1, true, withPassage.result)],
      ['a command that was never issued', pages.channel.receipt(owner, session, randomUUID(), pages.tabs.M1, true, withPassage.result)],
      ['the start command of M2', pages.channel.receipt(owner, session, pages.motions.M2, pages.tabs.M2, true, withPassage.result)],
    ];
    for (const [name, accepted] of wrong) expect(accepted, name).toBe(false);
    expect(pages.active(pages.tabs.M1)).toBe(true);
    expect(pages.active(pages.tabs.M2)).toBe(true);
    expect(pages.channel.receipt(owner, session, stopId, pages.tabs.M1, true, withPassage.result)).toBe(true);
    await stop;
    expect(pages.active(pages.tabs.M1)).toBe(false);
    expect(pages.active(pages.tabs.M2)).toBe(true);
  });

  it('has no effect when a receipt is replayed: the stop is recorded once and a start receipt cannot restart the motion', async () => {
    const pages = await scrollingPages();
    const { stop, stopId } = pages.stopM1();
    expect(pages.channel.receipt(owner, session, stopId, pages.tabs.M1, true, withPassage.result)).toBe(true);
    const first = await stop;
    const sent = pages.frames.length;
    // The same stop receipt again, a copy that names another passage, and a late copy of M1's start receipt.
    expect(pages.channel.receipt(owner, session, stopId, pages.tabs.M1, true, withPassage.result)).toBe(false);
    expect(pages.channel.receipt(owner, session, stopId, pages.tabs.M1, true, stopCase('with_passage').result)).toBe(false);
    expect(pages.channel.receipt(owner, session, pages.motions.M1, pages.tabs.M1, true, running)).toBe(false);
    expect(pages.active(pages.tabs.M1)).toBe(false);
    expect(pages.active(pages.tabs.M2)).toBe(true);
    expect(pages.frames).toHaveLength(sent);
    expect(await stop).toBe(first);
    // The passage is the first receipt's: a replay never rewrites what the stop said.
    expect(passageOf(first, stopId, true)).toEqual(expected.references.document);
  });

  it('does not claim a stop, or a passage, when the receipt is late or never comes', async () => {
    vi.useFakeTimers();
    const pages = await scrollingPages();
    const { stop, stopId } = pages.stopM1();
    const settled = expect(stop).rejects.toMatchObject({ outcomeUnknown: true });
    await vi.advanceTimersByTimeAsync(10_001);
    await settled;
    await expect(stop).rejects.toBeInstanceOf(ToolFailure);
    // The device may well have stopped, but nothing arrived in time to say so: the server still reports the motion as running
    // and holds no passage for it.
    expect(pages.channel.receipt(owner, session, stopId, pages.tabs.M1, true, withPassage.result)).toBe(false);
    expect(pages.active(pages.tabs.M1)).toBe(true);
    expect(pages.active(pages.tabs.M2)).toBe(true);
  });

  it('does not issue a stop to a session that is gone, and a stop still waiting when it closes is left unconfirmed', async () => {
    const pages = await scrollingPages();
    const { stop, stopId } = pages.stopM1();
    pages.disconnect();
    await expect(stop).rejects.toMatchObject({ outcomeUnknown: true });
    expect(pages.channel.receipt(owner, session, stopId, pages.tabs.M1, true, withPassage.result)).toBe(false);
    expect(pages.channel.scrollState(owner, session, pages.tabs.M1, grant)).toBeUndefined();
    const sent = pages.frames.length;
    await expect(pages.stopM1().stop).rejects.toBeInstanceOf(ToolRefusal);
    expect(pages.frames).toHaveLength(sent);
  });
});

describe('reading a stopped passage again', () => {
  const reference = () => expected.references[fixture.resolve.reference];

  it('returns the text the original session verified and nothing it cannot match to the stop', () => {
    for (const { name, resolution, accepted } of fixture.resolve.cases) {
      const answer = acceptResolvedPassage(reference(), resolution);
      expect(answer, name).toEqual(accepted ? { status: 'resolved', text: device.local.P120.text } : { status: 'unavailable' });
    }
  });

  it('is unavailable for any answer that is not a well-formed resolution of this reference', () => {
    const good = { status: 'resolved', text: device.local.P120.text };
    for (const answer of [undefined, null, 'text', 7, [], {}, { status: 'resolved' }, { ...good, extra: true }, { ...good, text: `${good.text} ` }, { ...good, text: 'x'.repeat(4001) }]) {
      expect(acceptResolvedPassage(reference(), answer), JSON.stringify(answer)).toEqual({ status: 'unavailable' });
    }
    // The same text for a reference that names another digest is another passage.
    expect(acceptResolvedPassage({ digest: 'f'.repeat(32) }, good)).toEqual({ status: 'unavailable' });
  });

  it('delivers only while the share is good: a revocation before, during or right after the read yields no text, and none can be read later', () => {
    const resolved = { status: 'resolved', text: device.local.P120.text };
    const unavailable = { status: 'unavailable' };
    for (const { name, windowsAnswer, delivered, laterWindowsAnswer } of fixture.handoff.cases) {
      expect(acceptResolvedPassage(reference(), windowsAnswer), name).toEqual(delivered ? resolved : unavailable);
      if (laterWindowsAnswer) expect(acceptResolvedPassage(reference(), laterWindowsAnswer), name).toEqual(unavailable);
    }
  });

  it('takes text from a source after revocation only for the exact document, revision and anchor of the stopped passage', () => {
    const { cases, withoutAuthoritativeSource } = fixture.handoff.afterRevocation.source;
    for (const { name, answer, accepted } of cases) {
      expect(acceptSourcePassage(expected.references.document, answer), name)
        .toEqual(accepted ? { status: 'resolved', text: device.local.P120.text } : { status: 'unavailable' });
    }
    // A page reference has no document or revision to match: no source answers for it, and the page address, digest or offset do not either.
    expect(acceptSourcePassage(expected.references[withoutAuthoritativeSource.reference], withoutAuthoritativeSource.answer)).toEqual({ status: 'unavailable' });
    // The two answers never stand in for each other: a source cannot pass the Windows session's check, nor the app's text the source's.
    const sourceAnswer = cases[0]!.answer;
    expect(acceptResolvedPassage(reference(), sourceAnswer)).toEqual({ status: 'unavailable' });
    expect(acceptSourcePassage(expected.references.document, fixture.resolve.cases[0]!.resolution)).toEqual({ status: 'unavailable' });
  });
});

describe('carrying a stopped passage into the shared Chat draft because the owner asked', () => {
  type Sent = WindowsBrowserFrame | { id: string; kind: 'cancel' };
  const { G1, G2 } = device.grants;
  const { M1 } = device.motions;
  const { request: passageFrame, receipt: passageReceipt } = fixture.handoff.frame;
  const frameId = passageFrame.id;
  const reference = expected.references.document;
  const passage = device.local.P120.text;
  const resolved = { status: 'resolved', text: passage };
  const unavailable = { status: 'unavailable' };
  const draftBefore = `To: ${fixture.task.organizers.B}\n\nCould you confirm the agenda before Friday?`;
  const draftAfter = `${draftBefore}\n\n${passage}`;
  const sourceAnswer = fixture.handoff.afterRevocation.source.cases[0]!.answer;
  let teardown: Array<() => Promise<unknown>> = [];

  afterEach(async () => {
    await Promise.all(teardown.map(close => close()));
    teardown = [];
    vi.useRealTimers();
    issued.length = 0;
  });

  /** Dan's Windows app, a second Windows session, the real receipt route and one shared Chat draft that can be changed meanwhile. */
  async function world(initialDraft = draftBefore) {
    issued.length = 0;
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.setSystemTime(fixture.handoff.frame.now);
    const channel = new WindowsBrowserChannel();
    const sent: Sent[] = [];
    const other: Sent[] = [];
    const disconnect = channel.connect(owner, session, frame => { sent.push(frame); return true; });
    channel.connect(owner, device.staleWorkspaceSessionId, frame => { other.push(frame); return true; });
    const app = Fastify();
    app.decorate('ownerObjectId', owner);
    app.decorate('workspaceCommands', { windowsBrowser: channel } as never);
    app.addHook('onRequest', async request => {
      const identity = request.headers.authorization;
      request.principal = identity ? { objectId: identity, tenantId: 'fixture', displayName: 'Fixture' } : null;
    });
    registerWindowsBrowserReceipt(app);
    teardown.push(() => app.close());
    const drafts = {
      draft: { text: initialDraft, revision: 3 },
      writes: 0,
      beforeRead: undefined as undefined | (() => void | Promise<void>),
      afterWrite: undefined as undefined | (() => void),
    };
    const store = {
      readDraft: async () => { await drafts.beforeRead?.(); return { ...drafts.draft }; },
      writeDraft: async (_owner: string, text: string, expectedRevision: number) => {
        if (expectedRevision !== drafts.draft.revision) return { applied: false, draft: { ...drafts.draft } };
        drafts.draft = { text, revision: expectedRevision + 1 };
        drafts.writes += 1;
        drafts.afterWrite?.();
        return { applied: true, draft: { ...drafts.draft } };
      },
    };
    const answer = (id: string, body: unknown, identity = owner) =>
      app.inject({ method: 'POST', url: `/now/windows/browser/${id}/receipt`, headers: { authorization: identity }, payload: body as object });
    const bodyOf = (result: unknown, tabId = M1.tabId, sessionId = session) => ({ sessionId, tabId, success: true, result });
    const handOff = (extra: Partial<PassageHandoff> = {}) => {
      issued.push(frameId);
      return handOffWindowsPassage({
        owner, grant: G1, reference, signal: new AbortController().signal, channel,
        deliver: (text, permitted) => appendToChatDraft(store, owner, text, permitted),
        ...extra,
      });
    };
    const untouched = () => {
      expect(drafts.draft).toEqual({ text: initialDraft, revision: 3 });
      expect(drafts.writes).toBe(0);
    };
    return { channel, sent, other, drafts, store, answer, bodyOf, handOff, untouched, disconnect };
  }
  type World = Awaited<ReturnType<typeof world>>;

  it('asks the original session once with the pinned frame, delivers the verified text, and keeps the draft and its recipient', async () => {
    const w = await world();
    const pending = w.handOff();
    expect(w.sent).toEqual([passageFrame]);
    expect(windowsPassageRequestSchema.safeParse(w.sent[0]).success).toBe(true);
    const wire = JSON.stringify(w.sent);
    for (const secret of [device.local.D.url, passage, reference.source!.documentId, reference.source!.revision]) expect(wire).not.toContain(secret);
    expect(w.other).toEqual([]);
    expect(windowsPassageReceiptSchema.safeParse(passageReceipt).success).toBe(true);
    expect((await w.answer(frameId, passageReceipt)).statusCode).toBe(204);
    expect(await pending).toEqual({ status: 'delivered', from: 'windows' });
    expect(w.drafts.draft).toEqual({ text: draftAfter, revision: 4 });
    expect(w.drafts.draft.text).toContain(fixture.task.organizers.B);
    expect(w.drafts.draft.text).not.toContain(fixture.task.organizers.A);
    // The answer counts once. A copy of it, or a later request, cannot add the passage again.
    expect((await w.answer(frameId, passageReceipt)).statusCode).toBe(409);
    const again = w.handOff();
    await w.answer(frameId, passageReceipt);
    expect(await again).toEqual({ status: 'delivered', from: 'windows' });
    expect(w.drafts.writes).toBe(1);
  });

  for (const timeline of fixture.handoff.cases) {
    it(`gives the draft the passage only as the share allows: ${timeline.name}`, async () => {
      const w = await world();
      let channel: PassageChannel = w.channel;
      if (timeline.revokedAt === 'before_request') w.channel.revokeGrant(G1);
      if (timeline.revokedAt === 'after_read_before_transfer') {
        channel = {
          isRevoked: grant => w.channel.isRevoked(grant),
          readPassage: async (...args) => {
            const read = await w.channel.readPassage(...args);
            w.channel.revokeGrant(G1);
            return read;
          },
        };
      }
      if (timeline.revokedAt === 'after_transfer') w.drafts.afterWrite = () => w.channel.revokeGrant(G1);
      const pending = w.handOff({ channel });
      if (timeline.revokedAt === 'before_request') {
        expect(w.sent).toEqual([]);
      } else {
        expect(w.sent).toHaveLength(1);
        if (timeline.revokedAt === 'during_read') {
          w.channel.revokeGrant(G1);
          expect(w.sent.at(-1)).toEqual({ id: frameId, kind: 'cancel' });
        }
        // Whatever the app answers after the share ended is refused, and a read that was still open ends with the revocation.
        const posted = await w.answer(frameId, w.bodyOf(timeline.revokedAt === 'during_read' ? resolved : timeline.windowsAnswer));
        expect(posted.statusCode).toBe(timeline.revokedAt === 'during_read' ? 409 : 204);
      }
      expect(await pending).toEqual(timeline.delivered ? { status: 'delivered', from: 'windows' } : { status: 'unavailable', offerReshare: timeline.offerReshare });
      if (timeline.delivered) expect(w.drafts.draft.text).toBe(draftAfter);
      else w.untouched();
      if (timeline.laterWindowsAnswer) {
        // Delivered text stays, but the old share is never read again.
        const sentBefore = w.sent.length;
        expect(await w.handOff()).toEqual({ status: 'unavailable', offerReshare: true });
        expect(w.sent).toHaveLength(sentBefore);
        expect(w.drafts.draft.text).toBe(draftAfter);
        expect(acceptResolvedPassage(reference, timeline.laterWindowsAnswer)).toEqual(unavailable);
      }
    });
  }

  it('does not deliver when the share ends while the draft is being read, and never delays the revocation', async () => {
    const w = await world();
    w.drafts.beforeRead = () => w.channel.revokeGrant(G1);
    const pending = w.handOff();
    await w.answer(frameId, passageReceipt);
    expect(await pending).toEqual({ status: 'unavailable', offerReshare: true });
    w.untouched();
    // The revocation itself is synchronous: nothing waits for a read, a pending request or the draft.
    const revoking = await world();
    revoking.handOff();
    const started = revoking.sent.length;
    revoking.channel.revokeGrant(G1);
    expect(revoking.channel.isRevoked(G1)).toBe(true);
    expect(revoking.sent).toHaveLength(started + 1);
  });

  it('refuses an answer that is still on its way when the share ends, keeps none of the passage, and lets neither a replay nor a later share bring it back', async () => {
    /** Whether any string the channel keeps, in its maps, sets and fields however nested, contains the text. */
    const holds = (state: unknown, text: string, seen = new Set<unknown>()): boolean => {
      if (typeof state === 'string') return state.includes(text);
      if (!state || typeof state !== 'object' || seen.has(state)) return false;
      seen.add(state);
      const parts = state instanceof Map ? [...state.keys(), ...state.values()] : state instanceof Set || Array.isArray(state) ? [...state] : Object.values(state);
      return parts.some(part => holds(part, text, seen));
    };
    expect(holds({ stops: new Map([['k', [{ text: `before ${passage} after` }]]]) }, passage)).toBe(true);

    const w = await world();
    const pending = w.handOff();
    // The answer has left the app: the request is sent but the server has not handled it when the owner ends the share.
    const onItsWay = w.answer(frameId, passageReceipt);
    w.channel.revokeGrant(G1);
    expect((await onItsWay).statusCode).toBe(409);
    expect(await pending).toEqual({ status: 'unavailable', offerReshare: true });
    w.untouched();
    expect(holds(w.channel, passage)).toBe(false);
    expect(JSON.stringify([w.sent, w.other])).not.toContain(passage);
    // A copy of it, or a later request for the same passage, finds nothing to revive, even once the app shares the tab again.
    expect((await w.answer(frameId, passageReceipt)).statusCode).toBe(409);
    w.channel.recordSnapshot(owner, session, M1.tabId, G2, { supportsContinuousScroll: true, snapshotId: 'snap-M1', url: device.local.D.url });
    const sent = w.sent.length;
    expect(await w.handOff()).toEqual({ status: 'unavailable', offerReshare: true });
    expect(w.sent).toHaveLength(sent);
    w.untouched();
    expect(holds(w.channel, passage)).toBe(false);
  });

  it('does not write on the retry that follows a change typed elsewhere when the share ends in between, and keeps that change', async () => {
    const w = await world();
    const typed = `${draftBefore} Thanks!`;
    let checks = 0;
    const pending = w.handOff({
      deliver: (text, permitted) => appendToChatDraft(w.store, owner, text, () => {
        checks += 1;
        // Typed on the phone after the draft was read, so the first write conflicts; then the share ends before the retry.
        if (checks === 1) w.drafts.draft = { text: typed, revision: 4 };
        else w.channel.revokeGrant(G1);
        return permitted();
      }),
    });
    await w.answer(frameId, passageReceipt);
    expect(await pending).toEqual({ status: 'unavailable', offerReshare: true });
    expect(checks).toBe(2);
    expect(w.drafts.draft).toEqual({ text: typed, revision: 4 });
    expect(w.drafts.writes).toBe(0);
  });

  it('takes the answer only from the session, tab and owner the request went to, and from nothing after its time', async () => {
    const w = await world();
    const pending = w.handOff();
    const wrong = [
      await w.answer(frameId, w.bodyOf(resolved, M1.tabId, device.staleWorkspaceSessionId)),
      await w.answer(frameId, w.bodyOf(resolved, device.motions.M2.tabId)),
      await w.answer(randomUUID(), w.bodyOf(resolved)),
      await w.answer(frameId, w.bodyOf(resolved), 'someone-else'),
    ];
    expect(wrong.map(({ statusCode }) => statusCode)).toEqual([409, 409, 409, 403]);
    w.untouched();
    expect(w.other).toEqual([]);
    expect((await w.answer(frameId, w.bodyOf(resolved))).statusCode).toBe(204);
    expect(await pending).toEqual({ status: 'delivered', from: 'windows' });
    // A request that was not answered in time ends unavailable and a late answer is refused.
    const late = await world();
    const timedOut = late.handOff();
    await vi.advanceTimersByTimeAsync(10_001);
    expect(await timedOut).toEqual({ status: 'unavailable', offerReshare: true });
    expect(late.sent.at(-1)).toEqual({ id: frameId, kind: 'cancel' });
    expect((await late.answer(frameId, late.bodyOf(resolved))).statusCode).toBe(409);
    late.untouched();
  });

  it('keeps the draft and offers a new share for a reload, another passage, a refusal or an app that does not know the request', async () => {
    const answers: Array<[string, (w: World) => unknown]> = [
      ['reloaded', w => w.bodyOf(unavailable)],
      ['another passage', w => w.bodyOf({ status: 'resolved', text: 'Agenda item 120: approve the Q3 budget.' })],
      ['a reasoned refusal', w => ({ ...w.bodyOf({ reason: 'sharing_ended' }), success: false })],
      ['an answer with a reason', w => w.bodyOf({ status: 'unavailable', reason: 'revoked' })],
    ];
    for (const [name, body] of answers) {
      const w = await world();
      const pending = w.handOff();
      await w.answer(frameId, body(w));
      expect(await pending, name).toEqual({ status: 'unavailable', offerReshare: true });
      w.untouched();
    }
    // An app that ignores the kind never answers: the request times out and nothing is delivered.
    const older = await world();
    const silent = older.handOff();
    await vi.advanceTimersByTimeAsync(10_001);
    expect(await silent).toEqual({ status: 'unavailable', offerReshare: true });
    older.untouched();
    // No Windows session for the stop, or a session that belongs to nobody else: nothing is sent anywhere.
    const gone = await world();
    expect(await gone.handOff({ reference: { ...reference, sessionId: G2 } })).toEqual({ status: 'unavailable', offerReshare: true });
    expect([gone.sent, gone.other]).toEqual([[], []]);
    gone.untouched();
  });

  it('refuses a frame that is not the contract, and a share that is not the stop\'s, before anything is sent', async () => {
    const w = await world();
    const bare = passageFrame.reference;
    const read = (extra: object, grant: string | null = G1, tabId = M1.tabId) => w.channel.request(
      owner, session, { kind: 'passage', tabId, reference: { ...bare, ...extra } } as never, new AbortController().signal, grant ?? undefined,
    );
    await expect(read({ source: reference.source })).rejects.toBeInstanceOf(ToolRefusal);
    await expect(read({ url: device.local.D.url })).rejects.toBeInstanceOf(ToolRefusal);
    await expect(read({}, null)).rejects.toBeInstanceOf(ToolRefusal);
    await expect(read({}, 'not-a-grant')).rejects.toBeInstanceOf(ToolRefusal);
    await expect(read({}, G1, device.motions.M2.tabId)).rejects.toBeInstanceOf(ToolRefusal);
    expect(w.sent).toEqual([]);
  });

  it('stops a read the caller aborted, tells the app, and delivers nothing', async () => {
    const w = await world();
    const controller = new AbortController();
    const pending = w.handOff({ signal: controller.signal });
    const failed = expect(pending).rejects.toThrow();
    controller.abort();
    await failed;
    expect(w.sent.at(-1)).toEqual({ id: frameId, kind: 'cancel' });
    expect((await w.answer(frameId, passageReceipt)).statusCode).toBe(409);
    w.untouched();
  });

  describe('after the share ended', () => {
    const conversationText = `${passage.replace(/ /g, ' \n  ')} `;

    it('uses the text the authorized conversation already holds, before a source, and never the old share', async () => {
      const w = await world();
      w.channel.revokeGrant(G1);
      const conversation = vi.fn(() => conversationText);
      const source = vi.fn(async () => sourceAnswer);
      expect(await w.handOff({ conversationText: conversation, sourcePassage: source })).toEqual({ status: 'delivered', from: 'conversation' });
      expect(conversation).toHaveBeenCalledWith(reference);
      expect(source).not.toHaveBeenCalled();
      expect(w.sent).toEqual([]);
      expect(w.drafts.draft.text).toBe(draftAfter);
    });

    it('falls back from text that is not this passage to a source that answers for the exact document, revision and anchor', async () => {
      const [, newer, anotherDocument] = fixture.handoff.afterRevocation.source.cases;
      const w = await world();
      w.channel.revokeGrant(G1);
      const wrong = () => 'Agenda item 120: approve the Q3 budget.';
      for (const answer of [newer!.answer, anotherDocument!.answer, undefined]) {
        expect(await w.handOff({ conversationText: wrong, sourcePassage: async () => answer })).toEqual({ status: 'unavailable', offerReshare: true });
      }
      w.untouched();
      const source = vi.fn(async () => sourceAnswer);
      expect(await w.handOff({ conversationText: wrong, sourcePassage: source })).toEqual({ status: 'delivered', from: 'source' });
      expect(source).toHaveBeenCalledWith(reference, expect.anything());
      expect(w.drafts.draft.text).toBe(draftAfter);
      expect(w.sent).toEqual([]);
    });

    it('asks no source for a page reference, which has no document or revision, and keeps the draft with a new share offered', async () => {
      const w = await world();
      w.channel.revokeGrant(G1);
      const source = vi.fn(async () => sourceAnswer);
      expect(await w.handOff({ reference: expected.references.page, sourcePassage: source })).toEqual({ status: 'unavailable', offerReshare: true });
      expect(source).not.toHaveBeenCalled();
      w.untouched();
    });

    it('also falls back when the share is live but the page no longer has the passage', async () => {
      const w = await world();
      const pending = w.handOff({ conversationText: () => conversationText });
      await w.answer(frameId, w.bodyOf(unavailable));
      expect(await pending).toEqual({ status: 'delivered', from: 'conversation' });
      expect(w.drafts.draft.text).toBe(draftAfter);
    });

    it('does not use the text the revoked share returned after the revocation, even when a source could answer', async () => {
      const w = await world();
      const channel: PassageChannel = {
        isRevoked: grant => w.channel.isRevoked(grant),
        readPassage: async (...args) => {
          const read = await w.channel.readPassage(...args);
          w.channel.revokeGrant(G1);
          return read;
        },
      };
      const pending = w.handOff({ channel, sourcePassage: async () => sourceAnswer });
      await w.answer(frameId, passageReceipt);
      expect(await pending).toEqual({ status: 'delivered', from: 'source' });
      expect(w.drafts.draft.text).toBe(draftAfter);
    });
  });

  it('reports a verified passage the draft could not take as not delivered, never as unavailable, and changes nothing', async () => {
    const full = `${draftBefore}\n\n${'x'.repeat(19_990 - draftBefore.length)}`;
    const w = await world(full);
    const pending = w.handOff();
    await w.answer(frameId, passageReceipt);
    expect(await pending).toEqual({ status: 'not_delivered' });
    expect(w.drafts.draft).toEqual({ text: full, revision: 3 });
    expect(w.drafts.writes).toBe(0);
  });

  describe('for the stop the owner chose, from its accepted receipt to the requested transfer', () => {
    const { motionId: motion, stopId: stop } = M1;
    const named = stopCase('with_passage').result.stoppedPassage as Record<string, unknown>;
    const stopped = { stopId: stop, grant: G1, reference: expected.references.page };
    /** The receipt the Windows app posts for a stop: the passage it stopped on, against the motion it was stopping. */
    const receiptFor = (motionId: string, passageClaim: unknown = { ...named, motionId }) =>
      ({ acted: true, action: 'scroll', scrollState: 'stopped', stoppedPassage: passageClaim });
    const scrollInput = (mode: 'stop' | 'continuous') => ({
      tabId: M1.tabId, snapshotId: 'snap-M1', action: 'scroll', ...(mode === 'stop' ? { mode } : { mode, direction: 'down' }),
    });
    const signal = () => new AbortController().signal;

    /** Dan starts scrolling the shared page under the first share; the app's start receipt comes through the real route. */
    async function scrolling(w: World, motionId = motion) {
      w.channel.recordSnapshot(owner, session, M1.tabId, G1, { supportsContinuousScroll: true, snapshotId: 'snap-M1', url: device.local.D.url });
      issued.push(motionId);
      const started = w.channel.request(owner, session, { kind: 'act', tabId: M1.tabId, input: scrollInput('continuous') } as never, signal(), G1);
      expect((await w.answer(motionId, w.bodyOf(running))).statusCode).toBe(204);
      await started;
      return motionId;
    }
    /** Dan stops it: the command is issued, and its receipt is up to the app. */
    const stopping = (w: World, stopId = stop) => {
      issued.push(stopId);
      return w.channel.request(owner, session, { kind: 'act', tabId: M1.tabId, input: scrollInput('stop') } as never, signal(), G1);
    };
    async function scrollAndStop(w: World, result: (motionId: string) => unknown, ids = { motionId: motion, stopId: stop }) {
      await scrolling(w, ids.motionId);
      const pending = stopping(w, ids.stopId);
      const posted = await w.answer(ids.stopId, w.bodyOf(result(ids.motionId)));
      return { pending, posted };
    }
    const handOffStopped = (w: World, extra: Partial<StoppedPassageHandoff> = {}) => {
      issued.push(frameId);
      const transfer = handOffStoppedWindowsPassage({
        owner, stopId: stop, signal: signal(), channel: w.channel,
        deliver: (text, permitted) => appendToChatDraft(w.store, owner, text, permitted),
        ...extra,
      });
      // A request takes its id at once; when none was sent, the unused id must not name the next command.
      issued.length = 0;
      return transfer;
    };
    const passagesAsked = (w: World) => w.sent.filter(({ kind }) => kind === 'passage');

    it('names the exact stop from its receipt, asks the app for it only when the owner asks, and puts the passage in the draft once', async () => {
      const w = await world();
      const { pending, posted } = await scrollAndStop(w, receiptFor);
      expect(posted.statusCode).toBe(204);
      expect(await pending).toMatchObject({ scrollState: 'stopped' });
      expect(w.channel.stoppedPassage(owner, stop)).toEqual(stopped);
      expect(w.channel.latestStoppedPassage(owner, session, M1.tabId, G1)).toEqual(stopped);
      // The record holds what the receipt named and nothing the page said: no address, no text. A stop reads and sends nothing.
      for (const secret of [device.local.D.url, passage]) expect(JSON.stringify(w.channel.stoppedPassage(owner, stop))).not.toContain(secret);
      expect(passagesAsked(w)).toEqual([]);
      w.untouched();
      const transfer = handOffStopped(w);
      expect(passagesAsked(w)).toEqual([passageFrame]);
      expect(w.other).toEqual([]);
      expect((await w.answer(frameId, passageReceipt)).statusCode).toBe(204);
      expect(await transfer).toEqual({ status: 'delivered', from: 'windows' });
      expect(w.drafts.draft).toEqual({ text: draftAfter, revision: 4 });
      // A replay of the stop receipt, even one that names another passage, neither rewrites nor adds a stop.
      const other = receiptFor(motion, { ...named, digest: 'f'.repeat(32) });
      expect((await w.answer(stop, w.bodyOf(other))).statusCode).toBe(409);
      expect(w.channel.stoppedPassage(owner, stop)).toEqual(stopped);
    });

    it('keeps the stop confirmed and records a passage only for the receipts whose passage it can match to the stop and its motion', async () => {
      for (const { name, result, reads } of fixture.receipts.stopM1) {
        const w = await world();
        const { pending, posted } = await scrollAndStop(w, () => result);
        expect(posted.statusCode, name).toBe(204);
        expect(await pending, name).toMatchObject({ scrollState: 'stopped' });
        expect(w.channel.scrollState(owner, session, M1.tabId, G1)?.continuousScrollActive, name).toBe(false);
        // The server holds no document source, so a source the app claims is never kept, even one that matches the fixture's.
        const record = w.channel.stoppedPassage(owner, stop);
        expect(record?.reference, name).toEqual(reads === null ? undefined : expected.references.page);
        expect(w.channel.latestStoppedPassage(owner, session, M1.tabId, G1), name).toEqual(record);
        if (!record) {
          expect(await handOffStopped(w), name).toEqual({ status: 'unavailable', offerReshare: true });
          expect(passagesAsked(w), name).toEqual([]);
          w.untouched();
        }
      }
    });

    it('records nothing for a stop whose receipt came late, or whose share ended first, and a late copy restores nothing', async () => {
      const late = await world();
      await scrolling(late);
      const timedOut = stopping(late);
      const failed = expect(timedOut).rejects.toMatchObject({ outcomeUnknown: true });
      await vi.advanceTimersByTimeAsync(10_001);
      await failed;
      expect((await late.answer(stop, late.bodyOf(receiptFor(motion)))).statusCode).toBe(409);
      expect(late.channel.stoppedPassage(owner, stop)).toBeUndefined();
      expect(late.channel.latestStoppedPassage(owner, session, M1.tabId, G1)).toBeUndefined();
      const revoked = await world();
      await scrolling(revoked);
      const unconfirmed = stopping(revoked);
      const refused = expect(unconfirmed).rejects.toMatchObject({ outcomeUnknown: true });
      revoked.channel.revokeGrant(G1);
      await refused;
      expect((await revoked.answer(stop, revoked.bodyOf(receiptFor(motion)))).statusCode).toBe(409);
      expect(revoked.channel.stoppedPassage(owner, stop)).toBeUndefined();
      expect(await handOffStopped(revoked)).toEqual({ status: 'unavailable', offerReshare: true });
      expect(passagesAsked(revoked)).toEqual([]);
    });

    it('carries the stop the owner named when there are several on the tab, and never one for another motion', async () => {
      const w = await world();
      await (await scrollAndStop(w, receiptFor)).pending;
      const second = { motionId: randomUUID(), stopId: randomUUID() };
      const anotherPassage = (motionId: string) => ({ ...named, motionId, anchor: { id: 'P200' }, digest: 'b'.repeat(32) });
      await (await scrollAndStop(w, motionId => receiptFor(motionId, anotherPassage(motionId)), second)).pending;
      expect(w.channel.latestStoppedPassage(owner, session, M1.tabId, G1)?.stopId).toBe(second.stopId);
      expect(w.channel.stoppedPassage(owner, stop)).toEqual(stopped);
      // A stop that names the motion of the stop before it is not that stop's passage.
      const third = { motionId: randomUUID(), stopId: randomUUID() };
      await (await scrollAndStop(w, () => receiptFor(motion, { ...named, motionId: motion }), third)).pending;
      expect(w.channel.stoppedPassage(owner, third.stopId)).toBeUndefined();
      expect(w.channel.latestStoppedPassage(owner, session, M1.tabId, G1)?.stopId).toBe(second.stopId);
      // Asked for the first, the app is asked about the first: its stop, motion and passage, not the newest.
      const transfer = handOffStopped(w);
      expect(passagesAsked(w)).toEqual([passageFrame]);
      await w.answer(frameId, passageReceipt);
      expect(await transfer).toEqual({ status: 'delivered', from: 'windows' });
      expect(w.drafts.draft.text).toBe(draftAfter);
    });

    it('still reaches the stop after the share ended, the page reloaded or the app closed, reads the old share for none of them and keeps the draft when nothing vouches for the passage', async () => {
      const held = () => `${passage} `;
      const revoked = await world();
      await (await scrollAndStop(revoked, receiptFor)).pending;
      revoked.channel.revokeGrant(G1);
      expect(revoked.channel.stoppedPassage(owner, stop)).toEqual(stopped);
      const asked = revoked.sent.length;
      expect(await handOffStopped(revoked, { conversationText: held })).toEqual({ status: 'delivered', from: 'conversation' });
      expect([revoked.sent.length, revoked.drafts.draft.text]).toEqual([asked, draftAfter]);
      const closed = await world();
      await (await scrollAndStop(closed, receiptFor)).pending;
      closed.disconnect();
      expect(await handOffStopped(closed, { conversationText: held })).toEqual({ status: 'delivered', from: 'conversation' });
      expect(closed.drafts.draft.text).toBe(draftAfter);
      const reloaded = await world();
      await (await scrollAndStop(reloaded, receiptFor)).pending;
      const transfer = handOffStopped(reloaded, { conversationText: held });
      await reloaded.answer(frameId, reloaded.bodyOf(unavailable));
      expect(await transfer).toEqual({ status: 'delivered', from: 'conversation' });
      const nothing = await world();
      await (await scrollAndStop(nothing, receiptFor)).pending;
      nothing.channel.revokeGrant(G1);
      expect(await handOffStopped(nothing)).toEqual({ status: 'unavailable', offerReshare: true });
      expect(await handOffStopped(nothing, { conversationText: () => 'Agenda item 120: approve the Q3 budget.' })).toEqual({ status: 'unavailable', offerReshare: true });
      nothing.untouched();
    });

    it('does not let a later share, or the server forgetting the old grant, bring a stop of an ended share back', async () => {
      const w = await world();
      await (await scrollAndStop(w, receiptFor)).pending;
      w.channel.revokeGrant(G1);
      // The server remembers a bounded number of ended grants; the stop must stay ended after that memory has moved on.
      for (let count = 0; count < 300; count += 1) w.channel.revokeGrant(randomUUID());
      w.channel.recordSnapshot(owner, session, M1.tabId, G2, { supportsContinuousScroll: true, snapshotId: 'snap-M1', url: device.local.D.url });
      expect(w.channel.latestStoppedPassage(owner, session, M1.tabId, G2)).toBeUndefined();
      expect(w.channel.isRevoked(G1)).toBe(true);
      const asked = w.sent.length;
      expect(await handOffStopped(w)).toEqual({ status: 'unavailable', offerReshare: true });
      expect(w.sent).toHaveLength(asked);
      w.untouched();
      // The stop's own receipt, replayed, restores nothing either.
      expect((await w.answer(stop, w.bodyOf(receiptFor(motion)))).statusCode).toBe(409);
      expect(await handOffStopped(w)).toEqual({ status: 'unavailable', offerReshare: true });
      expect(w.sent).toHaveLength(asked);
      w.untouched();
    });

    it('has nothing to carry for a stop it was not told about, another owner\'s stop, or a stop it has since forgotten', async () => {
      const w = await world();
      await (await scrollAndStop(w, receiptFor)).pending;
      for (const [name, extra] of [
        ['an unknown stop', { stopId: randomUUID() }],
        ['another owner', { owner: 'someone-else' }],
      ] as const) {
        const sent = w.sent.length;
        expect(await handOffStopped(w, extra), name).toEqual({ status: 'unavailable', offerReshare: true });
        expect(w.sent, name).toHaveLength(sent);
        w.untouched();
      }
      // Past its memory ceiling the oldest stop is forgotten first, never exchanged for another.
      const ids: string[] = [stop];
      for (let count = 0; count < 64; count += 1) {
        const next = { motionId: randomUUID(), stopId: randomUUID() };
        await (await scrollAndStop(w, receiptFor, next)).pending;
        ids.push(next.stopId);
      }
      expect(w.channel.stoppedPassage(owner, ids[0]!)).toBeUndefined();
      expect(w.channel.stoppedPassage(owner, ids[1]!)?.stopId).toBe(ids[1]);
      expect(w.channel.latestStoppedPassage(owner, session, M1.tabId, G1)?.stopId).toBe(ids.at(-1));
      expect(await handOffStopped(w)).toEqual({ status: 'unavailable', offerReshare: true });
      w.untouched();
    });

    it('writes the passage into the one draft once however often the owner asks, and keeps what he typed on another device meanwhile', async () => {
      const w = await world();
      await (await scrollAndStop(w, receiptFor)).pending;
      // Asked again while the app is still reading: the tab is busy, so no second read is sent and nothing is written for it.
      const first = handOffStopped(w);
      expect(await handOffStopped(w)).toEqual({ status: 'unavailable', offerReshare: true });
      expect(passagesAsked(w)).toEqual([passageFrame]);
      w.untouched();
      await w.answer(frameId, passageReceipt);
      expect(await first).toEqual({ status: 'delivered', from: 'windows' });
      expect(w.drafts.draft).toEqual({ text: draftAfter, revision: 4 });
      expect(w.drafts.writes).toBe(1);
      // Asked again later it is still in the draft and is not added again.
      const again = handOffStopped(w);
      await w.answer(frameId, passageReceipt);
      expect(await again).toEqual({ status: 'delivered', from: 'windows' });
      expect(w.drafts.writes).toBe(1);

      // Dan types on his phone while the app is still reading: the passage lands under his edit, which is kept, and only once.
      const typing = await world();
      await (await scrollAndStop(typing, receiptFor)).pending;
      const typed = `${draftBefore} Thanks!`;
      let edited = false;
      const transfer = handOffStopped(typing, {
        deliver: (text, permitted) => appendToChatDraft(typing.store, owner, text, () => {
          if (!edited) { edited = true; typing.drafts.draft = { text: typed, revision: 4 }; }
          return permitted();
        }),
      });
      await typing.answer(frameId, passageReceipt);
      expect(await transfer).toEqual({ status: 'delivered', from: 'windows' });
      expect(typing.drafts.draft).toEqual({ text: `${typed}\n\n${passage}`, revision: 5 });
      expect(typing.drafts.writes).toBe(1);
    });

    it('asks only the session that made the stop and writes only to the owner it belongs to, never to another session\'s stop or another owner\'s draft', async () => {
      const w = await world();
      await (await scrollAndStop(w, receiptFor)).pending;
      // The owner's second Windows session stops under the same share on the same tab id, on another passage.
      const staleSession = device.staleWorkspaceSessionId;
      const staleMotion = randomUUID();
      const staleStop = randomUUID();
      w.channel.recordSnapshot(owner, staleSession, M1.tabId, G1, { supportsContinuousScroll: true, snapshotId: 'snap-M1', url: device.local.D.url });
      issued.push(staleMotion);
      const started = w.channel.request(owner, staleSession, { kind: 'act', tabId: M1.tabId, input: scrollInput('continuous') } as never, signal(), G1);
      expect((await w.answer(staleMotion, w.bodyOf(running, M1.tabId, staleSession))).statusCode).toBe(204);
      await started;
      issued.push(staleStop);
      const stopped2 = w.channel.request(owner, staleSession, { kind: 'act', tabId: M1.tabId, input: scrollInput('stop') } as never, signal(), G1);
      const claim = { ...named, motionId: staleMotion, anchor: { id: 'P200' }, digest: 'b'.repeat(32) };
      expect((await w.answer(staleStop, w.bodyOf(receiptFor(staleMotion, claim), M1.tabId, staleSession))).statusCode).toBe(204);
      await stopped2;
      expect(w.channel.latestStoppedPassage(owner, staleSession, M1.tabId, G1)).toMatchObject({ stopId: staleStop, reference: { sessionId: staleSession } });
      expect(w.channel.latestStoppedPassage(owner, session, M1.tabId, G1)).toEqual(stopped);

      const touched: string[] = [];
      const store = {
        readDraft: (who: string) => { touched.push(who); return w.store.readDraft(); },
        writeDraft: (who: string, text: string, revision: number) => { touched.push(who); return w.store.writeDraft(who, text, revision); },
      };
      const deliverFor = (who: string) => (text: string, permitted: () => boolean) => appendToChatDraft(store as never, who, text, permitted);
      const passagesTo = (frames: Sent[]) => frames.filter(({ kind }) => kind === 'passage');

      const transfer = handOffStopped(w, { deliver: deliverFor(owner) });
      expect(passagesAsked(w)).toEqual([passageFrame]);
      expect(passagesTo(w.other)).toEqual([]);
      await w.answer(frameId, passageReceipt);
      expect(await transfer).toEqual({ status: 'delivered', from: 'windows' });
      expect(w.drafts.draft).toEqual({ text: draftAfter, revision: 4 });

      // The other session's stop is asked of that session alone, and the first session's app cannot answer for it.
      const controller = new AbortController();
      const elsewhere = handOffStopped(w, { stopId: staleStop, signal: controller.signal, deliver: deliverFor(owner) });
      expect(passagesAsked(w)).toHaveLength(1);
      expect(passagesTo(w.other)).toMatchObject([{ reference: { sessionId: staleSession, stopId: staleStop } }]);
      expect((await w.answer(passagesTo(w.other)[0]!.id, w.bodyOf(resolved))).statusCode).toBe(409);
      const failed = expect(elsewhere).rejects.toThrow();
      controller.abort();
      await failed;
      expect(w.drafts.draft).toEqual({ text: draftAfter, revision: 4 });
      expect(w.drafts.writes).toBe(1);

      // Another owner naming this stop is sent nothing and reads no draft; every draft access so far was the owner's.
      const accessed = touched.length;
      const sent = [w.sent.length, w.other.length];
      expect(await handOffStopped(w, { owner: 'someone-else', deliver: deliverFor('someone-else') })).toEqual({ status: 'unavailable', offerReshare: true });
      expect([w.sent.length, w.other.length, touched.length]).toEqual([...sent, accessed]);
      expect(new Set(touched)).toEqual(new Set([owner]));
    });

    // The app's own handler runs for real. Only its page, share and clock are stood in for; its frames come from the real channel and its receipts go to the real route.
    describe.skipIf(!windowsFeed)('with the Windows app\'s own receipt handler in the loop', () => {
      type Receipt = { sessionId: string; tabId: string; success: boolean; result: Record<string, unknown> };
      type Place = Record<string, unknown>;
      const encoder = new TextEncoder();
      const lease = '11111111-1111-4111-8111-111111111111';
      const another = '3f1c2a9e-5b7d-4e8a-9c41-2d6b8e0f7a13';

      async function windowsApp(w: World) {
        const posts: Array<{ id: string; body: Receipt; status: number }> = [];
        const shares = new Map([[M1.tabId, G1]]);
        const hooks: {
          place?: (found: Place) => Place | undefined;
          gate?: Promise<void>;
          refuse?: boolean;
          beforeReceipt?: () => void;
          onReceipt?: (id: string) => void;
        } = {};
        let events!: ReadableStreamDefaultController<Uint8Array>;
        let started = '';
        const turns = async (count = 6) => { for (let turn = 0; turn < count; turn += 1) await new Promise(resolve => setImmediate(resolve)); };
        const until = async (done: () => boolean) => {
          for (let turn = 0; turn < 400 && !done(); turn += 1) await new Promise(resolve => setImmediate(resolve));
          expect(done()).toBe(true);
        };
        const push = (name: string, data: unknown) => events.enqueue(encoder.encode(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`));
        const request: Parameters<WindowsFeed['workspaceFeed']>[0] = async (_method, path, body, _headers, _allow, _raw, abort) => {
          if (path === '/now/events') {
            abort.addEventListener('abort', () => { try { events.close(); } catch { /* already closed */ } }, { once: true });
            return new Response(new ReadableStream<Uint8Array>({ start: controller => { events = controller; } }));
          }
          const receipt = /^\/now\/windows\/browser\/([0-9a-f-]{36})\/receipt$/.exec(path);
          if (!receipt) return new Response(null, { status: 204 });
          hooks.onReceipt?.(receipt[1]!);
          const { statusCode } = await w.answer(receipt[1]!, body);
          posts.push({ id: receipt[1]!, body: body as Receipt, status: statusCode });
          return new Response(null, { status: statusCode });
        };
        const runBrowser: Parameters<WindowsFeed['workspaceFeed']>[2] = async (frame, _abort, _end, place) => {
          if (frame.input.mode === 'continuous') { started = frame.id; return running; }
          await hooks.gate;
          const found: Place = {
            tabId: M1.tabId, motionId: started, stopId: frame.id, grant: G1, url: device.local.D.url, load: named.load,
            passage: { anchor: named.anchor, digest: named.digest },
          };
          const recorded = hooks.place ? hooks.place(found) : found;
          if (recorded) place(recorded);
          hooks.beforeReceipt?.();
          if (hooks.refuse) throw new Error('The page refused.');
          return { acted: true, action: 'scroll', scrollState: 'stopped' };
        };
        const sharedTab: Parameters<WindowsFeed['workspaceFeed']>[3] = (tabId, held) =>
          shares.get(tabId) && (!held || held === shares.get(tabId)) ? { windowsTab: { id: tabId, grant: shares.get(tabId)! } } : undefined;
        const api = windowsFeed!.workspaceFeed(request, () => undefined, runBrowser, sharedTab);
        teardown.push(async () => api.stop());
        api.start(lease);
        await turns();
        push('workspace-ready', { sessionId: session, windowsTurnOrigin: true });
        await turns();

        const deliver = (frame: WindowsBrowserFrame | { id: string; kind: 'cancel' }) =>
          push(frame.kind === 'cancel' ? 'windows-browser-cancel' : 'windows-browser', frame);
        const posted = async (id: string) => {
          await until(() => posts.some(post => post.id === id));
          return posts.find(post => post.id === id)!.body;
        };
        /** Dan scrolls the shared page, and the stop he asked for is sent to the app; its receipt is for the caller to await. */
        async function scrollThenStop(motionId = motion, stopId = stop) {
          w.channel.recordSnapshot(owner, session, M1.tabId, G1, { supportsContinuousScroll: true, snapshotId: 'snap-M1', url: device.local.D.url });
          issued.push(motionId);
          const motionStarted = w.channel.request(owner, session, { kind: 'act', tabId: M1.tabId, input: scrollInput('continuous') } as never, signal(), G1);
          deliver(w.sent.at(-1)!);
          await posted(motionId);
          await motionStarted;
          issued.push(stopId);
          const outcome = w.channel.request(owner, session, { kind: 'act', tabId: M1.tabId, input: scrollInput('stop') } as never, signal(), G1)
            .then(value => ({ value }), (error: unknown) => ({ error }));
          deliver(w.sent.at(-1)!);
          return { outcome, receipt: () => posted(stopId) };
        }
        return { posts, shares, hooks, turns, deliver, scrollThenStop };
      }
      const revoke = (w: World, app: Awaited<ReturnType<typeof windowsApp>>) => () => { app.shares.delete(M1.tabId); w.channel.revokeGrant(G1); };
      const nothingRecorded = async (w: World, name: string) => {
        expect(w.channel.stoppedPassage(owner, stop), name).toBeUndefined();
        const sent = w.sent.length;
        expect(await handOffStopped(w), name).toEqual({ status: 'unavailable', offerReshare: true });
        expect(w.sent, name).toHaveLength(sent);
        w.untouched();
      };

      it('sends the passage the server records for exactly that stop, keeps the address and the share to itself, and does not say it twice', async () => {
        const w = await world();
        const app = await windowsApp(w);
        const { outcome, receipt } = await app.scrollThenStop();
        const body = await receipt();
        expect(windowsScrollStopReceiptSchema.safeParse(body).success).toBe(true);
        expect(body.result.stoppedPassage).toEqual(named);
        for (const secret of [device.local.D.url, G1]) expect(JSON.stringify(app.posts)).not.toContain(secret);
        expect(await outcome).toMatchObject({ value: { scrollState: 'stopped' } });
        expect(w.channel.stoppedPassage(owner, stop)).toEqual(stopped);
        expect(passagesAsked(w)).toEqual([]);
        w.untouched();
        const transfer = handOffStopped(w);
        expect(passagesAsked(w)).toEqual([passageFrame]);
        await w.answer(frameId, passageReceipt);
        expect(await transfer).toEqual({ status: 'delivered', from: 'windows' });
        expect(w.drafts.draft).toEqual({ text: draftAfter, revision: 4 });
        // The same stop sent to the app again is not answered again, and a copy of its receipt changes nothing on the server.
        const answered = app.posts.length;
        app.deliver(w.sent.find(frame => frame.id === stop)!);
        await app.turns();
        expect(app.posts).toHaveLength(answered);
        expect((await w.answer(stop, body)).statusCode).toBe(409);
        expect(w.channel.stoppedPassage(owner, stop)).toEqual(stopped);
        expect(w.drafts.writes).toBe(1);
      });

      const dropped: Array<[string, (found: Place) => Place | undefined]> = [
        ['no evidence', () => undefined],
        ['no anchor', found => ({ ...found, passage: { digest: named.digest } })],
        ['an anchor without a digest', found => ({ ...found, passage: { anchor: named.anchor } })],
        ['an anchor with a space', found => ({ ...found, passage: { anchor: { id: 'P 120' }, digest: named.digest } })],
        ['an anchor over 128 characters', found => ({ ...found, passage: { anchor: { id: 'a'.repeat(129) }, digest: named.digest } })],
        ['an uppercase digest', found => ({ ...found, passage: { anchor: named.anchor, digest: String(named.digest).toUpperCase() } })],
        ['a short digest', found => ({ ...found, passage: { anchor: named.anchor, digest: 'ad77' } })],
        ['an empty load', found => ({ ...found, load: '' })],
        ['a load over 64 characters', found => ({ ...found, load: '1'.repeat(65) })],
        ['a load with a space', found => ({ ...found, load: '1735689600000 5' })],
        ['no motion', found => ({ ...found, motionId: undefined })],
        ['a motion that is not an id', found => ({ ...found, motionId: 'first-scroll' })],
        ['the stop as its own motion', found => ({ ...found, motionId: stop })],
        ['another stop', found => ({ ...found, stopId: another })],
        ['another tab', found => ({ ...found, tabId: device.motions.M2.tabId })],
        ['another session', found => ({ ...found, sessionId: another })],
        ['a share given again', found => ({ ...found, grant: G2 })],
      ];
      it('confirms a plain stop and records nothing for every evidence the app will not send or the server cannot match to the stop and its motion', async () => {
        const cases: Array<[string, (found: Place) => Place | undefined, boolean]> = [
          ...dropped.map(([name, change]) => [name, change, false] as [string, (found: Place) => Place | undefined, boolean]),
          // The app takes any other scroll for a real motion; only the server knows which motion this stop ended.
          ['a motion that is another scroll', found => ({ ...found, motionId: another }), true],
        ];
        for (const [name, change, sent] of cases) {
          const w = await world();
          const app = await windowsApp(w);
          app.hooks.place = change;
          const { outcome, receipt } = await app.scrollThenStop();
          const body = await receipt();
          expect(windowsScrollStopReceiptSchema.safeParse(body).success, name).toBe(true);
          expect('stoppedPassage' in body.result, name).toBe(sent);
          expect(await outcome, name).toMatchObject({ value: { scrollState: 'stopped' } });
          expect(w.channel.scrollState(owner, session, M1.tabId, G1)?.continuousScrollActive, name).toBe(false);
          await nothingRecorded(w, name);
        }
      });

      it('sends no passage with a refusal, even for a place the app had recorded, and the stop stays unconfirmed', async () => {
        const w = await world();
        const app = await windowsApp(w);
        app.hooks.refuse = true;
        const { outcome, receipt } = await app.scrollThenStop();
        const body = await receipt();
        expect(body.success).toBe(false);
        expect(JSON.stringify(body)).not.toContain('stoppedPassage');
        expect(await outcome).toMatchObject({ error: expect.anything() });
        expect(w.channel.scrollState(owner, session, M1.tabId, G1)?.continuousScrollActive).toBe(true);
        await nothingRecorded(w, 'refusal');
      });

      it('keeps nothing from a share revoked before the receipt leaves or while it is on its way, and keeps the stop and no old read once the server took it', async () => {
        const before = await world();
        const early = await windowsApp(before);
        early.hooks.beforeReceipt = revoke(before, early);
        const first = await early.scrollThenStop();
        expect(await first.receipt()).not.toHaveProperty('result.stoppedPassage');
        expect(await first.outcome).toMatchObject({ error: { outcomeUnknown: true } });
        await nothingRecorded(before, 'revoked before the receipt left');

        const during = await world();
        const onItsWay = await windowsApp(during);
        onItsWay.hooks.onReceipt = id => { if (id === stop) revoke(during, onItsWay)(); };
        const second = await onItsWay.scrollThenStop();
        // The reference does leave, and resolves nothing: the stop was already given up, so the server answers 409.
        expect(await second.receipt()).toHaveProperty('result.stoppedPassage', named);
        expect(onItsWay.posts.find(post => post.id === stop)?.status).toBe(409);
        expect(await second.outcome).toMatchObject({ error: { outcomeUnknown: true } });
        await nothingRecorded(during, 'revoked while the receipt was on its way');

        const after = await world();
        const settled = await windowsApp(after);
        const third = await settled.scrollThenStop();
        await third.receipt();
        expect(await third.outcome).toMatchObject({ value: { scrollState: 'stopped' } });
        revoke(after, settled)();
        const asked = after.sent.length;
        expect(after.channel.stoppedPassage(owner, stop)).toEqual(stopped);
        expect(await handOffStopped(after)).toEqual({ status: 'unavailable', offerReshare: true });
        expect(await handOffStopped(after, { conversationText: () => `${passage} ` })).toEqual({ status: 'delivered', from: 'conversation' });
        expect([after.sent.length, after.drafts.draft.text]).toEqual([asked, draftAfter]);
      });

      it('records nothing for a stop whose app answered after the server gave up, even when a copy of a real receipt arrives late', async () => {
        const first = await world();
        const genuine = await windowsApp(first);
        const real = await (await genuine.scrollThenStop()).receipt();
        expect(real.result.stoppedPassage).toEqual(named);

        const w = await world();
        const app = await windowsApp(w);
        let release!: () => void;
        app.hooks.gate = new Promise<void>(resolve => { release = resolve; });
        const { outcome, receipt } = await app.scrollThenStop();
        await vi.advanceTimersByTimeAsync(10_001);
        expect(await outcome).toMatchObject({ error: { outcomeUnknown: true } });
        release();
        expect(await receipt()).not.toHaveProperty('result.stoppedPassage');
        expect(app.posts.find(post => post.id === stop)?.status).toBe(409);
        expect((await w.answer(stop, real)).statusCode).toBe(409);
        await nothingRecorded(w, 'late');
        expect(w.channel.scrollState(owner, session, M1.tabId, G1)?.continuousScrollActive).toBe(true);
      });
    });
  });
});
