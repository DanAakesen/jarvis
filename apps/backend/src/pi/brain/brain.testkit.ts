import { createHash } from 'node:crypto';
import type {
  ConversationMessage, ConversationSession, ConversationStore, ProactiveConversationEvidence,
} from '../../core/conversation-store.js';
import { changeBasis } from '../watch/picture.js';
import type {
  DeliveredPiActionReceipt, EarlierPiAction, PiActionCheck, PiActionReceipt, PiActionReceiptStore,
} from '../../database/pi-action-receipts.js';
import { VaultWriteConflictError } from '../../vault/github-client.js';
import type { PiVault } from '../area.js';
import type { PiBrainRunResult, PiGateway } from '../gateway.js';
import { piCostDkk } from '../pricing.js';
import { actionSources } from './wake.js';
import { deliveredActionKey } from '../../database/pi-action-receipts.js';
import type { PiBrainRun } from '../turns.js';

/** A vault in memory with the same version rules as the real one: a write needs the current sha, a creation needs none. */
export function memoryVault(options: { failWrites?: () => boolean } = {}): PiVault & { readonly files: Map<string, string> } {
  const files = new Map<string, string>();
  const sha = (content: string) => createHash('sha1').update(`blob ${Buffer.byteLength(content)}\0${content}`).digest('hex');
  return {
    files,
    async read(path) {
      const content = files.get(path);
      return content === undefined ? null : { path, sha: sha(content), content };
    },
    async write(path, content, _message, expected) {
      if (options.failWrites?.()) throw new Error('vault unavailable');
      const current = files.get(path);
      if ((current === undefined) !== (expected === undefined) || (current !== undefined && sha(current) !== expected)) throw new VaultWriteConflictError();
      files.set(path, content);
      return sha(content);
    },
    async tree() { return [...files].map(([path, content]) => ({ path, sha: sha(content) })); },
    async move(from, to, content, expected) {
      if (files.get(from) === undefined || sha(files.get(from)!) !== expected || files.has(to)) throw new VaultWriteConflictError();
      files.delete(from);
      files.set(to, content);
      return sha(content);
    },
  };
}

/** A receipt store in memory with the lease, staleness and coverage rules of the SQL one (`database/pi-action-receipts.ts`). */
export interface MemoryActionReceipts extends PiActionReceiptStore {
  /** The coverage half of `ConversationStore.addProactiveMessage`. Strict with a claim token, like SQL: a mismatch throws number 51003. */
  cover(owner: string, runId: string, actionIds: readonly string[], messageId: string, claimToken?: string): void;
  /** Receipts that are in no stored message yet and not given up. */
  pending(): readonly PiActionReceipt[];
  /** Receipts whose delivery failed until the retry limit, so they are given up (`abandoned_at` in SQL). */
  abandoned(): readonly PiActionReceipt[];
}

