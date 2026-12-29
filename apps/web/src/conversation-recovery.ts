import { clientFailureCopy } from '@jarvis/contracts';
import type { ChatAttachment } from './chat-attachments';

/** `submissionId` names one press of Send, so the server never stores that press twice. */
export type SavedQueuedMessage = { id: number; text: string; attachments?: ChatAttachment[]; submissionId?: string };
export type SavedFailedTurn = SavedQueuedMessage & { messageId?: string; error: string; partialReply: string; acknowledgment: string };
/** `pending` is what has left the composer and queue without the server confirming it. `composer` is the failed message
 * the composer holds, unchanged since it was put back. */
export type ConversationRecovery = {
  queue: SavedQueuedMessage[]; failedTurns: SavedFailedTurn[]; pending?: SavedQueuedMessage[]; composer?: number;
};
const lifetimeMs = 24 * 60 * 60 * 1000;
// Match the backend's UTF-8 streaming limit, including multibyte replies.
const partialReplyBytes = 512 * 1024;
const snapshotLimit = 2_000_000;
const empty = (): ConversationRecovery => ({ queue: [], failedTurns: [] });
const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/iu;

export function conversationRecoveryKey(backend: string | null, account: string) {
  return `jarvis.chat.recovery.v1:${JSON.stringify([backend, account])}`;
}

export function conversationDraftKey(backend: string | null, account: string) {
  return `jarvis.chat.draft:${JSON.stringify([backend, account])}`;
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function text(value: unknown, max: number): value is string { return typeof value === 'string' && value.length <= max; }
function queued(value: unknown): value is SavedQueuedMessage {
  return object(value) && Number.isSafeInteger(value.id) && Number(value.id) > 0 && text(value.text, 20_000) &&
    (value.language === undefined || value.language === 'da' || value.language === 'en') &&
    (value.submissionId === undefined || typeof value.submissionId === 'string' && uuid.test(value.submissionId)) &&
    (value.attachments === undefined || Array.isArray(value.attachments) && value.attachments.length <= 5 && value.attachments.every(file =>
      object(file) && typeof file.id === 'string' && uuid.test(file.id) &&
      text(file.name, 255) && text(file.contentType, 128) && Number.isSafeInteger(file.size) && Number(file.size) > 0));
}
function failed(value: unknown): value is SavedFailedTurn {
  if (!object(value) || !queued(value)) return false;
  const entry: Record<string, unknown> = value;
  return (entry.messageId === undefined || typeof entry.messageId === 'string' && /^[1-9]\d{0,18}$/u.test(entry.messageId)) &&
    text(entry.error, 10_000) && text(entry.partialReply, partialReplyBytes) &&
    new TextEncoder().encode(entry.partialReply).byteLength <= partialReplyBytes && text(entry.acknowledgment, 2_000);
}

function restore(value: Record<string, unknown>): ConversationRecovery & { pending: SavedQueuedMessage[] } {
  const restoreQueued = ({ id, text, attachments, submissionId }: SavedQueuedMessage): SavedQueuedMessage =>
    ({ id, text, ...(attachments ? { attachments } : {}), ...(submissionId ? { submissionId } : {}) });
  const restoreList = (list: unknown) => Array.isArray(list) ? list.filter(queued).map(restoreQueued) : [];
  const failedTurns = Array.isArray(value.failedTurns) ? value.failedTurns.filter(failed).map(entry => ({
    ...restoreQueued(entry), ...(entry.messageId ? { messageId: entry.messageId } : {}),
    error: entry.error, partialReply: entry.partialReply, acknowledgment: entry.acknowledgment,
  })) : [];
  return {
    queue: restoreList(value.queue),
    failedTurns,
    pending: restoreList(value.pending),
    ...(failedTurns.some(turn => turn.id === value.composer) ? { composer: Number(value.composer) } : {}),
  };
}

export function readConversationRecovery(key: string, now = Date.now()): ConversationRecovery {
  try {
    const raw = sessionStorage.getItem(key);
    if (!raw || raw.length > snapshotLimit) return empty();
    const value: unknown = JSON.parse(raw);
    if (!object(value) || typeof value.savedAt !== 'number' || value.savedAt > now || now - value.savedAt >= lifetimeMs) return empty();
    const { pending, ...saved } = restore(value);
    // What was still on its way when the chat went away has an unknown outcome: never queued, never sent on its own.
    return { ...saved, failedTurns: [...saved.failedTurns, ...pending.map(turn => (
      { ...turn, error: clientFailureCopy.lost_track.chat, partialReply: '', acknowledgment: '' }))] };
  } catch { return empty(); }
}

export function saveConversationRecovery(key: string, value: ConversationRecovery): boolean {
  try {
    const valid = restore(value);
    let complete = valid.queue.length === value.queue.length && valid.failedTurns.length === value.failedTurns.length &&
      valid.pending.length === (value.pending?.length ?? 0);
    if (!valid.queue.length && !valid.failedTurns.length && !valid.pending.length) sessionStorage.removeItem(key);
    else {
      const savedAt = Date.now();
      let serialized = JSON.stringify({ ...valid, savedAt });
      if (serialized.length > snapshotLimit) {
        // Preserve uncertainty warnings and unsent messages before optional partial reply context.
        serialized = JSON.stringify({ ...valid, failedTurns: valid.failedTurns.map(turn => ({ ...turn, partialReply: '' })), savedAt });
        complete = false;
      }
      if (serialized.length > snapshotLimit) serialized = JSON.stringify({ ...valid, failedTurns: [], savedAt });
      if (serialized.length > snapshotLimit) return false;
      sessionStorage.setItem(key, serialized);
    }
    return complete;
  } catch { return false; }
}
