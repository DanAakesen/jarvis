import { createHash, randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../app.js';
import { createPiAuth } from '../auth/pi-credential.js';
import { loadConfig } from '../config.js';
import { createConversationModule } from './conversation.js';
import type { ConversationMessage, ConversationStore } from './conversation-store.js';
import { coreModule } from './index.js';
import type { ToolCallRecord, ToolCallStore } from './tool-calls.js';
import { bindWindowsTurn, releaseWindowsTurn } from './windows-origin.js';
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

/** The part of the Windows app's own handler the last tests drive; its page and its share are stood in for. */
interface WindowsFeed {
  stoppedPassageWire?: unknown;
  passageRequest?: unknown;
  workspaceFeed(
    request: (method: string, path: string, payload: unknown, headers: unknown, allow: unknown, raw: unknown, signal: AbortSignal) => Promise<Response>,
    emit: (event: unknown) => void,
    runBrowser: (frame: { id: string; input: { mode: string } }, signal: AbortSignal, end: () => void, place: (record: Record<string, unknown>) => void) => Promise<unknown>,
    sharedTab: (tabId: string, grant?: string) => { windowsTab: { id: string; grant: string } } | undefined,
    pc?: unknown,
    readPassage?: (tabId: string, record: Record<string, unknown>) => Promise<unknown>,
  ): { start(lease: string): void; stop(): void };
}
// The app's real handler, when this checkout has the build that puts the stopped passage on the stop receipt and answers the `passage` request
// itself (Windows 5aa997d04). Without it the tests against that handler are skipped, by name; the joined check sets JARVIS_REQUIRE_WINDOWS_APP=1.
const windowsFeed = await import(/* @vite-ignore */ new URL('../../../windows/electron/workspace-feed.mjs', import.meta.url).href)
  .then((module: WindowsFeed) => (typeof module.stoppedPassageWire === 'function' && typeof module.passageRequest === 'function' ? module : undefined));
const requireWindowsApp = process.env.JARVIS_REQUIRE_WINDOWS_APP === '1';
it.runIf(requireWindowsApp)('ran against a Windows app that answers both the stop and the passage request, with none of its tests skipped', () => {
  expect(windowsFeed, 'the Windows app from 5aa997d04 (stoppedPassageWire, passageRequest) is missing').toBeDefined();
});

const apps: Array<ReturnType<typeof buildApp>> = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

/** The real app and tool route, with Dan's shared draft, his iPhone and a connected Windows app that has stopped a scroll on a passage. */
async function setup(options: { readonly draft?: { readonly text: string; readonly revision: number }; readonly stopped?: boolean } = {}) {
  const draft = { text: '', revision: 0, ...options.draft };
  /** The provenance the store keeps beside the draft row: it names the revision it was written with, and counts only while the draft is that revision. */
  let held: { revision: number; id: string; digest: string; start: number } | undefined;
  const current = () => ({
    text: draft.text, revision: draft.revision,
    ...(held?.revision === draft.revision ? { handoff: { id: held.id, digest: held.digest, start: held.start } } : {}),
  });
  /** Runs once, right after the draft is read and before it is written: the share can end in that window. */
  const afterDraftRead: Array<() => void> = [];
  const sent: string[] = [];
  const audit: ToolCallRecord[] = [];
  const store = {
    getHistory: async () => ({
      messages: Array.from({ length: 9 }, (_, index) => ({
        id: String(Number(messageId) + index), sessionId: '1', role: 'dan', text: 'Continue from where I stopped on Windows in my draft.', model: null, at: new Date(),
      })) satisfies ConversationMessage[],
    }),
    readDraft: async () => {
      const read = current();
      afterDraftRead.splice(0).forEach((action) => action());
      return read;
    },
    // Like the SQL store: a retried save of the words already stored at a later revision reads as applied, unless the caller asked for an exact write.
    // Only an exact write can carry provenance, and it lands in the same step as the revision it describes.
    writeDraft: async (
      _owner: string, text: string, expectedRevision: number,
      options?: { exact?: boolean; handoff?: { id: string; digest: string; start: number } },
    ) => {
      if (expectedRevision !== draft.revision) {
        const alreadyApplied = !options?.exact && expectedRevision < draft.revision && text === draft.text;
        return { applied: alreadyApplied, draft: current() };
      }
      Object.assign(draft, { text, revision: expectedRevision + 1 });
      if (options?.exact && options.handoff) held = { revision: draft.revision, ...options.handoff };
      return { applied: true, draft: current() };
    },
  } as unknown as ConversationStore;
  /** What Dan does on the iPhone: no `addMessage` exists on the store, so the tool itself can never send. */
  const phone = {
    types: (text: string) => Object.assign(draft, { text, revision: draft.revision + 1 }),
    sends: () => { sent.push(draft.text); Object.assign(draft, { text: '', revision: draft.revision + 1 }); },
  };

  const app = buildApp(config, undefined, {
    modules: [coreModule, createConversationModule()],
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

  /**
   * One call through the real dispatcher, the way the chat model makes it. A null header is left out. The first call for a message
   * notes the stop in view first, as the conversation route does when it accepts and stores Dan's message, unless `stored` is false.
   */
  const call = async (headers: Record<string, string | null> = {}, payload: Record<string, unknown> = {}, { stored = true } = {}) => {
    const merged = {
      authorization: `Bearer ${piAuth.dispatch.token}`, 'content-type': 'application/json', 'x-jarvis-pi': 'turn', 'x-jarvis-message-id': messageId, ...headers,
    };
    if (stored && merged['x-jarvis-message-id']) app.workContext.noteRequest(owner, merged['x-jarvis-message-id'], app.workContext.acceptRequest(owner));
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
      nothingAsked(h, passageText);
    });

    it('serves a valid stop again after a plain one, once Dan asks again, and the plain one never hides it for good', async () => {
      const h = await setup({ draft: { text: 'To: Anna', revision: 2 } });
      await h.stopOnPassage({ naming: false });
      expect((await h.call()).body.result).toMatchObject({ noPassage: true });
      await h.stopOnPassage({ text: second });
      expect((await h.call({ 'x-jarvis-message-id': '7002' })).body.result).toMatchObject({ delivered: true, added: true });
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

    describe('when another stop lands between the request and the tool call', () => {
      /**
       * Dan stopped on `h.stop` (M1) and asked; a second tab then stops on `second` (M2) before the tool runs. With `whileSaving`, M2
       * lands after the request was accepted and before its message is stored, as when the write is held.
       */
      const askThenAnotherTabStops = async ({ whileSaving = false } = {}) => {
        const h = await setup({ draft: { text: 'To: Anna\n\nSee you at 5, and', revision: 4 } });
        const view = h.app.workContext.acceptRequest(owner);
        if (!whileSaving) h.app.workContext.noteRequest(owner, messageId, view);
        const m2 = await h.stopOnPassage({ text: second, tab: h.shareTab() });
        if (whileSaving) h.app.workContext.noteRequest(owner, messageId, view);
        return { h, m2 };
      };

      it.each([false, true])('still carries the passage that was in view when Dan asked, never the later stop, with his recipient and edits kept (stop landed while saving: %s)', async (whileSaving) => {
        const { h, m2 } = await askThenAnotherTabStops({ whileSaving });
        const answer = await h.call();
        expect(answer.body.result).toMatchObject({ delivered: true, added: true });
        expect(h.draft).toEqual({ text: `To: Anna\n\nSee you at 5, and\n\n${passageText}`, revision: 5 });
        expect(h.draft.text).not.toContain(second);
        expect(h.passageFrames()).toHaveLength(1);
        expect(h.passageFrames()[0]).toMatchObject({ tabId: h.tabId, reference: { stopId: h.stop.stopId } });
        expect(h.passageFrames()[0]).not.toMatchObject({ reference: { stopId: m2.stopId } });
        expect(h.sent).toEqual([]);
      });

      it('adds nothing when the turn may have made the later stop itself, because it cannot tell which one Dan means', async () => {
        const { h, m2 } = await askThenAnotherTabStops();
        bindWindowsTurn(messageId, { ownerId: owner, clientId: randomUUID(), surface: 'desktop' });
        try {
          const answer = await h.call();
          expect(answer.body.result).toMatchObject({ delivered: false, stopMoved: true });
          expect(h.draft).toEqual({ text: 'To: Anna\n\nSee you at 5, and', revision: 4 });
          expect(h.passageFrames()).toEqual([]);
          expect(h.sent).toEqual([]);
          expect(m2.stopId).not.toBe(h.stop.stopId);
        } finally {
          releaseWindowsTurn(messageId);
        }
      });

      it('takes the stop this very message made, even though a later stop from another tab landed after it', async () => {
        const { h } = await askThenAnotherTabStops();
        const ownTab = h.shareTab();
        const own = await h.stopOnPassage({ text: 'Own: the stop this message made.', tab: ownTab });
        h.app.workContext.recordScrollStop(owner, {
          sessionId: '1', channel: 'chat', revision: messageId, chainId: messageId,
          motion: { motionId: own.motionId, workspaceSessionId: h.workspaceSession, tabId: ownTab.tabId },
          stopId: own.stopId,
        });
        await h.stopOnPassage({ text: second, tab: h.shareTab() });
        bindWindowsTurn(messageId, { ownerId: owner, clientId: randomUUID(), surface: 'desktop' });
        try {
          const answer = await h.call();
          expect(answer.body.result).toMatchObject({ delivered: true, added: true });
          expect(h.draft.text).toContain('Own: the stop this message made.');
          expect(h.passageFrames()[0]).toMatchObject({ reference: { stopId: own.stopId } });
        } finally {
          releaseWindowsTurn(messageId);
        }
      });

      it.each([false, true])('adds nothing when no stop was in view when Dan asked, and a stop that lands afterwards is not taken for it (stop landed while saving: %s)', async (whileSaving) => {
        const h = await setup({ draft: { text: 'To: Anna', revision: 2 }, stopped: false });
        const view = h.app.workContext.acceptRequest(owner);
        if (!whileSaving) h.app.workContext.noteRequest(owner, messageId, view);
        await h.stopOnPassage({ text: second });
        if (whileSaving) h.app.workContext.noteRequest(owner, messageId, view);
        const answer = await h.call();
        expect(answer.body.outcome).toBe('refused');
        nothingAsked(h, second);
      });
    });

    describe('when the server holds no record of the stop in view when Dan asked', () => {
      const unknown = (h: Awaited<ReturnType<typeof setup>>) => {
        expect(h.draft).toEqual({ text: 'To: Anna\n\nSee you at 5, and', revision: 4 });
        expect(h.passageFrames()).toEqual([]);
        expect(h.sent).toEqual([]);
        expect(JSON.stringify(h.draft)).not.toContain(second);
      };
      const withDraft = { draft: { text: 'To: Anna\n\nSee you at 5, and', revision: 4 } };

      it('adds nothing and says which stop is not known, for a message nothing noted, while a stop is on record', async () => {
        const h = await setup(withDraft);
        const m2 = await h.stopOnPassage({ text: second, tab: h.shareTab() });
        const answer = await h.call({}, {}, { stored: false });
        expect(answer.body).toMatchObject({ outcome: 'ok', result: { delivered: false, stopUnknown: true } });
        expect(m2.stopId).not.toBe(h.stop.stopId);
        unknown(h);
      });

      it('adds nothing for a message whose pin was pushed out by 256 others, even when it is stored again after a later stop', async () => {
        const h = await setup(withDraft);
        const pin = (id: string) => h.app.workContext.noteRequest(owner, id, h.app.workContext.acceptRequest(owner));
        pin(messageId);
        for (let id = 7100; id <= 7100 + 256; id += 1) pin(String(id));
        await h.stopOnPassage({ text: second, tab: h.shareTab() });
        // The duplicate persistence of the same message, after the later stop, must not pin that stop for it.
        pin(messageId);
        const answer = await h.call({}, {}, { stored: false });
        expect(answer.body.result).toMatchObject({ delivered: false, stopUnknown: true });
        unknown(h);
      });

      it('still takes the stop that very message made when nothing is known about its view, though a later stop landed', async () => {
        const h = await setup(withDraft);
        const ownTab = h.shareTab();
        const own = await h.stopOnPassage({ text: 'Own: the stop this message made.', tab: ownTab });
        h.app.workContext.recordScrollStop(owner, {
          sessionId: '1', channel: 'chat', revision: messageId, chainId: messageId,
          motion: { motionId: own.motionId, workspaceSessionId: h.workspaceSession, tabId: ownTab.tabId },
          stopId: own.stopId,
        });
        await h.stopOnPassage({ text: second, tab: h.shareTab() });
        const answer = await h.call({}, {}, { stored: false });
        expect(answer.body.result).toMatchObject({ delivered: true, added: true });
        expect(h.draft.text).toContain('Own: the stop this message made.');
        expect(h.draft.text).not.toContain(second);
        expect(h.passageFrames()[0]).toMatchObject({ reference: { stopId: own.stopId } });
      });
    });
  });

  describe('when the share ends', () => {
    it('reports the passage unavailable and keeps the draft when it is revoked while Windows is being read', async () => {
      const h = await setup({ draft: { text: 'To: Anna', revision: 2 } });
      h.whileReading.push(() => h.channel.revokeGrant(h.grant));
      const answer = await h.call();
      expect(answer.body.result).toMatchObject({ delivered: false, unavailable: true });
      expect(answer.body.result).not.toHaveProperty('offerReshare');
      expect(h.draft).toEqual({ text: 'To: Anna', revision: 2 });
    });

    it('keeps the stop after the share ends or Windows closes, and asks Windows for nothing', async () => {
      const revoked = await setup({ draft: { text: 'To: Anna', revision: 2 } });
      revoked.channel.revokeGrant(revoked.grant);
      expect((await revoked.call()).body.result).toMatchObject({ delivered: false, unavailable: true });
      expect(revoked.draft).toEqual({ text: 'To: Anna', revision: 2 });
      expect(revoked.passageFrames()).toEqual([]);

      const closed = await setup({ draft: { text: 'To: Anna', revision: 2 } });
      closed.disconnect();
      expect((await closed.call()).body.result).toMatchObject({ delivered: false, unavailable: true });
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
    const gone = { delivered: false, unavailable: true };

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
    it('says the tab is busy, adds nothing, and delivers once the tab is free again', async () => {
      const h = await setup({ draft: { text: 'To: Anna', revision: 2 } });
      const open = h.channel.request(owner, h.workspaceSession, { kind: 'inspect', tabId: h.tabId } as WindowsBrowserRequest, new AbortController().signal, h.grant);
      const busyFrame = h.frames.at(-1)!;
      const busy = await h.call();
      expect(busy.body.result).toMatchObject({ delivered: false, inProgress: true });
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
      expect((await h.call()).body.result).toMatchObject({ delivered: false, unavailable: true });
      expect(h.draft).toEqual({ text: 'To: Anna', revision: 2 });
    });
  });

  describe('which passage in the shared draft the backend itself added', () => {
    type Harness = Awaited<ReturnType<typeof setup>>;
    type Marker = { id: string; baseRevision: number; digest: string };
    type DraftBody = { text: string; revision: number; handoff?: Marker };
    const base = { text: 'To: Anna\n\nSee you at 5, and', revision: 4 };
    const fullDigest = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
    const headers = { authorization: 'Bearer a.b.c', 'content-type': 'application/json' };
    const readDraft = async (h: Harness) => (await h.app.inject({ method: 'GET', url: '/conversation/draft', headers })).json() as DraftBody;
    const putDraft = (h: Harness, text: string, expectedRevision: number, extra: Record<string, unknown> = {}) =>
      h.app.inject({ method: 'PUT', url: '/conversation/draft', headers, payload: { text, expectedRevision, ...extra } });
    /** The rule a client follows, written out: the passage the draft added to the text and revision the client last saw, or nothing to trust. */
    const passageAfter = (seen: { text: string; revision: number }, draft: DraftBody): string | undefined => {
      const marker = draft.handoff;
      if (!marker || marker.baseRevision !== seen.revision || draft.revision !== seen.revision + 1) return undefined;
      const prefix = seen.text.trim() ? `${seen.text}\n\n` : '';
      if (!draft.text.startsWith(prefix)) return undefined;
      const passage = draft.text.slice(prefix.length);
      return fullDigest(passage) === marker.digest ? passage : undefined;
    };

    it('marks the one revision the passage made, with the revision it was added to and a digest of the passage, and nothing else', async () => {
      const h = await setup({ draft: base });
      await h.call();
      const read = await readDraft(h);
      expect(read).toEqual({
        text: `${base.text}\n\n${passageText}`, revision: 5, handoff: { id: h.stop.stopId, baseRevision: 4, digest: fullDigest(passageText) },
      });
      expect(passageAfter(base, read)).toBe(passageText);
      for (const held of [passageText, h.grant, h.tabId, url, h.workspaceSession]) expect(JSON.stringify(read.handoff)).not.toContain(held);

      const empty = await setup();
      await empty.call();
      const first = await readDraft(empty);
      expect(first.handoff).toEqual({ id: empty.stop.stopId, baseRevision: 0, digest: fullDigest(passageText) });
      expect(passageAfter({ text: '', revision: 0 }, first)).toBe(passageText);
    });

    it('gives a pasted paragraph no marker, however it is shaped, and a client cannot send one', async () => {
      const h = await setup({ draft: base });
      const pasted = await putDraft(h, `${base.text}\n\n${passageText}`, 4);
      expect(pasted.statusCode).toBe(200);
      expect(pasted.json()).toEqual({ text: `${base.text}\n\n${passageText}`, revision: 5 });
      expect(await readDraft(h)).not.toHaveProperty('handoff');
      expect(passageAfter(base, await readDraft(h))).toBeUndefined();
      // Asked for after Dan pasted the same words, the passage is already there: nothing is added and nothing is vouched for.
      expect((await h.call()).body.result).toMatchObject({ delivered: true, added: false });
      expect(await readDraft(h)).toEqual({ text: `${base.text}\n\n${passageText}`, revision: 5 });

      // A marker in the body of a save is not read: only the tool's own write after the share check makes one.
      const forged = await putDraft(h, `${base.text}\n\nSomething else`, 5, { handoff: { id: h.stop.stopId, baseRevision: 5, digest: fullDigest('Something else') } });
      expect(forged.json()).toEqual({ text: `${base.text}\n\nSomething else`, revision: 6 });
      expect(await readDraft(h)).not.toHaveProperty('handoff');
    });

    it('ends when either device changes or sends the draft, and a client that saved against the old revision still gets it with the conflict', async () => {
      const h = await setup({ draft: base });
      await h.call();
      const conflict = await putDraft(h, 'To: Anna\n\nSee you at 5, and a note', 4);
      expect(conflict.statusCode).toBe(409);
      const held = conflict.json() as DraftBody;
      expect(passageAfter(base, held)).toBe(passageText);
      // A client that last saw another revision, other text, or a changed digest has nothing to trust.
      expect(passageAfter({ ...base, revision: 3 }, held)).toBeUndefined();
      expect(passageAfter({ ...base, text: 'To: Anna\n\nSee you at 6' }, held)).toBeUndefined();
      expect(passageAfter(base, { ...held, handoff: { ...held.handoff!, digest: fullDigest('another') } })).toBeUndefined();

      h.phone.types(`${held.text} Thanks.`);
      expect(await readDraft(h)).toEqual({ text: `${held.text} Thanks.`, revision: 6 });
      h.phone.sends();
      expect(await readDraft(h)).toEqual({ text: '', revision: 7 });
      expect(h.sent).toEqual([`${held.text} Thanks.`]);
    });

    it.each<[string, (h: Harness) => void]>([
      ['edits on the iPhone while Windows is read', (h) => h.whileReading.push(() => h.phone.types('To: Anna\n\nSee you at 6'))],
      ['sends from the iPhone while Windows is read', (h) => h.whileReading.push(() => h.phone.sends())],
      ['edits on the iPhone between reading the draft and writing it', (h) => h.whileReading.push(() => h.afterDraftRead.push(() => h.phone.types('To: Anna\n\nSee you at 6')))],
    ])('adds nothing and marks nothing when Dan %s', async (_label, arrange) => {
      const h = await setup({ draft: { text: 'To: Anna\n\nSee you at 5', revision: 4 } });
      arrange(h);
      expect((await h.call()).body.result).toMatchObject({ delivered: false, draftChanged: true });
      const read = await readDraft(h);
      expect(read).not.toHaveProperty('handoff');
      expect(read.text).not.toContain(passageText);
    });

    it('marks nothing when the share ends before the passage is added, and what was added stays vouched for after it ends and nothing new is', async () => {
      const reading = await setup({ draft: base });
      reading.whileReading.push(() => reading.channel.revokeGrant(reading.grant));
      expect((await reading.call()).body.result).toMatchObject({ delivered: false, unavailable: true });
      expect(await readDraft(reading)).toEqual(base);

      const writing = await setup({ draft: base });
      writing.whileReading.push(() => writing.afterDraftRead.push(() => writing.channel.revokeGrant(writing.grant)));
      expect((await writing.call()).body.result).toMatchObject({ delivered: false, unavailable: true });
      expect(await readDraft(writing)).toEqual(base);

      const ended = await setup({ draft: base });
      await ended.call();
      const added = await readDraft(ended);
      ended.channel.revokeGrant(ended.grant);
      expect((await ended.call()).body.result).toMatchObject({ delivered: false, unavailable: true });
      expect(await readDraft(ended)).toEqual(added);
      expect(passageAfter(base, added)).toBe(passageText);
    });

    it('names one handoff for a repeated ask, and a newer stop makes its own for the revision it adds', async () => {
      const h = await setup({ draft: base });
      await h.call();
      const first = await readDraft(h);
      expect((await h.call()).body.result).toMatchObject({ delivered: true, added: false });
      expect(await readDraft(h)).toEqual(first);

      const later = 'Headcount: hiring is paused until the Q4 review.';
      const newest = await h.stopOnPassage({ text: later });
      expect((await h.call({ 'x-jarvis-message-id': '7002' })).body.result).toMatchObject({ delivered: true, added: true });
      const next = await readDraft(h);
      expect(next.handoff).toEqual({ id: newest.stopId, baseRevision: 5, digest: fullDigest(later) });
      expect(passageAfter({ text: first.text, revision: 5 }, next)).toBe(later);
      // A client still on the revision before cannot take the second passage for the first.
      expect(passageAfter(base, next)).toBeUndefined();
    });

    it('claims nothing when another device saves the same words between reading the draft and writing it', async () => {
      const h = await setup({ draft: base });
      // Dan pastes the passage on the iPhone just before the tool's own write: the revision after the base is his, not the tool's.
      h.whileReading.push(() => h.afterDraftRead.push(() => h.phone.types(`${base.text}\n\n${passageText}`)));
      const answer = await h.call();
      expect(answer.body.result).toMatchObject({ delivered: true, added: false, replayed: false });
      const read = await readDraft(h);
      expect(read).toEqual({ text: `${base.text}\n\n${passageText}`, revision: 5 });
      expect(read).not.toHaveProperty('handoff');
    });

    it('tells a replay of the same stop from the same words put there another way, and ends the replay once the draft moves', async () => {
      const h = await setup({ draft: base });
      expect((await h.call()).body.result).toMatchObject({ added: true, replayed: false });
      const added = await readDraft(h);
      expect((await h.call()).body.result).toMatchObject({ delivered: true, added: false, replayed: true });
      expect(await readDraft(h)).toEqual(added);
      // The same words typed back on the next revision are only words: the stop is no longer the one that made this revision.
      h.phone.types(added.text);
      expect((await h.call()).body.result).toMatchObject({ delivered: true, added: false, replayed: false });
      expect(await readDraft(h)).toEqual({ text: added.text, revision: 6 });
    });

    it('adds the passage when its words only occur inside longer text, and does not take them for the passage', async () => {
      const inside = `To: Anna\n\nNote: ${passageText} (copied)`;
      const h = await setup({ draft: { text: inside, revision: 3 } });
      expect((await h.call()).body.result).toMatchObject({ delivered: true, added: true });
      expect(await readDraft(h)).toMatchObject({ text: `${inside}\n\n${passageText}`, revision: 4, handoff: { baseRevision: 3 } });
    });
  });
});

describe.skipIf(!windowsFeed)(
  windowsFeed ? 'add_windows_passage_to_draft with the Windows app\'s own handler answering the stop and the passage request'
    : 'SKIPPED, needs the Windows app from 5aa997d04 (passageRequest): add_windows_passage_to_draft against its own handler',
  () => {
    const closers: Array<() => void> = [];
    afterEach(() => { closers.splice(0).forEach((close) => close()); });
    const second = 'Headcount: hiring is paused until the Q4 review.';

    /** The Windows app's real handler on the server's real channel and receipt route, with the page and the share stood in for, and the tool route in front. */
    async function withWindowsApp(draft: { text: string; revision: number }) {
      const h = await setup({ draft, stopped: false });
      h.disconnect();
      const session = randomUUID();
      const tab = { tabId: `web-${randomUUID()}`, grant: randomUUID() };
      const shares = new Map([[tab.tabId, tab.grant]]);
      const hooks = { reads: 0, afterRead: undefined as undefined | (() => void), holdRead: undefined as undefined | Promise<void>, holdInspect: undefined as undefined | Promise<void> };
      const texts = new Map<string, string>();
      const encoder = new TextEncoder();
      let events!: ReadableStreamDefaultController<Uint8Array>;
      let started = '';
      let next = passageText;
      const push = (name: string, data: unknown) => events.enqueue(encoder.encode(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`));
      const turns = async () => { for (let turn = 0; turn < 6; turn += 1) await new Promise((resolve) => setImmediate(resolve)); };
      const feed = windowsFeed!.workspaceFeed(
        async (_method, path, body, _headers, _allow, _raw, abort) => {
          if (path === '/now/events') {
            abort.addEventListener('abort', () => { try { events.close(); } catch { /* already closed */ } }, { once: true });
            return new Response(new ReadableStream<Uint8Array>({ start: (controller) => { events = controller; } }));
          }
          if (!/^\/now\/windows\/browser\/[0-9a-f-]{36}\/receipt$/.test(path)) return new Response(null, { status: 204 });
          const answer = await h.app.inject({ method: 'POST', url: path, headers: { authorization: 'Bearer a.b.c' }, payload: body as Record<string, unknown> });
          return new Response(null, { status: answer.statusCode });
        },
        () => undefined,
        async (frame, _abort, _end, place) => {
          if (frame.kind === 'inspect') { await hooks.holdInspect; return {}; }
          if (frame.input.mode === 'continuous') { started = frame.id; return h.running; }
          texts.set(frame.id, next);
          place({ tabId: tab.tabId, motionId: started, stopId: frame.id, grant: tab.grant, url, load, passage: { anchor: { id: 'p7' }, digest: digestOf(next) } });
          return { acted: true, action: 'scroll', scrollState: 'stopped' };
        },
        (tabId, held) => (shares.get(tabId) && (!held || held === shares.get(tabId)) ? { windowsTab: { id: tabId, grant: shares.get(tabId)! } } : undefined),
        undefined,
        async (_tabId, record) => {
          hooks.reads += 1;
          await hooks.holdRead;
          hooks.afterRead?.();
          return texts.get(record.stopId as string);
        },
      );
      closers.push(() => feed.stop());
      feed.start('11111111-1111-4111-8111-111111111111');
      await turns();
      push('workspace-ready', { sessionId: session, windowsTurnOrigin: true });
      await turns();
      const frames: WindowsBrowserFrame[] = [];
      h.channel.connect(owner, session, (frame) => {
        if (frame.kind !== 'cancel') frames.push(frame);
        push(frame.kind === 'cancel' ? 'windows-browser-cancel' : 'windows-browser', frame);
        return true;
      });
      const share = (grant: string) => {
        shares.set(tab.tabId, grant);
        h.channel.recordSnapshot(owner, session, tab.tabId, grant, { supportsContinuousScroll: true, snapshotId: 's1', url });
      };
      const act = (mode: 'continuous' | 'stop', grant: string) => h.channel.request(owner, session, {
        kind: 'act', tabId: tab.tabId, input: { tabId: tab.tabId, action: 'scroll', snapshotId: 's1', mode, ...(mode === 'continuous' ? { direction: 'down' } : {}) },
      } as WindowsBrowserRequest, new AbortController().signal, grant);
      /** Dan scrolls the shared page and stops on the passage `text`: the app's own handler answers both commands. */
      const stopOn = async (text: string) => {
        next = text;
        share(tab.grant);
        await act('continuous', tab.grant);
        return act('stop', tab.grant);
      };
      /** Holds a read of the app (or a command on the tab) until `release()`, so a second ask can arrive while it is under way. */
      const hold = (what: 'holdRead' | 'holdInspect') => {
        let release!: () => void;
        hooks[what] = new Promise<void>((resolve) => { release = resolve; });
        return release;
      };
      const inspect = () => h.channel.request(owner, session, { kind: 'inspect', tabId: tab.tabId } as WindowsBrowserRequest, new AbortController().signal, tab.grant);
      return { ...h, session, tab, hooks, shares, share, stopOn, hold, inspect, turns, passageFrames: () => frames.filter((frame) => frame.kind === 'passage') };
    }

    it('adds exactly the passage the app read for the newest stop, once, and keeps the recipient and the edits in the draft', async () => {
      const w = await withWindowsApp({ text: 'To: Anna\n\nSee you at 5, and', revision: 4 });
      expect(await w.stopOn(passageText)).toMatchObject({ scrollState: 'stopped' });
      expect(await w.stopOn(second)).toMatchObject({ scrollState: 'stopped' });
      expect(w.passageFrames()).toEqual([]);
      expect(w.hooks.reads).toBe(0);

      const answer = await w.call();
      expect(answer.body).toMatchObject({ outcome: 'ok', result: { delivered: true, added: true, from: 'windows', characters: second.length } });
      expect(w.draft).toEqual({ text: `To: Anna\n\nSee you at 5, and\n\n${second}`, revision: 5 });
      // The marker the draft routes serve is the digest of what the app really read, against the revision it was added to.
      const served = (await w.app.inject({ method: 'GET', url: '/conversation/draft', headers: { authorization: 'Bearer a.b.c' } })).json();
      expect(served).toMatchObject({ revision: 5, handoff: { baseRevision: 4, digest: createHash('sha256').update(second, 'utf8').digest('hex') } });
      expect(w.hooks.reads).toBe(1);
      expect(w.sent).toEqual([]);
      expect(JSON.stringify([answer.body, w.audit])).not.toContain(second);
      // Asked again, the app reads again and the passage already in the draft is not added again.
      expect((await w.call()).body.result).toMatchObject({ delivered: true, added: false });
      expect(w.draft.revision).toBe(5);
    });

    it('stays refused once the share ended while the app read, even after the grant history rotated and the tab is shared again', async () => {
      const w = await withWindowsApp({ text: 'To: Anna', revision: 2 });
      await w.stopOn(passageText);
      w.hooks.afterRead = () => { w.shares.delete(w.tab.tabId); w.channel.revokeGrant(w.tab.grant); };
      const gone = { delivered: false, unavailable: true };
      expect((await w.call()).body.result).toMatchObject(gone);
      expect(w.hooks.reads).toBe(1);
      expect(w.draft).toEqual({ text: 'To: Anna', revision: 2 });

      for (let index = 0; index < 300; index += 1) w.channel.revokeGrant(`later-share-${index}`);
      w.share(randomUUID());
      w.phone.types('To: Anna\n\nSee you at 6');
      expect((await w.call()).body.result).toMatchObject(gone);
      expect(w.hooks.reads).toBe(1);
      expect(w.passageFrames()).toHaveLength(1);
      expect(w.draft).toEqual({ text: 'To: Anna\n\nSee you at 6', revision: 3 });
    });

    it('lets a second ask join the app\'s read already under way: one read, one write', async () => {
      const w = await withWindowsApp({ text: 'To: Anna', revision: 2 });
      await w.stopOn(passageText);
      const release = w.hold('holdRead');
      const asks = [w.call(), w.call()];
      await w.turns();
      expect(w.hooks.reads).toBe(1);
      release();
      const answers = await Promise.all(asks);
      for (const answer of answers) {
        expect(answer.body.result).toMatchObject({ delivered: true });
        expect(answer.body.result).not.toHaveProperty('inProgress');
      }
      expect(answers.filter((answer) => answer.body.result?.added === true)).toHaveLength(1);
      expect(w.hooks.reads).toBe(1);
      expect(w.passageFrames()).toHaveLength(1);
      expect(w.draft).toEqual({ text: `To: Anna\n\n${passageText}`, revision: 3 });
      expect(w.sent).toEqual([]);
    });

    it('answers a busy tab as in progress, not as an ended share: nothing is read or written, and the same ask works once the app is free', async () => {
      const w = await withWindowsApp({ text: 'To: Anna', revision: 2 });
      await w.stopOn(passageText);
      const release = w.hold('holdInspect');
      const open = w.inspect();
      await w.turns();
      const busy = await w.call();
      expect(busy.body.result).toMatchObject({ delivered: false, inProgress: true });
      expect(busy.body.result).not.toHaveProperty('unavailable');
      expect(w.hooks.reads).toBe(0);
      expect(w.passageFrames()).toEqual([]);
      expect(w.draft).toEqual({ text: 'To: Anna', revision: 2 });

      release();
      await open;
      expect((await w.call()).body.result).toMatchObject({ delivered: true, added: true });
      expect(w.hooks.reads).toBe(1);
      expect(w.draft).toEqual({ text: `To: Anna\n\n${passageText}`, revision: 3 });
    });
  },
);
