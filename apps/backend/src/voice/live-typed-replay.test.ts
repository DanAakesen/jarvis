import type { AddressInfo } from 'node:net';
import sharp from 'sharp';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../app.js';
import { AuthenticationDenied, type TokenVerifier } from '../auth/verify.js';
import type { OwnerSessionService } from '../auth/session/service.js';
import { ownerSessionTokenPrefix } from '../auth/session/token.js';
import { loadConfig } from '../config.js';
import { createConversationModule } from '../core/conversation.js';
import {
  ConversationSubmissionConflictError,
  ConversationSubmissionReceivedError,
  type ConversationStore,
} from '../core/conversation-store.js';
import {
  decideSubmission,
  decideTypedAnswer,
  decideUndispatched,
  typedAnswerSourceItemId,
  type SubmissionReceipt,
} from '../core/conversation-submissions.js';
import type { SettingsStore } from '../core/settings.js';
import type { VisualContext } from '../core/visual-context.js';
import { createLogger } from '../logging.js';
import { FrameStore } from '../vision/frame-store.js';
import { createScreenVisionModule, ScreenVisionService, type ScreenFrameUsageStore } from '../vision/screen.js';
import { createVoiceFrameCaptioner, UNAVAILABLE_DESCRIPTION } from './iphone-vision.js';
import { createLiveTrialModule } from './live-entry-trial.js';
import { FAKE_API_KEY, FAKE_API_KEY_HEADER, manualClock, startFakeFoundry, until } from './live-foundry-fake.testkit.js';
import { createLiveFoundryTrialPorts } from './live-foundry-trial.js';

/*
 * A typed Live question about a shared screen over a lost connection or the frame rate limit, joined end to end: the REAL Windows
 * Live transport and press keeper (apps/windows) on a real loopback socket against the REAL app (Voice auth, Live entry, typed
 * input, voice press, `/screen/frames` with its upload admission, frame store, captioner and `/conversation/history`). Foundry,
 * the vision model, the Jarvis turn and SQL are in-memory fakes (the SQL receipt rules are the shared ones; the frame rule copies
 * the SQL one), and only the socket wrapper loses frames. The renderer's part is one line: it stamps the view with the share
 * generation the transport announced (`live.share.bound`), as live-voice.mjs does.
 *
 * "Dispatch" is the host handing the saved question to the Jarvis turn.
 */

type Frame = Record<string, unknown>;
type Outcome = { readonly status: string; readonly messageId?: string; readonly reason?: string };
interface Transport {
  start(): Promise<Outcome>;
  offer(sdp: string, context?: undefined, share?: 'screen'): Promise<Outcome>;
  sendText(id: string, text: string, view?: { source: 'screen'; frame: string; generation: number }): Promise<Outcome>;
  share(source: 'screen', state: 'stopped'): Promise<Outcome>;
  settleFromHistory(page: { owner: string; messages: unknown }): Array<{ id: string; status: string; messageId?: string }>;
  doubtIds(owner?: string): string[];
  state(): { readonly phase: string; readonly typedReady: boolean };
  end(): Promise<Outcome>;
}
interface ClientSocket {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, listener: (event: { data?: unknown; code?: number }) => void): void;
}

const windowsModule = (path: string): Promise<Record<string, unknown>> =>
  import(/* @vite-ignore */ new URL(`../../../windows/${path}`, import.meta.url).href) as Promise<Record<string, unknown>>;
const { createLiveTransport, liveRefusals } = await windowsModule('electron/live-transport.mjs') as
  { createLiveTransport: (options: unknown) => Transport; liveRefusals: { view: string; pending: string } };
const { connectVoiceWebSocket } = await windowsModule('electron/voice-transport.mjs') as
  { connectVoiceWebSocket: (url: string, protocols: string[], headers: Record<string, string>) => ClientSocket };
const { historyMessages } = await windowsModule('shared/live-wire.mjs') as { historyMessages: (rows: unknown) => unknown };
const { voiceKeeper } = await windowsModule('shared/voice-presses.mjs') as {
  voiceKeeper: () => {
    keep(press: Record<string, unknown>): void;
    claim(now: Record<string, unknown>): { id: string; retry: boolean };
    proven(rows: unknown[], owner: string): Array<{ id: string; dispatch?: string }>;
  };
};

