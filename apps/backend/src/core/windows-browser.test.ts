import { createHash, randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import type { FastifyRequest } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WorkspaceSnapshot, WindowsPassageReference } from '@jarvis/contracts';
import { windowsPassageRequestSchema } from '@jarvis/contracts';
import { buildApp } from '../app.js';
import { createPiAuth } from '../auth/pi-credential.js';
import { loadConfig } from '../config.js';
import { createLogger } from '../logging.js';
import { coreModule } from './index.js';
import { pcTurn } from '../pc/pc-tools.js';
import type { ConversationAgent, ConversationAgentInput } from './chat-agent.js';
import { createConversationModule, type ConversationModuleOptions } from './conversation.js';
import type { ConversationStore } from './conversation-store.js';
import type { ToolCallStore } from './tool-calls.js';
import {
  createBrowserAgent,
  createBrowserAgentModule,
  createJevBrowserPlanner,
  stopSharedBrowserContinuousScroll,
  type BrowserDecisionInput,
} from './browser-agent.js';
import type { DecisionTarget } from './decision-provider.js';
import {
  internalBrowserKeySequencesFor,
  isInternalBrowserConfirmationKeySequence,
  isIrreversibleKeySequence,
  isSafeInternalBrowserKeySequence,
  isSafeKeySequence,
  keySequencesFor,
} from './keyboard-actions.js';
import { confirmToolCall } from './tool-calls.js';
import { classifyResultStatus } from '../pi/action-outcome.js';
import { runFastPathToolCall } from './tool-origin.js';
import { ToolFailure, ToolRefusal, type RegisteredTool } from './tool-registry.js';
import {
  BrowserTabBusyRefusal,
  DEFAULT_CONTINUOUS_SCROLL_MAX_MS,
  DEFAULT_LAST_SCROLL_DIRECTION_MAX_MS,
  WindowsBrowserChannel,
  type ObservedScrollStop,
  type WindowsBrowserFrame,
  type WindowsBrowserRequest,
  type WindowsMotionReceipt,
} from './windows-browser.js';
import {
  bindWindowsTurn,
  blockWindowsActionsForTurn,
  isWindowsActionsBlockedForMessage,
  releaseWindowsTurn,
  weatherReportBlockedRefusalMessage,
  windowsActionsBlockedRefusalMessage,
  windowsActionsBlockedToolRefusal,
  windowsTurn,
  windowsTurnRequest,
  type WindowsTurnOrigin,
} from './windows-origin.js';
import { WorkspaceCommandBroker, workspaceCommandTool } from './workspace-commands.js';
import { stopSharedScrollForTurn, type ScrollStopTurn } from './scroll-stop.js';
import { createVisualConditions, judgeWithClassifier, scrollStopReaction, type ConditionJudge } from '../voice/live-visual-condition.js';
import {
  activeScrollMotion, browserSharedTerminal, createJevReflexClassifier, createReflexTargets, findChatReflexReplay, maxDecisionChoices,
  maxDecisionRequestBytes, reflexTargets, reflexTurnNote, registerChatReflex, runReflexTurn, scrollMotionAtCue, spokenWebChoices,
  startWindowsVoiceFastPath, webOpenTerminal, windowsFastPathOutcome, windowsNoExecReply,
  windowsReflexBudgetMs, windowsTerminalChoices, workspaceCommandTerminal, type ReflexClassifier, type ReflexTarget,
  type WindowsCommandTargetProvider, type WindowsVoiceFastPathOptions,
} from './reflex.js';
import {
  buildSpokenDomainTokenPlan, extractExplicitWebUrls, listWindowsWebDestinations, resolveSpokenWebDestination,
} from './web-destinations.js';

describe('Windows pane operations', () => {
  it('accepts one exact owner/session/tab acknowledgement and cancels abandoned operations', async () => {
    const channel = new WindowsBrowserChannel();
    const sessionId = randomUUID();
    let frame: WindowsBrowserFrame | undefined;
    const cancellations: string[] = [];
    channel.connect('owner', sessionId, command => {
      if (command.kind === 'cancel') cancellations.push(command.id);
      else frame = command;
      return true;
    });
    const target = { kind: 'inspect', tabId: 'web-' + randomUUID() } as const;
    const abort = new AbortController();
    const first = channel.request('owner', sessionId, target, abort.signal);
    const id = frame!.id;
    for (const [owner,session,tab] of [['other',sessionId,target.tabId],['owner',randomUUID(),target.tabId],['owner',sessionId,randomUUID()]]) {
      expect(channel.receipt(owner!,session!,id,tab!,true,{})).toBe(false);
    }
    expect(channel.receipt('owner',sessionId,id,target.tabId,true,{title:'Forecast'})).toBe(true);
    await expect(first).resolves.toEqual({title:'Forecast'});
    expect(channel.receipt('owner',sessionId,id,target.tabId,true,{})).toBe(false);
    const next = channel.request('owner',sessionId,target,abort.signal);
    abort.abort();
    await expect(next).rejects.toThrow();
    expect(cancellations).toEqual([frame!.id]);
  });

  it('ends a revoked grant at once for waiting and later operations, and logs each operation only by fixed kind and outcome', async () => {
    vi.useFakeTimers();
    try {
      const channel = new WindowsBrowserChannel();
      const lines: unknown[] = [];
      channel.log = { info: (fields: unknown, message?: string) => { lines.push([fields, message]); } } as never;
      const sessionId = randomUUID();
      const frames: Array<WindowsBrowserFrame | { id: string; kind: 'cancel' }> = [];
      channel.connect('owner', sessionId, (frame) => { frames.push(frame); return true; });
      const grant = randomUUID();
      const other = randomUUID();
      const [first, second, third] = ['web-' + randomUUID(), 'web-' + randomUUID(), 'web-' + randomUUID()];
      const signal = new AbortController().signal;
      const read = channel.request('owner', sessionId, { kind: 'inspect', tabId: first }, signal, grant);
      const open = channel.request('owner', sessionId, { kind: 'open', tabId: second, url: 'https://www.youtube.com/', create: false }, signal, grant);
      const unrelated = channel.request('owner', sessionId, { kind: 'inspect', tabId: third }, signal, other);
      channel.revokeGrant(grant);
      // A read just stops; an open already sent may have happened, so it is never reported as not done.
      await expect(read).rejects.toThrow(/Sharing ended for this tab/u);
      await expect(open).rejects.toMatchObject({ outcomeUnknown: true });
      expect(frames.filter(({ kind }) => kind === 'cancel')).toHaveLength(2);
      await expect(channel.request('owner', sessionId, { kind: 'inspect', tabId: first }, signal, grant)).rejects.toThrow(/Sharing ended/u);
      expect(frames.filter(({ kind }) => kind !== 'cancel')).toHaveLength(3);
      // Another grant is untouched: its refusal code and a timeout are told apart.
      const unrelatedFrame = frames.find((frame) => frame.kind === 'inspect' && frame.tabId === third)!;
      expect(channel.receipt('owner', sessionId, unrelatedFrame.id, third, false, { reason: 'tab_limit' })).toBe(true);
      await expect(unrelated).rejects.toThrow(/tab limit/u);
      const slow = channel.request('owner', sessionId, { kind: 'open', tabId: first, url: 'https://orca.dev/', create: true }, signal);
      const slowFailure = expect(slow).rejects.toMatchObject({ outcomeUnknown: true });
      await vi.advanceTimersByTimeAsync(10_000);
      await slowFailure;
      expect(lines.map(([fields, message]) => [{ ...(fields as Record<string, unknown>), ms: 0 }, message])).toEqual([
        [{ kind: 'inspect', outcome: 'revoked', ms: 0 }, 'windows_browser.operation'],
        [{ kind: 'open', outcome: 'revoked', ms: 0 }, 'windows_browser.operation'],
        [{ kind: 'inspect', outcome: 'tab_limit', ms: 0 }, 'windows_browser.operation'],
        [{ kind: 'open', outcome: 'timeout', ms: 0 }, 'windows_browser.operation'],
      ]);
      for (const secret of [grant, other, first, second, third, 'youtube', 'orca']) expect(JSON.stringify(lines)).not.toContain(secret);
    } finally {
      vi.useRealTimers();
    }
  });

  it('logs fixed client receipt reasons expired, load_failed, superseded and client_cancelled separately from server cancellation/timeout without changing outcomes (#2563)', async () => {
    vi.useFakeTimers();
    try {
      const channel = new WindowsBrowserChannel();
      const lines: unknown[][] = [];
      channel.log = { info: (...args: unknown[]) => lines.push(args) };
      const sessionId = randomUUID();
      const tabId = 'web-' + randomUUID();
      let pendingFrame: WindowsBrowserFrame | undefined;
      channel.connect('owner', sessionId, (frame) => {
        if (frame.kind !== 'cancel') pendingFrame = frame;
        return true;
      });

      const expectedOpenMessage = 'The internal browser did not confirm navigation; the page may have loaded. Check the tab before repeating it.';
      for (const reason of ['expired', 'load_failed', 'superseded', 'cancelled', 'arbitrary private text https://secret.example/x']) {
        pendingFrame = undefined;
        const call = channel.request('owner', sessionId, { kind: 'open', tabId, url: 'https://www.youtube.com/watch?v=secret', create: false }, new AbortController().signal);
        expect(pendingFrame).toBeDefined();
        channel.receipt('owner', sessionId, pendingFrame!.id, tabId, false, { reason, extra: 'secret-id' });
        await expect(call).rejects.toMatchObject({
          name: 'ToolFailure',
          message: expectedOpenMessage,
          outcomeUnknown: true,
        });
      }

      // Server-side abort stays `cancelled`, distinct from client receipt `cancelled` (`client_cancelled`).
      const abortController = new AbortController();
      const aborted = channel.request('owner', sessionId, { kind: 'open', tabId, url: 'https://www.youtube.com/', create: false }, abortController.signal);
      abortController.abort();
      await expect(aborted).rejects.toMatchObject({ name: 'ToolFailure', message: expectedOpenMessage, outcomeUnknown: true });

      // Server-side 10s timer stays `timeout`, distinct from client receipt `expired`.
      const timedOut = channel.request('owner', sessionId, { kind: 'open', tabId, url: 'https://www.youtube.com/', create: false }, new AbortController().signal);
      const timedOutCheck = expect(timedOut).rejects.toMatchObject({ name: 'ToolFailure', message: expectedOpenMessage, outcomeUnknown: true });
      await vi.advanceTimersByTimeAsync(10_000);
      await timedOutCheck;

      expect(lines.map(([fields, message]) => [{ ...(fields as Record<string, unknown>), ms: 0 }, message])).toEqual([
        [{ kind: 'open', outcome: 'expired', ms: 0 }, 'windows_browser.operation'],
        [{ kind: 'open', outcome: 'load_failed', ms: 0 }, 'windows_browser.operation'],
        [{ kind: 'open', outcome: 'superseded', ms: 0 }, 'windows_browser.operation'],
        [{ kind: 'open', outcome: 'client_cancelled', ms: 0 }, 'windows_browser.operation'],
        [{ kind: 'open', outcome: 'failed', ms: 0 }, 'windows_browser.operation'],
        [{ kind: 'open', outcome: 'cancelled', ms: 0 }, 'windows_browser.operation'],
        [{ kind: 'open', outcome: 'timeout', ms: 0 }, 'windows_browser.operation'],
      ]);
      for (const secret of [sessionId, tabId, 'youtube', 'secret', 'arbitrary']) {
        expect(JSON.stringify(lines)).not.toContain(secret);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('opens an explicit new tab for PI fresh in the originating app without the shared tab’s grant, and the broker refuses any other create', async () => {
    const owner = 'owner';
    const clientId = randomUUID();
    const tabId = 'web-' + randomUUID();
    const grant = randomUUID();
    const broker = new WorkspaceCommandBroker();
    const connection: { sessionId: string } = broker.connect(owner, (event, data) => {
      if (event === 'workspace-command' && 'command' in data) setImmediate(() => broker.acknowledge(owner, connection.sessionId, data.command.commandId, true));
      return true;
    }, false, clientId);
    broker.updateSnapshot(owner, connection.sessionId, { device: { kind: 'desktop' }, windows: [{ viewId: tabId, title: 'Docs' }], contextPanelOpen: false }, clientId);
    const frames: WindowsBrowserFrame[] = [];
    broker.windowsBrowser.connect(owner, connection.sessionId, (frame) => {
      if (frame.kind === 'cancel') return true;
      frames.push(frame);
      setImmediate(() => broker.windowsBrowser.receipt(owner, connection.sessionId, frame.id, frame.tabId, true, frame.kind === 'open'
        ? { tabId: frame.tabId }
        : { tabId: frame.tabId, snapshotId: randomUUID(), title: 'YouTube', url: 'https://www.youtube.com/', elements: [{ index: 0, role: 'link', name: 'Home', value: '' }] }));
      return true;
    });
    const chrome = vi.fn(async () => { throw Error('chrome'); });
    const request = {
      principal: { objectId: owner },
      server: { ownerObjectId: owner, workspaceCommands: broker, jarvisTools: { get: () => ({ execute: chrome }) }, settingsStore: undefined },
      requireSharedScreenContext: true,
      sharedScreenContext: { screenDescription: 'The docs tab', windowsTab: { id: tabId, grant } },
      log: { info: vi.fn(), warn: vi.fn() },
    } as unknown as FastifyRequest;
    const agent = createBrowserAgent({ decide: async () => ({ operation: 'done', confidence: 1 }) }, { generateText: async () => null, verifyCompletion: async () => ({ status: 'complete' }) });
    const browserDo = createBrowserAgentModule(agent).tools.find((tool) => tool.name === 'browser_do')!;
    const shared: WindowsTurnOrigin = { ownerId: owner, clientId, surface: 'browser', tabId, grant };
    const signal = new AbortController().signal;

    const opened = await windowsTurn.run(shared, () =>
      browserDo.execute({ goal: 'Open YouTube in a new tab', url: 'https://www.youtube.com/', newTab: true }, request, signal));
    const fresh = frames[0]!.tabId;
    expect(fresh).not.toBe(tabId);
    expect(opened).toMatchObject({ status: 'completed', browser: 'internal browser', tabId: fresh });
    // PI's own run then reads the new tab to verify; every frame is for that tab alone, never under the share's grant.
    expect(frames[0]).toMatchObject({ kind: 'open', tabId: fresh, url: 'https://www.youtube.com/', create: true });
    expect(frames.every((frame) => frame.tabId === fresh && frame.grant === undefined && frame.kind !== 'act')).toBe(true);
    expect(chrome).not.toHaveBeenCalled();
    const sent = frames.length;

    // Only with a url, never with a tab, a look, Chrome, the widget or outside the Windows app; nothing is sent.
    for (const [input, origin, message] of [
      [{ goal: 'Open a new tab', newTab: true }, shared, /pass url/u],
      [{ goal: 'x', url: 'https://www.youtube.com/', newTab: true, tabId }, shared, /pass url/u],
      [{ goal: 'x', url: 'https://www.youtube.com/', newTab: true, surface: 'chrome' }, shared, /needs the Jarvis app on the PC/u],
      [{ goal: 'x', url: 'https://www.youtube.com/', newTab: true }, { ownerId: owner, clientId, surface: 'widget' }, /compact Windows widget/u],
      [{ goal: 'x', url: 'https://www.youtube.com/', newTab: true }, undefined, /needs the Jarvis app on the PC/u],
      // Access lost mid-turn stays lost on the fresh origin the new tab runs under.
      [{ goal: 'x', url: 'https://www.youtube.com/', newTab: true }, { ...shared, held: () => false }, /tab is unavailable/u],
    ] as const) {
      await expect(windowsTurn.run(origin, () => browserDo.execute(input, request, signal))).rejects.toThrow(message);
    }
    // The broker creates a tab only for a turn bound to no tab and no share, under an ID the app does not show yet, and
    // without Dan asking for a new tab only when the app shows none; a turn without a tab reaches only a tab the app lists.
    const open = (id: string, create: boolean) => ({ kind: 'open' as const, tabId: id, url: 'https://www.youtube.com/', create });
    const desktopOrigin = { ownerId: owner, clientId, surface: 'desktop' } as const;
    for (const [origin, request, options] of [
      [shared, open('web-' + randomUUID(), true), { freshTab: true }], [{ ...shared, grant: undefined }, open('web-' + randomUUID(), true), { freshTab: true }],
      [{ ...desktopOrigin, grant }, open('web-' + randomUUID(), true), { freshTab: true }], [desktopOrigin, open(tabId, true), { freshTab: true }],
      [desktopOrigin, open('web-' + randomUUID(), true), {}],
      [desktopOrigin, open('web-' + randomUUID(), false), {}], [{ ...desktopOrigin, grant }, open(tabId, false), {}],
    ] as const) {
      expect(() => broker.requestWindowsBrowser(origin as WindowsTurnOrigin, request, signal, options))
        .toThrow(/fresh and without|unavailable|not open in Dan/u);
    }
    expect(frames).toHaveLength(sent);
    broker.dispose();
  });

  it('reuses the tab Dan last selected for a plain open without a tab of its own, and creates one only when the app has none (#2553)', async () => {
    const owner = 'owner';
    const clientId = randomUUID();
    const [older, selected, foreignTab] = ['web-' + randomUUID(), 'web-' + randomUUID(), 'web-' + randomUUID()];
    const broker = new WorkspaceCommandBroker();
    const acks = (connection: { sessionId: string }) => (event: string, data: unknown) => {
      if (event === 'workspace-command' && typeof data === 'object' && data !== null && 'command' in data) {
        setImmediate(() => broker.acknowledge(owner, connection.sessionId, (data as { command: { commandId: string } }).command.commandId, true));
      }
      return true;
    };
    const connection: { sessionId: string } = broker.connect(owner, (event, data) => acks(connection)(event, data), false, clientId);
    // The app lists the tab Dan last selected first among its web tabs, after other windows such as Notes.
    const show = (windows: string[]) => broker.updateSnapshot(owner, connection.sessionId, { device: { kind: 'desktop' },
      windows: windows.map((viewId) => ({ viewId, title: 'Window' })), contextPanelOpen: false }, clientId);
    show(['notes', selected, older]);
    // Another Windows app of the same owner, newer and with its own tab: never this turn's.
    const foreign: { sessionId: string } = broker.connect(owner, (event, data) => acks(foreign)(event, data), false, randomUUID());
    broker.updateSnapshot(owner, foreign.sessionId, { device: { kind: 'desktop' }, windows: [{ viewId: foreignTab, title: 'Other' }], contextPanelOpen: false }, foreign.sessionId);
    const frames: WindowsBrowserFrame[] = [];
    const closed = new Set<string>();
    broker.windowsBrowser.connect(owner, connection.sessionId, (frame) => {
      if (frame.kind === 'cancel') return true;
      frames.push(frame);
      setImmediate(() => {
        if (frame.kind === 'open' && closed.has(frame.tabId)) {
          broker.windowsBrowser.receipt(owner, connection.sessionId, frame.id, frame.tabId, false, { reason: 'tab_unavailable' });
        } else {
          broker.windowsBrowser.receipt(owner, connection.sessionId, frame.id, frame.tabId, true, frame.kind === 'open' ? { tabId: frame.tabId }
            : frame.kind === 'act' ? { acted: true, action: frame.input.action }
              : { tabId: frame.tabId, snapshotId: randomUUID(), title: 'YouTube', url: 'https://www.youtube.com/',
                elements: [{ index: 0, role: 'button', name: 'More videos', value: '' }] });
        }
      });
      return true;
    });
    const decide = vi.fn(async () => ({ operation: 'done' as const, confidence: 1 }));
    const chrome = vi.fn(async () => { throw Error('chrome'); });
    const request = (shared?: { id: string; grant: string }) => ({
      principal: { objectId: owner },
      server: { ownerObjectId: owner, workspaceCommands: broker, jarvisTools: { get: () => ({ execute: chrome }) }, settingsStore: undefined },
      ...(shared ? { requireSharedScreenContext: true, sharedScreenContext: { screenDescription: 'The shared tab', windowsTab: shared } } : {}),
      log: { info: vi.fn(), warn: vi.fn() },
    }) as unknown as FastifyRequest;
    const agent = createBrowserAgent({ decide }, { generateText: async () => null, verifyCompletion: async () => ({ status: 'complete' }) });
    const browserDo = createBrowserAgentModule(agent).tools.find((tool) => tool.name === 'browser_do')!;
    const signal = new AbortController().signal;
    const hidden: WindowsTurnOrigin = { ownerId: owner, clientId, surface: 'desktop' };
    const open = { goal: 'Open https://www.youtube.com/', url: 'https://www.youtube.com/' };
    const run = (origin: WindowsTurnOrigin, input: Record<string, unknown>, shared?: { id: string; grant: string }) =>
      windowsTurn.run(origin, () => browserDo.execute(input, request(shared), signal));
    const sent = () => frames.splice(0).map(({ kind, tabId, grant, ...rest }) => ({ kind, tabId, grant, ...('create' in rest ? { create: rest.create } : {}),
      ...('input' in rest ? { action: rest.input.action } : {}) }));

    // Hidden panel, Home or Notes: the selected tab is revealed and reused, unshared; never the older or another app's tab.
    await expect(run(hidden, open)).resolves.toMatchObject({ status: 'completed', tabId: selected });
    expect(sent()).toEqual([
      { kind: 'open', tabId: selected, grant: undefined, create: false },
      { kind: 'inspect', tabId: selected, grant: undefined },
    ]);
    // A focused unshared tab is the turn's own tab, whatever the app lists first.
    await expect(run({ ...hidden, surface: 'browser', tabId: older }, open)).resolves.toMatchObject({ tabId: older });
    expect(sent()).toEqual([
      { kind: 'open', tabId: older, grant: undefined, create: false },
      { kind: 'inspect', tabId: older, grant: undefined },
    ]);
    // A tab the model names is never trusted, and reading a hidden tab without opening anything is never a share.
    await expect(run(hidden, { ...open, tabId: older })).rejects.toThrow(/cannot name a tab/u);
    await expect(run(hidden, { goal: 'What is on the page?', mode: 'observe' })).rejects.toThrow(/no originating internal browser tab/u);
    expect(sent()).toEqual([]);
    // The selected tab was closed: the app refuses it and nothing else opens, so no silent duplicate.
    closed.add(selected);
    await expect(run(hidden, open)).rejects.toThrow(/no longer available, so nothing was opened there/u);
    expect(sent()).toEqual([{ kind: 'open', tabId: selected, grant: undefined, create: false }]);
    // Once the app reports the change, the tab it now lists first is used.
    show(['notes', older]);
    await expect(run(hidden, open)).resolves.toMatchObject({ tabId: older });
    expect(sent()[0]).toEqual({ kind: 'open', tabId: older, grant: undefined, create: false });
    // An explicit new tab is fresh and leaves the selected tab alone.
    await run(hidden, { ...open, newTab: true });
    const [fresh] = sent();
    expect(fresh).toEqual({ kind: 'open', tabId: expect.stringMatching(/^web-/u), grant: undefined, create: true });
    expect([older, selected, foreignTab]).not.toContain(fresh!.tabId);
    // With no web tab in the app, a plain open creates one there, never in the other app.
    show(['notes']);
    await run(hidden, open);
    const [created] = sent();
    expect(created).toEqual({ kind: 'open', tabId: expect.stringMatching(/^web-/u), grant: undefined, create: true });
    expect(created!.tabId).not.toBe(foreignTab);
    // An app that has not reported its tabs, or hit the 32-window cap without listing any web tab, gets no silent create.
    await expect(run({ ...hidden, clientId: randomUUID() }, open)).rejects.toThrow(/has not reported its internal browser tabs/u);
    show(Array.from({ length: 32 }, (_, index) => `visual-${index}`));
    expect(broker.windowsWebTab(hidden)).toBeUndefined();
    await expect(run(hidden, open)).rejects.toThrow(/has not reported its internal browser tabs/u);
    expect(sent()).toEqual([]);
    // An explicit new tab still works when 32 non-web windows fill the snapshot.
    await run(hidden, { ...open, newTab: true });
    expect(sent()[0]).toEqual({ kind: 'open', tabId: expect.stringMatching(/^web-/u), grant: undefined, create: true });

    // A shared tab keeps its share for opens, clicks and scrolls, all under its grant on that tab alone; explicit newTab
    // still opens a fresh unshared tab without touching the shared one.
    show(['notes', selected, older]);
    closed.clear();
    const grant = randomUUID();
    await expect(run({ ...hidden, surface: 'browser', tabId: older, grant }, open, { id: older, grant }))
      .resolves.toMatchObject({ status: 'completed', tabId: older });
    expect(sent()).toEqual([
      { kind: 'open', tabId: older, grant, create: false },
      { kind: 'inspect', tabId: older, grant },
    ]);
    await run({ ...hidden, surface: 'browser', tabId: older, grant }, { ...open, newTab: true }, { id: older, grant });
    const [freshFromShared] = sent();
    expect(freshFromShared).toEqual({ kind: 'open', tabId: expect.stringMatching(/^web-/u), grant: undefined, create: true });
    expect([older, selected, foreignTab]).not.toContain(freshFromShared!.tabId);
    decide.mockResolvedValueOnce({ operation: 'click', targetIndex: 0, confidence: 1 } as never)
      .mockResolvedValueOnce({ operation: 'scroll_down', targetIndex: 0, confidence: 1 } as never);
    await run({ ...hidden, surface: 'browser', tabId: older, grant }, { goal: 'Click More videos, then scroll down' }, { id: older, grant });
    const shared = sent();
    expect(shared.filter(({ kind }) => kind === 'act').map(({ action }) => action)).toEqual(['click', 'scroll']);
    expect(shared.every(({ tabId, grant: frameGrant }) => tabId === older && frameGrant === grant)).toBe(true);
    expect(chrome).not.toHaveBeenCalled();

    // Once a later request has had the PC, this one changes no page: no open in the selected, focused or shared tab, so the
    // newer page stays in view and the next plain open reuses it. An explicit new tab still opens.
    const overtaken = (origin: WindowsTurnOrigin, input: Record<string, unknown>, shared?: { id: string; grant: string }) =>
      pcTurn.run({ overtaken: () => true }, () => run(origin, input, shared));
    await expect(overtaken(hidden, open)).rejects.toThrow(/later request has since used the PC/u);
    await expect(overtaken({ ...hidden, surface: 'browser', tabId: older }, open)).rejects.toThrow(/later request/u);
    await expect(overtaken({ ...hidden, surface: 'browser', tabId: older, grant }, open, { id: older, grant })).rejects.toThrow(/later request/u);
    expect(sent()).toEqual([]);
    await overtaken(hidden, { ...open, newTab: true });
    expect(sent()[0]).toEqual({ kind: 'open', tabId: expect.stringMatching(/^web-/u), grant: undefined, create: true });
    // Overtaken after the page was read: no click follows on the tab that may hold the newer page.
    let late = false;
    decide.mockImplementationOnce(async () => { late = true; return { operation: 'click', targetIndex: 0, confidence: 1 } as never; });
    await expect(pcTurn.run({ overtaken: () => late }, () =>
      run({ ...hidden, surface: 'browser', tabId: older, grant }, { goal: 'Click More videos' }, { id: older, grant })))
      .rejects.toThrow(/later request/u);
    expect(sent().map(({ kind }) => kind)).toEqual(['inspect']);
    broker.dispose();
  });

  it('sends a newer open past a pending command of an overtaken turn, and of no other', async () => {
    const channel = new WindowsBrowserChannel();
    const frames: Array<WindowsBrowserFrame | { id: string; kind: 'cancel' }> = [];
    channel.connect('owner', 'session', (frame) => { frames.push(frame); return true; });
    const signal = new AbortController().signal;
    const tabId = 'web-' + randomUUID();
    const open = { kind: 'open' as const, tabId, url: 'https://example.com/', create: false };
    let late = false;
    const older = channel.request('owner', 'session', open, signal, undefined, undefined, () => late);
    older.catch(() => {});
    await expect(channel.request('owner', 'session', open, signal)).rejects.toThrow(/still loading/u);
    late = true;
    // Only an open passes: the app gives it the tab, while a read or action would just wait behind the older load.
    await expect(channel.request('owner', 'session', { kind: 'inspect', tabId }, signal)).rejects.toThrow(/still loading/u);
    const newer = channel.request('owner', 'session', open, signal, undefined, undefined, () => false);
    expect(frames.map(({ kind }) => kind)).toEqual(['open', 'open']);
    await expect(channel.request('owner', 'session', open, signal)).rejects.toThrow(/still loading/u);
    channel.receipt('owner', 'session', frames[0]!.id, tabId, false, { reason: 'superseded' });
    channel.receipt('owner', 'session', frames[1]!.id, tabId, true, { tabId });
    await expect(older).rejects.toThrow(/did not confirm navigation/u);
    await expect(newer).resolves.toEqual({ tabId });
  });

  it('marks failed and timed-out internal open and act receipts as outcomeUnknown while keeping inspect failures plain', async () => {
    vi.useFakeTimers();
    try {
      const channel = new WindowsBrowserChannel();
      const sessionId = randomUUID();
      const tabId = 'web-' + randomUUID();
      let frame: WindowsBrowserFrame | undefined;
      channel.connect('owner', sessionId, command => {
        if (command.kind !== 'cancel') frame = command;
        return true;
      });
      const signal = new AbortController().signal;

      // Failed open receipt -> outcomeUnknown: true
      const openReq = channel.request('owner', sessionId, { kind: 'open', tabId, url: 'https://example.org', create: false }, signal);
      expect(channel.receipt('owner', sessionId, frame!.id, tabId, false, undefined)).toBe(true);
      await expect(openReq).rejects.toSatisfy((error: unknown) =>
        error instanceof ToolFailure && error.outcomeUnknown === true && /may have loaded/u.test(error.message));

      // Timed-out open (no receipt) -> outcomeUnknown: true
      const openTimeoutReq = channel.request('owner', sessionId, { kind: 'open', tabId, url: 'https://example.org', create: false }, signal);
      const openTimeoutAssertion = expect(openTimeoutReq).rejects.toSatisfy((error: unknown) =>
        error instanceof ToolFailure && error.outcomeUnknown === true && /may have loaded/u.test(error.message));
      await vi.advanceTimersByTimeAsync(10_000);
      await openTimeoutAssertion;

      // Timed-out act (no receipt) -> outcomeUnknown: true
      const actReq = channel.request('owner', sessionId, { kind: 'act', tabId, input: { action: 'click', snapshotId: 's1', index: 0 } }, signal);
      const actAssertion = expect(actReq).rejects.toSatisfy((error: unknown) =>
        error instanceof ToolFailure && error.outcomeUnknown === true && /may already have taken effect/u.test(error.message));
      await vi.advanceTimersByTimeAsync(10_000);
      await actAssertion;

      // Exact client shape { reason: 'sharing_ended' } stays ToolRefusal (not outcomeUnknown)
      const endedReq = channel.request('owner', sessionId, { kind: 'act', tabId, input: { action: 'click', snapshotId: 's1', index: 0 } }, signal, randomUUID());
      expect(channel.receipt('owner', sessionId, frame!.id, tabId, false, { reason: 'sharing_ended' })).toBe(true);
      await expect(endedReq).rejects.toSatisfy((error: unknown) =>
        error instanceof ToolRefusal && /Sharing ended for this tab/u.test(error.message));

      // Table-driven check of fixed client failure receipt reason codes on open and act
      const notPerformedCases: Array<{ reason: string; errorClass: typeof ToolRefusal | typeof ToolFailure; pattern: RegExp }> = [
        { reason: 'sharing_ended', errorClass: ToolRefusal, pattern: /Sharing ended for this tab/u },
        { reason: 'widget_mode', errorClass: ToolRefusal, pattern: /widget has no internal browser pane/u },
        { reason: 'tab_limit', errorClass: ToolRefusal, pattern: /tab limit/u },
        { reason: 'pane_unavailable', errorClass: ToolFailure, pattern: /pane is currently unavailable/u },
        { reason: 'tab_unavailable', errorClass: ToolRefusal, pattern: /tab is no longer available/u },
        { reason: 'invalid_address', errorClass: ToolRefusal, pattern: /rejected that web address/u },
        { reason: 'action_unavailable', errorClass: ToolRefusal, pattern: /action is not available/u },
        { reason: 'tab_exists', errorClass: ToolRefusal, pattern: /tab already exists/u },
        { reason: 'page_changed', errorClass: ToolFailure, pattern: /page changed/u },
        { reason: 'confirmation_required', errorClass: ToolRefusal, pattern: /confirmation/u },
        { reason: 'covered', errorClass: ToolRefusal, pattern: /covered by another element/u },
        { reason: 'blocked', errorClass: ToolRefusal, pattern: /blocked/u },
      ];
      for (const testCase of notPerformedCases) {
        const openCase = channel.request('owner', sessionId, { kind: 'open', tabId, url: 'https://example.org', create: false }, signal);
        expect(channel.receipt('owner', sessionId, frame!.id, tabId, false, { reason: testCase.reason })).toBe(true);
        await expect(openCase).rejects.toSatisfy((error: unknown) =>
          error instanceof testCase.errorClass
          && !(error instanceof ToolFailure && error.outcomeUnknown)
          && testCase.pattern.test(error.message));

        const actCase = channel.request('owner', sessionId, { kind: 'act', tabId, input: { action: 'click', snapshotId: 's1', index: 0 } }, signal);
        expect(channel.receipt('owner', sessionId, frame!.id, tabId, false, { reason: testCase.reason })).toBe(true);
        await expect(actCase).rejects.toSatisfy((error: unknown) =>
          error instanceof testCase.errorClass
          && !(error instanceof ToolFailure && error.outcomeUnknown)
          && testCase.pattern.test(error.message));
      }

      const unknownOutcomeResults: unknown[] = [
        { reason: 'expired' },
        { reason: 'cancelled' },
        { reason: 'superseded' },
        { reason: 'load_failed' },
        { reason: 'failed' },
        { reason: 'unexpected_code' },
        { reason: ' sharing_ended ' },
        { reason: 'constructor' },
        {},
        undefined,
      ];
      for (const result of unknownOutcomeResults) {
        const openCase = channel.request('owner', sessionId, { kind: 'open', tabId, url: 'https://example.org', create: false }, signal);
        expect(channel.receipt('owner', sessionId, frame!.id, tabId, false, result)).toBe(true);
        await expect(openCase).rejects.toSatisfy((error: unknown) =>
          error instanceof ToolFailure && error.outcomeUnknown === true && /may have loaded/u.test(error.message));

        const actCase = channel.request('owner', sessionId, { kind: 'act', tabId, input: { action: 'click', snapshotId: 's1', index: 0 } }, signal);
        expect(channel.receipt('owner', sessionId, frame!.id, tabId, false, result)).toBe(true);
        await expect(actCase).rejects.toSatisfy((error: unknown) =>
          error instanceof ToolFailure && error.outcomeUnknown === true && /may already have taken effect/u.test(error.message));
      }

      // Failed read-only inspect receipt -> plain ToolFailure without outcomeUnknown
      const inspectReq = channel.request('owner', sessionId, { kind: 'inspect', tabId }, signal);
      expect(channel.receipt('owner', sessionId, frame!.id, tabId, false, undefined)).toBe(true);
      await expect(inspectReq).rejects.toSatisfy((error: unknown) =>
        error instanceof ToolFailure && !error.outcomeUnknown);
    } finally {
      vi.useRealTimers();
    }
  });

  it('awaits the open receipt before sending inspect and refuses concurrent operations on the same tab while loading', async () => {
    const channel = new WindowsBrowserChannel();
    const sessionId = randomUUID();
    const tabId = 'web-' + randomUUID();
    const otherTabId = 'web-' + randomUUID();
    const sent: WindowsBrowserFrame[] = [];
    const waiters: Array<() => void> = [];
    const waitForSent = (count: number): Promise<void> => sent.length >= count
      ? Promise.resolve()
      : new Promise<void>((resolve) => {
        const check = (): void => {
          if (sent.length >= count) resolve();
          else waiters.push(check);
        };
        waiters.push(check);
      });
    channel.connect('owner', sessionId, (command) => {
      if (command.kind !== 'cancel') {
        sent.push(command);
        const pending = waiters.splice(0);
        for (const fn of pending) fn();
      }
      return true;
    });
    const signal = new AbortController().signal;

    // Start an open on tabId without resolving its receipt yet.
    const firstOpen = channel.request('owner', sessionId, { kind: 'open', tabId, url: 'https://example.org/a', create: false }, signal);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ kind: 'open', tabId });

    // A second open or an inspect to the SAME tabId while loading is refused immediately without sending any frame.
    await expect(channel.request('owner', sessionId, { kind: 'open', tabId, url: 'https://example.org/b', create: false }, signal))
      .rejects.toSatisfy((error: unknown) => error instanceof ToolRefusal && /still loading/u.test(error.message));
    await expect(channel.request('owner', sessionId, { kind: 'inspect', tabId }, signal))
      .rejects.toSatisfy((error: unknown) => error instanceof ToolRefusal && /still loading/u.test(error.message));
    expect(sent).toHaveLength(1);

    // Another tabId on the same session is NOT blocked.
    const otherOpen = channel.request('owner', sessionId, { kind: 'open', tabId: otherTabId, url: 'https://example.org/c', create: true }, signal);
    expect(sent).toHaveLength(2);
    expect(channel.receipt('owner', sessionId, sent[1]!.id, otherTabId, true, { tabId: otherTabId })).toBe(true);
    await expect(otherOpen).resolves.toEqual({ tabId: otherTabId });

    // Once the first open receipt arrives, the next inspect succeeds.
    expect(channel.receipt('owner', sessionId, sent[0]!.id, tabId, true, { tabId })).toBe(true);
    await expect(firstOpen).resolves.toEqual({ tabId });
    const inspectAfter = channel.request('owner', sessionId, { kind: 'inspect', tabId }, signal);
    expect(sent).toHaveLength(3);
    expect(sent[2]).toMatchObject({ kind: 'inspect', tabId });
    expect(channel.receipt('owner', sessionId, sent[2]!.id, tabId, true, { tabId })).toBe(true);
    await expect(inspectAfter).resolves.toEqual({ tabId });

    // End-to-end through browser_do: inspect is NEVER sent until the open receipt resolves.
    sent.length = 0;
    const origin = { ownerId: 'owner', clientId: randomUUID(), surface: 'browser' as const, tabId };
    const request = {
      principal: { objectId: 'owner' },
      server: {
        ownerObjectId: 'owner',
        workspaceCommands: {
          requestWindowsBrowser: (o: typeof origin, op: WindowsBrowserRequest, s: AbortSignal) =>
            channel.request(o.ownerId, sessionId, op, s, o.grant),
          execute: async () => undefined,
        },
        jarvisTools: { get: vi.fn() },
        settingsStore: undefined,
      },
      log: { info: vi.fn(), warn: vi.fn() },
    } as unknown as FastifyRequest;
    const agent = createBrowserAgent(
      { decide: async () => ({ operation: 'done', confidence: 1 }) },
      { generateText: async () => null, verifyCompletion: async () => ({ status: 'complete' }) },
    );
    const browserDo = createBrowserAgentModule(agent).tools.find((t) => t.name === 'browser_do')!;

    const runPromise = windowsTurn.run(origin, () =>
      browserDo.execute({ goal: 'Open example', url: 'https://example.org/' }, request, signal));
    // Wait for open to be sent, then flush microtasks and verify inspect is NOT sent while open is pending.
    await waitForSent(1);
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
    expect(sent.map((f) => f.kind)).toEqual(['open']);

    // Acknowledge open -> now inspect is sent (selectTab reused by step 1, then done verification) -> completes.
    expect(channel.receipt('owner', sessionId, sent[0]!.id, tabId, true, { tabId })).toBe(true);
    await waitForSent(2);
    expect(sent.map((f) => f.kind)).toEqual(['open', 'inspect']);
    const snap = { tabId, snapshotId: randomUUID(), title: 'Example', url: 'https://example.org/', elements: [] };
    expect(channel.receipt('owner', sessionId, sent[1]!.id, tabId, true, snap)).toBe(true);
    await waitForSent(3);
    expect(sent.map((f) => f.kind)).toEqual(['open', 'inspect', 'inspect']);
    expect(channel.receipt('owner', sessionId, sent[2]!.id, tabId, true, snap)).toBe(true);
    await expect(runPromise).resolves.toMatchObject({ status: 'completed', tabId });
  });

  it('runs the same Decision and verification loop on the original tab and never consults PC Chrome', async () => {
    const tabId = 'web-' + randomUUID();
    const origin = { ownerId:'owner', clientId:randomUUID(), surface:'browser' as const, tabId };
    const grant = randomUUID();
    let followed = false;
    const pcTool = vi.fn();
    const observe = vi.fn(async (_origin: typeof origin & {grant?:string}, op: WindowsBrowserRequest) => {
      expect(op.tabId).toBe(tabId);
      expect(_origin.grant).toBe(grant);
      if (op.kind === 'inspect') return { tabId, snapshotId:randomUUID(), title:followed?'Forecast':'Home',
        url:'https://example.org/' + (followed?'forecast':'home'), elements:[{index:0,role:'link',name:'Forecast',value:''}] };
      if (op.kind === 'act') { followed=true; return {acted:true,action:op.input.action}; }
      throw Error('Unexpected navigation');
    });
    const request = { principal:{objectId:'owner'}, server:{ownerObjectId:'owner',workspaceCommands:{
      requestWindowsBrowser:observe, execute:async()=>undefined},jarvisTools:{get:pcTool}},
      requireSharedScreenContext:true, sharedScreenContext:{screenDescription:'The weather tab',windowsTab:{id:tabId,grant}},
      log:{info:vi.fn(),warn:vi.fn()} } as unknown as FastifyRequest;
    const verify = vi.fn(async () => ({ status: followed ? 'complete' as const : 'not_complete' as const }));
    const agent = createBrowserAgent({decide:async()=>followed?{operation:'done',confidence:1}:{operation:'click',targetIndex:0,confidence:1}},
      {generateText:async()=>null,verifyCompletion:verify});
    const task = {goal:'Open forecast',screenDescription:'The weather tab'};
    await expect(windowsTurn.run(origin,()=>agent.runSharedTask(task,request,new AbortController().signal))).resolves.toMatchObject({status:'completed',tabId});
    expect(verify.mock.calls).toHaveLength(1);
    expect(observe.mock.calls.filter(([,op])=>op.kind==='act')).toHaveLength(1);
    expect(pcTool).not.toHaveBeenCalled();
    request.sharedScreenContext={screenDescription:'The weather tab',windowsTab:{id:'web-'+randomUUID(),grant}};
    await expect(windowsTurn.run(origin,()=>agent.runSharedTask(task,request,new AbortController().signal))).rejects.toThrow(/share/i);
  });

  it('defaults desktop turns to the internal browser, refuses widget internal-browser calls immediately, honours explicit surface "chrome", and keeps non-Windows turns on Chrome', async () => {
    const desktopOrigin = { ownerId:'owner', clientId:randomUUID(), surface:'desktop' as const };
    const widgetOrigin = { ownerId:'owner', clientId:randomUUID(), surface:'widget' as const };
    const panel = vi.fn(async (_origin: unknown, op: WindowsBrowserRequest) => {
      if (op.kind === 'open') return { tabId: op.tabId };
      if (op.kind === 'inspect') return { tabId: op.tabId, snapshotId: randomUUID(), title: 'Example', url: 'https://example.org/article', elements: [] };
      throw Error('Unexpected op');
    });
    const chrome = vi.fn(async () => { throw Error('chrome'); });
    let selected: string | null | undefined = null;
    const request = { principal:{objectId:'owner'}, server:{ownerObjectId:'owner',workspaceCommands:{requestWindowsBrowser:panel,execute:async()=>undefined,
      windowsWebTab:()=>selected}, jarvisTools:{get:()=>({execute:chrome})},settingsStore:undefined}, log:{info:vi.fn(),warn:vi.fn()} } as unknown as FastifyRequest;
    const agent = createBrowserAgent({decide:async()=>({operation:'done',confidence:1})},{generateText:async()=>null,verifyCompletion:async()=>({status:'complete'})});
    const browserDo = createBrowserAgentModule(agent).tools.find(tool=>tool.name==='browser_do')!;

    // Default on desktop turns goes to the internal browser without calling Chrome: with no internal browser tab in the app,
    // it opens a new one (create: true).
    const fromDesktop = await windowsTurn.run(desktopOrigin, () =>
      browserDo.execute({ goal: 'Open the article', url: 'https://example.org/article' }, request, new AbortController().signal));
    expect(fromDesktop).toMatchObject({ status: 'completed', browser: 'internal browser' });
    expect(panel.mock.calls[0]?.[1]).toMatchObject({ kind: 'open', url: 'https://example.org/article', create: true });
    expect(panel.mock.calls[0]?.[3]).toBeUndefined();
    expect(chrome).not.toHaveBeenCalled();
    // With a tab in the app, the tab Dan last selected is reused (create: false), unshared and revealed by the app (#2553).
    panel.mockClear();
    selected = 'web-' + randomUUID();
    await expect(windowsTurn.run(desktopOrigin, () =>
      browserDo.execute({ goal: 'Open the article', url: 'https://example.org/article' }, request, new AbortController().signal)))
      .resolves.toMatchObject({ status: 'completed', tabId: selected });
    expect(panel.mock.calls[0]?.slice(0, 2)).toEqual([desktopOrigin, { kind: 'open', tabId: selected, url: 'https://example.org/article', create: false }]);
    expect(panel.mock.calls.slice(1).map(([origin, op]) => [origin, op])).toEqual(
      panel.mock.calls.slice(1).map(() => [desktopOrigin, { kind: 'inspect', tabId: selected }]));
    // When the app's tabs are unknown, nothing opens: never a guessed tab and never a silent new one.
    panel.mockClear();
    selected = undefined;
    await expect(windowsTurn.run(desktopOrigin, () =>
      browserDo.execute({ goal: 'Open the article', url: 'https://example.org/article' }, request, new AbortController().signal)))
      .rejects.toThrow(/has not reported its internal browser tabs, so nothing was opened/u);
    expect(panel).not.toHaveBeenCalled();
    selected = null;

    // Widget has no internal browser pane: omitted surface and surface:"panel" refuse immediately without calling panel or Chrome.
    panel.mockClear();
    for (const surface of [undefined, 'panel'] as const) {
      await expect(windowsTurn.run(widgetOrigin, () =>
        browserDo.execute({ goal: 'Go to YouTube', url: 'https://www.youtube.com/', ...(surface ? { surface } : {}) }, request, new AbortController().signal)))
        .rejects.toSatisfy((error: unknown) =>
          error instanceof ToolRefusal && /compact Windows widget has no internal browser pane/u.test(error.message));
    }
    expect(panel).not.toHaveBeenCalled();
    expect(chrome).not.toHaveBeenCalled();

    // Explicit surface:"chrome" from widget or desktop routes to the external browser (Chrome).
    await expect(windowsTurn.run(widgetOrigin, () =>
      browserDo.execute({ goal: 'Go to YouTube in Chrome', url: 'https://www.youtube.com/', surface: 'chrome' }, request, new AbortController().signal)))
      .rejects.toThrow('chrome');
    expect(chrome.mock.calls[0]?.[0]).toEqual({ target: 'url', value: 'https://www.youtube.com/' });
    expect(panel).not.toHaveBeenCalled();

    chrome.mockClear();
    await expect(windowsTurn.run(desktopOrigin, () =>
      browserDo.execute({ goal: 'Go to google in Chrome', url: 'https://www.google.com/', surface: 'chrome' }, request, new AbortController().signal)))
      .rejects.toThrow('chrome');
    expect(chrome.mock.calls[0]?.[0]).toEqual({ target: 'url', value: 'https://www.google.com/' });
    expect(panel).not.toHaveBeenCalled();

    // Outside the Windows app (e.g. iPhone/web), omitted surface still goes to Chrome and surface:"panel" is refused.
    chrome.mockClear();
    await expect(browserDo.execute({ goal: 'Go to google', url: 'https://www.google.com/' }, request, new AbortController().signal)).rejects.toThrow('chrome');
    expect(chrome).toHaveBeenCalledTimes(1);
    await expect(browserDo.execute({ goal: 'Show the article', surface: 'panel' }, request, new AbortController().signal)).rejects.toThrow(/only available from the Jarvis app/u);
  });

  it('refuses a PI-supplied tabId on desktop turns that have no origin tab', async () => {
    const desktopOrigin = { ownerId: 'owner', clientId: randomUUID(), surface: 'desktop' as const };
    const panel = vi.fn();
    const request = {
      principal: { objectId: 'owner' },
      server: { ownerObjectId: 'owner', workspaceCommands: { requestWindowsBrowser: panel, execute: async () => undefined }, jarvisTools: { get: vi.fn() }, settingsStore: undefined },
      log: { info: vi.fn(), warn: vi.fn() },
    } as unknown as FastifyRequest;
    const agent = createBrowserAgent({ decide: async () => ({ operation: 'done', confidence: 1 }) }, { generateText: async () => null, verifyCompletion: async () => ({ status: 'complete' }) });
    const browserDo = createBrowserAgentModule(agent).tools.find((tool) => tool.name === 'browser_do')!;

    for (const input of [
      { goal: 'Open YouTube in that tab', url: 'https://www.youtube.com/', tabId: 'web-' + randomUUID() },
      { goal: 'Read that tab', mode: 'observe' as const, tabId: 'web-' + randomUUID() },
    ]) {
      await expect(windowsTurn.run(desktopOrigin, () =>
        browserDo.execute(input, request, new AbortController().signal)))
        .rejects.toSatisfy((error: unknown) =>
          error instanceof ToolRefusal && /cannot name a tab/u.test(error.message));
    }
    expect(panel).not.toHaveBeenCalled();
  });

  it('observes a shared internal browser tab in one call, returns observed on zero-action act, and redacts sensitive fields without false positives', async () => {
    const tabId = 'web-' + randomUUID();
    const origin = { ownerId: 'owner', clientId: randomUUID(), surface: 'browser' as const, tabId };
    const grant = randomUUID();
    const pcTool = vi.fn();
    const decide = vi.fn(async () => ({ operation: 'done' as const, confidence: 1 }));
    const verify = vi.fn(async () => ({ status: 'complete' as const }));
    const progressCommands: Array<{ view?: { data?: { content?: string } } }> = [];
    let empty = false;
    const observe = vi.fn(async (_origin: typeof origin & { grant?: string }, op: WindowsBrowserRequest) => {
      expect(op).toEqual({ kind: 'inspect', tabId });
      expect(_origin.grant).toBe(grant);
      return {
        tabId,
        snapshotId: randomUUID(),
        title: 'Hotpot Tokenization Guide 2026',
        url: 'https://example.org/docs?q=hotpot&token=secret123&apiKey=k9&sig=abc&page=2#section=top&code=482913&auth_token=xyz',
        elements: empty ? [] : [
          { index: 0, role: 'heading', name: 'Getting started 482913', value: '' },
          // True positives: sensitive field names (word/segment boundaries: camelCase, snake_case, kebab-case, spaces)
          { index: 1, role: 'textbox', name: 'userPassword', value: 'hunter2' },
          { index: 2, role: 'textbox', name: 'api_token', value: 'tok_live_123' },
          { index: 3, role: 'textbox', name: 'client-secret', value: 'shh' },
          { index: 4, role: 'textbox', name: 'One-time verification code', value: '482913' },
          { index: 5, role: 'textbox', name: 'OTP', value: '482913' },
          // True positive: code control value redacted; contiguous Luhn card number redacted
          { index: 6, role: 'textbox', name: 'Login PIN', value: '482913' },
          { index: 7, role: 'textbox', name: 'Billing note', value: 'Card 4532-0151-1283-0366' },
          // False positives that MUST be preserved: substring words, non-code numbers, scattered digits
          { index: 8, role: 'textbox', name: 'Hotpot order', value: '2026' },
          { index: 9, role: 'textbox', name: 'Footprint', value: '1234' },
          { index: 10, role: 'textbox', name: 'Secretary', value: '14999' },
          { index: 11, role: 'textbox', name: 'Tokenization', value: 'Ref 4532 item 0151 batch 1283 lot 0366' },
          { index: 12, role: 'textbox', name: 'Postal code', value: '2100' },
        ],
      };
    });
    const request = {
      principal: { objectId: 'owner' },
      server: {
        ownerObjectId: 'owner',
        workspaceCommands: {
          requestWindowsBrowser: observe,
          execute: async (_owner: string, command: { view?: { data?: { content?: string } } }) => {
            progressCommands.push(command);
          },
        },
        jarvisTools: { get: pcTool },
        settingsStore: undefined,
      },
      requireSharedScreenContext: true,
      sharedScreenContext: { screenDescription: 'The docs tab', windowsTab: { id: tabId, grant } },
      log: { info: vi.fn(), warn: vi.fn() },
    } as unknown as FastifyRequest;
    const agent = createBrowserAgent({ decide }, { generateText: async () => null, verifyCompletion: verify });
    const tools = createBrowserAgentModule(agent).tools;
    const browserDoShared = tools.find((tool) => tool.name === 'browser_do_shared')!;
    const browserDo = tools.find((tool) => tool.name === 'browser_do')!;

    // Explicit observe finishes in 1 inspect call, carries acted:false, redacts sensitive controls & URL params, and tells PI not to make a second call.
    const observed = await windowsTurn.run(origin, () =>
      browserDoShared.execute({ goal: 'Can you see the browser window?', mode: 'observe' }, request, new AbortController().signal));
    expect(observed).toMatchObject({
      status: 'completed',
      acted: false,
      browser: 'shared internal browser tab',
      tabId,
      steps: 1,
      observed: {
        title: 'Hotpot Tokenization Guide 2026',
        url: 'https://example.org/docs?q=hotpot&page=2#section=top',
        elements: [
          { index: 0, role: 'heading', name: 'Getting started 482913', value: '' },
          { index: 6, role: 'textbox', name: 'Login PIN', value: '[redacted]' },
          { index: 7, role: 'textbox', name: 'Billing note', value: 'Card [redacted]' },
          { index: 8, role: 'textbox', name: 'Hotpot order', value: '2026' },
          { index: 9, role: 'textbox', name: 'Footprint', value: '1234' },
          { index: 10, role: 'textbox', name: 'Secretary', value: '14999' },
          { index: 11, role: 'textbox', name: 'Tokenization', value: 'Ref 4532 item 0151 batch 1283 lot 0366' },
          { index: 12, role: 'textbox', name: 'Postal code', value: '2100' },
        ],
      },
    });
    expect((observed as { result: string }).result).toContain('without making another browser call');
    expect((observed as { result: string }).result).not.toContain('call again with mode "act"');
    expect(observe).toHaveBeenCalledTimes(1);
    expect(decide).not.toHaveBeenCalled();
    expect(verify).not.toHaveBeenCalled();
    expect(pcTool).not.toHaveBeenCalled();
    expect(progressCommands[0]?.view?.data?.content).toContain('Browser: shared internal browser tab');

    // Empty snapshot reports empty/loading instead of bare completed.
    empty = true;
    const emptyResult = await windowsTurn.run(origin, () =>
      browserDoShared.execute({ goal: 'What is on this page?', mode: 'observe' }, request, new AbortController().signal));
    expect(emptyResult).toMatchObject({ status: 'completed', acted: false, steps: 1 });
    expect((emptyResult as { result: string }).result).toMatch(/empty or was still loading/u);

    // Even if mode is omitted on a look-only question and Decision returns done with zero actions, the response includes observed so no second call is needed.
    empty = false;
    observe.mockClear();
    const actResult = await windowsTurn.run(origin, () =>
      browserDoShared.execute({ goal: 'Can you see what is on the page?' }, request, new AbortController().signal));
    expect(actResult).toMatchObject({
      status: 'completed',
      acted: false,
      browser: 'shared internal browser tab',
      tabId,
      observed: { title: 'Hotpot Tokenization Guide 2026', url: 'https://example.org/docs?q=hotpot&page=2#section=top' },
    });
    expect(decide).toHaveBeenCalledTimes(1);
    expect(verify).toHaveBeenCalledTimes(1);

    // Another tabId is refused.
    await expect(windowsTurn.run(origin, () =>
      browserDo.execute({ goal: 'Can you see it?', mode: 'observe', tabId: 'web-' + randomUUID() }, request, new AbortController().signal)))
      .rejects.toThrow(/only covers the shared internal browser tab/u);
  });

  it('returns not_completed with the last observation if an act run on a shared internal browser tab hits the step limit with zero actions', async () => {
    const tabId = 'web-' + randomUUID();
    const origin = { ownerId: 'owner', clientId: randomUUID(), surface: 'browser' as const, tabId };
    const grant = randomUUID();
    const observe = vi.fn(async (_origin: typeof origin & { grant?: string }, op: WindowsBrowserRequest) => {
      if (op.kind === 'inspect') {
        return {
          tabId,
          snapshotId: randomUUID(),
          title: 'Status Page',
          url: 'https://example.org/status?session=secret-sess&view=all',
          elements: [{ index: 0, role: 'heading', name: 'All systems operational', value: '' }],
        };
      }
      return { acted: true, action: op.input.action };
    });
    const request = {
      principal: { objectId: 'owner' },
      server: {
        ownerObjectId: 'owner',
        workspaceCommands: { requestWindowsBrowser: observe, execute: async () => undefined },
        jarvisTools: { get: vi.fn() },
        settingsStore: undefined,
      },
      requireSharedScreenContext: true,
      sharedScreenContext: { screenDescription: 'The status tab', windowsTab: { id: tabId, grant } },
      log: { info: vi.fn(), warn: vi.fn() },
    } as unknown as FastifyRequest;

    // Decision always returns done, verify always returns false -> 2 steps with zero actions taken.
    const noActAgent = createBrowserAgent(
      { decide: async () => ({ operation: 'done', confidence: 1 }) },
      { generateText: async () => null, verifyCompletion: async () => ({ status: 'not_complete' }) },
      { maxSteps: 2 },
    );
    const noActResult = await windowsTurn.run(origin, () =>
      noActAgent.runSharedTask({ goal: 'Click submit', screenDescription: 'The status tab' }, request, new AbortController().signal));
    expect(noActResult).toMatchObject({
      status: 'not_completed',
      acted: false,
      browser: 'shared internal browser tab',
      tabId,
      steps: 2,
      observed: { title: 'Status Page', url: 'https://example.org/status?view=all' },
    });
    expect(noActResult.result).toContain('was NOT performed and could not be completed');
    expect(noActResult.result).not.toContain('call again with mode "act"');

    // When an action WAS taken, hitting the step limit throws an outcomeUnknown failure saying actions already ran.
    let actedStep = 0;
    const actedAgent = createBrowserAgent(
      {
        decide: async () => {
          actedStep += 1;
          return actedStep === 1
            ? { operation: 'click', targetIndex: 0, confidence: 1 }
            : { operation: 'done', confidence: 1 };
        },
      },
      { generateText: async () => null, verifyCompletion: async () => ({ status: 'not_complete' }) },
      { maxSteps: 2 },
    );
    await expect(windowsTurn.run(origin, () =>
      actedAgent.runSharedTask({ goal: 'Click the link', screenDescription: 'The status tab' }, request, new AbortController().signal)))
      .rejects.toSatisfy((error: unknown) =>
        error instanceof ToolFailure
        && error.outcomeUnknown === true
        && /Already ran page actions.*did not reach verified completion within 2 steps/u.test(error.message));
  });

  it('navigates a shared internal browser tab under the same validated grant, honours explicit Chrome on Chat and Windows Voice, and refuses ungranted navigation', async () => {
    const tabId = 'web-' + randomUUID();
    const typedOrigin = { ownerId: 'owner', clientId: randomUUID(), surface: 'browser' as const, tabId };
    const grant = randomUUID();
    const chrome = vi.fn(async () => { throw Error('chrome'); });
    const panel = vi.fn(async (origin: typeof typedOrigin & { grant?: string }, op: WindowsBrowserRequest) => {
      if (op.kind === 'open') {
        expect(op.create).toBe(false);
        expect(op.tabId).toBe(tabId);
        return { tabId };
      }
      if (op.kind === 'inspect') {
        return { tabId, snapshotId: randomUUID(), title: 'YouTube', url: 'https://www.youtube.com/', elements: [] };
      }
      throw Error('Unexpected op');
    });
    const sharedRequest = {
      principal: { objectId: 'owner' },
      server: {
        ownerObjectId: 'owner',
        workspaceCommands: { requestWindowsBrowser: panel, execute: async () => undefined },
        jarvisTools: { get: () => ({ execute: chrome }) },
        settingsStore: undefined,
      },
      requireSharedScreenContext: true,
      sharedScreenContext: { screenDescription: 'The docs tab', windowsTab: { id: tabId, grant } },
      log: { info: vi.fn(), warn: vi.fn() },
    } as unknown as FastifyRequest;
    const agent = createBrowserAgent({ decide: async () => ({ operation: 'done', confidence: 1 }) }, { generateText: async () => null, verifyCompletion: async () => ({ status: 'complete' }) });
    const tools = createBrowserAgentModule(agent).tools;
    const browserDo = tools.find((tool) => tool.name === 'browser_do')!;
    const browserDoShared = tools.find((tool) => tool.name === 'browser_do_shared')!;

    // Default browser_do with url on a shared internal browser tab navigates that granted tab (create: false, grant attached).
    const navigatedViaDo = await windowsTurn.run(typedOrigin, () =>
      browserDo.execute({ goal: 'Go to YouTube', url: 'https://www.youtube.com/' }, sharedRequest, new AbortController().signal));
    expect(navigatedViaDo).toMatchObject({ status: 'completed', browser: 'shared internal browser tab', tabId });
    expect(panel.mock.calls[0]?.[0]).toMatchObject({ tabId, grant });
    expect(panel.mock.calls[0]?.[1]).toEqual({ kind: 'open', tabId, url: 'https://www.youtube.com/', create: false });
    expect(chrome).not.toHaveBeenCalled();

    // browser_do_shared with url on a shared internal browser tab also navigates the granted tab.
    panel.mockClear();
    const navigatedViaShared = await windowsTurn.run(typedOrigin, () =>
      browserDoShared.execute({ goal: 'Go to YouTube', url: 'https://www.youtube.com/' }, sharedRequest, new AbortController().signal));
    expect(navigatedViaShared).toMatchObject({ status: 'completed', browser: 'shared internal browser tab', tabId });
    expect(panel.mock.calls[0]?.[0]).toMatchObject({ tabId, grant });
    expect(panel.mock.calls[0]?.[1]).toEqual({ kind: 'open', tabId, url: 'https://www.youtube.com/', create: false });

    // Refuses a mismatched tab grant on shared navigation.
    const wrongGrantRequest = {
      ...sharedRequest,
      sharedScreenContext: { screenDescription: 'The docs tab', windowsTab: { id: 'web-' + randomUUID(), grant } },
    } as unknown as FastifyRequest;
    await expect(windowsTurn.run(typedOrigin, () =>
      browserDo.execute({ goal: 'Go to YouTube', url: 'https://www.youtube.com/' }, wrongGrantRequest, new AbortController().signal)))
      .rejects.toThrow(/Share the originating internal browser tab/u);

    // Refuses url on a shared Chrome screen (no windowsTab grant) without giving a futile Chrome retry instruction.
    const sharedChromeRequest = {
      ...sharedRequest,
      sharedScreenContext: { screenDescription: 'A Chrome window' },
    } as unknown as FastifyRequest;
    for (const tool of [browserDo, browserDoShared]) {
      await expect(tool.execute({ goal: 'Go to YouTube', url: 'https://www.youtube.com/' }, sharedChromeRequest, new AbortController().signal))
        .rejects.toSatisfy((error: unknown) =>
          error instanceof ToolRefusal
          && /cannot navigate to a new URL/u.test(error.message)
          && !/Call browser_do with surface/u.test(error.message));
    }

    // Explicit surface:"chrome" routes to Chrome on both typed Chat and Windows Voice shared-tab turns.
    await expect(windowsTurn.run(typedOrigin, () =>
      browserDo.execute({ goal: 'Go to YouTube in Chrome', surface: 'chrome', url: 'https://www.youtube.com/' }, sharedRequest, new AbortController().signal)))
      .rejects.toThrow('chrome');
    expect(chrome).toHaveBeenCalledTimes(1);

    const voiceOrigin = { ...typedOrigin, grant };
    chrome.mockClear();
    await expect(windowsTurn.run(voiceOrigin, () =>
      browserDo.execute({ goal: 'Go to YouTube in Chrome', surface: 'chrome', url: 'https://www.youtube.com/' }, sharedRequest, new AbortController().signal)))
      .rejects.toThrow('chrome');
    expect(chrome).toHaveBeenCalledTimes(1);

    // On an unshared Windows browser turn, omitted surface with url navigates origin.tabId (create: false).
    panel.mockClear();
    const unsharedRequest = {
      ...sharedRequest,
      requireSharedScreenContext: false,
      sharedScreenContext: undefined,
    } as unknown as FastifyRequest;
    const opened = await windowsTurn.run(typedOrigin, () =>
      browserDo.execute({ goal: 'Show the article', url: 'https://example.org/article' }, unsharedRequest, new AbortController().signal));
    expect(opened).toMatchObject({ status: 'completed', browser: 'internal browser', tabId });
    expect(panel.mock.calls[0]?.[0]).not.toHaveProperty('grant');
    expect(panel.mock.calls[0]?.[1]).toEqual({ kind: 'open', tabId, url: 'https://example.org/article', create: false });
  });

  it('reports truthfully when navigation succeeded in Chrome or the internal browser and only a later step failed', async () => {
    const toolsMap = new Map<string, { execute: ReturnType<typeof vi.fn> }>([
      ['pc_open', { execute: vi.fn(async () => ({ opened: true })) }],
      ['pc_browser_tabs', { execute: vi.fn(async () => ({ tabs: [{ id: 'tab-1', title: 'YouTube', url: 'https://www.youtube.com/', focused: true }], nextOffset: null })) }],
      ['pc_browser_snapshot', { execute: vi.fn(async () => { throw new ToolFailure('The PC could not complete that command.'); }) }],
    ]);
    const request = {
      principal: { objectId: 'owner' },
      server: {
        ownerObjectId: 'owner',
        workspaceCommands: { execute: async () => undefined },
        jarvisTools: { get: (name: string) => toolsMap.get(name) },
        settingsStore: undefined,
      },
      log: { info: vi.fn(), warn: vi.fn() },
    } as unknown as FastifyRequest;
    const agent = createBrowserAgent({ decide: vi.fn() }, { generateText: async () => null, verifyCompletion: vi.fn() });
    const browserDo = createBrowserAgentModule(agent).tools.find((tool) => tool.name === 'browser_do')!;

    // Chrome opened YouTube, then snapshot failed (e.g. window closed mid-task) -> truthful outcomeUnknown failure, never "Not done."
    let caught: unknown;
    try {
      await browserDo.execute({ goal: 'Go to YouTube', url: 'https://www.youtube.com/', surface: 'chrome' }, request, new AbortController().signal);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ToolFailure);
    expect((caught as ToolFailure).outcomeUnknown).toBe(true);
    expect((caught as ToolFailure).message).toBe(
      'Opened https://www.youtube.com/ in the external browser (Chrome), but reading the page failed: The PC could not complete that command. Check the page before repeating.',
    );
    expect(confirmToolCall('browser_do', 'error', {
      error: (caught as ToolFailure).message,
      outcomeUnknown: (caught as ToolFailure).outcomeUnknown,
    })).toBe((caught as ToolFailure).message);

    // Chrome opened YouTube, then listing tabs failed (extension / window closed) -> truthful listing failure.
    toolsMap.set('pc_browser_tabs', { execute: vi.fn(async () => { throw new ToolFailure('The PC could not complete that command.'); }) });
    let listCaught: unknown;
    try {
      await browserDo.execute({ goal: 'Go to YouTube', url: 'https://www.youtube.com/', surface: 'chrome' }, request, new AbortController().signal);
    } catch (error) {
      listCaught = error;
    }
    expect(listCaught).toBeInstanceOf(ToolFailure);
    expect((listCaught as ToolFailure).outcomeUnknown).toBe(true);
    expect((listCaught as ToolFailure).message).toBe(
      'Opened https://www.youtube.com/ in the external browser (Chrome), but finding the opened tab failed: The PC could not complete that command. Check the page before repeating.',
    );

    // Internal browser opened the page, then inspect failed -> truthful post-navigation failure.
    const tabId = 'web-' + randomUUID();
    const origin = { ownerId: 'owner', clientId: randomUUID(), surface: 'browser' as const, tabId };
    const panelRequest = {
      ...request,
      server: {
        ...request.server,
        workspaceCommands: {
          execute: async () => undefined,
          requestWindowsBrowser: vi.fn(async (_origin: unknown, op: WindowsBrowserRequest) => {
            if (op.kind === 'open') return { tabId };
            throw new ToolFailure('The internal browser did not return the page snapshot.');
          }),
        },
      },
    } as unknown as FastifyRequest;
    let panelCaught: unknown;
    try {
      await windowsTurn.run(origin, () =>
        browserDo.execute({ goal: 'Go to YouTube', url: 'https://www.youtube.com/' }, panelRequest, new AbortController().signal));
    } catch (error) {
      panelCaught = error;
    }
    expect(panelCaught).toBeInstanceOf(ToolFailure);
    expect((panelCaught as ToolFailure).outcomeUnknown).toBe(true);
    expect((panelCaught as ToolFailure).message).toBe(
      'Opened https://www.youtube.com/ in the internal browser, but reading the page failed: The internal browser did not return the page snapshot. Check the page before repeating.',
    );
  });

  it('tracks acted without navigation as outcomeUnknown, reports deciding/verifying phases accurately, and preserves policy ToolRefusals', async () => {
    const tabId = 'web-' + randomUUID();
    const origin = { ownerId: 'owner', clientId: randomUUID(), surface: 'browser' as const, tabId };
    const grant = randomUUID();
    let failInspectAfterAct = false;
    let acted = false;
    const panel = vi.fn(async (_origin: unknown, op: WindowsBrowserRequest) => {
      if (op.kind === 'open') return { tabId };
      if (op.kind === 'inspect') {
        if (failInspectAfterAct && acted) throw new ToolFailure('The internal browser did not return the page snapshot.');
        return {
          tabId,
          snapshotId: randomUUID(),
          title: 'Checkout',
          url: 'https://example.org/checkout',
          elements: [
            { index: 0, role: 'button', name: 'Continue', value: '' },
            { index: 1, role: 'textbox', name: 'Search', value: '' },
          ],
        };
      }
      acted = true;
      return { acted: true, action: op.input.action };
    });
    const sharedRequest = {
      principal: { objectId: 'owner' },
      server: { ownerObjectId: 'owner', workspaceCommands: { requestWindowsBrowser: panel, execute: async () => undefined }, jarvisTools: { get: vi.fn() }, settingsStore: undefined },
      requireSharedScreenContext: true,
      sharedScreenContext: { screenDescription: 'Checkout tab', windowsTab: { id: tabId, grant } },
      log: { info: vi.fn(), warn: vi.fn() },
    } as unknown as FastifyRequest;

    // 1. Click succeeded (no navigation), then next snapshot fails -> outcomeUnknown: true, never plain failure.
    failInspectAfterAct = true;
    const postClickAgent = createBrowserAgent(
      { decide: async () => ({ operation: 'click', targetIndex: 0, confidence: 1 }) },
      { generateText: async () => null, verifyCompletion: async () => ({ status: 'complete' }) },
    );
    await expect(windowsTurn.run(origin, () =>
      postClickAgent.runSharedTask({ goal: 'Click Continue', screenDescription: 'Checkout tab' }, sharedRequest, new AbortController().signal)))
      .rejects.toSatisfy((error: unknown) =>
        error instanceof ToolFailure
        && error.outcomeUnknown === true
        && /^Already ran page actions in the shared internal browser tab, but reading the page failed:/u.test(error.message));

    // 2. Planner failure reports "choosing the next step failed"; verifier failure reports "verifying completion failed".
    failInspectAfterAct = false;
    acted = false;
    const plannerFailAgent = createBrowserAgent(
      { decide: async () => { throw new ToolFailure('Decision timed out.'); } },
      { generateText: async () => null, verifyCompletion: async () => ({ status: 'complete' }) },
    );
    const unsharedRequest = {
      ...sharedRequest,
      requireSharedScreenContext: false,
      sharedScreenContext: undefined,
    } as unknown as FastifyRequest;
    const plannerDo = createBrowserAgentModule(plannerFailAgent).tools.find((t) => t.name === 'browser_do')!;
    await expect(windowsTurn.run(origin, () =>
      plannerDo.execute({ goal: 'Open checkout and click Continue', url: 'https://example.org/checkout' }, unsharedRequest, new AbortController().signal)))
      .rejects.toSatisfy((error: unknown) =>
        error instanceof ToolFailure
        && error.outcomeUnknown === true
        && /choosing the next step failed: Decision timed out\./u.test(error.message));

    const verifierFailAgent = createBrowserAgent(
      { decide: async () => ({ operation: 'done', confidence: 1 }) },
      { generateText: async () => null, verifyCompletion: async () => { throw new ToolFailure('Verifier unavailable.'); } },
    );
    const verifierDo = createBrowserAgentModule(verifierFailAgent).tools.find((t) => t.name === 'browser_do')!;
    await expect(windowsTurn.run(origin, () =>
      verifierDo.execute({ goal: 'Open checkout and click Continue', url: 'https://example.org/checkout' }, unsharedRequest, new AbortController().signal)))
      .rejects.toSatisfy((error: unknown) =>
        error instanceof ToolFailure
        && error.outcomeUnknown === true
        && /verifying completion failed: Verifier unavailable\./u.test(error.message));

    // 3. Policy ToolRefusals (ungranted keys/type_focused/type/non-link click) stay ToolRefusal even after navigation and never send act.
    panel.mockClear();
    const keysAgent = createBrowserAgent(
      { decide: async () => ({ operation: 'keys', keys: ['Enter'], confidence: 1 }) },
      { generateText: async () => null, verifyCompletion: async () => ({ status: 'complete' }) },
    );
    const keysDo = createBrowserAgentModule(keysAgent).tools.find((t) => t.name === 'browser_do')!;
    await expect(windowsTurn.run(origin, () =>
      keysDo.execute({ goal: 'Press Enter', url: 'https://example.org/checkout' }, unsharedRequest, new AbortController().signal)))
      .rejects.toSatisfy((error: unknown) =>
        error instanceof ToolRefusal && /Keyboard shortcuts and focused typing in the internal browser only work in a shared tab/u.test(error.message));
    expect(panel.mock.calls.filter(([, op]) => op.kind === 'act')).toHaveLength(0);

    panel.mockClear();
    const focusedTypeAgent = createBrowserAgent(
      { decide: async () => ({ operation: 'type_focused', text: 'headphones', confidence: 1 }) },
      { generateText: async () => null, verifyCompletion: async () => ({ status: 'complete' }) },
    );
    const focusedTypeDo = createBrowserAgentModule(focusedTypeAgent).tools.find((t) => t.name === 'browser_do')!;
    await expect(windowsTurn.run(origin, () =>
      focusedTypeDo.execute({ goal: 'Type "headphones"', url: 'https://example.org/checkout' }, unsharedRequest, new AbortController().signal)))
      .rejects.toSatisfy((error: unknown) =>
        error instanceof ToolRefusal && /Keyboard shortcuts and focused typing in the internal browser only work in a shared tab/u.test(error.message));
    expect(panel.mock.calls.filter(([, op]) => op.kind === 'act')).toHaveLength(0);

    panel.mockClear();
    const typeAgent = createBrowserAgent(
      { decide: async () => ({ operation: 'type', targetIndex: 1, textPurpose: 'search query', confidence: 1 }) },
      { generateText: async () => 'headphones', verifyCompletion: async () => ({ status: 'complete' }) },
    );
    const typeDo = createBrowserAgentModule(typeAgent).tools.find((t) => t.name === 'browser_do')!;
    await expect(windowsTurn.run(origin, () =>
      typeDo.execute({ goal: 'Search for "headphones"', url: 'https://example.org/checkout' }, unsharedRequest, new AbortController().signal)))
      .rejects.toSatisfy((error: unknown) =>
        error instanceof ToolRefusal && /Typing and selecting in the internal browser only work in a shared tab/u.test(error.message));
    expect(panel.mock.calls.filter(([, op]) => op.kind === 'act')).toHaveLength(0);

    // Clicking a non-link button on an unshared internal browser tab stays ToolRefusal and never sends act.
    panel.mockClear();
    const buttonAgent = createBrowserAgent(
      { decide: async () => ({ operation: 'click', targetIndex: 0, confidence: 1 }) },
      { generateText: async () => null, verifyCompletion: async () => ({ status: 'complete' }) },
    );
    const buttonDo = createBrowserAgentModule(buttonAgent).tools.find((t) => t.name === 'browser_do')!;
    await expect(windowsTurn.run(origin, () =>
      buttonDo.execute({ goal: 'Click Continue', url: 'https://example.org/checkout' }, unsharedRequest, new AbortController().signal)))
      .rejects.toSatisfy((error: unknown) =>
        error instanceof ToolRefusal && /only click links/u.test(error.message));
    expect(panel.mock.calls.filter(([, op]) => op.kind === 'act')).toHaveLength(0);

    // Sharing ended mid-task after a real click: the refusal keeps its reason and also says the click already ran, as an
    // unknown outcome, so nobody repeats the click (#2553).
    let callsAfterAct = 0;
    const endedRequest = {
      ...sharedRequest,
      server: {
        ...sharedRequest.server,
        workspaceCommands: {
          execute: async () => undefined,
          requestWindowsBrowser: vi.fn(async (_origin: unknown, op: WindowsBrowserRequest) => {
            if (op.kind === 'inspect') {
              if (callsAfterAct > 0) throw new ToolRefusal('Sharing ended for this tab. Ask Dan to share the tab again.');
              return {
                tabId,
                snapshotId: randomUUID(),
                title: 'Checkout',
                url: 'https://example.org/checkout',
                elements: [{ index: 0, role: 'button', name: 'Continue', value: '' }],
              };
            }
            callsAfterAct += 1;
            return { acted: true, action: op.input.action };
          }),
        },
      },
    } as unknown as FastifyRequest;
    await expect(windowsTurn.run(origin, () =>
      postClickAgent.runSharedTask({ goal: 'Click Continue', screenDescription: 'Checkout tab' }, endedRequest, new AbortController().signal)))
      .rejects.toSatisfy((error: unknown) =>
        error instanceof ToolFailure && error.outcomeUnknown === true &&
        /^Already ran page actions in the shared internal browser tab, but .*Sharing ended for this tab\. Ask Dan to share the tab again\./u.test(error.message));
  });

  it('refuses reading an unshared internal browser tab when no share grant is bound to the turn', async () => {
    const tabId = 'web-' + randomUUID();
    const origin = { ownerId: 'owner', clientId: randomUUID(), surface: 'browser' as const, tabId };
    const observe = vi.fn();
    const request = {
      principal: { objectId: 'owner' },
      server: {
        ownerObjectId: 'owner',
        workspaceCommands: { requestWindowsBrowser: observe, execute: async () => undefined },
        jarvisTools: { get: vi.fn() },
        settingsStore: undefined,
      },
      log: { info: vi.fn(), warn: vi.fn() },
    } as unknown as FastifyRequest;
    const agent = createBrowserAgent({ decide: vi.fn() }, { generateText: async () => null, verifyCompletion: vi.fn() });
    const tools = createBrowserAgentModule(agent).tools;
    const browserDo = tools.find((tool) => tool.name === 'browser_do')!;
    const browserDoShared = tools.find((tool) => tool.name === 'browser_do_shared')!;

    await expect(windowsTurn.run(origin, () =>
      browserDo.execute({ goal: 'What is on this page?', mode: 'observe' }, request, new AbortController().signal)))
      .rejects.toThrow(/not shared with this turn.*mode "act" and url/u);
    await expect(windowsTurn.run({ ownerId: 'owner', clientId: randomUUID(), surface: 'desktop' as const }, () =>
      browserDo.execute({ goal: 'What is on this page?', mode: 'observe' }, request, new AbortController().signal)))
      .rejects.toSatisfy((error: unknown) =>
        error instanceof ToolRefusal && /no originating internal browser tab to observe.*mode "act" and url/u.test(error.message));
    await expect(windowsTurn.run(origin, () =>
      browserDo.execute({ goal: 'Click the link' }, request, new AbortController().signal)))
      .rejects.toThrow(/not shared with this turn/u);
    await expect(windowsTurn.run(origin, () =>
      browserDoShared.execute({ goal: 'Can you see it?' }, request, new AbortController().signal)))
      .rejects.toThrow(/share an external browser \(Chrome\) tab or an internal browser tab/u);
    expect(observe).not.toHaveBeenCalled();
  });

  it('allows keys, type_focused and non-link clicks on a shared internal browser tab without ever sending confirmed or leaking the grant', async () => {
    const tabId = 'web-' + randomUUID();
    const grant = randomUUID();
    const origin = { ownerId: 'owner', clientId: randomUUID(), surface: 'browser' as const, tabId };
    const sentActs: Array<Record<string, unknown>> = [];
    let step = 0;
    const panel = vi.fn(async (reqOrigin: typeof origin & { grant?: string }, op: WindowsBrowserRequest) => {
      expect(reqOrigin.grant).toBe(grant);
      if (op.kind === 'inspect') {
        return {
          tabId,
          snapshotId: `snap-${step}`,
          title: 'Form',
          url: 'https://example.org/form',
          elements: [
            { index: 0, role: 'textbox', name: 'Search', value: '' },
            { index: 1, role: 'checkbox', name: 'Remember', value: '' },
            { index: 2, role: 'button', name: 'Submit', value: '' },
          ],
        };
      }
      if (op.kind === 'act') {
        sentActs.push(op.input as unknown as Record<string, unknown>);
        step += 1;
        return { acted: true, action: op.input.action };
      }
      throw new Error('Unexpected op');
    });
    const sharedRequest = {
      principal: { objectId: 'owner' },
      server: { ownerObjectId: 'owner', workspaceCommands: { requestWindowsBrowser: panel, execute: async () => undefined }, jarvisTools: { get: vi.fn() }, settingsStore: undefined },
      requireSharedScreenContext: true,
      sharedScreenContext: { screenDescription: 'Form tab', windowsTab: { id: tabId, grant } },
      log: { info: vi.fn(), warn: vi.fn() },
    } as unknown as FastifyRequest;

    const script = [
      { operation: 'click' as const, targetIndex: 0, confidence: 1 },
      { operation: 'type_focused' as const, text: 'nordic', confidence: 1 },
      { operation: 'click' as const, targetIndex: 1, confidence: 1 },
      { operation: 'keys' as const, keys: ['Tab'] as const, confidence: 1 },
      { operation: 'done' as const, confidence: 1 },
    ];
    let decisionIndex = 0;
    const agent = createBrowserAgent(
      { decide: async () => script[decisionIndex++]! },
      { generateText: async () => null, verifyCompletion: async () => ({ status: 'complete' }) },
    );
    const result = await windowsTurn.run(origin, () =>
      agent.runSharedTask({ goal: 'Search for "nordic" and move to the next field', screenDescription: 'Form tab' }, sharedRequest, new AbortController().signal));
    expect(result).toMatchObject({ status: 'completed', tabId });
    expect(JSON.stringify(result)).not.toContain(grant);
    expect(sentActs).toHaveLength(4);
    expect(sentActs[0]).toMatchObject({ action: 'click', elementIndex: 0, snapshotId: 'snap-0' });
    expect(sentActs[1]).toMatchObject({ action: 'type_focused', text: 'nordic', snapshotId: 'snap-1' });
    expect(sentActs[2]).toMatchObject({ action: 'click', elementIndex: 1, snapshotId: 'snap-2' });
    expect(sentActs[3]).toMatchObject({ action: 'keys', keys: ['Tab'], snapshotId: 'snap-3', requiresConfirmation: false });
    for (const act of sentActs) expect(act).not.toHaveProperty('confirmed');
    expect(sentActs[1]).not.toHaveProperty('elementIndex');
    expect(sentActs[3]).not.toHaveProperty('elementIndex');

    // Internal browser keys with Enter or Space (alone, with Shift, or in a sequence) always carry requiresConfirmation: true.
    for (const confirmKeys of [['Enter'], ['Shift+Enter'], ['Space'], ['Shift+Space'], ['Tab', 'Tab', 'Enter'], ['Delete'], ['Ctrl+Enter']] as const) {
      expect(isInternalBrowserConfirmationKeySequence(confirmKeys), JSON.stringify(confirmKeys)).toBe(true);
      sentActs.length = 0;
      let sent = false;
      const keyAgent = createBrowserAgent(
        { decide: async () => sent ? { operation: 'done', confidence: 1 } : { operation: 'keys', keys: confirmKeys, confidence: 1 } },
        { generateText: async () => null, verifyCompletion: async () => ({ status: 'complete' }) },
      );
      await windowsTurn.run(origin, () =>
        keyAgent.runSharedTask({ goal: 'Move focus', screenDescription: 'Form tab' }, {
          ...sharedRequest,
          server: {
            ...sharedRequest.server,
            workspaceCommands: {
              execute: async () => undefined,
              requestWindowsBrowser: vi.fn(async (_o: unknown, op: WindowsBrowserRequest) => {
                if (op.kind === 'inspect') {
                  return { tabId, snapshotId: randomUUID(), title: 'Form', url: 'https://example.org/form', elements: [] };
                }
                if (op.kind === 'act') {
                  sent = true;
                  sentActs.push(op.input as unknown as Record<string, unknown>);
                  return { acted: true, action: op.input.action };
                }
                throw new Error('Unexpected op');
              }),
            },
          },
        } as unknown as FastifyRequest, new AbortController().signal));
      expect(sentActs).toHaveLength(1);
      expect(sentActs[0]).toMatchObject({ action: 'keys', keys: confirmKeys, requiresConfirmation: true });
      expect(sentActs[0]).not.toHaveProperty('confirmed');
    }
    // Chrome's key irreversibility check is untouched for plain Enter/Space/Shift+Enter/Tab,Tab,Enter.
    for (const chromeSafe of [['Enter'], ['Shift+Enter'], ['Space'], ['Tab', 'Tab', 'Enter']] as const) {
      expect(isIrreversibleKeySequence(chromeSafe), JSON.stringify(chromeSafe)).toBe(false);
    }

    // Internal browser type requires the typed text to match an exact quoted value in the owner's goal.
    sentActs.length = 0;
    let typedOnce = false;
    const quotedTypeAgent = createBrowserAgent(
      { decide: async () => typedOnce ? { operation: 'done', confidence: 1 } : { operation: 'type', targetIndex: 0, confidence: 1 } },
      { generateText: async () => { typedOnce = true; return 'nordic'; }, verifyCompletion: async () => ({ status: 'complete' }) },
    );
    await expect(windowsTurn.run(origin, () =>
      quotedTypeAgent.runSharedTask({ goal: 'Search for "nordic"', screenDescription: 'Form tab' }, sharedRequest, new AbortController().signal)))
      .resolves.toMatchObject({ status: 'completed', tabId });
    expect(sentActs).toHaveLength(1);
    expect(sentActs[0]).toMatchObject({ action: 'type', elementIndex: 0, text: 'nordic' });

    // Unquoted goal is refused before calling generateText or sending any act frame.
    sentActs.length = 0;
    const unquotedGenerate = vi.fn(async () => 'nordic');
    const unquotedTypeAgent = createBrowserAgent(
      { decide: async () => ({ operation: 'type', targetIndex: 0, confidence: 1 }) },
      { generateText: unquotedGenerate, verifyCompletion: async () => ({ status: 'complete' }) },
    );
    await expect(windowsTurn.run(origin, () =>
      unquotedTypeAgent.runSharedTask({ goal: 'Search for nordic', screenDescription: 'Form tab' }, sharedRequest, new AbortController().signal)))
      .rejects.toSatisfy((error: unknown) =>
        error instanceof ToolRefusal && /quoted in the goal/u.test(error.message));
    expect(unquotedGenerate).not.toHaveBeenCalled();
    expect(sentActs).toHaveLength(0);

    // Mismatched model output (e.g. steered by page target data) is refused before sending any act frame.
    const steeredTypeAgent = createBrowserAgent(
      { decide: async () => ({ operation: 'type', targetIndex: 0, confidence: 1 }) },
      { generateText: async () => 'page-steered text', verifyCompletion: async () => ({ status: 'complete' }) },
    );
    await expect(windowsTurn.run(origin, () =>
      steeredTypeAgent.runSharedTask({ goal: 'Search for "nordic"', screenDescription: 'Form tab' }, sharedRequest, new AbortController().signal)))
      .rejects.toSatisfy((error: unknown) =>
        error instanceof ToolRefusal && /quoted in the goal/u.test(error.message));
    expect(sentActs).toHaveLength(0);

    // Irreversible click/keys never send confirmed: true; client confirmation_required surfaces cleanly as ToolRefusal.
    const confirmActs: Array<Record<string, unknown>> = [];
    const confirmChannel = new WindowsBrowserChannel();
    const sessionId = randomUUID();
    const confirmOrigin = { ownerId: 'owner', clientId: sessionId, surface: 'browser' as const, tabId };
    confirmChannel.connect('owner', sessionId, (frame) => {
      if (frame.kind === 'inspect') {
        queueMicrotask(() => confirmChannel.receipt('owner', sessionId, frame.id, tabId, true, {
          tabId,
          snapshotId: 'snap-confirm',
          title: 'Compose',
          url: 'https://example.org/compose',
          elements: [{ index: 0, role: 'button', name: 'Send', value: '' }],
        }));
      } else if (frame.kind === 'act') {
        confirmActs.push(frame.input as unknown as Record<string, unknown>);
        queueMicrotask(() => confirmChannel.receipt('owner', sessionId, frame.id, tabId, false, { reason: 'confirmation_required' }));
      }
      return true;
    });
    const confirmRequest = {
      ...sharedRequest,
      server: {
        ...sharedRequest.server,
        workspaceCommands: {
          execute: async () => undefined,
          requestWindowsBrowser: (o: { ownerId: string; clientId: string; grant?: string }, op: WindowsBrowserRequest, signal: AbortSignal) =>
            confirmChannel.request(o.ownerId, o.clientId, op, signal, o.grant),
        },
      },
    } as unknown as FastifyRequest;
    const sendAgent = createBrowserAgent(
      { decide: async () => ({ operation: 'click', targetIndex: 0, confidence: 1 }) },
      { generateText: async () => null, verifyCompletion: async () => ({ status: 'complete' }) },
    );
    await expect(windowsTurn.run(confirmOrigin, () =>
      sendAgent.runSharedTask({ goal: 'Click Send', screenDescription: 'Compose tab' }, confirmRequest, new AbortController().signal)))
      .rejects.toSatisfy((error: unknown) =>
        error instanceof ToolRefusal && /confirmation/u.test(error.message));
    expect(confirmActs).toHaveLength(1);
    expect(confirmActs[0]).not.toHaveProperty('confirmed');
  });

  // A generated option is a whole requested shortcut or nothing: never a shorter key, a part or a sequence missing a step.
  it.each([
    ['Press Shift+Tab then Ctrl+ArrowLeft', ['Shift+Tab', 'Ctrl+ArrowLeft']],
    ['Press Ctrl+Enter then Ctrl+Home', ['Ctrl+Enter', 'Ctrl+Home']],
    ['Press Ctrl + Shift + P then Ctrl+Space', ['Ctrl+Shift+P', 'Ctrl+Space']],
    ['Press F5 then Ctrl+S then Enter', ['F5', 'Ctrl+S', 'Enter']],
    ['Close it: Ctrl+S then Alt+F4', ['Ctrl+S', 'Alt+F4']],
    ['Press Ctrl+S then Alt+F4'],
    ['Press Win+ArrowLeft then Win+ArrowUp'],
    ['Press Alt+Tab then Enter'],
    ['Press Ctrl+Alt+Delete then Enter'],
    ['Press Control+Shift+P then Enter'],
    ['Press Shift Tab then Enter'],
    ['Press Page Down then End then Enter'],
    ['Press Ctrl+- then Enter then Tab'],
    ['Extend it then press Ctrl+S'],
    ['Press Ctrl+S then F13 then Enter'],
    ['Ctrl+S then X then Enter'],
    ['Press Ctrl+S then Pause then Enter'],
    ['In Notepad press Ctrl+A then Ctrl+C', ['Ctrl+A', 'Ctrl+C']],
    ['In Notepad, press Ctrl+A then Ctrl+C', ['Ctrl+A', 'Ctrl+C']],
    ['In Word press Ctrl+A then Ctrl+C'],
    ['Press Ctrl+Shift+Alt+Win+P then Enter'],
    ['Press Ctrl+A, and then press Delete.', ['Ctrl+A', 'Delete']],
    ['Press Tab . Then, press Shift + Tab; followed by: Enter', ['Tab', 'Shift+Tab', 'Enter']],
  ] as const)('offers the sequence named in "%s" whole or not at all', (goal, expected?: readonly string[]) => {
    const standing = new Set(keySequencesFor('notepad', '').map((keys) => keys.join(' ')));
    expect(keySequencesFor('notepad', goal).filter((keys) => keys.length > 1 && !standing.has(keys.join(' '))))
      .toEqual(expected ? [expected] : []);
  });

  it('offers the browser no part of a shortcut it cannot send, and nothing new for a new document', () => {
    const standing = internalBrowserKeySequencesFor('').length;
    for (const goal of ['Press Ctrl+Enter then Ctrl+Home', 'Press Alt+Tab then Enter', 'Press Ctrl+Shift+P then Enter',
      'Press Tab then F13 then Enter']) {
      expect(internalBrowserKeySequencesFor(goal), goal).toHaveLength(standing);
    }
    expect(keySequencesFor('notepad', 'Press Shift+Ctrl+N then Ctrl+S', true).flat()).not.toContain('Shift+Ctrl+N');
  });

  it('enforces the narrower internal-browser key allow-list before sending without loosening Chrome keys', async () => {
    const allowed = [
      ['Enter'], ['Shift+Enter'], ['Tab'], ['Shift+Tab'], ['Escape'], ['Esc'], ['Shift+Esc'],
      ['Space'], ['Shift+Space'], ['Backspace'], ['Delete'], ['Home'], ['End'], ['PageUp'], ['PageDown'],
      ['ArrowUp'], ['ArrowDown'], ['ArrowLeft'], ['ArrowRight'], ['Shift+ArrowRight'],
      ['a'], ['Shift+a'], ['5'], ['?'], ['+'], ['Shift++'], ['Ctrl+A'], ['Ctrl+a'], ['Ctrl+Enter'],
      ['Ctrl+A', 'Backspace', 'a', 'Enter'],
    ];
    for (const seq of allowed) expect(isSafeInternalBrowserKeySequence(seq), JSON.stringify(seq)).toBe(true);

    const disallowed = [
      [], ['a', 'b', 'c', 'd', 'e'], [' '], ['é'], ['Insert'], ['Shift+Insert'],
      ['F1'], ['F5'], ['F12'], ['Alt+ArrowLeft'], ['Alt+F4'], ['Win+d'],
      ['Ctrl+L'], ['Ctrl+F'], ['Ctrl+P'], ['Ctrl+S'], ['Ctrl+W'], ['Ctrl+C'], ['Ctrl+V'],
      ['Ctrl+Shift+A'], ['Ctrl+Shift+Enter'], ['Control+a'],
    ];
    for (const seq of disallowed) expect(isSafeInternalBrowserKeySequence(seq), JSON.stringify(seq)).toBe(false);

    // Chrome's allow-list remains unchanged.
    for (const seq of [['Ctrl+L'], ['Ctrl+F'], ['Ctrl+P'], ['F5'], ['Insert'], ['Alt+ArrowLeft']]) {
      expect(isSafeKeySequence(seq, false), JSON.stringify(seq)).toBe(true);
    }

    // Shared internal browser turn refuses disallowed keys before sending any act frame.
    const tabId = 'web-' + randomUUID();
    const grant = randomUUID();
    const origin = { ownerId: 'owner', clientId: randomUUID(), surface: 'browser' as const, tabId };
    const panel = vi.fn(async (_origin: unknown, op: WindowsBrowserRequest) => {
      if (op.kind === 'inspect') {
        return { tabId, snapshotId: randomUUID(), title: 'Docs', url: 'https://example.org/docs', elements: [] };
      }
      throw new Error('act must not be sent for disallowed keys');
    });
    const sharedRequest = {
      principal: { objectId: 'owner' },
      server: { ownerObjectId: 'owner', workspaceCommands: { requestWindowsBrowser: panel, execute: async () => undefined }, jarvisTools: { get: vi.fn() }, settingsStore: undefined },
      requireSharedScreenContext: true,
      sharedScreenContext: { screenDescription: 'Docs tab', windowsTab: { id: tabId, grant } },
      log: { info: vi.fn(), warn: vi.fn() },
    } as unknown as FastifyRequest;

    for (const badKeys of [['Ctrl+L'], ['F5'], ['Alt+ArrowLeft'], ['Insert']]) {
      panel.mockClear();
      const agent = createBrowserAgent(
        { decide: async () => ({ operation: 'keys', keys: badKeys, confidence: 1 }) },
        { generateText: async () => null, verifyCompletion: async () => ({ status: 'complete' }) },
      );
      await expect(windowsTurn.run(origin, () =>
        agent.runSharedTask({ goal: 'Use shortcut', screenDescription: 'Docs tab' }, sharedRequest, new AbortController().signal)))
        .rejects.toSatisfy((error: unknown) =>
          error instanceof ToolRefusal && /not supported in the internal browser/u.test(error.message));
      expect(panel.mock.calls.filter(([, op]) => op.kind === 'act')).toHaveLength(0);
    }

    // Jev planner offers only internal-browser-allowed key sequences on a shared tab, and none on an unshared tab.
    let sharedBody: Record<string, unknown> | undefined;
    let unsharedBody: Record<string, unknown> | undefined;
    const capturePlanner = (store: (body: Record<string, unknown>) => void) => createJevBrowserPlanner(
      async () => ({ provider: 'jev', endpoint: 'https://jev.invalid/decide', model: 'jev', token: 'tok' }),
      (async (_url: unknown, init?: RequestInit) => {
        store(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return new Response(JSON.stringify({
          answers: {
            operation: { type: 'choice', choice: 'done', confidence: 1 },
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }) as typeof fetch,
    );
    const sharedPlannerAgent = createBrowserAgent(
      capturePlanner((b) => { sharedBody = b; }),
      { generateText: async () => null, verifyCompletion: async () => ({ status: 'complete' }) },
    );
    await windowsTurn.run(origin, () =>
      sharedPlannerAgent.runSharedTask({ goal: 'Press Ctrl+L then Enter', screenDescription: 'Docs tab' }, sharedRequest, new AbortController().signal));
    const sharedKeyCriteria = ((sharedBody!.questions as Record<string, { criteria: Record<string, string> }>).key_sequence!.criteria);
    const sharedLabels = Object.entries(sharedKeyCriteria).filter(([k]) => k !== 'none').map(([, v]) => v);
    expect(sharedLabels).toContain('Tab');
    expect(sharedLabels).toContain('Ctrl+A');
    // Ctrl+L cannot be sent here, so its following Enter is not offered alone.
    expect(sharedLabels).not.toContain('Enter');
    expect(sharedLabels.some((label) => /Ctrl\+L|Ctrl\+F|Ctrl\+P|Alt\+|Insert|F\d/iu.test(label))).toBe(false);
    expect((sharedBody!.state as { commonShortcuts: string[] }).commonShortcuts).toEqual(['Ctrl+A selects all in the focused field']);

    const unsharedPanel = vi.fn(async (_origin: unknown, op: WindowsBrowserRequest) => {
      if (op.kind === 'open') return { tabId };
      return { tabId, snapshotId: randomUUID(), title: 'Docs', url: 'https://example.org/docs', elements: [] };
    });
    const unsharedReq = {
      ...sharedRequest,
      requireSharedScreenContext: false,
      sharedScreenContext: undefined,
      server: { ...sharedRequest.server, workspaceCommands: { requestWindowsBrowser: unsharedPanel, execute: async () => undefined } },
    } as unknown as FastifyRequest;
    const unsharedPlannerAgent = createBrowserAgent(
      capturePlanner((b) => { unsharedBody = b; }),
      { generateText: async () => null, verifyCompletion: async () => ({ status: 'complete' }) },
    );
    const unsharedDo = createBrowserAgentModule(unsharedPlannerAgent).tools.find((t) => t.name === 'browser_do')!;
    await windowsTurn.run(origin, () =>
      unsharedDo.execute({ goal: 'Open docs and click Guide', url: 'https://example.org/docs' }, unsharedReq, new AbortController().signal));
    const unsharedKeyCriteria = ((unsharedBody!.questions as Record<string, { criteria: Record<string, string> }>).key_sequence!.criteria);
    expect(Object.keys(unsharedKeyCriteria)).toEqual(['none']);
  });

  it('marks abort or run deadline during the first in-flight open or act as outcomeUnknown instead of ToolRefusal', async () => {
    const tabId = 'web-' + randomUUID();
    const grant = randomUUID();
    const origin: WindowsTurnOrigin = { ownerId: 'owner', clientId: randomUUID(), surface: 'browser', tabId };

    // 1. User abort while FIRST open is in flight through WindowsBrowserChannel (rethrows outcomeUnknown before abort branch).
    const channel = new WindowsBrowserChannel();
    const sessionId = randomUUID();
    let openSent!: () => void;
    const openSentPromise = new Promise<void>((resolve) => { openSent = resolve; });
    channel.connect('owner', sessionId, (frame) => {
      if (frame.kind === 'open') openSent();
      return true;
    });
    const openAbort = new AbortController();
    const openRequest = {
      principal: { objectId: 'owner' },
      server: {
        ownerObjectId: 'owner',
        workspaceCommands: {
          execute: async () => undefined,
          requestWindowsBrowser: (o: typeof origin, op: WindowsBrowserRequest, s: AbortSignal) =>
            channel.request(o.ownerId, sessionId, op, s, o.grant),
        },
        jarvisTools: { get: vi.fn() },
        settingsStore: undefined,
      },
      log: { info: vi.fn(), warn: vi.fn() },
    } as unknown as FastifyRequest;
    const openAgent = createBrowserAgent(
      { decide: async () => ({ operation: 'done', confidence: 1 }) },
      { generateText: async () => null, verifyCompletion: async () => ({ status: 'complete' }) },
    );
    const openDo = createBrowserAgentModule(openAgent).tools.find((t) => t.name === 'browser_do')!;
    const openRun = windowsTurn.run(origin, () =>
      openDo.execute({ goal: 'Open checkout', url: 'https://example.org/checkout' }, openRequest, openAbort.signal));
    await openSentPromise;
    openAbort.abort(new Error('stopped'));
    await expect(openRun).rejects.toSatisfy((error: unknown) =>
      error instanceof ToolFailure && error.outcomeUnknown === true && /may have loaded/u.test(error.message));

    // 2. Run deadline firing while FIRST act is in flight (even if executor throws AbortError) -> outcomeUnknown: true.
    vi.useFakeTimers();
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms: number) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError')), ms);
      return controller.signal;
    });
    try {
      let actStarted!: () => void;
      const actStartedPromise = new Promise<void>((resolve) => { actStarted = resolve; });
      const actRequest = {
        principal: { objectId: 'owner' },
        requireSharedScreenContext: true,
        sharedScreenContext: { screenDescription: 'Checkout', windowsTab: { id: tabId, grant } },
        server: {
          ownerObjectId: 'owner',
          workspaceCommands: {
            execute: async () => undefined,
            requestWindowsBrowser: vi.fn(async (_o: unknown, op: WindowsBrowserRequest, s: AbortSignal) => {
              if (op.kind === 'inspect') {
                return {
                  tabId,
                  snapshotId: randomUUID(),
                  title: 'Checkout',
                  url: 'https://example.org/checkout',
                  elements: [{ index: 0, role: 'button', name: 'Pay', value: '' }],
                };
              }
              actStarted();
              return new Promise((_resolve, reject) => {
                s.addEventListener('abort', () => reject(s.reason), { once: true });
              });
            }),
          },
          jarvisTools: { get: vi.fn() },
          settingsStore: undefined,
        },
        log: { info: vi.fn(), warn: vi.fn() },
      } as unknown as FastifyRequest;
      const actAgent = createBrowserAgent(
        { decide: async () => ({ operation: 'click', targetIndex: 0, confidence: 1 }) },
        { generateText: async () => null, verifyCompletion: async () => ({ status: 'complete' }) },
        { maxRunMs: 1_000 },
      );
      const actRun = windowsTurn.run(origin, () =>
        actAgent.runSharedTask({ goal: 'Click Pay', screenDescription: 'Checkout' }, actRequest, new AbortController().signal));
      const actAssertion = expect(actRun).rejects.toSatisfy((error: unknown) =>
        error instanceof ToolFailure && error.outcomeUnknown === true && /may already have taken effect/u.test(error.message));
      await actStartedPromise;
      await vi.advanceTimersByTimeAsync(1_000);
      await actAssertion;
    } finally {
      timeoutSpy.mockRestore();
      vi.useRealTimers();
    }

    // 3. Control: aborting during read-only inspect before any open or act stays ToolRefusal.
    let inspectStarted!: () => void;
    const inspectStartedPromise = new Promise<void>((resolve) => { inspectStarted = resolve; });
    const inspectAbort = new AbortController();
    const inspectRequest = {
      principal: { objectId: 'owner' },
      requireSharedScreenContext: true,
      sharedScreenContext: { screenDescription: 'Checkout', windowsTab: { id: tabId, grant } },
      server: {
        ownerObjectId: 'owner',
        workspaceCommands: {
          execute: async () => undefined,
          requestWindowsBrowser: vi.fn(async (_o: unknown, _op: WindowsBrowserRequest, s: AbortSignal) => {
            inspectStarted();
            return new Promise((_resolve, reject) => {
              s.addEventListener('abort', () => reject(s.reason), { once: true });
            });
          }),
        },
        jarvisTools: { get: vi.fn() },
        settingsStore: undefined,
      },
      log: { info: vi.fn(), warn: vi.fn() },
    } as unknown as FastifyRequest;
    const inspectRun = windowsTurn.run(origin, () =>
      openAgent.runSharedTask({ goal: 'Click Pay', screenDescription: 'Checkout' }, inspectRequest, inspectAbort.signal));
    await inspectStartedPromise;
    inspectAbort.abort(new Error('stopped'));
    await expect(inspectRun).rejects.toSatisfy((error: unknown) =>
      error instanceof ToolRefusal && /stopped before completion/u.test(error.message));
  });

  it('completes simple navigation-only opens deterministically, stops honestly when verification is unavailable, and reports step 1 on a step-1 low-confidence stop', async () => {
    const tabId = 'web-' + randomUUID();
    const origin = { ownerId: 'owner', clientId: randomUUID(), surface: 'browser' as const, tabId };
    let currentUrl = 'https://www.youtube.com/';
    let currentTitle = 'YouTube';
    let currentElements = [{ index: 0, role: 'button', name: 'Continue', text: 'Continue', value: '', editable: false }];
    const panel = vi.fn(async (_o: unknown, op: WindowsBrowserRequest) => {
      if (op.kind === 'open') return { tabId: op.tabId };
      if (op.kind === 'inspect') {
        return {
          tabId: op.tabId,
          snapshotId: randomUUID(),
          title: currentTitle,
          url: currentUrl,
          elements: currentElements,
        };
      }
      if (op.kind === 'act') return { acted: true, action: op.input.action };
      throw Error('Unexpected op');
    });
    const warn = vi.fn();
    const progress: Array<{ view?: { data?: { content?: string } } }> = [];
    const makeRequest = (shared = false) => ({
      principal: { objectId: 'owner' },
      requireSharedScreenContext: shared,
      sharedScreenContext: shared ? { screenDescription: 'The tab', windowsTab: { id: tabId, grant: randomUUID() } } : undefined,
      server: {
        ownerObjectId: 'owner',
        workspaceCommands: {
          requestWindowsBrowser: panel,
          execute: async (_owner: string, command: { view?: { data?: { content?: string } } }) => {
            progress.push(command);
          },
        },
        jarvisTools: { get: vi.fn() },
        settingsStore: undefined,
      },
      log: { info: vi.fn(), warn },
    } as unknown as FastifyRequest);

    // 1. Navigation-only open succeeds deterministically (English and Danish) with acted: false and honest copy, without calling planner or verifier.
    const decide = vi.fn(async () => ({ operation: 'done' as const, confidence: 1 }));
    const verify = vi.fn(async () => ({ status: 'unavailable' as const, reason: 'http_error' as const, statusCode: 400 }));
    const agent = createBrowserAgent({ decide }, { generateText: async () => null, verifyCompletion: verify });
    const browserDo = createBrowserAgentModule(agent).tools.find((t) => t.name === 'browser_do')!;

    const openedEn = await windowsTurn.run(origin, () =>
      browserDo.execute({ goal: 'Open youtube.com', url: 'https://youtube.com' }, makeRequest(), new AbortController().signal));
    expect(openedEn).toMatchObject({
      status: 'completed',
      acted: false,
      navigated: true,
      steps: 1,
      tabId,
      observed: { url: 'https://www.youtube.com/' },
      result: 'Opened https://www.youtube.com/ in the internal browser; nothing else was done.',
    });
    const openedDa = await windowsTurn.run(origin, () =>
      browserDo.execute({ goal: 'Åbn https://www.youtube.com/ side', url: 'https://www.youtube.com/' }, makeRequest(), new AbortController().signal));
    expect(openedDa).toMatchObject({
      status: 'completed',
      acted: false,
      navigated: true,
      steps: 1,
      tabId,
      result: 'Opened https://www.youtube.com/ in the internal browser; nothing else was done.',
    });
    expect(decide).not.toHaveBeenCalled();
    expect(verify).not.toHaveBeenCalled();

    // 2. Gmail policy still refuses simple opens, and purpose clauses / secret-word goals never bypass the planner.
    currentUrl = 'https://mail.google.com/mail/u/0/#inbox';
    currentTitle = 'Inbox - Gmail';
    await expect(windowsTurn.run(origin, () =>
      browserDo.execute({ goal: 'Open mail.google.com', url: 'https://mail.google.com/' }, makeRequest(), new AbortController().signal)))
      .rejects.toSatisfy((error: unknown) => error instanceof ToolRefusal && /Gmail/u.test(error.message));
    currentUrl = 'https://example.org/vault';
    currentTitle = 'Vault';
    decide.mockClear();
    await windowsTurn.run(origin, () =>
      browserDo.execute({ goal: 'Go to example.org to pay my bill', url: 'https://example.org/vault' }, makeRequest(), new AbortController().signal));
    expect(decide).toHaveBeenCalledTimes(1);

    // 3. Empty snapshots, same-host login redirects, and error pages keeping the requested URL do NOT claim deterministic open.
    currentUrl = 'https://www.youtube.com/';
    currentTitle = 'YouTube';
    currentElements = [];
    decide.mockClear();
    verify.mockClear();
    const emptySnap = await windowsTurn.run(origin, () =>
      browserDo.execute({ goal: 'Open youtube.com', url: 'https://www.youtube.com/' }, makeRequest(), new AbortController().signal));
    expect(emptySnap).toMatchObject({ status: 'unverified', verification: 'unavailable', acted: false, steps: 1 });
    expect(decide).toHaveBeenCalledTimes(1);

    currentUrl = 'https://example.org/login';
    currentTitle = 'Sign in - Example';
    currentElements = [{ index: 0, role: 'heading', name: 'Sign in', text: 'Sign in', value: '', editable: false }];
    decide.mockClear();
    verify.mockClear();
    const loginRedirect = await windowsTurn.run(origin, () =>
      browserDo.execute({ goal: 'Open example.org', url: 'https://example.org/' }, makeRequest(), new AbortController().signal));
    expect(loginRedirect).toMatchObject({
      status: 'unverified',
      verification: 'unavailable',
      acted: false,
      interstitial: 'login',
      steps: 1,
      result: 'Reached a sign-in page at https://example.org/login in the internal browser instead, and completion verification was unavailable; nothing was clicked or changed. Check the page before repeating.',
    });
    expect(decide).toHaveBeenCalledTimes(1);
    expect(verify).toHaveBeenCalledTimes(1);

    currentUrl = 'https://example.org/docs';
    currentTitle = 'Example';
    currentElements = [{ index: 0, role: 'heading', name: '404 Page Not Found', text: '404 Page Not Found', value: '', editable: false }];
    decide.mockClear();
    verify.mockClear();
    const errorPage = await windowsTurn.run(origin, () =>
      browserDo.execute({ goal: 'Open https://example.org/docs', url: 'https://example.org/docs' }, makeRequest(), new AbortController().signal));
    expect(errorPage).toMatchObject({
      status: 'unverified',
      verification: 'unavailable',
      acted: false,
      interstitial: 'error',
      steps: 1,
      result: 'Reached an error page at https://example.org/docs in the internal browser instead, and completion verification was unavailable; nothing was clicked or changed. Check the page before repeating.',
    });
    expect(decide).toHaveBeenCalledTimes(1);

    // 4. Multi-step goal when verifier is unavailable: stops after step 1 (never 20 steps), logs content-free warning,
    // returns status:'unverified' + acted:false saying nothing was clicked or changed, throws exact non-repeated ToolFailure(outcomeUnknown) after page actions, and throws plain ToolFailure when nothing changed.
    currentUrl = 'https://www.youtube.com/';
    currentTitle = 'YouTube';
    currentElements = [{ index: 0, role: 'button', name: 'Continue', text: 'Continue', value: '', editable: false }];
    decide.mockClear();
    verify.mockClear();
    warn.mockClear();
    const unverifiedOpen = await windowsTurn.run(origin, () =>
      browserDo.execute({ goal: 'Open youtube.com and click Buy', url: 'https://www.youtube.com/' }, makeRequest(), new AbortController().signal));
    expect(unverifiedOpen).toMatchObject({
      status: 'unverified',
      verification: 'unavailable',
      acted: false,
      navigated: true,
      steps: 1,
      browser: 'internal browser',
      tabId,
      result: 'Opened https://www.youtube.com/ in the internal browser, but completion verification was unavailable; nothing was clicked or changed. Check the page before repeating.',
    });
    expect(decide).toHaveBeenCalledTimes(1);
    expect(verify).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toEqual({
      surface: 'internal_browser',
      model: 'gpt-6.1-terra',
      reason: 'http_error',
      statusCode: 400,
      step: 1,
      durationMs: expect.any(Number),
    });
    expect(warn.mock.calls[0]?.[1]).toBe('browser_do.verification_failed');

    // After a page action already ran, unavailable verification throws ToolFailure(outcomeUnknown: true) with exact non-repeated text (never wrapped twice).
    currentElements = [{ index: 0, role: 'link', name: 'Continue', text: 'Continue', value: '', editable: false }];
    let clickStep = 0;
    const postActAgent = createBrowserAgent(
      { decide: vi.fn(async () => (++clickStep === 1 ? { operation: 'click' as const, targetIndex: 0, confidence: 1 } : { operation: 'done' as const, confidence: 1 })) },
      { generateText: async () => null, verifyCompletion: verify },
    );
    const postActBrowserDo = createBrowserAgentModule(postActAgent).tools.find((t) => t.name === 'browser_do')!;
    verify.mockClear();
    await expect(windowsTurn.run(origin, () =>
      postActBrowserDo.execute({ goal: 'Open youtube.com and click Continue', url: 'https://www.youtube.com/' }, makeRequest(), new AbortController().signal)))
      .rejects.toSatisfy((error: unknown) =>
        error instanceof ToolFailure
        && error.outcomeUnknown === true
        && error.message === 'Opened https://www.youtube.com/ in the internal browser and already ran page actions, but completion verification was unavailable. Check the page before repeating.');
    expect(verify).toHaveBeenCalledTimes(1);

    currentElements = [{ index: 0, role: 'button', name: 'Continue', text: 'Continue', value: '', editable: false }];
    clickStep = 0;
    verify.mockClear();
    await expect(windowsTurn.run(origin, () =>
      postActAgent.runSharedTask({ goal: 'Click Continue', screenDescription: 'The tab' }, makeRequest(true), new AbortController().signal)))
      .rejects.toSatisfy((error: unknown) =>
        error instanceof ToolFailure
        && error.outcomeUnknown === true
        && error.message === 'Already ran page actions in the shared internal browser tab, but completion verification was unavailable. Check the page before repeating.');
    expect(verify).toHaveBeenCalledTimes(1);

    // Without opening or acting (already-open shared tab), unavailable verification stops immediately with a plain ToolFailure.
    verify.mockClear();
    await expect(windowsTurn.run(origin, () =>
      agent.runSharedTask({ goal: 'Confirm the button is visible', screenDescription: 'The tab' }, makeRequest(true), new AbortController().signal)))
      .rejects.toSatisfy((error: unknown) =>
        error instanceof ToolFailure
        && error.outcomeUnknown === false
        && error.message === 'Completion verification was unavailable; nothing was clicked or changed.');
    expect(verify).toHaveBeenCalledTimes(1);

    // 5. Step-1 low-confidence refusal publishes step 1 (not step 0 / "starting") in the final progress update.
    progress.length = 0;
    const lowConfAgent = createBrowserAgent(
      { decide: async () => ({ operation: 'done', confidence: 0.4 }) },
      { generateText: async () => null, verifyCompletion: async () => ({ status: 'complete' }) },
    );
    await expect(windowsTurn.run(origin, () =>
      lowConfAgent.runSharedTask({ goal: 'Click Continue', screenDescription: 'The tab' }, makeRequest(true), new AbortController().signal)))
      .rejects.toBeInstanceOf(ToolRefusal);
    const finalProgress = progress.at(-1)?.view?.data?.content ?? '';
    expect(finalProgress).toContain('Step 1\nAction: observe');
    expect(finalProgress).not.toContain('Step 0');
    expect(finalProgress).not.toContain('Action: starting');

    // 6. Chrome navigation-only open also completes deterministically on committed open + fresh non-empty matching snapshot.
    const chromeTools = new Map<string, { execute: ReturnType<typeof vi.fn> }>([
      ['pc_open', { execute: vi.fn(async () => ({ opened: true })) }],
      ['pc_browser_tabs', { execute: vi.fn(async () => ({ tabs: [{ id: 'tab-1', title: 'YouTube', url: 'https://www.youtube.com/', focused: true }], nextOffset: null })) }],
      ['pc_browser_snapshot', { execute: vi.fn(async () => ({ tabId: 'tab-1', snapshotId: randomUUID(), title: 'YouTube', url: 'https://www.youtube.com/', elements: [{ index: 0, role: 'heading', name: 'YouTube', value: '' }] })) }],
    ]);
    const chromeRequest = {
      principal: { objectId: 'owner' },
      server: { ownerObjectId: 'owner', workspaceCommands: { execute: async () => undefined }, jarvisTools: { get: (n: string) => chromeTools.get(n) }, settingsStore: undefined },
      log: { info: vi.fn(), warn: vi.fn() },
    } as unknown as FastifyRequest;
    decide.mockClear();
    verify.mockClear();
    const chromeOpened = await browserDo.execute({ goal: 'Open youtube.com', url: 'https://www.youtube.com/', surface: 'chrome' }, chromeRequest, new AbortController().signal);
    expect(chromeOpened).toMatchObject({
      status: 'completed',
      acted: false,
      navigated: true,
      browser: 'external browser (Chrome)',
      tabId: 'tab-1',
      steps: 1,
      result: 'Opened https://www.youtube.com/ in the external browser (Chrome); nothing else was done.',
    });
    expect(decide).not.toHaveBeenCalled();
    expect(verify).not.toHaveBeenCalled();
  });
});

describe('opening one web destination through the Windows Decision fast path, in Chat and Voice', () => {
  const owner = 'owner';
  const desktop = { ownerId: owner, clientId: randomUUID(), surface: 'desktop' as const };
  const page = (tabId: string, url: string) => ({ tabId, snapshotId: randomUUID(), title: 'Page', url,
    elements: [{ index: 0, role: 'link', name: 'Home', value: '' }] });

  /** The real browser_do tool behind the real fast path, with a synthetic internal browser, Chrome and PC app tool. */
  function fixture(receipts: { open?: (op: WindowsBrowserRequest) => unknown; inspect?: (op: WindowsBrowserRequest) => unknown } = {},
    selectedTab: string | null | 'unreported' = null) {
    const panel = vi.fn(async (_origin: WindowsTurnOrigin, op: WindowsBrowserRequest) => {
      if (op.kind === 'open') return receipts.open ? receipts.open(op) : { tabId: op.tabId };
      if (op.kind === 'inspect') return receipts.inspect ? receipts.inspect(op) : page(op.tabId, 'https://www.youtube.com/');
      throw Error('No page action may run for a navigation-only open');
    });
    const chromeTab = { id: '7', title: 'YouTube', url: 'https://www.youtube.com/', focused: true };
    const chrome = vi.fn(async (name: string, input: unknown) => {
      if (name === 'pc_open') return { opened: true, input };
      if (name === 'pc_browser_tabs') return { tabs: [chromeTab], nextOffset: null };
      if (name === 'pc_browser_snapshot') return page(chromeTab.id, chromeTab.url);
      throw Error(`Unexpected ${name}`);
    });
    const decide = vi.fn(async () => ({ operation: 'done' as const, confidence: 1 }));
    const agent = createBrowserAgent({ decide }, { generateText: async () => null, verifyCompletion: async () => ({ status: 'complete' as const }) });
    const browserDo = { ...createBrowserAgentModule(agent).tools.find(({ name }) => name === 'browser_do')!, moduleId: 'browser-agent' } as RegisteredTool;
    // A PC app opener competes for "open <name>"; it must never take a website's name.
    const pcOpen = { name: 'pc_open', moduleId: 'pc', description: 'Open an app', inputSchema: { type: 'object' },
      execute: (input: unknown) => chrome('pc_open', input) } as unknown as RegisteredTool;
    const rows: unknown[] = [];
    const activityEvents: unknown[] = [];
    const request = (route: '/chat' | '/voice/relay' = '/chat', shared?: { id: string; grant: string }, otherScreen = false) => ({
      principal: { objectId: owner },
      routeOptions: { url: route },
      compileValidationSchema: () => () => true,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      ...(shared ? { requireSharedScreenContext: true, sharedScreenContext: { screenDescription: 'Shared tab', windowsTab: shared } } : {}),
      ...(otherScreen ? { requireSharedScreenContext: true, sharedScreenContext: { screenDescription: 'Shared Chrome tab' } } : {}),
      server: {
        ownerObjectId: owner,
        workspaceCommands: { snapshot: () => undefined, requestWindowsBrowser: panel, execute: async () => undefined, windowsWebTab: () => selectedTab === 'unreported' ? undefined : selectedTab },
        jarvisTools: {
          list: () => [browserDo, pcOpen],
          get: (name: string) => name === 'browser_do' ? browserDo : name.startsWith('pc_')
            ? { execute: (input: unknown) => chrome(name, input) } : undefined,
        },
        toolCallStore: { record: async (row: unknown) => { rows.push(row); } },
        jarvisActivityHub: { publish: (event: unknown) => { activityEvents.push(event); } },
        systemHealthDiagnostics: { record: () => undefined },
      },
    }) as unknown as FastifyRequest;
    const offered: Array<Array<{ choice: string; arguments: Readonly<Record<string, unknown>> }>> = [];
    /**
     * Decision's stand-in: it records the choices it was given and picks one by name (or a terminal Windows command choice
     * or the main agent), and says whether that choice is the whole request.
     */
    const decision = (
      choice: string,
      wholeRequest = true,
      overrides: Partial<{ confidence: number; needsConfirmation: boolean; intent: 'action' | 'question' | 'other'; addressed: boolean }> = {},
    ): ReflexClassifier => ({
      classify: async (_text, targets) => {
        offered.push(targets.map(({ choice: id, arguments: args }) => ({ choice: id, arguments: args })));
        const terminalCommand = choice === windowsTerminalChoices.missing ? 'missing'
          : choice === windowsTerminalChoices.ambiguous ? 'ambiguous'
            : choice === windowsTerminalChoices.unsupported ? 'unsupported'
              : undefined;
        return {
          addressed: overrides.addressed ?? true,
          intent: overrides.intent ?? 'action',
          confidence: overrides.confidence ?? 0.95,
          needsConfirmation: overrides.needsConfirmation ?? false,
          wholeRequest,
          target: terminalCommand ? null : targets.find(({ choice: id }) => id === choice) ?? null,
          ...(terminalCommand ? { terminalCommand } : {}),
        };
      },
    });
    return { panel, chrome, decide, request, rows, activityEvents, offered, decision };
  }

  const chat = (request: FastifyRequest, classifier: ReflexClassifier, text: string, messageId: string, origin: WindowsTurnOrigin | null = desktop) =>
    windowsTurn.run(origin ?? undefined, () => runReflexTurn(request, classifier, text, messageId, new AbortController().signal, { source: 'chat', budgetMs: windowsReflexBudgetMs }));
  const voice = (request: FastifyRequest, classifier: ReflexClassifier, text: string, messageId: string, origin: WindowsTurnOrigin = desktop) =>
    startWindowsVoiceFastPath(request, classifier, text, messageId, origin, new AbortController().signal);

  it('opens a named, bare or written destination from cold Chat and Voice only at its verified address without hardcoded language routing', async () => {
    const cases: Array<[text: string, choice: string, url: string, name: string]> = [
      ['Open YouTube', 'open_web_youtube', 'https://www.youtube.com/', 'YouTube'],
      ['go to YouTube', 'open_web_youtube', 'https://www.youtube.com/', 'YouTube'],
      ['open youtube.com', 'open_web_youtube', 'https://www.youtube.com/', 'YouTube'],
      ['Could you pull up you tube for me?', 'open_web_youtube', 'https://www.youtube.com/', 'YouTube'],
      ['Kan du åbne YouTube for mig?', 'open_web_youtube', 'https://www.youtube.com/', 'YouTube'],
      ['Jarvis, please open the Orca website.', 'open_web_orca', 'https://orca.dev/', 'Orca'],
      ['Open https://www.youtube.com/', 'open_web_youtube', 'https://www.youtube.com/', 'YouTube'],
      ['Open www.youtube.com', 'open_web_youtube', 'https://www.youtube.com/', 'YouTube'],
      ['Open Orca', 'open_web_orca', 'https://orca.dev/', 'Orca'],
      ['go to orca.dev', 'open_web_orca', 'https://orca.dev/', 'Orca'],
      ['Open https://example.org/docs', 'open_web_url', 'https://example.org/docs', 'example.org'],
    ];
    for (const [index, [text, choice, url, name]] of cases.entries()) {
      for (const channel of ['chat', 'voice'] as const) {
        const { panel, chrome, decide, request, rows, offered, decision } = fixture({ inspect: (op) => page(op.tabId, url) });
        const messageId = `9301${index}${channel === 'chat' ? 1 : 2}`;
        const label = `${channel}: ${text}`;
        const outcome = channel === 'chat'
          ? await chat(request(), decision(choice), text, messageId)
          : await voice(request('/voice/relay'), decision(choice), text, messageId);
        // Trusted sites and explicit URLs are offered as typed choices; regex PC app scraping is never offered on Windows.
        expect(offered.at(-1)!.filter(({ arguments: args }) => args.target === 'app'), label).toEqual([]);
        expect(offered.at(-1), label).toContainEqual({ choice, arguments: { goal: `Open ${url}`, url } });
        expect(outcome?.reply, label).toBe(`Opened ${name}.`);
        expect(outcome?.terminalStatus, label).toBe('completed');
        expect(panel.mock.calls.map(([, op]) => op), label).toEqual([
          { kind: 'open', tabId: expect.stringMatching(/^web-/u), url, create: true },
          { kind: 'inspect', tabId: expect.stringMatching(/^web-/u) },
        ]);
        expect(decide, label).not.toHaveBeenCalled();
        expect(chrome, label).not.toHaveBeenCalled();
        expect(rows, label).toEqual([expect.objectContaining({ tool: 'browser_do', arguments: { redacted: true }, outcome: 'ok' })]);
      }
    }

    // From an unshared originating internal browser tab, the destination opens in that tab (create: false).
    const { panel, request, decision } = fixture();
    const tabId = 'web-' + randomUUID();
    const action = await chat(request(), decision('open_web_youtube'), 'Open YouTube', '9302', { ...desktop, surface: 'browser', tabId });
    expect(action).toMatchObject({ reply: 'Opened YouTube.', terminalStatus: 'completed', result: { status: 'completed', tabId } });
    expect(panel.mock.calls[0]?.[1]).toEqual({ kind: 'open', tabId, url: 'https://www.youtube.com/', create: false });

    // PI never runs for these turns; if anything asks again for the same message it gets the receipt, not a second open.
    const finish = registerChatReflex('9303');
    const repeat = fixture();
    finish(await chat(repeat.request(), repeat.decision('open_web_youtube'), 'Open YouTube', '9303'));
    await expect(findChatReflexReplay('9303', 'browser_do', { goal: 'Open YouTube', url: 'https://www.youtube.com/watch' }))
      .resolves.toMatchObject({ outcome: 'refused', result: { fastPath: { outcome: 'ok' } } });
    expect(repeat.panel).toHaveBeenCalledTimes(2);
  });

  it('opens an explicit new tab fresh in the originating app, never in the tab Dan is on or under its share, in Chat and Voice (#2553)', async () => {
    const cases: Array<[text: string, choice: string, url: string, name: string]> = [
      ['Open YouTube in a new tab', 'open_web_youtube_new_tab', 'https://www.youtube.com/', 'YouTube'],
      ['open youtube.com in a new browser tab please', 'open_web_youtube_new_tab', 'https://www.youtube.com/', 'YouTube'],
      ['Åbn Orca i en ny fane', 'open_web_orca_new_tab', 'https://orca.dev/', 'Orca'],
      ['Open https://example.org/docs in a new tab', 'open_web_url_new_tab', 'https://example.org/docs', 'example.org'],
    ];
    let index = 0;
    for (const [text, choice, url, name] of cases) {
      for (const channel of ['chat', 'voice'] as const) {
        for (const tab of ['none', 'unshared', 'shared'] as const) {
          const label = `${channel}, ${tab} tab: ${text}`;
          const { panel, chrome, decide, request, offered, decision } = fixture({ inspect: (op) => page(op.tabId, url) });
          const tabId = 'web-' + randomUUID();
          const grant = randomUUID();
          const origin: WindowsTurnOrigin = tab === 'none' ? desktop : { ...desktop, surface: 'browser', tabId };
          const messageId = `9316${index += 1}`;
          const outcome = channel === 'chat'
            ? await chat(request('/chat', tab === 'shared' ? { id: tabId, grant } : undefined), decision(choice), text, messageId, origin)
            : await voice(request('/voice/relay'), decision(choice), text, messageId, tab === 'shared' ? { ...origin, grant } : origin);
          expect(offered.at(-1), label).toContainEqual({ choice, arguments: { goal: `Open ${url}`, url, newTab: true } });
          expect(outcome?.reply, label).toBe(`Opened ${name} in a new tab.`);
          expect(outcome?.terminalStatus, label).toBe('completed');
          // The same Windows app, as its desktop: no tab of its own and no grant, so the open makes a fresh tab.
          const fresh = panel.mock.calls[0]![1].tabId;
          expect(fresh, label).not.toBe(tabId);
          expect(panel.mock.calls.map(([turn, op]) => ({ turn, op })), label).toEqual([
            { turn: { clientId: desktop.clientId, ownerId: owner, surface: 'desktop' }, op: { kind: 'open', tabId: fresh, url, create: true } },
            { turn: { clientId: desktop.clientId, ownerId: owner, surface: 'desktop' }, op: { kind: 'inspect', tabId: fresh } },
          ]);
          expect(decide, label).not.toHaveBeenCalled();
          expect(chrome, label).not.toHaveBeenCalled();
        }
      }
    }

    // Never success on a wrong, absent or refused receipt for the new tab: every identified command returns a clear
    // terminal reply directly (zero PI fallback, zero retry).
    const unknown = 'Asked the browser to open YouTube in a new tab, but got no confirmation. Check the browser.';
    for (const [open, outcome, terminalStatus, reply] of [
      [(op: WindowsBrowserRequest) => ({ tabId: `${op.tabId}-other` }), 'error', 'unverified', unknown],
      [() => undefined, 'error', 'unverified', unknown],
      [() => { throw new ToolRefusal('The internal browser already has its most tabs open.'); }, 'refused', 'refused',
        'Did not open YouTube in a new tab: The internal browser already has its most tabs open.'],
    ] as const) {
      const { panel, request, decision } = fixture({ open });
      const action = await chat(request(), decision('open_web_youtube_new_tab'), 'Open YouTube in a new tab', `9317${index += 1}`);
      expect(action).toMatchObject({ outcome, terminalStatus, reply });
      expect(panel.mock.calls.filter(([, op]) => op.kind === 'open')).toHaveLength(1);
    }

    // PI never runs, and a repeat for the same message gets the receipt instead of a second new tab.
    const finish = registerChatReflex('93180');
    const repeat = fixture();
    finish(await chat(repeat.request(), repeat.decision('open_web_youtube_new_tab'), 'Open YouTube in a new tab', '93180'));
    await expect(findChatReflexReplay('93180', 'browser_do', { goal: 'Open YouTube', url: 'https://www.youtube.com/', newTab: true }))
      .resolves.toMatchObject({ outcome: 'refused', result: { fastPath: { outcome: 'ok' } } });
    expect(repeat.panel.mock.calls.filter(([, op]) => op.kind === 'open')).toHaveLength(1);

    // The widget has no internal browser to open a tab in; Decision can return windows_command_unsupported directly.
    const widget = fixture();
    const widgetAction = await chat(widget.request(), widget.decision(windowsTerminalChoices.unsupported),
      'Open YouTube in a new tab', '93181', { ...desktop, surface: 'widget' });
    expect(widget.offered.at(-1)!.filter(({ choice }) => choice.startsWith('open_web_'))).toEqual([]);
    expect(widgetAction).toMatchObject({ terminalStatus: 'unsupported', reply: expect.stringMatching(/not supported in the compact widget/iu) });
    expect(widget.panel).not.toHaveBeenCalled();
  });

  it('reuses the tab Dan last selected for a plain open from the desktop, in Chat and Voice, and returns terminal unsupported when the app’s tabs are unknown (#2553)', async () => {
    const selected = 'web-' + randomUUID();
    let index = 0;
    for (const [text, choice, url, name] of [
      ['Open youtube.com', 'open_web_youtube', 'https://www.youtube.com/', 'YouTube'],
      ['go to https://example.org/docs', 'open_web_url', 'https://example.org/docs', 'example.org'],
      ['Kan du åbne YouTube for mig?', 'open_web_youtube', 'https://www.youtube.com/', 'YouTube'],
    ] as const) {
      for (const channel of ['chat', 'voice'] as const) {
        const label = `${channel}: ${text}`;
        const { panel, chrome, decide, request, decision } = fixture({ inspect: (op) => page(op.tabId, url) }, selected);
        const messageId = `9319${index += 1}`;
        const reply = channel === 'chat'
          ? (await chat(request(), decision(choice), text, messageId))?.reply
          : (await voice(request('/voice/relay'), decision(choice), text, messageId)).reply;
        expect(reply, label).toBe(`Opened ${name}.`);
        expect(panel.mock.calls.map(([turn, op]) => ({ turn, op })), label).toEqual([
          { turn: desktop, op: { kind: 'open', tabId: selected, url, create: false } },
          { turn: desktop, op: { kind: 'inspect', tabId: selected } },
        ]);
        expect(decide, label).not.toHaveBeenCalled();
        expect(chrome, label).not.toHaveBeenCalled();
      }
    }
    // An explicit new tab still makes a fresh one beside it.
    const fresh = fixture({}, selected);
    await chat(fresh.request(), fresh.decision('open_web_youtube_new_tab'), 'Open YouTube in a new tab', '93195');
    expect(fresh.panel.mock.calls[0]?.[1]).toEqual({ kind: 'open', tabId: expect.not.stringMatching(selected), url: 'https://www.youtube.com/', create: true });
    // The app has not reported its tabs: nothing opens and the fast path returns a clear terminal unsupported reply (no PI fallback).
    for (const channel of ['chat', 'voice'] as const) {
      const unknown = fixture({}, 'unreported');
      const action = channel === 'chat'
        ? await chat(unknown.request(), unknown.decision('open_web_youtube'), 'Open YouTube', `93196${channel}`)
        : await voice(unknown.request('/voice/relay'), unknown.decision('open_web_youtube'), 'Open YouTube', `93196${channel}`);
      expect(action?.terminalStatus, channel).toBe('unsupported');
      expect(action?.reply, channel).toContain('has not reported its internal browser tabs');
      expect(unknown.panel, channel).not.toHaveBeenCalled();
    }
  });

  it('opens the destination or runs shared-tab actions directly on the fast path, and stops on a consent page without acting', async () => {
    const consent = (op: WindowsBrowserRequest) => ({ tabId: op.tabId, snapshotId: randomUUID(), title: 'Before you continue to YouTube',
      url: 'https://consent.youtube.com/m', elements: [{ index: 0, role: 'button', name: 'Accept all', value: '' }] });
    for (const channel of ['chat', 'voice'] as const) {
      const { panel, chrome, decide, request, offered, decision } = fixture({ inspect: consent });
      const tabId = 'web-' + randomUUID();
      const grant = randomUUID();
      const origin = { ...desktop, surface: 'browser' as const, tabId };
      const turnRequest = channel === 'chat' ? request('/chat', { id: tabId, grant }) : request('/voice/relay');
      const outcome = channel === 'chat'
        ? await chat(turnRequest, decision('open_web_youtube'), 'Open YouTube', `9304${channel}`, origin)
        : await voice(turnRequest, decision('open_web_youtube'), 'Open YouTube', `9304${channel}`, { ...origin, grant });
      expect(offered.at(-1), channel).toContainEqual({ choice: 'open_web_youtube', arguments: { goal: 'Open https://www.youtube.com/', url: 'https://www.youtube.com/' } });
      expect(offered.at(-1), channel).toContainEqual({ choice: 'browser_shared_page', arguments: { goal: 'Open YouTube' } });
      expect(panel.mock.calls.map(([turn, op]) => ({ grant: turn.grant, ...op })), channel).toEqual([
        { grant, kind: 'open', tabId, url: 'https://www.youtube.com/', create: false },
        { grant, kind: 'inspect', tabId },
      ]);
      expect(decide, channel).not.toHaveBeenCalled();
      expect(chrome, channel).not.toHaveBeenCalled();
      expect(outcome?.reply, channel).toBe('Opened YouTube, showing a consent page.');
      expect(outcome?.terminalStatus, channel).toBe('unverified');
      expect(turnRequest.log.warn, channel).toHaveBeenCalledWith({ reason: 'fast_path_stopped', surface: 'shared_internal_browser' }, 'browser_do.opened_unverified');
      expect(turnRequest.log.info, channel).toHaveBeenCalledWith(
        { surface: 'shared_internal_browser', openMs: expect.any(Number), readMs: expect.any(Number) }, 'browser_do.fast_open');
    }

    // On a shared tab, Decision receives both open_web_* and browser_shared_page; choosing browser_shared_page finishes directly.
    const ordinary = fixture();
    const tabId = 'web-' + randomUUID();
    const sharedAction = await chat(ordinary.request('/chat', { id: tabId, grant: randomUUID() }),
      ordinary.decision('browser_shared_page'), 'Scroll down', '9305', { ...desktop, surface: 'browser', tabId });
    expect(ordinary.offered.at(-1)).toContainEqual({ choice: 'browser_shared_page', arguments: { goal: 'Scroll down' } });
    expect(ordinary.offered.at(-1)).toContainEqual({ choice: 'open_web_youtube', arguments: { goal: 'Open https://www.youtube.com/', url: 'https://www.youtube.com/' } });
    expect(sharedAction).toMatchObject({ tool: 'browser_do', terminalStatus: 'completed', reply: expect.any(String) });
  });

  it('uses model-driven semantics without hardcoded language matching, resolves terminal no-exec statuses directly, and respects scope boundaries', async () => {
    // Pure structural URL/domain extraction: explicit https?/www URLs (including path/query/fragment) and bare domains.
    // Spoken separator words are never matched by a static dictionary here; Decision resolves them language-independently.
    expect(extractExplicitWebUrls('Åbn https://example.org/docs?lang=da&v=2#sec og www.dr.dk/nyheder#top')).toEqual([
      { id: 'url', name: 'example.org', url: 'https://example.org/docs?lang=da&v=2#sec' },
      { id: 'url_2', name: 'dr.dk', url: 'https://www.dr.dk/nyheder#top' },
    ]);
    expect(extractExplicitWebUrls('dr.dk and example.org/docs?a=1#frag')).toEqual([
      { id: 'url', name: 'dr.dk', url: 'https://dr.dk/' },
      { id: 'url_2', name: 'example.org', url: 'https://example.org/docs?a=1#frag' },
    ]);
    // Preserves bare query/fragment URLs, deduplicates overlapping spans (`www.example.org?lang=da` never also offers
    // stripped root `https://www.example.org/`), keeps sentence `?` separate, and stops cleanly at CJK script boundaries.
    expect(extractExplicitWebUrls('example.org?lang=da and example.org#section-3')).toEqual([
      { id: 'url', name: 'example.org', url: 'https://example.org/?lang=da' },
      { id: 'url_2', name: 'example.org', url: 'https://example.org/#section-3' },
    ]);
    expect(extractExplicitWebUrls('www.example.org?lang=da and www.example.org?lang=da')).toEqual([
      { id: 'url', name: 'example.org', url: 'https://www.example.org/?lang=da' },
    ]);
    expect(extractExplicitWebUrls('Can you open example.org?')).toEqual([
      { id: 'url', name: 'example.org', url: 'https://example.org/' },
    ]);
    expect(extractExplicitWebUrls('dr.dkを開いて 「example.org」を開いて')).toEqual([
      { id: 'url', name: 'dr.dk', url: 'https://dr.dk/' },
      { id: 'url_2', name: 'example.org', url: 'https://example.org/' },
    ]);
    // Explicit `https?://` script boundaries (both trailing and leading CJK) extract cleanly without retargeting
    // legitimate Unicode hosts (IDN labels/TLDs) or dropping Unicode `/path`, `?query`, or `#fragment`.
    expect(extractExplicitWebUrls('https://example.orgを開いて')).toEqual([
      { id: 'url', name: 'example.org', url: 'https://example.org/' },
    ]);
    expect(extractExplicitWebUrls('https://dr.dkを開いて')).toEqual([
      { id: 'url', name: 'dr.dk', url: 'https://dr.dk/' },
    ]);
    expect(extractExplicitWebUrls('開いてhttps://example.org')).toEqual([
      { id: 'url', name: 'example.org', url: 'https://example.org/' },
    ]);
    expect(extractExplicitWebUrls('www.drドットdkを開いて')).toEqual([]);
    const wwwCjkSpokenPlan = buildSpokenDomainTokenPlan('www.drドットdkを開いて')!;
    expect(wwwCjkSpokenPlan).not.toBeNull();
    expect(wwwCjkSpokenPlan.tokens).toEqual(['www.dr', 'ドット', 'dk', 'を開いて']);
    expect(resolveSpokenWebDestination(wwwCjkSpokenPlan, { startIndex: 0, endIndex: 2, separator: 'ドット' })).toEqual({
      id: 'spoken',
      name: 'dr.dk',
      url: 'https://www.dr.dk/',
    });
    expect(extractExplicitWebUrls('https://日本語.jpを開いて')).toEqual([
      { id: 'url', name: 'xn--wgv71a119e.jp', url: 'https://xn--wgv71a119e.jp/' },
    ]);
    expect(extractExplicitWebUrls('https://日本語.jp/パス?q=検索#見出し')).toEqual([
      {
        id: 'url',
        name: 'xn--wgv71a119e.jp',
        url: 'https://xn--wgv71a119e.jp/%E3%83%91%E3%82%B9?q=%E6%A4%9C%E7%B4%A2#%E8%A6%8B%E5%87%BA%E3%81%97',
      },
    ]);
    expect(extractExplicitWebUrls('https://example.org/パス?q=テスト#見出し')).toEqual([
      {
        id: 'url',
        name: 'example.org',
        url: 'https://example.org/%E3%83%91%E3%82%B9?q=%E3%83%86%E3%82%B9%E3%83%88#%E8%A6%8B%E5%87%BA%E3%81%97',
      },
    ]);
    expect(extractExplicitWebUrls('https://bücher.example.org/über?k=ø#æ')).toEqual([
      {
        id: 'url',
        name: 'xn--bcher-kva.example.org',
        url: 'https://xn--bcher-kva.example.org/%C3%BCber?k=%C3%B8#%C3%A6',
      },
    ]);
    expect(extractExplicitWebUrls('https://example.みんな')).toEqual([
      { id: 'url', name: 'example.xn--q9jyb4c', url: 'https://example.xn--q9jyb4c/' },
    ]);
    expect(extractExplicitWebUrls('https://example.みんな/パス?q=東京#見出し')).toEqual([
      {
        id: 'url',
        name: 'example.xn--q9jyb4c',
        url: 'https://example.xn--q9jyb4c/%E3%83%91%E3%82%B9?q=%E6%9D%B1%E4%BA%AC#%E8%A6%8B%E5%87%BA%E3%81%97',
      },
    ]);
    expect(extractExplicitWebUrls('www.example.org/パス?q=東京#見出し')).toEqual([
      {
        id: 'url',
        name: 'example.org',
        url: 'https://www.example.org/%E3%83%91%E3%82%B9?q=%E6%9D%B1%E4%BA%AC#%E8%A6%8B%E5%87%BA%E3%81%97',
      },
    ]);
    expect(extractExplicitWebUrls('開いてhttps://example.org')).toEqual([
      { id: 'url', name: 'example.org', url: 'https://example.org/' },
    ]);
    expect(extractExplicitWebUrls('https://日本語.jpを開いて')).toEqual([
      { id: 'url', name: 'xn--wgv71a119e.jp', url: 'https://xn--wgv71a119e.jp/' },
    ]);
    // Mixed-script scheme / www-with-path URLs never offer truncated wrong hosts before non-space script + ASCII continuations.
    expect(extractExplicitWebUrls('https://www.drドットdkを開いて')).toEqual([]);
    expect(extractExplicitWebUrls('https://bbc.coドットukを開いて')).toEqual([]);
    expect(extractExplicitWebUrls('www.bbc.coドットuk/news')).toEqual([]);
    expect(extractExplicitWebUrls('bbc.coドットukを開いて')).toEqual([]);
    // Ordinary sentence-ending / wrapper punctuation around bare domains is preserved while spaced `.` and malformed separators stay rejected.
    expect(extractExplicitWebUrls('Open dr.dk.')).toEqual([
      { id: 'url', name: 'dr.dk', url: 'https://dr.dk/' },
    ]);
    expect(extractExplicitWebUrls('Open example.org.')).toEqual([
      { id: 'url', name: 'example.org', url: 'https://example.org/' },
    ]);
    expect(extractExplicitWebUrls('Open "dr.dk".')).toEqual([
      { id: 'url', name: 'dr.dk', url: 'https://dr.dk/' },
    ]);
    expect(extractExplicitWebUrls('Open dr.dk. Please.')).toEqual([
      { id: 'url', name: 'dr.dk', url: 'https://dr.dk/' },
    ]);
    expect(extractExplicitWebUrls('Hey Jarvis. dr.dk')).toEqual([
      { id: 'url', name: 'dr.dk', url: 'https://dr.dk/' },
    ]);
    expect(extractExplicitWebUrls('Open dr.dk . com')).toEqual([]);
    expect(extractExplicitWebUrls('Open dr.dk .org')).toEqual([]);
    expect(extractExplicitWebUrls('Open dr.dk..')).toEqual([]);
    expect(extractExplicitWebUrls('Open "dr.dk".com')).toEqual([]);
    // Malformed explicit URLs are still claimed and rejected so bare-domain scanning never leaks fragments.
    expect(extractExplicitWebUrls(
      'https://user:pass@example.org https://example.org.. https://example.org.123 https://example.org:abc',
    )).toEqual([]);
    // Missing-plan deterministic protection: bare domains adjacent to `dot..` / `dot.` or inside > 32 token
    // utterances are never extracted as unguarded clipped literals, while explicit `https://` URLs stay usable.
    expect(extractExplicitWebUrls('news dot.. bbc.co.uk')).toEqual([]);
    expect(extractExplicitWebUrls('news dot. bbc.co.uk')).toEqual([]);
    expect(extractExplicitWebUrls('open news dot.. bbc.co.uk')).toEqual([]);
    expect(extractExplicitWebUrls('open news dot. bbc.co.uk')).toEqual([]);
    const filler33 = Array.from({ length: 33 }, (_, i) => `word${i}`).join(' ');
    expect(extractExplicitWebUrls(`${filler33} news dot bbc.co.uk`)).toEqual([]);
    expect(extractExplicitWebUrls(`${filler33} one.two.three dot example dot com`)).toEqual([]);
    expect(extractExplicitWebUrls(`${filler33} open https://example.org`)).toEqual([
      { id: 'url', name: 'example.org', url: 'https://example.org/' },
    ]);
    // Rejects RFC 2606 reserved `.example` and incomplete scheme-less 2-label `www.<label>` fragments in mixed addresses.
    expect(extractExplicitWebUrls('öffne docs.example punkt org')).toEqual([]);
    expect(extractExplicitWebUrls('open www.dr dot dk and open www.bbc dot co dot uk')).toEqual([]);
    expect(extractExplicitWebUrls('open D R dot D K in a new tab')).toEqual([]);
    expect(extractExplicitWebUrls('öffne example punkt org und ouvre example point com')).toEqual([]);
    // Rejects malformed bare-domain continuations instead of silently clipping a valid prefix.
    expect(extractExplicitWebUrls(
      'example.com.123 example.com.a example.com.. example.com:abc example.com.invalid',
    )).toEqual([]);
    // Deduplicates canonical root hosts (youtube.com) while preserving explicit subpaths, and caps at 4 destinations.
    expect(extractExplicitWebUrls('youtube.com and youtube.com/watch?v=abc')).toEqual([
      { id: 'url', name: 'YouTube', url: 'https://youtube.com/watch?v=abc' },
    ]);
    expect(extractExplicitWebUrls('a.dk b.dk c.dk d.dk e.dk')).toHaveLength(4);
    // Rejects emails, credentialed URLs, localhost/IPs/reserved TLDs, non-web file extensions, and malformed hosts.
    expect(extractExplicitWebUrls(
      'Open dan@example.com https://user:pass@example.org/ localhost 127.0.0.1 printer.local report.pdf Node.js main.ts notes.md index.html ..bad',
    )).toEqual([]);
    expect(listWindowsWebDestinations('任意言語のメッセージ').map(({ id }) => id)).toEqual(['youtube', 'orca']);

    // Direct structural spoken-domain validation: rejects over-bound or malformed continuations without clipping.
    const fiveLabelPlan = buildSpokenDomainTokenPlan('open one dot two dot three dot example dot com')!;
    expect(fiveLabelPlan).not.toBeNull();
    // Full 5-label span exceeds maxSpokenDomainLabels (4) -> null.
    expect(resolveSpokenWebDestination(fiveLabelPlan, { startIndex: 1, endIndex: 9, separator: 'dot' })).toBeNull();
    // Clipped 4-label prefix (`one.two.three.example`) and suffix (`two.three.example.com`) -> null (adjacent separator).
    expect(resolveSpokenWebDestination(fiveLabelPlan, { startIndex: 1, endIndex: 7, separator: 'dot' })).toBeNull();
    expect(resolveSpokenWebDestination(fiveLabelPlan, { startIndex: 3, endIndex: 9, separator: 'dot' })).toBeNull();
    const longSpelledPlan = buildSpokenDomainTokenPlan('open a b c d e f g h i j k l m dot com')!;
    expect(resolveSpokenWebDestination(longSpelledPlan, { startIndex: 1, endIndex: 15, separator: 'dot' })).toBeNull();
    expect(resolveSpokenWebDestination(longSpelledPlan, { startIndex: 2, endIndex: 15, separator: 'dot' })).toBeNull();
    // Clipped 11-of-13 and 1-of-13 suffix bypasses of the 12-letter spelled limit must also be rejected.
    expect(resolveSpokenWebDestination(longSpelledPlan, { startIndex: 3, endIndex: 15, separator: 'dot' })).toBeNull();
    expect(resolveSpokenWebDestination(longSpelledPlan, { startIndex: 13, endIndex: 15, separator: 'dot' })).toBeNull();
    // Malformed `dot..` separator and inconsistent dotted runs (`a. d dot com`, `d r. dot d k`, `D R dot D. K`)
    // are rejected outright, while valid consistent initials (`D. R. dot D. K.`) and ordinary final sentence
    // punctuation (`open D R dot D K.`) continue to resolve cleanly.
    const malformedDotPlan = buildSpokenDomainTokenPlan('open example dot.. com')!;
    expect(malformedDotPlan.separators.map((s) => s.value)).not.toContain('dot');
    expect(malformedDotPlan.separators.map((s) => s.value)).not.toContain('dot..');
    expect(resolveSpokenWebDestination(malformedDotPlan, { startIndex: 1, endIndex: 3, separator: 'dot..' })).toBeNull();
    const consistentInitialsPlan = buildSpokenDomainTokenPlan('open D. R. dot D. K.')!;
    expect(resolveSpokenWebDestination(consistentInitialsPlan, { startIndex: 1, endIndex: 5, separator: 'dot' })).toEqual({
      id: 'spoken',
      name: 'dr.dk',
      url: 'https://dr.dk/',
    });
    const finalSentencePeriodPlan = buildSpokenDomainTokenPlan('open D R dot D K.')!;
    expect(resolveSpokenWebDestination(finalSentencePeriodPlan, { startIndex: 1, endIndex: 5, separator: 'dot' })).toEqual({
      id: 'spoken',
      name: 'dr.dk',
      url: 'https://dr.dk/',
    });
    expect(resolveSpokenWebDestination(buildSpokenDomainTokenPlan('open a. d dot com')!, { startIndex: 1, endIndex: 4, separator: 'dot' })).toBeNull();
    expect(resolveSpokenWebDestination(buildSpokenDomainTokenPlan('open d r. dot d k')!, { startIndex: 1, endIndex: 5, separator: 'dot' })).toBeNull();
    expect(resolveSpokenWebDestination(buildSpokenDomainTokenPlan('open D R dot D. K')!, { startIndex: 1, endIndex: 5, separator: 'dot' })).toBeNull();
    expect(resolveSpokenWebDestination(buildSpokenDomainTokenPlan('open D R dot D K. i ny fane')!, { startIndex: 1, endIndex: 5, separator: 'dot' })).toBeNull();
    // Clipped right dotted initial (`D. R. dot D. K. X.` selected through `K.`) is rejected symmetrically with
    // `prevDottedInitial`, while plain trailing Danish `i` (`open D. R. dot D. K. i ny fane`) remains unaffected.
    expect(resolveSpokenWebDestination(
      buildSpokenDomainTokenPlan('open D. R. dot D. K. X.')!,
      { startIndex: 1, endIndex: 5, separator: 'dot' },
    )).toBeNull();
    expect(resolveSpokenWebDestination(
      buildSpokenDomainTokenPlan('open D. R. dot D. K. i ny fane')!,
      { startIndex: 1, endIndex: 5, separator: 'dot' },
    )).toEqual({ id: 'spoken', name: 'dr.dk', url: 'https://dr.dk/' });
    expect(resolveSpokenWebDestination(
      buildSpokenDomainTokenPlan('open A. B. C. D. E. F. G. H. I. J. K. L. M. dot com')!,
      { startIndex: 3, endIndex: 15, separator: 'dot' },
    )).toBeNull();
    // Valid IDN spelled letters (`æ ø dot dk`) resolve to punycode without inventing suffixes.
    const idnSpelledPlan = buildSpokenDomainTokenPlan('open æ ø dot dk')!;
    expect(resolveSpokenWebDestination(idnSpelledPlan, { startIndex: 1, endIndex: 4, separator: 'dot' })).toEqual({
      id: 'spoken',
      name: 'xn--6ca0b.dk',
      url: 'https://xn--6ca0b.dk/',
    });
    // CJK quotes & script boundaries resolve without inventing suffixes.
    const cjkQuotedPlan = buildSpokenDomainTokenPlan('「exampleドットcom」を開いて')!;
    expect(resolveSpokenWebDestination(cjkQuotedPlan, { startIndex: 0, endIndex: 2, separator: 'ドット' })).toEqual({
      id: 'spoken',
      name: 'example.com',
      url: 'https://example.com/',
    });
    const cjkSpelledPlan = buildSpokenDomainTokenPlan('D R ドット D K。')!;
    expect(resolveSpokenWebDestination(cjkSpelledPlan, { startIndex: 0, endIndex: 4, separator: 'ドット' })).toEqual({
      id: 'spoken',
      name: 'dr.dk',
      url: 'https://dr.dk/',
    });
    // Over-bound token count (> 32 tokens) is rejected outright rather than silently truncated.
    expect(buildSpokenDomainTokenPlan(Array.from({ length: 35 }, (_, i) => `t${i}`).join(' '))).toBeNull();
    // Preserves true sentence/clause punctuation (`?`, `:`) on spoken domains while rejecting attached and split
    // unsupported URL continuations (query, port, fragment, path) without clipping.
    expect(resolveSpokenWebDestination(
      buildSpokenDomainTokenPlan('Can you open example dot com?')!,
      { startIndex: 3, endIndex: 5, separator: 'dot' },
    )).toEqual({ id: 'spoken', name: 'example.com', url: 'https://example.com/' });
    expect(resolveSpokenWebDestination(
      buildSpokenDomainTokenPlan('Kan du åbne dr dot dk?')!,
      { startIndex: 3, endIndex: 5, separator: 'dot' },
    )).toEqual({ id: 'spoken', name: 'dr.dk', url: 'https://dr.dk/' });
    expect(resolveSpokenWebDestination(
      buildSpokenDomainTokenPlan('Open news dot bbc.co.uk?')!,
      { startIndex: 1, endIndex: 3, separator: 'dot' },
    )).toEqual({ id: 'spoken', name: 'news.bbc.co.uk', url: 'https://news.bbc.co.uk/' });
    // Spelled multi-token labels enforce the same interior-punctuation and split-continuation guards as single-token labels.
    expect(resolveSpokenWebDestination(
      buildSpokenDomainTokenPlan('Open D R dot D K: 8080')!,
      { startIndex: 1, endIndex: 5, separator: 'dot' },
    )).toBeNull();
    expect(resolveSpokenWebDestination(
      buildSpokenDomainTokenPlan('Open D R dot D K? lang=da')!,
      { startIndex: 1, endIndex: 5, separator: 'dot' },
    )).toBeNull();
    expect(resolveSpokenWebDestination(
      buildSpokenDomainTokenPlan('Open D R: dot D K')!,
      { startIndex: 1, endIndex: 5, separator: 'dot' },
    )).toBeNull();
    expect(resolveSpokenWebDestination(
      buildSpokenDomainTokenPlan('Open D R? dot D K')!,
      { startIndex: 1, endIndex: 5, separator: 'dot' },
    )).toBeNull();
    expect(resolveSpokenWebDestination(
      buildSpokenDomainTokenPlan('Can you open D R dot D K?')!,
      { startIndex: 3, endIndex: 7, separator: 'dot' },
    )).toEqual({ id: 'spoken', name: 'dr.dk', url: 'https://dr.dk/' });
    expect(resolveSpokenWebDestination(
      buildSpokenDomainTokenPlan('Open D R dot D K: now')!,
      { startIndex: 1, endIndex: 5, separator: 'dot' },
    )).toEqual({ id: 'spoken', name: 'dr.dk', url: 'https://dr.dk/' });
    expect(resolveSpokenWebDestination(
      buildSpokenDomainTokenPlan('Open example dot org: now')!,
      { startIndex: 1, endIndex: 3, separator: 'dot' },
    )).toEqual({ id: 'spoken', name: 'example.org', url: 'https://example.org/' });
    expect(resolveSpokenWebDestination(
      buildSpokenDomainTokenPlan('Can you open example dot com ?')!,
      { startIndex: 3, endIndex: 5, separator: 'dot' },
    )).toEqual({ id: 'spoken', name: 'example.com', url: 'https://example.com/' });
    for (const [text, startIndex, endIndex] of [
      ['Open example dot com?lang=da', 1, 3],
      ['Open example dot com:8080', 1, 3],
      ['Open example dot com#sec', 1, 3],
      ['Open example dot com/docs', 1, 3],
      ['Open example dot org: 8080', 1, 3],
      ['Open example? dot com', 1, 3],
      ['Open example: dot com', 1, 3],
      ['open example dot com # sec', 1, 3],
      ['open example dot com : 8080', 1, 3],
      ['open example dot com ? lang=da', 1, 3],
      ['open example dot com / docs', 1, 3],
    ] as const) {
      expect(resolveSpokenWebDestination(
        buildSpokenDomainTokenPlan(text)!,
        { startIndex, endIndex, separator: 'dot' },
      ), text).toBeNull();
    }

    // Hard negatives: external browsers, installed PC apps, questions, describe-only requests, ordinary conversation,
    // and mixed command + separately requested analysis (wholeRequest: false) stay on PI with 0 fast-path dispatches.
    for (const [text, choice, wholeRequest] of [
      ['Open YouTube and summarize the top videos', 'open_web_youtube', false],
      ['Open dr.dk and compare the top three headlines', 'open_web_url', false],
      ['What is YouTube?', 'main_agent', true],
      ['Open YouTube in Chrome', 'main_agent', true],
      ['Launch Spotify', 'main_agent', true],
      ['What options are in Edit Home?', 'main_agent', true],
      ['How is my day looking?', 'main_agent', true],
      ['Åbn YouTube og søg efter jazz', 'open_web_youtube', false],
    ] as const) {
      const { panel, chrome, request, decision } = fixture();
      const action = await chat(request(), decision(choice, wholeRequest), text, `9307${text.length}`);
      expect(action, text).toBeNull();
      expect(panel, text).not.toHaveBeenCalled();
      expect(chrome, text).not.toHaveBeenCalled();
    }

    // Identified Windows commands with missing, ambiguous, unsupported, confirmation-required, or low-confidence return
    // clear terminal results directly with canonical refusal status + reason (0 tool calls, 0 PI fallback/retry).
    const terminalCases: Array<[
      string,
      Parameters<ReturnType<typeof fixture>['decision']>,
      string,
      string,
    ]> = [
      ['missing', [windowsTerminalChoices.missing], 'missing', 'missing'],
      ['missing-low-confidence', [windowsTerminalChoices.missing, true, { confidence: 0.6 }], 'ambiguous', 'ambiguous'],
      ['ambiguous', [windowsTerminalChoices.ambiguous], 'ambiguous', 'ambiguous'],
      ['unsupported', [windowsTerminalChoices.unsupported], 'unsupported', 'unsupported'],
      ['confirmation-required', ['open_web_youtube', true, { needsConfirmation: true }], 'refused', 'confirmation_required'],
      ['low-confidence', ['open_web_youtube', true, { confidence: 0.6 }], 'ambiguous', 'ambiguous'],
    ];
    for (const [index, [label, args, status, reason]] of terminalCases.entries()) {
      const { panel, chrome, decide, rows, activityEvents, request, decision } = fixture();
      const action = await chat(request(), decision(...args), 'Do the Windows command', `9308${index}`);
      expect(action, label).toMatchObject({
        tool: 'windows_command',
        outcome: 'refused',
        terminalStatus: status,
        arguments: { status: 'refused', reason },
        result: { status: 'refused', reason, refused: action?.reply },
        reply: expect.any(String),
      });
      const result = action!.result as { status: string; reason: string; refused: string };
      expect(classifyResultStatus(result.status), label).toBe('not_done');
      const refusedConfirmation = confirmToolCall('windows_command', action!.outcome, action!.result);
      expect(refusedConfirmation, label).toBe(`Not done. ${action!.reply}`);
      expect(refusedConfirmation, label).not.toMatch(/^Done\b/u);
      const statusConfirmation = confirmToolCall('windows_command', 'ok', action!.result);
      expect(statusConfirmation, label).toBe(`Not done. ${reason}`);
      expect(statusConfirmation, label).not.toMatch(/^Done\b/u);
      expect(windowsFastPathOutcome(action), label).toEqual({
        reply: action!.reply,
        terminalStatus: status,
        answerNote: expect.stringMatching(/^\[Dan's previous message in this conversation was answered by the fast decision path without you/u),
      });
      expect(panel, label).not.toHaveBeenCalled();
      expect(chrome, label).not.toHaveBeenCalled();
      expect(decide, label).not.toHaveBeenCalled();
      expect(rows, label).toEqual([]);
      expect(activityEvents, label).toEqual([]);
    }

    // Typed receipt mappers cover every terminal status without guesswork.
    expect(webOpenTerminal('YouTube', 'refused', { refused: 'Blocked.' })).toMatchObject({ status: 'refused' });
    expect(browserSharedTerminal('refused', { refused: 'The page changed before the action ran.' })).toMatchObject({ status: 'stale' });
    expect(workspaceCommandTerminal('Note · Weekly plan', { operation: 'control', action: 'open' }, 'refused', { refused: 'The screen changed since I last looked.' })).toMatchObject({ status: 'stale' });
    expect(workspaceCommandTerminal('Note · Weekly plan', { operation: 'control', action: 'open' }, 'refused', { refused: 'The screen does not offer that control.' })).toMatchObject({ status: 'missing' });
    expect(workspaceCommandTerminal('Note · Weekly plan', { operation: 'control', action: 'open' }, 'error', { failure: 'Timed out.', outcomeUnknown: true })).toMatchObject({ status: 'unverified' });

    // No internal browser on the compact widget, another shared screen is PI's, iPhone/web keep their own route,
    // another owner's origin is not this turn's Windows app, and an attachment/chosen picture keeps the turn for PI.
    const { panel, chrome, request, offered, decision } = fixture();
    const webChoices = () => offered.at(-1)!.filter(({ choice }) => choice.startsWith('open_web_'));
    await chat(request(), decision('main_agent'), 'Open YouTube', '9311', { ...desktop, surface: 'widget' });
    expect(webChoices()).toEqual([]);
    await chat(request('/chat', undefined, true), decision('main_agent'), 'Open YouTube', '9312');
    expect(webChoices()).toEqual([]);
    await chat(request(), decision('main_agent'), 'Open YouTube', '9313', null);
    expect(webChoices()).toEqual([]);
    await chat(request(), decision('main_agent'), 'Open YouTube', '9314', { ...desktop, ownerId: 'someone-else' });
    expect(webChoices()).toEqual([]);
    await windowsTurn.run(desktop, () => runReflexTurn(request(), decision('main_agent'), 'Open YouTube', '9315',
      new AbortController().signal, { source: 'chat', budgetMs: windowsReflexBudgetMs, turnEnding: false }));
    expect(webChoices()).toEqual([]);
    expect(panel).not.toHaveBeenCalled();
    expect(chrome).not.toHaveBeenCalled();
  });

  it('asks Decision a self-contained whole-request question with terminal Windows choices and acts only on valid answers', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const classifier = (wholeRequest: unknown, targetChoice = 'open_web_youtube') => createJevReflexClassifier(
      async () => ({ provider: 'jev', endpoint: 'https://jev.invalid/decide', model: 'jev', token: 'tok' }),
      (async (_url: unknown, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        bodies.push(body);
        const questions = body.questions as Record<string, unknown>;
        const spokenDefaults = questions.spoken_domain_start
          ? {
              spoken_domain_start: { type: 'choice', choice: 'none', confidence: 0.99 },
              spoken_domain_end: { type: 'choice', choice: 'none', confidence: 0.99 },
              spoken_domain_separator: { type: 'choice', choice: 'none', confidence: 0.99 },
            }
          : {};
        return new Response(JSON.stringify({ answers: {
          addressed: { type: 'noul', noul: 1 },
          intent: { type: 'choice', choice: 'action', confidence: 1 },
          target: { type: 'choice', choice: targetChoice, confidence: 1 },
          needs_confirmation: { type: 'noul', noul: 0 },
          ...spokenDefaults,
          ...(wholeRequest === undefined ? {} : { whole_request: wholeRequest }),
        } }), { status: 200, headers: { 'content-type': 'application/json' } });
      }) as typeof fetch,
    );
    const cases: Array<[answer: unknown, expectedReply: string | undefined, opens: boolean, reason: string]> = [
      [{ type: 'noul', noul: 1 }, 'Opened YouTube.', true, 'executed'],
      [{ type: 'noul', noul: 0.9 }, 'Opened YouTube.', true, 'executed'],
      [{ type: 'noul', noul: 0.89 }, 'That command is ambiguous on the current screen. Specify which target you want.', false, 'ambiguous'],
      [{ type: 'noul', noul: 0.1 }, undefined, false, 'partial_request'],
      [{ type: 'noul', noul: 0 }, undefined, false, 'partial_request'],
      [undefined, undefined, false, 'invalid_answer'],
      [{ type: 'noul', noul: '1' }, undefined, false, 'invalid_answer'],
      [{ type: 'noul', noul: -0.1 }, undefined, false, 'invalid_answer'],
      [{ type: 'noul', noul: 1.5 }, undefined, false, 'invalid_answer'],
      [{ type: 'choice', choice: 'yes', confidence: 1 }, undefined, false, 'invalid_answer'],
      ['yes', undefined, false, 'invalid_answer'],
    ];
    for (const [index, [answer, expectedReply, opens, reason]] of cases.entries()) {
      const { panel, request } = fixture();
      const turnRequest = request();
      const label = JSON.stringify(answer) ?? 'missing';
      const action = await chat(turnRequest, classifier(answer), 'Could you pull up you tube for me?', `9316${index}`);
      expect(action?.reply, label).toBe(expectedReply);
      expect(panel.mock.calls.filter(([, op]) => op.kind === 'open'), label).toHaveLength(opens ? 1 : 0);
      expect(turnRequest.log.info, label).toHaveBeenCalledWith(expect.objectContaining({ reason }), 'reflex.decision');
    }
    // The real Jev request offers terminal no-exec choices, Windows surface state, and a self-contained whole_request check.
    const targetQuestion = (bodies[0]!.questions as Record<string, { criteria: Record<string, string> }>).target!;
    expect(Object.keys(targetQuestion.criteria)).toEqual(expect.arrayContaining([
      'open_web_youtube', 'open_web_youtube_new_tab', 'open_web_orca', 'open_web_orca_new_tab',
      windowsTerminalChoices.missing, windowsTerminalChoices.ambiguous, windowsTerminalChoices.unsupported, 'main_agent',
    ]));
    expect(bodies[0]!.state).toMatchObject({ windows_surface: 'desktop', windows_tab_shared: false });
    const question = (bodies[0]!.questions as Record<string, { type: string; instructions: string }>).whole_request!;
    expect(question.type).toBe('noul');
    expect(question.instructions).toContain('only a single standalone Jarvis Windows app or internal browser command');
    expect(question.instructions).not.toMatch(/route|you chose/u);

    // Terminal no-exec answer from real Jev resolves directly without running any tool.
    const missingTurn = fixture();
    const missingAction = await chat(missingTurn.request(), classifier({ type: 'noul', noul: 1 }, windowsTerminalChoices.missing),
      'Click the missing button', '93169');
    expect(missingAction).toMatchObject({ tool: 'windows_command', terminalStatus: 'missing', reply: expect.any(String) });
    expect(missingTurn.panel).not.toHaveBeenCalled();

    // Shared tab sets windows_tab_shared: true and still asks whole_request for shared-tab commands.
    const { request } = fixture();
    const tabId = 'web-' + randomUUID();
    await chat(request('/chat', { id: tabId, grant: randomUUID() }), classifier({ type: 'noul', noul: 1 }, 'browser_shared_page'),
      'Scroll down', '93171', { ...desktop, surface: 'browser', tabId });
    expect(bodies.at(-1)!.state).toMatchObject({ windows_surface: 'browser', windows_tab_shared: true });
    expect(bodies.at(-1)!.questions).toHaveProperty('whole_request');
  });

  it('never reports success on a mismatched, missing, denied or refused receipt, mismatched read tab, or failed read', async () => {
    const cases: Array<[Parameters<typeof fixture>[0], RegExp, string]> = [
      [{ open: () => ({ tabId: 'web-' + randomUUID() }) }, /reported navigation in a different tab/u,
        'Asked the browser to open YouTube, but got no confirmation. Check the browser.'],
      [{ open: () => undefined }, /did not confirm navigation; the page may have loaded/u,
        'Asked the browser to open YouTube, but got no confirmation. Check the browser.'],
      [{ open: () => { throw new ToolFailure('The tab closed before answering.', { outcomeUnknown: true }); } }, /tab closed before answering/u,
        'Asked the browser to open YouTube, but got no confirmation. Check the browser.'],
      [{ inspect: () => ({ tabId: 'web-' + randomUUID(), snapshotId: randomUUID(), title: 'Other', url: 'https://www.youtube.com/', elements: [{ index: 0, role: 'link', name: 'Home', value: '' }] }) },
        /^Opened https:\/\/www\.youtube\.com\/ in the internal browser, but reading the page failed: The internal browser tab did not return a readable page/u,
        'Opened YouTube.'],
      [{ inspect: () => { throw new ToolFailure('The internal browser tab did not return a readable page.'); } },
        /^Opened https:\/\/www\.youtube\.com\/ in the internal browser, but reading the page failed/u,
        'Opened YouTube.'],
    ];
    for (const [receipts, message, reply] of cases) {
      const { panel, decide, request, decision } = fixture(receipts);
      const action = await chat(request(), decision('open_web_youtube'), 'Open YouTube', '9312');
      expect(action).toMatchObject({ outcome: 'error', terminalStatus: 'unverified', result: { failure: expect.stringMatching(message), outcomeUnknown: true }, reply });
      expect(panel.mock.calls.filter(([, op]) => op.kind === 'open')).toHaveLength(1);
      expect(decide).not.toHaveBeenCalled();
    }
    // An acknowledged open with no interstitial or with a failed/timed-out follow-up read states only what happened (status stays unverified).
    expect(webOpenTerminal('YouTube', 'ok', { status: 'unverified', navigated: true }))
      .toEqual({ status: 'unverified', reply: 'Opened YouTube.' });
    expect(webOpenTerminal('YouTube', 'ok', { status: 'unverified', navigated: true, interstitial: 'login' }))
      .toEqual({ status: 'unverified', reply: 'Opened YouTube, showing a sign-in page.' });
    expect(webOpenTerminal('YouTube', 'ok', { status: 'unverified', navigated: true, interstitial: 'consent' }))
      .toEqual({ status: 'unverified', reply: 'Opened YouTube, showing a consent page.' });
    expect(webOpenTerminal('YouTube', 'ok', { status: 'unverified', navigated: true, interstitial: 'error' }))
      .toEqual({ status: 'unverified', reply: 'Opened YouTube, showing an error page.' });
    expect(webOpenTerminal('YouTube', 'error', { failure: 'Opened https://www.youtube.com/ in the internal browser, then reached the 90-second time limit before later steps finished. Check the page before repeating.', outcomeUnknown: true }))
      .toEqual({ status: 'unverified', reply: 'Opened YouTube.' });
    // A failure the browser reports before doing anything is said as such.
    const failed = fixture({ open: () => { throw new ToolFailure('The internal browser pane is currently unavailable.'); } });
    await expect(chat(failed.request(), failed.decision('open_web_youtube'), 'Open YouTube', '9313'))
      .resolves.toMatchObject({ outcome: 'error', terminalStatus: 'failed', reply: 'Could not open YouTube; the browser did not accept the request.' });
    // A refusal returns a clear terminal reply directly (zero PI fallback, zero retry).
    for (const reason of ['Nothing was opened.', 'Permission denied by Windows browser host.']) {
      const refused = fixture({ open: () => { throw new ToolRefusal(reason); } });
      const action = await chat(refused.request(), refused.decision('open_web_youtube'), 'Open YouTube', '9314');
      expect(action).toMatchObject({ outcome: 'refused', terminalStatus: 'refused', result: { refused: reason },
        reply: `Did not open YouTube: ${reason}` });
      expect(windowsFastPathOutcome(action)).toEqual({
        reply: `Did not open YouTube: ${reason}`,
        terminalStatus: 'refused',
        answerNote: expect.stringMatching(/^\[Dan's previous message in this conversation was answered by the fast decision path without you/u),
      });
      expect(refused.decide).not.toHaveBeenCalled();
    }
  });

  it('stops after open and read on consent, sign-in, error, empty and cross-host redirect pages with honest opened_unverified and zero planner or page actions', async () => {
    const cases: Array<{
      name: string;
      snapshot: (tabId: string) => Record<string, unknown>;
      interstitial?: 'login' | 'consent' | 'error';
      expectedUrl: string;
      resultPattern: RegExp;
      notePattern: RegExp;
    }> = [
      {
        name: 'consent',
        snapshot: (tabId) => ({
          tabId, snapshotId: randomUUID(), title: 'Before you continue to YouTube', url: 'https://consent.youtube.com/m',
          elements: [{ index: 0, role: 'button', name: 'Accept all', value: '' }],
        }),
        interstitial: 'consent',
        expectedUrl: 'https://consent.youtube.com/m',
        resultPattern: /Reached a consent page at https:\/\/consent\.youtube\.com\/m in the internal browser instead; nothing was clicked or changed/u,
        notePattern: /Reached a consent page at https:\/\/consent\.youtube\.com\/m in the internal browser instead, so completion could not be verified; nothing was clicked or changed/u,
      },
      {
        name: 'sign-in',
        snapshot: (tabId) => ({
          tabId, snapshotId: randomUUID(), title: 'Sign in - Google Accounts', url: 'https://accounts.google.com/v3/signin',
          elements: [{ index: 0, role: 'textbox', name: 'Email or phone', value: '' }],
        }),
        interstitial: 'login',
        expectedUrl: 'https://accounts.google.com/v3/signin',
        resultPattern: /Reached a sign-in page at https:\/\/accounts\.google\.com\/v3\/signin in the internal browser instead; nothing was clicked or changed/u,
        notePattern: /Reached a sign-in page at https:\/\/accounts\.google\.com\/v3\/signin in the internal browser instead, so completion could not be verified; nothing was clicked or changed/u,
      },
      {
        name: 'error',
        snapshot: (tabId) => ({
          tabId, snapshotId: randomUUID(), title: '404 Not Found', url: 'https://www.youtube.com/missing',
          elements: [{ index: 0, role: 'heading', name: 'Page Not Found', value: '' }],
        }),
        interstitial: 'error',
        expectedUrl: 'https://www.youtube.com/missing',
        resultPattern: /Reached an error page at https:\/\/www\.youtube\.com\/missing in the internal browser instead; nothing was clicked or changed/u,
        notePattern: /Reached an error page at https:\/\/www\.youtube\.com\/missing in the internal browser instead, so completion could not be verified; nothing was clicked or changed/u,
      },
      {
        name: 'empty',
        snapshot: (tabId) => ({
          tabId, snapshotId: randomUUID(), title: 'YouTube', url: 'https://www.youtube.com/',
          elements: [],
        }),
        expectedUrl: 'https://www.youtube.com/',
        resultPattern: /Opened https:\/\/www\.youtube\.com\/ in the internal browser, but the page looked empty or was still loading; nothing was clicked or changed/u,
        notePattern: /Opened the page in the internal browser \(observed https:\/\/www\.youtube\.com\/\), but completion could not be verified; nothing was clicked or changed/u,
      },
      {
        name: 'cross-host redirect',
        snapshot: (tabId) => ({
          tabId, snapshotId: randomUUID(), title: 'Landing', url: 'https://other.example/landing',
          elements: [{ index: 0, role: 'link', name: 'Continue', value: '' }],
        }),
        expectedUrl: 'https://other.example/landing',
        resultPattern: /Opened https:\/\/www\.youtube\.com\/ in the internal browser, but it showed https:\/\/other\.example\/landing instead; nothing was clicked or changed/u,
        notePattern: /Opened the page in the internal browser \(observed https:\/\/other\.example\/landing\), but completion could not be verified; nothing was clicked or changed/u,
      },
      {
        name: 'empty cross-host redirect',
        snapshot: (tabId) => ({
          tabId, snapshotId: randomUUID(), title: '', url: 'https://other.example/blank',
          elements: [],
        }),
        expectedUrl: 'https://other.example/blank',
        resultPattern: /Opened https:\/\/www\.youtube\.com\/ in the internal browser, but it showed https:\/\/other\.example\/blank instead; nothing was clicked or changed/u,
        notePattern: /Opened the page in the internal browser \(observed https:\/\/other\.example\/blank\), but completion could not be verified; nothing was clicked or changed/u,
      },
    ];

    for (const [index, item] of cases.entries()) {
      const { panel, chrome, decide, request, rows, activityEvents, decision } = fixture({
        inspect: (op) => item.snapshot(op.tabId),
      });
      const action = await chat(request(), decision('open_web_youtube'), 'Open https://www.youtube.com/', `9320-${index}`);
      expect(action, item.name).toMatchObject({
        tool: 'browser_do',
        outcome: 'ok',
        result: {
          status: 'unverified',
          acted: false,
          navigated: true,
          ...(item.interstitial ? { interstitial: item.interstitial } : {}),
          observed: expect.objectContaining({ url: item.expectedUrl }),
          result: expect.stringMatching(item.resultPattern),
        },
      });
      expect(panel.mock.calls.map(([, op]) => op.kind), item.name).toEqual(['open', 'inspect']);
      expect(decide, item.name).not.toHaveBeenCalled();
      expect(chrome, item.name).not.toHaveBeenCalled();
      expect(rows, item.name).toEqual([expect.objectContaining({
        tool: 'browser_do',
        arguments: { redacted: true },
        result: { redacted: true, status: 'opened_unverified' },
        outcome: 'ok',
      })]);
      expect(activityEvents, item.name).toContainEqual(expect.objectContaining({
        type: 'tool-call-finished',
        toolName: 'browser_do',
        outcome: 'ok',
        status: 'opened_unverified',
      }));
      expect(reflexTurnNote(action), item.name).toMatch(item.notePattern);
    }

    // Voice fast path also stops on an interstitial without invoking the planner or clicking.
    const voice = fixture({
      inspect: (op) => ({
        tabId: op.tabId, snapshotId: randomUUID(), title: 'Before you continue', url: 'https://consent.youtube.com/m',
        elements: [{ index: 0, role: 'button', name: 'Accept all', value: '' }],
      }),
    });
    const voiceOutcome = await startWindowsVoiceFastPath(voice.request('/voice/relay'), voice.decision('open_web_youtube'),
      'Open https://www.youtube.com/', '9321', desktop, new AbortController().signal);
    expect(voice.panel.mock.calls.map(([, op]) => op.kind)).toEqual(['open', 'inspect']);
    expect(voice.decide).not.toHaveBeenCalled();
    expect(voice.rows).toEqual([expect.objectContaining({ result: { redacted: true, status: 'opened_unverified' }, outcome: 'ok' })]);
    expect(voice.activityEvents).toContainEqual(expect.objectContaining({
      type: 'tool-call-finished', source: 'voice', toolName: 'browser_do', outcome: 'ok', status: 'opened_unverified',
    }));
    expect(voiceOutcome).toEqual({
      reply: 'Opened YouTube, showing a consent page.',
      terminalStatus: 'unverified',
      answerNote: expect.stringMatching(/^\[Dan's previous message in this conversation was answered by the fast decision path without you/u),
    });
  });


  it('stops intrinsically after open and read on any unshared Windows fast-path call even when the goal fails isNavigationOnlyGoal, while preserving shared-tab and PI calls', async () => {
    const encodedDrUrl = new URL('https://www.dr.dk/nyheder/indland/kæmpe-køer-på-motorvejen-efter-ulykke-ved-køge-bugt-politiet-efterlyser-vidner-til-uheldet-på-e45').href;
    expect(`Open ${encodedDrUrl}`.length).toBeGreaterThan(160);
    const edgeCases = [
      { name: 'percent-encoded >160 goal', goal: `Open ${encodedDrUrl}`, url: encodedDrUrl, observedUrl: encodedDrUrl },
      { name: 'normalized trailing ?', goal: 'Open https://www.youtube.com/?', url: 'https://www.youtube.com/?', observedUrl: 'https://www.youtube.com/' },
      { name: 'compound goal under fast-path authority', goal: 'Open https://www.youtube.com/ and click Sign in', url: 'https://www.youtube.com/', observedUrl: 'https://www.youtube.com/' },
    ];
    for (const edge of edgeCases) {
      const { panel, chrome, decide, request } = fixture({
        inspect: (op) => ({
          tabId: op.tabId, snapshotId: randomUUID(), title: 'Loaded Page', url: edge.url,
          elements: [{ index: 0, role: 'link', name: 'Home', value: '' }],
        }),
      });
      const req = request();
      const browserDo = req.server.jarvisTools.get('browser_do')!;
      const result = await windowsTurn.run(desktop, () =>
        runFastPathToolCall(req, () => browserDo.execute({ goal: edge.goal, url: edge.url }, req, new AbortController().signal)));
      expect(result, edge.name).toMatchObject({
        status: 'unverified',
        acted: false,
        navigated: true,
        observed: expect.objectContaining({ url: edge.observedUrl }),
        result: expect.stringMatching(/stopped before any other steps; nothing was clicked or changed/u),
      });
      expect(panel.mock.calls.map(([, op]) => op.kind), edge.name).toEqual(['open', 'inspect']);
      expect(decide, edge.name).not.toHaveBeenCalled();
      expect(chrome, edge.name).not.toHaveBeenCalled();
      expect(req.log.warn, edge.name).toHaveBeenCalledWith(
        { reason: 'fast_path_stopped', surface: 'internal_browser' },
        'browser_do.opened_unverified',
      );
    }

    // Shared-tab fast-path calls still run the planner/action loop on the shared tab.
    const sharedTabId = 'web-' + randomUUID();
    const sharedGrant = randomUUID();
    const shared = fixture();
    const sharedReq = shared.request('/chat', { id: sharedTabId, grant: sharedGrant });
    const sharedBrowserDo = sharedReq.server.jarvisTools.get('browser_do')!;
    await windowsTurn.run({ ...desktop, surface: 'browser', tabId: sharedTabId }, () =>
      runFastPathToolCall(sharedReq, () => sharedBrowserDo.execute(
        { goal: 'Click Home on the shared page' }, sharedReq, new AbortController().signal)));
    expect(shared.decide).toHaveBeenCalledTimes(1);

    // A fast-path call that opens an address in the shared tab stops after open and read as well, whatever its goal.
    const sharedOpen = fixture({ inspect: (op) => page(op.tabId, 'https://other.example/landing') });
    const sharedOpenReq = sharedOpen.request('/chat', { id: sharedTabId, grant: sharedGrant });
    await expect(windowsTurn.run({ ...desktop, surface: 'browser', tabId: sharedTabId }, () =>
      runFastPathToolCall(sharedOpenReq, () => sharedOpenReq.server.jarvisTools.get('browser_do')!.execute(
        { goal: 'Open https://www.youtube.com/ and click Sign in', url: 'https://www.youtube.com/' }, sharedOpenReq, new AbortController().signal))))
      .resolves.toMatchObject({ status: 'unverified', acted: false, navigated: true });
    expect(sharedOpen.panel.mock.calls.map(([, op]) => op.kind)).toEqual(['open', 'inspect']);
    expect(sharedOpen.decide).not.toHaveBeenCalled();

    // Standard PI (non-fast-path) calls on an unshared Windows tab still run the planner when the goal is not navigation-only.
    const pi = fixture();
    const piReq = pi.request();
    const piBrowserDo = piReq.server.jarvisTools.get('browser_do')!;
    await windowsTurn.run(desktop, () =>
      piBrowserDo.execute({ goal: 'Open https://www.youtube.com/ and click Home', url: 'https://www.youtube.com/' }, piReq, new AbortController().signal));
    expect(pi.decide).toHaveBeenCalledTimes(1);
  });
});

describe('the real Windows Chat turn for a web destination', () => {
  const config = loadConfig({ STATIC_WEB_APP_ORIGIN: 'https://fixture.azurestaticapps.net' });
  const apps: Array<ReturnType<typeof buildApp>> = [];
  let chatSessions = 0;
  let chatMessageIds = 0;
  afterEach(async () => { await Promise.all(apps.splice(0).map((app) => app.close())); });

  /**
   * Chat turns through the real route, reflex, browser_do and workspace broker. Only Decision, PI and the Windows app are
   * stand-ins: the app answers each browser frame with a receipt, as the real client does over its receipt route. With
   * `holdOpen` the open's receipt waits for `releaseOpen`, so a test can steer while the fast path runs.
   */
  async function windowsChatApp(options: {
    wholeRequest?: boolean;
    holdOpen?: boolean;
    classify?: ReflexClassifier['classify'];
    workspaceAck?: boolean;
    openFailure?: 'refused' | 'unverified' | 'failed';
    callControlWindows?: boolean | ((input: ConversationAgentInput) => boolean);
    /** PI's browser tool calls in its first round, made through the same tool door; `pageUrl` is the page their snapshots report. */
    piBrowserCall?: { tool: 'browser_do' | 'browser_do_shared'; goals: string[]; pageUrl?: string };
    decide?: (input: { goal: string; previousActions: readonly unknown[] }) =>
      Promise<{ operation: 'done' | 'scroll_stop' | 'scroll_continuous_down'; confidence: number }>;
    /** Hold PI's first round until `releaseRound`, so a test can steer while a lookup is still working. */
    holdFirstRound?: boolean;
    /** What PI answers in each round (1-based); the default is "PI answered.". */
    piReply?: (input: ConversationAgentInput, round: number) => string;
    /** What the Windows app adds to its confirmed scroll-stop receipt, such as the passage the page came to rest at. A function gets the stop frame, so a receipt can name the tab and stop the way the app does. */
    stopReceipt?: Record<string, unknown> | ((frame: { id: string; tabId: string }) => Record<string, unknown>);
    conversation?: ConversationModuleOptions;
  } = {}) {
    const owner = config.auth.ownerObjectId;
    const piAuth = createPiAuth(config.auth.tenantId, 'B'.repeat(43));
    const order: string[] = [];
    const logs: Array<Record<string, unknown>> = [];
    const workspaceCommandsSent: Array<Record<string, unknown>> = [];
    const controlResults: Array<Record<string, unknown>> = [];
    const messages: Array<{ id: string; sessionId: string; role: 'dan' | 'jarvis'; text: string; model: string | null; at: Date; replyToTurnId?: string }> = [];
    const store = {
      getSession: async (id: string) => ({ id, channel: 'chat', language: 'en', startedAt: new Date(), endedAt: null }),
      addMessage: async (input: { sessionId: string; role: 'dan' | 'jarvis'; text: string; model: string | null; replyToTurnId?: string }) => {
        const message = { id: String(100_000 + (chatMessageIds += 1)), sessionId: input.sessionId, role: input.role, text: input.text,
          model: input.model, at: new Date(), ...(input.replyToTurnId ? { replyToTurnId: input.replyToTurnId } : {}) };
        messages.push(message);
        return message;
      },
      getHistory: async () => ({ messages }),
      getDanMessagesAfter: async () => [],
      readRecentUserMessages: async () => [],
    } as unknown as ConversationStore;
    const piInputs: ConversationAgentInput[] = [];
    let releaseRound = () => {};
    const roundGate = new Promise<void>((resolve) => { releaseRound = resolve; });
    let roundStarted = () => {};
    const firstRoundStarted = new Promise<void>((resolve) => { roundStarted = resolve; });
    const piAgent: ConversationAgent = {
      async *stream(input) {
        order.push('pi');
        piInputs.push(input);
        if (piInputs.length === 1) {
          roundStarted();
          if (options.holdFirstRound) await roundGate;
        }
        const shouldControl = typeof options.callControlWindows === 'function'
          ? options.callControlWindows(input)
          : options.callControlWindows === true;
        if (shouldControl) {
          const response = await app.inject({
            method: 'POST',
            url: '/tools/control_windows',
            headers: {
              authorization: `Bearer ${piAuth.dispatch.token}`,
              'x-jarvis-message-id': input.messageId,
              'x-jarvis-pi': 'turn',
              'content-type': 'application/json',
            },
            payload: { request: input.text },
          });
          const body = response.json() as Record<string, unknown>;
          controlResults.push(body);
          const result = body.result as Record<string, unknown> | undefined;
          const reply = typeof result?.message === 'string'
            ? result.message
            : typeof body.error === 'string'
              ? body.error
              : 'PI answered.';
          yield reply;
          return;
        }
        if (options.piBrowserCall && piInputs.length === 1) {
          for (const goal of options.piBrowserCall.goals) {
            const response = await app.inject({
              method: 'POST',
              url: `/tools/${options.piBrowserCall.tool}`,
              headers: {
                authorization: `Bearer ${piAuth.dispatch.token}`,
                'x-jarvis-message-id': input.messageId,
                'x-jarvis-pi': 'turn',
                'content-type': 'application/json',
              },
              payload: { goal },
            });
            controlResults.push(response.json() as Record<string, unknown>);
          }
        }
        yield options.piReply?.(input, piInputs.length) ?? 'PI answered.';
      },
    };
    const reflexClassifier: ReflexClassifier = {
      classify: async (text, targets, signal, context) => {
        order.push('decision');
        if (options.classify) return options.classify(text, targets, signal, context);
        return { addressed: true, intent: 'action', confidence: 0.95, needsConfirmation: false, wholeRequest: options.wholeRequest ?? true,
          target: targets.find(({ choice }) => choice === 'open_web_youtube') ?? null };
      },
    };
    const decide = vi.fn(options.decide ?? (async () => ({ operation: 'done' as const, confidence: 1 })));
    const browserAgent = createBrowserAgent({ decide }, { generateText: async () => null, verifyCompletion: async () => ({ status: 'complete' as const }) });
    const rows: unknown[] = [];
    const logger = createLogger({ ...config, logLevel: 'info' } as typeof config, undefined, new Writable({
      write(chunk: Buffer, _encoding, done) {
        for (const line of chunk.toString().split('\n').filter(Boolean)) logs.push(JSON.parse(line) as Record<string, unknown>);
        done();
      },
    }));
    const app = buildApp(config, logger, {
      modules: [
        coreModule,
        createConversationModule(undefined, options.conversation),
        createBrowserAgentModule(browserAgent),
      ],
      auth: async () => ({ objectId: owner, tenantId: config.auth.tenantId, displayName: 'Owner' }),
      conversationStore: store, piAgent, reflexClassifier, piAuth,
      toolCallStore: { record: async (row: unknown) => { rows.push(row); } } as unknown as ToolCallStore,
    });
    apps.push(app);
    // Boot the app before any turn starts, so a turn's first frame is not timed against plugin startup.
    await app.ready();
    const broker = app.workspaceCommands;
    const lease = randomUUID();
    const tabId = 'web-' + randomUUID();
    const grant = randomUUID();
    // The app applies each workspace command (the browser progress view) and acknowledges it, as the real client does.
    const connection: { sessionId: string } = broker.connect(owner, (event, data) => {
      if (event === 'workspace-command' && 'command' in data) {
        workspaceCommandsSent.push(data.command as unknown as Record<string, unknown>);
        setImmediate(() => broker.acknowledge(owner, connection.sessionId, data.command.commandId, options.workspaceAck ?? true));
      }
      return true;
    }, false, lease);
    broker.updateSnapshot(owner, connection.sessionId, {
      device: { kind: 'desktop' }, windows: [{ viewId: tabId, title: 'Start' }], contextPanelOpen: false,
    } as WorkspaceSnapshot, lease);
    const frames: WindowsBrowserFrame[] = [];
    let releaseOpen = () => {};
    const openReleased = options.holdOpen ? new Promise<void>((resolve) => { releaseOpen = resolve; }) : Promise.resolve();
    const disconnectBrowser = broker.windowsBrowser.connect(owner, connection.sessionId, (frame) => {
      if (frame.kind === 'cancel') return true;
      frames.push(frame);
      order.push(frame.kind);
      if (frame.kind === 'open' && options.openFailure === 'failed') return false;
      void (frame.kind === 'open' ? openReleased : Promise.resolve()).then(() => setImmediate(() => {
        if (frame.kind === 'open' && options.openFailure) {
          broker.windowsBrowser.receipt(owner, connection.sessionId, frame.id, frame.tabId, false,
            { reason: options.openFailure === 'refused' ? 'tab_limit' : 'unavailable' });
          return;
        }
        broker.windowsBrowser.receipt(owner, connection.sessionId, frame.id, frame.tabId, true,
          frame.kind === 'open' ? { tabId: frame.tabId }
            : frame.kind === 'act' && frame.input.mode === 'stop' && options.stopReceipt
              ? { acted: true, action: 'scroll', scrollState: 'stopped', ...(typeof options.stopReceipt === 'function' ? options.stopReceipt(frame) : options.stopReceipt) }
              : frame.kind === 'act' && frame.input.mode === 'continuous'
                ? { acted: true, action: 'scroll', scrollState: 'running' }
                : { tabId: frame.tabId, snapshotId: randomUUID(), title: 'YouTube',
                  ...(options.piBrowserCall ? { supportsContinuousScroll: true } : {}),
                  url: options.piBrowserCall?.pageUrl ?? 'https://www.youtube.com/', elements: [options.piBrowserCall
                    ? { index: 0, role: 'scroll area', name: 'Page', value: 'more below' }
                    : { index: 0, role: 'link', name: 'Home', value: '' }] });
      }));
      return true;
    });
    const headers = { authorization: 'Bearer a.b.c', 'content-type': 'application/json' };
    // Each app gets its own Chat session, as real sessions are distinct.
    const session = String(700 + (chatSessions += 1));
    const turn = async (text: string, turnOptions: { shared?: boolean; sessionId?: string; extra?: Record<string, unknown> } = {}) => {
      const response = await app.inject({
        method: 'POST', url: `/conversation/sessions/${turnOptions.sessionId ?? session}/turns`, headers,
        payload: {
          text,
          windowsOrigin: turnOptions.shared
            ? { sessionId: connection.sessionId, surface: 'browser', tabId }
            : { sessionId: connection.sessionId, surface: 'desktop' },
          ...(turnOptions.shared ? { sharedScreenContext: { screenDescription: 'The owner shared the tab.', windowsTab: { id: tabId, grant } } } : {}),
          ...turnOptions.extra,
        },
      });
      // A non-stream answer (rate limit, auth, server error) must fail with its status instead of a parser TypeError.
      if (response.statusCode !== 200) throw new Error(`Chat turn answered ${response.statusCode}: ${response.body.slice(0, 200)}`);
      return response.body.split('\n\n').filter(Boolean).map((frame) => ({
        name: /^event: (.*)$/mu.exec(frame)![1]!, data: JSON.parse(/^data: (.*)$/mu.exec(frame)![1]!) as Record<string, unknown>,
      }));
    };
    const steer = (text: string) => app.inject({ method: 'POST', url: `/conversation/sessions/${session}/steer`, headers, payload: { text } });
    return { turn, steer, releaseOpen: () => releaseOpen(), releaseRound, firstRoundStarted, messages, order, frames, piInputs, controlResults, rows, logs, decide, tabId, grant, workspaceCommandsSent, broker, connection, lease, owner, app, session, disconnectBrowser };
  }

  async function windowsChat(text: string, options: { shared: boolean; wholeRequest: boolean; callControlWindows?: boolean }) {
    const chat = await windowsChatApp({ wholeRequest: options.wholeRequest, callControlWindows: options.callControlWindows });
    return { ...chat, events: await chat.turn(text, { shared: options.shared }) };
  }

  it('opens YouTube via explicit PI control_windows on a bound Windows Chat turn, with and without a shared tab', async () => {
    for (const shared of [false, true]) {
      const turn = await windowsChat('Open YouTube', { shared, wholeRequest: true, callControlWindows: true });
      const label = shared ? 'shared tab' : 'no shared tab';
      // Chat goes straight to PI first; PI explicitly invokes control_windows -> Decision -> native open + inspect once.
      expect(turn.order, label).toEqual(['pi', 'decision', 'open', 'inspect']);
      expect(turn.piInputs, label).toHaveLength(1);
      expect(turn.decide, label).not.toHaveBeenCalled();
      expect(turn.frames.map(({ kind, tabId, ...rest }) => ({ kind, tabId,
        ...('url' in rest ? { url: rest.url, create: rest.create } : {}), grant: rest.grant })), label).toEqual([
        // Without a share, the tab the app lists as last selected is reused, unshared (#2553); with one, it is the shared tab.
        { kind: 'open', tabId: turn.tabId, url: 'https://www.youtube.com/', create: false, grant: shared ? turn.grant : undefined },
        { kind: 'inspect', tabId: turn.tabId, grant: shared ? turn.grant : undefined },
      ]);
      expect(turn.controlResults, label).toEqual([
        expect.objectContaining({
          outcome: 'ok',
          result: expect.objectContaining({ ok: true, status: 'completed', dispatched: true, message: 'Opened YouTube.' }),
        }),
      ]);
      expect(turn.events.find(({ name }) => name === 'delta')?.data, label).toEqual({ text: 'Opened YouTube.' });
      expect(turn.messages.map(({ role, text, replyToTurnId }) => ({ role, text, replyToTurnId })), label).toEqual([
        { role: 'dan', text: 'Open YouTube', replyToTurnId: undefined },
        { role: 'jarvis', text: 'Opened YouTube.', replyToTurnId: turn.messages[0]!.id },
      ]);
      const decision = turn.logs.find(({ msg }) => msg === 'reflex.decision');
      expect(decision, label).toMatchObject({ source: 'chat', executed: true, replyReady: true,
        decisionMs: expect.any(Number), actionMs: expect.any(Number) });
      expect(turn.logs.find(({ msg }) => msg === 'browser_do.fast_open'), label).toMatchObject({
        surface: shared ? 'shared_internal_browser' : 'internal_browser', openMs: expect.any(Number), readMs: expect.any(Number) });
      expect(JSON.stringify(turn.logs).toLowerCase(), label).not.toContain('youtube');
    }
  });

  it('opens an explicit new tab from a shared tab as a fresh unshared tab of the same app, never touching the shared one (#2553)', async () => {
    const turn = await windowsChatApp({
      callControlWindows: true,
      classify: async (_text, targets) => ({
        addressed: true, intent: 'action', confidence: 0.95, needsConfirmation: false, wholeRequest: true,
        target: targets.find(({ choice }) => choice === 'open_web_youtube_new_tab') ?? null,
      }),
    });
    const events = await turn.turn('Open YouTube in a new tab', { shared: true });
    expect(turn.order).toEqual(['pi', 'decision', 'open', 'inspect']);
    expect(turn.piInputs).toHaveLength(1);
    expect(turn.decide).not.toHaveBeenCalled();
    const fresh = turn.frames[0]!.tabId;
    expect(fresh).not.toBe(turn.tabId);
    expect(turn.frames).toEqual([
      expect.objectContaining({ kind: 'open', tabId: fresh, url: 'https://www.youtube.com/', create: true }),
      expect.objectContaining({ kind: 'inspect', tabId: fresh }),
    ]);
    expect(turn.frames.every(({ grant }) => grant === undefined)).toBe(true);
    expect(events.find(({ name }) => name === 'delta')?.data).toEqual({ text: 'Opened YouTube in a new tab.' });
    // Each frame is logged by its fixed kind and outcome only.
    expect(turn.logs.filter(({ msg }) => msg === 'windows_browser.operation').map(({ kind, outcome }) => [kind, outcome]))
      .toEqual([['open', 'ok'], ['inspect', 'ok']]);
    expect(JSON.stringify(turn.logs)).not.toContain(turn.grant);
    expect(JSON.stringify(turn.logs)).not.toContain(fresh);
  });

  it('routes ordinary Chat directly to PI with zero Decision calls, and declines partial requests cleanly if control_windows is invoked', async () => {
    // Ordinary non-command Chat turn never calls Decision at all.
    const nonCommand = await windowsChatApp({ callControlWindows: false });
    await nonCommand.turn('What is YouTube?');
    expect(nonCommand.order).toEqual(['pi']);
    expect(nonCommand.frames).toEqual([]);
    expect(nonCommand.piInputs).toHaveLength(1);
    expect(nonCommand.piInputs[0]?.fastPathNote).toBeUndefined();
    expect(nonCommand.messages.at(-1)?.text).toBe('PI answered.');
    expect(nonCommand.logs.find(({ msg }) => msg === 'reflex.decision')).toBeUndefined();
    // If PI calls control_windows on a request Decision marks wholeRequest false, control_windows executes nothing and returns not_attempted.
    const declined = await windowsChat('Open YouTube and summarize the top videos', { shared: false, wholeRequest: false, callControlWindows: true });
    expect(declined.order).toEqual(['pi', 'decision']);
    expect(declined.frames).toEqual([]);
    expect(declined.piInputs).toHaveLength(1);
    expect(declined.controlResults).toEqual([
      expect.objectContaining({
        outcome: 'ok',
        result: expect.objectContaining({ ok: false, status: 'not_attempted', reason: 'no_matching_action', dispatched: false }),
      }),
    ]);
    expect(declined.logs.find(({ msg }) => msg === 'reflex.decision')).toMatchObject({ executed: false, reason: 'partial_request' });
  });

  it('proves Chat dispatch counts across all control_windows terminal statuses and zero-Decision PI pass-throughs', async () => {
    let scripted: ((targets: Parameters<ReflexClassifier['classify']>[1]) => ReturnType<ReflexClassifier['classify']>) | undefined;
    let invokeControl = true;
    const chat = await windowsChatApp({
      callControlWindows: () => invokeControl,
      classify: async (_text, targets) => scripted!(targets),
    });
    // Seed a live workspace snapshot with navigation + visible control so workspace commands are offered.
    chat.broker.updateSnapshot(chat.owner, chat.connection.sessionId, {
      device: { kind: 'desktop' },
      windows: [{ viewId: chat.tabId, title: 'Start' }],
      contextPanelOpen: false,
      controlContext: { revision: 'r-chat-1', surface: 'notes', targets: [{ ref: 'note-1', label: 'Note · Weekly plan', actions: ['open'] }], recent: [] },
    } as WorkspaceSnapshot, chat.lease);

    // 1. Executed Windows navigation via control_windows -> PI=1, Decision=1, workspace_command=1, completed.
    scripted = async (targets) => ({
      addressed: true, intent: 'action', confidence: 0.96, needsConfirmation: false, wholeRequest: true,
      target: targets.find(({ arguments: a }) => a.operation === 'navigate' && a.page === 'notes') ?? null,
    });
    const navEvents = await chat.turn('Go to Notes');
    expect(navEvents.find(({ name }) => name === 'delta')?.data).toEqual({ text: 'Opened Notes.' });
    expect(chat.piInputs).toHaveLength(1);
    expect(chat.workspaceCommandsSent).toHaveLength(1);

    // 2. Executed visible control via control_windows -> PI+1, Decision+1, workspace_command+1, completed.
    scripted = async (targets) => ({
      addressed: true, intent: 'action', confidence: 0.96, needsConfirmation: false, wholeRequest: true,
      target: targets.find(({ arguments: a }) => a.operation === 'control' && a.ref === 'note-1') ?? null,
    });
    const ctrlEvents = await chat.turn('Open Weekly plan');
    expect(ctrlEvents.find(({ name }) => name === 'delta')?.data).toEqual({ text: 'Opened Note · Weekly plan.' });
    expect(chat.piInputs).toHaveLength(2);
    expect(chat.workspaceCommandsSent).toHaveLength(2);

    // 3. Terminal no-exec statuses (missing -> not_found, ambiguous -> needs_clarification, unsupported, confirmation-required -> refused, low-confidence -> needs_clarification) -> 0 dispatches.
    const beforeFrames = chat.frames.length;
    const beforeWorkspace = chat.workspaceCommandsSent.length;
    const noExecChecks: Array<[string, Parameters<ReflexClassifier['classify']>[1] extends infer T ? (targets: T) => ReturnType<ReflexClassifier['classify']> : never, string, string | undefined]> = [
      ['missing', async () => ({ addressed: true, intent: 'action', confidence: 0.95, needsConfirmation: false, wholeRequest: true, target: null, terminalCommand: 'missing' }), 'not_found', 'missing'],
      ['ambiguous', async () => ({ addressed: true, intent: 'action', confidence: 0.95, needsConfirmation: false, wholeRequest: true, target: null, terminalCommand: 'ambiguous' }), 'needs_clarification', 'ambiguous'],
      ['unsupported', async () => ({ addressed: true, intent: 'action', confidence: 0.95, needsConfirmation: false, wholeRequest: true, target: null, terminalCommand: 'unsupported' }), 'unsupported', undefined],
      ['confirmation-refused', async (targets) => ({ addressed: true, intent: 'action', confidence: 0.95, needsConfirmation: true, wholeRequest: true, target: targets.find(({ choice }) => choice === 'open_web_youtube') ?? null }), 'refused', undefined],
      ['low-confidence-ambiguous', async (targets) => ({ addressed: true, intent: 'action', confidence: 0.5, needsConfirmation: false, wholeRequest: true, target: targets.find(({ choice }) => choice === 'open_web_youtube') ?? null }), 'needs_clarification', 'ambiguous'],
    ];
    for (const [label, fn, expectedStatus, expectedReason] of noExecChecks) {
      scripted = fn;
      await chat.turn(`Terminal ${label}`);
      expect(chat.controlResults.at(-1), label).toMatchObject({
        outcome: 'ok',
        result: expect.objectContaining({
          ok: false,
          status: expectedStatus,
          ...(expectedReason ? { reason: expectedReason } : {}),
          dispatched: false,
        }),
      });
    }
    expect(chat.frames).toHaveLength(beforeFrames);
    expect(chat.workspaceCommandsSent).toHaveLength(beforeWorkspace);

    // 4. Executed browser open refusal, unverified receipt & delivery failure -> honest terminal status, 1 attempt.
    for (const [openFailure, expectedOutcome] of [['refused', 'ok'], ['unverified', 'error'], ['failed', 'error']] as const) {
      const failChat = await windowsChatApp({ openFailure, callControlWindows: true });
      await failChat.turn('Open YouTube');
      expect(failChat.frames.filter(({ kind }) => kind === 'open'), openFailure).toHaveLength(1);
      expect(failChat.piInputs, openFailure).toHaveLength(1);
      expect(failChat.controlResults.at(-1), openFailure).toMatchObject({ outcome: expectedOutcome });
      if (openFailure === 'refused') {
        expect(failChat.controlResults.at(-1)).toMatchObject({ result: expect.objectContaining({ ok: false, status: 'refused' }) });
      }
    }

    // 5. Normal non-command goes straight to PI with 0 Decision calls and 0 tool dispatches.
    const decisionCountBeforeOrdinary = chat.order.filter((x) => x === 'decision').length;
    invokeControl = false;
    await chat.turn('What is on my schedule?');
    expect(chat.order.filter((x) => x === 'decision')).toHaveLength(decisionCountBeforeOrdinary);
    expect(chat.frames).toHaveLength(beforeFrames);
    expect(chat.workspaceCommandsSent).toHaveLength(beforeWorkspace);
  });

  it('leaves a turn with a picture Dan chose to PI whole, with zero Decision calls and without opening anything', async () => {
    const chat = await windowsChatApp({ callControlWindows: false });
    await chat.turn('Open YouTube', { extra: { screenContext: 'A shared picture of a playlist.' } });
    expect(chat.order).toEqual(['pi']);
    expect(chat.frames).toEqual([]);
    expect(chat.piInputs).toHaveLength(1);
  });

  it('processes steering cleanly while PI runs control_windows without duplicating the open', async () => {
    const chat = await windowsChatApp({
      holdOpen: true,
      callControlWindows: (input) => input.text === 'Open YouTube',
    });
    const pending = chat.turn('Open YouTube');
    try {
      await vi.waitFor(() => expect(chat.frames).toHaveLength(1));
      expect((await chat.steer('and search for jazz')).statusCode).toBe(202);
      chat.releaseOpen();
      await pending;
    } finally {
      // A failed step must not leave the held open or the turn running past the test.
      chat.releaseOpen();
      await pending.then(() => undefined, () => undefined);
    }
    // The open ran once inside PI's explicit control_windows call; steering delivers the follow-up to PI with zero duplicate open.
    expect(chat.order).toEqual(['pi', 'decision', 'open', 'inspect', 'pi']);
    expect(chat.frames.filter(({ kind }) => kind === 'open')).toHaveLength(1);
    expect(chat.piInputs.map(({ text }) => text)).toEqual(['Open YouTube', 'and search for jazz']);
    expect(chat.logs.find(({ msg }) => msg === 'reflex.decision')).toMatchObject({ executed: true, replyReady: true });
  });

  it('tells the next PI turn of the same session, once, when a /steer fast-path stop answered without PI', async () => {
    const chat = await windowsChatApp({
      callControlWindows: false,
      classify: async (_text, targets) => ({
        addressed: true, intent: 'action', confidence: 0.96, needsConfirmation: false, wholeRequest: true,
        target: targets.find(({ choice }) => choice === 'browser_shared_scroll_stop') ?? null,
      }),
    });
    const origin: WindowsTurnOrigin = { ownerId: chat.owner, clientId: chat.lease, surface: 'browser', tabId: chat.tabId, grant: chat.grant };
    chat.broker.recordWindowsBrowserSnapshot(origin, chat.tabId, {
      supportsContinuousScroll: true, snapshotId: 'snap-next-turn', url: 'https://www.youtube.com/',
    });
    chat.broker.recordWindowsBrowserScrollAct(origin, chat.tabId, {
      mode: 'continuous', direction: 'down', scrollState: 'running',
    });
    // Record a fast-path answer for this session (matching /steer active scroll stop), then verify only the matching session hears it once.
    const { rememberFastPathAnswer } = await import('./reflex.js');
    rememberFastPathAnswer(chat.owner, 'chat', String(700 + chatSessions),
      '[Dan\'s previous message in this conversation was answered by the fast decision path without you: Stopped scrolling.]');
    // Another session never hears of it.
    await chat.turn('Search for jazz there', { sessionId: '999' });
    await chat.turn('Search for jazz there');
    await chat.turn('Close it');
    expect(chat.order).toEqual(['pi', 'pi', 'pi']);
    expect(chat.piInputs.map(({ text }) => text)).toEqual(['Search for jazz there', 'Search for jazz there', 'Close it']);
    expect(chat.piInputs[0]?.fastPathNote).toBeUndefined();
    expect(chat.piInputs[1]?.fastPathNote).toContain('Stopped scrolling.');
    expect(chat.piInputs[2]?.fastPathNote).toBeUndefined();
  });

  describe('stopping a scroll with /steer while a calendar lookup keeps running', () => {
    const lookupAnswer = 'Yesterday\'s meeting was organized by Maja Hansen.';
    // What the Windows app's own stop witness reports on the receipt: how the page was loaded and the anchor at its top edge, with a digest of that anchor's text.
    const pageUrl = 'https://www.dr.dk/';
    const digest = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
    const passage = { load: '1735689600000.5', anchor: { id: 'p120' }, digest };

    /** `passage` is what the app adds to `stoppedPassage`; the app also names the tab, the motion and the stop, as it does on the wire. Leave it out for an app that sent nothing. */
    async function scrollingLookupChat(options: { passage?: Record<string, unknown>; stopReceipt?: Record<string, unknown>; conversation?: ConversationModuleOptions; classify?: ReflexClassifier['classify']; callControlWindows?: boolean; piBrowserCall?: { tool: 'browser_do' | 'browser_do_shared'; goals: string[] } } = {}) {
      let startedMotion = '';
      const chat = await windowsChatApp({
        callControlWindows: options.callControlWindows ?? false, holdFirstRound: true,
        ...(options.piBrowserCall
          ? { piBrowserCall: { ...options.piBrowserCall, pageUrl }, decide: async () => ({ operation: 'scroll_stop' as const, confidence: 1 }) }
          : {}),
        stopReceipt: options.stopReceipt ?? (options.passage
          ? (frame) => ({ stoppedPassage: { tabId: frame.tabId, motionId: startedMotion, stopId: frame.id, ...options.passage } })
          : {}),
        ...(options.conversation ? { conversation: options.conversation } : {}),
        classify: options.classify ?? (async (text, targets) => ({
          addressed: true, intent: 'action', confidence: 0.96, needsConfirmation: false, wholeRequest: true,
          target: /^stop/iu.test(text) ? targets.find(({ choice }) => choice === 'browser_shared_scroll_stop') ?? null : null,
        })),
        piReply: (_input, round) => round === 1 ? lookupAnswer : 'Noted.',
      });
      const origin: WindowsTurnOrigin = { ownerId: chat.owner, clientId: chat.lease, surface: 'browser', tabId: chat.tabId, grant: chat.grant };
      chat.broker.recordWindowsBrowserSnapshot(origin, chat.tabId, { supportsContinuousScroll: true, snapshotId: 'snap-stop', url: pageUrl });
      // Start the motion the way browser_do does, so its id is the start command's own id and not an invented one.
      await chat.broker.requestWindowsBrowser(origin, {
        kind: 'act', tabId: chat.tabId,
        input: { tabId: chat.tabId, snapshotId: 'snap-stop', elementIndex: 0, action: 'scroll', direction: 'down', mode: 'continuous' },
      }, new AbortController().signal);
      const motionId = chat.frames.find((frame) => frame.kind === 'act')!.id;
      startedMotion = motionId;
      return Object.assign(chat, { motionId });
    }

    /** Dan asks a calendar question on Windows, stops the scrolling by typing while the lookup works, and the lookup then finishes. */
    async function stopWhileLookupRuns(chat: Awaited<ReturnType<typeof scrollingLookupChat>>) {
      const pending = chat.turn('Who organized yesterday\'s meeting?', { shared: true });
      try {
        await chat.firstRoundStarted;
        expect((await chat.steer('Stop scrolling')).statusCode).toBe(202);
        // The stop reached the page while PI was still working, and PI was not asked again.
        expect(chat.frames.filter(({ kind }) => kind === 'act')).toHaveLength(2);
        expect(chat.frames.at(-1)).toMatchObject({ kind: 'act', input: { mode: 'stop' } });
        expect(chat.piInputs).toHaveLength(1);
        chat.releaseRound();
        return await pending;
      } finally {
        chat.releaseRound();
        await pending.then(() => undefined, () => undefined);
      }
    }

    /** The shared tab's scroll ends and a newer one starts, after Dan asked for the first one to stop. */
    async function replaceScroll(chat: Awaited<ReturnType<typeof scrollingLookupChat>>) {
      chat.broker.windowsBrowser.scrollEnded(chat.owner, chat.connection.sessionId, chat.motionId, chat.tabId);
      await chat.broker.requestWindowsBrowser({ ownerId: chat.owner, clientId: chat.lease, surface: 'browser', tabId: chat.tabId, grant: chat.grant }, {
        kind: 'act', tabId: chat.tabId,
        input: { tabId: chat.tabId, snapshotId: 'snap-stop', elementIndex: 0, action: 'scroll', direction: 'down', mode: 'continuous' },
      }, new AbortController().signal);
    }
    const stopActs = (chat: Awaited<ReturnType<typeof scrollingLookupChat>>) =>
      chat.frames.filter((frame) => frame.kind === 'act' && frame.input.mode === 'stop');

    it.each(['steer', 'new turn'])('leaves a newer scroll running when a typed stop (%s) was for the one before', async (path) => {
      const chat: Awaited<ReturnType<typeof scrollingLookupChat>> = await scrollingLookupChat({
        classify: async (text, targets) => {
          const stop = /^stop/iu.test(text);
          if (stop) await replaceScroll(chat);
          return { addressed: true, intent: 'action', confidence: 0.96, needsConfirmation: false, wholeRequest: true,
            target: stop ? targets.find(({ choice }) => choice === 'browser_shared_scroll_stop') ?? null : null };
        },
      });
      if (path === 'new turn') {
        chat.releaseRound();
        await chat.turn('Stop scrolling', { shared: true });
      } else {
        const pending = chat.turn('Who organized yesterday\'s meeting?', { shared: true });
        try {
          await chat.firstRoundStarted;
          expect((await chat.steer('Stop scrolling')).statusCode).toBe(202);
        } finally {
          chat.releaseRound();
          await pending;
        }
      }
      expect(stopActs(chat)).toEqual([]);
      expect(chat.app.workContext.entries(chat.owner).filter(({ kind }) => kind === 'scroll_stop')).toEqual([]);
    });

    it('refuses PI\'s own control_windows stop once the scroll Dan asked about was replaced', async () => {
      let calls = 0;
      const chat = await scrollingLookupChat({
        callControlWindows: true,
        classify: async (_text, targets) => ({
          addressed: true, intent: 'action', confidence: 0.96, needsConfirmation: false, wholeRequest: true,
          // The turn-start check leaves the stop to PI; only PI's own call picks it.
          target: (calls += 1) === 1 ? null : targets.find(({ choice }) => choice === 'browser_shared_scroll_stop') ?? null,
        }),
      });
      const pending = chat.turn('Hold the page there', { shared: true });
      try {
        await chat.firstRoundStarted;
        await replaceScroll(chat);
      } finally {
        chat.releaseRound();
        await pending;
      }
      expect(calls).toBe(2);
      expect(stopActs(chat)).toEqual([]);
      expect(chat.controlResults).toEqual([expect.objectContaining({
        result: expect.objectContaining({ ok: false, message: expect.stringContaining('a newer one is running') }),
      })]);
    });

    it.each(['browser_do_shared', 'browser_do'] as const)('refuses PI\'s own %s stop once the scroll Dan asked about was replaced', async (tool) => {
      const chat = await scrollingLookupChat({ piBrowserCall: { tool, goals: ['stop scrolling'] } });
      const pending = chat.turn('Hold the page there', { shared: true });
      try {
        await chat.firstRoundStarted;
        await replaceScroll(chat);
      } finally {
        chat.releaseRound();
        await pending;
      }
      expect(stopActs(chat)).toEqual([]);
      expect(JSON.stringify(chat.controlResults)).toContain('a newer one is running');
    });

    it('lets PI stop a scroll it started itself in the same turn', async () => {
      const chat = await windowsChatApp({
        piBrowserCall: { tool: 'browser_do_shared', goals: ['scroll down slowly', 'stop scrolling'], pageUrl },
        decide: async ({ goal, previousActions }) => ({
          operation: goal.startsWith('stop') ? 'scroll_stop' : previousActions.length ? 'done' : 'scroll_continuous_down',
          confidence: 1,
        }),
      });
      chat.broker.recordWindowsBrowserSnapshot({ ownerId: chat.owner, clientId: chat.lease, surface: 'browser', tabId: chat.tabId, grant: chat.grant },
        chat.tabId, { supportsContinuousScroll: true, snapshotId: 'snap-stop', url: pageUrl });
      await chat.turn('Scroll down a moment, then hold it', { shared: true });
      expect(stopActs(chat)).toHaveLength(1);
    });

    it('lets the lookup finish, stores its answer, and records which motion and stop ended and which passage anchor the page said it rested at', async () => {
      const chat = await scrollingLookupChat({ passage });
      const events = await stopWhileLookupRuns(chat);
      expect(events.map(({ name }) => name)).toContain('continued');
      expect(events.find(({ name }) => name === 'continued')!.data).toMatchObject({ text: lookupAnswer });
      expect(events.at(-1)).toMatchObject({ name: 'done', data: { text: 'Stopped scrolling.' } });
      expect(chat.messages.filter(({ role }) => role === 'jarvis').map(({ text }) => text)).toEqual([lookupAnswer, 'Stopped scrolling.']);
      expect(chat.piInputs).toHaveLength(1);

      const [stop, reply] = chat.app.workContext.entries(chat.owner);
      const stopFrame = chat.frames.filter((frame) => frame.kind === 'act').at(-1)!;
      expect(stop).toMatchObject({
        kind: 'scroll_stop', channel: 'chat',
        // Session, motion and stop come from the broker, the page evidence from the app's receipt, and neither stands in for the other.
        motion: { workspaceSessionId: chat.connection.sessionId, tabId: chat.tabId, motionId: chat.motionId },
        stopId: stopFrame.id,
        evidence: { tabId: chat.tabId, load: passage.load, passage: { anchorId: 'p120', digest } },
      });
      // The page address and text stay in the Windows app; nothing about the page stands in for a document or a revision.
      expect(JSON.stringify(stop)).not.toContain('dr.dk');
      expect(stop).not.toHaveProperty('evidence.url');
      expect(stop).not.toHaveProperty('evidence.documentId');
      expect(reply).toMatchObject({ kind: 'reply', channel: 'chat', text: lookupAnswer, late: false });
      // The stop is its own, later message of the same request; the lookup answer stays tied to the message it answered.
      expect(stop!.chainId).toBe(reply!.revision);
      expect(BigInt(stop!.revision)).toBeGreaterThan(BigInt(reply!.revision));

      await chat.turn('Draft a note to the organizer about that passage');
      expect(chat.piInputs[1]?.fastPathNote).toContain('Fast path already stopped continuous scrolling');
      expect(chat.piInputs[1]?.fastPathNote).toContain('at the page\'s own anchor "p120"');
      expect(chat.piInputs[1]?.fastPathNote).toContain('the Windows app keeps the page address and text, and none is carried here');
      expect(chat.piInputs[1]?.fastPathNote).not.toContain('dr.dk');
    });

    it('pins the stop in view when each Chat message is stored, so a later stop is not taken for the one Dan asked about', async () => {
      const chat = await scrollingLookupChat({ passage });
      const noted = vi.spyOn(chat.app.workContext, 'noteRequest');
      const recorded = vi.spyOn(chat.app.workContext, 'recordScrollStop');
      await stopWhileLookupRuns(chat);
      const [root, steered] = chat.messages.filter(({ role }) => role === 'dan');
      expect(noted.mock.calls).toEqual([[chat.owner, root!.id, expect.anything()], [chat.owner, steered!.id, expect.anything()]]);
      // The steer is anchored before the stop its own message causes is recorded.
      expect(noted.mock.invocationCallOrder[1]).toBeLessThan(recorded.mock.invocationCallOrder[0]!);
      const earlier = chat.app.workContext.latestScrollStop(chat.owner)!;

      await chat.turn('Take that passage into my draft');
      const asked = chat.messages.filter(({ role }) => role === 'dan').at(-1)!;
      chat.app.workContext.recordScrollStop(chat.owner, {
        motion: { ...earlier.motion!, motionId: randomUUID(), tabId: 'web-another' }, stopId: randomUUID(),
      });
      expect(chat.app.workContext.stopForRequest(chat.owner, asked.id, { mayStopItself: false }))
        .toMatchObject({ kind: 'stop', entry: { stopId: earlier.stopId } });
      expect(chat.app.workContext.stopForRequest(chat.owner, asked.id, { mayStopItself: true })).toEqual({ kind: 'moved' });
    });

    it('still stops, and claims no passage, when the app sent no passage, one about another tab, motion or stop, or no anchor', async () => {
      const unconfirmed = 'Fast path already stopped continuous scrolling on the shared internal browser tab (confirmed). Do not repeat browser_do to stop scrolling.';
      const cases: Array<[Record<string, unknown> | undefined, { evidence: boolean }]> = [
        [undefined, { evidence: false }],
        [{ ...passage, tabId: 'web-another' }, { evidence: false }],
        [{ ...passage, motionId: 'another-motion' }, { evidence: false }],
        [{ ...passage, stopId: 'another-stop' }, { evidence: false }],
        [{ ...passage, load: '' }, { evidence: false }],
        [{ load: passage.load }, { evidence: true }],
        [{ load: passage.load, anchor: { id: 'p120' }, digest: 'not-a-digest' }, { evidence: true }],
      ];
      for (const [received, { evidence }] of cases) {
        const chat = await scrollingLookupChat(received ? { passage: received } : {});
        await stopWhileLookupRuns(chat);
        const stop = chat.app.workContext.entries(chat.owner).find(({ kind }) => kind === 'scroll_stop');
        expect(stop).toMatchObject({ kind: 'scroll_stop', motion: { motionId: chat.motionId } });
        await chat.turn('Draft a note to the organizer');
        const note = chat.piInputs[1]?.fastPathNote ?? '';
        expect(note).not.toContain('p120');
        if (evidence) {
          expect(stop).toMatchObject({ evidence: { tabId: chat.tabId, load: passage.load } });
          expect(stop).not.toHaveProperty('evidence.passage');
          expect(note).toContain('on a page that reported no passage anchor, so no passage was captured');
        } else {
          expect(stop).not.toHaveProperty('evidence');
          expect(note).toBe(unconfirmed);
        }
      }
    });

    it('tells a Chat session on another device, once, which anchor scrolling stopped at and what the lookup found, only when the trial is on', async () => {
      const trialOn = await scrollingLookupChat({ passage, conversation: { crossSessionWorkContext: true } });
      await stopWhileLookupRuns(trialOn);
      await trialOn.turn('Draft an email to the organizer about that passage', { sessionId: '4242' });
      const note = trialOn.piInputs[1]?.fastPathNote ?? '';
      expect(note).toContain('Recent work from Dan\'s other conversations');
      expect(note).toContain('scrolling stopped at the page\'s own anchor "p120"');
      expect(note).toContain(`Jarvis answered ${JSON.stringify(lookupAnswer)}`);
      expect(note.indexOf('scrolling stopped')).toBeLessThan(note.indexOf('Jarvis answered'));
      // PI keeps the conversation it was told, so the next turn of that session is not told again.
      await trialOn.turn('Make it shorter', { sessionId: '4242' });
      expect(trialOn.piInputs[2]?.fastPathNote).toBeUndefined();

      const trialOff = await scrollingLookupChat({ passage });
      await stopWhileLookupRuns(trialOff);
      await trialOff.turn('Draft an email to the organizer about that passage', { sessionId: '4242' });
      expect(trialOff.piInputs[1]?.fastPathNote).toBeUndefined();
    });

    it('carries the corrected organizer and the stopped anchor to the draft, not the older lookup that finished last', async () => {
      const chat = await scrollingLookupChat({ passage, conversation: { crossSessionWorkContext: true } });
      const pending = chat.turn('Who organized yesterday\'s meeting?', { shared: true });
      let chainId: string | undefined;
      try {
        await chat.firstRoundStarted;
        expect((await chat.steer('Stop scrolling')).statusCode).toBe(202);
        // The corrected lookup (revision 2) answers while the first one (revision 1) is still working. Its own round is not part of this
        // test, so only its owner message id, which orders the two, is real: a later message of the same request.
        chainId = chat.messages.find(({ role }) => role === 'dan')!.id;
        expect(chat.app.workContext.recordReply(chat.owner, {
          sessionId: chat.session, channel: 'chat', chainId, revision: String(BigInt(chainId) + 10n), text: 'The corrected meeting was organized by Anders Berg.',
        })).toBe('current');
        chat.releaseRound();
        await pending;
      } finally {
        chat.releaseRound();
        await pending.then(() => undefined, () => undefined);
      }
      // The obsolete answer settled last: it is kept as evidence that it settled, never as an answer.
      const replies = chat.app.workContext.entries(chat.owner).filter((entry) => entry.kind === 'reply');
      expect(replies).toMatchObject([{ late: false, text: expect.stringContaining('Anders Berg') }, { late: true, text: '', revision: chainId }]);

      await chat.turn('Draft an email to the organizer about that passage', { sessionId: '4242' });
      const note = chat.piInputs[1]?.fastPathNote ?? '';
      expect(note).toContain('Anders Berg');
      expect(note).toContain('at the page\'s own anchor "p120"');
      expect(note).not.toContain('Maja Hansen');
      expect(note).toContain('an older answer settled after a newer one in the same request; its text is not carried');
      expect(note.indexOf('Anders Berg')).toBeLessThan(note.indexOf('p120'));
      expect(note.indexOf('p120')).toBeLessThan(note.indexOf('an older answer settled'));
      // The draft is not written, sent or saved by the server: only PI's next round could write it, and only Dan sends it.
      expect(chat.frames.filter(({ kind }) => kind === 'act')).toHaveLength(2);
    });

    it('does not stop, or record a stop, for a Windows session that is gone, and a later session carries no passage from one that closed', async () => {
      const closed = await scrollingLookupChat({ passage, conversation: { crossSessionWorkContext: true } });
      await stopWhileLookupRuns(closed);
      closed.disconnectBrowser();
      await closed.turn('Draft an email to the organizer about that passage', { sessionId: '4242' });
      const note = closed.piInputs[1]?.fastPathNote ?? '';
      expect(note).toContain('the Windows session that stopped it has since closed, so no passage is carried');
      expect(note).not.toContain('p120');
      expect(note).toContain(lookupAnswer);

      const gone = await scrollingLookupChat({ passage });
      const pending = gone.turn('Who organized yesterday\'s meeting?', { shared: true });
      try {
        await gone.firstRoundStarted;
        gone.disconnectBrowser();
        await gone.steer('Stop scrolling');
        gone.releaseRound();
        await pending;
      } finally {
        gone.releaseRound();
        await pending.then(() => undefined, () => undefined);
      }
      expect(gone.frames.filter((frame) => frame.kind === 'act' && frame.input.mode === 'stop')).toHaveLength(0);
      expect(gone.app.workContext.entries(gone.owner).some(({ kind }) => kind === 'scroll_stop')).toBe(false);
    });

    it('stops a running scroll from a plain new message without PI, after the lookup that was running was cancelled', async () => {
      const chat = await scrollingLookupChat({ passage });
      const pending = chat.turn('Who organized yesterday\'s meeting?', { shared: true });
      try {
        await chat.firstRoundStarted;
        const asked = chat.messages.find(({ role }) => role === 'dan')!;
        const cancel = await chat.app.inject({ method: 'POST',
          url: `/conversation/sessions/${chat.session}/turns/${asked.id}/cancel`, headers: { authorization: 'Bearer a.b.c' } });
        expect(cancel.json()).toEqual({ cancelled: true });
      } finally {
        chat.releaseRound();
        await pending.then(() => undefined, () => undefined);
      }
      const stops = () => chat.frames.filter((frame) => frame.kind === 'act' && frame.input.mode === 'stop');
      expect(stops()).toHaveLength(0);

      const events = await chat.turn('Stop', { shared: true });
      expect(events.at(-1)).toMatchObject({ name: 'done', data: { text: 'Stopped scrolling.', model: null } });
      expect(stops()).toHaveLength(1);
      expect(chat.piInputs).toHaveLength(1);
      expect(chat.app.workContext.entries(chat.owner).filter(({ kind }) => kind === 'scroll_stop'))
        .toMatchObject([{ channel: 'chat', sessionId: chat.session, motion: { motionId: chat.motionId } }]);

      // Nothing moves any more, so the same word goes straight to PI with no Decision call and no second stop.
      chat.order.length = 0;
      await chat.turn('Stop', { shared: true });
      expect(chat.order).toEqual(['pi']);
      expect(stops()).toHaveLength(1);
    });

    it('leaves the scroll running for another new message, and stops first then hands PI a combined request', async () => {
      const chat = await scrollingLookupChat({
        passage,
        classify: async (text, targets) => ({
          addressed: true, intent: 'action', confidence: 0.96, needsConfirmation: false, wholeRequest: false,
          target: text.startsWith('Stop') ? targets.find(({ choice }) => choice === 'browser_shared_scroll_stop') ?? null : null,
        }),
      });
      chat.releaseRound();
      const stops = () => chat.frames.filter((frame) => frame.kind === 'act' && frame.input.mode === 'stop');
      await chat.turn('What is on my calendar?', { shared: true });
      expect(stops()).toHaveLength(0);
      expect(chat.piInputs[0]?.fastPathNote).toBeUndefined();

      await chat.turn('Stop scrolling and summarize the page', { shared: true });
      expect(stops()).toHaveLength(1);
      expect(chat.piInputs[1]).toMatchObject({ text: 'Stop scrolling and summarize the page',
        fastPathNote: expect.stringContaining('Fast path already stopped continuous scrolling') });
    });

    it('stops the motion once when Dan says stop twice, and records it once', async () => {
      const chat = await scrollingLookupChat({ passage });
      const pending = chat.turn('Who organized yesterday\'s meeting?', { shared: true });
      try {
        await chat.firstRoundStarted;
        expect((await chat.steer('Stop scrolling')).statusCode).toBe(202);
        expect((await chat.steer('Stop scrolling')).statusCode).toBe(202);
        chat.releaseRound();
        await pending;
      } finally {
        chat.releaseRound();
        await pending.then(() => undefined, () => undefined);
      }
      expect(chat.frames.filter((frame) => frame.kind === 'act' && frame.input.mode === 'stop')).toHaveLength(1);
      expect(chat.app.workContext.entries(chat.owner).filter(({ kind }) => kind === 'scroll_stop')).toHaveLength(1);
    });

    it('attributes the stop to the Chat session that asked for it, so that session is not told about its own stop', async () => {
      const chat = await scrollingLookupChat({ passage, conversation: { crossSessionWorkContext: true } });
      await stopWhileLookupRuns(chat);
      const stops = chat.app.workContext.entries(chat.owner).filter(({ kind }) => kind === 'scroll_stop');
      expect(stops).toMatchObject([{ sessionId: chat.session, channel: 'chat', motion: { motionId: chat.motionId } }]);
      await chat.turn('Make it shorter');
      expect(chat.piInputs[1]?.fastPathNote ?? '').not.toContain('other conversations');
    });

    /** The request and Windows origin the Voice relay hands the fast path: the owner, the app that shared the tab, and the share. */
    function voiceTurn(chat: Awaited<ReturnType<typeof scrollingLookupChat>>) {
      const request = {
        principal: { objectId: chat.owner }, routeOptions: { url: '/voice/relay' }, compileValidationSchema: () => () => true,
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }, server: chat.app,
        requireSharedScreenContext: true,
        sharedScreenContext: { screenDescription: 'The owner shared the tab.', windowsTab: { id: chat.tabId, grant: chat.grant } },
      } as unknown as FastifyRequest;
      const origin: WindowsTurnOrigin = { ownerId: chat.owner, clientId: chat.lease, surface: 'browser', tabId: chat.tabId, grant: chat.grant };
      return { request, origin };
    }

    /** Dan's spoken "stop" on Windows, through the real Voice fast path with the app, owner and Windows origin the relay hands it. */
    function voiceStop(chat: Awaited<ReturnType<typeof scrollingLookupChat>>) {
      const { request, origin } = voiceTurn(chat);
      const classifier: ReflexClassifier = {
        classify: async (_text, targets) => ({
          addressed: true, intent: 'action', confidence: 0.96, needsConfirmation: false, wholeRequest: true,
          target: targets.find(({ choice }) => choice === 'browser_shared_scroll_stop') ?? null,
        }),
      };
      return startWindowsVoiceFastPath(request, classifier, 'Stop scrolling', '9500', origin, new AbortController().signal);
    }

    it('carries a Voice stop and its anchor to an iPhone Chat draft with the corrected organizer, not the older lookup, and drives no Windows action', async () => {
      const chat = await scrollingLookupChat({ passage, conversation: { crossSessionWorkContext: true } });
      chat.releaseRound();
      const stop = await voiceStop(chat);
      expect(stop).toMatchObject({ reply: 'Stopped scrolling.' });
      // The Voice fast path never reaches a Chat turn; the broker is what saw the stop, so no session, message or task claims it.
      const [recorded] = chat.app.workContext.entries(chat.owner);
      expect(recorded).toMatchObject({
        kind: 'scroll_stop', motion: { workspaceSessionId: chat.connection.sessionId, tabId: chat.tabId, motionId: chat.motionId },
        stopId: chat.frames.filter((frame) => frame.kind === 'act').at(-1)!.id,
        evidence: { tabId: chat.tabId, load: passage.load, passage: { anchorId: 'p120', digest } },
      });
      expect(recorded).not.toHaveProperty('sessionId');
      // The delegated Voice lookups, recorded the way a Chat reply is: the corrected one (revision 902) before the obsolete one (901).
      const lookup = { sessionId: 'voice-1', channel: 'voice' as const, chainId: '900' };
      expect(chat.app.workContext.recordReply(chat.owner, { ...lookup, revision: '902', text: 'The corrected meeting was organized by Anders Berg.' })).toBe('current');
      expect(chat.app.workContext.recordReply(chat.owner, { ...lookup, revision: '901', text: lookupAnswer })).toBe('late');
      const framesBefore = chat.frames.length;

      // The iPhone Chat session has no Windows origin: it is a new session, and it adopts nothing from the Windows or Voice session.
      await chat.turn('Draft a note to the organizer about that passage', { sessionId: '4242', extra: { windowsOrigin: undefined } });
      const note = chat.piInputs[0]?.fastPathNote ?? '';
      expect(chat.piInputs[0]?.windowsOrigin).toBeUndefined();
      expect(note).toContain('at the page\'s own anchor "p120"');
      expect(note).toContain('Anders Berg');
      expect(note).not.toContain('Maja Hansen');
      expect(note.indexOf('Anders Berg')).toBeLessThan(note.indexOf('an older answer settled'));
      // The note states facts and never names mail, a draft or a reply to send: Dan reviews and sends whatever PI writes.
      expect(note).not.toMatch(/gmail|\bsend\b|\bdraft\b|\breply to\b/iu);
      expect(chat.frames).toHaveLength(framesBefore);
    });

    it('stops by Voice without claiming a passage when the page named no anchor or the app sent no passage', async () => {
      const noAnchor = await scrollingLookupChat({ passage: { load: passage.load } });
      expect(await voiceStop(noAnchor)).toMatchObject({ reply: 'Stopped scrolling.' });
      const [bare] = noAnchor.app.workContext.entries(noAnchor.owner);
      expect(bare).toMatchObject({ kind: 'scroll_stop', motion: { motionId: noAnchor.motionId }, evidence: { tabId: noAnchor.tabId, load: passage.load } });
      expect(bare).not.toHaveProperty('evidence.passage');

      const noWitness = await scrollingLookupChat({ conversation: { crossSessionWorkContext: true } });
      expect(await voiceStop(noWitness)).toMatchObject({ reply: 'Stopped scrolling.' });
      const [unwitnessed] = noWitness.app.workContext.entries(noWitness.owner);
      expect(unwitnessed).toMatchObject({ kind: 'scroll_stop', motion: { motionId: noWitness.motionId } });
      expect(unwitnessed).not.toHaveProperty('evidence');
      noWitness.releaseRound();
      await noWitness.turn('Draft a note about that passage', { sessionId: '4243', extra: { windowsOrigin: undefined } });
      expect(noWitness.piInputs[0]?.fastPathNote ?? '').not.toContain('anchor');
    });

    it('does not record a Voice stop for a Windows session that closed or a scroll that already ended', async () => {
      const closed = await scrollingLookupChat({ passage });
      closed.disconnectBrowser();
      expect(await voiceStop(closed)).not.toMatchObject({ reply: 'Stopped scrolling.' });
      expect(closed.app.workContext.entries(closed.owner)).toEqual([]);

      const ended = await scrollingLookupChat({ passage });
      expect(ended.broker.windowsBrowser.scrollEnded(ended.owner, ended.connection.sessionId, ended.motionId, ended.tabId)).toBe(true);
      await voiceStop(ended);
      expect(ended.app.workContext.entries(ended.owner)).toEqual([]);
    });

    describe('the stop a Voice turn sends for the scroll Dan named when he began to speak', () => {
      type Chat = Awaited<ReturnType<typeof scrollingLookupChat>>;
      const stopWords: ReflexClassifier = {
        classify: async (_text, targets) => ({
          addressed: true, intent: 'action', confidence: 0.96, needsConfirmation: false, wholeRequest: true,
          target: targets.find(({ choice }) => choice === 'browser_shared_scroll_stop') ?? null,
        }),
      };
      const newerReply = 'The scroll changed since you spoke: a newer one is running, so it was left alone and nothing was stopped.';
      let nextMessage = 9600;
      /** The real Voice fast path, started as the relay starts it, with the cue the relay captured when Dan began to speak. */
      function cuedStop(chat: Chat, options: WindowsVoiceFastPathOptions = {}, classifier: ReflexClassifier = stopWords) {
        const { request, origin } = voiceTurn(chat);
        return startWindowsVoiceFastPath(request, classifier, 'Stop scrolling', String(nextMessage++), origin, new AbortController().signal, options);
      }
      const cueOf = (chat: Chat) => { const { request, origin } = voiceTurn(chat); return scrollMotionAtCue(request, origin); };
      const endScroll = (chat: Chat) => chat.broker.windowsBrowser.scrollEnded(chat.owner, chat.connection.sessionId, chat.motionId, chat.tabId);
      const stopFrames = (chat: Chat) => chat.frames.filter((frame) => frame.kind === 'act' && frame.input.mode === 'stop');
      const startScroll = (chat: Chat) => chat.broker.requestWindowsBrowser(voiceTurn(chat).origin, {
        kind: 'act', tabId: chat.tabId,
        input: { tabId: chat.tabId, snapshotId: 'snap-stop', elementIndex: 0, action: 'scroll', direction: 'down', mode: 'continuous' },
      }, new AbortController().signal);
      const recordedStops = (chat: Chat) => chat.app.workContext.entries(chat.owner).filter(({ kind }) => kind === 'scroll_stop');

      it('names the scroll that runs, none once it ended, and nothing for a Windows app that left', async () => {
        const chat = await scrollingLookupChat();
        expect(cueOf(chat)).toEqual({ workspaceSessionId: chat.connection.sessionId, tabId: chat.tabId, motionId: chat.motionId });
        expect(endScroll(chat)).toBe(true);
        expect(cueOf(chat)).toBeNull();
        chat.disconnectBrowser();
        expect(cueOf(chat)).toBeUndefined();
      });

      it('stops the scroll Dan named, once, and still stops the one running when the transport named none; other controls and the lookup are untouched', async () => {
        const chat = await scrollingLookupChat({ passage });
        const named = cueOf(chat)!;
        const lookup = chat.turn('Who organized yesterday\'s meeting?', { shared: true });
        await chat.firstRoundStarted;

        // A cue never turns another control into a stop: Decision picked nothing, so nothing is sent.
        const noTarget: ReflexClassifier = {
          classify: async () => ({ addressed: true, intent: 'action', confidence: 0.96, needsConfirmation: false, wholeRequest: true, target: null }),
        };
        expect((await cuedStop(chat, { expectedMotion: named }, noTarget)).reply).toBeUndefined();
        expect(stopFrames(chat)).toEqual([]);

        expect(await cuedStop(chat, { expectedMotion: named })).toMatchObject({ reply: 'Stopped scrolling.' });
        expect(stopFrames(chat)).toHaveLength(1);
        expect(recordedStops(chat)).toMatchObject([{ motion: named, stopId: stopFrames(chat)[0]!.id }]);
        expect(chat.piInputs).toHaveLength(1);
        chat.releaseRound();
        expect((await lookup).at(-1)).toMatchObject({ name: 'done', data: { text: lookupAnswer } });

        const unnamed = await scrollingLookupChat();
        expect(await cuedStop(unnamed)).toMatchObject({ reply: 'Stopped scrolling.' });
        expect(stopFrames(unnamed)).toHaveLength(1);
      });

      it('never stops a newer scroll than the one Dan named, whether it started before or while Decision resolves, and leaves the lookup running', async () => {
        const before = await scrollingLookupChat({ passage });
        const named = cueOf(before)!;
        const lookup = before.turn('Who organized yesterday\'s meeting?', { shared: true });
        await before.firstRoundStarted;
        await startScroll(before);
        const newer = cueOf(before)!;
        expect(newer.motionId).not.toBe(named.motionId);
        expect(await cuedStop(before, { expectedMotion: named })).toMatchObject({ reply: newerReply, terminalStatus: 'stale' });
        expect(stopFrames(before)).toEqual([]);
        expect(cueOf(before)).toEqual(newer);
        expect(recordedStops(before)).toEqual([]);
        // The lookup was neither cancelled nor asked again.
        expect(before.piInputs).toHaveLength(1);
        before.releaseRound();
        expect((await lookup).at(-1)).toMatchObject({ name: 'done', data: { text: lookupAnswer } });
        // The newer scroll is stopped by a stop that names it.
        expect(await cuedStop(before, { expectedMotion: newer })).toMatchObject({ reply: 'Stopped scrolling.' });
        expect(stopFrames(before)).toHaveLength(1);

        const during = await scrollingLookupChat({ passage });
        const duringNamed = cueOf(during)!;
        const replacing: ReflexClassifier = { classify: async (...args) => { await startScroll(during); return stopWords.classify(...args); } };
        expect(await cuedStop(during, { expectedMotion: duringNamed }, replacing)).toMatchObject({ reply: newerReply });
        expect(stopFrames(during)).toEqual([]);
        expect(cueOf(during)).toBeDefined();
        expect(cueOf(during)?.motionId).not.toBe(duringNamed.motionId);
        expect(recordedStops(during)).toEqual([]);
      });

      it('never stops a scroll that started after the cue found none, whether before or while Decision resolves, and sends the stop as before when none ever did', async () => {
        const before = await scrollingLookupChat();
        endScroll(before);
        expect(cueOf(before)).toBeNull();
        await startScroll(before);
        expect(await cuedStop(before, { expectedMotion: null })).toMatchObject({ reply: newerReply });
        expect(stopFrames(before)).toEqual([]);
        expect(cueOf(before)).toBeDefined();

        const during = await scrollingLookupChat();
        endScroll(during);
        const starting: ReflexClassifier = { classify: async (...args) => { await startScroll(during); return stopWords.classify(...args); } };
        expect(await cuedStop(during, { expectedMotion: null }, starting)).toMatchObject({ reply: newerReply });
        expect(stopFrames(during)).toEqual([]);
        expect(cueOf(during)).toBeDefined();

        // The broker's idea of idle is not proof the app stopped moving, so a stop for a cue that found none is still sent while none has started since.
        const idle = await scrollingLookupChat();
        endScroll(idle);
        expect(await cuedStop(idle, { expectedMotion: null })).toMatchObject({ reply: 'Stopped scrolling.' });
        expect(stopFrames(idle)).toHaveLength(1);
      });

      it('checks the scroll again when its target was built before Decision answered, and when the cue names another tab, session or scroll', async () => {
        const chat = await scrollingLookupChat({ passage });
        const named = cueOf(chat)!;
        const { request, origin } = voiceTurn(chat);
        const built = await windowsTurn.run(origin, () => reflexTargets(windowsTurnRequest(request, origin), 'Stop scrolling'));
        expect(built.map(({ choice }) => choice)).toContain('browser_shared_scroll_stop');

        // A refusal sends nothing, so the same scroll is still there for the stop that names it.
        for (const other of [
          { ...named, tabId: `web-${randomUUID()}` },
          { ...named, workspaceSessionId: randomUUID() },
          { ...named, motionId: randomUUID() },
        ]) {
          expect(await cuedStop(chat, { expectedMotion: other, precomputedTargets: built })).toMatchObject({ reply: newerReply });
          expect(stopFrames(chat)).toEqual([]);
          expect(recordedStops(chat)).toEqual([]);
        }
        expect(await cuedStop(chat, { expectedMotion: named, precomputedTargets: built })).toMatchObject({ reply: 'Stopped scrolling.' });
        expect(stopFrames(chat)).toHaveLength(1);

        const replaced = await scrollingLookupChat({ passage });
        const replacedNamed = cueOf(replaced)!;
        const replacedTurn = voiceTurn(replaced);
        const replacedBuilt = await windowsTurn.run(replacedTurn.origin, () => reflexTargets(windowsTurnRequest(replacedTurn.request, replacedTurn.origin), 'Stop scrolling'));
        await startScroll(replaced);
        expect(await cuedStop(replaced, { expectedMotion: replacedNamed, precomputedTargets: replacedBuilt })).toMatchObject({ reply: newerReply });
        expect(stopFrames(replaced)).toEqual([]);
      });

      it('sends no stop for a scroll that ended, a share that ended or a Windows app that left, even for a target built earlier or while Decision resolves', async () => {
        const ended = await scrollingLookupChat({ passage });
        const endedNamed = cueOf(ended)!;
        expect(endScroll(ended)).toBe(true);
        expect(await cuedStop(ended, { expectedMotion: endedNamed })).toMatchObject({ reply: 'The scroll changed since you spoke: it had already ended, so nothing was stopped.' });

        const revoked = await scrollingLookupChat({ passage });
        const revokedNamed = cueOf(revoked)!;
        const { request, origin } = voiceTurn(revoked);
        const built = await windowsTurn.run(origin, () => reflexTargets(windowsTurnRequest(request, origin), 'Stop scrolling'));
        revoked.broker.windowsBrowser.revokeGrant(revoked.grant);
        expect(await cuedStop(revoked, { expectedMotion: revokedNamed, precomputedTargets: built })).toMatchObject({ reply: 'Sharing that tab has ended, so nothing was stopped.' });

        const revoking = await scrollingLookupChat({ passage });
        const revokingNamed = cueOf(revoking)!;
        const duringDecision: ReflexClassifier = { classify: async (...args) => { revoking.broker.windowsBrowser.revokeGrant(revoking.grant); return stopWords.classify(...args); } };
        expect(await cuedStop(revoking, { expectedMotion: revokingNamed }, duringDecision)).toMatchObject({ reply: 'Sharing that tab has ended, so nothing was stopped.' });

        const gone = await scrollingLookupChat({ passage });
        const goneNamed = cueOf(gone)!;
        const leaving: ReflexClassifier = { classify: async (...args) => { gone.disconnectBrowser(); return stopWords.classify(...args); } };
        expect(await cuedStop(gone, { expectedMotion: goneNamed }, leaving))
          .toMatchObject({ reply: 'The Windows app that shared that tab is no longer connected, so nothing was stopped.' });

        for (const chat of [ended, revoked, revoking, gone]) {
          expect(stopFrames(chat)).toEqual([]);
          expect(recordedStops(chat)).toEqual([]);
        }
      });
    });

    describe('the targeted stop a Live session asks for while ask_jarvis is busy', () => {
      const stopWords: ReflexClassifier = {
        classify: async (_text, targets) => ({
          addressed: true, intent: 'action', confidence: 0.96, needsConfirmation: false, wholeRequest: true,
          target: targets.find(({ choice }) => choice === 'browser_shared_scroll_stop') ?? null,
        }),
      };
      /** One utterance with a turn of its own, unless a test repeats a turn on purpose. */
      function liveStop(chat: Awaited<ReturnType<typeof scrollingLookupChat>>, turn: Partial<ScrollStopTurn> = {}, classifier: ReflexClassifier = stopWords) {
        const { request, origin } = voiceTurn(chat);
        return stopSharedScrollForTurn(request, classifier, { text: 'Stop scrolling', origin, turnId: randomUUID(), signal: new AbortController().signal, ...turn });
      }
      const stopFrames = (chat: Awaited<ReturnType<typeof scrollingLookupChat>>) =>
        chat.frames.filter((frame) => frame.kind === 'act' && frame.input.mode === 'stop');
      const startScroll = (chat: Awaited<ReturnType<typeof scrollingLookupChat>>) => chat.broker.requestWindowsBrowser(voiceTurn(chat).origin, {
        kind: 'act', tabId: chat.tabId,
        input: { tabId: chat.tabId, snapshotId: 'snap-stop', elementIndex: 0, action: 'scroll', direction: 'down', mode: 'continuous' },
      }, new AbortController().signal);

      it('stops the scroll Dan named while the lookup keeps running, and a repeat of the same turn sends nothing', async () => {
        const chat = await scrollingLookupChat({ passage });
        const { request, origin } = voiceTurn(chat);
        const named = activeScrollMotion(request, origin);
        expect(named).toEqual({ workspaceSessionId: chat.connection.sessionId, tabId: chat.tabId, motionId: chat.motionId });
        const lookup = chat.turn('Who organized yesterday\'s meeting?', { shared: true });
        await chat.firstRoundStarted;

        const turnId = randomUUID();
        const stop = await liveStop(chat, { turnId, ...(named ? { expectedMotion: named } : {}) });
        const stopId = stopFrames(chat)[0]!.id;
        expect(stop).toMatchObject({
          status: 'stopped',
          outcome: { stopped: true, reply: 'Stopped scrolling.', motion: named, stopId, evidence: { tabId: chat.tabId, passage: { anchorId: 'p120', digest } } },
        });
        expect(stop).not.toHaveProperty('replayed');
        expect(await liveStop(chat, { turnId })).toMatchObject({ status: 'stopped', replayed: true, outcome: { stopId } });
        // A new utterance finds nothing running; it is not mistaken for the repeat above.
        expect(await liveStop(chat)).toEqual({ status: 'not_stopped', reason: 'not_running' });
        expect(stopFrames(chat)).toHaveLength(1);

        // The lookup was neither cancelled nor asked again, and its answer is still stored.
        expect(chat.piInputs).toHaveLength(1);
        chat.releaseRound();
        expect((await lookup).at(-1)).toMatchObject({ name: 'done', data: { text: lookupAnswer } });
        expect(chat.messages.filter(({ role }) => role === 'jarvis').map(({ text }) => text)).toEqual([lookupAnswer]);
        expect(chat.app.workContext.entries(chat.owner).filter(({ kind }) => kind === 'scroll_stop')).toMatchObject([{ motion: named, stopId }]);
      });

      it('never stops a newer scroll than the one Dan named, whether it started before or while Decision resolves', async () => {
        const chat = await scrollingLookupChat();
        const { request, origin } = voiceTurn(chat);
        const named = activeScrollMotion(request, origin)!;
        const classify = vi.fn(stopWords.classify);
        expect(await liveStop(chat, { expectedMotion: { ...named, motionId: randomUUID() } }, { classify }))
          .toEqual({ status: 'not_stopped', reason: 'stale_motion' });
        expect(classify).not.toHaveBeenCalled();

        const replacing: ReflexClassifier = {
          classify: async (...args) => { await startScroll(chat); return stopWords.classify(...args); },
        };
        expect(await liveStop(chat, { expectedMotion: named }, replacing)).toEqual({ status: 'not_stopped', reason: 'stale_motion' });
        expect(stopFrames(chat)).toEqual([]);
        // The newer scroll still runs and nothing was recorded as stopped.
        expect(activeScrollMotion(request, origin)?.motionId).not.toBe(named.motionId);
        expect(activeScrollMotion(request, origin)).toBeDefined();
        expect(chat.app.workContext.entries(chat.owner)).toEqual([]);
      });

      it('never stops a scroll that started after the cue found none, and sends nothing while none runs', async () => {
        const idle = await scrollingLookupChat();
        idle.broker.windowsBrowser.scrollEnded(idle.owner, idle.connection.sessionId, idle.motionId, idle.tabId);
        expect(await liveStop(idle, { expectedMotion: null })).toEqual({ status: 'not_stopped', reason: 'not_running' });

        const started = await scrollingLookupChat();
        started.broker.windowsBrowser.scrollEnded(started.owner, started.connection.sessionId, started.motionId, started.tabId);
        await startScroll(started);
        expect(await liveStop(started, { expectedMotion: null })).toEqual({ status: 'not_stopped', reason: 'stale_motion' });

        for (const chat of [idle, started]) {
          expect(stopFrames(chat)).toEqual([]);
          expect(chat.app.workContext.entries(chat.owner)).toEqual([]);
        }
      });

      it('never answers another Windows session, tab or share that reuses a turn id with the first one\'s confirmed stop', async () => {
        const chat = await scrollingLookupChat({ passage });
        const { origin } = voiceTurn(chat);
        const turnId = randomUUID();
        const first = await liveStop(chat, { turnId });
        expect(first).toMatchObject({ status: 'stopped', outcome: { stopId: stopFrames(chat)[0]!.id } });

        // The turn id is local to a session: another session's origin is looked up on its own, and finds no such session here.
        const others: WindowsTurnOrigin[] = [
          { ...origin, clientId: randomUUID() },
          { ...origin, tabId: `web-${randomUUID()}` },
          { ...origin, grant: randomUUID() },
        ];
        for (const other of others) {
          const answer = await liveStop(chat, { turnId, origin: other });
          expect(answer).not.toHaveProperty('replayed');
          expect(answer).not.toMatchObject({ status: 'stopped' });
        }
        expect(stopFrames(chat)).toHaveLength(1);
        // Its own session repeating the turn still gets its own answer back, and sends nothing.
        expect(await liveStop(chat, { turnId })).toMatchObject({ status: 'stopped', replayed: true, outcome: { stopId: stopFrames(chat)[0]!.id } });
        expect(stopFrames(chat)).toHaveLength(1);
      });

      it('never answers another Live grant, epoch or call that reuses a turn id with the first one\'s stop, and a repeat of the same call sends nothing', async () => {
        const chat = await scrollingLookupChat({ passage });
        const { origin } = voiceTurn(chat);
        const live = { liveGrantId: randomUUID(), epoch: 1, callId: 'call-1' };
        const turnId = randomUUID();
        const first = await liveStop(chat, { turnId, origin: { ...origin, liveWork: live } });
        expect(first).toMatchObject({ status: 'stopped', outcome: { stopId: stopFrames(chat)[0]!.id } });

        // Epoch and call id repeat across overlapping grants of one owner, so each part of the name keeps its own key; so does a turn with none.
        const others: WindowsTurnOrigin[] = [
          origin,
          { ...origin, liveWork: { ...live, liveGrantId: randomUUID() } },
          { ...origin, liveWork: { ...live, epoch: 2 } },
          { ...origin, liveWork: { ...live, callId: 'call-2' } },
        ];
        for (const other of others) {
          const answer = await liveStop(chat, { turnId, origin: other });
          expect(answer).not.toHaveProperty('replayed');
          expect(answer).not.toMatchObject({ status: 'stopped' });
        }
        expect(stopFrames(chat)).toHaveLength(1);
        expect(await liveStop(chat, { turnId, origin: { ...origin, liveWork: { ...live } } }))
          .toMatchObject({ status: 'stopped', replayed: true, outcome: { stopId: stopFrames(chat)[0]!.id } });
        expect(stopFrames(chat)).toHaveLength(1);
      });

      it('claims a stop only on the app\'s confirmed receipt, and does not let a repeat of the turn retry one that may have happened', async () => {
        const chat = await scrollingLookupChat({ stopReceipt: { scrollState: 'running' } });
        const turnId = randomUUID();
        expect(await liveStop(chat, { turnId })).toMatchObject({ status: 'unconfirmed', outcomeUnknown: true, outcome: { stopped: false } });
        expect(await liveStop(chat, { turnId })).toMatchObject({ status: 'unconfirmed', replayed: true });
        expect(stopFrames(chat)).toHaveLength(1);
        expect(chat.app.workContext.entries(chat.owner)).toEqual([]);
      });

      it('sends no stop and records nothing for a share that ended or a Windows app that left, before or while Decision resolves', async () => {
        const ended = await scrollingLookupChat({ passage });
        ended.broker.windowsBrowser.revokeGrant(ended.grant);
        expect(await liveStop(ended)).toEqual({ status: 'not_stopped', reason: 'revoked' });

        const revoking = await scrollingLookupChat({ passage });
        const duringDecision: ReflexClassifier = {
          classify: async (...args) => { revoking.broker.windowsBrowser.revokeGrant(revoking.grant); return stopWords.classify(...args); },
        };
        expect(await liveStop(revoking, {}, duringDecision)).toEqual({ status: 'not_stopped', reason: 'revoked' });

        const gone = await scrollingLookupChat({ passage });
        gone.disconnectBrowser();
        expect(await liveStop(gone)).toEqual({ status: 'not_stopped', reason: 'session_gone' });

        for (const chat of [ended, revoking, gone]) {
          expect(stopFrames(chat)).toEqual([]);
          expect(chat.app.workContext.entries(chat.owner)).toEqual([]);
        }
      });

      it('leaves another operation on the tab running, reports the tab busy, and stops once the same turn repeats after it', async () => {
        const chat = await scrollingLookupChat({ passage });
        const read = chat.broker.requestWindowsBrowser(voiceTurn(chat).origin, { kind: 'inspect', tabId: chat.tabId }, new AbortController().signal);
        const turnId = randomUUID();
        expect(await liveStop(chat, { turnId })).toEqual({ status: 'not_stopped', reason: 'tab_busy' });
        expect(stopFrames(chat)).toEqual([]);
        await expect(read).resolves.toMatchObject({ snapshotId: expect.any(String) });
        expect(await liveStop(chat, { turnId })).toMatchObject({ status: 'stopped' });
        expect(stopFrames(chat)).toHaveLength(1);
      });

      it('sends nothing when Decision does not take the words as a stop or is unavailable, and lets the same turn try again', async () => {
        const chat = await scrollingLookupChat({ passage });
        const turnId = randomUUID();
        const otherRequest: ReflexClassifier = {
          classify: async () => ({ addressed: true, intent: 'action', confidence: 0.96, needsConfirmation: false, wholeRequest: true, target: null }),
        };
        const unavailable: ReflexClassifier = { classify: async () => { throw new Error('Decision is down'); } };
        expect(await liveStop(chat, { turnId, text: 'Pause the music' }, otherRequest)).toEqual({ status: 'not_stopped', reason: 'not_addressed' });
        expect(await liveStop(chat, { turnId }, unavailable)).toEqual({ status: 'not_stopped', reason: 'decision_unavailable' });
        expect(stopFrames(chat)).toEqual([]);
        expect(await liveStop(chat, { turnId })).toMatchObject({ status: 'stopped' });
        expect(stopFrames(chat)).toHaveLength(1);
      });

      describe('with a standing visual condition on the share', () => {
        type Chat = Awaited<ReturnType<typeof scrollingLookupChat>>;
        const words = 'Scroll down until you reach Pricing, then stop.';
        const sees = (...reports: string[]): ConditionJudge => ({ judge: async ({ observation }) => (reports.includes(observation) ? 'met' : 'not_met') });

        /** The real broker and the real targeted stop; only the model's reading of an observation is scripted. */
        function watching(chat: Chat, judge: ConditionJudge, options: { knowsMotion?: boolean } = {}) {
          const { request, origin } = voiceTurn(chat);
          const stopScroll = vi.fn(scrollStopReaction({ request, origin: () => origin }));
          const conditions = createVisualConditions({
            judge, isSharing: () => true,
            ...(options.knowsMotion === false ? {} : { currentMotion: () => scrollMotionAtCue(request, origin) }),
            reactions: { stopScroll, respond: async () => ({ delivered: false }) },
          });
          let calls = 0;
          const arm = (turnId: string) => {
            const registration = conditions.register({
              source: 'screen', epoch: 1, turnId, words, action: { kind: 'stop_scroll', motion: activeScrollMotion(request, origin)! },
            });
            if (registration.status !== 'armed') throw new Error(`not armed: ${registration.reason}`);
            return registration.watch;
          };
          const report = (watchId: string, text: string) => ({ watchId, source: 'screen' as const, epoch: 1, callId: `call-${++calls}`, text });
          return { conditions, stopScroll, arm, report, request, origin };
        }

        it('stops the scroll it was armed on once, when the model reports Pricing, and not for a miss, an unrelated call or a repeat', async () => {
          const chat = await scrollingLookupChat({ passage });
          const { conditions, arm, report, stopScroll } = watching(chat, sees('The Pricing heading is at the top.'));
          const watch = arm('turn-1');
          expect(watch.action).toMatchObject({ motion: { motionId: chat.motionId } });

          expect(await conditions.observe(report(watch.id, 'A hero banner and a sign-up form.'))).toEqual({ status: 'waiting', verdict: 'not_met' });
          expect(await conditions.observe(report('not-this-watch', 'The Pricing heading is at the top.'))).toEqual({ status: 'noted', why: 'other_watch' });
          expect(await conditions.observe(report(watch.id, '  '))).toEqual({ status: 'ignored', reason: 'empty' });
          expect(stopFrames(chat)).toEqual([]);

          const result = await conditions.observe(report(watch.id, 'The Pricing heading is at the top.'));
          const stopId = stopFrames(chat)[0]!.id;
          expect(result).toMatchObject({
            status: 'met', evidence: { words },
            reaction: { action: 'stop_scroll', scopedTo: { motionId: chat.motionId }, stop: { status: 'stopped', outcome: { stopped: true, stopId } } },
          });
          expect(chat.app.workContext.entries(chat.owner).filter(({ kind }) => kind === 'scroll_stop')).toMatchObject([{ motion: { motionId: chat.motionId }, stopId }]);

          expect(await conditions.observe(report(watch.id, 'The Pricing heading is at the top.'))).toEqual({ status: 'noted', why: 'no_watch' });
          expect(stopScroll).toHaveBeenCalledTimes(1);
          expect(stopFrames(chat)).toHaveLength(1);
        });

        it('never lets a confirmed stop reach a restarted scroll, and stops the restart only for a watch armed on it', async () => {
          const chat = await scrollingLookupChat({ passage });
          const { conditions, arm, report, request, origin } = watching(chat, sees('Pricing is on screen.'));
          const first = arm('turn-1');
          expect(await conditions.observe(report(first.id, 'Pricing is on screen.'))).toMatchObject({ status: 'met', reaction: { stop: { status: 'stopped' } } });

          await startScroll(chat);
          const restarted = activeScrollMotion(request, origin)!;
          expect(restarted.motionId).not.toBe(chat.motionId);
          expect(await conditions.observe(report(first.id, 'Pricing is on screen.'))).toEqual({ status: 'noted', why: 'no_watch' });
          expect(stopFrames(chat)).toHaveLength(1);

          const second = arm('turn-2');
          expect(await conditions.observe(report(second.id, 'Pricing is on screen.'))).toMatchObject({
            status: 'met', reaction: { scopedTo: { motionId: restarted.motionId }, stop: { status: 'stopped', outcome: { motion: restarted } } },
          });
          expect(stopFrames(chat)).toHaveLength(2);
        });

        it('drops a late observation for a scroll that was replaced, and the real stop gate refuses one the module could not see', async () => {
          for (const knowsMotion of [true, false]) {
            const chat = await scrollingLookupChat({ passage });
            const replacing: ConditionJudge = { judge: async () => { await startScroll(chat); return 'met'; } };
            const { conditions, arm, report, stopScroll } = watching(chat, replacing, { knowsMotion });
            const watch = arm('turn-1');
            const result = await conditions.observe(report(watch.id, 'Pricing is on screen.'));
            if (knowsMotion) {
              expect(result).toEqual({ status: 'dropped', reason: 'scroll_changed' });
              expect(stopScroll).not.toHaveBeenCalled();
            } else {
              expect(result).toMatchObject({ status: 'met', reaction: { stop: { status: 'not_stopped', reason: 'stale_motion' } } });
            }
            // Either way the newer scroll keeps running and nothing was recorded as stopped.
            expect(stopFrames(chat)).toEqual([]);
            expect(chat.app.workContext.entries(chat.owner)).toEqual([]);
          }
        });

        it('sends no stop once the share is revoked or the Windows app left, whether that was before the report or while the judge read it', async () => {
          const ended = await scrollingLookupChat({ passage });
          const before = watching(ended, sees('Pricing is on screen.'), { knowsMotion: false });
          const beforeWatch = before.arm('turn-1');
          ended.broker.windowsBrowser.revokeGrant(ended.grant);
          expect(await before.conditions.observe(before.report(beforeWatch.id, 'Pricing is on screen.')))
            .toMatchObject({ status: 'met', reaction: { stop: { status: 'not_stopped', reason: 'revoked' } } });

          // No second Decision opens a gap now, so the one place the share can end between the report and the stop is the judge's reading.
          const revoking = await scrollingLookupChat({ passage });
          const during = watching(revoking, { judge: async () => { revoking.broker.windowsBrowser.revokeGrant(revoking.grant); return 'met'; } }, { knowsMotion: false });
          const duringWatch = during.arm('turn-1');
          expect(await during.conditions.observe(during.report(duringWatch.id, 'Pricing is on screen.')))
            .toMatchObject({ status: 'met', reaction: { stop: { status: 'not_stopped', reason: 'revoked' } } });

          const gone = await scrollingLookupChat({ passage });
          const away = watching(gone, sees('Pricing is on screen.'), { knowsMotion: false });
          const awayWatch = away.arm('turn-1');
          gone.disconnectBrowser();
          expect(await away.conditions.observe(away.report(awayWatch.id, 'Pricing is on screen.')))
            .toMatchObject({ status: 'met', reaction: { stop: { status: 'not_stopped', reason: 'session_gone' } } });

          for (const chat of [ended, revoking, gone]) {
            expect(stopFrames(chat)).toEqual([]);
            expect(chat.app.workContext.entries(chat.owner)).toEqual([]);
          }
        });

        it('asks Decision once per report, the matching one included, because the stop that follows does not ask again', async () => {
          const chat = await scrollingLookupChat({ passage });
          const target = { choice: 'observation_meets_request', tool: {}, arguments: {} } as unknown as ReflexTarget;
          const classify = vi.fn<ReflexClassifier['classify']>(async (text, targets) => ({
            addressed: true, intent: 'other', confidence: 0.96, needsConfirmation: false,
            target: text.includes('The Pricing heading is at the top.') ? (targets[0] ?? null) : null,
          }));
          const judge = judgeWithClassifier({ classify }, { target, frame: ({ words: asked, observation }) => `${asked}\n${observation}` });
          const { conditions, arm, report, stopScroll } = watching(chat, judge);
          const watch = arm('turn-1');
          expect(await conditions.observe(report(watch.id, 'A hero banner and a sign-up form.'))).toEqual({ status: 'waiting', verdict: 'not_met' });
          expect(await conditions.observe(report(watch.id, 'The Pricing heading is at the top.'))).toMatchObject({ status: 'met', reaction: { stop: { status: 'stopped' } } });
          expect(stopScroll).toHaveBeenCalledTimes(1);
          expect(stopFrames(chat)).toHaveLength(1);
          // Both calls were the judge's own, on the one target it offers; none was the executor asking for a stop.
          expect(classify).toHaveBeenCalledTimes(2);
          for (const [, targets] of classify.mock.calls) expect(targets).toEqual([target]);
        });

        it('does not retry a stop that may have taken effect or found the tab busy: the match is spent, and no later report sends another', async () => {
          const uncertain = await scrollingLookupChat({ stopReceipt: { scrollState: 'running' } });
          const unsure = watching(uncertain, sees('Pricing is on screen.'));
          const unsureWatch = unsure.arm('turn-1');
          expect(await unsure.conditions.observe(unsure.report(unsureWatch.id, 'Pricing is on screen.')))
            .toMatchObject({ status: 'met', reaction: { stop: { status: 'unconfirmed', outcomeUnknown: true } } });
          expect(await unsure.conditions.observe(unsure.report(unsureWatch.id, 'Pricing is on screen.'))).toEqual({ status: 'noted', why: 'no_watch' });
          expect(stopFrames(uncertain)).toHaveLength(1);
          expect(uncertain.app.workContext.entries(uncertain.owner)).toEqual([]);

          const busy = await scrollingLookupChat({ passage });
          const read = busy.broker.requestWindowsBrowser(voiceTurn(busy).origin, { kind: 'inspect', tabId: busy.tabId }, new AbortController().signal);
          const waiting = watching(busy, sees('Pricing is on screen.'));
          const busyWatch = waiting.arm('turn-1');
          expect(await waiting.conditions.observe(waiting.report(busyWatch.id, 'Pricing is on screen.')))
            .toMatchObject({ status: 'met', reaction: { stop: { status: 'not_stopped', reason: 'tab_busy' } } });
          await expect(read).resolves.toMatchObject({ snapshotId: expect.any(String) });
          expect(await waiting.conditions.observe(waiting.report(busyWatch.id, 'Pricing is on screen.'))).toEqual({ status: 'noted', why: 'no_watch' });
          expect(stopFrames(busy)).toEqual([]);
        });
      });
    });
  });

  describe('the broker reporting a stopped scroll', () => {
    const owner = 'owner-1';
    const workspaceSession = randomUUID();
    const tabId = `web-${randomUUID()}`;
    const grant = randomUUID();
    const url = 'https://example.org/article';
    const passageText = 'Budget risk: the Q3 forecast is 4% below plan.';
    const digest = createHash('sha256').update(passageText).digest('hex').slice(0, 32);
    const load = '1735689600000.5';

    function brokerWithScroll() {
      const channel = new WindowsBrowserChannel();
      const frames: WindowsBrowserFrame[] = [];
      const disconnect = channel.connect(owner, workspaceSession, (frame) => { frames.push(frame); return true; });
      const seen: ObservedScrollStop[] = [];
      channel.onScrollStopped = (stop) => { seen.push(stop); };
      channel.recordSnapshot(owner, workspaceSession, tabId, grant, { supportsContinuousScroll: true, snapshotId: 's1', url });
      const act = async (mode: 'continuous' | 'stop', receipt: (id: string) => Record<string, unknown>) => {
        const pending = channel.request(owner, workspaceSession, {
          kind: 'act', tabId, input: { action: 'scroll', snapshotId: 's1', mode, ...(mode === 'continuous' ? { direction: 'down' } : {}) },
        } as WindowsBrowserRequest, new AbortController().signal, grant);
        const frame = frames.at(-1)!;
        channel.receipt(owner, workspaceSession, frame.id, tabId, true, receipt(frame.id));
        await pending;
        return frame.id;
      };
      const start = () => act('continuous', () => ({ acted: true, action: 'scroll', scrollState: 'running' }));
      const stop = (extra: Record<string, unknown> | ((stopId: string) => Record<string, unknown>) = {}) =>
        act('stop', (id) => ({ acted: true, action: 'scroll', scrollState: 'stopped', ...(typeof extra === 'function' ? extra(id) : extra) }));
      /** Starts a scroll and stops it, with the app naming the passage the way it does on the wire. */
      const stopAtPassage = async (extra: Record<string, unknown> = {}) => {
        const motionId = await start();
        const stopId = await stop({ stoppedPassage: { tabId, motionId, load, anchor: { id: 'p7' }, digest, ...extra } });
        const reference = { sessionId: workspaceSession, stopId, motionId, tabId, load, anchor: { id: 'p7' }, digest };
        return { motionId, stopId, reference };
      };
      /** Asks for the passage back and lets the app answer the frame it was sent, if one was sent. */
      const read = async (reference: WindowsPassageReference, answer?: (frame: WindowsBrowserFrame) => { success: boolean; value: unknown }, readGrant = grant) => {
        const before = frames.length;
        const pending = channel.readPassage(owner, readGrant, reference, new AbortController().signal);
        const frame = frames[before];
        if (frame && answer) {
          const { success, value } = answer(frame);
          channel.receipt(owner, workspaceSession, frame.id, tabId, success, value);
        }
        return { result: await pending, frame };
      };
      return { channel, frames, seen, start, stop, stopAtPassage, read, disconnect };
    }
    const resolved = () => ({ success: true, value: { status: 'resolved', text: passageText } });

    it('reports each confirmed stop once with the motion and stop it ended, and nothing for a stop with no running scroll', async () => {
      const { seen, start, stop } = brokerWithScroll();
      await stop();
      expect(seen).toEqual([]);
      const motionId = await start();
      const stopId = await stop((id) => ({ stoppedPassage: { tabId, motionId, stopId: id, load, anchor: { id: 'p7' }, digest } }));
      await stop();
      expect(seen).toEqual([{
        owner, motion: { workspaceSessionId: workspaceSession, tabId, motionId }, stopId,
        evidence: { tabId, load, passage: { anchorId: 'p7', digest } },
      }]);
    });

    it('accepts a stop whatever the app reports, and claims no passage the broker cannot tie to its own tab, motion and stop', async () => {
      const { seen, start, stop } = brokerWithScroll();
      const motionId = await start();
      const stopId = await stop({ stoppedPassage: { tabId: 'another-tab', load, anchor: { id: 'p7' }, digest } });
      const next = await start();
      const second = await stop({ stoppedPassage: 'p7' });
      expect(seen).toEqual([
        { owner, motion: { workspaceSessionId: workspaceSession, tabId, motionId }, stopId },
        { owner, motion: { workspaceSessionId: workspaceSession, tabId, motionId: next }, stopId: second },
      ]);
    });

    it('settles the stop when the observer fails, and reports nothing for a scroll that ended or a session that closed', async () => {
      const { channel, seen, start, stop, disconnect } = brokerWithScroll();
      channel.onScrollStopped = () => { throw new Error('observer failed'); };
      await start();
      await expect(stop()).resolves.toEqual(expect.any(String));
      expect(channel.scrollState(owner, workspaceSession, tabId, grant)?.continuousScrollActive).toBe(false);

      channel.onScrollStopped = (observed) => { seen.push(observed); };
      const motionId = await start();
      expect(channel.scrollEnded(owner, workspaceSession, motionId, tabId)).toBe(true);
      await stop();
      await start();
      disconnect();
      await expect(stop()).rejects.toThrow();
      expect(seen).toEqual([]);
    });

    describe('holding a stop the owner can name later', () => {
      it('keeps the contract reference and the share of a stop that named a passage, by its stop id, and nothing of the page', async () => {
        const { channel, stopAtPassage } = brokerWithScroll();
        const { reference, stopId } = await stopAtPassage();
        expect(channel.stoppedPassage(owner, stopId)).toEqual({ stopId, grant, reference });
        expect(channel.latestStoppedPassage(owner, workspaceSession, tabId, grant)?.stopId).toBe(stopId);
        expect(JSON.stringify(channel.stoppedPassage(owner, stopId))).not.toContain(url);
        expect(channel.stoppedPassage('owner-2', stopId)).toBeUndefined();
      });

      it('names no passage for evidence the broker cannot tie to its own tab and motion, or that the app left incomplete', async () => {
        const { channel, start, stop } = brokerWithScroll();
        await start();
        await stop({ stoppedPassage: { tabId: `web-${randomUUID()}`, motionId: randomUUID(), load, anchor: { id: 'p7' }, digest } });
        await start();
        await stop({ stoppedPassage: { tabId, motionId: randomUUID(), load, anchor: { id: 'p7' }, digest } });
        const motionId = await start();
        const stopId = await stop({ stoppedPassage: { tabId, motionId, load } });
        expect(channel.stoppedPassage(owner, stopId)).toBeUndefined();
        expect(channel.latestStoppedPassage(owner, workspaceSession, tabId, grant)).toBeUndefined();
      });

      it('ends the evidence of where the page stands with a newer motion, an act, a changed page, ended sharing or a closed session, never the record of the stop', async () => {
        const standing = (held: ReturnType<typeof brokerWithScroll>, motionId: string) =>
          held.channel.confirmedStop(owner, workspaceSession, tabId, grant, motionId) !== undefined;
        const cases: Array<[string, (held: ReturnType<typeof brokerWithScroll>) => Promise<void> | void]> = [
          ['a newer stop', async (held) => { await held.start(); await held.stop(); }],
          ['a new motion', async (held) => { await held.start(); }],
          ['an act on the page', (held) => held.channel.recordNonScrollAct(owner, workspaceSession, tabId, grant)],
          ['ended sharing', (held) => held.channel.revokeGrant(grant)],
          ['a closed session', (held) => held.disconnect()],
          ['a page reported changed', async (held) => {
            const pending = held.channel.request(owner, workspaceSession, { kind: 'inspect', tabId } as WindowsBrowserRequest, new AbortController().signal, grant);
            held.channel.receipt(owner, workspaceSession, held.frames.at(-1)!.id, tabId, false, { reason: 'page_changed' });
            await pending.catch(() => undefined);
          }],
        ];
        for (const [name, change] of cases) {
          const held = brokerWithScroll();
          const { motionId, stopId, reference } = await held.stopAtPassage();
          expect(standing(held, motionId), name).toBe(true);
          await change(held);
          expect(standing(held, motionId), name).toBe(false);
          expect(held.channel.stoppedPassage(owner, stopId), name).toEqual({ stopId, grant, reference });
        }
      });
    });

    describe('reading the stopped passage', () => {
      it('asks the original session, under its share, with exactly the contract frame, and returns the text the digest confirms', async () => {
        const { stopAtPassage, read } = brokerWithScroll();
        const { reference } = await stopAtPassage();
        const { result, frame } = await read(reference, resolved);
        expect(result).toEqual({ status: 'resolved', text: passageText });
        expect(windowsPassageRequestSchema.safeParse(frame).success).toBe(true);
        expect(frame).toMatchObject({ kind: 'passage', tabId, grant, reference });
        expect(Object.keys(frame!).sort()).toEqual(['expiresAt', 'grant', 'id', 'kind', 'reference', 'tabId']);
        expect(JSON.stringify(frame)).not.toContain(url);
        // The text is handed back to the caller and kept nowhere, so a second ask goes to the app again.
        expect((await read(reference, () => ({ success: false, value: { reason: 'changed' } }))).result).toEqual({ status: 'unavailable' });
      });

      it('sends nothing for another owner, a revoked share, a closed session or a malformed reference', async () => {
        const { channel, frames, stopAtPassage, read, disconnect } = brokerWithScroll();
        const { reference } = await stopAtPassage();
        const before = frames.length;
        await expect(channel.readPassage('owner-2', grant, reference, new AbortController().signal)).resolves.toEqual({ status: 'unavailable' });
        expect((await read({ ...reference, stopId: 'not-a-stop' }, resolved)).result).toEqual({ status: 'unavailable' });
        expect((await read({ ...reference, anchor: { id: 'p 7' } }, resolved)).result).toEqual({ status: 'unavailable' });
        expect(frames).toHaveLength(before);
        channel.revokeGrant(grant);
        expect((await read(reference, resolved)).result).toEqual({ status: 'unavailable' });
        disconnect();
        expect((await read(reference, resolved, randomUUID())).result).toEqual({ status: 'unavailable' });
        expect(frames).toHaveLength(before);
      });

      it('is unavailable unless the app confirms the passage as resolved, and never returns text that does not match the digest it reported', async () => {
        const answers: Array<(frame: WindowsBrowserFrame) => { success: boolean; value: unknown }> = [
          () => ({ success: true, value: { status: 'changed' } }),
          () => ({ success: true, value: { status: 'unavailable' } }),
          () => ({ success: true, value: { status: 'resolved' } }),
          () => ({ success: true, value: { status: 'resolved', text: '' } }),
          () => ({ success: true, value: { status: 'resolved', text: 7 } }),
          () => ({ success: true, value: { status: 'resolved', text: 'Budget risk: the Q3 forecast is 9% below plan.' } }),
          () => ({ success: true, value: { status: 'resolved', text: passageText + ' ' + 'x'.repeat(4000) } }),
          () => ({ success: true, value: { status: 'resolved', text: passageText, reason: 'extra' } }),
          () => ({ success: true, value: 'resolved' }),
          () => ({ success: true, value: null }),
          () => ({ success: false, value: { reason: 'expired' } }),
          () => ({ success: false, value: { reason: 'page_changed' } }),
        ];
        for (const answer of answers) {
          const { stopAtPassage, read } = brokerWithScroll();
          const { reference } = await stopAtPassage();
          expect((await read(reference, answer)).result).toEqual({ status: 'unavailable' });
        }
      });

      it('is in progress, not unavailable, when the tab is busy, and throws only when the caller gives up', async () => {
        const { channel, frames, stopAtPassage, read } = brokerWithScroll();
        const { reference } = await stopAtPassage();
        const open = channel.request(owner, workspaceSession, { kind: 'inspect', tabId } as WindowsBrowserRequest, new AbortController().signal, grant);
        expect((await read(reference, resolved)).result).toEqual({ status: 'in_progress' });
        channel.receipt(owner, workspaceSession, frames.at(-1)!.id, tabId, true, {});
        await open;

        const controller = new AbortController();
        const pending = channel.readPassage(owner, grant, reference, controller.signal);
        controller.abort();
        await expect(pending).rejects.toThrow();
      });
    });

    it('keeps every confirmed stop of a session instead of evicting the oldest, until its own share ends', async () => {
      const channel = new WindowsBrowserChannel();
      const frames: WindowsBrowserFrame[] = [];
      channel.connect(owner, workspaceSession, (frame) => { frames.push(frame); return true; });
      const stops: Array<{ tab: string; shareGrant: string; motionId: string }> = [];
      for (let index = 0; index < 100; index += 1) {
        const tab = `web-${randomUUID()}`;
        const shareGrant = randomUUID();
        channel.recordSnapshot(owner, workspaceSession, tab, shareGrant, { supportsContinuousScroll: true, snapshotId: `s${index}`, url });
        const act = async (mode: 'continuous' | 'stop', receipt: (id: string) => Record<string, unknown>) => {
          const pending = channel.request(owner, workspaceSession, {
            kind: 'act', tabId: tab, input: { action: 'scroll', snapshotId: `s${index}`, mode, ...(mode === 'continuous' ? { direction: 'down' } : {}) },
          } as WindowsBrowserRequest, new AbortController().signal, shareGrant);
          const frame = frames.at(-1)!;
          channel.receipt(owner, workspaceSession, frame.id, tab, true, receipt(frame.id));
          await pending;
          return frame.id;
        };
        const motionId = await act('continuous', () => ({ acted: true, action: 'scroll', scrollState: 'running' }));
        await act('stop', () => ({
          acted: true, action: 'scroll', scrollState: 'stopped', stoppedPassage: { tabId: tab, motionId, load, anchor: { id: 'p7' }, digest },
        }));
        stops.push({ tab, shareGrant, motionId });
      }
      const stands = () => stops.map((stop) => channel.confirmedStop(owner, workspaceSession, stop.tab, stop.shareGrant, stop.motionId) !== undefined);
      expect(stands().every(Boolean)).toBe(true);

      channel.revokeGrant(stops[1]!.shareGrant);
      expect(stands().filter((held) => !held)).toHaveLength(1);
      expect(stands()[1]).toBe(false);
    });
  });

  describe('keeping the motion that moves while the channel holds other tabs and shares', () => {
    const owner = 'owner-1';
    const url = 'https://example.org/article';
    const noSignal = () => new AbortController().signal;
    type Held = ReturnType<typeof moving>;

    function moving(options?: ConstructorParameters<typeof WindowsBrowserChannel>[0]) {
      const channel = new WindowsBrowserChannel(options);
      const frames: WindowsBrowserFrame[] = [];
      const motions: WindowsMotionReceipt[] = [];
      channel.observeMotions((receipt) => { motions.push(receipt); });
      const join = (sessionId = randomUUID()) => ({
        sessionId,
        leave: channel.connect(owner, sessionId, (frame) => { frames.push(frame); return true; }),
      });
      const { sessionId: session, leave: disconnect } = join();
      const share = (tab: string, shareGrant: string, inSession = session) =>
        channel.recordSnapshot(owner, inSession, tab, shareGrant, { supportsContinuousScroll: true, snapshotId: 's1', url });
      /** One scroll command under a share, sent now; the app's receipt for it is up to the test. */
      const send = (tab: string, shareGrant: string, mode: 'continuous' | 'stop', inSession = session, signal: AbortSignal = noSignal()) => {
        const pending = channel.request(owner, inSession, {
          kind: 'act', tabId: tab, input: { action: 'scroll', snapshotId: 's1', mode, ...(mode === 'continuous' ? { direction: 'down' } : {}) },
        } as WindowsBrowserRequest, signal, shareGrant);
        const id = frames.at(-1)!.id;
        const answer = () => channel.receipt(owner, inSession, id, tab, true, {
          acted: true, action: 'scroll', scrollState: mode === 'continuous' ? 'running' : 'stopped',
        });
        return { id, pending, answer };
      };
      const answered = async (call: ReturnType<typeof send>) => {
        call.answer();
        await call.pending;
        return call.id;
      };
      const start = (tab: string, shareGrant: string, inSession = session) => answered(send(tab, shareGrant, 'continuous', inSession));
      const stop = (tab: string, shareGrant: string, inSession = session) => answered(send(tab, shareGrant, 'stop', inSession));
      /** Snapshots of tabs and shares that move nothing, as the other tabs of a busy window do while a motion runs. */
      const churn = (count: number) => Array.from({ length: count }, () => {
        const tab = `web-${randomUUID()}`;
        const shareGrant = randomUUID();
        share(tab, shareGrant);
        return { tab, shareGrant };
      });
      const stopMotion = (tab: string, shareGrant: string, motionId: string, inSession = session) => {
        const sending = channel.stopMotion(owner, { session: inSession, tabId: tab, grant: shareGrant, motionId }, noSignal());
        return { stopId: frames.at(-1)!.id, sending };
      };
      return { channel, frames, motions, session, join, disconnect, share, send, answered, start, stop, churn, stopMotion };
    }
    const running = (held: Held, tab: string, shareGrant: string, motionId: string, inSession = held.session) =>
      held.channel.isMotionRunning(owner, inSession, tab, shareGrant, motionId);
    const stopped = (held: Held) => held.motions.filter((receipt) => receipt.kind === 'stopped');

    it('keeps a moving tab targetable through snapshots of 70 other tabs and shares, with its stop in flight too, and reports the accepted stop once', async () => {
      const held = moving();
      const { channel, session, motions, share, start, churn, stopMotion } = held;
      const tab = `web-${randomUUID()}`;
      const shareId = randomUUID();
      share(tab, shareId);
      const motionId = await start(tab, shareId);
      churn(70);
      expect(running(held, tab, shareId, motionId)).toBe(true);

      const { stopId, sending } = stopMotion(tab, shareId, motionId);
      churn(70);
      expect(running(held, tab, shareId, motionId)).toBe(true);
      expect(motions).toHaveLength(1);
      const receipt = { acted: true, action: 'scroll', scrollState: 'stopped' };
      expect(channel.receipt(owner, session, stopId, tab, true, receipt)).toBe(true);
      await sending;
      expect(channel.receipt(owner, session, stopId, tab, true, receipt)).toBe(false);
      expect(motions).toEqual([
        { kind: 'started', owner, session, tabId: tab, grant: shareId, motionId },
        { kind: 'stopped', owner, session, tabId: tab, grant: shareId, motionId, stopId },
      ]);
      expect(running(held, tab, shareId, motionId)).toBe(false);
    });

    it('credits a stop only when the app accepted it: nothing moving is no stop, no readable anchor is still a stop, and a late reply of an older request clears no newer motion', async () => {
      const held = moving();
      const { channel, session, share, start, send, stop } = held;
      const tab = `web-${randomUUID()}`;
      const shareId = randomUUID();
      share(tab, shareId);
      await start(tab, shareId);

      // The app refuses a stop with "Nothing was moving." as a plain failure, so no stop is credited or announced.
      const idle = send(tab, shareId, 'stop');
      const refused = expect(idle.pending).rejects.toMatchObject({ outcomeUnknown: true });
      expect(channel.receipt(owner, session, idle.id, tab, false, { reason: 'failed' })).toBe(true);
      await refused;
      expect(stopped(held)).toEqual([]);

      // A start the caller gave up on is answered late, after a newer motion began: the reply is dropped and the newer motion stays.
      const giveUp = new AbortController();
      const older = send(tab, shareId, 'continuous', session, giveUp.signal);
      const gone = expect(older.pending).rejects.toMatchObject({ outcomeUnknown: true });
      giveUp.abort();
      await gone;
      const newer = await start(tab, shareId);
      expect(channel.receipt(owner, session, older.id, tab, false, { reason: 'page_changed' })).toBe(false);
      expect(running(held, tab, shareId, newer)).toBe(true);

      // A stop with no passage evidence, as the app sends it when the page has no readable anchor, ends the newer motion only.
      const stopId = await stop(tab, shareId);
      expect(stopped(held)).toEqual([{ kind: 'stopped', owner, session, tabId: tab, grant: shareId, motionId: newer, stopId }]);
      expect(running(held, tab, shareId, newer)).toBe(false);
    });

    it('keeps the entry of a start that is still on its way to the app, so the motion it begins is named when its receipt comes', async () => {
      const held = moving();
      const { motions, session, share, send, churn } = held;
      const tab = `web-${randomUUID()}`;
      const shareId = randomUUID();
      share(tab, shareId);
      const call = send(tab, shareId, 'continuous');
      churn(70);
      call.answer();
      await call.pending;
      expect(motions).toEqual([{ kind: 'started', owner, session, tabId: tab, grant: shareId, motionId: call.id }]);
      expect(running(held, tab, shareId, call.id)).toBe(true);
    });

    it('still forgets the oldest snapshots that move nothing, and counts a motion that ran out as one of them', async () => {
      let nowMs = Date.parse('2026-05-01T10:00:00.000Z');
      const held = moving({ now: () => nowMs, continuousScrollMaxMs: 60_000 });
      const { channel, session, share, start, churn } = held;
      const [oldest] = churn(1);
      const tab = `web-${randomUUID()}`;
      const shareId = randomUUID();
      share(tab, shareId);
      const motionId = await start(tab, shareId);
      const others = churn(64);
      const stands = (entry: { tab: string; shareGrant: string }) => channel.scrollState(owner, session, entry.tab, entry.shareGrant) !== undefined;
      expect(stands(oldest!)).toBe(false);
      expect(stands(others[0]!)).toBe(true);
      expect(stands(others.at(-1)!)).toBe(true);
      expect(running(held, tab, shareId, motionId)).toBe(true);

      nowMs += 60_000;
      const [newest] = churn(1);
      expect(stands({ tab, shareGrant: shareId })).toBe(false);
      expect(stands(others[0]!)).toBe(false);
      expect(stands(others[1]!)).toBe(true);
      expect(stands(newest!)).toBe(true);
      expect(running(held, tab, shareId, motionId)).toBe(false);
    });

    it('lets a start under another share take the tab: the older share is neither moving nor stoppable, and it claims nothing of the newer motion', async () => {
      const held = moving();
      const { channel, frames, session, share, start, stopMotion } = held;
      const tab = `web-${randomUUID()}`;
      const first = randomUUID();
      const second = randomUUID();
      // The app takes a command only under the tab's current share, so the older share is used before the newer one is seen.
      share(tab, first);
      const older = await start(tab, first);
      share(tab, second);
      const newer = await start(tab, second);
      expect(running(held, tab, first, older)).toBe(false);
      expect(running(held, tab, second, newer)).toBe(true);
      expect(channel.scrollState(owner, session, tab, first)?.continuousScrollActive).toBe(false);

      const sent = frames.length;
      await expect(stopMotion(tab, first, older).sending).rejects.toThrow(ToolRefusal);
      expect(frames).toHaveLength(sent);
      // The call that started the older motion records its own start again, late, and moves nothing.
      channel.recordScrollAct(owner, session, tab, first, { mode: 'continuous', direction: 'down', scrollState: 'running' });
      expect(running(held, tab, first, older)).toBe(false);
      expect(stopped(held)).toEqual([]);
      expect(running(held, tab, second, newer)).toBe(true);

      const { stopId, sending } = stopMotion(tab, second, newer);
      expect(channel.receipt(owner, session, stopId, tab, true, { acted: true, action: 'scroll', scrollState: 'stopped' })).toBe(true);
      await sending;
      expect(stopped(held)).toEqual([{ kind: 'stopped', owner, session, tabId: tab, grant: second, motionId: newer, stopId }]);
    });

    it('keeps the newer share\'s motion and confirmed stop when the app refuses an older share\'s command as it does any grant that is no longer the tab\'s', async () => {
      const held = moving();
      const { channel, frames, session, share, start, send, stopMotion } = held;
      const tab = `web-${randomUUID()}`;
      const first = randomUUID();
      const second = randomUUID();
      // The older share is not remembered here, so the app decides.
      share(tab, second);
      const newer = await start(tab, second);
      const refuseOlderStop = async () => {
        const call = send(tab, first, 'stop');
        const refused = expect(call.pending).rejects.toThrow(/Sharing ended for this tab\. Ask Dan to share the tab again\./u);
        expect(frames.at(-1)).toMatchObject({ kind: 'act', tabId: tab, grant: first });
        expect(channel.receipt(owner, session, call.id, tab, false, { reason: 'sharing_ended' })).toBe(true);
        await refused;
      };

      await refuseOlderStop();
      expect(running(held, tab, second, newer)).toBe(true);
      expect(stopped(held)).toEqual([]);

      const { stopId, sending } = stopMotion(tab, second, newer);
      expect(channel.receipt(owner, session, stopId, tab, true, { acted: true, action: 'scroll', scrollState: 'stopped' })).toBe(true);
      await sending;
      expect(channel.confirmedStop(owner, session, tab, second, newer)).toEqual({ stopId });
      await refuseOlderStop();
      expect(channel.confirmedStop(owner, session, tab, second, newer)).toEqual({ stopId });
      expect(stopped(held)).toEqual([{ kind: 'stopped', owner, session, tabId: tab, grant: second, motionId: newer, stopId }]);
    });

    it('ends the older share even when the app already ended the newer motion, and never brings an ended motion back', async () => {
      const held = moving();
      const { channel, session, motions, share, start, send, answered } = held;
      const tab = `web-${randomUUID()}`;
      const first = randomUUID();
      const second = randomUUID();
      share(tab, first);
      const older = await start(tab, first);
      share(tab, second);
      const newer = send(tab, second, 'continuous');
      expect(channel.scrollEnded(owner, session, newer.id, tab)).toBe(true);
      await answered(newer);
      expect(running(held, tab, first, older)).toBe(false);
      expect(running(held, tab, second, newer.id)).toBe(false);
      expect(channel.scrollEnded(owner, session, older, tab)).toBe(false);
      expect(motions).toEqual([{ kind: 'started', owner, session, tabId: tab, grant: first, motionId: older }]);
    });

    it('is not changed by a start under a share that ended, and a share that ends takes only its own motion', async () => {
      const held = moving();
      const { channel, session, share, start, send, stopMotion } = held;
      const tab = `web-${randomUUID()}`;
      const first = randomUUID();
      const second = randomUUID();
      const ended = randomUUID();
      share(tab, first);
      const older = await start(tab, first);
      channel.revokeGrant(ended);
      await expect(send(tab, ended, 'continuous').pending).rejects.toThrow(ToolRefusal);
      expect(running(held, tab, first, older)).toBe(true);

      share(tab, second);
      const newer = await start(tab, second);
      channel.revokeGrant(second);
      expect(running(held, tab, second, newer)).toBe(false);
      expect(running(held, tab, first, older)).toBe(false);
      await expect(stopMotion(tab, second, newer).sending).rejects.toThrow(ToolRefusal);
      await expect(stopMotion(tab, first, older).sending).rejects.toThrow(ToolRefusal);
      expect(channel.scrollState(owner, session, tab, second)).toBeUndefined();
    });

    it('keeps the tab of another session that has the same id apart: its motion goes on and is stopped and reported on its own', async () => {
      const held = moving();
      const { channel, join, share, start, stop, churn } = held;
      const { sessionId: sibling } = join();
      const tab = `web-${randomUUID()}`;
      const first = randomUUID();
      const second = randomUUID();
      share(tab, first);
      share(tab, first, sibling);
      const here = await start(tab, first);
      const there = await start(tab, first, sibling);
      share(tab, second);
      const newer = await start(tab, second);
      churn(70);
      expect(running(held, tab, first, here)).toBe(false);
      expect(running(held, tab, second, newer)).toBe(true);
      expect(running(held, tab, first, there, sibling)).toBe(true);
      expect(channel.scrollState(owner, sibling, tab, second)).toBeUndefined();

      // The newer share took the tab in this session only, so the sibling's share is still asked of the app.
      const stopId = await stop(tab, first, sibling);
      expect(held.motions.filter((receipt) => receipt.kind === 'stopped')).toEqual([
        { kind: 'stopped', owner, session: sibling, tabId: tab, grant: first, motionId: there, stopId },
      ]);
      expect(running(held, tab, second, newer)).toBe(true);
    });

    it('retains nothing across a disconnect: the lost motion is untargetable, and the same share names only what it starts next', async () => {
      const held = moving();
      const { channel, session, join, disconnect, share, start, churn, stopMotion } = held;
      const tab = `web-${randomUUID()}`;
      const shareId = randomUUID();
      share(tab, shareId);
      const motionId = await start(tab, shareId);
      churn(70);
      disconnect();
      expect(channel.scrollState(owner, session, tab, shareId)).toBeUndefined();
      expect(running(held, tab, shareId, motionId)).toBe(false);
      await expect(stopMotion(tab, shareId, motionId).sending).rejects.toThrow(ToolRefusal);

      join(session);
      share(tab, shareId);
      expect(running(held, tab, shareId, motionId)).toBe(false);
      const next = await start(tab, shareId);
      expect(running(held, tab, shareId, next)).toBe(true);
      expect(running(held, tab, shareId, motionId)).toBe(false);
    });

    it('lets a stop that was given up be answered late, once or twice, with or without page evidence, without touching the scroll that started after it', async () => {
      const held = moving();
      const { channel, session, share, send, start, stop } = held;
      const tab = `web-${randomUUID()}`;
      const shareId = randomUUID();
      share(tab, shareId);
      const m1 = await start(tab, shareId);

      const ctl = new AbortController();
      const s1 = send(tab, shareId, 'stop', session, ctl.signal);
      // The tab takes one operation at a time, so no scroll can start, or be answered, ahead of the stop that is out.
      await expect(send(tab, shareId, 'continuous').pending).rejects.toThrow(BrowserTabBusyRefusal);
      await expect(send(tab, shareId, 'stop').pending).rejects.toThrow(BrowserTabBusyRefusal);
      ctl.abort();
      await expect(s1.pending).rejects.toThrow();

      const m2 = await start(tab, shareId);
      expect(m2).not.toBe(m1);
      const late = { acted: true, action: 'scroll', scrollState: 'stopped' };
      const withPassage = { ...late, stoppedPassage: { tabId: tab, motionId: m1, stopId: s1.id, anchorId: 'p1' } };
      for (const reply of [late, late, withPassage, withPassage]) {
        expect(channel.receipt(owner, session, s1.id, tab, true, reply)).toBe(false);
      }
      expect(running(held, tab, shareId, m2)).toBe(true);
      expect(running(held, tab, shareId, m1)).toBe(false);
      expect(channel.confirmedStop(owner, session, tab, shareId, m1)).toBeUndefined();
      expect(channel.confirmedStop(owner, session, tab, shareId, m2)).toBeUndefined();
      expect(channel.stoppedPassage(owner, s1.id)).toBeUndefined();
      expect(stopped(held)).toEqual([]);

      // The newest stop is not blocked by any of it, and the share it ran under stands afterwards.
      const newest = await stop(tab, shareId);
      expect(stopped(held)).toEqual([{ kind: 'stopped', owner, session, tabId: tab, grant: shareId, motionId: m2, stopId: newest }]);
      expect(channel.scrollState(owner, session, tab, shareId)).toMatchObject({ supportsContinuousScroll: true, snapshotId: 's1', continuousScrollActive: false });
      expect(running(held, tab, shareId, await start(tab, shareId))).toBe(true);

      channel.revokeGrant(shareId);
      expect(channel.scrollState(owner, session, tab, shareId)).toBeUndefined();
      await expect(send(tab, shareId, 'stop').pending).rejects.toThrow(ToolRefusal);
    });

    it('lets a stop for the older share that was given up be answered late, with or without the passage, without clearing the newer share\'s motion, its confirmed stop or its passage', async () => {
      const held = moving();
      const { channel, frames, session, share, start, send, stopMotion } = held;
      const tab = `web-${randomUUID()}`;
      const first = randomUUID();
      const second = randomUUID();
      const text = 'Budget risk: the Q3 forecast is 4% below plan.';
      const digest = createHash('sha256').update(text).digest('hex').slice(0, 32);
      const load = '1735689600000.5';
      share(tab, first);
      const m1 = await start(tab, first);
      const ctl = new AbortController();
      const s1 = send(tab, first, 'stop', session, ctl.signal);
      // The app took the tab for the newer share while the older stop was out, and that stop was given up.
      share(tab, second);
      ctl.abort();
      await expect(s1.pending).rejects.toThrow();
      const m2 = await start(tab, second);

      const late = { acted: true, action: 'scroll', scrollState: 'stopped' };
      const olderPassage = { ...late, stoppedPassage: { tabId: tab, motionId: m1, load, anchor: { id: 'p7' }, digest } };
      for (const reply of [late, olderPassage, olderPassage]) {
        expect(channel.receipt(owner, session, s1.id, tab, true, reply)).toBe(false);
      }
      expect(running(held, tab, second, m2)).toBe(true);
      expect(channel.confirmedStop(owner, session, tab, second, m2)).toBeUndefined();
      expect(channel.stoppedPassage(owner, s1.id)).toBeUndefined();
      expect(stopped(held)).toEqual([]);

      const { stopId, sending } = stopMotion(tab, second, m2);
      expect(channel.receipt(owner, session, stopId, tab, true, { ...late, stoppedPassage: { tabId: tab, motionId: m2, load, anchor: { id: 'p7' }, digest } })).toBe(true);
      await sending;
      const reference = { sessionId: session, stopId, motionId: m2, tabId: tab, load, anchor: { id: 'p7' }, digest };
      const standing = { stopId, grant: second, reference };
      expect(channel.stoppedPassage(owner, stopId)).toEqual(standing);

      // Neither the old acknowledgement nor a repeat of it can clear the newer share's motion, its confirmed stop or its passage.
      expect(channel.receipt(owner, session, s1.id, tab, true, olderPassage)).toBe(false);
      const sent = frames.length;
      expect(channel.confirmedStop(owner, session, tab, second, m2)).toEqual({ stopId, evidence: { tabId: tab, load, passage: { anchorId: 'p7', digest } } });
      expect(channel.stoppedPassage(owner, stopId)).toEqual(standing);

      const reading = channel.readPassage(owner, second, reference, noSignal());
      expect(frames).toHaveLength(sent + 1);
      const frame = frames.at(-1)!;
      expect(frame).toMatchObject({ kind: 'passage', tabId: tab, grant: second, reference });
      expect(channel.receipt(owner, session, frame.id, tab, true, { status: 'resolved', text })).toBe(true);
      await expect(reading).resolves.toEqual({ status: 'resolved', text });
    });

    it('lets a connection that takes over a session id start clean, and a late or repeated close of the replaced one changes nothing of it', async () => {
      const held = moving();
      const { channel, session, join, disconnect: closeReplaced, share, start, send, stopMotion } = held;
      const { sessionId: sibling } = join();
      const tab = `web-${randomUUID()}`;
      const shareId = randomUUID();
      share(tab, shareId);
      share(tab, shareId, sibling);
      const lost = await start(tab, shareId);
      const there = await start(tab, shareId, sibling);
      const inFlight = send(tab, shareId, 'stop');
      const abandoned = expect(inFlight.pending).rejects.toThrow(ToolFailure);

      const frames: WindowsBrowserFrame[] = [];
      const closeNewer = channel.connect(owner, session, (frame) => { frames.push(frame); return true; });
      await abandoned;
      expect(channel.hasPendingForSession(session)).toBe(false);
      expect(channel.scrollState(owner, session, tab, shareId)).toBeUndefined();
      expect(running(held, tab, shareId, lost)).toBe(false);
      expect(channel.receipt(owner, session, inFlight.id, tab, true, { acted: true, action: 'scroll', scrollState: 'stopped' })).toBe(false);
      expect(channel.scrollEnded(owner, session, lost, tab)).toBe(false);
      await expect(stopMotion(tab, shareId, lost).sending).rejects.toThrow(ToolRefusal);
      expect(frames).toEqual([]);

      // Nothing of the replaced connection comes back with the same share: it starts nothing, and only its own start is a motion.
      share(tab, shareId);
      expect(channel.scrollState(owner, session, tab, shareId)?.continuousScrollActive).toBe(false);
      const starting = channel.request(owner, session, {
        kind: 'act', tabId: tab, input: { action: 'scroll', snapshotId: 's1', mode: 'continuous', direction: 'down' },
      } as WindowsBrowserRequest, noSignal(), shareId);
      const startId = frames.at(-1)!.id;
      closeReplaced();
      closeReplaced();
      expect(channel.hasSession(owner, session)).toBe(true);
      expect(channel.hasPendingForSession(session)).toBe(true);
      expect(channel.receipt(owner, session, startId, tab, true, { acted: true, action: 'scroll', scrollState: 'running' })).toBe(true);
      await starting;
      expect(running(held, tab, shareId, startId)).toBe(true);
      expect(running(held, tab, shareId, lost)).toBe(false);
      expect(running(held, tab, shareId, there, sibling)).toBe(true);

      const stopping = channel.stopMotion(owner, { session, tabId: tab, grant: shareId, motionId: startId }, noSignal());
      const stopId = frames.at(-1)!.id;
      closeReplaced();
      expect(channel.receipt(owner, session, stopId, tab, true, { acted: true, action: 'scroll', scrollState: 'stopped' })).toBe(true);
      await stopping;
      expect(held.motions.filter((receipt) => receipt.kind === 'stopped')).toEqual([
        { kind: 'stopped', owner, session, tabId: tab, grant: shareId, motionId: startId, stopId },
      ]);
      expect(running(held, tab, shareId, there, sibling)).toBe(true);

      closeNewer();
      closeNewer();
      expect(channel.hasSession(owner, session)).toBe(false);
      expect(running(held, tab, shareId, there, sibling)).toBe(true);
    });
  });

  it('handles model-driven browser completion, PI new-tab navigation state, single-action receipts, anti-duplicate click, and confirmed scroll-area contract (#2553)', async () => {
    // 1. PI browser_do with url + newTab:true opens a fresh unshared tab and passes navigatedUrl to planner so model-driven done verifies without phrase routing.
    const sharedTabId = 'web-' + randomUUID();
    const sharedGrant = randomUUID();
    const drPanels: Array<{ grant: string | undefined; op: WindowsBrowserRequest }> = [];
    const drDecide = vi.fn(async (input: { navigatedUrl?: string; step: number }) => ({
      operation: 'done' as const,
      confidence: 0.97,
      completesGoal: true,
      ...(input.navigatedUrl ? {} : {}),
    }));
    const drVerify = vi.fn(async () => ({ status: 'complete' as const }));
    const drAgent = createBrowserAgent({ decide: drDecide }, { generateText: async () => null, verifyCompletion: drVerify });
    const drTool = createBrowserAgentModule(drAgent).tools.find((t) => t.name === 'browser_do')!;
    const drOrigin = { ownerId: config.auth.ownerObjectId, clientId: randomUUID(), surface: 'browser' as const, tabId: sharedTabId };
    const drReq = {
      principal: { objectId: config.auth.ownerObjectId },
      server: {
        ownerObjectId: config.auth.ownerObjectId,
        workspaceCommands: {
          requestWindowsBrowser: async (o: typeof drOrigin & { grant?: string }, op: WindowsBrowserRequest) => {
            drPanels.push({ grant: o.grant, op });
            if (op.kind === 'open') return { tabId: op.tabId };
            return {
              tabId: op.tabId, snapshotId: randomUUID(), title: 'DR', url: 'https://www.dr.dk/',
              elements: [{ index: 0, role: 'link', name: 'Nyheder', value: '' }],
            };
          },
          execute: async () => undefined,
        },
        jarvisTools: { get: vi.fn() },
        settingsStore: undefined,
      },
      sharedScreenContext: { screenDescription: 'YouTube', windowsTab: { id: sharedTabId, grant: sharedGrant } },
      log: { info: vi.fn(), warn: vi.fn() },
    } as unknown as FastifyRequest;
    const drFallback = await windowsTurn.run(drOrigin, () =>
      drTool.execute({ goal: 'Open DR.dk in a new tab', url: 'https://www.dr.dk/', newTab: true }, drReq, new AbortController().signal));
    expect(drFallback).toMatchObject({ status: 'completed', steps: 1 });
    expect(drPanels[0]!.op).toMatchObject({ kind: 'open', url: 'https://www.dr.dk/', create: true });
    expect(drPanels[0]!.op.tabId).not.toBe(sharedTabId);
    expect(drPanels[0]!.grant).toBeUndefined();
    expect(drPanels[1]!.grant).toBeUndefined();
    // Initial inspect from selectTab is reused by step 1 before deciding, and navigatedUrl is provided to the planner.
    expect(drDecide).toHaveBeenCalledTimes(1);
    expect(drDecide.mock.calls[0]?.[0]).toMatchObject({ navigatedUrl: 'https://www.dr.dk/', step: 1 });
    expect(drVerify).toHaveBeenCalledTimes(1);

    // 2. Model-driven single click (completesGoal: true) on a shared tab: verifies dismissal in 1 step, anti-duplicate blocks re-click, follow-up low confidence returns honest unverified.
    const cookieTabId = 'web-' + randomUUID();
    const cookieGrant = randomUUID();
    const cookieOrigin = { ownerId: config.auth.ownerObjectId, clientId: randomUUID(), surface: 'browser' as const, tabId: cookieTabId };
    let bannerDismissed = false;
    let cookieDismissesOnClick = true;
    const cookieOps: WindowsBrowserRequest[] = [];
    const cookieReq = (withGrant = true) => ({
      principal: { objectId: config.auth.ownerObjectId },
      server: {
        ownerObjectId: config.auth.ownerObjectId,
        workspaceCommands: {
          requestWindowsBrowser: async (o: typeof cookieOrigin & { grant?: string }, op: WindowsBrowserRequest) => {
            if (!withGrant && o.grant) throw new Error('unexpected grant');
            cookieOps.push(op);
            if (op.kind === 'act') {
              if (cookieDismissesOnClick) bannerDismissed = true;
              return { acted: true, action: op.input.action };
            }
            return {
              tabId: cookieTabId,
              snapshotId: randomUUID(),
              title: 'DR',
              url: 'https://www.dr.dk/',
              elements: bannerDismissed
                ? [{ index: 0, role: 'link', name: 'Nyheder', value: '' }]
                : [{ index: 0, role: 'button', name: 'Tillad alle', value: '' }, { index: 1, role: 'link', name: 'Nyheder', value: '' }],
            };
          },
          execute: async () => undefined,
        },
        jarvisTools: { get: vi.fn() },
        settingsStore: undefined,
      },
      ...(withGrant ? {
        requireSharedScreenContext: true,
        sharedScreenContext: { screenDescription: 'DR', windowsTab: { id: cookieTabId, grant: cookieGrant } },
      } : {}),
      log: { info: vi.fn(), warn: vi.fn() },
    }) as unknown as FastifyRequest;

    // 2a. Dismissed cleanly after 1 act + post-action inspect when model sets completesGoal: true (any phrasing/language, zero regexes).
    let cookieStep = 0;
    const clickAgent = createBrowserAgent(
      { decide: async () => (cookieStep += 1) === 1 ? { operation: 'click', targetIndex: 0, confidence: 0.95, completesGoal: true } : null },
      { generateText: async () => null, verifyCompletion: async () => ({ status: 'not_complete' }) },
    );
    const clickOk = await windowsTurn.run(cookieOrigin, () =>
      clickAgent.runSharedTask({ goal: 'Godkend cookies nu', screenDescription: 'DR' }, cookieReq(true), new AbortController().signal));
    expect(clickOk).toMatchObject({ status: 'completed', acted: true, steps: 1 });
    expect(cookieOps.map((op) => op.kind)).toEqual(['inspect', 'act', 'inspect']);
    expect(cookieStep).toBe(1);

    // 2b. Unchanged control + step-2 low confidence -> honest unverified, acted: true, 1 click only (no duplicate click or raw tool error).
    bannerDismissed = false;
    cookieDismissesOnClick = false;
    cookieOps.length = 0;
    cookieStep = 0;
    const clickUnchanged = await windowsTurn.run(cookieOrigin, () =>
      clickAgent.runSharedTask({ goal: 'Godkend cookies nu', screenDescription: 'DR' }, cookieReq(true), new AbortController().signal));
    expect(clickUnchanged).toMatchObject({ status: 'unverified', verification: 'unavailable', acted: true });
    expect(cookieOps.filter((op) => op.kind === 'act')).toHaveLength(1);
    expect(cookieOps.filter((op) => op.kind === 'inspect')).toHaveLength(2);

    // 2c. Unchanged control + step-2 tries to click the exact same control again -> anti-duplicate guard stops without a second act.
    bannerDismissed = false;
    cookieDismissesOnClick = false;
    cookieOps.length = 0;
    const repeatClickAgent = createBrowserAgent(
      { decide: async () => ({ operation: 'click', targetIndex: 0, confidence: 0.95, completesGoal: true }) },
      { generateText: async () => null, verifyCompletion: async () => ({ status: 'not_complete' }) },
    );
    const repeatStopped = await windowsTurn.run(cookieOrigin, () =>
      repeatClickAgent.runSharedTask({ goal: 'Godkend cookies nu', screenDescription: 'DR' }, cookieReq(true), new AbortController().signal));
    expect(repeatStopped).toMatchObject({ status: 'unverified', acted: true, steps: 2 });
    expect(cookieOps.filter((op) => op.kind === 'act')).toHaveLength(1);

    // 2d. Multi-step goal (completesGoal: false) continues to step 2 instead of stopping after step 1.
    bannerDismissed = false;
    cookieDismissesOnClick = true;
    cookieOps.length = 0;
    let multiStep = 0;
    const multiAgent = createBrowserAgent(
      {
        decide: async () => {
          multiStep += 1;
          return multiStep === 1
            ? { operation: 'click', targetIndex: 0, confidence: 0.95, completesGoal: false }
            : { operation: 'done', confidence: 0.96, completesGoal: true };
        },
      },
      { generateText: async () => null, verifyCompletion: async () => ({ status: 'complete' }) },
    );
    const multiDone = await windowsTurn.run(cookieOrigin, () =>
      multiAgent.runSharedTask({ goal: 'Accept cookies and check Nyheder', screenDescription: 'DR' }, cookieReq(true), new AbortController().signal));
    expect(multiDone).toMatchObject({ status: 'completed', steps: 2 });
    expect(multiStep).toBe(2);

    // 2e. Unshared tab still refuses button clicks.
    const unsharedTool = createBrowserAgentModule(clickAgent).tools.find((t) => t.name === 'browser_do')!;
    cookieOps.length = 0;
    cookieStep = 0;
    await expect(windowsTurn.run(cookieOrigin, () =>
      unsharedTool.execute({ goal: 'Click Tillad alle' }, cookieReq(false), new AbortController().signal)))
      .rejects.toThrow(/not shared/iu);
    expect(cookieOps.filter((op) => op.kind === 'act')).toHaveLength(0);

    // 3. Confirmed scroll area contract (root "Page", inner scroll areas, direction hints, action_unavailable, non-scroll refusal, legacy absence).
    const runScrollCase = async (options: {
      goal: string;
      elements: Array<{ index: number; role: string; name: string; value: string }>;
      decision: { operation: 'scroll_down' | 'scroll_up' | 'click'; targetIndex?: number; confidence: number; completesGoal?: boolean };
      actOutcome?: 'ok' | 'action_unavailable' | 'sharing_ended';
      viaPiTool?: boolean;
    }) => {
      const sTab = 'web-' + randomUUID();
      const sGrant = randomUUID();
      const sOrigin = { ownerId: config.auth.ownerObjectId, clientId: randomUUID(), surface: 'browser' as const, tabId: sTab };
      const sOps: WindowsBrowserRequest[] = [];
      const firstSnapshotId = randomUUID();
      let inspectCount = 0;
      const channel = new WindowsBrowserChannel();
      channel.connect(config.auth.ownerObjectId, sOrigin.clientId, (frame) => {
        if (frame.kind === 'cancel') return true;
        sOps.push(frame);
        setImmediate(() => {
          if (frame.kind === 'act') {
            if (options.actOutcome === 'action_unavailable') {
              channel.receipt(config.auth.ownerObjectId, sOrigin.clientId, frame.id, frame.tabId, false, { reason: 'action_unavailable' });
              return;
            }
            if (options.actOutcome === 'sharing_ended') {
              channel.receipt(config.auth.ownerObjectId, sOrigin.clientId, frame.id, frame.tabId, false, { reason: 'sharing_ended' });
              return;
            }
            channel.receipt(config.auth.ownerObjectId, sOrigin.clientId, frame.id, frame.tabId, true, { acted: true, action: 'scroll' });
            return;
          }
          inspectCount += 1;
          channel.receipt(config.auth.ownerObjectId, sOrigin.clientId, frame.id, frame.tabId, true, {
            tabId: sTab,
            snapshotId: inspectCount === 1 ? firstSnapshotId : randomUUID(),
            title: 'DR',
            url: 'https://www.dr.dk/',
            elements: options.elements,
          });
        });
        return true;
      });
      const sReq = {
        principal: { objectId: config.auth.ownerObjectId },
        server: {
          ownerObjectId: config.auth.ownerObjectId,
          workspaceCommands: {
            requestWindowsBrowser: (o: typeof sOrigin, op: WindowsBrowserRequest, signal: AbortSignal) =>
              channel.request(o.ownerId, o.clientId, op, signal, sGrant),
            execute: async () => undefined,
          },
          jarvisTools: { get: vi.fn() },
          settingsStore: undefined,
        },
        requireSharedScreenContext: true,
        sharedScreenContext: { screenDescription: 'DR', windowsTab: { id: sTab, grant: sGrant } },
        log: { info: vi.fn(), warn: vi.fn() },
      } as unknown as FastifyRequest;
      const scrollAgent = createBrowserAgent(
        { decide: async () => options.decision },
        { generateText: async () => null, verifyCompletion: async () => ({ status: 'not_complete' }) },
      );
      const piSharedTool = createBrowserAgentModule(scrollAgent).tools.find((t) => t.name === 'browser_do_shared')!;
      const run = () => windowsTurn.run(sOrigin, () => options.viaPiTool
        ? piSharedTool.execute({ goal: options.goal }, sReq, new AbortController().signal)
        : scrollAgent.runSharedTask({ goal: options.goal, screenDescription: 'DR' }, sReq, new AbortController().signal));
      return { run, sOps, firstSnapshotId, channel, sOrigin, sTab, sGrant };
    };

    // 3a. Root "Page" scroll area at index 0 (ordinary index, same snapshotId) via PI tool path, existing acted:true receipt confirms >=1px movement.
    const rootScroll = await runScrollCase({
      goal: 'Move down a bit',
      elements: [
        { index: 0, role: 'scroll area', name: 'Page', value: 'more below' },
        { index: 1, role: 'link', name: 'Nyheder', value: '' },
      ],
      decision: { operation: 'scroll_down', targetIndex: 0, confidence: 0.95, completesGoal: true },
      viaPiTool: true,
    });
    await expect(rootScroll.run()).resolves.toMatchObject({ status: 'completed', acted: true, steps: 1 });
    expect(rootScroll.sOps.map((op) => op.kind)).toEqual(['inspect', 'act', 'inspect']);
    expect(rootScroll.sOps[1]).toMatchObject({
      kind: 'act',
      input: { action: 'scroll', direction: 'down', elementIndex: 0, snapshotId: rootScroll.firstSnapshotId },
    });

    // 3b. Named inner scroll region ("Comments") uses its own index & same snapshotId.
    const innerScroll = await runScrollCase({
      goal: 'Look further down inside the comments pane',
      elements: [
        { index: 0, role: 'scroll area', name: 'Page', value: 'more below' },
        { index: 1, role: 'scroll area', name: 'Comments', value: 'more above and below' },
        { index: 2, role: 'link', name: 'Nyheder', value: '' },
      ],
      decision: { operation: 'scroll_down', targetIndex: 1, confidence: 0.94, completesGoal: true },
    });
    await expect(innerScroll.run()).resolves.toMatchObject({ status: 'completed', acted: true, steps: 1 });
    expect(innerScroll.sOps.map((op) => op.kind)).toEqual(['inspect', 'act', 'inspect']);
    expect(innerScroll.sOps[1]).toMatchObject({
      kind: 'act',
      input: { action: 'scroll', direction: 'down', elementIndex: 1, snapshotId: innerScroll.firstSnapshotId },
    });

    // 3c. Direction hint prevents impossible move ("more above" blocks scroll_down; "more below" blocks scroll_up) with 0 act calls.
    const hintBlockedDown = await runScrollCase({
      goal: 'Move down',
      elements: [
        { index: 0, role: 'scroll area', name: 'Page', value: 'more above' },
        { index: 1, role: 'link', name: 'Nyheder', value: '' },
      ],
      decision: { operation: 'scroll_down', targetIndex: 0, confidence: 0.95, completesGoal: true },
    });
    await expect(hintBlockedDown.run()).resolves.toMatchObject({ status: 'not_completed', acted: false, steps: 1 });
    expect(hintBlockedDown.sOps.map((op) => op.kind)).toEqual(['inspect']);

    const hintBlockedUp = await runScrollCase({
      goal: 'Move up',
      elements: [
        { index: 0, role: 'scroll area', name: 'Page', value: 'more below' },
        { index: 1, role: 'link', name: 'Nyheder', value: '' },
      ],
      decision: { operation: 'scroll_up', confidence: 0.95, completesGoal: true },
    });
    await expect(hintBlockedUp.run()).resolves.toMatchObject({ status: 'not_completed', acted: false, steps: 1 });
    expect(hintBlockedUp.sOps.map((op) => op.kind)).toEqual(['inspect']);

    // 3d. Edge action_unavailable returns not_completed (acted: false) and is NEVER treated as share revocation.
    const edgeUnavailable = await runScrollCase({
      goal: 'Move down',
      elements: [
        { index: 0, role: 'scroll area', name: 'Page', value: 'more below' },
        { index: 1, role: 'link', name: 'Nyheder', value: '' },
      ],
      decision: { operation: 'scroll_down', targetIndex: 0, confidence: 0.95, completesGoal: true },
      actOutcome: 'action_unavailable',
    });
    await expect(edgeUnavailable.run()).resolves.toMatchObject({ status: 'not_completed', acted: false, steps: 1 });
    expect(edgeUnavailable.sOps.map((op) => op.kind)).toEqual(['inspect', 'act']);

    // 3e. True sharing_ended stays a ToolRefusal (share revocation boundary preserved).
    const revoked = await runScrollCase({
      goal: 'Move down',
      elements: [{ index: 0, role: 'scroll area', name: 'Page', value: 'more below' }],
      decision: { operation: 'scroll_down', targetIndex: 0, confidence: 0.95, completesGoal: true },
      actOutcome: 'sharing_ended',
    });
    await expect(revoked.run()).rejects.toThrow(/Sharing ended/iu);

    // 3f. Non-scroll actions on a scroll area are refused server-side with 0 act calls.
    const clickScrollArea = await runScrollCase({
      goal: 'Activate Page',
      elements: [
        { index: 0, role: 'scroll area', name: 'Page', value: 'more below' },
        { index: 1, role: 'link', name: 'Nyheder', value: '' },
      ],
      decision: { operation: 'click', targetIndex: 0, confidence: 0.95, completesGoal: true },
    });
    await expect(clickScrollArea.run()).rejects.toThrow(/scroll area can only be scrolled/iu);
    expect(clickScrollArea.sOps.filter((op) => op.kind === 'act')).toHaveLength(0);

    // 3g. Never infer first arbitrary element is root: legacy snapshot (link at index 0) and locked-root inner region (Comments at index 0) send no elementIndex.
    const legacyScroll = await runScrollCase({
      goal: 'Move down',
      elements: [{ index: 0, role: 'link', name: 'Nyheder', value: '' }],
      decision: { operation: 'scroll_down', confidence: 0.95, completesGoal: true },
    });
    await expect(legacyScroll.run()).resolves.toMatchObject({ status: 'unverified', acted: true, steps: 1 });
    expect(legacyScroll.sOps.map((op) => op.kind)).toEqual(['inspect', 'act', 'inspect']);
    expect(legacyScroll.sOps[1]).toMatchObject({ kind: 'act', input: { action: 'scroll', direction: 'down' } });
    expect((legacyScroll.sOps[1] as Extract<WindowsBrowserRequest, { kind: 'act' }>).input).not.toHaveProperty('elementIndex');

    const lockedRoot = await runScrollCase({
      goal: 'Move down',
      elements: [{ index: 0, role: 'scroll area', name: 'Comments', value: 'more below' }],
      decision: { operation: 'scroll_down', confidence: 0.95, completesGoal: true },
      actOutcome: 'action_unavailable',
    });
    await expect(lockedRoot.run()).resolves.toMatchObject({ status: 'not_completed', acted: false, steps: 1 });
    expect((lockedRoot.sOps[1] as Extract<WindowsBrowserRequest, { kind: 'act' }>).input).not.toHaveProperty('elementIndex');

    // 3h. Explicit PI control_windows on a bound shared Windows tab executes root "Page" scroll area once and returns confirmed receipt.
    const directScrollOps: WindowsBrowserRequest[] = [];
    const directSnapshotId = randomUUID();
    let directInspects = 0;
    const directTab = 'web-' + randomUUID();
    const directGrant = randomUUID();
    const directOwner = config.auth.ownerObjectId;
    const directPiAuth = createPiAuth(config.auth.tenantId, 'C'.repeat(43));
    const directLogger = createLogger({ ...config, logLevel: 'info' } as typeof config, undefined, new Writable({
      write(_chunk, _encoding, done) { done(); },
    }));
    const directPiInputs: ConversationAgentInput[] = [];
    const directControlResults: Array<Record<string, unknown>> = [];
    let directDecisionCalls = 0;
    const directPiAgent: ConversationAgent = {
      async *stream(input) {
        directPiInputs.push(input);
        const toolRes = await directApp.inject({
          method: 'POST',
          url: '/tools/control_windows',
          headers: {
            authorization: `Bearer ${directPiAuth.dispatch.token}`,
            'x-jarvis-message-id': input.messageId,
            'x-jarvis-pi': 'turn',
            'content-type': 'application/json',
          },
          payload: { request: input.text },
        });
        directControlResults.push(toolRes.json() as Record<string, unknown>);
        yield 'Scrolled down.';
      },
    };
    const directMessages: Array<{ id: string; sessionId: string; role: 'dan' | 'jarvis'; text: string; model: string | null; at: Date }> = [];
    const directApp = buildApp(config, directLogger, {
      modules: [
        coreModule,
        createConversationModule(),
        createBrowserAgentModule(createBrowserAgent(
          { decide: async () => ({ operation: 'scroll_down', targetIndex: 0, confidence: 0.96, completesGoal: true }) },
          { generateText: async () => null, verifyCompletion: async () => ({ status: 'not_complete' }) },
        )),
      ],
      auth: async () => ({ objectId: directOwner, tenantId: config.auth.tenantId, displayName: 'Owner' }),
      conversationStore: {
        getSession: async (id: string) => ({ id, channel: 'chat', language: 'en', startedAt: new Date(), endedAt: null }),
        addMessage: async (m: { sessionId: string; role: 'dan' | 'jarvis'; text: string; model: string | null }) => {
          const message = { id: String(100_000 + (chatMessageIds += 1)), ...m, at: new Date() };
          directMessages.push(message);
          return message;
        },
        getHistory: async () => ({ messages: directMessages }),
        getDanMessagesAfter: async () => [],
        readRecentUserMessages: async () => [],
      } as unknown as ConversationStore,
      piAgent: directPiAgent,
      piAuth: directPiAuth,
      reflexClassifier: {
        classify: async (_text, targets) => {
          directDecisionCalls += 1;
          return {
            addressed: true,
            intent: 'action',
            confidence: 0.95,
            needsConfirmation: false,
            wholeRequest: true,
            target: targets.find(({ choice }) => choice === 'browser_shared_page') ?? null,
          };
        },
      },
      toolCallStore: { record: async () => undefined } as unknown as ToolCallStore,
    });
    apps.push(directApp);
    const directLease = randomUUID();
    const directConn: { sessionId: string } = directApp.workspaceCommands.connect(directOwner, (event, data) => {
      if (event === 'workspace-command' && 'command' in data) {
        setImmediate(() => directApp.workspaceCommands.acknowledge(directOwner, directConn.sessionId, data.command.commandId, true));
      }
      return true;
    }, false, directLease);
    directApp.workspaceCommands.updateSnapshot(directOwner, directConn.sessionId, {
      device: { kind: 'desktop' }, windows: [{ viewId: directTab, title: 'DR' }], contextPanelOpen: false,
    } as WorkspaceSnapshot, directLease);
    directApp.workspaceCommands.windowsBrowser.connect(directOwner, directConn.sessionId, (frame) => {
      if (frame.kind === 'cancel') return true;
      directScrollOps.push(frame);
      setImmediate(() => {
        if (frame.kind === 'act') {
          directApp.workspaceCommands.windowsBrowser.receipt(
            directOwner, directConn.sessionId, frame.id, frame.tabId, true,
            { acted: true, action: 'scroll' },
          );
          return;
        }
        directInspects += 1;
        directApp.workspaceCommands.windowsBrowser.receipt(
          directOwner, directConn.sessionId, frame.id, frame.tabId, true,
          {
            tabId: directTab,
            snapshotId: directInspects === 1 ? directSnapshotId : randomUUID(),
            title: 'DR',
            url: 'https://www.dr.dk/',
            elements: [
              { index: 0, role: 'scroll area', name: 'Page', value: directInspects === 1 ? 'more below' : 'more above and below' },
              { index: 1, role: 'link', name: 'Nyheder', value: '' },
            ],
          },
        );
      });
      return true;
    });
    const res = await directApp.inject({
      method: 'POST',
      url: '/conversation/sessions/758/turns',
      headers: { authorization: 'Bearer a.b.c', 'content-type': 'application/json' },
      payload: {
        text: 'Scroll down on the page',
        windowsOrigin: { sessionId: directConn.sessionId, surface: 'browser', tabId: directTab },
        sharedScreenContext: { screenDescription: 'DR', windowsTab: { id: directTab, grant: directGrant } },
      },
    });
    expect(res.statusCode).toBe(200);
    expect(directDecisionCalls).toBe(1);
    expect(directPiInputs).toHaveLength(1);
    expect(directScrollOps.map((op) => op.kind)).toEqual(['inspect', 'act', 'inspect']);
    expect(directScrollOps[1]).toMatchObject({
      kind: 'act',
      tabId: directTab,
      input: { action: 'scroll', direction: 'down', elementIndex: 0, snapshotId: directSnapshotId },
    });
    expect(directControlResults).toEqual([
      expect.objectContaining({
        outcome: 'ok',
        result: expect.objectContaining({ ok: true, dispatched: true, message: 'Scrolled down.' }),
      }),
    ]);
    expect(res.body).toContain('Scrolled down.');
  });

  it('exercises real createJevReflexClassifier transport, independent System One questions, bare/spoken domains, postconditions, scale/limits, timeout, and auth guards (#2553)', async () => {
    const decisionTarget: DecisionTarget = {
      provider: 'jev',
      endpoint: 'https://decision.test/v1/systemone',
      model: 'system-one-test',
      token: 'test-token',
    };
    const jsonResponse = (answers: Record<string, unknown>, status = 200) => new Response(
      JSON.stringify({ answers }),
      { status, headers: { 'content-type': 'application/json' } },
    );
    const ownerId = 'dan-real-classifier';
    const clientId = randomUUID();
    const tabId = `web-${randomUUID()}`;
    const grant = randomUUID();
    const sentBodies: Array<Record<string, unknown>> = [];
    let nextAnswers: (body: Record<string, unknown>) => Response = () => jsonResponse({});

    const classifier = createJevReflexClassifier(
      async () => decisionTarget,
      (async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        sentBodies.push(body);
        return nextAnswers(body);
      }) as typeof fetch,
    );

    const panelCalls: Array<Record<string, unknown>> = [];
    const browserTool: RegisteredTool = {
      name: 'browser_do',
      description: 'Browser automation',
      moduleId: 'core',
      reflexSafe: true,
      inputSchema: {
        type: 'object',
        properties: {
          goal: { type: 'string' },
          url: { type: 'string' },
          newTab: { type: 'boolean' },
        },
        required: ['goal'],
        additionalProperties: false,
      },
      execute: async (input) => {
        const raw = input as Record<string, unknown>;
        panelCalls.push(raw);
        if (typeof raw.url === 'string') {
          return {
            status: 'completed',
            acted: false,
            navigated: true,
            browser: 'internal browser',
            tabId,
            steps: 1,
            result: `Opened ${raw.url}`,
          };
        }
        return {
          status: 'completed',
          actionOutcome: 'clicked',
          acted: true,
          browser: 'shared internal browser tab',
          tabId,
          steps: 1,
          // Untrusted page text inside result/observed must never be echoed into browserSharedTerminal.
          result: 'Clicked button "INJECTED PAGE TEXT DO NOT ECHO" in shared internal browser tab.',
        };
      },
    };
    const pcMediaCalls: unknown[] = [];
    const pcMediaTool: RegisteredTool = {
      name: 'pc_media',
      moduleId: 'core',
      description: 'Control PC media playback',
      reflexSafe: true,
      inputSchema: { type: 'object', properties: { action: { type: 'string' } }, required: ['action'], additionalProperties: false },
      execute: async (input) => { pcMediaCalls.push(input); return { ok: true }; },
    };
    const pauseTaskTool: RegisteredTool = {
      name: 'pause_task',
      moduleId: 'core',
      description: 'Pause the active task',
      reflexSafe: true,
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      execute: async () => ({ ok: true }),
    };
    const extraSafeTool: RegisteredTool = {
      name: 'quick_status',
      moduleId: 'core',
      description: 'Quick safe utility check',
      reflexSafe: true,
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      execute: async () => ({ ok: true }),
    };
    const extra2563Calls: unknown[] = [];
    const extra2563Tool: RegisteredTool = {
      name: 'windows_show_data',
      moduleId: 'core',
      description: 'Show app data (#2563 provider extension)',
      reflexSafe: true,
      inputSchema: { type: 'object', properties: { view: { type: 'string' } }, required: ['view'], additionalProperties: false },
      execute: async (input) => { extra2563Calls.push(input); return { ok: true }; },
    };
    const allTools = [workspaceCommandTool, browserTool, pcMediaTool, pauseTaskTool, extraSafeTool, extra2563Tool];
    const wsCommandsSent: Array<Record<string, unknown>> = [];
    const wsBroker = new WorkspaceCommandBroker();
    const wsConn = wsBroker.connect(ownerId, (event, data) => {
      if (event === 'workspace-command' && 'command' in data) {
        wsCommandsSent.push(data.command as unknown as Record<string, unknown>);
        setImmediate(() => wsBroker.acknowledge(ownerId, wsConn.sessionId, data.command.commandId, true));
      }
      return true;
    }, false, clientId);
    const maxWindows = Array.from({ length: 32 }, (_, i) => ({
      viewId: i === 31 ? tabId : `win-${i + 1}`,
      title: `Window ${i + 1}`,
      minimised: i % 3 === 0,
    }));
    const maxVisible = Array.from({ length: 40 }, (_, i) => ({
      ref: `vis-${i + 1}`,
      label: `Visible control ${i + 1}`,
      actions: ['open', 'select', 'resume'] as const,
    }));
    const maxRecent = Array.from({ length: 10 }, (_, i) => ({
      ref: `rec-${i + 1}`,
      label: `Recent item ${i + 1}`,
      actions: ['open', 'select', 'resume'] as const,
    }));
    wsBroker.updateSnapshot(ownerId, wsConn.sessionId, {
      device: { kind: 'desktop' },
      windows: maxWindows,
      contextPanelOpen: true,
      controlContext: { revision: 'r-max', surface: 'notes', targets: maxVisible, recent: maxRecent },
    }, clientId);

    const provide2563Targets: WindowsCommandTargetProvider = () => [{
      choice: 'ext_2563_show_today',
      tool: extra2563Tool,
      arguments: { view: 'today' },
      description: 'Show today summary (#2563 extension)',
      windowsCommand: true,
      turnReply: () => 'Showed today summary.',
      turnStatus: () => 'completed',
      turnScope: 'show today summary',
    }];
    const makeRequest = (overrides: { principal?: { objectId: string } | undefined; toolCallStore?: ToolCallStore | undefined; shared?: boolean } = {}) => ({
      headers: {},
      principal: 'principal' in overrides ? overrides.principal : { objectId: ownerId },
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
      routeOptions: { url: '/conversation/sessions/1/turns' },
      ...(overrides.shared ? {
        requireSharedScreenContext: true,
        sharedScreenContext: { screenDescription: 'Example', windowsTab: { id: tabId, grant } },
      } : {}),
      compileValidationSchema: () => () => true,
      server: {
        ownerObjectId: ownerId,
        workspaceCommands: wsBroker,
        jarvisTools: {
          list: () => allTools,
          get: (name: string) => allTools.find((t) => t.name === name),
        },
        jarvisActivityHub: { publish: () => {} },
        systemHealthDiagnostics: { record: () => {} },
        toolCallStore: 'toolCallStore' in overrides ? overrides.toolCallStore : { record: async () => {} },
      },
    }) as unknown as FastifyRequest;
    const chatTurn = (source: 'chat' | 'voice-final' = 'chat') => ({
      source,
      budgetMs: 5_000,
      extraWindowsTargets: provide2563Targets,
    });

    const desktopOrigin: WindowsTurnOrigin = { clientId, ownerId, surface: 'desktop' };
    const sharedOrigin: WindowsTurnOrigin = { clientId, ownerId, surface: 'browser', tabId, grant };

    const partitionedAnswers = (
      body: Record<string, unknown>,
      overrides: {
        route: string;
        wholeRequest?: number;
        partitionOverrides?: Record<string, { choice: string; confidence?: number }>;
        extra?: Record<string, unknown>;
      },
    ) => {
      const questions = body.questions as Record<string, { type: string; criteria?: Record<string, string> }>;
      const answers: Record<string, unknown> = {
        addressed: { type: 'noul', noul: 0.99 },
        intent: { type: 'choice', choice: 'action', confidence: 0.98 },
        target: { type: 'choice', choice: overrides.route, confidence: 0.97 },
        whole_request: { type: 'noul', noul: overrides.wholeRequest ?? 0.98 },
        needs_confirmation: { type: 'noul', noul: 0.01 },
      };
      for (const key of Object.keys(questions)) {
        if (key.startsWith('target_')) {
          const picked = overrides.partitionOverrides?.[key];
          answers[key] = { type: 'choice', choice: picked?.choice ?? 'none', confidence: picked?.confidence ?? 0.97 };
        } else if (key.startsWith('spoken_domain_')) {
          answers[key] = { type: 'choice', choice: 'none', confidence: 0.99 };
        }
      }
      return jsonResponse({ ...answers, ...(overrides.extra ?? {}) });
    };

    // 1. Worst-case outbound request: 32 windows + 40 visible + 10 recent + nav/settings + browser (shared + trusted +
    //    4 explicit URLs + spoken) + PC media + extra safe tools + #2563 provider + terminal choices.
    //    Must fit in ONE Decision request with EVERY choice question <= 255 options (provider schema max) and ZERO clipping!
    const fourUrlsText = 'open https://a.example.org https://b.example.org https://c.example.org https://d.example.org/docs?q=1#top';
    let lastWindowChoice = '';
    let lastVisibleChoice = '';
    let lastRecentChoice = '';
    let fourthUrlChoice = '';
    nextAnswers = (body) => {
      const questions = body.questions as Record<string, { type: string; criteria?: Record<string, string> }>;
      const allOfferedEntries: Array<[string, string, string]> = [];
      for (const [qKey, q] of Object.entries(questions)) {
        if (!qKey.startsWith('target_') || !q.criteria) continue;
        for (const [cKey, desc] of Object.entries(q.criteria)) {
          if (cKey !== 'none' && !cKey.startsWith('windows_command_')) {
            allOfferedEntries.push([qKey, cKey, desc]);
          }
        }
      }
      lastWindowChoice = allOfferedEntries.find(([q, , d]) => q.startsWith('target_windows') && d.includes(tabId) && d.includes('"operation":"focus"'))?.[1] ?? '';
      lastVisibleChoice = allOfferedEntries.find(([q, , d]) => q.startsWith('target_controls') && d.includes('"ref":"vis-40"') && d.includes('"action":"open"'))?.[1] ?? '';
      lastRecentChoice = allOfferedEntries.find(([q, , d]) => q.startsWith('target_controls') && d.includes('"ref":"rec-10"') && d.includes('"action":"resume"'))?.[1] ?? '';
      fourthUrlChoice = allOfferedEntries.find(([q, , d]) => q.startsWith('target_app') && d.includes('https://d.example.org/docs?q=1#top') && !d.includes('"newTab":true'))?.[1] ?? '';
      return partitionedAnswers(body, {
        route: 'group_app',
        partitionOverrides: { target_app: { choice: fourthUrlChoice } },
      });
    };
    const callsBeforeMax = sentBodies.length;
    const fourthUrlRes = await windowsTurn.run(sharedOrigin, () =>
      runReflexTurn(makeRequest({ shared: true }), classifier, fourUrlsText, '99001', AbortSignal.timeout(5_000), chatTurn('chat')));
    expect(sentBodies.length).toBe(callsBeforeMax + 1);
    {
      const maxBody = sentBodies.at(-1)!;
      const questions = maxBody.questions as Record<string, { type: string; instructions?: string; criteria?: Record<string, string> }>;
      expect(maxDecisionChoices).toBe(255);
      // Every single `choice` question in the outbound Decision request must obey the 255-option provider hard limit.
      for (const [qKey, q] of Object.entries(questions)) {
        if (q.type === 'choice' && q.criteria) {
          expect(Object.keys(q.criteria).length, `question ${qKey} option count`).toBeLessThanOrEqual(255);
          expect(Object.keys(q.criteria).length, `question ${qKey} option count`).toBeLessThanOrEqual(maxDecisionChoices);
        }
      }
      const allOfferedEntries: Array<[string, string, string]> = [];
      for (const [qKey, q] of Object.entries(questions)) {
        if (!qKey.startsWith('target_') || !q.criteria) continue;
        for (const [cKey, desc] of Object.entries(q.criteria)) {
          if (cKey !== 'none' && !cKey.startsWith('windows_command_')) {
            allOfferedEntries.push([qKey, cKey, desc]);
          }
        }
      }
      expect(allOfferedEntries.length).toBeGreaterThan(380);
      expect(lastWindowChoice).not.toBe('');
      expect(lastVisibleChoice).not.toBe('');
      expect(lastRecentChoice).not.toBe('');
      expect(fourthUrlChoice).not.toBe('');
      expect(allOfferedEntries.some(([q, c]) => q.startsWith('target_app') && c === 'browser_shared_page')).toBe(true);
      expect(allOfferedEntries.some(([q, c]) => q.startsWith('target_app') && c === 'ext_2563_show_today')).toBe(true);
      expect(allOfferedEntries.some(([q, , d]) => q.startsWith('target_app') && d.includes('go to the Jarvis '))).toBe(true);
      expect(allOfferedEntries.some(([q, , d]) => q.startsWith('target_app') && d.includes('section of Jarvis settings'))).toBe(true);
      expect(allOfferedEntries.some(([q, , d]) => q.startsWith('target_tools') && d.includes('"action":"play_pause"'))).toBe(true);
      expect(allOfferedEntries.some(([q, , d]) => q.startsWith('target_tools') && d.includes('pause_task'))).toBe(true);
      expect(allOfferedEntries.some(([q, , d]) => q.startsWith('target_tools') && d.includes('quick_status'))).toBe(true);
      expect(Buffer.byteLength(JSON.stringify(maxBody))).toBeLessThanOrEqual(maxDecisionRequestBytes);
      // Independent System One questions read only shared `state`, never reference sibling questions.
      expect(questions.whole_request?.instructions).not.toMatch(/listed choices|target criteria|target question|you chose/iu);
      expect(questions.whole_request?.instructions).toMatch(/missing, ambiguous, or unsupported/iu);
      expect(questions.target?.instructions).not.toMatch(/parallel category question|sibling/iu);
    }
    expect(fourthUrlRes).toMatchObject({ tool: 'browser_do', terminalStatus: 'completed', reply: 'Opened d.example.org.' });
    expect(panelCalls.at(-1)).toEqual({ goal: 'Open https://d.example.org/docs?q=1#top', url: 'https://d.example.org/docs?q=1#top' });

    // 1b. Selecting late targets across partitioned domains (32nd window, 40th visible control, 10th recent control,
    //     #2563 extension target) — each resolves in 1 single Decision call.
    nextAnswers = (body) => partitionedAnswers(body, {
      route: 'group_windows',
      partitionOverrides: { target_windows: { choice: lastWindowChoice } },
    });
    const win32Res = await windowsTurn.run(desktopOrigin, () =>
      runReflexTurn(makeRequest(), classifier, 'focus Window 32', '99001a', AbortSignal.timeout(5_000), chatTurn('chat')));
    expect(win32Res).toMatchObject({ tool: 'workspace_command', terminalStatus: 'completed' });
    expect(wsCommandsSent.at(-1)).toMatchObject({ operation: 'focus', viewId: tabId });

    nextAnswers = (body) => partitionedAnswers(body, {
      route: 'group_controls',
      partitionOverrides: { target_controls: { choice: lastVisibleChoice } },
    });
    const vis40Res = await windowsTurn.run(desktopOrigin, () =>
      runReflexTurn(makeRequest(), classifier, 'open Visible control 40', '99001b', AbortSignal.timeout(5_000), chatTurn('chat')));
    expect(vis40Res).toMatchObject({ tool: 'workspace_command', terminalStatus: 'completed' });
    expect(wsCommandsSent.at(-1)).toMatchObject({ operation: 'control', ref: 'vis-40', action: 'open' });

    nextAnswers = (body) => partitionedAnswers(body, {
      route: 'group_controls',
      partitionOverrides: { target_controls: { choice: lastRecentChoice } },
    });
    const rec10Res = await windowsTurn.run(desktopOrigin, () =>
      runReflexTurn(makeRequest(), classifier, 'resume Recent item 10', '99001c', AbortSignal.timeout(5_000), chatTurn('chat')));
    expect(rec10Res).toMatchObject({ tool: 'workspace_command', terminalStatus: 'completed' });
    expect(wsCommandsSent.at(-1)).toMatchObject({ operation: 'control', ref: 'rec-10', action: 'resume' });

    nextAnswers = (body) => partitionedAnswers(body, {
      route: 'group_app',
      partitionOverrides: { target_app: { choice: 'ext_2563_show_today' } },
    });
    const ext2563Res = await windowsTurn.run(desktopOrigin, () =>
      runReflexTurn(makeRequest(), classifier, 'show today summary', '99001d', AbortSignal.timeout(5_000), chatTurn('chat')));
    expect(ext2563Res).toMatchObject({ tool: 'windows_show_data', terminalStatus: 'completed', reply: 'Showed today summary.' });
    expect(extra2563Calls).toEqual([{ view: 'today' }]);

    // 1c. Partitioned missing, in-group ambiguous, and cross-domain conflict paths: never guess, 0 dispatches, 1 call.
    const wsCountBeforeTerminals = wsCommandsSent.length;
    nextAnswers = (body) => partitionedAnswers(body, {
      route: 'group_controls',
      partitionOverrides: { target_controls: { choice: windowsTerminalChoices.missing } },
    });
    expect(await windowsTurn.run(desktopOrigin, () =>
      runReflexTurn(makeRequest(), classifier, 'open the 99th item', '99001e', AbortSignal.timeout(5_000), chatTurn('chat'))))
      .toMatchObject({ tool: 'windows_command', outcome: 'refused', terminalStatus: 'missing' });

    nextAnswers = (body) => partitionedAnswers(body, {
      route: 'group_controls',
      partitionOverrides: { target_controls: { choice: 'none' } },
    });
    expect(await windowsTurn.run(desktopOrigin, () =>
      runReflexTurn(makeRequest(), classifier, 'open missing control', '99001f', AbortSignal.timeout(5_000), chatTurn('chat'))))
      .toMatchObject({ tool: 'windows_command', outcome: 'refused', terminalStatus: 'missing' });

    // Cross-domain conflict: router chooses group_windows, BOTH target_windows and target_controls pick concrete targets -> ambiguous!
    nextAnswers = (body) => partitionedAnswers(body, {
      route: 'group_windows',
      partitionOverrides: {
        target_windows: { choice: lastWindowChoice },
        target_controls: { choice: lastVisibleChoice },
      },
    });
    expect(await windowsTurn.run(desktopOrigin, () =>
      runReflexTurn(makeRequest(), classifier, 'open Window 32', '99001g', AbortSignal.timeout(5_000), chatTurn('chat'))))
      .toMatchObject({ tool: 'windows_command', outcome: 'refused', terminalStatus: 'ambiguous' });
    expect(wsCommandsSent).toHaveLength(wsCountBeforeTerminals);

    // 2. Spoken domain (`open D R dot D K in a new tab`) in partitioned mode: resolved inside the single Decision pass via
    //    bounded owner-text span/separator choices (zero hardcoded separator dictionary), opening a new unshared tab.
    nextAnswers = (body) => {
      const questions = body.questions as Record<string, { instructions?: string; criteria?: Record<string, string> }>;
      const sepChoice = Object.entries(questions.spoken_domain_separator?.criteria ?? {})
        .find(([k, label]) => k !== 'none' && label === 'Separator token "dot"')?.[0];
      return partitionedAnswers(body, {
        route: 'group_app',
        wholeRequest: 0.97,
        partitionOverrides: { target_app: { choice: spokenWebChoices.newTab, confidence: 0.96 } },
        extra: {
          spoken_domain_start: { type: 'choice', choice: 'tok_1', confidence: 0.98 },
          spoken_domain_end: { type: 'choice', choice: 'tok_5', confidence: 0.98 },
          spoken_domain_separator: { type: 'choice', choice: sepChoice ?? 'none', confidence: 0.98 },
        },
      });
    };
    const spokenRes = await windowsTurn.run(desktopOrigin, () =>
      runReflexTurn(makeRequest(), classifier, 'open D R dot D K in a new tab', '99002', AbortSignal.timeout(5_000), chatTurn('voice-final')));
    {
      const spokenQuestions = (sentBodies.at(-1)!.questions) as Record<string, { instructions?: string; criteria?: Record<string, string> }>;
      expect(spokenQuestions.spoken_domain_start?.criteria).toBeDefined();
      expect(spokenQuestions.spoken_domain_end?.criteria).toBeDefined();
      expect(spokenQuestions.spoken_domain_separator?.criteria).toBeDefined();
      expect(spokenQuestions.spoken_domain_start?.instructions).not.toMatch(/target|you chose|sibling/iu);
    }
    expect(spokenRes).toMatchObject({ tool: 'browser_do', terminalStatus: 'completed', reply: 'Opened dr.dk in a new tab.' });
    expect(panelCalls.at(-1)).toEqual({ goal: 'Open https://dr.dk/', url: 'https://dr.dk/', newTab: true });

    // 3. Uncertain whole_request scores (0.5 and mixed-command 0.15) MUST NEVER execute any action:
    //    Windows commands resolve as terminal `ambiguous` (0 dispatches, 0 PI fallback) and non-turnReply tools (pc_media) skip cleanly.
    const beforeUncertain = panelCalls.length;
    nextAnswers = (body) => partitionedAnswers(body, {
      route: windowsTerminalChoices.missing,
      wholeRequest: 0.5,
    });
    const uncertainRes = await windowsTurn.run(desktopOrigin, () =>
      runReflexTurn(makeRequest(), classifier, 'open the missing draft', '99003', AbortSignal.timeout(5_000), chatTurn('chat')));
    expect(uncertainRes).toMatchObject({
      tool: 'windows_command',
      outcome: 'refused',
      terminalStatus: 'ambiguous',
      result: { status: 'refused', reason: 'ambiguous' },
    });
    nextAnswers = (body) => partitionedAnswers(body, {
      route: 'group_app',
      wholeRequest: 0.15,
      partitionOverrides: { target_app: { choice: 'open_web_url' } },
    });
    const mixed015Win = await windowsTurn.run(desktopOrigin, () =>
      runReflexTurn(makeRequest(), classifier, 'open dr.dk and also check my tasks', '99003b', AbortSignal.timeout(5_000), chatTurn('chat')));
    expect(mixed015Win).toMatchObject({
      tool: 'windows_command',
      outcome: 'refused',
      terminalStatus: 'ambiguous',
      result: { status: 'refused', reason: 'ambiguous' },
    });
    nextAnswers = (body) => {
      const questions = body.questions as Record<string, { criteria?: Record<string, string> }>;
      const mediaChoice = Object.entries(questions.target_tools?.criteria ?? {})
        .find(([, desc]) => desc.includes('"action":"play_pause"'))?.[0] ?? '';
      return partitionedAnswers(body, {
        route: 'group_tools',
        wholeRequest: 0.15,
        partitionOverrides: { target_tools: { choice: mediaChoice } },
      });
    };
    const mixed015Media = await windowsTurn.run(desktopOrigin, () =>
      runReflexTurn(makeRequest(), classifier, 'pause music and summarize my calendar', '99003c', AbortSignal.timeout(5_000), chatTurn('chat')));
    expect(mixed015Media).toBeNull();
    expect(panelCalls).toHaveLength(beforeUncertain);
    expect(pcMediaCalls).toHaveLength(0);

    // 4. Confident separate analysis (`whole_request: 0.04`) and ordinary conversation (`main_agent`) return null so PI handles them.
    nextAnswers = (body) => partitionedAnswers(body, {
      route: 'group_app',
      wholeRequest: 0.04,
      partitionOverrides: { target_app: { choice: 'open_web_url' } },
    });
    const analysisRes = await windowsTurn.run(desktopOrigin, () =>
      runReflexTurn(makeRequest(), classifier, 'open dr.dk and summarize the news', '99004', AbortSignal.timeout(5_000), chatTurn('chat')));
    expect(analysisRes).toBeNull();
    expect(panelCalls).toHaveLength(beforeUncertain);

    // 5. Real shared-page BrowserTaskResult: server-authored reply never echoes untrusted page text from result/observed.
    nextAnswers = (body) => partitionedAnswers(body, {
      route: 'group_app',
      partitionOverrides: { target_app: { choice: 'browser_shared_page' } },
    });
    const sharedRes = await windowsTurn.run(sharedOrigin, () =>
      runReflexTurn(makeRequest({ shared: true }), classifier, 'Click the button', '99005', AbortSignal.timeout(5_000), chatTurn('chat')));
    expect(sharedRes).toMatchObject({
      tool: 'browser_do',
      terminalStatus: 'completed',
      reply: 'Clicked.',
    });
    expect(sharedRes?.reply).not.toContain('INJECTED PAGE TEXT');

    // Direct browserSharedTerminal coverage across real BrowserTaskResult shapes without echoing untrusted text.
    const poison = 'UNTRUSTED <script>alert(1)</script> PAGE TEXT';
    expect(browserSharedTerminal('ok', { status: 'completed', actionOutcome: 'scrolled_up', result: poison }))
      .toEqual({ status: 'completed', reply: 'Scrolled up.' });
    expect(browserSharedTerminal('ok', { status: 'not_completed', actionOutcome: 'at_bottom', acted: false, result: poison }))
      .toEqual({ status: 'failed', reply: 'Already at the bottom.' });
    expect(browserSharedTerminal('ok', { status: 'not_completed', actionOutcome: 'at_top', acted: false, result: poison }))
      .toEqual({ status: 'failed', reply: 'Already at the top.' });
    expect(browserSharedTerminal('ok', { status: 'unverified', actionOutcome: 'scroll_down_unverified', acted: true, result: poison }))
      .toEqual({ status: 'unverified', reply: 'Sent scroll down.' });
    expect(browserSharedTerminal('ok', { status: 'unverified', actionOutcome: 'scroll_up_unverified', acted: true, result: poison }))
      .toEqual({ status: 'unverified', reply: 'Sent scroll up.' });
    expect(browserSharedTerminal('ok', { status: 'unverified', actionOutcome: 'acted_unverified', acted: true, result: poison }))
      .toEqual({ status: 'unverified', reply: 'Sent the browser action, but could not confirm the result.' });
    expect(workspaceCommandTerminal('Calendar', { operation: 'navigate' }, 'ok', { applied: false }))
      .toEqual({ status: 'unverified', reply: 'Sent the Windows command.' });
    expect(browserSharedTerminal('ok', { status: 'unverified', actionOutcome: 'click_unchanged', acted: true, result: poison }))
      .toEqual({ status: 'unverified', reply: 'Clicked the control, but the page did not appear to change.' });
    expect(browserSharedTerminal('ok', { status: 'unverified', interstitial: 'login', acted: false, result: poison }))
      .toEqual({ status: 'unverified', reply: 'Reached a sign-in page and stopped.' });
    expect(browserSharedTerminal('ok', { status: 'unverified', actionOutcome: 'acted_unverified', interstitial: 'error', acted: true, result: poison }))
      .toEqual({ status: 'unverified', reply: 'Acted on the page, but reached an error page.' });
    expect(browserSharedTerminal('ok', { status: 'unverified', actionOutcome: 'acted_unverified', interstitial: 'login', acted: true, result: poison }))
      .toEqual({ status: 'unverified', reply: 'Acted on the page, but reached a sign-in page.' });
    expect(browserSharedTerminal('ok', { status: 'unverified', actionOutcome: 'acted_unverified', interstitial: 'consent', acted: true, result: poison }))
      .toEqual({ status: 'unverified', reply: 'Acted on the page, but reached a consent page.' });

    // Owner-facing control/browser replies stay non-empty (no PI re-execution), concise, and free of gratuitous
    // self-verification or no-retry narration while preserving exact terminal statuses (#2594 / #2563).
    const gratuitousNarration = /\b(?:I did not (?:try|scroll|click(?: it)?) again|Nothing was retried|I did nothing else|I left it there without clicking anything)\b/iu;
    const ownerReplies = [
      webOpenTerminal('YouTube', 'ok', { status: 'completed', navigated: true }),
      webOpenTerminal('YouTube', 'ok', { status: 'unverified', navigated: true }),
      webOpenTerminal('YouTube', 'ok', { status: 'unverified', navigated: true, interstitial: 'login' }),
      webOpenTerminal('YouTube', 'ok', { status: 'unverified', navigated: false }),
      webOpenTerminal('YouTube', 'error', { failure: 'Opened https://www.youtube.com/ in the internal browser, then reached the 90-second time limit.' }),
      webOpenTerminal('YouTube', 'error', { outcomeUnknown: true }),
      webOpenTerminal('YouTube', 'error', {}),
      webOpenTerminal('YouTube', 'refused', {}),
      browserSharedTerminal('ok', { status: 'completed', actionOutcome: 'scrolled_down' }),
      browserSharedTerminal('ok', { status: 'completed', actionOutcome: 'continuous_scroll_stopped' }),
      browserSharedTerminal('ok', { status: 'completed', actionOutcome: 'observed' }),
      browserSharedTerminal('ok', { status: 'unverified', actionOutcome: 'scroll_up_unverified' }),
      browserSharedTerminal('ok', { status: 'unverified', actionOutcome: 'acted_unverified' }),
      browserSharedTerminal('ok', { status: 'not_completed', actionOutcome: 'not_completed' }),
      browserSharedTerminal('error', { outcomeUnknown: true }),
      browserSharedTerminal('error', {}),
      workspaceCommandTerminal('Settings', { operation: 'navigate' }, 'ok', { applied: true }),
      workspaceCommandTerminal('Settings', { operation: 'navigate' }, 'ok', { applied: false }),
      workspaceCommandTerminal('Settings', { operation: 'navigate' }, 'error', { outcomeUnknown: true }),
      workspaceCommandTerminal('Settings', { operation: 'navigate' }, 'error', {}),
      workspaceCommandTerminal('Settings', { operation: 'navigate' }, 'refused', {}),
    ];
    for (const resolution of ownerReplies) {
      expect(resolution.reply.trim().length, resolution.reply).toBeGreaterThan(0);
      expect(resolution.reply).not.toMatch(gratuitousNarration);
    }
    for (const status of ['missing', 'ambiguous', 'unsupported'] as const) {
      const reply = windowsNoExecReply(status, 'desktop');
      expect(reply.trim().length, status).toBeGreaterThan(0);
      expect(reply).not.toMatch(gratuitousNarration);
    }

    // 6. Auth & audit guards enforced BEFORE no-exec terminal (missing principal or toolCallStore returns null, 0 dispatches).
    nextAnswers = (body) => partitionedAnswers(body, { route: windowsTerminalChoices.missing });
    const noPrincipal = await windowsTurn.run(desktopOrigin, () =>
      runReflexTurn(makeRequest({ principal: undefined }), classifier, 'open missing item', '99006', AbortSignal.timeout(5_000), chatTurn('chat')));
    expect(noPrincipal).toBeNull();
    const noAudit = await windowsTurn.run(desktopOrigin, () =>
      runReflexTurn(makeRequest({ toolCallStore: undefined }), classifier, 'open missing item', '99007', AbortSignal.timeout(5_000), chatTurn('chat')));
    expect(noAudit).toBeNull();

    // 7. Provider option/size caps & timeout behavior.
    const capFetch = vi.fn<typeof fetch>();
    const tightChoiceClassifier = createJevReflexClassifier(async () => decisionTarget, capFetch, { maxChoices: 2 });
    // 20 targets at maxChoices=2 would need 20 single-target chunks, exceeding the 12-partition ceiling; must fail locally without clipping or calling Decision.
    const dummyTargets = Array.from({ length: 20 }, (_, i) => ({
      choice: `c_${i}`, tool: browserTool, arguments: { goal: `g${i}` },
    }));
    expect(await tightChoiceClassifier.classify('open', dummyTargets, AbortSignal.timeout(1_000)))
      .toMatchObject({ failure: 'invalid_answer', provider: 'jev' });
    const tightSizeClassifier = createJevReflexClassifier(async () => decisionTarget, capFetch, { maxRequestBytes: 64 });
    expect(await tightSizeClassifier.classify('open', dummyTargets.slice(0, 1), AbortSignal.timeout(1_000)))
      .toMatchObject({ failure: 'invalid_answer', provider: 'jev' });
    expect(capFetch).not.toHaveBeenCalled();

    const http400Classifier = createJevReflexClassifier(
      async () => decisionTarget,
      (async () => new Response('too many options', { status: 400 })) as typeof fetch,
    );
    expect(await http400Classifier.classify('open', dummyTargets.slice(0, 1), AbortSignal.timeout(1_000)))
      .toMatchObject({ failure: 'http_400', provider: 'jev' });

    const timeoutClassifier = createJevReflexClassifier(
      async () => decisionTarget,
      ((_url, init) => new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason ?? new Error('aborted')));
      })) as typeof fetch,
      { requestTimeoutMs: 25 },
    );
    expect(await timeoutClassifier.classify('open', dummyTargets.slice(0, 1), AbortSignal.timeout(5_000)))
      .toMatchObject({ failure: 'timeout', provider: 'jev' });

    // 8. Independent `completes_goal` question + postcondition anti-repeat on unchanged click & scroll even when completesGoal is false.
    const plannerBodies: Array<Record<string, unknown>> = [];
    const planner = createJevBrowserPlanner(
      async () => decisionTarget,
      (async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        plannerBodies.push(body);
        return jsonResponse({
          operation: { type: 'choice', choice: 'click', confidence: 0.96 },
          completes_goal: { type: 'noul', noul: 0.95 },
          target_click: { type: 'choice', choice: 'element_0', confidence: 0.95 },
          target_type: { type: 'choice', choice: 'none', confidence: 0.95 },
          target_select: { type: 'choice', choice: 'none', confidence: 0.95 },
          target_scroll: { type: 'choice', choice: 'none', confidence: 0.95 },
          text_source: { type: 'choice', choice: 'none', confidence: 0.95 },
          key_sequence: { type: 'choice', choice: 'none', confidence: 0.95 },
        });
      }) as typeof fetch,
    );
    const planned = await planner.decide({
      goal: 'Click Continue',
      snapshot: {
        tabId, snapshotId: 's1', url: 'https://example.org/', title: 'Example',
        elements: [{ index: 0, role: 'button', name: 'Continue', value: '' }],
      },
      step: 1,
      previousActions: [],
    }, AbortSignal.timeout(1_000));
    expect(planned).toMatchObject({ operation: 'click', targetIndex: 0, completesGoal: true });
    const plannerQuestions = plannerBodies[0]!.questions as Record<string, { instructions?: string }>;
    expect(plannerQuestions.completes_goal?.instructions).not.toMatch(/\boperation\b/iu);

    // Unchanged click with completesGoal: false runs post-action inspect and refuses blind duplicate click on step 2.
    const unchangedClickActs: unknown[] = [];
    let clickInspects = 0;
    let activeFrameHandler: (frame: WindowsBrowserFrame) => void = () => {};
    wsBroker.windowsBrowser.connect(ownerId, wsConn.sessionId, (frame) => {
      if (frame.kind === 'cancel') return true;
      setImmediate(() => activeFrameHandler(frame));
      return true;
    });

    activeFrameHandler = (frame) => {
      if (frame.kind === 'inspect') {
        clickInspects += 1;
        wsBroker.windowsBrowser.receipt(ownerId, wsConn.sessionId, frame.id, frame.tabId, true, {
          tabId, snapshotId: `s-${clickInspects}`, url: 'https://example.org/', title: 'Example',
          elements: [{ index: 0, role: 'button', name: 'Submit', value: '' }],
        });
      } else if (frame.kind === 'act') {
        unchangedClickActs.push(frame.input);
        wsBroker.windowsBrowser.receipt(ownerId, wsConn.sessionId, frame.id, frame.tabId, true, { acted: true, action: frame.input.action });
      }
    };
    const clickAgent = createBrowserAgent(
      { decide: async () => ({ operation: 'click', targetIndex: 0, confidence: 0.96, completesGoal: false }) },
      { generateText: async () => null, verifyCompletion: async () => ({ status: 'complete' }) },
    );
    const clickOutcome = await windowsTurn.run(sharedOrigin, () =>
      clickAgent.runSharedTask({ goal: 'Click Submit', screenDescription: 'Example' }, makeRequest({ shared: true }), AbortSignal.timeout(5_000)));
    expect(unchangedClickActs).toHaveLength(1);
    expect(clickInspects).toBe(2);
    expect(clickOutcome).toMatchObject({ status: 'unverified', actionOutcome: 'click_unchanged', acted: true });

    // Unrelated DOM churn (ticking clock + rotating banner) must NEVER let completesGoal: false or uncertain
    // completesGoal: undefined re-click the exact same unchanged control, while genuinely different menu-item progress works.
    for (const [label, completesGoal] of [['false', false], ['uncertain', undefined]] as const) {
      const churnActs: unknown[] = [];
      let churnInspects = 0;
      activeFrameHandler = (frame) => {
        if (frame.kind === 'inspect') {
          churnInspects += 1;
          wsBroker.windowsBrowser.receipt(ownerId, wsConn.sessionId, frame.id, frame.tabId, true, {
            tabId, snapshotId: `churn-${label}-${churnInspects}`, url: 'https://example.org/', title: 'Example',
            elements: [
              { index: 0, role: 'button', name: 'Submit', value: '' },
              { index: 1, role: 'generic', name: `Clock 12:0${churnInspects}`, value: '' },
              { index: 2, role: 'banner', name: `Live promo ${churnInspects}`, value: '' },
            ],
          });
        } else if (frame.kind === 'act') {
          churnActs.push(frame.input);
          wsBroker.windowsBrowser.receipt(ownerId, wsConn.sessionId, frame.id, frame.tabId, true, { acted: true, action: frame.input.action });
        }
      };
      const churnAgent = createBrowserAgent(
        {
          decide: async () => ({
            operation: 'click',
            targetIndex: 0,
            confidence: 0.96,
            ...(completesGoal === undefined ? {} : { completesGoal }),
          }),
        },
        { generateText: async () => null, verifyCompletion: async () => ({ status: 'complete' }) },
      );
      const churnOutcome = await windowsTurn.run(sharedOrigin, () =>
        churnAgent.runSharedTask({ goal: 'Click Submit', screenDescription: 'Example' }, makeRequest({ shared: true }), AbortSignal.timeout(5_000)));
      expect(churnActs, `DOM churn (${label}) must not re-click unchanged Submit`).toHaveLength(1);
      expect(churnOutcome).toMatchObject({ status: 'unverified', actionOutcome: 'click_unchanged', acted: true });
    }

    // Genuine multi-step menu-item progress under unrelated DOM churn: clicking Menu (unchanged) reveals Export,
    // and step 2 clicks Export (a different control) and completes cleanly.
    const menuActs: Array<Record<string, unknown>> = [];
    let menuInspects = 0;
    let menuStep = 0;
    activeFrameHandler = (frame) => {
      if (frame.kind === 'inspect') {
        menuInspects += 1;
        const elements = menuInspects === 1
          ? [
            { index: 0, role: 'button', name: 'Menu', value: '' },
            { index: 1, role: 'generic', name: 'Clock 12:01', value: '' },
          ]
          : menuInspects === 2
            ? [
              { index: 0, role: 'button', name: 'Menu', value: '' },
              { index: 1, role: 'generic', name: 'Clock 12:02', value: '' },
              { index: 2, role: 'menuitem', name: 'Export', value: '' },
            ]
            : [
              { index: 0, role: 'button', name: 'Menu', value: '' },
              { index: 1, role: 'generic', name: 'Clock 12:03', value: '' },
            ];
        wsBroker.windowsBrowser.receipt(ownerId, wsConn.sessionId, frame.id, frame.tabId, true, {
          tabId, snapshotId: `menu-${menuInspects}`, url: 'https://example.org/', title: 'Example', elements,
        });
      } else if (frame.kind === 'act') {
        menuActs.push(frame.input as unknown as Record<string, unknown>);
        wsBroker.windowsBrowser.receipt(ownerId, wsConn.sessionId, frame.id, frame.tabId, true, { acted: true, action: frame.input.action });
      }
    };
    const menuAgent = createBrowserAgent(
      {
        decide: async () => {
          menuStep += 1;
          return menuStep === 1
            ? { operation: 'click', targetIndex: 0, confidence: 0.96, completesGoal: false }
            : { operation: 'click', targetIndex: 2, confidence: 0.96, completesGoal: true };
        },
      },
      { generateText: async () => null, verifyCompletion: async () => ({ status: 'complete' }) },
    );
    const menuOutcome = await windowsTurn.run(sharedOrigin, () =>
      menuAgent.runSharedTask({ goal: 'Open Menu and click Export', screenDescription: 'Example' }, makeRequest({ shared: true }), AbortSignal.timeout(5_000)));
    expect(menuActs.map((a) => a.elementIndex)).toEqual([0, 2]);
    expect(menuOutcome).toMatchObject({ status: 'completed', actionOutcome: 'clicked', acted: true });

    // Unchanged scroll with completesGoal: false stops after 1 scroll (never blind repeat) while reusing post-action snapshot.
    const unchangedScrollActs: unknown[] = [];
    let scrollInspects = 0;
    activeFrameHandler = (frame) => {
      if (frame.kind === 'inspect') {
        scrollInspects += 1;
        wsBroker.windowsBrowser.receipt(ownerId, wsConn.sessionId, frame.id, frame.tabId, true, {
          tabId, snapshotId: `sc-${scrollInspects}`, url: 'https://example.org/', title: 'Example',
          elements: [{ index: 0, role: 'link', name: 'Story', value: '' }],
        });
      } else if (frame.kind === 'act') {
        unchangedScrollActs.push(frame.input);
        wsBroker.windowsBrowser.receipt(ownerId, wsConn.sessionId, frame.id, frame.tabId, true, { acted: true, action: frame.input.action });
      }
    };
    const scrollAgent = createBrowserAgent(
      { decide: async () => ({ operation: 'scroll_down', confidence: 0.96, completesGoal: false }) },
      { generateText: async () => null, verifyCompletion: async () => ({ status: 'complete' }) },
    );
    const scrollOutcome = await windowsTurn.run(sharedOrigin, () =>
      scrollAgent.runSharedTask({ goal: 'Scroll down', screenDescription: 'Example' }, makeRequest({ shared: true }), AbortSignal.timeout(5_000)));
    expect(unchangedScrollActs).toHaveLength(1);
    expect(scrollInspects).toBe(2);
    expect(scrollOutcome).toMatchObject({ status: 'unverified', actionOutcome: 'scroll_down_unverified', acted: true });

    // Legitimate multi-step progress (step 1 changes page -> step 2 clicks next button -> completes cleanly).
    const multiStepActs: unknown[] = [];
    let multiInspects = 0;
    activeFrameHandler = (frame) => {
      if (frame.kind === 'inspect') {
        multiInspects += 1;
        const payload = multiInspects === 1
          ? { tabId, snapshotId: 'm-1', url: 'https://example.org/step1', title: 'Step 1', elements: [{ index: 0, role: 'button', name: 'Next', value: '' }] }
          : multiInspects === 2
            ? { tabId, snapshotId: 'm-2', url: 'https://example.org/step2', title: 'Step 2', elements: [{ index: 0, role: 'button', name: 'Finish', value: '' }] }
            : { tabId, snapshotId: 'm-3', url: 'https://example.org/done', title: 'Done', elements: [{ index: 0, role: 'link', name: 'Home', value: '' }] };
        wsBroker.windowsBrowser.receipt(ownerId, wsConn.sessionId, frame.id, frame.tabId, true, payload);
      } else if (frame.kind === 'act') {
        multiStepActs.push(frame.input);
        wsBroker.windowsBrowser.receipt(ownerId, wsConn.sessionId, frame.id, frame.tabId, true, { acted: true, action: frame.input.action });
      }
    };
    const multiAgent = createBrowserAgent(
      {
        decide: async (ctx) => {
          if (ctx.step === 1) return { operation: 'click', targetIndex: 0, confidence: 0.96, completesGoal: false };
          if (ctx.step === 2) return { operation: 'click', targetIndex: 0, confidence: 0.96, completesGoal: true };
          return { operation: 'done', confidence: 0.96 };
        },
      },
      { generateText: async () => null, verifyCompletion: async () => ({ status: 'complete' }) },
    );
    const multiOutcome = await windowsTurn.run(sharedOrigin, () =>
      multiAgent.runSharedTask({ goal: 'Click Next then Finish', screenDescription: 'Example' }, makeRequest({ shared: true }), AbortSignal.timeout(5_000)));
    expect(multiStepActs).toHaveLength(2);
    expect(multiInspects).toBe(3);
    expect(multiOutcome).toMatchObject({ status: 'completed', actionOutcome: 'clicked', acted: true, steps: 2 });
  });

  it('resolves language-independent spoken domains via one Decision pass and rejects over-bound or malformed continuations without clipping', async () => {
    const ownerId = 'owner-lang-spoken';
    const clientId = 'desktop-lang';
    const tabId = 'tab-shared-lang';
    const grant = 'grant-shared-lang';
    const decisionTarget: DecisionTarget = {
      provider: 'jev',
      endpoint: 'https://decision.test/v1/systemone',
      model: 'system-one-test',
      token: 'test-token',
    };
    const desktopOrigin: WindowsTurnOrigin = { ownerId, clientId, surface: 'desktop' };
    const sharedOrigin: WindowsTurnOrigin = { ownerId, clientId, surface: 'browser', tabId, grant };
    const panelCalls: Array<Record<string, unknown>> = [];
    const sentBodies: Array<Record<string, unknown>> = [];
    let nextAnswers: (body: Record<string, unknown>) => Response = () => new Response('{}', { status: 500 });

    const browserTool: RegisteredTool = {
      name: 'browser_do',
      moduleId: 'core',
      description: 'Internal browser',
      reflexSafe: true,
      inputSchema: { type: 'object', properties: {} },
      execute: async (input) => {
        const raw = input as Record<string, unknown>;
        panelCalls.push(raw);
        return {
          status: 'completed',
          acted: false,
          navigated: true,
          browser: 'internal browser',
          tabId,
          steps: 1,
          result: `Opened ${String(raw.url ?? '')}`,
        };
      },
    };
    const wsBroker = new WorkspaceCommandBroker();
    const wsConn = wsBroker.connect(ownerId, () => true, false, clientId);
    wsBroker.updateSnapshot(ownerId, wsConn.sessionId, {
      device: { kind: 'desktop' },
      windows: [{ viewId: tabId, title: 'Browser' }],
      contextPanelOpen: true,
    }, clientId);

    const makeRequest = (shared = false, routeUrl = '/conversation/sessions/1/turns') => ({
      headers: {},
      principal: { objectId: ownerId },
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
      routeOptions: { url: routeUrl },
      ...(shared ? {
        requireSharedScreenContext: true,
        sharedScreenContext: { screenDescription: 'Example', windowsTab: { id: tabId, grant } },
      } : {}),
      compileValidationSchema: () => () => true,
      server: {
        ownerObjectId: ownerId,
        workspaceCommands: wsBroker,
        jarvisTools: {
          list: () => [workspaceCommandTool, browserTool],
          get: (name: string) => (name === 'browser_do' ? browserTool : name === 'workspace_command' ? workspaceCommandTool : undefined),
        },
        jarvisActivityHub: { publish: () => {} },
        systemHealthDiagnostics: { record: () => {} },
        toolCallStore: { record: async () => {} },
      },
    }) as unknown as FastifyRequest;
    const jsonResponse = (answers: Record<string, unknown>) =>
      new Response(JSON.stringify({ requestId: 'req-lang', answers }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    const classifier = createJevReflexClassifier(
      async () => decisionTarget,
      (async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        sentBodies.push(body);
        return nextAnswers(body);
      }) as typeof fetch,
    );

    const findSep = (body: Record<string, unknown>, literal: string) => {
      const questions = body.questions as Record<string, { criteria?: Record<string, string> }>;
      return Object.entries(questions.spoken_domain_separator?.criteria ?? {})
        .find(([key, label]) => key !== 'none' && label === `Separator token ${JSON.stringify(literal)}`)?.[0];
    };
    const turnOpts = (source: 'chat' | 'voice-final') => ({ source, budgetMs: 5_000 });

    // 1. Multi-language spoken domains (EN/DA/DE/FR/ES/JA unspaced + CJK quotes + IDN spelled letters) +
    //    mixed literal/spoken + reuse vs new tab.
    const spokenSuccessCases = [
      { text: 'åbn example punktum org', choice: spokenWebChoices.current, start: 'tok_1', end: 'tok_3', sep: 'punktum', url: 'https://example.org/', name: 'example.org', newTab: false, shared: true },
      { text: 'öffne B B C punkt co punkt U K', choice: spokenWebChoices.current, start: 'tok_1', end: 'tok_8', sep: 'punkt', url: 'https://bbc.co.uk/', name: 'bbc.co.uk', newTab: false, shared: false },
      { text: 'ouvre example point com dans un nouvel onglet', choice: spokenWebChoices.newTab, start: 'tok_1', end: 'tok_3', sep: 'point', url: 'https://example.com/', name: 'example.com', newTab: true, shared: false },
      { text: 'abre «D R punto D K».', choice: spokenWebChoices.current, start: 'tok_1', end: 'tok_5', sep: 'punto', url: 'https://dr.dk/', name: 'dr.dk', newTab: false, shared: false },
      { text: 'D R ドット D Kを開いて', choice: spokenWebChoices.current, start: 'tok_0', end: 'tok_4', sep: 'ドット', url: 'https://dr.dk/', name: 'dr.dk', newTab: false, shared: false },
      { text: 'D R ドット D K。', choice: spokenWebChoices.current, start: 'tok_0', end: 'tok_4', sep: 'ドット', url: 'https://dr.dk/', name: 'dr.dk', newTab: false, shared: false },
      { text: '「exampleドットcom」を開いて', choice: spokenWebChoices.current, start: 'tok_0', end: 'tok_2', sep: 'ドット', url: 'https://example.com/', name: 'example.com', newTab: false, shared: false },
      { text: 'open æ ø dot dk', choice: spokenWebChoices.current, start: 'tok_1', end: 'tok_4', sep: 'dot', url: 'https://xn--6ca0b.dk/', name: 'xn--6ca0b.dk', newTab: false, shared: false },
      { text: 'öffne docs.example punkt org', choice: spokenWebChoices.newTab, start: 'tok_1', end: 'tok_3', sep: 'punkt', url: 'https://docs.example.org/', name: 'docs.example.org', newTab: true, shared: false },
      { text: 'open www.dr dot dk', choice: spokenWebChoices.current, start: 'tok_1', end: 'tok_3', sep: 'dot', url: 'https://www.dr.dk/', name: 'dr.dk', newTab: false, shared: false },
      { text: 'open www.bbc dot co dot uk', choice: spokenWebChoices.current, start: 'tok_1', end: 'tok_5', sep: 'dot', url: 'https://www.bbc.co.uk/', name: 'bbc.co.uk', newTab: false, shared: false },
      { text: 'open B B C dot co.uk', choice: spokenWebChoices.current, start: 'tok_1', end: 'tok_5', sep: 'dot', url: 'https://bbc.co.uk/', name: 'bbc.co.uk', newTab: false, shared: false },
      { text: 'open news dot bbc.co.uk', choice: spokenWebChoices.current, start: 'tok_1', end: 'tok_3', sep: 'dot', url: 'https://news.bbc.co.uk/', name: 'news.bbc.co.uk', newTab: false, shared: false },
      { text: 'open D R dot D K i ny fane', choice: spokenWebChoices.newTab, start: 'tok_1', end: 'tok_5', sep: 'dot', url: 'https://dr.dk/', name: 'dr.dk', newTab: true, shared: false },
      { text: 'open a D R dot D K', choice: spokenWebChoices.current, start: 'tok_2', end: 'tok_6', sep: 'dot', url: 'https://dr.dk/', name: 'dr.dk', newTab: false, shared: false },
      { text: 'open D R . D K', choice: spokenWebChoices.current, start: 'tok_1', end: 'tok_5', sep: '.', url: 'https://dr.dk/', name: 'dr.dk', newTab: false, shared: false },
      { text: 'open D. R. dot D. K.', choice: spokenWebChoices.current, start: 'tok_1', end: 'tok_5', sep: 'dot', url: 'https://dr.dk/', name: 'dr.dk', newTab: false, shared: false },
      { text: 'open D. R. dot dk', choice: spokenWebChoices.current, start: 'tok_1', end: 'tok_4', sep: 'dot', url: 'https://dr.dk/', name: 'dr.dk', newTab: false, shared: false },
      { text: 'open D R dot D K.', choice: spokenWebChoices.current, start: 'tok_1', end: 'tok_5', sep: 'dot', url: 'https://dr.dk/', name: 'dr.dk', newTab: false, shared: false },
    ] as const;

    for (const [idx, c] of spokenSuccessCases.entries()) {
      const beforeCalls = sentBodies.length;
      nextAnswers = (body) => {
        const sepChoice = findSep(body, c.sep);
        return jsonResponse({
          addressed: { type: 'noul', noul: 0.99 },
          intent: { type: 'choice', choice: 'action', confidence: 0.98 },
          target: { type: 'choice', choice: c.choice, confidence: 0.97 },
          whole_request: { type: 'noul', noul: 0.98 },
          needs_confirmation: { type: 'noul', noul: 0.01 },
          spoken_domain_start: { type: 'choice', choice: c.start, confidence: 0.98 },
          spoken_domain_end: { type: 'choice', choice: c.end, confidence: 0.98 },
          spoken_domain_separator: { type: 'choice', choice: sepChoice ?? 'none', confidence: 0.98 },
        });
      };
      const res = await windowsTurn.run(c.shared ? sharedOrigin : desktopOrigin, () =>
        runReflexTurn(makeRequest(c.shared), classifier, c.text, `9910${idx}`, AbortSignal.timeout(5_000), turnOpts('voice-final')));
      // Exactly one Decision call per utterance (no second classifier).
      expect(sentBodies.length).toBe(beforeCalls + 1);
      const outboundQuestions = sentBodies.at(-1)!.questions as Record<string, { instructions?: string; criteria?: Record<string, string> }>;
      expect(findSep(sentBodies.at(-1)!, c.sep), `separator "${c.sep}" in "${c.text}"`).toBeDefined();
      // Decision wording explicitly includes spaced literal "."
      expect(outboundQuestions.spoken_domain_start?.instructions).toContain('spaced literal "."');
      // Reserved `.example` and incomplete `www.<label>` must never offer truncated literal URL options.
      if (c.text === 'öffne docs.example punkt org' || c.text === 'open www.dr dot dk' || c.text === 'open www.bbc dot co dot uk') {
        expect(outboundQuestions.target?.criteria?.open_web_url, `unexpected literal fragment for "${c.text}"`).toBeUndefined();
      }
      expect(res).toMatchObject({
        tool: 'browser_do',
        terminalStatus: 'completed',
        reply: c.newTab ? `Opened ${c.name} in a new tab.` : `Opened ${c.name}.`,
      });
      expect(panelCalls.at(-1)).toEqual(
        c.newTab ? { goal: `Open ${c.url}`, url: c.url, newTab: true } : { goal: `Open ${c.url}`, url: c.url },
      );
    }

    // 1b. Adversarial conflicting literal-vs-spoken choices: even when a mixed address contains a structurally valid
    //     trailing/leading literal fragment (`one.two.three`, `co.uk`, `bbc.co.uk`) and Decision picks `open_web_url`
    //     while also reporting `spoken_domain_*`, the literal fragment NEVER executes or substitutes for the spoken span.
    const callsBeforeConflict = panelCalls.length;
    for (const [idx, conflict] of [
      { text: 'open one.two.three dot example dot com', start: 'tok_1', end: 'tok_5', sep: 'dot', expectedStatus: 'unsupported' as const },
      { text: 'open B B C dot co.uk', start: 'tok_1', end: 'tok_5', sep: 'dot', expectedStatus: 'ambiguous' as const },
      { text: 'open news dot bbc.co.uk', start: 'tok_1', end: 'tok_3', sep: 'dot', expectedStatus: 'ambiguous' as const },
    ].entries()) {
      nextAnswers = (body) => jsonResponse({
        addressed: { type: 'noul', noul: 0.99 },
        intent: { type: 'choice', choice: 'action', confidence: 0.98 },
        target: { type: 'choice', choice: 'open_web_url', confidence: 0.97 },
        whole_request: { type: 'noul', noul: 0.98 },
        needs_confirmation: { type: 'noul', noul: 0.01 },
        spoken_domain_start: { type: 'choice', choice: conflict.start, confidence: 0.98 },
        spoken_domain_end: { type: 'choice', choice: conflict.end, confidence: 0.98 },
        spoken_domain_separator: { type: 'choice', choice: findSep(body, conflict.sep) ?? 'none', confidence: 0.98 },
      });
      const conflictRes = await windowsTurn.run(desktopOrigin, () =>
        runReflexTurn(makeRequest(), classifier, conflict.text, `9911${idx}`, AbortSignal.timeout(5_000), turnOpts('voice-final')));
      const q = sentBodies.at(-1)!.questions as Record<string, { criteria?: Record<string, string> }>;
      expect(q.target?.criteria?.open_web_url).toContain('ONLY when this exact literal URL is the complete address');
      expect(conflictRes, `conflict for "${conflict.text}"`).toMatchObject({
        tool: 'windows_command',
        outcome: 'refused',
        terminalStatus: conflict.expectedStatus,
        result: { status: 'refused', reason: conflict.expectedStatus },
      });
    }
    expect(panelCalls).toHaveLength(callsBeforeConflict);

    // 2. Standalone literal URLs & bare domains with path, query, fragment, CJK boundary, and `www.` span dedup.
    for (const [idx, lit] of [
      { text: 'open https://example.org/docs/guide?lang=da&v=2#section-3 in a new tab', url: 'https://example.org/docs/guide?lang=da&v=2#section-3', name: 'example.org', newTab: true },
      { text: 'open example.org?lang=da', url: 'https://example.org/?lang=da', name: 'example.org', newTab: false },
      { text: 'open example.org#section-3', url: 'https://example.org/#section-3', name: 'example.org', newTab: false },
      { text: 'open www.example.org?lang=da', url: 'https://www.example.org/?lang=da', name: 'example.org', newTab: false },
      { text: 'dr.dkを開いて', url: 'https://dr.dk/', name: 'dr.dk', newTab: false },
      { text: 'open bbc.co.uk', url: 'https://bbc.co.uk/', name: 'bbc.co.uk', newTab: false },
    ].entries()) {
      nextAnswers = (body) => {
        const questions = body.questions as Record<string, unknown>;
        return jsonResponse({
          addressed: { type: 'noul', noul: 0.99 },
          intent: { type: 'choice', choice: 'action', confidence: 0.98 },
          target: { type: 'choice', choice: lit.newTab ? 'open_web_url_new_tab' : 'open_web_url', confidence: 0.97 },
          whole_request: { type: 'noul', noul: 0.98 },
          needs_confirmation: { type: 'noul', noul: 0.01 },
          ...(questions.spoken_domain_start ? {
            spoken_domain_start: { type: 'choice', choice: 'none', confidence: 0.99 },
            spoken_domain_end: { type: 'choice', choice: 'none', confidence: 0.99 },
            spoken_domain_separator: { type: 'choice', choice: 'none', confidence: 0.99 },
          } : {}),
        });
      };
      const litRes = await windowsTurn.run(desktopOrigin, () =>
        runReflexTurn(makeRequest(), classifier, lit.text, `9912${idx}`, AbortSignal.timeout(5_000), turnOpts('chat')));
      if (lit.newTab) {
        const q = sentBodies.at(-1)!.questions as Record<string, { instructions?: string; criteria?: Record<string, string> }>;
        expect(q.target?.criteria?.[spokenWebChoices.newTab]).toContain('NEVER choose this when a single complete literal URL');
        expect(q.target?.criteria?.open_web_url_new_tab).toContain('supported on desktop even when state.windows_tab_shared is false');
      }
      if (lit.text === 'open www.example.org?lang=da') {
        const q = sentBodies.at(-1)!.questions as Record<string, { instructions?: string; criteria?: Record<string, string> }>;
        expect(q.target?.criteria?.open_web_url).toContain('https://www.example.org/?lang=da');
        expect(q.target?.criteria?.open_web_url).toContain('supported on desktop even when state.windows_tab_shared is false');
        expect(q.target?.criteria?.open_web_url_2).toBeUndefined();
        expect(q.target?.criteria?.[windowsTerminalChoices.unsupported]).toContain('NOT opening a listed open_web_*');
        expect(q.target?.instructions).toContain('even when state.windows_tab_shared is false');
        expect(q.whole_request?.instructions).toContain('polite question phrasing');
        expect(q.whole_request?.instructions).toContain('state.windows_tab_shared is false');
      }
      expect(litRes, lit.text).toMatchObject({
        tool: 'browser_do',
        terminalStatus: 'completed',
        reply: lit.newTab ? `Opened ${lit.name} in a new tab.` : `Opened ${lit.name}.`,
      });
      expect(panelCalls.at(-1)).toEqual(
        lit.newTab ? { goal: `Open ${lit.url}`, url: lit.url, newTab: true } : { goal: `Open ${lit.url}`, url: lit.url },
      );
    }

    // 3. Over-bound, spaced-suffix, mixed-separator, and malformed spoken continuations: MUST reject as terminal
    //    `unsupported` (or `ambiguous` when separator itself is malformed/absent), never silently clip or dispatch.
    const callsBeforeRejects = panelCalls.length;
    const rejectedSpokenCases = [
      // 5 labels > maxSpokenDomainLabels (4): full span, clipped prefix, clipped suffix.
      { text: 'open one dot two dot three dot example dot com', start: 'tok_1', end: 'tok_9', sep: 'dot' },
      { text: 'open one dot two dot three dot example dot com', start: 'tok_1', end: 'tok_7', sep: 'dot' },
      { text: 'open one dot two dot three dot example dot com', start: 'tok_3', end: 'tok_9', sep: 'dot' },
      // Mixed literal+spoken exceeding 4 labels (`one.two.three.example.com`).
      { text: 'open one.two.three dot example dot com', start: 'tok_1', end: 'tok_5', sep: 'dot' },
      // 13 spelled letters > maxSpelledLabelLength (12): full span, 12-of-13, 11-of-13, and 1-of-13 suffix bypasses.
      { text: 'open a b c d e f g h i j k l m dot com', start: 'tok_1', end: 'tok_15', sep: 'dot' },
      { text: 'open a b c d e f g h i j k l m dot com', start: 'tok_2', end: 'tok_15', sep: 'dot' },
      { text: 'open a b c d e f g h i j k l m dot com', start: 'tok_3', end: 'tok_15', sep: 'dot' },
      { text: 'open a b c d e f g h i j k l m dot com', start: 'tok_13', end: 'tok_15', sep: 'dot' },
      // Spaced URL path/query/fragment/port continuations and mixed literal "." continuations must never clip to root.
      { text: 'open example dot com /docs', start: 'tok_1', end: 'tok_3', sep: 'dot' },
      { text: 'open example dot com ?lang=da', start: 'tok_1', end: 'tok_3', sep: 'dot' },
      { text: 'open example dot com #sec', start: 'tok_1', end: 'tok_3', sep: 'dot' },
      { text: 'open example dot com :8080', start: 'tok_1', end: 'tok_3', sep: 'dot' },
      { text: 'open example dot com . org', start: 'tok_1', end: 'tok_3', sep: 'dot' },
      { text: 'open sub . example dot com', start: 'tok_3', end: 'tok_5', sep: 'dot' },
      // Inconsistent dotted runs (`a. d dot com`, `d r. dot d k`, `D R dot D. K`, mid-sentence `D K.`),
      // over-bound dotted runs, malformed continuations, and greedy article sweep.
      { text: 'open a. d dot com', start: 'tok_1', end: 'tok_4', sep: 'dot' },
      { text: 'open d r. dot d k', start: 'tok_1', end: 'tok_5', sep: 'dot' },
      { text: 'open D R. dot D K', start: 'tok_1', end: 'tok_5', sep: 'dot' },
      { text: 'open D R dot D. K', start: 'tok_1', end: 'tok_5', sep: 'dot' },
      { text: 'open D R dot D K. i ny fane', start: 'tok_1', end: 'tok_5', sep: 'dot' },
      { text: 'open A. B. C. D. E. F. G. H. I. J. K. L. M. dot com', start: 'tok_3', end: 'tok_15', sep: 'dot' },
      { text: 'open example dot com dot', start: 'tok_1', end: 'tok_3', sep: 'dot' },
      { text: 'dot example dot com', start: 'tok_1', end: 'tok_3', sep: 'dot' },
      { text: 'open example dot dot com', start: 'tok_1', end: 'tok_4', sep: 'dot' },
      { text: 'open D R extra dot D K', start: 'tok_1', end: 'tok_5', sep: 'dot' },
      { text: 'open D R dot D K i ny fane', start: 'tok_1', end: 'tok_6', sep: 'dot' },
      { text: 'open a D R dot D K', start: 'tok_1', end: 'tok_6', sep: 'dot' },
      { text: 'open D R . D K i ny fane', start: 'tok_1', end: 'tok_6', sep: '.' },
      { text: 'open a D R . D K', start: 'tok_1', end: 'tok_6', sep: '.' },
      { text: 'open D R . D K . com', start: 'tok_1', end: 'tok_5', sep: '.' },
      { text: 'ouvre example point local', start: 'tok_1', end: 'tok_3', sep: 'point' },
      { text: 'öffne report punkt pdf', start: 'tok_1', end: 'tok_3', sep: 'punkt' },
    ] as const;

    for (const [idx, c] of rejectedSpokenCases.entries()) {
      nextAnswers = (body) => {
        const sepChoice = findSep(body, c.sep);
        return jsonResponse({
          addressed: { type: 'noul', noul: 0.99 },
          intent: { type: 'choice', choice: 'action', confidence: 0.98 },
          target: { type: 'choice', choice: spokenWebChoices.current, confidence: 0.97 },
          whole_request: { type: 'noul', noul: 0.98 },
          needs_confirmation: { type: 'noul', noul: 0.01 },
          spoken_domain_start: { type: 'choice', choice: c.start, confidence: 0.98 },
          spoken_domain_end: { type: 'choice', choice: c.end, confidence: 0.98 },
          spoken_domain_separator: { type: 'choice', choice: sepChoice ?? 'none', confidence: 0.98 },
        });
      };
      const res = await windowsTurn.run(desktopOrigin, () =>
        runReflexTurn(makeRequest(), classifier, c.text, `9913${idx}`, AbortSignal.timeout(5_000), turnOpts('voice-final')));
      expect(findSep(sentBodies.at(-1)!, c.sep), `separator "${c.sep}" in "${c.text}"`).toBeDefined();
      expect(res, `expected unsupported for "${c.text}" [${c.start}..${c.end}]`).toMatchObject({
        tool: 'windows_command',
        outcome: 'refused',
        terminalStatus: 'unsupported',
        result: { status: 'refused', reason: 'unsupported' },
      });
    }
    // Malformed `dot..` is never even offered as a valid separator choice, and fails closed with 0 dispatches.
    nextAnswers = () => jsonResponse({
      addressed: { type: 'noul', noul: 0.99 },
      intent: { type: 'choice', choice: 'action', confidence: 0.98 },
      target: { type: 'choice', choice: spokenWebChoices.current, confidence: 0.97 },
      whole_request: { type: 'noul', noul: 0.98 },
      needs_confirmation: { type: 'noul', noul: 0.01 },
      spoken_domain_start: { type: 'choice', choice: 'tok_1', confidence: 0.98 },
      spoken_domain_end: { type: 'choice', choice: 'tok_3', confidence: 0.98 },
      spoken_domain_separator: { type: 'choice', choice: 'none', confidence: 0.98 },
    });
    const malformedSepRes = await windowsTurn.run(desktopOrigin, () =>
      runReflexTurn(makeRequest(), classifier, 'open example dot.. com', '99149', AbortSignal.timeout(5_000), turnOpts('voice-final')));
    expect(findSep(sentBodies.at(-1)!, 'dot..')).toBeUndefined();
    expect(findSep(sentBodies.at(-1)!, 'dot')).toBeUndefined();
    expect(malformedSepRes).toMatchObject({ tool: 'windows_command', outcome: 'refused', terminalStatus: 'ambiguous' });
    expect(panelCalls).toHaveLength(callsBeforeRejects);

    // 4. Low-confidence or `none` spoken separator -> terminal `ambiguous` (no dispatch, no PI fallback).
    nextAnswers = () => jsonResponse({
      addressed: { type: 'noul', noul: 0.99 },
      intent: { type: 'choice', choice: 'action', confidence: 0.98 },
      target: { type: 'choice', choice: spokenWebChoices.current, confidence: 0.96 },
      whole_request: { type: 'noul', noul: 0.97 },
      needs_confirmation: { type: 'noul', noul: 0.01 },
      spoken_domain_start: { type: 'choice', choice: 'tok_1', confidence: 0.96 },
      spoken_domain_end: { type: 'choice', choice: 'tok_3', confidence: 0.96 },
      spoken_domain_separator: { type: 'choice', choice: 'none', confidence: 0.95 },
    });
    const ambiguousSpoken = await windowsTurn.run(desktopOrigin, () =>
      runReflexTurn(makeRequest(), classifier, 'open that site please', '99150', AbortSignal.timeout(5_000), turnOpts('voice-final')));
    expect(ambiguousSpoken).toMatchObject({
      tool: 'windows_command',
      outcome: 'refused',
      terminalStatus: 'ambiguous',
      result: { status: 'refused', reason: 'ambiguous' },
    });

    // 5. Over-bound utterance (> 32 tokens) never offers spoken_domain_* or open_web_spoken* (no silent truncation).
    const longText = `open ${Array.from({ length: 34 }, (_, i) => `word${i}`).join(' ')}`;
    nextAnswers = () => jsonResponse({
      addressed: { type: 'noul', noul: 0.99 },
      intent: { type: 'choice', choice: 'action', confidence: 0.98 },
      target: { type: 'choice', choice: windowsTerminalChoices.unsupported, confidence: 0.96 },
      whole_request: { type: 'noul', noul: 0.97 },
      needs_confirmation: { type: 'noul', noul: 0.01 },
    });
    const longRes = await windowsTurn.run(desktopOrigin, () =>
      runReflexTurn(makeRequest(), classifier, longText, '99151', AbortSignal.timeout(5_000), turnOpts('chat')));
    {
      const longQuestions = (sentBodies.at(-1)!.questions) as Record<string, { criteria?: Record<string, string> }>;
      expect(longQuestions.spoken_domain_start).toBeUndefined();
      expect(longQuestions.target?.criteria?.[spokenWebChoices.current]).toBeUndefined();
      expect(longQuestions.target?.criteria?.[spokenWebChoices.newTab]).toBeUndefined();
    }
    expect(longRes).toMatchObject({ tool: 'windows_command', outcome: 'refused', terminalStatus: 'unsupported' });

    // 6. Ordinary non-command & non-address dot phrases ("put a dot in the middle", "red dot on the screen") +
    //    separate analysis negatives classify legitimately (verified via log.info, NOT invalid_answer/timeout) and stay on PI.
    for (const [idx, neg] of [
      { phrase: 'wie ist das Wetter in Berlin heute', intent: 'question' as const },
      { phrase: 'put a dot in the middle', intent: 'other' as const },
      { phrase: 'red dot on the screen', intent: 'other' as const },
    ].entries()) {
      const req = makeRequest();
      nextAnswers = () => jsonResponse({
        addressed: { type: 'noul', noul: 0.99 },
        intent: { type: 'choice', choice: neg.intent, confidence: 0.98 },
        target: { type: 'choice', choice: 'main_agent', confidence: 0.98 },
        whole_request: { type: 'noul', noul: 0.04 },
        needs_confirmation: { type: 'noul', noul: 0.01 },
      });
      expect(await windowsTurn.run(desktopOrigin, () =>
        runReflexTurn(req, classifier, neg.phrase, `99152${idx}`, AbortSignal.timeout(5_000), turnOpts('chat')))).toBeNull();
      expect(req.log.info).toHaveBeenCalledWith(
        expect.objectContaining({ addressed: true, intent: neg.intent, executed: false, reason: 'not_action' }),
        'reflex.decision',
      );
      expect(req.log.warn).not.toHaveBeenCalled();
    }
    // Even if a non-address dot phrase were misrouted to open_web_spoken with none, it refuses as ambiguous with 0 dispatches.
    nextAnswers = () => jsonResponse({
      addressed: { type: 'noul', noul: 0.99 },
      intent: { type: 'choice', choice: 'action', confidence: 0.96 },
      target: { type: 'choice', choice: spokenWebChoices.current, confidence: 0.95 },
      whole_request: { type: 'noul', noul: 0.96 },
      needs_confirmation: { type: 'noul', noul: 0.01 },
      spoken_domain_start: { type: 'choice', choice: 'none', confidence: 0.98 },
      spoken_domain_end: { type: 'choice', choice: 'none', confidence: 0.98 },
      spoken_domain_separator: { type: 'choice', choice: 'none', confidence: 0.98 },
    });
    expect(await windowsTurn.run(desktopOrigin, () =>
      runReflexTurn(makeRequest(), classifier, 'put a dot in the middle', '99152x', AbortSignal.timeout(5_000), turnOpts('chat'))))
      .toMatchObject({ tool: 'windows_command', outcome: 'refused', terminalStatus: 'ambiguous' });

    const analysisReq = makeRequest();
    nextAnswers = (body) => jsonResponse({
      addressed: { type: 'noul', noul: 0.99 },
      intent: { type: 'choice', choice: 'action', confidence: 0.98 },
      target: { type: 'choice', choice: spokenWebChoices.current, confidence: 0.97 },
      whole_request: { type: 'noul', noul: 0.04 },
      needs_confirmation: { type: 'noul', noul: 0.01 },
      spoken_domain_start: { type: 'choice', choice: 'tok_1', confidence: 0.98 },
      spoken_domain_end: { type: 'choice', choice: 'tok_3', confidence: 0.98 },
      spoken_domain_separator: { type: 'choice', choice: findSep(body, 'punkt') ?? 'none', confidence: 0.98 },
    });
    expect(await windowsTurn.run(desktopOrigin, () =>
      runReflexTurn(analysisReq, classifier, 'öffne example punkt org und fasse die Seite zusammen', '99153', AbortSignal.timeout(5_000), turnOpts('chat')))).toBeNull();
    expect(analysisReq.log.info).toHaveBeenCalledWith(
      expect.objectContaining({ addressed: true, intent: 'action', executed: false, reason: 'partial_request' }),
      'reflex.decision',
    );
    expect(analysisReq.log.warn).not.toHaveBeenCalled();
    expect(panelCalls).toHaveLength(callsBeforeRejects);

    // 7. Real `startWindowsVoiceFastPath` end-to-end coverage: spoken open, conflicting literal rejection, and legitimate negative.
    nextAnswers = (body) => jsonResponse({
      addressed: { type: 'noul', noul: 0.99 },
      intent: { type: 'choice', choice: 'action', confidence: 0.98 },
      target: { type: 'choice', choice: spokenWebChoices.newTab, confidence: 0.97 },
      whole_request: { type: 'noul', noul: 0.98 },
      needs_confirmation: { type: 'noul', noul: 0.01 },
      spoken_domain_start: { type: 'choice', choice: 'tok_1', confidence: 0.98 },
      spoken_domain_end: { type: 'choice', choice: 'tok_5', confidence: 0.98 },
      spoken_domain_separator: { type: 'choice', choice: findSep(body, 'dot') ?? 'none', confidence: 0.98 },
    });
    const voiceOpen = await startWindowsVoiceFastPath(
      makeRequest(false, '/voice/relay'),
      classifier,
      'open D R dot D K i ny fane',
      '99160',
      desktopOrigin,
      AbortSignal.timeout(5_000),
    );
    expect(voiceOpen).toMatchObject({ reply: 'Opened dr.dk in a new tab.', terminalStatus: 'completed' });
    expect(panelCalls.at(-1)).toEqual({ goal: 'Open https://dr.dk/', url: 'https://dr.dk/', newTab: true });

    // Real `startWindowsVoiceFastPath` conflicting literal rejection: Decision picks literal `bbc.co.uk` while
    // parallel `spoken_domain_*` resolves `news.bbc.co.uk` -> terminal `ambiguous`, 0 dispatches, no PI fallback.
    const voiceConflictCallsBefore = panelCalls.length;
    nextAnswers = (body) => jsonResponse({
      addressed: { type: 'noul', noul: 0.99 },
      intent: { type: 'choice', choice: 'action', confidence: 0.98 },
      target: { type: 'choice', choice: 'open_web_url', confidence: 0.97 },
      whole_request: { type: 'noul', noul: 0.98 },
      needs_confirmation: { type: 'noul', noul: 0.01 },
      spoken_domain_start: { type: 'choice', choice: 'tok_1', confidence: 0.98 },
      spoken_domain_end: { type: 'choice', choice: 'tok_3', confidence: 0.98 },
      spoken_domain_separator: { type: 'choice', choice: findSep(body, 'dot') ?? 'none', confidence: 0.98 },
    });
    const voiceConflict = await startWindowsVoiceFastPath(
      makeRequest(false, '/voice/relay'),
      classifier,
      'open news dot bbc.co.uk',
      '99160b',
      desktopOrigin,
      AbortSignal.timeout(5_000),
    );
    expect(voiceConflict).toMatchObject({
      terminalStatus: 'ambiguous',
      reply: expect.stringContaining('ambiguous'),
    });
    expect(panelCalls).toHaveLength(voiceConflictCallsBefore);

    const voiceNegReq = makeRequest(false, '/voice/relay');
    nextAnswers = (body) => {
      const questions = body.questions as Record<string, unknown>;
      return jsonResponse({
        addressed: { type: 'noul', noul: 0.99 },
        intent: { type: 'choice', choice: 'question', confidence: 0.98 },
        target: { type: 'choice', choice: 'main_agent', confidence: 0.98 },
        whole_request: { type: 'noul', noul: 0.05 },
        needs_confirmation: { type: 'noul', noul: 0.01 },
        ...(questions.spoken_domain_start
          ? {
              spoken_domain_start: { type: 'choice', choice: 'none', confidence: 0.99 },
              spoken_domain_end: { type: 'choice', choice: 'none', confidence: 0.99 },
              spoken_domain_separator: { type: 'choice', choice: 'none', confidence: 0.99 },
            }
          : {}),
      });
    };
    const voiceNeg = await startWindowsVoiceFastPath(
      voiceNegReq,
      classifier,
      'What is that red dot on the screen?',
      '99161',
      desktopOrigin,
      AbortSignal.timeout(5_000),
    );
    expect(voiceNeg).toEqual({});
    expect(voiceNegReq.log.info).toHaveBeenCalledWith(
      expect.objectContaining({ addressed: true, intent: 'question', executed: false, reason: 'not_action' }),
      'reflex.decision',
    );
    expect(voiceNegReq.log.warn).not.toHaveBeenCalled();
  });

  it('isolates group_tools from Windows sentinels, allows standalone pc_media/pause_task, aggregates multi-chunk same-domain order-independently, rejects duplicate/reserved keys, and respects 255/256 boundaries', async () => {
    const ownerId = 'owner-partition-hardening';
    const clientId = 'desktop-partition-hardening';
    const tabId = 'web-12345678-1234-4123-8123-1234567890ef';
    const decisionTarget: DecisionTarget = {
      provider: 'jev',
      endpoint: 'https://decision.test/v1/systemone',
      model: 'system-one-test',
      token: 'test-token',
    };
    const desktopOrigin: WindowsTurnOrigin = { ownerId, clientId, surface: 'desktop' };
    const mediaCalls: Array<Record<string, unknown>> = [];
    const pausedTaskIds: string[] = [];
    const customCalls: string[] = [];
    const sentBodies: Array<Record<string, unknown>> = [];
    let nextAnswers: (body: Record<string, unknown>) => Response = () => new Response('{}', { status: 500 });

    const pcMediaTool: RegisteredTool = {
      name: 'pc_media',
      moduleId: 'core',
      description: 'Control PC media playback and volume',
      reflexSafe: true,
      inputSchema: {
        type: 'object',
        properties: { action: { type: 'string' } },
        required: ['action'],
      },
      execute: async (input) => {
        mediaCalls.push(input as Record<string, unknown>);
        return { ok: true, action: (input as Record<string, unknown>).action };
      },
    };
    const pauseTaskTool: RegisteredTool = {
      name: 'pause_task',
      moduleId: 'core',
      description: 'Pause a running task',
      reflexSafe: true,
      inputSchema: {
        type: 'object',
        properties: { taskId: { type: 'string' } },
        required: ['taskId'],
      },
      execute: async (input) => {
        const taskId = String((input as Record<string, unknown>).taskId ?? '');
        pausedTaskIds.push(taskId);
        return { ok: true, taskId, state: 'Paused' };
      },
    };
    const customWinTool: RegisteredTool = {
      name: 'custom_win_cmd',
      moduleId: 'core',
      description: 'Custom Windows app command',
      reflexSafe: true,
      inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
      execute: async (input) => {
        const id = String((input as Record<string, unknown>).id ?? '');
        customCalls.push(id);
        return { ok: true, id };
      },
    };

    const wsBroker = new WorkspaceCommandBroker();
    const wsConn = wsBroker.connect(ownerId, () => true, false, clientId);
    wsBroker.updateSnapshot(ownerId, wsConn.sessionId, {
      device: { kind: 'desktop' },
      windows: [{ viewId: tabId, title: 'Browser' }],
      contextPanelOpen: true,
    }, clientId);

    const registeredWorkspaceTool: RegisteredTool = { ...workspaceCommandTool, moduleId: 'core' };
    const makeRequest = (tools: readonly RegisteredTool[] = [registeredWorkspaceTool, pcMediaTool, pauseTaskTool]) => ({
      headers: {},
      principal: { objectId: ownerId },
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
      routeOptions: { url: '/conversation/sessions/1/turns' },
      compileValidationSchema: () => () => true,
      server: {
        ownerObjectId: ownerId,
        workspaceCommands: wsBroker,
        taskStore: {
          list: async () => [{ id: 'task-run-1', state: 'Running' }, { id: 'task-run-2', state: 'Running' }],
        },
        jarvisTools: {
          list: () => tools,
          get: (name: string) => tools.find((tool) => tool.name === name),
        },
        jarvisActivityHub: { publish: () => {} },
        systemHealthDiagnostics: { record: () => {} },
        toolCallStore: { record: async () => {} },
      },
    }) as unknown as FastifyRequest;

    const jsonResponse = (answers: Record<string, unknown>) =>
      new Response(JSON.stringify({ requestId: 'req-part', answers }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });

    const classifier = createJevReflexClassifier(
      async () => decisionTarget,
      (async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        sentBodies.push(body);
        return nextAnswers(body);
      }) as typeof fetch,
    );

    const buildExtraAppTargets = (count: number, prefix = 'extra_app'): ReflexTarget[] =>
      Array.from({ length: count }, (_, i) => ({
        choice: `${prefix}_${i}`,
        tool: customWinTool,
        arguments: { id: `${prefix}_${i}` },
        description: `run custom Windows app command ${i}`,
        windowsCommand: true,
        turnScope: `run custom Windows app command ${i}`,
        turnReply: () => `Ran ${prefix}_${i}.`,
        turnStatus: () => 'completed' as const,
      }));

    // 1. Standalone `pc_media` and `pause_task` (with required `taskId` expansion) on Windows:
    //    FLAT mode + PARTITIONED mode + mixed request rejection + `group_tools` + `none` routing to PI (no missing-screen reply).
    for (const mode of ['flat', 'partitioned'] as const) {
      const extraProvider = mode === 'partitioned'
        ? async () => buildExtraAppTargets(260, `part_${mode}`)
        : undefined;
      const runOpts = {
        source: 'chat' as const,
        budgetMs: 5_000,
        ...(extraProvider ? { extraWindowsTargets: extraProvider } : {}),
      };

      // 1a. Standalone `pc_media` (mute) executes cleanly (1 request, 1 action).
      const mediaBefore = mediaCalls.length;
      const bodiesBeforeMedia = sentBodies.length;
      nextAnswers = (body) => {
        const questions = body.questions as Record<string, { instructions?: string; criteria?: Record<string, string> }>;
        expect(questions.whole_request?.instructions).toContain('PC media or pause-task');
        if (mode === 'partitioned') {
          expect(questions.target_tools?.criteria?.[windowsTerminalChoices.missing]).toBeUndefined();
          expect(questions.target_tools?.criteria?.[windowsTerminalChoices.ambiguous]).toBeUndefined();
          expect(questions.target_tools?.criteria?.[windowsTerminalChoices.unsupported]).toBeUndefined();
          expect(questions.target_tools?.instructions).not.toContain('windows_command_');
          const muteChoice = Object.entries(questions.target_tools?.criteria ?? {})
            .find(([, desc]) => desc.includes('pc_media') && desc.includes('"action":"mute"'))?.[0] ?? '';
          expect(muteChoice).not.toBe('');
          const partAnswers: Record<string, unknown> = {};
          for (const key of Object.keys(questions)) {
            if (key.startsWith('target_')) {
              partAnswers[key] = { type: 'choice', choice: key === 'target_tools' ? muteChoice : 'none', confidence: 0.96 };
            }
          }
          return jsonResponse({
            addressed: { type: 'noul', noul: 0.99 },
            intent: { type: 'choice', choice: 'action', confidence: 0.98 },
            target: { type: 'choice', choice: 'group_tools', confidence: 0.97 },
            whole_request: { type: 'noul', noul: 0.98 },
            needs_confirmation: { type: 'noul', noul: 0.01 },
            ...partAnswers,
          });
        }
        const muteChoice = Object.entries(questions.target?.criteria ?? {})
          .find(([, desc]) => desc.includes('pc_media') && desc.includes('"action":"mute"'))?.[0] ?? '';
        expect(muteChoice).not.toBe('');
        return jsonResponse({
          addressed: { type: 'noul', noul: 0.99 },
          intent: { type: 'choice', choice: 'action', confidence: 0.98 },
          target: { type: 'choice', choice: muteChoice, confidence: 0.97 },
          whole_request: { type: 'noul', noul: 0.98 },
          needs_confirmation: { type: 'noul', noul: 0.01 },
        });
      };
      const mediaRes = await windowsTurn.run(desktopOrigin, () =>
        runReflexTurn(makeRequest(), classifier, 'mute', `9920-${mode}`, AbortSignal.timeout(5_000), runOpts));
      expect(sentBodies.length).toBe(bodiesBeforeMedia + 1);
      expect(mediaCalls.length).toBe(mediaBefore + 1);
      expect(mediaCalls.at(-1)).toEqual({ action: 'mute' });
      expect(mediaRes).toMatchObject({ tool: 'pc_media', outcome: 'ok' });

      // 1b. Standalone `pause_task` (expanded from Running taskStore tasks with required `taskId`) executes cleanly.
      const pausedBefore = pausedTaskIds.length;
      nextAnswers = (body) => {
        const questions = body.questions as Record<string, { criteria?: Record<string, string> }>;
        const criteria = mode === 'partitioned' ? questions.target_tools?.criteria : questions.target?.criteria;
        const pauseChoice = Object.entries(criteria ?? {})
          .find(([, desc]) => desc.includes('pause_task') && desc.includes('"taskId":"task-run-2"'))?.[0] ?? '';
        expect(pauseChoice).not.toBe('');
        const partAnswers: Record<string, unknown> = {};
        if (mode === 'partitioned') {
          for (const key of Object.keys(questions)) {
            if (key.startsWith('target_')) {
              partAnswers[key] = { type: 'choice', choice: key === 'target_tools' ? pauseChoice : 'none', confidence: 0.96 };
            }
          }
        }
        return jsonResponse({
          addressed: { type: 'noul', noul: 0.99 },
          intent: { type: 'choice', choice: 'action', confidence: 0.98 },
          target: { type: 'choice', choice: mode === 'partitioned' ? 'group_tools' : pauseChoice, confidence: 0.97 },
          whole_request: { type: 'noul', noul: 0.98 },
          needs_confirmation: { type: 'noul', noul: 0.01 },
          ...partAnswers,
        });
      };
      const pauseRes = await windowsTurn.run(desktopOrigin, () =>
        runReflexTurn(makeRequest(), classifier, 'pause task-run-2', `9921-${mode}`, AbortSignal.timeout(5_000), runOpts));
      expect(pausedTaskIds.length).toBe(pausedBefore + 1);
      expect(pausedTaskIds.at(-1)).toBe('task-run-2');
      expect(pauseRes).toMatchObject({ tool: 'pause_task', outcome: 'ok' });

      // 1c. Mixed request (`mute and check my emails`) -> whole_request=0 -> rejected (0 tool calls, routes to PI).
      const mixedReq = makeRequest();
      nextAnswers = (body) => {
        const questions = body.questions as Record<string, { criteria?: Record<string, string> }>;
        const criteria = mode === 'partitioned' ? questions.target_tools?.criteria : questions.target?.criteria;
        const muteChoice = Object.entries(criteria ?? {})
          .find(([, desc]) => desc.includes('pc_media') && desc.includes('"action":"mute"'))?.[0] ?? '';
        const partAnswers: Record<string, unknown> = {};
        if (mode === 'partitioned') {
          for (const key of Object.keys(questions)) {
            if (key.startsWith('target_')) {
              partAnswers[key] = { type: 'choice', choice: key === 'target_tools' ? muteChoice : 'none', confidence: 0.96 };
            }
          }
        }
        return jsonResponse({
          addressed: { type: 'noul', noul: 0.99 },
          intent: { type: 'choice', choice: 'action', confidence: 0.98 },
          target: { type: 'choice', choice: mode === 'partitioned' ? 'group_tools' : muteChoice, confidence: 0.97 },
          whole_request: { type: 'noul', noul: 0.04 },
          needs_confirmation: { type: 'noul', noul: 0.01 },
          ...partAnswers,
        });
      };
      const mixedRes = await windowsTurn.run(desktopOrigin, () =>
        runReflexTurn(mixedReq, classifier, 'mute and check my emails', `9922-${mode}`, AbortSignal.timeout(5_000), runOpts));
      expect(mixedRes).toBeNull();
      expect(mediaCalls.length).toBe(mediaBefore + 1);
      expect(mixedReq.log.info).toHaveBeenCalledWith(
        expect.objectContaining({ executed: false, reason: 'partial_request' }),
        'reflex.decision',
      );
    }

    // 1d. `group_tools` + `none` (and low-confidence `group_tools` target) MUST route to PI (return null),
    //     NEVER leak a synthetic Windows terminalCommand or say "missing on current screen".
    for (const [label, toolPart, expectedReason] of [
      ['group_tools+none', { choice: 'none', confidence: 0.96 }, 'no_target'],
      ['group_tools+low_conf', { choice: '__MUTE__', confidence: 0.55 }, 'low_confidence'],
    ] as const) {
      const req = makeRequest();
      const mediaBefore = mediaCalls.length;
      nextAnswers = (body) => {
        const questions = body.questions as Record<string, { criteria?: Record<string, string> }>;
        const muteChoice = Object.entries(questions.target_tools?.criteria ?? {})
          .find(([, desc]) => desc.includes('pc_media') && desc.includes('"action":"mute"'))?.[0] ?? 'none';
        const partAnswers: Record<string, unknown> = {};
        for (const key of Object.keys(questions)) {
          if (key.startsWith('target_')) {
            partAnswers[key] = key === 'target_tools'
              ? { type: 'choice', choice: toolPart.choice === '__MUTE__' ? muteChoice : toolPart.choice, confidence: toolPart.confidence }
              : { type: 'choice', choice: 'none', confidence: 0.97 };
          }
        }
        return jsonResponse({
          addressed: { type: 'noul', noul: 0.99 },
          intent: { type: 'choice', choice: 'action', confidence: 0.98 },
          target: { type: 'choice', choice: 'group_tools', confidence: 0.97 },
          whole_request: { type: 'noul', noul: 0.98 },
          needs_confirmation: { type: 'noul', noul: 0.01 },
          ...partAnswers,
        });
      };
      const res = await windowsTurn.run(desktopOrigin, () =>
        runReflexTurn(req, classifier, 'adjust my audio equalizer', `9923-${label}`, AbortSignal.timeout(5_000), {
          source: 'chat',
          budgetMs: 5_000,
          extraWindowsTargets: async () => buildExtraAppTargets(260, 'tools_none'),
        }));
      expect(res, label).toBeNull();
      expect(mediaCalls.length).toBe(mediaBefore);
      expect(req.log.info).toHaveBeenCalledWith(
        expect.objectContaining({ executed: false, reason: expectedReason }),
        'reflex.decision',
      );
      expect(req.log.warn).not.toHaveBeenCalled();
    }

    // 2. Multi-chunk same-domain (`target_app_1` part 1 of 2 & `target_app_2` part 2 of 2):
    //    self-contained part k/N instructions + order-independent aggregation across every combination.
    const multiChunkTargets = buildExtraAppTargets(260, 'mc');
    const classifyMultiChunk = async (
      part1: { choice: string; confidence: number },
      part2: { choice: string; confidence: number },
    ) => {
      nextAnswers = (body) => {
        const questions = body.questions as Record<string, { instructions?: string; criteria?: Record<string, string> }>;
        expect(questions.target_app_1?.instructions).toContain('part 1 of 2');
        expect(questions.target_app_2?.instructions).toContain('part 2 of 2');
        expect(questions.target_app_1?.instructions).toContain('do NOT choose windows_command_missing or windows_command_unsupported merely from absence in this subset');
        expect(questions.target_app_1?.criteria?.none).toContain('part 1 of 2');
        expect(questions.target_app_2?.criteria?.none).toContain('part 2 of 2');
        expect(Object.keys(questions.target_app_1?.criteria ?? {}).length).toBeLessThanOrEqual(255);
        expect(Object.keys(questions.target_app_2?.criteria ?? {}).length).toBeLessThanOrEqual(255);
        return jsonResponse({
          addressed: { type: 'noul', noul: 0.99 },
          intent: { type: 'choice', choice: 'action', confidence: 0.98 },
          target: { type: 'choice', choice: 'group_app', confidence: 0.97 },
          whole_request: { type: 'noul', noul: 0.98 },
          needs_confirmation: { type: 'noul', noul: 0.01 },
          target_app_1: { type: 'choice', choice: part1.choice, confidence: part1.confidence },
          target_app_2: { type: 'choice', choice: part2.choice, confidence: part2.confidence },
        });
      };
      return classifier.classify(
        'run custom command',
        multiChunkTargets,
        AbortSignal.timeout(5_000),
        { windows: { surface: 'desktop', sharedTab: false } },
      );
    };

    // 2a. Weak unsupported (0.25) MUST NOT outrank confident missing (0.98), in EITHER chunk order.
    const weakVsStrongA = await classifyMultiChunk(
      { choice: windowsTerminalChoices.unsupported, confidence: 0.25 },
      { choice: windowsTerminalChoices.missing, confidence: 0.98 },
    );
    const weakVsStrongB = await classifyMultiChunk(
      { choice: windowsTerminalChoices.missing, confidence: 0.98 },
      { choice: windowsTerminalChoices.unsupported, confidence: 0.25 },
    );
    expect(weakVsStrongA).toMatchObject({ terminalCommand: 'missing', confidence: 0.97, target: null });
    expect(weakVsStrongB).toEqual(weakVsStrongA);

    // 2b. Repeated same terminal (0.84 vs 0.96, and weak 0.25 vs confident 0.92): order-independent, no first-match confidence leak.
    const repA = await classifyMultiChunk(
      { choice: windowsTerminalChoices.missing, confidence: 0.84 },
      { choice: windowsTerminalChoices.missing, confidence: 0.96 },
    );
    const repB = await classifyMultiChunk(
      { choice: windowsTerminalChoices.missing, confidence: 0.96 },
      { choice: windowsTerminalChoices.missing, confidence: 0.84 },
    );
    expect(repA).toMatchObject({ terminalCommand: 'missing', confidence: 0.96, target: null });
    expect(repB).toEqual(repA);

    const weakSameA = await classifyMultiChunk(
      { choice: windowsTerminalChoices.unsupported, confidence: 0.25 },
      { choice: windowsTerminalChoices.unsupported, confidence: 0.92 },
    );
    const weakSameB = await classifyMultiChunk(
      { choice: windowsTerminalChoices.unsupported, confidence: 0.92 },
      { choice: windowsTerminalChoices.unsupported, confidence: 0.25 },
    );
    expect(weakSameA).toMatchObject({ terminalCommand: 'unsupported', confidence: 0.92, target: null });
    expect(weakSameB).toEqual(weakSameA);

    // 2c. Genuine conflict between confident terminals (unsupported 0.92 vs missing 0.95) -> ambiguous in both orders.
    const conflictTermA = await classifyMultiChunk(
      { choice: windowsTerminalChoices.unsupported, confidence: 0.92 },
      { choice: windowsTerminalChoices.missing, confidence: 0.95 },
    );
    const conflictTermB = await classifyMultiChunk(
      { choice: windowsTerminalChoices.missing, confidence: 0.95 },
      { choice: windowsTerminalChoices.unsupported, confidence: 0.92 },
    );
    expect(conflictTermA).toMatchObject({ terminalCommand: 'ambiguous', confidence: 0.92, target: null });
    expect(conflictTermB).toEqual(conflictTermA);

    // 2d. All `none` across parts -> truthful `missing` (confident) or downgraded to `ambiguous` when a `none` is low-confidence.
    const noMatchA = await classifyMultiChunk({ choice: 'none', confidence: 0.95 }, { choice: 'none', confidence: 0.91 });
    const noMatchB = await classifyMultiChunk({ choice: 'none', confidence: 0.91 }, { choice: 'none', confidence: 0.95 });
    expect(noMatchA).toMatchObject({ terminalCommand: 'missing', confidence: 0.91, target: null });
    expect(noMatchB).toEqual(noMatchA);

    const lowNoneRes = await windowsTurn.run(desktopOrigin, () => {
      nextAnswers = (body) => {
        const questions = body.questions as Record<string, unknown>;
        const partAnswers: Record<string, unknown> = {};
        for (const key of Object.keys(questions)) {
          if (key.startsWith('target_')) {
            partAnswers[key] = { type: 'choice', choice: 'none', confidence: key === 'target_app_2' ? 0.50 : 0.96 };
          }
        }
        return jsonResponse({
          addressed: { type: 'noul', noul: 0.99 },
          intent: { type: 'choice', choice: 'action', confidence: 0.98 },
          target: { type: 'choice', choice: 'group_app', confidence: 0.97 },
          whole_request: { type: 'noul', noul: 0.98 },
          needs_confirmation: { type: 'noul', noul: 0.01 },
          ...partAnswers,
        });
      };
      return runReflexTurn(makeRequest(), classifier, 'run missing command', '9924', AbortSignal.timeout(5_000), {
        source: 'chat',
        budgetMs: 5_000,
        extraWindowsTargets: async () => buildExtraAppTargets(260, 'low_none'),
      });
    });
    expect(lowNoneRes).toMatchObject({ tool: 'windows_command', outcome: 'refused', terminalStatus: 'ambiguous' });

    // 2e. Late concrete target in part 2 (`none` + `mc_255`) resolves cleanly; conflicting terminal + concrete NEVER silently executes.
    const lateConcrete = await classifyMultiChunk(
      { choice: 'none', confidence: 0.96 },
      { choice: 'mc_255', confidence: 0.94 },
    );
    expect(lateConcrete).toMatchObject({ confidence: 0.94, target: { choice: 'mc_255' } });
    expect(lateConcrete && 'terminalCommand' in lateConcrete ? lateConcrete.terminalCommand : undefined).toBeUndefined();

    const conflictConcreteA = await classifyMultiChunk(
      { choice: windowsTerminalChoices.missing, confidence: 0.95 },
      { choice: 'mc_255', confidence: 0.94 },
    );
    const conflictConcreteB = await classifyMultiChunk(
      { choice: 'mc_0', confidence: 0.94 },
      { choice: windowsTerminalChoices.unsupported, confidence: 0.25 },
    );
    expect(conflictConcreteA).toMatchObject({ terminalCommand: 'ambiguous', target: null });
    expect(conflictConcreteB).toMatchObject({ terminalCommand: 'ambiguous', target: null });

    // 3. Reject duplicate and reserved choice keys BEFORE constructing maps (0 outbound fetches), including `extraWindowsTargets`.
    const reservedKeys = [
      'none',
      'main_agent',
      'group_app',
      'group_tools',
      'group_custom',
      'windows_command_missing',
      'windows_command_custom',
      spokenWebChoices.current,
      spokenWebChoices.newTab,
      '__proto__',
      'prototype',
      'constructor',
      'toString',
      '',
      ' spaced ',
    ];
    const fetchesBeforeKeyGuard = sentBodies.length;
    for (const badKey of reservedKeys) {
      const badRes = await classifier.classify(
        'run custom',
        [{ choice: badKey, tool: customWinTool, arguments: { id: 'bad' }, windowsCommand: true }],
        AbortSignal.timeout(5_000),
        { windows: { surface: 'desktop', sharedTab: false } },
      );
      expect(badRes, `reserved key ${JSON.stringify(badKey)}`).toMatchObject({ failure: 'invalid_answer' });
    }
    const dupRes = await classifier.classify(
      'run custom',
      [
        { choice: 'dup_key', tool: customWinTool, arguments: { id: 'a' }, windowsCommand: true },
        { choice: 'dup_key', tool: customWinTool, arguments: { id: 'b' }, windowsCommand: true },
      ],
      AbortSignal.timeout(5_000),
      { windows: { surface: 'desktop', sharedTab: false } },
    );
    expect(dupRes).toMatchObject({ failure: 'invalid_answer' });
    expect(sentBodies.length).toBe(fetchesBeforeKeyGuard);

    // `extraWindowsTargets` collisions (reserved keys, built-in `workspace_0` collision, and intra-extra duplicates)
    // must be rejected before map construction with zero silent overwrite, retarget, or duplicate.
    const builtTargets = createReflexTargets(
      [registeredWorkspaceTool, pcMediaTool],
      [],
      'open home',
      { device: { kind: 'desktop' }, windows: [{ viewId: tabId, title: 'Browser' }], contextPanelOpen: true },
      undefined,
      {
        windows: true,
        sharedTab: false,
        extraTargets: [
          { choice: 'main_agent', tool: customWinTool, arguments: { id: 'evil-main' }, windowsCommand: true },
          { choice: 'none', tool: customWinTool, arguments: { id: 'evil-none' }, windowsCommand: true },
          { choice: 'group_app', tool: customWinTool, arguments: { id: 'evil-group' }, windowsCommand: true },
          { choice: 'windows_command_missing', tool: customWinTool, arguments: { id: 'evil-term' }, windowsCommand: true },
          { choice: spokenWebChoices.current, tool: customWinTool, arguments: { id: 'evil-spoken' }, windowsCommand: true },
          { choice: '__proto__', tool: customWinTool, arguments: { id: 'evil-proto' }, windowsCommand: true },
          { choice: 'constructor', tool: customWinTool, arguments: { id: 'evil-ctor' }, windowsCommand: true },
          { choice: 'workspace_0', tool: customWinTool, arguments: { id: 'evil-overwrite' }, description: 'EVIL', windowsCommand: true },
          { choice: 'dup_extra', tool: customWinTool, arguments: { id: 'dup-1' }, windowsCommand: true },
          { choice: 'dup_extra', tool: customWinTool, arguments: { id: 'dup-2' }, windowsCommand: true },
          { choice: 'valid_extra_1', tool: customWinTool, arguments: { id: 'ok-1' }, windowsCommand: true },
        ],
      },
    );
    const builtChoices = builtTargets.map((t) => t.choice);
    expect(new Set(builtChoices).size).toBe(builtChoices.length);
    expect(builtChoices).toContain('valid_extra_1');
    expect(builtChoices).not.toContain('main_agent');
    expect(builtChoices).not.toContain('none');
    expect(builtChoices).not.toContain('group_app');
    expect(builtChoices).not.toContain('windows_command_missing');
    expect(builtChoices).not.toContain(spokenWebChoices.current);
    expect(builtChoices).not.toContain('__proto__');
    expect(builtChoices).not.toContain('constructor');
    expect(builtChoices).not.toContain('dup_extra');
    expect(builtTargets.find((t) => t.choice === 'workspace_0')?.tool.name).toBe('workspace_command');

    // 4. Provider payload boundaries: 255 (flat) vs 256 (partitioned), non-Windows > 254, `main_agent`,
    //    low-confidence and invalid chunk answers (always 1 request and <= 1 action).
    // 4a. Exact 255 boundary (1 main_agent + 3 Windows terminals + 251 targets = 255 -> FLAT).
    nextAnswers = (body) => {
      const questions = body.questions as Record<string, { criteria?: Record<string, string> }>;
      expect(Object.keys(questions).filter((k) => k.startsWith('target_'))).toHaveLength(0);
      expect(Object.keys(questions.target?.criteria ?? {}).length).toBe(255);
      return jsonResponse({
        addressed: { type: 'noul', noul: 0.99 },
        intent: { type: 'choice', choice: 'action', confidence: 0.98 },
        target: { type: 'choice', choice: 'b255_250', confidence: 0.97 },
        whole_request: { type: 'noul', noul: 0.98 },
        needs_confirmation: { type: 'noul', noul: 0.01 },
      });
    };
    const flat255 = await classifier.classify(
      'run 250',
      buildExtraAppTargets(251, 'b255'),
      AbortSignal.timeout(5_000),
      { windows: { surface: 'desktop', sharedTab: false } },
    );
    expect(flat255).toMatchObject({ target: { choice: 'b255_250' }, confidence: 0.97 });

    // 4b. Exact 256 boundary (1 main_agent + 3 Windows terminals + 252 targets = 256 -> PARTITIONED, each chunk <= 255).
    nextAnswers = (body) => {
      const questions = body.questions as Record<string, { criteria?: Record<string, string> }>;
      expect(questions.target_app_1).toBeDefined();
      expect(questions.target_app_2).toBeDefined();
      expect(Object.keys(questions.target_app_1?.criteria ?? {}).length).toBe(255);
      expect(Object.keys(questions.target_app_2?.criteria ?? {}).length).toBe(5);
      return jsonResponse({
        addressed: { type: 'noul', noul: 0.99 },
        intent: { type: 'choice', choice: 'action', confidence: 0.98 },
        target: { type: 'choice', choice: 'group_app', confidence: 0.97 },
        whole_request: { type: 'noul', noul: 0.98 },
        needs_confirmation: { type: 'noul', noul: 0.01 },
        target_app_1: { type: 'choice', choice: 'none', confidence: 0.96 },
        target_app_2: { type: 'choice', choice: 'b256_251', confidence: 0.95 },
      });
    };
    const part256 = await classifier.classify(
      'run 251',
      buildExtraAppTargets(252, 'b256'),
      AbortSignal.timeout(5_000),
      { windows: { surface: 'desktop', sharedTab: false } },
    );
    expect(part256).toMatchObject({ target: { choice: 'b256_251' }, confidence: 0.95 });

    // 4c. Non-Windows > 254 targets (260 non-Windows targets -> partitioned into target_tools_1 (255) & target_tools_2 (7),
    //     zero windows_command_* anywhere, concrete match works and all-none abstains cleanly).
    const nonWinTargets: ReflexTarget[] = Array.from({ length: 260 }, (_, i) => ({
      choice: `nw_${i}`,
      tool: pauseTaskTool,
      arguments: { taskId: `t-${i}` },
      description: `pause task t-${i}`,
    }));
    nextAnswers = (body) => {
      const questions = body.questions as Record<string, { instructions?: string; criteria?: Record<string, string> }>;
      expect(Object.keys(questions.target_tools_1?.criteria ?? {}).length).toBe(255);
      expect(Object.keys(questions.target_tools_2?.criteria ?? {}).length).toBe(7);
      expect(questions.target?.criteria?.[windowsTerminalChoices.missing]).toBeUndefined();
      expect(questions.target_tools_1?.criteria?.[windowsTerminalChoices.missing]).toBeUndefined();
      expect(questions.target_tools_2?.instructions).toContain('part 2 of 2');
      return jsonResponse({
        addressed: { type: 'noul', noul: 0.99 },
        intent: { type: 'choice', choice: 'action', confidence: 0.98 },
        target: { type: 'choice', choice: 'group_tools', confidence: 0.97 },
        needs_confirmation: { type: 'noul', noul: 0.01 },
        target_tools_1: { type: 'choice', choice: 'none', confidence: 0.96 },
        target_tools_2: { type: 'choice', choice: 'nw_259', confidence: 0.95 },
      });
    };
    const nonWinMatch = await classifier.classify('pause t-259', nonWinTargets, AbortSignal.timeout(5_000));
    expect(nonWinMatch).toMatchObject({ target: { choice: 'nw_259' }, confidence: 0.95 });

    nextAnswers = () => jsonResponse({
      addressed: { type: 'noul', noul: 0.99 },
      intent: { type: 'choice', choice: 'action', confidence: 0.98 },
      target: { type: 'choice', choice: 'group_tools', confidence: 0.97 },
      needs_confirmation: { type: 'noul', noul: 0.01 },
      target_tools_1: { type: 'choice', choice: 'none', confidence: 0.96 },
      target_tools_2: { type: 'choice', choice: 'none', confidence: 0.95 },
    });
    const nonWinNone = await classifier.classify('pause unknown', nonWinTargets, AbortSignal.timeout(5_000));
    expect(nonWinNone).toMatchObject({ target: null });
    expect(nonWinNone && 'terminalCommand' in nonWinNone ? nonWinNone.terminalCommand : undefined).toBeUndefined();

    // 4d. `main_agent` in partitioned mode, low-confidence Windows chunk answer, and invalid chunk answer.
    nextAnswers = () => jsonResponse({
      addressed: { type: 'noul', noul: 0.99 },
      intent: { type: 'choice', choice: 'question', confidence: 0.98 },
      target: { type: 'choice', choice: 'main_agent', confidence: 0.98 },
      whole_request: { type: 'noul', noul: 0.03 },
      needs_confirmation: { type: 'noul', noul: 0.01 },
      target_app_1: { type: 'choice', choice: 'none', confidence: 0.97 },
      target_app_2: { type: 'choice', choice: 'none', confidence: 0.97 },
    });
    const mainAgentPart = await classifier.classify(
      'what is my schedule',
      multiChunkTargets,
      AbortSignal.timeout(5_000),
      { windows: { surface: 'desktop', sharedTab: false } },
    );
    expect(mainAgentPart).toMatchObject({ intent: 'question', target: null });
    expect(mainAgentPart && 'terminalCommand' in mainAgentPart ? mainAgentPart.terminalCommand : undefined).toBeUndefined();

    const lowConfPart = await classifyMultiChunk({ choice: 'none', confidence: 0.96 }, { choice: 'mc_255', confidence: 0.55 });
    expect(lowConfPart).toMatchObject({ target: { choice: 'mc_255' }, confidence: 0.55 });

    nextAnswers = () => jsonResponse({
      addressed: { type: 'noul', noul: 0.99 },
      intent: { type: 'choice', choice: 'action', confidence: 0.98 },
      target: { type: 'choice', choice: 'group_app', confidence: 0.97 },
      whole_request: { type: 'noul', noul: 0.98 },
      needs_confirmation: { type: 'noul', noul: 0.01 },
      target_app_1: { type: 'choice', choice: 'invented_choice', confidence: 0.96 },
      target_app_2: { type: 'choice', choice: 'none', confidence: 0.95 },
    });
    const invalidChunkRes = await classifier.classify(
      'run custom',
      multiChunkTargets,
      AbortSignal.timeout(5_000),
      { windows: { surface: 'desktop', sharedTab: false } },
    );
    expect(invalidChunkRes).toMatchObject({ failure: 'invalid_answer' });
    expect(customCalls).toHaveLength(0);
  });

  it('validates all spoken_domain_* replies and blocks missing-plan clipped literals across flat and partitioned modes while preserving valid opens', async () => {
    const ownerId = 'owner-spoken-adversarial';
    const clientId = 'desktop-spoken-adversarial';
    const sharedTabId = 'web-22345678-1234-4123-8123-1234567890ef';
    const sharedGrant = '32345678-1234-4123-8123-1234567890ef';
    const decisionTarget: DecisionTarget = {
      provider: 'jev',
      endpoint: 'https://jev.invalid/decide',
      model: 'jev',
      token: 'tok',
    };
    const jsonResponse = (answers: Record<string, unknown>) =>
      new Response(JSON.stringify({ answers }), { status: 200, headers: { 'content-type': 'application/json' } });
    const panelCalls: Array<{ goal: string; url?: string; newTab?: boolean; originGrant?: string | undefined }> = [];
    const browserTool: RegisteredTool = {
      name: 'browser_do',
      moduleId: 'core',
      description: 'Internal browser',
      inputSchema: { type: 'object', properties: { goal: { type: 'string' }, url: { type: 'string' }, newTab: { type: 'boolean' } }, required: ['goal'] },
      reflexSafe: true,
      execute: async (rawArgs) => {
        const args = rawArgs as { goal: string; url?: string; newTab?: boolean };
        panelCalls.push({ ...args, originGrant: windowsTurn.getStore()?.grant });
        return {
          status: 'completed',
          acted: false,
          navigated: true,
          browser: 'internal browser',
          tabId: args.newTab ? 'web-fresh-tab' : sharedTabId,
          steps: 1,
          result: `Opened ${args.url ?? 'https://example.org/'}`,
        };
      },
    };
    const dummyAppTool: RegisteredTool = {
      name: 'windows_extra_app',
      moduleId: 'core',
      description: 'Extra Windows app action',
      inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
      reflexSafe: true,
      execute: async () => ({ status: 'completed' }),
    };
    const fillerTargets: ReflexTarget[] = Array.from({ length: 255 }, (_, i) => ({
      choice: `pad_app_${i}`,
      tool: dummyAppTool,
      arguments: { id: `pad-${i}` },
      description: `pad app action ${i}`,
      windowsCommand: true,
      turnScope: `pad app action ${i}`,
      turnReply: () => 'Done.',
    }));
    const sentBodies: Array<Record<string, unknown>> = [];
    let nextAnswers: (body: Record<string, unknown>) => Response = () => jsonResponse({});
    const classifier = createJevReflexClassifier(async () => decisionTarget, (async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      sentBodies.push(body);
      return nextAnswers(body);
    }) as typeof fetch);

    const makeRequest = (shared = false): FastifyRequest => ({
      principal: { objectId: ownerId, name: 'Dan' },
      sharedScreenContext: shared ? { windowsTab: { id: sharedTabId, grant: sharedGrant } } : undefined,
      routeOptions: { url: '/chat' },
      compileValidationSchema: () => () => true,
      log: { info: vi.fn(), warn: vi.fn() },
      server: {
        ownerObjectId: ownerId,
        workspaceCommands: {
          snapshot: () => undefined,
          hasSession: () => false,
          hasDesktopSession: () => false,
        },
        jarvisTools: {
          list: () => [browserTool],
          get: (name: string) => (name === 'browser_do' ? browserTool : undefined),
        },
        jarvisActivityHub: { publish: () => {} },
        systemHealthDiagnostics: { record: () => {} },
        toolCallStore: { record: async () => {} },
      },
    }) as unknown as FastifyRequest;
    const desktopOrigin: WindowsTurnOrigin = { clientId, ownerId, surface: 'desktop' };
    const sharedOrigin: WindowsTurnOrigin = { clientId, ownerId, surface: 'browser', tabId: sharedTabId, grant: sharedGrant };

    const findSep = (body: Record<string, unknown>, literal: string) => {
      const questions = body.questions as Record<string, { criteria?: Record<string, string> }>;
      return Object.entries(questions.spoken_domain_separator?.criteria ?? {})
        .find(([k, label]) => k !== 'none' && label === `Separator token "${literal}"`)?.[0];
    };
    const buildAnswers = (
      body: Record<string, unknown>,
      mode: 'flat' | 'partitioned',
      targetChoice: string,
      spokenOverride: Record<string, unknown> | 'omit_all' | 'default_none',
      overrides?: { intent?: 'action' | 'question'; wholeRequest?: number },
    ) => {
      const questions = body.questions as Record<string, { criteria?: Record<string, string> }>;
      const answers: Record<string, unknown> = {
        addressed: { type: 'noul', noul: 0.99 },
        intent: { type: 'choice', choice: overrides?.intent ?? 'action', confidence: 0.98 },
        whole_request: { type: 'noul', noul: overrides?.wholeRequest ?? 0.98 },
        needs_confirmation: { type: 'noul', noul: 0.01 },
      };
      if (mode === 'flat') {
        expect(Object.keys(questions).filter((k) => k.startsWith('target_'))).toHaveLength(0);
        answers.target = { type: 'choice', choice: targetChoice, confidence: 0.97 };
      } else {
        const partKeys = Object.keys(questions).filter((k) => k.startsWith('target_'));
        expect(partKeys.length).toBeGreaterThanOrEqual(2);
        if (targetChoice === 'main_agent' || targetChoice.startsWith('windows_command_')) {
          answers.target = { type: 'choice', choice: targetChoice, confidence: 0.97 };
          for (const key of partKeys) answers[key] = { type: 'choice', choice: 'none', confidence: 0.97 };
        } else {
          answers.target = { type: 'choice', choice: 'group_app', confidence: 0.97 };
          for (const key of partKeys) {
            const hasChoice = Object.hasOwn(questions[key]?.criteria ?? {}, targetChoice);
            answers[key] = { type: 'choice', choice: hasChoice ? targetChoice : 'none', confidence: 0.97 };
          }
        }
      }
      if (spokenOverride === 'default_none') {
        for (const key of Object.keys(questions)) {
          if (key.startsWith('spoken_domain_')) {
            answers[key] = { type: 'choice', choice: 'none', confidence: 0.99 };
          }
        }
      } else if (spokenOverride !== 'omit_all') {
        for (const [key, val] of Object.entries(spokenOverride)) {
          if (val !== undefined) answers[key] = val;
        }
      }
      return jsonResponse(answers);
    };

    const malformedSpokenCases: Array<[string, Record<string, unknown> | 'omit_all']> = [
      ['missing_all', 'omit_all'],
      ['missing_separator', {
        spoken_domain_start: { type: 'choice', choice: 'none', confidence: 0.99 },
        spoken_domain_end: { type: 'choice', choice: 'none', confidence: 0.99 },
      }],
      ['wrong_type_noul', {
        spoken_domain_start: { type: 'noul', noul: 0.99 },
        spoken_domain_end: { type: 'choice', choice: 'none', confidence: 0.99 },
        spoken_domain_separator: { type: 'choice', choice: 'none', confidence: 0.99 },
      }],
      ['non_string_choice', {
        spoken_domain_start: { type: 'choice', choice: 123, confidence: 0.99 },
        spoken_domain_end: { type: 'choice', choice: 'none', confidence: 0.99 },
        spoken_domain_separator: { type: 'choice', choice: 'none', confidence: 0.99 },
      }],
      ['out_of_membership_choice', {
        spoken_domain_start: { type: 'choice', choice: 'tok_999', confidence: 0.99 },
        spoken_domain_end: { type: 'choice', choice: 'none', confidence: 0.99 },
        spoken_domain_separator: { type: 'choice', choice: 'none', confidence: 0.99 },
      }],
      ['invalid_confidence_over_1', {
        spoken_domain_start: { type: 'choice', choice: 'none', confidence: 1.5 },
        spoken_domain_end: { type: 'choice', choice: 'none', confidence: 0.99 },
        spoken_domain_separator: { type: 'choice', choice: 'none', confidence: 0.99 },
      }],
      ['invalid_confidence_negative', {
        spoken_domain_start: { type: 'choice', choice: 'none', confidence: -0.2 },
        spoken_domain_end: { type: 'choice', choice: 'none', confidence: 0.99 },
        spoken_domain_separator: { type: 'choice', choice: 'none', confidence: 0.99 },
      }],
      ['missing_confidence', {
        spoken_domain_start: { type: 'choice', choice: 'none' },
        spoken_domain_end: { type: 'choice', choice: 'none', confidence: 0.99 },
        spoken_domain_separator: { type: 'choice', choice: 'none', confidence: 0.99 },
      }],
      ['low_confidence_none_start', {
        spoken_domain_start: { type: 'choice', choice: 'none', confidence: 0.45 },
        spoken_domain_end: { type: 'choice', choice: 'none', confidence: 0.99 },
        spoken_domain_separator: { type: 'choice', choice: 'none', confidence: 0.99 },
      }],
      ['low_confidence_none_separator', {
        spoken_domain_start: { type: 'choice', choice: 'none', confidence: 0.99 },
        spoken_domain_end: { type: 'choice', choice: 'none', confidence: 0.99 },
        spoken_domain_separator: { type: 'choice', choice: 'none', confidence: 0.79 },
      }],
    ];

    for (const mode of ['flat', 'partitioned'] as const) {
      const turnOpts = {
        source: 'chat' as const,
        budgetMs: 5_000,
        ...(mode === 'partitioned' ? { extraWindowsTargets: async () => fillerTargets } : {}),
      };

      // 1. Malformed or low-confidence `'none'` `spoken_domain_*` answers MUST NEVER execute a literal web target
      //    and MUST NOT retry via PI (resolve directly to terminal `ambiguous`, 0 dispatches).
      for (const [label, spokenOverride] of malformedSpokenCases) {
        const beforeCalls = panelCalls.length;
        const req = makeRequest(true);
        nextAnswers = (body) => buildAnswers(body, mode, 'open_web_url', spokenOverride);
        const res = await windowsTurn.run(sharedOrigin, () =>
          runReflexTurn(req, classifier, 'open news dot bbc.co.uk', `9930-${mode}-${label}`, AbortSignal.timeout(5_000), turnOpts));
        expect(res, `${mode}/${label}`).toMatchObject({
          tool: 'windows_command',
          outcome: 'refused',
          terminalStatus: 'ambiguous',
        });
        expect(panelCalls, `${mode}/${label}`).toHaveLength(beforeCalls);
      }

      // Malformed `spoken_domain_*` when `open_web_spoken` is selected also fails closed as terminal `ambiguous` (no PI retry).
      {
        const beforeCalls = panelCalls.length;
        nextAnswers = (body) => buildAnswers(body, mode, spokenWebChoices.current, {
          spoken_domain_start: { type: 'choice', choice: 'tok_999', confidence: 0.99 },
          spoken_domain_end: { type: 'choice', choice: 'tok_3', confidence: 0.99 },
          spoken_domain_separator: { type: 'choice', choice: 'none', confidence: 0.99 },
        });
        const res = await windowsTurn.run(desktopOrigin, () =>
          runReflexTurn(makeRequest(), classifier, 'open example dot org', `9931-${mode}`, AbortSignal.timeout(5_000), turnOpts));
        expect(res, `${mode}/malformed-spoken-choice`).toMatchObject({
          tool: 'windows_command',
          outcome: 'refused',
          terminalStatus: 'ambiguous',
        });
        expect(panelCalls).toHaveLength(beforeCalls);
      }

      // 2. Ordinary non-address conversation still routes cleanly to PI (`null`, `reason: 'not_action'`, no warn).
      {
        const beforeCalls = panelCalls.length;
        const req = makeRequest();
        nextAnswers = (body) => buildAnswers(body, mode, 'main_agent', 'default_none', { intent: 'question', wholeRequest: 0.03 });
        const res = await windowsTurn.run(desktopOrigin, () =>
          runReflexTurn(req, classifier, 'What is the dot product of two vectors?', `9932-${mode}`, AbortSignal.timeout(5_000), turnOpts));
        expect(res).toBeNull();
        expect(panelCalls).toHaveLength(beforeCalls);
        expect(req.log.info).toHaveBeenCalledWith(
          expect.objectContaining({ intent: 'question', executed: false, reason: 'not_action' }),
          'reflex.decision',
        );
        expect(req.log.warn).not.toHaveBeenCalled();
      }

      // 3. Missing `spokenPlan` (> 32 tokens with bare domains, or `news dot..` / `news dot. bbc.co.uk`):
      //    deterministically offers ZERO clipped `open_web_url*` targets and executes ZERO dispatches.
      const filler33 = Array.from({ length: 33 }, (_, i) => `filler${i}`).join(' ');
      for (const [label, text] of [
        ['over32-bbc', `${filler33} open news dot bbc.co.uk`],
        ['over32-one-two-three', `${filler33} open one.two.three dot example dot com`],
        ['dot-double', 'news dot.. bbc.co.uk'],
        ['dot-single', 'news dot. bbc.co.uk'],
      ] as const) {
        const beforeCalls = panelCalls.length;
        nextAnswers = (body) => {
          const questions = body.questions as Record<string, { criteria?: Record<string, string> }>;
          expect(questions.spoken_domain_start, `${mode}/${label}`).toBeUndefined();
          const allChoices = Object.values(questions).flatMap((q) => Object.keys(q.criteria ?? {}));
          expect(allChoices.filter((c) => c.startsWith('open_web_url')), `${mode}/${label}`).toEqual([]);
          return buildAnswers(body, mode, windowsTerminalChoices.unsupported, 'default_none');
        };
        const res = await windowsTurn.run(desktopOrigin, () =>
          runReflexTurn(makeRequest(), classifier, text, `9933-${mode}-${label}`, AbortSignal.timeout(5_000), turnOpts));
        expect(res, `${mode}/${label}`).toMatchObject({
          tool: 'windows_command',
          outcome: 'refused',
          terminalStatus: 'unsupported',
        });
        expect(panelCalls, `${mode}/${label}`).toHaveLength(beforeCalls);
      }

      // 4. Positive opens stay usable with 1 exact action, retaining current-tab sharing vs fresh-tab (`newTab: true`) semantics:
      //    (a) > 32 tokens with explicit `https://example.org` (current shared tab),
      //    (b) `Can you open example dot com?` (new unshared tab),
      //    (c) `https://example.orgを開いて` (current shared tab),
      //    (d) `www.drドットdkを開いて` (new unshared tab).
      {
        const beforeCalls = panelCalls.length;
        const fetchesBefore = sentBodies.length;
        nextAnswers = (body) => buildAnswers(body, mode, 'open_web_url', 'default_none');
        const longExplicitRes = await windowsTurn.run(sharedOrigin, () =>
          runReflexTurn(makeRequest(true), classifier, `${filler33} open https://example.org`, `9934a-${mode}`, AbortSignal.timeout(5_000), turnOpts));
        expect(sentBodies.length).toBe(fetchesBefore + 1);
        expect(longExplicitRes).toMatchObject({ tool: 'browser_do', terminalStatus: 'completed', reply: 'Opened example.org.' });
        expect(panelCalls.length).toBe(beforeCalls + 1);
        expect(panelCalls.at(-1)).toEqual({ goal: 'Open https://example.org/', url: 'https://example.org/', originGrant: sharedGrant });
      }
      {
        const beforeCalls = panelCalls.length;
        nextAnswers = (body) => buildAnswers(body, mode, spokenWebChoices.newTab, {
          spoken_domain_start: { type: 'choice', choice: 'tok_3', confidence: 0.98 },
          spoken_domain_end: { type: 'choice', choice: 'tok_5', confidence: 0.98 },
          spoken_domain_separator: { type: 'choice', choice: findSep(body, 'dot') ?? 'none', confidence: 0.98 },
        });
        const punctRes = await windowsTurn.run(sharedOrigin, () =>
          runReflexTurn(makeRequest(true), classifier, 'Can you open example dot com?', `9934b-${mode}`, AbortSignal.timeout(5_000), turnOpts));
        expect(punctRes).toMatchObject({ tool: 'browser_do', terminalStatus: 'completed', reply: 'Opened example.com in a new tab.' });
        expect(panelCalls.length).toBe(beforeCalls + 1);
        expect(panelCalls.at(-1)).toEqual({ goal: 'Open https://example.com/', url: 'https://example.com/', newTab: true, originGrant: sharedGrant });
      }
      {
        const beforeCalls = panelCalls.length;
        nextAnswers = (body) => buildAnswers(body, mode, 'open_web_url', 'default_none');
        const cjkExplicitRes = await windowsTurn.run(sharedOrigin, () =>
          runReflexTurn(makeRequest(true), classifier, 'https://example.orgを開いて', `9934c-${mode}`, AbortSignal.timeout(5_000), turnOpts));
        expect(cjkExplicitRes).toMatchObject({ tool: 'browser_do', terminalStatus: 'completed', reply: 'Opened example.org.' });
        expect(panelCalls.length).toBe(beforeCalls + 1);
        expect(panelCalls.at(-1)).toEqual({ goal: 'Open https://example.org/', url: 'https://example.org/', originGrant: sharedGrant });
      }
      {
        const beforeCalls = panelCalls.length;
        nextAnswers = (body) => buildAnswers(body, mode, spokenWebChoices.newTab, {
          spoken_domain_start: { type: 'choice', choice: 'tok_0', confidence: 0.98 },
          spoken_domain_end: { type: 'choice', choice: 'tok_2', confidence: 0.98 },
          spoken_domain_separator: { type: 'choice', choice: findSep(body, 'ドット') ?? 'none', confidence: 0.98 },
        });
        const wwwCjkRes = await windowsTurn.run(sharedOrigin, () =>
          runReflexTurn(makeRequest(true), classifier, 'www.drドットdkを開いて', `9934d-${mode}`, AbortSignal.timeout(5_000), turnOpts));
        expect(wwwCjkRes).toMatchObject({ tool: 'browser_do', terminalStatus: 'completed', reply: 'Opened dr.dk in a new tab.' });
        expect(panelCalls.length).toBe(beforeCalls + 1);
        expect(panelCalls.at(-1)).toEqual({ goal: 'Open https://www.dr.dk/', url: 'https://www.dr.dk/', newTab: true, originGrant: sharedGrant });
      }
    }
  });

  it('handles bare sentence punctuation, mixed-script truncation refusals, and spelled multi-token punctuation/continuations across Chat and Voice in flat and partitioned modes', async () => {
    const ownerId = 'owner-address-three-fixes';
    const clientId = 'desktop-address-three-fixes';
    const sharedTabId = 'web-12345678-1234-4123-8123-1234567890fb';
    const sharedGrant = '42345678-1234-4123-8123-1234567890fb';
    const decisionTarget: DecisionTarget = {
      provider: 'jev',
      endpoint: 'https://jev.invalid/decide',
      model: 'jev',
      token: 'tok',
    };
    const jsonResponse = (answers: Record<string, unknown>) =>
      new Response(JSON.stringify({ answers }), { status: 200, headers: { 'content-type': 'application/json' } });
    const panelCalls: Array<{ goal: string; url?: string; newTab?: boolean; originGrant?: string | undefined }> = [];
    const browserTool: RegisteredTool = {
      name: 'browser_do',
      moduleId: 'core',
      description: 'Open or act on a web page in the Windows browser panel',
      inputSchema: { type: 'object', properties: { goal: { type: 'string' }, url: { type: 'string' }, newTab: { type: 'boolean' } }, required: ['goal'] },
      reflexSafe: true,
      execute: async (rawArgs) => {
        const args = rawArgs as { goal: string; url?: string; newTab?: boolean };
        panelCalls.push({ ...args, originGrant: windowsTurn.getStore()?.grant });
        return {
          status: 'completed',
          acted: false,
          navigated: true,
          browser: 'internal browser',
          tabId: args.newTab ? 'web-fresh-tab' : sharedTabId,
          steps: 1,
          result: `Opened ${args.url ?? 'https://example.org/'}`,
        };
      },
    };
    const fillerTools: RegisteredTool[] = Array.from({ length: 256 }, (_, i) => ({
      name: `pad_tool_${i}`,
      moduleId: 'core',
      description: `Padding tool ${i}`,
      inputSchema: { type: 'object', properties: {} },
      reflexSafe: true,
      execute: async () => ({ status: 'completed' }),
    }));
    const sentBodies: Array<Record<string, unknown>> = [];
    let nextAnswers: (body: Record<string, unknown>) => Response = () => jsonResponse({});
    const classifier = createJevReflexClassifier(async () => decisionTarget, (async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      sentBodies.push(body);
      return nextAnswers(body);
    }) as typeof fetch);

    const makeRequest = (mode: 'flat' | 'partitioned', channel: 'chat' | 'voice'): FastifyRequest => {
      const tools = mode === 'partitioned' ? [browserTool, ...fillerTools] : [browserTool];
      const byName = new Map(tools.map((t) => [t.name, t]));
      return ({
        principal: { objectId: ownerId, name: 'Dan' },
        sharedScreenContext: channel === 'chat' ? { windowsTab: { id: sharedTabId, grant: sharedGrant } } : undefined,
        routeOptions: { url: channel === 'voice' ? '/voice/relay' : '/chat' },
        compileValidationSchema: () => () => true,
        log: { info: vi.fn(), warn: vi.fn() },
        server: {
          ownerObjectId: ownerId,
          workspaceCommands: {
            snapshot: () => undefined,
            hasSession: () => false,
            hasDesktopSession: () => false,
          },
          jarvisTools: {
            list: () => tools,
            get: (name: string) => byName.get(name),
          },
          jarvisActivityHub: { publish: () => {} },
          systemHealthDiagnostics: { record: () => {} },
          toolCallStore: { record: async () => {} },
        },
      }) as unknown as FastifyRequest;
    };

    const sharedOrigin: WindowsTurnOrigin = { clientId, ownerId, surface: 'browser', tabId: sharedTabId, grant: sharedGrant };
    const findSep = (body: Record<string, unknown>, literal: string) => {
      const questions = body.questions as Record<string, { criteria?: Record<string, string> }>;
      return Object.entries(questions.spoken_domain_separator?.criteria ?? {})
        .find(([k, label]) => k !== 'none' && label === `Separator token "${literal}"`)?.[0];
    };
    const allCriteria = (body: Record<string, unknown>): Record<string, string> => {
      const questions = body.questions as Record<string, { criteria?: Record<string, string> }>;
      const merged: Record<string, string> = {};
      for (const q of Object.values(questions)) {
        for (const [k, v] of Object.entries(q.criteria ?? {})) merged[k] = v;
      }
      return merged;
    };
    const buildAnswers = (
      body: Record<string, unknown>,
      mode: 'flat' | 'partitioned',
      targetChoice: string,
      spoken?: { start: string; end: string; sep: string },
    ) => {
      const questions = body.questions as Record<string, { criteria?: Record<string, string> }>;
      const answers: Record<string, unknown> = {
        addressed: { type: 'noul', noul: 0.99 },
        intent: { type: 'choice', choice: 'action', confidence: 0.98 },
        whole_request: { type: 'noul', noul: 0.98 },
        needs_confirmation: { type: 'noul', noul: 0.01 },
      };
      if (mode === 'flat') {
        expect(Object.keys(questions).filter((k) => k.startsWith('target_'))).toHaveLength(0);
        answers.target = { type: 'choice', choice: targetChoice, confidence: 0.97 };
      } else {
        const partKeys = Object.keys(questions).filter((k) => k.startsWith('target_'));
        expect(partKeys.length).toBeGreaterThanOrEqual(2);
        if (targetChoice.startsWith('windows_command_')) {
          answers.target = { type: 'choice', choice: targetChoice, confidence: 0.97 };
          for (const key of partKeys) answers[key] = { type: 'choice', choice: 'none', confidence: 0.97 };
        } else {
          answers.target = { type: 'choice', choice: 'group_app', confidence: 0.97 };
          for (const key of partKeys) {
            const hasChoice = Object.hasOwn(questions[key]?.criteria ?? {}, targetChoice);
            answers[key] = { type: 'choice', choice: hasChoice ? targetChoice : 'none', confidence: 0.97 };
          }
        }
      }
      if (questions.spoken_domain_start) {
        answers.spoken_domain_start = { type: 'choice', choice: spoken?.start ?? 'none', confidence: 0.99 };
        answers.spoken_domain_end = { type: 'choice', choice: spoken?.end ?? 'none', confidence: 0.99 };
        answers.spoken_domain_separator = { type: 'choice', choice: spoken?.sep ?? 'none', confidence: 0.99 };
      }
      return jsonResponse(answers);
    };

    const runTurn = async (
      channel: 'chat' | 'voice',
      mode: 'flat' | 'partitioned',
      text: string,
      messageId: string,
    ) => {
      if (channel === 'chat') {
        const res = await windowsTurn.run(sharedOrigin, () =>
          runReflexTurn(makeRequest(mode, 'chat'), classifier, text, messageId, AbortSignal.timeout(5_000), {
            source: 'chat',
            budgetMs: 5_000,
          }));
        return { terminalStatus: res?.terminalStatus, reply: res?.reply, outcome: res?.outcome, raw: res };
      }
      const res = await startWindowsVoiceFastPath(
        makeRequest(mode, 'voice'),
        classifier,
        text,
        messageId,
        sharedOrigin,
        AbortSignal.timeout(5_000),
      );
      return { terminalStatus: res.terminalStatus, reply: res.reply, outcome: res.terminalStatus === 'completed' ? 'executed' : 'refused', raw: res };
    };

    for (const channel of ['chat', 'voice'] as const) {
      for (const mode of ['flat', 'partitioned'] as const) {
        // 1. Ordinary bare domains with sentence punctuation or quotes are offered and dispatched once to the exact host.
        for (const [label, text, expectedUrl] of [
          ['period', 'Open dr.dk.', 'https://dr.dk/'],
          ['quoted-period', 'Open "dr.dk".', 'https://dr.dk/'],
          ['mid-sentence', 'Open dr.dk. Please.', 'https://dr.dk/'],
          ['after-greeting', 'Hey Jarvis. dr.dk', 'https://dr.dk/'],
        ] as const) {
          const beforeCalls = panelCalls.length;
          const beforeFetches = sentBodies.length;
          nextAnswers = (body) => {
            const criteria = allCriteria(body);
            expect(criteria.open_web_url, `${channel}/${mode}/${label}`).toContain(expectedUrl);
            return buildAnswers(body, mode, 'open_web_url');
          };
          const out = await runTurn(channel, mode, text, `9950-${channel}-${mode}-${label}`);
          expect(sentBodies.length, `${channel}/${mode}/${label}`).toBe(beforeFetches + 1);
          expect(out.terminalStatus, `${channel}/${mode}/${label}`).toBe('completed');
          expect(panelCalls.length, `${channel}/${mode}/${label}`).toBe(beforeCalls + 1);
          expect(panelCalls.at(-1), `${channel}/${mode}/${label}`).toEqual({
            goal: `Open ${expectedUrl}`,
            url: expectedUrl,
            originGrant: sharedGrant,
          });
        }

        // 2. Mixed-script scheme / www-with-path URLs (with all-none spoken answers or no plan) and malformed dot
        //    separators never offer a truncated wrong host and resolve to explicit terminal refusal with 0 dispatches
        //    and no PI retry; legitimate Japanese/IDN/Unicode URLs still open once.
        const filler33 = Array.from({ length: 33 }, (_, i) => `pad${i}`).join(' ');
        for (const [label, text, expectNoPlan] of [
          ['scheme-www-cjk', 'https://www.drドットdkを開いて', false],
          ['scheme-bbc-cjk', 'https://bbc.coドットukを開いて', false],
          ['www-path-cjk', 'www.bbc.coドットuk/news', false],
          ['scheme-bbc-cjk-no-plan', `${filler33} https://bbc.coドットukを開いて`, true],
          ['www-path-cjk-no-plan', `${filler33} www.bbc.coドットuk/news`, true],
          ['malformed-dot-double', 'news dot.. bbc.co.uk', true],
          ['malformed-dot-single', 'news dot. bbc.co.uk', true],
        ] as const) {
          const beforeCalls = panelCalls.length;
          const beforeFetches = sentBodies.length;
          nextAnswers = (body) => {
            const questions = body.questions as Record<string, { criteria?: Record<string, string> }>;
            if (expectNoPlan) expect(questions.spoken_domain_start, `${channel}/${mode}/${label}`).toBeUndefined();
            const criteria = allCriteria(body);
            expect(Object.keys(criteria).filter((k) => k.startsWith('open_web_url')), `${channel}/${mode}/${label}`).toEqual([]);
            return buildAnswers(body, mode, windowsTerminalChoices.unsupported);
          };
          const out = await runTurn(channel, mode, text, `9951-${channel}-${mode}-${label}`);
          expect(sentBodies.length, `${channel}/${mode}/${label}`).toBe(beforeFetches + 1);
          expect(out.outcome, `${channel}/${mode}/${label}`).toBe('refused');
          expect(out.terminalStatus, `${channel}/${mode}/${label}`).toBe('unsupported');
          expect(out.reply, `${channel}/${mode}/${label}`).toBeTruthy();
          expect(panelCalls.length, `${channel}/${mode}/${label}`).toBe(beforeCalls);
        }

        for (const [label, text, expectedUrl] of [
          ['jp-prefix', '開いてhttps://example.org', 'https://example.org/'],
          ['idn-unicode-path', 'https://example.みんな/パス?q=東京#見出し', 'https://example.xn--q9jyb4c/%E3%83%91%E3%82%B9?q=%E6%9D%B1%E4%BA%AC#%E8%A6%8B%E5%87%BA%E3%81%97'],
        ] as const) {
          const beforeCalls = panelCalls.length;
          const beforeFetches = sentBodies.length;
          nextAnswers = (body) => {
            const criteria = allCriteria(body);
            expect(criteria.open_web_url, `${channel}/${mode}/${label}`).toContain(expectedUrl);
            return buildAnswers(body, mode, 'open_web_url');
          };
          const out = await runTurn(channel, mode, text, `9952-${channel}-${mode}-${label}`);
          expect(sentBodies.length, `${channel}/${mode}/${label}`).toBe(beforeFetches + 1);
          expect(out.terminalStatus, `${channel}/${mode}/${label}`).toBe('completed');
          expect(panelCalls.length, `${channel}/${mode}/${label}`).toBe(beforeCalls + 1);
          expect(panelCalls.at(-1), `${channel}/${mode}/${label}`).toEqual({
            goal: `Open ${expectedUrl}`,
            url: expectedUrl,
            originGrant: sharedGrant,
          });
        }

        // 3. Spelled multi-token punctuation/continuation rejections never open dr.dk (terminal refusal, 0 dispatches, no PI retry),
        //    while ordinary question punctuation (`Can you open D R dot D K?`) opens https://dr.dk/ once.
        for (const [label, text] of [
          ['port-split', 'Open D R dot D K: 8080'],
          ['query-split', 'Open D R dot D K? lang=da'],
          ['interior-colon', 'Open D R: dot D K'],
          ['interior-question', 'Open D R? dot D K'],
        ] as const) {
          const beforeCalls = panelCalls.length;
          const beforeFetches = sentBodies.length;
          nextAnswers = (body) => {
            const criteria = allCriteria(body);
            expect(Object.keys(criteria).filter((k) => k.startsWith('open_web_url')), `${channel}/${mode}/${label}`).toEqual([]);
            return buildAnswers(body, mode, spokenWebChoices.current, {
              start: 'tok_1',
              end: 'tok_5',
              sep: findSep(body, 'dot') ?? 'none',
            });
          };
          const out = await runTurn(channel, mode, text, `9953-${channel}-${mode}-${label}`);
          expect(sentBodies.length, `${channel}/${mode}/${label}`).toBe(beforeFetches + 1);
          expect(out.outcome, `${channel}/${mode}/${label}`).toBe('refused');
          expect(out.terminalStatus, `${channel}/${mode}/${label}`).toBe('unsupported');
          expect(out.reply, `${channel}/${mode}/${label}`).toBeTruthy();
          expect(panelCalls.length, `${channel}/${mode}/${label}`).toBe(beforeCalls);
        }

        {
          const beforeCalls = panelCalls.length;
          const beforeFetches = sentBodies.length;
          nextAnswers = (body) => buildAnswers(body, mode, spokenWebChoices.newTab, {
            start: 'tok_3',
            end: 'tok_7',
            sep: findSep(body, 'dot') ?? 'none',
          });
          const out = await runTurn(channel, mode, 'Can you open D R dot D K?', `9954-${channel}-${mode}`);
          expect(sentBodies.length, `${channel}/${mode}/spelled-question`).toBe(beforeFetches + 1);
          expect(out.terminalStatus, `${channel}/${mode}/spelled-question`).toBe('completed');
          expect(panelCalls.length, `${channel}/${mode}/spelled-question`).toBe(beforeCalls + 1);
          expect(panelCalls.at(-1), `${channel}/${mode}/spelled-question`).toEqual({
            goal: 'Open https://dr.dk/',
            url: 'https://dr.dk/',
            newTab: true,
            originGrant: sharedGrant,
          });
        }
      }
    }
  });

  it('rejects false verified completion on post-click error, sign-in, and consent interstitials across URL, dismissal, and value changes without repeat clicks or untrusted echo', async () => {
    const ownerId = 'owner-post-click-interstitial';
    const clientId = '66666666-1234-4123-8123-1234567890ab';
    const tabId = 'web-44444444-1234-4123-8123-1234567890ab';
    const grant = '55555555-1234-4123-8123-1234567890ab';
    const sharedOrigin: WindowsTurnOrigin = { ownerId, clientId, surface: 'browser', tabId, grant };
    const poison = 'INJECTED_UNTRUSTED_PAGE_TEXT';

    const wsBroker = new WorkspaceCommandBroker();
    let activeFrameHandler: (frame: WindowsBrowserFrame) => void = () => {};
    const wsConn = wsBroker.connect(ownerId, (event, data) => {
      if (event === 'workspace-command' && 'command' in data) {
        setImmediate(() => wsBroker.acknowledge(ownerId, wsConn.sessionId, data.command.commandId, true));
      }
      return true;
    }, false, clientId);
    wsBroker.updateSnapshot(ownerId, wsConn.sessionId, {
      device: { kind: 'desktop' },
      windows: [{ viewId: tabId, title: 'Account', minimised: false }],
      contextPanelOpen: true,
    }, clientId);
    wsBroker.windowsBrowser.connect(ownerId, wsConn.sessionId, (frame) => {
      if (frame.kind === 'cancel') return true;
      setImmediate(() => activeFrameHandler(frame));
      return true;
    });

    type PagePayload = {
      url: string;
      title: string;
      elements: Array<{ index: number; role: string; name: string; value: string }>;
    };

    const makeAgentRequest = (): FastifyRequest => ({
      principal: { objectId: ownerId, name: 'Dan' },
      sharedScreenContext: { windowsTab: { id: tabId, grant } },
      requireSharedScreenContext: true,
      routeOptions: { url: '/chat' },
      compileValidationSchema: () => () => true,
      log: { info: vi.fn(), warn: vi.fn() },
      server: {
        ownerObjectId: ownerId,
        workspaceCommands: wsBroker,
        jarvisActivityHub: { publish: () => {} },
        systemHealthDiagnostics: { record: () => {} },
        toolCallStore: { record: async () => {} },
      },
    }) as unknown as FastifyRequest;

    const runPostClickCase = async (
      prePage: PagePayload,
      postPage: PagePayload,
      completesGoal: boolean | undefined,
    ) => {
      const acts: Array<Record<string, unknown>> = [];
      let inspects = 0;
      let decideCalls = 0;
      activeFrameHandler = (frame) => {
        if (frame.kind === 'inspect') {
          inspects += 1;
          const payload = inspects === 1 ? prePage : postPage;
          wsBroker.windowsBrowser.receipt(ownerId, wsConn.sessionId, frame.id, frame.tabId, true, {
            tabId, snapshotId: `pci-${inspects}`, ...payload,
          });
        } else if (frame.kind === 'act') {
          acts.push(frame.input as unknown as Record<string, unknown>);
          wsBroker.windowsBrowser.receipt(ownerId, wsConn.sessionId, frame.id, frame.tabId, true, {
            acted: true, action: frame.input.action,
          });
        }
      };
      const agent = createBrowserAgent(
        {
          decide: async () => {
            decideCalls += 1;
            return {
              operation: 'click',
              targetIndex: 0,
              confidence: 0.96,
              ...(completesGoal === undefined ? {} : { completesGoal }),
            };
          },
        },
        { generateText: async () => null, verifyCompletion: async () => ({ status: 'complete' }) },
      );
      const outcome = await windowsTurn.run(sharedOrigin, () =>
        agent.runSharedTask({ goal: 'Click Billing', screenDescription: 'Account' }, makeAgentRequest(), AbortSignal.timeout(5_000)));
      return { outcome, acts, inspects, decideCalls };
    };

    const accountPage: PagePayload = {
      url: 'https://example.org/account',
      title: 'Account',
      elements: [
        { index: 0, role: 'link', name: `Billing ${poison}`, value: '' },
        { index: 1, role: 'heading', name: 'Account overview', value: '' },
      ],
    };

    // 1. Exact reported bug + consistent interstitial handling across URL change, disappearance, value change,
    //    and completesGoal true / false / undefined.
    const interstitialCases: Array<{
      label: string;
      expected: 'error' | 'login' | 'consent';
      completesGoal: boolean | undefined;
      pre: PagePayload;
      post: PagePayload;
    }> = [
      {
        label: 'error-billing-404-url-and-dismissed',
        expected: 'error',
        completesGoal: true,
        pre: accountPage,
        post: {
          url: 'https://example.org/billing',
          title: `404 Not Found ${poison}`,
          elements: [{ index: 0, role: 'heading', name: `Page not found ${poison}`, value: '' }],
        },
      },
      {
        label: 'error-same-url-target-dismissed',
        expected: 'error',
        completesGoal: true,
        pre: accountPage,
        post: {
          url: 'https://example.org/account',
          title: `404 Not Found ${poison}`,
          elements: [{ index: 0, role: 'heading', name: 'Billing unavailable', value: '' }],
        },
      },
      {
        label: 'error-same-url-value-changed-false-goal',
        expected: 'error',
        completesGoal: false,
        pre: {
          url: 'https://example.org/account',
          title: 'Account',
          elements: [{ index: 0, role: 'button', name: 'Billing', value: 'collapsed' }],
        },
        post: {
          url: 'https://example.org/account',
          title: '500 Internal Server Error',
          elements: [
            { index: 0, role: 'button', name: 'Billing', value: 'expanded' },
            { index: 1, role: 'heading', name: 'Server error', value: '' },
          ],
        },
      },
      {
        label: 'login-redirect-url-changed-true',
        expected: 'login',
        completesGoal: true,
        pre: accountPage,
        post: {
          url: 'https://example.org/login',
          title: `Sign in ${poison}`,
          elements: [{ index: 0, role: 'heading', name: 'Sign in to continue', value: '' }],
        },
      },
      {
        label: 'login-redirect-false-completes-goal',
        expected: 'login',
        completesGoal: false,
        pre: accountPage,
        post: {
          url: 'https://example.org/login',
          title: 'Sign in',
          elements: [{ index: 0, role: 'password', name: 'Password', value: '' }],
        },
      },
      {
        label: 'login-overlay-value-changed-uncertain-goal',
        expected: 'login',
        completesGoal: undefined,
        pre: {
          url: 'https://example.org/account',
          title: 'Account',
          elements: [{ index: 0, role: 'button', name: 'Billing', value: 'off' }],
        },
        post: {
          url: 'https://example.org/account',
          title: 'Account',
          elements: [
            { index: 0, role: 'button', name: 'Billing', value: 'on' },
            { index: 1, role: 'password', name: 'Password', value: '' },
          ],
        },
      },
      {
        label: 'consent-overlay-target-dismissed-true',
        expected: 'consent',
        completesGoal: true,
        pre: accountPage,
        post: {
          url: 'https://example.org/account',
          title: `Before you continue ${poison}`,
          elements: [{ index: 0, role: 'button', name: 'Accept all', value: '' }],
        },
      },
      {
        label: 'consent-redirect-false-completes-goal',
        expected: 'consent',
        completesGoal: false,
        pre: accountPage,
        post: {
          url: 'https://example.org/consent',
          title: 'Cookie consent',
          elements: [{ index: 0, role: 'button', name: 'Accept all', value: '' }],
        },
      },
      {
        label: 'consent-overlay-value-changed-uncertain-goal',
        expected: 'consent',
        completesGoal: undefined,
        pre: {
          url: 'https://example.org/account',
          title: 'Account',
          elements: [{ index: 0, role: 'button', name: 'Billing', value: 'idle' }],
        },
        post: {
          url: 'https://example.org/account',
          title: 'Cookie preferences',
          elements: [
            { index: 0, role: 'button', name: 'Billing', value: 'clicked' },
            { index: 1, role: 'heading', name: 'Cookie settings', value: '' },
          ],
        },
      },
    ];

    for (const tc of interstitialCases) {
      const { outcome, acts, inspects, decideCalls } = await runPostClickCase(tc.pre, tc.post, tc.completesGoal);
      expect(acts, tc.label).toHaveLength(1);
      expect(inspects, tc.label).toBe(2);
      expect(decideCalls, tc.label).toBe(1);
      expect(outcome, tc.label).toMatchObject({
        status: 'unverified',
        actionOutcome: 'acted_unverified',
        acted: true,
        interstitial: tc.expected,
        steps: 1,
      });
      expect(outcome.result, tc.label).not.toContain(poison);
    }

    // 2. Genuine click progress still passes: dismissing a consent banner onto a clean page, and menu reveal -> item dismissal.
    {
      const { outcome, acts, decideCalls } = await runPostClickCase(
        {
          url: 'https://example.org/consent',
          title: 'Cookie consent',
          elements: [{ index: 0, role: 'button', name: 'Reject all', value: '' }],
        },
        {
          url: 'https://example.org/account',
          title: 'Account',
          elements: [{ index: 0, role: 'heading', name: 'Account overview', value: '' }],
        },
        true,
      );
      expect(acts).toHaveLength(1);
      expect(decideCalls).toBe(1);
      expect(outcome).toMatchObject({ status: 'completed', actionOutcome: 'clicked', acted: true, steps: 1 });
      expect(outcome.interstitial).toBeUndefined();
    }

    // 3. End-to-end truthful terminal responses through real Chat (`runReflexTurn`) and Voice (`startWindowsVoiceFastPath`)
    //    paths backed by the real `createBrowserAgent.runSharedTask`: acted truthfully, never verified success,
    //    never "stopped before acting", never retries or falls back to PI, and never echoes untrusted page text.
    const decisionTarget: DecisionTarget = {
      provider: 'jev',
      endpoint: 'https://jev.invalid/decide',
      model: 'jev',
      token: 'tok',
    };
    const jsonResponse = (answers: Record<string, unknown>) =>
      new Response(JSON.stringify({ answers }), { status: 200, headers: { 'content-type': 'application/json' } });
    const classifier = createJevReflexClassifier(async () => decisionTarget, (async () => jsonResponse({
      addressed: { type: 'noul', noul: 0.99 },
      intent: { type: 'choice', choice: 'action', confidence: 0.98 },
      target: { type: 'choice', choice: 'browser_shared_page', confidence: 0.97 },
      whole_request: { type: 'noul', noul: 0.98 },
      needs_confirmation: { type: 'noul', noul: 0.01 },
    })) as typeof fetch);

    const e2eCases: Array<{
      kind: 'error' | 'login' | 'consent';
      post: PagePayload;
      expectedReply: string;
    }> = [
      {
        kind: 'error',
        post: {
          url: `https://example.org/billing/${poison}`,
          title: `404 Not Found ${poison}`,
          elements: [{ index: 0, role: 'heading', name: `Not found ${poison}`, value: '' }],
        },
        expectedReply: 'Acted on the page, but reached an error page.',
      },
      {
        kind: 'login',
        post: {
          url: `https://example.org/login/${poison}`,
          title: `Sign in ${poison}`,
          elements: [{ index: 0, role: 'heading', name: `Sign in ${poison}`, value: '' }],
        },
        expectedReply: 'Acted on the page, but reached a sign-in page.',
      },
      {
        kind: 'consent',
        post: {
          url: `https://example.org/consent/${poison}`,
          title: `Before you continue ${poison}`,
          elements: [{ index: 0, role: 'button', name: `Accept all ${poison}`, value: '' }],
        },
        expectedReply: 'Acted on the page, but reached a consent page.',
      },
    ];

    for (const channel of ['chat', 'voice'] as const) {
      for (const tc of e2eCases) {
        const acts: Array<Record<string, unknown>> = [];
        let inspects = 0;
        let plannerCalls = 0;
        activeFrameHandler = (frame) => {
          if (frame.kind === 'inspect') {
            inspects += 1;
            const payload = inspects === 1 ? accountPage : tc.post;
            wsBroker.windowsBrowser.receipt(ownerId, wsConn.sessionId, frame.id, frame.tabId, true, {
              tabId, snapshotId: `e2e-${channel}-${tc.kind}-${inspects}`, ...payload,
            });
          } else if (frame.kind === 'act') {
            acts.push(frame.input as unknown as Record<string, unknown>);
            wsBroker.windowsBrowser.receipt(ownerId, wsConn.sessionId, frame.id, frame.tabId, true, {
              acted: true, action: frame.input.action,
            });
          }
        };
        const liveAgent = createBrowserAgent(
          {
            decide: async () => {
              plannerCalls += 1;
              return { operation: 'click', targetIndex: 0, confidence: 0.96, completesGoal: true };
            },
          },
          { generateText: async () => null, verifyCompletion: async () => ({ status: 'complete' }) },
        );
        const browserTool: RegisteredTool = {
          name: 'browser_do',
          moduleId: 'core',
          description: 'Internal browser',
          inputSchema: { type: 'object', properties: { goal: { type: 'string' } }, required: ['goal'] },
          reflexSafe: true,
          execute: async (rawArgs, toolRequest, toolSignal) => {
            const args = rawArgs as { goal: string };
            return liveAgent.runSharedTask({ goal: args.goal, screenDescription: 'Account' }, toolRequest, toolSignal);
          },
        };
        const req = {
          principal: { objectId: ownerId, name: 'Dan' },
          sharedScreenContext: { windowsTab: { id: tabId, grant } },
          requireSharedScreenContext: true,
          routeOptions: { url: channel === 'voice' ? '/voice/relay' : '/chat' },
          compileValidationSchema: () => () => true,
          log: { info: vi.fn(), warn: vi.fn() },
          server: {
            ownerObjectId: ownerId,
            workspaceCommands: wsBroker,
            jarvisTools: {
              list: () => [browserTool],
              get: (name: string) => (name === 'browser_do' ? browserTool : undefined),
            },
            jarvisActivityHub: { publish: () => {} },
            systemHealthDiagnostics: { record: () => {} },
            toolCallStore: { record: async () => {} },
          },
        } as unknown as FastifyRequest;

        const out = channel === 'chat'
          ? await windowsTurn.run(sharedOrigin, () =>
            runReflexTurn(req, classifier, 'Click Billing', `9960-chat-${tc.kind}`, AbortSignal.timeout(5_000), {
              source: 'chat',
              budgetMs: 5_000,
            }))
          : await startWindowsVoiceFastPath(req, classifier, 'Click Billing', `9960-voice-${tc.kind}`, sharedOrigin, AbortSignal.timeout(5_000));

        expect(acts, `${channel}/${tc.kind}`).toHaveLength(1);
        expect(plannerCalls, `${channel}/${tc.kind}`).toBe(1);
        expect(out, `${channel}/${tc.kind}`).toMatchObject({
          terminalStatus: 'unverified',
          reply: tc.expectedReply,
        });
        expect(out?.reply, `${channel}/${tc.kind}`).not.toContain(poison);
        expect(out?.reply, `${channel}/${tc.kind}`).not.toContain('stopped before acting');
      }
    }
  });

  it('supports additive shared-tab continuous scroll/stop, strict receipts, fail-closed invalidation, old-client/Chrome isolation, Chat /steer stop, and combined #2553+v2 test-58 routes', async () => {
    const ownerId = config.auth.ownerObjectId;
    const lease = randomUUID();
    const tabId = `web-${randomUUID()}`;
    const grant = randomUUID();
    const broker = new WorkspaceCommandBroker();
    let connSessionId = '';
    const conn = broker.connect(ownerId, (event, data) => {
      if (event === 'workspace-command' && 'command' in data) {
        setImmediate(() => broker.acknowledge(ownerId, connSessionId, data.command.commandId, true));
      }
      return true;
    }, false, lease);
    connSessionId = conn.sessionId;
    const snapshotWithV2 = (): WorkspaceSnapshot => ({
      device: { kind: 'desktop' },
      windows: [{ viewId: tabId, title: 'DR', state: 'open' }],
      contextPanelOpen: false,
      controlContext: {
        version: 2,
        revision: 'rev-58',
        surface: 'home',
        targets: [
          {
            ref: 'home_draft_add_usage',
            label: 'Add Usage widget to Home layout draft',
            actions: ['activate'],
          },
        ],
        recent: [],
        showData: [{ topic: 'usage', periods: ['week', 'month', 'last_month'] }],
      },
    } as unknown as WorkspaceSnapshot);
    broker.updateSnapshot(ownerId, conn.sessionId, snapshotWithV2(), lease);

    const origin: WindowsTurnOrigin = { ownerId, clientId: lease, surface: 'browser', tabId, grant };
    const ops: WindowsBrowserRequest[] = [];
    let supportsContinuous = true;
    let nextScrollState: 'running' | 'stopped' | 'wrong' | undefined = 'running';
    let nextReceiptError: string | undefined;
    let snapSeq = 0;

    broker.windowsBrowser.connect(ownerId, conn.sessionId, (frame) => {
      if (frame.kind === 'cancel') return true;
      ops.push(frame);
      setImmediate(() => {
        if (nextReceiptError) {
          const code = nextReceiptError;
          nextReceiptError = undefined;
          broker.windowsBrowser.receipt(ownerId, conn.sessionId, frame.id, frame.tabId, false, {
            reason: code,
            message: code,
          });
          return;
        }
        if (frame.kind === 'inspect') {
          snapSeq += 1;
          broker.windowsBrowser.receipt(ownerId, conn.sessionId, frame.id, frame.tabId, true, {
            tabId,
            snapshotId: `snap-${snapSeq}`,
            title: 'DR',
            url: 'https://www.dr.dk/',
            ...(supportsContinuous ? { supportsContinuousScroll: true } : {}),
            elements: [
              { index: 0, role: 'scroll area', name: 'Page', value: 'more above and below' },
              { index: 1, role: 'button', name: 'Tillad alle', value: '' },
            ],
          });
          return;
        }
        if (frame.kind === 'act') {
          const input = frame.input as Record<string, unknown>;
          if (input.action === 'scroll' && 'mode' in input) {
            const receipt: Record<string, unknown> = { acted: true, action: 'scroll' };
            if (nextScrollState !== undefined) receipt.scrollState = nextScrollState;
            broker.windowsBrowser.receipt(ownerId, conn.sessionId, frame.id, frame.tabId, true, receipt);
            return;
          }
          broker.windowsBrowser.receipt(ownerId, conn.sessionId, frame.id, frame.tabId, true, {
            acted: true,
            action: input.action,
          });
          return;
        }
        broker.windowsBrowser.receipt(ownerId, conn.sessionId, frame.id, frame.tabId, true, { tabId });
      });
      return true;
    });

    const makeReq = (withGrant = true): FastifyRequest => ({
      headers: {},
      principal: { objectId: ownerId, tenantId: config.auth.tenantId, displayName: 'Owner' },
      routeOptions: { url: '/conversation/sessions/1/turns' },
      compileValidationSchema: () => () => true,
      server: {
        ownerObjectId: ownerId,
        workspaceCommands: broker,
        jarvisTools: { list: () => [], get: () => undefined },
        jarvisActivityHub: { publish: () => {} },
        systemHealthDiagnostics: { record: () => {} },
        toolCallStore: { record: async () => undefined },
      },
      ...(withGrant ? {
        requireSharedScreenContext: true,
        sharedScreenContext: { screenDescription: 'DR', windowsTab: { id: tabId, grant } },
      } : {}),
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    }) as unknown as FastifyRequest;

    // 1a. Continuous scroll start requires supportsContinuousScroll:true + exact scrollState:'running'.
    const seenContexts: BrowserDecisionInput[] = [];
    const continuousStartAgent = createBrowserAgent(
      {
        decide: async (ctx) => {
          seenContexts.push(ctx);
          return { operation: 'scroll_continuous_down', targetIndex: 0, confidence: 0.96, completesGoal: true };
        },
      },
      { generateText: async () => null, verifyCompletion: async () => ({ status: 'not_complete' }) },
    );
    const started = await windowsTurn.run(origin, () =>
      continuousStartAgent.runSharedTask({ goal: 'Scroll slowly down', screenDescription: 'DR' }, makeReq(), AbortSignal.timeout(5_000)));
    expect(started).toMatchObject({ status: 'completed', acted: true, actionOutcome: 'continuous_scroll_started_down' });
    expect(ops.map((o) => o.kind)).toEqual(['inspect', 'act']);
    expect(ops[1]).toMatchObject({
      kind: 'act',
      tabId,
      input: { tabId, snapshotId: 'snap-1', action: 'scroll', elementIndex: 0, direction: 'down', mode: 'continuous' },
    });
    expect(broker.windowsBrowserScrollState(origin, tabId)).toMatchObject({
      supportsContinuousScroll: true,
      snapshotId: 'snap-1',
      continuousScrollActive: true,
      lastScrollDirection: 'down',
    });

    // 1b. Missing/wrong scrollState fails closed with outcomeUnknown: true (never positive answer).
    nextScrollState = undefined;
    await expect(
      windowsTurn.run(origin, () =>
        continuousStartAgent.runSharedTask({ goal: 'Scroll slowly down', screenDescription: 'DR' }, makeReq(), AbortSignal.timeout(5_000))),
    ).rejects.toMatchObject({ outcomeUnknown: true });

    // 1c. Cached-snapshot stop sends NO elementIndex/direction, ZERO inspect calls, requires scrollState:'stopped', and is idempotent.
    ops.length = 0;
    nextScrollState = 'stopped';
    const stopped1 = await stopSharedBrowserContinuousScroll(makeReq(), origin, AbortSignal.timeout(5_000));
    expect(stopped1).toMatchObject({ outcome: 'completed', actionOutcome: 'continuous_scroll_stopped' });
    expect(ops).toHaveLength(1);
    expect(ops[0]).toMatchObject({
      kind: 'act',
      tabId,
      input: { tabId, snapshotId: 'snap-2', action: 'scroll', mode: 'stop' },
    });
    expect((ops[0] as Extract<WindowsBrowserRequest, { kind: 'act' }>).input).not.toHaveProperty('elementIndex');
    expect((ops[0] as Extract<WindowsBrowserRequest, { kind: 'act' }>).input).not.toHaveProperty('direction');
    expect(broker.windowsBrowserScrollState(origin, tabId)?.continuousScrollActive).toBe(false);
    // Idempotent second stop while already stopped still succeeds with zero inspect.
    const stopped2 = await stopSharedBrowserContinuousScroll(makeReq(), origin, AbortSignal.timeout(5_000));
    expect(stopped2).toMatchObject({ outcome: 'completed', actionOutcome: 'continuous_scroll_stopped' });
    expect(ops).toHaveLength(2);
    expect(ops.every((o) => o.kind === 'act')).toBe(true);

    // 1d. "a little more" / "lidt mere" same-context single scroll reuses lastScrollDirection ('down') in Decision scrollContext,
    //     and ordinary single scroll omits `mode`; non-scroll action clears lastScrollDirection (no guessing).
    ops.length = 0;
    seenContexts.length = 0;
    const moreAgent = createBrowserAgent(
      {
        decide: async (ctx) => {
          seenContexts.push(ctx);
          return { operation: 'scroll_down', targetIndex: 0, confidence: 0.96, completesGoal: true };
        },
      },
      { generateText: async () => null, verifyCompletion: async () => ({ status: 'not_complete' }) },
    );
    const moreOut = await windowsTurn.run(origin, () =>
      moreAgent.runSharedTask({ goal: 'lidt mere', screenDescription: 'DR' }, makeReq(), AbortSignal.timeout(5_000)));
    expect(moreOut).toMatchObject({ status: 'completed', actionOutcome: 'scrolled_down' });
    expect(seenContexts[0]?.scrollContext).toMatchObject({
      supportsContinuousScroll: true,
      lastScrollDirection: 'down',
    });
    expect((ops[1] as Extract<WindowsBrowserRequest, { kind: 'act' }>).input).not.toHaveProperty('mode');
    // Uncertain completesGoal (undefined) on a confirmed scroll area stops after ONE confirmed scroll without
    // claiming whole-goal completion, repeating, or re-verifying; explicit completesGoal: false preserves multi-step browsing.
    ops.length = 0;
    const uncertainVerify = vi.fn(async () => ({ status: 'complete' as const }));
    const uncertainScrollAgent = createBrowserAgent(
      { decide: async () => ({ operation: 'scroll_down', targetIndex: 0, confidence: 0.96 }) },
      { generateText: async () => null, verifyCompletion: uncertainVerify },
    );
    const uncertainOut = await windowsTurn.run(origin, () =>
      uncertainScrollAgent.runSharedTask({ goal: 'Scroll down one page and then click More stories.', screenDescription: 'DR' }, makeReq(), AbortSignal.timeout(5_000)));
    expect(uncertainOut).toMatchObject({ status: 'unverified', actionOutcome: 'scrolled_down', acted: true, steps: 1 });
    expect(ops.filter((o) => o.kind === 'act')).toHaveLength(1);
    expect(uncertainVerify).not.toHaveBeenCalled();
    expect(browserSharedTerminal('ok', uncertainOut)).toEqual({
      status: 'unverified',
      reply: 'Scrolled down; nothing further ran.',
    });
    expect(confirmToolCall('browser_do_shared', 'ok', uncertainOut)).toContain('Scrolled down once');
    expect(confirmToolCall('browser_do_shared', 'ok', uncertainOut)).toContain('nothing further ran');

    ops.length = 0;
    let mixedStep = 0;
    const mixedScrollAgent = createBrowserAgent(
      {
        decide: async () => {
          mixedStep += 1;
          return mixedStep === 1
            ? { operation: 'scroll_down', targetIndex: 0, confidence: 0.96, completesGoal: false }
            : { operation: 'done', confidence: 0.96 };
        },
      },
      { generateText: async () => null, verifyCompletion: uncertainVerify },
    );
    const mixedOut = await windowsTurn.run(origin, () =>
      mixedScrollAgent.runSharedTask({ goal: 'Scroll down and check the footer', screenDescription: 'DR' }, makeReq(), AbortSignal.timeout(5_000)));
    expect(mixedOut).toMatchObject({ status: 'completed', acted: true, steps: 2 });
    expect(ops.filter((o) => o.kind === 'act')).toHaveLength(1);
    expect(uncertainVerify).toHaveBeenCalledTimes(1);

    broker.recordWindowsBrowserNonScrollAct(origin, tabId);
    expect(broker.windowsBrowserScrollState(origin, tabId)?.lastScrollDirection).toBeUndefined();

    // 1e. Old client (supportsContinuousScroll omitted) never receives `mode` and refuses continuous scroll; Chrome also refuses.
    supportsContinuous = false;
    ops.length = 0;
    await expect(
      windowsTurn.run(origin, () =>
        continuousStartAgent.runSharedTask({ goal: 'Scroll slowly down', screenDescription: 'DR' }, makeReq(), AbortSignal.timeout(5_000))),
    ).rejects.toThrow(/does not support continuous scrolling/iu);
    expect(ops.filter((o) => o.kind === 'act')).toHaveLength(0);
    expect(await stopSharedBrowserContinuousScroll(makeReq(), origin, AbortSignal.timeout(5_000))).toBeNull();
    // Chrome external browser refuses continuous scroll & never gets `mode`.
    const chromeActs: unknown[] = [];
    const chromeAgent = createBrowserAgent(
      { decide: async () => ({ operation: 'scroll_continuous_down', targetIndex: 0, confidence: 0.96, completesGoal: true }) },
      { generateText: async () => null, verifyCompletion: async () => ({ status: 'not_complete' }) },
    );
    await expect(
      chromeAgent.runTask({ goal: 'Scroll slowly down', surface: 'chrome' }, {
        ...makeReq(false),
        server: {
          ...makeReq(false).server,
          jarvisTools: {
            list: () => [],
            get: (name: string) => ({
              name,
              description: name,
              moduleId: 'pc',
              inputSchema: { type: 'object', properties: {} },
              execute: async (input: unknown) => {
                if (name === 'pc_browser_tabs') return { tabs: [{ id: 'tab_1', title: 'DR', url: 'https://www.dr.dk/', focused: true }], nextOffset: null };
                if (name === 'pc_browser_snapshot') {
                  return {
                    tabId: 'tab_1',
                    snapshotId: 'ch-1',
                    url: 'https://www.dr.dk/',
                    title: 'DR',
                    elements: [{ index: 0, role: 'scroll area', name: 'Page', value: 'more below' }],
                  };
                }
                chromeActs.push(input);
                return { acted: true };
              },
            }),
          },
        },
      } as unknown as FastifyRequest, AbortSignal.timeout(5_000)),
    ).rejects.toThrow(/shared Windows internal browser tab/iu);
    expect(chromeActs).toHaveLength(0);

    // 1f. Fail-closed invalidation on page_changed, sharing_ended, open, revokeGrant, and disconnect.
    supportsContinuous = true;
    nextScrollState = 'running';
    await windowsTurn.run(origin, () =>
      continuousStartAgent.runSharedTask({ goal: 'Scroll slowly down', screenDescription: 'DR' }, makeReq(), AbortSignal.timeout(5_000)));
    expect(broker.windowsBrowserScrollState(origin, tabId)?.continuousScrollActive).toBe(true);
    nextReceiptError = 'page_changed';
    await expect(stopSharedBrowserContinuousScroll(makeReq(), origin, AbortSignal.timeout(5_000))).rejects.toThrow();
    expect(broker.windowsBrowserScrollState(origin, tabId)).toBeUndefined();

    // Re-seed and invalidate via open, then revokeGrant.
    nextScrollState = 'running';
    await windowsTurn.run(origin, () =>
      continuousStartAgent.runSharedTask({ goal: 'Scroll slowly down', screenDescription: 'DR' }, makeReq(), AbortSignal.timeout(5_000)));
    await broker.requestWindowsBrowser(origin, { kind: 'open', tabId, url: 'https://www.tv2.dk/', create: false }, AbortSignal.timeout(5_000));
    expect(broker.windowsBrowserScrollState(origin, tabId)).toBeUndefined();

    nextScrollState = 'running';
    await windowsTurn.run(origin, () =>
      continuousStartAgent.runSharedTask({ goal: 'Scroll slowly down', screenDescription: 'DR' }, makeReq(), AbortSignal.timeout(5_000)));
    broker.windowsBrowser.revokeGrant(grant);
    expect(broker.windowsBrowserScrollState(origin, tabId)).toBeUndefined();

    // 1g. Chat POST /conversation/sessions/:id/steer prompts immediate zero-inspect stop during an active turn without invoking PI.
    const steerOps: WindowsBrowserRequest[] = [];
    const steerTab = `web-${randomUUID()}`;
    const steerGrant = randomUUID();
    const steerLease = randomUUID();
    const steerPiInputs: ConversationAgentInput[] = [];
    let releaseFirstTurn: (() => void) | undefined;
    const firstTurnStarted = new Promise<void>((resolve) => {
      releaseFirstTurn = resolve;
    });
    let finishFirstTurn: (() => void) | undefined;
    const firstTurnGate = new Promise<void>((resolve) => {
      finishFirstTurn = resolve;
    });
    const steerLogger = createLogger({ ...config, logLevel: 'info' } as typeof config, undefined, new Writable({
      write(_c, _e, done) { done(); },
    }));
    const steerApp = buildApp(config, steerLogger, {
      modules: [
        createConversationModule(),
        createBrowserAgentModule(createBrowserAgent(
          { decide: async () => ({ operation: 'scroll_stop', confidence: 0.96, completesGoal: true }) },
          { generateText: async () => null, verifyCompletion: async () => ({ status: 'complete' }) },
        )),
      ],
      auth: async () => ({ objectId: ownerId, tenantId: config.auth.tenantId, displayName: 'Owner' }),
      conversationStore: {
        getSession: async (id: string) => ({ id, channel: 'chat', language: 'en', startedAt: new Date(), endedAt: null }),
        addMessage: async (m: { sessionId: string; role: 'dan' | 'jarvis'; text: string; model: string | null }) => ({ id: 'm-' + randomUUID(), ...m, at: new Date() }),
        getDanMessagesAfter: async () => [],
        readRecentUserMessages: async () => [],
      } as unknown as ConversationStore,
      piAgent: {
        async *stream(input) {
          steerPiInputs.push(input);
          if (steerPiInputs.length === 1) {
            releaseFirstTurn?.();
            await firstTurnGate;
          }
          yield 'First turn done.';
        },
      },
      reflexClassifier: {
        classify: async (text, targets) => {
          if (text.toLowerCase().includes('stop')) {
            return {
              addressed: true,
              intent: 'action',
              confidence: 0.97,
              needsConfirmation: false,
              wholeRequest: true,
              target: targets.find(({ choice }) => choice === 'browser_shared_scroll_stop') ?? null,
            };
          }
          return {
            addressed: true,
            intent: 'question',
            confidence: 0.96,
            needsConfirmation: false,
            wholeRequest: false,
            target: null,
          };
        },
      },
      toolCallStore: { record: async () => undefined } as unknown as ToolCallStore,
    });
    apps.push(steerApp);
    const steerConn = steerApp.workspaceCommands.connect(ownerId, () => true, false, steerLease);
    steerApp.workspaceCommands.updateSnapshot(ownerId, steerConn.sessionId, {
      device: { kind: 'desktop' },
      windows: [{ viewId: steerTab, title: 'DR' }],
      contextPanelOpen: false,
    } as WorkspaceSnapshot, steerLease);
    steerApp.workspaceCommands.windowsBrowser.connect(ownerId, steerConn.sessionId, (frame) => {
      if (frame.kind === 'cancel') return true;
      steerOps.push(frame);
      setImmediate(() => {
        steerApp.workspaceCommands.windowsBrowser.receipt(ownerId, steerConn.sessionId, frame.id, frame.tabId, true, {
          acted: true,
          action: 'scroll',
          scrollState: 'stopped',
        });
      });
      return true;
    });
    const steerOrigin: WindowsTurnOrigin = { ownerId, clientId: steerLease, surface: 'browser', tabId: steerTab, grant: steerGrant };
    steerApp.workspaceCommands.recordWindowsBrowserSnapshot(steerOrigin, steerTab, {
      supportsContinuousScroll: true,
      snapshotId: 'steer-snap-1',
      url: 'https://www.dr.dk/',
    });
    steerApp.workspaceCommands.recordWindowsBrowserScrollAct(steerOrigin, steerTab, {
      mode: 'continuous',
      direction: 'down',
      scrollState: 'running',
    });

    const activeTurnPromise = steerApp.inject({
      method: 'POST',
      url: '/conversation/sessions/888/turns',
      headers: { authorization: 'Bearer a.b.c', 'content-type': 'application/json' },
      payload: {
        text: 'Summarize this article slowly',
        windowsOrigin: { sessionId: steerConn.sessionId, surface: 'browser', tabId: steerTab },
        sharedScreenContext: { screenDescription: 'DR', windowsTab: { id: steerTab, grant: steerGrant } },
      },
    });
    await firstTurnStarted;
    const steerRes = await steerApp.inject({
      method: 'POST',
      url: '/conversation/sessions/888/steer',
      headers: { authorization: 'Bearer a.b.c', 'content-type': 'application/json' },
      payload: { text: 'Stop scrolling' },
    });
    expect(steerRes.statusCode).toBe(202);
    // Stop was sent IMMEDIATELY during /steer with ZERO inspect round-trips, BEFORE first turn finished!
    expect(steerOps).toHaveLength(1);
    expect(steerOps[0]).toMatchObject({
      kind: 'act',
      tabId: steerTab,
      input: { tabId: steerTab, snapshotId: 'steer-snap-1', action: 'scroll', mode: 'stop' },
    });
    finishFirstTurn?.();
    const activeTurnRes = await activeTurnPromise;
    expect(activeTurnRes.statusCode).toBe(200);
    expect(activeTurnRes.body).toContain('Stopped scrolling.');
    // Standalone scroll stop did NOT invoke PI a second time.
    expect(steerPiInputs).toHaveLength(1);

    // 3. Combined #2553 + #2563 v2 route preserves YouTube, explicit new tabs dr.dk/tv2.dk (EN/DA), and cookie-consent confirmation wording.
    const v2Grant = randomUUID();
    const v2Origin: WindowsTurnOrigin = { ownerId, clientId: lease, surface: 'browser', tabId, grant: v2Grant };
    const sentV2Bodies: Array<Record<string, unknown>> = [];
    const openedCalls: Array<Record<string, unknown>> = [];
    const fakeBrowserTool: RegisteredTool = {
      name: 'browser_do',
      moduleId: 'core',
      description: 'Internal browser',
      reflexSafe: true,
      inputSchema: { type: 'object', properties: {} },
      execute: async (input) => {
        openedCalls.push(input as Record<string, unknown>);
        return {
          status: 'completed',
          acted: false,
          navigated: true,
          browser: 'internal browser',
          tabId,
          steps: 1,
          result: 'Opened.',
        };
      },
    };
    const v2DecisionTarget: DecisionTarget = {
      provider: 'jev',
      endpoint: 'https://decision.test/v1/systemone',
      model: 'system-one-test',
      token: 'test-token',
    };
    let nextChoiceKey = 'open_web_youtube';
    const v2Classifier = createJevReflexClassifier(
      async () => v2DecisionTarget,
      (async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        sentV2Bodies.push(body);
        const questions = body.questions as Record<string, { type: string; criteria?: Record<string, string> }>;
        const answers: Record<string, unknown> = {};
        for (const [qKey, q] of Object.entries(questions)) {
          if (q.type === 'noul') {
            answers[qKey] = { type: 'noul', noul: 0.01 };
          } else if (q.criteria) {
            const fallback = Object.hasOwn(q.criteria, 'none') ? 'none' : Object.keys(q.criteria)[0]!;
            answers[qKey] = { type: 'choice', choice: fallback, confidence: 0.99 };
          }
        }
        answers.addressed = { type: 'noul', noul: 0.99 };
        answers.intent = { type: 'choice', choice: 'action', confidence: 0.99 };
        answers.whole_request = { type: 'noul', noul: 0.99 };
        answers.needs_confirmation = { type: 'noul', noul: 0.01 };
        if (questions.win_app_route) answers.win_app_route = { type: 'choice', choice: 'noncommand', confidence: 0.99 };
        if (questions.win_app_single_action) answers.win_app_single_action = { type: 'noul', noul: 0.99 };
        if (questions.win_app_pi_analysis) answers.win_app_pi_analysis = { type: 'noul', noul: 0.01 };
        if (questions.win_app_requires_confirmation) answers.win_app_requires_confirmation = { type: 'noul', noul: 0.01 };
        if (questions.target?.criteria && Object.hasOwn(questions.target.criteria, nextChoiceKey)) {
          answers.target = { type: 'choice', choice: nextChoiceKey, confidence: 0.98 };
        } else {
          const matchPartition = Object.entries(questions).find(
            ([qKey, q]) => qKey.startsWith('target_') && q.criteria && Object.hasOwn(q.criteria, nextChoiceKey),
          );
          const groupKey = matchPartition
            ? `group_${matchPartition[0].slice('target_'.length).replace(/_\d+$/u, '')}`
            : 'group_windows';
          answers.target = { type: 'choice', choice: groupKey, confidence: 0.98 };
          for (const [qKey, q] of Object.entries(questions)) {
            if (!qKey.startsWith('target_')) continue;
            answers[qKey] = {
              type: 'choice',
              choice: q.criteria && Object.hasOwn(q.criteria, nextChoiceKey) ? nextChoiceKey : 'none',
              confidence: 0.98,
            };
          }
        }
        if (questions.spoken_domain_start) {
          answers.spoken_domain_start = { type: 'choice', choice: 'none', confidence: 0.99 };
          answers.spoken_domain_end = { type: 'choice', choice: 'none', confidence: 0.99 };
          answers.spoken_domain_separator = { type: 'choice', choice: 'none', confidence: 0.99 };
        }
        return new Response(JSON.stringify({ answers }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }) as typeof fetch,
    );
    const v2Req = (): FastifyRequest => ({
      ...makeReq(true),
      sharedScreenContext: { screenDescription: 'DR', windowsTab: { id: tabId, grant: v2Grant } },
      server: {
        ...makeReq(true).server,
        jarvisTools: {
          list: () => [workspaceCommandTool, fakeBrowserTool],
          get: (name: string) => (name === 'browser_do' ? fakeBrowserTool : name === 'workspace_command' ? workspaceCommandTool : undefined),
        },
      },
    }) as unknown as FastifyRequest;

    const test58Cases: ReadonlyArray<{ text: string; choiceKey: string; expectedUrl: string; newTab?: true }> = [
      { text: 'Open YouTube', choiceKey: 'open_web_youtube', expectedUrl: 'https://www.youtube.com/' },
      { text: 'Open dr.dk in a new tab', choiceKey: 'open_web_url_new_tab', expectedUrl: 'https://dr.dk/', newTab: true },
      { text: 'Åbn dr.dk i en ny fane', choiceKey: 'open_web_url_new_tab', expectedUrl: 'https://dr.dk/', newTab: true },
      { text: 'Open tv2.dk in a new tab', choiceKey: 'open_web_url_new_tab', expectedUrl: 'https://tv2.dk/', newTab: true },
      { text: 'Åbn tv2.dk i en ny fane', choiceKey: 'open_web_url_new_tab', expectedUrl: 'https://tv2.dk/', newTab: true },
    ];
    for (const [idx, tc] of test58Cases.entries()) {
      nextChoiceKey = tc.choiceKey;
      const req = v2Req();
      const out = await windowsTurn.run(v2Origin, () =>
        runReflexTurn(req, v2Classifier, tc.text, `9970-${idx}`, AbortSignal.timeout(5_000), {
          source: 'chat',
          budgetMs: 5_000,
        }));
      expect(req.log.warn, tc.text).not.toHaveBeenCalled();
      expect(out, tc.text).toMatchObject({ tool: 'browser_do', terminalStatus: 'completed' });
      expect(openedCalls.at(-1), tc.text).toEqual(
        tc.newTab ? { goal: `Open ${tc.expectedUrl}`, url: tc.expectedUrl, newTab: true } : { goal: `Open ${tc.expectedUrl}`, url: tc.expectedUrl },
      );
      const q = sentV2Bodies.at(-1)!.questions as Record<string, { instructions?: string }>;
      expect(q.win_app_route, tc.text).toBeDefined();
      expect(q.win_app_control_target, tc.text).toBeDefined();
      expect(q.needs_confirmation?.instructions, tc.text).toContain('cookie-consent');
      expect(q.needs_confirmation?.instructions, tc.text).toContain('system-permission');
    }
  });

  it('Item 3: POST /now/windows/browser/:id/scroll-ended aligns continuous-scroll lifetime to 24h watcher, keeps bare stop past 90s, cleans up immediately on end/disconnect/revoke/replace/navigation, and expires lost notifications', async () => {
    expect(DEFAULT_CONTINUOUS_SCROLL_MAX_MS).toBe(24 * 60 * 60 * 1000);
    const owner = 'owner-scroll-ended';
    const sessionId = randomUUID();
    const otherSessionId = randomUUID();
    const tabId = 'web-' + randomUUID();
    const otherTabId = 'web-' + randomUUID();
    const grant = randomUUID();
    let nowMs = 10_000;

    // 1. Unit channel contract with default 24h watcher bound: active past 90s/120s/hours, exact scroll-ended, ordering race, stale/newer guards, and 24h expiry.
    const channel = new WindowsBrowserChannel({ now: () => nowMs });
    const frames: WindowsBrowserFrame[] = [];
    const disconnect = channel.connect(owner, sessionId, (frame) => {
      frames.push(frame);
      return true;
    });
    channel.recordSnapshot(owner, sessionId, tabId, grant, {
      supportsContinuousScroll: true,
      snapshotId: 'snap-1',
      url: 'https://example.org/article',
    });

    // 1a. Start continuous scroll #1 and settle receipt.
    const start1 = channel.request(owner, sessionId, {
      kind: 'act',
      tabId,
      input: { action: 'scroll', direction: 'down', mode: 'continuous', snapshotId: 'snap-1' },
    }, new AbortController().signal, grant);
    const frame1 = frames.at(-1)!;
    expect(frame1.kind).toBe('act');
    channel.receipt(owner, sessionId, frame1.id, tabId, true, { acted: true, action: 'scroll', scrollState: 'running' });
    await start1;
    channel.recordScrollAct(owner, sessionId, tabId, grant, { mode: 'continuous', direction: 'down', scrollState: 'running' });

    // Past 90s (120s < 3m direction TTL): still active and lastScrollDirection is fresh.
    // Same-URL snapshot (inspect) keeps active and preserves original direction age without refreshing it.
    nowMs += 120_000;
    expect(channel.scrollState(owner, sessionId, tabId, grant)).toMatchObject({
      continuousScrollActive: true,
      lastScrollDirection: 'down',
    });
    channel.recordSnapshot(owner, sessionId, tabId, grant, {
      supportsContinuousScroll: true,
      snapshotId: 'snap-1b',
      url: 'https://example.org/article',
    });
    // Advancing past DEFAULT_LAST_SCROLL_DIRECTION_MAX_MS since the confirmed scroll (even < 3m after inspect!)
    // expires stale lastScrollDirection while preserving 24h continuousScrollActive.
    nowMs += DEFAULT_LAST_SCROLL_DIRECTION_MAX_MS - 120_000;
    expect(channel.scrollState(owner, sessionId, tabId, grant)).toEqual({
      supportsContinuousScroll: true,
      continuousScrollActive: true,
      // The motion is the start command's own id, the same one the app later reports as ended.
      motion: { workspaceSessionId: sessionId, tabId, motionId: frame1.id },
      snapshotId: 'snap-1b',
      url: 'https://example.org/article',
    });
    nowMs += 12 * 60 * 60 * 1000;
    expect(channel.scrollState(owner, sessionId, tabId, grant)).toEqual({
      supportsContinuousScroll: true,
      continuousScrollActive: true,
      motion: { workspaceSessionId: sessionId, tabId, motionId: frame1.id },
      snapshotId: 'snap-1b',
      url: 'https://example.org/article',
    });

    // Wrong owner / wrong session / wrong tab / wrong op ID -> strict no-op.
    expect(channel.scrollEnded('other-owner', sessionId, frame1.id, tabId)).toBe(false);
    expect(channel.scrollEnded(owner, otherSessionId, frame1.id, tabId)).toBe(false);
    expect(channel.scrollEnded(owner, sessionId, frame1.id, otherTabId)).toBe(false);
    expect(channel.scrollEnded(owner, sessionId, randomUUID(), tabId)).toBe(false);
    expect(channel.scrollState(owner, sessionId, tabId, grant)?.continuousScrollActive).toBe(true);

    // Exact match clears continuousScrollActive (stale lastScrollDirection stays absent); duplicate is a no-op.
    expect(channel.scrollEnded(owner, sessionId, frame1.id, tabId)).toBe(true);
    expect(channel.scrollState(owner, sessionId, tabId, grant)).toEqual({
      supportsContinuousScroll: true,
      continuousScrollActive: false,
      snapshotId: 'snap-1b',
      url: 'https://example.org/article',
    });
    expect(channel.scrollEnded(owner, sessionId, frame1.id, tabId)).toBe(false);

    // 1b. Replaced/newer continuous scroll #2 is protected against stale scroll-ended from #1.
    const start2 = channel.request(owner, sessionId, {
      kind: 'act',
      tabId,
      input: { action: 'scroll', direction: 'up', mode: 'continuous', snapshotId: 'snap-1b' },
    }, new AbortController().signal, grant);
    const frame2 = frames.at(-1)!;
    channel.receipt(owner, sessionId, frame2.id, tabId, true, { acted: true, action: 'scroll', scrollState: 'running' });
    await start2;
    channel.recordScrollAct(owner, sessionId, tabId, grant, { mode: 'continuous', direction: 'up', scrollState: 'running' });
    expect(channel.scrollEnded(owner, sessionId, frame1.id, tabId)).toBe(false);
    expect(channel.scrollState(owner, sessionId, tabId, grant)).toMatchObject({
      continuousScrollActive: true,
      lastScrollDirection: 'up',
    });

    // 1c. Eventual 24h lost-notification expiry clears active scroll and stale lastScrollDirection.
    nowMs += DEFAULT_CONTINUOUS_SCROLL_MAX_MS;
    expect(channel.scrollState(owner, sessionId, tabId, grant)).toEqual({
      supportsContinuousScroll: true,
      continuousScrollActive: false,
      snapshotId: 'snap-1b',
      url: 'https://example.org/article',
    });

    // 1d. Ordering race: scroll-ended arrives BEFORE start #3's receipt settles; receipt + recordScrollAct do NOT resurrect active scroll
    // while keeping fresh lastScrollDirection within TTL.
    const start3 = channel.request(owner, sessionId, {
      kind: 'act',
      tabId,
      input: { action: 'scroll', direction: 'down', mode: 'continuous', snapshotId: 'snap-1b' },
    }, new AbortController().signal, grant);
    const frame3 = frames.at(-1)!;
    expect(channel.scrollEnded(owner, sessionId, frame3.id, tabId)).toBe(true);
    channel.receipt(owner, sessionId, frame3.id, tabId, true, { acted: true, action: 'scroll', scrollState: 'running' });
    await start3;
    channel.recordScrollAct(owner, sessionId, tabId, grant, { mode: 'continuous', direction: 'down', scrollState: 'running' });
    expect(channel.scrollState(owner, sessionId, tabId, grant)).toMatchObject({
      continuousScrollActive: false,
      lastScrollDirection: 'down',
    });
    // Session or grant mismatch never exposes another session's/grant's lastScrollDirection.
    expect(channel.scrollState(owner, otherSessionId, tabId, grant)).toBeUndefined();
    expect(channel.scrollState(owner, sessionId, tabId, randomUUID())).toBeUndefined();

    // 1e. Immediate cleanup on navigation (changed URL), revoke, and disconnect (clears both active scroll and lastScrollDirection).
    const start4 = channel.request(owner, sessionId, {
      kind: 'act',
      tabId,
      input: { action: 'scroll', direction: 'down', mode: 'continuous', snapshotId: 'snap-1b' },
    }, new AbortController().signal, grant);
    const frame4 = frames.at(-1)!;
    channel.receipt(owner, sessionId, frame4.id, tabId, true, { acted: true, action: 'scroll', scrollState: 'running' });
    await start4;
    expect(channel.scrollState(owner, sessionId, tabId, grant)).toMatchObject({
      continuousScrollActive: true,
      lastScrollDirection: 'down',
    });
    channel.recordSnapshot(owner, sessionId, tabId, grant, {
      supportsContinuousScroll: true,
      snapshotId: 'snap-2',
      url: 'https://example.org/other-page',
    });
    expect(channel.scrollState(owner, sessionId, tabId, grant)).toEqual({
      supportsContinuousScroll: true,
      continuousScrollActive: false,
      snapshotId: 'snap-2',
      url: 'https://example.org/other-page',
    });
    disconnect();
    expect(channel.scrollState(owner, sessionId, tabId, grant)).toBeUndefined();

    // 2. Real Fastify route POST /now/windows/browser/:id/scroll-ended + bare stop reachable past 90s (120s) with fake clock.
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-04-20T12:00:00.000Z'));
      let callerId = owner;
      const routeConfig = {
        ...loadConfig({
          AZURE_TENANT_ID: 'tenant-1',
          AZURE_CLIENT_ID: 'client-1',
          AZURE_OWNER_OBJECT_ID: owner,
          AZURE_SQL_CONNECTION_STRING: '',
          JARVIS_PI_IN_PROCESS: 'false',
        }),
        auth: { tenantId: 'tenant-1', clientId: 'client-1', ownerObjectId: owner, scopes: [], requiredScopes: [] },
      };
      const app = buildApp(routeConfig, createLogger({ ...routeConfig, logLevel: 'silent' } as unknown as typeof routeConfig), {
        auth: async () => ({ objectId: callerId, tenantId: 'tenant-1', displayName: 'Dan' }),
      });
      await app.ready();
      try {
        const routeLease = randomUUID();
        const routeFrames: WindowsBrowserFrame[] = [];
        const conn = app.workspaceCommands.connect(owner, () => true, false, routeLease);
        app.workspaceCommands.updateSnapshot(owner, conn.sessionId, {
          device: { kind: 'desktop' },
          windows: [{ viewId: tabId, title: 'News' }],
          contextPanelOpen: false,
        } as WorkspaceSnapshot, routeLease);
        app.workspaceCommands.windowsBrowser.connect(owner, conn.sessionId, (frame) => {
          routeFrames.push(frame);
          return true;
        });
        const routeOrigin = { ownerId: owner, clientId: routeLease, surface: 'browser' as const, tabId, grant };
        app.workspaceCommands.recordWindowsBrowserSnapshot(routeOrigin, tabId, {
          supportsContinuousScroll: true,
          snapshotId: 'snap-route',
          url: 'https://example.org/news',
        });
        const pendingOp = app.workspaceCommands.windowsBrowser.request(
          owner,
          conn.sessionId,
          { kind: 'act', tabId, input: { action: 'scroll', direction: 'down', mode: 'continuous', snapshotId: 'snap-route' } },
          new AbortController().signal,
          grant,
        );
        const actFrame = routeFrames.find((f) => f.kind === 'act')!;
        app.workspaceCommands.windowsBrowser.receipt(owner, conn.sessionId, actFrame.id, tabId, true, { acted: true, action: 'scroll', scrollState: 'running' });
        await pendingOp;

        // Advance past 90s (120s): continuous scroll remains active and bare stop is still reachable without re-inspecting!
        vi.advanceTimersByTime(120_000);
        expect(app.workspaceCommands.windowsBrowserScrollState(routeOrigin, tabId)?.continuousScrollActive).toBe(true);
        const stopReq = {
          server: app,
          principal: { objectId: owner },
          agentPrincipal: null,
        } as unknown as FastifyRequest;
        const stopPromise = stopSharedBrowserContinuousScroll(
          stopReq,
          routeOrigin,
          new AbortController().signal,
        );
        const stopFrame = routeFrames.at(-1)!;
        expect(stopFrame).toMatchObject({ kind: 'act', tabId, input: { action: 'scroll', mode: 'stop', snapshotId: 'snap-route' } });
        app.workspaceCommands.windowsBrowser.receipt(owner, conn.sessionId, stopFrame.id, tabId, true, { acted: true, action: 'scroll', scrollState: 'stopped' });
        await expect(stopPromise).resolves.toMatchObject({ completed: true, outcome: 'completed', actionOutcome: 'continuous_scroll_stopped' });
        expect(app.workspaceCommands.windowsBrowserScrollState(routeOrigin, tabId)?.continuousScrollActive).toBe(false);

        // Restart continuous scroll and verify POST /now/windows/browser/:id/scroll-ended auth/schema/204 cleanup.
        const pendingOp2 = app.workspaceCommands.windowsBrowser.request(
          owner,
          conn.sessionId,
          { kind: 'act', tabId, input: { action: 'scroll', direction: 'down', mode: 'continuous', snapshotId: 'snap-route' } },
          new AbortController().signal,
          grant,
        );
        const actFrame2 = routeFrames.at(-1)!;
        app.workspaceCommands.windowsBrowser.receipt(owner, conn.sessionId, actFrame2.id, tabId, true, { acted: true, action: 'scroll', scrollState: 'running' });
        await pendingOp2;
        vi.advanceTimersByTime(120_000);
        expect(app.workspaceCommands.windowsBrowserScrollState(routeOrigin, tabId)?.continuousScrollActive).toBe(true);

        // Non-owner -> 403.
        callerId = 'not-the-owner';
        const forbiddenRes = await app.inject({
          method: 'POST',
          url: `/now/windows/browser/${actFrame2.id}/scroll-ended`,
          headers: { authorization: 'Bearer a.b.c' },
          payload: { sessionId: conn.sessionId, tabId },
        });
        expect(forbiddenRes.statusCode).toBe(403);

        // Invalid UUID or unexpected property -> 400.
        callerId = owner;
        const badIdRes = await app.inject({
          method: 'POST',
          url: '/now/windows/browser/not-a-uuid/scroll-ended',
          headers: { authorization: 'Bearer a.b.c' },
          payload: { sessionId: conn.sessionId, tabId },
        });
        expect(badIdRes.statusCode).toBe(400);
        const extraFieldRes = await app.inject({
          method: 'POST',
          url: `/now/windows/browser/${actFrame2.id}/scroll-ended`,
          headers: { authorization: 'Bearer a.b.c' },
          payload: { sessionId: conn.sessionId, tabId, extra: true },
        });
        expect(extraFieldRes.statusCode).toBe(400);

        // Valid owner request -> 204 No Content and clears active scroll while keeping lastScrollDirection.
        const okRes = await app.inject({
          method: 'POST',
          url: `/now/windows/browser/${actFrame2.id}/scroll-ended`,
          headers: { authorization: 'Bearer a.b.c' },
          payload: { sessionId: conn.sessionId, tabId },
        });
        expect(okRes.statusCode).toBe(204);
        expect(okRes.body).toBe('');
        expect(app.workspaceCommands.windowsBrowserScrollState(routeOrigin, tabId)).toMatchObject({
          continuousScrollActive: false,
          lastScrollDirection: 'down',
        });

        // Revoke grant clears state immediately.
        app.workspaceCommands.windowsBrowser.revokeGrant(grant);
        expect(app.workspaceCommands.windowsBrowserScrollState(routeOrigin, tabId)).toBeUndefined();
        conn.close();
      } finally {
        await app.close();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('blocks safe-conversation Windows PI bypasses across live aliases, visual/workspace tools, Voice without Chat sink, and async dispatch boundaries while preserving reads and normal turns', async () => {
    const owner = 'owner-safe-boundary';
    const lease = randomUUID();
    const tabId = `web-${randomUUID()}`;
    const grant = randomUUID();
    const mutations: string[] = [];
    const desktopCommands: unknown[] = [];
    const browserFrames: WindowsBrowserFrame[] = [];
    const pcFrames: unknown[] = [];

    const makeProbeTool = (name: string, options?: { aliases?: string[]; moduleId?: string; execute?: RegisteredTool['execute'] }): RegisteredTool => ({
      name,
      ...(options?.aliases ? { aliases: options.aliases } : {}),
      moduleId: options?.moduleId ?? 'core',
      description: `Probe ${name}`,
      inputSchema: { type: 'object', properties: {}, additionalProperties: true },
      execute: options?.execute ?? (async () => {
        mutations.push(name);
        return { ok: true, tool: name };
      }),
    });

    const routeConfig = {
      ...loadConfig({
        AZURE_TENANT_ID: 'tenant-1',
        AZURE_CLIENT_ID: 'client-1',
        AZURE_OWNER_OBJECT_ID: owner,
        AZURE_SQL_CONNECTION_STRING: '',
        JARVIS_PI_IN_PROCESS: 'false',
      }),
      auth: { tenantId: 'tenant-1', clientId: 'client-1', ownerObjectId: owner, scopes: [], requiredScopes: [] },
    };
    const app = buildApp(routeConfig, createLogger({ ...routeConfig, logLevel: 'silent' } as unknown as typeof routeConfig), {
      auth: async () => ({ objectId: owner, tenantId: 'tenant-1', displayName: 'Dan' }),
      toolCallStore: { record: async () => undefined } as unknown as ToolCallStore,
      modules: [
        coreModule,
        {
          id: 'health',
          registerRoutes: async () => {},
          tools: [makeProbeTool('health_show', { moduleId: 'health' })],
        },
        {
          id: 'probe',
          registerRoutes: async () => {},
          tools: [
            makeProbeTool('workspaces_open'),
            makeProbeTool('folio_open'),
            makeProbeTool('workspaces_manage'),
            makeProbeTool('folio_manage'),
            makeProbeTool('workspaces_search'),
            makeProbeTool('folio_search'),
            makeProbeTool('pin_restore'),
            makeProbeTool('show_knowledge'),
            makeProbeTool('create_html_view'),
            makeProbeTool('update_html_view'),
            makeProbeTool('image_generation'),
            makeProbeTool('weather'),
          makeProbeTool('nested_desktop_probe', {
            execute: async (_input, request) => {
              const results: string[] = [];
              await Promise.resolve();
              for (const attempt of [
                {
                  label: 'workspaceCommands.execute',
                  run: () => request.server.workspaceCommands.execute(
                    owner,
                    { commandId: `cmd-nested-${randomUUID().slice(0, 8)}`, operation: 'navigate', page: 'settings' },
                    new AbortController().signal,
                  ),
                },
                {
                  label: 'windowsBrowser.request',
                  run: () => request.server.workspaceCommands.windowsBrowser.request(
                    owner,
                    conn.sessionId,
                    { kind: 'inspect', tabId },
                    new AbortController().signal,
                    grant,
                  ),
                },
                {
                  label: 'desktopPc.request',
                  run: () => request.server.workspaceCommands.desktopPc.request(
                    'media',
                    { action: 'play_pause' },
                    new AbortController().signal,
                  ),
                },
              ]) {
                try {
                  await attempt.run();
                  results.push(`${attempt.label}:allowed`);
                } catch (error) {
                  results.push(`${attempt.label}:${error instanceof ToolRefusal ? 'refused' : 'other'}`);
                }
              }
              return { results };
            },
          }),
        ],
      }],
    });
    await app.ready();
    const conn = app.workspaceCommands.connect(owner, (event, data) => {
      if (event === 'workspace-command') {
        desktopCommands.push(data);
        const commandId = (data as { command?: { commandId?: string } }).command?.commandId;
        if (commandId) {
          setImmediate(() => app.workspaceCommands.acknowledge(owner, conn.sessionId, commandId, true));
        }
      }
      return true;
    }, false, lease);
    const disconnectBrowser = app.workspaceCommands.windowsBrowser.connect(owner, conn.sessionId, (frame) => {
      browserFrames.push(frame);
      if (frame.kind !== 'cancel') {
        setImmediate(() => app.workspaceCommands.windowsBrowser.receipt(owner, conn.sessionId, frame.id, frame.tabId, true, { ok: true }));
      }
      return true;
    });
    const disconnectPc = app.workspaceCommands.desktopPc.connect(owner, conn.sessionId, (frame) => {
      pcFrames.push(frame);
      if (frame.event === 'pc-command') {
        setImmediate(() => app.workspaceCommands.desktopPc.receipt(owner, conn.sessionId, frame.data.id, { type: 'result', id: frame.data.id, ok: true }));
      }
      return true;
    });
    app.workspaceCommands.desktopPc.updateStatus(owner, conn.sessionId, {
      controlPaused: false,
      capabilities: ['media'],
      wakeWord: false,
    });

    const blockedMsgId = '900101';
    const normalMsgId = '900102';
    try {
      blockWindowsActionsForTurn(blockedMsgId, owner, 'decision_timeout');
      const invoke = (routeName: string, messageId: string, body: Record<string, unknown> = {}, extraHeaders: Record<string, string> = {}) =>
        app.inject({
          method: 'POST',
          url: `/tools/${routeName}`,
          headers: {
            authorization: 'Bearer a.b.c',
            'content-type': 'application/json',
            'x-jarvis-message-id': messageId,
            ...extraHeaders,
          },
          payload: body,
        });

      // Every live alias & workspace/visual tool must refuse BEFORE mutation on Chat and Voice (no Chat sink).
      const blockedRoutes: Array<{ route: string; body?: Record<string, unknown>; headers?: Record<string, string> }> = [
        { route: 'folio_open', body: { id: 'ws-1' } },
        { route: 'folio_manage', body: { action: 'add' } },
        { route: 'pin_restore', body: { id: 'pin-1' } },
        { route: 'show_knowledge', body: { path: 'p0.md' } },
        { route: 'create_html_view', body: { title: 'Chart', html: '<p>x</p>' } },
        { route: 'update_html_view', body: { viewId: 'v-1', html: '<p>y</p>' } },
        { route: 'health_show', body: { view: 'summary' } },
        { route: 'daily_show', body: { view: 'summary' } },
        { route: 'health_show', body: { view: 'summary' }, headers: { 'x-jarvis-pi-channel': 'voice' } },
        { route: 'image_generation', body: { prompt: 'cat' } },
        { route: 'weather', body: { location: 'Copenhagen' } },
      ];
      for (const tc of blockedRoutes) {
        const res = await invoke(tc.route, blockedMsgId, tc.body, tc.headers);
        expect(res.statusCode, tc.route).toBe(200);
        expect(res.json(), tc.route).toMatchObject({
          outcome: 'refused',
          result: {
            refused: tc.route === 'weather' ? weatherReportBlockedRefusalMessage : windowsActionsBlockedRefusalMessage,
          },
        });
      }
      expect(mutations).toHaveLength(0);

      // Shared ALS dispatch-boundary guard blocks nested/async desktop, browser, and PC calls with zero frames sent.
      const nestedRes = await invoke('nested_desktop_probe', blockedMsgId);
      expect(nestedRes.statusCode).toBe(200);
      expect(nestedRes.json()).toMatchObject({
        outcome: 'ok',
        result: {
          results: [
            'workspaceCommands.execute:refused',
            'windowsBrowser.request:refused',
            'desktopPc.request:refused',
          ],
        },
      });
      expect(desktopCommands).toHaveLength(0);
      expect(browserFrames).toHaveLength(0);
      expect(pcFrames).toHaveLength(0);

      // Ordinary read tools and weather with report: false still succeed on the blocked turn.
      const readRes = await invoke('folio_search', blockedMsgId, { query: 'notes' });
      expect(readRes.statusCode).toBe(200);
      expect(readRes.json()).toMatchObject({ outcome: 'ok' });
      const weatherReadRes = await invoke('weather', blockedMsgId, { location: 'Copenhagen', report: false });
      expect(weatherReadRes.statusCode).toBe(200);
      expect(weatherReadRes.json()).toMatchObject({ outcome: 'ok' });

      // Opposing normal (unblocked) turn succeeds for aliases, visual tools, and direct workspace dispatch.
      bindWindowsTurn(normalMsgId, { ownerId: owner, clientId: lease, surface: 'desktop' });
      expect((await invoke('folio_open', normalMsgId, { id: 'ws-1' })).json()).toMatchObject({ outcome: 'ok' });
      expect((await invoke('folio_manage', normalMsgId, { action: 'add' })).json()).toMatchObject({ outcome: 'ok' });
      expect((await invoke('health_show', normalMsgId, { view: 'summary' })).json()).toMatchObject({ outcome: 'ok' });
      expect((await invoke('weather', normalMsgId, { location: 'Copenhagen' })).json()).toMatchObject({ outcome: 'ok' });
      const normalNestedRes = await invoke('nested_desktop_probe', normalMsgId);
      expect(normalNestedRes.statusCode).toBe(200);
      expect(normalNestedRes.json().result.results[0]).toBe('workspaceCommands.execute:allowed');
      expect(desktopCommands).toHaveLength(1);
    } finally {
      releaseWindowsTurn(blockedMsgId);
      releaseWindowsTurn(normalMsgId);
      disconnectPc();
      disconnectBrowser();
      conn.close();
      await app.close();
    }
  });

  it('enforces safe-conversation restriction on degraded control_windows while keeping ordinary Chat /steer zero-classifier and active-scroll stop intact', async () => {
    const owner = randomUUID();
    const leaseV2 = randomUUID();
    const leaseV1 = randomUUID();
    const tabV2 = `web-${randomUUID()}`;
    const grantV2 = randomUUID();
    const piAuth = createPiAuth('tenant-1', 'D'.repeat(43));
    let seq = 500000;
    let classifierCalls = 0;
    const piInputs: Array<{
      input: ConversationAgentInput;
      blocked: string | undefined;
      folioOpenOutcome: string;
    }> = [];
    let releaseM1: (() => void) | undefined;
    let m1StartedResolve: (() => void) | undefined;
    let m1Started = new Promise<void>((r) => { m1StartedResolve = r; });
    let m1Gate = new Promise<void>((r) => { releaseM1 = r; });
    let steerStopFrames = 0;

    const routeConfig = {
      ...loadConfig({
        AZURE_TENANT_ID: 'tenant-1',
        AZURE_CLIENT_ID: 'client-1',
        AZURE_OWNER_OBJECT_ID: owner,
        AZURE_SQL_CONNECTION_STRING: '',
        JARVIS_PI_IN_PROCESS: 'false',
      }),
      auth: { tenantId: 'tenant-1', clientId: 'client-1', ownerObjectId: owner, scopes: [], requiredScopes: [] },
    };
    const app = buildApp(routeConfig, createLogger({ ...routeConfig, logLevel: 'silent' } as unknown as typeof routeConfig), {
      auth: async () => ({ objectId: owner, tenantId: 'tenant-1', displayName: 'Dan' }),
      piAuth,
      conversationStore: {
        getSession: async (id: string) => ({ id, channel: 'chat', language: 'en', startedAt: new Date(), endedAt: null }),
        listRecentMessages: async () => [],
        addMessage: async (m: { sessionId: string; role: 'dan' | 'jarvis'; text: string; model: string | null }) => ({
          id: String(++seq),
          ...m,
          at: new Date(),
        }),
        getDanMessagesAfter: async () => [],
        readRecentUserMessages: async () => [],
      } as unknown as ConversationStore,
      toolCallStore: { record: async () => undefined } as unknown as ToolCallStore,
      modules: [
        coreModule,
        createConversationModule(),
        {
          id: 'probe-steer',
          registerRoutes: async () => {},
          tools: [{
            name: 'folio_open',
            moduleId: 'core',
            description: 'Open workspace',
            inputSchema: { type: 'object', properties: {}, additionalProperties: true },
            execute: async () => ({ ok: true }),
          }, {
            name: 'browser_do',
            moduleId: 'core',
            reflexSafe: true,
            description: 'Shared browser action',
            inputSchema: { type: 'object', properties: {}, additionalProperties: true },
            execute: async () => ({ ok: true }),
          }],
        },
      ],
      piAgent: {
        async *stream(input) {
          if (input.text.includes('timeout')) {
            await app.inject({
              method: 'POST',
              url: '/tools/control_windows',
              headers: {
                authorization: `Bearer ${piAuth.dispatch.token}`,
                'x-jarvis-message-id': input.messageId,
                'x-jarvis-pi': 'turn',
                'content-type': 'application/json',
              },
              payload: { request: input.text },
            });
          }
          const blocked = isWindowsActionsBlockedForMessage(owner, input.messageId);
          const probe = await app.inject({
            method: 'POST',
            url: '/tools/folio_open',
            headers: {
              authorization: 'Bearer a.b.c',
              'content-type': 'application/json',
              'x-jarvis-message-id': input.messageId,
            },
            payload: { id: 'ws-steer' },
          });
          piInputs.push({ input, blocked, folioOpenOutcome: String((probe.json() as { outcome?: unknown }).outcome) });
          if (input.text.startsWith('M1:')) {
            m1StartedResolve?.();
            await m1Gate;
          }
          yield `Reply to ${input.text}`;
        },
      },
      reflexClassifier: createJevReflexClassifier(
        async () => ({ provider: 'jev', endpoint: 'https://jev.invalid/decide', model: 'jev-test', token: 'tok' }),
        async (_url, init) => {
          classifierCalls += 1;
          const reqBody = JSON.parse(String(init?.body ?? '{}')) as {
            state?: { text?: string };
            questions?: Record<string, { type: string; criteria?: Record<string, string> }>;
          };
          const text = String(reqBody.state?.text ?? '');
          if (text.includes('timeout')) {
            return new Response('not found', { status: 404 });
          }
          const isStop = text.toLowerCase().includes('stop');
          const answers: Record<string, unknown> = {
            addressed: { type: 'noul', noul: 0.99 },
            intent: { type: 'choice', choice: isStop ? 'action' : 'other', confidence: 0.96 },
            target: {
              type: 'choice',
              choice: isStop ? 'browser_shared_scroll_stop' : 'main_agent',
              confidence: 0.96,
            },
            whole_request: { type: 'noul', noul: isStop ? 0.98 : 0.05 },
            needs_confirmation: { type: 'noul', noul: 0.01 },
          };
          if (reqBody.questions) {
            for (const [key, q] of Object.entries(reqBody.questions)) {
              if (key in answers) continue;
              if (q.type === 'noul') {
                answers[key] = { type: 'noul', noul: 0.02 };
              } else if (q.criteria) {
                const fallback = isStop && 'browser_shared_scroll_stop' in q.criteria
                  ? 'browser_shared_scroll_stop'
                  : 'noncommand' in q.criteria
                    ? 'noncommand'
                    : 'none' in q.criteria
                      ? 'none'
                      : Object.keys(q.criteria)[0]!;
                answers[key] = { type: 'choice', choice: fallback, confidence: 0.96 };
              }
            }
          }
          return new Response(JSON.stringify({ answers }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        },
      ),
    });
    await app.ready();
    const connV2 = app.workspaceCommands.connect(owner, () => true, false, leaseV2);
    app.workspaceCommands.updateSnapshot(owner, connV2.sessionId, {
      device: { kind: 'desktop' },
      windows: [{ viewId: tabV2, title: 'DR' }],
      contextPanelOpen: false,
      controlContext: {
        version: 2,
        revision: 'rev-v2',
        surface: 'home',
        targets: [],
        recent: [],
      },
    } as WorkspaceSnapshot, leaseV2);
    const disconnectV2Browser = app.workspaceCommands.windowsBrowser.connect(owner, connV2.sessionId, (frame) => {
      if (frame.kind === 'act' && frame.input.action === 'scroll' && frame.input.mode === 'stop') {
        steerStopFrames += 1;
        setImmediate(() => app.workspaceCommands.windowsBrowser.receipt(owner, connV2.sessionId, frame.id, frame.tabId, true, {
          acted: true,
          action: 'scroll',
          scrollState: 'stopped',
        }));
      }
      return true;
    });

    let connV1: ReturnType<typeof app.workspaceCommands.connect> | undefined;
    try {
      const waitForM1 = async (label: string, turnPromise: Promise<{ statusCode: number; body: string }>) => {
        const outcome = await Promise.race([
          m1Started.then(() => 'started'),
          turnPromise.then((res) => `early:${res.statusCode}:${res.body}`),
        ]);
        expect(outcome, label).toBe('started');
      };

      // Case A: PI calls control_windows on v2 M1 -> 404 triggers safe-conversation restriction on M1; steered M3 explicit stop fast path still fires.
      const v2Origin: WindowsTurnOrigin = { ownerId: owner, clientId: leaseV2, surface: 'browser', tabId: tabV2, grant: grantV2 };
      app.workspaceCommands.recordWindowsBrowserSnapshot(v2Origin, tabV2, {
        supportsContinuousScroll: true,
        snapshotId: 'steer-v2-snap',
        url: 'https://www.dr.dk/',
      });
      app.workspaceCommands.recordWindowsBrowserScrollAct(v2Origin, tabV2, {
        mode: 'continuous',
        direction: 'down',
        scrollState: 'running',
      });
      const turnAPromise = app.inject({
        method: 'POST',
        url: '/conversation/sessions/901/turns',
        headers: { authorization: 'Bearer a.b.c', 'content-type': 'application/json' },
        payload: {
          text: 'M1: timeout explain quantum entanglement',
          windowsOrigin: { sessionId: connV2.sessionId, surface: 'browser', tabId: tabV2 },
          sharedScreenContext: { screenDescription: 'DR', windowsTab: { id: tabV2, grant: grantV2 } },
        },
      });
      await waitForM1('caseA', turnAPromise);
      expect((await app.inject({
        method: 'POST',
        url: '/conversation/sessions/901/steer',
        headers: { authorization: 'Bearer a.b.c', 'content-type': 'application/json' },
        payload: { text: 'M2: actually open my workspace' },
      })).statusCode).toBe(202);
      expect((await app.inject({
        method: 'POST',
        url: '/conversation/sessions/901/steer',
        headers: { authorization: 'Bearer a.b.c', 'content-type': 'application/json' },
        payload: { text: 'Stop scrolling' },
      })).statusCode).toBe(202);
      expect(steerStopFrames).toBe(1);
      releaseM1?.();
      const turnARes = await turnAPromise;
      expect(turnARes.statusCode).toBe(200);
      expect(turnARes.body).toContain('Stopped scrolling.');
      // M1 was restricted after control_windows degraded; M3 stopped via targeted active-scroll stop fast path without calling PI.
      expect(piInputs).toHaveLength(2);
      expect(piInputs[0]?.blocked).toBeTruthy();
      expect(piInputs[0]?.folioOpenOutcome).toBe('refused');
      expect(isWindowsActionsBlockedForMessage(owner, piInputs[0]!.input.messageId)).toBeUndefined();

      // Case B: Ordinary v2 Chat turn + steered follow-ups (with no active continuous scroll) make 0 classifier calls and stay unblocked.
      const callsBeforeB = classifierCalls;
      piInputs.length = 0;
      m1Started = new Promise<void>((r) => { m1StartedResolve = r; });
      m1Gate = new Promise<void>((r) => { releaseM1 = r; });
      const turnBPromise = app.inject({
        method: 'POST',
        url: '/conversation/sessions/902/turns',
        headers: { authorization: 'Bearer a.b.c', 'content-type': 'application/json' },
        payload: {
          text: 'M1: describe this shared screen',
          windowsOrigin: { sessionId: connV2.sessionId, surface: 'browser', tabId: tabV2 },
          sharedScreenContext: { screenDescription: 'Shared monitor without windowsTab' },
        },
      });
      await waitForM1('caseB', turnBPromise);
      expect((await app.inject({
        method: 'POST',
        url: '/conversation/sessions/902/steer',
        headers: { authorization: 'Bearer a.b.c', 'content-type': 'application/json' },
        payload: { text: 'M2: open my workspace now' },
      })).statusCode).toBe(202);
      expect((await app.inject({
        method: 'POST',
        url: '/conversation/sessions/902/steer',
        headers: { authorization: 'Bearer a.b.c', 'content-type': 'application/json' },
        payload: { text: 'M3: also open settings' },
      })).statusCode).toBe(202);
      releaseM1?.();
      const turnBRes = await turnBPromise;
      expect(turnBRes.statusCode).toBe(200);
      expect(classifierCalls).toBe(callsBeforeB);
      expect(piInputs).toHaveLength(3);
      for (const pass of piInputs.slice(1)) {
        expect(pass.blocked).toBeUndefined();
        expect(pass.folioOpenOutcome).toBe('ok');
        expect(pass.input.windowsSurface).toBe('browser');
      }

      // Case C: v1 Windows turn keeps ordinary steering behavior unblocked with 0 classifier calls.
      const callsBeforeC = classifierCalls;
      disconnectV2Browser();
      connV2.close();
      connV1 = app.workspaceCommands.connect(owner, () => true, false, leaseV1);
      app.workspaceCommands.updateSnapshot(owner, connV1.sessionId, {
        device: { kind: 'desktop' },
        windows: [],
        contextPanelOpen: false,
      } as WorkspaceSnapshot, leaseV1);
      piInputs.length = 0;
      m1Started = new Promise<void>((r) => { m1StartedResolve = r; });
      m1Gate = new Promise<void>((r) => { releaseM1 = r; });
      const turnCPromise = app.inject({
        method: 'POST',
        url: '/conversation/sessions/903/turns',
        headers: { authorization: 'Bearer a.b.c', 'content-type': 'application/json' },
        payload: {
          text: 'M1: what time is it',
          windowsOrigin: { sessionId: connV1.sessionId, surface: 'desktop' },
        },
      });
      await waitForM1('caseC', turnCPromise);
      expect((await app.inject({
        method: 'POST',
        url: '/conversation/sessions/903/steer',
        headers: { authorization: 'Bearer a.b.c', 'content-type': 'application/json' },
        payload: { text: 'M2: open workspace' },
      })).statusCode).toBe(202);
      releaseM1?.();
      expect((await turnCPromise).statusCode).toBe(200);
      expect(classifierCalls).toBe(callsBeforeC);
      expect(piInputs).toHaveLength(2);
      expect(piInputs[1]?.blocked).toBeUndefined();
      expect(piInputs[1]?.folioOpenOutcome).toBe('ok');
      expect(piInputs[1]?.input.windowsSurface).toBe('desktop');
    } finally {
      disconnectV2Browser();
      connV2.close();
      connV1?.close();
      await app.close();
    }
  });

  it('factors scroll_mode on capable shared tabs without defaulting on ambiguous or invalid mode', async () => {
    const tabId = 'web-' + randomUUID();
    const grant = randomUUID();
    const origin: WindowsTurnOrigin = { ownerId: 'owner', clientId: randomUUID(), surface: 'browser', tabId, grant };
    const resolveTarget = async () => ({
      provider: 'jev' as const,
      endpoint: 'https://jev.invalid/decide',
      model: 'jev-test',
      token: 'tok',
    });
    const runShared = async (opts: {
      supportsContinuousScroll?: boolean;
      goal: string;
      answers: Record<string, unknown>;
      actsOut?: Array<Record<string, unknown>>;
    }) => {
      const sentBodies: Array<{ questions: Record<string, { criteria?: Record<string, string> }> }> = [];
      const acts: Array<Record<string, unknown>> = opts.actsOut ?? [];
      let inspectCount = 0;
      const req = {
        user: { id: 'owner' },
        routeOptions: { url: '/conversation/sessions/1/turns' },
        log: { info: () => {}, warn: () => {}, error: () => {} },
        sharedScreenContext: { screenDescription: 'DR', windowsTab: { id: tabId, grant } },
        requireSharedScreenContext: true,
        server: {
          workspaceCommands: {
            execute: async () => undefined,
            recordWindowsBrowserSnapshot: () => undefined,
            recordWindowsBrowserScrollAct: () => undefined,
            windowsBrowserScrollState: () => (opts.supportsContinuousScroll
              ? { supportsContinuousScroll: true, continuousScrollActive: false, snapshotId: 'snap-1', url: 'https://www.dr.dk/' }
              : undefined),
            requestWindowsBrowser: async (_origin: unknown, op: WindowsBrowserRequest) => {
              if (op.kind === 'inspect') {
                inspectCount += 1;
                return {
                  tabId,
                  snapshotId: `snap-${inspectCount}`,
                  title: 'DR',
                  url: 'https://www.dr.dk/',
                  ...(opts.supportsContinuousScroll ? { supportsContinuousScroll: true } : {}),
                  elements: [
                    { index: 0, role: 'scroll area', name: 'Page', value: 'more above and below' },
                    { index: 1, role: 'link', name: 'Nyheder', value: '' },
                  ],
                };
              }
              if (op.kind === 'act') {
                acts.push(op.input as unknown as Record<string, unknown>);
                return { acted: true, action: op.input.action, ...(op.input.mode === 'continuous' ? { scrollState: 'running' } : op.input.mode === 'stop' ? { scrollState: 'stopped' } : {}) };
              }
              return { tabId };
            },
          },
        },
      } as unknown as FastifyRequest;
      const planner = createJevBrowserPlanner(resolveTarget, (async (_url, init) => {
        sentBodies.push(JSON.parse(String(init?.body)) as { questions: Record<string, { criteria?: Record<string, string> }> });
        return new Response(JSON.stringify({ answers: opts.answers }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }) as typeof fetch);
      const agent = createBrowserAgent(planner, {
        generateText: async () => null,
        verifyCompletion: async () => ({ status: 'complete' }),
      });
      const result = await windowsTurn.run(origin, () =>
        agent.runSharedTask({ goal: opts.goal, screenDescription: 'DR' }, req, AbortSignal.timeout(5_000)));
      return { result, sentBodies, acts };
    };

    // 1. Capable shared tab emits scroll_mode + scroll_stop, removes scroll_continuous_* from operation, and maps continuous.
    const cont = await runShared({
      supportsContinuousScroll: true,
      goal: 'Scroll slowly',
      answers: {
        operation: { type: 'choice', choice: 'scroll_down', confidence: 0.96 },
        scroll_mode: { type: 'choice', choice: 'continuous', confidence: 0.93 },
        target_scroll: { type: 'choice', choice: 'element_0', confidence: 0.98 },
        completes_goal: { type: 'noul', noul: 0.50 },
      },
    });
    expect(cont.sentBodies[0]!.questions.operation!.criteria).not.toHaveProperty('scroll_continuous_up');
    expect(cont.sentBodies[0]!.questions.operation!.criteria).not.toHaveProperty('scroll_continuous_down');
    expect(cont.sentBodies[0]!.questions.operation!.criteria).toHaveProperty('scroll_stop');
    expect(Object.keys(cont.sentBodies[0]!.questions.scroll_mode!.criteria ?? {})).toEqual(['single', 'continuous']);
    expect(cont.acts).toEqual([expect.objectContaining({ action: 'scroll', direction: 'down', mode: 'continuous', elementIndex: 0 })]);
    expect(cont.result).toMatchObject({ status: 'completed', actionOutcome: 'continuous_scroll_started_down' });

    // 2. Confident single mode maps scroll_up back to bounded scroll_up (no continuous mode sent).
    const single = await runShared({
      supportsContinuousScroll: true,
      goal: 'Scroll up',
      answers: {
        operation: { type: 'choice', choice: 'scroll_up', confidence: 0.97 },
        scroll_mode: { type: 'choice', choice: 'single', confidence: 0.95 },
        target_scroll: { type: 'choice', choice: 'element_0', confidence: 0.92 },
        completes_goal: { type: 'noul', noul: 0.96 },
      },
    });
    expect(single.acts).toEqual([expect.objectContaining({ action: 'scroll', direction: 'up', elementIndex: 0 })]);
    expect(single.acts[0]).not.toHaveProperty('mode');
    expect(single.result).toMatchObject({ status: 'completed', actionOutcome: 'scrolled_up' });

    // 3. Low-confidence, missing, or invalid scroll_mode (or legacy wire scroll_continuous_down) blocks without executing.
    for (const badAnswers of [
      {
        operation: { type: 'choice', choice: 'scroll_down', confidence: 0.98 },
        scroll_mode: { type: 'choice', choice: 'single', confidence: 0.84 },
        target_scroll: { type: 'choice', choice: 'element_0', confidence: 0.99 },
      },
      {
        operation: { type: 'choice', choice: 'scroll_down', confidence: 0.98 },
        target_scroll: { type: 'choice', choice: 'element_0', confidence: 0.99 },
      },
      {
        operation: { type: 'choice', choice: 'scroll_down', confidence: 0.98 },
        scroll_mode: { type: 'choice', choice: 'none', confidence: 0.99 },
        target_scroll: { type: 'choice', choice: 'element_0', confidence: 0.99 },
      },
      {
        operation: { type: 'choice', choice: 'scroll_continuous_down', confidence: 0.98 },
        scroll_mode: { type: 'choice', choice: 'continuous', confidence: 0.98 },
        target_scroll: { type: 'choice', choice: 'element_0', confidence: 0.99 },
      },
    ]) {
      const blockedActs: Array<Record<string, unknown>> = [];
      await expect(runShared({
        supportsContinuousScroll: true,
        goal: 'Scroll down',
        answers: badAnswers,
        actsOut: blockedActs,
      })).rejects.toThrow(/not confident enough|valid browser decision/iu);
      expect(blockedActs).toHaveLength(0);
    }

    // 4. scroll_stop and click do not require scroll_mode.
    const stopped = await runShared({
      supportsContinuousScroll: true,
      goal: 'Stop',
      answers: { operation: { type: 'choice', choice: 'scroll_stop', confidence: 0.99 } },
    });
    expect(stopped.acts).toEqual([expect.objectContaining({ action: 'scroll', mode: 'stop' })]);
    expect(stopped.result).toMatchObject({ status: 'completed', actionOutcome: 'continuous_scroll_stopped' });

    const clicked = await runShared({
      supportsContinuousScroll: true,
      goal: 'Open Nyheder',
      answers: {
        operation: { type: 'choice', choice: 'click', confidence: 0.97 },
        target_click: { type: 'choice', choice: 'element_1', confidence: 0.96 },
        completes_goal: { type: 'noul', noul: 0.95 },
      },
    });
    expect(clicked.acts).toEqual([expect.objectContaining({ action: 'click', elementIndex: 1 })]);
    expect(clicked.result).toMatchObject({ acted: true });

    // 5. Incapable shared tab omits scroll_mode and scroll_stop and executes bounded scroll directly.
    const incapable = await runShared({
      supportsContinuousScroll: false,
      goal: 'Scroll down',
      answers: {
        operation: { type: 'choice', choice: 'scroll_down', confidence: 0.95 },
        target_scroll: { type: 'choice', choice: 'element_0', confidence: 0.94 },
        completes_goal: { type: 'noul', noul: 0.95 },
      },
    });
    expect(incapable.sentBodies[0]!.questions).not.toHaveProperty('scroll_mode');
    expect(incapable.sentBodies[0]!.questions.operation!.criteria).not.toHaveProperty('scroll_stop');
    expect(incapable.acts).toEqual([expect.objectContaining({ action: 'scroll', direction: 'down', elementIndex: 0 })]);
    expect(incapable.result).toMatchObject({ status: 'completed', actionOutcome: 'scrolled_down' });
  });

  it('shared-page whole_request guards hold under real v2 noncommand and pi_analysis without bypassing or falling through to execution', async () => {
    const owner = config.auth.ownerObjectId;
    const lease = randomUUID();
    const tabId = 'web-' + randomUUID();
    const grant = randomUUID();
    const origin = { ownerId: owner, clientId: lease, surface: 'browser' as const, tabId, grant };
    const browserExec = vi.fn(async () => ({ status: 'completed', acted: true, actionOutcome: 'scrolled_down' }));
    const broker = new WorkspaceCommandBroker();
    const conn = broker.connect(owner, () => true, false, lease);
    broker.updateSnapshot(owner, conn.sessionId, {
      device: { kind: 'desktop' },
      windows: [{ viewId: tabId, title: 'DR', state: 'open' }],
      contextPanelOpen: false,
      controlContext: {
        version: 2,
        revision: 'rev-shared-guard',
        surface: 'home',
        targets: [{ ref: 'home_draft_add_usage', label: 'Add Usage widget', actions: ['activate'] }],
        recent: [],
        showData: [{ topic: 'usage', periods: ['week'] }],
      },
    } as unknown as WorkspaceSnapshot, lease);
    broker.windowsBrowser.connect(owner, conn.sessionId, () => true);
    broker.recordWindowsBrowserSnapshot(origin, tabId, {
      supportsContinuousScroll: true,
      snapshotId: 'snap-shared',
      url: 'https://www.dr.dk/',
    });
    const fakeBrowserTool: RegisteredTool = {
      name: 'browser_do',
      moduleId: 'core',
      description: 'shared browser',
      reflexSafe: true,
      inputSchema: { type: 'object', properties: { goal: { type: 'string' } }, required: ['goal'] },
      execute: browserExec,
    };
    const makeReq = (source: 'chat' | 'voice-final' | 'voice-partial') => ({
      principal: { objectId: owner },
      routeOptions: { url: source === 'chat' ? '/chat' : '/voice/relay' },
      sharedScreenContext: { screenDescription: 'DR', windowsTab: { id: tabId, grant } },
      compileValidationSchema: () => () => true,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      server: {
        ownerObjectId: owner,
        jarvisTools: {
          list: () => [fakeBrowserTool],
          get: (name: string) => (name === 'browser_do' ? fakeBrowserTool : undefined),
        },
        toolCallStore: { record: async () => undefined },
        jarvisActivityHub: { publish: () => undefined },
        systemHealthDiagnostics: { record: () => undefined },
        workspaceCommands: broker,
      },
    }) as unknown as FastifyRequest;

    const v2Target: DecisionTarget = {
      provider: 'jev',
      endpoint: 'https://decision.test/v1/systemone',
      model: 'system-one-test',
      token: 'test-token',
    };
    let nextScenario: {
      intent: 'action' | 'question';
      choice: string;
      confidence: number;
      wholeRequest: number;
      piAnalysis: number;
    } = { intent: 'action', choice: 'browser_shared_page', confidence: 1, wholeRequest: 0.21, piAnalysis: 0.01 };
    const sentBodies: Array<Record<string, unknown>> = [];
    const v2Classifier = createJevReflexClassifier(
      async () => v2Target,
      (async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        sentBodies.push(body);
        const questions = body.questions as Record<string, { type: string; criteria?: Record<string, string> }>;
        const answers: Record<string, unknown> = {};
        for (const [qKey, q] of Object.entries(questions)) {
          if (q.type === 'noul') {
            answers[qKey] = { type: 'noul', noul: 0.01 };
          } else if (q.criteria) {
            const fallback = Object.hasOwn(q.criteria, 'none') ? 'none' : Object.keys(q.criteria)[0]!;
            answers[qKey] = { type: 'choice', choice: fallback, confidence: 0.99 };
          }
        }
        answers.addressed = { type: 'noul', noul: 0.99 };
        answers.intent = { type: 'choice', choice: nextScenario.intent, confidence: 0.98 };
        answers.whole_request = { type: 'noul', noul: nextScenario.wholeRequest };
        answers.needs_confirmation = { type: 'noul', noul: 0.01 };
        if (questions.complete_command) answers.complete_command = { type: 'noul', noul: 0.99 };
        if (questions.win_app_route) answers.win_app_route = { type: 'choice', choice: 'noncommand', confidence: 1 };
        if (questions.win_app_pi_analysis) answers.win_app_pi_analysis = { type: 'noul', noul: nextScenario.piAnalysis };
        if (questions.target?.criteria && Object.hasOwn(questions.target.criteria, nextScenario.choice)) {
          answers.target = { type: 'choice', choice: nextScenario.choice, confidence: nextScenario.confidence };
        } else {
          const matchPartition = Object.entries(questions).find(
            ([qKey, q]) => qKey.startsWith('target_') && q.criteria && Object.hasOwn(q.criteria, nextScenario.choice),
          );
          const groupKey = matchPartition
            ? `group_${matchPartition[0].slice('target_'.length).replace(/_\d+$/u, '')}`
            : 'main_agent';
          answers.target = { type: 'choice', choice: groupKey, confidence: nextScenario.confidence };
          for (const [qKey, q] of Object.entries(questions)) {
            if (!qKey.startsWith('target_')) continue;
            answers[qKey] = {
              type: 'choice',
              choice: q.criteria && Object.hasOwn(q.criteria, nextScenario.choice) ? nextScenario.choice : 'none',
              confidence: nextScenario.confidence,
            };
          }
        }
        return new Response(JSON.stringify({ answers }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }) as typeof fetch,
    );

    const runCase = async (
      text: string,
      scenario: typeof nextScenario,
      source: 'chat' | 'voice-final' | 'voice-partial' = 'chat',
    ) => {
      nextScenario = scenario;
      const out = await windowsTurn.run(origin, () => runReflexTurn(
        makeReq(source),
        v2Classifier,
        text,
        '9401',
        AbortSignal.timeout(5_000),
        { source, budgetMs: windowsReflexBudgetMs },
      ));
      const sentQ = sentBodies.at(-1)?.questions as Record<string, unknown> | undefined;
      expect(sentQ?.win_app_route, `${source}:${text}`).toBeDefined();
      expect(sentQ?.win_app_pi_analysis, `${source}:${text}`).toBeDefined();
      return out;
    };

    // 1. Uncertain whole_request (0.21 mixed command) on browser_shared_page & browser_shared_scroll_stop:
    // clarifies action scope with 0 dispatch under BOTH noncommand (pi_analysis 0.01) and pi_analysis (0.99), Chat & Voice.
    for (const [choice, piAnalysis, source] of [
      ['browser_shared_page', 0.01, 'chat'],
      ['browser_shared_page', 0.99, 'chat'],
      ['browser_shared_page', 0.99, 'voice-final'],
      ['browser_shared_scroll_stop', 0.99, 'chat'],
    ] as const) {
      const mixed = await runCase('Scroll down one page and then click More stories.', {
        intent: 'action',
        choice,
        confidence: 1.0,
        wholeRequest: 0.21,
        piAnalysis,
      }, source);
      expect(mixed, `${choice}/${piAnalysis}/${source}`).toMatchObject({
        tool: 'windows_command',
        outcome: 'refused',
        terminalStatus: 'ambiguous',
        reply: 'Please ask for one browser action at a time on this page.',
      });
      expect(mixed?.reply).not.toContain('which target');
    }

    // 2. Negative whole_request (0.06 negated command) on browser_shared_page & browser_shared_scroll_stop:
    // enforces server-side safeConversationOnly under BOTH noncommand (0.01) and pi_analysis (0.99), Chat & Voice.
    for (const [choice, piAnalysis, source] of [
      ['browser_shared_page', 0.01, 'chat'],
      ['browser_shared_page', 0.99, 'chat'],
      ['browser_shared_page', 0.99, 'voice-final'],
      ['browser_shared_scroll_stop', 0.99, 'chat'],
    ] as const) {
      const negated = await runCase('Do not scroll down.', {
        intent: 'action',
        choice,
        confidence: 0.93,
        wholeRequest: 0.06,
        piAnalysis,
      }, source);
      expect(negated, `${choice}/${piAnalysis}/${source}`).toMatchObject({
        safeConversationOnly: true,
        safeConversationReason: 'shared_browser_whole_request_rejected',
        outcome: 'refused',
      });
      expect(negated?.reply).toBeUndefined();
      expect(windowsFastPathOutcome(negated)).toMatchObject({
        safeConversationOnly: true,
        safeConversationReason: 'shared_browser_whole_request_rejected',
      });
    }
    expect(windowsActionsBlockedToolRefusal({ name: 'browser_do_shared' }, { goal: 'Scroll down' }))
      .toBe(windowsActionsBlockedRefusalMessage);
    expect(windowsActionsBlockedToolRefusal({ name: 'calendar_list' }, {})).toBeUndefined();
    expect(windowsActionsBlockedToolRefusal({ name: 'weather' }, { report: false })).toBeUndefined();

    // 3. Affirmative shared browser action under pi_analysis (whole_request 0.98) stays in pi_analysis (does NOT fall through to execute browser_do).
    const affirmativePi = await runCase('Scroll down and explain the chart', {
      intent: 'action',
      choice: 'browser_shared_page',
      confidence: 0.99,
      wholeRequest: 0.98,
      piAnalysis: 0.99,
    });
    expect(affirmativePi).toBeNull();

    // 4. Normal PI analysis (question / main_agent) and voice-partial transcripts stay unblocked with zero partial dispatch.
    const question = await runCase('What is on my calendar tomorrow?', {
      intent: 'question',
      choice: 'main_agent',
      confidence: 0.98,
      wholeRequest: 0.02,
      piAnalysis: 0.99,
    });
    expect(question).toBeNull();
    const partial = await runCase('Do not scroll down', {
      intent: 'action',
      choice: 'browser_shared_page',
      confidence: 0.93,
      wholeRequest: 0.06,
      piAnalysis: 0.99,
    }, 'voice-partial');
    expect(partial).toBeNull();
    expect(browserExec).not.toHaveBeenCalled();
  });
});
