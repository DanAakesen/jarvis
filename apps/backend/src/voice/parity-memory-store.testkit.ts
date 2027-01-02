import type {
  ConversationChannel, ConversationHistoryMessage, ConversationLanguage, ConversationMessage, ConversationRole,
  ConversationSession, ConversationStore,
} from '../core/conversation-store.js';
import type { ToolCallRecord } from '../core/tool-calls.js';
import { messageDraftWords } from '../core/messages.js';
import { ConversationSubmissionConflictError, ConversationSubmissionReceivedError, isLiveSpeechRow, isRealtimeBookingAnswer, isStoredVoiceAnswer, liveTranscriptQuote, liveTranscriptText } from '../core/conversation-store.js';
import { decideSubmission, type SubmissionReceipt } from '../core/conversation-submissions.js';

/** One stored message with the facts the parity report compares; `replyNotification` is the chat-only durable push. */
export interface StoredMessage extends ConversationMessage {
  readonly channel: ConversationChannel;
  readonly language: ConversationLanguage;
  readonly interrupted: boolean;
  readonly sourceItemId: string | null;
  readonly replyNotification: boolean;
}

export interface MemoryConversationStore extends ConversationStore {
  readonly sessions: ConversationSession[];
  /** Every message of every session, oldest first, by numeric id. */
  readonly messages: StoredMessage[];
  /** Tool calls recorded by the tool route, by owner message id. */
  readonly toolCalls: ToolCallRecord[];
  readonly endedUsage: Array<{ sessionId: string; providerVoiceSeconds?: number | undefined; allowWallClockFallback?: boolean | undefined }>;
}

const baseTime = Date.parse('2026-11-21T22:00:00Z');

/**
 * A conversation store with the same observable rules as the SQL one: numeric ids that only grow, messages that join a
 * live session only, `getHistory` returning the newest page below `before` oldest first, and, except for the Live answer key, no uniqueness on
 * `sourceItemId`, so a duplicate write by the relay or the chat route shows up here instead of being hidden.
 */
