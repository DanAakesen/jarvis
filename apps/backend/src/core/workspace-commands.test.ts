import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ToolFailure } from './tool-registry.js';
import type { FastifyRequest } from 'fastify';
import { isWorkspaceFastPathOperation, isWorkspaceReflexOperation, registerWorkspaceCommandRoutes, workspaceCommandTool, WorkspaceCommandBroker } from './workspace-commands.js';
import { windowsTurn } from './windows-origin.js';
import { runFastPathToolCall } from './tool-origin.js';

describe('a workspace command that may already have been applied', () => {
  const owner = 'b331004a-777a-4e53-b7b0-40bf9ab3b9ef';
  const layout = () => ({ commandId: randomUUID(), operation: 'layout', arrangement: 'tiled' }) as const;
  const failure = (work: Promise<void>) => work.then(() => undefined, (error: unknown) => error as Error);
  afterEach(() => { vi.useRealTimers(); });

  /** The broker with one signed-in tab; `received` holds what the tab was sent, and the tab answers only when the test says so. */
  function oneTab() {
    const received: { commandId: string }[] = [];
    const broker = new WorkspaceCommandBroker();
    const tab = broker.connect(owner, (...[, data]) => { received.push((data as { command: { commandId: string } }).command); return true; });
    return { broker, tab, received };
  }

  it('is marked when the caller cancels it: the tab may have applied it', async () => {
    const { broker } = oneTab();
    const controller = new AbortController();
    const pending = failure(broker.execute(owner, layout(), controller.signal));
    controller.abort();
    const error = await pending;
    expect(error).toBeInstanceOf(ToolFailure);
    expect(error).toMatchObject({ outcomeUnknown: true });
    expect(error.message).toMatch(/may already have applied it/u);
  });

  it('is marked when the tab does not answer within 10 seconds', async () => {
    vi.useFakeTimers();
    const { broker } = oneTab();
    const pending = failure(broker.execute(owner, layout(), new AbortController().signal));
    await vi.advanceTimersByTimeAsync(10_000);
    const error = await pending;
    expect(error).toMatchObject({ outcomeUnknown: true });
    expect(error.message).toMatch(/did not acknowledge the command within 10 seconds; it may already have been applied/u);
  });

  it('is marked when the tab goes away before it answers', async () => {
    const { broker, tab } = oneTab();
    const pending = failure(broker.execute(owner, layout(), new AbortController().signal));
    tab.close();
    const error = await pending;
    expect(error).toMatchObject({ outcomeUnknown: true });
    expect(error.message).toMatch(/disconnected before acknowledging the command; it may already have been applied/u);
  });

  it('is not marked when the tab says it could not apply the command: that is its own claim', async () => {
    const { broker, tab, received } = oneTab();
    const pending = failure(broker.execute(owner, layout(), new AbortController().signal));
    broker.acknowledge(owner, tab.sessionId, received[0]!.commandId, false, 'The workspace failed while applying the command.', 'error');
    const error = await pending;
    expect(error).toBeInstanceOf(ToolFailure);
    expect(error).toMatchObject({ outcomeUnknown: false });
    expect(error.message).toBe('The workspace failed while applying the command.');
  });
});

describe('session commands', () => {
  it('counts only voice and camera as session reflexes', () => {
    expect(isWorkspaceReflexOperation({ operation: 'session', action: 'language', value: 'da' })).toBe(false);
    for (const action of ['voice', 'camera']) expect(isWorkspaceReflexOperation({ operation: 'session', action })).toBe(true);
  });

  it('offers the model no language change in the schema it reads', () => {
    const { action, value } = (workspaceCommandTool.inputSchema as { properties: Record<string, { enum: string[] }> }).properties;
    expect(action!.enum).not.toContain('language');
    expect(value!.enum).not.toContain('da');
    expect(value!.enum).not.toContain('en');
  });
});

