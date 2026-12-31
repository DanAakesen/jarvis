import { randomUUID } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createBrowserAgent, createBrowserAgentModule, createFoundryBrowserTextModel, createJevBrowserPlanner,
  detectBrowserInterstitial, isNavigationOnlyGoal, navigationMatchesSnapshot,
  type BrowserAgent, type BrowserJevPlanner, type BrowserSnapshot, type BrowserTextModel,
} from './browser-agent.js';
import { isWakeTool, ToolFailure, ToolRefusal } from './tool-registry.js';
import { windowsTurn } from './windows-origin.js';
import { createPcModule, createdChromeTab, pcTurn, type PcTurn } from '../pc/pc-tools.js';
import { DesktopPcChannel, pcNotOpen } from './desktop-pc.js';
import { confirmToolCall } from './tool-calls.js';
import { withConfirmationTurn } from './owner-interactions.js';
import { WorkspaceCommandBroker } from './workspace-commands.js';

const live = () => new AbortController().signal;
const snapshot = { tabId: 'tab_1', snapshotId: '2ed79a11-b638-5283-84d6-a362ee8fc50f', title: 'Wikipedia', url: 'https://en.wikipedia.org/', elements: [] } as BrowserSnapshot;

async function refusal(promise: Promise<unknown>): Promise<ToolRefusal> {
  try { await promise; } catch (error) { if (error instanceof ToolRefusal) return error; throw error; }
  throw new Error('The call was not refused');
}

describe('the browser planner refuses a goal that mentions a password or a card, and says which word it found', () => {
  const planner = createJevBrowserPlanner(async () => undefined);
  const decide = (goal: string) => planner.decide({ goal, step: 1, previousActions: [], snapshot }, live());

  it('names the word', async () => {
    expect((await refusal(decide('Search Wikipedia for a memory card for my camera and click Search'))).message).toBe(
      'The goal mentions "card", and I do not work with passwords, payment cards or one-time codes, so I stopped before acting on the page.',
    );
    expect((await refusal(decide('Open the password manager'))).message).toContain('"password"');
  });

  it('still gives no decision for an empty goal or when no decision provider is available', async () => {
    await expect(decide('   ')).resolves.toBeNull();
    await expect(decide('Click the Search button')).resolves.toBeNull();
  });
});

describe('a browser task whose progress window cannot be shown', () => {
  const ownerId = 'owner-1';

  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  /** `answers` gives how long the screen takes to acknowledge each window in turn; past its end it never answers. */
  function setup(answers: readonly number[] | 'no screen', options: { signal?: AbortSignal; pcClosed?: true; maxRunMs?: number } = {}) {
    const broker = new WorkspaceCommandBroker();
    const sent: string[] = [];
    const acks: string[] = [];
    if (answers !== 'no screen') {
      let windows = 0;
      const screen = broker.connect(ownerId, (event, data) => {
        if (event === 'workspace-cancel') sent.push('cancel');
        if (event !== 'workspace-command') return true;
        const { command } = data as { command: { commandId: string; operation: string } };
        sent.push(command.operation);
        const delay = answers[windows++];
        if (delay !== undefined) {
          setTimeout(() => acks.push(broker.acknowledge(ownerId, screen.sessionId, command.commandId, true).status), delay);
        }
        return true;
      });
    }
    const act = vi.fn(async () => ({ acted: true, action: 'click' }));
    let reads = 0;
    const tools: Record<string, (input: unknown) => Promise<unknown>> = {
      pc_browser_tabs: async () => {
        if (options.pcClosed) throw new ToolRefusal(pcNotOpen);
        return { tabs: [{ id: 'tab_1', title: 'Example', url: 'https://example.com/', focused: true }], nextOffset: null };
      },
      pc_browser_snapshot: async () => ({
        ...snapshot, snapshotId: `snapshot-${reads += 1}`, url: 'https://example.com/',
        elements: [{ index: 0, role: 'button', name: act.mock.calls.length ? 'Done' : 'Search', value: '' }],
      }),
      pc_browser_act: act,
    };
    const request = {
      headers: {}, log: { info: vi.fn(), warn: vi.fn() }, agentPrincipal: null, principal: { objectId: ownerId },
      server: { ownerObjectId: ownerId, workspaceCommands: broker, jarvisTools: { get: (name: string) => ({ execute: tools[name] }) } },
    } as unknown as FastifyRequest;
    const agent = createBrowserAgent(
      { decide: async () => ({ operation: 'click', confidence: 1, targetIndex: 0, completesGoal: true }) },
      { generateText: async () => null, verifyCompletion: async () => ({ status: 'complete' }) },
      options.maxRunMs ? { maxRunMs: options.maxRunMs } : {},
    );
    return { act, sent, acks, run: () => agent.runTask({ goal: 'Click Search' }, request, options.signal ?? live()) };
  }

  async function expectSettledAt(result: Promise<unknown>, ms: number): Promise<void> {
    let settled = false;
    void result.then(() => { settled = true; }, () => { settled = true; });
    await vi.advanceTimersByTimeAsync(ms - 1);
    expect(settled, `before ${ms} ms`).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(settled, `at ${ms} ms`).toBe(true);
  }

  it.each([
    ['uses a screen that answers for every window', [200, 200], 400, ['create', 'update']],
    ['waits one second for a silent screen, then sends it nothing more', [], 1_000, ['create', 'cancel']],
    ['waits one second when a screen stops answering', [100], 1_100, ['create', 'update', 'cancel']],
  ])('%s', async (_name, answers, ms, sent) => {
    const task = setup(answers);
    const result = task.run();
    await expectSettledAt(result, ms);
    await expect(result).resolves.toMatchObject({ status: 'completed', tabId: 'tab_1', actionOutcome: 'clicked' });
    expect(task.act).toHaveBeenCalledOnce();
    expect(task.sent).toEqual(sent);
    expect(vi.getTimerCount(), 'no wait left behind').toBe(0);
  });

  it('does not wait at all without a screen', async () => {
    const task = setup('no screen');
    await expect(task.run()).resolves.toMatchObject({ status: 'completed' });
    expect(task.act).toHaveBeenCalledOnce();
  });

  it('accepts an answer that comes after the wait without sending or clicking again', async () => {
    const task = setup([3_000]);
    const result = task.run();
    await expectSettledAt(result, 1_000);
    await expect(result).resolves.toMatchObject({ status: 'completed' });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(task.acks).toEqual(['accepted']);
    expect(task.sent).toEqual(['create', 'cancel']);
    expect(task.act).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    ['before the click', [], 500, 0, 'Browser task stopped before completion.'],
    ['after the click', [100], 600, 1, 'then stopped by Dan before later steps finished'],
  ])('lets Stop end the wait %s', async (_name, answers, stopAt, clicks, message) => {
    const stop = new AbortController();
    const task = setup(answers, { signal: stop.signal });
    const rejected = expect(task.run()).rejects.toThrow(message);
    await vi.advanceTimersByTimeAsync(stopAt);
    stop.abort();
    // After a click the stopped state is still offered to the screen, under the same one-second limit.
    await vi.advanceTimersByTimeAsync(clicks ? 1_000 : 0);
    await rejected;
    expect(task.act).toHaveBeenCalledTimes(clicks);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps the task deadline while it waits for the screen', async () => {
    // The deadline is a native timer that fake time does not move, so it is set short here.
    const task = setup([], { maxRunMs: 50 });
    await expect(task.run()).rejects.toThrow('reached its time limit');
    expect(task.act).not.toHaveBeenCalled();
    expect(task.sent).toEqual(['create', 'cancel']);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not open a window or act when the PC cannot be reached', async () => {
    const task = setup([], { pcClosed: true });
    await expect(task.run()).rejects.toThrow('Jarvis is not open on the PC.');
    expect(task.act).not.toHaveBeenCalled();
    expect(task.sent).toEqual([]);
  });

  it('still refuses when Windows access for the request has ended', async () => {
    const task = setup([]);
    const origin = { clientId: '11111111-1111-4111-8111-111111111111', ownerId, surface: 'desktop' as const, held: () => false };
    await expect(windowsTurn.run(origin, task.run)).rejects.toThrow('Windows access for this request ended');
    expect(task.act).not.toHaveBeenCalled();
    expect(task.sent).toEqual([]);
  });

  // The Windows app is one connection for the panel and the PC. Its receipt names the created tab, in front or not.
  it.each([['desktop', true], ['widget', true], ['desktop', false]] as const)(
    'opens a Chrome search from the Windows %s once behind a silent panel, new tab in front: %s', async (surface, inFront) => {
      const clientId = '11111111-1111-4111-8111-111111111111';
      const url = 'https://www.google.com/search?q=Mac+mini+M4';
      const broker = new WorkspaceCommandBroker();
      const panel: string[] = [];
      const pc: string[] = [];
      const app = broker.connect(ownerId, (event) => { panel.push(event); return true; }, false, clientId);
      broker.updateSnapshot(ownerId, app.sessionId, { device: { kind: 'desktop' }, windows: [], contextPanelOpen: false }, clientId);
      broker.desktopPc.connect(ownerId, app.sessionId, (frame) => {
        if (frame.event !== 'pc-command') return true;
        const { id, command } = frame.data;
        pc.push(command);
        const tab = (tabId: string, focused: boolean) => ({ id: tabId, title: 'Mac mini M4', url, focused });
        const result = command === 'open_url' ? { opened: true, tab: 'tab_2' }
          : command === 'browser_tabs' ? { tabs: [tab('tab_1', !inFront), tab('tab_2', inFront)], nextOffset: null }
            : { ...snapshot, snapshotId: randomUUID(), tabId: 'tab_2', url,
              elements: [{ index: 0, role: 'link', name: 'Mac mini', value: '' }] };
        queueMicrotask(() => { broker.desktopPc.receipt(ownerId, app.sessionId, id, { type: 'result', result }); });
        return true;
      }, clientId);
      broker.desktopPc.updateStatus(ownerId, app.sessionId, { controlPaused: false, wakeWord: false, capabilities: ['chrome'] });
      const pcTools = new Map(createPcModule({ desktop: broker.desktopPc }).tools.map((tool) => [tool.name, tool]));
      const request = {
        headers: {}, log: { info: vi.fn(), warn: vi.fn() }, agentPrincipal: null, principal: { objectId: ownerId },
        server: { ownerObjectId: ownerId, workspaceCommands: broker, jarvisTools: { get: (name: string) => pcTools.get(name) } },
      } as unknown as FastifyRequest;
      const browserDo = createBrowserAgentModule(createBrowserAgent(
        { decide: async () => ({ operation: 'done', confidence: 1 }) },
        { generateText: async () => null, verifyCompletion: async () => ({ status: 'complete' }) },
      )).tools.find((tool) => tool.name === 'browser_do')!;
      const turn = { overtaken: () => false } as PcTurn;
      const ask = () => windowsTurn.run({ clientId, ownerId, surface }, () => withConfirmationTurn('301', () => pcTurn.run(turn,
        () => browserDo.execute({ goal: 'Search Google for Mac mini M4', surface: 'chrome', url }, request, live()))))
        .catch((error: unknown) => error);

      const result = ask();
      // A tab left behind is reported before any progress window; otherwise the silent panel costs one second.
      if (inFront) await expectSettledAt(result, 1_000);
      else await result;
      expect(panel.filter((event) => event !== 'pc-command')).toEqual(inFront ? ['workspace-command', 'workspace-cancel'] : []);
      if (inFront) {
        await expect(result).resolves.toMatchObject({ status: 'completed', tabId: 'tab_2' });
      } else {
        await expect(result).resolves.toMatchObject({ outcomeUnknown: true,
          message: expect.stringContaining('Chrome created a tab, but I could not confirm it was in front') });
        expect(pc, 'nothing is read or used on the tab behind').toEqual(['open_url', 'browser_tabs']);
      }
      // The model asking again in the same request does not open a second tab, and hears what the first one proved.
      const again = ask();
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(again).resolves.toMatchObject(inFront
        ? { message: 'This request already opened and verified that page, so it was not opened again.' }
        : { outcomeUnknown: true, message: expect.stringContaining('in front') });
      expect(pc.filter((command) => command === 'open_url')).toHaveLength(1);
    });
});

