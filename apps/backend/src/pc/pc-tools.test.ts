import { randomUUID } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { createBrowserAgent, createBrowserAgentModule } from '../core/browser-agent.js';
import { DesktopPcChannel, pcDisconnected, pcReplaced, type DesktopPcFrame, type PcCapability } from '../core/desktop-pc.js';
import { withConfirmationTurn } from '../core/owner-interactions.js';
import { ToolFailure, ToolRefusal } from '../core/tool-registry.js';
import { confirmToolCall } from '../core/tool-calls.js';
import { windowsTurn } from '../core/windows-origin.js';
import { FakePc } from '../pi/conformance/groups/pc-fake.testkit.js';
import { pcToolRoutes } from './action-registry.js';
import { createPcModule, PcDispatcher, pcReport, pcTurn, pcUsedWindow, type LegacyPcHost, type PcTurn, type PcWindowUse } from './pc-tools.js';
import { createFoundryScreenVisionModel } from '../vision/foundry-model.js';
import { createJevPcActPlanner, maxGoalLength } from './pc-act.js';
import { PcActionPlan, PcInputLedger, sameControlName } from './input-ledger.js';
import { createPcPointModel, readPoint, type PcPoint, type PcPointModel } from './vision-act.js';

const logger = { info: () => undefined };
const live = () => new AbortController().signal;
const mute = { name: 'media', arguments: { action: 'mute' } } as const;
const openSpotify = { name: 'open_app', arguments: { app: 'Spotify' } } as const;

/** The desktop app on the PC host role: it records the frames it is sent and answers the commands the test tells it to. */
function desktopApp(capabilities: PcCapability[], timeoutMs?: number) {
  const channel = new DesktopPcChannel(timeoutMs);
  const session = randomUUID();
  const frames: DesktopPcFrame[] = [];
  const close = channel.connect('owner', session, (frame) => { frames.push(frame); return true; });
  channel.updateStatus('owner', session, { controlPaused: false, wakeWord: false, capabilities });
  const answer = (reply: Record<string, unknown>) => {
    const sent = frames.findLast((frame) => frame.event === 'pc-command')!.data as { id: string };
    return channel.receipt('owner', session, sent.id, reply);
  };
  return { channel, session, frames, close, answer };
}

async function rejection(promise: Promise<unknown>): Promise<Error> {
  try { await promise; } catch (error) { return error as Error; }
  throw new Error('The command did not fail');
}

const owner = '11111111-2222-4333-8444-555555555555';
const request = { log: logger, agentPrincipal: null, principal: { objectId: owner }, server: { ownerObjectId: owner } } as unknown as FastifyRequest;
const commands = (frames: DesktopPcFrame[]) => frames.flatMap((frame) => frame.event === 'pc-command' ? [frame.data.command] : []);

/** One answer with a window id is how the current app shows that it names windows. */
function nameAWindow(app: ReturnType<typeof desktopApp>) {
  void app.channel.request('active_window', {}, live());
  app.answer({ type: 'result', result: { title: 'Jarvis', windowId: randomUUID() } });
  app.frames.length = 0;
}

describe('who sends each PC action', () => {
  it('has a declared route for every PC tool, so a new one cannot reach Chat\'s agent by default', () => {
    const tools = [
      ...createPcModule({ desktop: new DesktopPcChannel(), pcActPlanner: { decide: async () => null } }).tools,
      ...createBrowserAgentModule(createBrowserAgent({ decide: async () => ({ operation: 'done', confidence: 1 }) })).tools,
    ];
    expect(tools.map(({ name }) => name).sort()).toEqual(Object.keys(pcToolRoutes).sort());
    for (const [name, route] of Object.entries(pcToolRoutes)) {
      if (route.chat === 'whole' || route.live === 'yes') {
        expect(tools.find((tool) => tool.name === name)).toMatchObject({ reflexSafe: true });
      }
    }
  });
});

describe('where a PC command goes', () => {
  it('goes to the desktop app for what it serves, to the older tray app for the rest, and is refused the same way when neither is there', async () => {
    const app = desktopApp(['media']);
    const tray: LegacyPcHost = {
      connected: true, controlPaused: false, registerRoutes: () => undefined, close: async () => undefined,
      execute: vi.fn(async () => ({ opened: true, app: 'Spotify' })),
    };
    const pc = new PcDispatcher({ desktop: app.channel, legacyBridge: () => tray });

    const muted = pc.execute(mute, live(), logger);
    expect(app.frames.at(-1)).toMatchObject({ event: 'pc-command', data: { command: 'media', arguments: { action: 'mute' }, windowIdentity: true, tabIdentity: true } });
    app.answer({ type: 'result', result: { controlled: true, action: 'mute' } });
    expect(await muted).toEqual({ controlled: true, action: 'mute' });
    expect(tray.execute).not.toHaveBeenCalled();

    expect(await pc.execute(openSpotify, live(), logger)).toEqual({ opened: true, app: 'Spotify' });
    expect(pc.readStatus()).toMatchObject({ connected: true, host: 'desktop' });

    app.close();
    const alone = new PcDispatcher({ desktop: app.channel });
    for (const command of [mute, openSpotify]) {
      const refused = await rejection(alone.execute(command, live(), logger));
      expect(refused).toBeInstanceOf(ToolRefusal);
      expect(refused.message).toBe('Jarvis is not open on the PC.');
    }
  });

  it('never hands a request from the Windows app to the older tray app', async () => {
    const client = randomUUID();
    const channel = new DesktopPcChannel();
    const session = randomUUID();
    channel.connect('owner', session, () => true, client);
    const tray: LegacyPcHost = {
      connected: true, controlPaused: false, registerRoutes: () => undefined, close: async () => undefined,
      execute: vi.fn(async () => ({ opened: true, app: 'Spotify' })),
    };
    const pc = new PcDispatcher({ desktop: channel, legacyBridge: () => tray });
    for (const capabilities of [['media'], []] as PcCapability[][]) {
      channel.updateStatus('owner', session, { controlPaused: false, wakeWord: false, capabilities });
      const refused = await rejection(windowsTurn.run({ ownerId: 'owner', clientId: client, surface: 'desktop' },
        () => pc.execute(openSpotify, live(), logger)));
      expect(refused).toBeInstanceOf(ToolRefusal);
      expect(refused.message).toBe('This version of Jarvis on the PC cannot do that yet.');
    }
    expect(tray.execute).not.toHaveBeenCalled();
  });

  it('takes an answer only from the app that was asked, and tells it to stop when time runs out', async () => {
    const app = desktopApp(['media'], 10);
    const pc = new PcDispatcher({ desktop: app.channel });
    const asked = rejection(pc.execute(mute, live(), logger));
    const sent = app.frames.at(-1)!.data as { id: string };
    expect(app.channel.receipt('owner', randomUUID(), sent.id, { type: 'result', result: { controlled: true, action: 'mute' } })).toBe(false);
    const timedOut = await asked;
    expect(timedOut).toBeInstanceOf(ToolFailure);
    expect(timedOut.message).toMatch(/may not have happened/u);
    expect(app.frames.at(-1)).toEqual({ event: 'pc-cancel', data: { id: sent.id } });
    expect(app.answer({ type: 'result', result: { controlled: true, action: 'mute' } })).toBe(false);
  });

  it('passes on a VS Code launch the PC could not verify as that, not as opened or unreadable', async () => {
    const app = desktopApp(['apps']);
    const asked = new PcDispatcher({ desktop: app.channel })
      .execute({ name: 'open_file', arguments: { relativePath: 'jarvis/README.md' } }, live(), logger);
    app.answer({ type: 'result', result: { launched: true, verified: false } });
    expect(await asked).toEqual({ launched: true, verified: false });
  });

  it('refuses a control action up front while control is paused in the app', async () => {
    const app = desktopApp(['media']);
    app.channel.updateStatus('owner', app.session, { controlPaused: true, wakeWord: false, capabilities: ['media'] });
    const refused = await rejection(new PcDispatcher({ desktop: app.channel }).execute(mute, live(), logger));
    expect(refused.message).toMatch(/paused on the PC/u);
    expect(app.frames.filter((frame) => frame.event === 'pc-command')).toEqual([]);
  });
});

describe('a replaced PC host', () => {
  const served = (capabilities: PcCapability[]) => ({ controlPaused: false, wakeWord: false, capabilities, chromeExtensionVersion: '1.0.0' });

  /** A second PC app taking over the host role, recording what it is sent. */
  function replace(channel: DesktopPcChannel, capabilities: PcCapability[]) {
    const session = randomUUID();
    const frames: DesktopPcFrame[] = [];
    channel.connect('owner', session, (frame) => { frames.push(frame); return true; });
    channel.updateStatus('owner', session, served(capabilities));
    return { session, frames };
  }

  it('asks the old host, and only it, to stop what it still owed', async () => {
    const app = desktopApp(['media']);
    const pc = new PcDispatcher({ desktop: app.channel });
    const stop = new AbortController();
    const asked = [0, 1].map(() => rejection(pc.execute(mute, stop.signal, logger)));
    const ids = app.frames.map((frame) => (frame.data as { id: string }).id);
    const newer = replace(app.channel, ['media']);
    app.close();
    stop.abort();
    for (const error of await Promise.all(asked)) expect(error.message).toBe(pcDisconnected);
    expect(app.frames.slice(2)).toEqual(ids.map((id) => ({ event: 'pc-cancel', data: { id } })));
    expect(newer.frames).toEqual([]);
    expect(app.channel.isHost('owner', newer.session)).toBe(true);
    expect(app.channel.receipt('owner', app.session, ids[0]!, { type: 'result', result: { controlled: true, action: 'mute' } })).toBe(false);
  });

  it('keeps the newest host when the old stream fails or a newer one connects during the cancel', async () => {
    const channel = new DesktopPcChannel();
    const session = randomUUID();
    const newest = randomUUID();
    const elsewhere: DesktopPcFrame[] = [];
    const record = (frame: DesktopPcFrame) => { elsewhere.push(frame); return true; };
    let cancels = 0;
    const close = channel.connect('owner', session, (frame) => {
      if (frame.event !== 'pc-cancel') return true;
      cancels += 1;
      if (cancels === 1) channel.connect('owner', newest, record);
      throw new Error('stream gone');
    });
    channel.updateStatus('owner', session, served(['media']));
    const pc = new PcDispatcher({ desktop: channel });
    const asked = [0, 1].map(() => rejection(pc.execute(mute, live(), logger)));
    channel.connect('owner', randomUUID(), record);
    close();
    for (const error of await Promise.all(asked)) expect(error.message).toBe(pcDisconnected);
    expect(cancels).toBe(2);
    expect(elsewhere).toEqual([]);
    expect(channel.isHost('owner', newest)).toBe(true);
  });

  it.each([
    ['another PC', ['apps', 'windows']],
    ['the older tray app', []],
  ] as [string, PcCapability[]][])('sends the rest of an action to neither the new host nor %s', async (_case, capabilities) => {
    const app = desktopApp(['apps', 'windows']);
    const tray: LegacyPcHost = {
      connected: true, controlPaused: false, registerRoutes: () => undefined, close: async () => undefined,
      execute: vi.fn(async () => ({})),
    };
    const pcAct = createPcModule({
      desktop: app.channel, legacyBridge: () => tray,
      pcActPlanner: { decide: async () => ({ operation: 'type', targetIndex: 0, confidence: 1, text: 'milk' }) } as never,
    }).tools.find((tool) => tool.name === 'pc_act')!;
    const acting = rejection(pcAct.execute({ goal: 'Type "milk" into the note' }, request, live()) as Promise<unknown>);
    await vi.waitFor(() => expect(commands(app.frames)).toEqual(['active_window']));
    app.answer({ type: 'result', result: { title: 'Note', windowId: randomUUID() } });
    await vi.waitFor(() => expect(commands(app.frames)).toEqual(['active_window', 'uia_snapshot']));
    app.answer({ type: 'result', result: {
      snapshotId: randomUUID(), application: 'Notepad', elements: [{ index: 0, role: 'edit', name: 'Note' }],
    } });
    const newer = replace(app.channel, capabilities);
    expect((await acting).message).toBe(pcReplaced);
    expect(newer.frames).toEqual([]);
    expect(tray.execute).not.toHaveBeenCalled();
  });

  it('sends a new PC none of a browser task that started on the old one', async () => {
    const app = desktopApp(['apps', 'chrome']);
    app.channel.updateStatus('owner', app.session, served(['apps', 'chrome']));
    const pcTools = createPcModule({ desktop: app.channel }).tools;
    const browserDo = createBrowserAgentModule(createBrowserAgent({ decide: async () => ({ operation: 'done', confidence: 1 }) }))
      .tools.find((tool) => tool.name === 'browser_do')!;
    const browserRequest = {
      ...request, headers: {},
      server: {
        ownerObjectId: owner,
        workspaceCommands: { execute: async () => undefined },
        jarvisTools: { get: (name: string) => pcTools.find((tool) => tool.name === name) },
      },
    } as unknown as FastifyRequest;
    const running = (browserDo.execute({ goal: 'Open the page and check it', url: 'https://example.org/' }, browserRequest, live()) as Promise<unknown>)
      .then((result) => JSON.stringify(result), (error: Error) => error.message);
    await vi.waitFor(() => expect(commands(app.frames)).toEqual(['open_url']));
    app.answer({ type: 'result', result: { opened: true, tab: 'tab_1' } });
    const newer = replace(app.channel, ['apps', 'chrome']);
    expect(await running).toContain(pcReplaced);
    expect(newer.frames).toEqual([]);
  });
});

describe('the wake word listener in the app', () => {
  it('is told when a voice session starts and ends, only while it listens', () => {
    const app = desktopApp(['media']);
    const voice = (type: 'listening' | 'ended') =>
      app.channel.observeActivity({ type, source: 'voice', activityId: 'call-1' } as never);
    voice('listening');
    voice('ended');
    expect(app.frames).toEqual([]);
    app.channel.updateStatus('owner', app.session, { controlPaused: false, wakeWord: true, capabilities: ['media'] });
    voice('listening');
    voice('ended');
    expect(app.frames.map((frame) => frame.data)).toEqual([{ active: false }, { active: true }, { active: false }]);
  });
});

describe('window identity', () => {
  const windowId = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';

  function setup() {
    const app = desktopApp(['apps', 'windows']);
    const tool = createPcModule({ desktop: app.channel }).tools.find((candidate) => candidate.name === 'pc_open')!;
    const open = (input: Record<string, unknown>) =>
      tool.execute(input, { log: logger } as unknown as FastifyRequest, live()) as Promise<unknown>;
    const sent = () => app.frames.at(-1)!.data as { command: string; arguments: Record<string, unknown> };
    return { app, open, sent };
  }

  it('does not call an app opened when Windows left it behind, and returns to it by id', async () => {
    const { app, open, sent } = setup();
    const opening = open({ target: 'app', value: 'Spotify' });
    app.answer({ type: 'result', result: { opened: true, app: 'Spotify', foreground: false, windowId } });
    expect(await opening).toEqual({ launched: true, inFront: false, app: 'Spotify', windowId });

    const returning = open({ target: 'window', value: windowId });
    expect(sent()).toMatchObject({ command: 'focus_window', arguments: { windowId } });
    app.answer({ type: 'result', result: { activated: true, windowId } });
    expect(await returning).toEqual({ activated: true, windowId });

    const byTitle = open({ target: 'window', value: 'Spotify Premium' });
    expect(sent().arguments).toEqual({ title: 'Spotify Premium' });
    app.answer({ type: 'result', result: { activated: true } });
    await byTitle;
  });

  it('reports an app an older PC app only asked Windows to start as unverified', async () => {
    const { app, open } = setup();
    const opening = open({ target: 'app', value: 'Codex' });
    app.answer({ type: 'result', result: { opened: true, app: 'Codex' } });
    expect(await opening).toEqual({ launched: true, verified: false, app: 'Codex' });

    const nameless = open({ target: 'app', value: 'Spotify' });
    app.answer({ type: 'result', result: { opened: true } });
    const receipt = await nameless;
    expect(receipt).toMatchObject({ launched: true, verified: false });
    expect(confirmToolCall('pc_open', 'ok', receipt))
      .toBe('Asked your PC to open it, but I could not confirm that it is showing.');
  });

  it('reads window ids from the PC and rejects malformed ones', async () => {
    const { app } = setup();
    const pc = new PcDispatcher({ desktop: app.channel });
    const reading = pc.execute({ name: 'active_window', arguments: {} }, live(), logger);
    app.answer({ type: 'result', result: { title: 'Notes', windowId } });
    expect(await reading).toEqual({ title: 'Notes', windowId });

    for (const result of [
      { opened: true, app: 'Spotify', windowId: '42' },
      { opened: true, app: 'Spotify', foreground: true },
      { opened: true, windowId },
    ]) {
      const asked = rejection(pc.execute(openSpotify, live(), logger));
      app.answer({ type: 'result', result });
      expect(await asked).toBeInstanceOf(ToolFailure);
    }
  });
});

describe('codex_prompt', () => {
  function setup(planner: { decide: () => Promise<unknown> } = { decide: async () => { throw new Error('unused'); } }) {
    const app = desktopApp(['apps', 'windows']);
    const module = createPcModule({ desktop: app.channel, pcActPlanner: planner as never });
    const tool = (name: string) => module.tools.find((candidate) => candidate.name === name)!;
    return { codex: tool('codex_prompt'), act: tool('pc_act'), app };
  }

  it.each(['MyCodex', 'Codec'])('enters nothing when the PC opened %s instead of Codex, then or later in that request', async (name) => {
    const { codex, act, app } = setup();
    const running = rejection(withConfirmationTurn('301', async () =>
      codex.execute({ prompt: 'Summarise the open pull requests in dan/jarvis' }, request, live())));
    await vi.waitFor(() => expect(commands(app.frames)).toEqual(['open_app']));
    app.answer({ type: 'result', result: { opened: true, app: name, windowId: randomUUID() } });
    expect((await running).message).toBe(`The PC opened "${name}" instead of the Codex desktop app; no prompt was entered.`);
    const typing = rejection(withConfirmationTurn('301', async () =>
      act.execute({ goal: 'Type "hello" into the prompt' }, request, live())));
    expect((await typing).message).toMatch(/nothing was clicked or typed/u);
    expect(commands(app.frames)).toEqual(['open_app']);
  });

  it('refuses a prompt the PC goal rules refuse before it opens Codex', async () => {
    const { codex, app } = setup();
    expect(await rejection(codex.execute({ prompt: 'What are the key goals for 2026?' }, request, live()) as Promise<unknown>)).toBeInstanceOf(ToolRefusal);
    expect(app.frames).toEqual([]);
  });

  it.each([
    ['did not come to the front', { opened: true, app: 'Codex', foreground: false },
      'Jarvis could not confirm that Codex is in front, so no prompt was entered.'],
    ['was opened without naming its window', { opened: true, app: 'Codex' },
      'Jarvis could not confirm that Codex is in front, so no prompt was entered.'],
  ])('enters no prompt when Codex %s', async (_case, result, message) => {
    const { codex, app } = setup();
    nameAWindow(app);
    const running = rejection(codex.execute({ prompt: 'Summarise the open pull requests in dan/jarvis' }, request, live()) as Promise<unknown>);
    await vi.waitFor(() => expect(commands(app.frames)).toEqual(['open_app']));
    app.answer({ type: 'result', result });
    expect((await running).message).toBe(message);
    expect(commands(app.frames)).toEqual(['open_app']);
  });

  it('opens Codex first for a prompt that passes', async () => {
    const { codex, app } = setup();
    const running = rejection(codex.execute({ prompt: 'Summarise the open pull requests in dan/jarvis' }, request, live()) as Promise<unknown>);
    await vi.waitFor(() => expect(commands(app.frames)).toEqual(['open_app']));
    app.close();
    expect(await running).toBeInstanceOf(ToolFailure);
  });

  it.each(['Codex', 'Codex (Beta)', 'OpenAI Codex'])('reads only the verified %s window and stops when another app takes the front', async (name) => {
    const { codex, app } = setup();
    const windowId = randomUUID();
    const running = rejection(codex.execute({ prompt: 'Summarise the open pull requests in dan/jarvis' }, request, live()) as Promise<unknown>);
    await vi.waitFor(() => expect(commands(app.frames)).toEqual(['open_app']));
    app.answer({ type: 'result', result: { opened: true, app: name, windowId } });
    await vi.waitFor(() => expect(commands(app.frames)).toEqual(['open_app', 'uia_snapshot']));
    expect(app.frames.at(-1)).toMatchObject({ data: { arguments: { windowId } } });
    app.answer({ type: 'error', error: 'not_found' });
    expect((await running).message).toBe('Codex is no longer in front, so Jarvis stopped. Check Codex before sending the prompt again.');
  });

  it('rechecks the same Codex window before typing and types nothing once it has left the front', async () => {
    const prompt = 'Summarise the open pull requests in dan/jarvis';
    const { codex, app } = setup({ decide: async () => ({ operation: 'type', targetIndex: 0, confidence: 1, text: prompt }) });
    const windowId = randomUUID();
    const running = rejection(codex.execute({ prompt }, request, live()) as Promise<unknown>);
    await vi.waitFor(() => expect(commands(app.frames)).toEqual(['open_app']));
    app.answer({ type: 'result', result: { opened: true, app: 'Codex', windowId } });
    await vi.waitFor(() => expect(commands(app.frames)).toEqual(['open_app', 'uia_snapshot']));
    app.answer({ type: 'result', result: {
      snapshotId: randomUUID(), application: 'Codex', elements: [{ index: 0, role: 'edit', name: 'Prompt' }],
    } });
    await vi.waitFor(() => expect(commands(app.frames)).toEqual(['open_app', 'uia_snapshot', 'window_capture']));
    expect(app.frames.at(-1)).toMatchObject({ data: { arguments: { windowId } } });
    app.answer({ type: 'error', error: 'not_found' });
    expect((await running).message).toBe('Codex is no longer in front, so Jarvis stopped. Check Codex before sending the prompt again.');
    expect(commands(app.frames)).toEqual(['open_app', 'uia_snapshot', 'window_capture']);
  });
});

