import type { ProactiveConversationEvidence, ProactiveToldCheck } from '../../core/conversation-store.js';

// The caller already matched the delivery hash. A source on its own cannot identify a finding.
const evidenceKey = (items: readonly ProactiveConversationEvidence[]) => JSON.stringify([...new Set(items.map(item =>
  JSON.stringify([item.source, item.identity ?? item.ref, item.ref?.startsWith('watch:') ? item.observedAt : item.materialHash ?? item.ref]),
))].sort());

export function toldCheck(input: {
  readonly evidence: readonly ProactiveConversationEvidence[];
  readonly claimed: ReadonlySet<string>;
  readonly scheduledRunId?: string;
}): ProactiveToldCheck | undefined {
  const claimed = input.evidence.some(item => (item.origin ?? 'event') === 'event' && item.ref &&
    (input.claimed.has(item.ref) || item.ref.startsWith('watch:')));
  if (!claimed && !input.scheduledRunId) return undefined;
  const key = evidenceKey(input.evidence);
  return {
    covers(messages) {
      const match = messages.find(message => (!input.scheduledRunId || input.scheduledRunId.toLowerCase() === message.runId.trim().toLowerCase())
        && evidenceKey(message.evidence) === key);
      return match && { ids: [match.messageId], text: match.text };
    },
  };
}