const config = loadConfig({ STATIC_WEB_APP_ORIGIN: 'https://fixture.azurestaticapps.net', JARVIS_OWNER_SESSION_ENABLED: 'true' });
const ownerId = config.auth.ownerObjectId;
const windowsToken = `${ownerSessionTokenPrefix}windows.session`;
const MESSAGE_ID = '5b0e7a11-3c2d-4f10-9a01-6d2c8b1e0001';
const SECOND_ID = '5b0e7a11-3c2d-4f10-9a01-6d2c8b1e0002';
const VIEW_COLOUR = '#123456';
const OTHER_COLOUR = '#654321';
const QUESTION = 'What is wrong with this total?';
const SECOND_QUESTION = 'And who sent this one?';
const DESCRIPTION = 'A spreadsheet with a red total.';
const OTHER_DESCRIPTION = 'A mail from the accountant.';
const TYPED = 'jarvis.voice.input_text';
const RECEIPT = `${TYPED}.receipt`;
const BOUND = 'jarvis.live.share.bound';
const screenSdp = ['v=0', 'o=- 1 1 IN IP4 127.0.0.1', 's=-', 't=0 0', 'm=audio 9 UDP/TLS/RTP/SAVPF 111',
  'm=video 9 UDP/TLS/RTP/SAVPF 96', 'm=application 9 UDP/DTLS/SCTP webrtc-datachannel', ''].join('\r\n');
// Only for something that should NOT happen: the sockets are real, so it takes a short real wait.
const quiet = () => new Promise<void>(resolve => setTimeout(resolve, 100));
const screenFrame = async (background: string) =>
  (await sharp({ create: { width: 8, height: 8, channels: 3, background } }).jpeg().toBuffer()).toString('base64');
const colourOf = async (image: Buffer) => `#${(await sharp(image).raw().toBuffer()).subarray(0, 3).toString('hex')}`;
const near = (colour: string, wanted: string) =>
  [1, 3, 5].every(at => Math.abs(parseInt(colour.slice(at, at + 2), 16) - parseInt(wanted.slice(at, at + 2), 16)) <= 3);

/** Holds an async fake until released. */
function gate() {
  let release: () => void = () => undefined;
  const held = new Promise<void>(resolve => { release = resolve; });
  return { held, release: () => release() };
}

function fakeAuth(): { auth: TokenVerifier; ownerSessions: OwnerSessionService } {
  const principal = { objectId: ownerId, tenantId: config.auth.tenantId, displayName: 'Owner' };
  return {
    auth: async () => { throw new AuthenticationDenied(401); },
    ownerSessions: {
      verify: async (token: string) => token === windowsToken
        ? { ok: true, principal, session: { id: 'session-win-1', prefix: 'win1', deviceLabel: 'Jarvis Windows' }, refresh: false }
        : { ok: false, reason: 'unknown_session', prefix: 'unk' },
    } as unknown as OwnerSessionService,
  };
}

interface Row { id: string; sessionId: string; role: string; text: string; sourceItemId?: string }