describe('a browser task that cannot start says why and what to do', () => {
  const owner = '11111111-2222-4333-8444-555555555555';
  const idle: BrowserJevPlanner = { decide: async () => null };
  const text: BrowserTextModel = { generateText: async () => null, verifyCompletion: async () => ({ status: 'not_complete' }) };

  function run(tools: Record<string, unknown>, input: { goal: string; url?: string }) {
    const request = {
      log: { info: () => undefined }, agentPrincipal: null, principal: { objectId: owner },
      server: { ownerObjectId: owner, workspaceCommands: {}, jarvisTools: { get: (name: string) => ({ execute: async () => tools[name] }) } },
    } as unknown as FastifyRequest;
    return createBrowserAgent(idle, text).runTask(input, request, live());
  }

  it('the page opened but the Chrome extension is not connected: a refusal, not something that reads like a success', async () => {
    const error = await refusal(run(
      { pc_open: { opened: true, note: 'Opened in Chrome directly because the Jarvis Chrome extension isn\'t connected.' } },
      { goal: 'Click the Search button', url: 'https://en.wikipedia.org/wiki/Main_Page' },
    ));
    expect(error.message).toBe('The page was opened, but the Jarvis Chrome extension is not connected, so I cannot read or control it.');
  });

  it('Chrome has no single focused tab: it says how to choose one', async () => {
    const tabs = ['tab_1', 'tab_2'].map((id) => ({ id, title: `Page ${id}`, url: `https://example.com/${id}`, focused: false }));
    const error = await refusal(run({ pc_browser_tabs: { tabs, nextOffset: null } }, { goal: 'Click the Search button' }));
    expect(error.message).toBe(
      'The external browser (Chrome) has no single focused tab, so I cannot tell which one to use. Give the url to open, or the tabId of a tab listed by pc_browser_tabs.',
    );
  });
});

describe('input to an existing Chrome tab is checked just before it is sent', () => {
  const owner = '11111111-2222-4333-8444-555555555555';
  const url = 'https://www.dmi.dk/vejr/';

  /** The real PC tools with Dan's tabs; a case moves them between a read and the input. */
  function chrome() {
    const channel = new DesktopPcChannel();
    const session = randomUUID();
    const tab = (id: string, pageUrl: string, focused: boolean) => ({ id, title: pageUrl, url: pageUrl, focused });
    const tabs = [tab('tab_1', url, false), tab('tab_3', 'https://example.org/', true)];
    const sent: { command: string; args: Record<string, unknown> }[] = [];
    let onList = () => {};
    let held = false;
    let receipt = (args: Record<string, unknown>): Record<string, unknown> => ({ acted: true, action: args.action });
    const snapshots = new Map<string, string>();
    channel.connect('owner', session, (frame) => {
      if (frame.event !== 'pc-command') return true;
      const { id, command, arguments: args } = frame.data;
      sent.push({ command, args });
      if (command === 'browser_tabs') onList();
      if (command === 'browser_tabs' && held) return true;
      const found = tabs.find(candidate => candidate.id === args.tabId);
      const result = command === 'open_url' ? { opened: true, tab: 'tab_2' }
        : command === 'browser_tabs' ? { tabs: tabs.map(entry => ({ ...entry })), nextOffset: null }
          : command === 'browser_snapshot'
            ? { ...snapshot, snapshotId: snapshots.set(String(args.tabId), randomUUID()).get(String(args.tabId)), tabId: args.tabId, url: found!.url }
            : receipt(args);
      if (command === 'open_url') {
        for (const entry of tabs) entry.focused = false;
        tabs.push(tab('tab_2', String(args.url), true));
      }
      setImmediate(() => { channel.receipt('owner', session, id, { type: 'result', result }); });
      return true;
    });
    channel.updateStatus('owner', session, { controlPaused: false, wakeWord: false, capabilities: ['chrome'] });
    const tools = new Map(createPcModule({ desktop: channel }).tools.map(tool => [tool.name, tool]));
    const request = {
      log: { info: () => undefined, warn: () => undefined }, agentPrincipal: null, principal: { objectId: owner },
      server: { ownerObjectId: owner },
    } as unknown as FastifyRequest;
    const call = (name: string, input: unknown, signal = live(), turnId = '401') => withConfirmationTurn(turnId,
      () => tools.get(name)!.execute(input, request, signal) as Promise<unknown>);
    const read = (tabId: string) => call('pc_browser_snapshot', { tabId });
    const act = (tabId: string, action = 'click', signal = live(), turnId = '401') => call('pc_browser_act',
      { tabId, snapshotId: snapshots.get(tabId), action, elementIndex: 0, ...(action === 'wait' ? { waitMs: 1 } : {}) }, signal, turnId);
    return {
      tabs, call, read, act,
      inputs: () => sent.filter(entry => entry.command === 'browser_act').map(entry => entry.args.tabId),
      opens: () => sent.filter(entry => entry.command === 'open_url').length,
      onList: (run: () => void) => { onList = run; },
      hold: () => { held = true; },
      answer: (make: typeof receipt) => { receipt = make; },
      front: (id: string) => { for (const entry of tabs) entry.focused = entry.id === id; },
    };
  }

  it('clicks a tab Dan names that was never in front, and waits on any tab', async () => {
    const pc = chrome();
    await pc.read('tab_1');
    await pc.act('tab_1');
    await pc.read('tab_3');
    pc.front('tab_1');
    await pc.act('tab_3', 'wait');
    expect(pc.inputs()).toEqual(['tab_1', 'tab_3']);
  });

  it.each([
    ['the page changed after it was read', 'The page changed after it was read', (pc: ReturnType<typeof chrome>) => { pc.tabs[1]!.url = `${url}landing`; }],
    ['another tab came in front', 'no longer the one in front', (pc: ReturnType<typeof chrome>) => { pc.front('tab_1'); }],
    ['Chrome went behind', 'no longer the one in front', (pc: ReturnType<typeof chrome>) => { pc.front(''); }],
  ])('sends nothing once %s', async (_case, message, change) => {
    const pc = chrome();
    await pc.read('tab_3');
    change(pc);
    await expect(pc.act('tab_3')).rejects.toThrow(message);
    expect(pc.inputs()).toEqual([]);
  });

  it('sends nothing more once an approved keyboard input is answered with another action', async () => {
    const pc = chrome();
    pc.answer(() => ({ acted: true, action: 'wait' }));
    const press = async () => {
      const read = await pc.read('tab_3') as { snapshotId: string };
      return pc.call('pc_browser_act', { tabId: 'tab_3', snapshotId: read.snapshotId, action: 'keys', keys: ['Enter'],
        closeIntent: false, requiresConfirmation: true });
    };
    await expect(press()).rejects.toMatchObject({ outcomeUnknown: true });
    await expect(press()).rejects.toBeInstanceOf(ToolRefusal);
    expect(pc.inputs()).toEqual(['tab_3']);
  });

  it('blocks nothing after an open that was refused outright', async () => {
    const pc = chrome();
    await expect(pc.call('pc_open', { target: 'url', value: 'file:///C:/notes.txt' })).rejects.toBeInstanceOf(ToolRefusal);
    await pc.read('tab_1');
    await pc.act('tab_1');
    expect(pc.inputs()).toEqual(['tab_1']);
  });

  it('sends nothing when Dan stops it during the last check', async () => {
    const pc = chrome();
    await pc.read('tab_3');
    const stop = new AbortController();
    let listings = 0;
    pc.onList(() => { if (++listings === 1) { pc.hold(); queueMicrotask(() => stop.abort()); } });
    await expect(pc.act('tab_3', 'click', stop.signal)).rejects.toThrow();
    expect(listings).toBe(1);
    expect(pc.inputs()).toEqual([]);
  });

  // pc_open does not check what it opened, so an older tab of the same page is not taken for the new one.
  it('after a plain pc_open, leaves an older tab of the same page alone until Dan asks again', async () => {
    const pc = chrome();
    await pc.call('pc_open', { target: 'url', value: url });
    await pc.read('tab_1');
    await expect(pc.act('tab_1')).rejects.toThrow('is not verified');
    await pc.read('tab_3');
    await pc.act('tab_3');
    expect(pc.inputs()).toEqual(['tab_3']);
    await pc.read('tab_1');
    await pc.act('tab_1', 'click', live(), '402');
    expect(pc.inputs()).toEqual(['tab_3', 'tab_1']);
    expect(pc.opens()).toBe(1);
  });
});

