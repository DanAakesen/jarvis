import { createServer, type AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  FAKE_API_KEY,
  FAKE_API_KEY_HEADER,
  manualClock,
  startFakeFoundry,
  until,
  type FakeFoundryService,
} from './live-foundry-fake.testkit.js';
import { assertTrialEndpoint, closeLiveSession, createLiveFoundryTrialPorts } from './live-foundry-trial.js';
import type { LiveSidebandHandlers } from './live-webrtc.js';

/*
 * The trial ports over real loopback HTTP and WebSocket against the local fake service. No name resolves outside this machine and no
 * credential is real. What these prove is the port's own contract (bounds, refusals, one `dropped` per loss, no secret in an error);
 * what Foundry really sends is the T and W assumptions in live-foundry-trial.ts and live-webrtc.ts.
 */
const OFFER = 'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n';

let service: FakeFoundryService;
beforeEach(async () => { service = await startFakeFoundry(); });
afterEach(async () => { await service.stop(); });

const ports = (overrides: Partial<Parameters<typeof createLiveFoundryTrialPorts>[0]> = {}) => createLiveFoundryTrialPorts({
  baseUrl: service.baseUrl,
  credential: () => ({ [FAKE_API_KEY_HEADER]: FAKE_API_KEY }),
  ...overrides,
});
const never = new AbortController().signal;

function handlers() {
  const events: Array<Record<string, unknown>> = [];
  const dropped: string[] = [];
  const codes: Array<number | undefined> = [];
  const value: LiveSidebandHandlers = { event: event => { events.push(event); }, dropped: (reason, code) => { dropped.push(reason); codes.push(code); } };
  return { value, events, dropped, codes };
}

describe('Foundry Live trial transport: where it may point', () => {
  it('accepts only the loopback, and a remote host only on explicit opt-in and a secure scheme', () => {
    for (const ok of ['http://127.0.0.1:8123', 'http://localhost:8123/', 'http://[::1]:8123', 'https://127.0.0.1']) {
      expect(() => assertTrialEndpoint(ok), ok).not.toThrow();
    }
    for (const remote of ['http://example.openai.azure.com', 'https://example.openai.azure.com', 'http://10.0.0.5', 'http://127.0.0.1.example.com']) {
      expect(() => assertTrialEndpoint(remote), remote).toThrow('live_trial_endpoint_not_loopback');
    }
    expect(() => assertTrialEndpoint('http://example.openai.azure.com', true)).toThrow('live_trial_endpoint_not_loopback');
    expect(() => assertTrialEndpoint('https://example.openai.azure.com', true)).not.toThrow();
    for (const bad of ['', 'nonsense', 'ftp://127.0.0.1', 'ws://127.0.0.1', 'http://user:secret@127.0.0.1', 'http://127.0.0.1/x', 'http://127.0.0.1/?k=v']) {
      expect(() => assertTrialEndpoint(bad), bad).toThrow('live_trial_endpoint_invalid');
    }
    expect(() => createLiveFoundryTrialPorts({ baseUrl: 'https://example.openai.azure.com', credential: () => ({}) })).toThrow('live_trial_endpoint_not_loopback');
  });
});

describe('Foundry Live trial transport: session creation', () => {
  it('posts the documented body with the injected credential and returns the session id and SDP answer', async () => {
    const result = await ports().session.create({ session: { model: 'deployment-1', instructions: 'server-authored' }, sdpOffer: OFFER }, never);
    expect(result.sessionId).toBe('fs_1');
    expect(result.sdpAnswer).toBe(OFFER);
    expect(service.creates).toEqual([{ session: { model: 'deployment-1', instructions: 'server-authored' }, sdp: OFFER }]);
    expect(service.unauthorized).toEqual([]);
  });

  it('refuses a wrong credential, a fault status and a malformed answer with a message that carries no body, header or key', async () => {
    const failures: unknown[] = [];
    const attempt = async (create = ports()) => {
      try { await create.session.create({ session: { model: 'deployment-1' }, sdpOffer: OFFER }, never); } catch (error) { failures.push(error); }
    };
    await attempt(ports({ credential: () => ({ [FAKE_API_KEY_HEADER]: 'wrong-key' }) }));
    service.failNextCreate({ status: 503 });
    await attempt();
    for (const fault of ['invalid_json', 'bad_session_id', 'no_sdp'] as const) {
      service.failNextCreate(fault);
      await attempt();
    }
    service.failNextCreate('oversize');
    await attempt();

    expect(failures.map(error => (error as Error).message)).toEqual([
      'live_create_http_401',
      'live_create_http_503',
      'live_create_response_invalid',
      'live_create_response_invalid',
      'live_create_response_invalid',
      'live_create_response_too_large',
    ]);
    expect(JSON.stringify(failures.map(error => (error as Error).message))).not.toContain(FAKE_API_KEY);
    expect(service.unauthorized).toEqual(['/openai/v1/live/sessions']);
  });

  it('stops waiting when the broker aborts its deadline', async () => {
    const hold = service.holdNextCreate();
    const controller = new AbortController();
    const pending = ports().session.create({ session: { model: 'deployment-1' }, sdpOffer: OFFER }, controller.signal);
    const settled = expect(pending).rejects.toThrow();
    controller.abort();
    await settled;
    hold.release();
  });
});

