import { describe, expect, it, vi } from 'vitest';
import {
  createLiveTransport,
  PROPOSED_LIVE_BOUNDS,
  type LiveBounds,
  type LiveCallGrant,
  type LiveConnectResult,
  type LiveEffectOutcome,
  type LiveEndReason,
  type LiveGrantedToolCall,
  type LiveLifecycleEvent,
  type LiveOrigin,
  type LiveOrphanOutcome,
  type LiveOwnerWordsResult,
  type LiveRetainedResult,
  type LiveShareSource,
  type LiveSidebandHandlers,
  type LiveSidebandLink,
  type LiveSidebandPort,
  type LiveSessionPort,
  type LiveTraceMark,
} from './live-webrtc.js';
import { VOICE_TOOL_ASK_JARVIS, VOICE_TOOL_CONTROL_WINDOWS, VOICE_TOOL_NAVIGATE_JARVIS_UI, voiceToolIdentity, type VoiceToolExecutor, type VoiceToolRun, type VoiceToolSettlement } from './tool-contract.js';
import { bindLiveGrantStops, liveWorkName, type LiveDeviceStoppedReport, type LiveGrantStopsOptions, type LiveStopLinkFactory, type LiveWorkName } from './live-device-stop.js';
import { ToolRefusal, type RegisteredTool } from '../core/tool-registry.js';
import type { FastifyRequest } from 'fastify';
import type { ReflexClassification, ReflexClassifier } from '../core/reflex.js';
import type { TurnScrollStopResult } from '../core/scroll-stop.js';
import type { WindowsTurnOrigin } from '../core/windows-origin.js';
import type { StopMotion } from '../core/work-context.js';
import type { LiveSideTool } from './live-delegation.js';
import { createLiveSharedView, LIVE_TOOL_REPORT_OBSERVATION, LIVE_TOOL_WATCH_FOR_CHANGE } from './live-shared-view.js';
import { createVisualConditions } from './live-visual-condition.js';

/*
 * A fake Foundry peer and sideband on a fake clock. Nothing here is a capture: the event shapes are the documented ones (Microsoft
 * Learn, GPT-Live, 2026-12-16), and what a real session does with order, timing, replay or video is exactly what these tests do
 * not know. The clock only fixes the ORDER of server-side marks; it measures no latency. No model, network or paid call.
 */
type Frame = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const settle = () => new Promise<void>(resolve => setImmediate(resolve));
// What a stop of dispatched work answers: the server stopped waiting, and nothing says the device stopped (W9).
const workReceipt = (callId: string, delegationId: string, effect = 'unconfirmed', epoch = 1, tool = 'ask_jarvis') => ({
  scope: 'work',
  workTouched: true,
  calls: [{ epoch, callId, delegationId, tool, effect }],
});
// The stamp as the executor's request carries it on to `requestWindowsBrowser` (`WindowsTurnOrigin.liveWork` is typed by core).
const liveWorkOf = (request: VoiceToolRun['request']): LiveWorkName | undefined =>
  (request as unknown as { windowsOrigin?: { liveWork?: LiveWorkName } }).windowsOrigin?.liveWork;

const created = (id: string, responseId: string) => ({ type: 'session.delegation.created', delegation: { id, type: 'delegation', target: 'responses', response_id: responseId } });
const toolCall = (delegationId: string, callId: string, name: string) => ({
  type: 'response.event',
  delegation_id: delegationId,
  event: { type: 'response.output_item.done', item: { type: 'function_call', call_id: callId, name, arguments: JSON.stringify({ request: 'the model’s paraphrase' }) } },
});
const completed = (delegationId: string) => ({ type: 'response.event', delegation_id: delegationId, event: { type: 'response.completed' } });
const sessionEnd = (reason: string) => ({ type: 'session.closed', reason, usage: {} });

const sdp = (...kinds: string[]) => `${['v=0', 'o=- 1 1 IN IP4 127.0.0.1', 's=-', 't=0 0', ...kinds.map(kind => (kind === 'application' ? 'm=application 9 UDP/DTLS/SCTP webrtc-datachannel' : `m=${kind} 9 UDP/TLS/RTP/SAVPF 111`))].join('\r\n')}\r\n`;
const AUDIO = sdp('audio', 'application');
const AUDIO_VIDEO = sdp('audio', 'video', 'application');
// What a reserved video section looks like in the offer: an active, send-only video m-line with no track behind it, so nothing is captured.
const AUDIO_IDLE_VIDEO = AUDIO_VIDEO.replace(/^m=video .*$/mu, line => `${line}\r\na=mid:1\r\na=sendonly`);

function fakeClock() {
  let now = 0;
  let next = 0;
  const timers = new Map<number, { at: number; run: () => void }>();
  return {
    now: () => now,
    after: (ms: number, run: () => void) => {
      const id = next++;
      timers.set(id, { at: now + ms, run });
      return () => { timers.delete(id); };
    },
    advance(ms: number) {
      const target = now + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, timer]) => timer.at <= target).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        due[1].run();
      }
      now = target;
    },
    pending: () => timers.size,
  };
}

interface FakeLink extends LiveSidebandLink {
  readonly sessionId: string;
  readonly handlers: LiveSidebandHandlers;
  readonly sent: Frame[];
  attached: boolean;
  closed: boolean;
  down: boolean;
  failNextSend: boolean;
  emit(event: Record<string, unknown>): void;
  drop(): void;
  types(): string[];
}

type Mode = 'ok' | 'fail' | 'hold';

// `true` answers the offer as a real answerer would (a send-only section received, receive-only), `false` rejects video.
function fakeFoundry(answerVideo: boolean | ((offer: string) => string)) {
  const creates: Array<{ session: Record<string, unknown>; sdpOffer: string; signal: AbortSignal }> = [];
  const links: FakeLink[] = [];
  const createHeld: Array<{ release: () => void }> = [];
  const attachHeld: Array<{ link: FakeLink; release: () => void }> = [];
  const modes = { create: [] as Mode[], attach: [] as Mode[] };
  let sequence = 0;

  const session: LiveSessionPort = {
    create(request, signal) {
      creates.push({ ...request, signal });
      const mode = modes.create.shift() ?? 'ok';
      sequence += 1;
      const answer = {
        sessionId: `fs-${sequence}`,
        sdpAnswer: typeof answerVideo === 'function'
          ? answerVideo(request.sdpOffer)
          : request.sdpOffer.replace(/^m=video \d+/mu, answerVideo ? 'm=video 9' : 'm=video 0').replace(/^a=sendonly(?=\r?$)/gmu, 'a=recvonly'),
      };
      if (mode === 'fail') return Promise.reject(new Error('create failed'));
      if (mode === 'hold') return new Promise(resolve => createHeld.push({ release: () => resolve(answer) }));
      return Promise.resolve(answer);
    },
  };

  const sideband: LiveSidebandPort = {
    attach(sessionId, handlers) {
      const mode = modes.attach.shift() ?? 'ok';
      if (mode === 'fail') return Promise.reject(new Error('attach failed'));
      const link: FakeLink = {
        sessionId,
        handlers,
        sent: [],
        attached: false,
        closed: false,
        down: false,
        failNextSend: false,
        send(frame) {
          if (link.down || link.failNextSend) {
            link.failNextSend = false;
            throw new Error('sideband down');
          }
          link.sent.push(frame as Frame);
        },
        close() { link.closed = true; },
        emit: event => handlers.event(event),
        drop() {
          link.down = true;
          handlers.dropped('socket closed');
        },
        types: () => link.sent.map(frame => String(frame.type)),
      };
      links.push(link);
      if (mode === 'hold') return new Promise(resolve => attachHeld.push({ link, release: () => { link.attached = true; resolve(link); } }));
      link.attached = true;
      return Promise.resolve(link);
    },
  };

  return { session, sideband, creates, links, createHeld, attachHeld, modes };
}

interface RigOptions {
  readonly origin?: LiveOrigin;
  readonly video?: readonly LiveShareSource[];
  readonly dependents?: Partial<Record<LiveShareSource, readonly string[]>>;
  readonly bounds?: Partial<LiveBounds>;
  readonly answerVideo?: boolean | ((offer: string) => string);
  readonly retainOn?: ReadonlySet<LiveEndReason>;
  readonly continuation?: 'session' | 'delegation';
  readonly grantId?: string;
  readonly closeOrphan?: (sessionId: string) => Promise<LiveOrphanOutcome>;
  /** What the host stamps as `windowsOrigin.liveWork` for a call (W15). Absent: no Windows origin at all. */
  readonly stamp?: (call: LiveGrantedToolCall) => unknown;
  /** The host's own cancel of running work throws. */
  readonly cancelFails?: boolean;
  /** False: the executor refuses before it dispatches anything, as a refusal of `ask_jarvis` does. */
  readonly dispatches?: boolean;
  /** The host turns on the quiet record of what the device shares (W4a). Absent: off, as every host is until Dan approves its text. */
  readonly shareContext?: boolean;
  /** Called with every lifecycle event after the rig records it, as a host's own `onLifecycle` would be. */
  readonly onLifecycle?: (event: LiveLifecycleEvent) => void;
  /** Live-only tools for each epoch, answered by the host and never by the executor. */
  readonly sideTools?: (epoch: number) => readonly LiveSideTool[];
  /** The session body, possibly read from settings per offer. */
  readonly sessionConfig?: (grant: LiveCallGrant) => Readonly<Record<string, unknown>> | Promise<Readonly<Record<string, unknown>>>;
  /** The turn Dan's words belong to; by default every call is its own turn. */
  readonly turnOf?: (call: LiveGrantedToolCall) => string;
  /** The host is still storing Dan's words: a call's owner words wait on this. Absent: known at once. */
  readonly ownerStored?: Promise<void>;
}

/** What a held tool finishes with when a test says so: its output (and whether it is the whole answer as a visual), or no output at all. */
type Late = { readonly output: Readonly<Record<string, unknown>>; readonly visualAnswer?: boolean } | 'abandoned';

function rig(options: RigOptions = {}) {
  const clock = fakeClock();
  const foundry = fakeFoundry(options.answerVideo ?? true);
  const toDevice: Frame[] = [];
  const marks: LiveTraceMark[] = [];
  const lifecycle: LiveLifecycleEvent[] = [];
  const orphans: string[] = [];
  const settledOrphans: Array<{ sessionId: string; outcome: LiveOrphanOutcome }> = [];
  const errors: string[] = [];
  const stopped: string[] = [];
  const executed: string[] = [];
  const requests: Array<VoiceToolRun['request']> = [];
  const kept: LiveRetainedResult[] = [];
  const granted: LiveGrantedToolCall[] = [];
  const held = new Map<string, (late?: Late) => void>();
  const failing = new Map<string, (error: Error) => void>();
  const grant: LiveCallGrant = {
    jarvisSessionId: 'js-1',
    grantId: options.grantId ?? 'grant-1',
    origin: options.origin ?? 'iphone',
    deviceInstanceId: 'device-1',
    video: options.video ?? [],
  };
  const notes = new Map<string, (note: string) => void>();
  const executor: VoiceToolExecutor = {
    execute(run) {
      executed.push(run.request.callId);
      requests.push(run.request);
      if (run.progress) notes.set(run.request.callId, note => run.progress?.(note));
      if (options.dispatches !== false) run.dispatched();
      const output = (late?: Late): VoiceToolSettlement => {
        if (late === 'abandoned') return { kind: 'abandoned' };
        return {
          kind: 'output',
          identity: voiceToolIdentity(run.request),
          output: late?.output ?? { ok: true, answer: `done ${run.request.callId}` },
          visualAnswer: late?.visualAnswer ?? false,
        };
      };
      // A tool that finishes late still returns a result, current or not: the broker, not the tool, must keep it from being sent.
      return new Promise((resolve, reject) => {
        held.set(run.request.callId, late => resolve(output(late)));
        failing.set(run.request.callId, reject);
      });
    },
  };
  const shareSeen: Array<{ epoch: number; change: string; sharing: LiveShareSource[] }> = [];
  const view: { snapshot?: () => { readonly sharing: readonly LiveShareSource[] } } = {};
  const transport = createLiveTransport({
    grant,
    session: foundry.session,
    sideband: foundry.sideband,
    clock,
    bounds: { ...PROPOSED_LIVE_BOUNDS, ...options.bounds },
    sessionConfig: options.sessionConfig ?? (g => ({ model: 'deployment-1', instructions: 'server-authored', origin: g.origin })),
    ...(options.sideTools ? { sideTools: options.sideTools } : {}),
    client: frame => toDevice.push(frame as Frame),
    executor,
    resolveOwnerWords: call => {
      granted.push(call);
      const liveWork = options.stamp?.(call);
      const known: LiveOwnerWordsResult = {
        kind: 'final',
        words: {
          turnId: options.turnOf?.(call) ?? `turn-${call.identity.callId}`,
          text: 'Dan’s own words',
          messageId: `message-${call.identity.callId}`,
          sessionId: 'session-1',
          carPlay: false,
          typed: false,
          ...(liveWork === undefined ? {} : { windowsOrigin: { clientId: 'client-1', ownerId: 'owner-1', surface: 'desktop', liveWork } }),
        },
      };
      return options.ownerStored ? options.ownerStored.then(() => known) : known;
    },
    stopRunningWork: (identity, tool) => {
      stopped.push(`${identity.callId}:${tool}`);
      if (options.cancelFails) throw new Error('cancel failed');
    },
    shareDependents: source => options.dependents?.[source] ?? [],
    ...(options.shareContext ? { shareContext: true } : {}),
    ...(options.retainOn ? { retainOn: options.retainOn } : {}),
    ...(options.continuation ? { continuation: options.continuation } : {}),
    onRetained: result => kept.push(result),
    observe: mark => marks.push(mark),
    onLifecycle: event => {
      lifecycle.push(event);
      // What a consumer of the share events sees at the instant of each one: the event beside what the snapshot says is shared then.
      if (event.kind === 'share') shareSeen.push({ epoch: event.epoch, change: `${event.source}:${event.state}`, sharing: [...(view.snapshot?.().sharing ?? [])] });
      options.onLifecycle?.(event);
    },
    onOrphan: id => orphans.push(id),
    onError: (_error, where) => { errors.push(where); },
    ...(options.closeOrphan ? { closeOrphan: options.closeOrphan, onOrphanSettled: (sessionId: string, outcome: LiveOrphanOutcome) => { settledOrphans.push({ sessionId, outcome }); } } : {}),
  });
  view.snapshot = () => transport.snapshot();

  const live = () => [...foundry.links].reverse().find(link => link.attached && !link.closed)!;
  const finish = (callId: string, late?: Late) => { held.get(callId)?.(late); };
  const fail = (callId: string, error: Error) => { failing.get(callId)?.(error); };
  const note = (callId: string, text: string) => { notes.get(callId)?.(text); };
  const feed = (...events: Record<string, unknown>[]) => { for (const event of events) live().emit(event); };
  const watch = (delegationId: string, callId: string, tool = VOICE_TOOL_ASK_JARVIS) =>
    feed(created(delegationId, `resp_${delegationId}`), toolCall(delegationId, callId, tool), completed(delegationId));
  const control = (frame: Record<string, unknown>) => transport.fromClient({ jarvisSessionId: 'js-1', grantId: grant.grantId, epoch: transport.snapshot().epoch ?? 0, ...frame });
  const stop = (target: Record<string, unknown>, extra: Record<string, unknown> = {}) => control({ type: 'jarvis.live.stop', target, ...extra });
  const ready = async (kinds = AUDIO) => {
    const result = await transport.connect({ sdp: kinds });
    expect(result.status).toBe('ready');
    return result;
  };
  const markNames = () => marks.map(mark => mark.mark);
  const deviceOf = (type: string) => toDevice.filter(frame => frame.type === type);
  const ended = () => lifecycle.find(event => event.kind === 'ended');

  return { clock, foundry, transport, toDevice, marks, lifecycle, shareSeen, orphans, settledOrphans, errors, stopped, executed, requests, kept, granted, live, finish, fail, note, feed, watch, control, stop, ready, markNames, deviceOf, ended };
}

const origins = ['iphone', 'windows'] as const;

