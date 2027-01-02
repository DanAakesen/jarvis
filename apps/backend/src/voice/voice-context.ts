import type { ProactiveConversationContext } from '../proactive/conversation-context.js';

/*
 * What every Voice transport (the Realtime relay, the Live trial host) hands a PI turn besides Dan's words: the recent turns of this
 * call and what Jarvis recently told him. It is the one owner of both, so the transports cannot drift apart. Neither builds anything
 * of its own: a transport records only turns it verified, and an empty or unreadable source is an absent note, never a guessed one.
 */

export const MAX_VOICE_HISTORY_ENTRIES = 8;
export const MAX_VOICE_HISTORY_CHARS = 2_000;
/** How long a Voice turn waits for the proactive context before it goes on without one. */
export const VOICE_PROACTIVE_CONTEXT_MS = 1_500;

interface VoiceHistoryEntry {
  readonly id: string;
  readonly role: 'dan' | 'jarvis';
  /** The owner utterance this reply answers, so a late owner transcript is ordered before it. */
  readonly answersId?: string;
  /** A fact about the turn, quoted beside the speaker. */
  readonly note?: string;
  text: string;
  messageId?: string;
}

export interface VoiceHistory {
  /** Records one turn. The same id and role again replaces its text; empty text records nothing. */
  record(role: 'dan' | 'jarvis', id: string, text: string, answersId?: string, note?: string): void;
  /** Ties a recorded turn to the History message it was stored as. With `storedOrder`, a turn of Dan's then takes that place. */
  stored(role: 'dan' | 'jarvis', id: string, messageId: string): void;
  /** The newest turns that fit the bound, oldest first, without the turn `excludeOwnerId` names (the one being answered). */
  format(excludeOwnerId?: string): string | undefined;
  /**
   * Names the History messages of exactly the turns `format` quotes now, so another note does not quote them again. Call the result
   * once their saves are done: a turn is named only from then on.
   */
  quotedMessageIds(excludeOwnerId?: string): () => readonly string[];
}

const storedAfter = (other: string | undefined, messageId: string): boolean =>
  other !== undefined && /^\d+$/u.test(other) && /^\d+$/u.test(messageId) && BigInt(other) > BigInt(messageId);

export function createVoiceHistory(options: { readonly storedOrder?: boolean } = {}): VoiceHistory {
  const history: VoiceHistoryEntry[] = [];
  const quoted = (excludeOwnerId?: string) => {
    const turns: { entry: VoiceHistoryEntry; line: string }[] = [];
    let total = 0;
    for (let index = history.length - 1; index >= 0; index -= 1) {
      const entry = history[index]!;
      if (entry.id === excludeOwnerId) continue;
      const line = `${entry.role === 'dan' ? 'Dan' : 'Jarvis'}${entry.note ? ` (${entry.note})` : ''}: ${entry.text}`;
      if (total + line.length + 1 > MAX_VOICE_HISTORY_CHARS && turns.length > 0) break;
      turns.unshift({ entry, line: line.slice(0, MAX_VOICE_HISTORY_CHARS) });
      total += line.length + 1;
    }
    return turns;
  };
  return {
    record(role, id, text, answersId, note) {
      const trimmed = text.trim();
      if (!trimmed) return;
      const existing = history.find(entry => entry.id === id && entry.role === role);
      if (existing) {
        existing.text = trimmed;
        return;
      }
      const entry: VoiceHistoryEntry = { id, role, text: trimmed, ...(answersId ? { answersId } : {}), ...(note ? { note } : {}) };
      const answeredAt = role === 'dan' ? history.findIndex(other => other.answersId === id) : -1;
      if (answeredAt >= 0) history.splice(answeredAt, 0, entry);
      else history.push(entry);
      while (history.length > MAX_VOICE_HISTORY_ENTRIES) history.shift();
    },
    stored(role, id, messageId) {
      const entry = history.find(other => other.id === id && other.role === role);
      if (!entry) return;
      entry.messageId = messageId;
      if (!options.storedOrder || role !== 'dan') return;
      // Every stored turn of his is placed again, not only this one: an earlier message's id can be named before a later one's.
      for (let index = 0; index < history.length; index += 1) {
        const turn = history[index]!;
        if (turn.role !== 'dan' || turn.messageId === undefined) continue;
        const later = history.findIndex(other => other.role === 'dan' && storedAfter(other.messageId, turn.messageId!));
        if (later >= 0 && later < index) history.splice(later, 0, ...history.splice(index, 1));
      }
    },
    format(excludeOwnerId) {
      const turns = quoted(excludeOwnerId);
      return turns.length > 0 ? turns.map(turn => turn.line).join('\n') : undefined;
    },
    quotedMessageIds(excludeOwnerId) {
      const turns = quoted(excludeOwnerId);
      return () => turns.flatMap(turn => turn.entry.messageId ?? []);
    },
  };
}

