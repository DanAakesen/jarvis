// Shared helpers of the Windows Live WebRTC checks. Copied by scripts/check-live-webrtc.mjs next to the fixtures as src/voice/live-webrtc-support.ts
// in a throwaway export of the backend and never run from this folder. It holds what both fixtures need: the hidden Electron host (reached over a
// named pipe), the fake clock, and `rig`, the real broker `createLiveTransport` wired through injected ports to a real Chromium provider peer.
// REAL: the broker, and the Chromium peers behind `host.rpc`. SIMULATED: the Foundry session and sideband (`FakeLink`), the clock, the tools.
// With `options.service` (63fc90258 and later) the session and the sideband are the broker's real trial ports against the strict loopback Foundry
// service instead, and the session body is the pinned `createLiveTrialSessionConfig` (no Windows origin, grant, device or Jarvis session in it).
// The option names are the ones the broker takes at every pinned revision (650458f5d, 595ec3317, 39b2d4634, 63fc90258, 0a535c8b0, fc93067a5); `grantId` exists from the second.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { createInterface } from 'node:readline';
import { runInNewContext } from 'node:vm';
import { expect } from 'vitest';
import {
  createLiveTransport,
  PROPOSED_LIVE_BOUNDS,
  type LiveBounds,
  type LiveCallGrant,
  type LiveLifecycleEvent,
  type LiveShareSource,
  type LiveSidebandLink,
  type LiveSidebandPort,
  type LiveSessionPort,
  type LiveTraceMark,
} from './live-webrtc.js';
import { VOICE_TOOL_ASK_JARVIS, voiceToolIdentity, type VoiceToolExecutor } from './tool-contract.js';

export type Frame = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

// 63fc90258 ships the trial session builder, the strict loopback Foundry service and the trial ports; the earlier pins ship none of them, so a
// check that needs them is skipped there and the rig falls back to a body of the same shape (below).
const present = (name: string) => existsSync(new URL(`./${name}.ts`, import.meta.url));
export const trial = present('live-trial-config') && present('live-foundry-fake.testkit') && present('live-foundry-trial')
  ? { ...(await import('./live-trial-config.js')), ...(await import('./live-foundry-fake.testkit.js')), ...(await import('./live-foundry-trial.js')) }
  : undefined;

// The pinned shared entry the clients replay (live-handshake.fixture.json of the backend revision under test; an older pin may have none).
export interface HandshakeStep { name: string; do: Record<string, any>; expect: { result?: any; toDevice: Frame[]; toFoundry: Frame[]; retained: Frame[] } } // eslint-disable-line @typescript-eslint/no-explicit-any
export interface HandshakeFixture { ids: { jarvisSessionId: string; grantId: string; deviceInstanceId: string }; steps: HandshakeStep[]; hostInputs?: Record<string, any> } // eslint-disable-line @typescript-eslint/no-explicit-any
export const handshakeFixture: HandshakeFixture | undefined = (() => {
  try { return JSON.parse(readFileSync(new URL('./live-handshake.fixture.json', import.meta.url), 'utf8')) as HandshakeFixture; } catch { return undefined; }
})();
// fc93067a5 puts jarvisSessionId, grantId and epoch in `ready` on connect and on every resume. The pinned handshake fixture says so (an older pin does
// not), so the rig reads it from there rather than guessing from a revision name.
export const readyCarriesGrant = handshakeFixture?.hostInputs?.iceConfiguration?.connectResultKeys?.includes('grantId') === true;