describe('Foundry Live WebRTC transport broker (offline)', () => {
  it.each(origins)('%s: attaches the sideband before it returns the answer, and keeps a call that arrives during the attach', async origin => {
    const r = rig({ origin });
    r.foundry.modes.attach.push('hold');
    const pending = r.transport.connect({ sdp: AUDIO });
    let answered = false;
    void pending.then(() => { answered = true; });
    await settle();
    expect(r.foundry.creates).toHaveLength(1);
    expect(r.foundry.creates[0]!.session).toEqual({ model: 'deployment-1', instructions: 'server-authored', origin });
    expect(answered).toBe(false);

    // A quick call lands on the sideband before the device has its answer: it runs, and its result waits for the link.
    const held = r.foundry.attachHeld[0]!;
    held.link.handlers.event(created('d_quick', 'resp_q'));
    held.link.handlers.event(toolCall('d_quick', 'c_quick', VOICE_TOOL_NAVIGATE_JARVIS_UI));
    held.link.handlers.event(completed('d_quick'));
    await settle();
    r.finish('c_quick');
    await settle();
    expect(r.transport.snapshot().outbox).toBe(2);
    expect(held.link.sent).toEqual([]);

    r.clock.advance(1500);
    held.release();
    const result = await pending;
    expect(result).toMatchObject({ status: 'ready', jarvisSessionId: 'js-1', epoch: 1, video: false });
    expect(held.link.types()).toEqual(['response.item.create', 'response.create']);
    expect(r.markNames()).toEqual(['connect.received', 'session.created', 'work.dispatched', 'sideband.attached', 'answer.returned']);
    const at = (name: string) => r.marks.find(mark => mark.mark === name)!.at;
    expect(at('answer.returned') - at('session.created')).toBe(1500);
    expect(r.marks.every(mark => mark.origin === origin)).toBe(true);
    // Every frame to the device names the Jarvis session and epoch; the Foundry session id never reaches it.
    expect(r.toDevice.every(frame => frame.jarvisSessionId === 'js-1' && frame.epoch === 1)).toBe(true);
    expect(JSON.stringify([r.toDevice, result])).not.toContain('fs-');
  });

  it('falls back to Realtime when create or attach passes its deadline, closes the late link, and stops trying Live after two failures', async () => {
    const r = rig();
    r.foundry.modes.create.push('hold');
    const first = r.transport.connect({ sdp: AUDIO });
    await settle();
    r.clock.advance(PROPOSED_LIVE_BOUNDS.createMs);
    expect(await first).toEqual({ status: 'fallback', reason: 'create_failed' });
    expect(r.foundry.creates[0]!.signal.aborted).toBe(true);
    r.foundry.createHeld[0]!.release();
    await settle();
    expect(r.orphans).toEqual(['fs-1']);

    r.foundry.modes.attach.push('hold');
    const second = r.transport.connect({ sdp: AUDIO });
    await settle();
    r.clock.advance(PROPOSED_LIVE_BOUNDS.attachMs);
    expect(await second).toEqual({ status: 'fallback', reason: 'sideband_unavailable' });
    expect(await r.transport.connect({ sdp: AUDIO })).toEqual({ status: 'fallback', reason: 'live_unavailable' });
    expect(r.foundry.creates).toHaveLength(2);

    // A late attach is closed and its events are ignored.
    const fresh = rig();
    fresh.foundry.modes.attach.push('hold');
    const attempt = fresh.transport.connect({ sdp: AUDIO });
    await settle();
    fresh.clock.advance(PROPOSED_LIVE_BOUNDS.attachMs);
    expect(await attempt).toEqual({ status: 'fallback', reason: 'sideband_unavailable' });
    expect(fresh.orphans).toEqual(['fs-1']);
    const late = fresh.foundry.attachHeld[0]!;
    late.release();
    await settle();
    expect(late.link.closed).toBe(true);
    late.link.handlers.event(toolCall('d_late', 'c_late', VOICE_TOOL_ASK_JARVIS));
    await settle();
    expect(fresh.executed).toEqual([]);
    expect(fresh.lifecycle.map(event => event.kind)).toEqual(['fallback']);
    fresh.foundry.modes.create.push('fail');
    expect(await fresh.transport.connect({ sdp: AUDIO })).toEqual({ status: 'fallback', reason: 'create_failed' });
    expect(await fresh.transport.connect({ sdp: AUDIO })).toEqual({ status: 'fallback', reason: 'live_unavailable' });
    expect(fresh.foundry.creates).toHaveLength(2);
  });

  it('refuses an offer it did not authorise before any Foundry call: invalid or oversized SDP, video without a grant, a revoked grant', async () => {
    const r = rig();
    const deny = async (offer: string) => r.transport.connect({ sdp: offer });
    for (const bad of ['', 'not sdp', `${AUDIO}${'a=x\r\n'.repeat(20_000)}`, sdp('video'), sdp('audio', 'audio'), sdp('audio', 'text'), sdp('audio', 'video', 'video')]) {
      expect(await deny(bad), bad.slice(0, 20)).toEqual({ status: 'denied', reason: 'invalid_offer' });
    }
    expect(await deny(AUDIO_VIDEO)).toEqual({ status: 'denied', reason: 'video_not_permitted' });
    r.transport.revoke();
    expect(await deny(AUDIO)).toEqual({ status: 'denied', reason: 'revoked' });
    expect(r.foundry.creates).toEqual([]);
  });

  it('reads only the kinds of an offer, not a direction or a data channel label: those are client rules the fixture names, not broker checks', async () => {
    const withDirection = (offer: string, direction: string) => offer.replace(/(m=video [^\r\n]*)/u, `$1\r\na=${direction}`);
    for (const direction of ['sendonly', 'sendrecv', 'recvonly']) {
      const r = rig({ video: ['camera'] });
      expect(await r.ready(withDirection(AUDIO_VIDEO, direction)), direction).toMatchObject({ status: 'ready', video: true });
    }
    // No data channel at all is as acceptable to the broker as one named oai-events.
    expect(await rig().ready(sdp('audio'))).toMatchObject({ status: 'ready' });
    expect(await rig().ready(`${AUDIO}a=dcmap:0 label="anything"\r\n`)).toMatchObject({ status: 'ready' });
  });

  it('reports video only when Foundry accepted it, and refuses a share that was not negotiated or not permitted', async () => {
    const accepted = rig({ video: ['camera'] });
    expect(await accepted.ready(AUDIO_VIDEO)).toMatchObject({ video: true });
    expect(accepted.control({ type: 'jarvis.live.share', source: 'camera', state: 'started' })).toEqual({ status: 'applied', stoppedCallIds: [] });
    expect(accepted.control({ type: 'jarvis.live.share', source: 'screen', state: 'started' })).toEqual({ status: 'rejected', reason: 'video_not_permitted' });
    expect(accepted.deviceOf('jarvis.live.share.revoke')).toMatchObject([{ source: 'screen', reason: 'video_not_permitted' }]);

    const rejected = rig({ video: ['camera'], answerVideo: false });
    expect(await rejected.ready(AUDIO_VIDEO)).toMatchObject({ video: false });
    expect(rejected.control({ type: 'jarvis.live.share', source: 'camera', state: 'started' })).toEqual({ status: 'rejected', reason: 'video_not_negotiated' });
    expect(rejected.deviceOf('jarvis.live.share.revoke')).toMatchObject([{ source: 'camera', reason: 'video_not_negotiated' }]);
  });

  it('counts video only when the answer receives it: a nonzero port can still be sendonly or inactive', async () => {
    const offered = 'm=video 9 UDP/TLS/RTP/SAVPF 111\r\na=mid:1\r\na=sendonly';
    const answering = (video: string, session = '') => (offer: string) =>
      offer.replace('t=0 0', `t=0 0${session}`).replace(offered, video);
    const port9 = 'm=video 9 UDP/TLS/RTP/SAVPF 111';
    const cases = [
      ['recvonly', answering(`${port9}\r\na=recvonly`), true],
      ['sendrecv', answering(port9), true],
      ['recvonly', answering(`${port9}\r\na=recvonly`, '\r\na=inactive'), true],
      ['inactive', answering(port9, '\r\na=inactive'), false],
      ['inactive', answering(`${port9}\r\na=inactive`), false],
      ['sendonly', answering(`${port9}\r\na=sendonly`), false],
      ['rejected', answering('m=video 0 UDP/TLS/RTP/SAVPF 111\r\na=recvonly'), false],
      ['missing', () => AUDIO, false],
    ] as const;
    for (const [videoDirection, answerVideo, video] of cases) {
      const r = rig({ answerVideo });
      const result = await r.transport.connect({ sdp: AUDIO_IDLE_VIDEO, share: 'camera' });
      expect(result, videoDirection).toMatchObject({ status: 'ready', video, videoDirection });
      expect(r.transport.snapshot(), videoDirection).toMatchObject({ phase: 'live', sharing: video ? ['camera'] : [] });
      expect(r.control({ type: 'jarvis.live.share', source: 'camera', state: 'started' }), videoDirection)
        .toMatchObject(video ? { status: 'applied' } : { status: 'rejected', reason: 'video_not_negotiated' });
    }
    // An audio offer has no video verdict to report.
    expect(await rig().transport.connect({ sdp: AUDIO })).not.toHaveProperty('videoDirection');
  });

  it('takes what Dan declares on an offer as his consent for that offer only: shared from ready, resumable, and gone with a stop, a revoke, a new offer or the end', async () => {
    const r = rig();
    const sharing = () => r.transport.snapshot().sharing;
    const shareEvents = () => r.lifecycle.flatMap(event => (event.kind === 'share' ? [`${event.source}:${event.state}`] : []));
    // Video with no declaration is still refused, and a declaration beside no video shares nothing.
    expect(await r.transport.connect({ sdp: AUDIO_VIDEO })).toEqual({ status: 'denied', reason: 'video_not_permitted' });
    expect(await r.transport.connect({ sdp: AUDIO, share: 'screen' })).toMatchObject({ status: 'ready', video: false });
    expect(sharing()).toEqual([]);
    expect(r.control({ type: 'jarvis.live.share', source: 'screen', state: 'started' })).toEqual({ status: 'rejected', reason: 'video_not_permitted' });

    // Declared and negotiated: shared from this ready, for that source only.
    expect(await r.transport.connect({ sdp: AUDIO_VIDEO, share: 'screen' })).toMatchObject({ status: 'ready', video: true });
    expect(sharing()).toEqual(['screen']);
    expect(shareEvents()).toEqual(['screen:started']);
    expect(r.control({ type: 'jarvis.live.share', source: 'camera', state: 'started' })).toEqual({ status: 'rejected', reason: 'video_not_permitted' });
    expect(sharing()).toEqual(['screen']);

    // Dan's own stop ends it and he may resume it in this call; a repeat changes nothing.
    r.control({ type: 'jarvis.live.share', source: 'screen', state: 'stopped' });
    expect(sharing()).toEqual([]);
    expect(r.control({ type: 'jarvis.live.share', source: 'screen', state: 'started' })).toMatchObject({ status: 'applied' });
    r.control({ type: 'jarvis.live.share', source: 'screen', state: 'started' });
    expect(shareEvents()).toEqual(['screen:started', 'screen:stopped', 'screen:started']);

    // A server revoke withdraws the consent: the call goes on, the same offer's declaration cannot resume it, a new offer that declares it again can.
    r.transport.revokeShare('screen', 'dan_stopped_sharing');
    expect(sharing()).toEqual([]);
    expect(shareEvents().at(-1)).toBe('screen:revoked');
    expect(r.transport.snapshot()).toMatchObject({ phase: 'live' });
    expect(r.control({ type: 'jarvis.live.share', source: 'screen', state: 'started' })).toEqual({ status: 'rejected', reason: 'video_not_permitted' });
    r.control({ type: 'jarvis.live.share', source: 'screen', state: 'stopped' });
    expect(await r.transport.connect({ sdp: AUDIO_VIDEO, share: 'camera' })).toMatchObject({ status: 'ready', video: true });
    expect(sharing()).toEqual(['camera']);

    // The next offer starts from what it says: audio only shares nothing, and ending the call leaves nothing shared.
    expect(await r.transport.connect({ sdp: AUDIO })).toMatchObject({ status: 'ready', video: false });
    expect(sharing()).toEqual([]);
    expect(await r.transport.connect({ sdp: AUDIO_VIDEO, share: 'screen' })).toMatchObject({ status: 'ready', video: true });
    r.transport.close();
    expect(sharing()).toEqual([]);

    // An answer that did not carry the video shares nothing, whatever the offer declared.
    const declined = rig({ answerVideo: false });
    expect(await declined.transport.connect({ sdp: AUDIO_VIDEO, share: 'screen' })).toMatchObject({ status: 'ready', video: false });
    expect(declined.transport.snapshot().sharing).toEqual([]);
  });

  it('keeps a reserved video section with nothing shared and switches its one sender between camera and screen with no new offer, stopping only what depends on the source it leaves', async () => {
    const r = rig({ dependents: { camera: ['d_motion'] } });
    const sharing = () => r.transport.snapshot().sharing;
    const shareEvents = () => r.lifecycle.flatMap(event => (event.kind === 'share' ? [`${event.source}:${event.state}`] : []));
    const share = (source: 'camera' | 'screen', state: 'started' | 'stopped') => r.control({ type: 'jarvis.live.share', source, state });

    // Reserved and negotiated: video is there, nothing is shared and nothing is recorded as shared until the device says so.
    expect(await r.transport.connect({ sdp: AUDIO_VIDEO, reserveVideo: true })).toMatchObject({ status: 'ready', video: true });
    expect(sharing()).toEqual([]);
    expect(shareEvents()).toEqual([]);
    r.watch('d_motion', 'c_motion');
    r.watch('d_other', 'c_other', VOICE_TOOL_NAVIGATE_JARVIS_UI);
    await settle();

    expect(share('camera', 'started')).toEqual({ status: 'applied', stoppedCallIds: [] });
    expect(sharing()).toEqual(['camera']);
    // Screen on the same sender: the camera is stopped first and the work that depended on it ends, never two sources at once.
    expect(share('screen', 'started')).toEqual({ status: 'applied', stoppedCallIds: ['c_motion'], receipt: workReceipt('c_motion', 'd_motion') });
    expect(sharing()).toEqual(['screen']);
    expect(share('camera', 'started')).toEqual({ status: 'applied', stoppedCallIds: [] });
    expect(sharing()).toEqual(['camera']);
    // A repeated start changes nothing; Stop sharing clears it, and a second stop is a no-op.
    expect(share('camera', 'started')).toEqual({ status: 'applied', stoppedCallIds: [] });
    expect(share('camera', 'stopped')).toEqual({ status: 'applied', stoppedCallIds: [] });
    expect(share('camera', 'stopped')).toEqual({ status: 'applied', stoppedCallIds: [] });
    expect(sharing()).toEqual([]);
    expect(shareEvents()).toEqual(['camera:started', 'camera:stopped', 'screen:started', 'screen:stopped', 'camera:started', 'camera:stopped']);

    // One call throughout: no new Foundry session, the same epoch, the other work running, and no revoke sent to the device.
    expect(r.foundry.creates).toHaveLength(1);
    expect(r.transport.snapshot()).toMatchObject({ phase: 'live', epoch: 1 });
    expect(r.transport.snapshot().ledger).toMatchObject([{ callId: 'c_motion', outcome: 'share_ended' }, { callId: 'c_other', outcome: 'running' }]);
    expect(r.deviceOf('jarvis.live.share.revoke')).toEqual([]);
    expect(r.stopped).toEqual(['c_motion:ask_jarvis']);
    r.transport.close();
    expect(sharing()).toEqual([]);
  });

  it('records a reservation only for what the offer reserved: a video offer with neither is still refused, a withdrawn source cannot be started, and an answer without video gains none', async () => {
    const r = rig();
    expect(await r.transport.connect({ sdp: AUDIO_VIDEO })).toEqual({ status: 'denied', reason: 'video_not_permitted' });

    // Declared screen plus a reservation: the screen is live from ready, and revoking one source withdraws only that source.
    expect(await r.transport.connect({ sdp: AUDIO_VIDEO, share: 'screen', reserveVideo: true })).toMatchObject({ status: 'ready', video: true });
    expect(r.transport.snapshot().sharing).toEqual(['screen']);
    r.transport.revokeShare('camera', 'dan_stopped_sharing');
    expect(r.control({ type: 'jarvis.live.share', source: 'camera', state: 'started' })).toEqual({ status: 'rejected', reason: 'video_not_permitted' });
    expect(r.control({ type: 'jarvis.live.share', source: 'screen', state: 'started' })).toMatchObject({ status: 'applied' });

    // A new offer starts from what it says: the reservation of the last one is not carried over.
    expect(await r.transport.connect({ sdp: AUDIO_VIDEO, share: 'screen' })).toMatchObject({ status: 'ready', video: true });
    expect(r.control({ type: 'jarvis.live.share', source: 'camera', state: 'started' })).toEqual({ status: 'rejected', reason: 'video_not_permitted' });

    // A reservation on an offer or an answer with no video section gains no video: the start is refused, the device is told, nothing is shared.
    for (const [offer, answerVideo] of [[AUDIO, true], [AUDIO_VIDEO, false]] as const) {
      const none = rig({ answerVideo });
      expect(await none.transport.connect({ sdp: offer, reserveVideo: true })).toMatchObject({ status: 'ready', video: false });
      expect(none.control({ type: 'jarvis.live.share', source: 'camera', state: 'started' })).toEqual({ status: 'rejected', reason: 'video_not_negotiated' });
      expect(none.deviceOf('jarvis.live.share.revoke')).toMatchObject([{ source: 'camera', reason: 'video_not_negotiated' }]);
      expect(none.transport.snapshot()).toMatchObject({ phase: 'live', sharing: [] });
    }
  });

  // W4a, for a host and a device. SIMULATED: a consumer that reads `snapshot().sharing` at the instant of each `share` event, as a visual
  // condition bound to {source, epoch} would. It shows what is told and in what order, not what a model perceives.
  it('tells a consumer of the share events each change once and in order, with one source at most at every event, through Stop, a switch, a restart, a revoke, a hangup and a reconnect', async () => {
    const r = rig();
    const share = (source: 'camera' | 'screen', state: 'started' | 'stopped') => r.control({ type: 'jarvis.live.share', source, state });
    expect(await r.transport.connect({ sdp: AUDIO_IDLE_VIDEO, reserveVideo: true })).toMatchObject({ status: 'ready', video: true });
    share('camera', 'started');
    share('camera', 'started');
    share('screen', 'started');
    share('screen', 'stopped');
    share('screen', 'stopped');
    share('screen', 'started');
    share('camera', 'started');
    r.transport.revokeShare('camera');
    share('screen', 'started');
    expect(r.control({ type: 'jarvis.live.hangup' })).toMatchObject({ status: 'applied' });
    expect(r.transport.snapshot().sharing).toEqual([]);

    // A reconnect is a new session: its share is only what its own offer declares, and nothing of the old one is carried into it.
    expect(await r.transport.connect({ sdp: AUDIO_IDLE_VIDEO, share: 'screen', reserveVideo: true })).toMatchObject({ status: 'ready', epoch: 2 });
    expect(await r.transport.connect({ sdp: AUDIO_IDLE_VIDEO, reserveVideo: true })).toMatchObject({ status: 'ready', epoch: 3 });
    expect(r.transport.snapshot().sharing).toEqual([]);
    expect(r.shareSeen.map(seen => `${seen.epoch}:${seen.change}:${seen.sharing.join()}`)).toEqual([
      '1:camera:started:camera',
      '1:camera:stopped:', '1:screen:started:screen',
      '1:screen:stopped:',
      '1:screen:started:screen',
      '1:screen:stopped:', '1:camera:started:camera',
      '1:camera:revoked:',
      '1:screen:started:screen',
      '2:screen:started:screen',
    ]);
    const order = r.lifecycle.flatMap(event => (event.kind === 'share' ? [`share${event.epoch}`] : event.kind === 'ready' || event.kind === 'ended' ? [`${event.kind}${event.epoch}`] : []));
    expect(order.slice(-6)).toEqual(['share1', 'ended1', 'ready2', 'share2', 'ended2', 'ready3']);
  });

  it('writes one quiet factual record per change of what the device shares, only when the host turns it on, and a refusal or an outage never ends the call', async () => {
    const record = (sharing: string | null, ended?: string) => JSON.stringify({ jarvis_live_share: { sharing, ...(ended ? { ended } : {}) } });
    const append = (eventId: string, content: string) => ({ type: 'session.thinking.append', event_id: eventId, delegation_id: null, content });

    // Off unless the host sets it: nothing is written, whatever the device shares.
    const off = rig();
    await off.transport.connect({ sdp: AUDIO_IDLE_VIDEO, reserveVideo: true });
    off.control({ type: 'jarvis.live.share', source: 'camera', state: 'started' });
    off.control({ type: 'jarvis.live.share', source: 'camera', state: 'stopped' });
    expect(off.live().sent).toEqual([]);

    const r = rig({ shareContext: true });
    const share = (source: 'camera' | 'screen', state: 'started' | 'stopped') => r.control({ type: 'jarvis.live.share', source, state });
    expect(await r.transport.connect({ sdp: AUDIO_IDLE_VIDEO, reserveVideo: true })).toMatchObject({ status: 'ready', video: true });
    // Reserved and nothing shared: the new session holds no frame, so there is nothing to say.
    expect(r.live().sent).toEqual([]);
    share('camera', 'started');
    share('camera', 'started');
    share('screen', 'started');
    share('screen', 'stopped');
    share('screen', 'stopped');
    share('camera', 'started');
    r.transport.revokeShare('camera');
    // A switch is one record, a repeat and a second stop are none, and the facts carry no instruction.
    expect(r.live().sent).toEqual([
      append('share-1-1', record('camera')),
      append('share-1-2', record('screen', 'camera')),
      append('share-1-3', record(null, 'screen')),
      append('share-1-4', record('camera')),
      append('share-1-5', record(null, 'camera')),
    ]);

    // Foundry's answer is the `context` event: a refusal is reported and the call, its share state and its audio go on.
    const link = r.live();
    link.emit({ type: 'session.thinking.appended', client_event_id: 'share-1-1' });
    link.emit({ type: 'error', error: { client_event_id: 'share-1-2', code: 'invalid_event' } });
    expect(r.lifecycle.filter(event => event.kind === 'context').map(event => event.kind === 'context' && [event.eventId, event.status, event.code])).toEqual([
      ['share-1-1', 'acknowledged', undefined],
      ['share-1-2', 'refused', 'invalid_event'],
    ]);
    expect(r.transport.snapshot()).toMatchObject({ phase: 'live', epoch: 1 });

    // While the sideband is down the record waits in order with the rest and is written on recovery; the call is not ended by it.
    const live = r.live();
    expect(share('screen', 'started')).toMatchObject({ status: 'applied' });
    live.drop();
    expect(share('screen', 'stopped')).toMatchObject({ status: 'applied' });
    expect(r.transport.snapshot()).toMatchObject({ phase: 'degraded', outbox: 1 });
    r.clock.advance(PROPOSED_LIVE_BOUNDS.reattachDelaysMs[0]!);
    await settle();
    expect(r.live().sent).toEqual([append('share-1-7', record(null, 'screen'))]);
    expect(r.transport.snapshot()).toMatchObject({ phase: 'live', sharing: [] });

    // A declared share is written once the session is ready; a reconnect without one writes nothing (a new session holds no frame).
    const declared = rig({ shareContext: true });
    await declared.transport.connect({ sdp: AUDIO_IDLE_VIDEO, share: 'camera' });
    expect(declared.live().sent).toEqual([append('share-1-1', record('camera'))]);
    await declared.transport.connect({ sdp: AUDIO_IDLE_VIDEO, reserveVideo: true });
    expect(declared.live().sent).toEqual([]);
    declared.control({ type: 'jarvis.live.share', source: 'screen', state: 'started' });
    expect(declared.live().sent).toEqual([append('share-2-1', record('screen'))]);

    // Nothing is written for a start that was refused or for a call with no video to share.
    const audio = rig({ shareContext: true });
    await audio.transport.connect({ sdp: AUDIO });
    audio.control({ type: 'jarvis.live.share', source: 'camera', state: 'started' });
    expect(audio.live().sent).toEqual([]);
  });

  // UNPROVEN on Foundry, so only what the broker does with each answer it could give is pinned here. SIMULATED: the answers. Whether Foundry
  // accepts an idle send-only video section, what replaceTrack does on its side and whether such a section bills are exactly what a first
  // real call must show (docs/architecture.md, Live video).
  it('forwards the reserved video section as the device made it, and each answer Foundry could give leaves the call, its work and a plain audio retry intact', async () => {
    // Accepted: the offer reaches Foundry unchanged and the answer carries the video.
    const accepted = rig();
    expect(await accepted.transport.connect({ sdp: AUDIO_IDLE_VIDEO, reserveVideo: true })).toMatchObject({ status: 'ready', video: true });
    expect(accepted.foundry.creates[0]!.sdpOffer).toBe(AUDIO_IDLE_VIDEO);
    expect(accepted.transport.snapshot().sharing).toEqual([]);

    // Answered with the video section inactive: the call is audio only, a start is refused and the device is told, and nothing restarts.
    const inactive = rig({ answerVideo: false });
    expect(await inactive.transport.connect({ sdp: AUDIO_IDLE_VIDEO, reserveVideo: true })).toMatchObject({ status: 'ready', video: false });
    inactive.watch('d_work', 'c_work');
    await settle();
    expect(inactive.control({ type: 'jarvis.live.share', source: 'camera', state: 'started' })).toEqual({ status: 'rejected', reason: 'video_not_negotiated' });
    expect(inactive.deviceOf('jarvis.live.share.revoke')).toMatchObject([{ source: 'camera', reason: 'video_not_negotiated' }]);
    expect(inactive.transport.snapshot()).toMatchObject({ phase: 'live', sharing: [], ledger: [{ callId: 'c_work', outcome: 'running' }] });
    expect(inactive.foundry.creates).toHaveLength(1);

    // Rejected at create: a fallback, never a hidden retry; one failure is counted and the same call offered as audio only then connects.
    const refused = rig();
    refused.foundry.modes.create.push('fail');
    expect(await refused.transport.connect({ sdp: AUDIO_IDLE_VIDEO, reserveVideo: true })).toEqual({ status: 'fallback', reason: 'create_failed' });
    expect(refused.foundry.creates).toHaveLength(1);
    expect(refused.transport.snapshot()).toMatchObject({ failures: 1, phase: 'ended' });
    expect(await refused.transport.connect({ sdp: AUDIO })).toMatchObject({ status: 'ready', video: false });
    expect(refused.foundry.creates.map(create => create.sdpOffer)).toEqual([AUDIO_IDLE_VIDEO, AUDIO]);
    expect(refused.transport.snapshot().failures).toBe(0);

    // Legacy: an audio-only offer with no reservation and no share is exactly as before, and nothing it sends can start a share.
    const legacy = rig({ shareContext: true });
    expect(await legacy.transport.connect({ sdp: AUDIO })).toMatchObject({ status: 'ready', video: false });
    expect(legacy.foundry.creates[0]!.sdpOffer).toBe(AUDIO);
    expect(legacy.control({ type: 'jarvis.live.share', source: 'screen', state: 'started' })).toEqual({ status: 'rejected', reason: 'video_not_permitted' });
    expect(legacy.transport.snapshot()).toMatchObject({ phase: 'live', video: false, sharing: [] });
    expect(legacy.live().sent).toEqual([]);
  });

  it('says PI’s note while its lookup runs: one commentary with no delegation id before the one result, and none once that lookup is answered, stopped, cut off or kept', async () => {
    const r = rig();
    await r.ready();
    const link = r.live();
    const said = () => link.types().filter(type => type === 'session.commentary.append').length;
    r.watch('d_agenda', 'c_agenda');
    await settle();
    r.note('c_agenda', 'Checking your calendar.');
    expect(link.sent).toEqual([{ type: 'session.commentary.append', event_id: 'progress_1_1', delegation_id: null, content: 'Checking your calendar.' }]);
    link.emit({ type: 'session.commentary.appended', client_event_id: 'progress_1_1' });
    expect(r.lifecycle.at(-1)).toMatchObject({ kind: 'context', channel: 'spoken', eventId: 'progress_1_1', status: 'acknowledged', epoch: 1 });
    r.finish('c_agenda');
    await settle();
    expect(link.types()).toEqual(['session.commentary.append', 'response.item.create', 'response.create']);
    r.note('c_agenda', 'Still checking.');
    expect(said()).toBe(1);

    r.watch('d_stop', 'c_stop');
    await settle();
    r.stop({ kind: 'work', delegationId: 'd_stop' });
    r.note('c_stop', 'Checking.');
    r.finish('c_stop');
    await settle();
    expect(said()).toBe(1);

    r.watch('d_outage', 'c_outage');
    await settle();
    link.drop();
    r.note('c_outage', 'Checking.');
    expect(r.transport.snapshot().outbox).toBe(0);
    r.clock.advance(PROPOSED_LIVE_BOUNDS.reattachDelaysMs[0]!);
    await settle();
    r.live().emit(sessionEnd('connection_lost'));
    await r.ready();
    r.note('c_outage', 'Checking.');
    expect(r.live().sent).toEqual([]);
  });

  it('keeps the note unsaid when Dan stops speaking while his words are still being stored, and the lookup goes on', async () => {
    let stored: () => void = () => undefined;
    const r = rig({ ownerStored: new Promise<void>(resolve => { stored = resolve; }) });
    await r.ready();
    r.watch('d_agenda', 'c_agenda');
    await settle();
    expect(r.deviceOf('jarvis.live.work.started')).toHaveLength(1);
    expect(r.executed).toEqual([]);
    r.stop({ kind: 'speech' });
    stored();
    await settle();
    r.note('c_agenda', 'Checking your calendar.');
    r.finish('c_agenda');
    await settle();
    expect(r.executed).toEqual(['c_agenda']);
    expect(r.live().types()).toEqual(['response.item.create', 'response.create']);
  });

  it('drops a note whose send fails instead of sending it after the sideband recovers, spoken or typed', async () => {
    const r = rig();
    await r.ready();
    r.watch('d_agenda', 'c_agenda');
    await settle();
    for (const callId of ['c_agenda', 'typed_a']) {
      const asked = callId === 'typed_a' ? r.transport.askJarvis(hostRun(callId)) : undefined;
      if (asked) await settle();
      const link = r.live();
      link.failNextSend = true;
      r.note(callId, 'Checking your calendar.');
      expect(r.transport.snapshot()).toMatchObject({ phase: 'degraded', outbox: 0 });
      r.clock.advance(PROPOSED_LIVE_BOUNDS.reattachDelaysMs[0]!);
      await settle();
      expect(r.transport.snapshot().phase).toBe('live');
      expect(r.live().sent).toEqual([]);
      r.finish(callId);
      await asked;
      await settle();
    }
    expect(r.errors).toEqual(['sideband', 'sideband']);
  });

  it('keeps two slow reads through a sideband outage: results wait once, flush in order, and a replayed call is not run again', async () => {
    const r = rig();
    await r.ready();
    r.watch('d_one', 'c_one', VOICE_TOOL_NAVIGATE_JARVIS_UI);
    r.watch('d_two', 'c_two', VOICE_TOOL_NAVIGATE_JARVIS_UI);
    await settle();
    expect(r.executed).toEqual(['c_one', 'c_two']);

    const first = r.live();
    first.drop();
    expect(r.deviceOf('jarvis.live.state')).toMatchObject([{ state: 'degraded' }]);
    r.finish('c_one');
    await settle();
    expect(r.transport.snapshot().outbox).toBe(1);
    expect(first.sent).toEqual([]);

    r.clock.advance(PROPOSED_LIVE_BOUNDS.reattachDelaysMs[0]!);
    await settle();
    const second = r.live();
    expect(second).not.toBe(first);
    expect(r.deviceOf('jarvis.live.state').map(frame => frame.state)).toEqual(['degraded', 'live']);
    expect(second.types()).toEqual(['response.item.create']);

    // W2: if Foundry replays the call on re-attach, the adapter has it and runs nothing again.
    second.emit(toolCall('d_one', 'c_one', VOICE_TOOL_NAVIGATE_JARVIS_UI));
    await settle();
    expect(r.executed).toEqual(['c_one', 'c_two']);

    r.finish('c_two');
    await settle();
    expect(second.types()).toEqual(['response.item.create', 'response.item.create', 'response.create']);
    expect(second.sent.map(frame => frame.item?.call_id).filter(Boolean)).toEqual(['c_one', 'c_two']);
    expect(r.markNames()).toContain('sideband.reattached');
    expect(r.lifecycle.map(event => event.kind)).toEqual(['ready', 'degraded', 'recovered']);
  });

  it('hands the sideband\'s WebSocket close code to the degraded lifecycle event, and none when the link gave none', async () => {
    const r = rig();
    await r.ready();
    const first = r.live();
    first.down = true;
    first.handlers.dropped('socket closed', 1006);
    expect(r.lifecycle.find(event => event.kind === 'degraded')).toMatchObject({ kind: 'degraded', closeCode: 1006 });

    r.clock.advance(PROPOSED_LIVE_BOUNDS.reattachDelaysMs[0]!);
    await settle();
    const second = r.live();
    second.down = true;
    second.handlers.dropped('socket closed');
    const degraded = r.lifecycle.filter(event => event.kind === 'degraded');
    expect(degraded).toHaveLength(2);
    expect(degraded[1]).not.toHaveProperty('closeCode');
  });

  it('applies a typed stop at once during an outage, queues its cancelled answer, and withholds the late result', async () => {
    const r = rig();
    await r.ready();
    r.watch('d_watch', 'c_watch');
    await settle();
    r.live().drop();

    expect(r.stop({ kind: 'work', delegationId: 'd_watch' })).toEqual({ status: 'applied', stoppedCallIds: ['c_watch'], receipt: workReceipt('c_watch', 'd_watch') });
    expect(r.stopped).toEqual(['c_watch:ask_jarvis']);
    expect(r.transport.snapshot().outbox).toBe(1);
    r.finish('c_watch');
    await settle();
    expect(r.transport.snapshot().ledger[0]).toMatchObject({ callId: 'c_watch', outcome: 'stopped', lateResultWithheld: true });

    r.clock.advance(PROPOSED_LIVE_BOUNDS.reattachDelaysMs[0]!);
    await settle();
    const frames = r.live().sent;
    expect(frames).toHaveLength(1);
    expect(JSON.parse(frames[0]!.item.output)).toMatchObject({ status: 'interrupted_after_dispatch' });
  });

  it('treats a failed send as an outage: the frame is kept and delivered once after the link returns', async () => {
    const r = rig();
    await r.ready();
    r.watch('d_one', 'c_one', VOICE_TOOL_NAVIGATE_JARVIS_UI);
    await settle();
    r.live().failNextSend = true;
    r.finish('c_one');
    await settle();
    expect(r.deviceOf('jarvis.live.state')).toMatchObject([{ state: 'degraded' }]);
    expect(r.transport.snapshot()).toMatchObject({ phase: 'degraded', outbox: 2 });
    r.clock.advance(PROPOSED_LIVE_BOUNDS.reattachDelaysMs[0]!);
    await settle();
    expect(r.live().types()).toEqual(['response.item.create', 'response.create']);
  });

  it('ends a session whose sideband never returns, and drops what the tools finish afterwards', async () => {
    // The conservative policy: an empty retain set stops everything when a session ends. The default is tested below.
    const r = rig({ retainOn: new Set() });
    await r.ready();
    r.watch('d_watch', 'c_watch');
    await settle();
    const link = r.live();
    link.drop();
    r.foundry.modes.attach.push('fail', 'fail', 'fail');
    for (const delay of PROPOSED_LIVE_BOUNDS.reattachDelaysMs) {
      r.clock.advance(delay);
      await settle();
    }
    expect(r.ended()).toMatchObject({ kind: 'ended', reason: 'sideband_lost', reconnectable: true, closeSent: false, unfinishedCallIds: ['c_watch'], retainedCallIds: [] });
    // No `session.close` could be sent, so the host is told the Foundry session may still be open (it closes it by its own attach).
    expect(r.orphans).toEqual(['fs-1']);
    expect(r.deviceOf('jarvis.live.session.ended')).toMatchObject([{ reason: 'sideband_lost', reconnectable: true }]);
    expect(r.stopped).toEqual(['c_watch:ask_jarvis']);
    r.finish('c_watch');
    await settle();
    expect(r.transport.snapshot().ledger[0]).toMatchObject({ outcome: 'session_ended', lateResultWithheld: true });
    expect(r.clock.pending()).toBe(0);
  });

  it('ends a session whose outage queue overflows, instead of dropping an answer it owes', async () => {
    const r = rig({ bounds: { maxOutbox: 2 } });
    await r.ready();
    for (const id of ['one', 'two', 'three']) r.watch(`d_${id}`, `c_${id}`, VOICE_TOOL_NAVIGATE_JARVIS_UI);
    await settle();
    r.live().drop();
    for (const id of ['one', 'two', 'three']) r.finish(`c_${id}`);
    await settle();
    expect(r.ended()).toMatchObject({ reason: 'outbox_overflow', reconnectable: true, closeSent: false });
    expect(r.orphans).toEqual(['fs-1']);
    expect(r.transport.snapshot().outbox).toBe(0);
  });

  it('reports a hangup while the sideband is down as a session that may still be open, and never when Foundry or a sent close ended it', async () => {
    const down = rig();
    await down.ready();
    down.live().drop();
    expect(down.transport.snapshot().phase).toBe('degraded');
    down.control({ type: 'jarvis.live.hangup' });
    expect(down.ended()).toMatchObject({ reason: 'hangup', closeSent: false });
    expect(down.orphans).toEqual(['fs-1']);

    const closed = rig();
    await closed.ready();
    closed.control({ type: 'jarvis.live.hangup' });
    expect(closed.ended()).toMatchObject({ reason: 'hangup', closeSent: true });
    expect(closed.orphans).toEqual([]);

    const expired = rig();
    await expired.ready();
    expired.live().emit({ type: 'session.closed', reason: 'expired', usage: {} });
    expect(expired.ended()).toMatchObject({ reason: 'expired', closeSent: false });
    expect(expired.orphans).toEqual([]);
  });

  it('on a peer disconnect stops the work (conservative policy), withholds its late result, and answers nothing from the old session into the next', async () => {
    const r = rig({ retainOn: new Set() });
    await r.ready();
    r.watch('d_watch', 'c_watch');
    await settle();
    const first = r.live();
    first.emit({ type: 'session.closed', reason: 'remote_hangup', usage: { input_tokens: 10 } });
    expect(r.ended()).toMatchObject({ reason: 'peer_lost', reconnectable: true, closeSent: false });
    expect(first.types()).not.toContain('session.close');
    expect(r.lifecycle.find(event => event.kind === 'usage')).toMatchObject({ closeReason: 'remote_hangup', usage: { input_tokens: 10 } });
    expect(r.stopped).toEqual(['c_watch:ask_jarvis']);

    expect(await r.ready()).toMatchObject({ epoch: 2 });
    const second = r.live();
    expect(second).not.toBe(first);
    r.finish('c_watch');
    await settle();
    expect(first.sent).toEqual([]);
    expect(second.sent).toEqual([]);
    expect(r.executed).toEqual(['c_watch']);
    expect(r.transport.snapshot().ledger).toMatchObject([{ epoch: 1, callId: 'c_watch', outcome: 'session_ended', lateResultWithheld: true }]);
    // The old epoch is stale: a device that still holds it is refused and cannot touch the new session.
    expect(r.transport.fromClient({ type: 'jarvis.live.stop', jarvisSessionId: 'js-1', grantId: 'grant-1', epoch: 1, target: { kind: 'all_work' } })).toEqual({ status: 'rejected', reason: 'stale_epoch' });
  });

  it.each(origins)('%s: a typed stop names the watch only, answers it in the same tick, and leaves an unrelated read running', async origin => {
    const r = rig({ origin });
    await r.ready();
    r.watch('d_watch', 'c_watch');
    r.watch('d_quick', 'c_quick', VOICE_TOOL_NAVIGATE_JARVIS_UI);
    await settle();
    const link = r.live();

    const outcome = r.stop({ kind: 'work', delegationId: 'd_watch' }, { requestId: 'req-1' });
    // No await: the cancelled answer is already on the sideband, and only the watch was stopped.
    expect(outcome).toEqual({ status: 'applied', stoppedCallIds: ['c_watch'], receipt: workReceipt('c_watch', 'd_watch') });
    expect(link.sent.map(frame => frame.item?.call_id)).toEqual(['c_watch']);
    expect(JSON.parse(link.sent[0]!.item.output)).toMatchObject({ ok: false, status: 'interrupted_after_dispatch' });
    expect(r.stopped).toEqual(['c_watch:ask_jarvis']);
    const at = (name: string) => r.marks.find(mark => mark.mark === name)!.at;
    expect(at('stop.applied')).toBe(at('stop.received'));
    expect(r.deviceOf('jarvis.live.work.finished')).toMatchObject([{ callId: 'c_watch', outcome: 'stopped' }]);
    expect(r.deviceOf('jarvis.live.control.result')).toMatchObject([{ for: 'jarvis.live.stop', requestId: 'req-1', result: { status: 'applied' } }]);

    r.finish('c_watch');
    r.finish('c_quick');
    await settle();
    expect(link.sent.map(frame => frame.item?.call_id).filter(Boolean)).toEqual(['c_watch', 'c_quick']);
    expect(r.transport.snapshot().ledger).toMatchObject([
      { callId: 'c_watch', outcome: 'stopped', lateResultWithheld: true },
      { callId: 'c_quick', outcome: 'answered', lateResultWithheld: false },
    ]);
    expect(r.stop({ kind: 'work', delegationId: 'd_watch' })).toEqual({ status: 'nothing_running' });
  });

  it('accepts only the closed set of device controls and checks session, epoch and target', async () => {
    const r = rig();
    await r.ready();
    r.watch('d_watch', 'c_watch');
    await settle();
    const link = r.live();
    const before = link.sent.length;
    const forged = { type: 'response.item.create', item: { type: 'function_call_output', call_id: 'c_watch', output: '{"ok":true}' } };
    expect(r.control(forged)).toEqual({ status: 'rejected', reason: 'not_allowed' });
    expect(r.control({ type: 'session.close' })).toEqual({ status: 'rejected', reason: 'not_allowed' });
    expect(r.control({ type: 'jarvis.live.stop', jarvisSessionId: 'js-other', target: { kind: 'all_work' } })).toEqual({ status: 'rejected', reason: 'session_mismatch' });
    expect(r.control({ type: 'jarvis.live.stop', epoch: 9, target: { kind: 'all_work' } })).toEqual({ status: 'rejected', reason: 'stale_epoch' });
    expect(r.stop({ kind: 'work', delegationId: 'd_unknown' })).toEqual({ status: 'rejected', reason: 'unknown_work' });
    expect(r.stop({ kind: 'work', delegationId: '../x' })).toEqual({ status: 'rejected', reason: 'malformed' });
    expect(r.stop({ kind: 'everything' })).toEqual({ status: 'rejected', reason: 'malformed' });
    expect(r.control({ type: 'jarvis.live.share', source: 'microphone', state: 'started' })).toEqual({ status: 'rejected', reason: 'malformed' });
    expect(link.sent).toHaveLength(before);
    expect(r.stopped).toEqual([]);
    expect(r.transport.snapshot().ledger[0]).toMatchObject({ outcome: 'running' });
  });

  it('keeps a spoken stop on the speech side: a transcript or a speech stop cancels no work and sends nothing to Foundry', async () => {
    const r = rig();
    await r.ready();
    r.watch('d_watch', 'c_watch');
    await settle();
    const link = r.live();
    link.emit({ type: 'session.input_transcript.delta', delta: 'stop watching', start_ms: 0, end_ms: 900 });
    expect(r.stop({ kind: 'speech' })).toEqual({ status: 'applied', stoppedCallIds: [], receipt: { scope: 'playback', workTouched: false, calls: [] } });
    await settle();
    expect(link.sent).toEqual([]);
    expect(r.stopped).toEqual([]);
    expect(r.transport.snapshot().ledger[0]).toMatchObject({ callId: 'c_watch', outcome: 'running' });
    // The work stop is the explicit one.
    expect(r.stop({ kind: 'all_work' })).toEqual({ status: 'applied', stoppedCallIds: ['c_watch'], receipt: workReceipt('c_watch', 'd_watch') });
  });

  it('on a share stopped by the device ends only the work that depends on it, and the audio and other work stay', async () => {
    const r = rig({ video: ['camera', 'screen'], dependents: { camera: ['d_motion'] } });
    await r.ready(AUDIO_VIDEO);
    r.watch('d_motion', 'c_motion');
    r.watch('d_other', 'c_other', VOICE_TOOL_NAVIGATE_JARVIS_UI);
    await settle();
    expect(r.control({ type: 'jarvis.live.share', source: 'camera', state: 'started' })).toMatchObject({ status: 'applied' });

    expect(r.control({ type: 'jarvis.live.share', source: 'camera', state: 'stopped' })).toEqual({
      status: 'applied',
      stoppedCallIds: ['c_motion'],
      receipt: workReceipt('c_motion', 'd_motion'),
    });
    expect(r.deviceOf('jarvis.live.work.finished')).toMatchObject([{ callId: 'c_motion', outcome: 'share_ended' }]);
    expect(r.stopped).toEqual(['c_motion:ask_jarvis']);
    expect(r.markNames()).toContain('share.stopped');
    expect(r.transport.snapshot()).toMatchObject({ phase: 'live' });
    r.finish('c_other');
    await settle();
    expect(r.transport.snapshot().ledger).toMatchObject([{ callId: 'c_motion', outcome: 'share_ended' }, { callId: 'c_other', outcome: 'answered' }]);
  });

  it('on a share revoked by the server stops its work at once, keeps audio if the device confirms, and ends the session if it does not', async () => {
    const confirmed = rig({ video: ['camera', 'screen'], dependents: { screen: ['d_screen'] } });
    await confirmed.ready(AUDIO_VIDEO);
    confirmed.watch('d_screen', 'c_screen');
    confirmed.watch('d_other', 'c_other', VOICE_TOOL_NAVIGATE_JARVIS_UI);
    await settle();
    confirmed.transport.revokeShare('screen', 'dan_stopped_sharing');
    expect(confirmed.deviceOf('jarvis.live.share.revoke')).toMatchObject([{ source: 'screen', reason: 'dan_stopped_sharing' }]);
    expect(confirmed.stopped).toEqual(['c_screen:ask_jarvis']);
    confirmed.clock.advance(PROPOSED_LIVE_BOUNDS.shareAckMs - 1);
    confirmed.control({ type: 'jarvis.live.share', source: 'screen', state: 'stopped' });
    confirmed.clock.advance(60_000);
    expect(confirmed.transport.snapshot()).toMatchObject({ phase: 'live' });
    expect(confirmed.control({ type: 'jarvis.live.share', source: 'screen', state: 'started' })).toEqual({ status: 'rejected', reason: 'video_not_permitted' });
    expect(confirmed.markNames()).toEqual(expect.arrayContaining(['share.revoke.sent', 'share.stopped']));

    const ignored = rig({ video: ['camera'] });
    await ignored.ready(AUDIO_VIDEO);
    ignored.watch('d_other', 'c_other', VOICE_TOOL_NAVIGATE_JARVIS_UI);
    await settle();
    const link = ignored.live();
    ignored.transport.revokeShare('camera');
    ignored.clock.advance(PROPOSED_LIVE_BOUNDS.shareAckMs);
    expect(ignored.ended()).toMatchObject({ reason: 'share_not_released', reconnectable: true, closeSent: true });
    expect(link.types()).toContain('session.close');

    // Audio only: nothing was negotiated, so there is no media to release and no deadline to wait for.
    const audioOnly = rig({ video: ['camera'] });
    await audioOnly.ready(AUDIO);
    audioOnly.transport.revokeShare('camera');
    audioOnly.clock.advance(60_000);
    expect(audioOnly.transport.snapshot()).toMatchObject({ phase: 'live' });
  });

  it('on a revoked grant closes the session, withholds the late result, refuses further controls and connects, and records final usage', async () => {
    const r = rig();
    await r.ready();
    r.watch('d_watch', 'c_watch');
    await settle();
    const link = r.live();
    r.transport.revoke();
    expect(link.types()).toEqual(['session.close']);
    expect(r.ended()).toMatchObject({ reason: 'revoked', reconnectable: false, closeSent: true, unfinishedCallIds: ['c_watch'] });
    expect(r.deviceOf('jarvis.live.session.ended')).toMatchObject([{ reason: 'revoked', reconnectable: false }]);
    expect(r.markNames().slice(-3)).toEqual(['revoke.received', 'session.ended', 'revoke.applied']);
    expect(r.stopped).toEqual(['c_watch:ask_jarvis']);

    r.finish('c_watch');
    await settle();
    expect(link.types()).toEqual(['session.close']);
    expect(r.control({ type: 'jarvis.live.stop', target: { kind: 'all_work' } })).toEqual({ status: 'rejected', reason: 'revoked' });
    expect(await r.transport.connect({ sdp: AUDIO })).toEqual({ status: 'denied', reason: 'revoked' });

    // The link stays up for the final usage, and its close deadline is cancelled once that arrives.
    link.emit({ type: 'session.usage.updated', usage: { input_tokens: 4 } });
    link.emit({ type: 'session.closed', reason: 'close_requested', usage: { input_tokens: 9 } });
    expect(r.lifecycle.filter(event => event.kind === 'usage').map(event => event.kind === 'usage' && event.usage)).toEqual([{ input_tokens: 4 }, { input_tokens: 9 }]);
    expect(link.closed).toBe(true);
    expect(r.clock.pending()).toBe(0);

    const silent = rig();
    await silent.ready();
    const quiet = silent.live();
    silent.transport.revoke();
    silent.clock.advance(PROPOSED_LIVE_BOUNDS.closeMs);
    expect(quiet.closed).toBe(true);
  });

  it('on a grant revoked while the session is being created never hands the answer to the device', async () => {
    const r = rig();
    r.foundry.modes.create.push('hold');
    const pending = r.transport.connect({ sdp: AUDIO });
    await settle();
    r.transport.revoke();
    r.foundry.createHeld[0]!.release();
    expect(await pending).toEqual({ status: 'denied', reason: 'revoked' });
    expect(r.orphans).toEqual(['fs-1']);
    expect(r.foundry.links).toEqual([]);
  });

  it('replaces an earlier call on a new connect and ends on a hangup without closing it twice', async () => {
    const r = rig();
    await r.ready();
    const first = r.live();
    expect(await r.ready()).toMatchObject({ epoch: 2 });
    expect(first.types()).toEqual(['session.close']);
    expect(r.control({ type: 'jarvis.live.hangup', epoch: 1 })).toEqual({ status: 'rejected', reason: 'stale_epoch' });
    expect(r.control({ type: 'jarvis.live.hangup' })).toEqual({ status: 'applied', stoppedCallIds: [] });
    expect(r.deviceOf('jarvis.live.session.ended').map(frame => [frame.epoch, frame.reason, frame.reconnectable])).toEqual([[1, 'replaced', false], [2, 'hangup', false]]);
    r.transport.close();
    expect(r.lifecycle.filter(event => event.kind === 'ended')).toHaveLength(2);
  });
});

