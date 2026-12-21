// Run by scripts/check-voice-relay-bridge.mjs, never by itself: the runner copies this file into a throwaway checkout of the backend
// (apps/backend/src/voice/windows-voice-bridge.test.ts) next to a copy of apps/windows/electron and shared, and runs it with the
// backend's own Vitest. The REAL Windows main-process transport (createVoiceTransport) talks to the REAL Voice relay over a loopback
// WebSocket. Simulated: the provider (GPT-Realtime) and MAI sockets, sign-in, the conversation store, PI, the clock and the
// workspace broker. No renderer, no audio device, no real data or host; every id, text and mail reference here is synthetic (the --roundtrip group
// alone runs the real renderer voice hook and playback queue, under jsdom, on synthetic audio nodes).
import { AddressInfo } from 'node:net';
import { Writable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import { buildApp } from '../app.js';
import { loadConfig } from '../config.js';
import { createLogger } from '../logging.js';
import type { ConversationAgentInput } from '../core/chat-agent.js';
import type { ConversationMessage, ConversationStore } from '../core/conversation-store.js';
import type { SettingsStore } from '../core/settings.js';
import { createVoiceRelayModule } from './relay.js';
import { VOICE_SETTINGS_STORAGE_KEY } from './settings.js';
import { VOICE_TOOL_ASK_JARVIS } from './realtime-protocol.js';
import { createVirtualClock, settle } from './virtual-clock.testkit.js';
// @ts-expect-error The Windows module is plain ESM JavaScript.
import { createVoiceTransport } from '../../../windows/electron/voice-transport.mjs';

type Frame = Record<string, unknown>;
const config = loadConfig({ STATIC_WEB_APP_ORIGIN: 'https://fixture.azurestaticapps.net' });
const cleanups: Array<() => Promise<void>> = [];
let clock = createVirtualClock();
let live: WebSocket[] = [];
afterEach(async () => { await Promise.all(cleanups.splice(0).map(c => c())); });

async function until(check: () => boolean, label: string, attempts = 800) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (check()) return;
    await settle(live);
    if (check()) return;
    if (attempt >= 3) {
      const next = clock.nextDeadline();
      if (next !== undefined) clock.runTo(next);
    }
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function storeFor(sessionId: string, writes: Array<{ role: string; text: string }>, gate: () => Promise<void> | undefined = () => undefined, stored: Array<{ role: string; text: string; id: string }> = []) {
  let seq = 0;
  return {
    createSession: async () => ({ id: sessionId, channel: 'voice', language: 'en', startedAt: new Date(), endedAt: null }),
    endSession: async () => true,
    addMessage: async (input: { sessionId: string; role: string; text: string; model: string | null }) => {
      await gate();
      seq += 1;
      writes.push({ role: input.role, text: input.text });
      stored.push({ role: input.role, text: input.text, id: `${sessionId}-${seq}` });
      return { id: `${sessionId}-${seq}`, sessionId: input.sessionId, role: input.role, text: input.text, model: input.model, at: new Date() } as ConversationMessage;
    },
  } as unknown as ConversationStore;
}

// `echoVerified` is how production starts the relay (index.ts sets metadataEchoVerified for the verified gpt-realtime-2.1 deployment). Only the cases that
// characterise an upstream that never echoes a tag pass `false`; the relay then has no proof that an untagged response is the provider's own.
// `logLevel: 'info'` makes the relay's own playback and typed-input records readable (field names only, never message text).
async function bridge(options: { interruptResponse?: boolean; echoVerified?: boolean; logLevel?: 'info' } = {}) {
  clock = createVirtualClock();
  live = [];
  const writes: Array<{ role: string; text: string }> = [];
  // The same rows with the id the store gave each (the echo cases name the id a receipt and a notice must carry).
  const stored: Array<{ role: string; text: string; id: string }> = [];
  const logs: string[] = [];
  let writeGate: Promise<void> | undefined;
  const piInputs: ConversationAgentInput[] = [];
  const upstream = new WebSocketServer({ port: 0 });
  const mai = new WebSocketServer({ port: 0 });
  const providerSockets: WebSocket[] = [];
  const providerEvents: Frame[] = [];
  const maiEvents: Frame[] = [];
  upstream.on('connection', socket => {
    providerSockets.push(socket); live.push(socket);
    socket.on('message', data => {
      const event = JSON.parse(data.toString()) as Frame;
      providerEvents.push(event);
      if (event.type === 'session.update') socket.send(JSON.stringify({ type: 'session.updated', session: event.session }));
    });
    socket.send(JSON.stringify({ type: 'session.created', session: { id: 'rt-1', type: 'realtime' } }));
  });
  mai.on('connection', socket => {
    live.push(socket);
    socket.on('message', data => {
      const event = JSON.parse(data.toString()) as Frame;
      maiEvents.push(event);
      if (event.type === 'session.update') socket.send(JSON.stringify({ type: 'session.updated', session: event.session }));
    });
    socket.send(JSON.stringify({ type: 'session.created', session: { id: 'mai-1', type: 'transcription' } }));
  });
  await Promise.all([upstream, mai].map(server => new Promise<void>(resolve => server.once('listening', resolve))));
  const urlOf = (server: WebSocketServer) => `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const sink = new Writable({ write(chunk, _encoding, done) { logs.push(String(chunk)); done(); } });
  const app = buildApp(config, createLogger({ ...config, logLevel: options.logLevel ?? 'warn' }, undefined, sink), {
    auth: async () => ({ objectId: config.auth.ownerObjectId, tenantId: config.auth.tenantId, displayName: 'Dan' }),
    conversationStore: storeFor('bridge', writes, () => writeGate, stored),
    piAgent: { async *stream(input: ConversationAgentInput) { piInputs.push(input); yield 'Done.'; } },
    ...(options.interruptResponse === undefined ? {} : {
      settingsStore: {
        readInternal: async (key: string) => key === VOICE_SETTINGS_STORAGE_KEY
          ? JSON.stringify({
            shared: { interruptResponse: options.interruptResponse },
            windows: { interruptResponse: options.interruptResponse },
            iphone: {}, updatedAt: '2026-04-15T06:00:00.000Z',
          })
          : undefined,
      } as unknown as SettingsStore,
    }),
    modules: [createVoiceRelayModule({
      getToken: async () => 'token',
      connect: () => new WebSocket(urlOf(upstream)),
      connectTranscription: () => new WebSocket(urlOf(mai)),
      drainTimeoutMs: 50,
      ...(options.echoVerified === false ? {} : { metadataEchoVerified: true }),
      clock,
    })],
  } as never);
  await app.listen({ port: 0, host: '127.0.0.1' });
  const port = (app.server.address() as AddressInfo).port;
  // The relay answers sign-in for the owner, and Mail needs a (synthetic) service for a selection to be accepted.
  (app as unknown as { mailService: unknown }).mailService = { google: {} };

  const lease = crypto.randomUUID();
  const connection = app.workspaceCommands.connect(config.auth.ownerObjectId, () => true, false, lease);
  app.workspaceCommands.updateSnapshot(config.auth.ownerObjectId, connection.sessionId, {
    device: { kind: 'desktop' }, windows: [], contextPanelOpen: true,
  }, lease);

  const events: Frame[] = [];
  // Whatever the main process would hand the renderer (the round trip's hook listens here).
  const listeners: Array<(event: Frame) => void> = [];
  const wire: Array<{ socket: number; frame: Frame }> = [];
  // Every frame the relay itself sent to the Windows transport, in order, exactly as received (the round trip replays these into the renderer).
  const relayOut: Array<{ socket: number; frame: Frame }> = [];
  const connects: Array<{ href: string; protocols: string[]; headers: Record<string, string> }> = [];
  const closes: number[] = [];
  const transport = createVoiceTransport({
    origin: 'https://jarvis.example',
    owner: async () => ({ token: 'aaa.bbb.ccc' }),
    emit: (event: Frame) => { events.push(event); for (const listener of listeners) listener(event); },
    diagnostics: { onRecord: () => {} },
    origins: {
      captureOrigin: () => ({ lease }),
      resolveOrigin: async () => ({ sessionId: connection.sessionId, surface: 'desktop' }),
      confirmShare: () => {},
    },
    // The transport insists on https and turns it into wss; the test only swaps the host for the loopback relay and keeps the path and sub-protocols.
    connect: (href: string, protocols: string[], headers: Record<string, string>) => {
      connects.push({ href, protocols, headers });
      const ws = new WebSocket(`ws://127.0.0.1:${port}${new URL(href).pathname}`, protocols, { headers });
      const index = connects.length;
      const send = ws.send.bind(ws);
      ws.send = ((data: string, ...rest: unknown[]) => {
        try { wire.push({ socket: index, frame: JSON.parse(String(data)) as Frame }); } catch { /* not JSON */ }
        return (send as (...a: unknown[]) => void)(data, ...rest);
      }) as typeof ws.send;
      ws.on('message', data => {
        try { relayOut.push({ socket: index, frame: JSON.parse(data.toString()) as Frame }); } catch { /* not JSON */ }
      });
      ws.on('close', code => closes.push(code));
      live.push(ws);
      return ws;
    },
  });
  cleanups.push(async () => {
    transport.reset();
    await app.close();
    for (const socket of providerSockets) socket.terminate();
    upstream.close(); mai.close();
  });

  const provider = (event: Frame) => providerSockets[0]!.send(JSON.stringify(event));
  const mai$ = (event: Frame) => { for (const client of mai.clients) client.send(JSON.stringify(event)); };
  const audio = Buffer.alloc(320, 7).toString('base64');
  const creates = () => providerEvents.filter(e => e.type === 'response.create');
  const tagOf = (index: number) => ((creates()[index]!.response as { metadata?: { jarvis_create?: string } }).metadata ?? {}).jarvis_create;
  let answered = 0;
  const ctl = {
    writes, stored, logs, piInputs, events, wire, relayOut, connects, closes, providerEvents, maiEvents, providerSockets, transport, app, lease,
    records: () => logs.flatMap(chunk => chunk.split('\n').filter(Boolean)).flatMap(line => { try { return [JSON.parse(line) as Frame]; } catch { return []; } }),
    provider, mai: mai$, audio, creates, tagOf, listen: (listener: (event: Frame) => void) => { listeners.push(listener); },
    // The real Realtime API answers the next response.create with a response.created that echoes the create's metadata.
    holdWrites: () => {
      let release!: () => void;
      writeGate = new Promise<void>(resolve => { release = () => { writeGate = undefined; resolve(); }; });
      return release;
    },
    echo: (id: string, metadata?: Frame) => {
      const create = creates()[answered]!;
      answered += 1;
      provider({ type: 'response.created', response: { id, metadata: metadata ?? (create.response as { metadata?: Frame }).metadata } });
    },
    cancels: () => providerEvents.filter(e => e.type === 'response.cancel'),
    types: () => events.map(e => String(e.type)),
    appends: () => maiEvents.filter(e => e.type === 'input_audio_buffer.append').length,
    ready: () => events.find(e => e.type === 'jarvis.voice.input_text.ready'),
    typedItems: () => providerEvents.filter(e => e.type === 'conversation.item.create' && (e.item as { type?: string } | undefined)?.type === 'message'),
    audioFrames: () => wire.filter(w => w.frame.type === 'jarvis.voice.input_audio.append'),
    async open() {
      await transport.start({ lease });
      await until(() => events.some(e => e.type === 'jarvis.session.ready') && ctl.ready() !== undefined, 'ready and the typed-text capability');
    },
    async text(id: string, text: string, signal?: { microphoneSuspended: true }) {
      let result: Frame | undefined;
      void (transport.sendText(id, text, signal) as Promise<Frame>).then(r => { result = r; });
      await until(() => result !== undefined, 'receipt');
      return result!;
    },
    speak: async (itemId: string, transcript: string) => {
      provider({ type: 'input_audio_buffer.speech_started', item_id: itemId });
      const before = ctl.appends();
      transport.send({ type: 'jarvis.voice.input_audio.append', audio });
      await until(() => ctl.appends() > before, 'MAI audio');
      provider({ type: 'input_audio_buffer.committed', item_id: itemId });
      await until(() => maiEvents.some(e => e.type === 'input_audio_buffer.commit'), 'MAI commit');
      mai$({ type: 'conversation.item.input_audio_transcription.completed', transcript });
    },
    reply: (id: string, transcript: string) => {
      ctl.echo(id);
      provider({ type: 'response.output_audio.delta', response_id: id, delta: Buffer.alloc(64, 3).toString('base64') });
      provider({ type: 'response.output_audio_transcript.done', response_id: id, transcript });
      provider({ type: 'response.done', response: { id, status: 'completed' } });
    },
    playing: async (id: string) => {
      provider({ type: 'response.created', response: { id } });
      provider({ type: 'response.output_audio.delta', response_id: id, delta: Buffer.alloc(64, 2).toString('base64') });
      await until(() => events.some(e => e.type === 'jarvis.voice.response.started'), 'reply playing');
    },
  };
  return ctl;
}

