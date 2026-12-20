import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readWindowsStoppedPassage, windowsScrollStopReceiptSchema, type WindowsPassageReference } from '@jarvis/contracts';
import { ToolFailure, ToolRefusal } from './tool-registry.js';
import { acceptResolvedPassage, acceptSourcePassage } from './windows-passage.js';
import { WindowsBrowserChannel, type WindowsBrowserFrame } from './windows-browser.js';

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
    motions: { M1: { tabId: string; motionId: string; stopId: string }; M2: { tabId: string; motionId: string } };
    local: { D: { url: string }; M2Page: { url: string }; P120: { text: string } };
  };
  source: { D: { authoritative: Source } };
  receipts: { stopM1: StopCase[] };
  resolve: { reference: 'page' | 'document'; cases: Array<{ name: string; resolution: unknown; accepted: boolean }> };
  handoff: {
    cases: Array<{ name: string; windowsAnswer: unknown; delivered: boolean; laterWindowsAnswer?: unknown }>;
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
