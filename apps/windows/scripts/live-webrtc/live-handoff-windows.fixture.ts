// Windows Live typed HANDOFF check (v2). Copied by scripts/check-live-webrtc.mjs --handoff into a throwaway export of the backend at fc93067a5 (with
// the typed schemas of contracts 54b3cfb70; 0a535c8b0 still runs it with `--handoff 0a535c8b0`) as src/voice/live-handoff-windows.test.ts, next to the
// unmodified pinned tests and a copy of apps/windows/{electron,shared,scripts/live-webrtc/*}. It never runs from this folder and is not part of any build.
//
// Task: Dan speaks, types ONE correction and carries on aloud in ONE Live call while other work continues, and finds the saved answer in Chat even
// when the call ends before it is spoken. 0a535c8b0 ships the shared fixture of that handoff (src/voice/live-typed-handoff.fixture.json v2, for
// the iPhone and Windows clients). It REPLACES the context-only append of 39b2d4634: an explicit Send is one saved message, one existing Jarvis
// turn on the broker's ask lane, one stored text answer, and at most one `session.commentary.append` of that answer into the SAME live session.
// Speech stays unknown. This file replays the fixture through the REAL Windows handler and adds what the fixture cannot say. It reuses
// live-typed-path.mjs and live-webrtc-support.ts and repeats none of live-typed-windows.fixture.ts (which runs first, unmodified).
//
// REAL: the pinned host module `createLiveTypedInput` and its pinned tests (unmodified, they also prove the backend/contracts pair), the pinned
// broker `createLiveTransport` (unmodified), the Windows main-process transport `createVoiceTransport` with its wire module (unmodified, over a real
// loopback WebSocket), and the pinned contracts' strict schemas for every typed frame. With Chromium (not with --offline): peers in a hidden
// offscreen Electron window (audio counters, playback levels) and the device handler of the page.
// SIMULATED, and labelled where it is used: the relay behind the socket (sign-in, one host module per socket, a save that finishes when the test
// says so), History and its rows (including the `clientMessageId` on a row, a PENDING shared-storage receipt that no store provides today), the
// store of the answer, Foundry (its sideband, its acknowledgements, the provider's speech), the answer of a Jarvis turn, every frame marked
// "injected", the grant the host stamps (at fc93067a5 `ready` carries it, so the device is handed it by the same step that hands it the epoch; at
// 0a535c8b0 it is the rig's), the host's re-announcement of the epoch to a new socket, and the classification of what the device did with a frame
// (inferred from what the composer and the transport show).
//
// Three kinds of evidence stay apart, and no frame is ever promoted from one to another: STORAGE (the saved message and the stored answer, in
// History), INJECTION (the host's `handoff`: Foundry accepted the spoken append of the stored ANSWER, never the correction text) and HEARING
// (nothing: no provider signal says anything was spoken or heard, so `speech` is `unknown` at most). `typedReachedLive` is set from none of them.
// PROTOTYPE of something no host does today: `createLiveVoiceHost` / `createTypedComposer` (live-typed-path.mjs) bind the authenticated Voice
// socket to one Live call and mirror the draft rules of the React hook, with a stricter History rule. The composer is a mirror of usePreviewChat.ts.
//
// Without Chromium (`--offline`, LIVE_WEBRTC_CHROMIUM=0): only the scripted replay and the device adapter checks run (no broker, no peers), among them the
// device's receipt of a stopped motion and its parity with createMotionLedger (shared/live-wire.mjs, which main applies). The trial block and the broker block
// need the hidden Electron host and are skipped; they were ported to v2 and NOT RUN.
//
// 63fc90258 and later (--trial): the same run also exercises one explicit Live trial through the shared Voice controls (`createLiveTrialControls`)
// against the pinned broker's real trial ports and the strict loopback Foundry service. Those tests are skipped at the earlier pins.
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { voiceInputTextReadySchema, voiceInputTextReceiptSchema, voiceInputTextSchema, voiceReplyUnavailableSchema } from '@jarvis/contracts';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import { createLiveTypedAnswer, createLiveTypedInput, type LiveTypedAnswer, type LiveTypedAnswerRequest, type LiveTypedInput, type LiveTypedStoredReply } from './live-typed-input.js';
import { PROPOSED_LIVE_BOUNDS, type LiveContextOutcome } from './live-webrtc.js';
import type { FakeFoundryService } from './live-foundry-fake.testkit.js';
import type { LiveFoundryTrialPorts } from './live-foundry-trial.js';
import { checkAfterEach, deviceSource, deviceView, eventually, handshakeFixture, loadLiveDevice, newDeviceLog, pause, readyCarriesGrant, rig, settle, SIDEBAND_TYPES, socketsOf, startHost, trial, TRIAL_INPUT, ZERO, type Frame, type Host, type RigOptions } from './live-webrtc-support.js';
// @ts-expect-error The Windows modules are plain ESM JavaScript.
import { createLiveTrialControls, createLiveVoiceHost, createTypedComposer } from '../../../windows/scripts/live-webrtc/live-typed-path.mjs';
// @ts-expect-error The Windows modules are plain ESM JavaScript.
import { inputTextReadyType, lateReceiptType, receiptType, refusals, rejectionText, replyUnavailableNotice, replyUnavailableType } from '../../../windows/shared/voice-text-wire.mjs';
// @ts-expect-error The Windows modules are plain ESM JavaScript.
import { createMotionLedger } from '../../../windows/shared/live-wire.mjs';

const TEST_MS = 90_000;
const TOKEN = 'aaa.bbb.ccc';
const CHROMIUM = process.env.LIVE_WEBRTC_CHROMIUM !== '0';
const evidence: Record<string, unknown> = {};
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const ID = (suffix: string) => `5b0e7a11-3c2d-4f10-9a01-6d2c8b1e${suffix}`;
// 0a535c8b0 sends the answer as `session.commentary.append` only; any other sideband type would be an invented provider command.
const ALLOWED = new Set([...SIDEBAND_TYPES, 'session.commentary.append']);

interface Binding { jarvisSessionId: string; grantId: string; epoch: number }
interface Authority extends Binding { live: boolean }
type Rig = ReturnType<typeof rig>;
type Op = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

let peers: Host;
const cleanups: Array<() => Promise<void> | void> = [];

beforeAll(async () => { if (CHROMIUM) peers = await startHost(); }, 90_000);
afterAll(async () => {
  console.log(`LIVE_HANDOFF_EVIDENCE ${JSON.stringify(evidence, null, 1)}`);
  await peers?.stop();
}, 45_000);
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  if (CHROMIUM) await checkAfterEach(peers, ALLOWED);
}, 30_000);

// What the Windows device knows about the Live call: session and epoch from the broker snapshot, the grant from the host that minted it (the rig's grant).
const authorityOf = (r: Rig, grantId = r.grantId) => (): Authority => {
  const snapshot = r.transport.snapshot();
  return { jarvisSessionId: snapshot.jarvisSessionId, grantId, epoch: snapshot.epoch ?? 0, live: !snapshot.revoked && snapshot.epoch !== undefined && snapshot.phase !== 'ended' };
};

// Every frame on the typed socket, in either direction, is checked against the strict @jarvis/contracts schemas of 54b3cfb70, which know
// microphoneSuspended and acceptsMicrophoneSuspended. Any other extra key fails, so there is no new client payload key and no wire for the grant.
const SCHEMAS = { ready: voiceInputTextReadySchema, receipt: voiceInputTextReceiptSchema, reply: voiceReplyUnavailableSchema, windows: voiceInputTextSchema };
type WireKind = keyof typeof SCHEMAS;
const wireKindOf = (frame: Frame): WireKind => (frame.type === inputTextReadyType ? 'ready' : frame.type === receiptType ? 'receipt' : frame.type === replyUnavailableType ? 'reply' : 'windows');
function wireProblem(kind: WireKind, frame: Frame): string | undefined {
  return SCHEMAS[kind].safeParse(frame).success ? undefined : `not on the contract: ${JSON.stringify(frame)}`;
}

// ---------------------------------------------------------------------------------------------------------------------------------------
// The Windows world. SIMULATED relay: a loopback WebSocket server that checks the sign-in and the Windows scope, builds ONE pinned host module
// per accepted socket (`createLiveTypedInput`, scope windows) and keeps a History of saved messages. A save finishes only when the test says so.
// The relay has no Realtime path, so it cannot open a second conversation: what is proved is that the real Windows layer put one socket on the
// Live call, wrote nothing but `jarvis.voice.input_text` on it, and never wrote session, epoch or grant on the wire.
// With a `broker` the host module's hand-off and speech go to the REAL pinned broker; without one they are scripted ports.
// ---------------------------------------------------------------------------------------------------------------------------------------
interface HostSpec { mode?: 'answered' | 'unsupported'; acceptsMicrophoneSuspended?: boolean; busy?: 'unless_capture_suspended' }
interface Conn { id: number; socket: WebSocket; host?: LiveTypedInput; held: boolean; closed: boolean }
// SIMULATED History. `clientMessageId` on a row is the PENDING shared-storage receipt: no History row has it today (`rows: 'plain'` is the real shape).
interface HistoryRow { role: 'user' | 'assistant'; text: string; at: number; messageId: string; clientMessageId?: string; replyTo?: string }
interface WorldOptions { epoch?: number; broker?: Rig; receiptWait?: number; via?: (voice: any) => any; rows?: 'correlated' | 'plain' } // eslint-disable-line @typescript-eslint/no-explicit-any