/*
 * Steering, receipts and what survives a lost session. Assumptions are the header's W1–W11 of live-webrtc.ts; in particular nothing
 * here knows that a real Foundry session replays, cuts speech or cancels a delegation. The broker never receives a spoken command:
 * W8 is tested by what it does NOT do (a `speech` stop touches no work), and a model-selected `control_windows` call is its own
 * delegation that the existing authorized route resolves.
 */
describe('Foundry Live steering, receipts and retained work (offline)', () => {
  const sessionClosed = (reason: string) => ({ type: 'session.closed', reason, usage: {} });
  const sentCallIds = (link: FakeLink) => link.sent.map(frame => frame.item?.call_id).filter(Boolean);

  it.each(origins)('%s: a control call in its own delegation runs while ask_jarvis is busy and queued, and only its spoken confirmation can wait', async origin => {
    const r = rig({ origin });
    await r.ready();
    r.watch('d_ask1', 'c_ask1');
    r.watch('d_ask2', 'c_ask2');
    r.watch('d_ctrl', 'c_ctrl', VOICE_TOOL_CONTROL_WINDOWS);
    await settle();

    // The lane holds the second lookup; the control call was released at its own call set and dispatched without waiting for it.
    expect([...r.executed].sort()).toEqual(['c_ask1', 'c_ctrl']);
    expect(r.transport.snapshot().ledger).toMatchObject([
      { callId: 'c_ask1', dispatched: true },
      { callId: 'c_ask2', dispatched: false },
      { callId: 'c_ctrl', dispatched: true },
    ]);
    expect(r.markNames().filter(name => name === 'work.dispatched')).toHaveLength(2);
    // The route that authorizes the control sees the grant and epoch the call was made under.
    expect(r.granted.find(call => call.identity.callId === 'c_ctrl')).toMatchObject({ tool: VOICE_TOOL_CONTROL_WINDOWS, grantId: 'grant-1', epoch: 1 });

    const link = r.live();
    r.finish('c_ctrl');
    await settle();
    expect(sentCallIds(link)).toEqual(['c_ctrl']);
    expect(JSON.parse(link.sent[0]!.item.output)).toMatchObject({ ok: true });
    // G2 (unverified): `response.create` names no delegation, so by default the model's confirmation waits for the lookup.
    expect(link.types()).toEqual(['response.item.create']);

    const alone = rig({ origin, continuation: 'delegation' });
    await alone.ready();
    alone.watch('d_ask1', 'c_ask1');
    alone.watch('d_ctrl', 'c_ctrl', VOICE_TOOL_CONTROL_WINDOWS);
    await settle();
    alone.finish('c_ctrl');
    await settle();
    expect(alone.live().types()).toEqual(['response.item.create', 'response.create']);
  });

  it('refuses a frame made under another grant before it can change anything, and does not remember its request id', async () => {
    const r = rig();
    await r.ready();
    r.watch('d_watch', 'c_watch');
    await settle();
    const frame = { type: 'jarvis.live.stop', jarvisSessionId: 'js-1', epoch: 1, requestId: 'req-old', target: { kind: 'all_work' } };
    expect(r.transport.fromClient({ ...frame, grantId: 'grant-0' })).toEqual({ status: 'rejected', reason: 'stale_grant' });
    expect(r.transport.fromClient(frame)).toEqual({ status: 'rejected', reason: 'stale_grant' });
    expect(r.transport.fromClient({ ...frame, grantId: 'grant-0', target: { kind: 'retained_work', epoch: 1, callId: 'c_watch' } })).toEqual({ status: 'rejected', reason: 'stale_grant' });
    expect(r.stopped).toEqual([]);
    expect(r.transport.snapshot().ledger[0]).toMatchObject({ outcome: 'running' });
    // The refusal consumed nothing: the same request id under the right grant still applies.
    expect(r.stop({ kind: 'all_work' }, { requestId: 'req-old' })).toMatchObject({ status: 'applied', stoppedCallIds: ['c_watch'] });
    expect(r.toDevice.every(device => device.grantId === 'grant-1')).toBe(true);
  });

  it('answers a repeated request id with the recorded result and applies it once, also after a reconnect', async () => {
    const r = rig();
    await r.ready();
    r.watch('d_watch', 'c_watch');
    await settle();
    const first = r.stop({ kind: 'work', delegationId: 'd_watch' }, { requestId: 'req-1' });
    expect(first).toMatchObject({ status: 'applied', stoppedCallIds: ['c_watch'] });
    expect(r.stop({ kind: 'work', delegationId: 'd_watch' }, { requestId: 'req-1' })).toEqual({ ...first, duplicate: true });
    expect(r.stopped).toEqual(['c_watch:ask_jarvis']);
    expect(sentCallIds(r.live())).toEqual(['c_watch']);

    // The id is the device's for one request: another request under it is refused, and a malformed id is not accepted.
    expect(r.stop({ kind: 'all_work' }, { requestId: 'req-1' })).toEqual({ status: 'rejected', reason: 'request_id_reused' });
    expect(r.stop({ kind: 'all_work' }, { requestId: '../x' })).toEqual({ status: 'rejected', reason: 'malformed' });
    // A rejected request is not recorded, so the retry that fixes it is applied.
    const wrongEpoch = { type: 'jarvis.live.stop', jarvisSessionId: 'js-1', grantId: 'grant-1', epoch: 9, requestId: 'req-3', target: { kind: 'all_work' } };
    expect(r.transport.fromClient(wrongEpoch)).toEqual({ status: 'rejected', reason: 'stale_epoch' });
    expect(r.stop({ kind: 'all_work' }, { requestId: 'req-3' })).toEqual({ status: 'nothing_running' });

    // The device lost its connection before it saw the answer and asks again in the next session.
    await r.ready();
    expect(r.stop({ kind: 'work', delegationId: 'd_watch' }, { requestId: 'req-1' })).toEqual({ ...first, duplicate: true });
    expect(r.stopped).toEqual(['c_watch:ask_jarvis']);
    expect(r.deviceOf('jarvis.live.control.result').filter(frame => frame.requestId === 'req-1').map(frame => frame.result.duplicate)).toEqual([undefined, true, undefined, true]);
  });

  it('keeps request records bounded, oldest first', async () => {
    const r = rig({ bounds: { maxRequestRecords: 2 } });
    await r.ready();
    for (const id of ['r1', 'r2', 'r3']) expect(r.stop({ kind: 'all_work' }, { requestId: id })).toEqual({ status: 'nothing_running' });
    expect(r.stop({ kind: 'all_work' }, { requestId: 'r3' })).toEqual({ status: 'nothing_running', duplicate: true });
    // r1 was dropped to make room: it is applied again instead of answered from a record.
    expect(r.stop({ kind: 'all_work' }, { requestId: 'r1' })).toEqual({ status: 'nothing_running' });
  });

  it('gives a repeated connect while the first is in flight one Foundry session, and replaces it only for a different offer', async () => {
    const r = rig({ video: ['camera'] });
    r.foundry.modes.create.push('hold');
    const a = r.transport.connect({ sdp: AUDIO });
    const b = r.transport.connect({ sdp: AUDIO });
    await settle();
    expect(r.foundry.creates).toHaveLength(1);
    r.foundry.createHeld[0]!.release();
    const [x, y] = await Promise.all([a, b]);
    expect(x).toEqual(y);
    expect(x).toMatchObject({ status: 'ready', epoch: 1 });
    expect(r.foundry.links).toHaveLength(1);
    expect(r.orphans).toEqual([]);

    const changed = rig({ video: ['camera'] });
    changed.foundry.modes.create.push('hold');
    const audio = changed.transport.connect({ sdp: AUDIO });
    await settle();
    const withVideo = changed.transport.connect({ sdp: AUDIO_VIDEO });
    await settle();
    changed.foundry.createHeld[0]!.release();
    expect(await audio).toEqual({ status: 'denied', reason: 'replaced' });
    expect(await withVideo).toMatchObject({ status: 'ready', epoch: 2, video: true });
    expect(changed.orphans).toEqual(['fs-1']);
  });

  it.each(origins)('%s: independent work survives a lost session, is not replayed or answered into the next one, and reports once to the host', async origin => {
    const r = rig({ origin });
    await r.ready();
    expect(r.deviceOf('jarvis.live.session.resumed')).toEqual([]);
    r.watch('d_watch', 'c_watch');
    await settle();
    const first = r.live();
    first.emit(sessionClosed('connection_lost'));
    expect(r.ended()).toMatchObject({ reason: 'peer_lost', unfinishedCallIds: [], retainedCallIds: ['c_watch'] });
    expect(r.deviceOf('jarvis.live.session.ended')).toMatchObject([{ reason: 'peer_lost', reconnectable: true, retainedCallIds: ['c_watch'] }]);
    expect(r.stopped).toEqual([]);
    expect(r.transport.snapshot().ledger).toMatchObject([{ callId: 'c_watch', outcome: 'detached', dispatched: true }]);

    expect(await r.ready()).toMatchObject({ epoch: 2 });
    const second = r.live();
    expect(r.deviceOf('jarvis.live.session.resumed')).toEqual([{
      type: 'jarvis.live.session.resumed',
      jarvisSessionId: 'js-1',
      grantId: 'grant-1',
      epoch: 2,
      retained: [{ epoch: 1, callId: 'c_watch', delegationId: 'd_watch', tool: 'ask_jarvis', state: 'running' }],
    }]);
    // W8: silencing the device's playback in the new session says nothing about the work kept from the old one.
    expect(r.stop({ kind: 'speech' })).toMatchObject({ status: 'applied', receipt: { scope: 'playback', workTouched: false, calls: [] } });
    expect(r.stopped).toEqual([]);
    expect(r.executed).toEqual(['c_watch']);

    r.finish('c_watch');
    await settle();
    expect(first.sent).toEqual([]);
    expect(second.sent).toEqual([]);
    expect(r.kept).toEqual([{ epoch: 1, callId: 'c_watch', delegationId: 'd_watch', tool: 'ask_jarvis', output: { ok: true, answer: 'done c_watch' } }]);
    expect(r.deviceOf('jarvis.live.work.finished')).toMatchObject([{ epoch: 1, callId: 'c_watch', outcome: 'detached_done' }]);
    expect(r.transport.snapshot().ledger).toMatchObject([{ outcome: 'detached_done', lateResultWithheld: false }]);
    r.finish('c_watch');
    await settle();
    expect(r.kept).toHaveLength(1);
  });

  it('keeps work through a failed reconnect, stops what depended on a share, and does not keep work after a content close', async () => {
    const r = rig({ video: ['camera'], dependents: { camera: ['d_motion'] } });
    await r.ready(AUDIO_VIDEO);
    r.watch('d_motion', 'c_motion');
    r.watch('d_ctrl', 'c_ctrl', VOICE_TOOL_CONTROL_WINDOWS);
    await settle();
    r.live().emit(sessionClosed('remote_hangup'));
    expect(r.ended()).toMatchObject({ unfinishedCallIds: ['c_motion'], retainedCallIds: ['c_ctrl'] });
    expect(r.stopped).toEqual(['c_motion:ask_jarvis']);
    expect(r.transport.snapshot().ledger).toMatchObject([
      { callId: 'c_motion', outcome: 'share_ended', effect: 'unconfirmed' },
      { callId: 'c_ctrl', outcome: 'detached' },
    ]);

    r.foundry.modes.create.push('fail');
    expect(await r.transport.connect({ sdp: AUDIO })).toEqual({ status: 'fallback', reason: 'create_failed' });
    expect(r.stopped).toEqual(['c_motion:ask_jarvis']);
    r.finish('c_ctrl');
    await settle();
    expect(r.kept).toMatchObject([{ callId: 'c_ctrl' }]);

    const blocked = rig();
    await blocked.ready();
    blocked.watch('d_watch', 'c_watch');
    await settle();
    blocked.live().emit(sessionClosed('content'));
    expect(blocked.ended()).toMatchObject({ reason: 'content', reconnectable: false, unfinishedCallIds: ['c_watch'], retainedCallIds: [] });
    expect(blocked.stopped).toEqual(['c_watch:ask_jarvis']);
  });

  it.each([
    ['a revoked grant while no session is up', false, (r: ReturnType<typeof rig>) => { r.transport.revoke(); }],
    ['a revoked grant', true, (r: ReturnType<typeof rig>) => { r.transport.revoke(); }],
    ['a hangup', true, (r: ReturnType<typeof rig>) => { r.control({ type: 'jarvis.live.hangup' }); }],
    ['a closed transport', true, (r: ReturnType<typeof rig>) => { r.transport.close(); }],
  ] as const)('stops the work kept from a lost session on %s, and never continues it', async (_name, reconnect, act) => {
    const r = rig();
    await r.ready();
    r.watch('d_watch', 'c_watch');
    await settle();
    r.live().emit(sessionClosed('connection_lost'));
    if (reconnect) await r.ready();
    const links = [...r.foundry.links];
    act(r);
    expect(r.stopped).toEqual(['c_watch:ask_jarvis']);
    expect(r.transport.snapshot().ledger).toMatchObject([{ callId: 'c_watch', outcome: 'session_ended', effect: 'unconfirmed' }]);
    expect(r.deviceOf('jarvis.live.work.finished')).toMatchObject([{ epoch: 1, callId: 'c_watch', outcome: 'session_ended' }]);
    r.finish('c_watch');
    await settle();
    expect(r.kept).toEqual([]);
    expect(links.every(link => !sentCallIds(link).includes('c_watch'))).toBe(true);
  });

  it('lets Dan stop kept work by name while no session is up, once, and refuses names it does not know', async () => {
    const r = rig();
    await r.ready();
    r.watch('d_watch', 'c_watch');
    await settle();
    r.live().emit(sessionClosed('connection_lost'));

    const byName = { kind: 'retained_work', epoch: 1, callId: 'c_watch' };
    const outcome = r.control({ type: 'jarvis.live.stop', target: byName, requestId: 'req-gap' });
    expect(outcome).toEqual({ status: 'applied', stoppedCallIds: ['c_watch'], receipt: workReceipt('c_watch', 'd_watch') });
    expect(r.stopped).toEqual(['c_watch:ask_jarvis']);
    expect(r.control({ type: 'jarvis.live.stop', target: byName, requestId: 'req-gap' })).toEqual({ ...outcome, duplicate: true });
    expect(r.control({ type: 'jarvis.live.stop', target: byName })).toEqual({ status: 'nothing_running' });
    expect(r.control({ type: 'jarvis.live.stop', target: { kind: 'retained_work', epoch: 1, callId: 'c_nope' } })).toEqual({ status: 'rejected', reason: 'unknown_work' });
    expect(r.control({ type: 'jarvis.live.stop', target: { kind: 'retained_work', epoch: '1', callId: 'c_watch' } })).toEqual({ status: 'rejected', reason: 'malformed' });
    // Only kept work can be named this way; a live session is still needed for everything else.
    expect(r.control({ type: 'jarvis.live.stop', target: { kind: 'all_work' } })).toEqual({ status: 'rejected', reason: 'not_live' });
    r.finish('c_watch');
    await settle();
    expect(r.kept).toEqual([]);
    expect(r.deviceOf('jarvis.live.work.finished')).toMatchObject([{ epoch: 1, callId: 'c_watch', outcome: 'stopped' }]);
  });

  it('stops kept work with "all work" from the new session, and a kept call that never started never starts', async () => {
    const r = rig();
    await r.ready();
    r.watch('d_ask1', 'c_ask1');
    r.watch('d_ask2', 'c_ask2');
    await settle();
    r.live().emit(sessionClosed('connection_lost'));
    expect(r.ended()).toMatchObject({ retainedCallIds: ['c_ask1', 'c_ask2'] });
    await r.ready();
    r.watch('d_ctrl', 'c_ctrl', VOICE_TOOL_CONTROL_WINDOWS);
    await settle();

    expect(r.stop({ kind: 'all_work' })).toEqual({
      status: 'applied',
      stoppedCallIds: ['c_ctrl', 'c_ask1', 'c_ask2'],
      receipt: {
        scope: 'work',
        workTouched: true,
        calls: [
          { epoch: 2, callId: 'c_ctrl', delegationId: 'd_ctrl', tool: 'control_windows', effect: 'unconfirmed' },
          { epoch: 1, callId: 'c_ask1', delegationId: 'd_ask1', tool: 'ask_jarvis', effect: 'unconfirmed' },
          { epoch: 1, callId: 'c_ask2', delegationId: 'd_ask2', tool: 'ask_jarvis', effect: 'never_started' },
        ],
      },
    });
    // Only dispatched work was told to stop. The queued call was withdrawn before the lane reached it.
    expect(r.stopped).toEqual(['c_ctrl:control_windows', 'c_ask1:ask_jarvis']);
    r.finish('c_ask1');
    await settle();
    expect(r.executed).toEqual(['c_ask1', 'c_ctrl']);
    expect(r.kept).toEqual([]);
  });

  it('never calls a server acknowledgement a stopped device: only a reported device receipt does, once', async () => {
    const r = rig();
    await r.ready();
    r.watch('d_ask1', 'c_ask1');
    r.watch('d_ask2', 'c_ask2');
    await settle();
    expect(r.transport.reportEffect({ epoch: 1, callId: 'c_ask1', effect: 'device_stopped' })).toBe('not_stopped');

    expect(r.stop({ kind: 'work', delegationId: 'd_ask2' })).toEqual({ status: 'applied', stoppedCallIds: ['c_ask2'], receipt: workReceipt('c_ask2', 'd_ask2', 'never_started') });
    expect(r.stop({ kind: 'work', delegationId: 'd_ask1' }, { requestId: 'req-ack' })).toEqual({ status: 'applied', stoppedCallIds: ['c_ask1'], receipt: workReceipt('c_ask1', 'd_ask1') });
    // The server stopped waiting and said so; no frame says the device stopped.
    expect(r.deviceOf('jarvis.live.work.effect')).toEqual([]);
    expect(r.transport.snapshot().ledger).toMatchObject([{ callId: 'c_ask1', effect: 'unconfirmed' }, { callId: 'c_ask2', effect: 'never_started' }]);

    expect(r.transport.reportEffect({ epoch: 1, callId: 'c_ask2', effect: 'device_stopped' })).toBe('not_stopped');
    expect(r.transport.reportEffect({ epoch: 1, callId: 'c_nope', effect: 'device_stopped' })).toBe('unknown_work');
    expect(r.transport.reportEffect({ epoch: 1, callId: 'c_ask1', effect: 'device_not_stopped', receiptId: '../bad' })).toBe('recorded');
    expect(r.transport.reportEffect({ epoch: 1, callId: 'c_ask1', effect: 'device_stopped', receiptId: 'rcpt-1' })).toBe('duplicate');
    expect(r.deviceOf('jarvis.live.work.effect')).toEqual([{
      type: 'jarvis.live.work.effect',
      jarvisSessionId: 'js-1',
      grantId: 'grant-1',
      epoch: 1,
      delegationId: 'd_ask1',
      callId: 'c_ask1',
      effect: 'device_not_stopped',
    }]);
    expect(r.transport.snapshot().ledger[0]).toMatchObject({ effect: 'device_not_stopped' });
    expect(r.markNames()).toContain('effect.reported');
    // A retry of the stop still answers what it answered then: the late receipt does not rewrite history.
    expect(r.stop({ kind: 'work', delegationId: 'd_ask1' }, { requestId: 'req-ack' })).toMatchObject({ duplicate: true, receipt: { calls: [{ effect: 'unconfirmed' }] } });
  });

  it('records a stop Live caused as device_stopped only on a valid receipt id: a missing or malformed one leaves it unconfirmed and a later valid one still wins once', async () => {
    const r = rig();
    await r.ready();
    r.watch('d_ask1', 'c_ask1');
    r.watch('d_ctrl', 'c_ctrl', VOICE_TOOL_CONTROL_WINDOWS);
    await settle();
    expect(r.stop({ kind: 'work', delegationId: 'd_ask1' })).toMatchObject({ status: 'applied', stoppedCallIds: ['c_ask1'] });
    const entry = () => r.transport.snapshot().ledger[0];
    const effects = () => r.deviceOf('jarvis.live.work.effect');
    const stopped = (receiptId?: string) => ({ epoch: 1, callId: 'c_ask1', effect: 'device_stopped' as const, ...(receiptId === undefined ? {} : { receiptId }) });

    for (const receiptId of [undefined, '', '../bad', 'has space', 'x'.repeat(129)]) {
      expect(r.transport.reportEffect(stopped(receiptId))).toBe('not_stopped');
      expect(entry()).toMatchObject({ effect: 'unconfirmed' });
      expect(entry()).not.toHaveProperty('receiptId');
      expect(effects()).toEqual([]);
    }
    // The call is still open to a valid receipt, which is recorded once, and nothing after it rewrites it.
    expect(r.transport.reportEffect(stopped('rcpt-1'))).toBe('recorded');
    expect(effects()).toEqual([{
      type: 'jarvis.live.work.effect', jarvisSessionId: 'js-1', grantId: 'grant-1', epoch: 1, delegationId: 'd_ask1', callId: 'c_ask1', effect: 'device_stopped', receiptId: 'rcpt-1',
    }]);
    expect(entry()).toMatchObject({ effect: 'device_stopped', receiptId: 'rcpt-1' });
    expect(r.transport.reportEffect(stopped('rcpt-2'))).toBe('duplicate');
    expect(r.transport.reportEffect(stopped())).toBe('duplicate');
    expect(r.transport.reportEffect({ epoch: 1, callId: 'c_ask1', effect: 'device_not_stopped' })).toBe('duplicate');
    expect(effects()).toHaveLength(1);

    // device_stopped's receipt-id rule does not touch device_not_stopped: it needs no id, and a call on another lane is recorded on its own.
    expect(r.stop({ kind: 'work', delegationId: 'd_ctrl' })).toMatchObject({ status: 'applied', stoppedCallIds: ['c_ctrl'] });
    expect(r.transport.reportEffect({ epoch: 1, callId: 'c_ctrl', effect: 'device_not_stopped' })).toBe('recorded');
    expect(effects()[1]).toEqual({
      type: 'jarvis.live.work.effect', jarvisSessionId: 'js-1', grantId: 'grant-1', epoch: 1, delegationId: 'd_ctrl', callId: 'c_ctrl', effect: 'device_not_stopped',
    });
    expect(r.transport.snapshot().ledger[1]).toMatchObject({ callId: 'c_ctrl', effect: 'device_not_stopped' });
  });
});

