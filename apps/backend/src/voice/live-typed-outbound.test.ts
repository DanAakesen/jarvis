import { afterEach, describe, expect, it } from 'vitest';
import { createTypedClient, type TypedClient } from './live-typed-client.testkit.js';
import { startFakeFoundry, until, fakeTrialSessionConfig, manualClock, type FakeFoundryService, type ManualClock, FAKE_API_KEY, FAKE_API_KEY_HEADER } from './live-foundry-fake.testkit.js';
import { createLiveFoundryTrialPorts } from './live-foundry-trial.js';
import { answeredFromTransport, createLiveTypedInput, liveTypedReplyAloud, type LiveTypedBinding, type LiveTypedInput, type LiveTypedOutcome, type LiveTypedStoredReply, type LiveTypedStoreResult } from './live-typed-input.js';
import { createLiveTransport, PROPOSED_LIVE_BOUNDS, type LiveTransport } from './live-webrtc.js';
import { voiceToolIdentity, type VoiceToolExecutor, type VoiceToolRun, type VoiceToolSettlement } from './tool-contract.js';

/*
 * The typed handoff wired to the REAL broker (`createLiveTransport`, its ask lane, its phase and its grant), over the loopback fake
 * service and real sockets. What is asserted is what the host writes to Foundry and what it records when Foundry answers; the fake
 * never interprets an append, so every acknowledgement and refusal here is emitted by the test, shaped as Learn documents them.
 * Nothing says what Live does with the text, so nothing here can say it was used, spoken or heard: the most it shows is saved,
 * stored in the conversation, written to the session, or accepted by Foundry for injection, and those four stay separate.
 * Time is a manual clock, so no timer fires on its own, and no paid service is called.
 */
type Frame = Record<string, unknown>;

const TYPED = 'jarvis.voice.input_text';
const RECEIPT = `${TYPED}.receipt`;
const READY = `${TYPED}.ready`;
const UNAVAILABLE = 'jarvis.voice.reply.unavailable';
const ID = (n: number) => `5b0e7a11-3c2d-4f10-9a01-6d2c8b1e${String(n).padStart(4, '0')}`;
const sdp = (kinds: readonly string[]) => `${['v=0', 'o=- 1 1 IN IP4 127.0.0.1', 's=-', 't=0 0', ...kinds.map(kind => (kind === 'application' ? 'm=application 9 UDP/DTLS/SCTP webrtc-datachannel' : `m=${kind} 9 UDP/TLS/RTP/SAVPF 111`))].join('\r\n')}\r\n`;
const input = (n: number, text: string): Frame => ({ type: TYPED, clientMessageId: ID(n), text });
// The one frame a typed message's stored answer becomes: quiet-channel context for the whole session, asking the model to say it.
const typedAppend = (text: string, answer: string, eventId = 'say-1'): Frame => ({
  type: 'session.thinking.append', event_id: eventId, delegation_id: null, content: liveTypedReplyAloud(text, answer),
});
const clone = (frame: Frame): Frame => JSON.parse(JSON.stringify(frame)) as Frame;
// A short real window for a frame that should NOT arrive: only a real socket makes this necessary.
const quiet = () => new Promise<void>(resolve => setTimeout(resolve, 25));
const BINDING = (epoch: number): LiveTypedBinding => ({ jarvisSessionId: 'js-1', epoch, grantId: 'grant-1' });
// One transcript fragment of the provider's, shaped as Learn documents it: the model's own speech, or Dan's.
const transcript = (side: 'model' | 'dan', delta: string): Frame => ({
  type: side === 'model' ? 'session.output_transcript.delta' : 'session.input_transcript.delta', delta, start_ms: 0, end_ms: 400,
});

type Outcome = 'ok' | 'failed' | 'timeout' | 'cancelled' | 'superseded';

interface RigOptions {
  /** The save of Dan's message waits until `release.open()`. */
  readonly holdSaves?: boolean;
  /** A running lookup keeps running after it is aborted until the test finishes it (a lookup that is slow to unwind). */
  readonly ignoreAbort?: boolean;
  /** The conversation write of the answer fails. */
  readonly storeFails?: boolean;
  /** The conversation write finds the one reply already in History: it resolves `existing: true` and writes nothing. */
  readonly storeExisting?: boolean;
  /** The conversation write of the answer waits until `releaseStore.open()`, once it has started. */
  readonly holdStore?: boolean;
  /** Dan's messages the host already holds, by the validated client id: persist answers them as `existing`. */
  readonly ownerHas?: Readonly<Record<string, string>>;
}