/** Only what these journeys reach, with the shared receipt rules applied in the SQL store's order. */
function memoryStore() {
  const messages: Row[] = [];
  const receipts = new Map<string, SubmissionReceipt & { owner: string }>();
  const pictures: Array<{ messageId: string; context: VisualContext & { visualReason?: string } }> = [];
  const ended = new Set<string>();
  const saving: string[] = [];
  const marked: string[] = [];
  let saveGate: Promise<void> | undefined;
  let sessions = 0;
  const session = (id: string) => ({ id, channel: 'voice', language: 'en', startedAt: new Date(), endedAt: ended.has(id) ? new Date() : null });
  const receiptFor = (owner: string, messageId: string) => [...receipts.values()].find(item => item.owner === owner && item.messageId === messageId);
  const add = (row: Omit<Row, 'id'>) => {
    const stored = { id: String(messages.length + 1), ...row };
    messages.push(stored);
    return stored;
  };
  const store = {
    createSession: async () => session(String(++sessions)),
    endSession: async (id: string) => { ended.add(id); return true; },
    getSession: async (id: string) => session(id),
    readSubmission: async (owner: string, id: string) => receipts.get(`${owner}:${id}`) ?? null,
    addMessage: async (input: Parameters<ConversationStore['addMessage']>[0]) => {
      const { submission } = input;
      if (submission) {
        const decision = decideSubmission(receipts.get(`${submission.owner}:${submission.id}`), submission.payloadHash,
          submission.kind === 'voice' ? { sessionId: input.sessionId } : undefined);
        if ('replay' in decision) throw new ConversationSubmissionReceivedError(decision.replay);
        if ('conflict' in decision) throw new ConversationSubmissionConflictError(decision.reason);
      }
      const row = add({ sessionId: input.sessionId, role: input.role, text: input.text, ...(input.sourceItemId ? { sourceItemId: input.sourceItemId } : {}) });
      if (submission) {
        receipts.set(`${submission.owner}:${submission.id}`, { owner: submission.owner, kind: submission.kind,
          payloadHash: submission.payloadHash, sessionId: input.sessionId, messageId: row.id, turnId: row.id });
        saving.push(row.id);
        await saveGate;
      }
      return { ...row, model: null, at: new Date() };
    },
    addTypedAnswer: async (input: Parameters<NonNullable<ConversationStore['addTypedAnswer']>>[0]) => {
      const refusal = decideTypedAnswer(receiptFor(input.owner, input.requestMessageId), input.sessionId);
      if (refusal) return { status: 'unavailable', reason: refusal };
      const sourceItemId = typedAnswerSourceItemId(input.requestMessageId);
      const existing = messages.find(row => row.sessionId === input.sessionId && row.sourceItemId === sourceItemId);
      if (existing) return { status: 'existing', message: { ...existing, model: null, at: new Date() } };
      const row = add({ sessionId: input.sessionId, role: 'jarvis', text: input.text, sourceItemId });
      return { status: 'stored', message: { ...row, model: null, at: new Date() } };
    },
    setVisualContext: async (input: { messageId: string; visualContext: VisualContext }) => {
      pictures.push({ messageId: input.messageId, context: input.visualContext });
    },
    markPressUndispatched: async (input: Parameters<NonNullable<ConversationStore['markPressUndispatched']>>[0]) => {
      const entry = [...receipts.entries()].find(([, item]) => item.owner === input.owner && item.messageId === input.requestMessageId);
      const answered = messages.some(row => row.sessionId === input.sessionId && row.sourceItemId === typedAnswerSourceItemId(input.requestMessageId));
      const decision = decideUndispatched(entry?.[1], input.sessionId, answered);
      if (decision === 'record') {
        receipts.set(entry![0], { ...entry![1], undispatched: true });
        marked.push(input.requestMessageId);
      }
      return decision === 'record' ? { status: 'stored' }
        : decision === 'already' ? { status: 'existing' } : { status: 'unavailable', reason: decision };
    },
    getHistory: async (input: { submissionOwner?: string }) => ({
      messages: messages.map(row => {
        const receipt = row.role === 'dan' && input.submissionOwner
          ? [...receipts.entries()].find(([, item]) => item.messageId === row.id && item.owner.toLowerCase() === input.submissionOwner)
          : undefined;
        return { id: row.id, sessionId: row.sessionId, role: row.role, text: row.text,
          channel: 'voice', language: 'en', model: null, interrupted: false, voiceMinutes: null, toolCalls: [], attachments: [],
          at: new Date(), ...(receipt ? { submissionId: receipt[0].slice(receipt[1].owner.length + 1), submissionKind: receipt[1].kind, sourceTurnId: receipt[1].turnId,
            ...(receipt[1].undispatched ? { submissionDispatch: 'undispatched' } : {}) } : {}) };
      }),
      nextCursor: null,
    }),
  };
  /** The next press is stored, but the host does not learn that until release: a save still in flight. */
  const holdSave = () => {
    const held = gate();
    saveGate = held.held;
    return held.release;
  };
  return { store: store as unknown as ConversationStore, messages, pictures, saving, marked, holdSave };
}

