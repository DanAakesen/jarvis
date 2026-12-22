import { createHash } from 'node:crypto';
import type { GeneratedView } from '@jarvis/contracts';

export interface HtmlDelivery {
  readonly id: string;
  readonly artifactVersion: number;
}

export type HtmlAppView = Extract<GeneratedView, { renderer: 'html-app' }>;

export function isHtmlAppView(view: GeneratedView): view is HtmlAppView {
  return view.renderer === 'html-app';
}

/** The tuple is JSON-encoded so no field can run into its neighbour, whatever characters a window id holds. */
function digest(tuple: readonly (string | number)[]): Buffer {
  return createHash('sha256').update(JSON.stringify(tuple)).digest();
}

/**
 * The identity of one Voice turn showing one exact version of one artifact in one window. It is derived on the server from the
 * owner, the turn (a message id, unique across sessions), the window, the artifact the view shows and the version, so a replay
 * of the same delivery gets the same id and any other turn, version, or artifact in a reused window gets a different one. The
 * owner never appears in it. The window id may be chosen by the model, so it is only one input beside server-held values and
 * is never trusted alone. It is shaped as a version 4 UUID so it is a valid Chat block id: the live frame and the saved block
 * carry the same value.
 */
export function htmlDeliveryId(ownerId: string, turnId: string, viewId: string, artifactId: string, artifactVersion: number): string {
  const bytes = digest(['jarvis-html-delivery:v2', ownerId, turnId, viewId, artifactId.toLowerCase(), artifactVersion]).subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * The saved-history row key. An html-app with a known saved version keeps one row per turn, window, artifact and version.
 * Everything else, including an html-app whose version is unknown, keeps the old one-row-per-window key.
 */
export function voiceWindowSourceItemId(turnId: string, viewId: string, view: GeneratedView, artifactVersion?: number): string {
  if (isHtmlAppView(view) && artifactVersion !== undefined) {
    return 'voice-window:' + digest(['jarvis-html-row:v2', turnId, viewId, view.data.artifactId.toLowerCase(), artifactVersion]).toString('hex');
  }
  return 'voice-window:' + createHash('sha256').update(viewId).digest('hex');
}
