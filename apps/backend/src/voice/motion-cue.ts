import type { FastifyRequest } from 'fastify';
import type { WindowsTurnOrigin } from '../core/windows-origin.js';
import type { MotionAtCue } from './tool-contract.js';

/**
 * What Dan could have been looking at when a spoken turn began or a typed Send was accepted: the one continuous scroll running on the
 * shared tab this turn is bound to. Read from the broker's own state, synchronously and once, so it is never refreshed at tool time.
 *
 * - `none`: the tab is readable and nothing scrolls, or this turn's origin reaches no shared tab at all, so a stop it asks for could
 *   only meet a scroll that began after the cue.
 * - `motion`: the scroll the broker names for the cue, with its session, tab and start operation.
 * - `unknown`: the state cannot be read now, or the scroll runs but its start receipt is not recorded yet, so it cannot be named.
 *   That is never `none`: the scroll may be the one Dan meant.
 *
 * A turn with no Windows origin has no cue at all; the absence of a cue never stands for any of these.
 */
export function captureMotionAtCue(request: FastifyRequest, origin: WindowsTurnOrigin | undefined): MotionAtCue | undefined {
  if (!origin) return undefined;
  const tabId = origin.tabId;
  // The same share the core stop resolves for this origin: its own grant, or the one the call's shared tab was granted under.
  const shared = request.sharedScreenContext?.windowsTab;
  const grant = origin.grant ?? (shared && tabId !== undefined && shared.id === tabId ? shared.grant : undefined);
  if (!tabId || !grant || origin.ownerId !== request.principal?.objectId) return { kind: 'none' };
  const broker = request.server.workspaceCommands;
  const state = broker?.windowsBrowserScrollState?.({ ...origin, grant }, tabId);
  if (!state) return { kind: 'unknown' };
  if (!state.continuousScrollActive) return { kind: 'none' };
  return state.motion ? { kind: 'motion', motion: state.motion } : { kind: 'unknown' };
}