/** What is told about a proactive read that gave nothing: only its kind, never the error or any text. */
export type VoiceProactiveFailure = 'timeout' | 'failed';

/**
 * The owner's proactive context for one PI turn, read from the app's own owner-scoped reader. It is bounded (the turn goes on without
 * it after `timeoutMs` and when the call ends), concurrent reads for the same turn share one, and every way of not having it (no reader, an owner the
 * reader does not know, a failure, a timeout, the call ending) is `undefined`: a turn never waits on it past the bound and is never given
 * text that was not read for this owner.
 */
export function createProactiveContextRead(options: {
  readonly reader: () => Pick<ProactiveConversationContext, 'read'> | null | undefined;
  readonly ownerId: string;
  readonly signal: AbortSignal;
  readonly unavailable: (failure: VoiceProactiveFailure) => void;
  readonly timeoutMs?: number;
}): (currentMessageId?: string) => Promise<string | undefined> {
  const timeoutMs = options.timeoutMs ?? VOICE_PROACTIVE_CONTEXT_MS;
  let inFlight: { readonly currentMessageId: string | undefined; readonly pending: Promise<string | undefined> } | undefined;
  // Sentinels that no reader result can equal.
  const TIMED_OUT = Symbol('timeout');
  const CALL_ENDED = Symbol('ended');
  const readOnce = async (reader: Pick<ProactiveConversationContext, 'read'>, currentMessageId: string | undefined): Promise<string | undefined> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let ended: () => void = () => undefined;
    try {
      const text = await Promise.race([
        currentMessageId === undefined ? reader.read(options.ownerId)
          : reader.read(options.ownerId, undefined, currentMessageId),
        new Promise<typeof TIMED_OUT | typeof CALL_ENDED>(resolve => {
          timer = setTimeout(() => resolve(TIMED_OUT), timeoutMs);
          timer.unref();
          ended = () => resolve(CALL_ENDED);
          options.signal.addEventListener('abort', ended, { once: true });
        }),
      ]);
      if (text === CALL_ENDED) return undefined;
      if (text === TIMED_OUT) {
        options.unavailable('timeout');
        return undefined;
      }
      return typeof text === 'string' && text.trim() ? text : undefined;
    } catch {
      if (!options.signal.aborted) options.unavailable('failed');
      return undefined;
    } finally {
      clearTimeout(timer);
      options.signal.removeEventListener('abort', ended);
    }
  };
  return (currentMessageId?: string) => {
    if (options.signal.aborted) return Promise.resolve(undefined);
    const reader = options.reader();
    if (!reader) return Promise.resolve(undefined);
    if (inFlight && inFlight.currentMessageId === currentMessageId) return inFlight.pending;
    const pending: Promise<string | undefined> = readOnce(reader, currentMessageId)
      .finally(() => { if (inFlight?.pending === pending) inFlight = undefined; });
    inFlight = { currentMessageId, pending };
    return pending;
  };
}
