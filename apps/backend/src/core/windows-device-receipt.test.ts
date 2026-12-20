import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readWindowsStopWitness } from '@jarvis/contracts';
import { ToolFailure, ToolRefusal } from './tool-registry.js';
import { WindowsBrowserChannel, type WindowsBrowserFrame } from './windows-browser.js';

interface StopCase { name: string; result: Record<string, unknown>; evidence: { url: string; load: string; passage?: { anchorId: string; digest: string } } | null }
interface Fixture {
  device: { workspaceSessionId: string; staleWorkspaceSessionId: string; motions: { M1: { tabId: string }; M2: { tabId: string } } };
  source: { D: { url: string; load: string }; M2Page: { url: string } };
  receipts: { stopM1: StopCase[] };
  expected: { stop: { confirmedFor: 'M1'; stillRunning: Array<'M1' | 'M2'> } };
}
// The same fixture the contracts package, and the Windows and iPhone clients, are tested against.
const fixture = JSON.parse(readFileSync(new URL('../../../../packages/contracts/src/windows-device-receipt.fixtures.json', import.meta.url), 'utf8')) as Fixture;
const { device, source } = fixture;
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
  for (const [name, url] of [['M1', source.D.url], ['M2', source.M2Page.url]] as const) {
    const tabId = tabs[name];
    channel.recordSnapshot(owner, session, tabId, grant, { supportsContinuousScroll: true, snapshotId: `snap-${name}`, url });
    const started = channel.request(owner, session, {
      kind: 'act', tabId, input: { tabId, snapshotId: `snap-${name}`, action: 'scroll', direction: 'down', mode: 'continuous' },
    } as never, new AbortController().signal, grant);
    // The server names each command, so a motion is the id it generated; the fixture's own ids are for the clients.
    motions[name] = frames.at(-1)!.id;
    expect(channel.receipt(owner, session, motions[name], tabId, true, running)).toBe(true);
    await started;
  }
  const active = (tabId: string) => channel.scrollState(owner, session, tabId, grant)?.continuousScrollActive;
  const stopM1 = () => {
    const stop = channel.request(owner, session, {
      kind: 'act', tabId: tabs.M1, input: { tabId: tabs.M1, snapshotId: 'snap-M1', action: 'scroll', mode: 'stop' },
    } as never, new AbortController().signal, grant);
    return { stop, stopId: frames.at(-1)!.id };
  };
  return { channel, frames, motions, tabs, active, stopM1, disconnect };
}

const withPassage = fixture.receipts.stopM1.find(({ name }) => name === 'with_passage')!;

describe('the Windows device receipt for a stop while another motion and a lookup continue', () => {
  afterEach(() => vi.useRealTimers());

  it('confirms the stop of M1 on D with the passage the app named, and leaves M2 running', async () => {
    const pages = await scrollingPages();
    expect(pages.active(pages.tabs.M1)).toBe(true);
    expect(pages.active(pages.tabs.M2)).toBe(true);
    const { stop, stopId } = pages.stopM1();
    // Issued is not applied: until the receipt arrives the motion is still running and no stop is claimed.
    expect(pages.active(pages.tabs.M1)).toBe(true);
    expect(pages.channel.receipt(owner, session, stopId, pages.tabs.M1, true, withPassage.result)).toBe(true);
    const result = await stop as { scrollState: string; stopped: unknown };
    expect(result.scrollState).toBe('stopped');
    expect(readWindowsStopWitness(result.stopped, source.D.url)).toEqual(withPassage.evidence);
    expect(pages.active(pages.tabs[fixture.expected.stop.confirmedFor])).toBe(false);
    for (const motion of fixture.expected.stop.stillRunning) expect(pages.active(pages.tabs[motion])).toBe(true);
    // The three commands are different: the motion is the start, not its stop, and M2 is not M1.
    expect(new Set([pages.motions.M1, pages.motions.M2, stopId]).size).toBe(3);
  });

  it('still stops, and claims no passage, for every receipt the app might send', async () => {
    for (const { name, result: receiptResult, evidence } of fixture.receipts.stopM1) {
      const pages = await scrollingPages();
      const { stop, stopId } = pages.stopM1();
      expect(pages.channel.receipt(owner, session, stopId, pages.tabs.M1, true, receiptResult), name).toBe(true);
      const result = await stop as { stopped?: unknown };
      expect(pages.active(pages.tabs.M1), name).toBe(false);
      expect(pages.active(pages.tabs.M2), name).toBe(true);
      expect(readWindowsStopWitness(result.stopped, source.D.url), name).toEqual(evidence ?? undefined);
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
    // The same stop receipt again, and a late copy of M1's start receipt.
    expect(pages.channel.receipt(owner, session, stopId, pages.tabs.M1, true, withPassage.result)).toBe(false);
    expect(pages.channel.receipt(owner, session, pages.motions.M1, pages.tabs.M1, true, running)).toBe(false);
    expect(pages.active(pages.tabs.M1)).toBe(false);
    expect(pages.active(pages.tabs.M2)).toBe(true);
    expect(pages.frames).toHaveLength(sent);
    expect(await stop).toBe(first);
  });

  it('does not claim a stop, or a passage, when the receipt is late or never comes', async () => {
    vi.useFakeTimers();
    const pages = await scrollingPages();
    const { stop, stopId } = pages.stopM1();
    const settled = expect(stop).rejects.toMatchObject({ outcomeUnknown: true });
    await vi.advanceTimersByTimeAsync(10_001);
    await settled;
    await expect(stop).rejects.toBeInstanceOf(ToolFailure);
    // The device may well have stopped, but nothing arrived in time to say so: the server still reports the motion as running.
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
