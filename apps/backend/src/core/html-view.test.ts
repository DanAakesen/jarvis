import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isHtmlArtifact, isNowSseEvent } from '@jarvis/contracts';
import { buildApp } from '../app.js';
import { loadConfig } from '../config.js';
import { WorkspaceHtmlArtifactNotFound } from '../database/workspace-html-artifact-store.js';
import type { ConversationStore } from './conversation-store.js';
import { voiceWindowTurn } from './chat-blocks.js';
import { htmlDeliveryId, voiceWindowSourceItemId } from './html-delivery.js';
import { createHtmlViewModule } from './html-view.js';
import { ToolFailure, ToolRefusal } from './tool-registry.js';
import { coreModule } from './index.js';
import { WorkspaceCommandBroker } from './workspace-commands.js';

const config = { ...loadConfig({}), logLevel: 'silent' as const };
const owner = config.auth.ownerObjectId;
const artifactId = '3b6f0a52-8c1d-4e5a-9f0b-2a6d9e4b1c07';
const otherArtifactId = 'c92e7d14-5a38-4b6f-8d01-7e3a9c5b2f48';
const compactId = artifactId.replaceAll('-', '');
const page = (text: string) => `<!doctype html><html><head><title>Report</title></head><body><p>${text}</p></body></html>`;

/** The saved artifacts, as the SQL store keeps them: reads find them, an update adds a version. */
let version = 1;
let versionKnown = true;
const current = (id: string) => {
  if (id !== artifactId && id !== otherArtifactId) throw new WorkspaceHtmlArtifactNotFound();
  return { id, kind: 'html', title: 'Report', html: page('first'), sources: [], createdAt: '2026-11-18T09:30:00.000Z', pinned: false, version };
};
const store = {
  readVersion: async (id: string) => {
    if (!versionKnown) throw new Error('The artifact store is unavailable.');
    return current(id);
  },
  create: async () => current(artifactId),
  update: async (id: string) => { current(id); version += 1; return current(id); },
};