describe('the real Windows Voice transport against the real Voice relay', () => {
  it('forwards the interruption preference as sent and keeps audio back until microphone.active, with no close from the relay', async () => {
    const on = await bridge();
    await on.open();
    expect(on.ready()).toEqual({ type: 'jarvis.voice.input_text.ready', maxChars: 4000, interruptResponse: true, acceptsMicrophoneSuspended: true });
    expect(on.connects[0]!.href).toBe('wss://jarvis.example/voice');
    expect(on.connects[0]!.protocols).toEqual(['jarvis.voice.v2', 'jarvis.auth.aaa.bbb.ccc']);
    expect(on.connects[0]!.headers).toMatchObject({ 'x-jarvis-voice-scope': 'windows' });
    // The server starts muted: audio before microphone.active would end the call, so the transport never sends it.
    on.transport.send({ type: 'jarvis.voice.input_audio.append', audio: on.audio });
    await settle(live);
    expect(on.audioFrames()).toEqual([]);
    expect(on.appends()).toBe(0);
    on.transport.send({ type: 'jarvis.microphone.active' });
    on.transport.send({ type: 'jarvis.voice.input_audio.append', audio: on.audio });
    await until(() => on.appends() === 1, 'audio after microphone.active');
    expect(on.closes).toEqual([]);

    const off = await bridge({ interruptResponse: false });
    await off.open();
    expect(off.ready()).toMatchObject({ interruptResponse: false });
  });

  it('journey: speech, mute, typed constraint with a selected mail, explicit unmute, spoken follow-up on one socket, one history row each', async () => {
    const b = await bridge();
    await b.open();
    // Muted-first: Dan selects a mail and types before any audio. The first typed frame binds the call and carries the selection.
    b.transport.send({ type: 'jarvis.microphone.muted' });
    const selection = { accountId: 'account', threadId: 'thread', messageId: 'syntheticPrivateMailId', revision: 'v1' };
    b.transport.selectMail(selection);
    const constraint = 'Keep it under two hours and not on Friday.';
    const first = crypto.randomUUID();
    expect(await b.text(first, constraint)).toMatchObject({ status: 'accepted' });
    const typedFrame = b.wire.find(w => w.frame.type === 'jarvis.voice.input_text')!.frame;
    expect(Object.keys(typedFrame).sort()).toEqual(['clientMessageId', 'mailSelection', 'text', 'type', 'windowsOrigin']);
    expect(typedFrame.mailSelection).toEqual(selection);
    expect(b.appends()).toBe(0);
    expect(b.audioFrames()).toEqual([]);
    expect(b.writes).toEqual([{ role: 'dan', text: constraint }]);
    expect(b.typedItems()).toHaveLength(1);
    b.reply('resp_ack', 'Understood, no Friday and under two hours.');
    await until(() => b.writes.length === 2, 'typed reply saved');

    // Revoking the selection reaches the relay as an update before anything else can use it.
    b.transport.selectMail(null);
    await until(() => b.events.length > 0 && b.wire.some(w => w.frame.type === 'jarvis.voice.windows.context'), 'selection revoked');
    expect(b.wire.find(w => w.frame.type === 'jarvis.voice.windows.context')!.frame).toMatchObject({ mailSelection: null });

    // Explicit unmute: microphone.active precedes the first audio, which names nothing again.
    b.transport.send({ type: 'jarvis.microphone.active' });
    await b.speak('item_follow', 'Go ahead and book it');
    const order = b.wire.map(w => String(w.frame.type));
    expect(order.indexOf('jarvis.microphone.active')).toBeGreaterThan(-1);
    expect(order.indexOf('jarvis.voice.input_audio.append')).toBeGreaterThan(order.indexOf('jarvis.microphone.active'));
    const firstAudio = b.audioFrames()[0]!.frame;
    expect(Object.keys(firstAudio).filter(key => !['type', 'audio', 'timingVersion'].includes(key))).toEqual([]);
    b.provider({ type: 'response.created', response: { id: 'resp_tool' } });
    b.provider({
      type: 'response.done',
      response: { id: 'resp_tool', status: 'completed', output: [{ type: 'function_call', call_id: 'call_book', name: VOICE_TOOL_ASK_JARVIS, arguments: JSON.stringify({ request: 'book it' }) }] },
    });
    await until(() => b.piInputs.length === 1, 'spoken follow-up PI turn');
    expect(b.piInputs[0]!.voiceConversationContext).toContain(`Dan: ${constraint}`);
    expect(b.writes.filter(w => w.role === 'dan').map(w => w.text)).toEqual([constraint, 'Go ahead and book it']);
    expect(b.connects).toHaveLength(1);
    expect(b.providerSockets).toHaveLength(1);
    expect(b.typedItems()).toHaveLength(1);
    expect(b.closes).toEqual([]);
    expect(JSON.stringify([b.providerEvents, b.maiEvents])).not.toContain(selection.messageId);
  });

  it('with interruption on, an accepted Send cancels the spoken reply; with it off, the relay answers busy and cancels nothing', async () => {
    const on = await bridge({ interruptResponse: true });
    await on.open();
    on.transport.send({ type: 'jarvis.microphone.active' });
    await on.speak('item_talk', 'Tell me the news');
    await on.playing('resp_news');
    expect(await on.text(crypto.randomUUID(), 'Actually, what is the weather?')).toMatchObject({ status: 'accepted' });
    expect(on.providerEvents.filter(e => e.type === 'response.cancel')).toHaveLength(1);
    expect(on.events.some(e => e.type === 'jarvis.voice.response.cancelled')).toBe(true);
    expect(on.typedItems()).toHaveLength(1);

    const off = await bridge({ interruptResponse: false });
    await off.open();
    off.transport.send({ type: 'jarvis.microphone.active' });
    await off.speak('item_talk', 'Tell me the news');
    await off.playing('resp_news');
    const id = crypto.randomUUID();
    expect(await off.text(id, 'Actually, what is the weather?')).toMatchObject({ status: 'rejected', reason: 'busy' });
    expect(off.providerEvents.some(e => e.type === 'response.cancel')).toBe(false);
    expect(off.typedItems()).toHaveLength(0);
    expect(off.writes.some(w => w.text.includes('weather'))).toBe(false);
    expect(off.closes).toEqual([]);
  });

  // Race boundaries of the tagged response.create (backend 728fed0c8 and later): every create carries a metadata tag the provider echoes.
  const OLD_AUDIO = Buffer.alloc(64, 9).toString('base64');
  // The relay names audio by its own output group, not the provider's response id, so audio is counted per phase.
  const audioOf = (b: Awaited<ReturnType<typeof bridge>>) => b.events.filter(e => e.type === 'jarvis.voice.audio.delta').length;

  it('correction during playback: old audio stops, the tagged create is echoed, the new reply plays before a delayed receipt, one history row per turn', async () => {
    const b = await bridge({ interruptResponse: true });
    await b.open();
    b.transport.send({ type: 'jarvis.microphone.active' });
    await b.speak('item_talk', 'Plan my Friday trip to Aarhus.');
    await b.playing('resp_old');
    const oldBefore = audioOf(b);
    expect(oldBefore).toBeGreaterThan(0);
    const release = b.holdWrites();
    let receipt: Frame | undefined;
    void (b.transport.sendText(crypto.randomUUID(), 'No trains before nine.') as Promise<Frame>).then(r => { receipt = r; });
    await until(() => b.cancels().length === 1, 'the old reply cancelled');
    expect(b.cancels()[0]).toEqual({ type: 'response.cancel' });
    expect(b.creates()).toHaveLength(0);
    // Late audio of the cancelled reply, then its terminal: the audio never reaches the client and the create is released.
    b.provider({ type: 'response.output_audio.delta', response_id: 'resp_old', delta: OLD_AUDIO });
    b.provider({ type: 'response.done', response: { id: 'resp_old', status: 'cancelled' } });
    await until(() => b.creates().length === 1, 'the tagged create');
    await settle(live);
    expect(audioOf(b)).toBe(oldBefore);
    const create = b.creates()[0]!;
    expect(typeof b.tagOf(0)).toBe('string');
    expect(create.event_id).toBe(b.tagOf(0));
    // The new reply arrives while the typed turn is still being stored: the receipt is delayed, the reply is not.
    b.reply('resp_new', 'Understood: no trains before nine.');
    await until(() => audioOf(b) === oldBefore + 1, 'new audio before the receipt');
    expect(receipt).toBeUndefined();
    expect(b.writes.filter(w => w.text.includes('trains'))).toEqual([]);
    release();
    await until(() => receipt !== undefined, 'the delayed receipt');
    expect(receipt).toMatchObject({ status: 'accepted' });
    await until(() => b.writes.length === 3, 'both turns stored');
    expect(b.writes.map(w => w.role + ':' + w.text)).toEqual([
      'dan:Plan my Friday trip to Aarhus.', 'dan:No trains before nine.', 'jarvis:Understood: no trains before nine.',
    ].filter(Boolean));
    expect(b.typedItems()).toHaveLength(1);
    expect(b.wire.filter(w => w.frame.type === 'jarvis.voice.input_text')).toHaveLength(1);
    expect(b.creates()).toHaveLength(1);
    expect(b.logs.join('')).not.toContain('voice.response_create_unanswered');
    expect(b.closes).toEqual([]);
    expect(b.connects).toHaveLength(1);
  });

  it('a cancelled reply whose terminal never arrives does not hold the typed reply back for the rest of the call', async () => {
    const b = await bridge({ interruptResponse: true });
    await b.open();
    b.transport.send({ type: 'jarvis.microphone.active' });
    await b.speak('item_talk', 'Plan my Friday trip.');
    await b.playing('resp_stuck');
    expect(await b.text(crypto.randomUUID(), 'Make it two nights.')).toMatchObject({ status: 'accepted' });
    expect(b.creates()).toHaveLength(0);
    await until(() => b.creates().length === 1, 'the create released by the terminal watchdog');
    expect(b.logs.join('')).toContain('voice.response_terminal_missing');
    const before = audioOf(b);
    b.reply('resp_after', 'Two nights it is.');
    await until(() => audioOf(b) === before + 1, 'the typed reply plays');
    expect(b.closes).toEqual([]);
  });

  it('a create that went unanswered and answers late is cancelled by id and never touches the reply Dan is hearing', async () => {
    const b = await bridge({ interruptResponse: true });
    await b.open();
    expect(await b.text(crypto.randomUUID(), 'Say hello.')).toMatchObject({ status: 'accepted' });
    await until(() => b.creates().length === 1, 'the first create');
    const staleTag = b.tagOf(0)!;
    await until(() => b.logs.join('').includes('voice.response_create_unanswered'), 'the watchdog giving up on the create');
    await b.playing('resp_speech');
    const before = audioOf(b);
    // The provider finally answers the abandoned create.
    b.provider({ type: 'response.created', response: { id: 'resp_orphan', metadata: { jarvis_create: staleTag } } });
    b.provider({ type: 'response.output_audio.delta', response_id: 'resp_orphan', delta: OLD_AUDIO });
    await until(() => b.cancels().some(c => c.response_id === 'resp_orphan'), 'the orphan cancelled by id');
    await settle(live);
    expect(b.cancels().filter(c => c.response_id === undefined)).toEqual([]);
    expect(audioOf(b)).toBe(before);
    b.provider({ type: 'response.output_audio.delta', response_id: 'resp_speech', delta: OLD_AUDIO });
    await until(() => audioOf(b) === before + 1, 'the reply Dan hears carries on');
    expect(b.closes).toEqual([]);
  });

  it('assesses the window before the provider has echoed a tag: an untagged response.created is bound to the create in flight', async () => {
    const b = await bridge({ interruptResponse: true, echoVerified: false });
    await b.open();
    expect(await b.text(crypto.randomUUID(), 'Say hello.')).toMatchObject({ status: 'accepted' });
    await until(() => b.creates().length === 1, 'the create');
    // A provider that has never echoed a tag: the reply arrives untagged and is taken as the create's own, as before the tag existed.
    b.provider({ type: 'response.created', response: { id: 'resp_plain' } });
    b.provider({ type: 'response.output_audio.delta', response_id: 'resp_plain', delta: OLD_AUDIO });
    await until(() => audioOf(b) === 1, 'the untagged reply playing');
    expect(b.logs.join('')).toContain('voice.response_metadata_not_echoed');
    expect(b.cancels()).toEqual([]);
    // Risk: had that untagged response been provider-initiated, the typed reply's own tagged response.created now arrives with no create
    // in flight and is cancelled by id, so the typed reply would be lost until the next turn.
    b.provider({ type: 'response.created', response: { id: 'resp_real', metadata: { jarvis_create: b.tagOf(0) } } });
    await until(() => b.cancels().some(c => c.response_id === 'resp_real'), 'the late tagged response cancelled by id');
    expect(b.closes).toEqual([]);
  });
});

// Release-acceptance expectations for switching between typing and speech: what Dan expects, not what a given backend does. They are
// off by default (the default suite must stay green on the pinned relay) and run with `--red`, which reports them apart from the rest.
// A case that fails there is a defect in the relay at that revision, not a flaw in the test: each one states the behaviour it needs.
const SPOKEN = 'Spoken: add a hotel near the station.';
const TYPED = 'Typed: move it to Tuesday.';
const FOLLOW = 'Spoken: and book it for two nights.';
const SECOND = 'Typed: and make it two nights.';
const settingNames = [['interruptions on', true], ['interruptions off', false]] as const;
type Bridge = Awaited<ReturnType<typeof bridge>>;
// Shared by the tail, stall and round-trip groups: audio on the relay's own 24 kHz/16-bit scale, and the relay's frames to the renderer by kind.
const pcm = (seconds: number) => Buffer.alloc(seconds * 48_000, 3).toString('base64');
const idle = async (ms: number) => { clock.runTo(clock.now() + ms); await settle(live); };
const completed = (b: Bridge) => b.events.filter(e => e.type === 'jarvis.voice.response.completed').map(e => e.responseId as string);
const cancelled = (b: Bridge) => b.events.filter(e => e.type === 'jarvis.voice.response.cancelled').map(e => e.responseId as string);
const audioFrames = (b: Bridge) => b.events.filter(e => e.type === 'jarvis.voice.audio.delta').length;
const lastProvider = (b: Bridge, event: Frame) => b.providerSockets.at(-1)!.send(JSON.stringify(event));
const cut = async (b: Bridge, item: string) => { lastProvider(b, { type: 'input_audio_buffer.speech_started', item_id: item }); await settle(live); };
const finish = async (b: Bridge, id: string, seconds: number) => {
  const before = completed(b).length;
  lastProvider(b, { type: 'response.created', response: { id } });
  if (seconds > 0) lastProvider(b, { type: 'response.output_audio.delta', response_id: id, delta: pcm(seconds) });
  lastProvider(b, { type: 'response.output_audio_transcript.done', response_id: id, transcript: seconds > 0 ? 'One, two, three.' : 'Noted.' });
  lastProvider(b, { type: 'response.done', response: { id, status: 'completed' } });
  await until(() => completed(b).length > before, `${id} completed`);
  return completed(b).at(-1)!;
};
const counted = async (b: Bridge, seconds = 5) => {
  b.transport.send({ type: 'jarvis.microphone.active' });
  await b.speak('item_count', 'Count to 10');
  return finish(b, 'resp_count', seconds);
};
const eventually = async (check: () => boolean, attempts = 60) => {
  try { await until(check, 'condition', attempts); return true; } catch { return false; }
};
const heard = (b: Bridge) => b.events.filter(e => e.type === 'jarvis.voice.audio.delta').length;
// Audio that can be told apart: every delta of one answer carries the same byte, so a test can say whose sound was played.
const PCM = { late: 0x22, second: 0x33, follow: 0x44, spoken: 0x55, typed: 0x66, cont: 0x77 } as const;
const heardBytes = (b: Bridge) => b.events.filter(e => e.type === 'jarvis.voice.audio.delta').map(e => Buffer.from(String(e.delta), 'base64')[0]!);
const playPcm = (b: Bridge, id: string, byte: number) => b.provider({ type: 'response.output_audio.delta', response_id: id, delta: Buffer.alloc(64, byte).toString('base64') });
// The provider echoes the metadata of the create at `index`, as the real Realtime API does for the create it answers.
const echoCreate = (b: Bridge, index: number, id: string) => b.provider({
  type: 'response.created', response: { id, metadata: (b.creates()[index]!.response as { metadata?: Frame }).metadata },
});
const tags = (b: Bridge) => [...new Set(b.logs.join('').match(/voice\.[a-z_]+/g) ?? [])];
// What the relay itself answered for one typed Send id (a refusal and a later acceptance of the same id are two receipts, never one replaced by the other).
const receiptsOf = (b: Bridge, id: string) => b.relayOut
  .filter(r => r.frame.type === 'jarvis.voice.input_text.receipt' && r.frame.clientMessageId === id).map(r => r.frame.status as string);
const inputTextFrames = (b: Bridge) => b.wire.filter(w => w.frame.type === 'jarvis.voice.input_text');
const unavailables = (b: Bridge) => b.relayOut.filter(r => r.frame.type === 'jarvis.voice.reply.unavailable').map(r => r.frame);
const targetedCancels = (b: Bridge) => b.cancels().filter(c => c.response_id !== undefined);
const typedLogs = (b: Bridge) => b.records().filter(r => r.msg === 'voice.typed_input');
const ask = (id: string, call: string) => {
  const done = { type: 'function_call', call_id: call, name: VOICE_TOOL_ASK_JARVIS, arguments: JSON.stringify({ request: 'do it' }) };
  return { type: 'response.done', response: { id, status: 'completed', output: [done] } };
};
describe.skipIf(process.env.JARVIS_BRIDGE_RED !== '1')('race expectations: typing and speech keep their own meaning', () => {
  const trace = (label: string, b: Bridge, extra: Record<string, unknown> = {}) => console.log(`RED-TRACE ${label} ${JSON.stringify({
    heard: heard(b), cancels: b.cancels().map(c => c.response_id ?? 'bare'), pi: b.piInputs.map(p => p.text), closes: b.closes, logs: tags(b), ...extra,
  })}`);
  // A typed turn that is answered completely: the provider has echoed a tag once.
  const warm = async (b: Bridge) => {
    expect(await b.text(crypto.randomUUID(), 'Warm-up.')).toMatchObject({ status: 'accepted' });
    b.reply('resp_warm', 'Noted.');
    await until(() => b.writes.length === 2, 'the warm-up turn stored');
  };

  // Dan speaks while a typed turn's create is still waiting for its answer; the provider's own (untagged) reply then arrives.
  const matrix = settingNames.flatMap(([name, interrupt]) => [[`${name}, before the first tag echo`, interrupt, 'before'], [`${name}, after the first tag echo`, interrupt, 'after']] as const);
  it.each(matrix)(
    'speech while a typed reply is pending, %s: the spoken reply is heard and does the spoken work',
    async (_name, interrupt, phase) => {
      const b = await bridge({ interruptResponse: interrupt, echoVerified: phase === 'after' });
      await b.open();
      b.transport.send({ type: 'jarvis.microphone.active' });
      if (phase === 'after') await warm(b);
      const creates = b.creates().length;
      expect(await b.text(crypto.randomUUID(), TYPED)).toMatchObject({ status: 'accepted' });
      await until(() => b.creates().length === creates + 1, 'the typed create');
      await b.speak('item_spoken', SPOKEN);
      const mark = b.providerEvents.length, before = heard(b);
      b.provider({ type: 'response.created', response: { id: 'resp_speech' } });
      b.provider({ type: 'response.output_audio.delta', response_id: 'resp_speech', delta: b.audio });
      const played = await eventually(() => heard(b) > before);
      b.provider(ask('resp_speech', 'call_speech'));
      const worked = await eventually(() => b.piInputs.length >= 1);
      trace(`speech-during-typed interrupt=${interrupt} ${phase}-echo`, b, { playedSpeech: played, speechCancelled: b.providerEvents.slice(mark).filter(e => e.type === 'response.cancel').length });
      expect(b.providerEvents.slice(mark).filter(e => e.type === 'response.cancel' && (e.response_id === undefined || e.response_id === 'resp_speech'))).toEqual([]);
      expect(played).toBe(true);
      expect(worked).toBe(true);
      expect(b.piInputs.map(p => p.text)).toEqual([SPOKEN]);
      expect(b.closes).toEqual([]);
    });

  // Dan unmutes at once after Send, before the typed create is answered, then speaks.
  it.each(matrix)(
    'explicit unmute racing a typed create, %s: the spoken reply is heard and does the spoken work',
    async (_name, interrupt, phase) => {
      const b = await bridge({ interruptResponse: interrupt, echoVerified: phase === 'after' });
      await b.open();
      b.transport.send({ type: 'jarvis.microphone.muted' });
      if (phase === 'after') await warm(b);
      const creates = b.creates().length;
      let receipt: Frame | undefined;
      void (b.transport.sendText(crypto.randomUUID(), TYPED) as Promise<Frame>).then(r => { receipt = r; });
      b.transport.send({ type: 'jarvis.microphone.active' });
      await until(() => b.creates().length === creates + 1 && receipt !== undefined, 'the typed create and its receipt');
      await b.speak('item_spoken', SPOKEN);
      const before = heard(b);
      b.provider({ type: 'response.created', response: { id: 'resp_speech' } });
      b.provider({ type: 'response.output_audio.delta', response_id: 'resp_speech', delta: b.audio });
      const played = await eventually(() => heard(b) > before);
      b.provider(ask('resp_speech', 'call_speech'));
      const worked = await eventually(() => b.piInputs.length >= 1);
      trace(`unmute-race interrupt=${interrupt} ${phase}-echo`, b, { playedSpeech: played, receipt: (receipt as Frame | undefined)?.status });
      expect(played).toBe(true);
      expect(worked).toBe(true);
      expect(b.piInputs.map(p => p.text)).toEqual([SPOKEN]);
      expect(receipt).toMatchObject({ status: 'accepted' });
      expect(b.closes).toEqual([]);
    });

  // Typing and speech alternate; each turn's reply and each piece of work belongs to the turn that asked.
  it.each(settingNames)('alternating typed and spoken turns from the first turn, %s: one history row and one piece of work per turn, none borrowing another turn\'s words', async (_name, interrupt) => {
    const b = await bridge({ interruptResponse: interrupt });
    await b.open();
    b.transport.send({ type: 'jarvis.microphone.active' });
    expect(await b.text(crypto.randomUUID(), TYPED)).toMatchObject({ status: 'accepted' });
    b.reply('resp_typed', 'Moved to Tuesday.');
    await until(() => b.writes.length === 2, 'the typed turn stored');
    await b.speak('item_spoken', SPOKEN);
    b.provider({ type: 'response.created', response: { id: 'resp_spoken' } });
    b.provider(ask('resp_spoken', 'call_spoken'));
    const worked = await eventually(() => b.piInputs.length === 1);
    trace(`alternating interrupt=${interrupt}`, b, { writes: b.writes.map(w => `${w.role}:${w.text.slice(0, 12)}`) });
    expect(worked).toBe(true);
    expect(b.piInputs.map(p => p.text)).toEqual([SPOKEN]);
    expect(b.writes.filter(w => w.role === 'dan').map(w => w.text)).toEqual([TYPED, SPOKEN]);
    expect(b.typedItems()).toHaveLength(1);
    expect(b.closes).toEqual([]);
  });

  // A create the provider never answers must not leave the call unable to take typed text. The first create is released at its 10 s timeout and
  // not sent again; the next Send is accepted at that moment and its create carries a tag of its own. The provider then answers the SECOND create
  // by explicitly echoing the second create's own metadata (the default reply helper would take the first create's), and the FIRST create's late
  // answer arrives under its actual original tag with audio that can be told apart: it must be cancelled by id and never heard.
  it.each(settingNames)('after a create the provider never answers, %s: the next Send is accepted and answered', async (_name, interrupt) => {
    const b = await bridge({ interruptResponse: interrupt });
    await b.open();
    b.transport.send({ type: 'jarvis.microphone.active' });
    const startedAt = clock.now();
    expect(await b.text(crypto.randomUUID(), TYPED)).toMatchObject({ status: 'accepted' });
    await until(() => b.creates().length === 1, 'the first create');
    await until(() => b.logs.join('').includes('voice.response_create_unanswered'), 'the watchdog giving up');
    await settle(live);
    const timeoutAfterMs = clock.now() - startedAt;
    const createsAtTimeout = b.creates().length;
    const second = await b.text(crypto.randomUUID(), SECOND);
    const acceptedAfterMs = clock.now() - startedAt;
    await until(() => b.creates().length === 2, 'the second create');
    const firstTag = b.tagOf(0), secondTag = b.tagOf(1);
    // The first create answers late, under its own tag, while the second create is in flight.
    echoCreate(b, 0, 'resp_first_late');
    playPcm(b, 'resp_first_late', PCM.late);
    await settle(live);
    const lateCancelledById = b.cancels().some(c => c.response_id === 'resp_first_late');
    const lateHeard = heardBytes(b).filter(byte => byte === PCM.late).length;
    // The second create is answered: its own tag is echoed.
    echoCreate(b, 1, 'resp_second');
    playPcm(b, 'resp_second', PCM.second);
    const secondHeard = await eventually(() => heardBytes(b).includes(PCM.second));
    b.provider(ask('resp_second', 'call_second'));
    const worked = await eventually(() => b.piInputs.length >= 1);
    // Replay of the same call, and the call on the late response, run nothing more.
    b.provider(ask('resp_second', 'call_second'));
    b.provider(ask('resp_first_late', 'call_first_late'));
    await settle(live);
    const piAfterReplay = b.piInputs.length;
    // A spoken follow-up on the same call, in the same conversation as the typed constraint.
    await b.speak('item_follow', FOLLOW);
    b.provider({ type: 'response.created', response: { id: 'resp_follow' } });
    playPcm(b, 'resp_follow', PCM.follow);
    const followHeard = await eventually(() => heardBytes(b).includes(PCM.follow));
    b.provider(ask('resp_follow', 'call_follow'));
    const followWorked = await eventually(() => b.piInputs.length >= 2);
    trace(`unanswered-create interrupt=${interrupt}`, b, {
      timeoutAfterMs, acceptedAfterMs, createsAtTimeout, second: second.status, reason: second.reason, distinctTags: firstTag !== secondTag,
      lateCancelledById, lateHeard, secondHeard, heardBytes: heardBytes(b), piAfterReplay, followHeard, followWorked,
      sessions: [...new Set(b.piInputs.map(p => p.sessionId))],
    });
    expect(timeoutAfterMs).toBe(10_000);
    expect(createsAtTimeout).toBe(1);
    expect(second).toMatchObject({ status: 'accepted' });
    expect(acceptedAfterMs).toBe(10_000);
    expect(firstTag).toBeDefined();
    expect(secondTag).toBeDefined();
    expect(secondTag).not.toBe(firstTag);
    expect(lateCancelledById).toBe(true);
    expect(lateHeard).toBe(0);
    expect(secondHeard).toBe(true);
    expect(worked).toBe(true);
    expect(piAfterReplay).toBe(1);
    expect(followHeard).toBe(true);
    expect(followWorked).toBe(true);
    // Only the new answer and the follow-up were audible, each once; the stale answer left no sound.
    expect(heardBytes(b)).toEqual([PCM.second, PCM.follow]);
    expect(b.cancels().map(c => c.response_id ?? 'bare')).toEqual(['resp_first_late']);
    expect(b.piInputs.map(p => p.text)).toEqual([SECOND, FOLLOW]);
    expect(new Set(b.piInputs.map(p => p.sessionId)).size).toBe(1);
    expect(b.writes.filter(w => w.role === 'dan').map(w => w.text)).toEqual([TYPED, SECOND, FOLLOW]);
    expect(tags(b)).not.toContain('voice.upstream_event_error');
    expect(b.closes).toEqual([]);
  });

  // The provider's late error about a create the relay already gave up on ends nothing.
  it.each([['with the abandoned create\'s event id', true], ['without an event id', false]] as const)('a late provider error about an abandoned create, %s, does not end the call', async (_name, named) => {
    const b = await bridge({ interruptResponse: true });
    await b.open();
    expect(await b.text(crypto.randomUUID(), TYPED)).toMatchObject({ status: 'accepted' });
    await until(() => b.creates().length === 1, 'the first create');
    const abandoned = b.tagOf(0)!;
    await until(() => b.logs.join('').includes('voice.response_create_unanswered'), 'the watchdog giving up');
    b.provider({ type: 'error', ...(named ? { event_id: abandoned } : {}), error: { type: 'invalid_request_error', code: 'conversation_already_has_active_response', message: 'Conversation already has an active response in progress.' } });
    await settle(live);
    const closed = await eventually(() => b.closes.length > 0, 8);
    trace(`late-error ${named ? 'named' : 'unnamed'}`, b, { closed });
    expect(b.closes).toEqual([]);
    // The call carries on: Dan can still type and hear the answer.
    expect(await b.text(crypto.randomUUID(), 'Typed: still there?')).toMatchObject({ status: 'accepted' });
  });
});

