import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { isHtmlArtifact } from '@jarvis/contracts';
import { buildApp } from '../app.js';
import { loadConfig } from '../config.js';
import { WorkspaceHtmlArtifactNotFound } from '../database/workspace-html-artifact-store.js';
import type { ConversationStore } from './conversation-store.js';
import { voiceWindowTurn } from './chat-blocks.js';
import { createHtmlViewModule } from './html-view.js';
import { coreModule } from './index.js';
import { WorkspaceCommandBroker } from './workspace-commands.js';

const config = { ...loadConfig({}), logLevel: 'silent' as const };
const owner = config.auth.ownerObjectId;
const artifactId = '3b6f0a52-8c1d-4e5a-9f0b-2a6d9e4b1c07';
const compactId = artifactId.replaceAll('-', '');
const page = (text: string) => `<!doctype html><html><head><title>Report</title></head><body><p>${text}</p></body></html>`;

/** The one saved artifact, as the SQL store keeps it: reads find it, an update adds a version. */
let version = 1;
const current = (id: string) => {
  if (id !== artifactId) throw new WorkspaceHtmlArtifactNotFound();
  return { id, kind: 'html', title: 'Report', html: page('first'), sources: [], createdAt: '2026-11-18T09:30:00.000Z', pinned: false, version };
};
const store = {
  readVersion: async (id: string) => current(id),
  create: async () => current(artifactId),
  update: async (id: string) => { current(id); version += 1; return current(id); },
};

/** Dan's signed-in tab. `applies` says which commands the page can apply; it refuses an update for a window that is not open. */
let applies: (operation: string) => boolean = () => true;
const sent: { operation: string; viewId?: string }[] = [];
const liveViews: unknown[] = [];
const broker = new WorkspaceCommandBroker();
const tab = broker.connect(owner, (...[event, data]) => {
  if (event === 'workspace-command') {
    const { command } = data;
    sent.push({ operation: command.operation, ...('viewId' in command ? { viewId: command.viewId } : {}) });
    if ('view' in command) liveViews.push(command.view);
    const applied = applies(command.operation);
    queueMicrotask(() => {
      broker.acknowledge(owner, tab.sessionId, command.commandId, applied, applied ? undefined : 'No window with that viewId is open.');
    });
  }
  return true;
});

const saveVoiceWindow = vi.fn<NonNullable<ConversationStore['saveVoiceWindow']>>().mockResolvedValue(true);
const app = buildApp(config, undefined, {
  modules: [coreModule, createHtmlViewModule(store as never)],
  auth: async () => ({ kind: 'jarvis-agent', objectId: 'b331004a-777a-4e53-b7b0-40bf9ab3b9ef', tenantId: config.auth.tenantId }),
  toolCallStore: { record: async () => {} },
  workspaceCommands: broker,
  workspaceHtmlArtifacts: store as never,
  conversationStore: { saveVoiceWindow, getMessageSessionId: async () => null } as unknown as ConversationStore,
});

beforeAll(async () => { await app.ready(); });
afterAll(async () => { await app.close(); });
beforeEach(() => {
  version = 1;
  applies = () => true;
  sent.length = 0;
  liveViews.length = 0;
  saveVoiceWindow.mockClear();
});

/** One call to an HTML view tool through the real dispatcher, as Jarvis makes it. */
async function callTool(name: string, payload: Record<string, unknown>) {
  const response = await app.inject({
    method: 'POST', url: `/tools/${name}`, payload,
    headers: { authorization: ['Bearer', 'header.agent.signature'].join(' '), 'x-jarvis-message-id': '101' },
  });
  return response.json() as { outcome: string; result: Record<string, unknown>; confirmation: string; visual?: true };
}

