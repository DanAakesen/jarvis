import WebSocket from 'ws';
import { until } from './live-foundry-fake.testkit.js';
import { createTypedClient, type TypedClient } from './live-typed-client.testkit.js';

/*
 * The reference client for the `/voice/live` handshake: what an iPhone or Windows client does with each frame of the host entry,
 * written as a small state machine over a real socket so the backend tests drive the same sequence a device does. It is the oracle
 * for the client examples in `live-entry.test.ts`; the native clients port its rules, not its code.
 *
 *   1. Open `/voice/live` with the Voice subprotocol pair `[jarvis.voice.v2, jarvis.auth.<token>]` (an `Authorization` header also
 *      works). Wait for `jarvis.live.entry`; nothing is minted yet and no paid session exists.
 *   2. Send `jarvis.live.offer {sdp}` once. `jarvis.live.ready` carries the grant and the answer; its `{jarvisSessionId, grantId,
 *      epoch}` is the binding every later frame is checked against and every control is built from.
 *   3. `jarvis.live.refused`: `denied` leaves the entry open (send a corrected offer); `fallback` means no Live exists, so the
 *      client uses the ordinary `/voice` route, which it never left. A socket that was lost is a lost call, not a lost conversation:
 *      to return to it, send ONE offer on the new socket with the `jarvisSessionId` of the last `ready`; `conversation_unavailable`
 *      means it cannot be returned to (it ended, belongs to another login or device kind, or is another call's), and only Dan's own
 *      choice then starts a new call, with an offer that names no conversation. A press held for the old call is sent again as it is.
 *   4. `jarvis.live.end` (the End control) at any moment, including before `ready`. `jarvis.live.ended` or a closed socket means
 *      the call is over.
 *   5. A frame stamped with another grant or an older epoch than the binding is stale and ignored: after a new `ready`, the old
 *      epoch's `session.ended` still arrives and must not end the new call.
 *   6. Typed frames carry no binding on the wire (T9): the client stamps each with the latest `ready`, `{jarvisSessionId, grantId,
 *      epoch}`. A typed Send is always an answered turn: `accepted` means Dan's message is saved (nothing more); the answer is a
 *      separate stored message in History, and nothing says it was heard. A Send is never repeated under its id on another call.
 *      An uncertain Send is settled from History only on the storage binding of the press (T6): the account, the conversation of the
 *      call it left on, kind `voice`, its own id in any letter case and a `sourceTurnId`; that is storage and says nothing of speech.
 */
export type Frame = Record<string, unknown>;
export type LiveDeviceState = 'connecting' | 'entry' | 'offering' | 'live' | 'between' | 'refused' | 'ended' | 'closed';

export interface LiveBinding {
  readonly jarvisSessionId: string;
  readonly grantId: string;
  readonly epoch: number;
}

export interface LiveDevice {
  /** Every JSON frame received, in order. */
  readonly frames: readonly Frame[];
  /** Frames dropped as stale: another grant or an older epoch than the binding. */
  readonly stale: readonly Frame[];
  /** `jarvis.live.control.result` by request id. */
  readonly results: ReadonlyMap<string, Frame>;
  /** The SDP answers handed to the peer connection, one per `ready`. */
  readonly answers: readonly string[];
  readonly typed: TypedClient;
  state(): LiveDeviceState;
  binding(): LiveBinding | undefined;
  /** The HTTP status of a refused upgrade. */
  refusedWith(): number | undefined;
  closedWith(): { readonly code: number; readonly reason: string } | undefined;
  types(): string[];
  of(type: string): Frame[];
  waitFor(check: () => boolean, what: string): Promise<void>;
  /**
   * `resume` is the `jarvisSessionId` of an earlier `ready`: it asks to RETURN to that conversation on a new socket. Left out, the
   * offer is a new call. A refused return (`conversation_unavailable`) leaves the entry open and never starts a new call by itself.
   * `windowsOrigin` and `windowsTabGrant` are where Dan says he is, for a Windows call: the host verifies them, never trusts them.
   * `share` is the one source Dan explicitly shares on this offer's video, and `reserveVideo` keeps the video section with nothing
   * shared so he can start a source later in the call; a client sends either only when the entry says `shares` and `reserveVideo`.
   * `homeBriefingRef` is the Home card Dan opened Live from, on a first offer only and only when the entry says `homeBriefingVersion: 1`.
   */
  offer(sdp: string, options?: { readonly resume?: string; readonly onlyIfIdle?: true; readonly windowsOrigin?: unknown; readonly windowsTabGrant?: unknown; readonly homeBriefingRef?: unknown; readonly share?: unknown; readonly reserveVideo?: unknown }): void;
  end(): void;
  /** A control stamped from the current binding. `override` replaces fields to send a deliberately wrong one. */
  control(type: 'jarvis.live.stop' | 'jarvis.live.share' | 'jarvis.live.hangup', fields?: Frame, override?: Frame): string;
  sendTyped(text: string): void;
  sendRaw(data: string): void;
  close(): void;
}