// The device's own decision code (live-device-adapter.js: no DOM, no RTC) loaded in a plain Node vm. It is the SAME file the hidden page runs as a classic
// script, so a check here is a check of that code, not of a copy. It exists only in the export of a typed/handoff run.
export interface DeviceCall {
  session?: { jarvisSessionId: string; grantId?: string; epoch: number };
  bind(ready: Record<string, unknown>, options?: { requireGrant?: boolean }): { jarvisSessionId: string; grantId?: string; epoch: number };
  release(): void;
  stamp(frame: Frame, as?: Frame): Frame;
  hangup(as?: Frame): Frame;
  accept(frame: Frame): { accepted: boolean; retained: boolean };
  motion(frame: Frame): 'unknown' | 'mismatch' | 'other' | 'duplicate' | 'not_stopped' | 'unreceipted' | 'stopped';
  note(frame: Frame): void;
}
export interface DeviceLog { staleFramesDropped: Array<{ type: string; epoch: number; why?: string }>; received: string[]; retainedAccepted: Array<{ type: string; epoch: number; callId: string }> }
export interface LiveDevice {
  EVENTS_CHANNEL: string;
  PLATFORM_RTC_CONFIG: Record<string, unknown>;
  rtcConfig(harness?: Record<string, unknown>): Record<string, unknown>;
  offerPlan(video: boolean): { trickle: boolean; audio: string; video: string | null; channels: string[] };
  identityFromReady(ready: Record<string, unknown>, options?: { requireGrant?: boolean }): { jarvisSessionId: string; grantId?: string; epoch: number };
  LiveCall: new (state: { log: DeviceLog; work: Map<string, Record<string, unknown>> }) => DeviceCall;
}
export const deviceSource = () => readFileSync(new URL('../../../windows/scripts/live-webrtc/live-device-adapter.js', import.meta.url), 'utf8');
export function loadLiveDevice(): LiveDevice {
  const sandbox: Record<string, unknown> = {};
  runInNewContext(deviceSource(), sandbox);
  return sandbox.LiveDevice as LiveDevice;
}
export const newDeviceLog = (): DeviceLog => ({ staleFramesDropped: [], received: [], retainedAccepted: [] });

// What the device must make of every frame the fixture says the broker sends, in the order the page sees them: the call is bound from `ready` before the first
// frame of a connect step arrives, a stale or other-identity frame is dropped, and a session that ended releases the call. Run through the adapter itself.
export function deviceView(steps: readonly HandshakeStep[], ids: { grantId: string }) {
  const device = loadLiveDevice();
  const log = newDeviceLog();
  const work = new Map<string, Record<string, unknown>>();
  const call = new device.LiveCall({ log, work });
  for (const step of steps) {
    if (step.do.device === 'connect') {
      const { jarvisSessionId, grantId, epoch } = step.expect.result;
      call.release();
      call.bind({ jarvisSessionId, grantId: grantId ?? ids.grantId, epoch }, { requireGrant: grantId !== undefined });
    }
    for (const frame of step.expect.toDevice) {
      if (!call.accept(frame).accepted) continue;
      call.note(frame);
      if (frame.type === 'jarvis.live.session.ended') call.release();
    }
  }
  return JSON.parse(JSON.stringify({ ...log, work: Object.fromEntries(work) })) as DeviceLog & { work: Record<string, Record<string, unknown>> };
}

// Made-up names and one tool: the real deployment names belong to the deployment owner.
export const TRIAL_INPUT = {
  liveDeployment: 'trial-live-deployment',
  instructions: 'server-authored live instructions',
  backend: {
    deployment: 'trial-backend-deployment',
    instructions: 'server-authored backend instructions',
    tools: [{ type: 'function', name: 'ask_jarvis', description: 'Ask Jarvis.', parameters: { type: 'object', properties: { request: { type: 'string' } }, required: ['request'] } }],
  },
} as const;
// The session body is Foundry's alone. Where the call runs (the Windows origin), the device and the Jarvis session live in the host's grant and
// never in this body, which the strict service refuses as an unknown field.
const grantFreeSessionConfig = (): ((grant: LiveCallGrant) => Record<string, unknown>) =>
  trial ? trial.createLiveTrialSessionConfig(TRIAL_INPUT as never) : () => ({ model: 'deployment-1', instructions: 'server-authored' });

export const settle = () => new Promise<void>(resolve => setImmediate(resolve));
export const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