describe('relative Voice window commands', () => {
  it('uses the phone selection even when a desktop reported last and delivers a retried close only once', async () => {
    const broker = new WorkspaceCommandBroker();
    const received: string[] = [];
    const phone = broker.connect('owner', (event, data) => {
      if (event === 'workspace-command') received.push(data.command.commandId);
      return true;
    });
    const desktop = broker.connect('owner', () => { throw new Error('unexpected desktop delivery'); });
    const snapshot = { windows: [], contextPanelOpen: false };
    broker.updateSnapshot('owner', phone.sessionId, { ...snapshot, device: { kind: 'phone' } });
    broker.updateSnapshot('owner', desktop.sessionId, { ...snapshot, device: { kind: 'desktop' } });
    const command = { commandId: 'close-current', operation: 'voice-window', action: 'close' } as const;
    const signal = new AbortController().signal;
    const first = broker.execute('owner', command, signal);
    broker.acknowledge('owner', phone.sessionId, command.commandId, true);
    await first;
    await broker.execute('owner', command, signal);
    expect(received).toEqual(['close-current']);
    broker.dispose();
  });
});

describe('Apple Maps phone acknowledgements', () => {
  it('selects only a capable phone and accepts only its bounded receipt for the matching lookup', async () => {
    const broker = new WorkspaceCommandBroker();
    const received: string[] = [];
    const phone = broker.connect('owner', (event, data) => {
      if (event === 'workspace-command') {
        expect(data.expiresAt - Date.now()).toBeGreaterThan(25_000);
        received.push(data.command.commandId);
      }
      return true;
    });
    const other = broker.connect('owner', () => { throw new Error('sent to a non-capable phone'); });
    const snapshot = { windows: [], contextPanelOpen: false, device: { kind: 'phone' as const } };
    broker.updateSnapshot('owner', phone.sessionId, { ...snapshot, device: { kind: 'phone', appleMaps: true } });
    broker.updateSnapshot('owner', other.sessionId, snapshot);
    const answer = broker.appleMaps('owner', { query: 'station' }, false, new AbortController().signal);
    const id = received[0]!;
    expect(broker.acknowledge('owner', other.sessionId, id, true, undefined, undefined, { matches: 1 })).toEqual({ status: 'stale' });
    expect(broker.acknowledge('owner', phone.sessionId, id, true)).toEqual({ status: 'unknown' });
    const unbounded = { matches: 1, address: 'private provider content' };
    expect(broker.acknowledge('owner', phone.sessionId, id, true, undefined, undefined, unbounded)).toEqual({ status: 'unknown' });
    expect(broker.acknowledge('owner', phone.sessionId, id, true, undefined, undefined, { matches: 4 })).toEqual({ status: 'unknown' });
    expect(broker.acknowledge('owner', phone.sessionId, id, false, undefined, undefined, { matches: 1 })).toEqual({ status: 'unknown' });
    expect(broker.acknowledge('owner', phone.sessionId, id, true, undefined, undefined, { matches: 0, reason: 'needs_origin' })).toEqual({ status: 'accepted' });
    await expect(answer).resolves.toEqual({ lookupId: id, matches: 0, reason: 'needs_origin' });

    const failed = broker.appleMaps('owner', { query: 'station' }, false, new AbortController().signal);
    broker.acknowledge('owner', phone.sessionId, received[1]!, false, 'Private provider message.');
    await expect(failed).rejects.toThrow('Apple Maps was unavailable on the iPhone.');
    phone.close();
    broker.updateSnapshot('owner', other.sessionId, { ...snapshot, device: { kind: 'phone', appleMaps: true } });
    await expect(broker.appleMaps('owner', { lookupId: id, ordinal: 1 }, false, new AbortController().signal))
      .resolves.toMatchObject({ matches: 0, reason: 'expired_lookup' });
    broker.updateSnapshot('owner', other.sessionId, snapshot);
    await expect(broker.appleMaps('owner', { query: 'station' }, false, new AbortController().signal)).rejects.toThrow('Open Jarvis on an iPhone');
  });
});