it('stores CarPlay HTML creation and edits on the same expandable transcript row without a connected workspace', async () => {
  const connected = vi.spyOn(broker, 'isConnected').mockReturnValue(false);
  try {
    await voiceWindowTurn.run({ app, turnId: '101', carPlay: true }, async () => {
      const created = await callTool('create_html_view', { title: 'Report', html: page('first'), sources: [] });
      expect(created).toMatchObject({ outcome: 'ok', result: { artifactId, confirmation: 'HTML app saved in Chat.' } });
      const updated = await callTool('update_html_view', { artifactId, html: page('second') });
      expect(updated).toMatchObject({ outcome: 'ok', result: { artifactId, version: 2, confirmation: 'HTML app updated in Chat.' } });
    });
    expect(saveVoiceWindow).toHaveBeenCalledTimes(2);
    const [create, update] = saveVoiceWindow.mock.calls;
    expect(create).toMatchObject([owner, '101', expect.any(String), {
      type: 'voice-window', data: { view: { renderer: 'html-app', data: { artifactId } } },
    }]);
    expect(update![2]).toBe(create![2]);
    expect([create![3], update![3]].map((block) => (block as { artifactVersion?: number }).artifactVersion)).toEqual([1, 2]);
    expect(sent).toEqual([]);
  } finally { connected.mockRestore(); }
});

describe('read_html_view by window id', () => {
  it.each(['html', 'research'])('finds the saved artifact behind a %s window the broker has not seen', async (prefix) => {
    const answer = await callTool('read_html_view', { viewId: `${prefix}-${compactId}` });
    expect(answer).toMatchObject({ outcome: 'ok', result: { artifactId, version: 1 } });
  });
});

describe('update_html_view', () => {
  const update = { artifactId, html: page('second') };

  it('updates the window that shows the app, without opening another', async () => {
    const answer = await callTool('update_html_view', update);
    expect(answer).toMatchObject({ outcome: 'ok', result: { artifactId, version: 2 } });
    expect(sent.map((command) => command.operation)).toEqual(['update']);
  });

  it('opens the app in a window when none is open to update', async () => {
    applies = (operation) => operation !== 'update';
    const answer = await callTool('update_html_view', update);
    expect(answer).toMatchObject({ outcome: 'ok', result: { artifactId, version: 2 } });
    expect(sent).toEqual([{ operation: 'update', viewId: `html-${compactId}` }, { operation: 'create', viewId: `html-${compactId}` }]);
  });

  it('still reports the saved version when no window can show it, as written and not as "Not done."', async () => {
    applies = () => false;
    const answer = await callTool('update_html_view', update);
    expect(answer.outcome).toBe('error');
    expect(answer.result.error).toMatch(new RegExp(`${artifactId} version 2 was saved`, 'u'));
    // The version is saved: the call is not "Not done", and a replay of it must not save a third version.
    expect(answer.result.outcomeUnknown).toBe(true);
    expect(answer.confirmation).toBe(answer.result.error);
  });

  it('says the same for a new app that was saved but could not be opened', async () => {
    applies = () => false;
    const answer = await callTool('create_html_view', { title: 'Report', html: page('first'), sources: [] });
    expect(answer).toMatchObject({ outcome: 'error', result: { outcomeUnknown: true } });
    expect(answer.confirmation).toMatch(/^HTML app \S+ was saved, but the active workspace could not display it\.$/u);
  });
});

describe('the refusal for HTML that is not a valid document', () => {
  it.each([
    ['create_html_view', { title: 'Report', html: '<html><body>Hi</body></html>', sources: [] }],
    ['update_html_view', { artifactId, html: '<div>Hi</div>' }],
  ])('%s names the doctype and parse error rule', async (tool, payload) => {
    const answer = await callTool(tool, payload);
    expect(answer.outcome).toBe('refused');
    expect(answer.result.refused).toMatch(/starts with <!doctype html>/u);
    expect(answer.result.refused).toMatch(/no HTML parse errors/u);
  });

  it.each([
    ['an external script', '<script src="https://cdn.example/lib.js"></script>'],
    ['a base element', '<base href="https://example.test/">'],
  ])('refuses %s and shows or saves nothing', async (_name, injected) => {
    const html = `<!doctype html><html><head><title>Gauge</title>${injected}</head><body><input type="range"></body></html>`;
    await voiceWindowTurn.run({ app, turnId: '101', carPlay: false }, async () => {
      const answer = await callTool('create_html_view', { title: 'Gauge', html, sources: [] });
      expect(answer.outcome).toBe('refused');
      expect(answer.visual).toBeUndefined();
    });
    expect(sent).toEqual([]);
    expect(saveVoiceWindow).not.toHaveBeenCalled();
  });
});

