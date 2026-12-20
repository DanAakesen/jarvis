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
const digestOf = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 32);
const digest = digestOf(passageText);
const load = '1735689600000.5';
const url = 'https://example.org/article';
type Tab = { readonly tabId: string; readonly grant: string };

const apps: Array<ReturnType<typeof buildApp>> = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

/** The real app and tool route, with Dan's shared draft, his iPhone and a connected Windows app that has stopped a scroll on a passage. */
async function setup(options: { readonly draft?: { readonly text: string; readonly revision: number }; readonly stopped?: boolean } = {}) {
  const draft = { text: '', revision: 0, ...options.draft };
  /** Runs once, right after the draft is read and before it is written: the share can end in that window. */
  const afterDraftRead: Array<() => void> = [];
  const sent: string[] = [];
  const audit: ToolCallRecord[] = [];
  const store = {
    getHistory: async () => ({
      messages: [{ id: messageId, sessionId: '1', role: 'dan', text: 'Continue from where I stopped on Windows in my draft.', model: null, at: new Date() }] satisfies ConversationMessage[],
    }),
    readDraft: async () => {
      const read = { text: draft.text, revision: draft.revision };
      afterDraftRead.splice(0).forEach((action) => action());
      return read;
    },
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
  const frames: WindowsBrowserFrame[] = [];
  /** What the Windows app answers when asked for the passage of a stop, by stop id. */
  const passages = new Map<string, string>();
  /** Runs once, when the app is asked for the passage: Dan acts on a device while the tool waits for Windows. */
  const whileReading: Array<() => void> = [];
  const disconnect = channel.connect(owner, workspaceSession, (frame) => {
    if (frame.kind === 'cancel') return true;
    frames.push(frame);
    if (frame.kind === 'passage') {
      setImmediate(() => {
        whileReading.splice(0).forEach((action) => action());
        channel.receipt(owner, workspaceSession, frame.id, frame.tabId, true, { status: 'resolved', text: passages.get(frame.reference.stopId) ?? passageText });
      });
    }
    return true;
  });
  /** A shared tab of the Windows app, able to scroll. */
  const shareTab = () => {
    const tab = { tabId: `web-${randomUUID()}`, grant: randomUUID() };
    channel.recordSnapshot(owner, workspaceSession, tab.tabId, tab.grant, { supportsContinuousScroll: true, snapshotId: 's1', url });
    return tab;
  };
  const main = shareTab();
  const { tabId, grant } = main;
  const send = (tab: Tab, mode: 'continuous' | 'stop') => {
    const pending = channel.request(owner, workspaceSession, {
      kind: 'act', tabId: tab.tabId, input: { action: 'scroll', snapshotId: 's1', mode, ...(mode === 'continuous' ? { direction: 'down' } : {}) },
    } as WindowsBrowserRequest, new AbortController().signal, tab.grant);
    return { pending, id: frames.at(-1)!.id };
  };
  const settle = async (tab: Tab, sent: ReturnType<typeof send>, receipt: Record<string, unknown>) => {
    channel.receipt(owner, workspaceSession, sent.id, tab.tabId, true, receipt);
    await sent.pending;
    return sent.id;
  };
  const running = { acted: true, action: 'scroll', scrollState: 'running' };
  /** The accepted stop receipt, naming the passage of `text` the way the Windows app reports it on the wire, or no passage. */
  const stopped = (tab: Tab, motionId: string, text?: string) => ({
    acted: true, action: 'scroll', scrollState: 'stopped',
    ...(text === undefined ? {} : { stoppedPassage: { tabId: tab.tabId, motionId, load, anchor: { id: 'p7' }, digest: digestOf(text) } }),
  });
  /** Dan scrolls and stops, on the passage `text` or on a page that names none. */
  const stopOnPassage = async ({ naming = true, text = passageText, tab = main }: { naming?: boolean; text?: string; tab?: Tab } = {}) => {
    const motionId = await settle(tab, send(tab, 'continuous'), running);
    const stopId = await settle(tab, send(tab, 'stop'), stopped(tab, motionId, naming ? text : undefined));
    if (naming) passages.set(stopId, text);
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
  return {
    app, channel, draft, sent, audit, phone, whileReading, afterDraftRead, call, passageFrames, frames, grant, tabId, workspaceSession, stop: stop!,
    stopOnPassage, disconnect, shareTab, send, settle, running, stopped, passages,
  };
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
    // The second ask joins the read already under way: Windows is asked once, and only one of the two writes the passage.
    expect(both.draft).toEqual({ text: `To: Anna\n\n${passageText}`, revision: 3 });
    expect(both.passageFrames()).toHaveLength(1);
    expect([first, second].filter((answer) => answer.body.result?.added === true)).toHaveLength(1);
    expect([first, second].every((answer) => answer.body.result?.delivered === true)).toBe(true);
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

    it('refuses when there is no recent stop at all', async () => {
      const h = await setup({ draft: { text: 'To: Anna', revision: 2 }, stopped: false });
      const answer = await h.call();
      expect(answer.body.outcome).toBe('refused');
      unchanged(h);
    });
  });

  describe('which stop Dan means', () => {
    const second = 'Headcount: hiring is paused until the Q4 review.';
    const nothingAsked = (h: Awaited<ReturnType<typeof setup>>, text: string) => {
      expect(h.draft).toEqual({ text: 'To: Anna', revision: 2 });
      expect(h.passageFrames()).toEqual([]);
      expect(h.sent).toEqual([]);
      expect(JSON.stringify(h.draft)).not.toContain(text);
    };

    it('carries a passage Dan stopped on twice in quick succession only for the newest stop', async () => {
      const h = await setup({ draft: { text: 'To: Anna', revision: 2 } });
      const newest = await h.stopOnPassage({ text: second });
      const answer = await h.call();
      expect(answer.body.result).toMatchObject({ delivered: true, added: true, from: 'windows' });
      expect(h.draft.text).toBe(`To: Anna\n\n${second}`);
      expect(h.draft.text).not.toContain(passageText);
      expect(h.passageFrames()).toHaveLength(1);
      expect(h.passageFrames()[0]).toMatchObject({ reference: { stopId: newest.stopId, motionId: newest.motionId, digest: digestOf(second) } });
    });

    it('follows the stop whose receipt settled last when two tabs stop together, and asks only for that tab\'s passage', async () => {
      const h = await setup({ draft: { text: 'To: Anna', revision: 2 }, stopped: false });
      const other = h.shareTab();
      const mine = { tabId: h.tabId, grant: h.grant };
      const motionMine = await h.settle(mine, h.send(mine, 'continuous'), h.running);
      const motionOther = await h.settle(other, h.send(other, 'continuous'), h.running);
      const stopMine = h.send(mine, 'stop');
      const stopOther = h.send(other, 'stop');
      // Windows answers the second stop first: the receipts cross, and each stop is still its own.
      const otherId = await h.settle(other, stopOther, h.stopped(other, motionOther, second));
      const mineId = await h.settle(mine, stopMine, h.stopped(mine, motionMine, passageText));
      h.passages.set(otherId, second);
      h.passages.set(mineId, passageText);

      const answer = await h.call();
      expect(answer.body.result).toMatchObject({ delivered: true, added: true });
      expect(h.draft.text).toBe(`To: Anna\n\n${passageText}`);
      expect(h.passageFrames()).toHaveLength(1);
      expect(h.passageFrames()[0]).toMatchObject({ tabId: h.tabId, reference: { stopId: mineId } });
    });

    it('adds nothing when the stop Dan means named no passage, and does not fall back to the valid stop before it', async () => {
      const h = await setup({ draft: { text: 'To: Anna', revision: 2 } });
      await h.stopOnPassage({ naming: false });
      const answer = await h.call();
      expect(answer.body).toMatchObject({ outcome: 'ok', result: { delivered: false, noPassage: true } });
      expect(answer.body.result).not.toHaveProperty('offerReshare');
      nothingAsked(h, passageText);
    });

    it('serves a valid stop again after a plain one, and the plain one never hides it for good', async () => {
      const h = await setup({ draft: { text: 'To: Anna', revision: 2 } });
      await h.stopOnPassage({ naming: false });
      expect((await h.call()).body.result).toMatchObject({ noPassage: true });
      await h.stopOnPassage({ text: second });
      expect((await h.call()).body.result).toMatchObject({ delivered: true, added: true });
      expect(h.draft.text).toBe(`To: Anna\n\n${second}`);
    });

    it('refuses to let an older stop stand in when Windows holds a newer passage the conversation never recorded', async () => {
      const h = await setup({ draft: { text: 'To: Anna', revision: 2 } });
      const tab = { tabId: h.tabId, grant: h.grant };
      // The scroll ended on its own before Dan's stop: the stop is confirmed and names a passage, yet no observer saw it end.
      const motionId = await h.settle(tab, h.send(tab, 'continuous'), h.running);
      expect(h.channel.scrollEnded(owner, h.workspaceSession, motionId, h.tabId)).toBe(true);
      await h.settle(tab, h.send(tab, 'stop'), h.stopped(tab, motionId, second));

      const answer = await h.call();
      expect(answer.body.result).toMatchObject({ delivered: false, stopMoved: true });
      nothingAsked(h, passageText);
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

    it('keeps the stop after the share ends or Windows closes, asks Windows for nothing and offers to share the tab again', async () => {
      const revoked = await setup({ draft: { text: 'To: Anna', revision: 2 } });
      revoked.channel.revokeGrant(revoked.grant);
      expect((await revoked.call()).body.result).toMatchObject({ delivered: false, unavailable: true, offerReshare: true });
      expect(revoked.draft).toEqual({ text: 'To: Anna', revision: 2 });
      expect(revoked.passageFrames()).toEqual([]);

      const closed = await setup({ draft: { text: 'To: Anna', revision: 2 } });
      closed.disconnect();
      expect((await closed.call()).body.result).toMatchObject({ delivered: false, unavailable: true, offerReshare: true });
      expect(closed.draft).toEqual({ text: 'To: Anna', revision: 2 });
      expect(closed.passageFrames()).toEqual([]);
    });

    it('keeps what was added, and reports the next ask unavailable, once the share is revoked after delivery', async () => {
      const h = await setup({ draft: { text: 'To: Anna', revision: 2 } });
      expect((await h.call()).body.result).toMatchObject({ delivered: true, added: true });
      h.channel.revokeGrant(h.grant);
      expect((await h.call()).body.result).toMatchObject({ delivered: false, unavailable: true });
      expect(h.draft).toEqual({ text: `To: Anna\n\n${passageText}`, revision: 3 });
    });
  });

  describe('a revoked share stays revoked while Dan keeps editing', () => {
    type Harness = Awaited<ReturnType<typeof setup>>;
    // The broker remembers only the newest 256 revoked grants, so this many later shares ending pushes the first one out.
    const rotateGrantHistory = (h: Harness) => { for (let index = 0; index < 300; index += 1) h.channel.revokeGrant(`later-share-${index}`); };
    const gone = { delivered: false, unavailable: true, offerReshare: true };

    it('cannot be reopened by the ask, whatever Dan types on either device after the share ended and the grant history rotated', async () => {
      const h = await setup({ draft: { text: 'To: Anna\n\nSee you at 5', revision: 4 } });
      h.channel.revokeGrant(h.grant);
      rotateGrantHistory(h);
      expect(h.channel.isRevoked(h.grant)).toBe(true);
      expect((await h.call()).body.result).toMatchObject(gone);
      h.phone.types('To: Anna\n\nSee you at 6, not 5');
      expect((await h.call()).body.result).toMatchObject(gone);
      h.phone.sends();
      expect((await h.call()).body.result).toMatchObject(gone);
      expect(h.draft).toEqual({ text: '', revision: 6 });
      expect(h.sent).toEqual(['To: Anna\n\nSee you at 6, not 5']);
      expect(h.passageFrames()).toEqual([]);
    });

    it('is not reopened by asking again after a conflicting draft write, once the share ended and the grant history rotated', async () => {
      const h = await setup({ draft: { text: 'To: Anna\n\nSee you at 5', revision: 4 } });
      h.whileReading.push(() => h.phone.types('To: Anna\n\nSee you at 6, not 5'));
      expect((await h.call()).body.result).toMatchObject({ delivered: false, draftChanged: true });
      expect(h.passageFrames()).toHaveLength(1);

      h.channel.revokeGrant(h.grant);
      rotateGrantHistory(h);
      expect((await h.call()).body.result).toMatchObject(gone);
      expect(h.draft).toEqual({ text: 'To: Anna\n\nSee you at 6, not 5', revision: 5 });
      expect(h.passageFrames()).toHaveLength(1);
    });

    it('adds nothing when the share ends while Windows reads, however the draft changes meanwhile, and stays ended after rotation', async () => {
      const h = await setup({ draft: { text: 'To: Anna\n\nSee you at 5', revision: 4 } });
      h.whileReading.push(() => {
        h.channel.revokeGrant(h.grant);
        h.phone.types('To: Anna\n\nSee you at 6, not 5');
        rotateGrantHistory(h);
      });
      expect((await h.call()).body.result).toMatchObject(gone);
      expect(h.draft).toEqual({ text: 'To: Anna\n\nSee you at 6, not 5', revision: 5 });
      expect((await h.call()).body.result).toMatchObject(gone);
      expect(h.draft).toEqual({ text: 'To: Anna\n\nSee you at 6, not 5', revision: 5 });
      expect(h.passageFrames()).toHaveLength(1);
    });

    it('ends the write itself when the share ends after Windows answered, between reading the draft and writing it', async () => {
      const h = await setup({ draft: { text: 'To: Anna', revision: 2 } });
      h.whileReading.push(() => h.afterDraftRead.push(() => { h.channel.revokeGrant(h.grant); rotateGrantHistory(h); }));
      expect((await h.call()).body.result).toMatchObject(gone);
      expect(h.draft).toEqual({ text: 'To: Anna', revision: 2 });
      expect(h.passageFrames()).toHaveLength(1);
    });

    it('ends every ask that is waiting on the same read, and none of them writes the draft', async () => {
      const h = await setup({ draft: { text: 'To: Anna', revision: 2 } });
      h.whileReading.push(() => { h.channel.revokeGrant(h.grant); rotateGrantHistory(h); });
      const answers = await Promise.all([h.call(), h.call(), h.call()]);
      for (const answer of answers) expect(answer.body.result).toMatchObject(gone);
      expect(h.draft).toEqual({ text: 'To: Anna', revision: 2 });
      expect(h.passageFrames().length).toBeLessThanOrEqual(1);
    });

    it('serves a new share of the same page, and the old stop stays ended', async () => {
      const h = await setup({ draft: { text: 'To: Anna', revision: 2 } });
      h.channel.revokeGrant(h.grant);
      rotateGrantHistory(h);
      const fresh = h.shareTab();
      const { stopId } = await h.stopOnPassage({ tab: fresh });
      const answer = await h.call();
      expect(answer.body.result).toMatchObject({ delivered: true, added: true });
      expect(h.passageFrames()).toHaveLength(1);
      expect(h.passageFrames()[0]).toMatchObject({ grant: fresh.grant, reference: { stopId } });
      expect(h.channel.isRevoked(h.grant)).toBe(true);
    });
  });

  describe('when Windows is busy with the tab', () => {
    it('says so without offering a new share, adds nothing, and delivers once the tab is free again', async () => {
      const h = await setup({ draft: { text: 'To: Anna', revision: 2 } });
      const open = h.channel.request(owner, h.workspaceSession, { kind: 'inspect', tabId: h.tabId } as WindowsBrowserRequest, new AbortController().signal, h.grant);
      const busyFrame = h.frames.at(-1)!;
      const busy = await h.call();
      expect(busy.body.result).toMatchObject({ delivered: false, inProgress: true });
      expect(busy.body.result).not.toHaveProperty('offerReshare');
      expect(busy.body.result).not.toHaveProperty('unavailable');
      expect(h.draft).toEqual({ text: 'To: Anna', revision: 2 });
      expect(h.passageFrames()).toEqual([]);

      h.channel.receipt(owner, h.workspaceSession, busyFrame.id, h.tabId, true, {});
      await open;
      expect((await h.call()).body.result).toMatchObject({ delivered: true, added: true });
      expect(h.draft).toEqual({ text: `To: Anna\n\n${passageText}`, revision: 3 });
    });

    it('does not call a share that ended while the tab was busy "in progress"', async () => {
      const h = await setup({ draft: { text: 'To: Anna', revision: 2 } });
      void h.channel.request(owner, h.workspaceSession, { kind: 'inspect', tabId: h.tabId } as WindowsBrowserRequest, new AbortController().signal, h.grant).catch(() => undefined);
      h.channel.revokeGrant(h.grant);
      expect((await h.call()).body.result).toMatchObject({ delivered: false, unavailable: true, offerReshare: true });
      expect(h.draft).toEqual({ text: 'To: Anna', revision: 2 });
    });
  });
});