describe('follow-on input of the same request', () => {
  const moved = 'Jarvis could not confirm that the window this request opened is in front, so it stopped. Switch to it with pc_open and check it before continuing.';
  const appMoved = (app: string) => `Jarvis could not confirm that the window this request opened is in front, so it stopped. pc_open target window with value "${app}" returns to that same window; check it before continuing.`;
  const lost = 'Jarvis could not confirm that the window this task started in is in front, so it stopped. Check it before continuing.';
  const goal = { goal: 'Type "milk" into the note' };
  const notepad = { target: 'app', value: 'Notepad' };
  const noteField = () => ({ snapshotId: randomUUID(), application: 'Notepad', elements: [{ index: 0, role: 'edit', name: 'Note' }] });

  function setup(locateElements: () => Promise<never[]> = async () => []) {
    const app = desktopApp(['apps', 'windows', 'chrome']);
    const module = createPcModule({
      desktop: app.channel,
      pcActPlanner: { decide: async () => ({ operation: 'type', targetIndex: 0, confidence: 1, text: 'milk' }) } as never,
      pcActVisionModel: { locateElements },
    });
    const run = (turn: string, name: string, input: unknown, signal = live()) => withConfirmationTurn(turn, async () =>
      module.tools.find((tool) => tool.name === name)!.execute(input, request, signal));
    const sent = (count: number) => vi.waitFor(() => expect(commands(app.frames)).toHaveLength(count));
    const open = async (turn: string, input: unknown, reply: Record<string, unknown>) => {
      const count = commands(app.frames).length + 1;
      const opening = run(turn, 'pc_open', input).catch((error: unknown) => error);
      await sent(count);
      app.answer(reply);
      await opening;
    };
    const lastArguments = () => (app.frames.at(-1)!.data as { arguments: unknown }).arguments;
    // After a refused read Jarvis asks what is in front, in case it is Jarvis itself.
    const unrelated = async (count: number) => {
      await sent(count);
      app.answer({ type: 'result', result: { title: 'Mail', windowId: randomUUID() } });
    };
    return { app, run, sent, open, lastArguments, unrelated };
  }

  it('reads the Notepad++ window it opened, and no other name with a plus', async () => {
    const locate = vi.fn(async () => [] as never[]);
    const { app, run, sent, open } = setup(locate);
    const view = (application: string) => ({ ...noteField(), application, elements: [] });
    const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).toString('base64');
    await open('101', { target: 'app', value: 'Notepad++' },
      { type: 'result', result: { opened: true, app: 'Notepad++', windowId: randomUUID() } });

    const looking = rejection(run('101', 'pc_act', goal));
    for (const [count, result] of [
      [2, view('notepad++')],
      [3, view('notepad++')],
      [4, { snapshotId: randomUUID(), application: 'notepad++', width: 1, height: 1, png }],
      [5, view('notepad++')],
    ] as const) {
      await sent(count);
      app.answer({ type: 'result', result });
    }
    expect((await looking).message).toBe('No safe visual controls were found. Please clarify the target or change the window.');
    expect(locate).toHaveBeenCalledOnce();

    const other = rejection(run('101', 'pc_act', goal));
    await sent(6);
    app.answer({ type: 'result', result: view('g++') });
    expect(await other).toBeInstanceOf(ToolFailure);
    expect(commands(app.frames)).toHaveLength(6);
  });

  it('observes only the window pc_open confirmed, so a focus switch before the snapshot stops it', async () => {
    const { app, run, sent, open, lastArguments, unrelated } = setup();
    const windowId = randomUUID();
    await open('101', notepad, { type: 'result', result: { opened: true, app: 'Notepad', windowId } });
    const acting = rejection(run('101', 'pc_act', goal));
    await sent(2);
    expect(lastArguments()).toEqual({ windowId });
    app.answer({ type: 'error', error: 'not_found' });
    await unrelated(3);
    expect((await acting).message).toBe(appMoved('Notepad'));
    expect(commands(app.frames)).toEqual(['open_app', 'uia_snapshot', 'active_window']);
  });

  it('lets pc_open replace the window a follow-up was held to, and reports the new one', async () => {
    const { app, run, sent, open, lastArguments, unrelated } = setup();
    const earlier = { windowId: randomUUID(), document: { title: 'Old' } };
    const held: PcTurn = { target: { ...earlier, carried: true } };
    const used: PcWindowUse = { ...earlier };
    const windowId = randomUUID();
    await pcUsedWindow.run(used, () => pcTurn.run(held, () =>
      open('101', notepad, { type: 'result', result: { opened: true, app: 'Notepad', windowId } })));
    expect(held.target).toEqual({ windowId, apps: ['Notepad'] });
    expect(used).toEqual({ windowId });

    const acting = rejection(pcTurn.run(held, () => run('101', 'pc_act', goal)));
    await sent(2);
    expect(lastArguments()).toEqual({ windowId });
    app.answer({ type: 'error', error: 'not_found' });
    await unrelated(3);
    expect((await acting).message).toBe(appMoved('Notepad'));
  });

  it('rechecks and captures that window, and ends the request once it has left the front', async () => {
    const { app, run, sent, lastArguments } = setup();
    const windowId = randomUUID();
    const open = async (turn: string, count: number) => {
      const opening = run(turn, 'pc_open', { target: 'window', value: 'Notes' });
      await sent(count);
      app.answer({ type: 'result', result: { activated: true, windowId } });
      // A window switch also reads what is in front, to know whether it shows Chrome tabs.
      await sent(count + 1);
      app.answer({ type: 'result', result: { title: 'Notes', windowId } });
      await opening;
    };
    await open('101', 1);
    const typing = rejection(run('101', 'pc_act', goal));
    await sent(3);
    app.answer({ type: 'result', result: noteField() });
    await sent(4);
    expect(lastArguments()).toEqual({ windowId });
    app.answer({ type: 'error', error: 'not_found' });
    expect((await typing).message).toBe(lost);
    // It was read and then gave way, so nothing more is sent for this request.
    await rejection(run('101', 'pc_act', goal));
    expect(commands(app.frames)).toHaveLength(4);

    // A sparse tree takes the picture path, which names the same window.
    await open('102', 5);
    const looking = rejection(run('102', 'pc_act', goal));
    await sent(7);
    app.answer({ type: 'result', result: { ...noteField(), elements: [] } });
    await sent(8);
    app.answer({ type: 'result', result: noteField() });
    await sent(9);
    expect(commands(app.frames).at(-1)).toBe('window_capture');
    expect(lastArguments()).toEqual({ windowId });
    app.answer({ type: 'error', error: 'not_found' });
    expect((await looking).message).toBe(lost);
    expect(commands(app.frames)).not.toContain('uia_act');
  });

  it('refuses input after an open that was not confirmed and named no window', async () => {
    const { app, run, open } = setup();
    const unconfirmed: [string, unknown, Record<string, unknown>][] = [
      ['101', notepad, { type: 'result', result: { opened: true, app: 'Notepad', foreground: false } }],
      ['102', { target: 'folder', value: 'jarvis' }, { type: 'result', result: { launched: true, verified: false } }],
      ['103', { target: 'window', value: 'Notes' }, { type: 'error', error: 'not_found' }],
    ];
    for (const [turn, input, reply] of unconfirmed) {
      await open(turn, input, reply);
      const count = commands(app.frames).length;
      expect((await rejection(run(turn, 'pc_act', goal))).message).toMatch(/nothing was clicked or typed/u);
      expect(commands(app.frames)).toHaveLength(count);
    }
  });

  it.each([
    ['a file', { target: 'file', value: 'jarvis/README.md' }],
    ['a folder', { target: 'folder', value: 'jarvis' }],
  ])('observes only the window that opened %s, not another VS Code window', async (_case, input) => {
    const { app, run, sent, open, lastArguments, unrelated } = setup();
    const windowId = randomUUID();
    await open('101', input, { type: 'result', result: { opened: true, windowId } });
    const acting = rejection(run('101', 'pc_act', goal));
    await sent(2);
    expect(lastArguments()).toEqual({ windowId });
    app.answer({ type: 'error', error: 'not_found' });
    await unrelated(3);
    expect((await acting).message).toBe(moved);
  });

  it.each([
    ['a file', { target: 'file', value: 'jarvis/README.md' }, 'open_file'],
    ['a folder', { target: 'folder', value: 'jarvis' }, 'open_folder'],
  ])('reads and types nothing after %s opens without naming its window on a PC app that names them', async (_case, input, command) => {
    const { app, run, sent, open } = setup();
    await open('101', input, { type: 'result', result: { opened: true } });
    const acting = rejection(run('101', 'pc_act', goal));
    await sent(2);
    app.answer({ type: 'result', result: { title: 'Front', windowId: randomUUID() } });
    expect((await acting).message).toMatch(/nothing was clicked or typed/u);
    expect(commands(app.frames)).toEqual([command, 'active_window']);
  });

  it('refuses input before even reading the foreground when an older open names no tab', async () => {
    const { app, run, open } = setup();
    await open('101', { target: 'url', value: 'https://example.com' }, { type: 'result', result: { opened: true } });
    expect((await rejection(run('101', 'pc_act', goal))).message).toContain('nothing was clicked or typed');
    expect(commands(app.frames)).toEqual(['open_url']);
  });

  it('binds only its own request, and refuses an open that a PC app naming windows did not name', async () => {
    const { app, run, sent, open, lastArguments } = setup();
    await open('101', notepad, { type: 'result', result: { opened: true, app: 'Notepad', windowId: randomUUID() } });
    await open('103', { target: 'app', value: 'Codex' }, { type: 'result', result: { opened: true, app: 'Codex' } });
    await open('104', { target: 'window', value: 'Notes' }, { type: 'result', result: { activated: true } });
    const acting = rejection(run('102', 'pc_act', goal));
    await sent(4);
    app.answer({ type: 'result', result: { title: 'Other' } });
    await sent(5);
    expect(lastArguments()).toEqual({});
    app.answer({ type: 'error', error: 'not_found' });
    expect((await acting).message).toBe('The foreground Windows app or requested control was not found.');
    for (const turn of ['103', '104']) {
      expect((await rejection(run(turn, 'pc_act', goal))).message).toMatch(/nothing was clicked or typed/u);
    }
    expect(commands(app.frames)).toHaveLength(5);
  });

  it('never falls back to the front window for a request whose window it had to forget', async () => {
    const { app, run, sent, open, lastArguments } = setup();
    const forgotten = 'Jarvis no longer knows which window this request opened, so nothing was clicked or typed. Switch to it with pc_open target window first.';
    const reply = () => ({ type: 'result', result: { opened: true, app: 'Notepad', windowId: randomUUID() } });
    await open('101', notepad, reply());
    await open('102', notepad, { type: 'result', result: { opened: true, app: 'Notepad' } });
    for (let turn = 103; turn <= 203; turn += 1) await open(String(turn), notepad, reply());

    for (const turn of ['101', '102']) {
      expect((await rejection(run(turn, 'pc_act', goal))).message).toBe(forgotten);
    }
    expect(commands(app.frames)).toHaveLength(103);

    const standalone = rejection(run('204', 'pc_act', goal));
    await sent(104);
    expect(lastArguments()).toEqual({});
    app.answer({ type: 'error', error: 'not_found' });
    await standalone;
  });

  describe('while an earlier request is still opening', () => {
    const unproven = 'The app or window Dan asked to open just before was not confirmed, so nothing was clicked or typed. If you know which window he meant, switch to it with pc_open target window first; otherwise tell him.';
    const earlier = { windowId: randomUUID(), carried: true } as const;
    /** Another request's open, sent and unanswered, and the turn of input said after it. */
    async function pending(signal = live()) {
      const pc = setup();
      const opener: PcTurn = {};
      const opening = pcTurn.run(opener, () => pc.run('101', 'pc_open', notepad, signal)).catch((error: unknown) => error);
      await pc.sent(1);
      // The first of the earlier requests opened nothing.
      const turn: PcTurn = { target: earlier, after: [Promise.resolve(undefined), Promise.resolve(opener.opening)] };
      return { ...pc, opening, turn };
    }
    const settled = () => new Promise((resolve) => setImmediate(resolve));

    it('holds input until the open proves its window, and only to that window', async () => {
      const { app, run, sent, lastArguments, unrelated, opening, turn } = await pending();
      const typing = rejection(pcTurn.run(turn, () => run('102', 'pc_act', goal)));
      await settled();
      expect(commands(app.frames)).toEqual(['open_app']);

      const windowId = randomUUID();
      app.answer({ type: 'result', result: { opened: true, app: 'Notepad', windowId } });
      await opening;
      await sent(2);
      expect(lastArguments()).toEqual({ windowId });
      app.answer({ type: 'error', error: 'not_found' });
      await unrelated(3);
      expect((await typing).message).toBe(moved);
    });

    it.each(['fails', 'is stopped', 'names no window, as an older app does'])('types nothing when that open %s', async (how) => {
      const stop = new AbortController();
      const { app, run, opening, turn } = await pending(stop.signal);
      const typing = rejection(pcTurn.run(turn, () => run('102', 'pc_act', goal)));
      await settled();
      if (how === 'is stopped') stop.abort();
      else app.answer(how === 'fails' ? { type: 'error', error: 'failed' } : { type: 'result', result: { opened: true, app: 'Notepad' } });
      await opening;

      expect((await typing).message).toBe(unproven);
      expect(commands(app.frames)).toEqual(['open_app']);
      expect(turn.used).toBeUndefined();
    });

    it('gives up its own wait when stopped, and types nothing once the open lands', async () => {
      const { app, run, opening, turn } = await pending();
      const stop = new AbortController();
      const typing = rejection(pcTurn.run(turn, () => run('102', 'pc_act', goal, stop.signal)));
      await settled();
      stop.abort();
      expect((await typing).message).toBe('PC command was cancelled');
      app.answer({ type: 'result', result: { opened: true, app: 'Notepad', windowId: randomUUID() } });
      await opening;
      await settled();

      expect(commands(app.frames)).toEqual(['open_app']);
      expect(turn.used).toBeUndefined();
    });

    it('does not wait once its own request opens or switches to another app', async () => {
      const { app, run, sent, lastArguments, unrelated, turn } = await pending();
      const windowId = randomUUID();
      const retargeting = pcTurn.run(turn, () => run('102', 'pc_open', { target: 'app', value: 'Spotify' }));
      await sent(2);
      app.answer({ type: 'result', result: { opened: true, app: 'Spotify', windowId } });
      await retargeting;
      const typing = rejection(pcTurn.run(turn, () => run('102', 'pc_act', goal)));
      await sent(3);
      expect(lastArguments()).toEqual({ windowId });
      app.answer({ type: 'error', error: 'not_found' });
      await unrelated(4);
      expect((await typing).message).toBe(appMoved('Spotify'));
    });
  });
});