// Old-strategy characterisation (backend c41599e58 only): an ambiguous reply is cancelled by id and replaced by a tagged create for the waiting
// spoken turn, and an unanswered typed create is sent again once. Later pins bind the reply to the waiting spoken turn and release at once, so these
// cases fail there by design (their expectations are the old timing, not a regression); the `--bind` cases cover the later behaviour. They stay as they
// were to keep the earlier results comparable. The relay cancels the ambiguous output and requests a replacement; these cases feed that replacement,
// the original create's answer and a late echo of it, then a spoken follow-up, and require the audible reply and the PI input to belong to the right turn.
// Opt-in like the race expectations (`--replacement`); they report what the relay did, so a failure is a precise outcome and not a flake.
describe.skipIf(process.env.JARVIS_BRIDGE_REPLACEMENT !== '1')('replacement expectations: an ambiguous reply is replaced, never guessed', () => {
  const trace = (label: string, b: Bridge, extra: Record<string, unknown> = {}) => console.log(`REPL-TRACE ${label} ${JSON.stringify({
    heard: heard(b), cancels: b.cancels().map(c => c.response_id ?? 'bare'), creates: b.creates().length, pi: b.piInputs.map(p => p.text),
    dan: b.writes.filter(w => w.role === 'dan').map(w => w.text.slice(0, 8)), closes: b.closes, logs: tags(b), ...extra,
  })}`);
  const echoAt = (b: Bridge, index: number, id: string) => b.provider({
    type: 'response.created', response: { id, metadata: (b.creates()[index]!.response as { metadata?: Frame }).metadata },
  });
  const play = (b: Bridge, id: string) => b.provider({ type: 'response.output_audio.delta', response_id: id, delta: b.audio });
  const step = async () => { await settle(live); const next = clock.nextDeadline(); if (next !== undefined) clock.runTo(next); await settle(live); };
  const cases = settingNames.flatMap(([name, interrupt]) => ([['speech', false], ['explicit unmute', true]] as const).flatMap(([how, unmute]) =>
    (['answered', 'never answered'] as const).map(original => [`${name}, ${how}, original ${original}`, interrupt, unmute, original] as const)));

  it.each(cases)('%s: the spoken replacement is heard and does the spoken work, the original and stale audio do not, a follow-up is not dropped',
    async (label, interrupt, unmute, original) => {
      const b = await bridge({ interruptResponse: interrupt, echoVerified: false });
      await b.open();
      b.transport.send({ type: unmute ? 'jarvis.microphone.muted' : 'jarvis.microphone.active' });
      let receipt: Frame | undefined;
      void (b.transport.sendText(crypto.randomUUID(), TYPED) as Promise<Frame>).then(r => { receipt = r; });
      if (unmute) b.transport.send({ type: 'jarvis.microphone.active' });
      await until(() => b.creates().length === 1 && receipt !== undefined, 'the typed create and its receipt');
      await b.speak('item_spoken', SPOKEN);
      // The provider answers Dan's speech by itself before it has ever echoed a tag.
      const base = heard(b);
      b.provider({ type: 'response.created', response: { id: 'resp_amb' } });
      b.provider({ type: 'response.output_audio.delta', response_id: 'resp_amb', delta: b.audio });
      const ambCancelled = await eventually(() => b.cancels().some(c => c.response_id === 'resp_amb'));
      b.provider({ type: 'response.done', response: { id: 'resp_amb', status: 'cancelled' } });
      await settle(live);
      const ambHeard = heard(b) - base;
      const startedAt = clock.now();
      let originalHeard = 0;
      if (original === 'answered') {
        echoAt(b, 0, 'resp_orig');
        play(b, 'resp_orig');
        await settle(live);
        originalHeard = heard(b) - base;
        b.provider({ type: 'response.done', response: { id: 'resp_orig', status: 'completed' } });
        await settle(live);
      }
      // The next create after the original is the replacement, unless the relay gave up on the original without releasing it: then it first sends
      // the original again (once), which the provider answers as the typed reply, and the replacement follows.
      const seen: string[] = [];
      let replacement = -1;
      let retryIndex = -1;
      let retryHeard = false;
      for (let guard = 0; guard < 12 && replacement < 0; guard += 1) {
        const target = retryIndex < 0 ? 1 : 2;
        if (b.creates().length > target) {
          const retried = retryIndex < 0 && original === 'never answered' && tags(b).includes('voice.response_create_unanswered') &&
            !tags(b).includes('voice.response_create_released');
          if (!retried) { replacement = target; break; }
          retryIndex = target;
          const beforeRetry = heard(b);
          echoAt(b, retryIndex, 'resp_retry');
          play(b, 'resp_retry');
          await settle(live);
          retryHeard = heard(b) > beforeRetry;
          b.provider({ type: 'response.done', response: { id: 'resp_retry', status: 'completed' } });
          await settle(live);
          continue;
        }
        seen.push(`${clock.now() - startedAt}ms:${b.creates().length}creates`);
        await step();
      }
      const replacementAt = clock.now() - startedAt;
      expect(replacement).toBeGreaterThanOrEqual(0);
      const beforeRepl = heard(b);
      echoAt(b, replacement, 'resp_repl');
      play(b, 'resp_repl');
      const replHeard = await eventually(() => heard(b) > beforeRepl);
      b.provider(ask('resp_repl', 'call_repl'));
      const worked = await eventually(() => b.piInputs.length >= 1);
      // Replay and stale work: the same call again, and the call on the cancelled ambiguous response, run nothing more.
      b.provider(ask('resp_repl', 'call_repl'));
      b.provider(ask('resp_amb', 'call_amb'));
      await settle(live);
      const piAfterReplay = b.piInputs.length;
      // The original create answers late, under its own tag: it answers nobody and is cancelled by id without being heard.
      const beforeLate = heard(b);
      echoAt(b, 0, 'resp_late');
      play(b, 'resp_late');
      await settle(live);
      const lateHeard = heard(b) - beforeLate;
      const lateCancelledById = b.cancels().some(c => c.response_id === 'resp_late');
      // A spoken follow-up on the same socket, answered by the provider itself, once a tag has been echoed.
      b.provider({ type: 'response.done', response: { id: 'resp_late', status: 'cancelled' } });
      await b.speak('item_follow', FOLLOW);
      const beforeFollow = heard(b);
      b.provider({ type: 'response.created', response: { id: 'resp_follow' } });
      play(b, 'resp_follow');
      const followHeard = await eventually(() => heard(b) > beforeFollow);
      b.provider(ask('resp_follow', 'call_follow'));
      const followWorked = await eventually(() => b.piInputs.length >= 2);
      trace(label, b, {
        ambCancelledById: ambCancelled, ambHeard, originalHeard, replacementIndex: replacement, replacementAfterMs: replacementAt, createsSeen: seen,
        sent: b.providerEvents.filter(e => e.type === 'conversation.item.create' || e.type === 'response.create' || e.type === 'response.cancel')
          .map(e => e.type === 'response.create' ? `create:${String((e.response as { metadata?: { jarvis_create?: string } }).metadata?.jarvis_create ?? '-').slice(-4)}` : String(e.type).slice(9, 13)),
        replHeard, retryIndex, retryHeard, piAfterReplay, lateCancelledById, lateHeard, followHeard, followWorked,
        bareCancels: b.cancels().filter(c => c.response_id === undefined).length,
      });
      expect(ambCancelled).toBe(true);
      expect(ambHeard).toBe(0);
      expect(replHeard).toBe(true);
      expect(worked).toBe(true);
      expect(b.piInputs.map(p => p.text).slice(0, 1)).toEqual([SPOKEN]);
      expect(piAfterReplay).toBe(1);
      expect(lateCancelledById).toBe(true);
      expect(lateHeard).toBe(0);
      expect(followHeard).toBe(true);
      expect(followWorked).toBe(true);
      expect(b.piInputs.map(p => p.text)).toEqual([SPOKEN, FOLLOW]);
      expect(b.writes.filter(w => w.role === 'dan').map(w => w.text)).toEqual([TYPED, SPOKEN, FOLLOW]);
      expect(b.closes).toEqual([]);
    });
});

// How long a typed Send stays refused after a create the provider never answers, and whether the call recovers by itself.
describe.skipIf(process.env.JARVIS_BRIDGE_REPLACEMENT !== '1')('replacement expectations: unanswered create, automatic retry and the next Send', () => {
  const trace = (label: string, b: Bridge, extra: Record<string, unknown> = {}) => console.log(`REPL-TRACE ${label} ${JSON.stringify({
    heard: heard(b), creates: b.creates().length, closes: b.closes, logs: tags(b), ...extra,
  })}`);
  const echoAt = (b: Bridge, index: number, id: string) => b.provider({
    type: 'response.created', response: { id, metadata: (b.creates()[index]!.response as { metadata?: Frame }).metadata },
  });
  // Tries a Send at the start and after every relay deadline until one is accepted; records when each was refused.
  const untilAccepted = async (b: Bridge, text: string) => {
    const startedAt = clock.now();
    const attempts: string[] = [];
    for (let guard = 0; guard < 8; guard += 1) {
      const result = await b.text(crypto.randomUUID(), text);
      attempts.push(`${clock.now() - startedAt}ms:${String(result.status)}${result.reason ? `/${String(result.reason)}` : ''}:${b.creates().length}creates`);
      if (result.status === 'accepted') return { attempts, acceptedAfterMs: clock.now() - startedAt };
      await settle(live);
      const next = clock.nextDeadline();
      if (next === undefined) break;
      clock.runTo(next);
      await settle(live);
    }
    return { attempts, acceptedAfterMs: undefined };
  };

  it.each(settingNames)('%s: the call recovers by itself, the next Send is accepted within two reply waits and answered once', async (_name, interrupt) => {
    const b = await bridge({ interruptResponse: interrupt });
    await b.open();
    expect(await b.text(crypto.randomUUID(), TYPED)).toMatchObject({ status: 'accepted' });
    await until(() => b.creates().length === 1, 'the first create');
    const { attempts, acceptedAfterMs } = await untilAccepted(b, 'Typed: and make it two nights.');
    const created = b.creates().length;
    trace(`recovery interrupt=${interrupt}`, b, { attempts, acceptedAfterMs, tagsDistinct: new Set(b.creates().map((_, i) => b.tagOf(i))).size });
    expect(acceptedAfterMs).toBeDefined();
    expect(acceptedAfterMs!).toBeLessThanOrEqual(2 * 10_000);
    // The provider now answers the create of the accepted Send, once.
    await until(() => b.creates().length >= created, 'the create of the accepted Send');
    const before = heard(b);
    echoAt(b, b.creates().length - 1, 'resp_recovered');
    b.provider({ type: 'response.output_audio.delta', response_id: 'resp_recovered', delta: b.audio });
    expect(await eventually(() => heard(b) === before + 1)).toBe(true);
    b.provider({ type: 'response.done', response: { id: 'resp_recovered', status: 'completed' } });
    expect(await b.text(crypto.randomUUID(), 'Typed: one more thing.')).toMatchObject({ status: 'accepted' });
    expect(b.closes).toEqual([]);
  });

  it.each(settingNames)('%s: the original create answers late, after its retry went out: one reply is heard, none twice', async (_name, interrupt) => {
    const b = await bridge({ interruptResponse: interrupt });
    await b.open();
    expect(await b.text(crypto.randomUUID(), TYPED)).toMatchObject({ status: 'accepted' });
    await until(() => b.creates().length === 1, 'the first create');
    await until(() => b.logs.join('').includes('voice.response_create_unanswered'), 'the first timeout');
    const retried = await eventually(() => b.creates().length === 2, 8);
    const before = heard(b);
    echoAt(b, 0, 'resp_original_late');
    b.provider({ type: 'response.output_audio.delta', response_id: 'resp_original_late', delta: b.audio });
    await settle(live);
    const lateHeard = heard(b) - before;
    b.provider({ type: 'response.done', response: { id: 'resp_original_late', status: 'cancelled' } });
    if (retried) echoAt(b, 1, 'resp_retry');
    b.provider({ type: 'response.output_audio.delta', response_id: 'resp_retry', delta: b.audio });
    await settle(live);
    const retryHeard = heard(b) - before - lateHeard;
    trace(`late-original interrupt=${interrupt}`, b, { retried, lateHeard, retryHeard, cancels: b.cancels().map(c => c.response_id ?? 'bare') });
    expect(retried).toBe(true);
    expect(lateHeard).toBe(0);
    expect(retryHeard).toBe(1);
    expect(b.closes).toEqual([]);
  });
});