async function createWorld(spec: HostSpec = {}, options: WorldOptions = {}) {
  const mode = spec.mode ?? 'answered';
  const broker = options.broker;
  const state = {
    epoch: options.epoch ?? 1, live: true, moduleEpoch: undefined as number | undefined, grantId: 'grant-1', busy: false, link: 'up' as 'up' | 'down', lose: false,
    saves: 0, stores: 0, eventIds: 0, nextId: '', speak: 'sent' as LiveContextOutcome, storeFails: false, receiving: undefined as string | undefined,
    rows: options.rows ?? 'correlated', historyPage: 'available' as 'available' | 'missing',
  };
  const log = {
    clientSent: [] as Frame[],
    persisted: [] as string[],
    persistedContext: [] as unknown[],
    stored: [] as Array<{ text: string; messageId: string; answerKey: string; epoch: number; grantId: string }>,
    spoken: [] as Array<{ text: string; eventId: string }>,
    asked: [] as Array<{ text: string; messageId: string; epoch: number; clientMessageId: string; grantId: string }>,
    toClient: [] as Frame[],
    toClientEpochs: [] as Array<number | null>,
    toClientGrants: [] as Array<string | null>,
  };
  const history: HistoryRow[] = [];
  const saves: Array<() => void> = [];
  const asks: Array<(answer: LiveTypedAnswer) => void> = [];
  const events: Frame[] = [];
  const noReply: string[] = [];
  const problems: string[] = [];
  const seen = new Set<string>();
  const sends: Array<Promise<unknown>> = [];
  const abort = new AbortController();
  const connections: Conn[] = [];
  let current: Conn | undefined;
  let cursor = 0;

  const authority = (): Authority => (broker ? authorityOf(broker)() : { jarvisSessionId: 'js-1', grantId: state.grantId, epoch: state.epoch, live: state.live });
  // The epoch the host module answers into: the broker's live one, or the one the last scripted `ready` named.
  const liveEpoch = (): number | undefined => {
    if (!broker) return state.moduleEpoch;
    const snapshot = broker.transport.snapshot();
    return snapshot.phase === 'live' || snapshot.phase === 'degraded' ? snapshot.epoch : undefined;
  };
  // The grant of the call that owns that epoch. SIMULATED host wiring: the broker's snapshot says it, and at fc93067a5 `ready` carries it to the device too.
  const liveGrant = (): string | undefined => (liveEpoch() === undefined ? undefined : broker ? authority().grantId : state.grantId);
  // What the composer reads as History: the rows as the relay stores them, or no page at all.
  const page = (): HistoryRow[] | undefined => (state.historyPage === 'missing'
    ? undefined
    : history.map(({ clientMessageId, ...row }) => (state.rows === 'correlated' && clientMessageId ? { ...row, clientMessageId } : row)));

  const server = new WebSocketServer({ host: '127.0.0.1', port: 0, handleProtocols: protocols => (protocols.has('jarvis.voice.v2') ? 'jarvis.voice.v2' : false) });
  await new Promise<void>(resolve => server.once('listening', resolve));
  const port = (server.address() as AddressInfo).port;
  const write = (conn: Conn, frame: Frame) => { if (conn.socket.readyState === WebSocket.OPEN) conn.socket.send(JSON.stringify(frame)); };

  const deliver = (conn: Conn) => (frame: Readonly<Record<string, unknown>>, bound: { jarvisSessionId: string; epoch?: number; grantId?: string }) => {
    if (conn !== current || state.link !== 'up') return;
    log.toClient.push(clone(frame as Frame));
    log.toClientEpochs.push(bound.epoch ?? null);
    log.toClientGrants.push(bound.grantId ?? null);
    if (bound.jarvisSessionId !== 'js-1') problems.push(`host frame stamped for ${bound.jarvisSessionId}`);
    const bad = wireProblem(wireKindOf(frame as Frame), frame as Frame);
    if (bad) problems.push(`host frame: ${bad}`);
    if (frame.type === receiptType) seen.add(String(frame.clientMessageId));
    write(conn, frame as Frame);
  };

  const answerFromBroker = broker
    ? createLiveTypedAnswer({ askJarvis: run => broker.transport.askJarvis(run), signal: abort.signal, isCurrent: () => true })
    : undefined;
  const build = (conn: Conn): LiveTypedInput => createLiveTypedInput({
    scope: 'windows',
    jarvisSessionId: 'js-1',
    // The pinned port gives the turn's text, not its client id: the relay remembers the id of the frame it just handed over.
    persist: turn => {
      log.persisted.push(turn.text);
      log.persistedContext.push(clone(turn.context));
      const clientMessageId = state.receiving;
      return new Promise(resolve => {
        saves.push(() => {
          const messageId = `message-${++state.saves}`;
          history.push({ role: 'user', text: turn.text, at: Date.now(), messageId, ...(clientMessageId ? { clientMessageId } : {}) });
          resolve({ messageId });
        });
      });
    },
    send: deliver(conn),
    close: () => undefined,
    busy: spec.busy === 'unless_capture_suspended' ? (hint: { captureSuspended?: boolean }) => state.busy || !hint.captureSuspended : () => state.busy,
    ...(spec.acceptsMicrophoneSuspended ? { acceptsMicrophoneSuspended: true } : {}),
    ...(mode === 'answered'
      ? {
        answered: {
          epoch: liveEpoch,
          grantId: liveGrant,
          newEventId: () => `say-${++state.eventIds}`,
          // What answeredFromTransport does at the transport: a turn accepted in another call is not started in this one.
          run: (request: LiveTypedAnswerRequest, onDispatched: () => void): Promise<LiveTypedAnswer> => {
            if (liveEpoch() !== request.epoch || liveGrant() !== request.grantId) return Promise.resolve<LiveTypedAnswer>({ status: 'abandoned' });
            log.asked.push({ text: request.text, messageId: request.messageId, epoch: request.epoch, clientMessageId: request.clientMessageId, grantId: request.grantId });
            if (answerFromBroker) return answerFromBroker(request, onDispatched);
            onDispatched();
            return new Promise<LiveTypedAnswer>(resolve => { asks.push(resolve); });
          },
          // SIMULATED store: the answer lands in the conversation as an assistant row. A rejection means it is neither stored nor voiced.
          store: (reply: LiveTypedStoredReply) => {
            if (state.storeFails) return Promise.reject(new Error('conversation store'));
            log.stored.push({ text: reply.text, messageId: reply.messageId, answerKey: reply.answerKey, epoch: reply.epoch, grantId: reply.grantId });
            const messageId = `reply-${++state.stores}`;
            history.push({ role: 'assistant', text: reply.text, at: Date.now(), messageId, replyTo: reply.messageId });
            return Promise.resolve({ messageId });
          },
          speak: (text: string, eventId: string): LiveContextOutcome => {
            const outcome = broker ? broker.transport.appendSpoken(text, eventId) : state.speak;
            if (outcome === 'sent' || outcome === 'queued') log.spoken.push({ text, eventId });
            return outcome;
          },
        },
      }
      : {}),
  } as Parameters<typeof createLiveTypedInput>[0]);

  // The broker's lifecycle (ready, ended, Foundry's context answers) goes to the module that is current when it happens. SIMULATED host wiring.
  const feed = () => {
    if (!broker) return;
    for (; cursor < broker.lifecycle.length; cursor += 1) {
      const event = broker.lifecycle[cursor]!;
      if (current?.host && (event.kind === 'ready' || event.kind === 'ended' || event.kind === 'context')) current.host.lifecycle(event);
    }
  };
  const activate = (conn: Conn) => {
    feed();
    conn.host = build(conn);
    conn.held = false;
    current = conn;
    write(conn, { type: 'jarvis.session.ready', sessionId: `voice-${conn.id}` });
    // SIMULATED: the broker announces an epoch once; a host that binds /voice to a Live call must tell every new socket which epoch is live.
    const epoch = broker ? liveEpoch() : undefined;
    if (epoch !== undefined && mode !== 'unsupported') conn.host.lifecycle({ kind: 'ready', epoch, video: false });
  };
  const onFrame = (conn: Conn, raw: unknown) => {
    let frame: Frame;
    try { frame = JSON.parse(String(raw)) as Frame; } catch { problems.push('a frame that is not JSON'); return; }
    log.clientSent.push(frame);
    if (frame.type !== 'jarvis.voice.input_text') { problems.push(`unexpected frame ${String(frame.type)}`); return; }
    if (Object.keys(frame).sort().join() !== 'clientMessageId,text,type') problems.push(`typed frame keys ${Object.keys(frame).join()}`);
    const bad = wireProblem('windows', frame);
    if (bad) problems.push(`client frame: ${bad}`);
    // A frame lost on the way was written by the device and never reached the module.
    if (state.lose) { state.lose = false; return; }
    if (conn !== current || state.link !== 'up') return;
    receive(conn.host!, frame);
  };
  // The port `persist` has no client id, so the relay remembers the id of the frame it is handing over (receive calls persist synchronously).
  const receive = (target: LiveTypedInput, frame: Frame) => {
    state.receiving = String(frame.clientMessageId);
    try { target.receive(frame); } finally { state.receiving = undefined; }
  };
  server.on('connection', (socket, request) => {
    const conn: Conn = { id: connections.length + 1, socket, held: false, closed: false };
    connections.push(conn);
    if (socket.protocol !== 'jarvis.voice.v2' || !String(request.headers['sec-websocket-protocol'] ?? '').includes(`jarvis.auth.${TOKEN}`)) { problems.push('sub-protocol or sign-in'); socket.close(1008); return; }
    if (request.headers['x-jarvis-voice-scope'] !== 'windows' || request.url !== '/voice') { problems.push('scope header or path'); socket.close(1008); return; }
    socket.on('close', () => { if (!conn.closed) { conn.closed = true; conn.host?.closeSocket(); } });
    socket.on('message', raw => onFrame(conn, raw));
    // While the link is down the dial of the Windows transport is held: no module is built and nothing is sent until the test reconnects.
    if (state.link === 'down') { conn.held = true; return; }
    activate(conn);
  });

  const voice = createLiveVoiceHost({
    owner: async () => ({ token: TOKEN }),
    authority,
    receiptWait: options.receiptWait ?? 5000,
    connect: (url: string, protocols: string[], headers: Record<string, string>) => {
      // The transport insists on https and turns it into wss; only the host is swapped for the loopback relay, the path and sub-protocols stay.
      const target = new URL(url);
      target.protocol = 'ws:';
      target.host = `127.0.0.1:${port}`;
      return new WebSocket(target.href, protocols, { headers });
    },
  });
  voice.subscribe((event: Frame) => {
    const { binding: _binding, ...rest } = event;
    events.push(clone(rest));
    if (event.type === replyUnavailableType) noReply.push(String(event.messageId));
  });
  // `via` puts the shared Voice controls between the draft and the call; without it the composer talks to the call directly.
  const composer = createTypedComposer({ host: options.via ? options.via(voice) : voice, history: page, newId: () => state.nextId });
  cleanups.push(async () => {
    abort.abort();
    voice.endCall('test over');
    for (const conn of connections) conn.socket.terminate();
    await Promise.allSettled(sends);
    await new Promise<void>(resolve => server.close(() => resolve()));
  });

  const version = () => JSON.stringify(composer.state());
  const lastRejection = () => {
    const frame = [...log.toClient].reverse().find(entry => entry.type === receiptType && entry.status === 'rejected');
    return frame ? { clientMessageId: frame.clientMessageId as string, reason: frame.reason as string } : undefined;
  };
  // What Dan sees of his draft. `lastRejection` is shown only while the composer's own error is that rejection.
  const view = () => {
    const now = composer.state();
    const rejection = lastRejection();
    return {
      ready: voice.state()?.text === true,
      phase: now.held ? 'uncertain' : now.sendState === 'sending' ? 'sending' : 'editing',
      composer: now.draft as string,
      error: now.error as string,
      saved: (now.persisted as Array<{ messageId?: string; text: string }>).map(item => ({ messageId: item.messageId, text: item.text })),
      ...(rejection && now.error === rejectionText(rejection.reason) ? { lastRejection: rejection } : {}),
    };
  };

  const waitReady = async () => {
    await eventually(() => voice.state()?.ready === true, 'jarvis.session.ready', 8000);
    if (broker && mode !== 'unsupported') await eventually(() => voice.state()?.text === true, 'input_text.ready', 8000);
  };
  const open = async () => {
    const known = authority();
    await voice.openCall({ jarvisSessionId: known.jarvisSessionId, grantId: known.grantId, epoch: known.epoch });
    await waitReady();
  };

  const run = async (op: Op): Promise<unknown> => {
    let result: unknown;
    const host = () => current!.host!;
    if (op.host === 'ready') {
      state.epoch = op.epoch;
      state.live = true;
      state.moduleEpoch = op.epoch;
      // SIMULATED: the host decides which grant is live. At fc93067a5 the broker's `ready` carries it and the device binds it with the epoch; the typed
      // socket still carries none (the typed host stamps it), so this scripted ready is the only place the Windows client learns it.
      if (typeof op.grantId === 'string') state.grantId = op.grantId;
      host().lifecycle({ kind: 'ready', epoch: op.epoch, video: false });
      await eventually(() => voice.binding()?.epoch === op.epoch && voice.binding()?.grantId === authority().grantId && voice.state()?.text === true, `the Windows client to take ready for epoch ${op.epoch}`, 8000);
    } else if (op.host === 'epoch_ended') {
      const epoch = state.moduleEpoch ?? 0;
      state.live = false;
      state.moduleEpoch = undefined;
      host().lifecycle({ kind: 'ended', epoch, reason: 'peer_lost', reconnectable: true, closeSent: false, unfinishedCallIds: [], retainedCallIds: [] });
    } else if (op.host === 'lifecycle') {
      host().lifecycle(op.event);
    } else if (op.host === 'receive') {
      // SIMULATED: a frame that reaches the module directly. Its receipt still goes out over the real socket.
      if (op.invalid !== true) { const bad = wireProblem('windows', op.frame); if (bad) problems.push(`frame to the host: ${bad}`); }
      receive(host(), op.frame);
    } else if (op.client === 'type') {
      composer.edit(op.text);
    } else if (op.client === 'send') {
      // The Windows client has no capture state: `op.capture` is ignored, and no frame ever carries microphoneSuspended.
      state.nextId = op.id;
      const before = log.clientSent.length;
      let settled = false;
      const sending = Promise.resolve(composer.send()).then(outcome => { settled = true; return outcome; });
      sends.push(sending);
      await eventually(() => log.clientSent.length > before || settled, 'the Windows client to send or refuse', 8000);
      if (log.clientSent.length > before) result = 'sent';
      else { await sending; result = composer.state().error === refusals.unknown ? 'uncertain' : 'refused'; }
    } else if (op.client === 'receive') {
      // SIMULATED: frames injected onto the live socket. What the device did is inferred from the composer and the transport events.
      const outcomes: string[] = [];
      for (const frame of op.frames as Frame[]) {
        const eventsBefore = events.length;
        const versionBefore = version();
        const known = frame.type === receiptType && seen.has(String(frame.clientMessageId));
        write(current!, frame);
        await pause(50);
        if (frame.type !== receiptType) {
          outcomes.push('ignored');
          if (events.length !== eventsBefore) problems.push(`a ${String(frame.type)} frame reached the renderer`);
          continue;
        }
        seen.add(String(frame.clientMessageId));
        outcomes.push(version() !== versionBefore ? 'applied' : known ? 'duplicate' : 'stale');
      }
      result = outcomes;
    } else if (op.client === 'reconcile') {
      result = composer.reconcileResult();
    } else if (op.client === 'confirm_not_saved') {
      result = composer.confirmNotSaved();
    } else if (op.world === 'persist') {
      await eventually(() => saves.length > 0, 'a save in flight', 3000);
      saves.shift()!();
    } else if (op.world === 'busy') {
      state.busy = op.value as boolean;
    } else if (op.world === 'link') {
      if (op.state !== 'down') throw new Error(`unknown link state ${String(op.state)}`);
      const conn = current!;
      conn.host?.closeSocket();
      conn.closed = true;
      state.link = 'down';
      conn.socket.terminate();
    } else if (op.world === 'reconnect') {
      // The real transport dials again on its own backoff (about a second); that dial is the one released here.
      await eventually(() => connections.some(conn => conn.held), 'the Windows transport to dial again', 15_000);
      const conn = [...connections].reverse().find(entry => entry.held)!;
      state.link = 'up';
      activate(conn);
      await eventually(() => voice.state()?.ready === true, 'jarvis.session.ready on the new socket', 8000);
    } else if (op.world === 'lose_next_frame') {
      state.lose = true;
    } else if (op.world === 'answer') {
      await eventually(() => asks.length > 0, 'a Jarvis turn in flight', 3000);
      const answer = clone(op.result) as { status: string; text?: string; textLength?: number };
      asks.shift()!((answer.textLength !== undefined ? { status: 'text', text: 'x'.repeat(answer.textLength) } : answer) as LiveTypedAnswer);
    } else if (op.world === 'ack') {
      // The provider's acknowledgement of the spoken commentary. SIMULATED.
      host().lifecycle({ kind: 'context', epoch: op.epoch ?? state.moduleEpoch ?? state.epoch, channel: 'spoken', eventId: op.eventId, status: op.status });
    } else if (op.world === 'speak') {
      state.speak = op.outcome as LiveContextOutcome;
    } else if (op.world === 'store_fails') {
      state.storeFails = op.value === true;
    } else if (op.world === 'grant') {
      // SIMULATED: the host mints another grant for the same call. The socket and the handshake are unchanged.
      state.grantId = String(op.grantId);
    } else {
      throw new Error(`unknown op ${JSON.stringify(op)}`);
    }
    await pause(20);
    return result;
  };

  return {
    composer, voice, log, history, events, noReply, problems, seen, connections, state, run, view, version, open, waitReady, feed,
    host: () => current!.host!,
    inject: (frame: Frame) => write(current!, frame),
  };
}
type World = Awaited<ReturnType<typeof createWorld>>;

// ---------------------------------------------------------------------------------------------------------------------------------------
// The fixture interpreter. Same ops, same expectation keys and same invariants as the pinned replay in live-typed-input.test.ts; the Windows
// client differs in three named places (WINDOWS_DIFFERENCES), each with the reason, and nowhere else.
// ---------------------------------------------------------------------------------------------------------------------------------------
interface Step { name: string; scopes?: string[]; do: Op | Op[]; expect: Record<string, any> } // eslint-disable-line @typescript-eslint/no-explicit-any
interface Fixture {
  ids: Record<string, string>;
  steps: Step[];
  sequences: Array<{ name: string; host?: HostSpec; steps: Step[] }>;
  unsupported: { lifecycle: Op; frame: Frame; expect: Record<string, any> }; // eslint-disable-line @typescript-eslint/no-explicit-any
}
const fixture = JSON.parse(readFileSync(new URL('./live-typed-handoff.fixture.json', import.meta.url), 'utf8')) as Fixture;

const EXPECT_KEYS = new Set(['result', 'clientSent', 'persisted', 'persistedContext', 'toClient', 'toClientEpochs', 'toClientGrants', 'delivered', 'stored', 'spoken', 'asked', 'savedTurns', 'host', 'draft']);
const byId = (turns: ReadonlyArray<{ clientMessageId: string }>) => Object.fromEntries(turns.map(turn => [turn.clientMessageId, turn]));
const LOG_KEYS = ['clientSent', 'persisted', 'persistedContext', 'toClient', 'toClientEpochs', 'toClientGrants', 'stored', 'spoken'] as const;

interface Difference { why: string; ops?: Op[]; expect: Record<string, any>; after?: (world: World) => Promise<void> } // eslint-disable-line @typescript-eslint/no-explicit-any
const WINDOWS_DIFFERENCES: Record<string, Difference> = {
  // The Windows device refuses a typed send under an epoch the host has ended, before it writes anything. The iPhone client sends it and the
  // host answers not_ready; on Windows that host answer is unreachable, which the follow-up proves with a simulated direct frame.
  '14': {
    why: 'Windows refuses to type into an ended epoch on the device (refusals.changed), so no frame is written and the host never says not_ready to this client.',
    expect: { result: 'refused', clientSent: [], persisted: [], toClient: [], toClientEpochs: [], draft: { phase: 'editing', composer: 'Make it for two people.', error: refusals.changed } },
    after: async world => {
      const before = world.version();
      const mark = world.log.toClient.length;
      await world.run({ host: 'receive', frame: { type: 'jarvis.voice.input_text', clientMessageId: ID('0004'), text: 'Make it for two people.' } });
      await holds(() => expect(world.log.toClient.slice(mark)).toEqual([{ type: receiptType, clientMessageId: ID('0004'), status: 'rejected', reason: 'not_ready' }]));
      expect(world.log.toClientEpochs.at(-1)).toBe(1);
      await pause(60);
      // SIMULATED host frame: the real Windows transport drops a receipt for an id it never sent, so the draft and its error are unchanged.
      expect(world.version()).toBe(before);
      expect('lastRejection' in world.view()).toBe(false);
    },
  },
  // microphoneSuspended exists only where the device has positive evidence that capture is suspended. The Windows typed path has no capture
  // state, so it never claims it: the host that advertised the capability still answers busy.
  c2: {
    why: 'Windows never sets microphoneSuspended (no capture-suspended evidence in the typed path), so the frame is plain and a host that wants the claim answers busy.',
    expect: {
      result: 'sent',
      clientSent: [{ type: 'jarvis.voice.input_text', clientMessageId: ID('0201'), text: 'Stop the booking.' }],
      persisted: [],
      toClient: [{ type: receiptType, clientMessageId: ID('0201'), status: 'rejected', reason: 'busy' }],
      toClientEpochs: [1],
      draft: { phase: 'editing', composer: 'Stop the booking.', lastRejection: { clientMessageId: ID('0201'), reason: 'busy' } },
    },
  },
  c3: {
    why: 'Nothing was saved in c2 on Windows, so there is no save to finish, no Jarvis turn to ask, no answer to store and nothing to say.',
    ops: [],
    expect: { persisted: [], toClient: [], asked: [], stored: [], spoken: [] },
  },
};

// Re-runs an assertion block for a bounded time: the device and the host talk over a real socket.
async function holds(check: () => void, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  for (;;) {
    try { check(); return; } catch (error) {
      if (Date.now() > end) throw error;
      await pause(25);
    }
  }
}