describe('a pc_act run keeps to the window it started in', () => {
  const note = 'Jarvis had already sent typing or a press to the app, so check it before trying again.';
  const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).toString('base64');
  const field = (application = 'Notepad') => ({ snapshotId: randomUUID(), application, elements: [{ index: 0, role: 'edit', name: 'Note' }] });
  const capture = () => ({ snapshotId: randomUUID(), application: 'Notepad', width: 1, height: 1, png });

  function start(named = false) {
    const app = desktopApp(['windows', 'chrome']);
    if (named) nameAWindow(app);
    const steps = [
      { operation: 'click', confidence: 1, targetIndex: 0 },
      { operation: 'type', confidence: 1, targetIndex: 0, text: 'milk' },
    ];
    const { tools } = createPcModule({ desktop: app.channel, pcActPlanner: { decide: async () => steps.shift() } as never });
    const stop = new AbortController();
    const run = () => tools.find((entry) => entry.name === 'pc_act')!
      .execute({ goal: 'Click the note and type "milk"' }, request, stop.signal) as Promise<unknown>;
    const acting = rejection(withConfirmationTurn('301', run));
    let count = 0;
    const sent = async (command: string) => {
      count += 1;
      await vi.waitFor(() => expect(commands(app.frames)).toHaveLength(count));
      expect(commands(app.frames).at(-1)).toBe(command);
      return (app.frames.at(-1)!.data as { arguments: unknown }).arguments;
    };
    const reply = async (command: string, result: Record<string, unknown>) => {
      const args = await sent(command);
      app.answer({ type: 'result', result });
      return args;
    };
    const inputs = () => commands(app.frames).filter((command) => command === 'uia_act');
    return { app, stop, acting, sent, reply, inputs };
  }

  it('enters nothing in another window that takes the front between two steps', async () => {
    const { app, acting, sent, reply, inputs } = start();
    const windowId = randomUUID();
    await reply('active_window', { title: 'Notes', windowId });
    expect(await reply('uia_snapshot', field())).toEqual({ windowId });
    expect(await reply('window_capture', capture())).toEqual({ windowId });
    await reply('uia_act', { acted: true, action: 'click' });
    expect(await sent('uia_snapshot')).toEqual({ windowId });
    app.answer({ type: 'error', error: 'not_found' });
    expect(await acting).toMatchObject({
      outcomeUnknown: true,
      message: `Jarvis could not confirm that the window this task started in is in front, so it stopped. Check it before continuing. ${note}`,
    });
    expect(inputs()).toHaveLength(1);
  });

  it('types nothing into another Chrome tab than the one it started on', async () => {
    const { acting, reply, inputs } = start();
    const windowId = randomUUID();
    const tabs = (id: string) => ({
      tabs: [{ id, title: 'Notes', url: 'https://example.com/', focused: true }], nextOffset: null,
    });
    await reply('active_window', { title: 'Notes', windowId });
    await reply('uia_snapshot', field('chrome'));
    await reply('browser_tabs', tabs('tab-1'));
    await reply('uia_snapshot', field('chrome'));
    await reply('browser_tabs', tabs('tab-1'));
    await reply('active_window', { title: 'Notes', windowId });
    await reply('browser_tabs', tabs('tab-1'));
    await reply('window_capture', { ...capture(), application: 'chrome' });
    await reply('browser_tabs', tabs('tab-2'));
    expect(await acting).toMatchObject({ message: expect.stringContaining('no longer showing') });
    expect(inputs()).toEqual([]);
  });

  it('types nothing into the window in front when a follow-up is held to another one', async () => {
    const carried = randomUUID();
    const { acting, sent, reply, app, inputs } = pcTurn.run({ target: { windowId: carried, carried: true } }, () => start(true));
    expect(await sent('uia_snapshot')).toEqual({ windowId: carried });
    app.answer({ type: 'error', error: 'not_found' });
    // Dan may have moved there himself, so the run looks, but the click its decision picks is not sent.
    await reply('active_window', { title: 'Sheet', windowId: randomUUID() });
    await reply('uia_snapshot', field());

    const refused = await acting;
    expect(refused.message).toContain('could not confirm that the window it last used for Dan is in front');
    expect(refused).not.toHaveProperty('outcomeUnknown', true);
    expect(inputs()).toEqual([]);
  });

  it.each([
    ['the same app', 'Notepad', ['window_capture'], 'did not identify the window'],
    ['another app', 'Calculator', [], 'application changed'],
  ])('sends one input only when the PC names no window, then shows %s', async (_case, application, recheck, message) => {
    const { acting, reply, inputs } = start(true);
    await reply('active_window', { title: 'Notes' });
    await reply('uia_snapshot', field());
    await reply('window_capture', capture());
    await reply('uia_act', { acted: true, action: 'click' });
    await reply('uia_snapshot', field(application));
    for (const command of recheck) await reply(command, capture());
    expect(await acting).toMatchObject({ outcomeUnknown: true, message: expect.stringContaining(message) });
    expect(inputs()).toHaveLength(1);
  });

  /** A PC that answers from what is in front now, for runs where the order of reads does not matter. */
  function scripted(...operations: ('click' | 'type' | 'scroll_down' | 'wait' | 'done')[]) {
    const front = {
      application: 'Notepad', windowId: undefined as string | undefined, tabs: ['tab-1'],
      title: 'Notes', url: 'https://example.com/', unreadable: false, bindsReads: false, holdsFocus: false, refusesFocus: false,
      // The tab an open receipt names; unset, the PC app is one that names none.
      tab: undefined as string | undefined,
      // Chrome had shown no window when the page was opened; or an app open left it in the background.
      noWindow: false, background: false,
      // How the PC refuses a switch asked from the Jarvis window.
      fromRefusal: undefined as 'taken' | 'not_allowed' | undefined,
      // Runs as an input reaches the PC, which then refuses it as stale, as the real host does once the window changed.
      staleInput: undefined as (() => void) | undefined,
    };
    const after: { snapshot?: () => void; input?: () => void; wait?: () => void; decide?: () => void; focus?: () => void } = {};
    const lateReceipts: (() => void)[] = [];
    const planned: string[] = [];
    const commands: string[] = [];
    const focused: unknown[] = [];
    let inputs = 0;
    const channel = new DesktopPcChannel();
    const session = randomUUID();
    const answer = (command: string, args: { offset?: number; action?: string; windowId?: string }): Record<string, unknown> => {
      commands.push(command);
      const offset = args.offset ?? 0;
      if (command === 'active_window') {
        return { title: front.title, ...(front.windowId ? { windowId: front.windowId } : {}) };
      }
      if (command === 'browser_tabs') {
        return {
          tabs: [{ id: front.tabs[offset], title: 'Notes', url: front.url, focused: true }],
          nextOffset: offset + 1 < front.tabs.length ? offset + 1 : null,
        };
      }
      if (command === 'media') return { controlled: true, action: 'mute' };
      const named = front.tab ? { tab: front.tab } : {};
      if (command === 'focus_window') {
        focused.push(args);
        if (!('from' in args && front.fromRefusal)) after.focus?.();
        return { activated: true, windowId: args.windowId ?? front.windowId, ...named };
      }
      if (command === 'open_app') {
        const app = front.application === 'chrome' ? 'Google Chrome' : 'Codex';
        return { opened: true, app, windowId: front.windowId, ...named, ...(front.background ? { foreground: false } : {}) };
      }
      if (command === 'open_url') {
        return { opened: true, ...(front.tab ? { ...named, ...(front.noWindow ? {} : { windowId: front.windowId }) } : {}) };
      }
      if (command === 'window_capture') return { ...capture(), application: front.application };
      if (command === 'uia_snapshot') {
        const snapshot = {
          ...field(front.application), elements: [{ index: 0, role: 'edit', name: `Note on ${front.tabs[0]}` }],
        };
        after.snapshot?.();
        return snapshot;
      }
      inputs += 1;
      after.input?.();
      return { acted: true, action: args.action ?? 'click' };
    };
    channel.connect('owner', session, (frame) => {
      if (frame.event !== 'pc-command') return true;
      const { id, command, arguments: args } = frame.data as {
        id: string; command: string; arguments: { offset?: number; action?: string; windowId?: string };
      };
      const send = () => {
        if (command === 'uia_act' && front.staleInput) {
          front.staleInput();
          channel.receipt('owner', session, id, { type: 'error', error: 'stale' });
          return;
        }
        const result = answer(command, args);
        // Opt in: as the real host does, refuse a read bound to a window that is not in front.
        const elsewhere = front.bindsReads && !!args.windowId && args.windowId !== front.windowId;
        const hidden = command === 'uia_snapshot' && (front.unreadable || elsewhere);
        const refused = command !== 'focus_window' ? undefined
          : front.refusesFocus ? 'not_found' : 'from' in args ? front.fromRefusal : undefined;
        channel.receipt('owner', session, id,
          hidden || refused
            ? { type: 'error', error: refused ?? 'not_found' }
            : { type: 'result', result });
      };
      if (front.holdsFocus && command === 'focus_window') lateReceipts.push(send);
      else queueMicrotask(send);
      return true;
    });
    channel.updateStatus('owner', session, { controlPaused: false, wakeWord: false, capabilities: ['apps', 'media', 'windows', 'chrome'] });
    const decide = async ({ snapshot }: { snapshot: { elements: { name: string }[] } }) => {
      planned.push(snapshot.elements[0]!.name);
      const operation = operations.shift();
      if (operation === 'wait') after.wait?.();
      after.decide?.();
      return {
        operation, confidence: 1,
        ...(operation === 'click' || operation === 'type' || operation === 'scroll_down' ? { targetIndex: 0 } : {}),
        ...(operation === 'type' ? { text: 'hello' } : {}),
      };
    };
    const { tools } = createPcModule({ desktop: channel, pcActPlanner: { decide } as never });
    const call = (name: string, input: unknown = {}, signal = live(), turnId = '301') => withConfirmationTurn(turnId, () =>
      tools.find((entry) => entry.name === name)!.execute(input, request, signal) as Promise<unknown>);
    const run = () => call('pc_act', { goal: 'Click the note' });
    const named = async () => {
      const current = front.windowId;
      front.windowId = randomUUID();
      await channel.request('active_window', {}, live());
      front.windowId = current;
    };
    return { front, after, lateReceipts, planned, commands, focused, named, run, call, channel, session, inputs: () => inputs };
  }

  describe('while Dan is typing in Jarvis', () => {
    /** A window this request opened, after which the Jarvis window is back in front. */
    async function openedBehindJarvis(...operations: Parameters<typeof scripted>) {
      const pc = scripted(...operations);
      const [target, jarvis] = [randomUUID(), randomUUID()];
      Object.assign(pc.front, { windowId: target, bindsReads: true });
      await pc.named();
      const turn: PcTurn = {};
      const use = (name: string, input: unknown) => pcTurn.run(turn, () => pc.call(name, input));
      await use('pc_open', { target: 'app', value: 'Codex' });
      const show = (title: string, application: string, windowId = jarvis) =>
        Object.assign(pc.front, { title, application, windowId });
      show('Jarvis', 'Jarvis');
      pc.after.focus = () => { show('Notes', 'Notepad', target); };
      const act = () => use('pc_act', { goal: 'Click the note' });
      return { pc, target, jarvis, show, act, use };
    }

    it.each(['Jarvis', 'Jarvis Widget', 'Jarvis — Windows widget'])(
      'raises the window this request opened from "%s" and clicks there', async (title) => {
        const { pc, target, jarvis, show, act } = await openedBehindJarvis('click', 'done');
        show(title, 'Jarvis');

        expect(await act()).toMatchObject({ status: 'completed' });

        expect(pc.focused).toEqual([{ windowId: target, from: jarvis }]);
        expect(pc.inputs()).toBe(1);
      });

    it('takes nothing back once Dan has moved on from Jarvis', async () => {
      const { pc, show, act } = await openedBehindJarvis('click', 'done');
      show('Jarvis', 'Jarvis');
      pc.front.fromRefusal = 'taken';

      expect((await rejection(act())).message).toContain('moved to another window');

      expect(pc.inputs()).toBe(0);
    });

    it('raises the window on a PC app that cannot say where it was asked from', async () => {
      const { pc, target, jarvis, show, act } = await openedBehindJarvis('click', 'done');
      show('Jarvis', 'Jarvis');
      pc.front.fromRefusal = 'not_allowed';

      expect(await act()).toMatchObject({ status: 'completed' });

      expect(pc.focused).toEqual([{ windowId: target, from: jarvis }, { windowId: target }]);
      expect(pc.inputs()).toBe(1);
    });

    it.each([
      ['another app', 'Calculator', 'calculator'],
      ['a folder named Jarvis', 'Jarvis', 'explorer'],
      ['Jarvis opened as a web page', 'Jarvis - Google Chrome', 'chrome'],
    ])('takes nothing from %s', async (_case, title, application) => {
      const { pc, show, act } = await openedBehindJarvis('click', 'done');
      show(title, application);

      expect((await rejection(act())).message).toContain('could not confirm');

      expect(pc.focused).toEqual([]);
      expect(pc.inputs()).toBe(0);
    });

    it.each<[string, (pc: ReturnType<typeof scripted>, show: (title: string, application: string, windowId: string) => void) => void]>([
      ['the window has closed', (pc) => { pc.front.refusesFocus = true; }],
      ['another window wins the race', (pc, show) => { pc.after.focus = () => { show('Mail', 'mail', randomUUID()); }; }],
    ])('types nothing when %s', async (_case, spoil) => {
      const { pc, target, jarvis, show, act } = await openedBehindJarvis('click', 'done');
      spoil(pc, show);

      const refused = await rejection(act());

      expect(refused.message).toContain('could not confirm');
      expect(refused).not.toHaveProperty('outcomeUnknown', true);
      expect(pc.focused).toEqual([{ windowId: target, from: jarvis }]);
      expect(pc.inputs()).toBe(0);
    });

    it('never takes the window back after input, in this run or a later one', async () => {
      const { pc, target, show, act } = await openedBehindJarvis('click', 'click', 'click', 'done');
      show('Notes', 'Notepad', target);
      pc.after.input = () => { show('Jarvis', 'Jarvis'); };

      expect(await rejection(act())).toMatchObject({ outcomeUnknown: true });
      await rejection(act());

      expect(pc.focused).toEqual([]);
      expect(pc.inputs()).toBe(1);
    });

    it('works in Jarvis when the request named it', async () => {
      const { pc, jarvis, show, act, use } = await openedBehindJarvis('click', 'done');
      pc.after.focus = () => { show('Jarvis', 'Jarvis'); };
      await use('pc_open', { target: 'window', value: jarvis });

      expect(await act()).toMatchObject({ status: 'completed' });

      expect(pc.focused).toEqual([{ windowId: jarvis }]);
      expect(pc.inputs()).toBe(1);
    });

    it.each<[string, PcTurn]>([
      ['no window was named', {}],
      ['the window is only carried from an earlier request', { target: { windowId: randomUUID(), carried: true } }],
    ])('neither raises a window nor uses Jarvis when %s', async (_case, turn) => {
      const pc = scripted('click', 'done');
      Object.assign(pc.front, { title: 'Jarvis', application: 'Jarvis', windowId: randomUUID(), bindsReads: true });
      await pc.named();

      const refused = await rejection(pcTurn.run(turn, () => pc.run()));

      expect(refused.message).toContain('Jarvis itself is the window in front');
      expect(pc.focused).toEqual([]);
      expect(pc.inputs()).toBe(0);
    });

    it('leaves focus alone on a PC app that cannot switch windows', async () => {
      const { pc, act } = await openedBehindJarvis('click', 'done');
      pc.channel.updateStatus('owner', pc.session, { controlPaused: false, wakeWord: false, capabilities: ['windows'] });

      expect((await rejection(act())).message).toContain('could not confirm');

      expect(pc.focused).toEqual([]);
      expect(pc.inputs()).toBe(0);
    });
  });

  it('brings no window back after another one took a run whose press the PC refused as stale', async () => {
    const pc = scripted('click', 'done');
    const target = randomUUID();
    Object.assign(pc.front, { windowId: target, bindsReads: true });
    await pc.named();
    pc.front.staleInput = () => { pc.front.windowId = randomUUID(); };

    await rejection(pc.run());
    await rejection(pc.call('pc_open', { target: 'window', value: target }));

    expect(pc.focused).toEqual([]);
    expect(pc.inputs()).toBe(0);
  });

  it.each<[string, Partial<ReturnType<typeof scripted>['front']>, PcWindowUse['document']]>([
    ['an app document', { title: '*Shopping' }, { title: 'Shopping' }],
    ['the one Chrome tab in front', { application: 'chrome' }, { tabId: 'tab-1', url: 'https://example.com/' }],
    ['a Chrome tab it cannot tell apart', { application: 'chrome', tabs: ['tab-1', 'tab-2'] }, undefined],
    ['a window without an id', { windowId: undefined }, undefined],
  ])('records what an observation proves: %s', async (_case, shown, document) => {
    const pc = scripted();
    const windowId = randomUUID();
    Object.assign(pc.front, { windowId }, shown);
    const turn: PcTurn = {};

    await pcTurn.run(turn, () => pc.call('pc_active_window'));
    expect(turn.used).toEqual(document ? { windowId, document } : {});
  });

  it('keeps only what the latest PC call of the turn proves', async () => {
    const pc = scripted('click', 'done');
    const notes = randomUUID();
    pc.front.windowId = notes;
    await pc.named();
    const turn: PcTurn = {};
    const use = (name: string, input?: unknown) => pcTurn.run(turn, () => pc.call(name, input));

    await use('pc_act', { goal: 'Click the note' });
    expect(turn.used).toEqual({ windowId: notes, document: { title: 'Notes' } });

    const calculator = randomUUID();
    Object.assign(pc.front, { application: 'Calculator', title: 'Calculator', windowId: calculator });
    await use('pc_active_window');
    // Looking does not move the turn off the window it typed in.
    expect(turn.used).toEqual({ windowId: notes, document: { title: 'Notes' } });

    await use('pc_open', { target: 'window', value: 'Calculator' });
    expect(turn.used).toEqual({ windowId: calculator });

    await use('pc_media', { action: 'mute' });
    expect(turn.used).toEqual({});
    expect(pc.inputs()).toBe(1);
  });

  it('keeps the later call when an earlier PC call finishes after it', async () => {
    const pc = scripted('click', 'done');
    pc.front.windowId = randomUUID();
    await pc.named();
    const turn: PcTurn = {};

    await pcTurn.run(turn, () => Promise.all([
      pc.call('pc_act', { goal: 'Click the note' }), pc.call('pc_media', { action: 'mute' }),
    ]));
    expect(turn.used).toEqual({});
  });

  it('forgets what the turn was on when the PC is offline', async () => {
    const media = createPcModule({ desktop: new DesktopPcChannel() }).tools.find((entry) => entry.name === 'pc_media')!;
    const turn: PcTurn = { used: { windowId: randomUUID() } };

    await rejection(pcTurn.run(turn, () => media.execute({ action: 'mute' }, request, live()) as Promise<unknown>));
    expect(turn.used).toEqual({});
  });

  it.each([
    ['its own dialog', false, { title: 'Save as' }],
    ['another app', true, { unverified: true }],
  ])('takes a title in front after a run only while the window can still be read: %s', async (_case, unreadable, document) => {
    const pc = scripted('click', 'done');
    const windowId = randomUUID();
    pc.front.windowId = windowId;
    await pc.named();
    pc.after.decide = () => {
      if (pc.planned.length === 2) Object.assign(pc.front, { windowId: randomUUID(), title: 'Save as', unreadable });
    };
    const turn: PcTurn = {};

    await pcTurn.run(turn, pc.run);
    expect(turn.used).toEqual({ windowId, document });
  });

  it.each<[string, ('type' | 'click' | 'done')[], boolean]>([
    ['the prompt was sent', ['type', 'click', 'done'], true],
    ['it was only typed', ['type', 'done'], false],
  ])('records the Codex window it is held to when %s', async (_case, operations, sent) => {
    const pc = scripted(...operations);
    const windowId = randomUUID();
    Object.assign(pc.front, { application: 'Codex', title: 'Codex', windowId });
    await pc.named();
    const turn: PcTurn = {};
    const prompting = pcTurn.run(turn, () => pc.call('codex_prompt', { prompt: 'hello' }));

    if (sent) await prompting;
    else await rejection(prompting);
    expect(turn.used).toEqual(sent ? { windowId, document: { title: 'Codex' } } : { windowId });
  });

  /** A follow-up held to tab A, while tab B of the same Chrome window is in front. */
  const heldToTabA = async (...operations: Parameters<typeof scripted>) => {
    const pc = scripted(...(operations.length ? operations : ['click', 'done', 'click', 'done'] as const));
    const windowId = randomUUID();
    Object.assign(pc.front, { application: 'chrome', windowId });
    await pc.named();
    const held = { windowId, document: { tabId: 'tab-1', url: 'https://example.com/' } };
    pc.front.tabs = ['tab-2'];
    const turn: PcTurn = { target: { ...held, carried: true } };
    const use = (name: string, input?: unknown, signal?: AbortSignal) => pcTurn.run(turn, () => pc.call(name, input, signal));
    const act = () => use('pc_act', { goal: 'Click the note' });
    return { pc, windowId, held, turn, use, act };
  };

  it('stays on the held tab through refusals and looking, and types again once it is back', async () => {
    const { pc, held, turn, use, act } = await heldToTabA();

    for (let attempt = 0; attempt < 2; attempt += 1) {
      expect((await rejection(act())).message).toContain('another tab or document');
      expect(turn.used).toEqual(held);
      await use('pc_active_window');
      expect(turn.used).toEqual(held);
    }
    expect(pc.inputs()).toBe(0);

    pc.front.tabs = ['tab-1'];
    expect(await act()).toMatchObject({ status: 'completed' });
    expect(turn.used).toEqual(held);
    expect(pc.inputs()).toBe(1);
  });

  /** A turn that only opened a Chrome window showing tab 1, and a follow-up held to what that turn left. */
  const openedChrome = async (
    target: 'window' | 'app' | 'url', shown: { tabs?: string[]; tab?: string } = {},
    ...operations: Parameters<typeof scripted>
  ) => {
    const pc = scripted(...(operations.length ? operations : ['type', 'done'] as const));
    const windowId = randomUUID();
    Object.assign(pc.front, { application: 'chrome', windowId, title: 'Notes - Google Chrome' }, shown);
    await pc.named();
    const turn: PcTurn = {};
    const value = { app: 'Google Chrome', window: 'Notes', url: 'https://example.com/' }[target];
    const opened = await pcTurn.run(turn, () => pc.call('pc_open', { target, value }));
    const followUp: PcTurn = { target: { ...turn.used!, windowId, carried: true } };
    const type = () => pcTurn.run(followUp, () => pc.call('pc_act', { goal: 'Type "hello"' }));
    return { pc, windowId, turn, type, opened };
  };

  it.each(['window', 'app'] as const)(
    'types nothing into a tab Dan switched to after a Chrome %s open', async (target) => {
      const { pc, windowId, turn, type } = await openedChrome(target);
      pc.front.tabs = ['tab-2'];
      pc.front.title = 'Mail draft - Google Chrome';

      expect((await rejection(type())).message).toContain('another tab or document');
      expect(pc.inputs()).toBe(0);
      expect(turn.used).toEqual({ windowId, document: { tabId: 'tab-1', url: 'https://example.com/' } });
    });

  it('keeps PI\'s own words for input outside Chrome, which no Chrome account tells', async () => {
    const pc = scripted('type', 'done');
    await pc.named();
    const turn: PcTurn = {};
    await pcTurn.run(turn, () => pc.call('pc_act', { goal: 'Type "hello"' }));
    expect(turn.elsewhere).toBe(true);
  });

  it('types in a follow-up while the opened tab is still showing', async () => {
    const { pc, type } = await openedChrome('window');

    expect(await type()).toMatchObject({ status: 'completed' });
    expect(pc.inputs()).toBe(1);
  });

  // An older app names no tab, and two tabs carry the title.
  it('types nothing in a follow-up when the opened tab cannot be told apart', async () => {
    const { pc, windowId, turn, type } = await openedChrome('window', { tabs: ['tab-1', 'tab-2'] }, 'type');
    expect(turn.used).toEqual({ windowId, document: { unverified: true } });

    expect((await rejection(type())).message).toContain('another tab or document');
    expect(pc.inputs()).toBe(0);
  });

  // Both tabs have the same title and address, so only the id the receipt named tells them apart.
  it.each(['url', 'window', 'app'] as const)(
    'holds a Chrome %s open to the tab it named, without looking it up', async (target) => {
      const { pc, windowId, turn, type, opened } = await openedChrome(target, { tab: 'tab-1' });
      expect(turn.used).toEqual({ windowId, document: { tabId: 'tab-1' } });
      expect(opened).not.toHaveProperty('tab');
      expect(pc.commands).toEqual(['active_window', expect.stringMatching(/^(?:open_url|open_app|focus_window)$/u)]);

      pc.front.tabs = ['tab-2'];
      expect((await rejection(type())).message).toContain('another tab or document');
      expect(pc.inputs()).toBe(0);
    });

  it('types into the named tab in the same request and a follow-up, through a redirect', async () => {
    const pc = scripted('type', 'done', 'type', 'done');
    const windowId = randomUUID();
    Object.assign(pc.front, { application: 'chrome', windowId, tab: 'tab-1' });
    await pc.named();
    const turn: PcTurn = {};
    await pcTurn.run(turn, async () => {
      await pc.call('pc_open', { target: 'url', value: 'https://example.com/' });
      pc.front.url = 'https://example.com/signed-in';
      expect(await pc.call('pc_act', { goal: 'Type "hello"' })).toMatchObject({ status: 'completed' });
    });
    const document = { tabId: 'tab-1', url: 'https://example.com/signed-in' };
    expect(turn.used).toEqual({ windowId, document });

    const followUp: PcTurn = { target: { windowId, document, carried: true } };
    expect(await pcTurn.run(followUp, () => pc.call('pc_act', { goal: 'Type "hello"' }, live(), '302')))
      .toMatchObject({ status: 'completed' });
    expect(pc.inputs()).toBe(2);
  });

  it('types nothing in the same request once Dan switches tab after the open', async () => {
    const pc = scripted('type');
    Object.assign(pc.front, { application: 'chrome', windowId: randomUUID(), tab: 'tab-1' });
    await pc.named();

    await pcTurn.run({}, async () => {
      await pc.call('pc_open', { target: 'url', value: 'https://example.com/' });
      pc.front.tabs = ['tab-2'];
      expect((await rejection(pc.call('pc_act', { goal: 'Type "hello"' }))).message).toContain('another tab or document');
    });
    expect(pc.inputs()).toBe(0);
  });

  it('types nothing after a page the PC could not name, in the same request or a follow-up', async () => {
    const pc = scripted('type', 'type');
    const windowId = randomUUID();
    Object.assign(pc.front, { application: 'chrome', windowId, tab: 'unknown' });
    await pc.named();
    const turn: PcTurn = {};
    await pcTurn.run(turn, async () => {
      await pc.call('pc_open', { target: 'url', value: 'https://example.com/' });
      expect((await rejection(pc.call('pc_act', { goal: 'Type "hello"' }))).message).toContain('not confirmed in front');
    });
    expect(turn.used).toEqual({ windowId, document: { unverified: true } });

    const followUp: PcTurn = { target: { ...turn.used!, windowId, carried: true } };
    await rejection(pcTurn.run(followUp, () => pc.call('pc_act', { goal: 'Type "hello"' })));
    expect(pc.inputs()).toBe(0);
  });

  // No window yet: the PC app has shown none this session either.
  it('types only into the opened tab when Chrome showed no window in time, through a redirect', async () => {
    const pc = scripted('type', 'done');
    Object.assign(pc.front, { application: 'chrome', tab: 'tab-1', noWindow: true });
    const turn: PcTurn = {};
    const used: PcWindowUse = { windowId: randomUUID() };
    await pcTurn.run(turn, async () => {
      await pcUsedWindow.run(used, () => pc.call('pc_open', { target: 'url', value: 'https://example.com/' }));
      expect(used).toEqual({ document: { tabId: 'tab-1' } });
      const windowId = randomUUID();
      // Dan's own window comes to the front before Chrome's does.
      Object.assign(pc.front, { application: 'Notepad', windowId });
      await rejection(pc.call('pc_act', { goal: 'Type "hello"' }));
      Object.assign(pc.front, { application: 'chrome', windowId: randomUUID(), tabs: ['tab-2'] });
      expect((await rejection(pc.call('pc_act', { goal: 'Type "hello"' }))).message).toContain('another tab or document');
      expect(pc.inputs()).toBe(0);
      expect(turn.used).toEqual({ document: { tabId: 'tab-1' } });

      Object.assign(pc.front, { tabs: ['tab-1'], url: 'https://example.com/signed-in' });
      await pc.call('pc_active_window');
      expect(turn.used).toEqual({ document: { tabId: 'tab-1' } });
      expect(await pc.call('pc_act', { goal: 'Type "hello"' })).toMatchObject({ status: 'completed' });
    });
    expect(pc.inputs()).toBe(1);
    expect(turn.used).toEqual(
      { windowId: pc.front.windowId, document: { tabId: 'tab-1', url: 'https://example.com/signed-in' } });
  });

  // An extension Chrome has not reloaded opens the page once and names no tab.
  it.each([false, true])(
    'types nothing after an unnamed page until Dan has it switched to (no window yet: %s)', async (noWindow) => {
      // The first 'type' is the follow-up's: planned, then refused.
      const pc = scripted('type', 'type', 'done', 'type', 'done');
      Object.assign(pc.front, { application: 'chrome', windowId: randomUUID(), tab: 'unknown', noWindow });
      await pc.named();
      const turn: PcTurn = {};
      await pcTurn.run(turn, async () => {
        await pc.call('pc_open', { target: 'url', value: 'https://example.com/' });
        pc.front.tabs = ['tab-2'];
        await rejection(pc.call('pc_act', { goal: 'Type "hello"' }));
      });
      expect(turn.used).toEqual(
        { ...(noWindow ? {} : { windowId: pc.front.windowId }), document: { unverified: true } });

      const followUp: PcTurn = { target: { document: turn.used!.document!, carried: true } };
      await rejection(pcTurn.run(followUp, () => pc.call('pc_act', { goal: 'Type "hello"' })));
      expect(pc.inputs()).toBe(0);

      // A new command types wherever Dan is, and naming the window again lifts the hold.
      await pc.call('pc_act', { goal: 'Type "hello"' }, live(), '302');
      expect(pc.inputs()).toBe(1);
      pc.front.tab = 'tab-2';
      await pcTurn.run(turn, async () => {
        await pc.call('pc_open', { target: 'window', value: 'Notes' });
        expect(await pc.call('pc_act', { goal: 'Type "hello"' })).toMatchObject({ status: 'completed' });
      });
      expect(pc.inputs()).toBe(2);
    });

  it('types nothing into a Chrome left in the background, in the same request or a follow-up', async () => {
    const pc = scripted('type', 'type');
    const windowId = randomUUID();
    Object.assign(pc.front, { application: 'chrome', windowId, tab: 'unknown', background: true });
    await pc.named();
    const turn: PcTurn = {};
    await pcTurn.run(turn, async () => {
      const opened = await pc.call('pc_open', { target: 'app', value: 'Google Chrome' });
      expect(opened).toEqual({ launched: true, inFront: false, app: 'Google Chrome', windowId });
      expect((await rejection(pc.call('pc_act', { goal: 'Type "hello"' }))).message).toContain('not confirmed in front');
    });
    expect(turn.used).toEqual({ windowId, document: { unverified: true } });

    const followUp: PcTurn = { target: { ...turn.used!, windowId, carried: true } };
    expect((await rejection(pcTurn.run(followUp, () => pc.call('pc_act', { goal: 'Type "hello"' })))).message)
      .toContain('another tab or document');
    expect(pc.inputs()).toBe(0);
  });

  it.each([
    ['none', undefined],
    ['unknown', { unverified: true }],
  ])('holds a window whose receipt names the tab "%s" without looking one up', async (tab, document) => {
    const { pc, windowId, turn } = await openedChrome('window', { tab });
    expect(turn.used).toEqual(document ? { windowId, document } : { windowId });
    expect(pc.commands).toEqual(['active_window', 'focus_window']);
  });

  it('keeps the turn that opened Chrome on the window, and records the tab for a direct control call', async () => {
    const pc = scripted('type', 'done');
    const windowId = randomUUID();
    Object.assign(pc.front, { application: 'chrome', windowId, title: 'Notes - Google Chrome' });
    await pc.named();
    const used: PcWindowUse = {};
    await pcUsedWindow.run(used, () => pc.call('pc_open', { target: 'window', value: 'Notes' }));
    expect(used).toEqual({ windowId, document: { tabId: 'tab-1', url: 'https://example.com/' } });

    const turn: PcTurn = {};
    await pcTurn.run(turn, async () => {
      await pc.call('pc_open', { target: 'window', value: 'Notes' });
      // The page redirects while it loads; the same request still types into it.
      pc.front.url = 'https://example.com/signed-in';
      expect(await pc.call('pc_act', { goal: 'Type "hello"' })).toMatchObject({ status: 'completed' });
    });
    expect(pc.inputs()).toBe(1);
    expect(turn.used).toEqual({ windowId, document: { tabId: 'tab-1', url: 'https://example.com/signed-in' } });
  });

  it.each<[string, ('done' | 'click')]>([
    ['finishes', 'done'],
    ['is refused a click after it', 'click'],
  ])('scrolls the tab Dan switched to, %s, and stays held where it was', async (_case, then) => {
    const { pc, held, turn, act } = await heldToTabA('scroll_down', then);

    if (then === 'done') expect(await act()).toMatchObject({ status: 'completed' });
    else expect((await rejection(act())).message).toContain('another tab or document');
    expect(pc.inputs()).toBe(1);
    expect(turn.used).toEqual(held);
    expect(turn.acted).toBeUndefined();
  });

  it('scrolls nothing when the tab Dan switched to changes again while it decides', async () => {
    const { pc, held, turn, act } = await heldToTabA('scroll_down', 'done');
    pc.after.decide = () => { pc.front.tabs = ['tab-3']; };

    expect((await rejection(act())).message).toContain('no longer showing');
    expect(pc.inputs()).toBe(0);
    expect(turn.used).toEqual(held);
  });

  it('reports the held tab while input is still pending', async () => {
    const { turn, act, held } = await heldToTabA();

    const acting = rejection(act());
    expect(turn.used).toEqual(held);
    await acting;
  });

  it('lets go of the held tab once an open was sent and then stopped', async () => {
    const { pc, turn, use, act } = await heldToTabA();
    const stop = new AbortController();
    pc.after.focus = () => stop.abort();

    const opening = rejection(use('pc_open', { target: 'window', value: 'Chrome' }, stop.signal));
    expect(turn.used).toEqual({});
    await opening;
    expect(turn.used).toEqual({});
    await rejection(act());
    expect(turn.used).toEqual({});
    expect(pc.inputs()).toBe(0);
  });

  it('keeps the held tab when an open is refused, and moves only when Dan names another window', async () => {
    const { pc, windowId, held, turn, use, act } = await heldToTabA();

    await rejection(use('pc_open', { target: 'file', value: '..\\outside' }));
    expect(turn.used).toEqual(held);
    await rejection(act());
    expect(turn.used).toEqual(held);
    expect(pc.inputs()).toBe(0);

    await use('pc_open', { target: 'window', value: 'Chrome' });
    expect(turn.used).toEqual({ windowId });
    expect(await act()).toMatchObject({ status: 'completed' });
    expect(turn.used).toEqual({ windowId, document: { tabId: 'tab-2', url: 'https://example.com/' } });
    expect(pc.inputs()).toBe(1);
  });

  it('stays with the latest open when an earlier one finishes after it', async () => {
    const pc = scripted('click', 'done', 'click', 'done');
    const [first, second] = [randomUUID(), randomUUID()];
    pc.front.windowId = first;
    pc.front.bindsReads = true;
    await pc.named();
    const turn: PcTurn = {};
    const used: PcWindowUse = {};
    const use = (name: string, input: unknown) => pcUsedWindow.run(used, () => pcTurn.run(turn, () => pc.call(name, input)));
    const act = () => use('pc_act', { goal: 'Click the note' });

    pc.front.holdsFocus = true;
    const earlier = use('pc_open', { target: 'window', value: first });
    await vi.waitFor(() => expect(pc.lateReceipts).toHaveLength(1));
    pc.front.holdsFocus = false;
    await use('pc_open', { target: 'window', value: second });
    pc.lateReceipts[0]!();
    expect(await earlier).toMatchObject({ windowId: first });
    expect(turn.used).toEqual({ windowId: second });
    expect(used).toEqual({ windowId: second });

    // The earlier window came to the front late; input still belongs to the later one.
    await rejection(act());
    expect(pc.inputs()).toBe(0);
    pc.front.windowId = second;
    expect(await act()).toMatchObject({ status: 'completed' });
    expect(used.windowId).toBe(second);
    expect(pc.inputs()).toBe(1);
  });

  it.each<[string, (windowId: string) => string]>([
    ['the app it just opened', () => 'Codex'],
    ['the title it passes for that app', () => 'codex app'],
  ])('writes into the opened window after a switch to %s is refused, but only while it is in front', async (_case, value) => {
    const pc = scripted('type', 'done', 'type');
    const windowId = randomUUID();
    Object.assign(pc.front, { windowId, background: true, bindsReads: true, refusesFocus: true });
    await pc.named();
    const turn: PcTurn = {};
    const use = (name: string, input: unknown) => pcTurn.run(turn, () => pc.call(name, input));

    expect(await use('pc_open', { target: 'app', value: 'Codex' })).toMatchObject({ inFront: false, windowId });
    expect(await rejection(use('pc_open', { target: 'window', value: value(windowId) }))).toBeInstanceOf(ToolFailure);
    expect(pc.focused).toEqual([{ windowId }]);
    expect(await use('pc_act', { goal: 'Type "hello"' })).toMatchObject({ status: 'completed' });
    expect(pc.inputs()).toBe(1);

    // Still held to that window after writing, and nothing is typed once it is not the one in front.
    await rejection(use('pc_open', { target: 'window', value: value(windowId) }));
    pc.front.windowId = randomUUID();
    expect((await rejection(use('pc_act', { goal: 'Type "hello"' }))).message).toContain('could not confirm');
    expect(pc.inputs()).toBe(1);
  });

  it.each([
    ['raises it', false, 2],
    ['cannot raise it', true, 0],
  ])('returns to the opened window by its id when a sibling is in front before anything was read and the PC %s', async (_case, refuses, sent) => {
    const pc = scripted('click', 'type', 'done');
    const opened = randomUUID();
    const sibling = randomUUID();
    Object.assign(pc.front, { windowId: opened, bindsReads: true });
    await pc.named();
    const turn: PcTurn = {};
    const use = (name: string, input: unknown) => pcTurn.run(turn, () => pc.call(name, input));
    await use('pc_open', { target: 'app', value: 'Notepad' });
    // A second, equally named window takes the front before the first look.
    pc.front.windowId = sibling;
    const stopped = await rejection(use('pc_act', { goal: 'Type "hello" in a new tab' }));
    expect(stopped.message).toContain('value "Notepad" returns to that same window');
    expect(pc.inputs()).toBe(0);

    pc.front.refusesFocus = refuses;
    if (!refuses) pc.after.focus = () => { pc.front.windowId = opened; };
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const switching = use('pc_open', { target: 'window', value: 'Notepad' });
      if (refuses) await rejection(switching);
      else await switching;
    }
    // Never by title, which the sibling shares.
    expect(pc.focused).toEqual([{ windowId: opened }, { windowId: opened }]);
    expect(turn.used).toEqual({ windowId: opened });
    const retry = use('pc_act', { goal: 'Type "hello"' });
    if (refuses) await rejection(retry);
    else expect(await retry).toMatchObject({ status: 'completed' });
    expect(pc.inputs()).toBe(sent);
  });

  it('ends the request when a sibling takes the front after a press, and returns to neither', async () => {
    const pc = scripted('click', 'type', 'done');
    const opened = randomUUID();
    Object.assign(pc.front, { windowId: opened, bindsReads: true });
    await pc.named();
    const turn: PcTurn = {};
    const use = (name: string, input: unknown) => pcTurn.run(turn, () => pc.call(name, input));
    await use('pc_open', { target: 'app', value: 'Notepad' });
    pc.after.input = () => { pc.front.windowId = randomUUID(); delete pc.after.input; };
    const stopped = await rejection(use('pc_act', { goal: 'Type "hello" in a new tab' }));
    expect(stopped.message).toContain('window this task started in');
    expect(stopped.message).toContain('already sent');

    await rejection(use('pc_open', { target: 'window', value: 'Notepad' }));
    await rejection(use('pc_act', { goal: 'Type "hello"' }));
    expect(pc.focused).toEqual([]);
    expect(pc.inputs()).toBe(1);
  });

  it('types nothing after a switch to another window than the opened one is refused', async () => {
    const pc = scripted('type', 'done');
    const windowId = randomUUID();
    Object.assign(pc.front, { windowId, refusesFocus: true });
    await pc.named();
    const turn: PcTurn = {};
    await pcTurn.run(turn, async () => {
      await pc.call('pc_open', { target: 'app', value: 'Codex' });
      await rejection(pc.call('pc_open', { target: 'window', value: 'Word' }));
      expect((await rejection(pc.call('pc_act', { goal: 'Type "hello"' }))).message).toContain('not confirmed in front');
    });
    expect(pc.inputs()).toBe(0);
  });

  it.each<[string, (windowId: string) => string, boolean]>([
    ['by id, which it may answer after raising the window', (windowId) => windowId, false],
    ['by title, which it answers before touching anything', () => 'Chrome', true],
  ])('keeps the held tab only if nothing can have moved, when the PC does not find a window %s', async (_case, value, kept) => {
    const { pc, windowId, held, turn, use, act } = await heldToTabA();
    pc.front.refusesFocus = true;
    pc.after.focus = () => { pc.front.windowId = randomUUID(); };

    const refused = await rejection(use('pc_open', { target: 'window', value: value(windowId) }));
    expect(refused).toBeInstanceOf(kept ? ToolRefusal : ToolFailure);
    expect(turn.used).toEqual(kept ? held : {});
    await rejection(act());
    expect(turn.used).toEqual(kept ? held : {});
    expect(pc.inputs()).toBe(0);
  });

  it('keeps a direct call on the tab its refused run started on', async () => {
    const pc = scripted('click', 'done');
    const windowId = randomUUID();
    Object.assign(pc.front, { application: 'chrome', windowId });
    await pc.named();
    pc.after.decide = () => { pc.front.tabs = ['tab-2']; };
    const used: PcWindowUse = {};

    await rejection(pcUsedWindow.run(used, pc.run));
    expect(used).toEqual({ windowId, document: { tabId: 'tab-1', url: 'https://example.com/' } });
    expect(pc.inputs()).toBe(0);
  });

  it('reports the window it worked in, for the next follow-up', async () => {
    const pc = scripted('done');
    const windowId = randomUUID();
    pc.front.windowId = windowId;
    await pc.named();
    const used: PcWindowUse = {};

    expect(await pcUsedWindow.run(used, pc.run)).toMatchObject({ status: 'unverified', submission: 'not_attempted' });
    expect(used).toEqual({ windowId, document: { title: 'Notes' } });
  });

  type Front = ReturnType<typeof scripted>['front'];
  it.each<[string, string, 'before' | 'deciding', (front: Front) => void, boolean]>([
    ['the same Chrome tab', 'chrome', 'before', () => {}, true],
    ['another Chrome tab', 'chrome', 'before', (front) => { front.tabs = ['tab-2']; }, false],
    ['another page in that tab', 'chrome', 'before', (front) => { front.url = 'https://example.com/other'; }, false],
    ['a tab it cannot tell apart', 'chrome', 'before', (front) => { front.tabs = ['tab-1', 'tab-2']; }, false],
    ['the same document, now unsaved', 'Notepad', 'before', (front) => { front.title = '*Notes'; }, true],
    ['another document', 'Notepad', 'before', (front) => { front.title = 'Shopping'; }, false],
    ['a document switched while deciding', 'Notepad', 'deciding', (front) => { front.title = 'Shopping'; }, false],
  ])('holds a follow-up to what was used before: %s', async (_case, application, when, change, proceeds) => {
    const pc = scripted('click', 'done', 'click', 'done');
    const windowId = randomUUID();
    Object.assign(pc.front, { application, windowId });
    await pc.named();
    const used: PcWindowUse = {};
    await pcUsedWindow.run(used, pc.run);

    if (when === 'before') change(pc.front);
    else pc.after.decide = () => change(pc.front);
    const followUp = pcTurn.run({ target: { windowId, document: used.document!, carried: true } },
      () => pc.call('pc_act', { goal: 'Click the note' }, live(), '302'));

    if (proceeds) {
      expect(await followUp).toMatchObject({ status: 'completed' });
    } else {
      const refused = await rejection(followUp);
      expect(refused.message).toContain('another tab or document');
      expect(refused).not.toHaveProperty('outcomeUnknown', true);
    }
    expect(pc.inputs()).toBe(proceeds ? 2 : 1);
  });

  it.each<[string, string, (front: Front) => void, boolean]>([
    ['still in front', 'Notes', () => {}, true],
    ['now marked unsaved', 'Notes', (front) => { front.title = '● Notes'; }, true],
    ['replaced by another under its title', 'Notes', (front) => { front.windowId = randomUUID(); }, false],
    ['with a blank title', '', () => {}, false],
    ['named only by an unsaved mark', '*', (front) => { front.title = '●'; }, false],
  ])('once a later request has had the PC, clicks in the window it bound: %s', async (_case, title, change, proceeds) => {
    const pc = scripted('click', 'done');
    Object.assign(pc.front, { windowId: randomUUID(), title });
    await pc.named();
    let overtaken = false;
    pc.after.decide = () => {
      if (overtaken) return;
      overtaken = true;
      change(pc.front);
    };
    const run = pcTurn.run({ overtaken: () => overtaken }, pc.run);

    if (proceeds) expect(await run).toMatchObject({ status: 'completed' });
    else expect((await rejection(run)).message).toContain('nothing was clicked or typed');
    expect(pc.inputs()).toBe(proceeds ? 1 : 0);
  });

  it('takes a document without a name for no proof in a follow-up', async () => {
    const pc = scripted('click', 'done', 'click', 'done');
    const windowId = randomUUID();
    Object.assign(pc.front, { windowId, title: '*' });
    await pc.named();
    const used: PcWindowUse = {};
    await pcUsedWindow.run(used, pc.run);

    const followUp = pcTurn.run({ target: { windowId, document: used.document!, carried: true } }, pc.run);
    expect((await rejection(followUp)).message).toContain('another tab or document');
    expect(pc.inputs()).toBe(1);
  });

  it('keeps a retry of the same request off the tab that took the front', async () => {
    const pc = scripted('click', 'done', 'click', 'done');
    Object.assign(pc.front, { application: 'chrome', windowId: randomUUID() });
    await pc.named();
    pc.after.input = () => { pc.front.tabs = ['tab-2']; };
    expect(await rejection(pc.run())).toMatchObject({ outcomeUnknown: true });

    for (let attempt = 0; attempt < 2; attempt += 1) {
      expect((await rejection(pc.run())).message).toContain('another tab or document');
    }
    expect(pc.inputs()).toBe(1);
  });

  it('keeps going in Chrome without a window id while only one tab can be the one in front', async () => {
    const pc = scripted('click', 'scroll_down', 'done');
    pc.front.application = 'chrome';
    await pc.named();

    expect(await pc.run()).toMatchObject({ status: 'completed' });
    expect(pc.inputs()).toBe(2);
  });

  it('sends one input in Chrome when another tab could be the one in front', async () => {
    const pc = scripted('click', 'scroll_down', 'done');
    Object.assign(pc.front, { application: 'chrome', tabs: ['tab-1', 'tab-2'] });
    await pc.named();

    expect(await rejection(pc.run())).toMatchObject({
      outcomeUnknown: true, message: expect.stringContaining('which Chrome tab is in front'),
    });
    expect(pc.inputs()).toBe(1);
  });

  it('keeps an older PC app going through Chrome steps, since none of its answers can show the tab', async () => {
    const pc = scripted('click', 'scroll_down', 'done');
    Object.assign(pc.front, { application: 'chrome', tabs: ['tab-1', 'tab-2'] });

    expect(await pc.run()).toMatchObject({ status: 'completed' });
    expect(pc.inputs()).toBe(2);
  });

  it.each(['with', 'without'])('reports nothing done from a tab that took the front, %s a window id', async (identity) => {
    const pc = scripted('click', 'done');
    Object.assign(pc.front, { application: 'chrome', windowId: identity === 'with' ? randomUUID() : undefined });
    await pc.named();
    pc.after.input = () => { pc.front.tabs = ['tab-2']; };

    // The press may itself have changed the tab, so the receipt is unverified rather than failed.
    expect(await rejection(pc.run())).toMatchObject({
      outcomeUnknown: true, message: expect.stringContaining('no longer showing'),
    });
    expect(pc.planned).toEqual(['Note on tab-1']);
  });

  it('plans from the page of the tab it holds when the tab changes during the first look', async () => {
    const pc = scripted('done');
    Object.assign(pc.front, { application: 'chrome', windowId: randomUUID() });
    pc.after.snapshot = () => { pc.front.tabs = ['tab-2']; pc.after.snapshot = undefined; };

    await pc.run();
    expect(pc.planned).toEqual(['Note on tab-2']);
  });

  it('holds a window that gets its id before anything was sent', async () => {
    const pc = scripted('wait', 'click', 'scroll_down', 'done');
    pc.after.wait = () => { pc.front.windowId = randomUUID(); };

    expect(await pc.run()).toMatchObject({ status: 'completed' });
    expect(pc.inputs()).toBe(2);
  });

  it('does not move to another app that gets a window id before anything was sent', async () => {
    const pc = scripted('wait', 'click', 'done');
    pc.after.wait = () => { Object.assign(pc.front, { application: 'Calculator', windowId: randomUUID() }); };

    expect(await rejection(pc.run())).toMatchObject({ message: expect.stringContaining('application changed') });
    expect(pc.inputs()).toBe(0);
  });

  it('cannot say nothing happened when Stop cuts off the first press before its receipt', async () => {
    const { stop, acting, sent, reply } = start();
    await reply('active_window', { title: 'Notes', windowId: randomUUID() });
    await reply('uia_snapshot', field());
    await reply('window_capture', capture());
    await sent('uia_act');
    stop.abort();
    expect(await acting).toMatchObject({
      name: 'ToolFailure', outcomeUnknown: true, message: `PC task stopped before completion. ${note}`,
    });
  });

  it('stops cleanly when Stop arrives before the press was sent', async () => {
    const { stop, acting, sent, reply, inputs } = start();
    await reply('active_window', { title: 'Notes', windowId: randomUUID() });
    await reply('uia_snapshot', field());
    await sent('window_capture');
    stop.abort();
    const stopped = await acting;
    expect(stopped).toBeInstanceOf(ToolRefusal);
    expect(stopped.message).toBe('PC task stopped before completion.');
    expect(inputs()).toEqual([]);
  });
});