// Bind-and-release expectations (backend afed0531e and later). Before any tag echo, an untagged response while a spoken turn waits belongs to that
// spoken turn; the typed create keeps its own claim. A typed create the provider never answers is released at its 10 s timeout and not sent again,
// so the next Send is accepted at once and its create carries a new tag; the first create's late answer (its own, original tag) answers nobody.
// Opt-in (`--bind`); the sounds are distinguishable bytes, so each assertion names whose audio was played.
describe.skipIf(process.env.JARVIS_BRIDGE_BIND !== '1')('bind expectations: a waiting spoken turn owns the first untagged reply, an unanswered typed create is released at once', () => {
  const trace = (label: string, b: Bridge, extra: Record<string, unknown> = {}) => console.log(`BIND-TRACE ${label} ${JSON.stringify({
    heardBytes: heardBytes(b), cancels: b.cancels().map(c => c.response_id ?? 'bare'), creates: b.creates().length, pi: b.piInputs.map(p => p.text),
    closes: b.closes, logs: tags(b), ...extra,
  })}`);
  const matrix = settingNames.flatMap(([name, interrupt]) => ([['speech', false], ['explicit unmute', true]] as const).map(([how, unmute]) => [`${name}, ${how}`, interrupt, unmute] as const));

  // Speech overlaps the first typed create, the provider answers the speech, the typed create is never answered: the second Send is accepted at the
  // timeout, its own answer is the only one heard for it, and the first create's late answer is silent.
  it.each(matrix)('%s: speech before the first echo is heard and does the spoken work, then the typed create is released and the next Send works', async (_label, interrupt, unmute) => {
    const b = await bridge({ interruptResponse: interrupt });
    await b.open();
    b.transport.send({ type: unmute ? 'jarvis.microphone.muted' : 'jarvis.microphone.active' });
    const startedAt = clock.now();
    let receipt: Frame | undefined;
    void (b.transport.sendText(crypto.randomUUID(), TYPED) as Promise<Frame>).then(r => { receipt = r; });
    if (unmute) b.transport.send({ type: 'jarvis.microphone.active' });
    await until(() => b.creates().length === 1 && receipt !== undefined, 'the typed create and its receipt');
    await b.speak('item_spoken', SPOKEN);
    b.provider({ type: 'response.created', response: { id: 'resp_spoken' } });
    playPcm(b, 'resp_spoken', PCM.spoken);
    const spokenHeard = await eventually(() => heardBytes(b).includes(PCM.spoken));
    b.provider(ask('resp_spoken', 'call_spoken'));
    const spokenWorked = await eventually(() => b.piInputs.length >= 1);
    const piAtSpeech = b.piInputs.map(p => p.text);
    // The typed create is never answered: the relay gives up on it after 10 s and does not send it again.
    await until(() => b.logs.join('').includes('voice.response_create_unanswered'), 'the watchdog giving up');
    await settle(live);
    const timeoutAfterMs = clock.now() - startedAt;
    // The spoken work's own continuation (the PI result spoken back) is the only other create the relay may send; the provider answers it.
    const createsAtTimeout = b.creates().length;
    let cont = 'none';
    if (createsAtTimeout === 2) { echoCreate(b, 1, 'resp_cont'); playPcm(b, 'resp_cont', PCM.cont); cont = 'answered'; await settle(live); b.provider({ type: 'response.done', response: { id: 'resp_cont', status: 'completed' } }); await settle(live); }
    const second = await b.text(crypto.randomUUID(), SECOND);
    const acceptedAfterMs = clock.now() - startedAt;
    const secondIndex = createsAtTimeout === 2 ? 2 : 1;
    await until(() => b.creates().length > secondIndex, 'the second typed create');
    echoCreate(b, 0, 'resp_first_late');
    playPcm(b, 'resp_first_late', PCM.late);
    await settle(live);
    const lateCancelledById = b.cancels().some(c => c.response_id === 'resp_first_late');
    echoCreate(b, secondIndex, 'resp_second');
    playPcm(b, 'resp_second', PCM.second);
    const secondHeard = await eventually(() => heardBytes(b).includes(PCM.second));
    b.provider(ask('resp_second', 'call_second'));
    const secondWorked = await eventually(() => b.piInputs.length >= 2);
    b.provider(ask('resp_second', 'call_second'));
    b.provider(ask('resp_first_late', 'call_late'));
    await settle(live);
    const piAfterReplay = b.piInputs.length;
    await b.speak('item_follow', FOLLOW);
    b.provider({ type: 'response.created', response: { id: 'resp_follow' } });
    playPcm(b, 'resp_follow', PCM.follow);
    const followHeard = await eventually(() => heardBytes(b).includes(PCM.follow));
    b.provider(ask('resp_follow', 'call_follow'));
    const followWorked = await eventually(() => b.piInputs.length >= 3);
    trace(`overlap-then-release ${_label}`, b, {
      receipt: receipt?.status, spokenHeard, piAtSpeech, timeoutAfterMs, createsAtTimeout, cont, second: second.status, acceptedAfterMs, secondIndex,
      lateCancelledById, secondHeard, piAfterReplay, followHeard, followWorked, sessions: [...new Set(b.piInputs.map(p => p.sessionId))],
    });
    expect(receipt).toMatchObject({ status: 'accepted' });
    expect(spokenHeard).toBe(true);
    expect(spokenWorked).toBe(true);
    expect(piAtSpeech).toEqual([SPOKEN]);
    expect(timeoutAfterMs).toBe(10_000);
    expect(second).toMatchObject({ status: 'accepted' });
    expect(acceptedAfterMs).toBe(10_000);
    expect(lateCancelledById).toBe(true);
    expect(secondHeard).toBe(true);
    expect(secondWorked).toBe(true);
    expect(piAfterReplay).toBe(2);
    expect(followHeard).toBe(true);
    expect(followWorked).toBe(true);
    expect(heardBytes(b)).toEqual([PCM.spoken, PCM.cont, PCM.second, PCM.follow]);
    expect(b.piInputs.map(p => p.text)).toEqual([SPOKEN, SECOND, FOLLOW]);
    expect(new Set(b.piInputs.map(p => p.sessionId)).size).toBe(1);
    expect(b.writes.filter(w => w.role === 'dan').map(w => w.text)).toEqual([TYPED, SPOKEN, SECOND, FOLLOW]);
    expect(b.closes).toEqual([]);
  });

  // The first create answers late only after the second one has been answered and heard: it is still cancelled by id, silent, and runs nothing.
  it.each(settingNames)('the first create answers after the second was heard, %s: nothing more is heard or run, the follow-up works', async (_name, interrupt) => {
    const b = await bridge({ interruptResponse: interrupt });
    await b.open();
    b.transport.send({ type: 'jarvis.microphone.active' });
    expect(await b.text(crypto.randomUUID(), TYPED)).toMatchObject({ status: 'accepted' });
    await until(() => b.creates().length === 1, 'the first create');
    await until(() => b.logs.join('').includes('voice.response_create_unanswered'), 'the watchdog giving up');
    expect(await b.text(crypto.randomUUID(), SECOND)).toMatchObject({ status: 'accepted' });
    await until(() => b.creates().length === 2, 'the second create');
    echoCreate(b, 1, 'resp_second');
    playPcm(b, 'resp_second', PCM.second);
    expect(await eventually(() => heardBytes(b).includes(PCM.second))).toBe(true);
    b.provider(ask('resp_second', 'call_second'));
    expect(await eventually(() => b.piInputs.length === 1)).toBe(true);
    const before = heardBytes(b).length;
    echoCreate(b, 0, 'resp_first_late');
    playPcm(b, 'resp_first_late', PCM.late);
    await settle(live);
    const lateCancelledById = b.cancels().some(c => c.response_id === 'resp_first_late');
    b.provider(ask('resp_first_late', 'call_late'));
    await settle(live);
    await b.speak('item_follow', FOLLOW);
    b.provider({ type: 'response.created', response: { id: 'resp_follow' } });
    playPcm(b, 'resp_follow', PCM.follow);
    const followHeard = await eventually(() => heardBytes(b).includes(PCM.follow));
    b.provider(ask('resp_follow', 'call_follow'));
    const followWorked = await eventually(() => b.piInputs.length >= 2);
    trace(`late-after-second interrupt=${interrupt}`, b, { lateCancelledById, heardAfterSecond: heardBytes(b).slice(before), followHeard, followWorked });
    expect(lateCancelledById).toBe(true);
    expect(heardBytes(b)).toEqual([PCM.second, PCM.follow]);
    expect(b.piInputs.map(p => p.text)).toEqual([SECOND, FOLLOW]);
    expect(b.writes.filter(w => w.role === 'dan').map(w => w.text)).toEqual([TYPED, SECOND, FOLLOW]);
    expect(b.closes).toEqual([]);
  });

  // Attribution risk when the provider never echoes the create's metadata: nothing tells the first untagged response apart. These cases record what
  // the relay does and assert only what must hold either way (one piece of work, no close); the outcome is in the trace and in the report.
  it.each(settingNames)('no tag echo, %s: the untagged reply to a typed create, with and without Dan speaking meanwhile', async (_name, interrupt) => {
    const alone = await bridge({ interruptResponse: interrupt, echoVerified: false });
    await alone.open();
    alone.transport.send({ type: 'jarvis.microphone.active' });
    expect(await alone.text(crypto.randomUUID(), TYPED)).toMatchObject({ status: 'accepted' });
    await until(() => alone.creates().length === 1, 'the typed create');
    alone.provider({ type: 'response.created', response: { id: 'resp_typed_reply' } });
    playPcm(alone, 'resp_typed_reply', PCM.typed);
    const aloneHeard = await eventually(() => heardBytes(alone).includes(PCM.typed));
    alone.provider(ask('resp_typed_reply', 'call_typed'));
    await eventually(() => alone.piInputs.length >= 1);
    trace(`no-echo typed alone interrupt=${interrupt}`, alone, { aloneHeard });
    expect(alone.piInputs.map(p => p.text)).toEqual([TYPED]);
    expect(alone.closes).toEqual([]);

    const overlap = await bridge({ interruptResponse: interrupt, echoVerified: false });
    await overlap.open();
    overlap.transport.send({ type: 'jarvis.microphone.active' });
    expect(await overlap.text(crypto.randomUUID(), TYPED)).toMatchObject({ status: 'accepted' });
    await until(() => overlap.creates().length === 1, 'the typed create');
    await overlap.speak('item_spoken', SPOKEN);
    // The provider's first untagged response may answer the typed create or the speech; with no echo the relay cannot know which.
    overlap.provider({ type: 'response.created', response: { id: 'resp_first_untagged' } });
    playPcm(overlap, 'resp_first_untagged', PCM.typed);
    const heardFirst = await eventually(() => heardBytes(overlap).includes(PCM.typed));
    overlap.provider(ask('resp_first_untagged', 'call_first'));
    await eventually(() => overlap.piInputs.length >= 1);
    const firstWork = overlap.piInputs.map(p => p.text);
    overlap.provider({ type: 'response.created', response: { id: 'resp_second_untagged' } });
    playPcm(overlap, 'resp_second_untagged', PCM.spoken);
    await eventually(() => heardBytes(overlap).includes(PCM.spoken));
    overlap.provider(ask('resp_second_untagged', 'call_second'));
    await settle(live);
    trace(`no-echo typed+speech interrupt=${interrupt}`, overlap, {
      heardFirst, firstWork, firstWorkOwner: firstWork[0] === SPOKEN ? 'spoken words (the reply may have answered the typed create)' : firstWork[0] === TYPED ? 'typed words' : 'none',
      cancelled: overlap.cancels().map(c => c.response_id ?? 'bare'),
    });
    expect(overlap.closes).toEqual([]);
    expect(overlap.piInputs.length).toBeLessThanOrEqual(2);
  });
});

// Playback-tail expectations (backend 45fe97fd9 and later): once a reply has finished generating but its audio is still playing on the device,
// the relay cancels that reply by its own id when Dan speaks or sends text, and also the newest reply the client was told about. These are the
// frames the Windows renderer must act on by id: the renderer check (scripts/check-chat-voice-typing.cjs) injects frames of exactly this shape.
// The reply's audio is generated far faster than it plays, so the relay's estimate of the playing time is what is tested, on the virtual clock.
// Opt-in (`--tail`); a relay before 0852fc6f5 never cancels a finished reply and fails the first case by design.
describe.skipIf(process.env.JARVIS_BRIDGE_TAIL !== '1')('tail expectations: a finished reply whose audio is still playing is cancelled by its own id', () => {
  const trace = (label: string, b: Bridge, extra: Record<string, unknown> = {}) => console.log(`TAIL-TRACE ${label} ${JSON.stringify({
    completed: completed(b), cancelled: cancelled(b), providerCancels: b.cancels().length, closes: b.closes, ...extra,
  })}`);

  it.each(settingNames)('speech over the queued audio, %s: one cancel by the finished reply\'s id, none for a duplicate, late audio is not forwarded, the spoken turn is answered once', async (_name, interrupt) => {
    const b = await bridge({ interruptResponse: interrupt });
    await b.open();
    const replyId = await counted(b);
    await idle(1_000);
    const audioBefore = audioFrames(b);
    await cut(b, 'item_stop');
    await cut(b, 'item_again');
    expect(cancelled(b)).toEqual(interrupt ? [replyId] : []);
    expect(b.cancels()).toEqual([]);
    const after = b.events.length;
    lastProvider(b, { type: 'response.output_audio.delta', response_id: 'resp_count', delta: pcm(1) });
    await settle(live);
    if (interrupt) expect(b.events.slice(after)).toEqual([]);
    trace(`speech interrupt=${interrupt}`, b, { replyId, audioBefore, audioAfter: audioFrames(b) });
    expect(b.closes).toEqual([]);
  });

  it.each(settingNames)('typed Send over the queued audio, %s: accepted, one cancel by id, the typed words saved once', async (_name, interrupt) => {
    const b = await bridge({ interruptResponse: interrupt });
    await b.open();
    const replyId = await counted(b);
    await idle(1_000);
    expect(await b.text(crypto.randomUUID(), 'Now count to 20')).toMatchObject({ status: 'accepted' });
    expect(cancelled(b)).toEqual(interrupt ? [replyId] : []);
    expect(b.typedItems()).toHaveLength(1);
    expect(b.writes.filter(w => w.role === 'dan' && w.text === 'Now count to 20')).toHaveLength(1);
    expect(await b.text(crypto.randomUUID(), 'Now count to 20')).toMatchObject({ status: 'rejected', reason: 'busy' });
    expect(cancelled(b)).toEqual(interrupt ? [replyId] : []);
    expect(b.typedItems()).toHaveLength(1);
    trace(`typed interrupt=${interrupt}`, b, { replyId });
    expect(b.closes).toEqual([]);
  });

  // 109af539b cancels by response id, so the relay names only a reply with audio still queued or playing (2abe947a3): a newer reply that has nothing to
  // stop is left alone, and every older reply that still has audio is named, even when a newer one is already playing.
  it('overlapping replies: only the older reply with queued audio is cancelled; a newer reply with no audio is left alone', async () => {
    const b = await bridge({ interruptResponse: true });
    await b.open();
    const older = await counted(b);
    const newest = await finish(b, 'resp_note', 0);
    expect(newest).not.toBe(older);
    await idle(500);
    await cut(b, 'item_stop');
    await cut(b, 'item_again');
    trace('overlap finished', b, { older, newest });
    expect(cancelled(b)).toEqual([older]);
  });

  it('a reply still being generated while an older one is queued: speech cancels the active reply and the older queued one, each by its own id, once', async () => {
    const b = await bridge({ interruptResponse: true });
    await b.open();
    const older = await counted(b);
    await idle(500);
    lastProvider(b, { type: 'response.created', response: { id: 'resp_live' } });
    lastProvider(b, { type: 'response.output_audio.delta', response_id: 'resp_live', delta: pcm(1) });
    await until(() => b.events.filter(e => e.type === 'jarvis.voice.response.started').length === 2, 'the second reply playing');
    const active = b.events.filter(e => e.type === 'jarvis.voice.response.started').at(-1)!.responseId as string;
    await cut(b, 'item_stop');
    await cut(b, 'item_again');
    trace('overlap active', b, { older, active });
    expect(new Set(cancelled(b))).toEqual(new Set([active, older]));
    expect(cancelled(b)).toHaveLength(2);
    expect(b.cancels()).toHaveLength(1);
    expect(b.closes).toEqual([]);
  });

  it('a late provider cancel for the earlier reply A alone leaves the reply B that already started playing: nothing is cancelled and B\'s audio still reaches the device until Dan speaks', async () => {
    const b = await bridge({ interruptResponse: true });
    await b.open();
    const first = await counted(b);
    await idle(500);
    lastProvider(b, { type: 'response.created', response: { id: 'resp_b' } });
    lastProvider(b, { type: 'response.output_audio.delta', response_id: 'resp_b', delta: pcm(2) });
    await until(() => b.events.filter(e => e.type === 'jarvis.voice.response.started').length === 2, 'the second reply playing');
    const second = b.events.filter(e => e.type === 'jarvis.voice.response.started').at(-1)!.responseId as string;
    const before = audioFrames(b);
    lastProvider(b, { type: 'response.cancelled', response: { id: 'resp_count' } });
    lastProvider(b, { type: 'response.done', response: { id: 'resp_count', status: 'cancelled' } });
    lastProvider(b, { type: 'response.output_audio.delta', response_id: 'resp_b', delta: pcm(1) });
    await until(() => audioFrames(b) > before, 'the second reply\'s audio after the late cancel');
    expect(cancelled(b)).toEqual([]);
    expect(b.cancels()).toEqual([]);
    await idle(500);
    await cut(b, 'item_stop');
    trace('late cancel for A', b, { first, second });
    expect(new Set(cancelled(b))).toEqual(new Set([first, second]));
    expect(cancelled(b)).toHaveLength(2);
    expect(b.closes).toEqual([]);
  });

  it('a device receipt for the finished reply ends the tail: no cancel afterwards; the receipt reaches the relay as exactly its id and audible flag', async () => {
    const b = await bridge({ interruptResponse: true });
    await b.open();
    const replyId = await counted(b);
    await idle(500);
    b.transport.send({ type: 'jarvis.voice.playback.completed', responseId: replyId, audible: true });
    await settle(live);
    const frame = b.wire.find(w => w.frame.type === 'jarvis.voice.playback.completed')!.frame;
    expect(frame).toEqual({ type: 'jarvis.voice.playback.completed', responseId: replyId, audible: true });
    await cut(b, 'item_after');
    expect(cancelled(b)).toEqual([]);
  });

  it('the first interrupt of a call, before any reply, and a reply whose audio has finished playing cancel nothing', async () => {
    const b = await bridge({ interruptResponse: true });
    await b.open();
    b.transport.send({ type: 'jarvis.microphone.active' });
    await cut(b, 'item_first');
    expect(cancelled(b)).toEqual([]);
    await b.speak('item_count', 'Count to 10');
    await finish(b, 'resp_count', 5);
    await idle(5_000 + 1_500 + 100);
    await cut(b, 'item_late');
    expect(cancelled(b)).toEqual([]);
  });

  it('a new call after the old one ended starts with no tail: the old reply is never cancelled or named again', async () => {
    const b = await bridge({ interruptResponse: true });
    await b.open();
    await counted(b);
    b.transport.reset();
    await settle(live);
    const before = cancelled(b).length;
    await b.transport.start({ lease: b.lease });
    await until(() => b.providerSockets.length > 1, 'the new call reaching the provider');
    await cut(b, 'item_new');
    expect(cancelled(b).length).toBe(before);
  });
});