async function replay(world: World, step: Step) {
  const key = step.name.split(' ')[0]!;
  const difference = WINDOWS_DIFFERENCES[key];
  const ops = difference?.ops ?? (Array.isArray(step.do) ? step.do : [step.do]);
  const before = Object.fromEntries(Object.entries(world.log).map(([name, list]) => [name, list.length])) as Record<keyof World['log'], number>;
  const versionBefore = world.version();
  const seenBefore = new Set(world.seen);
  let result: unknown;
  for (const op of ops) {
    const outcome = await world.run(op);
    if ('client' in op) result = outcome;
  }
  const want = difference?.expect ?? step.expect;
  const since = <K extends keyof World['log']>(name: K) => world.log[name].slice(before[name]);
  const verify = () => {
    for (const name of Object.keys(want)) expect(EXPECT_KEYS.has(name), `${step.name}: unknown expectation ${name}`).toBe(true);
    if ('result' in want) expect(result, `${step.name}: result`).toEqual(want.result);
    for (const name of LOG_KEYS) if (name in want) expect(since(name), `${step.name}: ${name}`).toEqual(want[name]);
    // A frame is stamped with the grant of its call unless the step says otherwise, so a step that forgets the grant cannot hide a wrong one.
    if (!('toClientGrants' in want)) for (const grant of since('toClientGrants')) expect(grant, `${step.name}: grant of a frame to the client`).toBe('grant-1');
    if ('delivered' in want) {
      // INFERRED from the composer: a receipt or reply.unavailable that changed the draft state was applied (a13 also proves the reply through `unanswered`);
      // a receipt for an id already answered is a duplicate; any other is stale.
      const changed = world.version() !== versionBefore;
      const delivered = since('toClient').map(frame => (frame.type === receiptType ? (changed ? 'applied' : seenBefore.has(String(frame.clientMessageId)) ? 'duplicate' : 'stale') : frame.type === replyUnavailableType ? (changed ? 'applied' : 'stale') : 'ready'));
      expect(delivered, `${step.name}: delivered`).toEqual(want.delivered);
    }
    if ('asked' in want) expect(since('asked').map(({ text, messageId, epoch }) => ({ text, messageId, epoch })), `${step.name}: asked`).toEqual(want.asked);
    const snapshot = world.host().snapshot();
    if ('savedTurns' in want) expect(world.host().savedTurns().map(turn => turn.text), `${step.name}: savedTurns`).toEqual(want.savedTurns);
    if ('host' in want) {
      const wanted = want.host as { turns?: Array<{ clientMessageId: string }> };
      expect({ ...snapshot, turns: byId(snapshot.turns) }, `${step.name}: host`).toMatchObject({ ...wanted, ...(wanted.turns ? { turns: byId(wanted.turns) } : {}) });
    }
    if ('draft' in want) {
      // `unanswered` is the iPhone composer's list of "No reply received" messages. On Windows the same fact is the page event for reply.unavailable (the composer
      // mirror has no notice of its own), so it is read from the events the real transport delivered, not from the draft.
      const { unanswered, ...draft } = want.draft as { unanswered?: string[] } & Record<string, unknown>;
      if (unanswered) expect(world.noReply, `${step.name}: unanswered`).toEqual(unanswered);
      expect(world.view(), `${step.name}: draft`).toMatchObject(draft);
    }
  };
  await holds(verify);
  // Nothing more arrives after the step: a late extra frame, receipt or save would show here.
  await pause(40);
  verify();
  if (difference?.after) await difference.after(world);

  // Whatever the step says: speech is never more than unknown, one saved turn is one Jarvis turn, one stored answer, one commentary append, and the wire stayed on the contract.
  // Storage, injection and hearing stay three facts: no turn view carries a reached, heard or playback claim, and an acknowledged hand-over needs a stored answer that this host itself wrote.
  for (const turn of world.host().snapshot().turns) {
    const mayHaveReached = turn.handoff === 'queued' || turn.handoff === 'sent' || turn.handoff === 'acknowledged';
    expect(turn.speech, `${step.name}: speech of ${turn.clientMessageId}`).toBe(mayHaveReached ? 'unknown' : 'none');
    expect(turn.handoff === 'none', `${step.name}: ${turn.clientMessageId} handed on without a stored answer`).toBe(turn.reply !== 'stored');
    expect(Object.keys(turn).filter(name => /reach|heard|playback|played|spoken/i.test(name)), `${step.name}: a hearing claim on ${turn.clientMessageId}`).toEqual([]);
    if (turn.handoff === 'acknowledged') expect(world.log.spoken.length, `${step.name}: ${turn.clientMessageId} acknowledged with nothing injected`).toBeGreaterThan(0);
    if (turn.noReplyFrame !== 'none') expect(turn.reply, `${step.name}: a no-reply frame for ${turn.clientMessageId}`).toBe('no_reply');
  }
  for (const name of ['asked', 'stored'] as const) {
    const ids = world.log[name].map(entry => entry.messageId);
    expect(new Set(ids).size, `${step.name}: a saved turn was ${name} twice`).toBe(ids.length);
  }
  const spokenIds = world.log.spoken.map(entry => entry.eventId);
  expect(new Set(spokenIds).size, `${step.name}: an append was written twice`).toBe(spokenIds.length);
  expect(world.problems, `${step.name}: the wire`).toEqual([]);
}

// The fixture's own steps end in a late receipt or a server-reported "no reply" only where the step says so: a13, a real timeout, is the one case, once. A saved
// answer is never a reply notice.
const expectCleanFixtureRun = (world: World, noReply: string[] = []) => {
  expect(world.problems).toEqual([]);
  expect(world.noReply).toEqual(noReply);
  expect(world.events.filter(event => event.type === lateReceiptType)).toEqual([]);
  expect(world.events.filter(event => event.type === replyUnavailableType)).toEqual(noReply.map(messageId => ({ type: replyUnavailableType, messageId, reason: 'timeout' })));
};
const firstReady = (steps: Step[]) => {
  const first = Array.isArray(steps[0]!.do) ? steps[0]!.do[0]! : steps[0]!.do;
  return first.host === 'ready' ? (first.epoch as number) : 1;
};