export async function eventually(check: () => boolean, what: string, ms = 15_000): Promise<void> {
  for (const start = Date.now(); !check();) {
    if (Date.now() - start > ms) throw new Error(`Timed out waiting for ${what}`);
    await pause(10);
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------------
// The hidden Electron host, reached over a named pipe (local to this machine, no socket).
// ---------------------------------------------------------------------------------------------------------------------------------------
export interface Host {
  rpc<T = any>(cmd: string, args?: Record<string, unknown>, ms?: number): Promise<T>; // eslint-disable-line @typescript-eslint/no-explicit-any
  stop(): Promise<void>;
  readonly stderr: string[];
}

export async function startHost(): Promise<Host> {
  const exe = process.env.LIVE_WEBRTC_ELECTRON;
  const script = process.env.LIVE_WEBRTC_HOST;
  if (process.platform !== 'win32' || !exe || !script) throw new Error('Run this through apps/windows/scripts/check-live-webrtc.mjs on Windows.');
  const pipe = `\\\\.\\pipe\\jarvis-live-webrtc-${randomBytes(6).toString('hex')}`;
  const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  const stderr: string[] = [];
  let socket: Socket | undefined;
  let seq = 0;
  let exited = false;
  const server: Server = createServer(connection => {
    socket = connection;
    createInterface({ input: connection }).on('line', line => {
      const message = JSON.parse(line) as { id: number; ok: boolean; result?: unknown; error?: string };
      const waiting = pending.get(message.id);
      pending.delete(message.id);
      if (message.ok) waiting?.resolve(message.result); else waiting?.reject(new Error(message.error));
    });
  });
  await new Promise<void>(resolve => server.listen(pipe, resolve));
  const ready = new Promise<unknown>((resolve, reject) => pending.set(0, { resolve, reject }));
  const userData = mkdtempSync(join(tmpdir(), 'jarvis-live-peers-'));
  const env = { ...process.env, LIVE_WEBRTC_PIPE: pipe, LIVE_WEBRTC_USER_DATA: userData };
  delete env.ELECTRON_RUN_AS_NODE;
  const child: ChildProcess = spawn(exe, [script], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true, env });
  child.stderr?.on('data', chunk => stderr.push(String(chunk)));
  child.on('exit', code => {
    exited = true;
    for (const waiting of pending.values()) waiting.reject(new Error(`The host exited (${code}): ${stderr.join('').slice(0, 400)}`));
    pending.clear();
  });
  const rpc: Host['rpc'] = (cmd, args, ms = 30_000) => new Promise((resolve, reject) => {
    if (!socket || exited) return reject(new Error(`The host is not running (${cmd})`));
    const id = ++seq;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`Host call ${cmd} timed out after ${ms} ms`)); }, ms);
    pending.set(id, { resolve: value => { clearTimeout(timer); resolve(value as never); }, reject: error => { clearTimeout(timer); reject(error); } });
    socket.write(`${JSON.stringify({ id, cmd, args })}\n`);
  });
  const stop = async () => {
    if (!exited) await rpc('host.quit', {}, 5000).catch(() => undefined);
    for (const start = Date.now(); !exited && Date.now() - start < 5000;) await pause(50);
    // A host that did not quit in time is stopped with its whole process tree, by its own PID only, so Chromium's helper processes do not
    // outlive it and keep the profile folder busy.
    if (!exited && child.pid) spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
    for (const start = Date.now(); !exited && Date.now() - start < 3000;) await pause(50);
    socket?.destroy();
    server.close();
    // Chromium's helper processes can outlive the host and hold the profile folder. They are stopped by PID, and only those whose command line
    // names this run's own unique profile folder; the folder is then removed with a bounded retry.
    const began = Date.now();
    let attempts = 0;
    for (; attempts < 40; attempts += 1) {
      try { rmSync(userData, { recursive: true, force: true }); break; } catch { /* a helper still holds it */ }
      if (attempts === 3) {
        const swept = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
          '$n = 0; Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine -like "*$($env:LIVE_WEBRTC_OWN_DIR)*" } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue; $n++ }; "swept=$n"',
        ], { windowsHide: true, encoding: 'utf8', env: { ...process.env, LIVE_WEBRTC_OWN_DIR: basename(userData) } });
        console.log(`LIVE_WEBRTC_HOST_SWEEP ${String(swept.stdout).trim()} ${String(swept.stderr).trim().slice(0, 200)}`);
      }
      await pause(250);
    }
    console.log(`LIVE_WEBRTC_HOST_CLEANUP attempts=${attempts + 1} ms=${Date.now() - began} removed=${!existsSync(userData)}`);
  };
  const timeout = new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`The host never became ready: ${stderr.join('').slice(0, 400)}`)), 60_000));
  await Promise.race([ready, timeout]).catch(async error => { await stop(); throw error; });
  return { rpc, stop, stderr };
}

