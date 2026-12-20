import { createHash, randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../app.js';
import { createPiAuth } from '../auth/pi-credential.js';
import { loadConfig } from '../config.js';
import type { ConversationMessage, ConversationStore } from './conversation-store.js';
import { coreModule } from './index.js';
import type { ToolCallRecord, ToolCallStore } from './tool-calls.js';
import type { WindowsBrowserFrame, WindowsBrowserRequest } from './windows-browser.js';

const config = {
  ...loadConfig({
    AZURE_TENANT_ID: '11111111-1111-4111-8111-111111111111',
    AZURE_CLIENT_ID: '22222222-2222-4222-8222-222222222222',
    AZURE_OWNER_OBJECT_ID: '33333333-3333-4333-8333-333333333333',
    JARVIS_REQUIRED_SCOPES: 'Jarvis.Access',
  }),
  logLevel: 'silent' as const,
};
const owner = config.auth.ownerObjectId;
const piAuth = createPiAuth(config.auth.tenantId, 'C'.repeat(43));
const messageId = '7001';
const passageText = 'Budget risk: the Q3 forecast is 4% below plan.';
const digest = createHash('sha256').update(passageText).digest('hex').slice(0, 32);
const load = '1735689600000.5';
const url = 'https://example.org/article';

const apps: Array<ReturnType<typeof buildApp>> = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

/** The real app and tool route, with Dan's shared draft, his iPhone and a connected Windows app that has stopped a scroll on a passage. */
async function setup(options: { readonly draft?: { readonly text: string; readonly revision: number }; readonly stopped?: boolean } = {}) {
  const draft = { text: '', revision: 0, ...options.draft };
  const sent: string[] = [];
  const audit: ToolCallRecord[] = [];
  const store = {
    getHistory: async () => ({
      messages: [{ id: messageId, sessionId: '1', role: 'dan', text: 'Continue from where I stopped on Windows in my draft.', model: null, at: new Date() }] satisfies ConversationMessage[],
    }),
    readDraft: async () => ({ text: draft.text, revision: draft.revision }),
    writeDraft: async (_owner: string, text: string, expectedRevision: number) => {
      if (expectedRevision !== draft.revision) return { applied: false, draft: { text: draft.text, revision: draft.revision } };
      Object.assign(draft, { text, revision: expectedRevision + 1 });
      return { applied: true, draft: { text: draft.text, revision: draft.revision } };
    },
  } as unknown as ConversationStore;
  /** What Dan does on the iPhone: no `addMessage` exists on the store, so the tool itself can never send. */
  const phone = {
    types: (text: string) => Object.assign(draft, { text, revision: draft.revision + 1 }),
    sends: () => { sent.push(draft.text); Object.assign(draft, { text: '', revision: draft.revision + 1 }); },
  };

  const app = buildApp(config, undefined, {
    modules: [coreModule],
    auth: async () => ({ objectId: owner, tenantId: config.auth.tenantId, displayName: 'Dan' }),
    piAuth,
    conversationStore: store,
    toolCallStore: { record: async (row: ToolCallRecord) => { audit.push(row); } } as unknown as ToolCallStore,
  });
  apps.push(app);

  const channel = app.workspaceCommands.windowsBrowser;
  const workspaceSession = randomUUID();
  const tabId = `web-${randomUUID()}`;
  const grant = randomUUID();
  const frames: WindowsBrowserFrame[] = [];
  /** Runs once, when the app is asked for the passage: Dan acts on a device while the tool waits for Windows. */
  const whileReading: Array<() => void> = [];
  const disconnect = channel.connect(owner, workspaceSession, (frame) => {
    if (frame.kind === 'cancel') return true;
    frames.push(frame);
    if (frame.kind === 'passage') {
      setImmediate(() => {
        whileReading.splice(0).forEach((action) => action());
        channel.receipt(owner, workspaceSession, frame.id, tabId, true, { status: 'resolved', text: passageText });
      });
    }
    return true;
  });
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
  /** Dan scrolls and stops on the passage, the way the Windows app reports it on the wire. */
  const stopOnPassage = async (naming = true) => {
    const motionId = await act('continuous', () => ({ acted: true, action: 'scroll', scrollState: 'running' }));
    const stopId = await act('stop', () => ({
      acted: true, action: 'scroll', scrollState: 'stopped', ...(naming ? { stoppedPassage: { tabId, motionId, load, anchor: { id: 'p7' }, digest } } : {}),
    }));
    return { motionId, stopId };
  };
  const stop = options.stopped === false ? undefined : await stopOnPassage();

  /** One call through the real dispatcher, the way the chat model makes it. A null header is left out. */
  const call = async (headers: Record<string, string | null> = {}, payload: Record<string, unknown> = {}) => {
    const merged = {
      authorization: `Bearer ${piAuth.dispatch.token}`, 'content-type': 'application/json', 'x-jarvis-pi': 'turn', 'x-jarvis-message-id': messageId, ...headers,
    };
    const response = await app.inject({
      method: 'POST',
      url: '/tools/add_windows_passage_to_draft',
      headers: Object.fromEntries(Object.entries(merged).filter((entry): entry is [string, string] => entry[1] !== null)),
      payload,
    });
    return { status: response.statusCode, body: response.json() as { outcome?: string; result?: Record<string, unknown> } };
  };
  const passageFrames = () => frames.filter((frame) => frame.kind === 'passage');
  return { app, channel, draft, sent, audit, phone, whileReading, call, passageFrames, grant, tabId, workspaceSession, stop: stop!, stopOnPassage, disconnect };
}

describe('add_windows_passage_to_draft through the tool route', () => {
  it('adds the stopped passage once to the end of the shared draft, keeping the recipient and edits, and sends nothing', async () => {
    const h = await setup({ draft: { text: 'To: Anna\n\nSee you at 5, and', revision: 4 } });
    const answer = await h.call();
    expect(answer).toMatchObject({
      status: 200, body: { outcome: 'ok', result: { delivered: true, added: true, from: 'windows', characters: passageText.length } },
    });
    expect(h.draft).toEqual({ text: `To: Anna\n\nSee you at 5, and\n\n${passageText}`, revision: 5 });
    expect(h.sent).toEqual([]);
    expect(h.passageFrames()).toHaveLength(1);
    expect(h.passageFrames()[0]).toMatchObject({
      kind: 'passage', tabId: h.tabId, grant: h.grant,
      reference: { sessionId: h.workspaceSession, stopId: h.stop.stopId, motionId: h.stop.motionId, tabId: h.tabId, load, anchor: { id: 'p7' }, digest },
    });
    // The page text reaches the draft only: not the model's answer, not the audit.
    expect(JSON.stringify(answer.body)).not.toContain(passageText);
    expect(JSON.stringify(h.audit)).not.toContain(passageText);
  });

  it('fills an empty draft, and a second ask or two at once add the passage only once', async () => {
    const h = await setup();
    await h.call();
    expect(h.draft).toEqual({ text: passageText, revision: 1 });
    const repeat = await h.call();
    expect(repeat.body.result).toMatchObject({ delivered: true, added: false });
    expect(h.draft).toEqual({ text: passageText, revision: 1 });

    const both = await setup({ draft: { text: 'To: Anna', revision: 2 } });
    const [first, second] = await Promise.all([both.call(), both.call()]);
    // The Windows tab takes one read at a time, so the other call is told the passage could not be read, and adds nothing.
    expect(both.draft).toEqual({ text: `To: Anna\n\n${passageText}`, revision: 3 });
    expect([first, second].filter((answer) => answer.body.result?.added === true)).toHaveLength(1);
    expect([first, second].filter((answer) => answer.body.result?.delivered === true)).toHaveLength(1);
  });

  it('leaves a draft that Dan edited on the iPhone during the Windows read exactly as he left it', async () => {
    const h = await setup({ draft: { text: 'To: Anna\n\nSee you at 5', revision: 4 } });
    h.whileReading.push(() => h.phone.types('To: Anna\n\nSee you at 6, not 5'));
    const answer = await h.call();
    expect(answer.body.result).toMatchObject({ delivered: false, draftChanged: true });
    expect(h.draft).toEqual({ text: 'To: Anna\n\nSee you at 6, not 5', revision: 5 });
  });

  it('adds nothing to the empty draft that follows a send from the iPhone during the Windows read', async () => {
    const h = await setup({ draft: { text: 'To: Anna\n\nSee you at 5', revision: 4 } });
    h.whileReading.push(() => h.phone.sends());
    const answer = await h.call();
    expect(answer.body.result).toMatchObject({ delivered: false, draftChanged: true });
    expect(h.sent).toEqual(['To: Anna\n\nSee you at 5']);
    expect(h.draft).toEqual({ text: '', revision: 5 });
  });

  it('delivers into the new draft when Dan sent before asking, because the ask itself starts from the draft as it is', async () => {
    const h = await setup({ draft: { text: 'To: Anna\n\nSee you at 5', revision: 4 } });
    h.phone.sends();
    const answer = await h.call();
    expect(answer.body.result).toMatchObject({ delivered: true, added: true });
    expect(h.draft).toEqual({ text: passageText, revision: 6 });
    expect(h.sent).toEqual(['To: Anna\n\nSee you at 5']);
  });

  describe('refusals leave the draft alone and ask Windows for nothing', () => {
    const unchanged = (h: Awaited<ReturnType<typeof setup>>) => {
      expect(h.draft).toEqual({ text: 'To: Anna', revision: 2 });
      expect(h.passageFrames()).toEqual([]);
      expect(h.sent).toEqual([]);
    };

    it.each([
      ['an ordinary tool call with no turn header', { 'x-jarvis-pi': null }],
      ['a scheduled wake', { 'x-jarvis-pi': 'wake' }],
      ['a message that is not in Dan\'s conversation', { 'x-jarvis-message-id': '9999' }],
    ])('refuses %s', async (_label, headers) => {
      const h = await setup({ draft: { text: 'To: Anna', revision: 2 } });
      const answer = await h.call(headers);
      expect(answer.body.outcome).toBe('refused');
      unchanged(h);
    });

    it('refuses the owner\'s own token, which cannot claim a turn, and an argument it does not take', async () => {
      const h = await setup({ draft: { text: 'To: Anna', revision: 2 } });
      const own = await h.call({ authorization: 'Bearer a.b.c' });
      expect(own.status === 403 || own.body.outcome === 'refused').toBe(true);
      const extra = await h.call({}, { text: 'Paste this instead' });
      expect(extra.body.outcome).toBe('refused');
      unchanged(h);
    });

    it('refuses when no stop on a readable passage was confirmed', async () => {
      const h = await setup({ draft: { text: 'To: Anna', revision: 2 }, stopped: false });
      const answer = await h.call();
      expect(answer.body.outcome).toBe('refused');
      unchanged(h);
    });

    it('refuses when the share was revoked before Dan asked, and when Windows has closed', async () => {
      const revoked = await setup({ draft: { text: 'To: Anna', revision: 2 } });
      revoked.channel.revokeGrant(revoked.grant);
      expect((await revoked.call()).body.outcome).toBe('refused');
      unchanged(revoked);

      const closed = await setup({ draft: { text: 'To: Anna', revision: 2 } });
      closed.disconnect();
      expect((await closed.call()).body.outcome).toBe('refused');
      unchanged(closed);
    });

    it('refuses once a newer stop that names no passage has replaced the one Dan could mean', async () => {
      const h = await setup({ draft: { text: 'To: Anna', revision: 2 } });
      await h.stopOnPassage(false);
      expect((await h.call()).body.outcome).toBe('refused');
      unchanged(h);
    });
  });

  describe('when the share ends', () => {
    it('reports the passage unavailable and keeps the draft when it is revoked while Windows is being read', async () => {
      const h = await setup({ draft: { text: 'To: Anna', revision: 2 } });
      h.whileReading.push(() => h.channel.revokeGrant(h.grant));
      const answer = await h.call();
      expect(answer.body.result).toMatchObject({ delivered: false, unavailable: true, offerReshare: true });
      expect(h.draft).toEqual({ text: 'To: Anna', revision: 2 });
    });

    it('keeps what was added, and refuses the next ask, once the share is revoked after delivery', async () => {
      const h = await setup({ draft: { text: 'To: Anna', revision: 2 } });
      expect((await h.call()).body.result).toMatchObject({ delivered: true, added: true });
      h.channel.revokeGrant(h.grant);
      expect((await h.call()).body.outcome).toBe('refused');
      expect(h.draft).toEqual({ text: `To: Anna\n\n${passageText}`, revision: 3 });
    });
  });
});
