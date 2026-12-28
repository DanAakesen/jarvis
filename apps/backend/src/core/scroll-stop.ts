import { createHash } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { stopSharedBrowserContinuousScroll } from './browser-agent.js';
import { resolveActiveScrollStop, type ReflexClassifier, type ScrollStopResult } from './reflex.js';
import type { StopMotion } from './work-context.js';
import type { WindowsTurnOrigin } from './windows-origin.js';
import type { WindowsVoiceControlTimingHooks } from '../voice/windows-control-timing.js';

/** One utterance of Dan's, from any transport, that may mean "stop the scroll". */
export interface ScrollStopTurn {
  /** Dan's own words, as the caller already holds them; no classification of them happens here beyond the one Decision call. */
  readonly text: string;
  /** The Windows turn origin of the session: its owner, app, shared tab and share. */
  readonly origin: WindowsTurnOrigin;
  /** The turn the words belong to, local to its Windows session. A repeat of the same turn from the same origin never sends a second stop. */
  readonly turnId: string;
  readonly signal: AbortSignal;
  /** The scroll Dan meant (`scrollMotionAtCue` when he began to speak): a motion, or `null` when none ran. Left out, the scroll running when the stop is sent is stopped. */
  readonly expectedMotion?: StopMotion | null;
  readonly timingHooks?: WindowsVoiceControlTimingHooks;
  /** Read right before the stop is sent, after Decision: false sends nothing. */
  readonly stillWanted?: () => boolean;
  /** Told when Decision took the words as this stop, before it is sent. A replayed turn is not told again. */
  readonly onStopChosen?: (wholeRequest: boolean) => void;
}

export type TurnScrollStopResult = ScrollStopResult & {
  /** True when this is the answer already given for the same turn; nothing was sent again. */
  readonly replayed?: true;
};

/**
 * Stops the continuous scroll running on the origin's shared tab now, if one is, with no Decision: Dan's spoken "Stop" is Stop all
 * (#2762) and ends the scroll whoever started it.
 */
export async function stopRunningSharedScroll(request: FastifyRequest, origin: WindowsTurnOrigin | undefined, signal: AbortSignal): Promise<void> {
  if (!origin?.tabId || !origin.grant) return;
  if (!request.server.workspaceCommands?.windowsBrowserScrollState?.(origin, origin.tabId)?.continuousScrollActive) return;
  await stopSharedBrowserContinuousScroll(request, origin, signal);
}

const turnTtlMs = 120_000;
const maxTurns = 64;
const turns = new Map<string, { readonly at: number; readonly result: Promise<ScrollStopResult> }>();

/** A result a repeat can improve on: the page was never asked, or answered that nothing stopped. */
const retryable = (result: ScrollStopResult): boolean =>
  result.status === 'not_stopped' || (result.status === 'unconfirmed' && !result.outcomeUnknown);

/**
 * The earliest stop a transport other than Chat /steer can ask for while a long lookup runs: Decision resolves Dan's words against
 * one target on the shared tab's running scroll, and the stop goes straight to the Windows app. It never cancels PI, a lookup or any
 * other work and takes no lock the lookup holds. The broker records every confirmed stop, so the result only names it.
 *
 * A turn gets one stop: a repeat of a stop that was confirmed, or that may have taken effect, returns that answer with
 * `replayed` and sends nothing. A result that sent nothing is forgotten at once, so the caller can repeat it.
 */
export function stopSharedScrollForTurn(
  request: FastifyRequest,
  classifier: ReflexClassifier,
  turn: ScrollStopTurn,
): Promise<TurnScrollStopResult> {
  // A local turn id is only unique within one Windows session, so the key names the whole origin: another session, tab, share or
  // Live call (its grant, epoch and call id, which Chat and Voice turns do not have) that reuses the same id gets its own stop and
  // never another's confirmed one. The key is a digest held in memory only, so the share grant is not kept as it was received.
  const { ownerId, clientId, surface, tabId, grant, liveWork } = turn.origin;
  const key = createHash('sha256').update(JSON.stringify([
    ownerId, clientId, surface, tabId ?? null, grant ?? null,
    liveWork?.liveGrantId ?? null, liveWork?.epoch ?? null, liveWork?.callId ?? null, turn.turnId,
  ])).digest('hex');
  const now = Date.now();
  const held = turns.get(key);
  if (held && now - held.at <= turnTtlMs) return held.result.then((result) => ({ ...result, replayed: true as const }));
  turns.delete(key);
  const result = resolveActiveScrollStop(request, classifier, turn.text, turn.origin, turn.signal, {
    ...(turn.timingHooks ? { timingHooks: turn.timingHooks } : {}),
    ...(turn.expectedMotion !== undefined ? { expectedMotion: turn.expectedMotion } : {}),
    ...(turn.stillWanted ? { stillWanted: turn.stillWanted } : {}),
    ...(turn.onStopChosen ? { onStopChosen: turn.onStopChosen } : {}),
  });
  const entry = { at: now, result };
  turns.set(key, entry);
  while (turns.size > maxTurns) turns.delete(turns.keys().next().value!);
  const forget = () => { if (turns.get(key) === entry) turns.delete(key); };
  result.then((settled) => { if (retryable(settled)) forget(); }, forget);
  return result;
}
