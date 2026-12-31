import { eventSourceSwitch } from '../proactive/events/types.js';
import { sourceIds } from '../proactive/types.js';
import { picturePath } from './watch/picture-path.js';

export interface PiConversationRow {
  readonly agentName: string;
  readonly conversationId: string;
  readonly warmedAt: Date | null;
  readonly contextHash: string | null;
}

export interface PiTurnRecord {
  readonly kind: 'chat' | 'warm' | 'smoke' | 'brain';
  readonly messageId: string | null;
  readonly model: string;
  readonly inputTokens: number;
  readonly cachedTokens: number;
  readonly outputTokens: number;
  readonly costDkk: number;
  /** Explicitly distinguishes verified pricing from turns whose underlying ARM model lacked verified pricing rates. */
  readonly costStatus?: 'verified' | 'unverified';
  readonly firstTextMs: number | null;
  readonly totalMs: number;
  readonly outcome: 'ok' | 'failed' | 'cancelled' | 'timeout';
  readonly activationId?: string | undefined;
  readonly activationType?: 'chat' | 'voice' | 'scheduled' | 'event' | undefined;
  readonly activationSource?: string | null | undefined;
  readonly slotKey?: string | null | undefined;
  readonly stateRevision?: number | null | undefined;
  readonly staleSourceCount?: number | undefined;
  readonly toolCount?: number | undefined;
  readonly actionCount?: number | undefined;
  readonly pushCount?: number | undefined;
  readonly activationResult?: 'action' | 'push' | 'silence' | 'failed' | undefined;
}

export interface PiStoredTurn extends PiTurnRecord { readonly at: Date }

export interface PiSpendSummary {
  readonly costDkk: number;
  readonly turns: number;
  readonly unverifiedTurns?: number;
  readonly unverifiedInputTokens?: number;
  readonly unverifiedOutputTokens?: number;
}

export function piTurnCostStatus(
  turn: Pick<PiTurnRecord, 'costDkk' | 'inputTokens' | 'outputTokens' | 'costStatus'>,
): 'verified' | 'unverified' {
  if (turn.costStatus === 'unverified') return 'unverified';
  if (turn.costStatus === 'verified') return 'verified';
  return turn.costDkk === 0 && (turn.inputTokens > 0 || turn.outputTokens > 0) ? 'unverified' : 'verified';
}

export type PiTurnKind = PiTurnRecord['kind'];
/** The chat engine's own turns. The brain's wakes are a separate budget and never count against the chat cap. */
export const chatTurnKinds: readonly PiTurnKind[] = ['chat', 'warm', 'smoke'];
export const brainTurnKinds: readonly PiTurnKind[] = ['brain'];
/** Everything in the ledger. A watch look is not a kind of its own: it rides inside a `brain` wake. */
export const allTurnKinds: readonly PiTurnKind[] = [...chatTurnKinds, ...brainTurnKinds];

export interface PiMessageRecord {
  readonly ownerObjectId?: string;
  readonly runId: string;
  readonly sessionId: string;
  readonly messageId: string;
  /** SHA-256 of the text, so a repeat can be refused without keeping a second copy of Dan's chat. */
  readonly textHash: string;
  readonly text?: string;
  readonly evidence?: readonly PiProactiveEvidence[];
  readonly followUpIds?: readonly string[];
}

export interface PiProactiveEvidence {
  readonly source: string;
  readonly ref: string | null;
  readonly identity: string | null;
  readonly label: string;
  readonly observedAt: string | null;
  readonly verifiedAt: string;
  readonly origin?: 'event' | 'situation' | 'direct';
  readonly materialHash?: string | null;
  /** Other names the wake prints for this event (its detail's `ref` and `identity`). A citation may use one in place of `ref` or `identity`; the instants must still match. */
  readonly names?: readonly string[];
  /** Delivery already chosen for this matched X post. Set by the provider event only. */
  readonly xWatchRevision?: string;
  readonly xDelivery?: 'inbox_only' | 'already_notified' | 'inbox' | 'push';
  readonly xPostId?: string;
  readonly xWatchIds?: readonly string[];
  /** Every Proactive source the message rested on when it was sent: declared, cited, a watch's basis and its follow-ups. */
  readonly underlyingSources?: readonly string[];
}

/** Evidence from the server's own ledgers, which follows no source switch. */
const unswitchedSources = new Set(['proactive-budget', 'azure-cost']);

/**
 * A rated message's Proactive sources, and whether one may be missing: an unrecognised source, or a message stored without
 * `underlyingSources` that cites a derived watch or a follow-up, which could rest on sources it does not name.
 */