// Stalled-capture expectations (backend 2941224f0 and later): speech the provider heard begin but whose audio stopped arriving no longer holds a typed
// Send for ever. Typed Send is refused while audio keeps arriving, accepted once none has arrived for 3 s (the relay logs releasedStalledSpeech, never the
// words), refused again if that speech resumes, and the stuck speech that finally commits is still answered afterwards. Everything here runs as production
// starts the relay (metadataEchoVerified); the non-echo case is separate and only characterises. Opt-in (`--stall`); an older relay holds the Send for ever.
describe.skipIf(process.env.JARVIS_BRIDGE_STALL !== '1')('stall expectations: typed Send survives speech whose audio stopped arriving', () => {
  const micFrame = (b: Bridge) => b.transport.send({ type: 'jarvis.voice.input_audio.append', audio: b.audio });
  // A live microphone: a frame every two seconds, well inside the 3 s gap that would show the client stopped sending.
  const stream = async (b: Bridge, ms: number) => {
    for (let elapsed = 0; elapsed < ms; elapsed += 2_000) {
      micFrame(b);
      await settle(live);
      await idle(Math.min(2_000, ms - elapsed));
    }
  };
  const sendFrames = (b: Bridge) => b.wire.filter(w => w.frame.type === 'jarvis.voice.input_text');
  const typed = (b: Bridge, text: string) => b.text(crypto.randomUUID(), text);
  const outputs = (b: Bridge) => b.providerEvents
    .filter(e => e.type === 'conversation.item.create' && (e.item as { type?: string } | undefined)?.type === 'function_call_output')
    .map(e => (e.item as { call_id: string }).call_id);
  const trace = (label: string, b: Bridge, extra: Record<string, unknown> = {}) => console.log(`STALL-TRACE ${label} ${JSON.stringify({
    sends: sendFrames(b).length, creates: b.creates().length, typedItems: b.typedItems().length, cancelled: cancelled(b), pi: b.piInputs.map(p => p.text),
    saved: b.writes.length, closes: b.closes, ...extra,
  })}`);

  it('stalled capture, no audio arriving: refused while frames arrive, accepted 3 s after the last one, refused again when capture resumes, one typed turn, the stuck speech answered later without cutting the typed reply', async () => {
    const b = await bridge({ interruptResponse: true, logLevel: 'info' });
    await b.open();
    b.transport.send({ type: 'jarvis.microphone.active' });
    lastProvider(b, { type: 'input_audio_buffer.speech_started', item_id: 'item_stuck' });
    await settle(live);
    await stream(b, 4_000);
    expect(await typed(b, 'Count to 10')).toMatchObject({ status: 'rejected', reason: 'busy' });

    // The client stops sending without muting: the provider never hears the speech end, and nothing ever will.
    await idle(900);
    expect(await typed(b, 'Count to 10')).toMatchObject({ status: 'rejected', reason: 'busy' });
    // The same speech resuming is live again with no new speech_started, so the 3 s wait starts over.
    micFrame(b);
    await settle(live);
    await idle(2_900);
    expect(await typed(b, 'Count to 10')).toMatchObject({ status: 'rejected', reason: 'busy' });
    expect(b.typedItems()).toEqual([]);
    expect(b.creates()).toEqual([]);
    expect(b.writes).toEqual([]);
    await idle(200);
    const id = crypto.randomUUID();
    const accepted = await b.text(id, 'Count to 10');
    expect(accepted).toMatchObject({ status: 'accepted' });
    trace('accepted', b);

    // Exact counts: three refusals and one acceptance reached the relay, one provider item, one create, one history row; a deliberate resend of the same id adds nothing.
    expect(sendFrames(b)).toHaveLength(4);
    expect(b.typedItems()).toHaveLength(1);
    expect(b.creates()).toHaveLength(1);
    expect(b.writes.filter(w => w.role === 'dan')).toEqual([{ role: 'dan', text: 'Count to 10' }]);
    const resent = await b.text(id, 'Count to 10');
    expect(resent).toMatchObject({ status: 'accepted' });
    expect(b.typedItems()).toHaveLength(1);
    expect(b.creates()).toHaveLength(1);
    expect(b.writes.filter(w => w.role === 'dan')).toHaveLength(1);
    expect(typedLogs(b).filter(r => r.outcome === 'busy').map(r => r.busyReason)).toEqual(['mic_input', 'mic_input', 'mic_input']);
    expect(typedLogs(b).filter(r => r.outcome === 'accepted')).toEqual([expect.objectContaining({ releasedStalledSpeech: true })]);
    expect(b.logs.join('')).not.toContain('Count to 10');

    // The typed turn's own tagged reply, with audio still queued on the device: saved once, typed words never reach PI.
    b.echo('resp_typed');
    lastProvider(b, { type: 'response.output_audio.delta', response_id: 'resp_typed', delta: pcm(3) });
    lastProvider(b, { type: 'response.output_audio_transcript.done', response_id: 'resp_typed', transcript: 'One, two, three.' });
    lastProvider(b, { type: 'response.done', response: { id: 'resp_typed', status: 'completed' } });
    await until(() => b.writes.some(w => w.role === 'jarvis'), 'typed reply saved');
    expect(b.piInputs).toEqual([]);
    await idle(500);
    const typedReply = completed(b).at(-1)!;

    // The speech that finally commits is heard and answered after the typed turn; its text-only answer is unrelated to the typed reply's queued audio.
    lastProvider(b, { type: 'input_audio_buffer.speech_stopped', item_id: 'item_stuck' });
    lastProvider(b, { type: 'input_audio_buffer.committed', item_id: 'item_stuck' });
    await until(() => b.maiEvents.some(e => e.type === 'input_audio_buffer.commit'), 'MAI commit of the stuck speech');
    b.mai({ type: 'conversation.item.input_audio_transcription.completed', transcript: 'Real words' });
    lastProvider(b, { type: 'response.created', response: { id: 'resp_stuck' } });
    lastProvider(b, {
      type: 'response.done',
      response: { id: 'resp_stuck', status: 'completed', output: [{ type: 'function_call', call_id: 'call_stuck', name: VOICE_TOOL_ASK_JARVIS, arguments: JSON.stringify({ request: 'do it' }) }] },
    });
    await until(() => b.piInputs.length === 1, 'the stuck speech reaching PI');
    expect(b.piInputs.map(p => p.text)).toEqual(['Real words']);
    expect(outputs(b)).toContain('call_stuck');
    expect(b.writes.filter(w => w.role === 'dan').map(w => w.text)).toEqual(['Count to 10', 'Real words']);
    expect(cancelled(b)).toEqual([]);
    expect(b.typedItems()).toHaveLength(1);
    // The spoken turn's answer to its tool output is the one create after the typed turn's own.
    expect(b.creates()).toHaveLength(2);

    // Only new speech cuts audio, and only the reply with audio still queued is named; the unrelated text-only answer is not.
    await cut(b, 'item_next');
    trace('stuck speech answered, then new speech', b);
    expect(cancelled(b)).toEqual([typedReply]);
    expect(b.closes).toEqual([]);
  });

  it('a live microphone keeps typed Send refused however long the speech runs; only the provider closing that speech releases it', async () => {
    const b = await bridge({ interruptResponse: true, logLevel: 'info' });
    await b.open();
    b.transport.send({ type: 'jarvis.microphone.active' });
    lastProvider(b, { type: 'input_audio_buffer.speech_started', item_id: 'item_long' });
    await settle(live);
    for (let round = 0; round < 3; round += 1) {
      await stream(b, 20_000);
      expect(await typed(b, 'Count to 10')).toMatchObject({ status: 'rejected', reason: 'busy' });
    }
    lastProvider(b, { type: 'input_audio_buffer.speech_stopped', item_id: 'item_other' });
    await settle(live);
    expect(await typed(b, 'Count to 10')).toMatchObject({ status: 'rejected', reason: 'busy' });
    lastProvider(b, { type: 'input_audio_buffer.speech_stopped', item_id: 'item_long' });
    await settle(live);
    expect(await typed(b, 'Count to 10')).toMatchObject({ status: 'accepted' });
    trace('live microphone', b);
    expect(sendFrames(b)).toHaveLength(5);
    expect(b.typedItems()).toHaveLength(1);
    expect(b.creates()).toHaveLength(1);
    expect(typedLogs(b).filter(r => r.outcome === 'busy')).toHaveLength(4);
    expect(b.logs.join('')).not.toContain('releasedStalledSpeech');
  });

  // microphoneSuspended (relay b49c8c4f7, which advertises acceptsMicrophoneSuspended on its ready): the real Windows transport adds the key to one Send frame only
  // when this connection's ready advertised it, the microphone is open and the renderer passed the live signal. The renderer's signal itself is simulated here
  // (the `--roundtrip` group reads it from the real playback queue); the relay's reading of the key is the real one.
  const suspended = { microphoneSuspended: true } as const;
  const paused = async (b: Bridge, item: string) => {
    await b.open();
    b.transport.send({ type: 'jarvis.microphone.active' });
    lastProvider(b, { type: 'input_audio_buffer.speech_started', item_id: item });
    await settle(live);
    // One audio frame, then 2 s of nothing: inside the 3 s gap the relay still counts the speech as live.
    await stream(b, 2_000);
  };

  it('a temporarily paused capture: inside the 3 s gap the flagged Send is accepted once while an unflagged one stays busy; the pause is logged as a pause and never as a stall, and the key rides that frame only', async () => {
    const b = await bridge({ interruptResponse: true, logLevel: 'info' });
    await paused(b, 'item_paused');
    expect(await typed(b, 'Count to 10')).toMatchObject({ status: 'rejected', reason: 'busy' });
    const id = crypto.randomUUID();
    expect(await b.text(id, 'Count to 10', suspended)).toMatchObject({ status: 'accepted' });
    trace('paused capture accepted', b);

    // Windows: two input_text frames, only the second carries the key. Upstream: one item, one create, one saved row. Receipts: one for the Send.
    const frames = sendFrames(b).map(w => w.frame);
    expect(frames).toHaveLength(2);
    expect(frames.map(frame => 'microphoneSuspended' in frame)).toEqual([false, true]);
    expect(frames[1]).toMatchObject({ clientMessageId: id, text: 'Count to 10', microphoneSuspended: true });
    expect(receiptsOf(b, id)).toEqual(['accepted']);
    expect(b.typedItems()).toHaveLength(1);
    expect(b.creates()).toHaveLength(1);
    expect(b.writes.filter(w => w.role === 'dan')).toEqual([{ role: 'dan', text: 'Count to 10' }]);
    expect(typedLogs(b).filter(r => r.outcome === 'busy').map(r => r.busyReason)).toEqual(['mic_input']);
    expect(typedLogs(b).filter(r => r.outcome === 'accepted')).toEqual([expect.objectContaining({ releasedSuspendedSpeech: true })]);
    expect(b.logs.join('')).not.toContain('releasedStalledSpeech');
    expect(b.logs.join('')).not.toContain('Count to 10');
    expect(b.closes).toEqual([]);
  });

  it('no positive signal, no key: a manual mute or a capture never reported active sends the Send without microphoneSuspended, and nothing else changes on the wire', async () => {
    const b = await bridge({ interruptResponse: true, logLevel: 'info' });
    await b.open();
    // Not yet active on this connection: the signal is ignored and the key omitted, even though the renderer claims a pause.
    const early = crypto.randomUUID();
    expect(await b.text(early, 'Count to 10', suspended)).toMatchObject({ status: 'accepted' });
    expect(sendFrames(b)[0]!.frame).not.toHaveProperty('microphoneSuspended');

    // Manually muted after speech began: the frame is plain, and mute (not the pause claim) is what lets the relay accept.
    const muted = await bridge({ interruptResponse: true, logLevel: 'info' });
    await paused(muted, 'item_muted');
    muted.transport.send({ type: 'jarvis.microphone.muted' });
    await settle(live);
    const id = crypto.randomUUID();
    expect(await muted.text(id, 'Count to 10', suspended)).toMatchObject({ status: 'accepted' });
    const frame = sendFrames(muted).at(-1)!.frame;
    expect(frame).toMatchObject({ clientMessageId: id });
    expect(frame).not.toHaveProperty('microphoneSuspended');
    expect(typedLogs(muted).filter(r => r.outcome === 'accepted')).toEqual([expect.not.objectContaining({ releasedSuspendedSpeech: true })]);
    expect(muted.typedItems()).toHaveLength(1);
    expect(muted.creates()).toHaveLength(1);
  });

  it('a refusal keeps the draft and the pause claim never waives a spoken turn that is still owed its reply: one refused frame, no retry, voice carries on, the same id resent once is accepted once', async () => {
    const b = await bridge({ interruptResponse: true, logLevel: 'info' });
    await b.open();
    b.transport.send({ type: 'jarvis.microphone.active' });
    await b.speak('item_s', 'Spoken words');
    const id = crypto.randomUUID();
    expect(await b.text(id, 'Count to 10', suspended)).toMatchObject({ status: 'rejected', reason: 'busy' });
    await idle(1_000);
    // One frame reached the relay, nothing was queued, saved or created, and the transport did not retry on its own.
    expect(sendFrames(b)).toHaveLength(1);
    expect(sendFrames(b)[0]!.frame).toMatchObject({ clientMessageId: id, microphoneSuspended: true });
    expect(receiptsOf(b, id)).toEqual(['rejected']);
    expect(typedLogs(b).filter(r => r.outcome === 'busy').map(r => r.busyReason)).toEqual(['unanswered_turn']);
    expect(b.typedItems()).toEqual([]);
    expect(b.creates()).toEqual([]);
    expect(b.writes.filter(w => w.text === 'Count to 10')).toEqual([]);

    // Voice carries on: microphone audio still reaches the provider-side transcription, and the spoken turn is answered.
    const before = b.appends();
    micFrame(b);
    await until(() => b.appends() > before, 'microphone audio after the refusal');
    await finish(b, 'resp_s', 1);
    expect(heard(b)).toBeGreaterThan(0);
    expect(b.writes.filter(w => w.role === 'jarvis')).toEqual([{ role: 'jarvis', text: 'One, two, three.' }]);

    // Only an explicit resend of the same draft goes again, and it is the same id.
    expect(await b.text(id, 'Count to 10', suspended)).toMatchObject({ status: 'accepted' });
    trace('refused then resent', b);
    expect(sendFrames(b)).toHaveLength(2);
    expect(receiptsOf(b, id)).toEqual(['rejected', 'accepted']);
    expect(b.typedItems()).toHaveLength(1);
    expect(b.creates()).toHaveLength(1);
    expect(b.writes.filter(w => w.role === 'dan').map(w => w.text)).toEqual(['Spoken words', 'Count to 10']);
    expect(b.closes).toEqual([]);
  });

  // The provider's delayed answer to a spoken turn that a typed Send replaced. With the tag echo verified (production) it carries no tag, so it is the
  // provider's own and can never be taken for the typed reply.
  const lateReply = async (b: Bridge) => {
    await b.open();
    b.transport.send({ type: 'jarvis.microphone.active' });
    await b.speak('item_s', 'Spoken words');
    await idle(10_100);
    expect(await typed(b, 'Count to 10')).toMatchObject({ status: 'accepted' });
    await until(() => b.creates().length === 1, 'the typed create');
    lastProvider(b, { type: 'response.created', response: { id: 'resp_s' } });
    lastProvider(b, { type: 'response.output_audio.delta', response_id: 'resp_s', delta: Buffer.alloc(64, 3).toString('base64') });
    lastProvider(b, {
      type: 'response.done',
      response: { id: 'resp_s', status: 'completed', output: [{ type: 'function_call', call_id: 'call_s', name: VOICE_TOOL_ASK_JARVIS, arguments: JSON.stringify({ request: 'x' }) }] },
    });
    await until(() => outputs(b).includes('call_s'), 'the late tool call answered');
  };

  it('production wiring (tag echo verified): the late reply of the spoken turn a typed Send replaced never answers, runs PI or cancels the typed turn; its tagged reply is saved once', async () => {
    const b = await bridge({ interruptResponse: true, logLevel: 'info' });
    await lateReply(b);
    const output = b.providerEvents.find(e => e.type === 'conversation.item.create' && (e.item as { call_id?: string }).call_id === 'call_s')!.item as { output: string };
    expect(JSON.parse(output.output)).toMatchObject({ ok: false, status: 'uncorrelated_turn' });
    expect(b.piInputs).toEqual([]);
    expect(b.providerEvents.filter(e => e.type === 'response.cancel')).toEqual([]);
    b.echo('resp_b');
    lastProvider(b, { type: 'response.output_audio.delta', response_id: 'resp_b', delta: pcm(1) });
    lastProvider(b, { type: 'response.output_audio_transcript.done', response_id: 'resp_b', transcript: 'One, two, three.' });
    lastProvider(b, { type: 'response.done', response: { id: 'resp_b', status: 'completed' } });
    await until(() => b.writes.some(w => w.role === 'jarvis'), 'the typed reply saved');
    expect(b.writes.filter(w => w.role === 'jarvis').map(w => w.text)).toEqual(['One, two, three.']);
    expect(b.writes.filter(w => w.role === 'dan').map(w => w.text)).toEqual(['Spoken words', 'Count to 10']);
    expect(b.piInputs).toEqual([]);
    expect(b.typedItems()).toHaveLength(1);
    expect(b.closes).toEqual([]);
    trace('late reply, production wiring', b);
  });

  // Not production: an upstream that never echoes the tag leaves the relay no proof that an untagged reply is the provider's own. Characterisation only:
  // what must hold either way is one typed item, no close and no more than one piece of work; the outcome is in the trace and in the report.
  it('no tag echo (not production, characterisation): the same late reply', async () => {
    const b = await bridge({ interruptResponse: true, logLevel: 'info', echoVerified: false });
    await lateReply(b);
    trace('late reply, no tag echo', b, { pending: outputs(b) });
    expect(b.typedItems()).toHaveLength(1);
    expect(b.piInputs.length).toBeLessThanOrEqual(1);
    expect(b.closes).toEqual([]);
  });
});