describe('a model-composed app in a voice conversation', () => {
  // Synthetic input outside any prompt or fixture: a toggle that swaps two inline SVG layouts.
  const toggle = '<!doctype html><html><head><title>Layouts</title></head><body><button id="t">Swap</button>' +
    '<svg id="s" width="60" height="20"><circle cx="10" cy="10" r="8"/></svg><script>t.onclick=()=>s.classList.toggle("alt")</script></body></html>';
  const showOn = (kind: 'phone' | 'desktop') =>
    broker.updateSnapshot(owner, tab.sessionId, { windows: [], contextPanelOpen: false, device: { kind } });

  it('is the spoken turn\'s visual answer on the phone, revised in place with no repeated words', async () => {
    showOn('phone');
    await voiceWindowTurn.run({ app, turnId: '101', carPlay: false }, async () => {
      const created = await callTool('create_html_view', { title: 'Layouts', html: toggle, sources: [] });
      expect(created).toMatchObject({ outcome: 'ok', visual: true, result: { artifactId, version: 1 } });
      expect(created.result.confirmation).toMatch(/already shows the result/u);
      const revised = await callTool('update_html_view', { artifactId, html: toggle.replace('Swap', 'Swap view') });
      expect(revised).toMatchObject({ outcome: 'ok', visual: true, result: { artifactId, version: 2 } });
    });
    expect(sent.map((command) => command.operation)).toEqual(['create', 'update']);
    // One transcript row holds the app, so history reopens a single window that was revised.
    expect(saveVoiceWindow).toHaveBeenCalledTimes(2);
    expect(saveVoiceWindow.mock.calls[1]![2]).toBe(saveVoiceWindow.mock.calls[0]![2]);
    // Each archive pins the version its own command saved, not whatever is latest when the save lands.
    expect(saveVoiceWindow.mock.calls.map((call) => (call[3] as { artifactVersion?: number }).artifactVersion)).toEqual([1, 2]);
  });

  it('sends the live window the artifact id only and keeps the saved version on the archive, so a client re-reads by id', async () => {
    showOn('phone');
    await voiceWindowTurn.run({ app, turnId: '101', carPlay: false }, async () => {
      await callTool('create_html_view', { title: 'Layouts', html: toggle, sources: [] });
      await callTool('update_html_view', { artifactId, html: toggle.replace('Swap', 'Swap again') });
    });
    expect(liveViews).toMatchObject([{ renderer: 'html-app', data: { artifactId } }, { renderer: 'html-app', data: { artifactId } }]);
    expect(liveViews.map((view) => (view as { data: unknown }).data)).toEqual([{ artifactId }, { artifactId }]);
    expect(saveVoiceWindow.mock.calls.map((call) => (call[3] as { artifactVersion?: number }).artifactVersion)).toEqual([1, 2]);
  });

  it('pins every rapid revision to the version it saved, even when its archive lands after a newer one', async () => {
    showOn('phone');
    saveVoiceWindow.mockImplementation(async (_owner, _turn, _source, block) => {
      // The oldest revision archives last.
      await new Promise((resolve) => setTimeout(resolve, (block as { artifactVersion: number }).artifactVersion === 2 ? 20 : 0));
      return true;
    });
    try {
      await voiceWindowTurn.run({ app, turnId: '101', carPlay: false }, async () => {
        const answers = await Promise.all([2, 3, 4].map((n) => callTool('update_html_view', { artifactId, html: toggle.replace('Swap', `Swap ${n}`) })));
        expect(answers.map((answer) => answer.result.version).sort()).toEqual([2, 3, 4]);
        expect(answers.every((answer) => answer.outcome === 'ok')).toBe(true);
      });
      const pinned = saveVoiceWindow.mock.calls.map((call) => (call[3] as { artifactVersion: number }).artifactVersion).sort();
      expect(pinned).toEqual([2, 3, 4]);
    } finally { saveVoiceWindow.mockResolvedValue(true); }
  });

  it('pins the saved version for an app the model opens through workspace_command', async () => {
    showOn('phone');
    version = 3;
    await voiceWindowTurn.run({ app, turnId: '101', carPlay: false }, async () => {
      const answer = await callTool('workspace_command', { commandId: '7c1e0d5a-0b1f-4a9e-8a53-6d0c2f4b9e11', operation: 'create', viewId: `html-${compactId}`,
        view: { version: 1, title: 'Report', renderer: 'html-app', data: { artifactId }, source: { id: 'html_generation', status: 'complete', updatedAt: '2026-11-18T09:30:00Z' } } });
      expect(answer.outcome).toBe('ok');
    });
    expect(saveVoiceWindow.mock.calls.map((call) => (call[3] as { artifactVersion?: number }).artifactVersion)).toEqual([3]);
  });

  it('does not silence the spoken reply when the window landed on a device other than the one Dan speaks on', async () => {
    showOn('desktop');
    await voiceWindowTurn.run({ app, turnId: '101', carPlay: false }, async () => {
      const created = await callTool('create_html_view', { title: 'Layouts', html: toggle, sources: [] });
      expect(created.outcome).toBe('ok');
      expect(created.visual).toBeUndefined();
    });
  });
});