describe('a Chrome open the PC could not confirm may still have made the tab', () => {
  const owner = '11111111-2222-4333-8444-555555555555';
  const idle: BrowserJevPlanner = { decide: async () => null };
  const text: BrowserTextModel = { generateText: async () => null, verifyCompletion: async () => ({ status: 'not_complete' }) };
  const url = 'https://www.google.com/search?q=Mac+mini+M4';
  const failed = { type: 'error', error: 'failed' };
  const tab = (id: string, pageUrl: string, focused: boolean, title = 'Google Search') => ({ id, title, url: pageUrl, focused });
  const tabs = (...list: unknown[]) => ({ type: 'result', result: { tabs: list, nextOffset: null } });
  const unknownMessage = 'Chrome may have opened the page, but the PC could not confirm it. Check Chrome before repeating.';
  const visibleMessage = 'When I checked, Chrome\'s focused tab showed the requested address, but the open was not confirmed, so I do not know whether this request made that tab or what the page holds, and it may have changed since. Nothing was clicked, typed or read there and I did not open it again; say only that the address was visible.';

  type Host = (command: string, args: Record<string, unknown>) => Record<string, unknown> | 'hang';

  /** The real PC tools and desktop channel, with a fake PC app that answers each command the way the test says. */
  function chrome(host: Host, input: { url?: string; signal?: AbortSignal; overtaken?: () => boolean } = {}) {
    const channel = new DesktopPcChannel();
    const session = randomUUID();
    const sent: string[] = [];
    const waiting: string[] = [];
    let cancellations = 0;
    channel.connect('owner', session, (frame) => {
      if (frame.event === 'pc-cancel') cancellations++;
      if (frame.event !== 'pc-command') return true;
      const { id, command, arguments: args } = frame.data;
      sent.push(command);
      const reply = host(command, args);
      if (reply !== 'hang') setImmediate(() => { channel.receipt('owner', session, id, reply); });
      else waiting.push(id);
      return true;
    });
    channel.updateStatus('owner', session, { controlPaused: false, wakeWord: false, capabilities: ['chrome'] });
    const pcTools = new Map(createPcModule({ desktop: channel }).tools.map((tool) => [tool.name, tool]));
    const request = {
      log: { info: () => undefined, warn: () => undefined }, agentPrincipal: null, principal: { objectId: owner },
      server: { ownerObjectId: owner, workspaceCommands: { execute: async () => undefined }, jarvisTools: { get: (name: string) => pcTools.get(name) } },
    } as unknown as FastifyRequest;
    const turn = { overtaken: input.overtaken ?? (() => false) } as PcTurn;
    const signal = input.signal ?? live();
    const inTurn = <T>(turnId: string, run: () => Promise<T>) => withConfirmationTurn(turnId, () => pcTurn.run(turn, run));
    /** `browser_do`'s external open, as one request's model call. */
    const search = (pageUrl = input.url ?? url, turnId = '301', caller = signal) => inTurn(turnId, () =>
      createBrowserAgent(idle, text).runTask({ goal: 'Search Google for Mac mini M4', url: pageUrl }, request, caller))
      .then(() => undefined, (error: unknown) => error);
    /** The same open asked straight of `pc_open`. */
    const open = (pageUrl = input.url ?? url, turnId = '301') => inTurn(turnId, () =>
      pcTools.get('pc_open')!.execute({ target: 'url', value: pageUrl }, request, signal))
      .then(() => undefined, (error: unknown) => error);
    const follow = () => inTurn('301', () => createBrowserAgent(idle, text).runTask({ goal: 'Click Continue' }, request, live()));
    const answer = (reply: Record<string, unknown>) => channel.receipt('owner', session, waiting.shift()!, reply);
    return { sent, turn, search, open, follow, answer, cancellations: () => cancellations,
      count: (command: string) => sent.filter((sentCommand) => sentCommand === command).length };
  }
  const afterFailedOpen = (command: string, tabsReply: Record<string, unknown>) => command === 'open_url' ? failed : tabsReply;
  const confirmedOpen = { type: 'result', result: { opened: true, tab: 'tab_2' } };

  it.each([
    ['is behind another window', tab('tab_2', url, false), 'in front'],
    ['is loading', tab('tab_2', '', true), 'loading'],
    ['redirected', tab('tab_2', 'https://example.com/elsewhere', true), 'address'],
    ['changed fragment', tab('tab_2', url + '#other', true), 'address'],
    ['disappeared', tab('tab_3', url, true), 'find that tab'],
  ] as const)('reports only creation when the new tab %s, ignoring an older matching search', async (_label, created, why) => {
    const h = chrome(command => command === 'open_url' ? confirmedOpen : tabs(tab('tab_1', url, !created.focused), created));
    const error = await h.search();
    expect(error).toMatchObject({ outcomeUnknown: true, message: expect.stringContaining(why) });
    expect(h.turn).toMatchObject({ unconfirmed: true, chrome: { text: expect.stringContaining('Chrome created a tab'), doubt: true },
      used: { document: { tabId: 'tab_2' } } });
    expect(h.turn.chrome!.text).not.toMatch(/google|mac|example|tab_/iu);
    if (!created.focused) await expect(h.follow()).rejects.toBeInstanceOf(ToolRefusal);
    await h.open();
    expect(h.count('open_url')).toBe(1);
    expect(h.sent.every(command => command === 'open_url' || command === 'browser_tabs')).toBe(true);
  });

  it('reads only the created tab and stops if the address changes between listing and inspection', async () => {
    const h = chrome((command, args) => {
      if (command === 'open_url') return confirmedOpen;
      if (command === 'browser_tabs') return tabs(tab('tab_1', url, false), tab('tab_2', url, true));
      expect(args.tabId).toBe('tab_2');
      return { type: 'result', result: { ...snapshot, snapshotId: randomUUID(), tabId: 'tab_2', url: url + '&other=1' } };
    });
    expect(await h.search()).toMatchObject({ outcomeUnknown: true, message: expect.stringContaining('address') });
    expect(h.sent).toEqual(['open_url', 'browser_tabs', 'browser_tabs', 'browser_snapshot']);
  });

  it('does not claim page content from a matching title and empty inspection', async () => {
    const h = chrome(command => command === 'open_url' ? confirmedOpen : command === 'browser_tabs'
      ? tabs(tab('tab_2', url, true)) : { type: 'result', result: { ...snapshot, snapshotId: randomUUID(), tabId: 'tab_2', url } });
    expect(await h.search()).toMatchObject({ outcomeUnknown: true, message: expect.stringContaining('loading') });
    expect(h.sent).toEqual(['open_url', 'browser_tabs', 'browser_tabs', 'browser_snapshot']);
  });

  it('keeps a native disconnect uncertain and blocks a second dispatch', async () => {
    const h = chrome(() => ({ type: 'error', error: 'not_found' }));
    expect(await h.search()).toMatchObject({ outcomeUnknown: true });
    expect(await h.open()).toMatchObject({ outcomeUnknown: true });
    expect(h.sent).toEqual(['open_url']);
  });

  it.each([{ opened: true }, { opened: true, tab: 'unknown' }])('never guesses the new tab on an older receipt %j', async result => {
    const h = chrome(command => command === 'open_url' ? { type: 'result', result } : tabs(tab('tab_1', url, true)));
    expect(await h.search()).toMatchObject({ outcomeUnknown: true, message: expect.stringContaining('identify') });
    expect(h.sent).toEqual(['open_url']);
  });

  it('the extension failing after it made the tab is an unknown outcome, never a plain failure and never a second open', async () => {
    const { sent, search } = chrome((command) => afterFailedOpen(command, { type: 'error', error: 'failed' }));
    const error = await search();
    expect(error).toBeInstanceOf(ToolFailure);
    expect(error).toMatchObject({ outcomeUnknown: true, message: unknownMessage });
    // One open, one read-only look at the tab list, and nothing snapshotted, clicked or typed.
    expect(sent).toEqual(['open_url', 'browser_tabs']);
  });

  it('says only that the address was visible when Chrome\'s one focused tab shows exactly it, with no address or other tab', async () => {
    const { sent, search } = chrome((command) => afterFailedOpen(command, tabs(
      tab('tab_1', 'https://mybank.example/accounts', false, 'My bank'), tab('tab_2', url, true),
    )));
    const error = await search();
    expect(error).toBeInstanceOf(ToolFailure);
    expect(error).toMatchObject({ outcomeUnknown: true, message: visibleMessage });
    expect((error as ToolFailure).message).not.toMatch(/bank|tab_|google|mac/iu);
    expect(sent).toEqual(['open_url', 'browser_tabs']);
    // What Chat and PI hand on keeps that wording and does not say "Not done."
    expect(confirmToolCall('browser_do', 'error', { error: (error as ToolFailure).message, outcomeUnknown: true })).toBe(visibleMessage);
  });

  it('proves a long address only while the extension cannot have cut it', async () => {
    const long = `https://www.google.com/search?q=${'a'.repeat(1_900)}#frag`;
    const exact = chrome((command) => afterFailedOpen(command, tabs(tab('tab_1', long, true))), { url: long });
    expect(await exact.search()).toMatchObject({ message: visibleMessage });

    // At the 2048-character cut the tab's address could be the start of a longer one.
    const cut = `https://www.google.com/search?q=${'a'.repeat(2_048 - 32)}`;
    expect(cut).toHaveLength(2_048);
    const truncated = chrome((command) => afterFailedOpen(command, tabs(tab('tab_1', cut, true))), { url: cut });
    expect(await truncated.search()).toMatchObject({ message: unknownMessage });
  });

  it.each([
    ['the matching tab is not the one in front', tabs(tab('tab_1', url, false), tab('tab_2', 'https://example.com/', true))],
    ['two tabs are in front', tabs(tab('tab_1', url, true), tab('tab_2', url, true))],
    ['no tab is in front', tabs(tab('tab_1', url, false))],
    ['the query was altered', tabs(tab('tab_1', 'https://www.google.com/search?q=Mac+mini+M2', true))],
    ['the page is another address', tabs(tab('tab_1', 'https://www.google.com/', true))],
    ['the fragment differs', tabs(tab('tab_1', `${url}#other`, true))],
    ['the tab address is unreadable', tabs(tab('tab_1', 'not a url', true))],
    ['the tab list is unreadable', { type: 'result', result: { tabs: 'none' } }],
    ['the PC fails reading the tabs', { type: 'error', error: 'failed' }],
    ['Dan used the PC meanwhile', { type: 'error', error: 'user_input' }],
    ['Chrome automation is off', { type: 'error', error: 'browser_off' }],
  ])('stays unknown when %s', async (_name, reply) => {
    const { sent, search } = chrome((command) => afterFailedOpen(command, reply));
    const error = await search();
    expect(error).toMatchObject({ outcomeUnknown: true, message: unknownMessage });
    expect(sent).toEqual(['open_url', 'browser_tabs']);
  });

  it('reads one scan that may span several list pages, and gives up on one that never ends', async () => {
    const pages = (focusedOn: number[]): Host => (command, args) => {
      if (command === 'open_url') return failed;
      const page = Number(args.offset ?? 0);
      return { type: 'result', result: { tabs: [tab(`tab_${page}`, page === 1 ? url : 'https://example.com/', focusedOn.includes(page))], nextOffset: page < 2 ? page + 1 : null } };
    };
    const matching = chrome(pages([1]));
    expect(await matching.search()).toMatchObject({ message: visibleMessage });
    expect(matching.sent).toEqual(['open_url', 'browser_tabs', 'browser_tabs', 'browser_tabs']);

    const twoInFront = chrome(pages([1, 2]));
    expect(await twoInFront.search()).toMatchObject({ message: unknownMessage });

    const endless = chrome((command, args) => command === 'open_url' ? failed
      : { type: 'result', result: { tabs: [tab('tab_1', 'https://example.com/', false)], nextOffset: Number(args.offset ?? 0) + 1 } });
    expect(await endless.search()).toMatchObject({ message: unknownMessage });
    // The listing's own page limit stops it.
    expect(endless.count('browser_tabs')).toBe(250);
  });

  it('does not look at the tabs once Dan stopped the request or a newer request took the PC', async () => {
    const stopped = new AbortController();
    const afterStop = chrome((command) => {
      if (command === 'open_url') { stopped.abort(); return failed; }
      return tabs(tab('tab_1', url, true));
    }, { signal: stopped.signal });
    expect(await afterStop.search()).toMatchObject({ outcomeUnknown: true });
    expect(afterStop.sent).toEqual(['open_url']);

    let newer = false;
    const overtaken = chrome((command) => {
      if (command === 'open_url') newer = true;
      return afterFailedOpen(command, tabs(tab('tab_1', url, true)));
    }, { overtaken: () => newer });
    expect(await overtaken.search()).toMatchObject({ outcomeUnknown: true, message: unknownMessage });
    expect(overtaken.sent).toEqual(['open_url']);
  });

  it('stays unknown when the tab list does not answer before Dan stops it or the short limit passes', async () => {
    const stopping = new AbortController();
    const stopped = chrome((command) => {
      if (command === 'browser_tabs') queueMicrotask(() => stopping.abort());
      return command === 'open_url' ? failed : 'hang';
    }, { signal: stopping.signal });
    expect(await stopped.search()).toMatchObject({ outcomeUnknown: true });
    expect(stopped.sent).toEqual(['open_url', 'browser_tabs']);

    const timeout = AbortSignal.timeout.bind(AbortSignal);
    const spy = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => ms === 4_000 ? AbortSignal.abort() : timeout(ms));
    try {
      const timedOut = chrome((command) => afterFailedOpen(command, tabs(tab('tab_1', url, true))));
      expect(await timedOut.search()).toMatchObject({ outcomeUnknown: true, message: unknownMessage });
    } finally {
      spy.mockRestore();
    }
  });

  it.each(['not_created', 'not_allowed', 'browser_off', 'user_input', 'paused'])('a real %s refusal stays a refusal with no tab read', async (code) => {
    const { sent, search } = chrome(() => ({ type: 'error', error: code }));
    expect(await search()).toBeInstanceOf(ToolRefusal);
    expect(sent).toEqual(['open_url']);
  });

  it('makes no extra tab read after an open the PC confirmed', async () => {
    const { sent, search } = chrome((command) => command === 'open_url' ? confirmedOpen : tabs(tab('tab_2', url, true)));
    // The task's own look for the opened tab and the snapshot's check, as before; the unanswered snapshot ends it.
    expect(await search()).toBeInstanceOf(ToolFailure);
    expect(sent).toEqual(['open_url', 'browser_tabs', 'browser_tabs', 'browser_snapshot']);
  });

  describe('when the model repeats the open after the acknowledgement was lost', () => {
    const lost = (command: string) => afterFailedOpen(command, tabs(tab('tab_1', url, true)));

    it.each(['first', 'joining'])('stopping the %s reader ends only that wait, leaving one live scan', async which => {
      const h = chrome(command => command === 'open_url' ? failed : 'hang');
      const stop = new AbortController();
      const first = h.search(url, '301', which === 'first' ? stop.signal : live());
      await vi.waitFor(() => expect(h.sent).toEqual(['open_url', 'browser_tabs']));
      const second = h.search(url, '301', which === 'joining' ? stop.signal : live());
      await new Promise(resolve => setImmediate(resolve));
      stop.abort();
      expect(await (which === 'first' ? first : second)).toMatchObject({ outcomeUnknown: true, message: unknownMessage });
      expect(h.cancellations()).toBe(0);
      expect(h.answer(tabs(tab('tab_1', url, true)))).toBe(true);
      expect(await (which === 'first' ? second : first)).toMatchObject({ message: visibleMessage });
      expect(h.sent).toEqual(['open_url', 'browser_tabs']);
    });

    it.each(['stop', 'timeout', 'unreadable'])('does not resend after %s, but honors the next message', async reason => {
      const h = chrome(() => reason === 'unreadable' ? { type: 'result', result: { opened: 'yes' } } : 'hang');
      const stop = new AbortController();
      const first = h.search(url, '301', stop.signal);
      await vi.waitFor(() => expect(h.sent).toEqual(['open_url']));
      if (reason !== 'unreadable') stop.abort(reason === 'timeout' ? new DOMException('Deadline', 'TimeoutError') : undefined);
      expect(await first).toMatchObject({ outcomeUnknown: true });
      expect(await h.open()).toMatchObject({ outcomeUnknown: true });
      expect(await h.search()).toMatchObject({ outcomeUnknown: true });
      expect(h.sent).toEqual(['open_url']);
      const later = h.open(url, '302');
      await vi.waitFor(() => expect(h.sent).toEqual(['open_url', 'open_url']));
      if (reason !== 'unreadable') {
        expect(h.answer(confirmedOpen)).toBe(false);
        expect(h.answer(confirmedOpen)).toBe(true);
      }
      await later;
    });

    it('checks that a wake cannot open a URL and a new process does not have the receipt', async () => {
      expect(isWakeTool('pc_open')).toBe(false);
      const agent = createBrowserAgent(idle, text);
      const browser = createBrowserAgentModule(agent).tools.find(tool => tool.name === 'browser_do')!;
      expect(browser.wakeRefusal?.({ goal: 'Open page', url })).toBeTruthy();
      await expect(agent.runTask({ goal: 'Read page', url, mode: 'observe' }, {} as FastifyRequest, live()))
        .rejects.toThrow('without navigating');
      const h = chrome(lost);
      await h.search();
      const restarted = chrome(lost);
      await restarted.search();
      expect(restarted.count('open_url')).toBe(1);
    });

    it('sends the navigation once and gives the same answer, with one tab scan, for a repeated browser_do', async () => {
      const { search, count } = chrome(lost);
      const first = await search();
      const repeat = await search();
      expect(first).toMatchObject({ outcomeUnknown: true, message: visibleMessage });
      expect(repeat).toMatchObject({ outcomeUnknown: true, message: visibleMessage });
      expect(count('open_url')).toBe(1);
      expect(count('browser_tabs')).toBe(1);
    });

    it('does not scan again for a scan that found nothing either', async () => {
      const { search, count } = chrome((command) => afterFailedOpen(command, tabs(tab('tab_1', 'https://example.com/', true))));
      await search();
      expect(await search()).toMatchObject({ message: unknownMessage });
      expect(count('open_url')).toBe(1);
      expect(count('browser_tabs')).toBe(1);
    });

    it('holds across the other tool in both directions', async () => {
      const toPc = chrome(lost);
      await toPc.search();
      expect(await toPc.open()).toMatchObject({ outcomeUnknown: true, message: visibleMessage });
      expect(toPc.count('open_url')).toBe(1);

      const toBrowser = chrome(lost);
      expect(await toBrowser.open()).toMatchObject({ outcomeUnknown: true, message: unknownMessage });
      // The browser tool still has its one look, and no second navigation.
      expect(await toBrowser.search()).toMatchObject({ outcomeUnknown: true, message: visibleMessage });
      expect(await toBrowser.search()).toMatchObject({ message: visibleMessage });
      expect(toBrowser.count('open_url')).toBe(1);
      expect(toBrowser.count('browser_tabs')).toBe(1);
    });

    it('allows the next request, another address and a refusal, but does not repeat a confirmed open', async () => {
      const next = chrome(lost);
      await next.search();
      await next.search(url, '302');
      expect(next.count('open_url')).toBe(2);

      const other = chrome(lost);
      await other.search();
      await other.open(`${url}&hl=da`);
      await other.open(`${url}#results`);
      expect(other.count('open_url')).toBe(3);

      const refused = chrome(() => ({ type: 'error', error: 'not_allowed' }));
      await refused.search();
      await refused.open();
      expect(refused.count('open_url')).toBe(2);

      const confirmed = chrome((command) => command === 'open_url' ? confirmedOpen : tabs(tab('tab_2', url, true)));
      await confirmed.search();
      await confirmed.open();
      expect(confirmed.count('open_url')).toBe(1);
    });

    it('lets a repeat that overlaps the first wait for it without opening twice', async () => {
      const uncertain = chrome(lost);
      const both = await Promise.all([uncertain.search(), uncertain.open(), uncertain.search()]);
      expect(both.every((error) => (error as ToolFailure).outcomeUnknown === true)).toBe(true);
      expect(uncertain.count('open_url')).toBe(1);
      // One scan for both browser calls, and the direct pc_open alone reads nothing.
      expect(uncertain.count('browser_tabs')).toBe(1);
      expect((both[0] as ToolFailure).message).toBe(visibleMessage);
      expect((both[2] as ToolFailure).message).toBe(visibleMessage);

      const confirmed = chrome((command) => command === 'open_url' ? confirmedOpen : tabs(tab('tab_2', url, true)));
      await Promise.all([confirmed.open(), confirmed.open()]);
      expect(confirmed.count('open_url')).toBe(1);
    });

    it('shares one scan among any number of concurrent browser calls, and a direct pc_open reads none', async () => {
      const many = chrome(lost);
      const results = await Promise.all([many.search(), many.search(), many.search()]);
      expect(results.map((error) => (error as ToolFailure).message)).toEqual([visibleMessage, visibleMessage, visibleMessage]);
      expect(many.count('open_url')).toBe(1);
      expect(many.count('browser_tabs')).toBe(1);

      const alone = chrome(lost);
      expect(await alone.open()).toMatchObject({ message: unknownMessage });
      expect(await alone.open()).toMatchObject({ message: unknownMessage });
      expect(alone.sent).toEqual(['open_url']);
    });

    it('lets a call that arrives while the scan is waiting for the tab list join it', async () => {
      let joined: Promise<unknown> | undefined;
      const h: ReturnType<typeof chrome> = chrome((command) => {
        if (command === 'browser_tabs' && !joined) joined = h.search();
        return lost(command);
      });
      const first = await h.search();
      expect(first).toMatchObject({ message: visibleMessage });
      expect(await joined).toMatchObject({ message: visibleMessage });
      expect(h.count('open_url')).toBe(1);
      expect(h.count('browser_tabs')).toBe(1);
    });

    it('gives every caller the same evidence when the focus changes, and serializes an ambiguous scan', async () => {
      let reads = 0;
      const moving = chrome((command) => {
        if (command === 'open_url') return failed;
        reads += 1;
        // Only the first read sees the address in front; a second scan would see something else.
        return tabs(tab('tab_1', url, reads === 1), tab('tab_2', 'https://example.com/', reads !== 1));
      });
      const seen = await Promise.all([moving.search(), moving.search(), moving.open()]);
      // The direct pc_open reads nothing, so it only says the outcome is unknown.
      expect(seen.map((error) => (error as ToolFailure).message)).toEqual([visibleMessage, visibleMessage, unknownMessage]);
      expect(reads).toBe(1);

      reads = 0;
      const ambiguous = chrome((command) => command === 'open_url' ? failed : tabs(tab('tab_1', url, reads++ === 0), tab('tab_2', url, true)));
      const results = await Promise.all([ambiguous.search(), ambiguous.search()]);
      expect(results.map((error) => (error as ToolFailure).message)).toEqual([unknownMessage, unknownMessage]);
      expect(ambiguous.count('browser_tabs')).toBe(1);
      expect(await ambiguous.search()).toMatchObject({ message: unknownMessage });
      expect(ambiguous.count('browser_tabs')).toBe(1);
    });

    it('stays plain data whatever the outcome, with no address or tab in it', async () => {
      const outcomes = [
        await chrome(lost).search(),
        await chrome((command) => afterFailedOpen(command, tabs())).search(),
        await chrome((command) => afterFailedOpen(command, tabs(tab('tab_1', 'https://mybank.example/accounts', true, 'My bank')))).search(),
        await chrome(lost).open(),
      ];
      for (const error of outcomes) {
        const serialized = JSON.stringify(error);
        expect(JSON.parse(serialized)).toEqual({ name: 'ToolFailure', outcomeUnknown: true });
        expect(serialized).not.toMatch(/google|mac|bank|tab_/iu);
      }
      const retried = chrome(lost);
      await retried.search();
      expect(JSON.parse(JSON.stringify(await retried.open()))).toEqual({ name: 'ToolFailure', outcomeUnknown: true });
    });

    it('does not keep a scan that a newer request cut short, and scans again once the request is live', async () => {
      let newer = false;
      let cutOnce = true;
      const cut = chrome((command) => {
        if (command === 'browser_tabs' && cutOnce) { cutOnce = false; newer = true; }
        return lost(command);
      }, { overtaken: () => newer });
      expect(await cut.search()).toMatchObject({ message: unknownMessage });
      newer = false;
      expect(await cut.search()).toMatchObject({ message: visibleMessage });
      expect(cut.count('open_url')).toBe(1);
      expect(cut.count('browser_tabs')).toBe(2);
    });
  });
});

