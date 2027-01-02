import type { ConversationHistoryMessage, ConversationHistoryPage } from '../core/conversation-store.js';
import { hasCredentialMarker } from '../core/memory-policy.js';

/** Whether Dan has said anything, in Chat or Voice, since a question was asked. It never says whether he answered it. */
export type SinceAsked = 'no_owner_message' | 'owner_conversation' | 'unknown';

const textLimit = 280;

const quoted = (message: ConversationHistoryMessage) => ({
  messageId: message.id,
  sessionId: message.sessionId,
  channel: message.channel,
  role: message.role,
  at: message.at.toISOString(),
  ...(hasCredentialMarker(message.text) ? {} : { text: message.text.slice(0, textLimit) }),
  ...(message.interrupted ? { interrupted: true } : {}),
  ...(message.toolCalls.length ? {
    tools: message.toolCalls.slice(-6).map(({ tool, outcome, status, outcomeUnknown }) =>
      ({ tool, outcome, ...(status ? { status } : {}), ...(outcomeUnknown ? { outcomeUnknown } : {}) })),
  } : {}),
});

/** Reads one page of stored conversation as evidence about earlier questions; `undefined` when it could not be read. */
export function questionHistory(page: ConversationHistoryPage | undefined, proactiveMessageIds: ReadonlySet<string>) {
  // A proactive delivery is Jarvis reaching out, not a reply to anything Dan said.
  const after = (messageId: string) => page?.messages.filter(message =>
    BigInt(message.id) > BigInt(messageId) && !proactiveMessageIds.has(message.id)) ?? [];
  const exchanges = (messageId: string) => {
    const found: ConversationHistoryMessage[][] = [];
    for (const message of after(messageId)) {
      if (message.role === 'dan') found.push([message]);
      else found.at(-1)?.push(message);
    }
    return found;
  };
  return {
    sinceAsked(messageId: string): SinceAsked {
      if (!page) return 'unknown';
      if (after(messageId).some(message => message.role === 'dan')) return 'owner_conversation';
      // A truncated page that starts after the question cannot show that he said nothing.
      return page.nextCursor === null || page.messages.some(message => BigInt(message.id) <= BigInt(messageId))
        ? 'no_owner_message' : 'unknown';
    },
    /** The first two turns after each question, the latest one and the latest that ran tools (at most four), oldest first. */
    excerpt(questionMessageIds: readonly string[]) {
      const picked = new Map<string, ConversationHistoryMessage[]>();
      const owners = new Set<string>();
      for (const messageId of questionMessageIds) {
        const all = exchanges(messageId);
        for (const [asked] of all) owners.add(asked!.id);
        const ranTools = all.filter(exchange => exchange.some(message => message.toolCalls.length));
        const kept = new Set<string>();
        // The latest turn comes before older tool runs: a spoken "no" runs no tool.
        for (const exchange of [...all.slice(0, 2), ...all.slice(-1), ...ranTools.slice(-2).reverse()]) {
          if (kept.size === 4) break;
          kept.add(exchange[0]!.id);
          picked.set(exchange[0]!.id, exchange);
        }
      }
      return {
        messages: [...picked.values()].sort((a, b) => Number(BigInt(a[0]!.id) - BigInt(b[0]!.id)))
          .flatMap(([asked, ...replies]) => [asked!, ...replies.slice(-2)]).map(quoted),
        omittedOwnerMessages: owners.size - picked.size,
      };
    },
  };
}