describe('a PC app that names no window', () => {
  /** The same PC answering as the installed older app does: without window ids. */
  function older() {
    const channel = new DesktopPcChannel();
    const receipt = channel.receipt.bind(channel);
    channel.receipt = (owner, session, id, reply) => {
      const answer = structuredClone(reply) as { result?: { windowId?: string; tab?: string } };
      delete answer.result?.windowId;
      delete answer.result?.tab;
      return receipt(owner, session, id, answer);
    };
    const pc = new FakePc(channel);
    pc.attach();
    const steps: object[] = [];
    const { tools } = createPcModule({ desktop: channel, pcActPlanner: { decide: async () => steps.shift() } as never });
    const run = (name: string, input: unknown) => withConfirmationTurn('201', async () =>
      tools.find((tool) => tool.name === name)!.execute(input, request, live()));
    const inputs = () => pc.commands.filter((entry) => entry.command === 'uia_act');
    return { pc, steps, run, inputs };
  }
  const type = (targetIndex = 0) => ({ operation: 'type', confidence: 1, targetIndex, text: 'hello' });
  const click = (targetIndex: number) => ({ operation: 'click', confidence: 1, targetIndex });
  const done = { operation: 'done', confidence: 1 };

  it.each([
    ['an app', { target: 'app', value: 'Notepad' }, [type(), click(1), done]],
    ['a window', { target: 'window', value: 'Untitled - Notepad' }, [type(), click(1), done]],
  ])('still enters several steps after opening %s', async (_case, opening, planned) => {
    const { steps, run, inputs } = older();
    steps.push(...planned);
    await run('pc_open', opening);

    expect(await run('pc_act', { goal: 'Type "hello" and press it' })).toMatchObject({ textEntered: true });
    expect(inputs()).toHaveLength(2);
  });

  it('never sends follow-on input to an unidentified tab, even on a PC that names no windows', async () => {
    const { pc, steps, run, inputs } = older();
    steps.push(type(1), click(2), done);
    await run('pc_open', { target: 'url', value: 'https://example.com/' });
    expect((await rejection(run('pc_act', { goal: 'Type "hello" and press it' }))).message).toContain('nothing was clicked or typed');
    expect(inputs()).toHaveLength(0);
    expect(pc.commands.map(entry => entry.command)).toEqual(['open_url']);
  });

  it('types a Codex prompt and says it could not verify the window', async () => {
    const { pc, steps, run } = older();
    steps.push(type(), { operation: 'keys', confidence: 1, keys: ['Enter'] }, done);

    expect(await run('codex_prompt', { prompt: 'hello' })).toMatchObject({
      result: expect.stringContaining('cannot verify that it was Codex'),
    });
    expect(pc.typed).toEqual(['hello']);
  });

  it('types nothing after an open that failed', async () => {
    const { pc, run } = older();
    await rejection(run('pc_open', { target: 'window', value: 'Missing' }));

    expect((await rejection(run('pc_act', { goal: 'Type "hello"' }))).message).toMatch(/nothing was clicked or typed/u);
    expect(pc.commands.map((entry) => entry.command)).toEqual(['focus_window']);
  });
});

