// Windows Live typed-path check. Copied by scripts/check-live-webrtc.mjs --typed into a throwaway export of the backend (595ec3317 for --typed, fc93067a5 for
// the handoff check) as src/voice/live-typed-windows.test.ts, next to a copy of apps/windows/{electron,shared,scripts/live-webrtc/live-typed-path.mjs and
// live-device-adapter.js}. It never runs from this folder and is not part of any build. Task: Dan speaks, interrupts, types one correction and carries on aloud
// in ONE Live call, and the correction is saved exactly once while independent work keeps running. At fc93067a5 the same replay also covers the end of a call:
// a hangup built from `ready` alone (before any stamped frame), a stop or hangup under a stale epoch, another session or a wrong grant (refused, the call
// stays up) and a kept lookup stopped by the epoch it was made in.
//
// REAL: the broker `createLiveTransport` of the pinned revision (unmodified), two Chromium RTCPeerConnections per call in a hidden offscreen Electron
// window, the Windows device handler (peer-page.js Client and live-device-adapter.js), the Windows main-process voice transport `createVoiceTransport` and its wire module
// `voice-text-wire.mjs` (unmodified), and a real loopback WebSocket (127.0.0.1) between that transport and the emulator below.
// SIMULATED, and labelled where it is used: the HOST/RELAY EMULATOR (`startRelay`: sign-in, receipts, per-connection dedup, a History of saved
// messages), the Foundry session and sideband, the provider's speech, the follow-up that "uses" the constraint, the clock and the tools.
// PROTOTYPE of something no host does today: `createLiveVoiceHost` binds the authenticated Voice socket to one Live call (session, epoch, grant).
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import { checkAfterEach, deviceView, eventually, handshakeFixture, pause, readyCarriesGrant, rig, settle, socketsOf, startHost, type Frame, type HandshakeFixture, type Host } from './live-webrtc-support.js';
// @ts-expect-error The Windows modules are plain ESM JavaScript.
import { createLiveVoiceHost, createTypedComposer } from '../../../windows/scripts/live-webrtc/live-typed-path.mjs';
// @ts-expect-error The Windows modules are plain ESM JavaScript.
import { inputTextReadyType, lateReceiptType, receiptType, refusals, rejectionText, unconfirmedNotice } from '../../../windows/shared/voice-text-wire.mjs';

const TEST_MS = 90_000;
const TOKEN = 'aaa.bbb.ccc';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const evidence: Record<string, unknown> = {};

interface Binding { jarvisSessionId: string; grantId: string; epoch: number }
interface Authority extends Binding { live: boolean }
const binding = (epoch: number): Binding => ({ jarvisSessionId: 'js-1', grantId: 'grant-1', epoch });

let peers: Host;
const cleanups: Array<() => Promise<void> | void> = [];

beforeAll(async () => { peers = await startHost(); }, 90_000);
afterAll(async () => {
  console.log(`LIVE_TYPED_EVIDENCE ${JSON.stringify(evidence, null, 1)}`);
  await peers?.stop();
}, 45_000);
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  await checkAfterEach(peers);
}, 30_000);

// ---------------------------------------------------------------------------------------------------------------------------------------
// SIMULATED host and Realtime relay: what the Windows main process talks to on the other end of the authenticated Voice socket. It checks the
// sign-in and the Windows scope the way the relay does, serves the capability and receipts of voice-text-wire.mjs, keeps a dedup record per
// connection and a History of saved messages. It has NO Realtime path: nothing here can open a second conversation, so what the check proves is
// that the real host layer opened one connection per Live binding and sent no frame but `jarvis.voice.input_text`. It is not the real relay.
// ---------------------------------------------------------------------------------------------------------------------------------------
type Plan = 'save' | 'busy' | 'not_ready' | 'save_then_drop' | 'drop_before_save' | 'hold';
interface Conn { id: number; binding: Binding; socket: WebSocket; records: Map<string, { text: string; receipt: Frame }> }