export function createMemoryConversationStore(messageClock?: () => Date): MemoryConversationStore {
  const sessions: ConversationSession[] = [];
  const messages: StoredMessage[] = [];
  const toolCalls: ToolCallRecord[] = [];
  const receipts = new Map<string, SubmissionReceipt>();
  const endedUsage: MemoryConversationStore['endedUsage'] = [];
  let nextSession = 7;
  let nextMessage = 100;
  const channelOf = (sessionId: string): ConversationChannel =>
    sessions.find(session => session.id === sessionId)?.channel ?? 'chat';
  const transcript = (message: StoredMessage) => message.role === 'jarvis' && message.channel === 'voice' &&
    message.sourceItemId?.startsWith('live-speech:') && !message.sourceItemId.startsWith('live-speech:ordinary:') &&
    (message.sourceItemId.startsWith('live-speech:unverified:') ||
      toolCalls.some(call => {
        const result = call.result as { activityStatus?: string; status?: string } | null;
        return call.tool === 'calendar_create_events' && (result?.activityStatus ?? result?.status) === 'partial' &&
          messages.some(owner => owner.id === call.messageId && owner.role === 'dan' && owner.sessionId === message.sessionId &&
            BigInt(owner.id) < BigInt(message.id));
      }));
  const history = (message: StoredMessage): ConversationHistoryMessage => ({
    id: message.id, sessionId: message.sessionId, role: message.role, text: message.text, model: message.model, at: message.at,
    ...(transcript(message) ? { provenance: 'live_transcript' as const, text: liveTranscriptText(message.text, message.language) } : {}),
    ...(isLiveSpeechRow(message.channel, message.role, message.sourceItemId) ? { liveSpeech: true as const } : {}),
    ...(message.blocks ? { blocks: message.blocks } : {}),
    ...(message.nativeResults ? { nativeResults: message.nativeResults } : {}),
    ...(message.replyToTurnId ? { replyToTurnId: message.replyToTurnId } : {}),
    channel: message.channel, language: message.language, interrupted: message.interrupted, voiceMinutes: null,
    toolCalls: toolCalls.filter(call => call.messageId === message.id).map((call, index) => ({
      ...(call.tool === 'draft_message' && call.outcome === 'ok' && (call.result as { messageDraft?: string })?.messageDraft
        ? { itemNames: [messageDraftWords((call.result as { messageDraft?: string }).messageDraft)!] } : {}),
      id: String(index + 1), tool: call.tool, outcome: call.outcome, taskId: null,
      ...((call.result as { outcomeUnknown?: unknown } | null)?.outcomeUnknown === true ? { outcomeUnknown: true as const } : {}),
      ...((call.result as { status?: unknown } | null)?.status === 'partial' ? { status: 'partial' as const } : {}),
      ...((call.result as { status?: unknown } | null)?.status === 'not_completed' ? { status: 'not_completed' as const } : {}),
    })),
    attachments: [],
  });

  const store: MemoryConversationStore = {
    sessions, messages, toolCalls, endedUsage,
    async createSession(input) {
      const session: ConversationSession = {
        id: String(nextSession), channel: input.channel, language: input.language,
        startedAt: new Date(baseTime + nextSession), endedAt: null,
      };
      nextSession += 1;
      sessions.push(session);
      return session;
    },
    async getSession(sessionId) { return sessions.find(session => session.id === sessionId) ?? null; },
    async endSession(sessionId, voiceUsage) {
      const index = sessions.findIndex(session => session.id === sessionId);
      if (index === -1) return false;
      const session = sessions[index]!;
      if (session.endedAt === null) {
        sessions[index] = { ...session, endedAt: new Date(baseTime + 60_000) };
        endedUsage.push({
          sessionId, providerVoiceSeconds: voiceUsage?.providerVoiceSeconds, allowWallClockFallback: voiceUsage?.allowWallClockFallback,
        });
      }
      return true;
    },
    async reopenSession(sessionId) {
      const index = sessions.findIndex(session => session.id === sessionId && session.channel === 'voice');
      if (index === -1) return false;
      sessions[index] = { ...sessions[index]!, endedAt: null };
      return true;
    },
    async readSubmission(owner, id) { return receipts.get(owner + ':' + id) ?? null; },
    async addMessage(input) {
      const session = sessions.find(candidate => candidate.id === input.sessionId);
      if (!session || (session.endedAt !== null && input.allowEndedSession !== true)) return null;
      // The SQL store decides under lock and commits both rows together. Keep this section synchronous.
      const { submission } = input;
      if (submission) {
        const existing = receipts.get(submission.owner + ':' + submission.id);
        const decision = decideSubmission(existing, submission.payloadHash, submission.kind === 'voice'
          ? { sessionId: input.sessionId, ...(submission.turnId ? { joins: submission.turnId } : {}) } : undefined);
        if ('replay' in decision) throw new ConversationSubmissionReceivedError(decision.replay);
        if ('conflict' in decision) throw new ConversationSubmissionConflictError(decision.reason);
      }
      if (input.role === 'jarvis' && (input.sourceItemId?.startsWith('live-answer:') || input.sourceItemId?.startsWith('realtime-answer:'))) {
        const rows = messages.filter(message => message.sessionId === input.sessionId);
        if (!rows.some(row => row.role === 'dan' && row.id === input.replyToTurnId)) return null;
        const existing = rows.find(row => row.sourceItemId === input.sourceItemId);
        if (existing) return existing.role === input.role && existing.model === input.model && existing.text === input.text &&
          existing.replyToTurnId === input.replyToTurnId && existing.interrupted === (input.interrupted ?? false) ? existing : null;
      }
      const message: StoredMessage = {
        id: String(nextMessage), sessionId: input.sessionId, role: input.role, text: input.text, model: input.model,
        at: messageClock?.() ?? new Date(baseTime + nextMessage * 1_000),
        channel: session.channel, language: input.language ?? session.language,
        interrupted: input.interrupted ?? false, sourceItemId: input.sourceItemId ?? null,
        replyNotification: input.replyNotification !== undefined,
        ...(input.replyToTurnId ? { replyToTurnId: input.replyToTurnId } : {}),
        ...(input.blocks ? { blocks: input.blocks } : {}),
        ...(input.nativeResults ? { nativeResults: input.nativeResults } : {}),
      };
      nextMessage += 1;
      messages.push(message);
      if (submission) receipts.set(submission.owner + ':' + submission.id, {
        kind: submission.kind, payloadHash: submission.payloadHash, sessionId: input.sessionId,
        messageId: message.id, turnId: submission.turnId ?? message.id,
      });
      return message;
    },
    async updateMessage(input) {
      const index = messages.findIndex(message =>
        message.id === input.messageId && message.sessionId === input.sessionId && message.role === input.role);
      if (index === -1) return null;
      messages[index] = { ...messages[index]!, text: input.text,
        ...(input.replyToTurnId ? { replyToTurnId: input.replyToTurnId } : {}) };
      return messages[index]!;
    },
    async getDanMessageIdBySourceItemId(sourceItemId) {
      return messages.find(message => message.role === 'dan' && message.sourceItemId === sourceItemId)?.id ?? null;
    },
    async getMessageSessionId(messageId) { return messages.find(message => message.id === messageId)?.sessionId ?? null; },
    async saveVoiceWindow(_owner, turnId) {
      const turn = messages.find(message => message.id === turnId && message.role === 'dan');
      return turn !== undefined && channelOf(turn.sessionId) === 'voice';
    },
    async readRecentUserMessages(limit = 5) {
      return messages.filter(message => message.role === 'dan' && channelOf(message.sessionId) === 'chat')
        .map(message => message.text).reverse().slice(0, limit);
    },
    async getHistory({ limit, before, sessionId, excludeLiveTranscripts }) {
      const eligible = messages.filter(message =>
        (!excludeLiveTranscripts || !transcript(message)) &&
        (before === undefined || BigInt(message.id) < BigInt(before)) && (sessionId === undefined || message.sessionId === sessionId));
      const page = eligible.slice(-limit).map(m => {
        const row = history(m);
        if (!excludeLiveTranscripts || m.channel !== 'voice') return row;
        if (isStoredVoiceAnswer(m, m.sourceItemId)) return { ...row, liveAnswer: true as const };
        if (isRealtimeBookingAnswer(m, m.sourceItemId)) return { ...row, realtimeAnswer: true as const };
        return row;
      });
      const quotes = excludeLiveTranscripts ? messages.filter(m => !m.replyToTurnId && transcript(m) &&
        (before === undefined || BigInt(m.id) < BigInt(before)) &&
        page.filter(owner => owner.sessionId === m.sessionId && owner.role === 'dan' && BigInt(owner.id) < BigInt(m.id)).length >= 2)
        .slice(-2).flatMap(liveTranscriptQuote) : [];
      return { messages: page, nextCursor: eligible.length > limit ? page[0]?.id ?? null : null,
        ...(quotes.length ? { liveTranscriptQuotes: quotes } : {}) };
    },
    async getDanMessagesAfter({ sessionId, after, limit }) {
      return messages.filter(message => message.sessionId === sessionId && message.role === 'dan' && BigInt(message.id) > BigInt(after))
        .slice(0, limit).map(message => ({ id: message.id, text: message.text }));
    },
    async searchMessages({ query, from, toExclusive, source, limit }) {
      const words = query.toLowerCase().split(/\s+/u).filter(Boolean);
      const found = messages.filter(message => words.every(word => message.text.toLowerCase().includes(word))
        && (from === undefined || message.at >= from) && (toExclusive === undefined || message.at < toExclusive)
        && (source === undefined || message.channel === source)).reverse();
      return {
        results: found.slice(0, limit).map(message => ({
          messageId: message.id, sessionId: message.sessionId, source: message.channel as 'chat' | 'voice' | 'phone',
          role: message.role, at: message.at.toISOString(),
          ...(transcript(message)
            ? { provenance: 'live_transcript' as const, snippet: liveTranscriptText(message.text, message.language).slice(0, 240) }
            : { snippet: message.text }),
        })),
        hasMore: found.length > limit,
      };
    },
  };
  return store;
}

/** `dan#1`, `jarvis#2` ...: ids by role and order, so two runs with different numeric ids compare equal. */
export function messageRefs(store: MemoryConversationStore, ignored: ReadonlySet<string> = new Set()): Map<string, string> {
  const counts: Record<ConversationRole, number> = { dan: 0, jarvis: 0 };
  const refs = new Map<string, string>();
  for (const message of store.messages.filter(candidate => !ignored.has(candidate.id))) {
    counts[message.role] += 1;
    refs.set(message.id, `${message.role}#${counts[message.role]}`);
  }
  return refs;
}