// What the OS says the host's own processes hold open. A local netstat read: no traffic is sent.
export function socketsOf(pids: number[]): { udp: string[]; tcp: string[]; offBox: string[] } {
  const rows = String(spawnSync('netstat', ['-ano'], { encoding: 'utf8', windowsHide: true }).stdout).split(/\r?\n/).map(line => line.trim().split(/\s+/));
  const owned = rows.filter(cols => pids.includes(Number(cols[cols.length - 1])));
  const tcp = owned.filter(cols => cols[0] === 'TCP');
  const local = (address = '') => /^(127\.0\.0\.1|\[::1\]):/.test(address);
  return {
    udp: owned.filter(cols => cols[0] === 'UDP').map(cols => cols.slice(0, 3).join(' ')),
    tcp: tcp.map(cols => cols.slice(0, 4).join(' ')),
    // A connection that is not listening and whose far end is not this machine's loopback.
    offBox: tcp.filter(cols => cols[3] !== 'LISTENING' && !local(cols[2])).map(cols => cols.slice(0, 4).join(' ')),
  };
}

// ---------------------------------------------------------------------------------------------------------------------------------------
// The simulated Foundry side and the real broker, wired the way the pinned broker's own tests wire them.
// ---------------------------------------------------------------------------------------------------------------------------------------
export const created = (id: string, responseId: string) => ({ type: 'session.delegation.created', delegation: { id, type: 'delegation', target: 'responses', response_id: responseId } });
export const toolCall = (delegationId: string, callId: string, name: string) => ({
  type: 'response.event',
  delegation_id: delegationId,
  event: { type: 'response.output_item.done', item: { type: 'function_call', call_id: callId, name, arguments: JSON.stringify({ request: 'the model’s paraphrase' }) } },
});
export const completed = (delegationId: string) => ({ type: 'response.event', delegation_id: delegationId, event: { type: 'response.completed' } });

export function fakeClock() {
  let now = 0;
  let next = 0;
  const timers = new Map<number, { at: number; run: () => void }>();
  return {
    now: () => now,
    pending: () => timers.size,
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
  };
}

export interface FakeLink extends LiveSidebandLink {
  readonly sessionId: string;
  readonly sent: Frame[];
  closed: boolean;
  emit(event: Record<string, unknown>): void;
  types(): string[];
}

// The only frames the broker may ever put on the sideband. Any other type, above all one that cancels provider output, would be an invented command.
export const SIDEBAND_TYPES = new Set(['response.item.create', 'response.create', 'session.close']);
type Mode = 'ok' | 'hold' | 'fail';
let sessions = 0;
const rigs: Array<ReturnType<typeof rig>> = [];

export interface RigOptions {
  readonly video?: readonly LiveShareSource[];
  readonly dependents?: Partial<Record<LiveShareSource, readonly string[]>>;
  // inactive: Chromium's own answer to a declined video line, which keeps its port. rejected: the line as the pinned test writes it, port 0.
  readonly answerVideo?: 'accepted' | 'inactive' | 'rejected';
  readonly bounds?: Partial<LiveBounds>;
  // The grant of Dan's that this call runs under (595ec3317 and later). From fc93067a5 the connect result carries it and the device binds that one; at an
  // older pin the host that minted it hands it to the device.
  readonly grantId?: string;
  // 63fc90258 and later: the broker's session and sideband are the real trial ports against the strict loopback Foundry service, and `emit` is the
  // service's way to put one event on a session's sideband. Without it they are in-process stand-ins.
  readonly service?: RigService;
  // Replaces the session body, only to reproduce a body the strict service must refuse. Without it the body is the pinned trial builder's.
  readonly sessionConfig?: (grant: LiveCallGrant) => Record<string, unknown>;
}