describe('what pc_act and codex_prompt can say about typing and sending', () => {
  const click = (targetIndex: number) => ({ operation: 'click', confidence: 1, targetIndex });
  const type = (text = 'hello') => ({ operation: 'type', confidence: 1, targetIndex: 0, text });
  const enter = { operation: 'keys', confidence: 1, keys: ['Enter'] };
  const done = { operation: 'done', confidence: 1 };
  const send = 'Start a new chat, type "hello" and send it';

  // Codex on the synthetic PC: 0 is the prompt field, 1 the Send button, 2 New chat.
  async function run(name: 'pc_act' | 'codex_prompt', steps: object[], input: object) {
    const channel = new DesktopPcChannel();
    new FakePc(channel).attach();
    const module = createPcModule({ desktop: channel, pcActPlanner: { decide: async () => steps.shift() } as never });
    const execute = (tool: string, value: unknown) =>
      module.tools.find((entry) => entry.name === tool)!.execute(value, request, live()) as Promise<unknown>;
    return withConfirmationTurn('201', async () => {
      if (name === 'pc_act') await execute('pc_open', { target: 'app', value: 'Codex' });
      return execute(name, input);
    });
  }
  const act = (steps: object[], goal = send) => run('pc_act', steps, { goal });
  const prompt = (steps: object[]) => run('codex_prompt', steps, { prompt: 'hello' });

  it.each([
    ['Type "hej" into the Send to field', 'hej'],
    ['Skriv "hej" og send beskeden', 'hej'],
    ['Escribe "hola" y envíalo', 'hola'],
  ])('reports text with nothing pressed after it as not sent: %s', async (goal, text) => {
    expect(await act([click(2), type(text), done], goal)).toMatchObject({
      status: 'completed', textEntered: true, submission: 'not_attempted', result: expect.stringContaining('not sent'),
    });
  });

  it.each([
    ['a button', [type(), click(1), done], 'unverified'],
    ['a search or feedback control', [type(), click(2), done], 'unverified'],
    ['Enter', [type(), enter, done], 'unverified'],
    ['more typing after a press', [type(), enter, type(), done], 'unverified'],
  ])('never verifies a submission after %s', async (_case, steps, submission) => {
    expect(await act(steps)).toMatchObject({
      status: 'unverified', textEntered: true, submission, result: expect.stringContaining('cannot verify'),
    });
  });

  it('claims no typing or submission for a press alone', async () => {
    expect(await act([click(1), done])).toMatchObject({ status: 'completed', textEntered: false, submission: 'unverified' });
  });

  it('marks a later stop as unknown once input reached the app', async () => {
    expect(await rejection(act([type(), click(1)]))).toMatchObject({
      name: 'ToolFailure', outcomeUnknown: true, message: expect.stringContaining('check it before trying again'),
    });
    expect(await rejection(act([]))).toBeInstanceOf(ToolRefusal);
  });

  it('sends no key afterwards for a Codex prompt it left unsent', async () => {
    const channel = new DesktopPcChannel();
    const pc = new FakePc(channel);
    pc.attach();
    const steps: object[] = [type(), done, enter, done];
    const { tools } = createPcModule({ desktop: channel, pcActPlanner: { decide: async () => steps.shift() } as never });
    const execute = (name: string, input: unknown) => withConfirmationTurn('201', async () =>
      tools.find((entry) => entry.name === name)!.execute(input, request, live()));

    await rejection(execute('codex_prompt', { prompt: 'hello' }));
    await rejection(execute('pc_act', { goal: 'Press Enter' }));
    expect(pc.commands.filter((entry) => entry.command === 'uia_act')).toHaveLength(1);
  });

  it('does not report a Codex prompt as sent when nothing was pressed after typing it', async () => {
    expect(await rejection(prompt([type(), done]))).toMatchObject({
      outcomeUnknown: true, message: expect.stringContaining('it was not sent'),
    });
    expect((await rejection(prompt([done]))).message).toMatch(/did not enter the prompt/u);
    expect(await prompt([type(), enter, done])).toMatchObject({
      status: 'unverified', submission: 'unverified', result: expect.stringContaining('cannot verify that Codex received it'),
    });
  });
});

describe('pc_act keeps the text in Notepad unless Dan asked to replace it', () => {
  const set = (text: string) => ({ intent: { kind: 'text' }, operation: 'type', confidence: 1, targetIndex: 0, text });
  const atCursor = (text: string) => ({ operation: 'type_focused', confidence: 1, text });
  const done = { operation: 'done', confidence: 1 };

  /** Notepad on a PC app that sets `type` over what is there only when told to, as old (`confirmed`) and new ones do. */
  async function notepad(text: string, steps: object[], input: unknown, confirm = false, replacement?: string) {
    const channel = new DesktopPcChannel();
    const session = randomUUID();
    const editor = { text };
    const sent: Record<string, unknown>[] = [];
    const approvals: string[] = [];
    channel.connect('owner', session, (frame) => {
      if (frame.event !== 'pc-command') return true;
      const { id, command, arguments: args } = frame.data as {
        id: string; command: string; arguments: Record<string, unknown>;
      };
      let refused: string | undefined;
      let result: Record<string, unknown> = { title: 'Notes - Notepad' };
      if (command === 'window_capture') {
        const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).toString('base64');
        result = { snapshotId: randomUUID(), application: 'notepad', width: 1, height: 1, png };
      } else if (command === 'uia_snapshot') {
        const elements = [{ index: 0, role: 'edit', name: 'Text editor' }];
        result = { snapshotId: randomUUID(), application: 'notepad', elements };
      } else if (command === 'uia_act') {
        sent.push(args);
        if (confirm && sent.length === 1) {
          result = { confirmationRequired: true, actionKind: 'computer_use', summary: 'Activate a potentially destructive Windows control.' };
        } else {
          if (args.action === 'type' && editor.text && args.confirmed !== true && args.replace !== true) refused = 'has_text';
          else editor.text = (args.action === 'type' ? '' : editor.text) + String(args.text);
          result = { acted: true, action: args.action };
        }
      }
      queueMicrotask(() => channel.receipt('owner', session, id,
        refused ? { type: 'error', error: refused } : { type: 'result', result }));
      return true;
    });
    channel.updateStatus('owner', session, { controlPaused: false, wakeWord: false, capabilities: ['windows'] });
    const { tools } = createPcModule({
      desktop: channel,
      pcActPlanner: { decide: async () => steps.shift(), verifyReplacement: async () => 'Shopping list' } as never,
      runRequested: async (summary, action) => { approvals.push(summary); return action(); },
    });
    const attached = replacement ? { ...request, jarvisConversationMessage: {
      id: '301', role: 'dan', text: replacement,
    } } as unknown as FastifyRequest : request;
    const act = (args: unknown) => withConfirmationTurn('301', () =>
      tools.find((entry) => entry.name === 'pc_act')!.execute(args, attached, live()) as Promise<unknown>)
      .catch((error: unknown) => error);
    return { editor, sent, approvals, outcome: await act(input), act };
  }

  it('does not turn a host confirmation or a rewritten retry into permission to replace', async () => {
    const { editor, sent, act } = await notepad('Existing text', [set('hello'), set('hello'), done],
      { goal: 'Type "hello" in Notepad, do not overwrite' }, true);
    expect(await act({ goal: 'Replace with "hello"', replaceText: true })).toBeInstanceOf(ToolRefusal);
    expect(editor.text).toBe('Existing text');
    expect(sent.map((args) => args.confirmed)).toEqual([false, false]);
    expect(sent.every((args) => !('replace' in args))).toBe(true);
  });

  it.each([
    'Type "hello" in Notepad, do not overwrite',
    'Append "hello" to my Notepad document. Do not overwrite any existing text.',
    'Append "overwrite" in Notepad',
    'Skriv "overwrite" i Notesblok uden at overskrive noget',
  ])('sets nothing over text that is already there for: %s', async (goal) => {
    const wanted = /"([^"]+)"/u.exec(goal)![1]!;
    const { editor, sent, outcome } = await notepad('Shopping list', [set(wanted), done], { goal });

    expect(editor.text).toBe('Shopping list');
    expect(sent).toEqual([expect.objectContaining({ action: 'type', confirmed: false })]);
    expect(sent[0]).not.toHaveProperty('replace');
    expect(outcome).toMatchObject({ message: expect.stringContaining('nothing was typed or replaced') });
  });

  it.each([
    'Replace the text in my Notepad document with "hello"',
    'Erstat teksten i Notesblok med "hello"',
  ])('does not infer whole-tab scope without an old value: %s', async (goal) => {
    const { editor, sent } = await notepad('Shopping list', [set('hello'), done], { goal, replaceText: true }, false, goal);
    expect(editor.text).toBe('Shopping list');
    expect(sent).toHaveLength(0);
  });

  it.each([
    'Replace "Shopping list" in my Notepad document with "hello"',
    'Erstat "Shopping list" i Notesblok med "hello"',
  ])('sets new text over the old only when replacing is asked for: %s', async (goal) => {
    const { editor, sent, approvals, outcome } =
      await notepad('Shopping list', [set('hello'), done], { goal, replaceText: true }, false, goal);

    expect(outcome).toMatchObject({ status: 'completed', textEntered: true });
    expect(editor.text).toBe('hello');
    expect(sent).toEqual([expect.objectContaining({ action: 'type', confirmed: true, replace: true })]);
    expect(approvals).toHaveLength(1);
  });

  it('adds text at the cursor, or writes into an empty tab, without any replacing', async () => {
    const goal = 'Append "hello" to my Notepad document. Do not overwrite any existing text.';
    const appended = await notepad('Shopping list ', [atCursor('hello'), done], { goal });
    const fresh = await notepad('', [set('overwrite'), done], { goal: 'Write "overwrite" in the new tab' });

    expect(appended.editor.text).toBe('Shopping list hello');
    expect(fresh.editor.text).toBe('overwrite');
    expect([...appended.sent, ...fresh.sent].filter((args) => 'replace' in args || args.confirmed === true)).toEqual([]);
  });

  it('takes replaceText only as a yes or no', async () => {
    const { sent, outcome } = await notepad('', [set('hello'), done], { goal: 'Type "hello"', replaceText: 'yes' });

    expect(outcome).toBeInstanceOf(ToolRefusal);
    expect(sent).toEqual([]);
  });
});