async function startRelay() {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0, handleProtocols: protocols => (protocols.has('jarvis.voice.v2') ? 'jarvis.voice.v2' : false) });
  await new Promise<void>(resolve => server.once('listening', resolve));
  const address = server.address() as AddressInfo;
  const announced: Binding[] = [];
  const connections: Conn[] = [];
  const frames: Array<{ connection: number; frame: Frame }> = [];
  const saved: Array<{ messageId: string; clientMessageId: string; text: string; connection: number; binding: Binding; at: number }> = [];
  const plans: Plan[] = [];
  const holds: Array<() => void> = [];
  const problems: string[] = [];
  const options = { autoReady: true };
  const reply = (conn: Conn, frame: Frame) => { if (conn.socket.readyState === WebSocket.OPEN) conn.socket.send(JSON.stringify(frame)); };
  const ready = { type: inputTextReadyType, maxChars: 4000 };

  server.on('connection', (socket, request) => {
    const owner = announced.shift();
    if (!owner) { problems.push('a connection the host layer did not announce'); socket.close(1008); return; }
    const conn: Conn = { id: connections.length + 1, binding: owner, socket, records: new Map() };
    connections.push(conn);
    if (socket.protocol !== 'jarvis.voice.v2' || !String(request.headers['sec-websocket-protocol'] ?? '').includes(`jarvis.auth.${TOKEN}`)) { problems.push('sub-protocol or sign-in'); socket.close(1008); return; }
    if (request.headers['x-jarvis-voice-scope'] !== 'windows' || request.url !== '/voice') { problems.push('scope header or path'); socket.close(1008); return; }

    socket.on('message', raw => {
      const frame = JSON.parse(String(raw)) as Frame;
      frames.push({ connection: conn.id, frame });
      if (frame.type !== 'jarvis.voice.input_text') { problems.push(`unexpected frame ${String(frame.type)}`); return; }
      if (Object.keys(frame).sort().join() !== 'clientMessageId,text,type') { problems.push(`typed frame keys ${Object.keys(frame).join()}`); socket.close(1008); return; }
      const id = String(frame.clientMessageId);
      const text = String(frame.text).trim();
      const receipt = (extra: Frame): Frame => ({ type: receiptType, clientMessageId: id, ...extra });
      if (!text) { reply(conn, receipt({ status: 'rejected', reason: 'invalid' })); return; }
      const known = conn.records.get(id);
      // Per connection: the same id and text replays the receipt, the same id with other text is a conflict.
      if (known) { reply(conn, known.text === text ? known.receipt : receipt({ status: 'rejected', reason: 'conflict' })); return; }
      const plan = plans.shift() ?? 'save';
      if (plan === 'busy' || plan === 'not_ready') { reply(conn, receipt({ status: 'rejected', reason: plan })); return; }
      if (plan === 'drop_before_save') { socket.terminate(); return; }
      const message = { messageId: `m-${saved.length + 1}`, clientMessageId: id, text, connection: conn.id, binding: conn.binding, at: Date.now() };
      saved.push(message);
      const accepted = receipt({ status: 'accepted', messageId: message.messageId });
      conn.records.set(id, { text, receipt: accepted });
      if (plan === 'save_then_drop') socket.terminate();
      else if (plan === 'hold') holds.push(() => reply(conn, accepted));
      else reply(conn, accepted);
    });
    reply(conn, { type: 'jarvis.session.ready', sessionId: `voice-${conn.id}` });
    if (options.autoReady) reply(conn, ready);
  });

  return {
    address: address.address, port: address.port, connections, frames, saved, problems, options, holds,
    // The host layer names the Live binding of the socket it is about to open. The relay never sees it on the wire.
    announce: (owner: Binding) => { announced.push(owner); },
    next: (...next: Plan[]) => { plans.push(...next); },
    sendReady: () => { const last = connections.at(-1); if (last) reply(last, ready); },
    release: () => { for (const run of holds.splice(0)) run(); },
    inject: (frame: Frame) => { const last = connections.at(-1); if (last) reply(last, frame); },
    repeatReceipt: (id: string) => { for (const conn of connections) { const known = conn.records.get(id); if (known) reply(conn, known.receipt); } },
    history: () => saved.map(message => ({ role: 'user', text: message.text, at: message.at, messageId: message.messageId })),
    stop: async () => { for (const conn of connections) conn.socket.terminate(); await new Promise<void>(resolve => server.close(() => resolve())); },
  };
}

// The Windows typed path over the emulator: the real transport, the host binding prototype and the draft rules.
async function typedPath(authority: () => Authority, receiptWait = 60) {
  const relay = await startRelay();
  const urls: string[] = [];
  const voice = createLiveVoiceHost({
    owner: async () => ({ token: TOKEN }),
    authority,
    receiptWait,
    connect: (url: string, protocols: string[], headers: Record<string, string>, owner: Binding) => {
      urls.push(url);
      relay.announce(owner);
      // The transport insists on https and turns it into wss; only the host is swapped for the loopback emulator, the path and sub-protocols stay.
      const target = new URL(url);
      target.protocol = 'ws:';
      target.host = `127.0.0.1:${relay.port}`;
      return new WebSocket(target.href, protocols, { headers });
    },
  });
  const composer = createTypedComposer({ host: voice, history: () => relay.history() });
  cleanups.push(async () => { voice.endCall('test over'); await relay.stop(); });
  const textReady = (ms = 8000) => eventually(() => voice.state()?.text === true, 'input_text.ready', ms);
  const open = async (epoch: number) => { await voice.openCall(binding(epoch)); await textReady(); };
  return { relay, voice, composer, urls, open, textReady };
}