interface Rig {
  readonly service: FakeFoundryService;
  readonly transport: LiveTransport;
  readonly host: LiveTypedInput;
  readonly clock: ManualClock;
  readonly saved: string[];
  /** The `clientMessageId` of every save the host was asked for. */
  readonly persistIds: string[];
  readonly stored: LiveTypedStoredReply[];
  readonly conversation: string[];
  readonly started: Array<{ callId: string; typed: boolean; saw: string[]; signal: AbortSignal; isCurrent: () => boolean }>;
  /** Every `callId:tool` the broker asked the host to cancel (what the entry wires to its Jarvis turn's own cancel). */
  readonly cancelled: string[];
  readonly toClient: Frame[];
  readonly hostFrames: Array<{ frame: Frame; binding: LiveTypedBinding }>;
  readonly closes: Array<[number, string]>;
  readonly errors: unknown[];
  /** What the host would record about each stored answer's spoken append, in order (`onOutcome`). */
  readonly outcomes: LiveTypedOutcome[];
  /** What the broker itself reported (`source: message`), apart from the host's own errors. */
  readonly brokerErrors: string[];
  readonly log: string[];
  readonly release: { open(): void };
  readonly releaseStore: { open(): void };
  sid(): string;
  connect(): Promise<void>;
  voiceAsk(delegation: string, callId: string): void;
  typedStarted(n: number): boolean;
  finish(callId: string, answer: string): void;
  fail(callId: string, outcome: Exclude<Outcome, 'ok'>): void;
  /** The executor itself throws, as a Jarvis turn that broke would. */
  reject(callId: string, error: Error): void;
  stop(target: Frame, requestId?: string): unknown;
  /** Dan stops one lookup by the epoch and call id the device was told. */
  stopNamed(callId: string, requestId?: string, epoch?: number): unknown;
  hangup(): unknown;
  /** The host's own signal aborts (its grant's lifetime ended): the signal every typed turn runs under. */
  abortHost(): void;
  /** The host loses its transport (a replacing connect, a dropped call). */
  detach(): void;
  fromFoundry(sessionId?: string): Frame[];
  appended(sessionId?: string): Frame[];
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function createRig(options: RigOptions = {}): Promise<Rig> {
  const service = await startFakeFoundry();
  const ports = createLiveFoundryTrialPorts({ baseUrl: service.baseUrl, credential: () => ({ [FAKE_API_KEY_HEADER]: FAKE_API_KEY }) });
  const clock = manualClock();
  const saved: string[] = [];
  const persistIds: string[] = [];
  const stored: LiveTypedStoredReply[] = [];
  const conversation: string[] = [];
  const started: Rig['started'] = [];
  const cancelled: string[] = [];
  const settle = new Map<string, (answer: string, outcome?: Outcome) => void>();
  const rejectors = new Map<string, (error: Error) => void>();
  const toClient: Frame[] = [];
  const hostFrames: Rig['hostFrames'] = [];
  const closes: Array<[number, string]> = [];
  const errors: unknown[] = [];
  const outcomes: LiveTypedOutcome[] = [];
  const brokerErrors: string[] = [];
  const log: string[] = [];
  const abort = new AbortController();
  let ids = 0;
  let open: () => void = () => undefined;
  const gate = options.holdSaves ? new Promise<void>(resolve => { open = resolve; }) : Promise.resolve();
  let openStore: () => void = () => undefined;
  const storeGate = options.holdStore ? new Promise<void>(resolve => { openStore = resolve; }) : Promise.resolve();
  let attached: LiveTransport | undefined;

  // A turn that finishes only when the test says so, with the conversation it can see at the moment it starts.
  const executor: VoiceToolExecutor = {
    execute(run) {
      run.dispatched();
      const { callId, typed } = run.request;
      started.push({ callId, typed, saw: [...conversation], signal: run.signal, isCurrent: run.isCurrent });
      return new Promise<VoiceToolSettlement>((resolve, reject) => {
        rejectors.set(callId, reject);
        settle.set(callId, (answer, outcome = 'ok') => {
          // The relay stores a spoken answer and the host's store port stores a typed one: the rig must not store either twice.
          if (!typed && outcome === 'ok') conversation.push(answer);
          resolve({ kind: 'output', identity: voiceToolIdentity(run.request), output: { ok: outcome === 'ok', outcome, answer }, visualAnswer: false });
        });
        if (!options.ignoreAbort) run.signal.addEventListener('abort', () => resolve({ kind: 'abandoned' }), { once: true });
      });
    },
  };

  const holder: { host?: LiveTypedInput } = {};
  const transport = createLiveTransport({
    grant: { jarvisSessionId: 'js-1', grantId: 'grant-1', deviceInstanceId: 'dev-1', origin: 'iphone', video: [] },
    session: ports.session,
    // The host's own wrapper: every provider event is also read by the typed input, before the broker sees it.
    sideband: {
      attach: (sessionId, handlers, signal) => ports.sideband.attach(sessionId, {
        ...handlers,
        event: event => { holder.host?.providerEvent(event); handlers.event(event); },
      }, signal),
    },
    clock,
    bounds: PROPOSED_LIVE_BOUNDS,
    sessionConfig: fakeTrialSessionConfig(),
    client: frame => { toClient.push(clone(frame)); },
    executor,
    stopRunningWork: (identity, tool) => { cancelled.push(`${identity.callId}:${tool}`); },
    onError: (error, source) => { brokerErrors.push(`${source}: ${error instanceof Error ? error.message : String(error)}`); },
    resolveOwnerWords: call => ({
      kind: 'final',
      words: { turnId: `turn-${call.identity.callId}`, text: 'words of Dan', messageId: `message-${call.identity.callId}`, sessionId: 'js-1', carPlay: false, typed: false },
    }),
    onLifecycle: event => { holder.host?.lifecycle(event); },
  });
  attached = transport;

  const answered = answeredFromTransport({
    transport: () => attached,
    signal: abort.signal,
    isCurrent: () => true,
    newEventId: () => `say-${++ids}`,
    store: async (reply): Promise<LiveTypedStoreResult> => {
      log.push('store');
      stored.push(reply);
      await storeGate;
      if (options.storeFails) throw new Error('the conversation could not be written');
      if (options.storeExisting) return { messageId: 'reply-existing', existing: true };
      conversation.push(reply.text);
      return { messageId: `reply-${stored.length}` };
    },
  });
  const host = createLiveTypedInput({
    scope: 'iphone',
    jarvisSessionId: 'js-1',
    persist: async turn => {
      await gate;
      persistIds.push(turn.clientMessageId);
      const owned = options.ownerHas?.[turn.clientMessageId];
      if (owned !== undefined) return { messageId: owned, existing: true };
      saved.push(turn.text);
      conversation.push(turn.text);
      return { messageId: `message-${saved.length}` };
    },
    send: (frame, binding) => {
      toClient.push(clone(frame));
      hostFrames.push({ frame: clone(frame), binding });
      if (frame.type === RECEIPT) log.push('receipt');
    },
    close: (code, reason) => { closes.push([code, reason]); },
    onError: error => { errors.push(error); },
    onOutcome: outcome => { outcomes.push(outcome); },
    answered: { ...answered, speak: (content, eventId) => { log.push('speak'); return answered.speak(content, eventId); } },
  });
  holder.host = host;
  cleanups.push(async () => {
    abort.abort();
    open();
    openStore();
    transport.close();
    await service.stop();
  });

  const sid = () => [...service.sessionIds()].reverse().find(id => service.attached(id)) ?? service.sessionIds().at(-1)!;
  const control = (frame: Frame) => transport.fromClient({ jarvisSessionId: 'js-1', grantId: 'grant-1', epoch: transport.snapshot().epoch ?? 0, ...frame });
  return {
    service, transport, host, clock, saved, persistIds, stored, conversation, started, cancelled, toClient, hostFrames, closes, errors, outcomes, brokerErrors, log,
    release: { open: () => open() },
    releaseStore: { open: () => openStore() },
    sid,
    async connect() {
      await transport.connect({ sdp: sdp(['audio', 'application']) });
      await until(() => service.attached(sid()), 'the sideband');
    },
    voiceAsk(delegation, callId) {
      service.emit(sid(), { type: 'session.delegation.created', delegation: { id: delegation, type: 'delegation', target: 'responses', response_id: `resp_${delegation}` } });
      service.emit(sid(), { type: 'response.event', delegation_id: delegation, event: { type: 'response.output_item.done', item: { type: 'function_call', call_id: callId, name: 'ask_jarvis', arguments: '{"request":"synthetic paraphrase"}' } } });
      service.emit(sid(), { type: 'response.event', delegation_id: delegation, event: { type: 'response.completed' } });
    },
    typedStarted: n => started.some(entry => entry.callId === `typed_message-${n}`),
    finish: (callId, answer) => settle.get(callId)!(answer),
    fail: (callId, outcome) => settle.get(callId)!('Sorry, that did not work.', outcome),
    reject: (callId, error) => rejectors.get(callId)!(error),
    stop: (target, requestId = 'req-stop') => control({ type: 'jarvis.live.stop', requestId, target }),
    stopNamed: (callId, requestId = 'req-stop-named', epoch = transport.snapshot().epoch ?? 0) =>
      control({ type: 'jarvis.live.stop', requestId, target: { kind: 'retained_work', epoch, callId } }),
    hangup: () => control({ type: 'jarvis.live.hangup', requestId: 'req-hangup' }),
    abortHost: () => abort.abort(),
    detach: () => { attached = undefined; },
    fromFoundry: (id = sid()) => service.received(id),
    appended: (id = sid()) => service.received(id).filter(frame => frame.type === 'session.thinking.append' || frame.type === 'session.commentary.append'),
  };
}

describe('typed handoff wired to the real broker (offline, loopback)', () => {
  it('saves, receipts, asks the existing Jarvis turn once, stores the answer, then writes it to the same session as one reply-aloud append, and nothing says it was spoken', async () => {
    const rig = await createRig();
    await rig.connect();
    expect(rig.hostFrames[0]).toEqual({ frame: { type: READY, maxChars: 4000, interruptResponse: false }, binding: BINDING(1) });
    const before = rig.fromFoundry().length;

    rig.host.receive(input(1, 'Only the red one.'));
    await until(() => rig.typedStarted(1), 'the typed turn');
    expect(rig.toClient.filter(frame => frame.type === RECEIPT)).toEqual([{ type: RECEIPT, clientMessageId: ID(1), status: 'accepted', messageId: 'message-1' }]);
    expect(rig.started[0]).toMatchObject({ typed: true, saw: ['Only the red one.'] });
    expect(rig.host.snapshot().turns[0]).toMatchObject({ state: 'saved', reply: 'running', handoff: 'none', speech: 'none' });
    expect(rig.appended()).toEqual([]);

    rig.finish('typed_message-1', 'Red it is.');
    await until(() => rig.appended().length === 1, 'the answer');
    expect(rig.log).toEqual(['receipt', 'store', 'speak']);
    expect(rig.stored).toEqual([{
      answerKey: 'typed-answer:message-1', clientMessageId: ID(1), messageId: 'message-1', text: 'Red it is.', jarvisSessionId: 'js-1', epoch: 1, grantId: 'grant-1',
    }]);
    expect(rig.appended()).toEqual([{
      type: 'session.thinking.append', event_id: 'say-1', delegation_id: null,
      content: 'The caller typed "Only the red one.". Jarvis answered "Red it is.". Say that answer aloud now.',
    }]);
    // Never a user turn, a response request or commentary: a second inference or a second spoken path would show here.
    expect(rig.fromFoundry().slice(before).map(frame => frame.type)).toEqual(['session.thinking.append']);
    expect(rig.host.snapshot().turns[0]).toMatchObject({ state: 'saved', reply: 'stored', replyMessageId: 'reply-1', handoff: 'sent', speech: 'unknown', noReplyFrame: 'none' });

    rig.service.emit(rig.sid(), { type: 'session.thinking.appended', client_event_id: 'say-1' });
    await until(() => rig.host.snapshot().turns[0]?.handoff === 'acknowledged', 'the acknowledgement');
    expect(rig.host.snapshot().turns[0]).toMatchObject({ reply: 'stored', handoff: 'acknowledged', speech: 'unknown' });
  });

  it('a Send during a running lookup is saved and receipted at once, never stops the lookup, and its answer follows the lookup', async () => {
    const rig = await createRig();
    await rig.connect();
    rig.voiceAsk('d1', 'c-voice');
    await until(() => rig.started.some(entry => entry.callId === 'c-voice'), 'the voice lookup to start');

    rig.host.receive(input(1, 'Only the red one.'));
    await until(() => rig.toClient.some(frame => frame.type === RECEIPT), 'the receipt');
    await quiet();
    // Saved, and waiting its turn on the one ask lane: the lookup was not stopped or replaced, and nothing is stored or voiced yet.
    expect(rig.started.map(entry => entry.callId)).toEqual(['c-voice']);
    expect(rig.started[0]!.signal.aborted).toBe(false);
    expect(rig.host.snapshot().turns[0]).toMatchObject({ state: 'saved', receipt: 'sent', reply: 'asked', handoff: 'none' });
    expect(rig.stored).toEqual([]);
    expect(rig.appended()).toEqual([]);

    rig.finish('c-voice', 'done voice');
    await until(() => rig.typedStarted(1), 'the typed turn to start once the lookup finished');
    expect(rig.fromFoundry().some(frame => frame.type === 'response.item.create' && (frame.item as Frame).call_id === 'c-voice')).toBe(true);
    expect(rig.started[0]!.signal.aborted).toBe(false);
    expect(rig.host.snapshot().turns[0]).toMatchObject({ reply: 'running' });

    rig.finish('typed_message-1', 'Red it is.');
    await until(() => rig.appended().length === 1, 'the answer');
    expect(rig.appended()).toEqual([typedAppend('Only the red one.', 'Red it is.')]);
    expect(rig.fromFoundry().some(frame => frame.type === 'session.commentary.append')).toBe(false);
  });

  it('a Stop of all work is applied in the same call even while a slow lookup holds the lane: it never waits for the lookup, and stops the typed turn queued behind it before it starts', async () => {
    const rig = await createRig({ ignoreAbort: true });
    await rig.connect();
    rig.voiceAsk('d1', 'c-lookup');
    await until(() => rig.started.some(entry => entry.callId === 'c-lookup'), 'the lookup to start');
    rig.host.receive(input(1, 'Actually, only the red one.'));
    await until(() => rig.toClient.some(frame => frame.type === RECEIPT), 'the receipt');
    expect(rig.host.snapshot().turns[0]).toMatchObject({ reply: 'asked' });

    // Synchronous: no await between the call and its result, and the lookup is still holding the lane.
    const outcome = rig.stop({ kind: 'all_work' });
    expect(outcome).toMatchObject({ status: 'applied', stoppedCallIds: ['c-lookup', 'typed_message-1'] });
    expect(rig.started[0]!.signal.aborted).toBe(true);
    // The typed turn never started, so it is `never_started` and the host's cancel was asked only for the lookup that ran.
    expect(rig.cancelled).toEqual(['c-lookup:ask_jarvis']);
    expect(rig.toClient.filter(frame => frame.type === 'jarvis.live.work.finished')).toMatchObject([
      { callId: 'c-lookup', outcome: 'stopped' },
      { callId: 'typed_message-1', outcome: 'stopped' },
    ]);
    expect(rig.started.map(entry => entry.callId)).toEqual(['c-lookup']);
    // Dan's own message stays saved; only the reply is given up.
    await until(() => rig.host.snapshot().turns[0]?.reply === 'abandoned', 'the host to see the stop');
    expect(rig.saved).toEqual(['Actually, only the red one.']);

    rig.finish('c-lookup', 'late answer of the stopped lookup');
    await quiet();
    // The stop answered the call at once; its late text never reaches the model, and the typed turn never starts afterwards.
    expect(JSON.stringify(rig.fromFoundry())).not.toContain('late answer of the stopped lookup');
    expect(rig.fromFoundry().filter(frame => frame.type === 'response.item.create' && (frame.item as Frame).call_id === 'c-lookup')).toHaveLength(1);
    expect(rig.started.map(entry => entry.callId)).toEqual(['c-lookup']);
    expect(rig.stored).toEqual([]);
    expect(rig.appended()).toEqual([]);
  });

  it('a refusal of the append is shown and never retried, and the stored answer stays in the conversation', async () => {
    const rig = await createRig();
    await rig.connect();
    rig.host.receive(input(1, 'Is it open?'));
    await until(() => rig.typedStarted(1), 'the typed turn');
    rig.finish('typed_message-1', 'Yes, until nine.');
    await until(() => rig.appended().length === 1, 'the append');
    rig.service.emit(rig.sid(), { type: 'error', error: { client_event_id: 'say-1', code: 'invalid_request' } });
    await until(() => rig.host.snapshot().turns[0]?.handoff === 'refused', 'the refusal');
    await quiet();
    expect(rig.appended()).toHaveLength(1);
    expect(rig.host.snapshot().turns[0]).toMatchObject({ reply: 'stored', handoff: 'refused', speech: 'none' });
    expect(rig.conversation).toEqual(['Is it open?', 'Yes, until nine.']);
    expect(rig.toClient.some(frame => frame.type === UNAVAILABLE)).toBe(false);
    // Foundry's own code is kept for the host's log, and a refused append is never watched for speech.
    rig.service.emit(rig.sid(), transcript('model', 'Anything else?'));
    rig.service.emit(rig.sid(), transcript('dan', 'No.'));
    await quiet();
    expect(rig.host.snapshot().turns[0]).toMatchObject({ handoff: 'refused', speech: 'none' });
    expect(rig.outcomes).toEqual([
      { kind: 'handoff', epoch: 1, state: 'sent' },
      { kind: 'handoff', epoch: 1, state: 'refused', code: 'invalid_request' },
    ]);
  });

  it('Dan\'s typed answer reaches Live as one null-delegation reply-aloud append, and a model that stays silent after Foundry accepted it is recorded as such', async () => {
    const rig = await createRig();
    await rig.connect();
    // The model has spoken once on this call, so its speech does reach the sideband.
    rig.service.emit(rig.sid(), transcript('model', 'Hello Dan.'));
    rig.host.receive(input(1, 'Only the red one.'));
    await until(() => rig.typedStarted(1), 'the typed turn');
    rig.finish('typed_message-1', 'Red it is.');
    await until(() => rig.appended().length === 1, 'the answer');
    // Session-level context with no delegation, and nothing that asks Live for a response.
    expect(rig.appended()).toEqual([typedAppend('Only the red one.', 'Red it is.')]);
    rig.service.emit(rig.sid(), { type: 'session.thinking.appended', client_event_id: 'say-1' });
    await until(() => rig.host.snapshot().turns[0]?.handoff === 'acknowledged', 'the acknowledgement');
    expect(rig.host.snapshot().turns[0]).toMatchObject({ handoff: 'acknowledged', speech: 'unknown' });

    // Blank fragments are no speech from either side; then Dan speaks and the model has said nothing since the acknowledgement.
    rig.service.emit(rig.sid(), transcript('model', '  '));
    rig.service.emit(rig.sid(), transcript('dan', 'Wait, I meant the blue one.'));
    await until(() => rig.host.snapshot().turns[0]?.speech !== 'unknown', 'the evidence');
    expect(rig.host.snapshot().turns[0]).toMatchObject({ handoff: 'acknowledged', speech: 'no_model_speech_seen', speechWhy: 'dan_spoke_first' });
    expect(rig.outcomes).toEqual([
      { kind: 'handoff', epoch: 1, state: 'sent' },
      { kind: 'handoff', epoch: 1, state: 'acknowledged' },
      { kind: 'speech', epoch: 1, evidence: 'no_model_speech_seen', why: 'dan_spoke_first' },
    ]);
    // One Jarvis turn, one append, no response or item request of the host's own: nothing ran twice.
    expect(rig.started.filter(entry => entry.typed)).toHaveLength(1);
    expect(rig.fromFoundry().filter(frame => frame.type === 'response.create' || frame.type === 'response.item.create' || frame.type === 'session.commentary.append')).toEqual([]);
    expect(rig.stored).toHaveLength(1);
  });

  it('model speech after the acknowledgement is recorded as seen once, and speech before it, or later, changes nothing', async () => {
    const rig = await createRig();
    await rig.connect();
    rig.host.receive(input(1, 'Is it open?'));
    await until(() => rig.typedStarted(1), 'the typed turn');
    rig.finish('typed_message-1', 'Yes, until nine.');
    await until(() => rig.appended().length === 1, 'the answer');
    // Speech that arrived before the acknowledgement is not this append's.
    rig.service.emit(rig.sid(), transcript('model', 'Earlier words.'));
    rig.service.emit(rig.sid(), { type: 'session.thinking.appended', client_event_id: 'say-1' });
    await until(() => rig.host.snapshot().turns[0]?.handoff === 'acknowledged', 'the acknowledgement');
    expect(rig.host.snapshot().turns[0]).toMatchObject({ speech: 'unknown' });

    rig.service.emit(rig.sid(), transcript('model', 'Until nine.'));
    await until(() => rig.host.snapshot().turns[0]?.speech === 'model_speech_seen', 'the evidence');
    rig.service.emit(rig.sid(), transcript('dan', 'Thanks.'));
    rig.service.emit(rig.sid(), transcript('model', 'You are welcome.'));
    await quiet();
    expect(rig.host.snapshot().turns[0]).toMatchObject({ handoff: 'acknowledged', speech: 'model_speech_seen' });
    expect(rig.host.snapshot().turns[0]).not.toHaveProperty('speechWhy');
    expect(rig.outcomes.filter(outcome => outcome.kind === 'speech')).toEqual([{ kind: 'speech', epoch: 1, evidence: 'model_speech_seen' }]);
  });

  it('a call that ends after the acknowledgement with no model speech on the whole call is unobservable, never silence', async () => {
    const rig = await createRig();
    await rig.connect();
    rig.host.receive(input(1, 'Is it open?'));
    await until(() => rig.typedStarted(1), 'the typed turn');
    rig.finish('typed_message-1', 'Yes, until nine.');
    await until(() => rig.appended().length === 1, 'the answer');
    rig.service.emit(rig.sid(), { type: 'session.thinking.appended', client_event_id: 'say-1' });
    await until(() => rig.host.snapshot().turns[0]?.handoff === 'acknowledged', 'the acknowledgement');

    expect(rig.hangup()).toMatchObject({ status: 'applied' });
    await until(() => rig.host.snapshot().turns[0]?.speech !== 'unknown', 'the end to be recorded');
    expect(rig.host.snapshot().turns[0]).toMatchObject({ handoff: 'acknowledged', speech: 'unobservable', speechWhy: 'session_ended' });
  });

  it('a spoken follow-up that arrives while the typed turn runs waits for it on the one lane', async () => {
    const rig = await createRig();
    await rig.connect();
    rig.host.receive(input(1, 'Only the red one.'));
    await until(() => rig.typedStarted(1), 'the typed turn');

    rig.voiceAsk('d2', 'c-follow');
    await quiet();
    expect(rig.started.map(entry => entry.callId)).toEqual(['typed_message-1']);

    rig.finish('typed_message-1', 'Red it is.');
    await until(() => rig.started.some(entry => entry.callId === 'c-follow'), 'the follow-up to start');
    // T15: the store runs inside the lane, so the follow-up starts with Dan's message and the stored reply in the conversation, once.
    expect(rig.started.find(entry => entry.callId === 'c-follow')!.saw).toEqual(['Only the red one.', 'Red it is.']);
    rig.finish('c-follow', 'Booked.');
    await until(() => rig.fromFoundry().some(frame => frame.type === 'response.item.create' && (frame.item as Frame).call_id === 'c-follow'), 'the follow-up answer');
    expect(rig.conversation).toEqual(['Only the red one.', 'Red it is.', 'Booked.']);
    expect(rig.stored).toHaveLength(1);
  });

  it('a held answer write keeps the lane: a spoken follow-up behind it starts only once the answer is in the conversation, and sees it once', async () => {
    const rig = await createRig({ holdStore: true });
    await rig.connect();
    rig.host.receive(input(1, 'Only the red one.'));
    await until(() => rig.typedStarted(1), 'the typed turn');
    rig.voiceAsk('d2', 'c-follow');
    rig.finish('typed_message-1', 'Red it is.');
    await until(() => rig.stored.length === 1, 'the answer write to start');
    await quiet();
    // The answer exists and its write is held: the lane is still the typed turn's, so the follow-up has not started.
    expect(rig.started.map(entry => entry.callId)).toEqual(['typed_message-1']);
    expect(rig.conversation).toEqual(['Only the red one.']);
    expect(rig.appended()).toEqual([]);

    rig.releaseStore.open();
    await until(() => rig.started.some(entry => entry.callId === 'c-follow'), 'the follow-up to start once the write ended');
    expect(rig.started.find(entry => entry.callId === 'c-follow')!.saw).toEqual(['Only the red one.', 'Red it is.']);
    await until(() => rig.appended().length === 1, 'the answer to be written to the session');
    expect(rig.log).toEqual(['receipt', 'store', 'speak']);
    expect(rig.stored).toHaveLength(1);
    expect(rig.conversation.filter(entry => entry === 'Red it is.')).toHaveLength(1);
    expect(rig.host.snapshot().turns[0]).toMatchObject({ reply: 'stored', replyMessageId: 'reply-1', handoff: 'sent' });
  });

  it('a Stop is applied at once while an answer write holds the lane, stops the queued follow-up before it ever starts, and the write still lands once', async () => {
    const rig = await createRig({ holdStore: true });
    await rig.connect();
    rig.host.receive(input(1, 'Only the red one.'));
    await until(() => rig.typedStarted(1), 'the typed turn');
    rig.voiceAsk('d2', 'c-follow');
    rig.finish('typed_message-1', 'Red it is.');
    await until(() => rig.stored.length === 1, 'the answer write to start');

    // Synchronous, and the write is still held: the stop never waits for it.
    const outcome = rig.stop({ kind: 'all_work' });
    expect(outcome).toMatchObject({ status: 'applied', stoppedCallIds: ['c-follow'] });
    // The typed lookup finished before the write began; only the follow-up is stopped.
    expect(rig.toClient.filter(frame => frame.type === 'jarvis.live.work.finished')).toMatchObject([
      { callId: 'typed_message-1', outcome: 'answered' },
      { callId: 'c-follow', outcome: 'stopped' },
    ]);
    await quiet();
    expect(rig.started.map(entry => entry.callId)).toEqual(['typed_message-1']);
    expect(rig.conversation).toEqual(['Only the red one.']);

    rig.releaseStore.open();
    await until(() => rig.host.snapshot().turns[0]?.reply === 'stored', 'stored reply');
    expect(rig.appended()).toEqual([]);
    expect(rig.started.map(entry => entry.callId)).toEqual(['typed_message-1']);
    expect(rig.stored).toHaveLength(1);
    expect(rig.conversation).toEqual(['Only the red one.', 'Red it is.']);
  });

  it.each([
    ['a hangup', (rig: Rig) => rig.hangup()],
    ['a revoke', (rig: Rig) => rig.transport.revoke()],
  ] as const)('%s is applied at once while an answer write holds the lane; the answer is stored once and never voiced', async (_name, end) => {
    const rig = await createRig({ holdStore: true });
    await rig.connect();
    rig.host.receive(input(1, 'Is it open?'));
    await until(() => rig.typedStarted(1), 'the typed turn');
    rig.finish('typed_message-1', 'Yes, until nine.');
    await until(() => rig.stored.length === 1, 'the answer write to start');

    end(rig);
    expect(rig.transport.snapshot().phase === 'ended' || rig.transport.snapshot().revoked).toBe(true);
    expect(rig.conversation).toEqual(['Is it open?']);
    // The write is still in flight: nothing is a failure yet, so nothing is sent.
    expect(rig.toClient.some(frame => frame.type === UNAVAILABLE)).toBe(false);

    rig.releaseStore.open();
    await until(() => rig.host.snapshot().turns[0]?.handoff === 'not_delivered', 'the answer to be held back');
    expect(rig.host.snapshot().turns[0]).toMatchObject({ reply: 'stored', why: 'not_live', speech: 'none' });
    expect(rig.stored).toHaveLength(1);
    expect(rig.conversation).toEqual(['Is it open?', 'Yes, until nine.']);
    expect(rig.appended()).toEqual([]);
  });

  it('a rejected answer write releases the lane: the follow-up starts, the failure stays host-side, nothing is voiced, and it is never reported as a timeout', async () => {
    const rig = await createRig({ storeFails: true });
    await rig.connect();
    rig.host.receive(input(1, 'Is it open?'));
    await until(() => rig.typedStarted(1), 'the typed turn');
    rig.voiceAsk('d2', 'c-follow');
    rig.finish('typed_message-1', 'Yes, until nine.');
    await until(() => rig.started.some(entry => entry.callId === 'c-follow'), 'the follow-up to start');
    expect(rig.started.find(entry => entry.callId === 'c-follow')!.saw).toEqual(['Is it open?']);
    expect(rig.host.snapshot().turns[0]).toMatchObject({ reply: 'store_failed', handoff: 'none', speech: 'none', noReplyFrame: 'sent', noReplyReason: 'ambiguous' });
    expect(rig.errors).toHaveLength(1);
    expect(rig.toClient.filter(frame => frame.type === UNAVAILABLE).map(frame => frame.reason)).toEqual(['ambiguous']);
    expect(rig.appended()).toEqual([]);
  });

  it('the host\'s own signal aborting releases the lane while the write is still in flight, and the write is never cancelled', async () => {
    const rig = await createRig({ holdStore: true });
    await rig.connect();
    rig.host.receive(input(1, 'Only the red one.'));
    await until(() => rig.typedStarted(1), 'the typed turn');
    rig.voiceAsk('d2', 'c-follow');
    rig.finish('typed_message-1', 'Red it is.');
    await until(() => rig.stored.length === 1, 'the answer write to start');
    await quiet();
    expect(rig.started.map(entry => entry.callId)).toEqual(['typed_message-1']);

    rig.abortHost();
    await until(() => rig.started.some(entry => entry.callId === 'c-follow'), 'the lane to be released');
    // The follow-up could not wait for a write that the host gave up on, so it does not see the answer yet, and the write goes on.
    expect(rig.started.find(entry => entry.callId === 'c-follow')!.saw).toEqual(['Only the red one.']);
    expect(rig.host.snapshot().turns[0]).toMatchObject({ reply: 'running' });

    rig.releaseStore.open();
    await until(() => rig.host.snapshot().turns[0]?.reply === 'stored', 'the write to land');
    expect(rig.stored).toHaveLength(1);
    expect(rig.conversation).toContain('Red it is.');
    expect(rig.errors).toEqual([]);
  });

  it('a message the host already holds is acknowledged with the owner\'s message and starts, stores and writes nothing, on any socket', async () => {
    const rig = await createRig({ ownerHas: { [ID(1)]: 'owner-message-9' } });
    await rig.connect();
    const before = rig.fromFoundry().length;

    // The same client id arrives again (a reconnect's new socket and host input); upper case is the same id.
    rig.host.receive({ ...input(1, 'Only the red one.'), clientMessageId: ID(1).toUpperCase() });
    await until(() => rig.toClient.some(frame => frame.type === RECEIPT), 'the receipt');
    await quiet();
    expect(rig.persistIds).toEqual([ID(1)]);
    expect(rig.toClient.filter(frame => frame.type === RECEIPT)).toEqual([
      { type: RECEIPT, clientMessageId: ID(1).toUpperCase(), status: 'accepted', messageId: 'owner-message-9' },
    ]);
    expect(rig.started).toEqual([]);
    expect(rig.stored).toEqual([]);
    expect(rig.appended()).toEqual([]);
    expect(rig.fromFoundry()).toHaveLength(before);
    expect(rig.host.snapshot().turns[0]).toMatchObject({ state: 'saved', save: 'existing', messageId: 'owner-message-9', reply: 'none', handoff: 'none', speech: 'none' });

    // A duplicate Send of the saved one is acknowledged again, and nothing else.
    rig.host.receive(input(1, 'Only the red one.'));
    await quiet();
    expect(rig.toClient.filter(frame => frame.type === RECEIPT)).toHaveLength(2);
    expect(rig.persistIds).toEqual([ID(1)]);
    expect(rig.started).toEqual([]);
    expect(rig.stored).toEqual([]);
  });

  it('is one saved message, one Jarvis turn, one stored answer and one append in one live conversation, whatever repeats', async () => {
    const rig = await createRig();
    await rig.connect();
    rig.host.receive(input(1, 'Only the red one.'));
    await until(() => rig.typedStarted(1), 'the typed turn');
    rig.host.receive(input(1, 'Only the red one.'));
    rig.host.receive({ ...input(1, 'Only the red one.'), clientMessageId: ID(1).toUpperCase() });
    await quiet();
    expect(rig.saved).toEqual(['Only the red one.']);
    // The validated, lower-cased client id reaches the save (once: the duplicates never save again).
    expect(rig.persistIds).toEqual([ID(1)]);
    expect(rig.started.filter(entry => entry.typed)).toHaveLength(1);
    expect(rig.toClient.filter(frame => frame.type === RECEIPT).map(frame => frame.messageId)).toEqual(['message-1', 'message-1', 'message-1']);

    rig.finish('typed_message-1', 'Done.');
    await until(() => rig.appended().length === 1, 'the append');
    // A duplicate after the answer is acknowledged again and starts, stores and speaks nothing.
    rig.host.receive(input(1, 'Only the red one.'));
    await quiet();
    expect(rig.toClient.filter(frame => frame.type === RECEIPT)).toHaveLength(4);
    expect(rig.started.filter(entry => entry.typed)).toHaveLength(1);
    expect(rig.stored).toHaveLength(1);
    expect(rig.appended()).toHaveLength(1);
    expect(rig.log.filter(entry => entry === 'speak')).toHaveLength(1);
    expect(rig.service.sessionIds()).toHaveLength(1);
  });

  it('a real timeout is "no reply": the receipt, then one reply.unavailable, and the canned failure copy is never stored or voiced', async () => {
    const rig = await createRig();
    await rig.connect();
    rig.host.receive(input(1, 'Is it open?'));
    await until(() => rig.typedStarted(1), 'the typed turn');
    rig.fail('typed_message-1', 'timeout');
    await until(() => rig.toClient.some(frame => frame.type === UNAVAILABLE), 'reply.unavailable');
    expect(rig.toClient.filter(frame => String(frame.type).startsWith('jarvis.voice.')).map(frame => frame.type)).toEqual([READY, RECEIPT, UNAVAILABLE]);
    expect(rig.hostFrames.at(-1)).toEqual({ frame: { type: UNAVAILABLE, messageId: 'message-1', reason: 'timeout' }, binding: BINDING(1) });
    await quiet();
    expect(rig.stored).toEqual([]);
    expect(rig.appended()).toEqual([]);
    expect(rig.host.snapshot().turns[0]).toMatchObject({ reply: 'no_reply', handoff: 'none', speech: 'none', noReplyFrame: 'sent' });
  });

  it.each([['failed', 'failed'], ['cancelled', 'abandoned'], ['superseded', 'abandoned']] as const)(
    'a turn that is %s is a host-only outcome: no reply.unavailable, nothing stored, nothing voiced',
    async (outcome, reply) => {
      const rig = await createRig();
      await rig.connect();
      rig.host.receive(input(1, 'Is it open?'));
      await until(() => rig.typedStarted(1), 'the typed turn');
      rig.fail('typed_message-1', outcome);
      await until(() => rig.host.snapshot().turns[0]?.reply === reply, 'the outcome');
      await quiet();
      expect(rig.toClient.some(frame => frame.type === UNAVAILABLE)).toBe(false);
      expect(rig.stored).toEqual([]);
      expect(rig.appended()).toEqual([]);
      expect(rig.host.snapshot().turns[0]).toMatchObject({ reply, handoff: 'none', noReplyFrame: 'none' });
    },
  );

  it('an answer that cannot be stored is not voiced: the device sees the executor result once, then one "ambiguous" after it, and never a second terminal or a timeout', async () => {
    const rig = await createRig({ storeFails: true });
    await rig.connect();
    rig.host.receive(input(1, 'Is it open?'));
    await until(() => rig.typedStarted(1), 'the typed turn');
    rig.finish('typed_message-1', 'Yes, until nine.');
    await until(() => rig.host.snapshot().turns[0]?.reply === 'store_failed', 'the store failure');
    await quiet();
    expect(rig.log).toEqual(['receipt', 'store']);
    expect(rig.appended()).toEqual([]);
    expect(rig.errors).toHaveLength(1);
    expect(rig.host.snapshot().turns[0]).toMatchObject({ reply: 'store_failed', handoff: 'none', speech: 'none' });
    // work.finished stays the executor result (published before the write), and the store outcome rides on the one reply.unavailable after it.
    expect(rig.toClient.filter(frame => [RECEIPT, UNAVAILABLE, 'jarvis.live.work.finished'].includes(String(frame.type))).map(frame => frame.type)).toEqual([
      RECEIPT, 'jarvis.live.work.finished', UNAVAILABLE,
    ]);
    expect(finishedFrames(rig)).toMatchObject([{ callId: 'typed_message-1', outcome: 'answered' }]);
    expect(rig.hostFrames.at(-1)).toEqual({ frame: { type: UNAVAILABLE, messageId: 'message-1', reason: 'ambiguous' }, binding: BINDING(1) });
  });

  it.each([
    ['a hangup', async (rig: Rig) => { rig.hangup(); }],
    ['a revoke', async (rig: Rig) => { rig.transport.revoke(); }],
    ['a replaced call', async (rig: Rig) => {
      const first = rig.sid();
      rig.service.closeSession(first, 'remote_hangup');
      await until(() => rig.transport.snapshot().phase === 'ended', 'the epoch to end');
      await rig.connect();
    }],
  ] as const)('a rejected write that settles after %s sends nothing: stored-or-not stays host-side, and a new call is not told about the old one', async (_name, end) => {
    const rig = await createRig({ holdStore: true, storeFails: true });
    await rig.connect();
    rig.host.receive(input(1, 'Is it open?'));
    await until(() => rig.typedStarted(1), 'the typed turn');
    rig.finish('typed_message-1', 'Yes, until nine.');
    await until(() => rig.stored.length === 1, 'the answer write to start');

    await end(rig);
    expect(rig.toClient.some(frame => frame.type === UNAVAILABLE)).toBe(false);
    rig.releaseStore.open();
    await until(() => rig.host.snapshot().turns[0]?.reply === 'store_failed', 'the store failure');
    await quiet();
    expect(rig.host.snapshot().turns[0]).toMatchObject({ reply: 'store_failed', handoff: 'none', speech: 'none', noReplyFrame: 'withheld' });
    expect(rig.toClient.some(frame => frame.type === UNAVAILABLE)).toBe(false);
    expect(rig.errors).toHaveLength(1);
    expect(rig.appended()).toEqual([]);
    expect(finishedFrames(rig)).toMatchObject([{ callId: 'typed_message-1', outcome: 'answered' }]);
  });

  it('a reply already in History is stored once, never voiced and never reported: the lane is released and nothing is sent for it', async () => {
    const rig = await createRig({ storeExisting: true });
    await rig.connect();
    rig.host.receive(input(1, 'Is it open?'));
    await until(() => rig.typedStarted(1), 'the typed turn');
    rig.voiceAsk('d2', 'c-follow');
    rig.finish('typed_message-1', 'Yes, until nine.');
    await until(() => rig.started.some(entry => entry.callId === 'c-follow'), 'the follow-up to start');
    await quiet();
    expect(rig.host.snapshot().turns[0]).toMatchObject({ reply: 'stored', replyMessageId: 'reply-existing', replySave: 'existing', handoff: 'none', speech: 'none', noReplyFrame: 'none' });
    expect(rig.log).toEqual(['receipt', 'store']);
    expect(rig.appended()).toEqual([]);
    expect(rig.errors).toEqual([]);
    expect(rig.toClient.some(frame => frame.type === UNAVAILABLE)).toBe(false);
    expect(finishedFrames(rig)).toMatchObject([{ callId: 'typed_message-1', outcome: 'answered' }]);
  });

  it('an answer that arrives after its session ended is stored and not written to a session that never asked, and the new call is another binding', async () => {
    const rig = await createRig();
    await rig.connect();
    const first = rig.sid();
    rig.host.receive(input(1, 'Is it open?'));
    await until(() => rig.typedStarted(1), 'the typed turn');

    rig.service.closeSession(first, 'remote_hangup');
    await until(() => rig.transport.snapshot().phase === 'ended', 'the epoch to end');
    await rig.connect();
    rig.finish('typed_message-1', 'Yes, until nine.');
    await until(() => rig.host.snapshot().turns[0]?.handoff === 'not_delivered', 'the answer to be held back');
    expect(rig.host.snapshot().turns[0]).toMatchObject({ reply: 'stored', handoff: 'not_delivered', why: 'session_changed', speech: 'none', epoch: 1, grantId: 'grant-1' });
    await quiet();
    expect(rig.appended(first)).toEqual([]);
    expect(rig.appended(rig.sid())).toEqual([]);
    expect(rig.stored).toHaveLength(1);
    expect(rig.conversation).toEqual(['Is it open?', 'Yes, until nine.']);
    expect(rig.hostFrames.filter(entry => entry.frame.type === READY).map(entry => entry.binding)).toEqual([BINDING(1), BINDING(2)]);
    expect(rig.hostFrames.find(entry => entry.frame.type === RECEIPT)!.binding).toEqual(BINDING(1));
  });

  it('a host that lost its transport takes no new Send, and an answer in flight is stored and not voiced', async () => {
    const rig = await createRig();
    await rig.connect();
    rig.host.receive(input(1, 'Is it open?'));
    await until(() => rig.typedStarted(1), 'the typed turn');

    rig.detach();
    rig.host.receive(input(2, 'Anything else?'));
    expect(rig.toClient.at(-1)).toEqual({ type: RECEIPT, clientMessageId: ID(2), status: 'rejected', reason: 'not_ready' });
    expect(rig.saved).toEqual(['Is it open?']);

    rig.finish('typed_message-1', 'Yes, until nine.');
    await until(() => rig.host.snapshot().turns[0]?.handoff === 'not_delivered', 'the answer to be held back');
    expect(rig.host.snapshot().turns[0]).toMatchObject({ reply: 'stored', handoff: 'not_delivered', why: 'not_live' });
    expect(rig.appended()).toEqual([]);
    expect(rig.conversation).toEqual(['Is it open?', 'Yes, until nine.']);
  });

  it('a revoked grant takes no typed text, and an answer in flight is stored and not voiced', async () => {
    const rig = await createRig();
    await rig.connect();
    rig.host.receive(input(1, 'Is it open?'));
    await until(() => rig.typedStarted(1), 'the typed turn');
    rig.transport.revoke();
    rig.host.receive(input(2, 'Anything else?'));
    expect(rig.toClient.at(-1)).toEqual({ type: RECEIPT, clientMessageId: ID(2), status: 'rejected', reason: 'not_ready' });
    rig.finish('typed_message-1', 'Yes.');
    await until(() => rig.host.snapshot().turns[0]?.handoff === 'not_delivered', 'the answer to be held back');
    expect(rig.host.snapshot().turns[0]).toMatchObject({ reply: 'stored', why: 'not_live' });
    expect(rig.appended()).toEqual([]);
    expect(rig.saved).toEqual(['Is it open?']);
  });

  it('a degraded call takes the Send, queues the stored answer, and writes it once when the sideband is back', async () => {
    const rig = await createRig();
    await rig.connect();
    const id = rig.sid();
    rig.service.dropSideband(id);
    await until(() => rig.transport.snapshot().phase === 'degraded', 'the broker to see the drop');

    rig.host.receive(input(1, 'Is it open?'));
    await until(() => rig.typedStarted(1), 'the typed turn');
    rig.finish('typed_message-1', 'Yes, until nine.');
    await until(() => rig.host.snapshot().turns[0]?.handoff === 'queued', 'the answer to be queued');
    expect(rig.host.snapshot().turns[0]).toMatchObject({ reply: 'stored', handoff: 'queued', speech: 'unknown' });
    expect(rig.appended(id)).toEqual([]);

    rig.clock.advance(PROPOSED_LIVE_BOUNDS.reattachDelaysMs[0]!);
    await until(() => rig.transport.snapshot().phase === 'live', 'the sideband to return');
    await until(() => rig.appended(id).length === 1, 'the queued answer');
    expect(rig.host.snapshot().turns[0]).toMatchObject({ handoff: 'sent', speech: 'unknown' });
    await quiet();
    expect(rig.appended(id)).toEqual([typedAppend('Is it open?', 'Yes, until nine.')]);
    expect(rig.stored).toHaveLength(1);
  });

  it('a queued answer is lost when the call ends: it is reported not delivered, never written later and never replayed', async () => {
    const rig = await createRig();
    await rig.connect();
    const id = rig.sid();
    rig.service.dropSideband(id);
    await until(() => rig.transport.snapshot().phase === 'degraded', 'the broker to see the drop');
    rig.host.receive(input(1, 'Is it open?'));
    await until(() => rig.typedStarted(1), 'the typed turn');
    rig.finish('typed_message-1', 'Yes, until nine.');
    await until(() => rig.host.snapshot().turns[0]?.handoff === 'queued', 'the answer to be queued');

    expect(rig.hangup()).toMatchObject({ status: 'applied' });
    await until(() => rig.host.snapshot().turns[0]?.handoff === 'not_delivered', 'the end to be recorded');
    expect(rig.host.snapshot().turns[0]).toMatchObject({ reply: 'stored', handoff: 'not_delivered', why: 'session_ended', speech: 'none' });
    await rig.connect();
    await quiet();
    expect(rig.appended(id)).toEqual([]);
    expect(rig.appended(rig.sid())).toEqual([]);
    expect(rig.stored).toHaveLength(1);
  });

  it('a socket that closed before the save finished gets no receipt, and nothing is asked, stored or written for it', async () => {
    const rig = await createRig({ holdSaves: true });
    await rig.connect();
    rig.host.receive(input(1, 'Only the red one.'));
    rig.host.closeSocket();
    rig.release.open();
    await until(() => rig.saved.length === 1, 'the save');
    await quiet();
    expect(rig.toClient.filter(frame => frame.type === RECEIPT)).toEqual([]);
    expect(rig.started).toEqual([]);
    expect(rig.stored).toEqual([]);
    expect(rig.appended()).toEqual([]);
    expect(rig.host.snapshot()).toMatchObject({ unreceipted: 1, turns: [{ state: 'saved', receipt: 'withheld', reply: 'none' }] });
  });

  it('keeps typed text off the broker path: fromClient refuses it, saves nothing, and its control result is never a receipt', async () => {
    const rig = await createRig();
    await rig.connect();
    const before = rig.fromFoundry().length;
    expect(rig.transport.fromClient(input(1, 'Only the red one.'))).toEqual({ status: 'rejected', reason: 'not_allowed' });
    await quiet();
    expect(rig.saved).toEqual([]);
    expect(rig.fromFoundry()).toHaveLength(before);

    const results = rig.toClient.filter(frame => frame.type === 'jarvis.live.control.result');
    expect(results).toHaveLength(1);
    const sent: Frame[] = [];
    const client: TypedClient = createTypedClient({ owner: 'owner-1', conversationId: 'conversation-1', newId: () => ID(1), send: frame => { sent.push(frame); } });
    const binding = BINDING(1);
    client.receive({ type: READY, maxChars: 4000 }, binding);
    client.type('Only the red one.');
    client.send();
    expect(client.receive(results[0]!, binding)).toBe('ignored');
    expect(client.view()).toMatchObject({ phase: 'sending', saved: [] });
  });
});

/*
 * A lookup Dan typed is host work with no provider frame behind it, so it is listed in its own namespace (`typed_<messageId>`, no
 * delegation) and Dan stops it by the epoch and call id the device was told. These cases pin what a stop may claim: it is positive
 * only for a lookup still running, it reaches only that lookup's executor, and a late result is withheld, never stored or voiced.
 */
const TYPED_CALL = 'typed_message-1';
const finishedFrames = (rig: Rig) => rig.toClient.filter(frame => frame.type === 'jarvis.live.work.finished');
const typedReceipt = (effect: 'unconfirmed' | 'never_started', callId = TYPED_CALL, epoch = 1) => ({
  scope: 'work', workTouched: true, calls: [{ epoch, callId, tool: 'ask_jarvis', effect }],
});
const hostRun = (callId: string, controller = new AbortController()): VoiceToolRun => ({
  request: { tool: 'ask_jarvis', callId, turnId: 'turn-x', text: 'Only the red one.', messageId: 'message-x', sessionId: 'js-1', carPlay: false, typed: true },
  signal: controller.signal,
  isCurrent: () => true,
  dispatched: () => undefined,
});

describe('a lookup Dan typed is listed and stoppable by its own call id (offline, loopback)', () => {
  it('is announced once under its own call id with no delegation, and finishes once with its own outcome', async () => {
    const rig = await createRig();
    await rig.connect();
    rig.host.receive(input(1, 'Only the red one.'));
    await until(() => rig.typedStarted(1), 'the typed turn');

    const announced = rig.toClient.filter(frame => frame.type === 'jarvis.live.work.started');
    expect(announced).toEqual([{ type: 'jarvis.live.work.started', jarvisSessionId: 'js-1', grantId: 'grant-1', epoch: 1, callId: TYPED_CALL, tool: 'ask_jarvis' }]);
    expect(rig.transport.snapshot()).toMatchObject({
      ledger: [],
      lookups: [{ epoch: 1, callId: TYPED_CALL, tool: 'ask_jarvis', outcome: 'running', dispatched: true, lateResultWithheld: false }],
    });

    rig.finish(TYPED_CALL, 'Red it is.');
    await until(() => rig.appended().length === 1, 'the answer');
    expect(finishedFrames(rig)).toEqual([{ type: 'jarvis.live.work.finished', jarvisSessionId: 'js-1', grantId: 'grant-1', epoch: 1, callId: TYPED_CALL, outcome: 'answered' }]);
    expect(rig.transport.snapshot().lookups).toMatchObject([{ callId: TYPED_CALL, outcome: 'answered' }]);
    expect(rig.stopNamed(TYPED_CALL)).toEqual({ status: 'nothing_running' });
    expect(rig.cancelled).toEqual([]);
  });

  it('stops only the running typed lookup while a queued model lookup, the playback and the host keep their own state', async () => {
    const rig = await createRig();
    await rig.connect();
    rig.host.receive(input(1, 'Only the red one.'));
    await until(() => rig.typedStarted(1), 'the typed turn');
    rig.voiceAsk('d1', 'c-model');
    await until(() => rig.transport.snapshot().ledger.some(entry => entry.callId === 'c-model'), 'the model lookup to be listed');

    expect(rig.stop({ kind: 'speech' })).toEqual({ status: 'applied', stoppedCallIds: [], receipt: { scope: 'playback', workTouched: false, calls: [] } });
    expect(rig.started[0]!.signal.aborted).toBe(false);

    const outcome = rig.stopNamed(TYPED_CALL);
    expect(outcome).toEqual({ status: 'applied', stoppedCallIds: [TYPED_CALL], receipt: typedReceipt('unconfirmed') });
    expect(rig.cancelled).toEqual([`${TYPED_CALL}:ask_jarvis`]);
    expect(rig.started[0]!.signal.aborted).toBe(true);
    expect(finishedFrames(rig)).toMatchObject([{ callId: TYPED_CALL, outcome: 'stopped' }]);
    await until(() => rig.host.snapshot().turns[0]?.reply === 'abandoned', 'the host to see the stop');

    // The queued model lookup takes the lane untouched, answers once, and nothing of the stopped typed turn is stored or voiced.
    await until(() => rig.started.some(entry => entry.callId === 'c-model'), 'the model lookup to start');
    expect(rig.started.find(entry => entry.callId === 'c-model')!.signal.aborted).toBe(false);
    expect(rig.transport.snapshot().ledger).toMatchObject([{ callId: 'c-model', outcome: 'running' }]);
    rig.finish('c-model', 'done model');
    await until(() => rig.fromFoundry().some(frame => frame.type === 'response.item.create' && (frame.item as Frame).call_id === 'c-model'), 'the model answer');
    expect(rig.cancelled).toEqual([`${TYPED_CALL}:ask_jarvis`]);
    expect(rig.stored).toEqual([]);
    expect(rig.appended()).toEqual([]);
    expect(finishedFrames(rig).filter(frame => frame.callId === TYPED_CALL)).toHaveLength(1);
  });

  it('stops a typed lookup that still waits behind a model lookup without ever starting it, without cancelling the lookup that runs, and keeps the lane free', async () => {
    const rig = await createRig();
    await rig.connect();
    rig.voiceAsk('d1', 'c-model');
    await until(() => rig.started.some(entry => entry.callId === 'c-model'), 'the model lookup to start');
    rig.host.receive(input(1, 'Only the red one.'));
    await until(() => rig.toClient.some(frame => frame.type === RECEIPT), 'the receipt');
    expect(rig.transport.snapshot().lookups).toMatchObject([{ callId: TYPED_CALL, outcome: 'running', dispatched: false }]);

    const outcome = rig.stopNamed(TYPED_CALL);
    expect(outcome).toEqual({ status: 'applied', stoppedCallIds: [TYPED_CALL], receipt: typedReceipt('never_started') });
    // The host's own cancel reaches the lookup that is running, so it is never called for one that never started.
    expect(rig.cancelled).toEqual([]);
    expect(rig.started.map(entry => entry.callId)).toEqual(['c-model']);
    expect(rig.started[0]!.signal.aborted).toBe(false);
    await until(() => rig.host.snapshot().turns[0]?.reply === 'abandoned', 'the host to see the stop');

    rig.finish('c-model', 'done model');
    await until(() => rig.fromFoundry().some(frame => frame.type === 'response.item.create' && (frame.item as Frame).call_id === 'c-model'), 'the model answer');
    rig.host.receive(input(2, 'Anything else?'));
    await until(() => rig.typedStarted(2), 'the next typed turn to start on the free lane');
    expect(rig.started.map(entry => entry.callId)).toEqual(['c-model', 'typed_message-2']);
    expect(rig.started.at(-1)!.signal.aborted).toBe(false);
    expect(rig.stored).toEqual([]);
  });

  it('a stop of the model delegation leaves a queued typed lookup listed and running, and it then starts', async () => {
    const rig = await createRig();
    await rig.connect();
    rig.voiceAsk('d1', 'c-model');
    await until(() => rig.started.some(entry => entry.callId === 'c-model'), 'the model lookup to start');
    rig.host.receive(input(1, 'Only the red one.'));
    await until(() => rig.toClient.some(frame => frame.type === RECEIPT), 'the receipt');

    expect(rig.stop({ kind: 'work', delegationId: 'd1' })).toMatchObject({ status: 'applied', stoppedCallIds: ['c-model'] });
    expect(rig.cancelled).toEqual(['c-model:ask_jarvis']);
    expect(rig.transport.snapshot().lookups).toMatchObject([{ callId: TYPED_CALL, outcome: 'running' }]);
    await until(() => rig.typedStarted(1), 'the typed turn to start');
    expect(rig.started.at(-1)!.signal.aborted).toBe(false);
    expect(finishedFrames(rig).filter(frame => frame.callId === TYPED_CALL)).toEqual([]);
  });

  it('a result that arrives after the stop is withheld, never stored or voiced, and a repeated stop is only the same answer', async () => {
    const rig = await createRig({ ignoreAbort: true });
    await rig.connect();
    rig.host.receive(input(1, 'Only the red one.'));
    await until(() => rig.typedStarted(1), 'the typed turn');
    const running = rig.started.find(entry => entry.callId === TYPED_CALL)!;
    expect(running.isCurrent()).toBe(true);

    const outcome = rig.stopNamed(TYPED_CALL, 'req-1');
    expect(outcome).toEqual({ status: 'applied', stoppedCallIds: [TYPED_CALL], receipt: typedReceipt('unconfirmed') });
    // An executor that checks the run before it finishes sees that Dan ended this lookup, whatever the host's own view says.
    expect(running.isCurrent()).toBe(false);
    // The host's wait ends at once; the executor, which ignores the abort, has not unwound.
    await until(() => rig.host.snapshot().turns[0]?.reply === 'abandoned', 'the host to see the stop');
    expect(rig.transport.snapshot().lookups).toMatchObject([{ outcome: 'stopped', effect: 'unconfirmed', lateResultWithheld: false }]);

    rig.finish(TYPED_CALL, 'late answer of the stopped lookup');
    await until(() => rig.transport.snapshot().lookups[0]?.lateResultWithheld === true, 'the late result to be withheld');
    await quiet();
    expect(rig.stored).toEqual([]);
    expect(rig.appended()).toEqual([]);
    expect(rig.conversation).toEqual(['Only the red one.']);
    expect(rig.log).toEqual(['receipt']);
    expect(finishedFrames(rig)).toMatchObject([{ callId: TYPED_CALL, outcome: 'stopped' }]);

    expect(rig.stopNamed(TYPED_CALL, 'req-1')).toEqual({ ...(outcome as object), duplicate: true });
    expect(rig.stopNamed(TYPED_CALL, 'req-2')).toEqual({ status: 'nothing_running' });
    expect(rig.cancelled).toEqual([`${TYPED_CALL}:ask_jarvis`]);
  });

  it('a stop while the answer is being written finds nothing running: no positive outcome for work that was not stopped, and the write lands once', async () => {
    const rig = await createRig({ holdStore: true });
    await rig.connect();
    rig.host.receive(input(1, 'Only the red one.'));
    await until(() => rig.typedStarted(1), 'the typed turn');
    rig.finish(TYPED_CALL, 'Red it is.');
    await until(() => rig.stored.length === 1, 'the answer write to start');

    expect(rig.stopNamed(TYPED_CALL)).toEqual({ status: 'nothing_running' });
    expect(rig.cancelled).toEqual([]);
    expect(rig.started[0]!.signal.aborted).toBe(false);

    rig.releaseStore.open();
    await until(() => rig.host.snapshot().turns[0]?.reply === 'stored', 'stored reply');
    expect(rig.appended()).toEqual([]);
    expect(rig.stored).toHaveLength(1);
    expect(finishedFrames(rig)).toMatchObject([{ callId: TYPED_CALL, outcome: 'answered' }]);
  });

  it('a stop from an old grant or another session is refused and touches nothing; the same request then applies under the right grant', async () => {
    const rig = await createRig();
    await rig.connect();
    rig.host.receive(input(1, 'Only the red one.'));
    await until(() => rig.typedStarted(1), 'the typed turn');
    const frame = { type: 'jarvis.live.stop', jarvisSessionId: 'js-1', epoch: 1, requestId: 'req-old', target: { kind: 'retained_work', epoch: 1, callId: TYPED_CALL } };

    expect(rig.transport.fromClient({ ...frame, grantId: 'grant-0' })).toEqual({ status: 'rejected', reason: 'stale_grant' });
    expect(rig.transport.fromClient({ ...frame, grantId: 'grant-1', jarvisSessionId: 'js-other' })).toEqual({ status: 'rejected', reason: 'session_mismatch' });
    expect(rig.cancelled).toEqual([]);
    expect(rig.started[0]!.signal.aborted).toBe(false);
    expect(rig.transport.snapshot().lookups).toMatchObject([{ outcome: 'running' }]);

    expect(rig.transport.fromClient({ ...frame, grantId: 'grant-1' })).toMatchObject({ status: 'applied', stoppedCallIds: [TYPED_CALL] });
    expect(rig.cancelled).toEqual([`${TYPED_CALL}:ask_jarvis`]);
  });

  it('a reused call id is refused, never replaces a lookup Dan can stop, and a stop names the epoch it was listed in', async () => {
    const rig = await createRig();
    await rig.connect();
    rig.host.receive(input(1, 'Only the red one.'));
    await until(() => rig.typedStarted(1), 'the typed turn');

    // A second ask under the same id while the first runs: refused, not run, not listed, and the first stays the one a stop reaches.
    const reused = new AbortController();
    await expect(rig.transport.askJarvis(hostRun(TYPED_CALL, reused))).resolves.toEqual({ kind: 'abandoned' });
    expect(rig.brokerErrors).toEqual(['tool: the host lookup reuses a call id that is already in use']);
    expect(rig.started.map(entry => entry.callId)).toEqual([TYPED_CALL]);
    expect(rig.transport.snapshot().lookups).toHaveLength(1);
    expect(rig.toClient.filter(frame => frame.type === 'jarvis.live.work.started')).toHaveLength(1);

    // A later epoch is another session, not another lookup: it neither renames the lookup nor lets the same id start a second one.
    rig.service.closeSession(rig.sid(), 'remote_hangup');
    await until(() => rig.transport.snapshot().phase === 'ended', 'the epoch to end');
    await rig.connect();
    expect(rig.transport.snapshot().epoch).toBe(2);
    await expect(rig.transport.askJarvis(hostRun(TYPED_CALL))).resolves.toEqual({ kind: 'abandoned' });
    expect(rig.stopNamed(TYPED_CALL, 'req-new-epoch', 2)).toEqual({ status: 'rejected', reason: 'unknown_work' });
    expect(rig.started[0]!.signal.aborted).toBe(false);

    expect(rig.stopNamed(TYPED_CALL, 'req-own-epoch', 1)).toEqual({ status: 'applied', stoppedCallIds: [TYPED_CALL], receipt: typedReceipt('unconfirmed') });
    expect(rig.started[0]!.signal.aborted).toBe(true);
    expect(reused.signal.aborted).toBe(false);

    // Once stopped the id is still remembered: it cannot be asked again and its record is not rewritten.
    await expect(rig.transport.askJarvis(hostRun(TYPED_CALL))).resolves.toEqual({ kind: 'abandoned' });
    expect(rig.started.map(entry => entry.callId)).toEqual([TYPED_CALL]);
    expect(rig.transport.snapshot().lookups).toMatchObject([{ callId: TYPED_CALL, outcome: 'stopped' }]);
  });

  it('survives its session ending: it is listed to the new session by its own epoch, stoppable with no session up, and a hangup does not stop it', async () => {
    const rig = await createRig();
    await rig.connect();
    rig.host.receive(input(1, 'Only the red one.'));
    await until(() => rig.typedStarted(1), 'the typed turn');

    rig.service.closeSession(rig.sid(), 'remote_hangup');
    await until(() => rig.transport.snapshot().phase === 'ended', 'the epoch to end');
    expect(rig.transport.snapshot().lookups).toMatchObject([{ callId: TYPED_CALL, outcome: 'running' }]);
    expect(rig.started[0]!.signal.aborted).toBe(false);

    await rig.connect();
    const resumed = rig.toClient.filter(frame => frame.type === 'jarvis.live.session.resumed');
    expect(resumed).toEqual([{
      type: 'jarvis.live.session.resumed', jarvisSessionId: 'js-1', grantId: 'grant-1', epoch: 2,
      retained: [{ epoch: 1, callId: TYPED_CALL, tool: 'ask_jarvis', state: 'running' }],
    }]);
    expect(rig.hangup()).toMatchObject({ status: 'applied' });
    expect(rig.started[0]!.signal.aborted).toBe(false);
    expect(rig.cancelled).toEqual([]);

    expect(rig.stopNamed(TYPED_CALL, 'req-gap', 1)).toEqual({ status: 'applied', stoppedCallIds: [TYPED_CALL], receipt: typedReceipt('unconfirmed') });
    expect(rig.cancelled).toEqual([`${TYPED_CALL}:ask_jarvis`]);
    expect(finishedFrames(rig)).toMatchObject([{ epoch: 1, callId: TYPED_CALL, outcome: 'stopped' }]);
  });

  it('runs a lookup it cannot name exactly as before: unlisted, with no announcement, and the id problem reported', async () => {
    const rig = await createRig();
    await rig.connect();
    const run = hostRun('typed message?');
    const settled = rig.transport.askJarvis(run);
    await until(() => rig.started.some(entry => entry.callId === 'typed message?'), 'the unlisted lookup to start');
    expect(rig.transport.snapshot().lookups).toEqual([]);
    expect(rig.toClient.filter(frame => frame.type === 'jarvis.live.work.started')).toEqual([]);
    expect(rig.brokerErrors).toEqual(['tool: the host lookup has a call id that cannot be named']);
    expect(rig.stopNamed('typed message?')).toEqual({ status: 'rejected', reason: 'malformed' });
    rig.finish('typed message?', 'done');
    await expect(settled).resolves.toMatchObject({ kind: 'output' });
  });
});

/*
 * "Stop all work" is Dan's one press for everything this grant is doing, so it reaches typed and delegated lookups alike, each on its own
 * terms: a lookup that never started is `never_started` and its executor is not asked to cancel, one that dispatched is `unconfirmed`,
 * one that already has its answer is not claimed. Speech, one delegation, a hangup and the grant's end stay what they were.
 */
describe('a Stop of all work reaches every lookup of this grant, typed and delegated (offline, loopback)', () => {
  const queuedReceipt = (calls: unknown[]) => ({ scope: 'work', workTouched: true, calls });
  const call = (callId: string, effect: 'unconfirmed' | 'never_started', delegationId?: string) => ({
    epoch: 1, callId, ...(delegationId ? { delegationId } : {}), tool: 'ask_jarvis', effect,
  });

  it('stops a running delegated lookup together with the typed and delegated lookups queued behind it, each with its own effect, and tells Foundry nothing about the typed one', async () => {
    const rig = await createRig();
    await rig.connect();
    rig.voiceAsk('d1', 'c-run');
    await until(() => rig.started.some(entry => entry.callId === 'c-run'), 'the lookup to start');
    rig.host.receive(input(1, 'Only the red one.'));
    await until(() => rig.toClient.some(frame => frame.type === RECEIPT), 'the receipt');
    rig.voiceAsk('d2', 'c-queued');
    await until(() => rig.transport.snapshot().ledger.some(entry => entry.callId === 'c-queued'), 'the queued lookup to be listed');
    expect(rig.transport.snapshot()).toMatchObject({
      ledger: [{ callId: 'c-run', dispatched: true }, { callId: 'c-queued', dispatched: false }],
      lookups: [{ callId: TYPED_CALL, dispatched: false }],
    });

    expect(rig.stop({ kind: 'all_work' })).toEqual({
      status: 'applied',
      stoppedCallIds: ['c-run', 'c-queued', TYPED_CALL],
      receipt: queuedReceipt([call('c-run', 'unconfirmed', 'd1'), call('c-queued', 'never_started', 'd2'), call(TYPED_CALL, 'never_started')]),
    });
    // Only the lookup that ran is asked to cancel: a queued one never reached its executor.
    expect(rig.cancelled).toEqual(['c-run:ask_jarvis']);
    const finished = finishedFrames(rig);
    expect(finished.map(frame => `${String(frame.callId)}:${String(frame.outcome)}`).sort()).toEqual(['c-queued:stopped', 'c-run:stopped', `${TYPED_CALL}:stopped`]);
    expect(finished.find(frame => frame.callId === TYPED_CALL)).toEqual({
      type: 'jarvis.live.work.finished', jarvisSessionId: 'js-1', grantId: 'grant-1', epoch: 1, callId: TYPED_CALL, outcome: 'stopped',
    });
    expect(finished.find(frame => frame.callId === 'c-run')).toMatchObject({ delegationId: 'd1' });
    expect(rig.started.map(entry => entry.callId)).toEqual(['c-run']);

    await until(() => rig.host.snapshot().turns[0]?.reply === 'abandoned', 'the host to see the stop');
    await until(() => rig.fromFoundry().filter(frame => frame.type === 'response.item.create').length === 2, 'both provider calls to be answered');
    // The provider hears about its own two calls once each and never about the host's lookup.
    const toFoundry = rig.fromFoundry();
    expect(toFoundry.filter(frame => frame.type === 'response.item.create').map(frame => (frame.item as Frame).call_id).sort()).toEqual(['c-queued', 'c-run']);
    expect(JSON.stringify(toFoundry)).not.toContain('typed_message');

    // The lane is free again for what Dan asks next.
    rig.host.receive(input(2, 'And the blue one?'));
    await until(() => rig.typedStarted(2), 'the next typed turn to start on the free lane');
    expect(rig.started.at(-1)!.signal.aborted).toBe(false);
    expect(rig.saved).toEqual(['Only the red one.', 'And the blue one?']);
  });

  it('stops a running typed lookup and a delegated lookup queued behind it: the host\'s cancel is asked for the typed one only', async () => {
    const rig = await createRig();
    await rig.connect();
    rig.host.receive(input(1, 'Only the red one.'));
    await until(() => rig.typedStarted(1), 'the typed turn');
    rig.voiceAsk('d1', 'c-queued');
    await until(() => rig.transport.snapshot().ledger.some(entry => entry.callId === 'c-queued'), 'the queued lookup to be listed');

    expect(rig.stop({ kind: 'all_work' })).toEqual({
      status: 'applied',
      stoppedCallIds: ['c-queued', TYPED_CALL],
      receipt: queuedReceipt([call('c-queued', 'never_started', 'd1'), call(TYPED_CALL, 'unconfirmed')]),
    });
    expect(rig.cancelled).toEqual([`${TYPED_CALL}:ask_jarvis`]);
    expect(rig.started[0]!.signal.aborted).toBe(true);
    await until(() => rig.host.snapshot().turns[0]?.reply === 'abandoned', 'the host to see the stop');
    await quiet();
    expect(rig.started.map(entry => entry.callId)).toEqual([TYPED_CALL]);
    expect(rig.stored).toEqual([]);
    expect(rig.appended()).toEqual([]);

    rig.voiceAsk('d2', 'c-next');
    await until(() => rig.started.some(entry => entry.callId === 'c-next'), 'the next lookup to start on the free lane');
    expect(rig.started.at(-1)!.signal.aborted).toBe(false);
  });

  it('a typed lookup whose result arrives in the same moment as the Stop is stopped and its result withheld, not reported as answered', async () => {
    const rig = await createRig({ ignoreAbort: true });
    await rig.connect();
    rig.host.receive(input(1, 'Only the red one.'));
    await until(() => rig.typedStarted(1), 'the typed turn');

    // The executor has its answer, but nothing has taken it yet: the Stop came first.
    rig.finish(TYPED_CALL, 'answer that lost the race');
    expect(rig.stop({ kind: 'all_work' })).toEqual({ status: 'applied', stoppedCallIds: [TYPED_CALL], receipt: typedReceipt('unconfirmed') });
    await until(() => rig.transport.snapshot().lookups[0]?.lateResultWithheld === true, 'the result to be withheld');
    await quiet();
    expect(finishedFrames(rig)).toMatchObject([{ callId: TYPED_CALL, outcome: 'stopped' }]);
    expect(rig.stored).toEqual([]);
    expect(rig.appended()).toEqual([]);
    expect(rig.host.snapshot().turns[0]).toMatchObject({ reply: 'abandoned' });
    expect(rig.stop({ kind: 'all_work' }, 'req-again')).toEqual({ status: 'nothing_running' });
  });

  it('a delegated lookup whose result arrives in the same moment as the Stop is stopped the same way, and its late text never reaches the model', async () => {
    const rig = await createRig({ ignoreAbort: true });
    await rig.connect();
    rig.voiceAsk('d1', 'c-run');
    await until(() => rig.started.some(entry => entry.callId === 'c-run'), 'the lookup to start');

    rig.finish('c-run', 'answer that lost the race');
    expect(rig.stop({ kind: 'all_work' })).toEqual({ status: 'applied', stoppedCallIds: ['c-run'], receipt: queuedReceipt([call('c-run', 'unconfirmed', 'd1')]) });
    await quiet();
    expect(finishedFrames(rig)).toMatchObject([{ callId: 'c-run', outcome: 'stopped' }]);
    expect(JSON.stringify(rig.fromFoundry())).not.toContain('answer that lost the race');
    expect(rig.transport.snapshot().ledger).toMatchObject([{ callId: 'c-run', outcome: 'stopped', lateResultWithheld: true }]);
  });

  it('a repeated Stop is the recorded answer and cancels or announces nothing twice, and a new one finds nothing running', async () => {
    const rig = await createRig();
    await rig.connect();
    rig.host.receive(input(1, 'Only the red one.'));
    await until(() => rig.typedStarted(1), 'the typed turn');
    rig.voiceAsk('d1', 'c-queued');
    await until(() => rig.transport.snapshot().ledger.some(entry => entry.callId === 'c-queued'), 'the queued lookup to be listed');

    const first = rig.stop({ kind: 'all_work' }, 'req-1');
    expect(first).toMatchObject({ status: 'applied', stoppedCallIds: ['c-queued', TYPED_CALL] });
    expect(rig.stop({ kind: 'all_work' }, 'req-1')).toEqual({ ...(first as object), duplicate: true });
    expect(rig.stop({ kind: 'all_work' }, 'req-2')).toEqual({ status: 'nothing_running' });
    expect(rig.cancelled).toEqual([`${TYPED_CALL}:ask_jarvis`]);
    expect(finishedFrames(rig)).toHaveLength(2);
    await until(() => rig.fromFoundry().some(frame => frame.type === 'response.item.create'), 'the queued call to be answered');
    await quiet();
    expect(rig.fromFoundry().filter(frame => frame.type === 'response.item.create')).toHaveLength(1);
  });

  it('a Stop under an old grant or another session touches nothing, and applies in full under the grant the lookups were asked under', async () => {
    const rig = await createRig();
    await rig.connect();
    rig.host.receive(input(1, 'Only the red one.'));
    await until(() => rig.typedStarted(1), 'the typed turn');
    rig.voiceAsk('d1', 'c-queued');
    await until(() => rig.transport.snapshot().ledger.some(entry => entry.callId === 'c-queued'), 'the queued lookup to be listed');
    const frame = { type: 'jarvis.live.stop', jarvisSessionId: 'js-1', epoch: 1, requestId: 'req-old', target: { kind: 'all_work' } };

    expect(rig.transport.fromClient({ ...frame, grantId: 'grant-0' })).toEqual({ status: 'rejected', reason: 'stale_grant' });
    expect(rig.transport.fromClient({ ...frame, grantId: 'grant-1', jarvisSessionId: 'js-other' })).toEqual({ status: 'rejected', reason: 'session_mismatch' });
    expect(rig.transport.fromClient({ ...frame, grantId: 'grant-1', epoch: 9 })).toEqual({ status: 'rejected', reason: 'stale_epoch' });
    expect(rig.cancelled).toEqual([]);
    expect(finishedFrames(rig)).toEqual([]);
    expect(rig.transport.snapshot()).toMatchObject({ ledger: [{ outcome: 'running' }], lookups: [{ outcome: 'running' }] });

    expect(rig.transport.fromClient({ ...frame, grantId: 'grant-1' })).toMatchObject({ status: 'applied', stoppedCallIds: ['c-queued', TYPED_CALL] });
    expect(finishedFrames(rig).every(item => item.grantId === 'grant-1' && item.jarvisSessionId === 'js-1')).toBe(true);
  });

  it('a stop of speech, of one delegation, or a hangup leaves a typed lookup running, and a stop of all work afterwards still finds it', async () => {
    const rig = await createRig();
    await rig.connect();
    rig.host.receive(input(1, 'Only the red one.'));
    await until(() => rig.typedStarted(1), 'the typed turn');
    rig.voiceAsk('d1', 'c-queued');
    await until(() => rig.transport.snapshot().ledger.some(entry => entry.callId === 'c-queued'), 'the queued lookup to be listed');

    expect(rig.stop({ kind: 'speech' }, 'req-speech')).toMatchObject({ status: 'applied', stoppedCallIds: [] });
    expect(rig.stop({ kind: 'work', delegationId: 'd1' }, 'req-one')).toMatchObject({ status: 'applied', stoppedCallIds: ['c-queued'] });
    expect(rig.hangup()).toMatchObject({ status: 'applied' });
    expect(rig.cancelled).toEqual([]);
    expect(rig.started[0]!.signal.aborted).toBe(false);
    expect(rig.transport.snapshot().lookups).toMatchObject([{ callId: TYPED_CALL, outcome: 'running' }]);

    await rig.connect();
    expect(rig.stop({ kind: 'all_work' }, 'req-all')).toEqual({ status: 'applied', stoppedCallIds: [TYPED_CALL], receipt: typedReceipt('unconfirmed') });
    expect(rig.cancelled).toEqual([`${TYPED_CALL}:ask_jarvis`]);
  });
});

/*
 * What Dan is told when a typed lookup does not answer. The one result is read once, so `work.finished` and the reply cannot disagree:
 * only a successful turn is `answered`; a failed, thrown or timed-out one is `failed` (a timeout still owes its single
 * reply.unavailable, and nothing else does); a cancelled or superseded one is `session_ended`; Dan's stop wins every race.
 * `answered` is the executor's word: what was stored or written to the session is the typed turn's own, separate state.
 */
describe('a typed lookup that does not answer is never reported as answered (offline, loopback)', () => {
  const finishedOutcomes = (rig: Rig) => finishedFrames(rig).map(frame => `${String(frame.callId)}:${String(frame.outcome)}`);
  const unavailable = (rig: Rig) => rig.toClient.filter(frame => frame.type === UNAVAILABLE);

  it.each([
    ['failed', 'failed', 'failed', 'unconfirmed'],
    ['timeout', 'failed', 'no_reply', 'unconfirmed'],
    ['cancelled', 'session_ended', 'abandoned', undefined],
    ['superseded', 'session_ended', 'abandoned', undefined],
  ] as const)('a turn that is %s tells the device %s, and the typed reply is %s', async (outcome, told, reply, effect) => {
    const rig = await createRig();
    await rig.connect();
    rig.host.receive(input(1, 'Is it open?'));
    await until(() => rig.typedStarted(1), 'the typed turn');
    rig.fail(TYPED_CALL, outcome);
    await until(() => rig.host.snapshot().turns[0]?.reply === reply, 'the reply');
    await quiet();

    expect(finishedFrames(rig)).toEqual([{ type: 'jarvis.live.work.finished', jarvisSessionId: 'js-1', grantId: 'grant-1', epoch: 1, callId: TYPED_CALL, outcome: told }]);
    expect(rig.transport.snapshot().lookups).toMatchObject([{ callId: TYPED_CALL, outcome: told }]);
    if (effect) expect(rig.transport.snapshot().lookups[0]).toMatchObject({ effect });
    else expect(rig.transport.snapshot().lookups[0]).not.toHaveProperty('effect');
    // Only a real timeout owes the device a frame, and exactly one; nothing else is stored, written or voiced.
    expect(unavailable(rig)).toHaveLength(outcome === 'timeout' ? 1 : 0);
    expect(rig.stored).toEqual([]);
    expect(rig.appended()).toEqual([]);
    expect(rig.cancelled).toEqual([]);
  });

  it('an executor that throws is a failure for the device and the host, nothing is stored or voiced, and Dan can send the next message', async () => {
    const rig = await createRig();
    await rig.connect();
    rig.host.receive(input(1, 'Is it open?'));
    await until(() => rig.typedStarted(1), 'the typed turn');
    rig.reject(TYPED_CALL, new Error('the Jarvis turn broke'));
    await until(() => rig.host.snapshot().turns[0]?.reply === 'failed', 'the reply');
    await quiet();

    expect(finishedOutcomes(rig)).toEqual([`${TYPED_CALL}:failed`]);
    expect(rig.transport.snapshot().lookups).toMatchObject([{ outcome: 'failed', effect: 'unconfirmed' }]);
    expect(rig.errors).toHaveLength(1);
    expect(unavailable(rig)).toEqual([]);
    expect(rig.stored).toEqual([]);
    expect(rig.appended()).toEqual([]);

    // The lane is free: the next message runs, and its answer is an answer.
    rig.host.receive(input(2, 'Try again.'));
    await until(() => rig.typedStarted(2), 'the next typed turn');
    rig.finish('typed_message-2', 'It is open.');
    await until(() => rig.appended().length === 1, 'the answer');
    expect(finishedOutcomes(rig)).toEqual([`${TYPED_CALL}:failed`, 'typed_message-2:answered']);
    expect(rig.stored).toMatchObject([{ messageId: 'message-2', text: 'It is open.' }]);
  });

  it('a result that arrives after Dan\'s stop is withheld whatever it is: one "stopped", no reply.unavailable for a late timeout, nothing stored', async () => {
    const rig = await createRig({ ignoreAbort: true });
    await rig.connect();
    rig.host.receive(input(1, 'Is it open?'));
    await until(() => rig.typedStarted(1), 'the typed turn');
    expect(rig.stopNamed(TYPED_CALL)).toEqual({ status: 'applied', stoppedCallIds: [TYPED_CALL], receipt: typedReceipt('unconfirmed') });

    rig.fail(TYPED_CALL, 'timeout');
    await quiet();
    expect(finishedOutcomes(rig)).toEqual([`${TYPED_CALL}:stopped`]);
    expect(rig.transport.snapshot().lookups).toMatchObject([{ outcome: 'stopped', lateResultWithheld: true, effect: 'unconfirmed' }]);
    expect(unavailable(rig)).toEqual([]);
    expect(rig.stored).toEqual([]);
    expect(rig.appended()).toEqual([]);
  });

  it('a failure in the same tick as a stop of all work loses to it, next to a queued delegated lookup, and a duplicate stop changes nothing', async () => {
    const rig = await createRig();
    await rig.connect();
    rig.host.receive(input(1, 'Only the red one.'));
    await until(() => rig.typedStarted(1), 'the typed turn');
    rig.voiceAsk('d1', 'c-queued');
    await until(() => rig.transport.snapshot().ledger.some(entry => entry.callId === 'c-queued'), 'the queued lookup to be listed');

    // The failure is already produced, but nothing has taken it yet: the stop came first.
    rig.fail(TYPED_CALL, 'failed');
    const stopped = rig.stop({ kind: 'all_work' }, 'req-all');
    expect(stopped).toEqual({
      status: 'applied',
      stoppedCallIds: ['c-queued', TYPED_CALL],
      receipt: { scope: 'work', workTouched: true, calls: [{ epoch: 1, callId: 'c-queued', delegationId: 'd1', tool: 'ask_jarvis', effect: 'never_started' }, { epoch: 1, callId: TYPED_CALL, tool: 'ask_jarvis', effect: 'unconfirmed' }] },
    });
    expect(rig.stop({ kind: 'all_work' }, 'req-all')).toEqual({ ...(stopped as object), duplicate: true });
    await quiet();

    expect(finishedOutcomes(rig).sort()).toEqual(['c-queued:stopped', `${TYPED_CALL}:stopped`]);
    expect(rig.transport.snapshot().lookups).toMatchObject([{ outcome: 'stopped', lateResultWithheld: true, effect: 'unconfirmed' }]);
    expect(rig.cancelled).toEqual([`${TYPED_CALL}:ask_jarvis`]);
    expect(unavailable(rig)).toEqual([]);
    expect(rig.stored).toEqual([]);
  });
});