describe('a browser task keeps what already happened when Decision then stops it', () => {
  const owner = '11111111-2222-4333-8444-555555555555';
  const text: BrowserTextModel = { generateText: async () => null, verifyCompletion: async () => ({ status: 'not_complete' }) };
  const url = 'https://example.org/';

  function run(tools: Record<string, unknown>, planner: BrowserJevPlanner, input: { goal: string; url?: string }) {
    const warnings: unknown[] = [];
    const request = {
      log: { info: () => undefined, warn: (fields: unknown) => warnings.push(fields) }, agentPrincipal: null, principal: { objectId: owner },
      server: { ownerObjectId: owner, workspaceCommands: { execute: async () => undefined }, jarvisTools: { get: (name: string) => ({ execute: async () => tools[name] }) } },
    } as unknown as FastifyRequest;
    return { warnings, result: createBrowserAgent(planner, text).runTask(input, request, live()) };
  }
  const page = (pageUrl: string, title: string) => ({
    ...snapshot, tabId: 'tab_1', url: pageUrl, title, elements: [{ index: 0, role: 'button', name: 'Continue', value: '' }],
  });
  const opened = (seen: unknown) => ({
    pc_open: { opened: true, [createdChromeTab]: 'tab_1' }, pc_browser_tabs: { tabs: [{ id: 'tab_1', title: 'Example', url, focused: true }], nextOffset: null }, pc_browser_snapshot: seen,
  });

  it('no first step after an observed open: opened, unverified, with the observed page and nothing clicked', async () => {
    const { result, warnings } = run(opened(page(url, 'Example')), { decide: async () => null }, { goal: 'Open example.org and click Docs', url });
    await expect(result).resolves.toMatchObject({
      status: 'unverified', verification: 'unavailable', acted: false, navigated: true, observed: { url },
      result: 'Opened https://example.org/ in the external browser (Chrome), but the next step could not be decided, so completion was not checked; nothing was clicked or changed. The rest of the request was not done. Check the page before repeating.',
    });
    expect(warnings).toContainEqual({ reason: 'decision_unavailable', surface: 'chrome' });
  });

  it('names the sign-in page it actually reached instead of claiming the requested page', async () => {
    const { result } = run(opened(page('https://example.org/login', 'Sign in')), { decide: async () => null }, { goal: 'Open example.org and click Docs', url });
    await expect(result).resolves.toMatchObject({
      status: 'unverified', interstitial: 'login',
      result: expect.stringMatching(/^Reached a sign-in page at https:\/\/example\.org\/login in the external browser \(Chrome\) instead,/u),
    });
  });

  it('a real click followed by a refusal is reported as possibly done, with the refusal, never as a plain refusal', async () => {
    const decisions = [{ operation: 'click', targetIndex: 0, confidence: 1 }, { operation: 'blocked', confidence: 1 }] as const;
    const tools = {
      pc_browser_tabs: { tabs: [{ id: 'tab_1', title: 'Checkout', url, focused: true }], nextOffset: null },
      pc_browser_snapshot: page(url, 'Checkout'),
      pc_browser_act: { acted: true, action: 'click' },
    };
    let calls = 0;
    const { result } = run(tools, { decide: async () => decisions[Math.min(decisions.length - 1, (calls += 1) - 1)]! }, { goal: 'Click Continue then pay' });
    const error = await result.then(() => undefined, (failure: unknown) => failure);
    expect(error).toBeInstanceOf(ToolFailure);
    expect(error).toMatchObject({ outcomeUnknown: true });
    expect((error as ToolFailure).message).toMatch(/^Already ran page actions in the external browser \(Chrome\), but choosing the next step failed: BLOCKED: .* Check the page before repeating\.$/u);
  });
});