/*
 * The first moment of a call. The connect result carries everything a device needs to address a control (session, grant and epoch),
 * so it can stop sharing or hang up before the server has sent it a single frame, and after a reconnect it addresses the new
 * epoch while kept work is still addressed by the epoch it was made in.
 */
describe('Foundry Live handshake identity: a device can address controls as soon as the connection opens (offline)', () => {
  const sessionClosed = (reason: string) => ({ type: 'session.closed', reason, usage: {} });
  const idsOf = (result: LiveConnectResult) => {
    if (result.status !== 'ready') throw new Error(`not ready: ${result.status}`);
    return { jarvisSessionId: result.jarvisSessionId, grantId: result.grantId, epoch: result.epoch };
  };

  it('returns the server-issued grant with the session and the epoch, on connect and on resume', async () => {
    const r = rig({ grantId: 'grant-7' });
    const first = await r.ready();
    expect(first).toMatchObject({ status: 'ready', jarvisSessionId: 'js-1', grantId: 'grant-7', epoch: 1 });
    r.live().emit(sessionClosed('connection_lost'));
    const resumed = await r.ready();
    expect(resumed).toMatchObject({ status: 'ready', jarvisSessionId: 'js-1', grantId: 'grant-7', epoch: 2 });
    // It is the grant of this call, the same one every later frame carries; Foundry's own ids stay on the server.
    expect(r.toDevice.every(frame => frame.grantId === 'grant-7')).toBe(true);
    expect(JSON.stringify([first, resumed]).replace(/"sdpAnswer":"[^"]*"/gu, '')).not.toContain('fs-');
  });

  it('hangs up, and stops playback, before any frame has been stamped, using only the connect result', async () => {
    const r = rig();
    const ids = idsOf(await r.ready());
    expect(r.toDevice).toEqual([]);

    expect(r.transport.fromClient({ type: 'jarvis.live.stop', ...ids, requestId: 'req-early', target: { kind: 'speech' } })).toEqual({
      status: 'applied',
      stoppedCallIds: [],
      receipt: { scope: 'playback', workTouched: false, calls: [] },
    });
    expect(r.transport.fromClient({ type: 'jarvis.live.hangup', ...ids })).toEqual({ status: 'applied', stoppedCallIds: [] });
    expect(r.deviceOf('jarvis.live.session.ended')).toMatchObject([{ epoch: 1, grantId: 'grant-1', reason: 'hangup', reconnectable: false }]);
    expect(r.transport.snapshot()).toMatchObject({ phase: 'ended' });
    expect(r.foundry.links[0]!.types()).toEqual(['session.close']);
    // The end is final: a second hangup finds no live session.
    expect(r.transport.fromClient({ type: 'jarvis.live.hangup', ...ids })).toEqual({ status: 'rejected', reason: 'not_live' });
  });

  it('refuses a wrong session, grant or epoch before any frame has been stamped, and the call stays up', async () => {
    const r = rig();
    const ids = idsOf(await r.ready());
    const hangup = { type: 'jarvis.live.hangup', ...ids };
    expect(r.transport.fromClient({ ...hangup, jarvisSessionId: 'js-other' })).toEqual({ status: 'rejected', reason: 'session_mismatch' });
    expect(r.transport.fromClient({ ...hangup, grantId: 'grant-0' })).toEqual({ status: 'rejected', reason: 'stale_grant' });
    expect(r.transport.fromClient({ type: 'jarvis.live.hangup', jarvisSessionId: ids.jarvisSessionId, epoch: ids.epoch })).toEqual({ status: 'rejected', reason: 'stale_grant' });
    expect(r.transport.fromClient({ ...hangup, epoch: 9 })).toEqual({ status: 'rejected', reason: 'stale_epoch' });
    expect(r.transport.snapshot()).toMatchObject({ phase: 'live', epoch: 1 });
    expect(r.deviceOf('jarvis.live.session.ended')).toEqual([]);
    expect(r.foundry.links[0]!.sent).toEqual([]);
    expect(r.transport.fromClient(hangup)).toEqual({ status: 'applied', stoppedCallIds: [] });
  });

  it('refuses a control sent while the connect is still in flight: there are no ids yet, and nothing is ended', async () => {
    const r = rig();
    r.foundry.modes.create.push('hold');
    const pending = r.transport.connect({ sdp: AUDIO });
    await settle();
    expect(r.transport.fromClient({ type: 'jarvis.live.hangup', jarvisSessionId: 'js-1', grantId: 'grant-1', epoch: 1 })).toEqual({ status: 'rejected', reason: 'not_live' });
    r.foundry.createHeld[0]!.release();
    expect(idsOf(await pending)).toEqual({ jarvisSessionId: 'js-1', grantId: 'grant-1', epoch: 1 });
    expect(r.transport.snapshot()).toMatchObject({ phase: 'live' });
  });

  it('refuses the superseded session by its epoch, while kept work is still addressed by the epoch it was made in', async () => {
    const r = rig({ origin: 'windows' });
    const first = idsOf(await r.ready());
    r.watch('d_old1', 'c_old1');
    r.watch('d_old2', 'c_old2', VOICE_TOOL_CONTROL_WINDOWS);
    await settle();
    const oldLink = r.live();

    const second = idsOf(await r.ready());
    expect(second.epoch).toBe(2);
    expect(oldLink.types()).toEqual(['session.close']);
    expect(r.deviceOf('jarvis.live.session.ended')).toMatchObject([{ epoch: 1, reason: 'replaced', retainedCallIds: ['c_old1', 'c_old2'] }]);
    expect(r.deviceOf('jarvis.live.session.resumed')).toMatchObject([{ epoch: 2, retained: [{ epoch: 1, callId: 'c_old1' }, { epoch: 1, callId: 'c_old2' }] }]);

    // The old session's controls no longer address anything; they stop nothing and end nothing.
    expect(r.transport.fromClient({ type: 'jarvis.live.stop', ...first, requestId: 'req-old', target: { kind: 'all_work' } })).toEqual({ status: 'rejected', reason: 'stale_epoch' });
    expect(r.transport.fromClient({ type: 'jarvis.live.hangup', ...first })).toEqual({ status: 'rejected', reason: 'stale_epoch' });
    expect(r.transport.snapshot()).toMatchObject({ phase: 'live', epoch: 2 });
    expect(r.stopped).toEqual([]);

    // Kept work is named by the epoch it was made in, from the new session's own stamp, and an epoch it was not made in names nothing.
    expect(r.transport.fromClient({ type: 'jarvis.live.stop', ...second, requestId: 'req-kept', target: { kind: 'retained_work', epoch: 1, callId: 'c_old1' } })).toEqual({
      status: 'applied',
      stoppedCallIds: ['c_old1'],
      receipt: workReceipt('c_old1', 'd_old1'),
    });
    expect(r.transport.fromClient({ type: 'jarvis.live.stop', ...second, target: { kind: 'retained_work', epoch: 2, callId: 'c_old2' } })).toEqual({ status: 'rejected', reason: 'unknown_work' });
    expect(r.stopped).toEqual(['c_old1:ask_jarvis']);
    expect(r.transport.snapshot().ledger).toMatchObject([{ callId: 'c_old1', outcome: 'stopped' }, { callId: 'c_old2', outcome: 'detached' }]);

    // The hangup of the new session ends what is still kept.
    expect(r.transport.fromClient({ type: 'jarvis.live.hangup', ...second })).toEqual({ status: 'applied', stoppedCallIds: [] });
    expect(r.stopped).toEqual(['c_old1:ask_jarvis', `c_old2:${VOICE_TOOL_CONTROL_WINDOWS}`]);
  });
});

/*
 * An orphan is a Foundry session this broker created and cannot show is over. The broker reports it once and, when the host
 * supplies a closer, starts the host's close of it. Nothing here calls a close done unless the closer says Foundry confirmed it.
 */
describe('Foundry Live orphan cleanup in the broker lifetime (offline)', () => {
  const confirmed = (id: string): LiveOrphanOutcome => ({ status: 'closed', reason: `closed ${id}` });

  it('starts the host close of a session that arrived after its deadline, once, and records it closed only when the closer confirms', async () => {
    const asked: string[] = [];
    const r = rig({ closeOrphan: id => { asked.push(id); return Promise.resolve(confirmed(id)); } });
    r.foundry.modes.create.push('hold');
    const attempt = r.transport.connect({ sdp: AUDIO });
    await settle();
    r.clock.advance(PROPOSED_LIVE_BOUNDS.createMs);
    expect(await attempt).toEqual({ status: 'fallback', reason: 'create_failed' });
    // Foundry has not answered, so no session id exists to close yet.
    expect(asked).toEqual([]);
    expect(r.transport.snapshot().orphanCloses).toEqual([]);

    r.foundry.createHeld[0]!.release();
    await settle();
    await r.transport.settled();
    expect(r.orphans).toEqual(['fs-1']);
    expect(asked).toEqual(['fs-1']);
    expect(r.settledOrphans).toEqual([{ sessionId: 'fs-1', outcome: { status: 'closed', reason: 'closed fs-1' } }]);
    expect(r.transport.snapshot().orphanCloses).toEqual([{ sessionId: 'fs-1', status: 'closed', reason: 'closed fs-1' }]);
  });

  it('closes a session whose sideband never attached, and one that attached late, each once, and keeps an unconfirmed close unconfirmed', async () => {
    const asked: string[] = [];
    const r = rig({ closeOrphan: id => { asked.push(id); return Promise.resolve({ status: 'unconfirmed', why: 'attach_timeout' }); } });
    r.foundry.modes.attach.push('fail');
    expect(await r.transport.connect({ sdp: AUDIO })).toEqual({ status: 'fallback', reason: 'sideband_unavailable' });
    await r.transport.settled();
    expect(asked).toEqual(['fs-1']);
    expect(r.errors).toEqual(['sideband']);

    r.foundry.modes.attach.push('hold');
    const late = r.transport.connect({ sdp: AUDIO });
    await settle();
    r.clock.advance(PROPOSED_LIVE_BOUNDS.attachMs);
    expect(await late).toEqual({ status: 'fallback', reason: 'sideband_unavailable' });
    r.foundry.attachHeld[0]!.release();
    await settle();
    await r.transport.settled();
    expect(r.foundry.attachHeld[0]!.link.closed).toBe(true);
    expect(asked).toEqual(['fs-1', 'fs-2']);
    expect(r.orphans).toEqual(['fs-1', 'fs-2']);
    expect(r.settledOrphans.map(entry => entry.outcome)).toEqual([{ status: 'unconfirmed', why: 'attach_timeout' }, { status: 'unconfirmed', why: 'attach_timeout' }]);
    expect(r.transport.snapshot().orphanCloses.every(entry => entry.status === 'unconfirmed')).toBe(true);
  });

  it('closes a session whose own close Foundry never confirmed, but not one it confirmed', async () => {
    const asked: string[] = [];
    const r = rig({ closeOrphan: id => { asked.push(id); return Promise.resolve(confirmed(id)); } });
    await r.ready();
    expect(r.control({ type: 'jarvis.live.hangup' })).toEqual({ status: 'applied', stoppedCallIds: [] });
    const link = r.foundry.links[0]!;
    expect(link.types()).toEqual(['session.close']);
    // The service answers in time: the session is over, so there is nothing to close and nothing waits.
    link.emit({ type: 'session.closed', reason: 'close_requested', usage: {} });
    r.clock.advance(PROPOSED_LIVE_BOUNDS.closeMs * 2);
    await r.transport.settled();
    expect(asked).toEqual([]);
    expect(r.orphans).toEqual([]);

    await r.ready();
    expect(r.control({ type: 'jarvis.live.hangup' })).toEqual({ status: 'applied', stoppedCallIds: [] });
    const silent = r.foundry.links[1]!;
    expect(silent.closed).toBe(false);
    r.clock.advance(PROPOSED_LIVE_BOUNDS.closeMs);
    // No `session.closed` by the deadline: the link is released, and the session is reported and closed by the host.
    expect(silent.closed).toBe(true);
    await r.transport.settled();
    expect(r.orphans).toEqual(['fs-2']);
    expect(asked).toEqual(['fs-2']);
  });

  it('reports a sent close that is not confirmed, and starts the host close at once when the link is lost first', async () => {
    const asked: string[] = [];
    const r = rig({ closeOrphan: id => { asked.push(id); return Promise.resolve({ status: 'unconfirmed', why: 'attach_timeout' }); } });
    const hangUp = async () => {
      await r.ready();
      r.control({ type: 'jarvis.live.hangup' });
    };
    const missed = () => r.lifecycle.filter(event => event.kind === 'close_unconfirmed');

    await hangUp();
    r.foundry.links[0]!.emit({ type: 'session.closed', reason: 'close_requested', usage: {} });
    r.clock.advance(PROPOSED_LIVE_BOUNDS.closeMs);
    expect(missed()).toEqual([]);

    await hangUp();
    r.clock.advance(PROPOSED_LIVE_BOUNDS.closeMs - 1);
    expect(missed()).toEqual([]);
    r.clock.advance(1);
    expect(missed()).toEqual([{ kind: 'close_unconfirmed', epoch: 2, why: 'no_confirmation' }]);

    await hangUp();
    r.foundry.links[2]!.handlers.dropped('socket closed', 1006);
    expect(missed()[1]).toEqual({ kind: 'close_unconfirmed', epoch: 3, why: 'link_lost', closeCode: 1006 });
    expect(asked).toEqual(['fs-2', 'fs-3']);
    await settle();
    expect(r.transport.snapshot().orphanCloses.map(close => close.status)).toEqual(['unconfirmed', 'unconfirmed']);
    // An ended call is never re-attached.
    expect(r.lifecycle.some(event => event.kind === 'degraded')).toBe(false);
    expect(r.clock.pending()).toBe(0);
  });

  it('keeps a silent close unconfirmed and closes that session once, however many later paths touch it, even a late session.closed', async () => {
    const asked: string[] = [];
    const r = rig({ closeOrphan: id => { asked.push(id); return Promise.resolve({ status: 'unconfirmed', why: 'attach_timeout' }); } });
    await r.ready();
    expect(r.control({ type: 'jarvis.live.hangup' })).toEqual({ status: 'applied', stoppedCallIds: [] });
    const silent = r.foundry.links[0]!;
    r.clock.advance(PROPOSED_LIVE_BOUNDS.closeMs);
    await r.transport.settled();
    expect(r.orphans).toEqual(['fs-1']);
    expect(asked).toEqual(['fs-1']);

    // A second hangup, the transport closing, more time and a `session.closed` that arrives after the deadline are not new evidence.
    r.control({ type: 'jarvis.live.hangup' });
    r.transport.close();
    r.clock.advance(PROPOSED_LIVE_BOUNDS.closeMs * 3);
    silent.emit({ type: 'session.closed', reason: 'close_requested', usage: {} });
    await r.transport.settled();
    expect(r.orphans).toEqual(['fs-1']);
    expect(asked).toEqual(['fs-1']);
    expect(r.settledOrphans).toEqual([{ sessionId: 'fs-1', outcome: { status: 'unconfirmed', why: 'attach_timeout' } }]);
    expect(r.transport.snapshot().orphanCloses).toEqual([{ sessionId: 'fs-1', status: 'unconfirmed', why: 'attach_timeout' }]);
    expect(r.deviceOf('jarvis.live.session.ended')).toHaveLength(1);
  });

  it('turns a closer that fails into an unconfirmed close and a reported error, and never rejects', async () => {
    const r = rig({ closeOrphan: () => Promise.reject(new Error('network down')) });
    r.foundry.modes.attach.push('fail');
    await r.transport.connect({ sdp: AUDIO });
    await expect(r.transport.settled()).resolves.toBeUndefined();
    expect(r.settledOrphans).toEqual([{ sessionId: 'fs-1', outcome: { status: 'unconfirmed', why: 'close_failed' } }]);
    expect(r.transport.snapshot().orphanCloses).toEqual([{ sessionId: 'fs-1', status: 'unconfirmed', why: 'close_failed' }]);
    expect(r.errors).toEqual(['sideband', 'session']);
  });

  it('shows a close in progress, is not cancelled by closing the transport, and is awaited by settled()', async () => {
    let release!: (outcome: LiveOrphanOutcome) => void;
    const r = rig({ closeOrphan: () => new Promise<LiveOrphanOutcome>(resolve => { release = resolve; }) });
    r.foundry.modes.attach.push('fail');
    await r.transport.connect({ sdp: AUDIO });
    expect(r.transport.snapshot().orphanCloses).toEqual([{ sessionId: 'fs-1', status: 'closing' }]);

    let waited = false;
    void r.transport.settled().then(() => { waited = true; });
    r.transport.close();
    await settle();
    expect(waited).toBe(false);
    expect(r.settledOrphans).toEqual([]);

    release({ status: 'closed' });
    await r.transport.settled();
    await settle();
    expect(waited).toBe(true);
    expect(r.transport.snapshot().orphanCloses).toEqual([{ sessionId: 'fs-1', status: 'closed' }]);
  });

  it('only reports an orphan when the host supplied no closer, and settled() has nothing to wait for', async () => {
    const r = rig();
    r.foundry.modes.attach.push('fail');
    await r.transport.connect({ sdp: AUDIO });
    expect(r.orphans).toEqual(['fs-1']);
    expect(r.transport.snapshot().orphanCloses).toEqual([]);
    await expect(r.transport.settled()).resolves.toBeUndefined();
  });
});

/*
 * A device command that keeps moving after its start call returned (continuous Windows scrolling, with a calendar lookup still
 * running) is the case the ledger used to drop: the start is `answered`, so a stop of it says `nothing_running`. Only the host's own
 * verified receipt for the exact call can confirm the motion stopped, and only for a call the host stamped (W15). Nothing here
 * stops, infers or refuses a device by itself.
 */
describe('Foundry Live device motion that outlives its start call (offline)', () => {
  const sessionClosed = (reason: string) => ({ type: 'session.closed', reason, usage: {} });
  const sentCallIds = (link: FakeLink) => link.sent.map(frame => frame.item?.call_id).filter(Boolean);
  const own = (call: LiveGrantedToolCall) => ({ liveGrantId: call.grantId, epoch: call.epoch, callId: call.identity.callId });
  // What the host does: only the call it dispatches to move a Windows device is stamped.
  const stampMotion = (call: LiveGrantedToolCall) => (call.tool === VOICE_TOOL_CONTROL_WINDOWS ? own(call) : undefined);
  const stopReport = (callId: string, receiptId = 'stop-1', epoch = 1) => ({ epoch, callId, effect: 'device_stopped' as const, receiptId });

  // A lookup running, and a scroll whose start call has already returned its answer.
  async function scrolling(options: RigOptions = {}) {
    const r = rig({ origin: 'windows', stamp: stampMotion, ...options });
    await r.ready();
    r.watch('d_look', 'c_look');
    r.watch('d_start', 'c_start', VOICE_TOOL_CONTROL_WINDOWS);
    await settle();
    r.finish('c_start');
    await settle();
    expect(r.transport.snapshot().ledger).toMatchObject([
      { callId: 'c_look', outcome: 'running', dispatched: true },
      { callId: 'c_start', outcome: 'answered', dispatched: true },
    ]);
    return r;
  }

  it('records a verified stop of a settled start once, keeps its answer, and leaves the lookup running', async () => {
    const r = await scrolling();
    const link = r.live();
    expect(sentCallIds(link)).toEqual(['c_start']);
    expect(r.transport.snapshot().ledger[1]).toMatchObject({ mayMoveDevice: true });
    expect(r.transport.snapshot().ledger[0]).not.toHaveProperty('mayMoveDevice');
    expect(r.transport.reportEffect(stopReport('c_start'))).toBe('recorded');
    expect(r.deviceOf('jarvis.live.work.effect')).toEqual([{
      type: 'jarvis.live.work.effect',
      jarvisSessionId: 'js-1',
      grantId: 'grant-1',
      epoch: 1,
      delegationId: 'd_start',
      callId: 'c_start',
      effect: 'device_stopped',
      receiptId: 'stop-1',
    }]);
    expect(r.transport.snapshot().ledger).toMatchObject([
      { callId: 'c_look', outcome: 'running' },
      { callId: 'c_start', outcome: 'answered', effect: 'device_stopped', receiptId: 'stop-1' },
    ]);
    // Stopping the motion is not cancelling the pending call: the lookup was never told to stop and still answers.
    expect(r.stopped).toEqual([]);
    expect(r.markNames()).toContain('effect.reported');

    // Once: the first receipt wins, and a later one (the same id or another) changes nothing and sends nothing.
    expect(r.transport.reportEffect(stopReport('c_start'))).toBe('duplicate');
    expect(r.transport.reportEffect(stopReport('c_start', 'stop-2'))).toBe('duplicate');
    expect(r.deviceOf('jarvis.live.work.effect')).toHaveLength(1);
    expect(r.transport.snapshot().ledger[1]).toMatchObject({ receiptId: 'stop-1' });

    r.finish('c_look');
    await settle();
    expect(sentCallIds(link)).toEqual(['c_start', 'c_look']);
    expect(r.transport.snapshot().ledger[0]).toMatchObject({ callId: 'c_look', outcome: 'answered', lateResultWithheld: false });
  });

  it('keeps cancelling a pending call apart from stopping the motion: neither is inferred from the other', async () => {
    const r = await scrolling();

    // The settled start has nothing the server can stop, and that is not "the device stopped".
    expect(r.stop({ kind: 'work', delegationId: 'd_start' })).toEqual({ status: 'nothing_running' });
    expect(r.deviceOf('jarvis.live.work.effect')).toEqual([]);
    expect(r.transport.snapshot().ledger[1]).not.toHaveProperty('effect');

    // Cancelling the lookup touches the lookup only; the motion's start call gets no effect from it.
    expect(r.stop({ kind: 'work', delegationId: 'd_look' })).toEqual({ status: 'applied', stoppedCallIds: ['c_look'], receipt: workReceipt('c_look', 'd_look') });
    expect(r.transport.snapshot().ledger).toMatchObject([{ callId: 'c_look', effect: 'unconfirmed' }, { callId: 'c_start', outcome: 'answered' }]);
    expect(r.transport.snapshot().ledger[1]).not.toHaveProperty('effect');

    // Only a stop receipt confirms the motion; a refusal for it is never recorded, since only a stopped call can be refused (W9).
    expect(r.transport.reportEffect({ epoch: 1, callId: 'c_start', effect: 'device_not_stopped', receiptId: 'stop-1' })).toBe('not_stopped');
    expect(r.deviceOf('jarvis.live.work.effect')).toEqual([]);
    expect(r.transport.reportEffect(stopReport('c_start'))).toBe('recorded');
    expect(r.transport.snapshot().ledger[1]).toMatchObject({ outcome: 'answered', effect: 'device_stopped' });
  });

  it('answers a hangup of the whole call without touching a settled start, and still takes its receipt afterwards', async () => {
    const r = await scrolling();
    r.control({ type: 'jarvis.live.hangup' });
    expect(r.transport.snapshot().ledger).toMatchObject([{ callId: 'c_look', outcome: 'session_ended', effect: 'unconfirmed' }, { callId: 'c_start', outcome: 'answered' }]);
    expect(r.transport.snapshot().ledger[1]).not.toHaveProperty('effect');
    expect(r.transport.reportEffect(stopReport('c_start'))).toBe('recorded');
    expect(r.deviceOf('jarvis.live.work.effect')).toMatchObject([{ epoch: 1, callId: 'c_start', receiptId: 'stop-1' }]);
  });

  it('addresses a receipt for a start from a lost session by its original epoch, and names no call it never had', async () => {
    const r = await scrolling({ retainOn: new Set<LiveEndReason>(['peer_lost']) });
    r.live().emit(sessionClosed('connection_lost'));
    await r.ready();
    expect(r.transport.snapshot().epoch).toBe(2);

    expect(r.transport.reportEffect(stopReport('c_start', 'stop-1', 2))).toBe('unknown_work');
    expect(r.transport.reportEffect(stopReport('c_start'))).toBe('recorded');
    expect(r.deviceOf('jarvis.live.work.effect')).toMatchObject([{ epoch: 1, grantId: 'grant-1', callId: 'c_start', receiptId: 'stop-1' }]);
    // The lookup kept running past the lost session is still stoppable by name and was not touched by the receipt.
    expect(r.transport.snapshot().ledger[0]).toMatchObject({ callId: 'c_look', outcome: 'detached' });
  });

  it('records a receipt for a start that is still running, and a later stop of the call does not unconfirm it', async () => {
    const r = rig({ origin: 'windows', stamp: stampMotion });
    await r.ready();
    r.watch('d_start', 'c_start', VOICE_TOOL_CONTROL_WINDOWS);
    await settle();
    expect(r.transport.reportEffect(stopReport('c_start'))).toBe('recorded');
    expect(r.transport.snapshot().ledger[0]).toMatchObject({ outcome: 'running', effect: 'device_stopped' });

    expect(r.stop({ kind: 'all_work' })).toEqual({
      status: 'applied',
      stoppedCallIds: ['c_start'],
      receipt: workReceipt('c_start', 'd_start', 'device_stopped', 1, 'control_windows'),
    });
    expect(r.transport.snapshot().ledger[0]).toMatchObject({ outcome: 'stopped', effect: 'device_stopped', receiptId: 'stop-1' });
    expect(r.deviceOf('jarvis.live.work.effect')).toHaveLength(1);
  });

  // `mistake`: the host stamped a name that is not this call's, which is reported to the host (never to the device).
  it.each([
    ['settled work the host never stamped', { stamp: (call: LiveGrantedToolCall) => (call.identity.callId === 'c_start' ? undefined : own(call)) }, stopReport('c_start'), false],
    ['a stamp naming another grant', { stamp: (call: LiveGrantedToolCall) => ({ ...own(call), liveGrantId: 'grant-2' }) }, stopReport('c_start'), true],
    ['a stamp naming another epoch', { stamp: (call: LiveGrantedToolCall) => ({ ...own(call), epoch: 7 }) }, stopReport('c_start'), true],
    ['a stamp naming another call', { stamp: (call: LiveGrantedToolCall) => ({ ...own(call), callId: 'c_other' }) }, stopReport('c_start'), true],
    ['a receipt with no id', {}, { epoch: 1, callId: 'c_start', effect: 'device_stopped' as const }, false],
    ['a receipt whose id is not an id', {}, stopReport('c_start', '../bad'), false],
    ['a refusal', {}, { epoch: 1, callId: 'c_start', effect: 'device_not_stopped' as const, receiptId: 'stop-1' }, false],
  ] as const)('refuses %s and records nothing', async (_name, extra, report, mistake) => {
    const r = await scrolling(extra as RigOptions);
    expect(r.errors.includes('tool')).toBe(mistake);
    // A mistaken stamp is taken off before the executor, so the device side never registers a motion under it.
    if (mistake) expect(r.requests.map(liveWorkOf)).toEqual([undefined, undefined]);
    expect(r.transport.reportEffect(report)).toBe('not_stopped');
    expect(r.deviceOf('jarvis.live.work.effect')).toEqual([]);
    expect(r.transport.snapshot().ledger[1]).not.toHaveProperty('effect');
    expect(r.transport.snapshot().ledger[1]).not.toHaveProperty('receiptId');
  });

  it('refuses a start that never dispatched, one stopped before it dispatched, and any receipt once the grant is revoked', async () => {
    const r = rig({ origin: 'windows', stamp: call => own(call) });
    await r.ready();
    // Stamped, but queued behind the running lookup on the one lane: nothing was dispatched, so nothing can have moved.
    r.watch('d_look', 'c_look');
    r.watch('d_queued', 'c_queued');
    await settle();
    expect(r.transport.snapshot().ledger).toMatchObject([{ callId: 'c_look', dispatched: true }, { callId: 'c_queued', dispatched: false, mayMoveDevice: true }]);
    expect(r.transport.reportEffect(stopReport('c_queued'))).toBe('not_stopped');
    // Stopped before it dispatched: it never started, and a later receipt cannot say otherwise.
    r.stop({ kind: 'work', delegationId: 'd_queued' });
    expect(r.transport.reportEffect(stopReport('c_queued'))).toBe('not_stopped');

    r.finish('c_look');
    await settle();
    expect(r.transport.snapshot().ledger[0]).toMatchObject({ callId: 'c_look', outcome: 'answered', mayMoveDevice: true });
    r.transport.revoke();
    expect(r.transport.reportEffect(stopReport('c_look'))).toBe('not_stopped');
    expect(r.deviceOf('jarvis.live.work.effect')).toEqual([]);
  });

  // A stamped start as the transport left it when the device's receipt arrives. The lookup beside it is Dan's other work.
  // `afterRevoke` is the effect a revoke leaves on it: a revoke ends a running call (the server stopped it, so `unconfirmed`) and never an answered one.
  const standings = [
    ['still running', 'running', 'unconfirmed'],
    ['stopped by Dan', 'stopped_by_dan', 'unconfirmed'],
    ['stopped with the whole call hung up', 'hung_up', 'unconfirmed'],
    ['running after Dan silenced the device playback', 'playback_silenced', 'unconfirmed'],
    ['settled', 'settled', undefined],
  ] as const;
  type Standing = typeof standings[number][1];

  async function stampedStart(how: Standing) {
    const r = rig({ origin: 'windows', stamp: stampMotion });
    await r.ready();
    r.watch('d_look', 'c_look');
    r.watch('d_start', 'c_start', VOICE_TOOL_CONTROL_WINDOWS);
    await settle();
    if (how === 'stopped_by_dan') r.stop({ kind: 'work', delegationId: 'd_start' });
    if (how === 'hung_up') r.control({ type: 'jarvis.live.hangup' });
    if (how === 'playback_silenced') r.stop({ kind: 'speech' });
    if (how === 'settled') {
      r.finish('c_start');
      await settle();
    }
    return r;
  }

  it.each(standings)('takes one verified receipt for a start %s while the grant stands, and keeps it after a later revoke', async (_name, how) => {
    const r = await stampedStart(how);
    expect(r.transport.reportEffect(stopReport('c_start'))).toBe('recorded');
    expect(r.deviceOf('jarvis.live.work.effect')).toMatchObject([{ epoch: 1, grantId: 'grant-1', callId: 'c_start', effect: 'device_stopped', receiptId: 'stop-1' }]);
    expect(r.transport.reportEffect(stopReport('c_start', 'stop-2'))).toBe('duplicate');

    // Authority ending later does not undo what a receipt already proved, and sends nothing new.
    r.transport.revoke();
    expect(r.transport.snapshot().ledger[1]).toMatchObject({ callId: 'c_start', effect: 'device_stopped', receiptId: 'stop-1' });
    expect(r.transport.reportEffect(stopReport('c_start', 'stop-3'))).toBe('duplicate');
    expect(r.deviceOf('jarvis.live.work.effect')).toHaveLength(1);
  });

  it.each(standings)('records and sends nothing for a start %s once the grant is revoked, even if the host has not unbound its link', async (_name, how, afterRevoke) => {
    const r = await stampedStart(how);
    r.transport.revoke();
    expect(r.transport.reportEffect(stopReport('c_start'))).toBe('not_stopped');
    expect(r.transport.reportEffect({ epoch: 1, callId: 'c_start', effect: 'device_not_stopped', receiptId: 'stop-1' })).toBe('not_stopped');
    expect(r.transport.reportEffect({ epoch: 1, callId: 'c_start', effect: 'device_not_stopped' })).toBe('not_stopped');
    expect(r.deviceOf('jarvis.live.work.effect')).toEqual([]);
    const start = r.transport.snapshot().ledger[1];
    expect(start).not.toHaveProperty('receiptId');
    expect(start?.effect).toBe(afterRevoke);
    // A name the transport never had is still unknown, not "not stopped".
    expect(r.transport.reportEffect(stopReport('c_nope'))).toBe('unknown_work');
  });

  it('leaves Dan\'s other running work alone when it takes or refuses a receipt', async () => {
    const r = await stampedStart('stopped_by_dan');
    // Only the start was stopped: the lookup is still running, and still answers.
    expect(r.stopped).toEqual(['c_start:control_windows']);
    expect(r.transport.reportEffect(stopReport('c_start'))).toBe('recorded');
    expect(r.transport.snapshot().ledger[0]).toMatchObject({ callId: 'c_look', outcome: 'running' });
    expect(r.transport.snapshot().ledger[0]).not.toHaveProperty('effect');
    r.finish('c_look');
    await settle();
    expect(sentCallIds(r.live())).toContain('c_look');
    expect(r.transport.snapshot().ledger[0]).toMatchObject({ callId: 'c_look', outcome: 'answered', lateResultWithheld: false });
  });

  it('keeps a reconnect under a valid grant apart from a full revoke for a start kept past the lost session', async () => {
    const lost = async () => {
      const r = rig({ origin: 'windows', stamp: stampMotion, retainOn: new Set<LiveEndReason>(['peer_lost']) });
      await r.ready();
      r.watch('d_start', 'c_start', VOICE_TOOL_CONTROL_WINDOWS);
      await settle();
      r.live().emit(sessionClosed('connection_lost'));
      await r.ready();
      expect(r.transport.snapshot()).toMatchObject({ epoch: 2, revoked: false });
      return r;
    };

    const reconnected = await lost();
    expect(reconnected.transport.reportEffect(stopReport('c_start'))).toBe('recorded');
    expect(reconnected.deviceOf('jarvis.live.work.effect')).toMatchObject([{ epoch: 1, callId: 'c_start', receiptId: 'stop-1' }]);

    const revoked = await lost();
    revoked.transport.revoke();
    expect(revoked.transport.reportEffect(stopReport('c_start'))).toBe('not_stopped');
    expect(revoked.deviceOf('jarvis.live.work.effect')).toEqual([]);
    expect(revoked.transport.snapshot().ledger[0]).toMatchObject({ callId: 'c_start', effect: 'unconfirmed' });
  });

  it('keeps two grants of one owner apart even when their epoch and call id are the same', async () => {
    const first = await scrolling({ grantId: 'grant-1' });
    const second = await scrolling({ grantId: 'grant-2' });
    expect(first.granted.map(call => `${call.epoch}/${call.identity.callId}`)).toEqual(second.granted.map(call => `${call.epoch}/${call.identity.callId}`));

    // The first grant's receipt goes to the first grant's transport and to nobody else.
    expect(first.transport.reportEffect(stopReport('c_start'))).toBe('recorded');
    expect(first.deviceOf('jarvis.live.work.effect')).toMatchObject([{ grantId: 'grant-1', callId: 'c_start' }]);
    expect(second.deviceOf('jarvis.live.work.effect')).toEqual([]);
    expect(second.transport.snapshot().ledger[1]).not.toHaveProperty('effect');
    expect(second.transport.reportEffect(stopReport('c_start', 'stop-2'))).toBe('recorded');
    expect(second.deviceOf('jarvis.live.work.effect')).toMatchObject([{ grantId: 'grant-2', callId: 'c_start', receiptId: 'stop-2' }]);
    expect(first.deviceOf('jarvis.live.work.effect')).toHaveLength(1);
  });
});

interface WorldReceipt {
  readonly kind: 'started' | 'stopped';
  readonly motionId: string;
  readonly owner: string;
  readonly work?: LiveWorkName;
  readonly stopId?: string;
}

/*
 * A stand-in for the Windows device side with the same observable rules as `linkWindowsStopsToLive` (core/windows-live-effect.ts):
 * a link keeps only the motions whose start carried its own grant's stamp, reports a receipt once, and rechecks at the moment of
 * sending. The real link is exercised against the real broker in the host's joined check; this proves the wiring around it.
 */
function windowsWorld() {
  const observers = new Set<(receipt: WorldReceipt) => void>();
  const running = new Set<string>();
  const sent: string[] = [];
  const bindings: string[] = [];
  let closes = 0;
  let motions = 0;

  const factory: LiveStopLinkFactory = (binding, report) => {
    bindings.push(binding.liveGrantId);
    const mine = new Map<string, { readonly owner: string; readonly work: LiveWorkName }>();
    const observer = (receipt: WorldReceipt) => {
      if (receipt.kind === 'started') {
        if (receipt.work?.liveGrantId === binding.liveGrantId) mine.set(receipt.motionId, { owner: receipt.owner, work: receipt.work });
        return;
      }
      const motion = mine.get(receipt.motionId);
      if (!motion || motion.owner !== receipt.owner || receipt.stopId === undefined) return;
      mine.delete(receipt.motionId);
      report({ epoch: motion.work.epoch, callId: motion.work.callId, effect: 'device_stopped', receiptId: receipt.stopId });
    };
    observers.add(observer);
    return {
      async stop(owner, work) {
        const target = [...mine].find(([id, motion]) => running.has(id) && motion.owner === owner && work.liveGrantId === binding.liveGrantId && motion.work.epoch === work.epoch && motion.work.callId === work.callId);
        if (!target) throw new ToolRefusal('That call is no longer moving anything, so no stop was sent.');
        sent.push(target[0]);
      },
      close() {
        closes += 1;
        observers.delete(observer);
        mine.clear();
      },
    };
  };
  const emit = (receipt: WorldReceipt) => { for (const observer of [...observers]) observer(receipt); };

  return {
    factory,
    sent,
    bindings,
    closes: () => closes,
    observing: () => observers.size,
    // The device starts a motion for the request the executor received, under whatever stamp that request carries.
    start(owner: string, request: VoiceToolRun['request']) {
      motions += 1;
      const motionId = `m${motions}`;
      running.add(motionId);
      const work = liveWorkOf(request);
      emit({ kind: 'started', motionId, owner, ...(work ? { work } : {}) });
      return motionId;
    },
    // The app's accepted receipt: the motion really stopped. Nothing is emitted for a motion that was not running.
    deviceStops(owner: string, motionId: string, stopId: string) {
      if (!running.delete(motionId)) return false;
      emit({ kind: 'stopped', motionId, owner, stopId });
      return true;
    },
  };
}

describe('Foundry Live stop link bound to one grant (offline)', () => {
  const signal = new AbortController().signal;
  const motionStamp = (call: LiveGrantedToolCall) => (call.tool === VOICE_TOOL_CONTROL_WINDOWS ? liveWorkName(call) : undefined);
  const requestFor = (r: ReturnType<typeof rig>, callId: string) => r.requests.find(request => request.callId === callId)!;
  const effects = (r: ReturnType<typeof rig>) => r.deviceOf('jarvis.live.work.effect');
  const ownerStop = { epoch: 1, callId: 'c_start' };

  // One grant of the host: its own transport and its own binding, a lookup running, and a scroll whose start call has returned
  // (`settled`) or is still running.
  async function grant(world: ReturnType<typeof windowsWorld>, grantId = 'grant-1', extra: Partial<RigOptions> = {}, bind: Partial<LiveGrantStopsOptions> = {}, settled = true) {
    const r = rig({ origin: 'windows', grantId, stamp: motionStamp, ...extra });
    const stops = bindLiveGrantStops({ transport: r.transport, link: world.factory, ...bind });
    await r.ready();
    r.watch('d_look', 'c_look');
    r.watch('d_start', 'c_start', VOICE_TOOL_CONTROL_WINDOWS);
    await settle();
    const motion = world.start('owner-1', requestFor(r, 'c_start'));
    if (settled) {
      r.finish('c_start');
      await settle();
    }
    expect(r.transport.snapshot().ledger).toMatchObject([{ callId: 'c_look', outcome: 'running' }, { callId: 'c_start', outcome: settled ? 'answered' : 'running' }]);
    return { r, stops, motion };
  }

  it('hands the executor the server-stamped name of the call, and builds one link for the grant', async () => {
    const world = windowsWorld();
    const { r, stops } = await grant(world);
    expect(requestFor(r, 'c_start')).toMatchObject({ windowsOrigin: { liveWork: { liveGrantId: 'grant-1', epoch: 1, callId: 'c_start' } } });
    expect(liveWorkOf(requestFor(r, 'c_look'))).toBeUndefined();
    expect(world.bindings).toEqual(['grant-1']);
    expect(stops.liveGrantId).toBe('grant-1');
    expect(liveWorkName({ grantId: 'g', epoch: 4, identity: { callId: 'c' } })).toEqual({ liveGrantId: 'g', epoch: 4, callId: 'c' });
  });

  it('stops a motion whose start has returned, and records the app receipt once while the lookup keeps running', async () => {
    const world = windowsWorld();
    const { r, stops, motion } = await grant(world);

    await stops.stop('owner-1', ownerStop, signal);
    expect(world.sent).toEqual([motion]);
    // Sending is not proof: nothing is confirmed until the app's receipt comes back.
    expect(effects(r)).toEqual([]);
    expect(r.transport.snapshot().ledger[1]).not.toHaveProperty('effect');

    expect(world.deviceStops('owner-1', motion, 'stop-1')).toBe(true);
    expect(effects(r)).toEqual([{
      type: 'jarvis.live.work.effect',
      jarvisSessionId: 'js-1',
      grantId: 'grant-1',
      epoch: 1,
      delegationId: 'd_start',
      callId: 'c_start',
      effect: 'device_stopped',
      receiptId: 'stop-1',
    }]);
    expect(r.transport.snapshot().ledger).toMatchObject([{ callId: 'c_look', outcome: 'running' }, { callId: 'c_start', outcome: 'answered', effect: 'device_stopped' }]);
    expect(r.stopped).toEqual([]);

    // The motion is gone: a second tap sends nothing, and the same receipt cannot arrive twice.
    await expect(stops.stop('owner-1', ownerStop, signal)).rejects.toBeInstanceOf(ToolRefusal);
    expect(world.sent).toEqual([motion]);
    expect(world.deviceStops('owner-1', motion, 'stop-2')).toBe(false);
    expect(effects(r)).toHaveLength(1);

    r.finish('c_look');
    await settle();
    expect(r.transport.snapshot().ledger[0]).toMatchObject({ callId: 'c_look', outcome: 'answered', lateResultWithheld: false });
  });

  it('keeps a tap that reached the device but whose receipt never came unconfirmed, and never turns a cancel into a device stop', async () => {
    const world = windowsWorld();
    const { r, stops, motion } = await grant(world);
    await stops.stop('owner-1', ownerStop, signal);
    // Cancelling the pending lookup, hanging up, or waiting adds no device receipt: the motion stays unconfirmed.
    r.stop({ kind: 'work', delegationId: 'd_look' });
    r.control({ type: 'jarvis.live.hangup' });
    expect(effects(r)).toEqual([]);
    expect(r.transport.snapshot().ledger[1]).not.toHaveProperty('effect');
    // The receipt still lands on the original epoch afterwards.
    world.deviceStops('owner-1', motion, 'stop-1');
    expect(effects(r)).toMatchObject([{ epoch: 1, callId: 'c_start', receiptId: 'stop-1' }]);
  });

  it('keeps two overlapping grants of one owner apart, with the same epoch and call id and one device', async () => {
    const world = windowsWorld();
    const first = await grant(world, 'grant-1');
    const second = await grant(world, 'grant-2');
    expect(world.bindings).toEqual(['grant-1', 'grant-2']);
    expect(first.motion).not.toBe(second.motion);

    // A tap on the first grant reaches only its own motion, and its receipt reaches only its own transport.
    await first.stops.stop('owner-1', ownerStop, signal);
    expect(world.sent).toEqual([first.motion]);
    world.deviceStops('owner-1', first.motion, 'stop-1');
    expect(effects(first.r)).toMatchObject([{ grantId: 'grant-1', callId: 'c_start', receiptId: 'stop-1' }]);
    expect(effects(second.r)).toEqual([]);
    expect(second.r.transport.snapshot().ledger[1]).not.toHaveProperty('effect');

    // The sibling's motion still runs: the first grant cannot stop it again, and the second grant is not confirmed by it.
    await expect(first.stops.stop('owner-1', ownerStop, signal)).rejects.toBeInstanceOf(ToolRefusal);
    expect(world.sent).toEqual([first.motion]);
    await second.stops.stop('owner-1', ownerStop, signal);
    world.deviceStops('owner-1', second.motion, 'stop-2');
    expect(effects(second.r)).toMatchObject([{ grantId: 'grant-2', callId: 'c_start', receiptId: 'stop-2' }]);
    expect(effects(first.r)).toHaveLength(1);
  });

  it('lets no grant adopt a motion whose stamp was taken off because it named another grant', async () => {
    const world = windowsWorld();
    // The first host stamps its call with the second grant's name by mistake.
    const mistaken = await grant(world, 'grant-1', { stamp: call => (call.tool === VOICE_TOOL_CONTROL_WINDOWS ? { ...liveWorkName(call), liveGrantId: 'grant-2' } : undefined) });
    const sibling = await grant(world, 'grant-2');
    expect(mistaken.r.errors).toContain('tool');
    expect(liveWorkOf(requestFor(mistaken.r, 'c_start'))).toBeUndefined();

    await expect(mistaken.stops.stop('owner-1', ownerStop, signal)).rejects.toBeInstanceOf(ToolRefusal);
    world.deviceStops('owner-1', mistaken.motion, 'stop-1');
    expect(effects(mistaken.r)).toEqual([]);
    expect(effects(sibling.r)).toEqual([]);
    expect(sibling.r.transport.snapshot().ledger[1]).not.toHaveProperty('effect');
    expect(world.sent).toEqual([]);
  });

  it('ends the binding on close: a late report goes nowhere, a stop is refused, and closing twice closes the link once', async () => {
    const world = windowsWorld();
    const { r, stops, motion } = await grant(world);
    stops.close();
    stops.close();
    expect(world.closes()).toBe(1);
    expect(world.observing()).toBe(0);
    await expect(stops.stop('owner-1', ownerStop, signal)).rejects.toBeInstanceOf(ToolRefusal);
    expect(world.sent).toEqual([]);
    world.deviceStops('owner-1', motion, 'stop-1');
    expect(effects(r)).toEqual([]);
    expect(r.transport.snapshot().ledger[1]).not.toHaveProperty('effect');

    // A grant that replaces it builds its own link and does not adopt a motion started under the old grant.
    const replacement = await grant(world, 'grant-3');
    expect(world.bindings).toEqual(['grant-1', 'grant-3']);
    expect(effects(replacement.r)).toEqual([]);
  });

  it('refuses a report or a stop that a link sends after close, even from a link that does not stop observing', async () => {
    const r = rig({ origin: 'windows', stamp: motionStamp });
    let report!: (report: LiveDeviceStoppedReport) => LiveEffectOutcome;
    let stopCalls = 0;
    const stops = bindLiveGrantStops({
      transport: r.transport,
      link: (_binding, send) => {
        report = send;
        return { stop: () => { stopCalls += 1; return Promise.resolve(); }, close: () => undefined };
      },
    });
    await r.ready();
    r.watch('d_start', 'c_start', VOICE_TOOL_CONTROL_WINDOWS);
    await settle();
    stops.close();
    expect(report({ epoch: 1, callId: 'c_start', effect: 'device_stopped', receiptId: 'stop-1' })).toBe('not_stopped');
    await expect(stops.stop('owner-1', ownerStop, signal)).rejects.toBeInstanceOf(ToolRefusal);
    expect(stopCalls).toBe(0);
    expect(effects(r)).toEqual([]);
    expect(r.transport.snapshot().ledger[0]).not.toHaveProperty('effect');
  });

  it('after a revoke still sends a tap to the device, and records no receipt that comes back', async () => {
    const world = windowsWorld();
    const { r, stops, motion } = await grant(world);
    r.transport.revoke();
    // Refusing a stop would be the unsafe direction: the revoke leaves the device motion running.
    await stops.stop('owner-1', ownerStop, signal);
    expect(world.sent).toEqual([motion]);
    world.deviceStops('owner-1', motion, 'stop-1');
    expect(effects(r)).toEqual([]);
    expect(r.transport.snapshot().ledger[1]).not.toHaveProperty('effect');
  });

  it.each([
    ['settled', true],
    ['still running', false],
  ] as const)('refuses the receipt of a %s start after a revoke in either order of revoke and close, and the owner\'s own stop still reaches the device while the link is open', async (_name, settled) => {
    // Revoke first, with the host's unbinding lagging: the transport refuses on its own, and Dan's stop is not taken away.
    const lagging = windowsWorld();
    const a = await grant(lagging, 'grant-1', {}, {}, settled);
    a.r.transport.revoke();
    await a.stops.stop('owner-1', ownerStop, signal);
    expect(lagging.sent).toEqual([a.motion]);
    lagging.deviceStops('owner-1', a.motion, 'stop-1');
    expect(effects(a.r)).toEqual([]);
    expect(a.r.transport.snapshot().ledger[1]).not.toHaveProperty('receiptId');
    if (settled) expect(a.r.transport.snapshot().ledger[1]).not.toHaveProperty('effect');
    else expect(a.r.transport.snapshot().ledger[1]).toMatchObject({ effect: 'unconfirmed' });
    a.stops.close();
    expect(lagging.closes()).toBe(1);

    // Close first, then revoke: the binding refuses on its own, and the revoke changes nothing it had refused.
    const closed = windowsWorld();
    const b = await grant(closed, 'grant-1', {}, {}, settled);
    b.stops.close();
    b.r.transport.revoke();
    closed.deviceStops('owner-1', b.motion, 'stop-1');
    await expect(b.stops.stop('owner-1', ownerStop, signal)).rejects.toBeInstanceOf(ToolRefusal);
    expect(closed.sent).toEqual([]);
    expect(effects(b.r)).toEqual([]);
    expect(b.r.transport.snapshot().ledger[1]).not.toHaveProperty('receiptId');
    expect(closed.closes()).toBe(1);
  });

  it('sends a replaced grant\'s late receipt nowhere, and lets the replacement take only its own, with the same epoch and call id', async () => {
    const world = windowsWorld();
    const told: LiveEffectOutcome[] = [];
    const old = await grant(world, 'grant-1', {}, { onReport: (_report, outcome) => { told.push(outcome); } }, false);
    // The host replaces the grant: the old transport is revoked while its binding has not been closed yet.
    old.r.transport.revoke();
    const next = await grant(world, 'grant-3', {}, {}, false);
    expect(world.bindings).toEqual(['grant-1', 'grant-3']);
    expect(liveWorkOf(requestFor(next.r, 'c_start'))).toEqual({ liveGrantId: 'grant-3', epoch: 1, callId: 'c_start' });

    // Only the old link adopted the old motion, and its transport refuses the late receipt (the host is told so).
    world.deviceStops('owner-1', old.motion, 'stop-1');
    expect(told).toEqual(['not_stopped']);
    expect(effects(old.r)).toEqual([]);
    expect(effects(next.r)).toEqual([]);
    expect(next.r.transport.snapshot().ledger[1]).not.toHaveProperty('effect');

    // The replacement's own motion is confirmed once, on its own transport only.
    await next.stops.stop('owner-1', ownerStop, signal);
    world.deviceStops('owner-1', next.motion, 'stop-2');
    expect(effects(next.r)).toMatchObject([{ grantId: 'grant-3', epoch: 1, callId: 'c_start', receiptId: 'stop-2' }]);
    expect(effects(old.r)).toEqual([]);
    expect(world.sent).toEqual([next.motion]);
  });

  it('tells the host what the transport answered, and a host hook that throws changes nothing', async () => {
    const world = windowsWorld();
    const reports: Array<[LiveDeviceStoppedReport, LiveEffectOutcome]> = [];
    const hookErrors: unknown[] = [];
    const { r, motion } = await grant(world, 'grant-1', {}, {
      onReport: (report, outcome) => {
        reports.push([report, outcome]);
        throw new Error('hook failed');
      },
      onError: error => hookErrors.push(error),
    });
    world.deviceStops('owner-1', motion, 'stop-1');
    expect(reports).toEqual([[{ epoch: 1, callId: 'c_start', effect: 'device_stopped', receiptId: 'stop-1' }, 'recorded']]);
    expect(hookErrors).toHaveLength(1);
    expect(effects(r)).toMatchObject([{ callId: 'c_start', receiptId: 'stop-1' }]);
  });
});

// A lookup the host asks for itself (what Dan typed) has no delegation: it is listed and stopped by its own call id (W14).
const hostRun = (callId: string, controller = new AbortController()): VoiceToolRun => ({
  request: { tool: VOICE_TOOL_ASK_JARVIS, callId, turnId: 'turn-host', text: 'Only the red one.', messageId: 'message-host', sessionId: 'session-1', carPlay: false, typed: true },
  signal: controller.signal,
  isCurrent: () => true,
  dispatched: () => undefined,
});
const byName = (callId: string, requestId?: string, epoch = 1) => ({ type: 'jarvis.live.stop', target: { kind: 'retained_work', epoch, callId }, ...(requestId ? { requestId } : {}) });
// What a stop says of a host lookup: its own epoch and call id, never a delegation.
const lookupCall = (callId: string, effect: 'unconfirmed' | 'never_started', epoch = 1) => ({ epoch, callId, tool: 'ask_jarvis', effect });
const lookupReceipt = (calls: unknown[]) => ({ scope: 'work', workTouched: true, calls });
const rigReady = async (options: RigOptions = {}) => {
  const r = rig(options);
  await r.ready();
  return r;
};

describe('Foundry Live WebRTC transport broker: a lookup the host asks for (offline)', () => {
  it('says PI’s note once while a typed lookup runs, and none after its answer, a stop, "stop speaking", a sideband outage, a new session or hangup', async () => {
    const r = await rigReady();
    const link = r.live();
    const answered = r.transport.askJarvis(hostRun('typed_a'));
    await settle();
    r.note('typed_a', 'Checking your calendar.');
    expect(link.sent).toEqual([{ type: 'session.commentary.append', event_id: 'progress_1_1', delegation_id: null, content: 'Checking your calendar.' }]);
    r.finish('typed_a');
    await expect(answered).resolves.toMatchObject({ kind: 'output', output: { answer: 'done typed_a' } });
    r.note('typed_a', 'Still checking.');

    const quick = r.transport.askJarvis(hostRun('typed_quick'));
    await settle();
    r.finish('typed_quick');
    await quick;

    void r.transport.askJarvis(hostRun('typed_stop'));
    await settle();
    r.control(byName('typed_stop'));
    r.note('typed_stop', 'Checking.');
    r.finish('typed_stop');
    await settle();

    void r.transport.askJarvis(hostRun('typed_hush'));
    await settle();
    expect(r.control({ type: 'jarvis.live.stop', target: { kind: 'speech' } })).toMatchObject({ status: 'applied' });
    r.note('typed_hush', 'Checking.');
    r.finish('typed_hush');
    await settle();
    expect(link.types()).toEqual(['session.commentary.append']);

    // The lookup outlives the session it was asked in: its note is not said into the next one.
    void r.transport.askJarvis(hostRun('typed_long'));
    await settle();
    link.drop();
    r.note('typed_long', 'Checking.');
    expect(r.transport.snapshot().outbox).toBe(0);
    r.clock.advance(PROPOSED_LIVE_BOUNDS.reattachDelaysMs[0]!);
    await settle();
    expect(r.live().sent).toEqual([]);
    r.live().emit(sessionEnd('connection_lost'));
    await r.ready();
    r.note('typed_long', 'Checking.');
    expect(r.live().sent).toEqual([]);
    r.finish('typed_long');
    await settle();

    void r.transport.askJarvis(hostRun('typed_end'));
    await settle();
    const last = r.live();
    r.control({ type: 'jarvis.live.hangup' });
    r.note('typed_end', 'Checking.');
    expect(last.types()).toEqual(['session.close']);
  });

  it('a failure after Dan\'s stop is reported and never thrown at the host, while one that was not stopped still reaches it', async () => {
    const r = rig();
    await r.ready();
    const first = r.transport.askJarvis(hostRun('typed_a'));
    await settle();
    expect(r.control(byName('typed_a'))).toMatchObject({ status: 'applied', stoppedCallIds: ['typed_a'] });
    await expect(first).resolves.toEqual({ kind: 'abandoned' });

    r.fail('typed_a', new Error('late failure'));
    await settle();
    expect(r.errors).toEqual(['tool']);
    expect(r.transport.snapshot().lookups).toMatchObject([{ callId: 'typed_a', outcome: 'stopped' }]);

    const second = r.transport.askJarvis(hostRun('typed_b'));
    await settle();
    expect(r.executed).toEqual(['typed_a', 'typed_b']);
    r.fail('typed_b', new Error('plain failure'));
    await expect(second).rejects.toThrow('plain failure');
    // The host still gets its rejection; the device is told it failed, never that it was answered.
    expect(r.transport.snapshot().lookups).toMatchObject([{ outcome: 'stopped' }, { callId: 'typed_b', outcome: 'failed' }]);
    expect(r.deviceOf('jarvis.live.work.finished')).toMatchObject([{ callId: 'typed_a', outcome: 'stopped' }, { callId: 'typed_b', outcome: 'failed' }]);
  });

  it('a host cancel that throws is reported, and the stop still applies and ends the host\'s wait', async () => {
    const r = rig({ cancelFails: true });
    await r.ready();
    const asked = r.transport.askJarvis(hostRun('typed_a'));
    await settle();

    expect(r.control(byName('typed_a'))).toMatchObject({ status: 'applied', stoppedCallIds: ['typed_a'] });
    await expect(asked).resolves.toEqual({ kind: 'abandoned' });
    expect(r.stopped).toEqual(['typed_a:ask_jarvis']);
    expect(r.errors).toEqual(['tool']);
  });

  it('a name that both a host lookup and a provider call answer to stops neither', async () => {
    const r = rig();
    await r.ready();
    const asked = r.transport.askJarvis(hostRun('c_same'));
    await settle();
    r.watch('d_same', 'c_same');
    await settle();
    expect(r.transport.snapshot()).toMatchObject({ lookups: [{ callId: 'c_same', outcome: 'running' }], ledger: [{ callId: 'c_same', outcome: 'running' }] });

    expect(r.control(byName('c_same'))).toEqual({ status: 'rejected', reason: 'unknown_work' });
    expect(r.stopped).toEqual([]);
    expect(r.transport.snapshot()).toMatchObject({ lookups: [{ outcome: 'running' }], ledger: [{ outcome: 'running' }] });
    r.finish('c_same');
    await expect(asked).resolves.toMatchObject({ kind: 'output' });
  });

  it('a stop of one delegation, a delegation name or another epoch never reaches a host lookup; a stop of all work then stops the one that never started, without asking the host to cancel it', async () => {
    const r = await rigReady();
    r.watch('d_model', 'c_model');
    await settle();
    const asked = r.transport.askJarvis(hostRun('typed_a'));
    await settle();

    expect(r.control({ type: 'jarvis.live.stop', target: { kind: 'work', delegationId: 'd_model' } })).toMatchObject({ status: 'applied', stoppedCallIds: ['c_model'] });
    expect(r.stopped).toEqual(['c_model:ask_jarvis']);
    expect(r.transport.snapshot().lookups).toMatchObject([{ callId: 'typed_a', outcome: 'running' }]);
    // A lookup that was never listed under a delegation is not a delegation: that name reaches nothing.
    expect(r.control({ type: 'jarvis.live.stop', target: { kind: 'work', delegationId: 'typed_a' } })).toEqual({ status: 'rejected', reason: 'unknown_work' });
    expect(r.control(byName('typed_a', undefined, 7))).toEqual({ status: 'rejected', reason: 'unknown_work' });
    expect(r.control({ type: 'jarvis.live.stop', target: { kind: 'speech' } })).toMatchObject({ status: 'applied', stoppedCallIds: [] });
    expect(r.transport.snapshot().lookups).toMatchObject([{ callId: 'typed_a', outcome: 'running' }]);

    // It still waits behind the stopped delegation's executor on the one ask lane, so it never started: no host cancel, and it never will.
    expect(r.control({ type: 'jarvis.live.stop', target: { kind: 'all_work' } })).toEqual({ status: 'applied', stoppedCallIds: ['typed_a'], receipt: lookupReceipt([lookupCall('typed_a', 'never_started')]) });
    expect(r.stopped).toEqual(['c_model:ask_jarvis']);
    await expect(asked).resolves.toEqual({ kind: 'abandoned' });
    r.finish('c_model');
    await settle();
    expect(r.executed).toEqual(['c_model']);
    expect(r.deviceOf('jarvis.live.work.finished')).toMatchObject([{ callId: 'c_model', outcome: 'stopped' }, { callId: 'typed_a', outcome: 'stopped' }]);
    expect(r.transport.snapshot().lookups).toMatchObject([{ callId: 'typed_a', outcome: 'stopped', effect: 'never_started' }]);
  });

  it('a stop of all work stops a running lookup and the provider call queued behind it, each by its own executor, and sends the provider only its own call', async () => {
    const r = await rigReady();
    const asked = r.transport.askJarvis(hostRun('typed_a'));
    await settle();
    r.watch('d_model', 'c_model');
    await settle();
    expect(r.transport.snapshot()).toMatchObject({ lookups: [{ callId: 'typed_a', dispatched: true }], ledger: [{ callId: 'c_model', dispatched: false }] });
    const before = r.live().sent.length;

    expect(r.control({ type: 'jarvis.live.stop', target: { kind: 'all_work' } })).toEqual({
      status: 'applied',
      stoppedCallIds: ['c_model', 'typed_a'],
      receipt: { scope: 'work', workTouched: true, calls: [{ epoch: 1, callId: 'c_model', delegationId: 'd_model', tool: 'ask_jarvis', effect: 'never_started' }, lookupCall('typed_a', 'unconfirmed')] },
    });
    expect(r.stopped).toEqual(['typed_a:ask_jarvis']);
    await expect(asked).resolves.toEqual({ kind: 'abandoned' });
    await settle();
    // The provider hears about its own call once and never about the host's lookup.
    expect(r.live().sent.slice(before).map(frame => frame.item?.call_id)).toEqual(['c_model']);
    expect(JSON.stringify(r.live().sent)).not.toContain('typed_a');
    expect(r.deviceOf('jarvis.live.work.finished')).toEqual([
      expect.objectContaining({ callId: 'c_model', delegationId: 'd_model', outcome: 'stopped' }),
      { type: 'jarvis.live.work.finished', jarvisSessionId: 'js-1', grantId: 'grant-1', epoch: 1, callId: 'typed_a', outcome: 'stopped' },
    ]);
  });

  it('a stop of all work from a later session also stops a lookup of the lost one and the work kept past it, each under its own epoch', async () => {
    const r = await rigReady();
    const asked = r.transport.askJarvis(hostRun('typed_a'));
    await settle();
    r.watch('d_ask1', 'c_ask1');
    await settle();
    r.live().emit({ type: 'session.closed', reason: 'connection_lost', usage: {} });
    expect(r.ended()).toMatchObject({ retainedCallIds: ['c_ask1'] });
    await r.ready();
    r.watch('d_ctrl', 'c_ctrl', VOICE_TOOL_CONTROL_WINDOWS);
    await settle();
    expect(r.transport.snapshot().lookups).toMatchObject([{ epoch: 1, callId: 'typed_a', outcome: 'running' }]);

    expect(r.control({ type: 'jarvis.live.stop', target: { kind: 'all_work' } })).toEqual({
      status: 'applied',
      stoppedCallIds: ['c_ctrl', 'c_ask1', 'typed_a'],
      receipt: {
        scope: 'work',
        workTouched: true,
        calls: [
          { epoch: 2, callId: 'c_ctrl', delegationId: 'd_ctrl', tool: 'control_windows', effect: 'unconfirmed' },
          { epoch: 1, callId: 'c_ask1', delegationId: 'd_ask1', tool: 'ask_jarvis', effect: 'never_started' },
          lookupCall('typed_a', 'unconfirmed'),
        ],
      },
    });
    expect(r.stopped).toEqual(['c_ctrl:control_windows', 'typed_a:ask_jarvis']);
    await expect(asked).resolves.toEqual({ kind: 'abandoned' });
    expect(r.deviceOf('jarvis.live.work.finished')).toMatchObject([
      { epoch: 2, callId: 'c_ctrl', outcome: 'stopped' },
      { epoch: 1, callId: 'c_ask1', outcome: 'stopped' },
      { epoch: 1, callId: 'typed_a', outcome: 'stopped' },
    ]);
    expect(r.control({ type: 'jarvis.live.stop', target: { kind: 'all_work' } })).toEqual({ status: 'nothing_running' });
  });

  it('a lookup that answered by itself just before the stop is not claimed, while one whose result is still unread is stopped and its result withheld', async () => {
    const r = await rigReady();
    const first = r.transport.askJarvis(hostRun('typed_a'));
    const second = r.transport.askJarvis(hostRun('typed_b'));
    await settle();
    r.finish('typed_a');
    await settle();
    await expect(first).resolves.toMatchObject({ kind: 'output' });

    // typed_b has its result, but nothing has taken it yet: the stop came first, and a stop of the finished one adds nothing to it.
    r.finish('typed_b');
    expect(r.control({ type: 'jarvis.live.stop', target: { kind: 'all_work' } })).toEqual({ status: 'applied', stoppedCallIds: ['typed_b'], receipt: lookupReceipt([lookupCall('typed_b', 'unconfirmed')]) });
    await expect(second).resolves.toEqual({ kind: 'abandoned' });
    expect(r.stopped).toEqual(['typed_b:ask_jarvis']);
    expect(r.transport.snapshot().lookups).toMatchObject([{ callId: 'typed_a', outcome: 'answered' }, { callId: 'typed_b', outcome: 'stopped', lateResultWithheld: true }]);
    expect(r.deviceOf('jarvis.live.work.finished')).toMatchObject([{ callId: 'typed_a', outcome: 'answered' }, { callId: 'typed_b', outcome: 'stopped' }]);
    expect(r.control({ type: 'jarvis.live.stop', target: { kind: 'all_work' } })).toEqual({ status: 'nothing_running' });
  });

  it('a lookup and a provider call that share a call id are both stopped by all work, each by its own executor, and the device hears of each', async () => {
    const r = await rigReady();
    const asked = r.transport.askJarvis(hostRun('c_same'));
    await settle();
    r.watch('d_same', 'c_same');
    await settle();
    expect(r.control(byName('c_same'))).toEqual({ status: 'rejected', reason: 'unknown_work' });

    // The id is listed once, but each of the two keeps its own record: the queued provider call never started, the lookup did.
    expect(r.control({ type: 'jarvis.live.stop', target: { kind: 'all_work' } })).toEqual({
      status: 'applied',
      stoppedCallIds: ['c_same'],
      receipt: { scope: 'work', workTouched: true, calls: [{ epoch: 1, callId: 'c_same', delegationId: 'd_same', tool: 'ask_jarvis', effect: 'never_started' }, lookupCall('c_same', 'unconfirmed')] },
    });
    expect(r.stopped).toEqual(['c_same:ask_jarvis']);
    await expect(asked).resolves.toEqual({ kind: 'abandoned' });
    expect(r.deviceOf('jarvis.live.work.finished')).toMatchObject([{ callId: 'c_same', delegationId: 'd_same', outcome: 'stopped' }, { callId: 'c_same', outcome: 'stopped' }]);
    expect(r.deviceOf('jarvis.live.work.finished')[1]).not.toHaveProperty('delegationId');
    expect(r.transport.snapshot()).toMatchObject({ lookups: [{ outcome: 'stopped', effect: 'unconfirmed' }], ledger: [{ outcome: 'stopped', effect: 'never_started' }] });
  });

  it('keeps a device receipt on a motion next to a lookup that is only unconfirmed, in the one stop of all work', async () => {
    const stamp = (call: LiveGrantedToolCall) => (call.tool === VOICE_TOOL_CONTROL_WINDOWS ? { liveGrantId: call.grantId, epoch: call.epoch, callId: call.identity.callId } : undefined);
    const r = rig({ origin: 'windows', stamp });
    await r.ready();
    r.watch('d_start', 'c_start', VOICE_TOOL_CONTROL_WINDOWS);
    const asked = r.transport.askJarvis(hostRun('typed_a'));
    await settle();
    expect(r.transport.reportEffect({ epoch: 1, callId: 'c_start', effect: 'device_stopped', receiptId: 'stop-1' })).toBe('recorded');

    expect(r.control({ type: 'jarvis.live.stop', target: { kind: 'all_work' } })).toEqual({
      status: 'applied',
      stoppedCallIds: ['c_start', 'typed_a'],
      receipt: {
        scope: 'work',
        workTouched: true,
        calls: [{ epoch: 1, callId: 'c_start', delegationId: 'd_start', tool: 'control_windows', effect: 'device_stopped' }, lookupCall('typed_a', 'unconfirmed')],
      },
    });
    await expect(asked).resolves.toEqual({ kind: 'abandoned' });
    expect(r.deviceOf('jarvis.live.work.effect')).toHaveLength(1);
  });

  it('a repeated stop of all work is the recorded answer, and neither cancels nor announces a lookup twice', async () => {
    const r = await rigReady();
    const asked = r.transport.askJarvis(hostRun('typed_a'));
    await settle();

    const first = r.stop({ kind: 'all_work' }, { requestId: 'req-1' });
    expect(first).toMatchObject({ status: 'applied', stoppedCallIds: ['typed_a'] });
    expect(r.stop({ kind: 'all_work' }, { requestId: 'req-1' })).toEqual({ ...(first as object), duplicate: true });
    expect(r.stop({ kind: 'all_work' }, { requestId: 'req-2' })).toEqual({ status: 'nothing_running' });
    await expect(asked).resolves.toEqual({ kind: 'abandoned' });
    expect(r.stopped).toEqual(['typed_a:ask_jarvis']);
    expect(r.deviceOf('jarvis.live.work.finished')).toHaveLength(1);
  });
});

/*
 * How a lookup the host asked for ends, as the device is told in `work.finished`. Only a successful result is `answered`; a thrown or
 * `ok: false` one and a timeout are `failed` (the typed reply keeps its own single `reply.unavailable` for the timeout, pinned in
 * live-typed-outbound), a cancelled or superseded one is `session_ended`, and Dan's stop wins every race. A PROVIDER call differs on
 * purpose: its output goes back to the model as a recovery signal, so it is `answered` there whatever `ok` says.
 */
const failedOutput = { ok: false, outcome: 'failed', answer: 'Sorry, that did not work.' };
const finishedOf = (r: ReturnType<typeof rig>, callId = 'typed_a') => r.deviceOf('jarvis.live.work.finished').filter(frame => frame.callId === callId);
const lookupOf = (r: ReturnType<typeof rig>, callId = 'typed_a') => r.transport.snapshot().lookups.find(entry => entry.callId === callId);

describe('Foundry Live WebRTC transport broker: how a lookup the host asks for ends (offline)', () => {
  it.each([
    ['a successful answer', { ok: true, answer: 'Red it is.' }, 'answered'],
    ['a successful result with no text', { ok: true, answer: '' }, 'answered'],
    ['a failed result', failedOutput, 'failed'],
    ['a timeout', { ok: false, outcome: 'timeout', answer: 'Sorry, that did not work.' }, 'failed'],
    ['a refusal that names no outcome', { ok: false, status: 'refused_ambiguous' }, 'failed'],
    ['a result with no ok, whatever its copy says', { answer: 'Done.' }, 'failed'],
    ['an ok that is the text "true"', { ok: 'true', answer: 'Done.' }, 'failed'],
    ['a cancelled result', { ok: false, outcome: 'cancelled' }, 'session_ended'],
    ['a superseded result', { ok: false, outcome: 'superseded' }, 'session_ended'],
  ] as const)('%s ends as %s for the device, once, and the host still gets the result untouched', async (_name, output, outcome) => {
    const r = await rigReady();
    const asked = r.transport.askJarvis(hostRun('typed_a'));
    await settle();
    r.finish('typed_a', { output });

    await expect(asked).resolves.toMatchObject({ kind: 'output', output });
    expect(finishedOf(r)).toEqual([{ type: 'jarvis.live.work.finished', jarvisSessionId: 'js-1', grantId: 'grant-1', epoch: 1, callId: 'typed_a', outcome }]);
    expect(lookupOf(r)).toMatchObject({ outcome, lateResultWithheld: false });
    // Only a failure says what it may have done first: it was dispatched, so that is unconfirmed, never "nothing happened".
    if (outcome === 'failed') expect(lookupOf(r)).toMatchObject({ effect: 'unconfirmed' });
    else expect(lookupOf(r)).not.toHaveProperty('effect');
    expect(r.errors).toEqual([]);
  });

  it('a visual that is the whole answer is an answer whatever `ok` says, and a result that carries no output is the end of the session', async () => {
    const r = await rigReady();
    const visual = r.transport.askJarvis(hostRun('typed_a'));
    const bare = r.transport.askJarvis(hostRun('typed_c'));
    const nothing = r.transport.askJarvis(hostRun('typed_b'));
    await settle();
    r.finish('typed_a', { output: { ok: true, visual: 'shown' }, visualAnswer: true });
    await expect(visual).resolves.toMatchObject({ kind: 'output', visualAnswer: true });
    await settle();
    r.finish('typed_c', { output: { visual: 'shown' }, visualAnswer: true });
    await expect(bare).resolves.toMatchObject({ kind: 'output', visualAnswer: true });
    await settle();
    r.finish('typed_b', 'abandoned');
    await expect(nothing).resolves.toEqual({ kind: 'abandoned' });
    expect(r.deviceOf('jarvis.live.work.finished')).toMatchObject([
      { callId: 'typed_a', outcome: 'answered' }, { callId: 'typed_c', outcome: 'answered' }, { callId: 'typed_b', outcome: 'session_ended' },
    ]);
  });

  it('an executor that rejects is a failure for the host and the device, never an answer, and the lane goes on', async () => {
    const r = await rigReady();
    const asked = r.transport.askJarvis(hostRun('typed_a'));
    const rejected = expect(asked).rejects.toThrow('the executor broke');
    const next = r.transport.askJarvis(hostRun('typed_b'));
    await settle();
    r.fail('typed_a', new Error('the executor broke'));
    await rejected;

    expect(finishedOf(r)).toMatchObject([{ outcome: 'failed' }]);
    expect(lookupOf(r)).toMatchObject({ outcome: 'failed', dispatched: true, effect: 'unconfirmed' });
    expect(r.errors).toEqual([]);
    await settle();
    expect(r.executed).toEqual(['typed_a', 'typed_b']);
    r.finish('typed_b');
    await expect(next).resolves.toMatchObject({ kind: 'output' });
    expect(finishedOf(r, 'typed_b')).toMatchObject([{ outcome: 'answered' }]);
  });

  it('a failure that never dispatched says so, and one that reports an uncertain effect never says nothing happened', async () => {
    const refused = await rigReady({ dispatches: false });
    const first = refused.transport.askJarvis(hostRun('typed_a'));
    const second = refused.transport.askJarvis(hostRun('typed_b'));
    const third = refused.transport.askJarvis(hostRun('typed_c'));
    const thrown = expect(third).rejects.toThrow('refused');
    await settle();
    refused.finish('typed_a', { output: { ok: false, status: 'refused_ambiguous' } });
    await first;
    await settle();
    refused.finish('typed_b', { output: { ok: false, outcome: 'failed', uncertainEffect: true, doNotRetry: true } });
    await second;
    await settle();
    refused.fail('typed_c', new Error('refused'));
    await thrown;

    expect(refused.transport.snapshot().lookups).toMatchObject([
      { callId: 'typed_a', outcome: 'failed', dispatched: false, effect: 'never_started' },
      { callId: 'typed_b', outcome: 'failed', dispatched: false, effect: 'unconfirmed' },
      { callId: 'typed_c', outcome: 'failed', dispatched: false, effect: 'never_started' },
    ]);
  });

  it('Dan\'s stop wins a failure, whether it comes as a result or a rejection, even in the same tick: one frame, "stopped", and an unconfirmed effect', async () => {
    const r = await rigReady();
    const output = r.transport.askJarvis(hostRun('typed_a'));
    const thrown = r.transport.askJarvis(hostRun('typed_b'));
    await settle();

    // The failed result has already been produced but nothing has taken it yet: the stop came first.
    r.finish('typed_a', { output: failedOutput });
    expect(r.control(byName('typed_a'))).toMatchObject({ status: 'applied', stoppedCallIds: ['typed_a'] });
    await expect(output).resolves.toEqual({ kind: 'abandoned' });
    await settle();
    // typed_b is only running now that typed_a has left the lane. A rejection after the stop is reported, never thrown at the host.
    r.fail('typed_b', new Error('late failure'));
    expect(r.control(byName('typed_b'))).toMatchObject({ status: 'applied', stoppedCallIds: ['typed_b'] });
    await expect(thrown).resolves.toEqual({ kind: 'abandoned' });
    await settle();

    expect(r.deviceOf('jarvis.live.work.finished')).toMatchObject([{ callId: 'typed_a', outcome: 'stopped' }, { callId: 'typed_b', outcome: 'stopped' }]);
    expect(r.deviceOf('jarvis.live.work.finished')).toHaveLength(2);
    expect(r.transport.snapshot().lookups).toMatchObject([
      { callId: 'typed_a', outcome: 'stopped', lateResultWithheld: true, effect: 'unconfirmed' },
      { callId: 'typed_b', outcome: 'stopped', effect: 'unconfirmed' },
    ]);
    expect(r.errors).toEqual(['tool']);
  });

  it('a failure that arrives after Dan\'s stop is withheld and never announced again, and a duplicate stop adds nothing', async () => {
    const r = await rigReady();
    const asked = r.transport.askJarvis(hostRun('typed_a'));
    await settle();
    const first = r.stop({ kind: 'all_work' }, { requestId: 'req-1' });
    await expect(asked).resolves.toEqual({ kind: 'abandoned' });

    r.finish('typed_a', { output: failedOutput });
    await settle();
    expect(r.stop({ kind: 'all_work' }, { requestId: 'req-1' })).toEqual({ ...(first as object), duplicate: true });
    expect(finishedOf(r)).toMatchObject([{ outcome: 'stopped' }]);
    expect(finishedOf(r)).toHaveLength(1);
    expect(lookupOf(r)).toMatchObject({ outcome: 'stopped', lateResultWithheld: true, effect: 'unconfirmed' });
    expect(r.stopped).toEqual(['typed_a:ask_jarvis']);
  });

  it('a failure that only arrives after the host\'s own signal ended the lookup is the end of the session, not a failure', async () => {
    const r = await rigReady();
    const controller = new AbortController();
    const rejecting = r.transport.askJarvis(hostRun('typed_a', controller));
    const failing = r.transport.askJarvis(hostRun('typed_b', new AbortController()));
    const rejected = expect(rejecting).rejects.toThrow('aborted');
    await settle();
    controller.abort();
    r.fail('typed_a', new Error('aborted'));
    await rejected;
    await settle();

    // A failure nothing aborted is still a failure.
    r.finish('typed_b', { output: failedOutput });
    await failing;
    expect(finishedOf(r)).toMatchObject([{ outcome: 'session_ended' }]);
    expect(finishedOf(r, 'typed_b')).toMatchObject([{ outcome: 'failed' }]);

    const aborted = new AbortController();
    const late = r.transport.askJarvis(hostRun('typed_c', aborted));
    await settle();
    aborted.abort();
    r.finish('typed_c', { output: failedOutput });
    await late;
    expect(finishedOf(r, 'typed_c')).toMatchObject([{ outcome: 'session_ended' }]);
  });

  it('a provider call with the same failed output is deliberately still answered: the model gets it to recover and answers Dan itself', async () => {
    const r = await rigReady();
    r.watch('d_model', 'c_model');
    await settle();
    const asked = r.transport.askJarvis(hostRun('typed_a'));
    await settle();
    r.finish('c_model', { output: { ok: false, status: 'interrupted_after_dispatch', uncertainEffect: true } });
    await settle();
    r.finish('typed_a', { output: { ok: false, status: 'interrupted_after_dispatch', uncertainEffect: true } });
    await asked;
    await settle();

    const handed = r.live().sent.find(frame => frame.item?.call_id === 'c_model');
    expect(JSON.parse(String(handed?.item?.output))).toMatchObject({ ok: false, status: 'interrupted_after_dispatch', uncertainEffect: true });
    expect(r.transport.snapshot().ledger).toMatchObject([{ callId: 'c_model', outcome: 'answered' }]);
    expect(r.deviceOf('jarvis.live.work.finished').filter(frame => frame.callId === 'c_model')).toMatchObject([{ outcome: 'answered' }]);
    // The same output as a typed lookup has no model to recover it: it is the lookup's whole result, so it failed.
    expect(finishedOf(r)).toMatchObject([{ outcome: 'failed' }]);
  });
});

describe('A standing visual condition follows the real transport\'s lifecycle (offline)', () => {
  const words = 'Scroll down until you reach Pricing, then stop.';
  const motion = { workspaceSessionId: 'ws-1', tabId: 'tab-1', motionId: 'm1' };
  const pricing = 'Pricing is on screen.';
  type Answers = Record<string, Promise<'met' | 'not_met'>>;

  /** The real transport and its real record of what Dan shares; the judge and the reactions are stand-ins, so nothing reaches a model or a device. */
  function standing(answers: Answers = {}) {
    const signals: AbortSignal[] = [];
    const stopScroll = vi.fn<(watch: unknown, signal: AbortSignal) => Promise<{ readonly status: 'not_stopped'; readonly reason: 'revoked' }>>(async () => ({ status: 'not_stopped', reason: 'revoked' }));
    const respond = vi.fn(async () => ({ delivered: true }));
    const conditions = createVisualConditions({
      judge: { judge: async ({ observation }, signal) => { signals.push(signal); return (await answers[observation]) ?? (observation === pricing ? 'met' : 'not_met'); } },
      reactions: { stopScroll, respond },
      isSharing: source => r.transport.snapshot().sharing.includes(source),
    });
    const r = rig({ onLifecycle: event => conditions.lifecycle(event) });
    const epoch = () => r.transport.snapshot().epoch!;
    const arm = (source: LiveShareSource, turnId: string) => {
      const registration = conditions.register({ source, epoch: epoch(), turnId, words, action: source === 'screen' ? { kind: 'stop_scroll', motion } : { kind: 'respond' } });
      if (registration.status !== 'armed') throw new Error(`not armed: ${registration.reason}`);
      return registration.watch;
    };
    let calls = 0;
    const report = (watch: { id: string; source: LiveShareSource; epoch: number }, text = pricing) =>
      ({ watchId: watch.id, source: watch.source, epoch: watch.epoch, callId: `call-${++calls}`, text });
    const register = (source: LiveShareSource, at = epoch()) =>
      conditions.register({ source, epoch: at, turnId: 'late', words, action: source === 'screen' ? { kind: 'stop_scroll', motion } : { kind: 'respond' } });
    return { r, conditions, stopScroll, respond, signals, arm, report, register, epoch };
  }

  it('ends with Dan\'s stop of the share or the server\'s revoke, and what he shares again is a new request, never the old one', async () => {
    const { r, conditions, stopScroll, arm, report, register } = standing();
    await r.transport.connect({ sdp: AUDIO_VIDEO, share: 'screen' });
    const first = arm('screen', 'turn-1');
    expect(await conditions.observe(report(first, 'A hero banner.'))).toEqual({ status: 'waiting', verdict: 'not_met' });

    r.control({ type: 'jarvis.live.share', source: 'screen', state: 'stopped' });
    expect(conditions.active()).toEqual([]);
    expect(await conditions.observe(report(first))).toEqual({ status: 'ignored', reason: 'not_sharing' });
    expect(register('screen')).toEqual({ status: 'refused', reason: 'not_sharing' });
    expect(stopScroll).not.toHaveBeenCalled();

    // Dan resumes the share in the same call and asks again: the new watch works, and is the only one.
    r.control({ type: 'jarvis.live.share', source: 'screen', state: 'started' });
    const second = arm('screen', 'turn-2');
    expect(second.id).not.toBe(first.id);
    r.transport.revokeShare('screen', 'dan_stopped_sharing');
    expect(conditions.active()).toEqual([]);
    expect(await conditions.observe(report(second))).toEqual({ status: 'ignored', reason: 'not_sharing' });
    expect(register('screen')).toEqual({ status: 'refused', reason: 'not_sharing' });
    expect(stopScroll).not.toHaveBeenCalled();

    // A new offer that declares the share again is a new consent, and a request on it reaches the stop path.
    await r.transport.connect({ sdp: AUDIO_VIDEO, share: 'screen' });
    const third = arm('screen', 'turn-3');
    expect(await conditions.observe(report(third))).toMatchObject({ status: 'met', reaction: { action: 'stop_scroll', stop: { reason: 'revoked' } } });
    expect(stopScroll).toHaveBeenCalledTimes(1);
  });

  it('ends one source and not the other: stopping the screen leaves a camera watch on the same epoch waiting', async () => {
    const { r, conditions, respond, arm, report } = standing();
    await r.transport.connect({ sdp: AUDIO_VIDEO, share: 'camera' });
    const camera = arm('camera', 'turn-1');
    r.control({ type: 'jarvis.live.share', source: 'screen', state: 'stopped' });
    r.transport.revokeShare('screen');
    expect(conditions.active()).toEqual([camera]);
    expect(await conditions.observe(report(camera))).toMatchObject({ status: 'met', reaction: { action: 'respond', delivered: true } });
    expect(respond).toHaveBeenCalledTimes(1);
  });

  it('follows a switch of the one video sender: the source it leaves ends with its in-flight judgment, and a request for the source it returns to is new', async () => {
    let release!: (verdict: 'met' | 'not_met') => void;
    const slow = new Promise<'met' | 'not_met'>(resolve => { release = resolve; });
    const { r, conditions, stopScroll, respond, signals, arm, report, register } = standing({ slow });
    const share = (source: LiveShareSource, state: 'started' | 'stopped') => r.control({ type: 'jarvis.live.share', source, state });
    const shareEvents = () => r.lifecycle.flatMap(event => (event.kind === 'share' ? [`${event.source}:${event.state}`] : []));
    await r.transport.connect({ sdp: AUDIO_VIDEO, share: 'screen', reserveVideo: true });
    const screen = arm('screen', 'turn-1');
    const pending = conditions.observe(report(screen, 'slow'));
    await settle();
    expect(signals).toHaveLength(1);

    // The camera takes the sender: the screen was stopped first, so its request, its judgment and a late "met" all end with it.
    share('camera', 'started');
    expect(shareEvents()).toEqual(['screen:started', 'screen:stopped', 'camera:started']);
    expect(signals[0]!.aborted).toBe(true);
    release('met');
    expect(await pending).toEqual({ status: 'dropped', reason: 'share_ended' });
    expect(conditions.active()).toEqual([]);
    expect(await conditions.observe(report(screen))).toEqual({ status: 'ignored', reason: 'not_sharing' });
    expect(register('screen')).toEqual({ status: 'refused', reason: 'not_sharing' });
    expect(r.transport.snapshot().epoch).toBe(screen.epoch);

    // A camera request is its own, and the screen it replaced is no longer anything it can be asked about.
    const camera = arm('camera', 'turn-2');
    expect(conditions.active()).toEqual([camera]);
    share('screen', 'started');
    expect(conditions.active()).toEqual([]);
    expect(await conditions.observe(report(camera))).toEqual({ status: 'ignored', reason: 'not_sharing' });

    // The screen is back, but the old request is not: its id reaches no judge, and only a new request can stop a scroll.
    const again = arm('screen', 'turn-3');
    expect(again.id).not.toBe(screen.id);
    expect(await conditions.observe(report(screen))).toEqual({ status: 'noted', why: 'other_watch' });
    expect(signals).toHaveLength(1);
    expect(await conditions.observe(report(again))).toMatchObject({ status: 'met', reaction: { action: 'stop_scroll' } });
    expect(await conditions.observe(report(again))).toEqual({ status: 'noted', why: 'no_watch' });
    expect(stopScroll).toHaveBeenCalledTimes(1);
    expect(respond).not.toHaveBeenCalled();
  });

  it('tells a stop that is already on its way that its share is gone, once, and a report of that scene afterwards sends nothing', async () => {
    const { r, conditions, stopScroll, arm, report } = standing();
    let seen: AbortSignal | undefined;
    stopScroll.mockImplementationOnce(async (_watch, signal) => {
      seen = signal;
      await new Promise<void>(resolve => { signal.addEventListener('abort', () => resolve(), { once: true }); });
      return { status: 'not_stopped', reason: 'revoked' } as const;
    });
    await r.transport.connect({ sdp: AUDIO_VIDEO, share: 'screen', reserveVideo: true });
    const screen = arm('screen', 'turn-1');
    const met = conditions.observe(report(screen));
    await settle();
    expect(stopScroll).toHaveBeenCalledTimes(1);
    expect(seen!.aborted).toBe(false);

    r.control({ type: 'jarvis.live.share', source: 'camera', state: 'started' });
    expect(seen!.aborted).toBe(true);
    expect(await met).toMatchObject({ status: 'met', reaction: { action: 'stop_scroll', stop: { status: 'not_stopped', reason: 'revoked' } } });
    expect(await conditions.observe(report(screen))).toEqual({ status: 'ignored', reason: 'not_sharing' });
    expect(stopScroll).toHaveBeenCalledTimes(1);
  });

  it('ends when a new offer replaces the call: the old epoch\'s watch, its in-flight judgment and any late registration on it, but not a request on the new epoch', async () => {
    let release!: (verdict: 'met' | 'not_met') => void;
    const slow = new Promise<'met' | 'not_met'>(resolve => { release = resolve; });
    const { r, conditions, stopScroll, signals, arm, report, register } = standing({ slow });
    await r.transport.connect({ sdp: AUDIO_VIDEO, share: 'screen' });
    const old = arm('screen', 'turn-1');
    const oldEpoch = old.epoch;
    const pending = conditions.observe(report(old, 'slow'));
    await settle();
    expect(signals).toHaveLength(1);

    await r.transport.connect({ sdp: AUDIO_VIDEO, share: 'camera' });
    expect(r.lifecycle.filter(event => event.kind === 'ended')).toMatchObject([{ epoch: oldEpoch, reason: 'replaced' }]);
    expect(signals[0]!.aborted).toBe(true);
    release('met');
    expect(await pending).toEqual({ status: 'dropped', reason: 'epoch_ended' });
    expect(conditions.active()).toEqual([]);
    expect(stopScroll).not.toHaveBeenCalled();

    // The old epoch cannot be armed again, the screen is no longer shared on the new one, and the camera request there is accepted.
    expect(register('screen', oldEpoch)).toEqual({ status: 'refused', reason: 'stale_epoch' });
    expect(register('screen')).toEqual({ status: 'refused', reason: 'not_sharing' });
    const camera = arm('camera', 'turn-2');
    expect(camera.epoch).toBe(oldEpoch + 1);
    expect(conditions.active()).toEqual([camera]);
  });

  it.each([
    ['Dan hangs up', (r: ReturnType<typeof rig>) => r.control({ type: 'jarvis.live.hangup' }), 'hangup'],
    ['the host closes the transport', (r: ReturnType<typeof rig>) => r.transport.close(), 'transport_closed'],
    ['the grant is revoked', (r: ReturnType<typeof rig>) => r.transport.revoke(), 'revoked'],
  ] as const)('ends when %s: the watch and its in-flight judgment end, a late registration is refused, and the host closing the component refuses the rest', async (_name, endCall, reason) => {
    let release!: (verdict: 'met' | 'not_met') => void;
    const slow = new Promise<'met' | 'not_met'>(resolve => { release = resolve; });
    const { r, conditions, stopScroll, signals, arm, report, register } = standing({ slow });
    await r.transport.connect({ sdp: AUDIO_VIDEO, share: 'screen' });
    const watch = arm('screen', 'turn-1');
    const pending = conditions.observe(report(watch, 'slow'));
    await settle();
    expect(signals).toHaveLength(1);

    endCall(r);
    await settle();
    expect(r.ended()).toMatchObject({ epoch: watch.epoch, reason });
    expect(signals[0]!.aborted).toBe(true);
    release('met');
    expect(await pending).toEqual({ status: 'dropped', reason: 'epoch_ended' });
    expect(conditions.active()).toEqual([]);
    expect(register('screen', watch.epoch)).toEqual({ status: 'refused', reason: 'stale_epoch' });
    expect(stopScroll).not.toHaveBeenCalled();

    expect(conditions.end()).toBe(0);
    expect(register('screen', watch.epoch + 1)).toEqual({ status: 'refused', reason: 'closed' });
  });
});

describe('The shared-view tools over the real transport and the real provider event path (offline)', () => {
  const motion: StopMotion = { workspaceSessionId: 'ws-1', tabId: 'tab-1', motionId: 'm1' };
  const pricing = 'The Pricing heading is at the top of the page.';
  const call = (delegationId: string, callId: string, name: string, args: Record<string, unknown>) => ({
    type: 'response.event',
    delegation_id: delegationId,
    event: { type: 'response.output_item.done', item: { type: 'function_call', call_id: callId, name, arguments: JSON.stringify(args) } },
  });

  /**
   * The real transport, adapter and shared view. The stand-ins are the model's judgment of a report, the Windows app's stop and what is
   * on the screen; the model that would call `report_observation` is the test itself, so whether it can see video is NOT proven here.
   */
  function shared(options: RigOptions = {}) {
    const asked: string[] = [];
    const classifier: ReflexClassifier = {
      classify: async (text, targets): Promise<ReflexClassification> => {
        asked.push(text);
        const met = (text.split('\n').find(line => line.startsWith('Jarvis\'s view')) ?? '').includes('Pricing heading is at the top');
        return { addressed: met, intent: 'other', confidence: met ? 0.96 : 0.2, needsConfirmation: false, ...(met ? { target: targets[0]! } : {}) } as ReflexClassification;
      },
    };
    const stopScroll = vi.fn(async (watch: { action: { motion: StopMotion } }): Promise<TurnScrollStopResult> => ({
      status: 'stopped',
      outcome: { stopped: true, wholeRequest: false, reply: 'Stopped scrolling.', note: 'confirmed', tabId: watch.action.motion.tabId, motion: watch.action.motion, stopId: 'stop-1' },
    }));
    let ids = 0;
    const view = createLiveSharedView({
      request: {} as FastifyRequest,
      origin: () => ({ app: 'windows' }) as unknown as WindowsTurnOrigin,
      sharing: source => r.transport.snapshot().sharing.includes(source),
      classifier: () => classifier,
      judgeTool: () => ({ name: 'browser_do' }) as unknown as RegisteredTool,
      currentScroll: () => motion,
      stopScroll,
      newId: () => `w${++ids}`,
    });
    const r = rig({ video: ['screen', 'camera'], turnOf: () => 'turn-pricing', ...options, sideTools: epoch => view.sideTools(epoch), onLifecycle: event => view.lifecycle(event) });
    let sequence = 0;
    /** One delegation carrying one call, as the provider delivers it: created, the call, then the response completes. */
    const say = async (name: string, args: Record<string, unknown>) => {
      sequence += 1;
      const callId = `c_${sequence}`;
      r.feed(created(`d_${sequence}`, `resp_${sequence}`), call(`d_${sequence}`, callId, name, args), completed(`d_${sequence}`));
      for (let i = 0; i < 6; i += 1) await settle();
      return callId;
    };
    const outputs = () => r.live().sent.filter(frame => frame.item?.type === 'function_call_output').map(frame => ({ callId: frame.item.call_id as string, ...(JSON.parse(frame.item.output) as Record<string, unknown>) }));
    const answerOf = (callId: string) => outputs().find(output => output.callId === callId);
    return { r, view, asked, stopScroll, say, outputs, answerOf };
  }

  it('answers an observation nobody asked for on the sideband, with a continuation and no speech turn, no executor call and no request', async () => {
    const { r, say, answerOf, view, asked, stopScroll } = shared();
    await r.transport.connect({ sdp: AUDIO_VIDEO, share: 'screen' });
    const sentBefore = r.live().sent.length;

    const id = await say(LIVE_TOOL_REPORT_OBSERVATION, { source: 'screen', observation: 'A checkout form has appeared and the page shows an error banner.' });

    expect(answerOf(id)).toMatchObject({ ok: true, status: 'noted' });
    // The answer and one response.create: the model keeps talking without Dan saying anything new.
    expect(r.live().sent.slice(sentBefore).map(frame => frame.type)).toEqual(['response.item.create', 'response.create']);
    expect(r.executed).toEqual([]);
    expect(r.granted).toEqual([]);
    expect(r.deviceOf('jarvis.live.work.started')).toEqual([]);
    expect(view.conditions.active()).toEqual([]);
    expect(asked).toEqual([]);
    expect(stopScroll).not.toHaveBeenCalled();
  });

  it('registers Dan\'s own words once, then stops that scroll exactly once when a later report shows Pricing: no duplicate, no stale event', async () => {
    const { r, say, answerOf, view, asked, stopScroll } = shared();
    await r.transport.connect({ sdp: AUDIO_VIDEO, share: 'screen' });

    const registered = await say(LIVE_TOOL_WATCH_FOR_CHANGE, { source: 'screen', then: 'stop_scroll' });
    const armed = answerOf(registered) as { status: string; watch_id: string };
    // Registering is announced to the device as brief work under its own tool name, a join the clients must tolerate.
    expect(r.toDevice.map(frame => [frame.type, frame.tool])).toEqual([['jarvis.live.work.started', LIVE_TOOL_WATCH_FOR_CHANGE], ['jarvis.live.work.finished', undefined]]);
    expect(armed).toMatchObject({ ok: true, status: 'armed' });
    expect(view.conditions.active()).toHaveLength(1);
    // The request is Dan's own words from the transport's resolver, never the model's arguments.
    expect(r.granted.map(granted => granted.identity.callId)).toEqual([registered]);
    expect(stopScroll).not.toHaveBeenCalled();

    expect(answerOf(await say(LIVE_TOOL_REPORT_OBSERVATION, { source: 'screen', observation: 'The feature list is on screen.', watch_id: armed.watch_id }))).toMatchObject({ status: 'condition_not_met' });
    expect(stopScroll).not.toHaveBeenCalled();
    expect(answerOf(await say(LIVE_TOOL_REPORT_OBSERVATION, { source: 'screen', observation: pricing, watch_id: armed.watch_id }))).toMatchObject({ ok: true, status: 'condition_met', stopped: true });
    expect(stopScroll).toHaveBeenCalledTimes(1);
    expect(stopScroll.mock.calls[0]![0]).toMatchObject({ words: 'Dan’s own words', action: { kind: 'stop_scroll', motion } });

    // The same view reported again, a repeated registration and a late report of the old scene are all answered and none reacts.
    expect(answerOf(await say(LIVE_TOOL_REPORT_OBSERVATION, { source: 'screen', observation: pricing, watch_id: armed.watch_id }))).toMatchObject({ status: 'noted' });
    expect(answerOf(await say(LIVE_TOOL_WATCH_FOR_CHANGE, { source: 'screen', then: 'stop_scroll' }))).toMatchObject({ status: 'already_registered' });
    expect(stopScroll).toHaveBeenCalledTimes(1);
    expect(asked).toHaveLength(2);
    expect(r.errors).toEqual([]);
  });

  it('answers a side tool beside a running ask_jarvis without stopping, replacing or answering that work', async () => {
    const { r, say, answerOf } = shared();
    await r.transport.connect({ sdp: AUDIO_VIDEO, share: 'screen' });
    r.watch('d_ask', 'c_ask');
    await settle();
    expect(r.executed).toEqual(['c_ask']);

    const noticed = await say(LIVE_TOOL_REPORT_OBSERVATION, { source: 'screen', observation: 'A dialog has opened.' });
    expect(answerOf(noticed)).toMatchObject({ status: 'noted' });
    expect(r.executed).toEqual(['c_ask']);
    expect(r.stopped).toEqual([]);
    expect(answerOf('c_ask')).toBeUndefined();

    r.finish('c_ask');
    await settle();
    expect(answerOf('c_ask')).toMatchObject({ ok: true });
  });

  it('ends what a stopped or revoked share, a replaced call and End each registered, so an old report records nothing', async () => {
    const { r, say, answerOf, view, stopScroll } = shared();
    await r.transport.connect({ sdp: AUDIO_VIDEO, share: 'screen' });
    await say(LIVE_TOOL_WATCH_FOR_CHANGE, { source: 'screen', then: 'stop_scroll' });
    expect(view.conditions.active()).toHaveLength(1);

    r.control({ type: 'jarvis.live.share', source: 'screen', state: 'stopped' });
    expect(view.conditions.active()).toEqual([]);
    expect(answerOf(await say(LIVE_TOOL_REPORT_OBSERVATION, { source: 'screen', observation: pricing }))).toMatchObject({ ok: false, status: 'not_recorded', reason: 'not_sharing' });
    expect(answerOf(await say(LIVE_TOOL_WATCH_FOR_CHANGE, { source: 'screen', then: 'stop_scroll' }))).toMatchObject({ ok: false, status: 'not_registered', reason: 'not_sharing' });

    // Dan shares again on the same call: a report then is noted, and the old request is not revived.
    r.control({ type: 'jarvis.live.share', source: 'screen', state: 'started' });
    expect(answerOf(await say(LIVE_TOOL_REPORT_OBSERVATION, { source: 'screen', observation: pricing }))).toMatchObject({ ok: true, status: 'noted' });

    await say(LIVE_TOOL_WATCH_FOR_CHANGE, { source: 'screen', then: 'stop_scroll' });
    r.transport.revokeShare('screen', 'dan_stopped_sharing');
    expect(view.conditions.active()).toEqual([]);

    await r.transport.connect({ sdp: AUDIO_VIDEO, share: 'screen' });
    await say(LIVE_TOOL_WATCH_FOR_CHANGE, { source: 'screen', then: 'stop_scroll' });
    expect(view.conditions.active()).toHaveLength(1);
    await r.transport.connect({ sdp: AUDIO_VIDEO, share: 'screen' });
    expect(view.conditions.active()).toEqual([]);

    await say(LIVE_TOOL_WATCH_FOR_CHANGE, { source: 'screen', then: 'stop_scroll' });
    expect(view.conditions.active()).toHaveLength(1);
    r.control({ type: 'jarvis.live.hangup' });
    await settle();
    expect(view.conditions.active()).toEqual([]);
    expect(stopScroll).not.toHaveBeenCalled();
  });

  it.each([[false], [true]])('follows a switch on the real provider path with the share record %s: the old source\'s watch and a report in flight end, a new request stops the scroll once, and the only context written is the transport\'s own', async shareContext => {
    let turn = 'turn-1';
    const { r, say, answerOf, view, asked, stopScroll } = shared({ shareContext, turnOf: () => turn });
    const share = (source: 'camera' | 'screen') => r.control({ type: 'jarvis.live.share', source, state: 'started' });
    await r.transport.connect({ sdp: AUDIO_VIDEO, share: 'screen', reserveVideo: true });

    const first = answerOf(await say(LIVE_TOOL_WATCH_FOR_CHANGE, { source: 'screen', then: 'stop_scroll' })) as unknown as { status: string; watch_id: string };
    expect(first).toMatchObject({ status: 'armed' });

    // A report of the Pricing heading is on its way when Dan moves to the camera and back: the scene it was made in is gone.
    r.feed(created('d_late', 'resp_late'), call('d_late', 'c_late', LIVE_TOOL_REPORT_OBSERVATION, { source: 'screen', observation: pricing, watch_id: first.watch_id }));
    share('camera');
    expect(view.conditions.active()).toEqual([]);
    share('screen');
    r.feed(completed('d_late'));
    for (let i = 0; i < 6; i += 1) await settle();
    expect(answerOf('c_late')).toMatchObject({ ok: false, status: 'not_recorded', reason: 'stale_scene' });
    expect(stopScroll).not.toHaveBeenCalled();
    expect(asked).toEqual([]);

    // On the camera the screen is not shared, so nothing about it is recorded or registered; back on the screen the old request is gone.
    share('camera');
    expect(answerOf(await say(LIVE_TOOL_REPORT_OBSERVATION, { source: 'screen', observation: pricing }))).toMatchObject({ ok: false, status: 'not_recorded', reason: 'not_sharing' });
    expect(answerOf(await say(LIVE_TOOL_WATCH_FOR_CHANGE, { source: 'screen', then: 'stop_scroll' }))).toMatchObject({ ok: false, status: 'not_registered', reason: 'not_sharing' });
    share('screen');
    expect(answerOf(await say(LIVE_TOOL_REPORT_OBSERVATION, { source: 'screen', observation: pricing, watch_id: first.watch_id }))).toMatchObject({ ok: true, status: 'noted' });
    expect(stopScroll).not.toHaveBeenCalled();
    expect(asked).toEqual([]);

    // Dan asks again in a new turn: that request, and only that one, stops the scroll once.
    turn = 'turn-2';
    const second = answerOf(await say(LIVE_TOOL_WATCH_FOR_CHANGE, { source: 'screen', then: 'stop_scroll' })) as unknown as { status: string; watch_id: string };
    expect(second).toMatchObject({ status: 'armed' });
    expect(second.watch_id).not.toBe(first.watch_id);
    expect(answerOf(await say(LIVE_TOOL_REPORT_OBSERVATION, { source: 'screen', observation: pricing, watch_id: first.watch_id }))).toMatchObject({ status: 'noted' });
    expect(stopScroll).not.toHaveBeenCalled();
    expect(answerOf(await say(LIVE_TOOL_REPORT_OBSERVATION, { source: 'screen', observation: pricing, watch_id: second.watch_id }))).toMatchObject({ ok: true, status: 'condition_met', stopped: true });
    expect(answerOf(await say(LIVE_TOOL_REPORT_OBSERVATION, { source: 'screen', observation: pricing, watch_id: second.watch_id }))).toMatchObject({ status: 'noted' });
    expect(stopScroll).toHaveBeenCalledTimes(1);
    expect(asked).toHaveLength(1);
    expect(r.errors).toEqual([]);

    // The shared-view path writes no context. With the transport's record off nothing is written; with it on, only its own facts are,
    // one per applied change (the declared screen, and each of the four switches).
    const written = r.live().sent.filter(frame => frame.type === 'session.thinking.append');
    expect(written.map(frame => JSON.parse(frame.content as string))).toEqual(shareContext
      ? [
        { jarvis_live_share: { sharing: 'screen' } },
        { jarvis_live_share: { sharing: 'camera', ended: 'screen' } },
        { jarvis_live_share: { sharing: 'screen', ended: 'camera' } },
        { jarvis_live_share: { sharing: 'camera', ended: 'screen' } },
        { jarvis_live_share: { sharing: 'screen', ended: 'camera' } },
      ]
      : []);
  });

  it('waits for the session body when it is read from settings, so an edited instruction reaches the next offer', async () => {
    let instruction = 'First instruction.';
    const r = rig({ sessionConfig: async grant => { await settle(); return { model: 'deployment-1', instructions: instruction, origin: grant.origin }; } });
    await r.ready();
    instruction = 'Edited instruction.';
    await r.ready();
    expect(r.foundry.creates.map(created => (created.session as { instructions: string }).instructions)).toEqual(['First instruction.', 'Edited instruction.']);
  });
});