describe('Windows Live typed handoff through the v2 fixture of the pinned backend (offline, hidden, loopback only)', () => {
  it('names every place the Windows client differs from the fixture and replays every other step unchanged', () => {
    const all = [...fixture.steps, ...fixture.sequences.flatMap(sequence => sequence.steps)];
    const keys = all.map(step => step.name.split(' ')[0]!);
    expect(new Set(keys).size).toBe(keys.length);
    expect(Object.keys(WINDOWS_DIFFERENCES).sort()).toEqual(['14', 'c2', 'c3']);
    for (const [key, difference] of Object.entries(WINDOWS_DIFFERENCES)) {
      const step = all[keys.indexOf(key)]!;
      expect(step, key).toBeDefined();
      expect(difference.why.length, key).toBeGreaterThan(40);
      expect(JSON.stringify(difference.expect), `${key} really differs from the fixture`).not.toBe(JSON.stringify(step.expect));
    }
    // The only step the Windows client skips is the one written for the iPhone's own frame schema.
    expect(fixture.steps.filter(step => step.scopes && !step.scopes.includes('windows')).map(step => step.name.split(' ')[0])).toEqual(['27']);
    expect(fixture.sequences.map(sequence => sequence.name)).toEqual(['binding', 'capture', 'capture_not_advertised', 'answered', 'grant']);
    evidence.differences = Object.fromEntries(Object.entries(WINDOWS_DIFFERENCES).map(([key, difference]) => [key, difference.why]));
  });

  it('walks the main script through the real Windows transport: save before reply, one receipt, a lost link, a lost frame, a rebind and a kept edit', async () => {
    const steps = fixture.steps.filter(step => !step.scopes || step.scopes.includes('windows'));
    const world = await createWorld({}, { epoch: firstReady(steps) });
    await world.open();
    for (const step of steps) await replay(world, step);
    expectCleanFixtureRun(world);
    // One typed socket per link: the first, the redial after step 19 and the redial after step 22. Never a frame under a binding on the wire.
    expect(world.connections).toHaveLength(3);
    expect(JSON.stringify(world.log.clientSent)).not.toMatch(/jarvisSessionId|grantId|epoch|microphoneSuspended/);
    expect(new Set(world.log.clientSent.map(frame => frame.clientMessageId)).size).toBe(world.log.clientSent.length);
    expect(world.voice.binding()).toEqual({ jarvisSessionId: 'js-1', grantId: 'grant-1', epoch: 2 });
    evidence.mainScript = { stepsReplayed: steps.length, sockets: world.connections.length, framesFromWindows: world.log.clientSent.length, saved: world.history.length };
  }, TEST_MS);

  it.each(fixture.sequences.map(sequence => sequence.name))('replays the %s sequence on a fresh Live call', async name => {
    const sequence = fixture.sequences.find(entry => entry.name === name)!;
    const world = await createWorld(sequence.host, { epoch: firstReady(sequence.steps) });
    await world.open();
    for (const step of sequence.steps) await replay(world, step);
    expectCleanFixtureRun(world, name === 'answered' ? ['message-7'] : []);
    if (name === 'capture') {
      // The host advertised acceptsMicrophoneSuspended and the Windows transport took the ready, but the page event carries only what Windows uses,
      // and no frame of this call ever claims a suspended microphone.
      expect(world.events.find(event => event.type === inputTextReadyType)).toEqual({ type: inputTextReadyType, maxChars: 4000, interruptResponse: false });
      expect(world.log.clientSent.every(frame => !('microphoneSuspended' in frame))).toBe(true);
    }
    if (name === 'answered') {
      // A saved turn, a stored answer and an acknowledgement are host states. The answer is an assistant row in History, once per message, and none of
      // it became text in the draft or a reply notice.
      expect(world.log.spoken.map(entry => entry.eventId)).toEqual(world.log.spoken.map((_, index) => `say-${index + 1}`));
      expect(world.history.filter(entry => entry.role === 'assistant')).toHaveLength(world.log.stored.length);
      expect(world.composer.state().draft).not.toContain('Red it is');
    }
    evidence[`sequence_${name}`] = { steps: sequence.steps.length, framesFromWindows: world.log.clientSent.length, sockets: world.connections.length };
  }, TEST_MS);

  it('has no Send at all when the trial is not wired: nothing reaches the device, the draft is kept and nothing is saved', async () => {
    const world = await createWorld({ mode: 'unsupported' });
    await world.open();
    const { lifecycle, frame, expect: want } = fixture.unsupported;
    await world.run({ host: 'lifecycle', event: lifecycle });
    await pause(60);
    expect(world.log.toClient).toEqual([]);
    expect(world.view().ready).toBe(false);
    world.composer.edit(String(frame.text));
    expect(await world.composer.send()).toMatchObject({ status: 'refused', message: refusals.waiting });
    expect(world.log.clientSent).toEqual([]);
    expect(world.composer.state()).toMatchObject({ draft: frame.text, held: undefined });
    // SIMULATED: a frame that reaches the module anyway is refused with nothing saved, and the real transport drops that receipt.
    await world.run({ host: 'receive', frame });
    await holds(() => expect(world.log.toClient).toEqual(want.toClient));
    expect(world.log.toClientEpochs).toEqual(want.toClientEpochs);
    expect(world.log.persisted).toHaveLength(want.persisted);
    expect(world.host().snapshot()).toMatchObject({ mode: 'unsupported', readySent: want.readySent, turns: [] });
    expect(world.log.stored).toEqual([]);
    expect(world.log.asked).toEqual([]);
    await pause(60);
    expect(world.composer.state()).toMatchObject({ draft: frame.text, held: undefined, persisted: [] });
    expectCleanFixtureRun(world);
  }, TEST_MS);

  it('shows "No reply received" only for a real timeout of a saved message on this socket, once, and never loses or replaces the saved text', async () => {
    const world = await createWorld({}, { epoch: 1 });
    await world.open();
    await world.run({ host: 'ready', epoch: 1 });
    await world.run({ client: 'type', text: 'Keep it short.' });
    await world.run({ client: 'send', id: ID('0401') });
    await world.run({ world: 'persist' });
    await eventually(() => world.composer.state().persisted.length === 1, 'the receipt', 5000);
    const saved = [{ text: 'Keep it short.', by: 'receipt', messageId: 'message-1' }];
    expect(world.composer.state()).toMatchObject({ draft: '', held: undefined, persisted: saved });

    // SIMULATED answer of the Jarvis turn. Saved, asked, stored and handed to Live is not a reply notice and not silence: no notice, nothing about speech.
    await world.run({ world: 'answer', result: { status: 'text', text: 'Short it is.' } });
    await eventually(() => world.log.spoken.length === 1, 'the stored answer to be said once', 5000);
    await world.run({ world: 'ack', eventId: 'say-1', status: 'acknowledged' });
    await pause(80);
    expect(world.noReply).toEqual([]);
    expect(world.host().snapshot().turns[0]).toMatchObject({ reply: 'stored', handoff: 'acknowledged', speech: 'unknown', noReplyFrame: 'none' });
    expect(world.history.map(entry => `${entry.role}: ${entry.text}`)).toEqual(['user: Keep it short.', 'assistant: Short it is.']);

    // A second message whose Jarvis turn really times out: the host module itself writes one reply.unavailable for it.
    await world.run({ client: 'type', text: 'And the second one.' });
    await world.run({ client: 'send', id: ID('0402') });
    await world.run({ world: 'persist' });
    await eventually(() => world.composer.state().persisted.length === 2, 'the second receipt', 5000);
    await world.run({ world: 'answer', result: { status: 'timeout' } });
    await eventually(() => world.noReply.length === 1, 'the genuine notice', 5000);
    expect(world.noReply).toEqual(['message-2']);
    expect(replyUnavailableNotice).toBe('Message saved. No reply received.');
    expect(world.events.filter(event => event.type === replyUnavailableType)).toEqual([{ type: replyUnavailableType, messageId: 'message-2', reason: 'timeout' }]);
    expect(world.host().snapshot().turns[1]).toMatchObject({ reply: 'no_reply', handoff: 'none', speech: 'none', noReplyFrame: 'sent' });

    // SIMULATED frames: not again, not for an id this socket never accepted, not for an unknown reason, not without an id.
    world.inject({ type: replyUnavailableType, messageId: 'message-2', reason: 'ambiguous' });
    world.inject({ type: replyUnavailableType, messageId: 'message-99', reason: 'timeout' });
    world.inject({ type: replyUnavailableType, messageId: 'message-2', reason: 'whatever' });
    world.inject({ type: replyUnavailableType, reason: 'timeout' });
    await pause(80);
    expect(world.noReply).toEqual(['message-2']);

    // The saved texts stay in History and in the composer's record, separate from any reply, stored answer or speech.
    expect(world.composer.state()).toMatchObject({ draft: '', held: undefined, persisted: [...saved, { text: 'And the second one.', by: 'receipt', messageId: 'message-2' }] });
    expect(world.log.stored).toHaveLength(1);

    // A message accepted on one socket is not reported on the next one.
    await world.run({ world: 'link', state: 'down' });
    await world.run({ world: 'reconnect' });
    world.inject({ type: replyUnavailableType, messageId: 'message-1', reason: 'timeout' });
    world.inject({ type: replyUnavailableType, messageId: 'message-2', reason: 'timeout' });
    await pause(80);
    expect(world.noReply).toEqual(['message-2']);
    expect(world.problems).toEqual([]);
    evidence.noReply = { shownFor: world.noReply, sockets: world.connections.length };
  }, TEST_MS);

  // NEW in v2. The pending piece is the shared-storage receipt: a History row that carries the `clientMessageId` of the send that saved it. Rows have
  // none today (`rows: 'plain'`), so here the evidence is SIMULATED by the relay and the check is only that the Windows rule asks for it.
  it('settles an uncertain send only with authoritative correlated History evidence, never with a missing page or identical words, and never resends', async () => {
    const world = await createWorld({}, { epoch: 2, rows: 'plain' });
    await world.open();
    await world.run({ host: 'ready', epoch: 2 });
    const SAVED = 'Keep it under 50 dollars.';
    await world.run({ client: 'type', text: SAVED });
    await world.run({ client: 'send', id: ID('0501') });
    await world.run({ world: 'link', state: 'down' });
    await world.run({ world: 'persist' });
    await world.run({ world: 'reconnect' });
    await world.run({ host: 'ready', epoch: 2 });
    expect(world.view()).toMatchObject({ phase: 'uncertain', composer: SAVED, ready: true });
    // Send is refused on the new socket: the old id is unknown there, so nothing is written and the same words are not saved twice.
    expect(await world.run({ client: 'send', id: ID('0502') })).toBe('uncertain');
    expect(world.log.clientSent).toHaveLength(1);
    // Dan keeps typing while the doubt stands: this newer edit must survive whatever settles the doubt.
    await world.run({ client: 'type', text: `${SAVED} Also skip the museum.` });
    const doubt = () => ({ state: world.version(), sent: world.log.clientSent.length, persisted: world.log.persisted.length, asked: world.log.asked.length });
    const start = doubt();
    expect(start).toMatchObject({ sent: 1, persisted: 1 });
    const row = () => world.history.find(entry => entry.role === 'user')!;
    expect(row()).toMatchObject({ text: SAVED, clientMessageId: ID('0501') });

    const stays = async (expected: string, why: string) => {
      expect(world.composer.reconcileResult(), why).toBe(expected);
      expect(doubt(), `${why}: the doubt, the draft and the newer edit are untouched`).toEqual(start);
      expect(world.view().phase, why).toBe('uncertain');
    };
    // 1. No History page at all (failed or not loaded): nothing is known.
    world.state.historyPage = 'missing';
    await stays('history_unavailable', 'a missing page');
    world.state.historyPage = 'available';
    // 2. The same words from Dan, but the row carries no id (the real shape today): words alone prove nothing.
    await stays('words_only', 'identical words on a row without an id');
    // 3. Identical words, correlated to ANOTHER send.
    world.state.rows = 'correlated';
    row().clientMessageId = ID('0599');
    await stays('words_only', 'identical words correlated to another message');
    // 4. This id, other words.
    row().clientMessageId = ID('0501');
    row().text = 'Keep it under 60 dollars.';
    await stays('conflict', 'this id with other words');
    row().text = SAVED;
    // 5. Two rows for this id.
    world.history.push({ ...row(), messageId: 'message-dup' });
    await stays('ambiguous', 'two rows for this id');
    world.history.pop();
    // 6. Only an assistant row with the same words (an answer that repeats them) is not Dan's message.
    const mine = world.history.splice(0);
    world.history.push({ role: 'assistant', text: SAVED, at: Date.now(), messageId: 'reply-9' });
    await stays('not_found', 'an assistant row with identical words');
    world.history.splice(0, world.history.length, ...mine);
    // Correlated, same id, same words, exactly one row: the save is proven. The newer edit stays and nothing was sent again.
    expect(world.composer.reconcileResult()).toBe('saved');
    expect(world.composer.state()).toMatchObject({ draft: `${SAVED} Also skip the museum.`, held: undefined, persisted: [{ text: SAVED, by: 'history', messageId: 'message-1' }] });
    expect(world.log.clientSent).toHaveLength(1);
    expect(world.log.persisted).toEqual([SAVED]);
    expect(world.log.asked).toHaveLength(0);
    expect(world.composer.reconcileResult()).toBe('nothing_to_reconcile');
    // A saved receipt, found or not, is storage only: nothing on the wire or in the view says it reached Live, played or was heard.
    expect(JSON.stringify([world.view(), world.log.clientSent, world.log.toClient])).not.toMatch(/typedReachedLive|playback|heard/i);
    expect(world.problems).toEqual([]);
    evidence.uncertainSend = { stayedUncertain: ['history_unavailable', 'words_only', 'words_only', 'conflict', 'ambiguous', 'not_found'], settledBy: 'a row correlated to the id, SIMULATED', framesFromWindows: world.log.clientSent.length };
  }, TEST_MS);

  it('keeps one saved message, one Jarvis turn, one stored answer and at most one append per message, leaves speech unknown, and finds the answer in Chat when the call ended first', async () => {
    const world = await createWorld({}, { epoch: 1 });
    await world.open();
    await world.run({ host: 'ready', epoch: 1 });
    const ask = async (id: string, text: string) => {
      await world.run({ client: 'type', text });
      await world.run({ client: 'send', id });
      await world.run({ world: 'persist' });
      await eventually(() => world.composer.state().persisted.some(item => item.text === text), 'the receipt', 5000);
    };
    // Message 1: the call ends before the answer comes back. SIMULATED answer of the Jarvis turn.
    await ask(ID('0601'), 'Use the second calendar.');
    await eventually(() => world.log.asked.length === 1, 'the Jarvis turn', 5000);
    expect(world.log.asked).toEqual([{ text: 'Use the second calendar.', messageId: 'message-1', epoch: 1, clientMessageId: ID('0601'), grantId: 'grant-1' }]);
    await world.run({ host: 'epoch_ended' });
    await world.run({ host: 'ready', epoch: 2 });
    await world.run({ world: 'answer', result: { status: 'text', text: 'The second calendar it is.' } });
    await eventually(() => world.log.stored.length === 1, 'the stored answer', 5000);
    expect(world.log.stored).toEqual([{ text: 'The second calendar it is.', messageId: 'message-1', answerKey: 'typed-answer:message-1', epoch: 1, grantId: 'grant-1' }]);
    expect(world.log.spoken).toEqual([]);
    expect(world.host().snapshot().turns[0]).toMatchObject({ reply: 'stored', handoff: 'not_delivered', why: 'session_changed', speech: 'none', noReplyFrame: 'none' });
    expect(world.history.map(entry => `${entry.role}:${entry.text}`)).toEqual(['user:Use the second calendar.', 'assistant:The second calendar it is.']);
    expect(world.history[1]).toMatchObject({ replyTo: 'message-1' });
    expect(world.noReply).toEqual([]);

    // Message 2 in the new call: the same answer is said at most once, and speech is still only unknown after the acknowledgement.
    await ask(ID('0602'), 'Make it for two people.');
    await eventually(() => world.log.asked.length === 2, 'the second Jarvis turn', 5000);
    await world.run({ world: 'answer', result: { status: 'text', text: 'Two people.' } });
    await eventually(() => world.log.spoken.length === 1, 'the append', 5000);
    expect(world.log.spoken).toEqual([{ text: 'Two people.', eventId: 'say-1' }]);
    expect(world.host().snapshot().turns[1]).toMatchObject({ reply: 'stored', handoff: 'sent', speech: 'unknown' });
    // Silence is not an acknowledgement and a stored answer is not an injection: with no Foundry word the hand-over stays "sent", the other turn stays "not delivered".
    await pause(80);
    expect(world.host().snapshot().turns.map(turn => `${turn.reply}/${turn.handoff}/${turn.speech}`)).toEqual(['stored/not_delivered/none', 'stored/sent/unknown']);
    await world.run({ world: 'ack', eventId: 'say-1', status: 'acknowledged' });
    await world.run({ world: 'ack', eventId: 'say-1', status: 'acknowledged' });
    // Acknowledged is Foundry's acceptance of the spoken ANSWER of message 2 for injection. It says nothing of the correction text, of speech or of hearing, and no frame carries it to the device.
    expect(world.host().snapshot().turns[1]).toMatchObject({ handoff: 'acknowledged', speech: 'unknown' });
    expect(JSON.stringify([world.host().snapshot(), world.log.clientSent, world.log.toClient])).not.toMatch(/typedReachedLive|heard|playback/i);

    // Resending an accepted id, in any case or spacing, starts nothing: still one save, one turn, one stored answer, one append.
    const frame = (id: string) => ({ type: 'jarvis.voice.input_text', clientMessageId: id, text: 'Make it for two people.' });
    await world.run({ host: 'receive', frame: frame(ID('0602')) });
    await world.run({ host: 'receive', frame: frame(ID('0602').toUpperCase()) });
    await pause(80);
    expect(world.log.persisted).toEqual(['Use the second calendar.', 'Make it for two people.']);
    expect(world.log.asked.map(entry => entry.messageId)).toEqual(['message-1', 'message-2']);
    expect(world.log.stored.map(entry => entry.answerKey)).toEqual(['typed-answer:message-1', 'typed-answer:message-2']);
    expect(world.log.spoken).toHaveLength(1);
    expect(world.history.filter(entry => entry.role === 'assistant')).toHaveLength(2);
    expect(world.noReply).toEqual([]);
    for (const sent of world.log.clientSent) expect(Object.keys(sent).sort().join()).toBe('clientMessageId,text,type');
    expect(world.problems).toEqual([]);
    evidence.oneTurnPerMessage = { saved: world.log.persisted.length, asked: world.log.asked.length, stored: world.log.stored.length, spoken: world.log.spoken.length, speech: 'unknown' };
  }, TEST_MS);

  it('never lets a timeout, a failed store, a stale grant or a stale epoch touch the latest draft', async () => {
    const world = await createWorld({}, { epoch: 1 });
    await world.open();
    await world.run({ host: 'ready', epoch: 1 });
    // Sends a message, then types the latest words while its answer is still outstanding.
    const outstanding = async (id: string, text: string, latest: string) => {
      await world.run({ client: 'type', text });
      await world.run({ client: 'send', id });
      await world.run({ world: 'persist' });
      await eventually(() => world.composer.state().persisted.some(item => item.text === text), 'the receipt', 5000);
      await world.run({ client: 'type', text: latest });
      return world.version();
    };
    const turn = (index: number) => world.host().snapshot().turns[index]!;

    // 1. A real timeout: one notice, nothing stored or said, and the latest draft is not touched.
    const first = await outstanding(ID('0611'), 'Skip the museum.', 'Latest words one.');
    await world.run({ world: 'answer', result: { status: 'timeout' } });
    await eventually(() => world.noReply.length === 1, 'the notice', 5000);
    expect(world.noReply).toEqual(['message-1']);
    expect(turn(0)).toMatchObject({ reply: 'no_reply', handoff: 'none', speech: 'none', noReplyFrame: 'sent' });
    expect(world.version()).toBe(first);
    world.inject({ type: replyUnavailableType, messageId: 'message-1', reason: 'timeout' });
    await pause(60);
    expect(world.noReply).toEqual(['message-1']);
    expect(world.version()).toBe(first);

    // 2. The store rejects: the answer is neither stored nor voiced, there is no notice, and the draft is not touched.
    await world.run({ world: 'store_fails', value: true });
    const second = await outstanding(ID('0612'), 'Book the 7pm.', 'Latest words two.');
    await world.run({ world: 'answer', result: { status: 'text', text: 'Booked.' } });
    await eventually(() => turn(1).reply === 'store_failed', 'the failed store', 5000);
    expect(turn(1)).toMatchObject({ handoff: 'none', speech: 'none', noReplyFrame: 'none' });
    expect(world.log.stored).toEqual([]);
    expect(world.log.spoken).toEqual([]);
    expect(world.history.some(entry => entry.role === 'assistant')).toBe(false);
    expect(world.noReply).toEqual(['message-1']);
    expect(world.version()).toBe(second);
    await world.run({ world: 'store_fails', value: false });

    // 3. Another grant opens the same epoch number: the answer is stored in Chat for the first grant, not said in the second.
    await outstanding(ID('0613'), 'Use the red one.', 'Latest words three.');
    await world.run({ host: 'ready', epoch: 1, grantId: 'grant-2' });
    const third = world.version();
    await world.run({ world: 'answer', result: { status: 'text', text: 'Red it is.' } });
    await eventually(() => world.log.stored.length === 1, 'the stored answer', 5000);
    expect(world.log.stored[0]).toMatchObject({ text: 'Red it is.', messageId: 'message-3', epoch: 1, grantId: 'grant-1' });
    expect(turn(2)).toMatchObject({ reply: 'stored', handoff: 'not_delivered', why: 'grant_changed', speech: 'none' });
    expect(world.log.spoken).toEqual([]);
    expect(world.version()).toBe(third);
    expect(world.voice.binding()).toEqual({ jarvisSessionId: 'js-1', grantId: 'grant-2', epoch: 1 });

    // 4. The call ends and a newer one opens: the answer of the old one is stored for it, and the latest draft is not touched.
    await outstanding(ID('0614'), 'And the green.', 'Latest words four.');
    await world.run({ host: 'epoch_ended' });
    await world.run({ host: 'ready', epoch: 2 });
    const fourth = world.version();
    await world.run({ world: 'answer', result: { status: 'text', text: 'Green it is.' } });
    await eventually(() => world.log.stored.length === 2, 'the second stored answer', 5000);
    expect(turn(3)).toMatchObject({ reply: 'stored', handoff: 'not_delivered', why: 'session_changed', speech: 'none' });
    expect(world.log.spoken).toEqual([]);
    expect(world.version()).toBe(fourth);
    expect(world.composer.state().draft).toBe('Latest words four.');
    expect(world.history.filter(entry => entry.role === 'assistant').map(entry => entry.text)).toEqual(['Red it is.', 'Green it is.']);

    // 5. A save that finishes after the call moved on is saved in Chat, but no Jarvis turn starts for it, nothing is said, and the latest draft is not touched.
    await world.run({ client: 'type', text: 'Add the museum.' });
    await world.run({ client: 'send', id: ID('0615') });
    await world.run({ host: 'epoch_ended' });
    await world.run({ host: 'ready', epoch: 3 });
    await world.run({ client: 'type', text: 'Latest words five.' });
    const askedBefore = world.log.asked.length;
    await world.run({ world: 'persist' });
    await eventually(() => turn(4)?.reply === 'abandoned', 'the late save to be recorded as abandoned', 5000);
    await pause(60);
    expect(world.log.asked).toHaveLength(askedBefore);
    expect(turn(4)).toMatchObject({ reply: 'abandoned', handoff: 'none', speech: 'none', noReplyFrame: 'none' });
    expect(world.history.filter(entry => entry.role === 'user').map(entry => entry.text)).toContain('Add the museum.');
    expect(world.log.stored).toHaveLength(2);
    expect(world.log.spoken).toEqual([]);
    expect(world.noReply).toEqual(['message-1']);
    expect(world.composer.state()).toMatchObject({ draft: 'Latest words five.', held: { text: 'Add the museum.' } });
    expect(world.problems).toEqual([]);
    evidence.latestDraftUntouched = { timeouts: world.noReply.length, stored: world.log.stored.length, spoken: world.log.spoken.length, savedButNotAsked: 1 };
  }, TEST_MS);

  // No Chromium, no socket: the device's own decision code (live-device-adapter.js, the file the hidden page loads as a classic script) in a Node vm,
  // against the pinned handshake fixture of fc93067a5. REAL: that code and the fixture's frames. SIMULATED: the fixture's own frames stand in for the broker.
  // Whether Foundry accepts the platform defaults is not shown here (P1 to P3).
  describe.skipIf(!readyCarriesGrant)('the device adapter against the pinned handshake fixture (no Chromium)', () => {
    const steps = () => handshakeFixture!.steps;
    const identity = ['jarvisSessionId', 'grantId', 'epoch'] as const;

    it('builds every control the fixture lists from `ready` alone: a hangup before any stamped frame, and the stale epoch, wrong session and wrong grant frames the broker refuses', () => {
      const { LiveCall } = loadLiveDevice();
      const call = new LiveCall({ log: newDeviceLog(), work: new Map() });
      const built: Record<number, Frame> = {};
      const immediate: number[] = [];
      let quiet = false;
      steps().forEach((step, index) => {
        if (step.do.device === 'connect') {
          call.release();
          call.bind(step.expect.result, { requireGrant: true });
          quiet = step.expect.toDevice.length === 0;
          return;
        }
        if (step.do.device !== 'frame') {
          if (step.expect.toDevice.length > 0) quiet = false;
          return;
        }
        const wanted = step.do.frame as Frame;
        const held = call.session as unknown as Record<string, unknown>;
        // A frame the device built under an identity that has since been replaced: only the fields that differ from `ready` are named.
        const as = Object.fromEntries(identity.filter(key => wanted[key] !== held[key]).map(key => [key, wanted[key]]));
        const rest = Object.fromEntries(Object.entries(wanted).filter(([key]) => !(identity as readonly string[]).includes(key)));
        const frame = wanted.type === 'jarvis.live.hangup' ? call.hangup(as) : call.stamp(rest, as);
        expect(JSON.parse(JSON.stringify(frame)), `step ${index + 1}`).toEqual(wanted);
        built[index + 1] = frame;
        if (quiet) immediate.push(index + 1);
        quiet = false;
      });
      // Steps 22 and 24 are the device's first word after a connect that brought no frame at all: nothing but `ready` was needed to address the call.
      expect(immediate).toEqual([22, 24]);
      expect(Object.keys(built).map(Number)).toEqual([5, 6, 7, 12, 17, 18, 19, 20, 22, 24, 25]);
      for (const number of [18, 20, 22, 24, 25]) expect(built[number], `step ${number}`).not.toHaveProperty('requestId');
      for (const number of [5, 6, 7, 12, 17, 19]) expect(built[number]!.requestId, `step ${number}`).toMatch(/^req-\d$/);
      // Which of them the broker refuses is the pinned broker's word, read from the fixture. The device builds them to show the refusal; it never sends one again under the live identity.
      const refused = Object.fromEntries(steps().flatMap((step, index) => (step.expect.result?.status === 'rejected' ? [[index + 1, step.expect.result.reason]] : [])));
      expect(refused).toEqual({ 7: 'stale_grant', 17: 'stale_epoch', 18: 'session_mismatch', 24: 'stale_grant' });
      evidence.deviceControls = { built: Object.keys(built).length, immediate, refusedByTheBroker: refused };
    });

    it('drops a frame of another session, grant or epoch, and keeps retained work bound to the epoch, call, session and grant it started under', () => {
      const { LiveCall } = loadLiveDevice();
      const log = newDeviceLog();
      const call = new LiveCall({ log, work: new Map() });
      const toDevice = steps().flatMap(step => step.expect.toDevice);
      const resumed = toDevice.find(frame => frame.type === 'jarvis.live.session.resumed' && frame.epoch === 3)!;
      const finished = toDevice.find(frame => frame.type === 'jarvis.live.work.finished' && frame.epoch === 2 && frame.callId === 'c-ask2')!;
      call.bind({ jarvisSessionId: resumed.jarvisSessionId, grantId: resumed.grantId, epoch: resumed.epoch }, { requireGrant: true });
      // The final word about kept work, before the server said it was kept: not this call's.
      expect(call.accept(finished).accepted).toBe(false);
      expect(call.accept(resumed).accepted).toBe(true);
      call.note(resumed);
      const variant = (frame: Frame, changes: Frame): Frame => ({ ...frame, ...changes });
      for (const [why, frame] of [
        ['another session', variant(resumed, { jarvisSessionId: 'js-other' })],
        ['an older grant', variant(resumed, { grantId: 'grant-0' })],
        ['an older epoch', variant(resumed, { epoch: 2 })],
        ['a newer epoch it was not told of', variant(resumed, { epoch: 4 })],
        ['kept work of another session', variant(finished, { jarvisSessionId: 'js-other' })],
        ['kept work of an older grant', variant(finished, { grantId: 'grant-0' })],
        ['an epoch the server never kept', variant(finished, { epoch: 1 })],
        ['a call the server never kept', variant(finished, { callId: 'c-other' })],
        ['a result about kept work', { ...variant(finished, { type: 'jarvis.live.control.result' }), for: 'jarvis.live.stop', result: { status: 'applied' } }],
      ] as Array<[string, Frame]>) expect(call.accept(frame), why).toEqual({ accepted: false, retained: false });
      expect(log.retainedAccepted).toEqual([]);
      // The same kept work, under the identity it started under, is accepted once and only as retained work.
      expect(call.accept(finished)).toEqual({ accepted: true, retained: true });
      expect(log.retainedAccepted).toEqual([{ type: 'jarvis.live.work.finished', epoch: 2, callId: 'c-ask2' }]);
      // A later call of the same session and grant still reaches it; a call of another session never does, whatever the epoch number.
      call.bind({ jarvisSessionId: 'js-1', grantId: 'grant-1', epoch: 5 }, { requireGrant: true });
      expect(call.accept(finished)).toEqual({ accepted: true, retained: true });
      call.bind({ jarvisSessionId: 'js-2', grantId: 'grant-1', epoch: 5 }, { requireGrant: true });
      expect(call.accept(finished).accepted).toBe(false);

      // The whole fixture, in order, through the adapter: the late `session.ended` of the replaced epoch and the results that follow a hangup (the call is over) are dropped.
      const view = deviceView(steps(), handshakeFixture!.ids);
      expect(view.received.length + view.staleFramesDropped.length).toBe(toDevice.length);
      expect(view.staleFramesDropped).toEqual([
        { type: 'jarvis.live.session.ended', epoch: 2 },
        { type: 'jarvis.live.control.result', epoch: 3 },
        { type: 'jarvis.live.control.result', epoch: 4 },
        { type: 'jarvis.live.control.result', epoch: 5 },
      ]);
      expect(view.retainedAccepted).toEqual([{ type: 'jarvis.live.work.finished', epoch: 1, callId: 'c-ask' }, { type: 'jarvis.live.work.finished', epoch: 2, callId: 'c-ask2' }]);
      evidence.deviceFrames = { received: view.received.length, dropped: view.staleFramesDropped.length, retained: view.retainedAccepted.length };
    });

    it('binds the device\'s receipt of a stopped motion to the motion that started, after the start settled and across a reconnect: accepted once, and nothing else stands in for it', () => {
      const { LiveCall } = loadLiveDevice();
      const log = newDeviceLog();
      const work = new Map<string, Record<string, unknown>>();
      const call = new LiveCall({ log, work });
      const frame = (type: string, changes: Frame = {}): Frame => ({ type, jarvisSessionId: 'js-1', grantId: 'grant-1', epoch: 2, delegationId: 'd3', callId: 'c-act', ...changes });
      const effect = (changes: Frame = {}) => frame('jarvis.live.work.effect', { effect: 'device_stopped', receiptId: 'rcpt-9', ...changes });
      // The page's order: a frame is accepted, and only then does it change what the device knows.
      const feed = (next: Frame) => { const verdict = call.accept(next); if (verdict.accepted) call.note(next); return verdict; };
      const dropped = () => log.staleFramesDropped.at(-1);
      call.bind({ jarvisSessionId: 'js-1', grantId: 'grant-1', epoch: 2 }, { requireGrant: true });
      expect(feed(frame('jarvis.live.work.started', { tool: 'control_windows' })).accepted).toBe(true);
      expect(feed(frame('jarvis.live.work.finished', { outcome: 'stopped' })).accepted).toBe(true);
      // The start has settled and the call reconnected: the receipt still carries the epoch the motion began in, and the current epoch is 3.
      call.bind({ jarvisSessionId: 'js-1', grantId: 'grant-1', epoch: 3 }, { requireGrant: true });
      for (const [why, changes] of [
        ['a call that never started', { callId: 'c-other' }],
        ['the right call at an epoch it did not begin in', { epoch: 1 }],
        ['another delegation', { delegationId: 'd9' }],
        ['no receipt id', { receiptId: undefined }],
      ] as Array<[string, Frame]>) {
        expect(feed(effect(changes)), why).toEqual({ accepted: false, retained: false });
        expect(dropped()?.why, why).toMatch(/unknown|mismatch|unreceipted/);
      }
      for (const [why, changes] of [['another grant', { grantId: 'grant-0' }], ['another session', { jarvisSessionId: 'js-2' }]] as Array<[string, Frame]>) {
        expect(feed(effect(changes)), why).toEqual({ accepted: false, retained: false });
        expect(dropped(), why).not.toHaveProperty('why');
      }
      expect(work.get('2:c-act')).not.toHaveProperty('stopped');
      // A finish never said anything about the device, and the real receipt is accepted once.
      expect(call.motion(effect())).toBe('stopped');
      expect(feed(effect())).toEqual({ accepted: true, retained: false });
      expect(work.get('2:c-act')).toMatchObject({ state: 'stopped', effect: 'device_stopped', stopped: 'rcpt-9', delegationId: 'd3' });
      for (const [why, next] of [['the same frame again', effect()], ['another receipt for the same call', effect({ receiptId: 'rcpt-10' })]] as Array<[string, Frame]>) {
        expect(feed(next), why).toEqual({ accepted: false, retained: false });
        expect(dropped()?.why, why).toBe('duplicate');
      }
      expect(log.received.filter(type => type === 'jarvis.live.work.effect')).toHaveLength(1);
      // The same receipt cannot stand for another motion, and a second motion has its own.
      call.note(frame('jarvis.live.work.started', { callId: 'c-act2', delegationId: 'd4', epoch: 3 }));
      expect(feed(effect({ callId: 'c-act2', delegationId: 'd4', epoch: 3 })).accepted).toBe(false);
      expect(feed(effect({ callId: 'c-act2', delegationId: 'd4', epoch: 3, receiptId: 'rcpt-11' })).accepted).toBe(true);

      // A lookup the server listed as kept is known by the epoch it began in: its effect is accepted, as retained, and only that once.
      call.bind({ jarvisSessionId: 'js-1', grantId: 'grant-1', epoch: 5 }, { requireGrant: true });
      feed(frame('jarvis.live.session.resumed', { epoch: 5, retained: [{ epoch: 4, callId: 'c-kept', delegationId: 'd7', tool: 'control_windows', state: 'running' }] }));
      expect(feed(effect({ epoch: 4, callId: 'c-kept', delegationId: 'd7', receiptId: 'rcpt-12' }))).toEqual({ accepted: true, retained: true });
      expect(log.retainedAccepted).toContainEqual({ type: 'jarvis.live.work.effect', epoch: 4, callId: 'c-kept' });
      expect(feed(effect({ epoch: 4, callId: 'c-kept', delegationId: 'd7', receiptId: 'rcpt-12' })).accepted).toBe(false);
      evidence.deviceReceipt = { accepted: ['2:c-act', '3:c-act2', '4:c-kept'], rejectedWhy: log.staleFramesDropped.filter(entry => entry.why).map(entry => entry.why) };
    });

    it('the pinned fixture\'s own receipt (step 13) is accepted once, after the finish, and a finish, a cancel, a timeout or the end of the call never stands in for it', () => {
      const view = deviceView(steps(), handshakeFixture!.ids);
      expect(view.work['2:c-act']).toMatchObject({ delegationId: 'd3', state: 'stopped', effect: 'device_stopped', stopped: 'rcpt-1' });
      expect(view.received.filter(type => type === 'jarvis.live.work.effect')).toHaveLength(1);
      // Everything of the call that is not an effect leaves the motion with no receipt, and the receipt that follows is still judged on its own.
      const { LiveCall } = loadLiveDevice();
      const work = new Map<string, Record<string, unknown>>();
      const call = new LiveCall({ log: newDeviceLog(), work });
      call.bind({ jarvisSessionId: 'js-1', grantId: 'grant-1', epoch: 2 }, { requireGrant: true });
      const frame = (type: string, changes: Frame = {}): Frame => ({ type, jarvisSessionId: 'js-1', grantId: 'grant-1', epoch: 2, delegationId: 'd3', callId: 'c-act', ...changes });
      call.note(frame('jarvis.live.work.started', { tool: 'control_windows' }));
      for (const outcome of ['cancelled', 'timeout', 'stopped', 'detached_done']) call.note(frame('jarvis.live.work.finished', { outcome }));
      call.note(frame('jarvis.live.session.ended'));
      call.note({ ...frame('jarvis.live.control.result'), for: 'jarvis.live.stop', result: { status: 'applied', stoppedCallIds: ['c-act'] } });
      expect(work.get('2:c-act')).toEqual({ delegationId: 'd3', tool: 'control_windows', state: 'detached_done', started: true });
      expect(call.motion({ ...frame('jarvis.live.work.effect'), effect: 'device_stopped', receiptId: 'rcpt-1' })).toBe('stopped');
    });

    it('keeps a typed lookup (no delegation id) and a provider call that share an epoch and call id apart: neither one\'s start, finish, listing or effect is the other\'s, and a lookup is never device motion', () => {
      const { LiveCall } = loadLiveDevice();
      const work = new Map<string, Record<string, unknown>>();
      const call = new LiveCall({ log: newDeviceLog(), work });
      const base = { jarvisSessionId: 'js-1', grantId: 'grant-1', epoch: 2, callId: 'typed_m1' };
      const lookup = (type: string, changes: Frame = {}): Frame => ({ type, ...base, ...changes });
      const provider = (type: string, changes: Frame = {}): Frame => ({ type, ...base, delegationId: 'd3', ...changes });
      const feed = (next: Frame) => { const verdict = call.accept(next); if (verdict.accepted) call.note(next); return verdict; };
      call.bind({ jarvisSessionId: 'js-1', grantId: 'grant-1', epoch: 2 }, { requireGrant: true });
      expect(feed(lookup('jarvis.live.work.started', { tool: 'ask_jarvis' })).accepted).toBe(true);
      expect(feed(provider('jarvis.live.work.started', { tool: 'control_windows' })).accepted).toBe(true);
      expect(work.get('lookup:2:typed_m1')).toEqual({ delegationId: undefined, tool: 'ask_jarvis', state: 'running', started: true });
      expect(work.get('2:typed_m1')).toEqual({ delegationId: 'd3', tool: 'control_windows', state: 'running', started: true });
      // A lookup's effect is not the provider call's, and proves no stop; the provider's own receipt is accepted once.
      expect(feed(lookup('jarvis.live.work.effect', { effect: 'device_stopped', receiptId: 'r1' }))).toEqual({ accepted: false, retained: false });
      expect(work.get('2:typed_m1')).not.toHaveProperty('stopped');
      expect(feed(provider('jarvis.live.work.effect', { effect: 'device_stopped', receiptId: 'r1' })).accepted).toBe(true);
      expect(work.get('2:typed_m1')).toMatchObject({ effect: 'device_stopped', stopped: 'r1' });
      expect(work.get('lookup:2:typed_m1')).not.toHaveProperty('stopped');
      // A lookup's finish ends the lookup, and leaves the provider call's record alone.
      expect(feed(lookup('jarvis.live.work.finished', { outcome: 'failed' })).accepted).toBe(true);
      expect(work.get('lookup:2:typed_m1')).toMatchObject({ state: 'failed' });
      expect(work.get('2:typed_m1')).toMatchObject({ state: 'running' });

      // After a reconnect the server lists only the lookup: its finish is kept work, and the provider call's finish at the old epoch is not.
      call.bind({ jarvisSessionId: 'js-1', grantId: 'grant-1', epoch: 3 }, { requireGrant: true });
      feed({ type: 'jarvis.live.session.resumed', jarvisSessionId: 'js-1', grantId: 'grant-1', epoch: 3, retained: [{ epoch: 2, callId: 'typed_m1', tool: 'ask_jarvis', state: 'running' }] });
      expect(work.get('lookup:2:typed_m1')).toMatchObject({ retained: true });
      expect(work.get('2:typed_m1')).not.toHaveProperty('retained');
      expect(feed(provider('jarvis.live.work.finished', { outcome: 'answered' }))).toEqual({ accepted: false, retained: false });
      expect(feed(lookup('jarvis.live.work.finished', { outcome: 'answered' }))).toEqual({ accepted: true, retained: true });
      expect(work.get('2:typed_m1')).toMatchObject({ state: 'running' });
    });

    // The device (this adapter, a classic script) and the main process (shared/live-wire.mjs) judge the same frames. They cannot share code, so one table holds them to one answer.
    describe.each([
      ['a receipt, once', [['start', 2, 'c', 'd'], ['effect', 2, 'c', 'd', 'device_stopped', 'r1'], ['effect', 2, 'c', 'd', 'device_stopped', 'r1']], ['stopped', 'duplicate']],
      ['a receipt for a call that never started, then the start', [['effect', 2, 'c', 'd', 'device_stopped', 'r1'], ['start', 2, 'c', 'd'], ['effect', 2, 'c', 'd', 'device_stopped', 'r1']], ['unknown', 'stopped']],
      ['another epoch, call or delegation', [['start', 2, 'c', 'd'], ['effect', 1, 'c', 'd', 'device_stopped', 'r1'], ['effect', 2, 'x', 'd', 'device_stopped', 'r1'], ['effect', 2, 'c', 'z', 'device_stopped', 'r1'], ['effect', 2, 'c', 'd', 'device_stopped', 'r1']], ['unknown', 'unknown', 'mismatch', 'stopped']],
      ['a stop with no receipt id', [['start', 2, 'c', 'd'], ['effect', 2, 'c', 'd', 'device_stopped'], ['effect', 2, 'c', 'd', 'device_stopped', 'r1']], ['unreceipted', 'stopped']],
      ['another effect proves nothing and is valid before and after the stop', [['start', 2, 'c', 'd'], ['effect', 2, 'c', 'd', 'moved'], ['effect', 2, 'c', 'd', 'device_stopped', 'r1'], ['effect', 2, 'c', 'd', 'moved']], ['other', 'stopped', 'other']],
      ['a stop that did not happen concludes the call', [['start', 2, 'c', 'd'], ['effect', 2, 'c', 'd', 'device_not_stopped'], ['effect', 2, 'c', 'd', 'device_stopped', 'r1'], ['effect', 2, 'c', 'd', 'device_not_stopped']], ['not_stopped', 'duplicate', 'duplicate']],
      ['one receipt id proves one stop', [['start', 2, 'c', 'd'], ['start', 3, 'e', 'f'], ['effect', 2, 'c', 'd', 'device_stopped', 'r1'], ['effect', 3, 'e', 'f', 'device_stopped', 'r1'], ['effect', 3, 'e', 'f', 'device_stopped', 'r2']], ['stopped', 'duplicate', 'stopped']],
      ['a second start never rebinds the delegation', [['start', 2, 'c', 'd'], ['start', 2, 'c', 'z'], ['effect', 2, 'c', 'z', 'device_stopped', 'r1'], ['effect', 2, 'c', 'd', 'device_stopped', 'r1']], ['mismatch', 'stopped']],
      ['an effect with no delegation id is a lookup\'s, never the started call\'s, whatever its epoch and call id', [['start', 2, 'c', 'd'], ['effect', 2, 'c', undefined, 'device_stopped', 'r1'], ['effect', 2, 'c', 'd', 'device_stopped', 'r1']], ['unknown', 'stopped']],
    ] as Array<[string, Array<[string, number, string, string | undefined, string?, string?]>, string[]]>)('the main process and the device agree on %s', (_why, events, expected) => {
      const frame = ([, epoch, callId, delegationId, effect, receiptId]: [string, number, string, string | undefined, string?, string?]): Frame => ({ jarvisSessionId: 'js-1', grantId: 'grant-1', epoch, callId, ...(delegationId === undefined ? {} : { delegationId }), effect, ...(receiptId ? { receiptId } : {}) });
      it.each(['started', 'listed'] as const)('(the device told by a work start, or by a retained listing: %s)', how => {
        const ledger = createMotionLedger();
        const { LiveCall } = loadLiveDevice();
        const call = new LiveCall({ log: newDeviceLog(), work: new Map() });
        call.bind({ jarvisSessionId: 'js-1', grantId: 'grant-1', epoch: 9 }, { requireGrant: true });
        const main: string[] = [];
        const device: string[] = [];
        for (const event of events) {
          const next = frame(event);
          if (event[0] === 'start') {
            ledger.start(next.epoch, next.callId, next.delegationId);
            if (how === 'started') call.note({ type: 'jarvis.live.work.started', ...next, tool: 'control_windows' });
            else call.note({ type: 'jarvis.live.session.resumed', ...next, retained: [{ epoch: next.epoch, callId: next.callId, delegationId: next.delegationId, tool: 'control_windows', state: 'running' }] });
            continue;
          }
          main.push(ledger.judge({ binding: { epoch: next.epoch }, ...next }).verdict);
          const verdict = call.motion({ type: 'jarvis.live.work.effect', ...next });
          device.push(verdict);
          if (['stopped', 'not_stopped', 'other'].includes(verdict)) call.note({ type: 'jarvis.live.work.effect', ...next });
        }
        expect(main).toEqual(expected);
        expect(device).toEqual(expected);
      });
    });

    it('proposes only platform defaults (no server ICE secret, non-trickle, one oai-events channel, audio sendrecv, video sendonly when sharing), keeps the loopback settings out of the adapter, and cannot claim that anything reached Live, played or was heard', () => {
      const device = loadLiveDevice();
      const plain = (value: unknown) => JSON.parse(JSON.stringify(value)) as unknown;
      expect(plain(device.PLATFORM_RTC_CONFIG)).toEqual({});
      expect(Object.isFrozen(device.PLATFORM_RTC_CONFIG)).toBe(true);
      expect(plain(device.rtcConfig())).toEqual({});
      expect(device.EVENTS_CHANNEL).toBe('oai-events');
      expect(plain(device.offerPlan(false))).toEqual({ trickle: false, audio: 'sendrecv', video: null, channels: ['oai-events'] });
      expect(plain(device.offerPlan(true))).toEqual({ trickle: false, audio: 'sendrecv', video: 'sendonly', channels: ['oai-events'] });
      const hostInputs = handshakeFixture!.hostInputs!;
      expect(hostInputs.dataChannel).toMatchObject({ count: 1, label: 'oai-events' });
      expect(hostInputs.mediaDirections).toMatchObject({ enforcedByBroker: false });
      expect(hostInputs.iceConfiguration.connectResultKeys).toEqual(['epoch', 'grantId', 'jarvisSessionId', 'sdpAnswer', 'status', 'video']);
      // `ready` of a connect and of a resume is the only identity the device accepts, and without a grant it refuses to bind at all.
      const ready = { jarvisSessionId: 'js-1', grantId: 'grant-1', epoch: 2, sdpAnswer: 'x', status: 'ready', video: false };
      expect(plain(device.identityFromReady(ready, { requireGrant: true }))).toEqual({ jarvisSessionId: 'js-1', grantId: 'grant-1', epoch: 2 });
      expect(() => device.identityFromReady({ ...ready, grantId: undefined }, { requireGrant: true })).toThrow('ready carries no grantId');
      expect(() => device.identityFromReady({ ...ready, epoch: undefined }, { requireGrant: true })).toThrow('ready carries no epoch');
      expect(() => device.identityFromReady({ ...ready, jarvisSessionId: '' }, { requireGrant: true })).toThrow('ready carries no jarvisSessionId');
      // The adapter code (comments aside) knows nothing of the loopback harness's relay-only policy, an ICE server, a bundle policy or a local address.
      const code = deviceSource().split('\n').filter(line => !line.trim().startsWith('//')).join('\n');
      for (const harnessOnly of ['relay', 'loopback', 'iceServers', 'iceTransportPolicy', 'bundlePolicy', '127.0.0.1', 'localhost']) expect(code, harnessOnly).not.toContain(harnessOnly);
      // Storage, injection and hearing are the host's facts. Nothing here can set typedReachedLive or a playback claim, from ready, a save, silence or an injection.
      for (const claim of ['typedReachedLive', 'playback', 'heard', 'reached']) expect(code, claim).not.toContain(claim);
      expect(Object.keys(device).filter(name => /reach|heard|playback/i.test(name))).toEqual([]);
      expect(JSON.stringify(deviceView(steps(), handshakeFixture!.ids))).not.toMatch(/typedReachedLive|playback|heard|reached/i);
    });
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------
// 63fc90258 and later: Dan tries Live ON PURPOSE through the shared Voice controls (`createLiveTrialControls`, live-typed-path.mjs) while
// Realtime stays what Voice starts. The broker is the real pinned one and its session and sideband are the real trial ports against the strict
// loopback Foundry service (live-foundry-fake.testkit.ts), so the session body is checked by the service, not by this file. Chromium peers carry
// the audio. SIMULATED: the authenticated host (the Voice socket's binding, the device's stamped hangup, closing an orphan), the relay and History,
// Foundry's behaviour and the provider's speech, Realtime (a spy), and the hand of the host that tells the controls the broker ended the call.
// ---------------------------------------------------------------------------------------------------------------------------------------
type TrialWorld = Awaited<ReturnType<typeof trialWorld>>;

async function trialWorld(rigOptions: Partial<RigOptions> = {}) {
  const t = trial!;
  const service: FakeFoundryService = await t.startFakeFoundry();
  const ports: LiveFoundryTrialPorts = t.createLiveFoundryTrialPorts({ baseUrl: service.baseUrl, credential: () => ({ [t.FAKE_API_KEY_HEADER]: t.FAKE_API_KEY }) });
  const r = rig(peers, { grantId: 'grant-1', service: { ports, emit: (id, event) => service.emit(id, event) }, ...rigOptions });
  cleanups.push(async () => { r.transport.close(); await service.stop(); });
  const hangups: Frame[] = [];
  const realtime = {
    started: 0, stopped: 0, texts: [] as string[],
    start: async () => { realtime.started += 1; },
    stop: async () => { realtime.stopped += 1; },
    sendText: async (_id: string, text: string) => { realtime.texts.push(text); return { status: 'accepted', messageId: `realtime-${realtime.texts.length}` }; },
  };
  // What the authenticated host would do for the device: ask the broker for the call (the broker owns session, grant and epoch) and send the
  // device's own stamped hangup. Nothing here is Windows' to decide, and no grant passes through the controls.
  const entry = {
    open: async () => (await r.enter(false)).entry,
    end: async () => {
      const frame = await r.stamped({ type: 'jarvis.live.hangup' });
      hangups.push(clone(frame));
      const outcome = r.transport.fromClient(frame);
      await r.pump();
      return outcome;
    },
  };
  let controls: any; // eslint-disable-line @typescript-eslint/no-explicit-any
  const w: World = await createWorld({}, {
    broker: r,
    receiptWait: 30_000,
    via: voice => { controls = createLiveTrialControls({ realtime, voice, entry, onEnded: () => w.composer.callEnded() }); return controls.composerHost; },
  });
  return { r, service, ports, controls, realtime, hangups, w };
}

const commentaryAt = (t: TrialWorld, id: string) => t.service.received(id).filter(frame => frame.type === 'session.commentary.append');
const sentToFoundry = (t: TrialWorld, id: string, type: string) => t.service.received(id).some(frame => frame.type === type);
// Foundry confirms a close the broker asked for, and the sideband then goes.
async function confirmHangup(t: TrialWorld, id: string) {
  await eventually(() => sentToFoundry(t, id, 'session.close'), 'session.close at Foundry', 5000);
  t.service.closeSession(id, 'close_requested', { input_tokens: 9 });
  await eventually(() => !t.service.attached(id), 'the sideband to close', 5000);
}
// The device's page and both peers hold nothing once the call is over.
async function expectPageClear(t: TrialWorld) {
  await t.r.pump();
  await t.r.settleProviders();
  expect(await peers.rpc('resources')).toEqual(ZERO);
}
async function saveOne(w: World, text: string, id: string) {
  await w.run({ client: 'type', text });
  await w.run({ client: 'send', id });
  await w.run({ world: 'persist' });
  await eventually(() => (w.composer.state().persisted as Array<{ text: string }>).some(item => item.text === text), 'the receipt', 5000);
}
async function dropSideband(t: TrialWorld, id: string) {
  t.service.dropSideband(id);
  await eventually(() => t.r.transport.snapshot().phase === 'degraded', 'the broker to see the sideband drop', 5000);
}
// The refused re-attaches of the pinned bounds, one per delay, until the broker gives the call up.
async function exhaustReattach(t: TrialWorld) {
  const before = t.r.attachesSettled();
  for (const [index, delay] of PROPOSED_LIVE_BOUNDS.reattachDelaysMs.entries()) {
    t.service.failNextAttach(503);
    t.r.clock.advance(delay);
    await eventually(() => t.r.attachesSettled() === before + index + 1, 'a refused re-attach', 5000);
    await settle();
  }
}
// What the host owes for a session the broker reported as an orphan: close it from a new attach and see Foundry confirm.
async function closeOrphan(t: TrialWorld, id: string) {
  const closing = trial!.closeLiveSession(t.ports.sideband, id, { clock: t.r.clock, attachMs: PROPOSED_LIVE_BOUNDS.attachMs, closeMs: PROPOSED_LIVE_BOUNDS.closeMs });
  await eventually(() => sentToFoundry(t, id, 'session.close'), 'session.close from the host', 5000);
  t.service.closeSession(id, 'close_requested', { input_tokens: 12 });
  expect(await closing).toEqual({ status: 'closed', reason: 'close_requested', usage: { input_tokens: 12 } });
  await eventually(() => !t.service.attached(id), 'the host link to close', 5000);
}

(trial && CHROMIUM ? describe : describe.skip)('Windows Live trial through the shared Voice controls against the real 63fc broker and the strict loopback service (offline, hidden)', () => {
  it('Voice starts Realtime by default; one explicit arm enters ONE Live call with the strict Foundry-only body, and the same End hangs it up', async () => {
    const t = await trialWorld();
    const { r, service, controls, realtime, w, hangups } = t;
    expect(controls.armed()).toBe(false);
    expect(await controls.start()).toEqual({ status: 'started', mode: 'realtime' });
    expect(await controls.start()).toEqual({ status: 'busy', mode: 'realtime' });
    // Realtime is untouched by the trial: typed text goes to Realtime, nothing is created, nothing is dialled.
    w.state.nextId = ID('0701');
    w.composer.edit('Still on normal Voice.');
    expect(await w.composer.send()).toMatchObject({ status: 'accepted' });
    expect(realtime.texts).toEqual(['Still on normal Voice.']);
    expect(r.creates).toEqual([]);
    expect(service.creates).toEqual([]);
    expect(w.connections).toEqual([]);
    expect(w.log.clientSent).toEqual([]);
    expect(await controls.stop()).toEqual({ status: 'ended', mode: 'realtime' });
    expect(await controls.stop()).toEqual({ status: 'idle' });
    expect(realtime).toMatchObject({ started: 1, stopped: 1 });

    // One explicit arm, spent by the next start only.
    controls.arm();
    expect(controls.armed()).toBe(true);
    const started = await controls.start();
    expect(started).toEqual({ status: 'started', mode: 'live', binding: { jarvisSessionId: 'js-1', grantId: 'grant-1', epoch: 1 } });
    expect(controls.armed()).toBe(false);
    expect(realtime.started).toBe(1);
    await w.waitReady();
    expect(w.voice.binding()).toEqual(started.binding);
    const id = service.sessionIds()[0]!;
    expect(service.sessionIds()).toHaveLength(1);

    // The body Foundry got is the pinned builder's and only that: accepted by the strict service, and the Windows origin, the device, the Jarvis
    // session and the grant exist only in the host's grant. The builder ignores the grant it is given.
    const body = service.creates[0]!.session;
    expect(body).toEqual(trial!.createLiveTrialSessionConfig(TRIAL_INPUT as never)());
    expect(r.sessionConfig({ ...r.grant, origin: 'ios', deviceInstanceId: 'device-2' })).toEqual(body);
    expect(Object.keys(body).sort()).toEqual(['delegation', 'instructions', 'model']);
    for (const leaked of ['windows', 'device-1', 'js-1', 'grant-1']) expect(JSON.stringify(body)).not.toContain(leaked);
    expect(r.creates[0]!.session).toEqual(body);
    expect(service.invalidSessions).toEqual([]);
    expect(service.unauthorized).toEqual([]);

    // The one End: the device's stamped hangup under the broker's grant and epoch, then Foundry's own confirmation.
    const ended = await controls.stop();
    expect(ended).toMatchObject({ status: 'ended', mode: 'live', hangup: { status: 'applied' } });
    expect(hangups).toMatchObject([{ type: 'jarvis.live.hangup', jarvisSessionId: 'js-1', grantId: 'grant-1', epoch: 1 }]);
    await confirmHangup(t, id);
    expect(r.ended()).toMatchObject({ reason: 'hangup', closeSent: true });
    expect(r.orphans).toEqual([]);
    expect(r.clock.pending()).toBe(0);
    expect(controls.mode()).toBe('idle');
    expect(w.voice.binding()).toBeUndefined();
    expect(realtime.started).toBe(1);
    await expectPageClear(t);
    evidence.trial = { ...(evidence.trial as object), entry: { body, hangup: hangups[0], realtime: { started: realtime.started, texts: realtime.texts.length }, liveSessions: service.sessionIds().length } };
  }, TEST_MS);

  it('the d618d5937 body (a Windows origin in sessionConfig) is refused by the strict service and Voice answers with normal Realtime, a revoked grant is refused, and neither leaves anything open', async () => {
    const old = await trialWorld({ sessionConfig: grant => ({ model: TRIAL_INPUT.liveDeployment, instructions: 'server-authored', origin: grant.origin }) });
    old.controls.arm();
    expect(await old.controls.start()).toEqual({ status: 'started', mode: 'realtime', fallback: 'create_failed' });
    expect(old.service.invalidSessions).toEqual(['unknown_field:origin']);
    expect(old.service.creates).toEqual([]);
    expect(old.service.sessionIds()).toEqual([]);
    expect(old.r.orphans).toEqual([]);
    expect(old.realtime.started).toBe(1);
    expect(old.w.connections).toEqual([]);
    expect(await old.controls.stop()).toEqual({ status: 'ended', mode: 'realtime' });
    await expectPageClear(old);

    const revoked = await trialWorld();
    revoked.r.transport.revoke();
    revoked.controls.arm();
    expect(await revoked.controls.start()).toMatchObject({ status: 'refused', reason: 'revoked' });
    expect(revoked.realtime.started).toBe(0);
    expect(revoked.controls.mode()).toBe('idle');
    expect(revoked.controls.armed()).toBe(false);
    expect(revoked.service.creates).toEqual([]);
    expect(revoked.w.connections).toEqual([]);
    await expectPageClear(revoked);
    evidence.trial = { ...(evidence.trial as object), refused: { oldBody: old.service.invalidSessions, revoked: 'refused' } };
  }, TEST_MS);

  it('typed correction in the SAME Live call: speaks, types once, the answer is stored in Chat and said once into the same Live session as commentary, and Foundry\'s acknowledgement is neither speech nor a reply', async () => {
    const t = await trialWorld();
    const { r, service, controls, realtime, w } = t;
    controls.arm();
    expect(await controls.start()).toMatchObject({ status: 'started', mode: 'live' });
    await w.waitReady();
    const id = service.sessionIds()[0]!;
    // Other work continues: a lookup the model started is running when Dan types.
    r.watch('d1', 'c-ask');
    await eventually(() => r.executed.includes('c-ask'), 'the lookup to start', 5000);
    const wanted = { audio: 15, video: 0, ms: 12_000 };
    const [client0, remote0] = await Promise.all([peers.rpc('client.until', wanted), peers.rpc('provider.until', { id, ...wanted })]);
    for (const side of [client0, remote0]) expect(side.audio.in.count).toBeGreaterThanOrEqual(wanted.audio);

    const c1 = 'Only the red one, and nothing before nine.';
    await saveOne(w, c1, ID('0702'));
    expect(w.composer.state()).toMatchObject({ draft: '', held: undefined, persisted: [{ text: c1, by: 'receipt', messageId: 'message-1' }] });
    // Saved, and waiting its turn on the one ask lane behind the running lookup: that lookup was not stopped, replaced or answered for.
    await pause(150);
    expect(r.executed).toEqual(['c-ask']);
    expect(w.host().snapshot().turns[0]).toMatchObject({ reply: 'running', handoff: 'none', speech: 'none' });
    expect(commentaryAt(t, id)).toEqual([]);
    r.finish('c-ask');
    await eventually(() => r.executed.includes('typed_message-1'), 'the typed turn once the lookup finished', 5000);
    r.finish('typed_message-1');
    // The answer is stored in Chat first, then said once into the same Live session. Never a user turn, a second session or quiet context.
    await eventually(() => commentaryAt(t, id).length === 1, 'the commentary event at Foundry', 5000);
    expect(commentaryAt(t, id)).toEqual([{ type: 'session.commentary.append', event_id: 'say-1', delegation_id: null, content: 'done typed_message-1' }]);
    expect(service.received(id).filter(frame => frame.type === 'session.thinking.append')).toEqual([]);
    expect(w.history.map(entry => `${entry.role}:${entry.text}`)).toEqual([`user:${c1}`, 'assistant:done typed_message-1']);
    expect(w.history[1]).toMatchObject({ replyTo: 'message-1' });
    r.live().emit({ type: 'session.commentary.appended', client_event_id: 'say-1' });
    await eventually(() => r.lifecycle.some(event => event.kind === 'context'), 'Foundry\'s acknowledgement at the broker', 5000);
    w.feed();
    await eventually(() => w.host().snapshot().turns[0]?.handoff === 'acknowledged', 'the acknowledgement', 5000);
    // "Accepted for injection" says nothing about the model speaking, or Dan hearing anything. SIMULATED acknowledgement; T12 stays unproven.
    expect(w.host().snapshot().turns[0]).toMatchObject({ reply: 'stored', handoff: 'acknowledged', speech: 'unknown', noReplyFrame: 'none' });
    expect((await peers.rpc('client.levels', { ms: 300 })).heard.max).toBeGreaterThan(0.1);

    // One call, one session, one typed socket; no reply was claimed or denied; Realtime was never touched.
    expect(r.creates).toHaveLength(1);
    expect(service.sessionIds()).toEqual([id]);
    expect(w.connections).toHaveLength(1);
    expect(w.noReply).toEqual([]);
    expect(w.problems).toEqual([]);
    expect(w.log.clientSent.every(frame => Object.keys(frame).sort().join() === 'clientMessageId,text,type')).toBe(true);
    expect(realtime).toMatchObject({ started: 0, texts: [] });

    await controls.stop();
    await confirmHangup(t, id);
    expect(r.ended()).toMatchObject({ reason: 'hangup', unfinishedCallIds: [], retainedCallIds: [] });
    await expectPageClear(t);
    evidence.trial = { ...(evidence.trial as object), typedCorrection: { liveSessions: r.creates.length, typedSockets: w.connections.length, commentaryEvents: commentaryAt(t, id).length, turn: 'stored/acknowledged/unknown' } };
  }, TEST_MS);

  it('End after the save and before the answer: nothing is said into the closed session, the draft is untouched, and whether Chat still gets the answer is recorded, not assumed', async () => {
    const t = await trialWorld();
    const { r, service, controls, w } = t;
    controls.arm();
    await controls.start();
    await w.waitReady();
    const id = service.sessionIds()[0]!;
    r.watch('d1', 'c-ask');
    await eventually(() => r.executed.includes('c-ask'), 'the lookup to start', 5000);
    await saveOne(w, 'Use the second calendar.', ID('0708'));
    w.composer.edit('A newer edit.');
    expect(await controls.stop()).toMatchObject({ status: 'ended', mode: 'live', hangup: { status: 'applied' } });
    await confirmHangup(t, id);
    const atEnd = service.received(id).length;
    r.finish('c-ask');
    await r.pump();
    await pause(100);
    // Nothing reaches a session that was hung up, and nothing is sent again.
    expect(service.received(id)).toHaveLength(atEnd);
    expect(commentaryAt(t, id)).toEqual([]);
    expect(w.log.spoken).toEqual([]);
    expect(w.composer.state()).toMatchObject({ draft: 'A newer edit.', held: undefined });
    expect(w.log.clientSent).toHaveLength(1);
    expect(w.noReply).toEqual([]);
    expect(w.problems).toEqual([]);
    await expectPageClear(t);
    const turn = w.host().snapshot().turns[0]!;
    evidence.trial = { ...(evidence.trial as object), endBeforeAnswer: { reply: turn.reply, handoff: turn.handoff, storedAnswers: w.log.stored.length, assistantRowsInHistory: w.history.filter(entry => entry.role === 'assistant').length } };
  }, TEST_MS);

  it('immediate End: pressed while the entry is still in flight, and right after it with work running and a draft, it hangs up once, closes Foundry\'s session, keeps the draft and starts no second call', async () => {
    // End pressed before the call exists: the entry completes, then the same call is hung up; Realtime is not started in its place.
    const early = await trialWorld();
    early.controls.arm();
    const starting = early.controls.start();
    const ending = early.controls.stop();
    expect(await starting).toEqual({ status: 'ended', mode: 'live' });
    expect(await ending).toEqual({ status: 'ended', mode: 'starting' });
    const earlyId = early.service.sessionIds()[0]!;
    await confirmHangup(early, earlyId);
    expect(early.hangups).toHaveLength(1);
    expect(early.r.ended()).toMatchObject({ reason: 'hangup', closeSent: true });
    expect(early.r.orphans).toEqual([]);
    expect(early.r.clock.pending()).toBe(0);
    expect(early.realtime.started).toBe(0);
    expect(early.controls.mode()).toBe('idle');
    expect(early.w.voice.binding()).toBeUndefined();
    expect(await early.controls.stop()).toEqual({ status: 'idle' });
    expect(early.hangups).toHaveLength(1);
    await expectPageClear(early);

    // End right after entry, before the typed path is ready, with a lookup running and a draft that was never sent.
    const t = await trialWorld();
    const { r, service, controls, realtime, w, hangups } = t;
    controls.arm();
    await controls.start();
    const id = service.sessionIds()[0]!;
    r.watch('d1', 'c-ask');
    await eventually(() => r.executed.includes('c-ask'), 'the lookup to start', 5000);
    w.composer.edit('A correction I have not sent.');
    expect(await controls.stop()).toMatchObject({ status: 'ended', mode: 'live', hangup: { status: 'applied' } });
    expect(await controls.stop()).toEqual({ status: 'idle' });
    await confirmHangup(t, id);
    expect(hangups).toHaveLength(1);
    expect(r.ended()).toMatchObject({ reason: 'hangup', closeSent: true, unfinishedCallIds: ['c-ask'] });
    expect(service.received(id).filter(frame => frame.type === 'session.close')).toHaveLength(1);
    await eventually(() => w.connections.every(conn => conn.closed), 'the typed socket to close', 5000);
    expect(w.voice.binding()).toBeUndefined();
    // The draft is kept and is never sent again: not on this call, not on a new one, not on Realtime.
    w.state.nextId = ID('0703');
    expect(await w.composer.send()).toMatchObject({ status: 'refused', message: refusals.idle });
    expect(w.composer.state()).toMatchObject({ draft: 'A correction I have not sent.', held: undefined });
    expect(w.log.clientSent).toEqual([]);
    expect(realtime).toMatchObject({ started: 0, texts: [] });
    expect(r.creates).toHaveLength(1);
    // The running lookup is stopped by the End, like every hangup: its late result is dropped, not kept and not sent to the closed session.
    const atEnd = service.received(id).length;
    r.finish('c-ask');
    await r.pump();
    await pause(50);
    expect(r.ended()).toMatchObject({ retainedCallIds: [] });
    expect(r.retained).toEqual([]);
    expect(service.received(id)).toHaveLength(atEnd);
    expect(w.problems).toEqual([]);
    await expectPageClear(t);
    evidence.trial = { ...(evidence.trial as object), immediateEnd: { hangups: hangups.length + early.hangups.length, ended: 'hangup', draftKept: true, lookupKeptAfterEnd: r.retained.length } };
  }, TEST_MS);

  it('End while a typed message is mid-save: the saved text stays saved, is never sent again, and the call is not reopened', async () => {
    const t = await trialWorld();
    const { r, service, controls, realtime, w } = t;
    controls.arm();
    await controls.start();
    await w.waitReady();
    const id = service.sessionIds()[0]!;
    const text = 'Make it for two people.';
    await w.run({ client: 'type', text });
    await w.run({ client: 'send', id: ID('0704') });
    expect(await controls.stop()).toMatchObject({ status: 'ended', mode: 'live' });
    await confirmHangup(t, id);
    // The save was in flight at the End. Windows cannot tell whether it landed: the draft or the doubt keeps the words, and History settles it.
    await eventually(() => w.composer.state().held?.text === text, 'the message in doubt', 3000);
    expect(w.composer.state()).toMatchObject({ draft: text, held: { text, lost: true } });
    await w.run({ world: 'persist' });
    expect(w.history.map(entry => entry.text)).toEqual([text]);
    expect(w.composer.reconcileResult()).toBe('saved');
    expect(w.composer.state()).toMatchObject({ draft: '', held: undefined, persisted: [{ text, by: 'history', messageId: 'message-1' }] });
    // Saved, but the call was over when the save finished: nothing reached Foundry's session, nothing was sent again, no second call began.
    expect(commentaryAt(t, id)).toEqual([]);
    expect(w.log.clientSent).toHaveLength(1);
    expect(w.log.asked).toEqual([]);
    expect(w.connections).toHaveLength(1);
    expect(r.creates).toHaveLength(1);
    expect(realtime).toMatchObject({ started: 0, texts: [] });
    expect(w.noReply).toEqual([]);
    expect(w.problems).toEqual([]);
    await expectPageClear(t);
    evidence.trial = { ...(evidence.trial as object), endMidSave: { frames: w.log.clientSent.length, commentaryEvents: commentaryAt(t, id).length, settledBy: 'history, correlated by the id (SIMULATED receipt)' } };
  }, TEST_MS);

  it('a broken sideband: saved texts and stored answers are kept and never replayed, the orphaned session is reported once and closed by the host, the device is told, and typing is refused until Dan starts again', async () => {
    const t = await trialWorld();
    const { r, service, controls, realtime, w, hangups } = t;
    controls.arm();
    await controls.start();
    await w.waitReady();
    const id = service.sessionIds()[0]!;
    const c1 = 'Only the red one, and nothing before nine.';
    const c2 = 'And skip anything over 200.';
    await saveOne(w, c1, ID('0705'));
    await eventually(() => r.executed.includes('typed_message-1'), 'the first typed turn', 5000);
    r.finish('typed_message-1');
    await eventually(() => commentaryAt(t, id).length === 1, 'the first commentary event at Foundry', 5000);

    // The sideband drops. The second message is saved while the broker is degraded: its receipt arrives, its answer is stored, and its commentary is only queued.
    await dropSideband(t, id);
    await saveOne(w, c2, ID('0706'));
    await eventually(() => r.executed.includes('typed_message-2'), 'the second typed turn', 5000);
    r.finish('typed_message-2');
    await eventually(() => w.log.stored.length === 2, 'both answers stored', 5000);
    expect(w.log.spoken).toEqual([{ text: 'done typed_message-1', eventId: 'say-1' }, { text: 'done typed_message-2', eventId: 'say-2' }]);
    await exhaustReattach(t);
    expect(r.ended()).toMatchObject({ reason: 'sideband_lost', closeSent: false });
    expect(r.orphans).toEqual([id]);
    expect(r.sidebandTypes()).not.toContain('session.close');
    // Queued commentary is dropped with the call, never replayed: Foundry heard the first answer only. Both texts and both answers stay in Chat.
    expect(commentaryAt(t, id).map(frame => frame.content)).toEqual(['done typed_message-1']);
    expect((w.composer.state().persisted as Array<{ text: string }>).map(item => item.text)).toEqual([c1, c2]);
    expect(w.history.map(entry => `${entry.role}:${entry.text}`)).toEqual([`user:${c1}`, 'assistant:done typed_message-1', `user:${c2}`, 'assistant:done typed_message-2']);
    w.feed();
    expect(w.host().snapshot().turns[1]).toMatchObject({ reply: 'stored', speech: expect.stringMatching(/^(none|unknown)$/) });
    await expectPageClear(t);

    // The host owes the close of the orphan; the broker does not retry it.
    await closeOrphan(t, id);
    expect(r.clock.pending()).toBe(0);

    // The device has not been told yet: a typed send is refused as "the call changed" and the draft is kept.
    w.state.nextId = ID('0707');
    w.composer.edit('One more thing.');
    expect(await w.composer.send()).toMatchObject({ status: 'refused', message: refusals.changed });
    // SIMULATED host wiring: the host reports `jarvis.live.session.ended` to the controls. Then the same press is "no call", not Realtime.
    expect(controls.liveEnded('sideband_lost')).toBe(true);
    w.feed();
    expect(await w.composer.send()).toMatchObject({ status: 'refused', message: refusals.idle });
    expect(w.composer.state()).toMatchObject({ draft: 'One more thing.', held: undefined });
    expect(await controls.stop()).toEqual({ status: 'idle' });
    expect(hangups).toEqual([]);
    expect(w.log.clientSent).toHaveLength(2);
    expect(r.creates).toHaveLength(1);
    expect(realtime).toMatchObject({ started: 0, texts: [] });
    expect(w.noReply).toEqual([]);
    expect(w.problems).toEqual([]);
    await expectPageClear(t);
    evidence.trial = { ...(evidence.trial as object), brokenSideband: { ended: 'sideband_lost', orphans: r.orphans.length, commentaryAtFoundry: commentaryAt(t, id).length, savedTexts: 2, storedAnswers: w.log.stored.length, framesFromWindows: w.log.clientSent.length } };
  }, TEST_MS);

  it('End while the sideband is down: the hangup is applied, the orphaned session is reported once and closed by the host, and the draft stays', async () => {
    const t = await trialWorld();
    const { r, service, controls, w, hangups } = t;
    controls.arm();
    await controls.start();
    await w.waitReady();
    const id = service.sessionIds()[0]!;
    await dropSideband(t, id);
    w.composer.edit('A correction I have not sent.');
    expect(await controls.stop()).toMatchObject({ status: 'ended', mode: 'live', hangup: { status: 'applied' } });
    expect(hangups).toHaveLength(1);
    expect(r.ended()).toMatchObject({ reason: 'hangup', closeSent: false });
    expect(r.orphans).toEqual([id]);
    expect(r.sidebandTypes()).not.toContain('session.close');
    await expectPageClear(t);
    await closeOrphan(t, id);
    expect(r.clock.pending()).toBe(0);
    expect(r.orphans).toEqual([id]);
    expect(w.composer.state()).toMatchObject({ draft: 'A correction I have not sent.', held: undefined });
    expect(w.log.clientSent).toEqual([]);
    expect(await controls.stop()).toEqual({ status: 'idle' });
    expect(hangups).toHaveLength(1);
    expect(w.problems).toEqual([]);
    evidence.trial = { ...(evidence.trial as object), endOnBrokenSideband: { hangups: hangups.length, orphans: r.orphans.length, closedByHost: true } };
  }, TEST_MS);
});

// ---------------------------------------------------------------------------------------------------------------------------------------
// Against the REAL pinned broker. The host module asks Jarvis on the broker's one ask lane (`askJarvis`) and says the stored answer into the live
// session with `appendSpoken` of `createLiveTransport` at 0a535c8b0, on two real Chromium peers (audio counters, playback levels); Foundry, its
// acknowledgements and the provider's speech are simulated. No Realtime path exists in this world, so "one conversation" is proved by one Live
// session per epoch (the call and its reconnect), one typed socket for the call, and nothing but `jarvis.voice.input_text` on that socket.
// ---------------------------------------------------------------------------------------------------------------------------------------
(CHROMIUM ? describe : describe.skip)('Windows Live typed handoff against the real 0a535 broker (offline, hidden, loopback only)', () => {
  it('speaks, types one correction and carries on in ONE Live call: one saved message, one Jarvis turn, one stored answer and one commentary event in the same Live session, through a lost epoch and a lost receipt', async () => {
    const r = rig(peers, { grantId: 'grant-1' });
    const first = await r.establish(false);
    const provider = first.provider;
    await settle();
    await r.pump();
    const wanted = { audio: 15, video: 0, ms: 12_000 };
    const w = await createWorld({}, { broker: r, receiptWait: 30_000 });
    await w.open();
    const commentary = (index: number) => r.links[index]!.sent.filter(frame => frame.type === 'session.commentary.append');
    const typeAndSend = async (text: string, id: string) => { await w.run({ client: 'type', text }); await w.run({ client: 'send', id }); };
    const turnOf = (id: string) => byId(w.host().snapshot().turns)[id];

    // Speaking: audio both ways, in the one Live call the typed socket is bound to.
    const [client0, remote0] = await Promise.all([peers.rpc('client.until', wanted), peers.rpc('provider.until', { id: provider, ...wanted })]);
    for (const side of [client0, remote0]) expect(side.audio.in.count).toBeGreaterThanOrEqual(wanted.audio);
    expect(w.voice.binding()).toEqual({ jarvisSessionId: 'js-1', grantId: 'grant-1', epoch: 1 });
    expect(w.view().ready).toBe(true);

    // Type once. The host saves first; the receipt proves the save only; Jarvis answers on the one lane; the answer is stored in Chat and then said once.
    const c1 = 'Only the red one, and nothing before nine.';
    await typeAndSend(c1, ID('0501'));
    await w.run({ world: 'persist' });
    await eventually(() => w.composer.state().persisted.length === 1, 'the receipt', 5000);
    expect(w.composer.state()).toMatchObject({ draft: '', held: undefined, persisted: [{ text: c1, by: 'receipt', messageId: 'message-1' }] });
    await eventually(() => r.executed.includes('typed_message-1'), 'the one Jarvis turn', 5000);
    expect(r.executed).toEqual(['typed_message-1']);
    expect(commentary(0)).toEqual([]);
    expect(turnOf(ID('0501'))).toMatchObject({ reply: 'running', handoff: 'none', speech: 'none' });
    r.finish('typed_message-1');
    await eventually(() => commentary(0).length === 1, 'the commentary event', 5000);
    expect(commentary(0)).toEqual([{ type: 'session.commentary.append', event_id: 'say-1', delegation_id: null, content: 'done typed_message-1' }]);
    // Never quiet context, a user turn, a response request or an item: the typed text itself never reaches the Live session.
    expect(r.links[0]!.sent.map(frame => frame.type)).toEqual(['session.commentary.append']);
    await eventually(() => turnOf(ID('0501'))?.handoff === 'sent', 'the hand-on to be recorded', 5000);
    expect(w.history.map(entry => `${entry.role}:${entry.text}`)).toEqual([`user:${c1}`, 'assistant:done typed_message-1']);
    expect(w.history[1]).toMatchObject({ replyTo: 'message-1' });
    r.live().emit({ type: 'session.commentary.appended', client_event_id: 'say-1' });
    w.feed();
    await eventually(() => turnOf(ID('0501'))?.handoff === 'acknowledged', 'the acknowledgement', 5000);
    // "Accepted for injection" is all Foundry said: it neither proves the model said the answer nor that Dan heard it. SIMULATED acknowledgement; T12 stays unproven.
    expect(turnOf(ID('0501'))).toMatchObject({ reply: 'stored', handoff: 'acknowledged', speech: 'unknown', noReplyFrame: 'none' });

    // He carries on aloud: the provider's speech keeps arriving and is still heard; typing touched neither playback nor the peers.
    const heard = await peers.rpc('client.levels', { ms: 300 });
    expect(heard.heard.max).toBeGreaterThan(0.1);
    const [client1, remote1] = await Promise.all([peers.rpc('client.until', { ...wanted, audio: 40 }), peers.rpc('provider.until', { id: provider, ...wanted, audio: 40 })]);
    expect((await peers.rpc('client.stats')).log.suppressions).toBe(0);
    expect(client1.channel).toMatchObject({ label: 'oai-events', sent: 0 });
    expect(r.creates).toHaveLength(1);
    expect(w.noReply).toEqual([]);

    // Stale epoch: a message is mid-save when the Live link is lost, and Dan keeps typing.
    const c2 = 'Make it for two people.';
    const n2 = 'Also skip anything over 200.';
    await typeAndSend(c2, ID('0502'));
    await w.run({ client: 'type', text: n2 });
    r.live().emit({ type: 'session.closed', reason: 'connection_lost', usage: {} });
    // SIMULATED: the provider's call ended with its sideband, so its peer goes too.
    await peers.rpc('provider.close', { id: provider });
    await settle();
    await r.pump();
    expect(r.ended()).toMatchObject({ epoch: 1, reconnectable: true });
    w.feed();
    const two = await r.establish(false);
    expect(two.result.epoch).toBe(2);
    w.feed();
    await eventually(() => w.voice.binding()?.epoch === 2 && w.voice.state()?.text === true, 'the device to rebind to epoch 2 on the same socket', 8000);
    // The message still in flight is held as "in doubt", given up at the rebind and never resent.
    await eventually(() => w.composer.state().held?.text === c2, 'the message in doubt, given up at the rebind and not at the receipt timeout', 3000);
    expect(w.composer.state()).toMatchObject({ draft: n2, held: { text: c2, binding: { epoch: 1 } } });
    await w.run({ world: 'persist' });
    // The late save is stored in Chat, but it belongs to the call that ended: no Jarvis turn is started for it and nothing is said into the new session.
    await eventually(() => turnOf(ID('0502'))?.reply === 'abandoned', 'the late save to be recorded as abandoned', 5000);
    await pause(100);
    expect(r.executed).toEqual(['typed_message-1']);
    expect(commentary(1)).toEqual([]);
    expect(w.composer.state()).toMatchObject({ draft: n2, held: { text: c2 } });
    // The receipt carries no epoch: the old call's receipt cannot settle the doubt. History's correlated row does, once, and the newer edit stays.
    expect(w.composer.reconcileResult()).toBe('saved');
    expect(w.composer.state()).toMatchObject({ draft: n2, held: undefined, persisted: [{ text: c1, by: 'receipt' }, { text: c2, by: 'history', messageId: 'message-2' }] });
    await w.run({ client: 'send', id: ID('0503') });
    await w.run({ world: 'persist' });
    await eventually(() => r.executed.includes('typed_message-3'), 'the newer edit asked in the new call', 5000);
    r.finish('typed_message-3');
    await eventually(() => commentary(1).length === 1, 'the newer answer reaching the new session', 5000);
    expect(commentary(1)).toEqual([{ type: 'session.commentary.append', event_id: 'say-2', delegation_id: null, content: 'done typed_message-3' }]);
    expect(commentary(0)).toHaveLength(1);
    expect(w.connections).toHaveLength(1);

    // Lost receipt: saved, but the socket died before the receipt. Never sent again and no Jarvis turn; History settles it; the newer edit stays.
    const l1 = 'Keep it under 50 dollars.';
    const l2 = 'And no airport hotels.';
    await typeAndSend(l1, ID('0504'));
    await w.run({ world: 'link', state: 'down' });
    await w.run({ world: 'persist' });
    await eventually(() => w.composer.state().held?.text === l1, 'the doubt', 5000);
    await w.run({ client: 'type', text: l2 });
    await pause(60);
    // A message saved while its socket is gone is not asked and not said (the host module answers only a device it can receipt).
    expect(r.executed).toEqual(['typed_message-1', 'typed_message-3']);
    await w.run({ world: 'reconnect' });
    await eventually(() => w.voice.state()?.text === true, 'input_text.ready on the new socket', 8000);
    expect(w.composer.reconcileResult()).toBe('saved');
    expect(w.composer.state()).toMatchObject({ draft: l2, held: undefined });
    expect(w.log.clientSent.filter(frame => frame.text === l1)).toHaveLength(1);
    await w.run({ client: 'send', id: ID('0505') });
    await w.run({ world: 'persist' });
    await eventually(() => r.executed.includes('typed_message-5'), 'the second socket asking Jarvis once', 5000);
    r.finish('typed_message-5');
    await eventually(() => commentary(1).length === 2, 'the second socket reaching the same session', 5000);
    expect(commentary(1)[1]).toEqual({ type: 'session.commentary.append', event_id: 'say-3', delegation_id: null, content: 'done typed_message-5' });
    expect(r.executed).toEqual(['typed_message-1', 'typed_message-3', 'typed_message-5']);
    expect(w.connections).toHaveLength(2);
    expect(r.creates).toHaveLength(2);
    // Exactly one stored answer per answered message, each tied to its saved message; the messages that were never asked have none.
    const answers = w.history.filter(entry => entry.role === 'assistant');
    expect(answers.map(entry => `${entry.replyTo}:${entry.text}`)).toEqual(['message-1:done typed_message-1', 'message-3:done typed_message-3', 'message-5:done typed_message-5']);
    expect(w.history.filter(entry => entry.role === 'user')).toHaveLength(5);
    expect(r.links.every(link => link.sent.every(frame => frame.type === 'session.commentary.append'))).toBe(true);

    // Dan's grant is withdrawn: the call ends, a typed send is refused before any socket, and the draft is kept.
    r.transport.revoke();
    await w.run({ client: 'type', text: 'one last thing' });
    expect(await w.composer.send()).toMatchObject({ status: 'refused', message: refusals.changed });
    w.voice.endCall('revoked');
    w.composer.callEnded();
    expect(await w.composer.send()).toMatchObject({ status: 'refused', message: refusals.idle });
    expect(w.composer.state()).toMatchObject({ draft: 'one last thing', held: undefined });
    expect(w.log.clientSent).toHaveLength(5);
    expect(w.log.clientSent.every(frame => Object.keys(frame).sort().join() === 'clientMessageId,text,type')).toBe(true);
    expect(w.problems).toEqual([]);
    expect(w.noReply).toEqual([]);
    await r.pump();
    await r.settleProviders();
    expect(await peers.rpc('resources')).toMatchObject({ peers: 0 });
    evidence.brokerTyped = {
      audioIn: { client: client1.audio.in.count, provider: remote1.audio.in.count },
      liveSessions: r.creates.length,
      typedSockets: w.connections.length,
      commentaryEvents: { epoch1: commentary(0).length, epoch2: commentary(1).length },
      jarvisTurns: r.executed.length,
      storedAnswers: answers.length,
      framesFromWindows: w.log.clientSent.length,
    };
  }, TEST_MS);

  it('a typed Send waits behind running work on the one ask lane, its answer is stored in Chat and said as commentary, never claimed heard, and "No reply received" does not appear', async () => {
    const r = rig(peers, { grantId: 'grant-1' });
    await r.establish(false);
    r.watch('d1', 'c-ask');
    await settle();
    await r.pump();
    await eventually(() => r.executed.includes('c-ask'), 'the lookup to start', 5000);
    const w = await createWorld({}, { broker: r });
    await w.open();
    const commentary = () => r.links[0]!.sent.filter(frame => frame.type === 'session.commentary.append');

    await w.run({ client: 'type', text: 'Is it open?' });
    await w.run({ client: 'send', id: ID('0601') });
    await w.run({ world: 'persist' });
    await eventually(() => w.composer.state().persisted.length === 1, 'the receipt', 5000);
    // Saved, and waiting its turn behind the running lookup: that lookup was not stopped, replaced or answered for.
    await pause(150);
    expect(r.executed).toEqual(['c-ask']);
    expect(w.host().snapshot().turns[0]).toMatchObject({ reply: 'running', handoff: 'none', speech: 'none' });
    expect(commentary()).toEqual([]);
    expect(r.links[0]!.sent.map(frame => frame.type)).toEqual([]);

    r.finish('c-ask');
    await eventually(() => r.executed.includes('typed_message-1'), 'the typed turn once the lookup finished', 5000);
    expect(r.executed).toEqual(['c-ask', 'typed_message-1']);
    r.finish('typed_message-1');
    await eventually(() => commentary().length === 1, 'the commentary', 5000);
    expect(commentary()).toEqual([{ type: 'session.commentary.append', event_id: 'say-1', delegation_id: null, content: 'done typed_message-1' }]);
    // The tool result of the lookup went to Foundry as before; the typed turn's answer did not go there as a tool result.
    expect(r.links[0]!.sent.filter(frame => frame.type === 'response.item.create')).toHaveLength(1);
    await eventually(() => w.host().snapshot().turns[0]?.handoff === 'sent', 'the hand-on to be recorded', 5000);
    expect(w.host().snapshot().turns[0]).toMatchObject({ reply: 'stored', handoff: 'sent', speech: 'unknown' });

    r.live().emit({ type: 'session.commentary.appended', client_event_id: 'say-1' });
    w.feed();
    await eventually(() => w.host().snapshot().turns[0]?.handoff === 'acknowledged', 'the acknowledgement', 5000);
    // "Accepted for injection" still says nothing about speech or hearing (T12: whether commentary is voiced at once is not proven here).
    expect(w.host().snapshot().turns[0]).toMatchObject({ reply: 'stored', handoff: 'acknowledged', speech: 'unknown', noReplyFrame: 'none' });
    await pause(80);
    expect(w.noReply).toEqual([]);
    expect(w.composer.state()).toMatchObject({ draft: '', held: undefined, persisted: [{ text: 'Is it open?', by: 'receipt', messageId: 'message-1' }] });
    // Dan finds the answer in Chat, after what he typed.
    expect(w.history.map(entry => `${entry.role}:${entry.text}`)).toEqual(['user:Is it open?', 'assistant:done typed_message-1']);
    expect(w.problems).toEqual([]);
    await r.settleProviders();
    evidence.brokerAnswered = { executed: r.executed, commentaryEvents: commentary().length, speech: 'unknown' };
  }, TEST_MS);

  it('stayed hidden, muted and offline for the whole run, with no UDP socket in any of its processes', async () => {
    const hidden = await peers.rpc('host.hidden');
    expect(hidden).toEqual({ visible: false, focused: false, focusable: false, windows: 1, visibleWindows: 0, audioMuted: true, blockedRequests: 0, deniedPermissions: 0, problems: [] });
    const found = socketsOf(await peers.rpc('host.processes'));
    expect(found.udp).toEqual([]);
    expect(found.offBox).toEqual([]);
    evidence.hostSockets = found;
  }, TEST_MS);
});