export interface LiveDeviceOptions {
  readonly port: number;
  readonly path?: string;
  readonly protocols?: readonly string[];
  readonly headers?: Record<string, string>;
  readonly newId: () => string;
  /** The account the device is signed in as: a History page read as another account settles nothing. */
  readonly owner: string;
}

export function connectLiveDevice(options: LiveDeviceOptions): LiveDevice {
  const socket = new WebSocket(`ws://127.0.0.1:${options.port}${options.path ?? '/voice/live'}`, [...(options.protocols ?? [])], {
    ...(options.headers ? { headers: options.headers } : {}),
  });
  const frames: Frame[] = [];
  const stale: Frame[] = [];
  const results = new Map<string, Frame>();
  const answers: string[] = [];
  let state: LiveDeviceState = 'connecting';
  let bound: LiveBinding | undefined;
  let sentIn: string | undefined;
  let status: number | undefined;
  let closed: { code: number; reason: string } | undefined;
  let requests = 0;
  const send = (frame: Frame) => {
    // A typed send belongs to the conversation of the call it left on: History names that one, and a new call's conversation never holds it.
    if (frame.type === 'jarvis.voice.input_text' && bound) sentIn = bound.jarvisSessionId;
    socket.send(JSON.stringify(frame));
  };
  const typed = createTypedClient({
    newId: options.newId,
    send,
    owner: options.owner,
    get conversationId() { return sentIn ?? bound?.jarvisSessionId ?? ''; },
  });

  const onFrame = (frame: Frame) => {
    frames.push(frame);
    const type = String(frame.type);
    if (type === 'jarvis.live.entry') { state = 'entry'; return; }
    if (type === 'jarvis.live.ready') {
      bound = { jarvisSessionId: String(frame.jarvisSessionId), grantId: String(frame.grantId), epoch: Number(frame.epoch) };
      answers.push(String(frame.sdpAnswer));
      state = 'live';
      return;
    }
    if (type === 'jarvis.live.refused') { state = frame.status === 'denied' ? 'entry' : 'refused'; return; }
    if (type === 'jarvis.live.ended') { state = 'ended'; return; }
    if (type === 'jarvis.live.control.result') {
      if (typeof frame.requestId === 'string') results.set(frame.requestId, frame);
      return;
    }
    if (type.startsWith('jarvis.voice.')) {
      if (bound) typed.receive(frame, { jarvisSessionId: bound.jarvisSessionId, epoch: bound.epoch, grantId: bound.grantId });
      return;
    }
    // Every broker frame names its grant and epoch; one about another grant or an older epoch is not about this call.
    if (bound && (frame.grantId !== bound.grantId || Number(frame.epoch) < bound.epoch)) { stale.push(frame); return; }
    if (type === 'jarvis.live.session.ended' && state === 'live') state = 'between';
    if (type === 'jarvis.live.session.resumed' || (type === 'jarvis.live.state' && frame.state === 'live')) state = 'live';
  };

  socket.on('message', data => { onFrame(JSON.parse(data.toString('utf8')) as Frame); });
  socket.on('unexpected-response', (_request, response) => { status = response.statusCode; response.resume(); });
  socket.on('error', () => undefined);
  socket.on('close', (code, reason) => {
    closed = { code, reason: reason.toString('utf8') };
    if (state !== 'ended') state = 'closed';
  });

  return {
    frames, stale, results, answers, typed,
    state: () => state,
    binding: () => bound,
    refusedWith: () => status,
    closedWith: () => closed,
    types: () => frames.map(frame => String(frame.type)),
    of: type => frames.filter(frame => frame.type === type),
    waitFor: (check, what) => until(check, what),
    offer(sdp, options) {
      state = 'offering';
      send({
        type: 'jarvis.live.offer',
        sdp,
        ...(options?.resume !== undefined ? { jarvisSessionId: options.resume } : {}),
        ...(options?.onlyIfIdle !== undefined ? { onlyIfIdle: options.onlyIfIdle } : {}),
        ...(options?.windowsOrigin !== undefined ? { windowsOrigin: options.windowsOrigin } : {}),
        ...(options?.windowsTabGrant !== undefined ? { windowsTabGrant: options.windowsTabGrant } : {}),
        ...(options?.homeBriefingRef !== undefined ? { homeBriefingRef: options.homeBriefingRef } : {}),
        ...(options?.share !== undefined ? { share: options.share } : {}),
        ...(options?.reserveVideo !== undefined ? { reserveVideo: options.reserveVideo } : {}),
      });
    },
    end() {
      send({ type: 'jarvis.live.end' });
    },
    control(type, fields = {}, override = {}) {
      requests += 1;
      const requestId = `req-${requests}`;
      send({
        type,
        jarvisSessionId: bound?.jarvisSessionId ?? 'none',
        grantId: bound?.grantId ?? 'none',
        epoch: bound?.epoch ?? 0,
        requestId,
        ...fields,
        ...override,
      });
      return String(override.requestId ?? requestId);
    },
    sendTyped(text) {
      typed.type(text);
      typed.send();
    },
    sendRaw: data => { socket.send(data); },
    close() {
      if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) socket.terminate();
    },
  };
}
