import type { ProactiveConversationEvidence, ProactiveToldCheck, ToldProactiveMessage } from '../../core/conversation-store.js';

/** A message Dan got within this time still counts as having told him about what it cites. */
export const TOLD_WINDOW_MS = 72 * 60 * 60_000;
export const MAX_TOLD_IDS = 30;

/** The change a cited tuple is about: its source, identity and version. A due watch is that watch at its due time. */
function toldKey(entry: ProactiveConversationEvidence): string {
  return entry.ref?.startsWith('watch:')
    ? JSON.stringify(['watch', entry.ref, entry.observedAt])
    : JSON.stringify([entry.source, entry.identity ?? entry.ref, entry.materialHash ?? entry.ref]);
}

/**
 * A retried or second wake words the same finding differently, so the words cannot show a repeat: what the message cites does.
 * It is a repeat when every change it cites from the wake's own work was already told, or, in a retried scheduled run, when
 * everything it cites was told by that run. The model says it is a different finding by naming the earlier messages.
 */
export function toldCheck(input: {
  readonly evidence: readonly ProactiveConversationEvidence[];
  /** The events this wake claimed; a due watch counts without being listed. */
  readonly claimed: ReadonlySet<string>;
  readonly scheduledRunId?: string;
  readonly separateFrom: readonly string[];
  readonly now: Date;
}): ProactiveToldCheck | undefined {
  const own = input.evidence.filter(entry => (entry.origin ?? 'event') === 'event' && entry.ref !== null &&
    (input.claimed.has(entry.ref) || entry.ref.startsWith('watch:')));
  // The tool has resolved these citations to server-owned tuples. Labels, verification times and
  // extra context without a material version cannot turn a repeated finding into a new one.
  const material = input.evidence.filter(entry =>
    (entry.origin === 'situation' && entry.materialHash && entry.identity) ||
    // Only a cited vault_read revision carries a path+revision digest. Rereading it at
    // a different time or adding unrelated unversioned context changes no key.
    (entry.origin === 'direct' && entry.source === 'notes' && /^vault-revision:[a-f0-9]{64}$/u.test(entry.ref ?? '')));
  const claimed = own.length ? [...new Set([...own, ...material].map(toldKey))] : [];
  const cited = input.scheduledRunId === undefined ? [] : [...new Set(input.evidence.map(toldKey))];
  if (!claimed.length && !cited.length) return undefined;
  const separate = new Set(input.separateFrom);
  const run = input.scheduledRunId?.toLowerCase();
  const telling = (keys: readonly string[], messages: readonly ToldProactiveMessage[]) => {
    const told = new Set(messages.flatMap(message => message.evidence.map(toldKey)));
    if (!keys.length || !keys.every(key => told.has(key))) return undefined;
    const found = messages.filter(message => message.evidence.some(entry => keys.includes(toldKey(entry))));
    return { ids: found.slice(0, MAX_TOLD_IDS).map(message => message.messageId), text: found[0]!.text };
  };
  return {
    since: new Date(input.now.getTime() - TOLD_WINDOW_MS),
    covers(messages) {
      const earlier = messages.filter(message => !separate.has(message.messageId));
      return telling(claimed, earlier) ?? telling(cited, earlier.filter(message => message.runId.trim().toLowerCase() === run));
    },
  };
}