describe('precise iPhone location replies', () => {
  const owner = 'owner';
  const signal = () => new AbortController().signal;
  const snapshot = { windows: [], contextPanelOpen: false, device: { kind: 'phone', preciseLocation: true } } as const;
  function connectedPhone(broker: WorkspaceCommandBroker) {
    let commandId = '';
    const phone = broker.connect(owner, (event, data) => {
      if (event === 'workspace-command') commandId = data.command.commandId;
      return true;
    });
    broker.updateSnapshot(owner, phone.sessionId, { ...snapshot, windows: [] });
    return { phone, id: () => commandId };
  }
  const fix = () => ({ latitude: 55.71, longitude: 9.54, accuracyMeters: 8, observedAt: new Date().toISOString() });

  it('passes a native fix through the HTTP routes and rejects malformed receipts before JSON-schema coercion', async () => {
    const app = Fastify();
    const broker = new WorkspaceCommandBroker();
    app.decorate('workspaceCommands', broker);
    app.decorate('ownerObjectId', owner);
    app.addHook('onRequest', async (request) => {
      request.principal = { objectId: owner, tenantId: 'tenant', displayName: 'Owner' };
    });
    registerWorkspaceCommandRoutes(app);
    let commandId = '';
    const phone = broker.connect(owner, (event, data) => {
      if (event === 'workspace-command') commandId = data.command.commandId;
      return true;
    });
    const post = (url: string, payload: Record<string, unknown>) => app.inject({ method: 'POST', url, payload });
    try {
      expect((await post('/now/workspace/state', { sessionId: phone.sessionId, ...snapshot })).statusCode).toBe(204);
      const answer = broker.currentLocation(owner, signal());
      const url = '/now/workspace/commands/' + commandId + '/ack';
      const gps = { ...fix(), streetAddress: 'Example Street 1, Vejle' };
      const body = { sessionId: phone.sessionId, applied: true };
      expect((await post(url, { ...body, locationReceipt: { ...gps, latitude: String(gps.latitude) } })).statusCode).toBe(400);
      expect((await post(url, { ...body, locationReceipt: { ...gps, debug: 'extra' } })).statusCode).toBe(400);
      expect((await post(url, { ...body, locationReceipt: gps })).statusCode).toBe(204);
      await expect(answer).resolves.toEqual(gps);
    } finally {
      broker.dispose();
      await app.close();
    }
  });

  it('only accepts the selected native phone, validates a recent GPS fix, and binds retries to the original receipt', async () => {
    const broker = new WorkspaceCommandBroker();
    const { phone, id } = connectedPhone(broker);
    const browser = broker.connect(owner, () => { throw new Error('location sent to browser'); }, true);
    broker.updateSnapshot(owner, browser.sessionId, { ...snapshot, windows: [] });
    const anotherOwner = broker.connect('other', () => true);
    const answer = broker.currentLocation(owner, signal());
    const gps = { ...fix(), streetAddress: 'Example Street 1, Vejle' };
    const ack = (receipt: typeof gps | ReturnType<typeof fix>) =>
      broker.acknowledge(owner, phone.sessionId, id(), true, undefined, undefined, undefined, receipt);
    expect(broker.acknowledge('other', anotherOwner.sessionId, id(), true, undefined, undefined, undefined, gps).status).toBe('unknown');
    expect(broker.acknowledge(owner, browser.sessionId, id(), true, undefined, undefined, undefined, gps).status).toBe('stale');
    expect(broker.acknowledge(owner, phone.sessionId, id(), true).status).toBe('unknown');
    expect(broker.acknowledge(owner, phone.sessionId, id(), true, undefined, undefined, { matches: 1 }, gps).status).toBe('unknown');
    expect(broker.acknowledge(owner, phone.sessionId, id(), false, undefined, 'error', undefined, gps).status).toBe('unknown');
    expect(broker.acknowledge(owner, phone.sessionId, id(), true, undefined, 'error', undefined, gps).status).toBe('unknown');
    expect(broker.acknowledge(owner, phone.sessionId, id(), true, 'Contradictory failure.', undefined, undefined, gps).status).toBe('unknown');
    for (const invalid of [{ latitude: NaN }, { longitude: 181 }, { accuracyMeters: 51 }, { streetAddress: ' private ' },
      { streetAddress: 'x'.repeat(301) }, { streetAddress: 'a\nb' }, { streetAddress: 'a\u0085b' }, { matches: 1 },
      { observedAt: '2026-01-01' }, { observedAt: new Date(Date.now() - 31_000).toISOString() },
      { observedAt: new Date(Date.now() + 10_000).toISOString() }]) {
      expect(ack({ ...gps, ...invalid }).status).toBe('unknown');
    }
    expect(ack(gps).status).toBe('accepted');
    await expect(answer).resolves.toEqual(gps);
    expect(ack({ ...gps }).status).toBe('duplicate');
    expect(ack({ ...gps, latitude: 0 }).status).toBe('stale');
    broker.dispose();
  });

  it('relays permission failures and accepts a fresh fix without an address on retry', async () => {
    const broker = new WorkspaceCommandBroker();
    const { phone, id } = connectedPhone(broker);
    const first = broker.currentLocation(owner, signal());
    const originalId = id();
    const reason = 'Precise Location is off. Turn it on for Jarvis.';
    expect(broker.acknowledge(owner, phone.sessionId, originalId, false, reason, 'refused').status).toBe('accepted');
    await expect(first).rejects.toThrow(reason);
    const second = broker.currentLocation(owner, signal());
    expect(id()).not.toBe(originalId);
    const gps = fix();
    expect(broker.acknowledge(owner, phone.sessionId, originalId, true, undefined, undefined, undefined, gps).status).toBe('stale');
    expect(broker.acknowledge(owner, phone.sessionId, id(), true, undefined, undefined, undefined, gps).status).toBe('accepted');
    await expect(second).resolves.toEqual(gps);
    broker.dispose();
  });
});