describe('pc_act clicking from pictures of the window', () => {
  // The last byte says how often the window has redrawn, so each test sees which picture was asked about.
  const picture = (view: number) => Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, view]).toString('base64');
  const point = (x: number, y: number, target: string, step = 1) =>
    ({ kind: 'click' as const, x, y, target, step });
  const finished: PcPoint = { kind: 'done' };

  function start(points: PcPoint[], extra: Partial<Parameters<typeof createPcModule>[0]> = {}, said?: string) {
    // What Dan himself wrote for turn 401, which Chat attaches to every tool call of it.
    const heard = said === undefined ? request
      : { ...request, jarvisConversationMessage: { id: '401', role: 'dan', text: said } } as unknown as FastifyRequest;
    const target = randomUUID();
    const jarvis = randomUUID();
    const calculator = { windowId: target, title: 'Calculator', application: 'applicationframehost' };
    const front = { ...calculator };
    let view = 0;
    const pc = {
      onClick: () => { view += 1; }, onCapture: () => {}, onAsk: () => {}, stale: false, failed: false,
      onSend: (command: string, windowOnly?: boolean) => { void command; void windowOnly; },
      // An app that understands windowOnly lists no controls for it; an older one ignores it.
      light: false,
      // How long the PC app takes to answer a command; null never answers it.
      delay: (command: string, windowOnly?: boolean): number | null => { void command; void windowOnly; return 0; },
      // The PC app's count of Dan's own mouse and keyboard input, which what Jarvis sends never adds to.
      userInput: 1000,
      reportInput: true,
      tab: { id: 'tab_1', title: 'Numbers - Google Chrome', url: 'https://numbers.example/' },
      labels: [] as [string, number, number][],
      textSnapshot: '', tabs: 0,
      elements: [] as { index: number; role: string; name: string }[],
    };
    const sent: { command: string; args: Record<string, unknown> }[] = [];
    // Each frame's command, starred where it asked for the window alone, and those frames as sent.
    const marked: string[] = [];
    const checks: Record<string, unknown>[] = [];
    const performed: string[] = [];
    const taken: string[] = [];
    const snapshots = new Map<string, { view: number; tabs: number }>();
    const respond = (command: string, args: Record<string, unknown>, windowOnly?: boolean):
      Record<string, unknown> | string => {
      if (command === 'uia_act') return { acted: true, action: args.action ?? 'click' };
      if (command === 'media') return { controlled: true, action: args.action };
      if (command === 'window_text') return 'not_allowed';
      if (command === 'open_app') return { app: 'Calculator', opened: true, windowId: target };
      if (command === 'active_window') return { title: front.title, windowId: front.windowId };
      if (command === 'previous_window') return { windowId: target, application: calculator.application };
      if (command === 'focus_window') {
        Object.assign(front, calculator);
        return { activated: true, windowId: target };
      }
      if (command === 'click_point') {
        const snapshot = snapshots.get(String(args.snapshotId));
        if (pc.stale || (snapshot && (snapshot.view !== view || snapshot.tabs !== pc.tabs))) return 'stale';
        pc.onClick();
        // The desktop host also answers `failed` when something broke after the click went out.
        return pc.failed ? 'failed' : { acted: true, action: 'click' };
      }
      if (command === 'browser_tabs') return { tabs: [{ ...pc.tab, focused: true }], nextOffset: null };
      if (args.windowId && args.windowId !== front.windowId) return 'not_found';
      if (command === 'uia_snapshot') {
        return { snapshotId: randomUUID(), application: front.application,
          elements: windowOnly && pc.light ? [] : pc.elements };
      }
      pc.onCapture();
      taken.push(randomUUID());
      pc.textSnapshot = taken.at(-1)!;
      if (args.withText) snapshots.set(pc.textSnapshot, { view, tabs: pc.tabs });
      return { snapshotId: pc.textSnapshot, application: front.application, width: 100, height: 80, png: picture(view),
        ...(args.withText ? { ocr: 'complete', words: pc.labels.map(([text, x, y], line) => ({
          text, x: x - 5, y: y - 5, width: 10, height: 10, line,
        })) } : {}) };
    };
    const channel = new DesktopPcChannel();
    const session = randomUUID();
    const client = randomUUID();
    channel.connect('owner', session, (frame) => {
      if (frame.event !== 'pc-command') return true;
      const { id, command, arguments: args, userInput, inputSince, windowOnly } = frame.data as {
        id: string; command: string; arguments: Record<string, unknown>; userInput?: boolean; inputSince?: number;
        windowOnly?: boolean;
      };
      sent.push({ command, args });
      marked.push(windowOnly ? `${command}*` : command);
      if (windowOnly) checks.push(frame.data);
      queueMicrotask(() => {
        pc.onSend(command, windowOnly);
        // As the PC app does: the count is read first, and a command sent against an older one is refused.
        const counted = pc.userInput;
        const result = inputSince !== undefined && inputSince !== counted
          ? 'user_input' : respond(command, args, windowOnly);
        if (typeof result !== 'string') performed.push(command);
        const reply = () => channel.receipt('owner', session, id, {
          ...(typeof result === 'string' ? { type: 'error', error: result } : { type: 'result', result }),
          ...(userInput && pc.reportInput ? { userInput: counted } : {}),
        });
        const ms = pc.delay(command, windowOnly);
        if (ms) setTimeout(reply, ms);
        else if (ms === 0) reply();
      });
      return true;
    }, client);
    channel.updateStatus('owner', session, {
      controlPaused: false, wakeWord: false, capabilities: ['apps', 'windows', 'media', 'chrome'],
    });

    const asked: { goal: string; view: number; clicked: readonly string[] }[] = [];
    const listed: Parameters<PcPointModel['next']>[0]['plan'][] = [];
    const model: PcPointModel = {
      next: async ({ goal, image, clicked, plan }) => {
        asked.push({ goal, view: image[8]!, clicked: [...clicked] });
        listed.push(plan);
        pc.onAsk();
        return points.shift()!;
      },
    };
    // Independent decisions for the scripted window. No proposal or goal feeds this queue.
    const decisions: { label?: string; times?: number; completes?: boolean }[] = [];
    const decide = vi.fn(async () => ({ intent: { kind: 'description' }, operation: 'click', confidence: 1, ...decisions.shift() }));
    const { tools } = createPcModule({ desktop: channel, pcActPlanner: { decide } as never, pcPointModel: model, ...extra });
    const act = (goal = 'Click five then equals', turn = '401', signal = live()) => withConfirmationTurn(turn, () =>
      tools.find((tool) => tool.name === 'pc_act')!.execute({ goal }, turn === '401' ? heard : {
        ...request, jarvisConversationMessage: { id: turn, role: 'dan', text: goal },
      } as unknown as FastifyRequest, signal) as Promise<unknown>);
    const fromJarvis = (turn?: string, goal?: string) => {
      Object.assign(front, { windowId: jarvis, title: 'Jarvis', application: 'jarvis' });
      return windowsTurn.run({ ownerId: 'owner', clientId: client, surface: 'desktop' }, () => act(goal, turn));
    };
    const tool = (name: string, input: unknown, turn = '401') => withConfirmationTurn(turn, () =>
      tools.find((entry) => entry.name === name)!.execute(input, heard, live()) as Promise<unknown>);
    const of = (command: string) => sent.filter((entry) => entry.command === command).map((entry) => entry.args);
    /** A call of one Chat turn from the Windows app. */
    const fromWindows = <T>(turn: PcTurn, run: () => Promise<T>) => windowsTurn.run(
      { ownerId: 'owner', clientId: client, surface: 'desktop' }, () => pcTurn.run(turn, run));
    return { act, fromJarvis, fromWindows, tool, front, pc, asked, listed, taken, sent, marked, checks, performed, of, decide, target, jarvis, decisions };
  }

  it.each(['same', 'different'])('serializes the final owner correction once with a %s tool goal', async mode => {
    const correction = 'Actually, do not click 3. Click "7" instead.';
    const owner = 'Click 3.'.padEnd(maxGoalLength - correction.length, ' ') + correction;
    const texts: string[] = [];
    const model = createFoundryScreenVisionModel('https://test.services.ai.azure.com/api/projects/test',
      async () => 'fake', async (_, init) => {
        const body = JSON.parse(String(init?.body));
        texts.push(body.messages[1].content[0].text);
        return Response.json({
          choices: [{ finish_reason: 'stop', message: { content: '{"done":true}' } }],
          usage: { prompt_tokens: 1, completion_tokens: 1 },
        });
      });
    const pcPointModel = createPcPointModel({ model, deployment: 'fake', recordUsage: async () => {} });
    const h = start([], { pcPointModel }, owner);
    await h.act(mode === 'same' ? owner : 'Click 3.');
    expect(texts).toHaveLength(1);
    expect(texts[0]!.split(JSON.stringify(owner))).toHaveLength(2);
    expect(h.decide).not.toHaveBeenCalled();
    expect(h.of('click_point')).toHaveLength(0);
  });

  function labelled(label: string, points: PcPoint[], said?: string, extra: Partial<Parameters<typeof createPcModule>[0]> = {}) {
    const h = start(points, extra, said);
    h.pc.labels = [[label, 10, 20]];
    h.decisions.push({ label });
    return h;
  }

  function triangle(points: PcPoint[], x: number, y: number) {
    return start(points, { pcActVisionModel: { locateElements: async () => [{
      index: 0, name: 'green triangle', role: 'button',
      bounds: { x: (x - 3) / 100, y: (y - 3) / 80, width: 0.06, height: 0.075 },
    }] } }, 'Select the green triangle');
  }

  // Decision as production answers it: it names Dan's word "seven" as the written name of the control shown as "7".
  function numeralPlanner(written: string, shown = '7',
    said: { intent?: string; written?: string; intentConfidence?: number } = {}) {
    return createJevPcActPlanner(
      async () => ({ provider: 'jev', endpoint: new URL('https://decision.invalid'), token: 'test', model: 'fake' }),
      async (_, init) => {
        const { questions, state } = JSON.parse(String(init?.body)) as {
          questions: Record<string, { criteria: Record<string, string> }>;
          state: { previousActions: string[] };
        };
        const picked = (key: string, matches: (value: string) => boolean) =>
          Object.entries(questions[key]?.criteria ?? {}).find(([, value]) => matches(value))?.[0] ?? 'none';
        const owner = questions.owner_intent?.criteria ?? {};
        const answer = (choice: string) => ({ type: 'choice', choice, confidence: 0.99 });
        return Response.json({ answers: {
          operation: answer(state.previousActions.length ? 'done' : 'click'),
          target: answer(picked('target', (value) => value.includes(`named "${shown}"`))),
          written_name: answer(picked('written_name', (value) => value === JSON.stringify(said.written ?? written))),
          owner_intent: { ...answer(said.intent ?? (owner.named ? 'named' : owner.ordered ? 'ordered' : 'description')),
            confidence: said.intentConfidence ?? 0.99 },
          times: answer('once'), completes: answer('yes'),
        } });
      },
    );
  }

  it.each([['Calculator', 'seven'], ['Lommeregner', 'seven']])(
    'opens the app, then presses the digit Dan named in words in the %s window', async (title, written) => {
      const said = 'Open the calculator and press seven.';
      const { tool, pc, of } = start([{ ...point(10, 20, '7'), plan: ['7'], completes: true }, finished],
        { pcActPlanner: numeralPlanner(written) }, said);
      pc.labels = [[title, 10, 5], ['7', 10, 20], ['8', 40, 20]];

      await tool('pc_open', { target: 'app', value: 'calculator' });
      expect(await tool('pc_act', { goal: 'press seven' })).toMatchObject({ status: 'completed' });

      expect(of('click_point')).toEqual([expect.objectContaining({ x: 10, y: 20 })]);
      expect(of('uia_act')).toEqual([]);
    });

  it.each([['Syv', 1], ['Otte', 0]] as const)(
    'for "seven" on a Danish keypad with "%s" chosen, presses %i times and keeps the open', async (chosen, presses) => {
      const h = start([], { pcPointModel: undefined, pcActPlanner: numeralPlanner('seven', chosen) },
        'Open the calculator and press seven.');
      h.pc.elements = ['Syv', 'Otte', 'Ni'].map((name, index) => ({ index, role: 'button', name }));
      const turn: PcTurn = {};
      await pcTurn.run(turn, async () => {
        await h.tool('pc_open', { target: 'app', value: 'calculator' });
        await h.tool('pc_act', { goal: 'press seven' }).catch(() => undefined);
      });

      expect(h.of('uia_act').map((args) => args.elementIndex)).toEqual(presses ? [0] : []);
      expect(turn.opened).toEqual(['Calculator']);
      if (!presses) expect(pcReport(turn, turn.refusal!)).toMatch(/^Opened Calculator\. .*did not click "Otte"/u);
    });

  // Synthetic answers to the real parser, for what the live request logged: refused before any input, after window_text.
  it.each([
    ['named, as the digit', {}, 'completed', undefined],
    ['named, as the digit and its role', { written: '7 button' }, 'completed', undefined],
    ['named, with no written name', { written: 'none' }, 'refused', 'name_missing'],
    ['described, with a written name', { intent: 'description' }, 'refused', 'name_conflict'],
    ['an unsure intent', { intentConfidence: 0.3 }, 'refused', 'intent_unsure'],
    ['an intent of none', { intent: 'none' }, 'refused', 'intent_none'],
  ] as const)('on "click the 7 button" the parser gives %s', async (_, said, outcome, reason) => {
    const steps: unknown[] = [];
    const h = start([], { pcPointModel: undefined, pcActPlanner: numeralPlanner('7', 'Seven', said),
      onPcActStep: (step: unknown) => steps.push(step) }, 'In the open Calculator window, click the 7 button.');
    h.pc.elements = [{ index: 0, role: 'button', name: 'Seven' }, { index: 1, role: 'button', name: 'Eight' }];
    const result = await h.tool('pc_act', { goal: 'click the 7 button' }).catch((error: unknown) => error);

    expect(h.of('uia_act')).toHaveLength(outcome === 'completed' ? 1 : 0);
    expect(steps.at(-1)).toMatchObject({ outcome: outcome === 'completed' ? 'completed' : 'refused' });
    if (reason) {
      expect(steps.at(-1)).toMatchObject({ action: 'blocked', reason });
      expect((result as Error).message).toContain('original PC request');
    }
  });

  // The point model may spell a key otherwise than Dan, or the window, does. Decision's named word binds the press.
  it.each([
    ['a typed digit and the point in words', 'Press 7', '7', '7', 'Seven'],
    ['a typed digit and the point with its role', 'Press 7', '7', '7', '7 button'],
    ['a spoken number and the window in words', 'Press seven', 'seven', 'Seven', '7'],
    ['a spoken number and the point in words', 'Press seven', 'seven', '7', 'Seven'],
    ['a spoken English number with its role', 'Press the seven key', 'seven key', 'Seven', '7'],
    ['a spoken Danish number with its role', 'Tryk på to knappen', 'to knappen', 'To', '2'],
    ['a Danish number word that is also a word', 'Tryk på to', 'to', 'To', '2'],
  ])('presses once for %s', async (_, said, written, shown, target) => {
    const h = start([{ ...point(10, 20, target), plan: [target], completes: true }, finished],
      { pcActPlanner: numeralPlanner(written, shown) }, said);
    h.pc.labels = [[shown, 10, 20], ['8', 40, 20]];

    expect(await h.act(said)).toMatchObject({ status: 'completed' });
    expect(h.of('click_point')).toEqual([expect.objectContaining({ x: 10, y: 20 })]);
  });

  it.each([
    ['another key than the one named', 'Press 7', '7', '7', [['7', 10, 20], ['8', 40, 20]], 'Eight', 40],
    ['an unrelated label that is also a Danish number word', 'Press 2', '2', '2', [['2', 10, 20], ['To', 40, 20]], '2', 40],
    ['the other of two labels of one key', 'Press 7', '7', '7', [['7', 10, 20], ['Seven', 40, 20]], 'Seven', 40],
  ] as const)('never presses %s', async (_, said, written, shown, labels, target, x) => {
    const h = start([{ ...point(x, 20, target), plan: [target], completes: true }, finished],
      { pcActPlanner: numeralPlanner(written, shown) }, said);
    h.pc.labels = labels.map(([text, at, y]) => [text, at, y] as [string, number, number]);

    await rejection(h.act(said));
    expect(h.of('click_point')).toEqual([]);
  });

  // The acceptance sentence: Decision may name "7" or "7 button", and the click model may spell the key three ways.
  it.each([['7'], ['7 button']].flatMap(written => [['7'], ['Seven'], ['7 button']].map(target => [written[0]!, target[0]!])))(
    'presses once for "In the open Calculator window, click the 7 button." named "%s", pointed at "%s"',
    async (written, target) => {
      const said = 'In the open Calculator window, click the 7 button.';
      const h = start([{ ...point(10, 20, target), plan: [target], completes: true }, finished],
        { pcActPlanner: numeralPlanner(written, '7') }, said);
      h.pc.labels = [['7', 10, 20], ['8', 40, 20]];

      expect(await h.act(said)).toMatchObject({ status: 'completed' });
      expect(h.of('click_point')).toEqual([expect.objectContaining({ x: 10, y: 20 })]);
    });

  it('never presses the other key when the role-bearing name is for 7', async () => {
    const said = 'In the open Calculator window, click the 7 button.';
    const h = start([{ ...point(40, 20, '8'), plan: ['8'], completes: true }, finished],
      { pcActPlanner: numeralPlanner('7 button', '7') }, said);
    h.pc.labels = [['7', 10, 20], ['8', 40, 20]];

    await rejection(h.act(said));
    expect(h.of('click_point')).toEqual([]);
  });

  it('says which check refused the intent before a click on the picture path', async () => {
    const steps: unknown[] = [];
    const refuse = async () => ({
      operation: 'blocked', confidence: 1, intent: { kind: 'none' }, refusal: 'name_missing',
    });
    const h = start([{ ...point(10, 20, '7'), plan: ['7'] }, finished],
      { pcActPlanner: { decide: refuse } as never, onPcActStep: (step: unknown) => steps.push(step) }, 'Press 7');
    h.pc.labels = [['7', 10, 20]];

    expect((await rejection(h.act('Press 7'))).message).toContain('original PC request');
    expect(h.of('click_point')).toEqual([]);
    expect(steps.at(-1)).toMatchObject({ outcome: 'refused', reason: 'name_missing' });
  });

  it('clicks the key Dan named by digit when the window names it in words', async () => {
    const said = 'In the open Calculator window, click the 7 button.';
    const h = start([], { pcPointModel: undefined, pcActPlanner: numeralPlanner('7', 'Seven') }, said);
    h.pc.elements = [{ index: 0, role: 'button', name: 'Seven' }, { index: 1, role: 'button', name: 'Eight' }];
    expect(await h.tool('pc_act', { goal: 'click the 7 button' })).toMatchObject({ status: 'completed' });
    expect(h.of('uia_act').map((args) => args.elementIndex)).toEqual([0]);
  });

  it.each([
    ['a list in words', ['seven'], '7'],
    ['a target in words', ['7'], 'Seven'],
    ['a list naming the key as a button', ['7 button'], '7'],
  ] as const)('presses the key once when the point model spells it differently: %s', async (_, plan, target) => {
    const said = 'Open the calculator and press seven.';
    const { tool, pc, of } = start([{ ...point(10, 20, target), plan: [...plan], completes: true }, finished],
      { pcActPlanner: numeralPlanner('seven') }, said);
    pc.labels = [['Calculator', 10, 5], ['7', 10, 20], ['8', 40, 20]];

    await tool('pc_open', { target: 'app', value: 'calculator' });
    expect(await tool('pc_act', { goal: 'press seven' })).toMatchObject({ status: 'completed' });
    expect(of('click_point')).toEqual([expect.objectContaining({ x: 10, y: 20 })]);
  });

  it('never clicks another digit than the one listed', async () => {
    const { tool, pc, of } = start([{ ...point(40, 20, 'Eight'), plan: ['seven'], completes: true }, finished],
      { pcActPlanner: numeralPlanner('seven') }, 'Open the calculator and press seven.');
    pc.labels = [['7', 10, 20], ['8', 40, 20]];

    await tool('pc_open', { target: 'app', value: 'calculator' });
    await rejection(tool('pc_act', { goal: 'press seven' }));
    expect(of('click_point')).toEqual([]);
  });

  describe('on a lift panel, not a calculator', () => {
    const panel = (points: PcPoint[], labels: [string, number, number][], pick?: number) => {
      const h = start(points, pick === undefined ? {} : { pcActPlanner: { decide: async () => ({
        intent: { kind: 'description' as const }, operation: 'click' as const, confidence: 1, targetIndex: pick,
        label: '7', completes: true,
      }) } as never }, 'Press 7');
      h.pc.labels = labels;
      if (pick === undefined) h.decisions.push({ label: '7', completes: true });
      return h;
    };
    const seven = (x: number, y = 20) => ({ ...point(x, y, '7'), plan: ['7'], completes: true });

    it.each([[10, 1], [40, 0]])('with an adjacent 17, a click at x=%i sends %i click(s)', async (x, sends) => {
      const h = panel([seven(x), finished], [['7', 10, 20], ['17', 40, 20]]);
      await h.act('Press 7').catch(() => undefined);
      expect(h.of('click_point')).toHaveLength(sends);
    });

    it('refuses to choose between two labels of one key', async () => {
      const h = panel([seven(10), finished], [['7', 10, 20], ['Seven', 70, 20]]);
      await rejection(h.act('Press 7'));
      expect(h.of('click_point')).toEqual([]);
    });

    it.each([[10, 0], [70, 1]])('with the chosen one of two labels, a click at x=%i sends %i click(s)', async (x, sends) => {
      const h = panel([seven(x), finished], [['7', 10, 20], ['Seven', 70, 20]], 1);
      await h.act('Press 7').catch(() => undefined);
      expect(h.of('click_point')).toEqual(sends ? [expect.objectContaining({ x: 70, y: 20 })] : []);
    });
  });
  type PicturePc = ReturnType<typeof start>['pc'];
  const sevenThenThree = (): PcPoint[] => [{ ...point(10, 20, '7'), plan: ['7', '3'] }, point(40, 20, '3', 2), finished];

  function twoKeys(points: PcPoint[]) {
    const h = start(points, {}, 'Press 7 then 3');
    h.pc.labels = [['7', 10, 20], ['3', 40, 20]];
    h.decisions.push({ label: '7', completes: false }, { label: '3', completes: true }, { label: '3', completes: true });
    return h;
  }

  const sevens = 'klik på 7';
  const repeated = 'tryk på 3 syv gange';
  const threes = (): PcPoint[] => [
    ...Array.from({ length: 7 }, (_, i) => ({ ...point(40, 20, '3', i + 1),
      ...(i === 0 ? { plan: Array<string>(7).fill('3') } : {}), completes: i === 6 })),
    finished,
  ];
  function keypad(said: string, points: PcPoint[], targetIndex = 0, times = 1) {
    const decide = vi.fn(async () => ({ intent: { kind: 'named' as const }, operation: 'click' as const, confidence: 1, targetIndex, times, completes: true as const }));
    const h = start(points, { pcActPlanner: { decide } }, said);
    h.pc.labels = [['7', 10, 20], ['3', 40, 20]];
    return { ...h, decide };
  }

  it.each([
    ['the wrong first list', threes()],
    ['the right label on the wrong key', [point(40, 20, '7'), finished]],
    ['the right key too many times', [{ ...point(10, 20, '7'), plan: ['7', '7'] }, point(10, 20, '7', 2), finished]],
  ] as const)('rejects %s before the first input', async (_, points) => {
    const { act, of } = keypad(sevens, [...points]);
    const receipt = await act(sevens).catch((error: unknown) => error);
    expect(of('click_point')).toHaveLength(0);
    expect(receipt).toBeInstanceOf(ToolRefusal);
  });

  it('does not confirm a press from an immediate done', async () => {
    const { act, of } = keypad(sevens, [finished]);
    expect(await act(sevens)).toMatchObject({ status: 'unverified', submission: 'not_attempted' });
    expect(of('click_point')).toHaveLength(0);
  });

  it('refuses another route after a bad first point without buying a different decision', async () => {
    const { act, pc, of, decide } = keypad(sevens, [point(40, 20, '7'), { kind: 'other' }]);
    pc.elements = [{ index: 0, role: 'button', name: '3' }];
    await rejection(act(sevens));
    await rejection(act('Click 3 by control instead'));
    expect(decide).toHaveBeenCalledTimes(1);
    expect([...of('uia_act'), ...of('click_point')]).toEqual([]);
  });

  it('can locate a corrected point on a retry without changing the original intent', async () => {
    const { act, of, decide, taken } = keypad(sevens, [point(40, 20, '7'), point(10, 20, '7'), finished]);
    await rejection(act(sevens));
    expect(await act('Press the key')).toMatchObject({ status: 'completed' });
    expect(decide).toHaveBeenCalledTimes(1);
    expect(of('click_point')).toEqual([{ snapshotId: taken[1], x: 10, y: 20, confirmed: false }]);
  });

  it('keeps an icon available without text or an accessibility control', async () => {
    const { act, of } = triangle([point(61, 26, 'green triangle'), finished], 61, 26);
    expect(await act('Select the green triangle')).toMatchObject({ status: 'completed' });
    expect(of('click_point')).toHaveLength(1);
  });

  it('presses the same target seven times when requested, reading the request once', async () => {
    const { act, of, decide } = keypad(repeated, threes(), 1, 7);
    expect(await act('Press the key')).toMatchObject({ status: 'completed', submission: 'unverified' });
    expect(of('click_point')).toHaveLength(7);
    expect(decide).toHaveBeenCalledTimes(1);
    expect(decide).toHaveBeenCalledWith(expect.objectContaining({ goal: repeated }), expect.anything());
  });

  it('does not click a displaced key on the next frame', async () => {
    const { act, of, pc } = keypad(repeated, threes(), 1, 7);
    const redraw = pc.onClick;
    pc.onClick = () => { redraw(); pc.labels = [['7', 40, 20], ['3', 10, 20]]; };
    expect(await act(repeated)).toMatchObject({ status: 'unverified' });
    expect(of('click_point')).toHaveLength(1);
  });

  it.each(['Press left 7 twice', 'Press left 7 then left 7'])('keeps the same repeated identity for %s', async goal => {
    const { pc, of, act, decide } = keypad(goal, [
      { ...point(10, 20, '7'), plan: ['7', '7'] }, point(10, 20, '7', 2), finished,
    ], 0, 2);
    pc.labels = [['7', 10, 20], ['7', 40, 20]];
    expect(await act(goal)).toMatchObject({ status: 'completed' });
    expect(of('click_point').map(row => row.x)).toEqual([10, 10]);
    expect(decide).toHaveBeenCalledTimes(1);
  });

  it('retains the chosen duplicate through repeated presses', async () => {
    const { pc, of, act } = keypad('Press left 7 twice', [
      { ...point(10, 20, '7'), plan: ['7', '7'] }, point(40, 20, '7', 2), finished,
    ], 0, 2);
    pc.labels = [['7', 10, 20], ['7', 40, 20]];
    expect(await act('Press left 7 twice')).toMatchObject({ status: 'unverified' });
    expect(of('click_point')).toHaveLength(1);
  });

  it('never promotes an unlocated written label to an icon', async () => {
    const { act, of } = start([point(40, 20, '7'), finished], {
      pcActPlanner: { decide: async () => ({ intent: { kind: 'named' as const }, operation: 'click', label: '7', confidence: 1 }) },
    }, sevens);
    await rejection(act(sevens));
    expect(of('click_point')).toHaveLength(0);
  });

  it('distinguishes two controls with the same label by the independently chosen box', async () => {
    const { act, of, pc } = keypad('Press the left 7', [point(40, 20, '7'), finished]);
    pc.labels = [['7', 10, 20], ['7', 40, 20]];
    await rejection(act('Press the left 7'));
    expect(of('click_point')).toHaveLength(0);
  });

  it('grounds a painted label at a varying position without an accessibility name', async () => {
    const text = 'Token' + randomUUID().slice(0, 6).replace(/\d/gu, 'x');
    const x = 10 + Math.floor(Math.random() * 75);
    const y = 10 + Math.floor(Math.random() * 55);
    const { act, of, pc, taken } = keypad(`Click ${text}`, [point(x, y, text), finished]);
    pc.labels = [[text, x, y]];
    pc.elements = Array.from({ length: 60 }, (_, index) => ({ index, name: `Ordinary ${index}`, role: 'button' }));
    expect(await act(`Click ${text}`)).toMatchObject({ status: 'completed' });
    expect(of('click_point')).toEqual([{ snapshotId: taken[0], x, y, confirmed: false }]);
  });

  it.each(['icons', 'identical labels', 'tab', 'user input'])('does not rebind the picture after a silent change of %s', async (change) => {
    const icon = change !== 'identical labels';
    const goal = icon ? 'Select the green triangle' : 'Click the left 7';
    const replies = [point(10, 20, icon ? 'green triangle' : '7'), finished];
    const { act, pc, of, performed } = icon ? triangle(replies, 10, 20) : keypad(goal, replies);
    if (!icon) pc.labels = [['7', 10, 20], ['7', 40, 20]];
    pc.onAsk = () => {
      if (change === 'tab') pc.tabs++;
      else if (change === 'user input') pc.userInput++;
      else pc.onClick(); // redraw without changing the app, title, size or user-input counter
    };
    await rejection(act(goal));
    await rejection(act(goal));
    expect(performed).not.toContain('click_point');
    expect(of('window_text')).toHaveLength(0);
    expect(of('window_capture')).toHaveLength(1);
  });

  describe('checking the window without listing its controls (#2800)', () => {
    const press = (light = true) => {
      const h = keypad('Press 7', [point(10, 20, '7'), finished]);
      h.pc.light = light;
      return h;
    };
    // A picture click checks the window before and after the picture, and again right before the click.
    const atCheck = (h: ReturnType<typeof press>, nth: number, change: () => void) => {
      let seen = 0;
      h.pc.onSend = (_, windowOnly) => { if (windowOnly && ++seen === nth) change(); };
    };

    it.each([['an app that lists none for a check', true], ['an older app that ignores the request', false]])(
      'presses once with %s, and asks every look it acts on for the controls', async (_, light) => {
        const h = press(light);
        h.pc.elements = [{ index: 0, role: 'button', name: '7' }];
        expect(await h.act('Press 7')).toMatchObject({ status: 'completed' });
        expect(h.marked).toEqual(['active_window', 'uia_snapshot', 'uia_snapshot*', 'window_capture', 'uia_snapshot*',
          'uia_snapshot*', 'click_point', 'uia_snapshot', 'uia_snapshot', 'window_capture', 'uia_snapshot',
          'active_window']);
        expect(h.of('uia_snapshot')).toEqual(Array(7).fill({ windowId: h.target }));
        // The click stays bound to the picture the model pointed at.
        expect(h.of('click_point')).toEqual([expect.objectContaining({ snapshotId: h.taken[0] })]);
        // controlIdentity stays on the frame, so an app that ignores windowOnly reads as it did before.
        expect(h.checks).toHaveLength(3);
        for (const frame of h.checks) {
          expect(frame).toMatchObject({ command: 'uia_snapshot', windowOnly: true, controlIdentity: true });
        }
      });

    it.each<[string, (h: ReturnType<typeof press>) => void]>([
      ['another window took the front', h => { Object.assign(h.front, { windowId: randomUUID(), title: 'Save as' }); }],
      ['another app is in that window', h => { h.front.application = 'spotify'; }],
      ['a blocked browser is in that window', h => { h.front.application = 'msedge'; }],
      ['Dan used the mouse or keyboard', h => { h.pc.userInput++; }],
    ])('clicks nothing when a check finds that %s', async (_, change) => {
      for (const nth of [1, 2, 3]) {
        const h = press();
        atCheck(h, nth, () => change(h));
        await rejection(h.act('Press 7'));
        // Only the check before the click comes after a model has seen the picture.
        expect(h.asked).toHaveLength(nth === 3 ? 1 : 0);
        expect(h.of('click_point')).toHaveLength(0);
      }
    });

    it('sends nothing more once Stop arrives with a check still open', async () => {
      const h = press();
      const stop = new AbortController();
      let before = 0;
      atCheck(h, 3, () => { before = h.sent.length; stop.abort(); });
      await rejection(h.act('Press 7', '401', stop.signal));
      expect(before).toBeGreaterThan(0);
      expect(h.sent).toHaveLength(before);
    });

    it('does not click again after a click the PC could not confirm', async () => {
      const h = press();
      h.pc.failed = true;
      await h.act('Press 7').catch(() => {});
      await h.act('Press 7').catch(() => {});
      expect(h.of('click_point')).toHaveLength(1);
    });

    // Runs a turn's call on a fake clock, so the PC's reply times decide what each picture can show.
    const settled = async <T>(run: Promise<T>) => {
      let done = false;
      const outcome = run.then(value => ({ value }), (error: Error) => ({ error })).finally(() => { done = true; });
      while (!done) await vi.advanceTimersByTimeAsync(10);
      return outcome;
    };

    it('still sees a result that shows late, as the checks after the click read in full', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const h = press();
        // A full read takes 100 ms and a check for the app alone 1 ms.
        h.pc.delay = (command, windowOnly) => command === 'uia_snapshot' ? windowOnly ? 1 : 100 : 0;
        const redraw = h.pc.onClick;
        // Shows between where lighter checks would take the late picture (about 1.7 s) and where full ones do (2 s).
        h.pc.onClick = () => { setTimeout(() => { redraw(); h.pc.labels = [...h.pc.labels, ['7', 90, 70]]; }, 1_850); };

        expect(await settled(h.act('Press 7'))).toMatchObject({ value: { status: 'completed' } });
        expect(h.of('click_point')).toHaveLength(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('reads in full after a click whose receipt never came, claims nothing and does not click again', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const h = press();
        h.pc.delay = command => command === 'click_point' ? null : 0;

        const first = await settled(h.act('Press 7'));
        expect('value' in first ? first.value : undefined).not.toMatchObject({ status: 'completed' });
        await settled(h.act('Press 7'));

        expect(h.of('click_point')).toHaveLength(1);
        const after = h.marked.slice(h.marked.indexOf('click_point') + 1);
        expect(after).toContain('window_capture');
        expect(after).not.toContain('uia_snapshot*');
      } finally {
        vi.useRealTimers();
      }
    });

    it('reads in full once another tool of the request has sent input', async () => {
      const h = press();
      await h.tool('pc_media', { action: 'mute' });
      await h.act('Press 7');

      expect(h.of('click_point')).toHaveLength(1);
      expect(h.checks).toEqual([]);
    });

    it('lists the controls for Chrome, where the tab has to be read', async () => {
      const h = start([], {
        pcActPlanner: { decide: async () => ({ operation: 'click', confidence: 1, targetIndex: 0,
          intent: { kind: 'description' } }) } as never,
        pcActVisionModel: { locateElements: async () => [
          { index: 0, role: 'button', name: 'Brush', bounds: { x: 0.1, y: 0.1, width: 0.2, height: 0.1 } },
        ] },
      });
      Object.assign(h.front, { application: 'chrome', title: 'Numbers - Google Chrome' });
      await h.act('Click the brush');
      expect(h.of('click_point')).toHaveLength(1);
      expect(h.marked).toContain('window_capture');
      expect(h.checks).toEqual([]);
    });

    it('asks a direct window read for the controls', async () => {
      const h = press();
      await h.tool('pc_active_window', {});
      expect(h.marked).toEqual(['uia_snapshot', 'active_window', 'uia_snapshot']);
    });
  });

  it('charges one serial decision after localization, separately from the combined capture', async () => {
    // Synthetic stage costs. The second picture verifies the click and needs no second decision.
    const stages: [string, number][] = [];
    let ms = 0;
    const mark = (stage: string, duration: number) => { stages.push([stage, ms]); ms += duration; };
    const decide = vi.fn(async () => {
      mark('decision', 80);
      return { intent: { kind: 'named' as const }, operation: 'click' as const, confidence: 1, targetIndex: 0, times: 1, completes: true as const };
    });
    const { pc, act } = start([point(10, 20, '7'), finished], { pcActPlanner: { decide } }, sevens);
    pc.labels = [['7', 10, 20]];
    pc.onCapture = () => mark('capture', 20);
    pc.onAsk = () => mark('point', 100);
    const redraw = pc.onClick;
    pc.onClick = () => { mark('input', 0); redraw(); };
    expect(await act(sevens)).toMatchObject({ status: 'completed' });
    expect(stages).toEqual([
      ['capture', 0], ['point', 20], ['decision', 120], ['input', 200], ['capture', 200], ['point', 220],
    ]);
  });

  it('uses only the ordinary planner for an initial other with readable text', async () => {
    const steps = [{ intent: { kind: 'text' as const }, operation: 'type' as const, targetIndex: 0, text: 'hello', confidence: 1, final: true as const }];
    const decide = vi.fn(async () => steps.shift()!);
    const goal = 'Type "hello"';
    const { act, pc, of } = start([{ kind: 'other' }], { pcActPlanner: { decide } }, goal);
    pc.labels = [['Caption', 10, 20]];
    pc.elements = [{ role: 'edit', name: 'Editor', index: 0 }];
    expect(await act(goal)).toMatchObject({ status: 'completed', textEntered: true });
    expect(decide).toHaveBeenCalledTimes(1);
    expect(of('uia_act')).toHaveLength(1);
  });

  it('stops when the host stops reporting its input counter', async () => {
    const { act, of, pc } = twoKeys(sevenThenThree());
    const redraw = pc.onClick;
    pc.onClick = () => { redraw(); pc.reportInput = false; };
    expect(await act('Press 7 then 3')).toMatchObject({ status: 'unverified' });
    await rejection(act('Press 7 then 3'));
    expect(of('click_point')).toHaveLength(1);
  });

  it('stops before dispatch on an older host with no counter at all', async () => {
    const { act, of, performed, pc } = twoKeys(sevenThenThree());
    pc.reportInput = false;
    await rejection(act('Press 7 then 3'));
    await rejection(act('Press 7 then 3'));
    expect(of('click_point')).toHaveLength(0);
    expect(performed).not.toContain('click_point');
  });

  it.each<[string, number, (pc: PicturePc, takeOver: () => void) => void]>([
    ['in the pause before the next picture', 1, (pc, takeOver) => {
      const redraw = pc.onClick;
      pc.onClick = () => { redraw(); setTimeout(takeOver, 50); };
    }],
    ['while an unchanged window is pictured again', 1, (pc, takeOver) => {
      let pictures = 0;
      pc.onClick = () => undefined;
      pc.onCapture = () => { if (++pictures === 2) takeOver(); };
    }],
    ['after the next picture was taken', 1, (pc, takeOver) => {
      let asks = 0;
      pc.onAsk = () => { if (++asks === 2) takeOver(); };
    }],
    ['as the next click reaches the PC', 2, (pc, takeOver) => {
      let clicks = 0;
      pc.onSend = (command) => { if (command === 'click_point' && ++clicks === 2) takeOver(); };
    }],
  ])('sends nothing more for a request once Dan uses the PC %s', async (_, attempts, arrange) => {
    const points = sevenThenThree();
    const { act, tool, pc, of, performed } = twoKeys(points);
    const clicked = () => performed.filter((command) => command === 'click_point').length;
    arrange(pc, () => { pc.userInput += 1; });

    expect(await act('Press 7 then 3')).toMatchObject({
      status: 'unverified', result: expect.stringContaining('mouse or keyboard was used'),
    });
    expect((await rejection(act('Press 7 then 3'))).message).toContain('mouse or keyboard was used');
    expect((await rejection(tool('pc_media', { action: 'mute' }))).message).toContain('mouse or keyboard was used');
    expect(of('click_point')).toHaveLength(attempts);
    expect(clicked()).toBe(1);
    expect(performed).not.toContain('media');

    // What Dan says next is a new request.
    points.splice(0, points.length, point(40, 20, '3'), finished);
    await act('Press 3', '402');
    expect(clicked()).toBe(2);
  });

  it('clicks nothing more once Stop arrives in the pause before the next picture', async () => {
    const stop = new AbortController();
    const { act, pc, of } = twoKeys(sevenThenThree());
    const redraw = pc.onClick;
    pc.onClick = () => { redraw(); setTimeout(() => stop.abort(), 50); };

    await rejection(act('Press 7 then 3', '401', stop.signal));
    expect(of('click_point')).toHaveLength(1);
  });

  it.each(['none', 'other'] as const)(
    'sends nothing more for a request that ends unproven when the model then answers %s', async (kind) => {
      const points: PcPoint[] = [{ ...point(10, 20, '7'), plan: ['7', '3'] }, { kind }, point(40, 20, '3', 2), finished];
      const { act, of } = twoKeys(points);

      expect(await act('Press 7 then 3')).toMatchObject({ status: 'unverified' });
      expect((await rejection(act('Press 7 then 3'))).message).toContain('could not verify');
      expect(of('click_point')).toHaveLength(1);
    });

  it.each(['done', 'other'] as const)('keeps an unchanged click unverified on retry via %s', async (kind) => {
    const choices = [{ intent: { kind: 'named' as const }, operation: 'click' as const, label: '7', confidence: 1 }, { operation: 'done' as const, confidence: 1 }];
    const { act, pc, of, fromWindows } = start([point(10, 20, '7'), finished, { kind }],
      { pcActPlanner: { decide: async () => choices.shift()! } }, 'klik på 7');
    const turn: PcTurn = {};
    pc.labels = [['7', 10, 20]];
    pc.onClick = () => undefined;
    const press = () => fromWindows(turn, () => act('klik på 7'));
    expect(await press()).toMatchObject({ status: 'unverified', submission: 'unverified' });
    expect(await press()).toMatchObject({ status: 'unverified', submission: 'unverified' });
    expect(turn.unconfirmed).toBe(true);
    expect(of('click_point')).toHaveLength(1);
    expect(of('uia_act')).toHaveLength(0);
  });

  it('sends no key another way after a click in the picture ends unproven', async () => {
    const enter = { operation: 'keys', confidence: 1, keys: ['Enter'] };
    const choices = [{ intent: { kind: 'description' }, operation: 'click', label: '=', confidence: 1 }, enter];
    const { act, of, pc } = start(
      [{ ...point(10, 20, '='), plan: ['='] }, { kind: 'other' }, { kind: 'other' }],
      { pcActPlanner: { decide: async () => choices.shift() } as never }, 'Press equals');
    pc.labels = [['=', 10, 20]];

    expect(await act('Press equals')).toMatchObject({ status: 'unverified' });
    expect((await rejection(act('Press equals'))).message).toContain('could not verify');
    expect(of('uia_act')).toEqual([]);
  });

  // A second window of the same app and title stands in front, which only its id tells apart.
  it.each<[string, number, (pc: PicturePc, takeOver: () => void) => void]>([
    ['once the picture was read', 0, (pc, takeOver) => {
      let asks = 0;
      pc.onAsk = () => { if (++asks === 1) takeOver(); };
    }],
    ['with physical input during inference', 0, (pc, takeOver) => {
      pc.onAsk = () => { pc.userInput += 1; takeOver(); };
    }],
    ['after the first click', 1, (pc, takeOver) => {
      const redraw = pc.onClick;
      pc.onClick = () => { redraw(); takeOver(); };
    }],
    ['as the click reaches the PC, which refuses it as stale', 1, (pc, takeOver) => {
      pc.onSend = (command) => { if (command === 'click_point') { pc.stale = true; takeOver(); } };
    }],
  ])('neither clicks in another window nor brings the first back once it took over %s', async (_, clicks, arrange) => {
    const { act, tool, fromWindows, front, pc, of } = twoKeys(sevenThenThree());
    const turn: PcTurn = {};
    arrange(pc, () => { front.windowId = randomUUID(); });
    const press = () => fromWindows(turn, () => act('Press 7 then 3'));

    await press().catch(() => undefined);
    await rejection(press());
    await rejection(fromWindows(turn, () => tool('pc_open', { target: 'window', value: 'Calculator' })));

    expect(of('click_point')).toHaveLength(clicks);
    expect(of('focus_window')).toEqual([]);
  });

  it('retries a failed run only in the window it was working in, and brings nothing back once it is gone', async () => {
    const { act, tool, front, pc, of } = start([point(10, 20, '7'), finished], {}, 'Press 7');
    let asks = 0;
    pc.onAsk = () => { if (++asks === 1) throw new Error('The model is down'); };
    await rejection(act('Press 7'));
    front.windowId = randomUUID();

    expect((await rejection(act('Press 7'))).message).toContain('window this task started in');
    await rejection(tool('pc_open', { target: 'window', value: 'Calculator' }));
    expect(of('click_point')).toEqual([]);
    expect(of('focus_window')).toEqual([]);
  });

  it('leaves the request free to open a window again after a finished run lost the front', async () => {
    const { act, tool, front, pc, of } = labelled('7', [point(10, 20, '7'), finished]);
    let asks = 0;
    pc.onAsk = () => { if (++asks === 2) front.windowId = randomUUID(); };

    expect(await act('Press 7')).toMatchObject({ status: 'completed' });
    await tool('pc_open', { target: 'window', value: 'Calculator' });

    expect(of('click_point')).toHaveLength(1);
    expect(of('focus_window')).toHaveLength(1);
  });

  it('clicks each point read from the target window until the request looks done', async () => {
    const { act, asked, listed, taken, of, decide, target, decisions, pc } = start(
      [{ ...point(10, 20, 'Five'), plan: ['Five', '='] }, point(30, 40, '=', 2), finished]);
    pc.labels = [['Five', 10, 20], ['=', 30, 40]];
    decisions.push({ label: 'Five', completes: false }, { label: '=', completes: true });

    expect(await act()).toEqual({
      status: 'completed', steps: 3, textEntered: false, submission: 'unverified',
      result: 'Jarvis clicked "Five", then "=". From the window it judged the request done.',
    });

    expect(asked).toEqual([
      { goal: 'Click five then equals', view: 0, clicked: [] },
      { goal: 'Click five then equals', view: 1, clicked: ['Five'] },
      { goal: 'Click five then equals', view: 2, clicked: ['Five', '='] },
    ]);
    // Every later look is told the first list and how far it has got.
    expect(listed).toEqual([
      undefined, { targets: ['Five', '='], made: 1 }, { targets: ['Five', '='], made: 2 },
    ]);
    expect(of('click_point')).toEqual([
      { snapshotId: taken[0], x: 10, y: 20, confirmed: false },
      { snapshotId: taken[1], x: 30, y: 40, confirmed: false },
    ]);
    expect(of('window_capture')).toEqual(Array(3).fill({ windowId: target, withText: true }));
    expect(decide).toHaveBeenCalledTimes(2);
  });

  it('does not click the same point again on a window that did not change', async () => {
    const { act, pc, of } = labelled('Five', [point(10, 20, 'Five'), point(12, 21, 'Five')]);
    pc.onClick = () => undefined;

    expect(await act()).toMatchObject({
      status: 'unverified', result: 'Jarvis clicked "Five". The window did not change, so it did not click there again.',
    });
    expect(of('click_point')).toHaveLength(1);
  });

  it('leaves a request that needs typing to the planner before anything is clicked', async () => {
    const decide = vi.fn(async () => ({ operation: 'done' as const, confidence: 1 }));
    const { act, of } = start([{ kind: 'other' }], { pcActPlanner: { decide } });

    await act('Search the window for milk');

    expect(decide).toHaveBeenCalled();
    expect(of('click_point')).toEqual([]);
  });

  it('does not retry a click the PC refused as stale', async () => {
    const { act, pc, of } = labelled('Five', [point(10, 20, 'Five')]);
    pc.stale = true;

    expect((await rejection(act())).message).toContain('did not click and will not retry');
    expect(of('click_point')).toHaveLength(1);
  });

  it.each(['before the first click', 'between two clicks'])(
    'sends nothing more for a request once Dan takes over %s', async (when) => {
      const points: PcPoint[] = [{ ...point(10, 20, 'Five'), plan: ['Five', '='] }, point(30, 40, '=', 2)];
      const { act, pc, of, taken, decisions } = start(points);
      pc.labels = [['Five', 10, 20], ['=', 30, 40]];
      decisions.push({ label: 'Five', completes: false }, { label: '=', completes: true }, { label: '=', completes: true });
      const redraw = pc.onClick;
      pc.stale = when === 'before the first click';
      pc.onClick = () => { redraw(); pc.stale = true; };
      await act().catch(() => undefined);
      const sent = of('click_point').length;
      const pictures = taken.length;
      pc.stale = false;

      expect((await rejection(act('Press equals'))).message).toContain('mouse or keyboard was used');
      expect(of('click_point')).toHaveLength(sent);
      expect(taken).toHaveLength(pictures);

      // What Dan says next is a new request.
      points.splice(0, points.length, point(30, 40, '='), finished);
      pc.onClick = redraw;
      await act('Press equals', '402').catch(() => undefined);
      expect(of('click_point').length).toBeGreaterThan(sent);
    });

  it('clicks nothing once Stop arrives while the model is reading the picture', async () => {
    const stop = new AbortController();
    const { act, of } = start([], {
      pcPointModel: { next: async () => { stop.abort(); return point(10, 20, 'Five'); } },
    });

    expect((await rejection(act(undefined, undefined, stop.signal))).message).toBe('PC task stopped before completion.');
    expect(of('click_point')).toEqual([]);
  });

  it('clicks no further once another window takes the front', async () => {
    const { act, pc, front, of, target } = labelled('Five', [point(10, 20, 'Five'), point(30, 40, 'Equals')]);
    pc.onClick = () => { Object.assign(front, { windowId: randomUUID(), title: 'Save as' }); };

    expect(await act()).toMatchObject({
      status: 'unverified', result: expect.stringMatching(/^Jarvis clicked "Five"\. .+ so it stopped/u),
    });
    expect(of('click_point')).toHaveLength(1);
    expect(of('window_capture')).toEqual([{ windowId: target, withText: true }]);
  });

  it('asks before a click that deletes, and clicks nothing when refused', async () => {
    const refusing = start([point(5, 5, 'Delete')], {
      runRequested: async () => { throw new ToolRefusal('Dan said no.'); },
    });
    refusing.pc.labels = [['Delete', 5, 5]];
    refusing.decisions.push({ label: 'Delete' });
    expect((await rejection(refusing.act('Click Delete'))).message).toBe('Dan said no.');
    expect(refusing.of('click_point')).toEqual([]);

    const approved: string[] = [];
    const allowing = start([point(5, 5, 'Delete'), finished], {
      runRequested: async (summary, action) => { approved.push(summary); return action(); },
    });
    allowing.pc.labels = [['Delete', 5, 5]];
    allowing.decisions.push({ label: 'Delete' });
    await allowing.act('Click Delete');
    expect(approved).toEqual(['Click "Delete" in applicationframehost.']);
    expect(allowing.of('click_point')).toEqual([expect.objectContaining({ confirmed: true })]);
  });

  it('independent single effect after redraw', async () => { const {act,of}=labelled('3', [...Array.from({length:9},(_,i)=>point(10+i%3,20+i%2,'3')),finished]); await act('Klik nu på 3'); expect(of('click_point')).toHaveLength(1); });

  it('does not click again when the same request is repeated in one turn', async () => {
    const { act, of } = labelled('Five', [point(10, 20, 'Five'), finished, point(10, 20, 'Five')]);
    await act('Click five');

    expect((await rejection(act('Click five'))).message).toContain('did not click again');
    expect(of('click_point')).toHaveLength(1);
  });

  // The Calculator failure: the display redraws after the press, so neither an unchanged picture nor the spot of the
  // click gives a second press away.
  it.each([
    ['names the same step again, under another name and a few pixels off', point(13, 22, 'Three')],
    ['claims a further step it did not list at first', { ...point(60, 70, 'Tre', 2), plan: ['3', 'Tre'] }],
  ])('presses once for one requested press when the model %s', async (_, again) => {
    const { act, asked, sent, of } = labelled('3', [point(10, 20, '3'), again], 'Klik nu på 3');

    expect(await act('Klik nu på 3')).toMatchObject({
      status: 'unverified', result: 'Jarvis clicked "3". It did not click that again; check what it did.',
    });

    expect(asked.map((entry) => entry.view)).toEqual([0, 1]);
    expect(of('click_point')).toEqual([expect.objectContaining({ x: 10, y: 20 })]);
    const after = sent.map((entry) => entry.command)
      .slice(sent.findIndex((entry) => entry.command === 'click_point') + 1);
    expect(after).toContain('window_capture');
    expect(after.filter((command) => !['active_window', 'uia_snapshot', 'window_capture'].includes(command)))
      .toEqual([]);
  });

  it('adds no press from a later call of the turn, however it words the goal and names the key', async () => {
    const { act, of } = labelled('3', [point(10, 20, '3'), finished, point(13, 22, 'Three')], 'Klik nu på 3');

    expect(await act('Klik nu på 3')).toMatchObject({ status: 'completed' });
    expect((await rejection(act('Press three'))).message).toContain('did not click again');
    expect(of('click_point')).toHaveLength(1);
  });

  // The first count was wrong, and the next picture has the key under another name somewhere else.
  it.each([['gives no list', ''], ['lists one press', '"plan":["7"],']])(
    'presses once when the model %s but counts two and then finds the key renamed and moved', async (_, plan) => {
      const answer = (given: string) => readPoint(`{${given}}`, 100, 80);
      const { act, of } = labelled('7', [
        answer(`${plan}"x":10,"y":20,"target":"7","step":1,"steps":2`),
        answer('"x":70,"y":60,"target":"Seven","step":2,"steps":2'), finished,
      ], 'Press 7');

      expect(await act('Press 7')).toMatchObject({ status: 'unverified' });
      expect(of('click_point')).toEqual([expect.objectContaining({ x: 10, y: 20 })]);
    });

  it('presses every requested step of a sequence, the same key twice and across two calls', async () => {
    const { act, asked, listed, of, pc, decisions } = start([
      { ...point(10, 20, '5'), plan: ['5', '+', '5', '='] }, point(40, 20, '+', 2), finished,
      point(10, 20, '5', 3), { ...point(70, 70, '=', 4), completes: true }, finished,
    ], {}, 'Tast 5 + 5 =');
    pc.labels = [['5', 10, 20], ['+', 40, 20], ['=', 70, 70]];
    decisions.push({ label: '5', times: 2, completes: false }, { label: '+', completes: false },
      { label: '5', times: 2, completes: false }, { label: '=', completes: true });

    expect(await act('Tast 5 +')).toMatchObject({
      status: 'completed', result: expect.stringContaining('judged this part done after 2 of 4 planned clicks'),
    });
    expect(await act('Tast 5 =')).toMatchObject({ status: 'completed' });

    expect(of('click_point').map(({ x, y }) => [x, y])).toEqual([[10, 20], [40, 20], [10, 20], [70, 70]]);
    // The second call numbers on from the first because it is told the list and what that one clicked.
    expect(asked[3]!.clicked).toEqual(['5', '+']);
    expect(listed[3]).toEqual({ targets: ['5', '+', '5', '='], made: 2 });
  });

  it('does not spend a later repeat before the intervening control', async () => {
    const { pc, decisions, act, of } = start([
      { ...point(10, 20, '5'), plan: ['5', '5', '+'] }, point(10, 20, '5', 2), point(40, 20, '+', 3),
    ], {}, 'Press 5 + 5');
    pc.labels = [['5', 10, 20], ['+', 40, 20]];
    decisions.push({ label: '5', times: 2, completes: false }, { label: '+', completes: false });
    expect(await act('Press 5 + 5')).toMatchObject({ status: 'unverified' });
    expect(of('click_point')).toHaveLength(1);
  });

  it('presses Play and then Pause where both sit at one spot', async () => {
    const { act, of, pc, decisions } = start([
      { ...point(50, 50, 'Play'), plan: ['Play', 'Pause'] }, { ...point(50, 50, 'Pause', 2), completes: true }, finished,
    ], {}, 'Press Play then Pause');

    pc.labels = [['Play', 50, 50]];
    const redraw = pc.onClick;
    pc.onClick = () => { redraw(); pc.labels = [['Pause', 50, 50]]; };
    decisions.push({ label: 'Play', completes: false }, { label: 'Pause', completes: true });
    expect(await act('Press Play then Pause')).toMatchObject({ status: 'completed' });
    expect(of('click_point').map(({ x, y }) => [x, y])).toEqual([[50, 50], [50, 50]]);
  });

  it.each([
    ['skips a planned click', point(70, 70, '=', 3)],
    ['names something else as the next one', point(40, 20, 'Clear', 2)],
  ])('stops without another press when the model %s', async (_, next) => {
    const { act, of, decisions, pc } = start([{ ...point(10, 20, '5'), plan: ['5', '+', '='] }, next], {}, 'Tast 5 + =');
    pc.labels = [['5', 10, 20]];
    decisions.push({ label: '5', completes: false });

    expect(await act('Tast 5 + =')).toMatchObject({
      status: 'unverified',
      result: 'Jarvis clicked "5". Then the next click did not match what was asked, so it stopped.',
    });
    expect(of('click_point')).toHaveLength(1);
  });

  it('does not call a request done while planned clicks are left', async () => {
    const { act, of, decisions, pc } = start([{ ...point(10, 20, '5'), plan: ['5', '='] }, finished], {}, 'Tast 5 =');
    pc.labels = [['5', 10, 20]];
    decisions.push({ label: '5', completes: false });

    expect(await act('Tast 5 =')).toMatchObject({
      status: 'unverified', result: expect.stringContaining('after 1 of 2 planned clicks, so check it.'),
    });
    expect(of('click_point')).toHaveLength(1);
  });

  it.each(['Press 7', 'Press the 7 key'])(
    'rejects a repeated press before sending when the independent decision allows one (%s)',
    async (goal) => {
      const again = point(70, 60, '7', 2);
      const { act, of } = start(
        [{ ...point(10, 20, '7'), plan: ['7', '7'], completes: true }, again, again], {}, 'Press 7');

      expect((await rejection(act(goal))).message).toContain('number of presses');
      await rejection(act('Press seven'));
      expect(of('click_point')).toHaveLength(0);
    });

  it('lets the next part follow a click the model called last for its own part', async () => {
    const { act, of, decisions, pc } = start([
      { ...point(10, 20, 'Play'), plan: ['Play', 'Pause'], completes: true }, finished,
      { ...point(40, 20, 'Pause', 2), completes: true }, finished,
    ], {}, 'Press Play then Pause');

    pc.labels = [['Play', 10, 20], ['Pause', 40, 20]];
    decisions.push({ label: 'Play', completes: false }, { label: 'Pause', completes: true });
    expect(await act('Press Play')).toMatchObject({ status: 'completed' });
    expect(await act('Press Pause')).toMatchObject({ status: 'completed' });
    expect(of('click_point')).toHaveLength(2);
  });

  it('holds a press by control to the clicks listed from the picture', async () => {
    const press = { intent: { kind: 'named' as const }, operation: 'click', confidence: 1, targetIndex: 0 };
    const steps: object[] = [{ intent: { kind: 'named' as const }, operation: 'click', confidence: 1, label: 'Five', completes: false }, press, { operation: 'done', confidence: 1 }, press];
    const { act, pc, of } = start(
      [{ ...point(10, 20, 'Five'), plan: ['Five', 'Equals'] }, finished, { kind: 'other' }, { kind: 'other' }],
      { pcActPlanner: { decide: async () => steps.shift()! } as never }, 'Click five then equals');
    pc.labels = [['Five', 10, 20]];
    await act('Click five');

    pc.elements = [{ index: 0, role: 'button', name: 'Equals' }];
    await act('Click equals');
    expect(of('uia_act')).toHaveLength(1);

    pc.elements = [{ index: 0, role: 'button', name: 'History' }];
    expect((await rejection(act('Click history'))).message).toContain('already made every click');
    expect(of('uia_act')).toHaveLength(1);
  });

  it('counts a press by control against a first list read from a later picture', async () => {
    const steps: object[] = [{ intent: { kind: 'named' as const }, operation: 'click', confidence: 1, targetIndex: 0 }, { operation: 'done', confidence: 1 }];
    const { act, pc, of } = start(
      [{ kind: 'other' }, { ...point(10, 20, 'Equals', 2), plan: ['Equals', 'Equals'] }, finished],
      { pcActPlanner: { decide: async () => steps.shift()! } as never }, 'Press equals');
    pc.elements = [{ index: 0, role: 'button', name: 'Equals' }];
    await act('Press equals');

    expect((await rejection(act('Press the equals key'))).message).toContain('already clicked "Equals"');
    expect(of('uia_act')).toHaveLength(1);
    expect(of('click_point')).toEqual([]);
  });

  it('brings back the window behind Jarvis and pictures only that window', async () => {
    const { fromJarvis, of, target, jarvis } = labelled('Five', [point(10, 20, 'Five'), finished]);

    expect(await fromJarvis()).toMatchObject({ status: 'completed' });

    expect(of('focus_window')).toEqual([{ windowId: target, from: jarvis }]);
    expect(of('window_capture')).toEqual(Array(2).fill({ windowId: target, withText: true }));
    expect(of('click_point')).toHaveLength(1);
  });

  it('clicks in the same window again for a later request typed to Jarvis', async () => {
    const { fromJarvis, asked, taken, of, target, pc, decisions } = start(
      [point(10, 20, 'Five'), finished, point(30, 40, 'Equals'), finished]);
    pc.labels = [['Five', 10, 20], ['Equals', 30, 40]];
    decisions.push({ label: 'Five' }, { label: 'Equals' });
    await fromJarvis('401', 'Click five');

    expect(await fromJarvis('402', 'Click equals')).toMatchObject({ status: 'completed' });

    expect(of('focus_window')).toHaveLength(2);
    expect(asked.slice(2)).toEqual([
      { goal: 'Click equals', view: 1, clicked: [] },
      { goal: 'Click equals', view: 2, clicked: ['Equals'] },
    ]);
    expect(of('click_point').at(-1)).toEqual({ snapshotId: taken[2], x: 30, y: 40, confirmed: false });
    expect(of('window_capture').every((args) => args.windowId === target)).toBe(true);
  });

  it('does not click again when the PC says a click it made failed', async () => {
    const { act, pc, of } = labelled('Five', [point(10, 20, 'Five'), finished, point(10, 20, 'Five')]);
    pc.failed = true;

    expect(await act('Click five')).toMatchObject({
      status: 'unverified', result: expect.stringContaining('did not click again'),
    });
    expect((await rejection(act('Click five'))).message).toContain('did not click again');
    expect(of('click_point')).toHaveLength(1);
  });

  it('takes a point only inside the picture, a list it can follow, and a stated doubt over a point', () => {
    const read = (answer: string) => readPoint(answer, 100, 80);
    expect(read('{"x":99,"y":79,"target":"Five"}')).toEqual({ kind: 'click', x: 99, y: 79, target: 'Five' });
    expect(read('{"plan":[" Five\\n","="],"step":1,"x":1,"y":2,"target":"Five","completes":false}'))
      .toEqual({ kind: 'click', x: 1, y: 2, target: 'Five', plan: ['Five', '='], step: 1 });
    expect(read('{"plan":[],"step":0,"x":1,"y":2,"target":"Five"}'))
      .toEqual({ kind: 'click', x: 1, y: 2, target: 'Five' });
    expect(read('{"x":1,"y":2,"target":"Five","none":"not sure"}')).toEqual({ kind: 'none' });
    const long = JSON.stringify(Array.from({ length: 21 }, () => '5'));
    for (const answer of ['{"x":100,"y":2}', '{"x":1.5,"y":2}', 'click five', '[]', '{"plan":"Five","x":1,"y":2}',
      '{"plan":["Five",""],"x":1,"y":2}', '{"plan":[5],"x":1,"y":2}', `{"plan":${long},"x":1,"y":2}`])
      expect(() => read(answer)).toThrow(ToolFailure);
  });
});