export function voteSources(evidence: readonly PiProactiveEvidence[], followUps: number) {
  const underlying = evidence.flatMap((entry): readonly unknown[] => entry.underlyingSources === undefined ? []
    : Array.isArray(entry.underlyingSources) ? entry.underlyingSources : [null]);
  const sources = [...new Set([...evidence.map(entry => entry.source), ...underlying].map(source =>
    typeof source === 'string' ? eventSourceSwitch(source) ?? source : ''))];
  return {
    sources: sources.filter(Boolean),
    unproven: sources.some(source => !(sourceIds as readonly string[]).includes(source) && !unswitchedSources.has(source)) ||
      (!underlying.length &&
        (followUps > 0 || evidence.some(entry => entry.identity === picturePath && entry.ref?.startsWith('watch:')))),
  };
}

export interface PiProactiveReceipt {
  readonly runId: string;
  readonly evidence: readonly PiProactiveEvidence[];
  readonly at: Date;
}

export interface PiProactiveMessageContext {
  readonly ownerObjectId: string;
  readonly runId: string;
  readonly sessionId: string;
  readonly messageId: string;
  readonly textHash: string;
  readonly text: string;
  readonly evidence: readonly PiProactiveEvidence[];
  readonly followUpIds: readonly string[];
  readonly at: Date;
}

export interface PiProactiveMessageFeedback {
  readonly messageId: string;
  readonly rating: 'useful' | 'wrong';
}

/** One of Dan's votes on a proactive message. An Outreach rating wins over the Chat vote on the same message. */
export interface PiProactiveVote extends PiProactiveMessageFeedback {
  /** Dan's own words, given with an Outreach rating. */
  readonly note: string | null;
  readonly at: Date;
  readonly title: string | null;
  /** The message Dan rated. */
  readonly text: string;
  /** What it was about: every record it cited, with mail's stored From, Subject and Snippet while the record exists. */
  readonly about: readonly { readonly summary: string; readonly content: string | null }[];
  /** Proactive source switches of what it was about. */
  readonly sources: readonly string[];
  /** It cites nothing, or acted on a record that is gone, so its sources cannot all be established. */
  readonly originUnknown: boolean;
}

export const MAX_PROACTIVE_VOTES = 1_000;

export interface PiStore {
  getConversation(owner: string, signal: AbortSignal): Promise<PiConversationRow | null>;
  /** Keeps the stored conversation when it already belongs to this agent; otherwise binds the new one and clears its warm state. */
  bindConversation(owner: string, agentName: string, conversationId: string, signal: AbortSignal): Promise<PiConversationRow>;
  /** Forgets a conversation the provider no longer has, so the next turn starts a fresh one. */
  dropConversation(owner: string, signal: AbortSignal): Promise<void>;
  markWarm(owner: string, contextHash: string, at: Date, signal: AbortSignal): Promise<void>;
  recordTurn(turn: PiTurnRecord, signal: AbortSignal): Promise<void>;
  /** Records pushes delivered for an activation after `recordTurn` ran (e.g. a 07:00 check-in or post-wake action receipt). */
  recordTurnDelivery(activationId: string, addedPushes: number, signal: AbortSignal): Promise<void>;
  /** Spend of the given kinds at or after `from` (UTC month start); failed and cancelled turns count at an estimate when the model had started. */
  spendSince(from: Date, kinds: readonly PiTurnKind[], signal: AbortSignal): Promise<PiSpendSummary>;
  /** The newest turn of the given kinds. */
  lastTurn(kinds: readonly PiTurnKind[], signal: AbortSignal): Promise<PiStoredTurn | null>;
  /** Newest first; used to pause background warm-ups after repeated failures, so the pause survives a restart. */
  recentTurns(limit: number, kinds: readonly PiTurnKind[], signal: AbortSignal): Promise<readonly PiStoredTurn[]>;
  /** The owner's Background PI switch: it wakes only while this is on. Off until the owner turns it on. */
  readBrainSwitch(owner: string, signal: AbortSignal): Promise<{ readonly enabled: boolean; readonly updatedAt: Date | null }>;
  writeBrainSwitch(owner: string, enabled: boolean, at: Date, signal: AbortSignal): Promise<void>;
  /** A chat message the brain sent: the daily limit and the repeat check read these. */
  recordMessage(message: PiMessageRecord, at: Date, signal: AbortSignal): Promise<void>;
  messagesSince(from: Date, signal: AbortSignal, ownerObjectId?: string): Promise<{
    readonly count: number;
    readonly textHashes: readonly string[];
  }>;
  latestProactiveMessage(owner: string, since: Date, signal: AbortSignal): Promise<PiProactiveMessageContext | undefined>;
  /** Bounded newest-first proactive messages for this owner since `since` (at most 8 rows), so an unrelated summary does not hide an earlier structured task alert. */
  recentProactiveMessages?(owner: string, since: Date, limit: number, signal: AbortSignal): Promise<readonly PiProactiveMessageContext[]>;
  /** Recent `azure-cost:*` delivery receipts for this owner, newest first (up to 64 rows), used to deduplicate and recover across restarts. */
  recentAzureCostReceipts(owner: string, since: Date, signal: AbortSignal): Promise<readonly PiProactiveReceipt[]>;
  recordProactiveMessageFeedback(owner: string, messageId: string, rating: PiProactiveMessageFeedback['rating'], at: Date, signal: AbortSignal): Promise<boolean>;
  /** Every vote Dan has cast on a proactive message, newest first, at most `MAX_PROACTIVE_VOTES`. */
  proactiveMessageVotes(owner: string, signal: AbortSignal): Promise<readonly PiProactiveVote[]>;
  recentMorningCheckIns(owner: string, before: Date, signal: AbortSignal): Promise<readonly string[]>;
  /** What PI sent Dan in the three days before `before`, the 07:00 check-ins included: newest first, at most 8, 240 characters each (a check-in names several things). */
  recentOutreach(owner: string, before: Date, signal: AbortSignal): Promise<readonly { readonly at: Date; readonly text: string }[]>;
  /** One look at a standing watch, recorded when the wake records it. The cost is filled in when the wake ends. */
  recordLook(watch: string, runId: string, at: Date, signal: AbortSignal): Promise<void>;
  /** Gives every look of a wake its share of what the wake cost. */
  allocateRunCost(runId: string, perLookDkk: number, signal: AbortSignal): Promise<void>;
  /** Looks and cost per watch since `from`, with the time of the latest look. */
  watchActivity(from: Date, signal: AbortSignal): Promise<readonly { readonly watch: string; readonly looks: number; readonly costDkk: number; readonly lastLookAt: Date }[]>;
}

