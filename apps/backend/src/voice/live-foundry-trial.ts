import { WebSocket } from 'ws';
import type { LiveFrame } from './live-delegation.js';
import type { LiveClock, LiveSessionPort, LiveSidebandHandlers, LiveSidebandLink, LiveSidebandPort } from './live-webrtc.js';

/*
 * TRIAL ONLY: the two ports of the Foundry Live transport broker (live-webrtc.ts) over real HTTP and WebSocket, so both clients
 * have a handshake they can run offline against `live-foundry-fake.testkit.ts`. Only `live-entry-trial.ts` imports this module in
 * production, and it is mounted only when the Live trial deployments are configured (`config.liveTrial`): the relay, the default
 * voice path, auth and the Realtime deployment do not know it exists.
 *
 * It is pinned to the loopback unless `allowRemote` is set, and only `createLiveTrialPorts` (live-entry-trial.ts) sets it, over the
 * Foundry account host of the configured project endpoint. A real Foundry trial resource is Dan's decision
 * (a `gpt-live-1.2` deployment is outside Bicep), and the credential comes from `credential`, injected by the host, never read
 * from the environment here and never written to a log, an error or a frame.
 *
 * ASSUMED, from Microsoft Learn (2026-12-16 to 12-18), and decided only by a real session:
 *  T1 POST `/openai/v1/live/sessions` takes `{session, transport:{type:'webrtc', sdp}}` and answers `{session:{id}, transport:{sdp}}`.
 *  T2 The sideband is `/openai/v1/live/sessions/{id}/attach` over a WebSocket, JSON text frames only, with the same credential.
 *  T3 The session id is an opaque token of letters, digits, `_` and `-`; anything else is refused before it reaches a URL.
 *  T4 The API key or Entra token travels in a header the host chooses; the fake service accepts only the header it is told to expect.
 * Every size here is a PROPOSAL, injected through the options. `closeLiveSession` is what a host does with the broker's `onOrphan`: a
 * bounded attach, `session.close` and wait for `session.closed`, reporting `unconfirmed` rather than assuming the session is over.
 */

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', 'localhost', '[::1]']);
const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const DEFAULT_MAX_RESPONSE_BYTES = 64 * 1024;
const DEFAULT_MAX_FRAME_BYTES = 256 * 1024;
const SESSIONS_PATH = '/openai/v1/live/sessions';

export interface LiveFoundryTrialOptions {
  /** `http://127.0.0.1:<port>` for the fake service. A remote host is refused unless `allowRemote` is set and the scheme is secure. */
  readonly baseUrl: string;
  /** Headers that authenticate one request. Called per request so a token can be renewed; its values are never logged. */
  readonly credential: () => Promise<Readonly<Record<string, string>>> | Readonly<Record<string, string>>;
  /** Not set by any caller in this repository. */
  readonly allowRemote?: boolean;
  readonly maxResponseBytes?: number;
  readonly maxFrameBytes?: number;
  /** A frame the service sent that was not a JSON object. Counted by the host, never forwarded. */
  readonly onInvalidFrame?: () => void;
  /** A host handler that threw while handling a sideband event. */
  readonly onError?: (error: unknown) => void;
}

export interface LiveFoundryTrialPorts {
  readonly session: LiveSessionPort;
  readonly sideband: LiveSidebandPort;
}