describe('context-aware control of the focused Windows screen', () => {
  const owner = 'b331004a-777a-4e53-b7b0-40bf9ab3b9ef';
  const controlContext = {
    revision: 'r-2', surface: 'tasks',
    targets: [{ ref: 't1', label: 'Pay rent', actions: ['open', 'select'] as const }],
    recent: [{ ref: 'n1', label: 'Edited note: Trip plan', actions: ['resume'] as const }],
  };
  const control = (revision: string, ref: string, action: 'open' | 'select' | 'resume') =>
    ({ commandId: randomUUID(), operation: 'control', revision, ref, action }) as const;

  const clientId = randomUUID();
  const origin = { clientId, ownerId: owner, surface: 'desktop' as const };

  function screen() {
    const received: { commandId: string }[] = [];
    const broker = new WorkspaceCommandBroker();
    const tab = broker.connect(owner, (...[, data]) => { received.push((data as { command: { commandId: string } }).command); return true; }, false, clientId);
    broker.updateSnapshot(owner, tab.sessionId, {
      windows: [], contextPanelOpen: false, device: { kind: 'desktop' }, controlContext,
    }, clientId);
    // A newer, unrelated tab with the same refs must never receive the command.
    const other = broker.connect(owner, (...[, data]) => { received.push((data as { command: { commandId: string } }).command); return true; });
    broker.updateSnapshot(owner, other.sessionId, { windows: [], contextPanelOpen: false, device: { kind: 'desktop' }, controlContext });
    return { broker, tab, received };
  }

  it('never sends a stale revision, an unadvertised item or action, or a command outside the originating Windows app', async () => {
    const { broker, received } = screen();
    for (const command of [control('r-1', 't1', 'open'), control('r-2', 't9', 'open'), control('r-2', 'n1', 'open')]) {
      await expect(windowsTurn.run(origin, () => broker.execute(owner, command, new AbortController().signal)))
        .rejects.toThrow(/nothing was opened or selected/u);
    }
    await expect(broker.execute(owner, control('r-2', 't1', 'open'), new AbortController().signal))
      .rejects.toThrow(/Only the Windows app screen that started this turn/u);
    expect(received).toEqual([]);
  });

  it('sends an advertised pair only to the originating app and reports it applied only on its acknowledgement', async () => {
    const { broker, tab, received } = screen();
    const command = control('r-2', 'n1', 'resume');
    const pending = windowsTurn.run(origin, () => broker.execute(owner, command, new AbortController().signal));
    expect(received).toEqual([expect.objectContaining({ operation: 'control', revision: 'r-2', ref: 'n1', action: 'resume' })]);
    broker.acknowledge(owner, tab.sessionId, command.commandId, false, 'stale revision', 'refused');
    await expect(pending).rejects.toThrow('stale revision');
  });

  it('keeps ordinary direct owner calls to the old list: page navigation and control only for the Windows fast path', async () => {
    expect(isWorkspaceReflexOperation(control('r-2', 't1', 'open'))).toBe(false);
    expect(isWorkspaceReflexOperation({ operation: 'navigate', page: 'notes' })).toBe(false);
    expect(isWorkspaceFastPathOperation(control('r-2', 't1', 'open'))).toBe(true);
    const request = { headers: {}, agentPrincipal: null, principal: { objectId: owner }, server: { ownerObjectId: owner } } as unknown as FastifyRequest;
    const navigate = { commandId: randomUUID(), operation: 'navigate', page: 'notes' };
    const refused = /can only control existing windows, the conversation, the session and the layout/u;
    await expect(workspaceCommandTool.execute(navigate, request, new AbortController().signal)).rejects.toThrow(refused);
    await expect(windowsTurn.run(origin, () => workspaceCommandTool.execute(control('r-2', 't1', 'open'), request, new AbortController().signal)))
      .rejects.toThrow(refused);
    await expect(runFastPathToolCall(request, () => workspaceCommandTool.execute(navigate, request, new AbortController().signal)))
      .rejects.toThrow(refused);
  });
});