describe('an overtaken request does not pick a Chrome tab by what is in front', () => {
  const owner = '11111111-2222-4333-8444-555555555555';
  const text: BrowserTextModel = { generateText: async () => null, verifyCompletion: async () => ({ status: 'complete' }) };
  const url = 'https://example.org/';
  const meant = { id: 'tab_old', title: 'Old page', url: 'https://example.com/old', focused: false };
  const front = { id: 'tab_new', title: 'New page', url, focused: true };

  /** `takeover` stands for a newer request opening its tab while this one is still listing Chrome's tabs. */
  function harness(tabs: unknown[] = [meant, front]) {
    let newer = false;
    const used: { name: string; input: Record<string, unknown> }[] = [];
    let decisions = 0;
    const browserDo = createBrowserAgentModule(createBrowserAgent({
      decide: async () => ({ operation: (decisions += 1) === 1 ? 'click' as const : 'done' as const, targetIndex: 0, confidence: 1 }),
    }, text)).tools.find((tool) => tool.name === 'browser_do')!;
    let takeover = false;
    const answer = (name: string, input: Record<string, unknown>) => {
      used.push({ name, input });
      if (name === 'pc_browser_tabs') {
        if (takeover) newer = true;
        return { tabs, nextOffset: null };
      }
      if (name === 'pc_open') return { opened: true, [createdChromeTab]: front.id };
      if (name === 'pc_browser_act') return { acted: true, action: 'click' };
      return { ...snapshot, tabId: input.tabId, url, elements: [{ index: 0, role: 'button', name: 'Continue', value: '' }] };
    };
    const request = {
      log: { info: () => undefined, warn: () => undefined }, agentPrincipal: null, principal: { objectId: owner },
      server: {
        ownerObjectId: owner, workspaceCommands: { execute: async () => undefined },
        jarvisTools: { get: (name: string) => ({ execute: async (input: Record<string, unknown>) => answer(name, input) }) },
      },
    } as unknown as FastifyRequest;
    const turn = { overtaken: () => newer } as PcTurn;
    return {
      used,
      takeOverWhileListing: () => { takeover = true; },
      run: (input: Record<string, unknown>) => pcTurn.run(turn, () => browserDo.execute({ surface: 'chrome', goal: 'Click Continue', ...input }, request, live())),
    };
  }
  const touched = (used: { name: string; input: Record<string, unknown> }[]) =>
    used.filter(({ name }) => name === 'pc_browser_snapshot' || name === 'pc_browser_act').map(({ input }) => input.tabId);

  it.each([
    ['an action', {}, [meant, front]],
    ['a look', { mode: 'observe' }, [meant, front]],
    ['an action with one tab open', {}, [front]],
  ])('refuses %s queued behind a newer request, without reading or touching the new tab', async (_name, input, tabs) => {
    const h = harness(tabs);
    h.takeOverWhileListing();
    const error = await refusal(h.run(input));
    expect(error.message).toContain('Nothing was clicked or typed.');
    expect(touched(h.used)).toEqual([]);
  });

  it('still uses the tab in front when nothing overtook the request', async () => {
    const h = harness();
    await expect(h.run({})).resolves.toMatchObject({ tabId: 'tab_new' });
    expect(touched(h.used)).toContain('tab_new');
  });

  it.each([
    ['a named tab', { tabId: 'tab_old' }, 'tab_old'],
    ['a url to open', { url }, 'tab_new'],
  ])('still acts on %s when overtaken', async (_name, input, tab) => {
    const h = harness();
    h.takeOverWhileListing();
    await h.run(input);
    expect(touched(h.used).length).toBeGreaterThan(0);
    expect(new Set(touched(h.used))).toEqual(new Set([tab]));
    expect(h.used.some(({ name }) => name === 'pc_browser_act')).toBe(true);
  });
});

