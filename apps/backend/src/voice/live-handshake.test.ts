import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startFakeFoundry, until, fakeTrialSessionConfig, type FakeFoundryService, FAKE_API_KEY, FAKE_API_KEY_HEADER } from './live-foundry-fake.testkit.js';
import { createLiveFoundryTrialPorts } from './live-foundry-trial.js';
import { createLiveTransport, PROPOSED_LIVE_BOUNDS, type LiveTransport } from './live-webrtc.js';
import { voiceToolIdentity, type VoiceToolExecutor } from './tool-contract.js';

/*
 * Replays live-handshake.fixture.json, the shared synthetic contract for the iPhone and Windows clients, through the broker, the trial
 * ports and the loopback fake service over real sockets. The fixture is a script written by hand from the documented event shapes: it
 * is NOT a capture, and every assumption it rests on is labelled there. A client implements the `device` side of it; this file is
 * the proof that the server side behaves as the fixture says. Time is a no-op clock, so only real socket I/O is awaited, each wait
 * bounded by `until`.
 */
type Frame = Record<string, unknown>;

type Action =
  | { readonly device: 'connect'; readonly offer: readonly string[] }
  | { readonly device: 'frame'; readonly frame: Frame }
  | { readonly foundry: 'emit'; readonly events: readonly Frame[] }
  | { readonly foundry: 'close_session'; readonly reason: string }
  | { readonly host: 'finish'; readonly callId: string }
  | { readonly host: 'report_effect'; readonly report: { readonly epoch: number; readonly callId: string; readonly effect: 'device_stopped' | 'device_not_stopped'; readonly receiptId?: string } };

interface Step {
  readonly name: string;
  readonly assumes: readonly string[];
  readonly do: Action;
  readonly expect: {
    readonly result?: unknown;
    readonly sidebandAttached?: boolean;
    readonly toDevice: readonly Frame[];
    readonly toFoundry: readonly Frame[];
    readonly retained: readonly Frame[];
  };
}

interface Fixture {
  readonly contract: string;
  readonly ids: { readonly jarvisSessionId: string; readonly grantId: string; readonly deviceInstanceId: string };
  readonly assumptions: ReadonlyArray<{ readonly id: string; readonly text: string }>;
  readonly steps: readonly Step[];
  readonly hostInputs: { readonly iceConfiguration: { readonly connectResultKeys: readonly string[] } } & Readonly<Record<string, unknown>>;
  readonly unprovenProviderAssumptions: ReadonlyArray<{ readonly id: string; readonly text: string }>;
}

const fixture = JSON.parse(readFileSync(new URL('./live-handshake.fixture.json', import.meta.url), 'utf8')) as Fixture;

const sdp = (kinds: readonly string[]) => `${['v=0', 'o=- 1 1 IN IP4 127.0.0.1', 's=-', 't=0 0', ...kinds.map(kind => (kind === 'application' ? 'm=application 9 UDP/DTLS/SCTP webrtc-datachannel' : `m=${kind} 9 UDP/TLS/RTP/SAVPF 111`))].join('\r\n')}\r\n`;