const known = (epoch = 1) => { const state = { epoch, live: true }; return { state, authority: (): Authority => ({ jarvisSessionId: 'js-1', grantId: 'grant-1', ...state }) }; };
type Rig = ReturnType<typeof rig>;
const authorityOf = (r: Rig, grantId = 'grant-1') => (): Authority => {
  const snapshot = r.transport.snapshot();
  return { jarvisSessionId: snapshot.jarvisSessionId, grantId, epoch: snapshot.epoch ?? 0, live: !snapshot.revoked && snapshot.epoch !== undefined && snapshot.phase !== 'ended' };
};
// SIMULATED follow-up: a stand-in for "the Live model carries on using the correction". It only reads the saved History and can never claim the
// Live session heard it: nothing in the broker takes typed user text, and that delivery is the host owner's to verify.
const simulatedFollowUp = (history: Array<{ text: string }>) => ({ saw: history.map(message => message.text), liveContextProven: false });

const fixture = handshakeFixture as HandshakeFixture;

describe('Windows Live typed path over the real Windows transport (offline, hidden, loopback only)', () => {
  it('sends only the three documented keys on the call’s own socket, only after input_text.ready, and keeps session, epoch and grant on the device', async () => {
    const live = known();
    const t = await typedPath(live.authority);
    t.relay.options.autoReady = false;
    await t.voice.openCall(binding(1));
    await eventually(() => t.voice.state()?.ready === true, 'jarvis.session.ready');
    const text = 'keep it under two minutes';
    t.composer.edit(text);
    expect(await t.composer.send()).toMatchObject({ status: 'refused', message: refusals.waiting });
    expect(t.relay.frames).toEqual([]);
    expect(t.composer.state()).toMatchObject({ draft: text, held: undefined, error: refusals.waiting });

    t.relay.sendReady();
    await t.textReady();
    expect(t.voice.state()).toMatchObject({ ready: true, text: true, maxChars: 4000, interrupts: false });
    const sent = await t.composer.send();
    expect(sent).toMatchObject({ status: 'accepted', messageId: 'm-1', binding: binding(1) });
    expect(t.relay.frames).toHaveLength(1);
    const wire = t.relay.frames[0]!.frame;
    expect(Object.keys(wire).sort()).toEqual(['clientMessageId', 'text', 'type']);
    expect(wire).toEqual({ type: 'jarvis.voice.input_text', clientMessageId: expect.stringMatching(UUID), text });
    expect(JSON.stringify(t.relay.frames)).not.toMatch(/jarvisSessionId|grantId|epoch|windowsOrigin|windowsTabGrant/);
    expect(t.urls).toEqual(['wss://jarvis.test/voice']);
    expect(t.relay.address).toBe('127.0.0.1');
    expect(t.relay.connections.map(conn => conn.binding)).toEqual([binding(1)]);
    expect(t.composer.state()).toMatchObject({ draft: '', held: undefined, error: '', persisted: [{ text, by: 'receipt', messageId: 'm-1' }] });
    expect(t.relay.saved).toHaveLength(1);

    // A binding the host did not mint is refused before any socket exists, and the running call is left alone.
    await expect(t.voice.openCall({ ...binding(1), grantId: 'grant-0' })).rejects.toThrow(refusals.changed);
    await expect(t.voice.openCall({ ...binding(1), jarvisSessionId: 'js-2' })).rejects.toThrow(refusals.changed);
    await expect(t.voice.openCall(binding(2))).rejects.toThrow(refusals.changed);
    expect(t.relay.connections).toHaveLength(1);
    // The Live call moved on and this transport was not rebound yet: nothing is sent under the old binding.
    live.state.epoch = 2;
    t.composer.edit('and then the summary');
    expect(await t.composer.send()).toMatchObject({ status: 'refused', message: refusals.changed });
    expect(t.composer.state()).toMatchObject({ draft: 'and then the summary', held: undefined });
    expect(t.relay.frames).toHaveLength(1);
    expect(t.relay.problems).toEqual([]);
  }, TEST_MS);

  it('keeps the draft on a rejection and every later edit when the receipt finally arrives', async () => {
    const t = await typedPath(known().authority, 5000);
    await t.open(1);
    t.relay.next('busy');
    t.composer.edit('tighten the summary');
    expect(await t.composer.send()).toMatchObject({ status: 'rejected', reason: 'busy' });
    expect(t.composer.state()).toMatchObject({ draft: 'tighten the summary', held: undefined, sendState: null, error: rejectionText('busy'), persisted: [] });
    expect(t.relay.saved).toEqual([]);

    // The receipt is withheld while Dan keeps typing: his newer text is his, and the accepted receipt clears only the text it answers.
    t.relay.next('hold');
    const pending = t.composer.send();
    await eventually(() => t.relay.holds.length === 1, 'the withheld receipt');
    t.composer.edit('tighten the summary and add the date');
    t.relay.release();
    expect(await pending).toMatchObject({ status: 'accepted', messageId: 'm-1' });
    expect(t.composer.state()).toMatchObject({ draft: 'tighten the summary and add the date', held: undefined, persisted: [{ text: 'tighten the summary', by: 'receipt' }] });
    expect(t.relay.saved).toHaveLength(1);
  }, TEST_MS);

  it('ignores a repeated, unknown or other-binding receipt: none of them saves, clears or settles anything', async () => {
    const live = known();
    const t = await typedPath(live.authority, 60);
    await t.open(1);
    t.composer.edit('first');
    const first = await t.composer.send();
    const firstId = t.relay.frames[0]!.frame.clientMessageId as string;
    expect(first).toMatchObject({ status: 'accepted' });

    // The same receipt again, after Dan started a new draft.
    t.composer.edit('second draft');
    t.relay.repeatReceipt(firstId);
    t.relay.inject({ type: receiptType, clientMessageId: '2f1f0d6e-3b7c-4d57-8a47-6d51b5a3c001', status: 'accepted', messageId: 'm-77' });
    await pause(60);
    expect(t.composer.state()).toMatchObject({ draft: 'second draft', held: undefined, persisted: [{ text: 'first', by: 'receipt' }] });
    expect(t.relay.saved).toHaveLength(1);
    expect(t.relay.frames).toHaveLength(1);

    // A receipt for another id does not settle the message that is waiting.
    t.relay.next('hold');
    const waiting = t.composer.send();
    let settled = false;
    void waiting.then(() => { settled = true; });
    await eventually(() => t.relay.frames.length === 2, 'the second frame');
    t.relay.inject({ type: receiptType, clientMessageId: '2f1f0d6e-3b7c-4d57-8a47-6d51b5a3c002', status: 'accepted', messageId: 'm-78' });
    await pause(20);
    expect(settled).toBe(false);
    expect((await waiting).status).toBe('unconfirmed');

    // The receipt of the old binding after the Live call moved to epoch 2: a new transport and socket know nothing of that id.
    const secondId = t.relay.frames[1]!.frame.clientMessageId as string;
    expect(t.composer.state().held).toMatchObject({ text: 'second draft', binding: binding(1) });
    live.state.epoch = 2;
    await t.open(2);
    t.relay.inject({ type: receiptType, clientMessageId: secondId, status: 'accepted', messageId: 'm-1' });
    await pause(60);
    expect(t.composer.state().held).toMatchObject({ id: secondId, binding: binding(1) });
    expect(t.composer.state().persisted).toHaveLength(1);
    expect(t.relay.connections.map(conn => conn.binding)).toEqual([binding(1), binding(2)]);
    expect(t.relay.problems).toEqual([]);

    // The draft rule on its own, over a stub host (composer only, not the transport): a late receipt counts in the binding it was sent under.
    let listener: (event: Frame) => void = () => undefined;
    const stub = { subscribe: (fn: typeof listener) => { listener = fn; return () => undefined; }, binding: () => binding(1), sendText: async () => ({ status: 'unconfirmed', binding: binding(1) }) };
    const composer = createTypedComposer({ host: stub });
    composer.edit('stub text');
    await composer.send();
    const id = composer.state().held.id as string;
    listener({ type: lateReceiptType, clientMessageId: id, status: 'accepted', messageId: 'm-9', binding: binding(2) });
    expect(composer.state()).toMatchObject({ draft: 'stub text', persisted: [] });
    listener({ type: lateReceiptType, clientMessageId: id, status: 'accepted', messageId: 'm-9', binding: binding(1) });
    expect(composer.state()).toMatchObject({ draft: '', held: undefined, persisted: [{ by: 'receipt', messageId: 'm-9' }] });
  }, TEST_MS);

  it('settles an unconfirmed message only by its own receipt, a deliberate repeat on the same connection, or History, and never by silence', async () => {
    const t = await typedPath(known().authority, 50);
    await t.open(1);

    // Silence is not a save: the receipt is withheld past the wait, the relay did save it, and the composer still says unconfirmed.
    t.relay.next('hold');
    t.composer.edit('constraint one');
    expect(await t.composer.send()).toMatchObject({ status: 'unconfirmed' });
    await pause(120);
    expect(t.relay.saved).toHaveLength(1);
    expect(t.composer.state()).toMatchObject({ draft: 'constraint one', sendState: 'unconfirmed', error: unconfirmedNotice, persisted: [], held: { text: 'constraint one' } });
    // The late receipt of the same connection settles it, once.
    t.relay.release();
    await eventually(() => t.composer.state().persisted.length === 1, 'the late receipt');
    expect(t.composer.state()).toMatchObject({ draft: '', held: undefined, persisted: [{ text: 'constraint one', by: 'receipt', messageId: 'm-1' }] });

    // A deliberate second press on the same connection reuses the id; the relay answers from its record and saves nothing twice.
    t.relay.next('hold');
    t.composer.edit('constraint two');
    expect(await t.composer.send()).toMatchObject({ status: 'unconfirmed' });
    expect(await t.composer.send()).toMatchObject({ status: 'accepted', messageId: 'm-2' });
    const ids = t.relay.frames.map(item => item.frame.clientMessageId);
    expect(ids[1]).toBe(ids[2]);
    expect(t.relay.saved.map(message => message.text)).toEqual(['constraint one', 'constraint two']);
    t.relay.release();
    await pause(60);
    expect(t.composer.state().persisted.map(item => item.text)).toEqual(['constraint one', 'constraint two']);
    expect(t.relay.connections).toHaveLength(1);
    expect(t.relay.problems).toEqual([]);
  }, TEST_MS);

  it('never sends a message in doubt again after the connection dropped: History settles it, or only a deliberate second press sends it under a new id', async () => {
    const t = await typedPath(known().authority, 50);
    await t.open(1);

    // Saved, but the receipt was lost with the connection.
    t.relay.next('save_then_drop');
    t.composer.edit('constraint three');
    expect(await t.composer.send()).toMatchObject({ status: 'unconfirmed' });
    expect(t.composer.state()).toMatchObject({ sendState: 'unconfirmed', draft: 'constraint three', persisted: [] });
    expect(await t.composer.send()).toMatchObject({ status: 'refused', message: refusals.reconnecting });
    await t.textReady();
    expect(t.relay.connections).toHaveLength(2);
    expect(await t.composer.send()).toMatchObject({ status: 'refused', message: refusals.unknown });
    expect(t.composer.state()).toMatchObject({ draft: 'constraint three', held: { lost: true } });
    expect(t.relay.frames).toHaveLength(1);
    expect(t.composer.reconcile()).toBe(true);
    expect(t.composer.state()).toMatchObject({ draft: '', held: undefined, persisted: [{ text: 'constraint three', by: 'history' }] });
    expect(t.relay.saved).toHaveLength(1);

    // Never saved: nothing in History, so the draft stays and Dan decides. The second press is a new message under a new id.
    t.relay.next('drop_before_save');
    t.composer.edit('constraint four');
    expect(await t.composer.send()).toMatchObject({ status: 'unconfirmed' });
    await eventually(() => t.relay.connections.length === 3, 'the second reconnect', 8000);
    await t.textReady();
    expect(await t.composer.send()).toMatchObject({ status: 'refused', message: refusals.unknown });
    expect(t.composer.reconcile()).toBe(false);
    expect(t.composer.state()).toMatchObject({ draft: 'constraint four', held: { lost: true } });
    expect(await t.composer.send()).toMatchObject({ status: 'accepted' });
    const four = t.relay.frames.filter(item => (item.frame.text as string) === 'constraint four').map(item => item.frame.clientMessageId);
    expect(four).toHaveLength(2);
    expect(four[0]).not.toBe(four[1]);
    expect(t.relay.saved.map(message => message.text)).toEqual(['constraint three', 'constraint four']);
    expect(t.composer.state()).toMatchObject({ draft: '', held: undefined });
    expect(t.relay.problems).toEqual([]);
  }, TEST_MS);

  it('replays the pinned handshake fixture through the real Windows handler and carries one typed correction through it in one Live call', async () => {
    const r = rig(peers, { grantId: fixture.ids.grantId });
    let t: Awaited<ReturnType<typeof typedPath>> | undefined;
    let provider = '';
    let deviceSeen = 0;
    let retainedSeen = 0;
    // The identity the device holds: what the last connect step's `ready` carried. A frame the fixture addresses elsewhere is built under that other identity.
    let held: Record<string, unknown> = {};
    // A hangup counts as immediate when the device sent nothing at all since `ready`: its identity can then only have come from `ready`.
    let atReady = 0;
    const immediate: number[] = [];
    const sentSeen = new Map<number, number>();
    const sentSince = () => r.links.flatMap((link, index) => link.sent.slice(sentSeen.get(index) ?? 0));
    const built = new Map<string, Frame>();
    const correction = 'keep it under two minutes';
    const queued = 'and mention the budget';
    const wanted = { audio: 15, video: 0, ms: 12_000 };
    const typedTexts = [correction, queued];
    const leaks = () => JSON.stringify([r.toDevice, r.fromDevice, r.links.map(link => link.sent)]);

    for (const step of fixture.steps) {
      const action = step.do;
      const n = Number(step.name.split(' ')[0]);
      let result: unknown;
      if (action.device === 'connect') {
        const established = await r.establish(false);
        provider = established.provider;
        expect(established.begin.facts.sections.map((section: { kind: string }) => section.kind), step.name).toEqual(action.offer);
        expect(typeof established.result.sdpAnswer, step.name).toBe('string');
        const { sdpAnswer: _answer, ...rest } = established.result;
        result = rest;
        held = { jarvisSessionId: rest.jarvisSessionId, grantId: (rest as { grantId?: string }).grantId ?? fixture.ids.grantId, epoch: rest.epoch };
        atReady = r.fromDevice.length;
        // What the device holds is exactly what `ready` carried, before any frame of the broker has come back.
        expect((await peers.rpc('client.stats')).identity, step.name).toEqual(held);
      } else if (action.device === 'frame') {
        const { jarvisSessionId, epoch, grantId, ...rest } = action.frame;
        const key = JSON.stringify(action.frame);
        let frame = built.get(key);
        if (!frame) {
          // The Windows client builds the frame: the speech stop through its real playback gate, a hangup from `ready` alone, the rest through its own stamping.
          // A frame the fixture addresses to another session, epoch or grant is built under that identity (`as`); the page fills in every other field.
          const named = { jarvisSessionId, grantId, epoch };
          const as = Object.fromEntries(Object.entries(named).filter(([name, value]) => value !== held[name]));
          if (rest.type === 'jarvis.live.hangup' && r.fromDevice.length === atReady) immediate.push(n);
          frame = rest.type === 'jarvis.live.hangup'
            ? (await r.hangup(as)).outbound[0]
            : rest.target?.kind === 'speech'
              ? (await peers.rpc('client.levels', { ms: 300, act: 'stopPlayback', requestId: rest.requestId })).outbound[0]
              : await r.stamped(rest, as);
          built.set(key, frame!);
        }
        expect(frame, `${step.name}: the frame the Windows client builds`).toEqual(action.frame);
        r.fromDevice.push(frame!);
        result = r.transport.fromClient(frame!);
      } else if (action.foundry === 'emit') {
        for (const event of action.events) r.live().emit(event);
      } else if (action.foundry === 'close_session') {
        r.live().emit({ type: 'session.closed', reason: action.reason, usage: {} });
      } else if (action.host === 'finish') {
        await eventually(() => r.executed.includes(action.callId), `${step.name}: ${action.callId} dispatched`);
        r.finish(action.callId);
      } else {
        result = r.transport.reportEffect(action.report);
      }

      const want = step.expect;
      await eventually(
        () => r.toDevice.length - deviceSeen >= want.toDevice.length && sentSince().length >= want.toFoundry.length && r.retained.length - retainedSeen >= want.retained.length,
        `${step.name}: the expected frames`,
      );
      await pause(15);
      await r.pump();
      if (want.result !== undefined) expect(result, `${step.name}: result`).toEqual(want.result);
      expect(r.toDevice.slice(deviceSeen), `${step.name}: to device`).toEqual(want.toDevice);
      expect(sentSince(), `${step.name}: to Foundry`).toEqual(want.toFoundry);
      expect(r.retained.slice(retainedSeen), `${step.name}: kept for the host`).toEqual(want.retained);
      deviceSeen = r.toDevice.length;
      retainedSeen = r.retained.length;
      r.links.forEach((link, index) => sentSeen.set(index, link.sent.length));

      if (n === 1) {
        // The typed path opens in this very Live call: its binding is the broker's session and epoch and the grant the host minted.
        t = await typedPath(authorityOf(r, fixture.ids.grantId));
        await t.open(1);
        const [client, remote] = await Promise.all([peers.rpc('client.until', wanted), peers.rpc('provider.until', { id: provider, ...wanted })]);
        for (const side of [client, remote]) expect(side.audio.in.count).toBeGreaterThanOrEqual(wanted.audio);
        expect(client.channel).toMatchObject({ label: 'oai-events', sent: 0 });
        evidence.beforeTyping = { audioIn: { client: client.audio.in.count, provider: remote.audio.in.count } };
      }

      if (n === 5) {
        // The interruption was the device's own speech stop (step 5, measured in the page). Now Dan types the correction.
        const quiet = await peers.rpc('client.stats');
        expect(quiet.log.suppressions).toBe(1);
        t!.composer.edit(correction);
        const typed = await t!.composer.send();
        expect(typed).toMatchObject({ status: 'accepted', messageId: 'm-1', binding: binding(1) });
        expect(t!.composer.state()).toMatchObject({ draft: '', held: undefined, persisted: [{ text: correction, by: 'receipt' }] });
        expect(t!.relay.saved).toHaveLength(1);
        expect(t!.relay.frames).toHaveLength(1);
        expect(Object.keys(t!.relay.frames[0]!.frame).sort()).toEqual(['clientMessageId', 'text', 'type']);
        // Nothing of it went through the broker, the page, the peer data channel or Foundry.
        for (const text of typedTexts) expect(leaks()).not.toContain(text);
        expect((await peers.rpc('client.stats')).log.held).toEqual([]);
        // He carries on aloud: playback is let through again and the provider's speech keeps arriving on the same peers.
        const resumed = await peers.rpc('client.levels', { ms: 300, act: 'resume' });
        expect(resumed.heard.max).toBeGreaterThan(0.1);
        await peers.rpc('client.resumePlayback');
        const after = await Promise.all([peers.rpc('client.until', { audio: 40, video: 0, ms: 12_000 }), peers.rpc('provider.until', { id: provider, audio: 40, video: 0, ms: 12_000 })]);
        expect(after[0].channel).toMatchObject({ sent: 0 });
        // SIMULATED: what a host adapter could hand the Live model. A saved message is not in-session delivery.
        expect(simulatedFollowUp(t!.relay.history())).toEqual({ saw: [correction], liveContextProven: false });
        // The independent lookup d1/c-ask was untouched by all of it.
        expect(r.transport.snapshot().ledger.find(entry => entry.callId === 'c-ask')).toMatchObject({ outcome: 'running' });
        evidence.typedCorrection = { savedMessages: t!.relay.saved.length, voiceConnections: t!.relay.connections.length };
      }

      if (n === 8) {
        // The Live link dropped: epoch 1 ended. A typed thought is refused, not queued under a binding that is gone, and it stays in the draft.
        t!.composer.edit(queued);
        expect(await t!.composer.send()).toMatchObject({ status: 'refused', message: refusals.changed });
        expect(t!.composer.state()).toMatchObject({ draft: queued, held: undefined });
        expect(t!.relay.frames).toHaveLength(1);
      }

      if (n === 9) {
        // The new epoch: the same Live call, a new binding. The draft Dan kept typing survives and now goes under epoch 2.
        await t!.open(2);
        expect(t!.composer.state().draft).toBe(queued);
        expect(await t!.composer.send()).toMatchObject({ status: 'accepted', messageId: 'm-2', binding: binding(2) });
        expect(t!.relay.saved.map(message => [message.text, message.binding.epoch])).toEqual([[correction, 1], [queued, 2]]);
        expect(t!.relay.connections.map(conn => conn.binding)).toEqual([binding(1), binding(2)]);
        const [client, remote] = await Promise.all([peers.rpc('client.until', { ...wanted, audio: 10 }), peers.rpc('provider.until', { id: provider, ...wanted, audio: 10 })]);
        expect(client.audio.in.count).toBeGreaterThanOrEqual(10);
        expect(remote.audio.in.count).toBeGreaterThanOrEqual(10);
        evidence.afterReconnect = { epoch: 2, audioIn: { client: client.audio.in.count, provider: remote.audio.in.count } };
      }
    }

    // The Windows handler took every genuine frame, and only those. A frame of a replaced epoch, and what the broker says after a hangup the device
    // already released its call for, is dropped as stale and never touches the live call; the kept lookups' final words came in through the retained rule.
    // The expected partition is what the fixture implies, run through the device's own decision code.
    const device = await peers.rpc('client.stats');
    const view = deviceView(fixture.steps, fixture.ids);
    expect(device.log.received).toEqual(view.received);
    expect(device.log.staleFramesDropped).toEqual(view.staleFramesDropped);
    expect(device.log.received.length + device.log.staleFramesDropped.length).toBe(r.toDevice.length);
    expect(device.log.staleAnswersDropped).toBe(0);
    expect(device.log.retainedAccepted).toEqual(view.retainedAccepted);
    expect(device.work).toMatchObject({
      '1:c-ask': { state: 'detached_done', retained: true },
      '1:c-ctl': { state: 'answered' },
      '2:c-act': { state: 'stopped', effect: 'device_stopped' },
    });
    expect(device.work).toEqual(view.work);
    expect(device.log.held).toEqual([]);
    // One offer per connect step, and the device's frames are exactly the fixture's: its stops and hangups, nothing of its own and no typed text.
    const frames = fixture.steps.filter(step => step.do.device === 'frame').map(step => step.do.frame.type);
    expect(r.creates).toHaveLength(fixture.steps.filter(step => step.do.device === 'connect').length);
    expect(r.fromDevice.map(frame => frame.type)).toEqual(frames);
    expect(r.fromDevice.every(frame => frame.type === 'jarvis.live.stop' || frame.type === 'jarvis.live.hangup')).toBe(true);
    // Nothing but the fixture's documented kinds went to Foundry: the two tool results and the broker's own session.close, never a command from the device.
    expect([...r.sidebandTypes()].sort()).toEqual(fixture.steps.flatMap(step => step.expect.toFoundry.map(frame => String(frame.type))).sort());
    // Steps 22 and 24 build their hangup right after a connect with no frame sent yet; the device's identity there came from `ready` alone.
    expect(immediate).toEqual(readyCarriesGrant ? [22, 24] : []);
    // Storage, injection and hearing stay apart: nothing in this replay (the device's own record, every frame it was told) says a typed word reached Live.
    expect(JSON.stringify([device, r.toDevice])).not.toContain('typedReachedLive');
    // And one typed connection per Live binding, saving each message once, with nothing else on that socket.
    expect(t!.relay.saved).toHaveLength(2);
    expect(t!.relay.frames).toHaveLength(2);
    expect(t!.relay.problems).toEqual([]);
    expect(leaks()).not.toContain(correction);
    expect(leaks()).not.toContain(queued);
    evidence.replay = { steps: fixture.steps.length, toDeviceFrames: r.toDevice.length, receivedByWindowsClient: device.log.received.length };
  }, TEST_MS);

  it('keeps unrelated work, a newer edit and a message in doubt safe across a lost Live link, a new epoch and a revoked grant', async () => {
    const r = rig(peers, { grantId: 'grant-1' });
    await r.establish(false);
    r.watch('d1', 'c-ask');
    await settle();
    await r.pump();
    const t = await typedPath(authorityOf(r), 60);
    await t.open(1);

    // A message saved on the relay whose receipt died with the connection.
    const first = 'use metric units';
    t.relay.next('save_then_drop');
    t.composer.edit(first);
    expect(await t.composer.send()).toMatchObject({ status: 'unconfirmed' });
    t.composer.edit(`${first} and keep it short`);
    expect(t.composer.state()).toMatchObject({ sendState: 'unconfirmed', held: { text: first, binding: binding(1) }, persisted: [] });

    // The Live side cannot prove it: an acknowledged speech stop is a device receipt, not a save.
    const stop = await peers.rpc('client.levels', { ms: 200, act: 'stopPlayback', requestId: 'req-typed' });
    await r.send(stop.outbound);
    expect(r.lastResult('jarvis.live.stop')).toMatchObject({ status: 'applied', receipt: { scope: 'playback', workTouched: false, calls: [] } });
    expect(t.composer.state()).toMatchObject({ sendState: 'unconfirmed', persisted: [], held: { text: first } });
    expect(r.links[0]!.sent).toEqual([]);

    // The Live link is lost with the lookup running; the call comes back as epoch 2.
    r.live().emit({ type: 'session.closed', reason: 'connection_lost', usage: {} });
    // SIMULATED: the provider's call ended with its sideband, so its peer goes too (only the broker's own session.close closes one otherwise).
    await peers.rpc('provider.close', { id: [...r.answers.values()][0] });
    await settle();
    await r.pump();
    expect(r.ended()).toMatchObject({ epoch: 1, reconnectable: true });
    const two = await r.establish(false);
    expect(two.result.epoch).toBe(2);
    await t.open(2);
    // The doubt is settled from History, never by sending it again; the newer edit stays.
    expect(t.relay.frames).toHaveLength(1);
    expect(t.composer.reconcile()).toBe(true);
    expect(t.composer.state()).toMatchObject({ draft: `${first} and keep it short`, held: undefined, persisted: [{ text: first, by: 'history' }] });
    expect(await t.composer.send()).toMatchObject({ status: 'accepted', messageId: 'm-2', binding: binding(2) });
    expect(t.relay.saved.map(message => [message.text, message.binding.epoch])).toEqual([[first, 1], [`${first} and keep it short`, 2]]);
    // The real transport may redial the old binding on its own backoff before the host sees epoch 2; what must never happen is a socket under epoch 1 after one under 2.
    const epochs = t.relay.connections.map(conn => conn.binding.epoch);
    expect(epochs.at(0)).toBe(1);
    expect(epochs.at(-1)).toBe(2);
    expect([...epochs].sort()).toEqual(epochs);
    expect(t.relay.connections.every(conn => conn.binding.jarvisSessionId === 'js-1' && conn.binding.grantId === 'grant-1')).toBe(true);

    // The independent lookup finished on its own epoch and reached the host's store and the device, not the new session.
    r.finish('c-ask');
    await eventually(() => r.retained.length === 1, 'the kept answer');
    await r.pump();
    expect(r.retained).toMatchObject([{ epoch: 1, callId: 'c-ask', output: { ok: true } }]);
    expect((await peers.rpc('client.stats')).log.retainedAccepted).toEqual([{ type: 'jarvis.live.work.finished', epoch: 1, callId: 'c-ask' }]);
    expect(r.live().sent).toEqual([]);

    // Dan's grant is withdrawn: the call ends everywhere, a typed send is refused before it touches a socket, and the draft stays.
    r.transport.revoke();
    t.composer.edit('one last thing');
    expect(await t.composer.send()).toMatchObject({ status: 'refused', message: refusals.changed });
    t.voice.endCall('revoked');
    t.composer.callEnded();
    expect(await t.composer.send()).toMatchObject({ status: 'refused', message: refusals.idle });
    expect(t.composer.state()).toMatchObject({ draft: 'one last thing', held: undefined });
    expect(t.relay.frames).toHaveLength(2);
    expect(t.relay.problems).toEqual([]);
    await r.pump();
    await r.settleProviders();
    expect(await peers.rpc('resources')).toMatchObject({ peers: 0 });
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
