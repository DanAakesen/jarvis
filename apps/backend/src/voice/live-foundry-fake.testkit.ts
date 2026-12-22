import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, type RawData, type WebSocket } from 'ws';
import { createLiveTrialSessionConfig } from './live-trial-config.js';
import type { LiveClock } from './live-webrtc.js';

/*
 * A loopback stand-in for the Foundry GPT-Live session service, for offline tests only: `POST /openai/v1/live/sessions` and the
 * sideband upgrade at `/openai/v1/live/sessions/{id}/attach`, with the shapes of Microsoft Learn (2026-12-16 to 12-18) and nothing
 * more. It listens on 127.0.0.1 on a random port, holds no real credential (the key below is fake) and calls nothing outside this
 * process. It is a script for a handshake, not a model of the service: what a real session says, in what order and how fast, is
 * exactly what it does not know (see the W and T assumptions in live-webrtc.ts and live-foundry-trial.ts).
 */

export const FAKE_API_KEY_HEADER = 'api-key';
export const FAKE_API_KEY = 'fake-trial-key-not-a-secret';

const MAX_BODY_BYTES = 256 * 1024;
const ATTACH_PATH = /^\/openai\/v1\/live\/sessions\/([A-Za-z0-9_-]+)\/attach$/u;

/** A valid trial `session` builder with made-up names, for tests that must pass the strict fake's create check. Nothing here is shipped. */
export const fakeTrialSessionConfig = () => createLiveTrialSessionConfig({
  liveDeployment: 'fake-live-deployment',
  instructions: 'test instructions',
  backend: {
    deployment: 'fake-backend-deployment',
    instructions: 'test backend instructions',
    tools: [{ type: 'function', name: 'ask_jarvis', description: 'test tool', parameters: { type: 'object', properties: {} } }],
  },
});

/** Waits for something a real socket does on its own time, up to a bound, so a missing event fails the test instead of hanging it. */
export async function until(check: () => boolean, what: string, limitMs = 3000): Promise<void> {
  const deadline = Date.now() + limitMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise<void>(resolve => setTimeout(resolve, 5));
  }
}

export interface ManualClock extends LiveClock { advance(ms: number): void; pending(): number }