export function createMemoryPiStore(now: () => Date = () => new Date()): PiStore & { readonly turns: PiStoredTurn[]; readonly messages: (PiMessageRecord & { readonly at: Date })[] } {
  const conversations = new Map<string, PiConversationRow>();
  const turns: PiStoredTurn[] = [];
  const messages: (PiMessageRecord & { at: Date })[] = [];
  const feedback = new Map<string, { owner: string; vote: PiProactiveVote }>();
  const switches = new Map<string, { enabled: boolean; updatedAt: Date }>();
  const looks: { watch: string; runId: string; at: Date; costDkk: number }[] = [];
  return {
    turns, messages,
    async getConversation(owner) { return conversations.get(owner) ?? null; },
    async bindConversation(owner, agentName, conversationId) {
      const existing = conversations.get(owner);
      if (existing?.agentName === agentName) return existing;
      const row = { agentName, conversationId, warmedAt: null, contextHash: null };
      conversations.set(owner, row);
      return row;
    },
    async dropConversation(owner) { conversations.delete(owner); },
    async markWarm(owner, contextHash, at) {
      const row = conversations.get(owner);
      if (row) conversations.set(owner, { ...row, warmedAt: at, contextHash });
    },
    async recordTurn(turn) { turns.push({ ...turn, costStatus: piTurnCostStatus(turn), at: now() }); },
    async recordTurnDelivery(activationId, addedPushes) {
      if (!Number.isInteger(addedPushes) || addedPushes <= 0) return;
      const normalized = activationId.toLowerCase();
      const index = turns.findIndex(turn => turn.activationId?.toLowerCase() === normalized);
      if (index < 0) return;
      const current = turns[index]!;
      turns[index] = {
        ...current,
        pushCount: (current.pushCount ?? 0) + addedPushes,
        activationResult: current.outcome === 'ok' ? 'push' : current.activationResult,
      };
    },
    async spendSince(from, kinds) {
      const inRange = turns.filter(turn => turn.at >= from && kinds.includes(turn.kind));
      let costDkk = 0;
      let unverifiedTurns = 0;
      let unverifiedInputTokens = 0;
      let unverifiedOutputTokens = 0;
      for (const turn of inRange) {
        if (piTurnCostStatus(turn) === 'unverified') {
          unverifiedTurns += 1;
          unverifiedInputTokens += turn.inputTokens;
          unverifiedOutputTokens += turn.outputTokens;
        } else {
          costDkk += turn.costDkk;
        }
      }
      return {
        costDkk,
        turns: inRange.length,
        ...(unverifiedTurns > 0 ? { unverifiedTurns, unverifiedInputTokens, unverifiedOutputTokens } : {}),
      };
    },
    async lastTurn(kinds) { return [...turns].reverse().find(turn => kinds.includes(turn.kind)) ?? null; },
    async recentTurns(limit, kinds) { return [...turns].reverse().filter(turn => kinds.includes(turn.kind)).slice(0, limit); },
    async readBrainSwitch(owner) {
      const row = switches.get(owner);
      return { enabled: row?.enabled ?? false, updatedAt: row?.updatedAt ?? null };
    },
    async writeBrainSwitch(owner, enabled, at) { switches.set(owner, { enabled, updatedAt: at }); },
    async recordMessage(message, at) { messages.push({ ...message, at }); },
    async messagesSince(from, _signal, ownerObjectId) {
      const inRange = messages.filter(message =>
        message.at >= from && (ownerObjectId === undefined ||
          message.ownerObjectId?.toLowerCase() === ownerObjectId.toLowerCase()));
      return { count: inRange.length, textHashes: inRange.map(message => message.textHash) };
    },
    async latestProactiveMessage(owner, since) {
      const record = [...messages].reverse().find((message) =>
        message.ownerObjectId?.toLowerCase() === owner.toLowerCase() && message.at >= since);
      return record ? {
        ...structuredClone(record),
        ownerObjectId: owner.toLowerCase(),
        text: record.text ?? '',
        evidence: [...(record.evidence ?? [])],
        followUpIds: [...(record.followUpIds ?? [])],
      } : undefined;
    },
    async recentProactiveMessages(owner, since, limit) {
      const bounded = Math.max(1, Math.min(8, Math.trunc(limit)));
      return [...messages]
        .reverse()
        .filter((message) =>
          message.ownerObjectId?.toLowerCase() === owner.toLowerCase() && message.at >= since)
        .slice(0, bounded)
        .map((record) => ({
          ...structuredClone(record),
          ownerObjectId: owner.toLowerCase(),
          text: record.text ?? '',
          evidence: [...(record.evidence ?? [])],
          followUpIds: [...(record.followUpIds ?? [])],
        }));
    },
    async recentAzureCostReceipts(owner, since) {
      return [...messages]
        .reverse()
        .filter((message) =>
          message.ownerObjectId?.toLowerCase() === owner.toLowerCase() &&
          message.at >= since &&
          message.runId.startsWith('azure-cost:'))
        .slice(0, 64)
        .map((message) => ({
          runId: message.runId,
          evidence: structuredClone([...(message.evidence ?? [])]),
          at: message.at,
        }));
    },
    async recordProactiveMessageFeedback(owner, messageId, rating, at) {
      owner = owner.toLowerCase();
      const message = messages.find(entry => entry.ownerObjectId?.toLowerCase() === owner && entry.messageId === messageId && entry.text);
      if (!message?.text) return false;
      if (feedback.get(`${owner}:${messageId}`)?.vote.rating === rating) return true;
      const origin = voteSources(message.evidence ?? [], message.followUpIds?.length ?? 0);
      feedback.set(`${owner}:${messageId}`, { owner, vote: { messageId, rating, note: null, at, title: null, text: message.text,
        about: message.evidence?.filter(item => item.origin !== 'direct')
          .map(item => ({ summary: item.label, content: null })) ?? [],
        sources: origin.sources, originUnknown: !message.evidence?.length || origin.unproven } });
      return true;
    },
    async recentMorningCheckIns() { return []; },
    async recentOutreach(owner, before) {
      const from = before.getTime() - 3 * 86_400_000;
      return messages.filter(message => message.ownerObjectId?.toLowerCase() === owner.toLowerCase() && message.text &&
        message.at.getTime() >= from && message.at <= before)
        .sort((a, b) => b.at.getTime() - a.at.getTime()).slice(0, 8)
        .map(message => ({ at: message.at, text: Array.from(message.text!).slice(0, 240).join('') }));
    },
    async proactiveMessageVotes(owner) {
      return [...feedback.values()].filter(entry => entry.owner === owner.toLowerCase())
        .map(({ vote }) => structuredClone(vote))
        .sort((a, b) => b.at.getTime() - a.at.getTime())
        .slice(0, MAX_PROACTIVE_VOTES);
    },
    async recordLook(watch, runId, at) { looks.push({ watch, runId, at, costDkk: 0 }); },
    async allocateRunCost(runId, perLookDkk) { for (const look of looks) if (look.runId === runId) look.costDkk = perLookDkk; },
    async watchActivity(from) {
      const byWatch = new Map<string, { looks: number; costDkk: number; lastLookAt: Date }>();
      for (const look of looks.filter(entry => entry.at >= from)) {
        const row = byWatch.get(look.watch) ?? { looks: 0, costDkk: 0, lastLookAt: look.at };
        row.looks += 1;
        row.costDkk += look.costDkk;
        if (look.at > row.lastLookAt) row.lastLookAt = look.at;
        byWatch.set(look.watch, row);
      }
      return [...byWatch].map(([watch, row]) => ({ watch, ...row }));
    },
  };
}
