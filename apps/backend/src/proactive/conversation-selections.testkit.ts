import type { ConversationSelectionStore, InboxSubjectBinding } from './conversation-context.js';

export const noBindings: Pick<ConversationSelectionStore, 'binding' | 'removeBindings'> = {
  binding: async () => undefined,
  removeBindings: async () => {},
};

export interface SavedMessage {
  id: string;
  sessionId: string;
  role: string;
  at: Date;
  inboxSubject?: InboxSubjectBinding | undefined;
}

/** Stands in for the message table, which outlives the process that wrote it. */
export function savedBindings(messages: () => Iterable<SavedMessage>):
  Pick<ConversationSelectionStore, 'binding' | 'removeBindings'> {
  return {
    async binding(messageId, since) {
      const all = [...messages()];
      const turn = all.find((message) => message.id === messageId);
      if (!turn) return undefined;
      const bound = all
        .filter((message) => message.sessionId === turn.sessionId && message.role === 'dan' && message.inboxSubject &&
          message.at >= since && BigInt(message.id) <= BigInt(messageId))
        .sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? 1 : -1))[0];
      return bound && { ...bound.inboxSubject!, acceptedAt: bound.at };
    },
    async removeBindings(id, since) {
      for (const message of messages()) {
        const saved = message.inboxSubject;
        if (!saved || message.role !== 'dan' || message.at < since) continue;
        if (saved.id === id || saved.finding?.itemId === id) message.inboxSubject = { ...saved, removed: true };
      }
    },
  };
}
