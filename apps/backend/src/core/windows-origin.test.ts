import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { WorkspaceCommandBroker } from './workspace-commands.js';
import { bindWindowsTurn, releaseWindowsTurn, windowsOriginForMessage, windowsPresentation, windowsTurn } from './windows-origin.js';

function setup() {
  const broker = new WorkspaceCommandBroker();
  const clientId = randomUUID();
  const tabIds = [`web-${randomUUID()}`, `web-${randomUUID()}`];
  const snapshot = {
    device: { kind: 'desktop' as const }, contextPanelOpen: true,
    windows: tabIds.map(viewId => ({ viewId, title: 'Same title' })),
  };
  const receive = vi.fn(() => true);
  function connect() {
    const client = broker.connect('owner', receive, false, clientId);
    expect(broker.updateSnapshot('owner', client.sessionId, snapshot, clientId)).toBe(true);
    return client;
  }
  const client = connect();
  const webReceive = vi.fn(() => true);
  const web = broker.connect('owner', webReceive, true);
  broker.updateSnapshot('owner', web.sessionId, { ...snapshot, windows: [] });
  return { broker, client, clientId, web, webReceive, receive, connect, snapshot, tabIds };
}

describe('Windows turn routing', () => {
  it('pins the originating app and tab across focus changes, additional desktop clients and reconnect', async () => {
    const { broker, client, clientId, web, webReceive, receive, connect, snapshot, tabIds } = setup();
    const origin = broker.resolveWindowsOrigin('owner', { sessionId: client.sessionId, surface: 'browser', tabId: tabIds[0] })!;
    expect(origin.tabId).toBe(tabIds[0]);
    const update = { ...snapshot, windows: snapshot.windows.map(w => ({ ...w, front: w.viewId === tabIds[1] })) };
    broker.updateSnapshot('owner', client.sessionId, update, clientId);
    broker.updateSnapshot('owner', web.sessionId, { ...snapshot, windows: [] });
    const signal = new AbortController().signal;
    const command = { commandId: randomUUID(), operation: 'layout' as const, arrangement: 'tiled' as const };
    await windowsTurn.run(origin, async () => {
      expect(broker.snapshot('owner')).toEqual(update);
      const pending = broker.execute('owner', command, signal);
      expect(broker.acknowledge('owner', web.sessionId, command.commandId, true).status).toBe('stale');
      expect(broker.acknowledge('owner', client.sessionId, command.commandId, true).status).toBe('accepted');
      await pending;
      client.close();
      expect(broker.snapshot('owner')).toBeUndefined();
      const next = { ...command, commandId: randomUUID() };
      await expect(broker.execute('owner', next, signal)).rejects.toThrow(/disconnected/);
      const replacement = connect();
      const retry = broker.execute('owner', next, signal);
      broker.acknowledge('owner', replacement.sessionId, next.commandId, true);
      await retry;
      expect(receive).toHaveBeenCalledTimes(2);
      expect(webReceive).not.toHaveBeenCalled();
    });
    broker.dispose();
  });

  it('requires an authenticated lease and an open tab, and identifies widget and desktop separately', () => {
    const { broker, client, clientId, web, snapshot, tabIds } = setup();
    for (const surface of ['desktop', 'widget'] as const) {
      expect(broker.resolveWindowsOrigin('owner', { sessionId: client.sessionId, surface })?.surface).toBe(surface);
    }
    const input = { sessionId: client.sessionId, surface: 'browser', tabId: tabIds[1] };
    expect(broker.resolveWindowsOrigin('other', input)).toBeUndefined();
    expect(broker.resolveWindowsOrigin('owner', { ...input, sessionId: web.sessionId })).toBeUndefined();
    expect(broker.updateSnapshot('owner', web.sessionId, snapshot, clientId)).toBe(false);
    expect(broker.updateSnapshot('owner', client.sessionId, snapshot, randomUUID())).toBe(false);
    expect(broker.resolveWindowsOrigin('owner', { ...input, surface: 'widget' })).toBeUndefined();
    broker.updateSnapshot('owner', client.sessionId, { ...snapshot, windows: [] }, clientId);
    expect(broker.resolveWindowsOrigin('owner', input)).toBeUndefined();
    broker.dispose();
  });

  it('keeps message bindings owner-scoped for steering and removes them after completion', () => {
    const origin = { ownerId: 'owner', clientId: randomUUID(), surface: 'widget' as const };
    const id = randomUUID();
    bindWindowsTurn(id, origin);
    try {
      expect(windowsOriginForMessage('owner', id)).toEqual(origin);
      expect(windowsOriginForMessage('other', id)).toBeUndefined();
    } finally { releaseWindowsTurn(id); }
    expect(windowsOriginForMessage('owner', id)).toBeUndefined();
  });

  it('names internal browser and external browser (Chrome) consistently, explains widget and internal-browser limits, and defaults desktop Chat to the internal browser', () => {
    const widget = windowsPresentation('widget');
    expect(widget).toContain('no internal browser pane here');
    expect(widget).toContain('do not call browser_do with surface "panel" or omit surface');
    expect(widget).toContain('offer to open it in the external browser (Chrome) or in desktop Chat');
    expect(widget).toContain('never switch silently to Chrome');

    const shared = windowsPresentation('browser', true);
    expect(shared).toContain('internal browser');
    expect(shared).toContain('external browser (Chrome');
    expect(shared).toContain('explicitly shared with this turn');
    expect(shared).toContain('pass url to navigate this shared tab');
    expect(shared).toContain('click any listed control');
    expect(shared).toContain('replaces the field’s content');
    expect(shared).toContain('submit by clicking the page’s own button');
    expect(shared).toContain('Pressing Enter, Space, Delete or Ctrl+Enter and irreversible clicks require confirmation');
    expect(shared).not.toContain('Enter to submit');
    expect(shared).not.toContain('empty text clears it');
    expect(shared).not.toContain('empty clears it');
    expect(shared).toContain('password, payment-card and one-time/verification code fields and values are never available');
    expect(shared).toContain('make ONE call with mode "observe"');
    expect(shared).toContain('ONLY when Dan explicitly asks for it');
    expect(shared).toContain('ask whether to use the external browser (Chrome) instead of switching silently');

    const unshared = windowsPresentation('browser', false);
    expect(unshared).toContain('internal browser');
    expect(unshared).toContain('external browser (Chrome');
    expect(unshared).toContain('only navigate, read, click links, scroll and wait');
    expect(unshared).toContain('form controls, typing, selecting, keys and focused typing require a shared tab');
    expect(unshared).toContain('password, payment-card and one-time/verification code fields and values are never available');
    expect(unshared).not.toContain('Enter to submit');
    expect(unshared).not.toContain('empty clears it');
    expect(unshared).toContain('By default, web navigation');
    expect(unshared).toContain('ONLY when Dan explicitly asks for it');
    expect(windowsPresentation('desktop', true)).toContain('By default, web navigation');

    // Authorized Windows PI guidance must route control_windows through MCP discovery (find_tools -> call_tool).
    for (const text of [widget, shared, unshared, windowsPresentation('desktop', true)]) {
      expect(text).toContain('find_tools');
      expect(text).toContain('control_windows');
      expect(text).toContain('call_tool');
    }
  });
});