describe('the Decision fast path on a Windows turn', () => {
  it('offers app pages and each advertised item and action only on Windows, and tells PI only about actions that ran', async () => {
    const { createWorkspaceReflexTargets, reflexTurnNote } = await import('./reflex.js');
    const tool = { name: 'workspace_command' } as Parameters<typeof createWorkspaceReflexTargets>[0];
    const snapshot = {
      windows: [], contextPanelOpen: false,
      controlContext: { revision: 'r-2', surface: 'tasks', targets: [
        { ref: 't1', label: 'Pay rent', actions: ['open'] }, { ref: 't2', label: 'Work', actions: ['select'] },
      ], recent: [{ ref: 'n1', label: 'Edited note: Trip plan', actions: ['resume'] }] },
    } as const;
    const operations = (windows?: { windows: true }) =>
      createWorkspaceReflexTargets(tool, snapshot, windows).map(({ arguments: args }) =>
        Object.fromEntries(Object.entries(args).filter(([key]) => key !== 'commandId')));
    expect(operations()).not.toContainEqual(expect.objectContaining({ operation: 'control' }));
    expect(operations()).not.toContainEqual(expect.objectContaining({ operation: 'navigate' }));
    const windows = operations({ windows: true });
    expect(windows.filter(({ operation }) => operation === 'control')).toEqual([
      { operation: 'control', revision: 'r-2', ref: 't1', action: 'open' },
      { operation: 'control', revision: 'r-2', ref: 't2', action: 'select' },
      { operation: 'control', revision: 'r-2', ref: 'n1', action: 'resume' },
    ]);
    // Tasks draws its scope choices before its rows: ordinals count only the entries offering the same action.
    // The Tasks rail destination is one more select entry, never a page and never counted among the rows to open.
    const mixed = { ...snapshot, controlContext: { ...snapshot.controlContext, targets: [
      { ref: 'rail', label: 'Tasks', actions: ['select'] },
      { ref: 's1', label: 'Personal', actions: ['select'] }, { ref: 's2', label: 'Work', actions: ['select'] },
      { ref: 'r1', label: 'Pay rent', actions: ['open'] }, { ref: 'r2', label: 'Book dentist', actions: ['open'] },
    ] } } as const;
    const described = createWorkspaceReflexTargets(tool, mixed, { windows: true })
      .filter(({ arguments: { operation } }) => operation === 'control')
      .map(({ arguments: { ref }, description }) => [ref, description]);
    expect(described).toContainEqual(['rail', 'select "Tasks" on the tasks screen: visible item 1 of the 3 visible items that can be selected, in display order']);
    expect(described).toContainEqual(['r1', expect.stringContaining('visible item 1 of the 2 visible items that can be opened')]);
    expect(described).toContainEqual(['r2', expect.stringContaining('visible item 2 of the 2 visible items that can be opened')]);
    expect(described).toContainEqual(['s2', expect.stringContaining('visible item 3 of the 3 visible items that can be selected')]);
    expect(described).toContainEqual(['n1', expect.stringContaining('recent item 1 of the 1 recent items that can be resumed, most recent first')]);
    expect(windows).toContainEqual({ operation: 'navigate', page: 'notes' });
    expect(windows).not.toContainEqual({ operation: 'navigate', page: 'health' });
    // Windows draws Calendar as the daily page and has no Workspaces page.
    const pages = createWorkspaceReflexTargets(tool, snapshot, { windows: true })
      .filter(({ arguments: { operation, section } }) => operation === 'navigate' && section === undefined)
      .map(({ arguments: { page }, description }) => [page, description]);
    expect(pages).toContainEqual(['daily', 'go to the Jarvis calendar page']);
    expect(pages.map(([page]) => page)).not.toContain('workspaces');
    expect(pages.map(([page]) => page)).not.toContain('tasks');
    const pagesWithHealth = createWorkspaceReflexTargets(tool, snapshot, { windows: true, health: true })
      .filter(({ arguments: { operation, section } }) => operation === 'navigate' && section === undefined)
      .map(({ arguments: { page }, description }) => [page, description]);
    expect(pagesWithHealth).toContainEqual(['daily', 'go to the Jarvis calendar page']);
    expect(pagesWithHealth).toContainEqual(['health', 'go to the Jarvis health page']);
    const ran = { tool: 'workspace_command', arguments: {}, result: {}, note: 'Reflex already did open "Pay rent" (ok): Done.' };
    expect(reflexTurnNote({ ...ran, outcome: 'refused' })).toBeUndefined();
    expect(reflexTurnNote({ ...ran, tool: 'browser_do', outcome: 'refused' })).toMatch(/was refused.*Do not repeat the same browser work blindly/u);
    expect(reflexTurnNote(null)).toBeUndefined();
    expect(reflexTurnNote({ ...ran, outcome: 'ok' })).toMatch(/Reflex already did open "Pay rent".*Do not repeat it/u);
  });

  it('dispatches Windows Calendar (daily) with Health off and Windows Health as health when enabled, while keeping non-Windows gating and daily rewrite', async () => {
    const owner = 'b331004a-777a-4e53-b7b0-40bf9ab3b9ef';
    const clientId = randomUUID();
    const origin = { clientId, ownerId: owner, surface: 'desktop' as const };
    const broker = new WorkspaceCommandBroker();
    const windowsReceived: Array<{ commandId: string; page?: string }> = [];
    const webReceived: Array<{ commandId: string; page?: string }> = [];
    const winTab = broker.connect(owner, (...[, data]) => {
      windowsReceived.push((data as { command: { commandId: string; page?: string } }).command);
      return true;
    }, false, clientId);
    broker.updateSnapshot(owner, winTab.sessionId, { windows: [], contextPanelOpen: false, device: { kind: 'desktop' } }, clientId);
    const webTab = broker.connect(owner, (...[, data]) => {
      webReceived.push((data as { command: { commandId: string; page?: string } }).command);
      return true;
    }, true);
    broker.updateSnapshot(owner, webTab.sessionId, { windows: [], contextPanelOpen: false, device: { kind: 'desktop' } });

    const makeRequest = (healthEnabled: boolean, agent: boolean) => ({
      headers: {},
      agentPrincipal: agent ? { kind: 'foundry-agent', objectId: 'agent' } : null,
      principal: agent ? null : { objectId: owner },
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      server: {
        ownerObjectId: owner,
        workspaceCommands: broker,
        jarvisTools: {
          list: () => [],
          get: (name: string) => (healthEnabled && name === 'health_query' ? { moduleId: 'health' } : undefined),
        },
      },
    }) as unknown as FastifyRequest;

    // 1. Windows turn with Health OFF: Calendar ('daily') dispatches to Windows; 'health' and cross-client 'daily' stay refused.
    const calCmd = { commandId: randomUUID(), operation: 'navigate', page: 'daily' } as const;
    const winOff = makeRequest(false, false);
    const calPending = windowsTurn.run(origin, () =>
      runFastPathToolCall(winOff, () => workspaceCommandTool.execute(calCmd, winOff, new AbortController().signal)));
    expect(windowsReceived).toEqual([expect.objectContaining({ commandId: calCmd.commandId, operation: 'navigate', page: 'daily' })]);
    expect(webReceived).toEqual([]);
    broker.acknowledge(owner, winTab.sessionId, calCmd.commandId, true);
    await expect(calPending).resolves.toMatchObject({ applied: true, page: 'daily' });

    await expect(windowsTurn.run(origin, () =>
      runFastPathToolCall(winOff, () => workspaceCommandTool.execute(
        { commandId: randomUUID(), operation: 'navigate', page: 'health' }, winOff, new AbortController().signal))))
      .rejects.toThrow('Health services are not enabled. No page was opened.');
    await expect(windowsTurn.run(origin, () =>
      runFastPathToolCall(winOff, () => workspaceCommandTool.execute(
        { commandId: randomUUID(), operation: 'navigate', page: 'daily', target: 'all' }, winOff, new AbortController().signal))))
      .rejects.toThrow('Health services are not enabled. No page was opened.');

    // 2. Non-Windows turn with Health OFF: 'daily' is still refused (existing behavior intact).
    const webOff = makeRequest(false, true);
    await expect(workspaceCommandTool.execute(
      { commandId: randomUUID(), operation: 'navigate', page: 'daily' }, webOff, new AbortController().signal))
      .rejects.toThrow('Health services are not enabled. No page was opened.');

    // 3. Windows turn with Health ON: 'health' arrives on Windows as 'health' (not rewritten to Calendar 'daily').
    const healthCmd = { commandId: randomUUID(), operation: 'navigate', page: 'health' } as const;
    const winOn = makeRequest(true, false);
    const healthPending = windowsTurn.run(origin, () =>
      runFastPathToolCall(winOn, () => workspaceCommandTool.execute(healthCmd, winOn, new AbortController().signal)));
    expect(windowsReceived.at(-1)).toMatchObject({ commandId: healthCmd.commandId, operation: 'navigate', page: 'health' });
    broker.acknowledge(owner, winTab.sessionId, healthCmd.commandId, true);
    await expect(healthPending).resolves.toMatchObject({ applied: true, page: 'health' });

    // 4. Non-Windows turn with Health ON: 'health' is still rewritten to 'daily' on the wire for other clients.
    const webHealthCmd = { commandId: randomUUID(), operation: 'navigate', page: 'health' } as const;
    const webOn = makeRequest(true, true);
    const webHealthPending = workspaceCommandTool.execute(webHealthCmd, webOn, new AbortController().signal);
    expect(webReceived.at(-1)).toMatchObject({ commandId: webHealthCmd.commandId, operation: 'navigate', page: 'daily' });
    broker.acknowledge(owner, webTab.sessionId, webHealthCmd.commandId, true);
    await expect(webHealthPending).resolves.toMatchObject({ applied: true, page: 'health' });
    broker.dispose();
  });
});

