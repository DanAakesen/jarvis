import { createHash } from 'node:crypto';
import type { GeneratedView } from '@jarvis/contracts';

export interface HtmlDelivery {
  readonly id: string;
  readonly artifactVersion: number;
}

export function isHtmlAppView(view: GeneratedView): boolean {
  return view.renderer === 'html-app';
}

/**
 * The identity of one Voice turn showing one exact version of one html-app window. It is derived on the server from the
 * owner, the turn, the window and the version, so a replay of the same turn and version gets the same id and any other turn
 * or version gets a different one. The owner never appears in it and nothing a model supplies feeds it. It is shaped as a
 * version 4 UUID so it is a valid Chat block id: the live frame and the saved block carry the same value.
 */
export function htmlDeliveryId(ownerId: string, turnId: string, viewId: string, artifactVersion: number): string {
  const bytes = createHash('sha256')
    .update(JSON.stringify(['jarvis-html-delivery:v1', ownerId, turnId, viewId, artifactVersion]))
    .digest()
    .subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** The saved-history row key. An html-app keeps one row per turn and version; every other window keeps one row per window. */
export function voiceWindowSourceItemId(turnId: string, viewId: string, view: GeneratedView, artifactVersion?: number): string {
  const key = isHtmlAppView(view) ? `html:${turnId}:${viewId}:${artifactVersion ?? 'latest'}` : viewId;
  return 'voice-window:' + createHash('sha256').update(key).digest('hex');
}