export function memoryActionReceipts(owner: string, clock: () => Date = () => new Date(),
  received?: ReadonlyMap<string, Date>, notBefore?: ReadonlyMap<string, Date>,
  digests?: ReadonlySet<string>): MemoryActionReceipts {
  interface Row extends PiActionReceipt {
    ready: Date | null; created: number; createdAt: Date; updated: Date; messageId: string | null; leaseOwner: string | null; leaseUntil: Date | null;
    attempts: number; retryAfter: Date | null; abandoned: boolean;
  }
  const rows = new Map<string, Row>();
  let sequence = 0;
  const lower = (value: string) => value.toLowerCase();
  const ownerId = lower(owner);
  const own = (value: string) => {
    if (lower(value) !== ownerId) throw new TypeError('Invalid PI action receipt owner');
  };
  const pendingRows = () => [...rows.values()].filter(row => row.messageId === null && !row.abandoned);
  const plain = ({ id, runId, tool, certainty, confirmation, jobKey, operationKey }: Row): PiActionReceipt => ({
    id, runId, tool, certainty, confirmation, ...(jobKey ? { jobKey } : {}), ...(operationKey ? { operationKey } : {}),
  });
  const matches = (operationKey: string, sources: readonly string[], except: readonly string[],
    check: Omit<PiActionCheck, 'except'> & { readonly tool: string; readonly runId: string }): EarlierPiAction | undefined => {
    const wanted = new Set(sources.map(lower));
    const skip = new Set(except.map(lower));
    const candidates = (row: Row) => [...wanted].filter(id => id.length === 36 && (row.eventRef
      ? lower(row.eventRef) === id : (!received || (received.has(id) && received.get(id)! <= row.createdAt))
        && (!notBefore?.has(id) || notBefore.get(id)! <= row.createdAt || digests?.has(id))));
    const kind = (row: Row): EarlierPiAction['match'] => {
      const linked = row.runId === lower(check.runId) || row.sources?.some(source => wanted.has(lower(source)) &&
        (source.length === 64 || !row.sources?.some(value => value.length === 64) || !sources.some(value => value.length === 64))) === true;
      // Without event timestamps in this twin, simulate a retained source for an unlinked old receipt.
      if (!row.operationKey && (linked || candidates(row).length > 0)) return 'legacy';
      if (row.operationKey === operationKey && linked) return 'same';
      return undefined;
    };
    const unsure = (row: Row) => Number(row.certainty === 'unconfirmed');
    const found = [...rows.values()]
      .filter(row => row.tool === check.tool && row.certainty !== 'failed' && !skip.has(row.id))
      .flatMap(row => { const match = kind(row); return match ? [{ row, match }] : []; })
      .sort((a, b) => Number(b.match === 'legacy') - Number(a.match === 'legacy') ||
        Number(a.match !== 'same') - Number(b.match !== 'same') || unsure(a.row) - unsure(b.row) ||
        b.row.createdAt.getTime() - a.row.createdAt.getTime() || b.row.created - a.row.created);
    const first = found[0];
    return first && { certainty: first.row.certainty, confirmation: first.row.confirmation, match: first.match,
      ...(first.match === 'legacy' ? { legacyEvents: found.flatMap(({ row, match }) => match !== 'legacy' ? []
        : candidates(row)) } : {}),
      all: found.map(({ row }) => ({ id: row.id, confirmation: row.confirmation })) };
  };
  return {
    async record(action) {
      const { check, ...receipt } = action;
      const id = lower(receipt.id);
      if (rows.has(id)) return undefined;
      // Checked and written without yielding, like the SQL store's locked transaction.
      const earlier = check && receipt.operationKey !== undefined
        ? matches(receipt.operationKey, receipt.sources ?? [], check.except, { ...check, tool: receipt.tool, runId: receipt.runId })
        : undefined;
      if (earlier) return earlier;
      const at = clock();
      rows.set(id, { ...receipt, id, runId: lower(receipt.runId), ready: null, created: sequence += 1, createdAt: at, updated: at,
        messageId: null, leaseOwner: null, leaseUntil: null, attempts: 0, retryAfter: null, abandoned: false });
      return undefined;
    },
    async wasTaskAdded(jobKey, digest) {
      return [...rows.values()].some(row => row.tool === 'vault_task_create' && row.certainty === 'confirmed' &&
        (row.jobKey === jobKey || (digest !== undefined && row.taskDigest === digest)));
    },
    async settle(ownerInput, id, outcome) {
      own(ownerInput);
      const row = rows.get(lower(id));
      if (row && row.messageId === null) Object.assign(row, { eventRef: outcome.eventRef, certainty: outcome.certainty, confirmation: outcome.confirmation, updated: clock() });
    },
    async discard(ownerInput, id, claimToken) {
      own(ownerInput);
      const row = rows.get(lower(id));
      const allowed = row && row.messageId === null &&
        (claimToken ? row.leaseOwner === lower(claimToken) : row.leaseOwner === null);
      if (allowed) rows.delete(row.id);
    },
    async earlierAttempt(ownerInput, operationKey, sources, except, check) {
      own(ownerInput);
      if (check) return matches(operationKey, sources, except, check);
      const wanted = new Set(sources.map(lower));
      const skip = new Set(except.map(lower));
      const unsure = (row: Row) => Number(row.certainty === 'unconfirmed');
      const found = [...rows.values()]
        .filter(row => row.operationKey === operationKey && row.certainty !== 'failed' && !skip.has(row.id) &&
          row.sources?.some(source => wanted.has(lower(source))))
        .sort((a, b) => unsure(a) - unsure(b) || b.createdAt.getTime() - a.createdAt.getTime() || b.created - a.created)[0];
      return found && { certainty: found.certainty, confirmation: found.confirmation };
    },
    async latestDelivered(ownerInput, tools) {
      own(ownerInput);
      const wanted = new Set(tools.map(t => t.trim()).filter(Boolean));
      const latest = new Map<string, { created: number; receipt: DeliveredPiActionReceipt }>();
      for (const row of rows.values()) {
        if (row.messageId === null || !wanted.has(row.tool)) continue;
        const key = deliveredActionKey(plain(row));
        const current = latest.get(key);
        if (!current || row.createdAt.getTime() > current.receipt.createdAt.getTime() ||
            (row.createdAt.getTime() === current.receipt.createdAt.getTime() && row.created > current.created)) {
          latest.set(key, {
            created: row.created,
            receipt: { certainty: row.certainty, confirmation: row.confirmation, createdAt: row.createdAt },
          });
        }
      }
      return new Map([...latest.entries()].map(([key, entry]) => [key, entry.receipt]));
    },
    async hasRecentSucceeded(ownerInput, since) {
      own(ownerInput);
      return [...rows.values()].some(row =>
        row.messageId !== null &&
        (row.certainty === 'confirmed' || row.certainty === 'reported') &&
        row.createdAt.getTime() > since.getTime(),
      );
    },
    async ready(ownerInput, runId) {
      own(ownerInput);
      for (const row of pendingRows()) if (row.runId === lower(runId)) { row.ready ??= clock(); row.updated = clock(); }
    },
    async touch(ownerInput, runId) {
      own(ownerInput);
      for (const row of pendingRows()) if (row.runId === lower(runId) && !row.ready) row.updated = clock();
    },
    async claimReady(ownerInput, now, claimToken, leaseUntil) {
      own(ownerInput);
      const free = (row: Row) => !row.leaseUntil || row.leaseUntil <= now;
      const stale = now.getTime() - 6 * 60_000;
      const first = pendingRows()
        .filter(row => (row.ready || row.updated.getTime() <= stale) && free(row) && (!row.retryAfter || row.retryAfter <= now))
        .sort((a, b) => (a.ready ?? a.updated).getTime() - (b.ready ?? b.updated).getTime() || a.created - b.created)[0];
      if (!first) return null;
      const group = pendingRows().filter(row => row.runId === first.runId && free(row)).sort((a, b) => a.created - b.created);
      for (const row of group) { row.leaseOwner = lower(claimToken); row.leaseUntil = leaseUntil; }
      return { runId: first.runId, claimToken, attempts: Math.max(...group.map(row => row.attempts)), actions: group.map(plain) };
    },
    async release(ownerInput, runId, claimToken, failure) {
      own(ownerInput);
      for (const row of pendingRows()) {
        if (row.runId !== lower(runId) || row.leaseOwner !== lower(claimToken)) continue;
        row.leaseOwner = null; row.leaseUntil = null; row.updated = clock();
        if (failure) {
          row.attempts += 1;
          row.retryAfter = failure.retryAt;
          if (failure.abandon) row.abandoned = true;
        }
      }
    },
    cover(ownerInput, runId, actionIds, messageId, claimToken) {
      const wanted = new Set(actionIds.map(lower));
      const mine = lower(ownerInput) === ownerId
        ? [...rows.values()].filter(row => row.runId === lower(runId) && wanted.has(row.id)) : [];
      const matched = mine.filter(row => row.messageId === null && (claimToken === undefined || row.leaseOwner === lower(claimToken)));
      // A claimed write ends with every id inside this message: newly covered, or covered by an earlier write of the same message.
      const already = mine.filter(row => row.messageId === messageId).length;
      if (claimToken !== undefined && matched.length + already !== wanted.size) {
        throw Object.assign(new Error('PI action receipts changed before delivery'), { number: 51003 });
      }
      for (const row of matched) { row.messageId = messageId; row.leaseOwner = null; row.leaseUntil = null; }
    },
    pending: () => pendingRows().map(plain),
    abandoned: () => [...rows.values()].filter(row => row.messageId === null && row.abandoned).map(plain),
  };
}