describe('browser work the fast path already did for a message', () => {
  it('is never run again with other arguments: the caller gets the receipt and a no-repeat note, while a read-only look still runs', async () => {
    const { findChatReflexReplay, registerChatReflex } = await import('./reflex.js');
    const messageId = '9100';
    const finish = registerChatReflex(messageId);
    const note = 'Reflex already did browser_do (error): Already ran page actions in the shared internal browser tab, but choosing the next step failed: BLOCKED. Check the page before repeating.';
    finish({ tool: 'browser_do', arguments: { goal: 'Click Continue then pay' }, result: { failure: 'x', outcomeUnknown: true }, outcome: 'error', note });
    const replay = await findChatReflexReplay(messageId, 'browser_do_shared', { goal: 'Pay', url: 'https://example.org/' });
    expect(replay).toMatchObject({ outcome: 'refused', result: { fastPath: { outcome: 'error' } } });
    expect(replay?.note).toContain(note);
    expect(replay?.note).toMatch(/^Not repeated, so nothing new was done by this call\./u);
    await expect(findChatReflexReplay(messageId, 'browser_do', { goal: 'What is on the page?', mode: 'observe' })).resolves.toBeNull();
    await expect(findChatReflexReplay(messageId, 'browser_do', { goal: 'Click Continue then pay' })).resolves.toMatchObject({ outcome: 'error', note });
  });
});