describe('the shown name of a control that Dan named with its role', () => {
  const plan = (request: string, labels: string[]) => {
    const actions = new PcActionPlan();
    actions.observe(request, labels);
    return actions;
  };

  it.each([
    ['click the 7 button', '7 button', '7', '7'],
    ['press the seven key', 'seven key', 'Seven', 'Seven'],
    ['tryk på to knappen', 'to knappen', 'To', 'To'],
  ])('binds "%s" as the exact shown reference', (request, named, shown, expected) => {
    expect(plan(request, [shown]).reference(named, shown)).toBe(expected);
  });

  it.each([
    ['another occurrence', 'click 7 then click the 7 button', '7 button', '7'],
    ['a role that is part of another name', 'click the 7 menu', '7 menu', '7'],
    ['a different digit', 'click the 8 button', '8 button', '7'],
    ['a word that is not a role', 'click 7 times', '7 times', '7'],
  ])('keeps Dan\'s own phrase for %s', (_, request, named, shown) => {
    expect(plan(request, [shown]).reference(named, shown)).toBe(named);
  });

  it('cannot bind an excluded occurrence through the shown reference', () => {
    const actions = plan('Do not click the 7 button. Click 8.', ['7', '8']);
    const only8 = Object.values(actions.intentOptions())
      .find(intent => intent.kind === 'order' && intent.requested.every(ref => ref.value === '8'));
    expect(only8).toBeDefined();
    const reference = actions.reference('7 button', '7');
    expect(actions.bind('click', reference, 1, undefined, undefined, 'independent', only8)).toBe(false);
    expect(actions.bind('click', '8', 1, true, undefined, 'independent', only8)).toBe(true);
  });
});