// Refusal expectations (backend 84f9c0fbb and later): a typed Send whose response.create raced speech. The provider refuses the create with
// conversation_already_has_active_response; the relay must send the create again exactly once, after the speech response, bind the reply to the typed turn
// only, and neither lose nor double the Send. The real Windows transport sends the Send; the provider's refusals, echoes and terminals are simulated (a real
// provider answers with the same shapes). Windows frames, upstream creates, upstream items, relay receipts and saved rows are counted apart: the Windows
// side never sends a second frame (no replay on a refusal, a terminal or silence) and everything beyond one create is the relay's own single retry.
// Opt-in (`--refusal`); an older relay leaves the retry queued with no event to flush it. Typed input runs with interruptResponse off here: with it on, Dan's
// speech cancels the typed create at once (the stale-create rule), so there is no refusal to expect.
describe.skipIf(process.env.JARVIS_BRIDGE_REFUSAL !== '1')('refusal expectations: a refused typed create is sent again once and never lost or doubled', () => {
  const refuse = (b: Bridge, index: number) => b.provider({
    type: 'error',
    error: { type: 'invalid_request_error', code: 'conversation_already_has_active_response', message: 'Active response in progress', event_id: b.tagOf(index) },
  });
  const speechAnswer = (b: Bridge, id: string, transcript: string) => {
    playPcm(b, id, PCM.spoken);
    b.provider({ type: 'response.output_audio_transcript.done', response_id: id, transcript });
  };
  const speechDone = (b: Bridge, id: string) => b.provider({ type: 'response.done', response: { id, status: 'completed' } });
  const typedReply = (b: Bridge, index: number, id: string, transcript: string) => {
    echoCreate(b, index, id);
    playPcm(b, id, PCM.typed);
    b.provider({ type: 'response.output_audio_transcript.done', response_id: id, transcript });
    speechDone(b, id);
  };
  // Typed Send accepted and created, Dan speaks over it, and the provider answers the speech with its own untagged response.
  const race = async (b: Bridge, answer = true) => {
    await b.open();
    const id = crypto.randomUUID();
    expect(await b.text(id, 'Add milk to my list')).toMatchObject({ status: 'accepted' });
    await until(() => b.creates().length === 1, 'the typed create');
    b.transport.send({ type: 'jarvis.microphone.active' });
    await b.speak('item_cut', 'No, add eggs');
    if (answer) b.provider({ type: 'response.created', response: { id: 'resp_vad' } });
    return id;
  };
  const trace = (label: string, b: Bridge, id: string) => console.log(`REFUSAL-TRACE ${label} ${JSON.stringify({
    windowsFrames: inputTextFrames(b).filter(w => w.frame.clientMessageId === id).length, windowsFramesAll: inputTextFrames(b).length, receipts: receiptsOf(b, id),
    creates: b.creates().length, typedItems: b.typedItems().length, targetedCancels: targetedCancels(b).length, unavailable: unavailables(b).length,
    saved: b.writes.map(w => w.role), pi: b.piInputs.length, closes: b.closes,
  })}`);
  // Exactly one Windows frame and one accepted receipt for the Send, however the provider answered: nothing on the Windows side ever resends.
  const sentOnce = (b: Bridge, id: string) => {
    expect(inputTextFrames(b).filter(w => w.frame.clientMessageId === id)).toHaveLength(1);
    expect(receiptsOf(b, id)).toEqual(['accepted']);
    expect(b.typedItems()).toHaveLength(1);
  };

  it('refusal early: the claim is released at once, nothing is abandoned while the speech plays, the create is sent once after the speech response and its reply is bound to the typed turn only', async () => {
    const b = await bridge({ interruptResponse: false, logLevel: 'info' });
    const id = await race(b);
    refuse(b, 0);
    await settle(live);
    await idle(10_100);
    expect(b.logs.join('')).not.toContain('voice.response_create_unanswered');
    expect(b.logs.join('')).not.toContain('voice.response_create_released');
    expect(b.creates()).toHaveLength(1);
    expect(unavailables(b)).toEqual([]);

    speechAnswer(b, 'resp_vad', 'Eggs added.');
    speechDone(b, 'resp_vad');
    await until(() => b.creates().length === 2, 'the typed create sent again after the speech response');
    expect(b.tagOf(1)).not.toBe(b.tagOf(0));
    typedReply(b, 1, 'resp_typed', 'Milk added.');
    await until(() => b.writes.some(w => w.text === 'Milk added.'), 'the typed reply saved');
    // A delayed second refusal of the first create is ignored.
    refuse(b, 0);
    await settle(live);
    trace('early', b, id);
    sentOnce(b, id);
    expect(b.creates()).toHaveLength(2);
    expect(b.writes.filter(w => w.role === 'jarvis').map(w => w.text)).toEqual(['Eggs added.', 'Milk added.']);
    expect(b.writes.filter(w => w.role === 'dan').map(w => w.text).sort()).toEqual(['Add milk to my list', 'No, add eggs']);
    expect(targetedCancels(b)).toEqual([]);
    expect(unavailables(b)).toEqual([]);
    expect(b.piInputs).toEqual([]);
    expect(b.closes).toEqual([]);
  });

  it('refusal after the speech response already ended: the create is sent at once with no further event, and the reply is bound once', async () => {
    const b = await bridge({ interruptResponse: false, logLevel: 'info' });
    const id = await race(b);
    speechAnswer(b, 'resp_vad', 'Eggs added.');
    speechDone(b, 'resp_vad');
    await settle(live);
    expect(b.creates()).toHaveLength(1);
    refuse(b, 0);
    await until(() => b.creates().length === 2, 'the typed create sent again without waiting for another event');
    typedReply(b, 1, 'resp_typed', 'Milk added.');
    await until(() => b.writes.some(w => w.text === 'Milk added.'), 'the typed reply saved');
    trace('after the speech response ended', b, id);
    sentOnce(b, id);
    expect(b.creates()).toHaveLength(2);
    expect(b.writes.filter(w => w.role === 'jarvis').map(w => w.text)).toEqual(['Eggs added.', 'Milk added.']);
    expect(b.logs.join('')).not.toContain('voice.response_create_unanswered');
    expect(unavailables(b)).toEqual([]);
    expect(b.piInputs).toEqual([]);
  });

  it('refusal before the speech response is created: nothing is sent until that response ends, then the create goes once', async () => {
    const b = await bridge({ interruptResponse: false, logLevel: 'info' });
    const id = await race(b, false);
    refuse(b, 0);
    await settle(live);
    // The response that caused the refusal is not known yet: sending now would be refused again.
    expect(b.creates()).toHaveLength(1);
    b.provider({ type: 'response.created', response: { id: 'resp_vad' } });
    speechAnswer(b, 'resp_vad', 'Eggs added.');
    await settle(live);
    expect(b.creates()).toHaveLength(1);
    speechDone(b, 'resp_vad');
    await until(() => b.creates().length === 2, 'the typed create sent after the speech response');
    typedReply(b, 1, 'resp_typed', 'Milk added.');
    await until(() => b.writes.some(w => w.text === 'Milk added.'), 'the typed reply saved');
    trace('before the speech response was created', b, id);
    sentOnce(b, id);
    expect(b.creates()).toHaveLength(2);
    expect(b.writes.filter(w => w.role === 'jarvis').map(w => w.text)).toEqual(['Eggs added.', 'Milk added.']);
    expect(unavailables(b)).toEqual([]);
  });

  it('a terminal alone never releases the create or resends it: a late tagged echo answers the typed turn once, with no second create, and the next Send goes once', async () => {
    const b = await bridge({ interruptResponse: false, logLevel: 'info' });
    const id = await race(b);
    speechAnswer(b, 'resp_vad', 'Eggs added.');
    speechDone(b, 'resp_vad');
    await until(() => b.writes.some(w => w.text === 'Eggs added.'), 'the speech reply saved');
    await idle(4_000);
    expect(b.creates()).toHaveLength(1);
    expect(unavailables(b)).toEqual([]);
    expect(b.logs.join('')).not.toContain('voice.response_create_released');

    // The echo arrives well after the terminal and belongs to the typed turn, whose claim was kept.
    typedReply(b, 0, 'resp_typed', 'Milk added.');
    await until(() => b.writes.some(w => w.text === 'Milk added.'), 'the typed reply saved');
    await idle(20_000);
    trace('terminal alone, then a late echo', b, id);
    sentOnce(b, id);
    expect(b.creates()).toHaveLength(1);
    expect(b.writes.filter(w => w.role === 'jarvis').map(w => w.text)).toEqual(['Eggs added.', 'Milk added.']);
    expect(targetedCancels(b)).toEqual([]);
    expect(unavailables(b)).toEqual([]);
    expect(b.piInputs).toEqual([]);

    const next = crypto.randomUUID();
    expect(await b.text(next, 'Add bread')).toMatchObject({ status: 'accepted' });
    await until(() => b.creates().length === 2, 'the next Send dispatched once');
    expect(inputTextFrames(b).filter(w => w.frame.clientMessageId === next)).toHaveLength(1);
    expect(receiptsOf(b, next)).toEqual(['accepted']);
    expect(b.creates()).toHaveLength(2);
  });

  it('silence keeps the 10 s wait: with neither echo nor refusal the create is released once, and a later echo binds nothing and is cancelled by its own id', async () => {
    const b = await bridge({ interruptResponse: false, logLevel: 'info' });
    const id = await race(b);
    speechAnswer(b, 'resp_vad', 'Eggs added.');
    speechDone(b, 'resp_vad');
    await until(() => b.writes.some(w => w.text === 'Eggs added.'), 'the speech reply saved');
    await idle(9_900);
    expect(unavailables(b)).toEqual([]);
    await idle(200);
    expect(unavailables(b)).toEqual([expect.objectContaining({ type: 'jarvis.voice.reply.unavailable', reason: 'timeout' })]);
    expect(b.creates()).toHaveLength(1);

    echoCreate(b, 0, 'resp_late');
    await settle(live);
    expect(targetedCancels(b).map(c => c.response_id)).toEqual(['resp_late']);
    expect(unavailables(b)).toHaveLength(1);
    expect(b.writes.filter(w => w.role === 'jarvis').map(w => w.text)).toEqual(['Eggs added.']);
    expect(b.piInputs).toEqual([]);
    b.provider({ type: 'response.cancelled', response: { id: 'resp_late' } });
    sentOnce(b, id);
    const next = crypto.randomUUID();
    expect(await b.text(next, 'Add bread')).toMatchObject({ status: 'accepted' });
    await until(() => b.creates().length === 2, 'the next Send accepted once');
    trace('silence', b, id);
    expect(inputTextFrames(b).filter(w => w.frame.clientMessageId === id)).toHaveLength(1);
    expect(inputTextFrames(b).filter(w => w.frame.clientMessageId === next)).toHaveLength(1);
    expect(receiptsOf(b, next)).toEqual(['accepted']);
    expect(b.creates()).toHaveLength(2);
  });
});

// Round trip (backend 2abe947a3 and later): the relay's own output goes through the real Windows renderer's voice hook and playback queue (useDesktopVoice and
// browserAudio, bundled by Vitest and mounted with react-dom under jsdom), and the receipts that hook sends come back through the real Windows transport into
// the same, still running relay's ledger. Synthetic: the audio nodes (a context on the relay's own virtual clock, so a node ends exactly when the relay's estimate
// says it does), the microphone stream, and window.jarvisWindow, which here forwards events and frames straight between the transport and the hook. Not
// exercised: the Electron window, preload and IPC (a hidden window cannot start where this was written; check-chat-voice-typing.cjs is the only coverage of them).
// Run only by `check-voice-relay-bridge.mjs --roundtrip`, which also copies the hook, the playback queue and device preferences next to this file.
describe.skipIf(process.env.JARVIS_BRIDGE_ROUNDTRIP !== '1')('roundtrip expectations: relay output through Windows playback and the receipts back into the relay ledger', () => {
  const receiptLogs = (b: Bridge) => b.records().filter(r => r.msg === 'voice.playback_receipt');
  const interruptLogs = (b: Bridge) => b.records().filter(r => r.msg === 'voice.playback_interrupted');
  const tick = () => new Promise<void>(resolve => setTimeout(resolve, 5));

  interface SyntheticNode { id: number; startAt: number; duration: number; stops: number; ended: boolean; reply: string; onended: (() => void) | null }
  const device = async (b: Bridge) => {
    const { JSDOM } = await import('jsdom');
    const dom = new JSDOM('<!doctype html><div id="root"></div>');
    const nodes: SyntheticNode[] = [];
    const origin = clock.now();
    // The track's own `muted` flag, which the system or the source sets while it holds the capture. Each pause is counted, so overlapping pauses leave it set
    // until every one has resumed; with the signal dropped the flag is absent, as on a track that does not report it.
    let pauses = 0;
    let signalled = true;
    const track = {
      readyState: 'live', enabled: false, onended: null as (() => void) | null, stop: () => {},
      get muted() { return signalled ? pauses > 0 : undefined; },
    };
    const stream = { getAudioTracks: () => [track], getTracks: () => [track] };
    const gain = () => ({ gain: { value: 0 }, connect: () => {}, disconnect: () => {} });
    class SyntheticContext {
      state = 'running'; sampleRate = 48_000; destination = {};
      get currentTime() { return (clock.now() - origin) / 1000; }
      resume = async () => {}; close = async () => {};
      createBuffer(_channels: number, length: number, rate: number) { const data = new Float32Array(length); return { duration: length / rate, length, getChannelData: () => data }; }
      createBufferSource() {
        const node: SyntheticNode & Record<string, unknown> = {
          id: nodes.length, startAt: 0, duration: 0, stops: 0, ended: false, reply: '', onended: null, buffer: null, connect: () => {},
          start(when: number) { node.startAt = when; node.duration = (node.buffer as { duration: number }).duration; },
          // A real node reports ended after stop(), at most once; the queue ignores it because it already removed the chunk.
          stop() { node.stops += 1; if (!node.ended) { node.ended = true; queueMicrotask(() => node.onended?.()); } },
        };
        nodes.push(node);
        return node;
      }
      createAnalyser() { return { fftSize: 0, connect: () => {}, disconnect: () => {}, getFloatTimeDomainData: () => {} }; }
      createGain() { return gain(); }
      createMediaStreamSource() { return { connect: () => {}, disconnect: () => {} }; }
      createScriptProcessor() { return { onaudioprocess: null, connect: () => {}, disconnect: () => {} }; }
    }
    const globals: Array<[string, PropertyDescriptor | undefined]> = ['window', 'document', 'navigator', 'AudioContext', 'IS_REACT_ACT_ENVIRONMENT'].map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]);
    const set = (name: string, value: unknown) => Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
    set('window', dom.window); set('document', dom.window.document); set('AudioContext', SyntheticContext); set('IS_REACT_ACT_ENVIRONMENT', true);
    set('navigator', { userAgent: 'synthetic-renderer', mediaDevices: { getUserMedia: async () => stream } });
    const frames: Frame[] = [];
    let deliver: ((event: Frame) => void) | undefined;
    (dom.window as unknown as { jarvisWindow: unknown }).jarvisWindow = {
      onVoiceEvent: (handler: (event: Frame) => void) => { deliver = handler; return () => { deliver = undefined; }; },
      onMediaStop: () => () => {}, onPanelBrowser: () => () => {},
      prepareMicrophone: async () => {},
      startVoice: async () => { await b.transport.start({ lease: b.lease }); },
      stopVoice: async () => {},
      // The preload forwards only { microphoneSuspended: true } or nothing; the main process hands both to the transport's sendText.
      sendVoiceText: (id: string, text: string, signal?: { microphoneSuspended: true }) => b.transport.sendText(id, text, signal),
      // The preload's voiceFrame goes to the main process, which hands it to the transport.
      voiceFrame: (frame: Frame) => { frames.push(frame); b.transport.send(frame); },
    };
    b.listen(event => deliver?.(event));
    const React = await import('react');
    const { createRoot } = await import('react-dom/client');
    const { useDesktopVoice } = await import('../../../windows/src/chat/useDesktopVoice');
    const shown: string[] = [];
    let voice!: ReturnType<typeof useDesktopVoice>;
    const Harness = () => {
      voice = useDesktopVoice('owner-synthetic', {
        patch: () => {}, status: text => { if (text) shown.push(text); }, error: text => { if (text) shown.push(`error: ${text}`); }, ended: () => {},
      });
      return null;
    };
    const root = createRoot(dom.window.document.getElementById('root')!);
    await React.act(async () => { root.render(React.createElement(Harness)); });
    cleanups.push(async () => {
      await React.act(async () => { root.unmount(); });
      dom.window.close();
      for (const [name, descriptor] of globals) { if (descriptor) Object.defineProperty(globalThis, name, descriptor); else delete (globalThis as Record<string, unknown>)[name]; }
    });
    const receipts = () => frames.filter(f => f.type === 'jarvis.voice.playback.completed').map(f => [f.responseId as string, f.audible as boolean] as const);
    return {
      frames, nodes, shown, receipts,
      pause() { pauses += 1; },
      resume() { pauses = Math.max(0, pauses - 1); },
      dropSignal() { signalled = false; },
      endTrack() { track.readyState = 'ended'; },
      // The hook's own typed Send, exactly as Chat calls it (useDesktopVoice.sendText), and its manual mute.
      async send(id: string, text: string) {
        let result: Awaited<ReturnType<typeof voice.sendText>> | undefined;
        await React.act(async () => { result = await voice.sendText(id, text); });
        return result!;
      },
      mute(value: boolean) { return React.act(async () => { voice.mute(value); }); },
      // A frame the relay did not send on its own (a delayed cancel, late audio): handed to the real hook as the preload would deliver it. Simulated relay output.
      inject: (frame: Frame) => React.act(async () => { deliver?.(frame); }),
      async start() {
        await React.act(async () => { await voice.start(); });
        await until(() => frames.some(f => f.type === 'jarvis.microphone.active'), 'the renderer to send microphone.active');
      },
      // Names the audio nodes created since the last call as the audio of this reply (the queue knows replies only by the tag it keeps).
      claim(reply: string) { for (const node of nodes) if (!node.reply) node.reply = reply; },
      async settle() { await tick(); await settle(live); await tick(); },
      // Moves the shared clock; every node whose scheduled end falls inside the span ends at exactly that moment, in order, and its receipt returns before time goes on.
      async elapse(ms: number) {
        const target = clock.now() + ms;
        await tick();
        for (;;) {
          const due = nodes.filter(n => !n.ended && origin + (n.startAt + n.duration) * 1000 <= target)
            .sort((x, y) => x.startAt + x.duration - (y.startAt + y.duration))[0];
          if (!due) break;
          clock.runTo(origin + (due.startAt + due.duration) * 1000);
          due.ended = true;
          due.onended?.();
          await settle(live); await tick(); await settle(live);
        }
        clock.runTo(target);
        await settle(live); await tick();
      },
    };
  };

  // Scenario shared by both orders: A (5 s of queued audio) then 40 text-only replies, Dan speaks over A, the relay answers with B (2 s of audio) and a text-only reply.
  const scenario = async (order: 'B has ended' | 'B still playing', whileBPlays?: (d: Awaited<ReturnType<typeof device>>, a: string) => Promise<void>) => {
    const b = await bridge({ interruptResponse: true, logLevel: 'info' });
    const d = await device(b);
    await d.start();
    await b.speak('item_count', 'Count to 10');
    const a = await finish(b, 'resp_count', 5);
    await d.settle();
    d.claim('A');
    const notes: string[] = [];
    for (let n = 1; n <= 40; n += 1) notes.push(await finish(b, `resp_note_${n}`, 0));
    await d.elapse(500);
    // Dan speaks over A: the relay names only A (the 40 text-only replies have nothing to stop).
    await b.speak('item_stop', 'Stop there');
    await d.settle();
    const afterCancel = { receipts: d.receipts().map(r => [...r]), aStops: d.nodes.filter(n => n.reply === 'A').map(n => n.stops) };
    const answer = await finish(b, 'resp_answer', 2);
    await d.settle();
    d.claim('B');
    if (order === 'B has ended') await d.elapse(2_000);
    const text = await finish(b, 'resp_ack', 0);
    await d.settle();
    // A late provider audio and terminal for A is not forwarded to the device, so nothing of A can start again.
    const before = b.relayOut.length;
    lastProvider(b, { type: 'response.output_audio.delta', response_id: 'resp_count', delta: pcm(1) });
    await d.settle();
    const lateA = b.relayOut.slice(before).filter(r => r.frame.type === 'jarvis.voice.audio.delta').length;
    await whileBPlays?.(d, a);
    // Dan speaks again 100 ms after B's own estimated end, inside the relay's tail grace.
    if (order === 'B still playing') await d.elapse(2_100);
    else await d.elapse(100);
    const receiptsBefore = receiptLogs(b).length;
    const cancelsBefore = cancelled(b).length;
    await cut(b, 'item_after');
    await d.settle();
    const trace = {
      order, a, answer, text, lastNote: notes.at(-1), cancelledByRelay: cancelled(b), afterCancel, lateAudioForA: lateA,
      deviceReceipts: d.receipts().map(r => [...r]), relayReceiptLogs: receiptLogs(b), relayInterruptLogs: interruptLogs(b),
      nodes: d.nodes.map(n => ({ reply: n.reply, stops: n.stops })), namedAfterB: cancelled(b).slice(cancelsBefore), receiptLogsBeforeCut: receiptsBefore, closes: b.closes,
    };
    console.log(`ROUNDTRIP-TRACE ${JSON.stringify(trace)}`);
    return { b, d, a, answer, text, notes, trace, cancelsBefore };
  };

  it('B has ended before the text-only reply: A is stopped once, B is not touched and its one audible receipt clears the relay ledger, so speech right after names nothing', async () => {
    const { b, d, a, answer, text, notes, trace, cancelsBefore } = await scenario('B has ended');
    expect(trace.cancelledByRelay.slice(0, cancelsBefore)).toEqual([a]);
    expect(trace.lateAudioForA).toBe(0);
    expect(interruptLogs(b)).toHaveLength(1);
    expect(interruptLogs(b)[0]).toMatchObject({ replies: 1 });
    // The device stopped A's audio exactly once and never touched B's.
    expect(d.nodes.filter(n => n.reply === 'A').map(n => n.stops)).toEqual([1]);
    expect(d.nodes.filter(n => n.reply === 'B').map(n => n.stops)).toEqual([0]);
    // One receipt per id, never two: A (stopped, not audible), the last text-only reply that was waiting for A's audio to end, B (heard) and the text-only reply that followed.
    const receipts = d.receipts();
    expect(new Set(receipts.map(r => r[0])).size).toBe(receipts.length);
    expect(receipts).toEqual([[a, false], [notes.at(-1)!, false], [answer, true], [text, false]]);
    // Only B's receipt matched a ledger entry: A was named by the relay itself and the text-only replies never had one.
    expect(receiptLogs(b)).toHaveLength(1);
    expect(receiptLogs(b)[0]).toMatchObject({ audible: true, overrunMs: 0 });
    // B was cleared, so Dan speaking inside the tail grace names nothing, and nothing is closed.
    expect(cancelled(b)).toEqual([a]);
    expect(interruptLogs(b)).toHaveLength(1);
    expect(b.closes).toEqual([]);
  }, 60_000);

  it('B is still playing when the text-only reply arrives: B is acknowledged once under its own id at its real end, the text-only reply keeps its own non-audible receipt, a delayed cancel of A never stops B, and speech after B names nothing', async () => {
    let mid: { nodes: number[]; receipts: number; newNodes: number } | undefined;
    const { b, d, a, answer, text, notes, trace, cancelsBefore } = await scenario('B still playing', async (device, aId) => {
      // Simulated relay output: a repeated cancel of A, late audio for A and its terminal reach the real hook while B (behind the text-only reply) is still playing.
      const before = { nodes: device.nodes.length, receipts: device.receipts().length };
      await device.inject({ type: 'jarvis.voice.response.cancelled', responseId: aId });
      await device.inject({ type: 'jarvis.voice.response.cancelled', responseId: aId });
      await device.inject({ type: 'jarvis.voice.audio.delta', responseId: aId, delta: pcm(1) });
      await device.inject({ type: 'jarvis.voice.response.completed', responseId: aId });
      mid = { nodes: device.nodes.filter(n => n.reply === 'B').map(n => n.stops), receipts: device.receipts().length - before.receipts, newNodes: device.nodes.length - before.nodes };
    });
    expect(mid).toEqual({ nodes: [0], receipts: 0, newNodes: 0 });
    expect(trace.cancelledByRelay.slice(0, cancelsBefore)).toEqual([a]);
    expect(trace.lateAudioForA).toBe(0);
    expect(d.nodes.filter(n => n.reply === 'A').map(n => n.stops)).toEqual([1]);
    expect(d.nodes.filter(n => n.reply === 'B').map(n => n.stops)).toEqual([0]);
    // B's own end acknowledges B once, audibly, and before the text-only reply's own receipt; nothing is reported twice and the text-only reply is never audible.
    const receipts = d.receipts();
    expect(new Set(receipts.map(r => r[0])).size).toBe(receipts.length);
    expect(receipts).toEqual([[a, false], [notes.at(-1)!, false], [answer, true], [text, false]]);
    expect(receipts.filter(r => r[0] === text && r[1])).toEqual([]);
    // B's receipt matched its ledger entry, so speech inside the tail grace names nothing, and the device sent no second receipt for it.
    expect(receiptLogs(b)).toHaveLength(1);
    expect(receiptLogs(b)[0]).toMatchObject({ audible: true, overrunMs: 0 });
    expect(trace.namedAfterB).toEqual([]);
    expect(cancelled(b)).toEqual([a]);
    expect(interruptLogs(b)).toHaveLength(1);
    expect(d.nodes.filter(n => n.reply === 'B').map(n => n.stops)).toEqual([0]);
    expect(b.closes).toEqual([]);
  }, 60_000);

  // microphoneSuspended through the real renderer: the hook reads the live track flag at Send time (captureSuspended in the real playback queue), hands it to the
  // real transport, which adds the key only because this connection's ready advertised it, and the real relay reads the frame. The relay's own wire (preload and
  // IPC aside) is the only simulated part, and the pause itself is the synthetic track flag. One Windows frame per Send throughout; nothing is ever resent.
  it('a paused capture is read live by the real renderer: only a positive track signal on an open, unmuted microphone puts microphoneSuspended on that one Send frame', async () => {
    const speaking = async () => {
      const b = await bridge({ interruptResponse: true, logLevel: 'info' });
      const d = await device(b);
      await d.start();
      lastProvider(b, { type: 'input_audio_buffer.speech_started', item_id: 'item_live' });
      b.transport.send({ type: 'jarvis.voice.input_audio.append', audio: b.audio });
      await settle(live);
      return { b, d };
    };
    const keys = (b: Bridge) => inputTextFrames(b).map(w => 'microphoneSuspended' in w.frame);

    // The capture is running: the relay keeps the Send busy for the live speech, and the frame has no key.
    const running = await speaking();
    expect(await running.d.send(crypto.randomUUID(), 'Add milk')).toMatchObject({ status: 'rejected', reason: 'busy' });
    expect(keys(running.b)).toEqual([false]);

    // A paused track whose signal is gone, or that has ended, is not positive evidence; neither is a manual mute.
    const noSignal = await speaking();
    noSignal.d.pause(); noSignal.d.dropSignal();
    expect(await noSignal.d.send(crypto.randomUUID(), 'Add milk')).toMatchObject({ status: 'rejected', reason: 'busy' });
    const ended = await speaking();
    ended.d.pause(); ended.d.endTrack();
    expect(await ended.d.send(crypto.randomUUID(), 'Add milk')).toMatchObject({ status: 'rejected', reason: 'busy' });
    const manual = await speaking();
    manual.d.pause();
    await manual.d.mute(true);
    await manual.d.send(crypto.randomUUID(), 'Add milk');
    expect(keys(noSignal.b)).toEqual([false]);
    expect(keys(ended.b)).toEqual([false]);
    expect(keys(manual.b)).toEqual([false]);
    expect(typedLogs(manual.b).filter(r => r.outcome === 'accepted')).toEqual([expect.not.objectContaining({ releasedSuspendedSpeech: true })]);
    for (const { b } of [running, noSignal, ended]) {
      expect(b.typedItems()).toEqual([]);
      expect(b.creates()).toEqual([]);
    }

    // Two overlapping pauses, one of them resumed: the capture is still held, so the one Send carries the key and the relay takes it once.
    const { b, d } = await speaking();
    d.pause(); d.pause(); d.resume();
    const id = crypto.randomUUID();
    expect(await d.send(id, 'Add milk')).toMatchObject({ status: 'accepted' });
    expect(keys(b)).toEqual([true]);
    expect(inputTextFrames(b)[0]!.frame).toMatchObject({ clientMessageId: id, text: 'Add milk', microphoneSuspended: true });
    expect(receiptsOf(b, id)).toEqual(['accepted']);
    expect(typedLogs(b).filter(r => r.outcome === 'accepted')).toEqual([expect.objectContaining({ releasedSuspendedSpeech: true })]);
    expect(b.typedItems()).toHaveLength(1);
    expect(b.creates()).toHaveLength(1);

    // Every pause resumed: the next Send is plain and the relay refuses it for the speech that is live again; one frame, no retry, the draft is the caller's.
    d.resume();
    const next = crypto.randomUUID();
    expect(await d.send(next, 'Add bread')).toMatchObject({ status: 'rejected', reason: 'busy' });
    await idle(1_000);
    expect(keys(b)).toEqual([true, false]);
    expect(receiptsOf(b, next)).toEqual(['rejected']);
    expect(typedLogs(b).filter(r => r.outcome === 'busy').map(r => r.busyReason)).toEqual(['mic_input']);
    expect(inputTextFrames(b)).toHaveLength(2);
    expect(b.typedItems()).toHaveLength(1);
    expect(b.creates()).toHaveLength(1);
    expect(b.closes).toEqual([]);
    console.log(`ROUNDTRIP-TRACE microphoneSuspended ${JSON.stringify({
      windowFrames: inputTextFrames(b).length, keyed: keys(b), receipts: [receiptsOf(b, id), receiptsOf(b, next)], creates: b.creates().length, typedItems: b.typedItems().length,
      manualMuteAccepted: typedLogs(manual.b).filter(r => r.outcome === 'accepted').length,
    })}`);
  }, 60_000);
});