describe('Foundry Live trial transport: sideband', () => {
  const created = async () => {
    const { sessionId } = await ports().session.create({ session: { model: 'deployment-1' }, sdpOffer: OFFER }, never);
    return { sessionId };
  };

  it('carries JSON both ways, and ignores what is not a JSON object', async () => {
    const { sessionId } = await created();
    const invalid: number[] = [];
    const h = handlers();
    const link = await ports({ onInvalidFrame: () => { invalid.push(1); } }).sideband.attach(sessionId, h.value, never);
    link.send({ type: 'response.create' });
    await until(() => service.received(sessionId).length === 1, 'the broker frame');
    expect(service.received(sessionId)).toEqual([{ type: 'response.create' }]);

    service.emit(sessionId, { type: 'session.usage.updated', usage: { total: 1 } });
    service.sendRaw(sessionId, 'not json');
    service.sendRaw(sessionId, '[1,2]');
    service.sendRaw(sessionId, Buffer.from('{"type":"binary"}'), true);
    await until(() => invalid.length === 3, 'three invalid frames');
    expect(h.events).toEqual([{ type: 'session.usage.updated', usage: { total: 1 } }]);
    expect(h.dropped).toEqual([]);
    link.close();
  });

  it('reports a lost sideband once, refuses to send on it, and stays silent about a close it asked for', async () => {
    const { sessionId } = await created();
    const lost = handlers();
    const link = await ports().sideband.attach(sessionId, lost.value, never);
    service.dropSideband(sessionId);
    await until(() => lost.dropped.length === 1, 'the drop');
    expect(() => link.send({ type: 'response.create' })).toThrow('live_sideband_down');

    const ours = handlers();
    const second = await ports().sideband.attach(sessionId, ours.value, never);
    await until(() => service.attached(sessionId), 'the second attach');
    second.close();
    await until(() => !service.attached(sessionId), 'the close to reach the service');
    expect(ours.dropped).toEqual([]);
    expect(lost.dropped).toEqual(['socket closed']);
  });

  it('treats a frame over its size bound as a lost link, and a handler that throws as the host\'s error', async () => {
    const { sessionId } = await created();
    const errors: unknown[] = [];
    const h = handlers();
    const throwing: LiveSidebandHandlers = { event: () => { throw new Error('host bug'); }, dropped: h.value.dropped };
    await ports({ onError: error => errors.push(error), maxFrameBytes: 1024 }).sideband.attach(sessionId, throwing, never);
    service.emit(sessionId, { type: 'ok' });
    await until(() => errors.length === 1, 'the host error');
    service.emit(sessionId, { type: 'big', padding: 'x'.repeat(4096) });
    await until(() => h.dropped.length === 1, 'the size drop');
    expect((errors[0] as Error).message).toBe('host bug');
  });

  it('reports the WebSocket close code of a sideband the service dropped, and none for one the host closed', async () => {
    const { sessionId } = await created();
    const lost = handlers();
    await ports().sideband.attach(sessionId, lost.value, never);
    service.dropSideband(sessionId);
    await until(() => lost.dropped.length === 1, 'the drop');
    expect(lost.codes).toEqual([1006]);

    const closed = handlers();
    const link = await ports().sideband.attach(sessionId, closed.value, never);
    link.close();
    await until(() => !service.attached(sessionId), 'the host close');
    expect(closed.dropped).toEqual([]);
  });

  it('refuses an attach the service refuses, a bad session id and an abort, without a secret in the error', async () => {
    const { sessionId } = await created();
    service.failNextAttach(503);
    await expect(ports().sideband.attach(sessionId, handlers().value, never)).rejects.toThrow('live_sideband_http_503');
    await expect(ports().sideband.attach('fs_unknown', handlers().value, never)).rejects.toThrow(/^live_sideband_http_4\d\d$/u);
    await expect(ports({ credential: () => ({ [FAKE_API_KEY_HEADER]: 'wrong-key' }) }).sideband.attach(sessionId, handlers().value, never)).rejects.toThrow(/^live_sideband_http_4\d\d$/u);
    await expect(ports().sideband.attach('../escape', handlers().value, never)).rejects.toThrow('live_sideband_session_invalid');
    expect(service.unauthorized).toEqual([`/openai/v1/live/sessions/${sessionId}/attach`]);

    const controller = new AbortController();
    controller.abort();
    await expect(ports().sideband.attach(sessionId, handlers().value, controller.signal)).rejects.toThrow('live_sideband_aborted');
    expect(service.attachCount(sessionId)).toBe(0);
  });
});

describe('Foundry Live trial transport: a close that timed out says what it was waiting for', () => {
  it.each([
    ['the credential never answers', 'http', 'token'],
    ['the connection never completes', 'https', 'connect'],
    ['the upgrade is never answered', 'http', 'upgrade'],
  ])('%s', async (_name, scheme, stage) => {
    // Takes bytes and never answers: no TLS hello and no upgrade response.
    let received = 0;
    let released = 0;
    const silent = createServer(socket => {
      socket.on('data', () => { received += 1; });
      socket.on('error', () => undefined);
      socket.on('close', () => { released += 1; });
    });
    await new Promise<void>(resolve => silent.listen(0, '127.0.0.1', resolve));
    const clock = manualClock();
    const stalled = ports({
      baseUrl: `${scheme}://127.0.0.1:${(silent.address() as AddressInfo).port}`,
      ...(stage === 'token' ? { credential: () => new Promise<Record<string, string>>(() => undefined) } : {}),
    });
    const closing = closeLiveSession(stalled.sideband, 'fs-1', { clock, attachMs: 4000, closeMs: 4000 });
    if (stage !== 'token') await until(() => received > 0, 'the first bytes');
    clock.advance(4000);
    expect(await closing).toEqual({ status: 'unconfirmed', why: 'attach_timeout', stage, ...(stage === 'token' ? {} : { tokenMs: 0 }), attempts: 1 });
    if (stage !== 'token') await until(() => released === 1, 'the abandoned socket to close');
    await new Promise(resolve => silent.close(resolve));
  });
});