/** Dan's signed-in tab. `applies` says which commands the page can apply; it refuses an update for a window that is not open. */
let applies: (operation: string) => boolean = () => true;
const sent: { operation: string; viewId?: string }[] = [];
const liveViews: unknown[] = [];
const legacyFrames: Record<string, unknown>[] = [];
const broker = new WorkspaceCommandBroker();
const tab = broker.connect(owner, (...[event, data]) => {
  if (event === 'workspace-command') {
    const { command } = data;
    legacyFrames.push(data);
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
  versionKnown = true;
  applies = () => true;
  sent.length = 0;
  liveViews.length = 0;
  legacyFrames.length = 0;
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

it('stores CarPlay HTML creation and edits as one expandable transcript row per version without a connected workspace', async () => {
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
    expect(update![2]).not.toBe(create![2]);
    expect([create![3], update![3]].map((block) => (block as { artifactVersion?: number }).artifactVersion)).toEqual([1, 2]);
    expect([create![3], update![3]].map((block) => block.id)).toEqual([1, 2].map((v) => htmlDeliveryId(app.ownerObjectId, '101', `html-${compactId}`, artifactId, v)));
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
    // Each revision keeps its own transcript row, so history reopens every version exactly as it was shown.
    expect(saveVoiceWindow).toHaveBeenCalledTimes(2);
    expect(saveVoiceWindow.mock.calls[1]![2]).not.toBe(saveVoiceWindow.mock.calls[0]![2]);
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
      // Three revisions in one turn leave three rows, so none overwrites another however the saves interleave.
      expect(new Set(saveVoiceWindow.mock.calls.map((call) => call[2])).size).toBe(3);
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

describe('exact history and live identity for an app shown in Voice', () => {
  const viewId = `html-${compactId}`;
  const htmlWindow = (extra: Record<string, unknown> = {}) => ({
    version: 1 as const, title: 'Report', renderer: 'html-app' as const,
    source: { id: 'html_generation' as const, status: 'complete' as const, updatedAt: '2026-11-18T09:30:00.000Z' },
    data: { artifactId }, actions: [], ...extra,
  });
  const create = (commandId: string) => ({ commandId, operation: 'create' as const, target: 'all' as const, viewId, view: htmlWindow() });
  const keys = () => saveVoiceWindow.mock.calls.map((call) => call[2]);
  const blocks = () => saveVoiceWindow.mock.calls.map((call) => call[3] as { id: string; artifactVersion?: number });

  /** An iPhone or Windows stream that sent x-jarvis-html-delivery: 1. It acknowledges every command like a real client. */
  const negotiated: Record<string, unknown>[] = [];
  let stream: ReturnType<typeof broker.connect>;
  beforeAll(() => {
    stream = broker.connect(owner, (...[event, data]) => {
      if (event === 'workspace-command') {
        negotiated.push(data);
        queueMicrotask(() => broker.acknowledge(owner, stream.sessionId, data.command.commandId, true));
      }
      return true;
    }, false, undefined, undefined, undefined, true);
  });
  afterAll(() => stream.close());
  beforeEach(() => { negotiated.length = 0; });

  it('keeps separate turns of the same app and version on separate rows, and replays of one turn on one row', async () => {
    await voiceWindowTurn.run({ app, turnId: '201', carPlay: false }, async () => {
      await callTool('create_html_view', { title: 'Report', html: page('first'), sources: [] });
      // A repeat of the same save in the same turn is the same delivery.
      await callTool('create_html_view', { title: 'Report', html: page('first'), sources: [] });
    });
    await voiceWindowTurn.run({ app, turnId: '202', carPlay: false }, async () => {
      await callTool('create_html_view', { title: 'Report', html: page('first'), sources: [] });
    });
    expect(blocks().map((block) => block.artifactVersion)).toEqual([1, 1, 1]);
    expect(keys()[1]).toBe(keys()[0]);
    expect(blocks()[1]!.id).toBe(blocks()[0]!.id);
    expect(keys()[2]).not.toBe(keys()[0]);
    expect(blocks()[2]!.id).not.toBe(blocks()[0]!.id);
    expect(blocks()[0]!.id).toBe(htmlDeliveryId(app.ownerObjectId, '201', viewId, artifactId, 1));
  });

  it('retrying one command id archives it once and does not send a second frame', async () => {
    const command = create('9d2f1b7c-4a60-4e3b-8c15-0f7a6d3e2b41');
    await voiceWindowTurn.run({ app, turnId: '301', carPlay: false }, async () => {
      await broker.execute(owner, command, AbortSignal.timeout(5_000), { artifactVersion: 1 });
      await broker.execute(owner, command, AbortSignal.timeout(5_000), { artifactVersion: 1 });
    });
    expect(saveVoiceWindow).toHaveBeenCalledTimes(1);
    expect(negotiated).toHaveLength(1);
  });

  it('sends the saved block identity only to a stream that asked for it, and never inside the command or view', async () => {
    const view = htmlWindow();
    await voiceWindowTurn.run({ app, turnId: '401', carPlay: false }, async () => {
      await broker.execute(owner, { ...create('5e8a3c9d-1b24-4f60-9a7e-6c0d2b4f8a13'), view }, AbortSignal.timeout(5_000), { artifactVersion: 2 });
    });
    const [frame] = negotiated;
    const [legacy] = legacyFrames;
    expect(Object.keys(legacy!).sort()).toEqual(['command', 'expiresAt']);
    expect(Object.keys(frame!).sort()).toEqual(['command', 'delivery', 'expiresAt']);
    expect(frame!.delivery).toEqual({ id: blocks()[0]!.id, artifactVersion: 2 });
    expect(frame!.delivery).toEqual({ id: htmlDeliveryId(app.ownerObjectId, '401', viewId, artifactId, 2), artifactVersion: 2 });
    expect(frame!.command).toEqual(legacy!.command);
    expect(JSON.stringify(frame!.command)).not.toContain(blocks()[0]!.id);
    expect(isNowSseEvent({ event: 'workspace-command', data: frame })).toBe(true);
    expect(isNowSseEvent({ event: 'workspace-command', data: legacy })).toBe(true);
    // The id carries no raw owner identifier.
    expect(blocks()[0]!.id.replaceAll('-', '')).not.toContain(app.ownerObjectId.replaceAll('-', '').slice(0, 12));
  });

  it('gives a later turn showing the same app and version a different identity, so it cannot be mistaken for the earlier one', async () => {
    const ids: string[] = [];
    for (const [index, turnId] of ['501', '502'].entries()) {
      await voiceWindowTurn.run({ app, turnId, carPlay: false }, async () => {
        await broker.execute(owner, create(`6a1d4e7b-2c93-4b58-8e0f-${index}d5c3a9b7e21`), AbortSignal.timeout(5_000), { artifactVersion: 1 });
      });
      ids.push((negotiated.at(-1)!.delivery as { id: string }).id);
    }
    expect(ids[0]).not.toBe(ids[1]);
    expect(blocks().map((block) => block.id)).toEqual(ids);
  });

  it('adds no identity to a window that is not a saved Voice html-app version', async () => {
    // No pinned version: the frame is the legacy frame on every stream.
    await voiceWindowTurn.run({ app, turnId: '601', carPlay: false }, async () => {
      await broker.execute(owner, create('7b2e5f8c-3d04-4c69-9f1a-8e6d0c4a2b35'), AbortSignal.timeout(5_000));
    });
    // Not shown in Voice history: a Chat window, an unarchived result.
    await voiceWindowTurn.run({ app, turnId: '602', carPlay: false }, async () => {
      await broker.execute(owner, create('8c3f6a9d-4e15-4d7a-8a2b-9f7e1d5b3c46'), AbortSignal.timeout(5_000), { artifactVersion: 1, archiveInVoiceHistory: false });
    });
    // Outside a Voice turn, such as typed Chat.
    await broker.execute(owner, create('9d4a7b0e-5f26-4e8b-9b3c-0a8f2e6c4d57'), AbortSignal.timeout(5_000), { artifactVersion: 1 });
    expect(negotiated).toHaveLength(3);
    for (const frame of [...negotiated, ...legacyFrames]) expect(Object.keys(frame).sort()).toEqual(['command', 'expiresAt']);
  });

  it('keys history by turn, artifact and version only for an html-app with a known version, so everything else keeps one key per window', () => {
    const status = { ...htmlWindow(), renderer: 'status' as const, data: {} } as never;
    const legacyKey = (id: string) => 'voice-window:' + createHash('sha256').update(id).digest('hex');
    expect(voiceWindowSourceItemId('201', 'weather-1', status)).toBe(legacyKey('weather-1'));
    expect(voiceWindowSourceItemId('202', 'weather-1', status, 3)).toBe(legacyKey('weather-1'));
    const view = htmlWindow() as never;
    // An html-app whose version is unknown is the old one-row-per-window row.
    expect(voiceWindowSourceItemId('201', viewId, view)).toBe(legacyKey(viewId));
    const distinct = new Set([
      voiceWindowSourceItemId('201', viewId, view, 1), voiceWindowSourceItemId('201', viewId, view, 2),
      voiceWindowSourceItemId('202', viewId, view, 1), voiceWindowSourceItemId('201', 'html-other', view, 1),
      voiceWindowSourceItemId('201', viewId, htmlWindow({ data: { artifactId: otherArtifactId } }) as never, 1),
    ]);
    expect(distinct.size).toBe(5);
    expect(voiceWindowSourceItemId('201', viewId, view, 1)).toBe(voiceWindowSourceItemId('201', viewId, view, 1));
    expect(voiceWindowSourceItemId('201', viewId, view, 1)).toBe(
      voiceWindowSourceItemId('201', viewId, htmlWindow({ data: { artifactId: artifactId.toUpperCase() } }) as never, 1));
    expect(voiceWindowSourceItemId('201', viewId, view, 1)).not.toBe(legacyKey(viewId));
    // Neighbouring fields cannot be shifted into each other, and the column holds 128 characters.
    expect(voiceWindowSourceItemId('20', `1${viewId}`, view, 1)).not.toBe(voiceWindowSourceItemId('201', viewId, view, 1));
    expect(voiceWindowSourceItemId('201', viewId, view, 1).length).toBeLessThanOrEqual(128);
  });

  it('derives a valid block id that depends on the owner, turn, window, artifact and version', () => {
    const id = htmlDeliveryId(owner, '201', viewId, artifactId, 1);
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
    expect(htmlDeliveryId(owner, '201', viewId, artifactId.toUpperCase(), 1)).toBe(id);
    for (const other of [htmlDeliveryId('another-owner', '201', viewId, artifactId, 1), htmlDeliveryId(owner, '202', viewId, artifactId, 1),
      htmlDeliveryId(owner, '201', 'html-other', artifactId, 1), htmlDeliveryId(owner, '201', viewId, otherArtifactId, 1),
      htmlDeliveryId(owner, '201', viewId, artifactId, 2)]) expect(other).not.toBe(id);
    // Fields cannot be shifted into each other.
    expect(htmlDeliveryId(owner, '20', `1${viewId}`, artifactId, 1)).not.toBe(id);
  });

  it('gives a window reused for another artifact a different identity and row, and a late replay of an earlier delivery lands on its own row', async () => {
    const delivered: { id: string; artifactVersion: number }[] = [];
    const show = async (turnId: string, commandId: string, shown: string, shownVersion: number, operation: 'create' | 'update') => {
      await voiceWindowTurn.run({ app, turnId, carPlay: false }, async () => {
        await broker.execute(owner, { ...create(commandId), operation, view: htmlWindow({ data: { artifactId: shown } }) }, AbortSignal.timeout(5_000), { artifactVersion: shownVersion });
      });
      delivered.push(negotiated.at(-1)!.delivery as { id: string; artifactVersion: number });
    };
    await show('701', 'a1b2c3d4-0001-4a1b-8c2d-0e1f2a3b4c5d', artifactId, 1, 'create');
    await show('701', 'a1b2c3d4-0002-4a1b-8c2d-0e1f2a3b4c5d', artifactId, 2, 'update');
    await show('702', 'a1b2c3d4-0003-4a1b-8c2d-0e1f2a3b4c5d', artifactId, 2, 'create');
    await show('703', 'a1b2c3d4-0004-4a1b-8c2d-0e1f2a3b4c5d', otherArtifactId, 1, 'update');
    // The first delivery is retried after the others, as a late completion would.
    await show('701', 'a1b2c3d4-0005-4a1b-8c2d-0e1f2a3b4c5d', artifactId, 1, 'create');
    expect(new Set(delivered.slice(0, 4).map((delivery) => delivery.id)).size).toBe(4);
    expect(delivered[4]).toEqual(delivered[0]);
    expect(new Set(keys().slice(0, 4)).size).toBe(4);
    expect(keys()[4]).toBe(keys()[0]);
    expect(blocks().map((block) => block.id)).toEqual(delivered.map((delivery) => delivery.id));
    expect(blocks().map((block) => block.artifactVersion)).toEqual([1, 2, 2, 1, 1]);
  });

  it('keeps a window whose saved version cannot be read on the old row key, with no identity in the live frame', async () => {
    versionKnown = false;
    await voiceWindowTurn.run({ app, turnId: '801', carPlay: false }, async () => {
      const answer = await callTool('workspace_command', {
        commandId: 'b2c3d4e5-0001-4b2c-9d3e-1f2a3b4c5d6e', operation: 'create', target: 'all', viewId,
        view: { version: 1, title: 'Report', renderer: 'html-app', data: { artifactId }, source: { id: 'html_generation', status: 'complete', updatedAt: '2026-11-18T09:30:00Z' } },
      });
      expect(answer.outcome).toBe('ok');
    });
    expect(keys()).toEqual(['voice-window:' + createHash('sha256').update(viewId).digest('hex')]);
    expect(blocks()[0]!.artifactVersion).toBeUndefined();
    expect(negotiated.length).toBeGreaterThan(0);
    for (const frame of negotiated) expect(Object.keys(frame).sort()).toEqual(['command', 'expiresAt']);
  });

  it('matches the shared fixture both clients are tested against', () => {
    const fixture = JSON.parse(readFileSync(new URL('../../../../packages/contracts/src/html-delivery.fixtures.json', import.meta.url), 'utf8')) as {
      ownerObjectId: string;
      deliveries: { name: string; turnId: string; viewId: string; artifactId: string; artifactVersion: number; deliveryId: string; rowKey: string;
        negotiatedFrame: { command: { view: never } } }[];
      legacyHistoryBlock: { artifactVersion?: number };
    };
    for (const entry of fixture.deliveries) {
      expect(htmlDeliveryId(fixture.ownerObjectId, entry.turnId, entry.viewId, entry.artifactId, entry.artifactVersion), entry.name).toBe(entry.deliveryId);
      expect(voiceWindowSourceItemId(entry.turnId, entry.viewId, entry.negotiatedFrame.command.view, entry.artifactVersion), entry.name).toBe(entry.rowKey);
    }
    expect(fixture.legacyHistoryBlock.artifactVersion).toBeUndefined();
  });
});

describe('HTML link opening on the PC', () => {
  const execute = vi.fn();
  const app = buildApp(config, undefined, {
    modules: [createHtmlViewModule({} as never), {
      id: 'pc', tools: [{ name: 'pc_open', description: 'Open a link', inputSchema: { type: 'object' }, execute }],
      registerRoutes: async () => {},
    }],
    auth: async () => ({ objectId: owner, tenantId: config.auth.tenantId, displayName: 'Owner' }),
  });
  afterAll(async () => { await app.close(); });
  const open = () => app.inject({ method: 'POST', url: '/factory/workspace-artifacts/html/open-url',
    headers: { authorization: 'Bearer a.b.c' }, payload: { url: 'https://example.org/private' } });

  it('distinguishes confirmed, refused and unknown outcomes without returning browser details', async () => {
    execute.mockResolvedValueOnce({ opened: true, tab: 'tab_12' })
      .mockRejectedValueOnce(new ToolRefusal('Refused'))
      .mockRejectedValueOnce(new ToolFailure('https://example.org/private tab_12', { outcomeUnknown: true }))
      .mockResolvedValueOnce({});
    expect((await open()).json()).toEqual({ opened: true });
    expect((await open()).json()).toEqual({ error: 'Chrome could not open the URL' });
    for (let i = 0; i < 2; i++) {
      const response = await open();
      expect(response.statusCode).toBe(503);
      expect(response.json()).toEqual({ error: 'The link may have opened. Check Chrome before repeating.', outcomeUnknown: true });
      expect(response.headers['cache-control']).toBe('no-store');
    }
    expect(execute).toHaveBeenCalledTimes(4);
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