/** A clock that fires a timer only when a test advances it, so a reconnect delay or a close deadline never depends on real time. */
export function manualClock(): ManualClock {
  let now = 0;
  let next = 0;
  const timers = new Map<number, { at: number; run: () => void }>();
  return {
    now: () => now,
    after: (ms, run) => {
      const id = next++;
      timers.set(id, { at: now + ms, run });
      return () => { timers.delete(id); };
    },
    advance(ms) {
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

export interface FakeFoundryOptions {
  /** Whether the SDP answer accepts a video m-line. Default true. */
  readonly answerVideo?: boolean;
  /** Refuse a create whose `session` is not the documented strict config object (Learn: unknown fields are rejected). Default true. */
  readonly strictSession?: boolean;
}

export type FakeCreateFault = { readonly status: number } | 'invalid_json' | 'oversize' | 'bad_session_id' | 'no_sdp';

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const onlyKeys = (value: Record<string, unknown>, allowed: readonly string[]) => Object.keys(value).find(key => !allowed.includes(key));

/**
 * What Microsoft Learn (2026-12-16 to 12-18) allows in `session`: `model` (a deployment name, required), `instructions`,
 * `audio.output.voice` and `delegation`, nothing else. Returns the first problem, or undefined. It follows the documented list, so
 * a body it refuses is outside what the documentation allows; a body it accepts is not thereby accepted by a real service.
 */
export function strictSessionProblem(session: Record<string, unknown>): string | undefined {
  const extra = onlyKeys(session, ['model', 'instructions', 'audio', 'delegation']);
  if (extra) return `unknown_field:${extra}`;
  if (typeof session.model !== 'string' || session.model.length === 0) return 'model_required';
  if (session.instructions !== undefined && typeof session.instructions !== 'string') return 'instructions_not_string';
  if (session.audio !== undefined) {
    const output = isRecord(session.audio) && !onlyKeys(session.audio, ['output']) ? session.audio.output : undefined;
    if (!isRecord(output) || onlyKeys(output, ['voice']) || (output.voice !== undefined && typeof output.voice !== 'string')) return 'audio_invalid';
  }
  const delegation = session.delegation;
  if (delegation === undefined || delegation === null) return undefined;
  if (!isRecord(delegation)) return 'delegation_invalid';
  if (delegation.type === 'client') return onlyKeys(delegation, ['type']) ? 'delegation_invalid' : undefined;
  if (delegation.type !== 'responses' || onlyKeys(delegation, ['type', 'responses'])) return 'delegation_invalid';
  const responses = delegation.responses;
  if (!isRecord(responses) || typeof responses.model !== 'string' || responses.model.length === 0) return 'responses_model_required';
  if (onlyKeys(responses, ['model', 'instructions', 'tools', 'tool_choice', 'parallel_tool_calls', 'service_tier', 'reasoning', 'text'])) return 'responses_field_unknown';
  const { reasoning, text } = responses;
  if (reasoning !== undefined && (!isRecord(reasoning) || onlyKeys(reasoning, ['effort', 'summary']))) return 'responses_reasoning_invalid';
  if (text !== undefined && (!isRecord(text) || onlyKeys(text, ['verbosity']))) return 'responses_text_invalid';
  if (responses.tools === undefined) return undefined;
  if (!Array.isArray(responses.tools)) return 'responses_tools_invalid';
  for (const tool of responses.tools as unknown[]) {
    if (!isRecord(tool)) return 'responses_tool_invalid';
    if (tool.type === 'web_search') continue;
    if (tool.type !== 'function' || onlyKeys(tool, ['type', 'name', 'description', 'parameters']) || typeof tool.name !== 'string') return 'responses_tool_invalid';
  }
  return undefined;
}

export interface FakeFoundryService {
  readonly baseUrl: string;
  /** Every create request that carried the right key, as the service parsed it. */
  readonly creates: Array<{ readonly session: Record<string, unknown>; readonly sdp: string }>;
  /** Creates refused because the `session` was not a valid config object, by the first problem found. They are not in `creates`. */
  readonly invalidSessions: string[];
  /** Requests refused for a missing or wrong key, by path. */
  readonly unauthorized: string[];
  /** Ids of the sessions it created, in order. */
  sessionIds(): string[];
  /** The JSON frames the broker sent on a session's sideband, over every attach. */
  received(sessionId: string): Array<Record<string, unknown>>;
  /** How many times a session's sideband was attached. */
  attachCount(sessionId: string): number;
  /** Whether a session currently has an open sideband socket. */
  attached(sessionId: string): boolean;
  /** Sends one event to the broker on a session's current sideband. */
  emit(sessionId: string, event: Record<string, unknown>): void;
  /** Sends bytes that are not a JSON object: text, or binary. */
  sendRaw(sessionId: string, data: string | Buffer, binary?: boolean): void;
  /** Ends the sideband without a word, as a lost network does. */
  dropSideband(sessionId: string): void;
  /** What Foundry does when a session ends: `session.closed`, then the socket. */
  closeSession(sessionId: string, reason: string, usage?: Record<string, unknown>): void;
  /** The next create answers with a fault instead of a session. */
  failNextCreate(fault: FakeCreateFault): void;
  /** The next create waits until released (or the request is aborted). */
  holdNextCreate(): { release(): void };
  /** The next sideband attach is refused with this status. */
  failNextAttach(status: number): void;
  stop(): Promise<void>;
}

async function readBody(request: IncomingMessage): Promise<string | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) return undefined;
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export async function startFakeFoundry(options: FakeFoundryOptions = {}): Promise<FakeFoundryService> {
  const creates: FakeFoundryService['creates'] = [];
  const invalidSessions: string[] = [];
  const unauthorized: string[] = [];
  const ids: string[] = [];
  const frames = new Map<string, Array<Record<string, unknown>>>();
  const attaches = new Map<string, number>();
  const sockets = new Map<string, WebSocket>();
  const faults: { create: FakeCreateFault[]; holds: Array<Promise<void>>; attach: number[] } = { create: [], holds: [], attach: [] };
  const sockPool = new Set<WebSocket>();

  const authorized = (request: IncomingMessage) => request.headers[FAKE_API_KEY_HEADER] === FAKE_API_KEY;

  const server: Server = createServer((request, response) => {
    const path = new URL(request.url ?? '/', 'http://localhost').pathname;
    const reply = (status: number, body: string) => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(body);
    };
    if (!authorized(request)) {
      unauthorized.push(path);
      request.resume();
      return reply(401, '{"error":"unauthorized"}');
    }
    if (request.method !== 'POST' || path !== '/openai/v1/live/sessions') {
      request.resume();
      return reply(404, '{"error":"not_found"}');
    }
    void (async () => {
      const text = await readBody(request);
      if (text === undefined) return reply(413, '{"error":"too_large"}');
      let body: { session?: unknown; transport?: { type?: unknown; sdp?: unknown } } | undefined;
      try { body = JSON.parse(text) as typeof body; } catch { body = undefined; }
      if (!body || typeof body.session !== 'object' || body.session === null || body.transport?.type !== 'webrtc' || typeof body.transport.sdp !== 'string') {
        return reply(400, '{"error":"bad_request"}');
      }
      if (options.strictSession !== false) {
        const problem = strictSessionProblem(body.session as Record<string, unknown>);
        if (problem) {
          invalidSessions.push(problem);
          return reply(400, JSON.stringify({ error: 'invalid_session', detail: problem }));
        }
      }
      const hold = faults.holds.shift();
      if (hold) await hold;
      if (response.destroyed) return;
      const fault = faults.create.shift();
      if (typeof fault === 'object') return reply(fault.status, '{"error":"fault"}');
      if (fault === 'invalid_json') return reply(200, '{not json');
      if (fault === 'oversize') return reply(200, JSON.stringify({ padding: 'x'.repeat(MAX_BODY_BYTES) }));
      const sessionId = fault === 'bad_session_id' ? '../escape' : `fs_${ids.length + 1}`;
      if (fault !== 'bad_session_id') {
        ids.push(sessionId);
        frames.set(sessionId, []);
        attaches.set(sessionId, 0);
      }
      creates.push({ session: body.session as Record<string, unknown>, sdp: body.transport.sdp });
      // Like a real answerer, a send-only offer is answered receive-only.
      const sdp = body.transport.sdp.replace(/^m=video \d+/mu, options.answerVideo === false ? 'm=video 0' : 'm=video 9')
        .replace(/^a=sendonly(?=\r?$)/gmu, 'a=recvonly');
      reply(200, JSON.stringify({ session: { id: sessionId }, ...(fault === 'no_sdp' ? {} : { transport: { sdp } }) }));
    })();
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_BODY_BYTES });
  server.on('upgrade', (request, socket, head) => {
    const path = new URL(request.url ?? '/', 'http://localhost').pathname;
    const refuse = (status: number) => {
      socket.write(`HTTP/1.1 ${status} Refused\r\nConnection: close\r\n\r\n`);
      socket.destroy();
    };
    if (!authorized(request)) {
      unauthorized.push(path);
      return refuse(401);
    }
    const sessionId = ATTACH_PATH.exec(path)?.[1];
    if (!sessionId || !frames.has(sessionId)) return refuse(404);
    const status = faults.attach.shift();
    if (status) return refuse(status);
    wss.handleUpgrade(request, socket, head, ws => {
      sockPool.add(ws);
      sockets.set(sessionId, ws);
      attaches.set(sessionId, (attaches.get(sessionId) ?? 0) + 1);
      ws.on('message', (data: RawData) => {
        try { frames.get(sessionId)!.push(JSON.parse(data.toString('utf8')) as Record<string, unknown>); } catch { /* a non-JSON frame is not recorded */ }
      });
      ws.on('close', () => { sockPool.delete(ws); if (sockets.get(sessionId) === ws) sockets.delete(sessionId); });
    });
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  const open = (sessionId: string): WebSocket => {
    const ws = sockets.get(sessionId);
    if (!ws) throw new Error(`fake_foundry_no_sideband:${sessionId}`);
    return ws;
  };

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    creates,
    invalidSessions,
    unauthorized,
    sessionIds: () => [...ids],
    received: sessionId => [...(frames.get(sessionId) ?? [])],
    attachCount: sessionId => attaches.get(sessionId) ?? 0,
    attached: sessionId => sockets.has(sessionId),
    emit: (sessionId, event) => open(sessionId).send(JSON.stringify(event)),
    sendRaw: (sessionId, data, binary = false) => open(sessionId).send(data, { binary }),
    dropSideband: sessionId => open(sessionId).terminate(),
    closeSession(sessionId, reason, usage = {}) {
      const ws = open(sessionId);
      ws.send(JSON.stringify({ type: 'session.closed', reason, usage }), () => ws.close());
    },
    failNextCreate: fault => { faults.create.push(fault); },
    holdNextCreate() {
      let release: () => void = () => undefined;
      faults.holds.push(new Promise<void>(resolve => { release = resolve; }));
      return { release: () => release() };
    },
    failNextAttach: status => { faults.attach.push(status); },
    async stop() {
      for (const ws of sockPool) ws.terminate();
      wss.close();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}
