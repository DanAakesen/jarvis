/*
 * The host's side of "Dan stops the device motion a Live call started" (W15), for ONE Live grant. Offline: it holds no socket, no
 * clock and no model, and it decides nothing about speech, tools or the device.
 *
 * What it joins. The Windows stop link (`linkWindowsStopsToLive`, core/windows-live-effect.ts) keeps the motions whose start call
 * carried this grant's `liveWork` stamp and, when the app's accepted receipt says a motion stopped, calls `report`. This file fixes
 * how that link is built and what it reports to:
 *
 *   - `liveWorkName(call)` is what the host's `resolveOwnerWords` puts in `words.windowsOrigin.liveWork`, so the executor's request
 *     reaches `requestWindowsBrowser` with it. The transport stamps the grant and epoch itself on the call it hands to the host and
 *     accepts the stamp only when it names exactly that grant, epoch and call, so nothing a client sends can set it.
 *   - `bindLiveGrantStops` builds the link ONCE for the transport's own grant, and routes the link's `report` only to that
 *     transport's `reportEffect`: epoch and call id repeat across two overlapping grants of one owner, and the report names no grant,
 *     so the transport it goes to is the only thing that scopes it. A second grant has its own binding and its own transport.
 *   - `stop` is Dan's tap-stop of the motion a call started, whether or not that call's own start has returned. The link resolves the
 *     motion against this grant and checks it again at the moment of sending. Resolving or sending is never proof: the motion has
 *     stopped only when the receipt comes back through `report`, and a refusal, a timeout or a cancel leaves it unconfirmed.
 *   - `close` ends the binding when the grant is replaced or revoked. A receipt after it goes nowhere, and `stop` refuses.
 *
 * Stopping the motion is not cancelling the call: a pending call is cancelled through the transport's own stop (`jarvis.live.stop`),
 * and a stop of a call that already returned answers `nothing_running`, which is not "the device stopped". This module never sends
 * either of them for the other.
 */
import { ToolRefusal } from '../core/tool-registry.js';
import type { LiveEffectOutcome, LiveGrantedToolCall, LiveTransport } from './live-webrtc.js';

/** One Live call, named for the device side. Same shape as `LiveWorkName` in core/windows-origin.ts. */
export interface LiveWorkName {
  readonly liveGrantId: string;
  readonly epoch: number;
  readonly callId: string;
}

/** What the link reports for a motion the app's receipt says stopped. Same shape as the link's own report. */
export interface LiveDeviceStoppedReport {
  readonly epoch: number;
  readonly callId: string;
  readonly effect: 'device_stopped';
  readonly receiptId: string;
}

/** The part of the link a host uses. `linkWindowsStopsToLive(channel, binding, report)` returns this shape. */
export interface LiveStopLink {
  stop(owner: string, work: LiveWorkName, signal: AbortSignal): Promise<unknown>;
  stopAll(owner: string, signal: AbortSignal): Promise<void>;
  close(): void;
}

/** `(binding, report) => linkWindowsStopsToLive(channel, binding, report)`: the host closes over its own channel. */
export type LiveStopLinkFactory = (binding: { readonly liveGrantId: string }, report: (report: LiveDeviceStoppedReport) => LiveEffectOutcome) => LiveStopLink;

export interface LiveGrantStopsOptions {
  /** The transport made for the grant. Its grant id is the link's, and it is the only place a report goes. */
  readonly transport: Pick<LiveTransport, 'reportEffect' | 'snapshot'>;
  readonly link: LiveStopLinkFactory;
  /** Host-side only: what the transport answered for a receipt (for example to note it against the stored owner message). */
  readonly onReport?: (report: LiveDeviceStoppedReport, outcome: LiveEffectOutcome) => void;
  /** An `onReport` that threw. It never reaches the other links on the channel, and it changes nothing the transport recorded. */
  readonly onError?: (error: unknown) => void;
}

export interface LiveGrantStops {
  readonly liveGrantId: string;
  /** Dan's tap-stop of the motion this grant's call started. Rejects with a refusal, sending nothing, when there is none. */
  stop(owner: string, work: { readonly epoch: number; readonly callId: string }, signal: AbortSignal): Promise<unknown>;
  /** The same for every motion this grant's calls are still moving. */
  stopAll(owner: string, signal: AbortSignal): Promise<void>;
  /** Idempotent. Call it when the grant's transport is replaced or revoked. */
  close(): void;
}

/**
 * The stamp for one call, from the call exactly as the transport hands it to `resolveOwnerWords`: the grant and epoch are the
 * transport's own, so a host cannot name another grant by accident. Put it in `words.windowsOrigin.liveWork` for the call that may
 * move a Windows device, and nowhere else.
 */
export function liveWorkName(call: Pick<LiveGrantedToolCall, 'grantId' | 'epoch'> & { readonly identity: { readonly callId: string } }): LiveWorkName {
  return { liveGrantId: call.grantId, epoch: call.epoch, callId: call.identity.callId };
}

export function bindLiveGrantStops(options: LiveGrantStopsOptions): LiveGrantStops {
  const { transport } = options;
  const liveGrantId = transport.snapshot().grantId;
  let closed = false;

  const link = options.link({ liveGrantId }, report => {
    if (closed) return 'not_stopped';
    const outcome = transport.reportEffect(report);
    try {
      options.onReport?.(report, outcome);
    } catch (error) {
      options.onError?.(error);
    }
    return outcome;
  });

  return {
    liveGrantId,
    async stop(owner, work, signal) {
      if (closed) throw new ToolRefusal('That Live call has ended, so no stop was sent.');
      return link.stop(owner, { liveGrantId, epoch: work.epoch, callId: work.callId }, signal);
    },
    async stopAll(owner, signal) {
      if (closed) throw new ToolRefusal('That Live call has ended, so no stop was sent.');
      return link.stopAll(owner, signal);
    },
    close() {
      if (closed) return;
      closed = true;
      link.close();
    },
  };
}
