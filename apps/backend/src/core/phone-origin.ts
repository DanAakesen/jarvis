import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * The iPhone a Voice turn came from. The Voice connection and that phone's workspace stream authenticate with the same owner
 * session, so the session id is the existing binding between them; no client sends anything extra. Without `ownerSessionId` the
 * turn is still an iPhone Voice turn, but no phone can be matched to it, so implicit workspace commands are refused rather than
 * answered on some other device.
 */
export interface PhoneTurnOrigin {
  readonly ownerId: string;
  readonly ownerSessionId?: string;
  /** Opaque phone preview at turn admission. A later model answer cannot target a newer edit. */
  readonly messageDraftRevision?: string;
  /** Bound only by the authenticated Chat request or the Live grant, never supplied by a tool. */
  readonly messages?: { readonly sessionId: string; readonly grantId?: string };
}

// Separate PI tool requests inherit only the origin the authenticated Voice connection bound to that turn's message.
const turns = new Map<string, PhoneTurnOrigin>();

export const phoneTurn = new AsyncLocalStorage<PhoneTurnOrigin | undefined>();

export function bindPhoneTurn(messageId: string, origin: PhoneTurnOrigin) {
  turns.set(messageId, origin);
}

export function releasePhoneTurn(messageId: string) {
  turns.delete(messageId);
}

export function phoneOriginForMessage(ownerId: string, messageId: string, tool?: string): PhoneTurnOrigin | undefined {
  const origin = turns.get(messageId);
  // A Chat Messages binding does not retarget any other workspace command.
  if (origin?.messages && !origin.messages.grantId && tool !== 'draft_message') return undefined;
  return origin?.ownerId === ownerId ? origin : undefined;
}