export interface RigService {
  readonly ports: { readonly session: LiveSessionPort; readonly sideband: LiveSidebandPort };
  emit(sessionId: string, event: Record<string, unknown>): void;
}

// What the device would be handed to start a call, and what `enter` reports when the broker does not hand it a call.
export type RigEntry =
  | { readonly status: 'ready'; readonly binding: { readonly jarvisSessionId: string; readonly grantId: string; readonly epoch: number } }
  | { readonly status: 'fallback' | 'denied'; readonly reason: string };

export function rig(host: Host, options: RigOptions = {}) {
  const clock = fakeClock();
  const links: FakeLink[] = [];
  const creates: Array<{ sdpOffer: string; signal: AbortSignal; session: Record<string, unknown> }> = [];
  const answers = new Map<string, string>();
  const heldCreates: Array<() => void> = [];
  const heldAnswers: string[] = [];
  const closes: Array<Promise<unknown>> = [];
  const modes = { create: [] as Mode[] };
  const toDevice: Frame[] = [];
  const fromDevice: Frame[] = [];
  const marks: LiveTraceMark[] = [];
  const lifecycle: LiveLifecycleEvent[] = [];
  const orphans: string[] = [];
  let attachesSettled = 0;
  const stopped: string[] = [];
  const executed: string[] = [];
  const retained: Frame[] = [];
  const held = new Map<string, () => void>();
  let cursor = 0;

  const grant = { jarvisSessionId: 'js-1', ...(options.grantId ? { grantId: options.grantId } : {}), origin: 'windows', deviceInstanceId: 'device-1', video: options.video ?? [] } as LiveCallGrant;
  const closeProvider = (id: string) => { closes.push(host.rpc('provider.close', { id })); };

  const session: LiveSessionPort = {
    async create(request, signal) {
      creates.push({ sdpOffer: request.sdpOffer, signal, session: request.session });
      const mode = modes.create.shift() ?? 'ok';
      if (mode === 'fail') throw new Error('create failed');
      // With the service the id is the one the strict loopback service minted; the service's own answer is only a script, not a Chromium answer.
      const id = options.service ? (await options.service.ports.session.create(request, signal)).sessionId : `fs-${++sessions}`;
      // The provider stand-in is a real Chromium peer: it answers the device's real offer.
      const video = options.answerVideo ?? 'accepted';
      const answer = await host.rpc('provider.answer', { id, sdp: request.sdpOffer, acceptVideo: video === 'accepted' });
      if (video === 'rejected') answer.sdp = answer.sdp.replace(/^m=video \d+/mu, 'm=video 0');
      answers.set(answer.sdp, id);
      if (mode === 'hold') {
        heldAnswers.push(answer.sdp);
        await new Promise<void>(resolve => heldCreates.push(resolve));
      }
      return { sessionId: id, sdpAnswer: answer.sdp };
    },
  };
  const attachLink = async (sessionId: string, handlers: Parameters<LiveSidebandPort['attach']>[1], signal: AbortSignal) => {
    let wire: LiveSidebandLink | undefined;
    const link: FakeLink = {
      sessionId,
      sent: [],
      closed: false,
      send(frame) {
        // The real port throws when its socket is down, and then nothing was sent.
        wire?.send(frame);
        link.sent.push(frame as Frame);
        // Simulated Foundry: a session.close ends the provider's peer.
        if (frame.type === 'session.close') closeProvider(sessionId);
      },
      close() { link.closed = true; wire?.close(); },
      emit: event => (options.service ? options.service.emit(sessionId, event) : handlers.event(event)),
      types: () => link.sent.map(frame => String(frame.type)),
    };
    if (options.service) {
      wire = await options.service.ports.sideband.attach(sessionId, { event: handlers.event, dropped: reason => { link.closed = true; handlers.dropped(reason); } }, signal);
    }
    links.push(link);
    return link;
  };
  const sideband: LiveSidebandPort = {
    async attach(sessionId, handlers, signal) {
      try {
        return await attachLink(sessionId, handlers, signal);
      } finally {
        attachesSettled += 1;
      }
    },
  };
  const executor: VoiceToolExecutor = {
    execute(run) {
      executed.push(run.request.callId);
      run.dispatched();
      const output = () => ({ status: 'output' as const, identity: voiceToolIdentity(run.request), output: { ok: true, answer: `done ${run.request.callId}` }, visualAnswer: false });
      return new Promise(resolve => held.set(run.request.callId, () => resolve(output())));
    },
  };
  const sessionConfig = options.sessionConfig ?? grantFreeSessionConfig();
  const transport = createLiveTransport({
    grant,
    session,
    sideband,
    clock,
    bounds: { ...PROPOSED_LIVE_BOUNDS, ...options.bounds },
    sessionConfig,
    client: frame => toDevice.push(JSON.parse(JSON.stringify(frame)) as Frame),
    executor,
    resolveOwnerWords: call => ({
      status: 'final',
      words: { turnId: `turn-${call.identity.callId}`, text: 'Dan’s own words', messageId: `message-${call.identity.callId}`, sessionId: 'session-1', carPlay: false, typed: false },
    }),
    stopRunningWork: (identity, tool) => { stopped.push(`${identity.callId}:${tool}`); },
    shareDependents: source => options.dependents?.[source] ?? [],
    observe: mark => marks.push(mark),
    onLifecycle: event => lifecycle.push(event),
    onOrphan: id => { orphans.push(id); closeProvider(id); },
    onRetained: (result: unknown) => { retained.push(JSON.parse(JSON.stringify(result)) as Frame); },
  } as Parameters<typeof createLiveTransport>[0]);

  const live = () => [...links].reverse().find(link => !link.closed)!;
  const feed = (...events: Record<string, unknown>[]) => { for (const event of events) live().emit(event); };
  const watch = (delegationId: string, callId: string, tool = VOICE_TOOL_ASK_JARVIS) => feed(created(delegationId, `resp_${delegationId}`), toolCall(delegationId, callId, tool), completed(delegationId));

  // The network between device and broker: what the broker sent goes to the page, and what the page answers goes back to the broker.
  const pump = async () => {
    // Each answer of the device can make the broker send one more frame, so this follows the log until it is quiet. The bound only stops a loop.
    for (let handledFrames = 0; handledFrames < 200 && cursor < toDevice.length; handledFrames += 1) {
      const frame = toDevice[cursor++]!;
      const handled = await host.rpc('client.frame', { frame });
      for (const out of handled.outbound as Frame[]) { fromDevice.push(out); transport.fromClient(out); }
    }
  };
  const send = async (frames: Frame[]) => {
    for (const frame of frames) { fromDevice.push(frame); transport.fromClient(frame); }
    await pump();
  };
  // A frame the page stamps with the identity of `ready` and its own request id. `as` names a different grant, epoch or session for a frame the device
  // built under an earlier binding; the page fills in every other field from `ready`, so a test passes only the fields that differ.
  const stamped = (frame: Frame, as?: Partial<Record<'jarvisSessionId' | 'grantId' | 'epoch', unknown>>): Promise<Frame> => host.rpc('client.control', { frame, ...(as ? { as } : {}) });
  // The final control, built from `ready` alone (no request id, as in the pinned fixture): the page needs no stamped frame to have arrived first.
  const hangup = (as?: Partial<Record<'jarvisSessionId' | 'grantId' | 'epoch', unknown>>): Promise<{ outbound: Frame[] }> => host.rpc('client.hangup', as ? { as } : {});
  const settleProviders = async () => { await Promise.all(closes.splice(0)); };
  const results = (type: string): Frame[] => toDevice.filter(frame => frame.type === 'jarvis.live.control.result' && frame.for === type).map(frame => frame.result);
  const lastResult = (type: string) => results(type).at(-1);

  // What the host hands the device for a call the broker accepted: the broker's `ready` and the offer's generation. From fc93067a5 `ready` carries the grant,
  // so nothing else is handed over and the device must bind that one (a result with a different or no grant is a contract break, not a retry). At an older
  // pin the connect result has none, and the host that minted the grant hands it to the device instead.
  const handshake = (begin: Frame, result: { sdpAnswer: string; jarvisSessionId: string; epoch: number; video: unknown; grantId?: string }) => {
    const fromReady = readyCarriesGrant && grant.grantId !== undefined;
    if (fromReady ? result.grantId !== grant.grantId : result.grantId !== undefined && result.grantId !== grant.grantId) throw new Error(`ready grant ${String(result.grantId)} is not the broker's grant ${String(grant.grantId)}`);
    return {
      generation: begin.generation, sdp: result.sdpAnswer, provider: answers.get(result.sdpAnswer)!, jarvisSessionId: result.jarvisSessionId,
      grantId: fromReady ? result.grantId : grant.grantId, epoch: result.epoch, video: result.video, requireGrant: fromReady,
    };
  };

  // The device's entry to one call as a host that has a grant does it: a real offer, the broker's answer and, only when the broker said ready, the
  // answer applied and the device's own follow-up frames sent. A fallback or a denial ends the device's attempt and leaves nothing of it open.
  const enter = async (video = true) => {
    const start = performance.now();
    const begin = await host.rpc('client.begin', { video });
    const result = await transport.connect({ sdp: begin.sdp });
    if (result.status !== 'ready') {
      await host.rpc('client.cancel');
      return { begin, result, entry: { status: result.status, reason: String((result as { reason?: unknown }).reason) } as RigEntry };
    }
    const inputs = handshake(begin, result);
    const applied = await host.rpc('client.answer', inputs);
    await send(applied.outbound);
    const entry: RigEntry = { status: 'ready', binding: { jarvisSessionId: result.jarvisSessionId, grantId: grant.grantId as string, epoch: result.epoch } };
    return { begin, result, applied, provider: inputs.provider, setupMs: Math.round(performance.now() - start), entry };
  };

  const establish = async (video = true) => {
    const call = await enter(video);
    if (call.result.status !== 'ready') throw new Error(`connect: ${JSON.stringify(call.result)}`);
    return call as typeof call & { result: Extract<typeof call.result, { status: 'ready' }>; applied: NonNullable<typeof call.applied>; provider: string; setupMs: number };
  };

  const made = { clock, transport, toDevice, fromDevice, marks, lifecycle, orphans, stopped, executed, retained, links, creates, modes, answers, heldCreates, heldAnswers, live, feed, watch, pump, send, stamped, hangup, settleProviders, results, lastResult, establish, enter, handshake, sessionConfig, grant,
    grantId: grant.grantId as string,
    attachesSettled: () => attachesSettled,
    finish: (callId: string) => { held.get(callId)?.(); },
    ended: () => lifecycle.find(event => event.kind === 'ended'),
    sidebandTypes: () => links.flatMap(link => link.types()),
  };
  rigs.push(made);
  return made;
}

export const ZERO = { peers: 0, tracks: 0, contexts: 0, timers: 0, elements: 0, readers: 0 };

// After every test: the providers are closed, the broker put nothing but the documented kinds on a sideband (an invented provider command
// would show here; 39b2d4634 adds the two typed-text context appends), and the page holds nothing any more.
export async function checkAfterEach(host: Host, allowed: ReadonlySet<string> = SIDEBAND_TYPES): Promise<void> {
  const used = rigs.splice(0);
  for (const r of used) await r.settleProviders();
  for (const r of used) expect(r.sidebandTypes().filter(type => !allowed.has(type))).toEqual([]);
  expect(await host.rpc('reset')).toEqual(ZERO);
}