// Verified-echo expectations (backend ce273892f and later), run with `--echo`: every case names whether the relay starts with `metadataEchoVerified`
// (`echoVerified` in `bridge()`; production, the default, starts with it). Production Azure trusts the echo (an untagged response is provider speech, a tag is
// authoritative from the first turn); an unknown provider (flag omitted) learns the echo from its first tag and binds an untagged first reply to a waiting spoken turn.
// Safety must hold on both: each reply and piece of work belongs to the request that asked, a timed-out typed turn is told once with its stored id,
// and nothing is sent again. Cases whose expectation differs by strategy say so in their name and are reported apart.
describe.skipIf(process.env.JARVIS_BRIDGE_ECHO !== '1')('echo expectations: exact binding on production Azure and on an unknown provider', () => {
  const modes = [['production Azure, metadataEchoVerified: true', true], ['unknown provider, flag omitted', false]] as const;
  const grid = modes.flatMap(([mode, verified]) => settingNames.map(([setting, interrupt]) => [`${mode}, ${setting}`, verified, interrupt] as const));
  const trace = (label: string, b: Bridge, extra: Record<string, unknown> = {}) => console.log(`ECHO-TRACE ${label} ${JSON.stringify({
    heardBytes: heardBytes(b), cancels: b.cancels().map(c => c.response_id ?? 'bare'), creates: b.creates().length, pi: b.piInputs.map(p => p.text),
    writes: b.stored.map(w => `${w.id}:${w.role}`), notices: notices(b).map(n => `${String(n.messageId)}:${String(n.reason)}`), shown: shown(b).length, closes: b.closes, logs: tags(b), ...extra,
  })}`);
  // What the relay sent the client (every frame), and what the Windows transport let through to the renderer.
  const inbound = (b: Bridge) => b.relayOut.map(r => r.frame);
  const notices = (b: Bridge) => inbound(b).filter(f => f.type === 'jarvis.voice.reply.unavailable');
  const shown = (b: Bridge) => b.events.filter(e => e.type === 'jarvis.voice.reply.unavailable');
  const quiet = async (ms = 120_000) => { clock.runTo(clock.now() + ms); await settle(live); await settle(live); };
  const answerCreate = async (b: Bridge, index: number, id: string, byte: number, transcript: string) => {
    echoCreate(b, index, id);
    playPcm(b, id, byte);
    b.provider({ type: 'response.output_audio_transcript.done', response_id: id, transcript });
    b.provider({ type: 'response.done', response: { id, status: 'completed' } });
    await settle(live);
  };
  // The provider's own (untagged) reply to speech, which asks Jarvis to do the spoken work.
  const speechReply = async (b: Bridge, id: string, byte: number) => {
    b.provider({ type: 'response.created', response: { id } });
    playPcm(b, id, byte);
    b.provider(ask(id, `call_${id}`));
    await settle(live);
  };
  const sendTyped = async (b: Bridge, text: string) => {
    const receipt = await b.text(crypto.randomUUID(), text);
    return receipt;
  };
  const storedId = (b: Bridge, text: string) => b.stored.find(w => w.role === 'dan' && w.text === text)?.id;
  const open = async (interrupt: boolean, verified: boolean) => {
    const b = await bridge({ interruptResponse: interrupt, echoVerified: verified });
    await b.open();
    b.transport.send({ type: 'jarvis.microphone.active' });
    return b;
  };

  it.each(grid)('fresh session, typed first, tagged reply, %s: bound to its own create, one row, no notice, nothing sent again', async (_label, verified, interrupt) => {
    const b = await open(interrupt, verified);
    const receipt = await sendTyped(b, TYPED);
    await until(() => b.creates().length === 1, 'the typed create');
    await answerCreate(b, 0, 'resp_typed', PCM.typed, 'Moved to Tuesday.');
    await until(() => b.writes.length === 2, 'the typed reply stored');
    await quiet();
    trace(`fresh typed verified=${verified} interrupt=${interrupt}`, b, { receipt });
    expect(receipt).toMatchObject({ status: 'accepted', messageId: storedId(b, TYPED) });
    expect(typeof b.tagOf(0)).toBe('string');
    expect(heardBytes(b)).toEqual([PCM.typed]);
    expect(b.creates()).toHaveLength(1);
    expect(b.cancels()).toEqual([]);
    expect(b.piInputs).toEqual([]);
    expect(notices(b)).toEqual([]);
    expect(shown(b)).toEqual([]);
    expect(b.typedItems()).toHaveLength(1);
    expect(b.wire.filter(w => w.frame.type === 'jarvis.voice.input_text')).toHaveLength(1);
    expect(b.writes.map(w => `${w.role}:${w.text}`)).toEqual([`dan:${TYPED}`, 'jarvis:Moved to Tuesday.']);
    expect(b.closes).toEqual([]);
  });

  // ---- scenarios; each returns the bridge and what its assertions need
  // Typed Send accepted first (its create is in flight), then Dan speaks and the provider starts a reply of its own (untagged); the typed create's own tagged answer follows.
  const typedFirst = async (verified: boolean, interrupt: boolean) => {
    const b = await open(interrupt, verified);
    const receipt = await sendTyped(b, TYPED);
    await until(() => b.creates().length === 1, 'the typed create');
    const tag = b.tagOf(0);
    await b.speak('item_spoken', SPOKEN);
    await speechReply(b, 'resp_speech', PCM.spoken);
    const worked = await eventually(() => b.piInputs.length >= 1);
    const afterSpeech = heardBytes(b);
    await answerCreate(b, 0, 'resp_typed', PCM.typed, 'Moved to Tuesday.');
    await quiet();
    return { b, receipt, tag, worked, afterSpeech };
  };
  // Dan speaks and the speech is committed and transcribed (a reply is pending) before the typed Send.
  const speechFirst = async (verified: boolean, interrupt: boolean) => {
    const b = await open(interrupt, verified);
    await b.speak('item_spoken', SPOKEN);
    const receipt = await sendTyped(b, TYPED);
    await settle(live);
    const afterSend = { creates: b.creates().length, cancels: b.cancels().length };
    await speechReply(b, 'resp_speech', PCM.spoken);
    const worked = await eventually(() => b.piInputs.length >= 1);
    await answerCreate(b, 0, 'resp_cont', PCM.cont, 'Done.');
    await quiet();
    // The refused message is still in the composer: once the spoken reply is over, the next Send is accepted and answered by its own tag.
    const next = await sendTyped(b, SECOND);
    await until(() => b.creates().length >= 2, 'the next create');
    const nextIndex = b.creates().length - 1;
    const nextTag = b.tagOf(nextIndex);
    await answerCreate(b, nextIndex, 'resp_next', PCM.second, 'Two nights.');
    await quiet();
    return { b, receipt, afterSend, worked, next, nextTag, nextIndex };
  };
  // Dan starts speaking (the provider hears speech) and sends before the speech is committed.
  const speechStarted = async (verified: boolean, interrupt: boolean) => {
    const b = await open(interrupt, verified);
    b.provider({ type: 'input_audio_buffer.speech_started', item_id: 'item_spoken' });
    await settle(live);
    const receipt = await sendTyped(b, TYPED);
    await settle(live);
    const afterSend = { creates: b.creates().length, cancels: b.cancels().length };
    return { b, receipt, afterSend };
  };
  // Jarvis is still speaking the reply to Dan's speech when he sends. Interruptions on: the reply is cancelled and the typed create follows its terminal.
  // Off: the Send is refused as busy and nothing changes; the spoken reply finishes and does its work, and the next Send is accepted.
  const typedWhilePlaying = async (verified: boolean, interrupt: boolean) => {
    const b = await open(interrupt, verified);
    await b.speak('item_spoken', SPOKEN);
    b.provider({ type: 'response.created', response: { id: 'resp_speech' } });
    playPcm(b, 'resp_speech', PCM.spoken);
    await until(() => heardBytes(b).length === 1, 'the spoken reply playing');
    const receipt = await sendTyped(b, TYPED);
    await settle(live);
    const afterSend = { creates: b.creates().length, cancels: b.cancels().map(c => c.response_id ?? 'bare') };
    // The cancelled (or, with interruptions off, still running) reply sends more audio and then its terminal event, which asks Jarvis to do work.
    playPcm(b, 'resp_speech', PCM.late);
    b.provider(ask('resp_speech', 'call_speech'));
    await settle(live);
    const piAfterTerminal = b.piInputs.map(p => p.text);
    await until(() => interrupt ? b.creates().length >= 1 : true, 'the typed create after the terminal');
    let tag: string | undefined;
    if (interrupt) { tag = b.tagOf(0); await answerCreate(b, 0, 'resp_typed', PCM.typed, 'Moved to Tuesday.'); }
    await quiet();
    const next = interrupt ? undefined : await sendTyped(b, SECOND);
    let nextTag: string | undefined;
    if (next) {
      await until(() => b.creates().length >= 1, 'the next create');
      nextTag = b.tagOf(b.creates().length - 1);
      await answerCreate(b, b.creates().length - 1, 'resp_next', PCM.second, 'Two nights.');
      await quiet();
    }
    return { b, receipt, afterSend, piAfterTerminal, tag, next, nextTag };
  };
  // A create nobody answers; the Send after it, a late answer under the first tag, and the nothing-more afterwards.
  const unanswered = async (verified: boolean, interrupt: boolean) => {
    const b = await open(interrupt, verified);
    const startedAt = clock.now();
    const first = await sendTyped(b, TYPED);
    await until(() => b.creates().length === 1, 'the first create');
    const firstTag = b.tagOf(0);
    await until(() => notices(b).length > 0, 'the notice');
    const noticeAfterMs = clock.now() - startedAt;
    await settle(live);
    const afterTimeout = { creates: b.creates().length, notices: notices(b).map(n => `${String(n.messageId)}:${String(n.reason)}`), shown: shown(b).length };
    const second = await sendTyped(b, SECOND);
    const acceptedAfterMs = clock.now() - startedAt;
    await until(() => b.creates().length === 2, 'the second create');
    const secondTag = b.tagOf(1);
    echoCreate(b, 0, 'resp_first_late');
    playPcm(b, 'resp_first_late', PCM.late);
    b.provider(ask('resp_first_late', 'call_first_late'));
    await settle(live);
    await answerCreate(b, 1, 'resp_second', PCM.second, 'Two nights.');
    b.provider(ask('resp_second', 'call_second'));
    await quiet();
    return { b, first, second, firstTag, secondTag, noticeAfterMs, acceptedAfterMs, afterTimeout };
  };
  // The provider never echoes a tag but answers the typed create with an untagged response.
  const missingEcho = async (verified: boolean, interrupt: boolean) => {
    const b = await open(interrupt, verified);
    const receipt = await sendTyped(b, TYPED);
    await until(() => b.creates().length === 1, 'the typed create');
    b.provider({ type: 'response.created', response: { id: 'resp_untagged' } });
    playPcm(b, 'resp_untagged', PCM.typed);
    b.provider({ type: 'response.output_audio_transcript.done', response_id: 'resp_untagged', transcript: 'Moved to Tuesday.' });
    b.provider(ask('resp_untagged', 'call_untagged'));
    await settle(live);
    const duringWait = { heard: heardBytes(b), pi: b.piInputs.map(p => p.text), notices: notices(b).length };
    await quiet();
    return { b, receipt, duringWait };
  };
  // One typed turn answered completely, so the provider has echoed a tag and both strategies trust it from here on.
  const warmUp = async (b: Bridge) => {
    await sendTyped(b, 'Warm-up.');
    await until(() => b.creates().length === 1, 'the warm-up create');
    await answerCreate(b, 0, 'resp_warm', PCM.cont, 'Noted.');
    await until(() => b.writes.length === 2, 'the warm-up stored');
  };
  // The provider refuses the typed create because it started a reply of its own: the create is sent again once, with a tag of its own, and its answer is heard.
  const interim = async (verified: boolean, interrupt: boolean) => {
    const b = await open(interrupt, verified);
    await warmUp(b);
    const receipt = await sendTyped(b, TYPED);
    await until(() => b.creates().length === 2, 'the typed create');
    const firstTag = b.tagOf(1);
    b.provider({ type: 'response.created', response: { id: 'resp_provider' } });
    playPcm(b, 'resp_provider', PCM.spoken);
    b.provider({ type: 'error', event_id: firstTag, error: { type: 'invalid_request_error', code: 'conversation_already_has_active_response', message: 'Conversation already has an active response in progress.' } });
    await settle(live);
    const mid = { creates: b.creates().length, notices: notices(b).length };
    b.provider({ type: 'response.done', response: { id: 'resp_provider', status: 'completed' } });
    await until(() => b.creates().length === 3, 'the create sent again');
    const retryTag = b.tagOf(2);
    await answerCreate(b, 2, 'resp_typed', PCM.typed, 'Moved to Tuesday.');
    await quiet();
    return { b, receipt, firstTag, retryTag, mid };
  };
  // Dan interrupts on purpose: he speaks over a typed create that is still waiting, or over the typed reply he is hearing.
  const speakOverPending = async (verified: boolean, interrupt: boolean) => {
    const b = await open(interrupt, verified);
    const receipt = await sendTyped(b, TYPED);
    await until(() => b.creates().length === 1, 'the typed create');
    await b.speak('item_spoken', SPOKEN);
    await quiet();
    return { b, receipt };
  };
  const speakOverReply = async (verified: boolean, interrupt: boolean) => {
    const b = await open(interrupt, verified);
    const receipt = await sendTyped(b, TYPED);
    await until(() => b.creates().length === 1, 'the typed create');
    echoCreate(b, 0, 'resp_typed');
    playPcm(b, 'resp_typed', PCM.typed);
    await until(() => heardBytes(b).length === 1, 'the typed reply playing');
    await b.speak('item_spoken', SPOKEN);
    playPcm(b, 'resp_typed', PCM.late);
    b.provider({ type: 'response.done', response: { id: 'resp_typed', status: 'cancelled' } });
    await settle(live);
    await quiet();
    return { b, receipt };
  };
  // A second Send while the first create is unanswered is refused; only the first is told, once.
  const sendTwice = async (verified: boolean, interrupt: boolean) => {
    const b = await open(interrupt, verified);
    const first = await sendTyped(b, TYPED);
    await until(() => b.creates().length === 1, 'the typed create');
    const second = await sendTyped(b, SECOND);
    await quiet();
    return { b, first, second };
  };
  // An answer under a tag the relay never issued.
  const foreignTag = async (verified: boolean, interrupt: boolean) => {
    const b = await open(interrupt, verified);
    const receipt = await sendTyped(b, TYPED);
    await until(() => b.creates().length === 1, 'the typed create');
    b.provider({ type: 'response.created', response: { id: 'resp_foreign', metadata: { jarvis_create: 'jv_not_ours' } } });
    playPcm(b, 'resp_foreign', PCM.late);
    b.provider(ask('resp_foreign', 'call_foreign'));
    await settle(live);
    const afterForeign = { heard: heardBytes(b), cancels: b.cancels().map(c => c.response_id ?? 'bare'), pi: b.piInputs.length };
    await quiet();
    return { b, receipt, afterForeign };
  };
  // The create times out while the typed turn is still being stored: the notice waits for the receipt and then names the id the receipt carried.
  const slowStore = async (verified: boolean, interrupt: boolean) => {
    const b = await open(interrupt, verified);
    const release = b.holdWrites();
    let receipt: Frame | undefined;
    void (b.transport.sendText(crypto.randomUUID(), TYPED) as Promise<Frame>).then(r => { receipt = r; });
    await until(() => b.creates().length === 1, 'the typed create');
    clock.runTo(clock.now() + 10_000);
    await settle(live);
    const before = { receipt: receipt?.status, notices: notices(b).length };
    release();
    await until(() => receipt !== undefined, 'the receipt');
    await until(() => notices(b).length > 0, 'the notice');
    const order = inbound(b).map(f => String(f.type)).filter(type => type.endsWith('.receipt') || type.endsWith('reply.unavailable'));
    await quiet();
    return { b, receipt, before, order };
  };
  // Production only: an unanswered create withdraws the trust for the call (no tag was seen), so a race afterwards is judged as on an unknown provider; a tag seen later trusts it again.
  const withdrawn = async () => {
    const b = await open(true, true);
    await sendTyped(b, TYPED);
    await until(() => b.creates().length === 1, 'the first create');
    await until(() => notices(b).length === 1, 'the notice');
    await settle(live);
    const second = await sendTyped(b, SECOND);
    await until(() => b.creates().length === 2, 'the second create');
    const mid = b.creates().length;
    await b.speak('item_spoken', SPOKEN);
    await speechReply(b, 'resp_speech', PCM.spoken);
    await settle(live);
    await answerCreate(b, 1, 'resp_second', PCM.second, 'Two nights.');
    await quiet();
    const afterRace = { heard: heardBytes(b), cancels: b.cancels().map(c => c.response_id ?? 'bare'), pi: b.piInputs.map(p => p.text), notices: notices(b).map(n => `${String(n.messageId)}:${String(n.reason)}`) };
    // A tagged answer proves the echo again; the same race is then judged as on production Azure.
    await sendTyped(b, 'Third: check the weather.');
    await until(() => b.creates().length === 3, 'the third create');
    await answerCreate(b, 2, 'resp_third', PCM.follow, 'Sunny.');
    await quiet();
    await sendTyped(b, TYPED);
    await until(() => b.creates().length === 4, 'the fourth create');
    await b.speak('item_spoken_again', SPOKEN);
    await speechReply(b, 'resp_speech_again', PCM.spoken);
    const worked = await eventually(() => b.piInputs.length >= 1);
    await answerCreate(b, 3, 'resp_fourth', PCM.typed, 'Moved to Tuesday.');
    await quiet();
    return { b, second, mid, afterRace, worked };
  };
  const stamp = (b: Bridge) => ({ heard: heardBytes(b), pi: b.piInputs.map(p => p.text), notices: notices(b).map(n => ({ id: n.messageId, reason: n.reason })), creates: b.creates().length, cancels: b.cancels().map(c => c.response_id ?? 'bare') });
  const safe = (b: Bridge) => {
    expect(shown(b).map(e => e.messageId)).toEqual(notices(b).map(n => n.messageId));
    expect(new Set(notices(b).map(n => n.messageId)).size).toBe(notices(b).length);
    expect(b.closes).toEqual([]);
    expect(new Set(b.creates().map((_, i) => b.tagOf(i))).size).toBe(b.creates().length);
  };

  describe('typed first, then Dan speaks; the typed create is answered by its tag (strategy-dependent)', () => {
    it.each(grid)('%s', async (_label, verified, interrupt) => {
      const { b, receipt, worked, afterSpeech } = await typedFirst(verified, interrupt);
      const s = stamp(b);
      trace(`typedFirst verified=${verified} interrupt=${interrupt}`, b);
      const typedId = storedId(b, TYPED);
      expect(receipt).toMatchObject({ status: 'accepted', messageId: typedId });
      expect(b.typedItems()).toHaveLength(1);
      // the typed create, plus the continuation that carries the spoken work's result when that work ran
      expect(s.creates).toBe(verified ? 2 : 1);
      expect(s.pi.filter(t => t === TYPED)).toEqual([]);
      expect(s.pi.length).toBeLessThanOrEqual(1);
      safe(b);
      if (verified && interrupt) {
        // Dan's speech interrupts the typed turn on purpose: his words are heard and acted on, the typed reply is cancelled, nothing is said about it.
        expect(worked).toBe(true);
        expect(afterSpeech).toEqual([PCM.spoken]);
        expect(s).toMatchObject({ heard: [PCM.spoken], pi: [SPOKEN], notices: [], cancels: ['bare'] });
      } else if (verified) {
        // Interruptions off: the spoken work still runs once and the typed reply is heard after it.
        expect(s).toMatchObject({ heard: [PCM.spoken, PCM.typed], pi: [SPOKEN], notices: [], cancels: [] });
      } else {
        // Unknown provider: two replies cannot be told apart, so both are cancelled by id and neither request is answered. Safe, but Dan's spoken instruction is lost.
        expect(s).toMatchObject({ heard: [], pi: [] });
        expect([...s.cancels].sort()).toEqual(['resp_speech', 'resp_typed']);
        expect(s.notices).toEqual(interrupt ? [] : [{ id: typedId, reason: 'ambiguous' }]);
      }
    });
  });

  describe('Dan speaks first, then types', () => {
    it.each(grid)('speech committed: the Send is refused as busy and the next Send is answered by its own tag, %s', async (_label, verified, interrupt) => {
      const { b, receipt, afterSend, worked, next, nextTag, nextIndex } = await speechFirst(verified, interrupt);
      const s = stamp(b);
      trace(`speechFirst verified=${verified} interrupt=${interrupt}`, b, { receipt, afterSend, next, nextIndex });
      expect(receipt).toMatchObject({ status: 'rejected' });
      expect(afterSend).toEqual({ creates: 0, cancels: 0 });
      expect(worked).toBe(true);
      expect(s.pi).toEqual([SPOKEN]);
      expect(next).toMatchObject({ status: 'accepted', messageId: storedId(b, SECOND) });
      expect(typeof nextTag).toBe('string');
      expect(s.heard.at(-1)).toBe(PCM.second);
      expect(b.typedItems()).toHaveLength(1);
      expect(storedId(b, TYPED)).toBeUndefined();
      expect(s.notices).toEqual([]);
      safe(b);
    });
    it.each(grid)('speech started but not committed: the Send is refused as busy, nothing changes, %s', async (_label, verified, interrupt) => {
      const { b, receipt, afterSend } = await speechStarted(verified, interrupt);
      await quiet();
      expect(receipt).toMatchObject({ status: 'rejected' });
      expect(afterSend).toEqual({ creates: 0, cancels: 0 });
      expect(stamp(b)).toMatchObject({ heard: [], pi: [], notices: [], creates: 0, cancels: [] });
      expect(b.typedItems()).toEqual([]);
      safe(b);
    });
  });

  describe('typed while Jarvis is speaking the reply to Dan', () => {
    it.each(grid)('%s', async (_label, verified, interrupt) => {
      const { b, receipt, afterSend, piAfterTerminal, tag, next, nextTag } = await typedWhilePlaying(verified, interrupt);
      const s = stamp(b);
      trace(`typedWhilePlaying verified=${verified} interrupt=${interrupt}`, b, { receipt, afterSend, piAfterTerminal, next });
      expect(s.notices).toEqual([]);
      safe(b);
      if (interrupt) {
        // The spoken reply is cancelled: its late audio is silent and its late ask runs nothing; the typed turn is answered by its own tag.
        expect(receipt).toMatchObject({ status: 'accepted', messageId: storedId(b, TYPED) });
        expect(afterSend.cancels).toEqual(['bare']);
        expect(piAfterTerminal).toEqual([]);
        expect(typeof tag).toBe('string');
        expect(s.heard).toEqual([PCM.spoken, PCM.typed]);
        expect(s.pi).toEqual([]);
      } else {
        // Interruptions off: the Send is refused as busy, the spoken reply finishes and does its work, and the next Send is accepted with its own tag.
        expect(receipt).toMatchObject({ status: 'rejected' });
        expect(afterSend).toEqual({ creates: 0, cancels: [] });
        expect(piAfterTerminal).toEqual([SPOKEN]);
        expect(next).toMatchObject({ status: 'accepted', messageId: storedId(b, SECOND) });
        expect(typeof nextTag).toBe('string');
        expect(s.heard.at(-1)).toBe(PCM.second);
        expect(s.pi).toEqual([SPOKEN]);
      }
    });
  });

  describe('accepted typed turn nobody answers: one notice with the stored id, nothing sent again', () => {
    it.each(grid)('%s', async (_label, verified, interrupt) => {
      const { b, first, second, firstTag, secondTag, noticeAfterMs, acceptedAfterMs, afterTimeout } = await unanswered(verified, interrupt);
      const s = stamp(b);
      trace(`unanswered verified=${verified} interrupt=${interrupt}`, b, { first, second, noticeAfterMs, acceptedAfterMs, afterTimeout });
      const firstId = storedId(b, TYPED);
      expect(first).toMatchObject({ status: 'accepted', messageId: firstId });
      expect(noticeAfterMs).toBe(10_000);
      expect(afterTimeout).toEqual({ creates: 1, notices: [`${String(firstId)}:timeout`], shown: 1 });
      expect(second).toMatchObject({ status: 'accepted', messageId: storedId(b, SECOND) });
      expect(acceptedAfterMs).toBeGreaterThanOrEqual(10_000);
      expect(secondTag).not.toBe(firstTag);
      // The late answer under the first tag is cancelled, silent and runs nothing; only the second request's own work runs.
      expect(s.notices).toEqual([{ id: firstId, reason: 'timeout' }]);
      // first, second, and the continuation that carries the second request's work result
      expect(s.creates).toBe(3);
      expect(s.heard).toEqual([PCM.second]);
      expect(s.pi).toEqual([SECOND]);
      expect(b.typedItems()).toHaveLength(2);
      safe(b);
    });
  });

  describe('missing echo: the provider answers the typed create without a tag (strategy-dependent)', () => {
    it.each(grid)('%s', async (_label, verified, interrupt) => {
      const { b, receipt, duringWait } = await missingEcho(verified, interrupt);
      const s = stamp(b);
      trace(`missingEcho verified=${verified} interrupt=${interrupt}`, b, { receipt, duringWait });
      const typedId = storedId(b, TYPED);
      expect(receipt).toMatchObject({ status: 'accepted', messageId: typedId });
      expect(b.typedItems()).toHaveLength(1);
      expect(s.heard).toEqual([PCM.typed]);
      safe(b);
      if (verified) {
        // Production Azure echoes the tag, so an untagged answer is provider speech: it is heard, the typed turn is not treated as answered and no typed work runs.
        expect(s.pi).toEqual([]);
        expect(s.notices).toEqual([{ id: typedId, reason: 'timeout' }]);
      } else {
        // An unknown provider may not echo: the untagged reply belongs to the only create in flight.
        expect(s.pi).toEqual([TYPED]);
        expect(s.notices).toEqual([]);
        expect(tags(b)).toContain('voice.response_metadata_not_echoed');
      }
    });
  });

  describe('automatic retry of a refused create', () => {
    it.each(grid)('interim: sent again once under a new tag, answered, never told, %s', async (_label, verified, interrupt) => {
      const { b, receipt, firstTag, retryTag, mid } = await interim(verified, interrupt);
      const s = stamp(b);
      expect(receipt).toMatchObject({ status: 'accepted', messageId: storedId(b, TYPED) });
      expect(retryTag).not.toBe(firstTag);
      expect(mid).toEqual({ creates: 2, notices: 0 });
      expect(s.creates).toBe(3);
      expect(s.heard.at(-1)).toBe(PCM.typed);
      expect(s.pi).toEqual([]);
      expect(s.notices).toEqual([]);
      expect(b.typedItems()).toHaveLength(2);
      safe(b);
    });
  });

  describe('Dan interrupts on purpose', () => {
    it.each(grid)('speaking over a typed create that is still waiting, %s', async (_label, verified, interrupt) => {
      const { b, receipt } = await speakOverPending(verified, interrupt);
      const s = stamp(b);
      trace(`speakOverPending verified=${verified} interrupt=${interrupt}`, b, { receipt });
      const typedId = storedId(b, TYPED);
      expect(s.creates).toBe(1);
      expect(b.typedItems()).toHaveLength(1);
      safe(b);
      // Interruptions on: the typed turn was superseded on purpose and is not told. Off: nothing superseded it, so it times out like any unanswered turn.
      expect(s.notices).toEqual(interrupt ? [] : [{ id: typedId, reason: 'timeout' }]);
    });
    it.each(grid)('speaking over the typed reply being heard, %s', async (_label, verified, interrupt) => {
      const { b } = await speakOverReply(verified, interrupt);
      const s = stamp(b);
      trace(`speakOverReply verified=${verified} interrupt=${interrupt}`, b);
      expect(s.notices).toEqual([]);
      expect(s.creates).toBe(1);
      safe(b);
      if (interrupt) { expect(s.heard).toEqual([PCM.typed]); expect(s.cancels).toEqual(['bare']); }
    });
  });

  describe('exact binding', () => {
    it.each(grid)('a second Send while the first is unanswered is refused; only the first is told, once, %s', async (_label, verified, interrupt) => {
      const { b, first, second } = await sendTwice(verified, interrupt);
      const s = stamp(b);
      const firstId = storedId(b, TYPED);
      expect(first).toMatchObject({ status: 'accepted', messageId: firstId });
      expect(second).toMatchObject({ status: 'rejected' });
      expect(storedId(b, SECOND)).toBeUndefined();
      expect(s.creates).toBe(1);
      expect(s.notices).toEqual([{ id: firstId, reason: 'timeout' }]);
      expect(b.typedItems()).toHaveLength(1);
      safe(b);
    });
    it.each(grid)('a response under a tag the relay never issued is cancelled, silent and runs nothing, %s', async (_label, verified, interrupt) => {
      const { b, receipt, afterForeign } = await foreignTag(verified, interrupt);
      const s = stamp(b);
      const typedId = storedId(b, TYPED);
      expect(receipt).toMatchObject({ status: 'accepted', messageId: typedId });
      expect(afterForeign).toEqual({ heard: [], cancels: ['resp_foreign'], pi: 0 });
      expect(s.pi).toEqual([]);
      expect(s.creates).toBe(1);
      expect(s.notices).toEqual([{ id: typedId, reason: 'timeout' }]);
      safe(b);
    });
    it.each(grid)('the notice waits for the receipt and names the id the receipt carried, %s', async (_label, verified, interrupt) => {
      const { b, receipt, before, order } = await slowStore(verified, interrupt);
      expect(before).toEqual({ notices: 0 });
      expect(receipt).toMatchObject({ status: 'accepted', messageId: storedId(b, TYPED) });
      expect(order).toEqual(['jarvis.voice.input_text.receipt', 'jarvis.voice.reply.unavailable']);
      expect(stamp(b).notices).toEqual([{ id: receipt?.messageId, reason: 'timeout' }]);
      expect(stamp(b).creates).toBe(1);
      safe(b);
    });
  });

  describe('production Azure with the echo trust withdrawn by an unanswered create (strategy-dependent)', () => {
    it('judges the next race as an unknown provider until a tag is seen, then as production again', async () => {
      const { b, second, mid, afterRace, worked } = await withdrawn();
      const s = stamp(b);
      trace('withdrawn', b, { second, mid, afterRace, worked });
      const firstId = b.stored.find(w => w.role === 'dan')?.id;
      expect(second).toMatchObject({ status: 'accepted' });
      expect(mid).toBe(2);
      // No tag was ever seen: two replies are cancelled by id and neither request is answered, and only the first (timed-out) turn was told.
      expect(afterRace).toEqual({ heard: [], cancels: ['resp_speech', 'resp_second'], pi: [], notices: [`${String(firstId)}:timeout`] });
      // A tag came back (the third turn), so the echo is trusted again and the race has production behaviour: Dan's speech wins and the typed reply is cancelled.
      expect(worked).toBe(true);
      expect(s.pi).toEqual([SPOKEN]);
      expect(s.heard.slice(-2)).toEqual([PCM.follow, PCM.spoken]);
      expect(s.notices).toEqual([{ id: firstId, reason: 'timeout' }]);
      safe(b);
    });
  });
});