/**
 * A conversation store with one chat feed, enough for the brain's messages. `addProactiveMessage` is one transaction like the real
 * one: the message, the reply outbox input and the coverage of `receipts` are all stored, or (a refused claim, `failBeforeCommit`)
 * none of them is.
 */
export function memoryConversations(options: {
  empty?: boolean;
  receipts?: MemoryActionReceipts;
  /** True, or the error to throw, rolls the whole write back. */
  failBeforeCommit?: () => boolean | Error;
  pushDeliveries?: number;
} = {}) {
  const messages: ConversationMessage[] = [];
  const addMessageInputs: Parameters<ConversationStore['addMessage']>[0][] = [];
  const outreach: Array<{ id: string; tier: string; title: string; why: string; category: string; body: string; messageId: string; eventIds: readonly string[] }> = [];
  const proactiveReceipts = new Map<string, {
    ownerObjectId: string;
    runId: string;
    sessionId: string;
    messageId: string;
    textHash: string;
    text: string;
    evidence: readonly ProactiveConversationEvidence[];
    followUpIds: readonly string[];
    actionReceipt: boolean;
    at: Date;
  }>();
  const sessions: ConversationSession[] = options.empty ? [] : [{ id: '7', channel: 'chat', language: 'en', startedAt: new Date('2026-11-01T00:00:00Z'), endedAt: new Date('2026-11-02T00:00:00Z') }];
  if (!options.empty) messages.push({ id: '1', sessionId: '7', role: 'dan', text: 'hi', model: null, at: new Date('2026-11-01T00:00:01Z') });
  const store = {
    getHistory: async () => ({
      messages: messages.slice(-1).map(message => ({ ...message, channel: 'chat', language: 'en', interrupted: false, voiceMinutes: null, toolCalls: [], attachments: [] })),
      nextCursor: null,
    }),
    getSession: async (id: string) => sessions.find(session => session.id === id) ?? null,
    createSession: async () => {
      const session: ConversationSession = { id: String(100 + sessions.length), channel: 'chat', language: 'en', startedAt: new Date(), endedAt: null };
      sessions.push(session);
      return session;
    },
    addMessage: async (input: Parameters<ConversationStore['addMessage']>[0]) => {
      addMessageInputs.push(input);
      const session = sessions.find(candidate => candidate.id === input.sessionId);
      if (!session || (session.endedAt && !input.allowEndedSession)) return null;
      const message: ConversationMessage = { id: String(messages.length + 1), sessionId: input.sessionId, role: input.role, text: input.text, model: input.model, at: new Date() };
      messages.push(message);
      return message;
    },
  } as unknown as Pick<ConversationStore, 'getHistory' | 'getSession' | 'createSession' | 'addMessage'> & {
    addProactiveMessage: NonNullable<ConversationStore['addProactiveMessage']>;
  };
  const reviews = new Map<string, 'scheduled' | 'catchup'>();
  const reviewClaims = new Map<string, string>();
  const deferrals = new Map<string, number>();
  const atomic = async (input: Parameters<NonNullable<ConversationStore['addProactiveMessage']>>[0]) => {
    const key = `${input.ownerObjectId.toLowerCase()}:${input.runId}:${input.textHash}`;
    const cover = (messageId: string) => {
      if (input.actionReceipts?.actionIds.length) {
        options.receipts?.cover(input.ownerObjectId, input.runId, input.actionReceipts.actionIds, messageId, input.actionReceipts.claimToken);
      }
    };
    const existing = proactiveReceipts.get(key);
    if (existing) {
      const message = messages.find((candidate) => candidate.id === existing.messageId);
      if (!message) return { status: 'session_missing' as const, message: null };
      cover(message.id);
      return { status: 'existing' as const, message, evidence: existing.evidence };
    }
    const today = [...proactiveReceipts.values()].filter((receipt) =>
      receipt.ownerObjectId.toLowerCase() === input.ownerObjectId.toLowerCase() &&
      receipt.at >= input.dayStart);
    const earlier = input.toldCheck?.covers([...proactiveReceipts.values()]
      .filter(receipt => receipt.ownerObjectId.toLowerCase() === input.ownerObjectId.toLowerCase() &&
        !receipt.actionReceipt && receipt.textHash === input.textHash)
      .sort((left, right) => right.at.getTime() - left.at.getTime() || Number(right.messageId) - Number(left.messageId)));
    if (earlier) return { status: 'already_told' as const, message: null, earlier };
    if (today.some((receipt) => receipt.textHash === input.textHash)) {
      return { status: 'duplicate' as const, message: null };
    }
    if (!input.actionReceipt && !input.runId.startsWith('azure-cost:') && !input.runId.startsWith('tibo-reset:')
      && !input.runId.startsWith('legacy-tasks:')
      && today.filter(receipt => !receipt.actionReceipt && !receipt.runId.startsWith('azure-cost:') && !receipt.runId.startsWith('tibo-reset:')
        && !receipt.runId.startsWith('legacy-tasks:')).length >= input.maxMessages) {
      return { status: 'daily_limit' as const, message: null, limit: input.maxMessages };
    }
    const session = sessions.find((candidate) => candidate.id === input.sessionId);
    if (!session) return { status: 'session_missing' as const, message: null };
    const inputsBefore = addMessageInputs.length;
    const messagesBefore = messages.length;
    try {
      if (input.replyNotification) {
        addMessageInputs.push({
          sessionId: input.sessionId,
          role: 'jarvis',
          text: input.text,
          model: input.model,
          language: input.language,
          allowEndedSession: true,
          replyNotification: input.replyNotification,
        });
      }
      const message = {
        id: String(messages.length + 1),
        sessionId: input.sessionId,
        role: 'jarvis' as const,
        text: input.text,
        model: input.model,
        at: input.at,
      };
      messages.push(message);
      proactiveReceipts.set(key, {
        ownerObjectId: input.ownerObjectId,
        runId: input.runId,
        sessionId: input.sessionId,
        messageId: message.id,
        textHash: input.textHash,
        text: input.text,
        evidence: input.evidence,
        followUpIds: input.followUpIds,
        actionReceipt: input.actionReceipt === true,
        at: input.at,
      });
      const failure = options.failBeforeCommit?.();
      if (failure) throw failure instanceof Error ? failure : new Error('chat store unavailable');
      cover(message.id);
      if (input.reviewAfter) reviews.set(input.runId, input.reviewAfter);
      const outreachId = input.outreachHistory ? `outreach-${outreach.length + 1}` : undefined;
      if (input.outreachHistory && outreachId) outreach.push({ id: outreachId, ...input.outreachHistory, body: input.text, messageId: message.id });
      return {
        status: 'stored' as const,
        message,
        ...(input.replyNotification && options.pushDeliveries !== undefined ? { pushDeliveries: options.pushDeliveries } : {}),
        ...(outreachId ? { outreachId } : {}),
      };
    } catch (error) {
      addMessageInputs.length = inputsBefore;
      messages.length = messagesBefore;
      proactiveReceipts.delete(key);
      throw error;
    }
  };
  const countProactiveMessagesSince = async (ownerObjectId: string, since: Date) =>
    [...proactiveReceipts.values()].filter((receipt) =>
      receipt.ownerObjectId.toLowerCase() === ownerObjectId.toLowerCase() &&
      receipt.at >= since &&
      !receipt.actionReceipt &&
      !receipt.runId.startsWith('azure-cost:') &&
      !receipt.runId.startsWith('tibo-reset:') &&
      !receipt.runId.startsWith('legacy-tasks:'),
    ).length;
  Object.assign(store, {
    addProactiveMessage: atomic, countProactiveMessagesSince,
    async takeInboxReview(_owner: string, token: string, runId?: string) {
      const existing = [...reviewClaims].find(([, claimed]) => claimed === token);
      if (existing) return { runId: existing[0], trigger: reviews.get(existing[0])! };
      for (const [id, trigger] of [...reviews].sort(([a], [b]) => (deferrals.get(a) ?? 0) - (deferrals.get(b) ?? 0))) {
        if ((deferrals.get(id) ?? 0) >= 3 || reviewClaims.has(id) || (runId && id !== runId)) continue;
        reviewClaims.set(id, token);
        return { runId: id, trigger };
      }
      return undefined;
    },
    async finishInboxReview(_owner: string, token: string, runId: string, deferred = false) {
      if (reviewClaims.get(runId) !== token) return;
      if (deferred) deferrals.set(runId, (deferrals.get(runId) ?? 0) + 1);
      else reviews.delete(runId);
      reviewClaims.delete(runId);
    },
  });
  return { store, messages, sessions, addMessageInputs, proactiveReceipts, outreach };
}

