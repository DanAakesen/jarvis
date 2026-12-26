/** A question and everything Jarvis said in answer to it. Interactive Chat reads one exchange at a time. */
export type ExchangeMessage = {
  id: string; role: string; at?: string; sessionId?: string; channel?: string;
  replyToTurnId?: string; sourceTurnId?: string; reminderItemId?: string;
};
export type Exchange<T extends ExchangeMessage = ExchangeMessage> = { id: string; question?: T; replies: T[]; messages: T[] };

/** Two Jarvis messages further apart than this are separate exchanges (for example a proactive message after an answer). */
export const EXCHANGE_GAP_MS = 15 * 60 * 1000;

/**
 * Questions stay in transcript order. Explicit answers follow their own question,
 * even when a later question arrived first. Unlinked notifications stand alone.
 */
export function groupExchanges<T extends ExchangeMessage>(messages: readonly T[]): Exchange<T>[] {
  const groups: Exchange<T>[] = [];
  let current: Exchange<T> | null = null;
  const questions = new Map<string, Exchange<T>>();
  const stream = (row: T) => (row.channel ?? "chat") + ":" + (row.sessionId ?? "");
  const linked = new Set(messages.flatMap(row => row.replyToTurnId ? [row.replyToTurnId] : []));
  const time = (message?: T) => {
    const value = message?.at ? Date.parse(message.at) : NaN;
    return Number.isNaN(value) ? null : value;
  };
  for (const message of messages) {
    if (message.role === "user") {
      current = { id: message.id, question: message, replies: [], messages: [message] };
      groups.push(current);
      questions.set(stream(message) + ":" + message.id, current);
      continue;
    }
    if (message.replyToTurnId) {
      const owner = questions.get(stream(message) + ":" + message.replyToTurnId);
      if (owner) {
        owner.replies.push(message);
        owner.messages.push(message);
      } else {
        groups.push({ id: message.id, replies: [message], messages: [message] });
      }
      continue;
    }
    const previous = current?.replies.at(-1);
    const gap = time(message) !== null && time(previous) !== null ? time(message)! - time(previous)! : 0;
    if (!current || message.reminderItemId || stream(current.messages[0]) !== stream(message) ||
        (current.question && linked.has(current.question.id) && message.id !== "streaming") ||
        (current.replies.length > 0 && gap > EXCHANGE_GAP_MS)) {
      current = { id: message.id, replies: [], messages: [] };
      groups.push(current);
    }
    current.replies.push(message);
    current.messages.push(message);
  }
  return groups;
}

/**
 * Interactive Chat is one scrolling transcript. These helpers turn the measured top of each exchange (distance from the top of the
 * scrolled content) into reading positions, so navigation, the counter and the resting place of the newest exchange agree.
 */
/** Where the scroller rests on an exchange: its start a little below the top edge, never past the end of the content. */
export function exchangeScrollTop(max: number, start: number, lead: number): number {
  return Math.max(0, Math.min(max, start - lead));
}

/** The exchange being read: the last one that starts at or above the reading line. At the very end, a last exchange whose start is in view counts as read. */
export function exchangeAtLine(starts: readonly number[], scrollTop: number, line: number, viewport: number, max: number): number {
  if (starts.length === 0) return -1;
  if (max - scrollTop < 4 && starts[starts.length - 1] < scrollTop + viewport - 40) return starts.length - 1;
  let found = 0;
  for (let i = 0; i < starts.length; i++) if (starts[i] <= scrollTop + line) found = i;
  return found;
}

/** The exchange that holds a message, for jumping to a search result or a reminder. */
export function exchangeOf<T extends ExchangeMessage>(groups: readonly Exchange<T>[], messageId: string | null | undefined): number {
  return messageId ? groups.findIndex(group => group.messages.some(message => message.id === messageId)) : -1;
}