describe('guidance for images in a model-composed app', () => {
  const tools = createHtmlViewModule(store as never).tools.filter((tool) => ['create_html_view', 'update_html_view'].includes(tool.name));

  it('tells the model both clients draw data: images only and keeps source citations separate, in create and update alike', () => {
    expect(tools).toHaveLength(2);
    for (const tool of tools) {
      expect(tool.description).toMatch(/data: URIs or inline SVG/u);
      expect(tool.description).toMatch(/embedded that way/u);
      expect(tool.description).toMatch(/cited only in the sources list/u);
      expect(tool.description).not.toMatch(/img-src data: https:/u);
    }
  });
});

describe('GET /factory/workspace-artifacts/html/:artifactId', () => {
  const stored = (n: number) => ({
    id: artifactId, kind: 'html' as const, title: 'Report', html: page(`revision ${n}`), sources: [], createdAt: '2026-11-18T09:30:00.000Z', pinned: false,
    version: n, ownerObjectId: owner, sizeBytes: 123,
  });
  const readVersion = vi.fn(async (id: string, _owner: string, _signal: AbortSignal, requested?: number) => {
    if (id !== artifactId) throw new WorkspaceHtmlArtifactNotFound();
    if (requested !== undefined && (requested < 1 || requested > 3)) throw new WorkspaceHtmlArtifactNotFound();
    return stored(requested ?? 3);
  });
  const read = vi.fn();
  const routes = buildApp(config, undefined, {
    modules: [createHtmlViewModule({ readVersion, read } as never)],
    auth: async () => ({ objectId: owner, tenantId: config.auth.tenantId, displayName: 'Owner' }),
  });
  const get = (query = '') => routes.inject({
    method: 'GET', url: `/factory/workspace-artifacts/html/${artifactId}${query}`, headers: { authorization: 'Bearer a.b.c' },
  });

  beforeAll(async () => { await routes.ready(); });
  afterAll(async () => { await routes.close(); });

  // The field list the installed strict validator (7b80a8253) accepts: it has no version.
  const legacyKeys = ['id', 'kind', 'title', 'html', 'sources', 'createdAt', 'pinned'];
  const documented = [...legacyKeys, 'version'].sort();

  it.each([['', 3], ['?version=1', 1], ['?version=2', 2]])('keeps the legacy body, without a version, for a reader that did not opt in (%s)', async (query, expected) => {
    const response = await get(query);
    expect(response.statusCode).toBe(200);
    const body = response.json() as Record<string, unknown>;
    expect(body.html).toBe(page(`revision ${expected}`));
    expect(Object.keys(body).sort()).toEqual([...legacyKeys].sort());
    expect(Object.keys(body).every((key) => legacyKeys.includes(key))).toBe(true);
    expect(isHtmlArtifact(body)).toBe(true);
    expect(response.headers['cache-control']).toBe('private, no-store');
    expect(read).not.toHaveBeenCalled();
  });

  it.each([['?includeVersion=1', 3], ['?version=1&includeVersion=1', 1], ['?includeVersion=1&version=2', 2]])('returns the actual integer version only on opt-in (%s)', async (query, expected) => {
    const response = await get(query);
    expect(response.statusCode).toBe(200);
    const body = response.json() as Record<string, unknown>;
    expect(body.version).toBe(expected);
    expect(body.html).toBe(page(`revision ${expected}`));
    // Only the documented fields leave the backend: no owner, size or other store fields.
    expect(Object.keys(body).sort()).toEqual(documented);
    expect(isHtmlArtifact(body)).toBe(true);
  });

  it('fails the installed strict validator on the opt-in body, which is why it is opt-in', async () => {
    const body = (await get('?includeVersion=1')).json() as Record<string, unknown>;
    expect(Object.keys(body).every((key) => legacyKeys.includes(key))).toBe(false);
  });
  it('keeps an older revision from standing in for the latest, so a delayed v1 never replaces v2', async () => {
    const latest = (await get('?includeVersion=1')).json() as { version: number };
    const archived = (await get('?version=1&includeVersion=1')).json() as { version: number };
    expect([latest.version, archived.version]).toEqual([3, 1]);
    expect(readVersion).toHaveBeenLastCalledWith(artifactId, owner, expect.any(AbortSignal), 1);
  });

  it.each(['?version=0', '?version=-1', '?version=1.5', '?version=abc', '?version=2147483648', '?version=0&includeVersion=1', '?version=2147483648&includeVersion=1',
    '?includeVersion=0', '?includeVersion=2', '?includeVersion=true', '?includeVersion=', '?includeVersion=1.5', '?includeVersion=1&includeVersion=1'])('rejects %s without reading', async (query) => {
    readVersion.mockClear();
    expect((await get(query)).statusCode).toBe(400);
    expect(readVersion).not.toHaveBeenCalled();
  });

  it('treats an unrecognised parameter as no opt-in, so the legacy body is unchanged', async () => {
    for (const query of ['?includeversion=1', '?other=1']) {
      const body = (await get(query)).json() as Record<string, unknown>;
      expect(Object.keys(body).sort()).toEqual([...legacyKeys].sort());
    }
  });

  it('answers 404 for an unknown revision', async () => {
    expect((await get('?version=9')).statusCode).toBe(404);
    expect((await get('?version=9&includeVersion=1')).statusCode).toBe(404);
    expect((await get('?version=3&includeVersion=1')).statusCode).toBe(200);
  });

  it('answers 404 to another principal, with or without the opt-in, without reading', async () => {
    const other = vi.fn();
    const stranger = buildApp(config, undefined, {
      modules: [createHtmlViewModule({ readVersion: other, read: other } as never)],
      auth: async () => ({ objectId: 'b331004a-777a-4e53-b7b0-40bf9ab3b9ef', tenantId: config.auth.tenantId, displayName: 'Other' }),
    });
    await stranger.ready();
    for (const query of ['', '?includeVersion=1', '?version=1&includeVersion=1']) {
      const response = await stranger.inject({ method: 'GET', url: `/factory/workspace-artifacts/html/${artifactId}${query}`, headers: { authorization: 'Bearer a.b.c' } });
      expect(response.statusCode).toBe(404);
      expect(response.body).not.toContain('version');
    }
    expect(other).not.toHaveBeenCalled();
    await stranger.close();
  });
  it('keeps the shared strict validator tolerant of a missing version but not a bad one', () => {
    const { id, kind, title, html, sources, createdAt, pinned, version } = stored(1);
    const fields = { id, kind, title, html, sources, createdAt, pinned };
    expect([isHtmlArtifact(fields), isHtmlArtifact({ ...fields, version: 0 }), isHtmlArtifact({ ...fields, version: 1.5 }), isHtmlArtifact({ ...fields, version })])
      .toEqual([true, false, false, true]);
  });
});