describe('createFoundryBrowserTextModel returns three-state verification and uses max_completion_tokens', () => {
  const endpoint = 'https://example.services.ai.azure.com/api/projects/demo';
  const auth = async () => 'fake-token';
  const input = { goal: 'Click Continue', snapshot, model: 'gpt-6.1-terra' };

  it('sends max_completion_tokens (never max_tokens) and parses complete vs not_complete', async () => {
    const bodies: Record<string, unknown>[] = [];
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      const complete = bodies.length === 1;
      return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ complete }) } }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof fetch;

    const model = createFoundryBrowserTextModel(endpoint, auth, fetchImpl);
    await expect(model.verifyCompletion(input, live())).resolves.toEqual({ status: 'complete' });
    await expect(model.verifyCompletion(input, live())).resolves.toEqual({ status: 'not_complete' });
    expect(bodies[0]).toMatchObject({ model: 'gpt-6.1-terra', max_completion_tokens: 500 });
    expect(bodies[0]).not.toHaveProperty('max_tokens');
  });

  it('returns unavailable with structured diagnostics instead of false on provider, auth, timeout, and malformed-output failures', async () => {
    const cases: Array<[string, () => Promise<unknown>, Record<string, unknown>]> = [
      ['auth_unavailable', () => createFoundryBrowserTextModel(endpoint, async () => { throw new Error('token failed'); }, vi.fn() as unknown as typeof fetch).verifyCompletion(input, live()),
        { status: 'unavailable', reason: 'auth_unavailable', errorClass: 'Error' }],
      ['http_400', () => createFoundryBrowserTextModel(endpoint, auth, (async () => new Response('{"error":"bad"}', { status: 400, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch).verifyCompletion(input, live()),
        { status: 'unavailable', reason: 'http_error', statusCode: 400 }],
      ['http_429', () => createFoundryBrowserTextModel(endpoint, auth, (async () => new Response('rate limited', { status: 429 })) as unknown as typeof fetch).verifyCompletion(input, live()),
        { status: 'unavailable', reason: 'http_error', statusCode: 429 }],
      ['invalid_json', () => createFoundryBrowserTextModel(endpoint, auth, (async () => new Response(JSON.stringify({ choices: [{ message: { content: 'not json' } }] }), { status: 200, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch).verifyCompletion(input, live()),
        { status: 'unavailable', reason: 'invalid_json' }],
      ['invalid_shape', () => createFoundryBrowserTextModel(endpoint, auth, (async () => new Response(JSON.stringify({ choices: [{ message: { content: '{"done":true}' } }] }), { status: 200, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch).verifyCompletion(input, live()),
        { status: 'unavailable', reason: 'invalid_shape' }],
      ['empty_response', () => createFoundryBrowserTextModel(endpoint, auth, (async () => new Response(JSON.stringify({ choices: [{ message: { content: '   ' } }] }), { status: 200, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch).verifyCompletion(input, live()),
        { status: 'unavailable', reason: 'empty_response' }],
      ['timeout', () => createFoundryBrowserTextModel(endpoint, auth, (async () => { throw new DOMException('timed out', 'TimeoutError'); }) as unknown as typeof fetch).verifyCompletion(input, live()),
        { status: 'unavailable', reason: 'timeout', errorClass: 'DOMException' }],
    ];
    for (const [, runCase, expected] of cases) {
      await expect(runCase()).resolves.toMatchObject(expected);
    }
  });
});

describe('navigation-only goal allowlist, URL matching, and interstitial detection stay conservative', () => {
  it('accepts only open/go-to/visit + single URL or domain (+ optional generic noun) and rejects purpose clauses and Danish verb forms', () => {
    expect(isNavigationOnlyGoal('Open example.org')).toBe(true);
    expect(isNavigationOnlyGoal('Go to https://www.youtube.com/')).toBe(true);
    expect(isNavigationOnlyGoal('Visit dr.dk site')).toBe(true);
    expect(isNavigationOnlyGoal('Åbn børsen.dk siden')).toBe(true);
    expect(isNavigationOnlyGoal('Gå til example.dk.')).toBe(true);

    // Purpose clauses (English and Danish) and Danish verb forms must go to the planner.
    expect(isNavigationOnlyGoal('Go to example.org to pay my bill')).toBe(false);
    expect(isNavigationOnlyGoal('Open example.org to purchase a charger')).toBe(false);
    expect(isNavigationOnlyGoal('Gå til example.dk for at betale regningen')).toBe(false);
    expect(isNavigationOnlyGoal('Åbn shop.dk for at købe mælk')).toBe(false);
    expect(isNavigationOnlyGoal('Åbn shop.dk købe')).toBe(false);

    expect(isNavigationOnlyGoal('Open YouTube')).toBe(false);
    expect(isNavigationOnlyGoal('Open example.org and click Buy')).toBe(false);
    expect(isNavigationOnlyGoal('Open example.org?')).toBe(false);
    expect(isNavigationOnlyGoal('Open "example.org"')).toBe(false);
    expect(isNavigationOnlyGoal('Open https://example.org/password')).toBe(false);
    expect(isNavigationOnlyGoal('Click Continue')).toBe(false);
  });

  it('matches same-host navigation with exact non-root paths and detects login, consent, and error interstitials', () => {
    expect(navigationMatchesSnapshot('https://youtube.com', 'https://www.youtube.com/')).toBe(true);
    expect(navigationMatchesSnapshot('https://example.org/docs', 'https://example.org/docs/?tab=1')).toBe(true);
    expect(navigationMatchesSnapshot('https://example.org/search?q=jazz', 'https://example.org/search?q=jazz&sort=top')).toBe(true);

    expect(navigationMatchesSnapshot('https://youtube.com', 'https://accounts.google.com/signin')).toBe(false);
    expect(navigationMatchesSnapshot('https://example.org/docs', 'http://example.org/docs')).toBe(false);
    expect(navigationMatchesSnapshot('https://example.org/docs', 'https://example.org/docs/intro')).toBe(false);
    expect(navigationMatchesSnapshot('https://example.org/docs', 'https://example.org/login')).toBe(false);
    expect(navigationMatchesSnapshot('https://example.org/search?q=jazz', 'https://example.org/search?q=pop')).toBe(false);

    expect(detectBrowserInterstitial({
      url: 'https://www.youtube.com/',
      title: 'YouTube',
      elements: [{ index: 0, role: 'link', name: 'Sign in', value: '' }, { index: 1, role: 'heading', name: 'Trending', value: '' }],
    })).toBeUndefined();
    expect(detectBrowserInterstitial({
      url: 'https://example.org/login',
      title: 'Sign in - Example',
      elements: [{ index: 0, role: 'heading', name: 'Sign in', value: '' }],
    })).toBe('login');
    expect(detectBrowserInterstitial({
      url: 'https://example.org/',
      title: 'Before you continue',
      elements: [{ index: 0, role: 'button', name: 'Accept all', value: '' }],
    })).toBe('consent');
    expect(detectBrowserInterstitial({
      url: 'https://example.org/docs',
      title: 'Example',
      elements: [{ index: 0, role: 'heading', name: '404 Page Not Found', value: '' }],
    })).toBe('error');
  });

  it('enforces scroll-area contract in Jev questions and validation, and keeps legacy page-level fallback', async () => {
    const resolveTarget = async () => ({
      provider: 'jev' as const,
      endpoint: 'https://jev.example.test/v1/decide',
      model: 'jev-test',
      token: 'fake-token',
    });

    // 1. Confirmed scroll area targets: root "Page" + inner "Comments" + ordinary link.
    const scrollAreaSnapshot = {
      ...snapshot,
      elements: [
        { index: 0, role: 'scroll area', name: 'Page', value: 'more below' },
        { index: 1, role: 'scroll area', name: 'Comments', value: 'more above' },
        { index: 2, role: 'link', name: 'Nyheder', value: '' },
      ],
    };
    let capturedQuestions: Record<string, { instructions: string; criteria: Record<string, string> }> | undefined;
    const areaFetcher = (answers: Record<string, unknown>): typeof fetch => (async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as {
        questions: Record<string, { instructions: string; criteria: Record<string, string> }>;
      };
      capturedQuestions = body.questions;
      return new Response(JSON.stringify({ answers }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    const okPlanner = createJevBrowserPlanner(resolveTarget, areaFetcher({
      operation: { type: 'choice', choice: 'scroll_down', confidence: 0.92 },
      target_scroll: { type: 'choice', choice: 'element_0', confidence: 0.92 },
      completes_goal: { type: 'noul', noul: 0.95 },
    }));
    let capturedState: Record<string, unknown> | undefined;
    const stateCapturingPlanner = createJevBrowserPlanner(resolveTarget, (async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as {
        state: Record<string, unknown>;
        questions: Record<string, { instructions: string; criteria: Record<string, string> }>;
      };
      capturedState = body.state;
      capturedQuestions = body.questions;
      return new Response(JSON.stringify({
        answers: {
          operation: { type: 'choice', choice: 'scroll_down', confidence: 0.92 },
          target_scroll: { type: 'choice', choice: 'element_0', confidence: 0.92 },
          completes_goal: { type: 'noul', noul: 0.95 },
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch);
    await expect(stateCapturingPlanner.decide({
      goal: 'Scroll down on the page',
      snapshot: scrollAreaSnapshot,
      previousActions: [],
      step: 1,
      navigatedUrl: 'https://www.dr.dk/',
    }, live())).resolves.toEqual({ operation: 'scroll_down', confidence: 0.92, targetIndex: 0, completesGoal: true });
    expect(capturedState?.openedUrl).toBe('https://www.dr.dk/');
    expect(capturedQuestions?.completes_goal).toBeDefined();
    await expect(okPlanner.decide({
      goal: 'Scroll down on the page',
      snapshot: scrollAreaSnapshot,
      previousActions: [],
      step: 1,
    }, live())).resolves.toEqual({ operation: 'scroll_down', confidence: 0.92, targetIndex: 0, completesGoal: true });

    // Multi-step goal returns completesGoal: false; malformed completes_goal returns invalid_answer.
    const multiStepPlanner = createJevBrowserPlanner(resolveTarget, areaFetcher({
      operation: { type: 'choice', choice: 'scroll_down', confidence: 0.92 },
      target_scroll: { type: 'choice', choice: 'element_0', confidence: 0.92 },
      completes_goal: { type: 'noul', noul: 0.05 },
    }));
    await expect(multiStepPlanner.decide({
      goal: 'Scroll down and open Nyheder',
      snapshot: scrollAreaSnapshot,
      previousActions: [],
      step: 1,
    }, live())).resolves.toEqual({ operation: 'scroll_down', confidence: 0.92, targetIndex: 0, completesGoal: false });

    const invalidNoulPlanner = createJevBrowserPlanner(resolveTarget, areaFetcher({
      operation: { type: 'choice', choice: 'scroll_down', confidence: 0.92 },
      target_scroll: { type: 'choice', choice: 'element_0', confidence: 0.92 },
      completes_goal: { type: 'noul', noul: 'yes' },
    }));
    await expect(invalidNoulPlanner.decide({
      goal: 'Scroll down on the page',
      snapshot: scrollAreaSnapshot,
      previousActions: [],
      step: 1,
    }, live())).resolves.toMatchObject({ failure: 'invalid_answer' });

    // Non-scroll target lists must exclude scroll area elements; target_scroll lists scroll areas with hints only.
    expect(capturedQuestions?.target_click?.criteria).not.toHaveProperty('element_0');
    expect(capturedQuestions?.target_click?.criteria).not.toHaveProperty('element_1');
    expect(capturedQuestions?.target_click?.criteria).toHaveProperty('element_2');
    expect(capturedQuestions?.target_type?.criteria).not.toHaveProperty('element_0');
    expect(capturedQuestions?.target_select?.criteria).not.toHaveProperty('element_0');
    expect(capturedQuestions?.target_wait?.criteria).not.toHaveProperty('element_0');
    expect(capturedQuestions?.target_scroll?.criteria.element_0).toContain('Page');
    expect(capturedQuestions?.target_scroll?.criteria.element_0).toContain('more below');
    expect(capturedQuestions?.target_scroll?.criteria.element_1).toContain('Comments');
    expect(capturedQuestions?.target_scroll?.criteria.element_1).toContain('more above');
    expect(capturedQuestions?.target_scroll?.criteria).not.toHaveProperty('element_2');

    // Non-scroll actions on a scroll area are rejected as invalid_answer.
    const badClickPlanner = createJevBrowserPlanner(resolveTarget, areaFetcher({
      operation: { type: 'choice', choice: 'click', confidence: 0.95 },
      target_click: { type: 'choice', choice: 'element_0', confidence: 0.95 },
    }));
    await expect(badClickPlanner.decide({
      goal: 'Click Page',
      snapshot: scrollAreaSnapshot,
      previousActions: [],
      step: 1,
    }, live())).resolves.toMatchObject({ failure: 'invalid_answer' });

    // 2. Legacy snapshot without scroll areas still allows target_scroll "none" without lowering confidence threshold.
    const legacySnapshot = {
      ...snapshot,
      elements: [{ index: 0, role: 'link', name: 'Nyheder', value: '' }],
    };
    const legacyHigh = createJevBrowserPlanner(resolveTarget, areaFetcher({
      operation: { type: 'choice', choice: 'scroll_down', confidence: 0.92 },
      target_scroll: { type: 'choice', choice: 'none', confidence: 0.92 },
    }));
    await expect(legacyHigh.decide({
      goal: 'Scroll down on the page',
      snapshot: legacySnapshot,
      previousActions: [],
      step: 1,
    }, live())).resolves.toEqual({ operation: 'scroll_down', confidence: 0.92 });

    const legacyLow = createJevBrowserPlanner(resolveTarget, areaFetcher({
      operation: { type: 'choice', choice: 'scroll_down', confidence: 0.75 },
      target_scroll: { type: 'choice', choice: 'none', confidence: 0.75 },
    }));
    await expect(legacyLow.decide({
      goal: 'Scroll down on the page',
      snapshot: legacySnapshot,
      previousActions: [],
      step: 1,
    }, live())).resolves.toEqual({ operation: 'scroll_down', confidence: 0.75 });
  });
});

describe('a browser tool call forgets the window and document an earlier PC call proved', () => {
  const agent = { runTask: vi.fn(async () => ({})), runSharedTask: vi.fn(async () => ({})) };
  const tools = createBrowserAgentModule(agent as unknown as BrowserAgent).tools;

  it.each<[string, string, Record<string, unknown>, 'ran' | 'refused', boolean]>([
    ['the internal browser', 'browser_do', { goal: 'Read the page' }, 'ran', false],
    ['the shared tab', 'browser_do_shared', { goal: 'Read the page', mode: 'observe' }, 'ran', true],
    ['a refused browser_do', 'browser_do', { goal: 'Read the page', newTab: true }, 'refused', false],
    ['a refused browser_do_shared', 'browser_do_shared', { goal: 'Read the page' }, 'refused', false],
  ])('%s', async (_case, name, input, end, shared) => {
    const turn: PcTurn = { used: { windowId: '2ed79a11-b638-5283-84d6-a362ee8fc50f', document: { title: 'Notes' } } };
    const request = {
      requireSharedScreenContext: shared,
      ...(shared ? { sharedScreenContext: { screenDescription: 'A page' } } : {}),
      server: { ownerObjectId: 'owner-1' },
    } as unknown as FastifyRequest;
    const call = pcTurn.run(turn, () => windowsTurn.run(
      { ownerId: 'owner-1', clientId: 'client-1', surface: 'desktop' },
      () => tools.find((tool) => tool.name === name)!.execute(input, request, live()) as Promise<unknown>,
    ));
    if (end === 'refused') await refusal(call);
    else await call;
    expect(turn.used).toEqual({});
  });
});

describe('browser automation progress cards do not archive into Voice Chat history (#2563)', () => {
  it('suppresses Browser task cards in saveVoiceWindow while preserving live desktop updates, requested views, and browser receipts', async () => {
    const { voiceWindowTurn } = await import('./chat-blocks.js');
    const { WorkspaceCommandBroker, workspaceCommandTool } = await import('./workspace-commands.js');

    const ownerId = 'owner-browser-voice';
    const broker = new WorkspaceCommandBroker();
    const dispatchedViews: Array<{ viewId?: string; title?: string }> = [];
    let sessionId = '';
    const tab = broker.connect(ownerId, (_event, data) => {
      const command = (data as { command?: { commandId: string; operation: string; viewId?: string; view?: { title?: string } } }).command;
      if (command) {
        dispatchedViews.push({ viewId: command.viewId, title: command.view?.title });
        queueMicrotask(() => {
          broker.acknowledge(ownerId, sessionId, command.commandId, true);
        });
      }
      return true;
    }, false, 'client-1');
    sessionId = tab.sessionId;

    const savedVoiceWindows: Array<{ sourceItemId: string; title: string }> = [];
    const chromeTools: Record<string, unknown> = {
      pc_open: { opened: true, [createdChromeTab]: 'tab_1' },
      pc_browser_tabs: { tabs: [{ id: 'tab_1', title: 'Example', url: 'https://example.com/', focused: true }], nextOffset: null },
      pc_browser_snapshot: {
        ...snapshot,
        tabId: 'tab_1',
        title: 'Example',
        url: 'https://example.com/',
        elements: [{ index: 0, role: 'heading', name: 'Example', value: '' }],
      },
    };
    const appStub = {
      ownerObjectId: ownerId,
      workspaceCommands: broker,
      nowEventHub: { publish: () => {} },
      jarvisTools: { get: (name: string) => (name in chromeTools ? { execute: async () => chromeTools[name] } : undefined), list: () => [] },
      settingsStore: undefined,
      conversationStore: {
        saveVoiceWindow: vi.fn(async (_owner: string, _turnId: string, sourceItemId: string, block: { data: { view: { title: string } } }) => {
          savedVoiceWindows.push({ sourceItemId, title: block.data.view.title });
          return true;
        }),
      },
    };

    const browserReq = {
      headers: {},
      agentPrincipal: { kind: 'agent' },
      principal: { objectId: ownerId },
      server: appStub,
      log: { info: vi.fn(), warn: vi.fn() },
    } as unknown as FastifyRequest;

    const agent = createBrowserAgent(
      { decide: async () => ({ operation: 'done', confidence: 1 }) },
      { generateText: async () => null, verifyCompletion: async () => ({ status: 'complete' }) },
    );

    const outcome = await voiceWindowTurn.run({ app: appStub as never, turnId: '701' }, () =>
      windowsTurn.run({ ownerId, clientId: 'client-1', surface: 'voice' }, async () => {
        const result = await agent.runTask({ goal: 'Open https://example.com and check the heading', url: 'https://example.com' }, browserReq, live());
        // A user-requested view on the same Voice turn still archives normally.
        await workspaceCommandTool.execute(
          {
            commandId: '2ed79a11-b638-5283-84d6-a362ee8fc50e',
            operation: 'create',
            viewId: 'requested-summary',
            view: {
              version: 1,
              title: 'Requested items',
              renderer: 'list',
              source: { id: 'now', status: 'complete', updatedAt: '2026-04-20T08:00:00.000Z' },
              data: { items: [{ title: 'Item A' }] },
            },
          },
          browserReq,
          live(),
        );
        return result;
      }),
    );

    expect(outcome).toMatchObject({
      status: 'completed',
      tabId: 'tab_1',
      result: 'The goal was independently verified in the external browser (Chrome).',
    });
    expect(dispatchedViews.some((v) => v.title === 'Browser task')).toBe(true);
    expect(savedVoiceWindows.map((w) => w.title)).toEqual(['Requested items']);
  });

  it('stops boundedly after repeated unverified done on an unchanged opened page without spinning inspections or extra verify calls (#2563)', async () => {
    const { WorkspaceCommandBroker } = await import('./workspace-commands.js');
    const ownerId = 'owner-1';
    const clientId = '11111111-1111-4111-8111-111111111111';
    const broker = new WorkspaceCommandBroker();
    let openCalls = 0;
    let inspectCalls = 0;
    let verifyCalls = 0;
    let sessionId = '';
    const tab = broker.connect(ownerId, (_event, data) => {
      const command = (data as { command?: { commandId: string; operation: string } }).command;
      if (command) {
        queueMicrotask(() => {
          broker.acknowledge(ownerId, sessionId, command.commandId, true);
        });
      }
      return true;
    }, false, clientId);
    sessionId = tab.sessionId;
    expect(broker.updateSnapshot(ownerId, sessionId, { device: { kind: 'desktop' }, windows: [], contextPanelOpen: false }, clientId)).toBe(true);

    const loadedSnapshot = {
      url: 'https://example.org/',
      title: 'Example Home',
      elements: [{ index: 0, role: 'link', name: 'News', value: '' }],
    };
    broker.windowsBrowser.connect(ownerId, sessionId, (frame) => {
      if (frame.kind === 'open') {
        openCalls += 1;
        setImmediate(() => broker.windowsBrowser.receipt(ownerId, sessionId, frame.id, frame.tabId, true, { tabId: frame.tabId }));
        return true;
      }
      if (frame.kind === 'inspect') {
        inspectCalls += 1;
        const snapshotId = `snap-${inspectCalls}`;
        setImmediate(() => broker.windowsBrowser.receipt(ownerId, sessionId, frame.id, frame.tabId, true, {
          tabId: frame.tabId,
          snapshotId,
          ...loadedSnapshot,
        }));
        return true;
      }
      return false;
    });
    const appStub = {
      ownerObjectId: ownerId,
      workspaceCommands: broker,
      nowEventHub: { publish: () => {} },
      jarvisTools: { get: () => undefined, list: () => [] },
      settingsStore: undefined,
    };

    const browserReq = {
      headers: {},
      agentPrincipal: { kind: 'agent' },
      principal: { objectId: ownerId },
      server: appStub,
      log: { info: vi.fn(), warn: vi.fn() },
    } as unknown as FastifyRequest;

    const agent = createBrowserAgent(
      { decide: async () => ({ operation: 'done', confidence: 1 }) },
      {
        generateText: async () => null,
        verifyCompletion: async () => {
          verifyCalls += 1;
          return { status: 'not_complete' };
        },
      },
    );

    const browserDo = createBrowserAgentModule(agent).tools.find((t) => t.name === 'browser_do')!;
    const outcome = await windowsTurn.run({ ownerId, clientId, surface: 'desktop' }, () =>
      browserDo.execute({ goal: 'Open example.org and check the homepage', url: 'https://example.org/' }, browserReq, live()));

    expect(outcome).toMatchObject({
      status: 'unverified',
      acted: false,
      navigated: true,
      steps: 2,
      observed: { url: 'https://example.org/', title: 'Example Home' },
    });
    expect(outcome.result).toContain('completion could not be independently verified');
    expect(openCalls).toBe(1);
    expect(inspectCalls).toBe(3);
    expect(verifyCalls).toBe(1);
  });
});