describe('Foundry Live shared handshake fixture (offline, synthetic)', () => {
  let service: FakeFoundryService;
  let transport: LiveTransport;
  const toDevice: Frame[] = [];
  const retained: Frame[] = [];
  const held = new Map<string, () => void>();

  beforeAll(async () => {
    service = await startFakeFoundry();
    const ports = createLiveFoundryTrialPorts({ baseUrl: service.baseUrl, credential: () => ({ [FAKE_API_KEY_HEADER]: FAKE_API_KEY }) });
    // A tool that finishes only when the script says so; its answer is the fake's, never PI's.
    const executor: VoiceToolExecutor = {
      execute(run) {
        run.dispatched();
        return new Promise(resolve => held.set(run.request.callId, () => resolve({
          kind: 'output',
          identity: voiceToolIdentity(run.request),
          output: { ok: true, answer: `done ${run.request.callId}` },
          visualAnswer: false,
        })));
      },
    };
    transport = createLiveTransport({
      grant: { ...fixture.ids, origin: 'iphone', video: [] },
      session: ports.session,
      sideband: ports.sideband,
      // No timer ever fires: a stuck socket fails the bounded wait instead of a deadline, and nothing here measures time.
      clock: { now: () => 0, after: () => () => undefined },
      bounds: PROPOSED_LIVE_BOUNDS,
      sessionConfig: fakeTrialSessionConfig(),
      client: frame => { toDevice.push(JSON.parse(JSON.stringify(frame)) as Frame); },
      executor,
      resolveOwnerWords: call => ({
        status: 'final',
        words: { turnId: `turn-${call.identity.callId}`, text: 'words of Dan', messageId: `message-${call.identity.callId}`, sessionId: 'session-1', carPlay: false, typed: false },
      }),
      onRetained: result => { retained.push(JSON.parse(JSON.stringify(result)) as Frame); },
    });
  });

  afterAll(async () => {
    transport?.close();
    await service?.stop();
  });

  it('documents every assumption it uses, with unique ids', () => {
    const ids = fixture.assumptions.map(assumption => assumption.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const step of fixture.steps) {
      expect(step.assumes.length, step.name).toBeGreaterThan(0);
      for (const id of step.assumes) expect(ids, `${step.name} cites ${id}`).toContain(id);
    }
    expect(new Set(fixture.steps.map(step => step.name)).size).toBe(fixture.steps.length);
  });

  it('keeps the host inputs apart from the provider behaviour they rest on: each cites only listed, unproven assumptions', () => {
    const unproven = fixture.unprovenProviderAssumptions.map(assumption => assumption.id);
    expect(new Set(unproven).size).toBe(unproven.length);
    const documented = new Set(fixture.assumptions.map(assumption => assumption.id));
    expect(unproven.filter(id => documented.has(id))).toEqual([]);
    const cited: string[] = [];
    const walk = (value: unknown): void => {
      if (Array.isArray(value)) { value.forEach(walk); return; }
      if (typeof value !== 'object' || value === null) return;
      for (const [key, inner] of Object.entries(value)) {
        if (key === 'assumes' && Array.isArray(inner)) cited.push(...inner.map(String));
        else walk(inner);
      }
    };
    walk(fixture.hostInputs);
    expect(cited.length).toBeGreaterThan(0);
    for (const id of cited) expect(unproven, `a host input cites ${id}`).toContain(id);
  });

  it('is replayed step by step: frames to the device, frames to Foundry, and what the host keeps', async () => {
    let deviceSeen = 0;
    let retainedSeen = 0;
    const readyKeys: string[][] = [];
    const sentSeen = new Map<string, number>();
    const sentSince = () => service.sessionIds().flatMap(id => service.received(id).slice(sentSeen.get(id) ?? 0));
    const liveSession = () => [...service.sessionIds()].reverse().find(id => service.attached(id))!;

    for (const step of fixture.steps) {
      const action = step.do;
      let result: unknown;
      if ('device' in action && action.device === 'connect') {
        result = await transport.connect({ sdp: sdp(action.offer) });
        if (step.expect.sidebandAttached !== undefined) expect(service.attached(liveSession()), `${step.name}: sideband`).toBe(step.expect.sidebandAttached);
        // The answer is Foundry's own, opaque to the contract: present, and the SDP of the offer the fake echoed.
        const answer = (result as { sdpAnswer?: unknown }).sdpAnswer;
        expect(typeof answer === 'string' && answer.length > 0, `${step.name}: sdpAnswer`).toBe(true);
        const rest = { ...(result as Record<string, unknown>) };
        delete rest.sdpAnswer;
        if (rest.status === 'ready') readyKeys.push(Object.keys(result as Record<string, unknown>).sort());
        result = rest;
      } else if ('device' in action) {
        result = transport.fromClient(action.frame);
      } else if ('foundry' in action && action.foundry === 'emit') {
        for (const event of action.events) service.emit(liveSession(), event as Record<string, unknown>);
      } else if ('foundry' in action) {
        service.closeSession(liveSession(), action.reason);
      } else if (action.host === 'finish') {
        await until(() => held.has(action.callId), `${step.name}: ${action.callId} to be dispatched`);
        held.get(action.callId)!();
      } else {
        result = transport.reportEffect(action.report);
      }

      const want = step.expect;
      await until(
        () => toDevice.length - deviceSeen >= want.toDevice.length && sentSince().length >= want.toFoundry.length && retained.length - retainedSeen >= want.retained.length,
        `${step.name}: the expected frames`,
      );
      // A short window for a frame that should NOT come; only a real socket makes this necessary.
      await new Promise<void>(resolve => setTimeout(resolve, 15));

      if (want.result !== undefined) expect(result, `${step.name}: result`).toEqual(want.result);
      expect(toDevice.slice(deviceSeen), `${step.name}: to device`).toEqual(want.toDevice);
      expect(sentSince(), `${step.name}: to Foundry`).toEqual(want.toFoundry);
      expect(retained.slice(retainedSeen), `${step.name}: kept for the host`).toEqual(want.retained);
      deviceSeen = toDevice.length;
      retainedSeen = retained.length;
      for (const id of service.sessionIds()) sentSeen.set(id, service.received(id).length);
    }
    // The Foundry session id is the server's: it never reaches a device.
    expect(JSON.stringify(toDevice)).not.toContain('fs_');
    // The settled ICE input holds: the ready result has exactly the settled keys, so no server list and no credential travel in it.
    expect(readyKeys.length).toBeGreaterThan(1);
    for (const keys of readyKeys) expect(keys).toEqual([...fixture.hostInputs.iceConfiguration.connectResultKeys].sort());
  });
});