describe('names that mean one control', () => {
  it.each([['7', 'Seven'], ['syv', '7'], ['7 button', 'Seven'], ['Seven key', 'seven']])(
    'treats "%s" and "%s" as one', (one, other) => {
      expect(sameControlName(one, other)).toBe(true);
    });

  it.each([
    ['7', 'Eight'], ['7', '17'], ['Seven', 'Seventh'], ['Save', 'Save as'], ['Send button', 'Reply button'],
    ['Plus', '+'], ['Times', '×'], ['Minus', '-'], ['Divide', '/'], ['Button 7', '7'], ['Save button', 'Save'],
    ['7 menu', '7'],
  ])('keeps "%s" and "%s" apart', (one, other) => {
    expect(sameControlName(one, other)).toBe(false);
  });

  const point = (label: string, x: number) => ({ kind: 'point' as const, app: 'lift', label, x, y: 2 });

  it.each([
    ['in order, however each is spelled', ['7', '3', 'seven'], ['7', '3', '7'], 3],
    ['not out of order', ['7', '3', 'seven'], ['3'], 0],
  ])('holds a list to its next click %s', (_, plan, labels, made) => {
    const ledger = new PcInputLedger();
    const claims = labels.map((label, at) => ledger.claim(point(label, at + 1), 'press 7, 3, 7', {
      wholeRequest: true, planned: { plan, step: at + 1 },
    }));
    expect(claims.filter(claim => typeof claim === 'object')).toHaveLength(made);
    if (made === 0) expect(claims[0]).toBe('unplanned');
  });
});
describe('one requested input has one effect, even when nothing shows it', () => {
  const button = (index: number, name: string) => ({ index, role: 'button', name });
  const click = (targetIndex: number, declared: { times?: number; completes?: boolean } = {}) =>
    ({ intent: { kind: 'named' }, operation: 'click', confidence: 1, targetIndex, ...declared });
  const type = (text: string) => ({ operation: 'type', confidence: 1, targetIndex: 0, text });
  const enter = { operation: 'keys', confidence: 1, keys: ['Enter'] };
  const done = { operation: 'done', confidence: 1 };

  /** An app whose window never shows what a press did. `broken` answers a command with an error, or never (null). */
  function start(plan: () => object, options: {
    broken?: (command: string, count: number) => string | null | undefined;
    label?: string;
    elements?: { index: number; role: string; name: string }[];
    pcPointModel?: PcPointModel;
  } = {}) {
    const channel = new DesktopPcChannel(50);
    const session = randomUUID();
    const sent: { command: string; args: Record<string, unknown> }[] = [];
    const of = (command: string) => sent.filter((entry) => entry.command === command).map((entry) => entry.args);
    const elements = options.elements ?? [button(0, 'Alpha'), button(1, 'Beta')];
    const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).toString('base64');
    const respond = (command: string, args: Record<string, unknown>): Record<string, unknown> => {
      if (command === 'active_window') return { title: 'Widget' };
      if (command === 'uia_snapshot') return { snapshotId: randomUUID(), application: 'widget', elements };
      if (command === 'window_capture')
        return { snapshotId: randomUUID(), application: 'widget', width: 1, height: 1, png,
          ...(args.withText ? { ocr: 'complete', words: [{ text: options.label ?? 'Alpha', x: 0, y: 0, width: 1, height: 1, line: 0 }] } : {}) };
      if (command === 'media') return { controlled: true, action: args.action };
      return { acted: true, action: args.action ?? 'click' };
    };
    channel.connect('owner', session, (frame) => {
      if (frame.event !== 'pc-command') return true;
      const { id, command, arguments: args } = frame.data as {
        id: string; command: string; arguments: Record<string, unknown>;
      };
      sent.push({ command, args });
      const error = command === 'window_text' ? 'not_allowed' : options.broken?.(command, of(command).length);
      if (error !== null) queueMicrotask(() => channel.receipt('owner', session, id,
        error === undefined ? { type: 'result', result: respond(command, args), userInput: 42 } : { type: 'error', error, userInput: 42 }));
      return true;
    });
    channel.updateStatus('owner', session, {
      controlPaused: false, wakeWord: false, capabilities: ['apps', 'windows', 'media'],
    });
    const { tools } = createPcModule({
      desktop: channel, pcActPlanner: { decide: async () => plan() } as never,
      ...(options.pcPointModel ? { pcPointModel: options.pcPointModel } : {}),
    });
    const tool = (name: string, input: unknown, turn = '501') => withConfirmationTurn(turn, () =>
      tools.find((entry) => entry.name === name)!.execute(input, request, live()) as Promise<unknown>);
    const act = (goal = 'Click Alpha', turn = '501') => tool('pc_act', { goal }, turn);
    return { act, tool, of, sent };
  }

  it('sends no further input by any tool after a command whose outcome is unknown', async () => {
    const { act, tool, of } = start(() => click(0), {
      broken: (command) => command === 'media' ? null : undefined,
    });

    await rejection(tool('pc_media', { action: 'play_pause' }));
    expect((await rejection(tool('pc_media', { action: 'play_pause' }))).message).toContain('could not verify');
    expect((await rejection(act())).message).toContain('could not verify');
    expect(of('media')).toHaveLength(1);
    expect(of('uia_act')).toEqual([]);

    await act('Click Alpha', '502');
    expect(of('uia_act')).toHaveLength(1);
  });

  it('presses once however often the planner and repeated calls ask', async () => {
    const { act, of } = start(() => click(0));

    expect(await act()).toMatchObject({ status: 'unverified', result: expect.stringContaining('did not click again') });
    expect((await rejection(act('Press Alpha'))).message).toContain('did not click again');
    expect(of('uia_act')).toHaveLength(1);

    await act('Click Alpha', '502');
    expect(of('uia_act')).toHaveLength(2);
  });

  it('sends nothing more, by key or otherwise, once what it sent cannot be verified', async () => {
    let next: object = click(0);
    const { act, of } = start(() => next);

    await act();
    for (const other of [enter, click(1)]) {
      next = other;
      expect((await rejection(act('Try it another way'))).message).toContain('could not verify');
    }
    expect(of('uia_act')).toHaveLength(1);
  });

  it('sends nothing more after a press when the run then fails', async () => {
    const steps: object[] = [click(0), { operation: 'blocked', confidence: 1 }];
    const { act, of } = start(() => steps.shift() ?? enter);

    await rejection(act());
    expect((await rejection(act('Try it another way'))).message).toContain('could not verify');
    expect(of('uia_act')).toHaveLength(1);
  });

  it('sends nothing another way after a message it may have sent', async () => {
    const steps = [type('one'), enter, done];
    const { act, tool, of } = start(() => steps.shift()!, { elements: [{ index: 0, role: 'edit', name: 'Message' }] });

    expect(await act('Type "one" and press Enter')).toMatchObject({ status: 'unverified', textEntered: true });
    expect((await rejection(tool('pc_media', { action: 'mute' }))).message).toContain('could not verify');
    expect(of('media')).toEqual([]);

    await tool('pc_media', { action: 'mute' }, '502');
    expect(of('media')).toHaveLength(1);
  });

  it('sends nothing another way after a click in the picture changed nothing', async () => {
    const points: PcPoint[] = [{ kind: 'click', x: 0, y: 0, target: 'Three' }, { kind: 'done' }, { kind: 'other' }];
    const choices = [{ intent: { kind: 'named' }, operation: 'click', confidence: 1, label: 'Three' }, enter];
    const { act, of } = start(() => choices.shift()!, { label: 'Three', pcPointModel: { next: async () => points.shift()! } });

    expect(await act('Click Three')).toMatchObject({ status: 'unverified' });
    expect((await rejection(act('Try it another way'))).message).toContain('could not verify');
    expect(of('click_point')).toHaveLength(1);
    expect(of('uia_act')).toEqual([]);
  });

  it('presses once when calls run side by side', async () => {
    const { act, of } = start(() => click(0));

    await Promise.allSettled([act(), act()]);
    expect(of('uia_act')).toHaveLength(1);
  });

  it('presses as often as the request is judged to ask for', async () => {
    const { act, of } = start(() => click(0, { times: 2 }));

    await act('Click Alpha twice');
    expect(of('uia_act')).toHaveLength(2);
  });

  it('still presses each different control asked for, in one call or the next', async () => {
    const steps = [click(0), done, click(1), done];
    const { act, of } = start(() => steps.shift()!);

    await act('Click Alpha');
    await act('Click Beta');
    expect(of('uia_act').map((args) => args.elementIndex)).toEqual([0, 1]);
  });

  it('lets nothing follow a press judged to finish the request', async () => {
    const steps = [click(0, { completes: true }), enter];
    const { act, of } = start(() => steps.shift()!);

    expect(await act()).toMatchObject({
      status: 'unverified', result: expect.stringContaining('did not send keys again'),
    });
    expect(of('uia_act')).toHaveLength(1);
  });

  it('sends the same key after each different text', async () => {
    const steps = [type('one'), enter, type('two'), enter, done];
    const { act, of } = start(() => steps.shift()!, { elements: [{ index: 0, role: 'edit', name: 'Message' }] });

    await act('Type "one" and press Enter, then type "two" and press Enter');
    expect(of('uia_act').map((args) => args.action)).toEqual(['type', 'keys', 'type', 'keys']);
  });

  it('never resends an unanswered press, and only reads the window afterwards', async () => {
    const { act, of, sent } = start(() => click(0), {
      broken: (command) => command === 'uia_act' ? null : undefined,
    });

    expect((await rejection(act())).message).toContain('did not send it again');
    const afterwards = sent.map((entry) => entry.command)
      .slice(sent.findIndex((entry) => entry.command === 'uia_act') + 1);
    expect(afterwards).toContain('uia_snapshot');
    expect((await rejection(act())).message).toContain('did not click again');
    expect(of('uia_act')).toHaveLength(1);
  });

  it('says so when the window looks as asked after an unanswered press', async () => {
    const steps = [click(0), done];
    const { act, of } = start(() => steps.shift()!, {
      broken: (command) => command === 'uia_act' ? null : undefined,
    });

    expect(await act()).toMatchObject({ status: 'unverified', result: expect.stringContaining('looks as asked') });
    expect(of('uia_act')).toHaveLength(1);
  });

  it('never resends a press the PC answered with a general failure', async () => {
    const { act, of } = start(() => click(0), {
      broken: (command) => command === 'uia_act' ? 'failed' : undefined,
    });

    expect((await rejection(act())).message).toContain('did not send it again');
    expect((await rejection(act())).message).toContain('did not click again');
    expect(of('uia_act')).toHaveLength(1);
  });

  it('may still press after a check before the press got no answer', async () => {
    const { act, of } = start(() => click(0), {
      broken: (command, count) => command === 'window_capture' && count === 1 ? null : undefined,
    });

    expect((await rejection(act())).message).toContain('did not answer in time');
    expect(of('uia_act')).toEqual([]);
    await act();
    expect(of('uia_act')).toHaveLength(1);
  });

  it('does not press by control what it already clicked in the picture', async () => {
    const points: PcPoint[] = [{ kind: 'click', x: 0, y: 0, target: 'Alpha' }, { kind: 'done' }, { kind: 'other' }];
    const { act, of } = start(() => click(0), { pcPointModel: { next: async () => points.shift()! } });

    await act();
    expect((await rejection(act())).message).toContain('did not click again');
    expect(of('click_point')).toHaveLength(1);
    expect(of('uia_act')).toEqual([]);
  });
});