/** The socket the Windows transport is given. `lose` is a dead line: the client sees 1006 and nothing more, the host sees it close. */
function lossySocket(url: string, protocols: string[], headers: Record<string, string>) {
  const real = connectVoiceWebSocket(url, protocols, headers);
  const sent: Frame[] = [];
  const received: Frame[] = [];
  const dropped: Frame[] = [];
  const lostOnce = new Set<string>();
  const unsentOnce = new Set<string>();
  const listeners = new Map<string, Array<(event: { data?: unknown; code?: number }) => void>>();
  const tell = (type: string, event: { data?: unknown; code?: number }) => { for (const listener of listeners.get(type) ?? []) listener(event); };
  let dead = false;
  real.addEventListener('message', event => {
    if (dead) return;
    const frame = JSON.parse(String(event.data)) as Frame;
    if (lostOnce.delete(String(frame.type))) { dropped.push(frame); return; }
    received.push(frame);
    tell('message', event);
  });
  real.addEventListener('close', event => { if (!dead) tell('close', { code: event.code! }); });
  real.addEventListener('error', () => undefined);
  const socket: ClientSocket = {
    get readyState() { return dead ? 3 : real.readyState; },
    send(data) {
      const frame = JSON.parse(data) as Frame;
      if (unsentOnce.delete(String(frame.type))) { dropped.push(frame); return; }
      sent.push(frame);
      real.send(JSON.stringify(frame));
    },
    close: (code, reason) => { real.close(code, reason); },
    addEventListener(type, listener) { listeners.set(type, [...(listeners.get(type) ?? []), listener]); },
  };
  return {
    socket, sent, received, dropped,
    loseNextInbound(type: string) { lostOnce.add(type); },
    loseNextOutbound(type: string) { unsentOnce.add(type); },
    lose() { dead = true; tell('close', { code: 1006 }); real.close(); },
    /** A frame the Windows client itself would never send. */
    probe(frame: Frame) { real.send(JSON.stringify(frame)); },
    typed: () => sent.filter(frame => frame.type === TYPED),
    receipts: () => received.filter(frame => frame.type === RECEIPT),
  };
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

/** The SQL frame rule (screen-usage-store.ts `reserveFrame`): one per conversation in any 3 seconds, and a refused one takes no slot. */
function frameUsage() {
  const slots: Array<{ readonly sessionId: string; readonly at: number }> = [];
  const store: ScreenFrameUsageStore = {
    reserveFrame: async ({ sessionId, at }) => {
      if (slots.some(slot => slot.sessionId === sessionId && slot.at > at.getTime() - 3_000)) return 'rate-limited';
      slots.push({ sessionId, at: at.getTime() });
      return 'reserved';
    },
    recordTokens: async () => undefined,
  };
  return { store, slots };
}

async function world() {
  const service = await startFakeFoundry();
  const store = memoryStore();
  const age = { ms: 0 };
  const hostNow = () => Date.now() + age.ms;
  const frameStore = new FrameStore(60_000, 16, hostNow);
  const put = vi.spyOn(frameStore, 'put');
  const usage = frameUsage();
  const uploads: Array<{ readonly body: Frame; readonly sent: string; readonly status: number; readonly answer: Frame }> = [];
  const captions: Array<{ sessionId: string; question?: string; turnId?: string; image: Buffer }> = [];
  // The real upload path; no model can be reached, and the caption is the fake below.
  const vision = new ScreenVisionService({ describe: async () => { throw new Error('No model in this test'); } }, usage.store, hostNow);
  const screenVision = {
    requestReceivedAt: () => vision.requestReceivedAt(),
    upload: (input: Parameters<ScreenVisionService['upload']>[0]) => vision.upload(input),
    caption: async (input: Parameters<ScreenVisionService['caption']>[0]) => {
      // Copied: the captioner zeroes the frame afterwards.
      const image = Buffer.from(input.image);
      captions.push({ sessionId: input.sessionId, image,
        ...(input.question ? { question: input.question } : {}), ...(input.turnId ? { turnId: input.turnId } : {}) });
      const description = near(await colourOf(image), OTHER_COLOUR) ? OTHER_DESCRIPTION : DESCRIPTION;
      return { description, capturedAt: input.capturedAt!.toISOString(), captionMs: 7, question: null, inputTokens: 1, outputTokens: 1 };
    },
  };
  const actions: string[] = [];
  let actionGate: Promise<void> | undefined;
  const piAgent = {
    takesCorrections: true,
    async *stream(input: unknown) {
      actions.push(JSON.stringify(input));
      await actionGate;
      yield 'The total is over budget.';
    },
  };
  const { auth, ownerSessions } = fakeAuth();
  const app = buildApp(config, createLogger({ logLevel: 'fatal' }), {
    auth,
    ownerSessions,
    conversationStore: store.store,
    piAgent: piAgent as never,
    settingsStore: { read: async () => ({}), write: async () => undefined } as SettingsStore,
    modules: [
      createLiveTrialModule({
        trial: { deployment: 'gpt-live-1.2', backendDeployment: 'fake-backend-deployment' },
        ports: createLiveFoundryTrialPorts({ baseUrl: service.baseUrl, credential: () => ({ [FAKE_API_KEY_HEADER]: FAKE_API_KEY }) }),
        clock: manualClock(),
        vision: createVoiceFrameCaptioner({ frameStore, screenVision, readVisionSettings: async () => ({ model: 'fake-vision', limitUsd: 1 }) }),
      }),
      createScreenVisionModule(screenVision as unknown as ScreenVisionService, frameStore),
      createConversationModule(frameStore),
    ],
  });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const port = (app.server.address() as AddressInfo).port;
  const http = `http://127.0.0.1:${port}`;
  const authorization = `Bearer ${windowsToken}`;

  // The client's own timers: none fires unless a test moves them.
  const device = manualClock();
  const lines: Array<ReturnType<typeof lossySocket>> = [];
  const events: Frame[] = [];
  let generation = 0;
  const transport = createLiveTransport({
    origin: 'https://jarvis.test',
    owner: async () => ({ token: windowsToken, ownerId }),
    emit: (event: Frame) => { events.push(event); },
    connect: (url: string, protocols: string[], headers: Record<string, string>) => {
      const line = lossySocket(url.replace('wss://jarvis.test', `ws://127.0.0.1:${port}`), protocols, headers);
      lines.push(line);
      return line.socket;
    },
    frames: async (body: Frame, signal: AbortSignal) => {
      const sent = JSON.stringify(body);
      const response = await fetch(`${http}/screen/frames`, { method: 'POST', headers: { authorization, 'content-type': 'application/json' }, body: sent, signal });
      uploads.push({ body, sent, status: response.status, answer: await response.clone().json() as Frame });
      return response;
    },
    after: device.after,
  });
  cleanups.push(async () => {
    void transport.end();
    for (const line of lines) line.socket.close();
    await app.close();
    await service.stop();
    frameStore.close();
  });

  /** A new connection with Dan's screen shared, ready for a typed message. */
  const call = async () => {
    const before = events.length;
    await expect(transport.start()).resolves.toMatchObject({ status: 'entry' });
    await expect(transport.offer(screenSdp, undefined, 'screen')).resolves.toMatchObject({ status: 'ready' });
    await until(() => transport.state().typedReady, 'typed ready');
    const sessionId = service.sessionIds().at(-1)!;
    await until(() => service.attached(sessionId), 'the sideband');
    const line = lines.at(-1)!;
    const announced = () => events.slice(before).find(event => event.type === 'live.share.bound');
    await until(() => announced() !== undefined, 'the share generation');
    generation = announced()!.generation as number;
    return line;
  };
  /** What the host announced to this connection; the upload must name its shareId. */
  const shareOf = (line: ReturnType<typeof lossySocket>) =>
    line.received.find(frame => frame.type === BOUND) as { jarvisSessionId: string; source: string; shareId: string };
  /** Waits until the host has closed the latest call: it tells Foundry to close the session. */
  const hostEnded = () => {
    const sessionId = service.sessionIds().at(-1)!;
    return until(() => service.received(sessionId).some(frame => frame.type === 'session.close'), 'the host ending the call');
  };
  const view = { source: 'screen' as const, frame: await screenFrame(VIEW_COLOUR) };
  const otherView = { source: 'screen' as const, frame: await screenFrame(OTHER_COLOUR) };
  const history = async () => {
    const response = await app.inject({ method: 'GET', url: '/conversation/history', headers: { authorization } });
    expect(response.statusCode).toBe(200);
    return response.json<{ messages: Array<Frame> }>().messages;
  };
  const ask = (id: string, text: string, picture = view) => transport.sendText(id, text, { ...picture, generation });
  return {
    transport, call, shareOf, hostEnded, view, otherView, store, uploads, captions, actions, age, history, ask, device,
    slots: usage.slots,
    /** The turn id of every frame the host kept. */
    keptFrames: () => put.mock.calls.map(([input]) => input.turnId),
    /** Dan's first Send, and any later Send of the same untouched draft. A retry is offered another screen, which must never leave. */
    send: (picture = view) => ask(MESSAGE_ID, QUESTION, picture),
    /** Moves the client past its receipt wait. */
    giveUp: () => device.advance(12_000),
    /** Three seconds pass, on Windows and at the host. */
    waitOutRateLimit: () => { age.ms += 3_000; device.advance(3_000); },
    holdAction() {
      const held = gate();
      actionGate = held.held;
      return held.release;
    },
    danRows: () => store.messages.filter(row => row.role === 'dan'),
    answers: () => store.messages.filter(row => row.role === 'jarvis'),
    async settleFromHistory() {
      const messages = await history();
      return { rows: messages.filter(row => row.submissionId === MESSAGE_ID), verdicts: transport.settleFromHistory({ owner: ownerId, messages: historyMessages(messages) }) };
    },
  };
}

type World = Awaited<ReturnType<typeof world>>;
type Line = Awaited<ReturnType<World['call']>>;

/** Dan's Send: the question is saved, the picture read and the action started, and the accepted receipt never reaches Windows. */
async function sendAndLoseReceipt(w: World, handled = () => w.answers().length === 1) {
  const line = await w.call();
  line.loseNextInbound(RECEIPT);
  const sent = w.send();
  await until(() => handled() && line.dropped.length === 1, 'the question handled and the lost receipt');
  expect(line.dropped).toMatchObject([{ type: RECEIPT, clientMessageId: MESSAGE_ID, status: 'accepted', messageId: w.danRows()[0]!.id }]);
  const first = line.typed()[0]!;
  expect(first.visual).toEqual({ source: 'screen', turnId: MESSAGE_ID, frameId: w.uploads[0]!.answer.frameId, capturedAt: w.uploads[0]!.answer.capturedAt });
  expect((first.visual as Frame).frameId).toMatch(/^[A-Za-z0-9_-]{32}$/);
  return { line, sent, first };
}

/** One upload, naming the share announced to the connection Dan sent on, and one stored question in that call's conversation. */
function expectOneUpload(w: World, line: Line) {
  const share = w.shareOf(line);
  expect(w.uploads).toMatchObject([{ status: 200,
    body: { sessionId: share.jarvisSessionId, turnId: MESSAGE_ID, mode: 'handle', liveShareId: share.shareId, frame: w.view.frame } }]);
  expect(w.danRows()).toMatchObject([{ sessionId: share.jarvisSessionId, text: QUESTION }]);
}

/** That upload, one caption of exactly those pixels, and its description given to one action on the stored question. */
async function expectOneVisualAction(w: World, line: Line) {
  expectOneUpload(w, line);
  const [dan] = w.danRows();
  expect(w.captions).toMatchObject([{ sessionId: dan!.sessionId, turnId: MESSAGE_ID, question: QUESTION }]);
  expect(near(await colourOf(w.captions[0]!.image), VIEW_COLOUR)).toBe(true);
  expect(w.actions.map(action => JSON.parse(action) as Frame)).toMatchObject([{ sessionId: dan!.sessionId, messageId: dan!.id, text: QUESTION,
    visualContext: { source: 'screen', turnId: MESSAGE_ID, capturedAt: w.uploads[0]!.answer.capturedAt, description: DESCRIPTION } }]);
  expect(w.store.pictures).toMatchObject([{ messageId: dan!.id, context: { visualReason: 'image_accepted' } }]);
}

describe('a typed Live question about a shared screen, connection lost after dispatch', () => {
  it('gets the original receipt on the same connection, acting once, and refuses a changed picture under its id', async () => {
    const w = await world();
    const { line, sent, first } = await sendAndLoseReceipt(w);
    w.giveUp();
    await expect(sent).resolves.toEqual({ status: 'unconfirmed' });

    await expect(w.send(w.otherView)).resolves.toEqual({ status: 'accepted', messageId: w.danRows()[0]!.id });
    expect(line.typed()).toEqual([first, first]);
    expect(w.transport.doubtIds(ownerId)).toEqual([]);

    line.probe({ ...first, visual: { ...first.visual as Frame, frameId: 'B'.repeat(32) } });
    await until(() => line.receipts().length === 2, 'the refusal of the changed picture');
    expect(line.receipts()[1]).toMatchObject({ status: 'rejected', reason: 'conflict' });
    await quiet();
    await expectOneVisualAction(w, line);
    expect(w.answers()).toMatchObject([{ sessionId: w.danRows()[0]!.sessionId }]);
  });

  it('is not run again by a retry on a replacement connection, and History settles it', async () => {
    const w = await world();
    const { line, sent, first } = await sendAndLoseReceipt(w);
    line.lose();
    await expect(sent).resolves.toEqual({ status: 'unconfirmed' });

    const replacement = await w.call();
    expect(w.shareOf(replacement).shareId).not.toBe(w.shareOf(line).shareId);
    // Another screen is offered under the new share; the retry is the first frame again and nothing is uploaded.
    await expect(w.send(w.otherView)).resolves.toEqual({ status: 'unconfirmed' });
    expect(replacement.typed()).toEqual([first]);
    // The new connection is a new conversation, so the stored press is a conflict there. The client does not read that as "not sent".
    expect(replacement.receipts()).toMatchObject([{ clientMessageId: MESSAGE_ID, status: 'rejected', reason: 'conflict' }]);
    expect(w.transport.doubtIds(ownerId)).toEqual([MESSAGE_ID]);

    const history = await w.settleFromHistory();
    expect(history.rows).toHaveLength(1);
    expect(history.verdicts).toEqual([{ id: MESSAGE_ID, status: 'saved', messageId: w.danRows()[0]!.id }]);
    expect(w.transport.doubtIds(ownerId)).toEqual([]);
    await quiet();
    await expectOneVisualAction(w, line);
    expect(w.answers()).toHaveLength(1);
  });

  it('is not run again when the line drops while the action is still running', async () => {
    const w = await world();
    const release = w.holdAction();
    const { line, sent, first } = await sendAndLoseReceipt(w, () => w.actions.length === 1);
    line.lose();
    await expect(sent).resolves.toEqual({ status: 'unconfirmed' });

    const replacement = await w.call();
    await expect(w.send(w.otherView)).resolves.toEqual({ status: 'unconfirmed' });
    expect(replacement.typed()).toEqual([first]);
    release();
    expect((await w.settleFromHistory()).verdicts).toEqual([{ id: MESSAGE_ID, status: 'saved', messageId: w.danRows()[0]!.id }]);
    await quiet();
    await expectOneVisualAction(w, line);
  });
});

describe('a typed Live question about a shared screen, connection lost before dispatch', () => {
  it('is delivered once with the picture Dan saw when the message never arrived and is retried on the same connection', async () => {
    const w = await world();
    const line = await w.call();
    line.loseNextOutbound(TYPED);
    const sent = w.send();
    await until(() => line.dropped.length === 1, 'the lost message');
    w.giveUp();
    await expect(sent).resolves.toEqual({ status: 'unconfirmed' });
    expect(w.danRows()).toEqual([]);

    const retried = await w.send(w.otherView);
    expect(retried).toEqual({ status: 'accepted', messageId: w.danRows()[0]!.id });
    expect(line.typed()).toEqual(line.dropped);
    await until(() => w.answers().length === 1, 'the answer to the question');
    await quiet();
    await expectOneVisualAction(w, line);
  });

  it('reads nothing and acts once when that retry comes after the view expired', async () => {
    const w = await world();
    const line = await w.call();
    line.loseNextOutbound(TYPED);
    const sent = w.send();
    await until(() => line.dropped.length === 1, 'the lost message');
    w.giveUp();
    await expect(sent).resolves.toEqual({ status: 'unconfirmed' });

    w.age.ms = 61_000;
    await expect(w.send(w.otherView)).resolves.toMatchObject({ status: 'accepted' });
    await until(() => w.answers().length === 1, 'the answer to the question');
    await quiet();
    expectOneUpload(w, line);
    expect(w.captions).toEqual([]);
    expect(w.actions).toHaveLength(1);
    expect(w.actions[0]).toContain(UNAVAILABLE_DESCRIPTION);
    expect(w.store.pictures.map(picture => picture.context.visualReason)).toEqual(['frame_unavailable']);
  });

  it('is marked never handed to Jarvis when the line closes before the save finishes, and a retry runs nothing', async () => {
    const w = await world();
    const release = w.store.holdSave();
    const line = await w.call();
    const sent = w.send();
    await until(() => w.store.saving.length === 1, 'the save in flight');
    line.lose();
    await expect(sent).resolves.toEqual({ status: 'unconfirmed' });
    await w.hostEnded();
    release();
    await until(() => w.store.marked.length === 1, 'the undispatched mark');
    expect(w.store.marked).toEqual([w.danRows()[0]!.id]);

    // The renderer's own press keeper: the same untouched draft keeps its id, and History names it as never handed over.
    const keeper = voiceKeeper();
    keeper.keep({ id: MESSAGE_ID, text: QUESTION, owner: ownerId, sessionId: w.danRows()[0]!.sessionId, edits: 0, box: 0, chat: 0, live: true });
    expect(keeper.claim({ owner: ownerId, text: QUESTION, edits: 0 })).toEqual({ id: MESSAGE_ID, retry: true });

    const replacement = await w.call();
    await expect(w.send(w.otherView)).resolves.toEqual({ status: 'unconfirmed' });
    expect(replacement.receipts()).toMatchObject([{ status: 'rejected', reason: 'conflict' }]);
    expect(keeper.proven(await w.history(), ownerId)).toMatchObject([{ id: MESSAGE_ID, dispatch: 'undispatched' }]);
    await quiet();
    expectOneUpload(w, line);
    expect(w.captions).toEqual([]);
    expect(w.actions).toEqual([]);
    expect(w.answers()).toEqual([]);
  });
});

/** Dan sends a question and at once another about what he sees then, whose upload meets the frame rate limit. */
async function askTwice(w: World) {
  const line = await w.call();
  await expect(w.send()).resolves.toMatchObject({ status: 'accepted' });
  const idle = w.device.pending();
  const second = w.ask(SECOND_ID, SECOND_QUESTION, w.otherView);
  // Two more timers: the upload window and the wait the host asked for.
  await until(() => w.uploads.length === 2 && w.device.pending() === idle + 2, 'the wait for the frame rate limit');
  expect(w.uploads[1]).toMatchObject({ status: 429, answer: { code: 'frame_rate_limited', retryAfterMs: 3_000, turnId: SECOND_ID } });
  return { line, second };
}

describe('two typed Live questions about a shared screen in quick succession', () => {
  it('waits out the frame rate limit and gives each its own picture once, while the first is still being acted on', async () => {
    const w = await world();
    const release = w.holdAction();
    const { line, second } = await askTwice(w);
    // Send pressed again during the wait takes no second picture and starts no second upload.
    await expect(w.ask(SECOND_ID, SECOND_QUESTION, w.view)).rejects.toThrow(liveRefusals.pending);
    expect(line.typed()).toHaveLength(1);

    w.waitOutRateLimit();
    const accepted = await second;
    expect(accepted).toEqual({ status: 'accepted', messageId: w.danRows()[1]!.id });
    await until(() => w.captions.length === 2, 'both pictures read');
    release();
    await until(() => w.answers().length === 2, 'both answers');
    await quiet();

    // The second upload is made twice with the same turn id and bytes; the refused one keeps no frame and takes no slot.
    const share = w.shareOf(line);
    expect(w.uploads.map(upload => upload.status)).toEqual([200, 429, 200]);
    expect(w.uploads[2]!.sent).toBe(w.uploads[1]!.sent);
    expect(w.uploads[2]!.body).toEqual({ sessionId: share.jarvisSessionId, turnId: SECOND_ID, mode: 'handle',
      liveShareId: share.shareId, frame: w.otherView.frame });
    expect(w.keptFrames()).toEqual([MESSAGE_ID, SECOND_ID]);
    expect(w.slots).toHaveLength(2);

    const [one, two] = w.danRows();
    const [keptOne, , keptTwo] = w.uploads.map(upload => upload.answer);
    expect(line.typed().map(frame => frame.visual)).toEqual([
      { source: 'screen', turnId: MESSAGE_ID, frameId: keptOne!.frameId, capturedAt: keptOne!.capturedAt },
      { source: 'screen', turnId: SECOND_ID, frameId: keptTwo!.frameId, capturedAt: keptTwo!.capturedAt },
    ]);
    expect(w.captions).toMatchObject([{ turnId: MESSAGE_ID, question: QUESTION }, { turnId: SECOND_ID, question: SECOND_QUESTION }]);
    expect(near(await colourOf(w.captions[0]!.image), VIEW_COLOUR)).toBe(true);
    expect(near(await colourOf(w.captions[1]!.image), OTHER_COLOUR)).toBe(true);
    expect(w.actions.map(action => JSON.parse(action) as Frame)).toMatchObject([
      { messageId: one!.id, text: QUESTION, visualContext: { turnId: MESSAGE_ID, capturedAt: keptOne!.capturedAt, description: DESCRIPTION } },
      { messageId: two!.id, text: SECOND_QUESTION, visualContext: { turnId: SECOND_ID, capturedAt: keptTwo!.capturedAt, description: OTHER_DESCRIPTION } },
    ]);
    expect(w.store.pictures).toMatchObject([
      { messageId: one!.id, context: { visualReason: 'image_accepted' } },
      { messageId: two!.id, context: { visualReason: 'image_accepted' } },
    ]);
  });

  it('uploads nothing more of the second when Dan stops sharing during the wait', async () => {
    const w = await world();
    const { line, second } = await askTwice(w);
    const refused = expect(second).rejects.toThrow(liveRefusals.view);
    void w.transport.share('screen', 'stopped');
    await refused;
    w.waitOutRateLimit();
    await quiet();

    expect(w.uploads).toHaveLength(2);
    expect(w.keptFrames()).toEqual([MESSAGE_ID]);
    expect(line.typed()).toHaveLength(1);
    expect(w.danRows()).toHaveLength(1);
    // Nothing of it left this PC, so it is not in doubt: the draft is simply unsent.
    expect(w.transport.doubtIds(ownerId)).toEqual([]);
  });

  it('drops the waiting picture when the line drops, and the next Send takes one under the new share', async () => {
    const w = await world();
    const { line, second } = await askTwice(w);
    const refused = expect(second).rejects.toThrow(liveRefusals.view);
    line.lose();
    await refused;
    w.waitOutRateLimit();
    await quiet();
    expect(w.uploads).toHaveLength(2);
    expect(w.danRows()).toHaveLength(1);

    const replacement = await w.call();
    await expect(w.ask(SECOND_ID, SECOND_QUESTION, w.otherView)).resolves.toMatchObject({ status: 'accepted' });
    await until(() => w.answers().length === 2, 'both answers');
    await quiet();
    const share = w.shareOf(replacement);
    expect(w.uploads.slice(2)).toMatchObject([{ status: 200, body: { sessionId: share.jarvisSessionId, liveShareId: share.shareId, turnId: SECOND_ID } }]);
    expect(w.keptFrames()).toEqual([MESSAGE_ID, SECOND_ID]);
    expect(w.captions.map(caption => caption.turnId)).toEqual([MESSAGE_ID, SECOND_ID]);
    expect(w.actions).toHaveLength(2);
    expect(w.danRows()).toHaveLength(2);
  });
});