/** Returns the parsed base URL or throws. The only gate between this module and a host that is not the loopback. */
export function assertTrialEndpoint(baseUrl: string, allowRemote = false): URL {
  let url: URL;
  try { url = new URL(baseUrl); } catch { throw new Error('live_trial_endpoint_invalid'); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('live_trial_endpoint_invalid');
  if (url.username || url.password || url.search || url.hash || (url.pathname !== '/' && url.pathname !== '')) throw new Error('live_trial_endpoint_invalid');
  if (LOOPBACK_HOSTS.has(url.hostname)) return url;
  if (allowRemote && url.protocol === 'https:') return url;
  throw new Error('live_trial_endpoint_not_loopback');
}

async function readBounded(response: Response, maxBytes: number): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new Error('live_create_response_too_large');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  (typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined);

export function createLiveFoundryTrialPorts(options: LiveFoundryTrialOptions): LiveFoundryTrialPorts {
  const base = assertTrialEndpoint(options.baseUrl, options.allowRemote);
  const maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  const maxFrameBytes = options.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES;

  const session: LiveSessionPort = {
    async create(request, signal) {
      const headers = await options.credential();
      // `redirect: 'error'` keeps a loopback target from handing the credential to another host.
      const response = await fetch(new URL(SESSIONS_PATH, base), {
        method: 'POST',
        redirect: 'error',
        signal,
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({ session: request.session, transport: { type: 'webrtc', sdp: request.sdpOffer } }),
      });
      const text = await readBounded(response, maxResponseBytes);
      // The status only: a provider body or header can carry what must not be logged.
      if (!response.ok) throw new Error(`live_create_http_${response.status}`);
      let body: Record<string, unknown> | undefined;
      try { body = asRecord(JSON.parse(text)); } catch { body = undefined; }
      const sessionId = asRecord(body?.session)?.id;
      const sdpAnswer = asRecord(body?.transport)?.sdp;
      if (typeof sessionId !== 'string' || !SESSION_ID_PATTERN.test(sessionId)) throw new Error('live_create_response_invalid');
      if (typeof sdpAnswer !== 'string' || sdpAnswer.length === 0) throw new Error('live_create_response_invalid');
      return { sessionId, sdpAnswer };
    },
  };

  const sideband: LiveSidebandPort = {
    async attach(sessionId, handlers: LiveSidebandHandlers, signal) {
      if (!SESSION_ID_PATTERN.test(sessionId)) throw new Error('live_sideband_session_invalid');
      const headers = await options.credential();
      if (signal.aborted) throw new Error('live_sideband_aborted');
      const url = new URL(`${SESSIONS_PATH}/${sessionId}/attach`, base);
      url.protocol = base.protocol === 'https:' ? 'wss:' : 'ws:';
      return new Promise<LiveSidebandLink>((resolve, reject) => {
        const socket = new WebSocket(url, { headers: { ...headers }, maxPayload: maxFrameBytes, followRedirects: false });
        let open = false;
        let closedByUs = false;
        const fail = (reason: string) => {
          signal.removeEventListener('abort', onAbort);
          socket.terminate();
          reject(new Error(reason));
        };
        const onAbort = () => fail('live_sideband_aborted');
        signal.addEventListener('abort', onAbort, { once: true });

        const link: LiveSidebandLink = {
          send(frame: LiveFrame) {
            if (socket.readyState !== WebSocket.OPEN) throw new Error('live_sideband_down');
            socket.send(JSON.stringify(frame), error => { if (error) socket.terminate(); });
          },
          close() {
            closedByUs = true;
            socket.close();
          },
        };

        socket.on('open', () => {
          open = true;
          signal.removeEventListener('abort', onAbort);
          resolve(link);
        });
        socket.on('message', (data, isBinary) => {
          let event: Record<string, unknown> | undefined;
          try { event = isBinary ? undefined : asRecord(JSON.parse(data.toString('utf8'))); } catch { event = undefined; }
          if (!event) return options.onInvalidFrame?.();
          // A throwing host handler must not take the process down from inside a socket listener.
          try { handlers.event(event); } catch (error) { options.onError?.(error); }
        });
        // An `error` is always followed by `close`, so the drop is reported once, from `close`.
        socket.on('error', () => { if (!open) fail('live_sideband_unavailable'); });
        socket.on('close', () => {
          if (!open) return fail('live_sideband_unavailable');
          if (!closedByUs) handlers.dropped('socket closed');
        });
      });
    },
  };

  return { session, sideband };
}

export type LiveSessionCloseResult =
  | { readonly status: 'closed'; readonly reason?: string; readonly usage?: Readonly<Record<string, unknown>> }
  | { readonly status: 'unconfirmed'; readonly why: 'attach_failed' | 'send_failed' | 'link_lost' | 'no_confirmation' };

/**
 * Closes a Foundry session the broker could not (its `onOrphan`): attach a fresh sideband, send `session.close`, wait for
 * `session.closed` (its final usage) and close the link either way. Every wait is bounded by the injected clock, and nothing is
 * retried: `unconfirmed` means the host does not know the session is over (it may have expired, or still be billing), and is
 * reported, never presented as closed. The same assumptions as the broker's end apply (W6: how fast `session.close` stops billing).
 */
export function closeLiveSession(
  sideband: LiveSidebandPort,
  sessionId: string,
  bounds: { readonly clock: LiveClock; readonly attachMs: number; readonly closeMs: number },
): Promise<LiveSessionCloseResult> {
  return new Promise(resolve => {
    const abort = new AbortController();
    let link: LiveSidebandLink | undefined;
    let settled = false;
    let cancelTimer: () => void = () => undefined;
    const finish = (result: LiveSessionCloseResult) => {
      if (settled) return;
      settled = true;
      cancelTimer();
      abort.abort();
      try { link?.close(); } catch { /* the link was already down */ }
      resolve(result);
    };
    const handlers: LiveSidebandHandlers = {
      event: event => {
        if (event.type !== 'session.closed') return;
        const usage = typeof event.usage === 'object' && event.usage !== null && !Array.isArray(event.usage) ? event.usage as Record<string, unknown> : undefined;
        finish({ status: 'closed', ...(typeof event.reason === 'string' ? { reason: event.reason } : {}), ...(usage ? { usage } : {}) });
      },
      dropped: () => finish({ status: 'unconfirmed', why: 'link_lost' }),
    };
    cancelTimer = bounds.clock.after(bounds.attachMs, () => finish({ status: 'unconfirmed', why: 'attach_failed' }));
    sideband.attach(sessionId, handlers, abort.signal).then(
      attached => {
        if (settled) {
          attached.close();
          return;
        }
        link = attached;
        cancelTimer();
        cancelTimer = bounds.clock.after(bounds.closeMs, () => finish({ status: 'unconfirmed', why: 'no_confirmation' }));
        try { attached.send({ type: 'session.close' }); } catch { finish({ status: 'unconfirmed', why: 'send_failed' }); }
      },
      () => finish({ status: 'unconfirmed', why: 'attach_failed' }),
    );
  });
}