export interface ScriptedWake {
  readonly runId: string;
  readonly body: string;
  readonly run: PiBrainRun;
  readonly estimatedInputTokens: number;
}

/**
 * A stand-in for the model. `decide` plays the agent: it sees the wake text, may use the brain's tools through `run`, and
 * returns its closing statement. Tests use it to prove what the loop does with a decision, not what a real model decides.
 */
export function scriptedGateway(
  decide: (wake: ScriptedWake) => Promise<{
    text: string; tools?: PiBrainRunResult['toolResults']; fail?: boolean; inputTokens?: number; cachedTokens?: number; cacheWriteTokens?: number; outputTokens?: number;
    /** The provider detail of a failed wake, such as `http_429`. */
    detail?: string;
  }>,
): Pick<PiGateway, 'runBrain'> & { readonly wakes: ScriptedWake[] } {
  const wakes: ScriptedWake[] = [];
  return {
    wakes,
    async runBrain(input) {
      const sources = actionSources(input.changes ?? [], input.evidence);
      const run: PiBrainRun = {
        runId: input.runId, sent: [], actions: [], wrote: [], looked: [], startJob: input.startJob, holdsLease: input.holdsLease,
        ...(sources.length ? { sources } : {}),
        basis: new Map(input.changes?.flatMap(e => changeBasis(e).slice(0, 1).map(b => [e.id, b] as const))),
        evidence: input.evidence ? [...input.evidence] : [],
      };
      // Offline proxy: ~16.5k for the harness envelope, plus a conservative 3 UTF-8 bytes per token for replay text.
      const estimatedInputTokens = 16_500 + Math.ceil(Buffer.byteLength(input.body, 'utf8') / 3);
      const wake = { runId: input.runId, body: input.body, run, estimatedInputTokens };
      wakes.push(wake);
      const decision = await decide(wake);
      const usage = { inputTokens: decision.inputTokens ?? estimatedInputTokens, cachedTokens: decision.cachedTokens ?? 0,
        ...(decision.cacheWriteTokens === undefined ? {} : { cacheWriteTokens: decision.cacheWriteTokens }),
        outputTokens: decision.outputTokens ?? 300 };
      const costDkk = piCostDkk(usage);
      return {
        ok: decision.fail !== true, text: decision.text, usage, costDkk, capAccountedDkk: costDkk, costStatus: 'verified', estimated: false, outcome: decision.fail ? 'failed' : 'ok',
        firstTextMs: 900, totalMs: 4_000, toolResults: decision.tools ?? [], run,
        ...(decision.fail ? { error: new (class extends Error { code = 'pi_failed'; detail = decision.detail; })('x') as never } : {}),
      } as PiBrainRunResult;
    },
  };
}
