import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { mailDraftIdSchema, mailIdSchema, type MailMessage, type MailSyncState } from '@jarvis/contracts';
import type { GmailSession, GoogleApiClient } from './api-client.js';
import { message, readThread, summarize, matchesView, labels as readLabels, touchedLabels, withoutBinnedDrafts } from './mail-read.js';
import { bodyState, envelope, messageRevision, readMessage, type RawMessage } from './mail-mime.js';
import { needsReply, replyCandidate } from './mail-needs-reply.js';
import { bindMailbox, check, cursor, fault, MailFault, OwnLimit, resume, type Mailbox } from './mail-session.js';
import { connectionOf } from './mail-active.js';
import { quotaUnits, createLimiter, type createCooldown, type Quota } from './mail-throttle.js';
import { isTruncated, tokensFor } from './mail-sync-query.js';
import type { DraftRow, KnownThread, MailSyncStore, MirrorMessage, MirrorThread, StreamName, StreamProgress, SyncState } from './mail-sync-types.js';

type Cooldown = ReturnType<typeof createCooldown>;
export type Outcome = 'more' | 'idle' | 'wait';
export type RefreshScope = 'changes' | 'recent' | 'full' | 'bodies';
/**
 * Result of an explicit refresh aimed at one thread (`bodies` with a thread id):
 * `refreshed` no body is cut short any more, `still_incomplete` Gmail was read and a body is still cut short,
 * `deferred` nothing was read now (backoff, another sync running, rate limit, or still running), `complete` nothing was cut short so no Gmail read was made.
 */
export type BodiesResult = 'refreshed' | 'still_incomplete' | 'deferred' | 'complete';
export interface BodiesOutcome { threadId: string; result: BodiesResult; retryAfterSeconds?: number }
interface BodyTarget { id: string; result?: BodiesResult | 'missing' }

export interface MailSyncOptions {
  owner: string;
  google: GoogleApiClient | undefined;
  store: MailSyncStore;
  quota: Quota;
  cooldown: Cooldown;
  /** Newest threads that make the mirror usable before the whole history is read. */
  recent?: number;
  pageSize?: number;
  /** Threads re-read in one step. */
  batch?: number;
  /** Milliseconds per 40 quota units between Gmail calls. */
  gapMs?: number;
  /** Threads synced at once (default 4). */
  workers?: number;
  /** How long one run keeps working before it hands back. */
  slice?: number;
  /** Idle wait between incremental checks, or after a notification. */
  pollMs?: number;
  /** False in tests and where nothing should start by itself. */
  autoDrive?: boolean;
  now?: () => number;
  random?: () => number;
  /** A thread that cannot be read as mail is skipped and reported here, with a short code and no content. */
  onSkip?: (account: string, threadId: string, code: string) => void;
  onError?: (account: string, code: string) => void;
  /** Gmail confirmed `account` over this connection (the Google grant), so readers can pin to it without another profile call. */
  onBound?: (connection: string | undefined, account: string) => void;
}

const leaseMs = 120_000;
const labelsTtl = 10 * 60_000;
const labelsAfterChange = 60_000;
const labelCountWaitMs = 5000;
const aliasTtl = 10 * 60_000;
const maxPending = 5000;
const maxBackoff = 15 * 60_000;
const minForced = 10_000;
// An explicit `bodies` refresh re-reads at most this many threads and no more often than every `minRevalidate`, so a deterministic or persistent fault cannot turn Refresh into a retry loop.
const revalidateBatch = 20;
const minRevalidate = 60_000;
// An explicit refresh of one thread may re-read it no more often than `minRevalidate`, and an account may start at most `maxTargeted` such reads per `minRevalidate`, whichever threads the owner taps.
const maxTargeted = 10;
const changeKeep = 10_000;
/** Most skipped (unreadable) threads remembered per mailbox; beyond it the mirror can no longer prove any absent thread missing. */
export const maxSkipped = 500;
const attachmentBudget = 512 * 1024 * 1024;
const historyTypes = ['messageAdded', 'messageDeleted', 'labelAdded', 'labelRemoved'];
// Reasons readMessage and the thread reader use for mail that cannot be read, as opposed to a Gmail or network failure.
const unreadable = new Set(['too_large', 'unsupported_encoding', 'incomplete_content', 'invalid_content']);
/** The most drafts read from Gmail's list, ten pages; a longer list is reported partial. */
export const maxDrafts = 1000;

const stream = (): StreamProgress => ({ pageToken: null, done: false, count: 0 });
export const freshState = (): SyncState => ({
  stage: 'recent', historyId: null, generation: 1, seq: 0, floorSeq: 0, sweep: 1,
  streams: { all: stream(), spam: stream(), trash: stream(), drafts: stream() }, draftsRequested: 0, pending: [], skipped: [],
  recentReady: false, historyComplete: false, recovering: false, lastSyncedAt: null, nextAttemptAt: null, failures: 0, error: null,
  labelsAt: null, notifyState: 'off', notifyExpiresAt: null,
});
export const attachmentLimit = attachmentBudget;
/** Gmail's draft list was read after the last change or refresh that could have altered it. */
export const draftsRead = (state: SyncState) => state.streams.drafts.done && state.streams.drafts.listed === state.draftsRequested;

export const syncCursor = (account: string, generation: number, seq: number) => cursor(account + ':sync', `${generation}.${seq}`);
export function readSyncCursor(account: string, value: string) {
  const [generation, seq] = resume(account + ':sync', value).split('.').map(Number);
  check(Number.isSafeInteger(generation) && Number.isSafeInteger(seq) && generation! >= 0 && seq! >= 0, 409, 'stale_cursor');
  return { generation: generation!, seq: seq! };
}

const newer = (a: string, b: string | null) => !b || BigInt(a) > BigInt(b);
const poisoned = (error: unknown) => error instanceof z.ZodError || (error instanceof MailFault && !(error instanceof OwnLimit) && unreadable.has(error.reason));

export function createMailSync(options: MailSyncOptions) {
  const { owner, google, store, quota, cooldown } = options;
  const recent = options.recent ?? 200;
  const pageSize = options.pageSize ?? 100;
  const batch = options.batch ?? 20;
  /** Like boundedMap, but waits for every started worker before it rethrows, so no write outlives the lease. */
  async function settledMap<T>(items: T[], fn: (item: T) => Promise<void>): Promise<void> {
    let index = 0;
    let failure: { error: unknown } | undefined;
    await Promise.all(Array.from({ length: Math.min(options.workers ?? 4, items.length) }, async () => {
      while (!failure && index < items.length) {
        try { await fn(items[index++]!); } catch (error) { failure ??= { error }; }
      }
    }));
    if (failure) throw failure.error;
  }
  const slice = options.slice ?? 4000;
  const pollMs = options.pollMs ?? 30_000;
  const now = options.now ?? Date.now;
  const random = options.random ?? Math.random;
  const holder = randomUUID();
  const limit = createLimiter(2, options.gapMs ?? 150);
  const running = new Map<string, Promise<Outcome>>();
  const wake = new Set<string>();
  const timers = new Map<string, NodeJS.Timeout>();
  const ensured = new Set<string>();
  const lastChecked = new Map<string, number>();
  const lastForced = new Map<string, number>();
  const lastRevalidated = new Map<string, number>();
  const revalidateAfter = new Map<string, { at: number; id: string }>();
  const lastTargeted = new Map<string, number>();
  const targetedAt = new Map<string, number[]>();
  /** Refreshes asked for during a run, each owed one more run after it. */
  const again = new Map<string, RefreshScope>();
  const aliasCache = new Map<string, { set: Set<string>; expires: number }>();
  const counted = new Map<string, { at: number; value: Awaited<ReturnType<MailSyncStore['counts']>> }>();
  const stopper = new AbortController();
  const stamp = (ms: number) => new Date(ms).toISOString();

  interface Context { changed: number; recentOnly: boolean; revalidate?: boolean; skipped: Set<string>; skipDirty: boolean;
    /** Threads already read this run because Gmail no longer lists a draft the mirror holds in them. */
    checked: Set<string> }

  /** Persists the skipped set. Called after each batch, also when the batch failed, so a skip is never lost once its thread left `pending`. */
  async function flushSkips(account: string, ctx: Context) {
    if (!ctx.skipDirty) return;
    ctx.skipDirty = false;
    await store.patch(account, { skipped: [...ctx.skipped] });
  }

  async function aliases(box: Mailbox): Promise<ReadonlySet<string>> {
    const cached = aliasCache.get(box.accountId);
    if (cached && cached.expires > now()) return cached.set;
    const set = new Set([box.email]);
    try {
      const result = await box.call('/settings/sendAs?fields=sendAs(sendAsEmail,isPrimary,verificationStatus)');
      for (const alias of z.array(z.object({ sendAsEmail: z.email(), isPrimary: z.boolean().optional(), verificationStatus: z.string().optional() })).parse(result.sendAs)) {
        if (alias.isPrimary || alias.verificationStatus === 'accepted') set.add(alias.sendAsEmail.toLowerCase());
      }
    } catch (error) {
      if (fault(error).code === 429 || fault(error).code === 403) throw error;
      return set;
    }
    if (aliasCache.size >= 16) aliasCache.delete(aliasCache.keys().next().value!);
    aliasCache.set(box.accountId, { set, expires: now() + aliasTtl });
    return set;
  }

  async function syncThread(box: Mailbox, account: string, id: string, known: KnownThread | undefined, ctx: Context, sweep: number) {
    try {
      await readAndStore(box, account, id, known, ctx, sweep);
      if (ctx.skipped.delete(id)) ctx.skipDirty = true;
    } catch (error) {
      if (!poisoned(error)) throw error;
      ctx.skipped.delete(id);
      ctx.skipped.add(id);
      if (ctx.skipped.size > maxSkipped) ctx.skipped.delete(ctx.skipped.values().next().value!);
      ctx.skipDirty = true;
      options.onSkip?.(account, id, error instanceof MailFault ? error.reason : 'invalid');
    }
  }

  async function readAndStore(box: Mailbox, account: string, id: string, known: KnownThread | undefined, ctx: Context, sweep: number) {
    let entries: RawMessage[];
    let history: string | undefined;
    try {
      ({ entries, history } = await readThread(box, id, known ? 'summary' : 'detail'));
    } catch (error) {
      if (fault(error).code !== 404) throw error;
      // Recorded before the change, so a failed or interrupted run still reads Gmail's draft list again.
      await store.invalidateDrafts(account);
      if (await store.remove(account, id)) ctx.changed++;
      return;
    }
    const historyId = history ?? entries.reduce((max, m) => newer(m.historyId, max) ? m.historyId : max, entries[0]!.historyId);
    // A deleted message or a label change may leave the history position as it was, so each message's revision must match too.
    const unchanged = known?.historyId === historyId && entries.length === known.messages.size &&
      entries.every(m => known.messages.get(m.id)?.revision === messageRevision(box, m));
    if (unchanged && !ctx.revalidate) { await store.stamp(account, [id], sweep); return; }
    const stored = known ? await store.thread(account, id) : undefined;
    const storedBy = new Map(stored?.messages.map(m => [m.messageId, m]));
    // A revalidation re-reads only truncated bodies, whatever the revision; other damage is final for its revision.
    const wanted = (m: RawMessage) => {
      const s = storedBy.get(m.id);
      if (ctx.revalidate) return s !== undefined && isTruncated(s);
      return !s || (s.state === 'unavailable' && s.historyId !== m.historyId);
    };
    const raws = new Map<string, RawMessage>();
    if (!known) for (const m of entries) raws.set(m.id, m);
    else {
      const need = entries.filter(wanted);
      if (ctx.revalidate && !need.length) { await store.stamp(account, [id], sweep); return; }
      if (need.length === 1) {
        const raw = await message(box, need[0]!.id);
        check(raw.threadId === id);
        raws.set(raw.id, raw);
      } else if (need.length > 1) {
        const full = await readThread(box, id, 'detail');
        entries = full.entries;
        for (const m of full.entries) raws.set(m.id, m);
      }
    }
    const messages: MirrorMessage[] = [];
    for (const entry of entries) {
      const raw = raws.get(entry.id);
      const old = storedBy.get(entry.id);
      let body: MailMessage;
      let state: MirrorMessage['state'];
      if (raw) {
        try { body = await readMessage(box, raw); state = bodyState(body); }
        catch (error) {
          if (!(error instanceof MailFault) || error instanceof OwnLimit || !unreadable.has(error.reason)) throw error;
          body = { ...envelope(raw, box), text: '', attachments: [], contentGap: { status: 'unavailable', parts: [{ part: 'text', reason: 'invalid' }] } };
          state = 'unavailable';
        }
      } else { body = { ...old!.message, ...envelope(entry, box) }; state = old!.state; }
      const draft = entry.labelIds.includes('DRAFT') ? { ...summarize(box, [entry]), hasAttachments: body.attachments.length > 0 } : undefined;
      messages.push({ messageId: entry.id, historyId: entry.historyId, at: Date.parse(body.at), labelIds: entry.labelIds, message: body, state, ...(draft ? { draft } : {}) });
    }
    const base = summarize(box, entries);
    const summary = { ...base, hasAttachments: messages.some(m => m.message.attachments.length > 0) || (base.hasAttachments && messages.some(m => m.state === 'unavailable')) };
    const own = await aliases(box);
    const candidate = replyCandidate(box, entries, own);
    let asks = false;
    if (candidate) {
      asks = known?.askMessageId === candidate.id ? known.asks
        : await needsReply(box, entries, own, async mid => { const raw = raws.get(mid) ?? await message(box, mid); check(raw.threadId === id); return raw; });
    }
    // A binned draft must not move its conversation to the top of a list.
    const at = Date.parse(withoutBinnedDrafts(messages).at(-1)!.message.at);
    const thread: MirrorThread = { threadId: id, historyId, summary, at, needsReply: asks, waiting: matchesView(box, entries, 'waiting'),
      askMessageId: candidate?.id ?? null, asks, messages, tokens: tokensFor(summary, messages.map(m => m.message)) };
    if (messages.some(m => m.draft) || stored?.messages.some(m => m.draft)) await store.invalidateDrafts(account);
    await store.put(account, thread, sweep);
    ctx.changed++;
  }

  /** Drops the stored counts Gmail's history may have changed (all when unnamed), so no stale number is served as current. */
  async function forgetCounts(account: string, touched?: ReadonlySet<string>) {
    const stored = await store.labels(account);
    if (stored.length) await store.replaceLabels(account, stored.map(l => !touched || touched.has(l.id) ? { ...l, unread: null } : l));
  }

  /** Reads the label list, every folder total and the owner's label counts not already stored. Returns nothing when a limit left the read to be repeated. */
  async function refreshLabels(box: Mailbox, account: string): Promise<SyncState | undefined> {
    // Only the owner's labels keep a stored count, so a due refresh corrects a total even when history missed the change.
    const known = new Map((await store.labels(account)).flatMap(l => l.type !== 'user' || l.unread === null ? [] : [[l.id, l.unread] as const]));
    let limited = false;
    const { labels } = await readLabels(box, { known, waitMs: labelCountWaitMs, limited: error => { limited = true; cooldown.trip(account, error); } });
    await store.replaceLabels(account, labels);
    if (limited) return undefined;
    // An Inbox count that could not be read is tried again in a minute, not after the full interval.
    const retry = labels.some(l => l.id === 'INBOX' && l.unread === null) ? labelsTtl - labelsAfterChange : 0;
    return store.patch(account, { labelsAt: stamp(now() - retry) });
  }

  async function recover(box: Mailbox, account: string, state: SyncState): Promise<SyncState> {
    await forgetCounts(account);
    return store.patch(account, { sweep: state.sweep + 1, recovering: true, historyComplete: false, stage: 'history', historyId: resume(box.accountId, box.syncCursor),
      streams: { all: stream(), spam: stream(), trash: stream(), drafts: stream() }, pending: [], skipped: [], labelsAt: null });
  }

  async function incremental(box: Mailbox, account: string, state: SyncState): Promise<SyncState> {
    if (!state.historyId) return state;
    const changed = new Set<string>();
    let touched: Set<string> | undefined = new Set();
    const changedMessage = 'message(threadId,labelIds)';
    const params = new URLSearchParams({ startHistoryId: state.historyId, maxResults: '500',
      fields: `nextPageToken,historyId,history(messagesAdded(${changedMessage}),messagesDeleted(${changedMessage}),labelsAdded(${changedMessage},labelIds),labelsRemoved(${changedMessage},labelIds))` });
    for (const type of historyTypes) params.append('historyTypes', type);
    const item = z.object({ message: z.object({ threadId: mailIdSchema }) });
    const entry = z.object({ messagesAdded: z.array(item).default([]), messagesDeleted: z.array(item).default([]),
      labelsAdded: z.array(item).default([]), labelsRemoved: z.array(item).default([]) });
    let latest = state.historyId;
    for (let page = 0; ; page++) {
      if (page >= 10) return recover(box, account, state);
      let result;
      try { result = await box.call('/history?' + params, { maxResponseBytes: 5 * 1024 * 1024 }); }
      catch (error) { if (fault(error).code === 404) return recover(box, account, state); throw error; }
      for (const e of z.array(entry).parse(result.history ?? [])) {
        for (const x of [...e.messagesAdded, ...e.messagesDeleted, ...e.labelsAdded, ...e.labelsRemoved]) changed.add(x.message.threadId);
      }
      const found = touchedLabels(result.history);
      touched = touched && found ? new Set([...touched, ...found]) : undefined;
      if (typeof result.historyId === 'string' && /^\d{1,24}$/u.test(result.historyId) && newer(result.historyId, latest)) latest = result.historyId;
      if (typeof result.nextPageToken === 'string') { params.set('pageToken', result.nextPageToken); continue; }
      break;
    }
    lastChecked.set(account, now());
    const pending = [...new Set([...state.pending, ...changed])];
    if (pending.length > maxPending) return recover(box, account, state);
    if (changed.size) await forgetCounts(account, touched);
    return store.patch(account, { historyId: latest, pending, ...(changed.size ? { labelsAt: null } : {}) });
  }

  async function drain(box: Mailbox, account: string, state: SyncState, ctx: Context): Promise<SyncState> {
    const ids = state.pending.slice(0, batch);
    const knownThreads = await store.known(account, ids);
    const done = new Set<string>();
    try {
      await settledMap(ids, async id => { await syncThread(box, account, id, knownThreads.get(id), ctx, state.sweep); done.add(id); });
    } catch (error) {
      await flushSkips(account, ctx);
      await store.patch(account, { pending: state.pending.filter(id => !done.has(id)) });
      throw error;
    }
    await flushSkips(account, ctx);
    return store.patch(account, { pending: state.pending.filter(id => !done.has(id)) });
  }

  const row = z.object({ id: mailIdSchema, historyId: z.unknown().optional() });
  async function list(box: Mailbox, account: string, state: SyncState, name: 'all' | 'spam' | 'trash', pageToken: string | null, ctx: Context) {
    const params = new URLSearchParams({ maxResults: String(pageSize), fields: 'nextPageToken,threads(id,historyId)' });
    if (pageToken) params.set('pageToken', pageToken);
    if (name !== 'all') { params.set('labelIds', name.toUpperCase()); params.set('includeSpamTrash', 'true'); }
    const result = await box.call('/threads?' + params);
    const rows = z.array(row).max(pageSize).default([]).parse(result.threads);
    const knownThreads = await store.known(account, rows.map(r => r.id));
    const unchanged = rows.filter(r => typeof r.historyId === 'string' && knownThreads.get(r.id)?.historyId === r.historyId).map(r => r.id);
    await store.stamp(account, unchanged, state.sweep);
    // A skipped thread is read again when Gmail's history reports a change for it or a full re-list starts over, never on every listing.
    const skip = new Set([...unchanged, ...rows.filter(r => ctx.skipped.has(r.id)).map(r => r.id)]);
    const todo = rows.filter(r => !skip.has(r.id));
    try { await settledMap(todo, r => syncThread(box, account, r.id, knownThreads.get(r.id), ctx, state.sweep)); }
    finally { await flushSkips(account, ctx); }
    return { next: typeof result.nextPageToken === 'string' ? result.nextPageToken : null, count: rows.length };
  }

  /**
   * Gmail's draft list, up to `maxDrafts`. Each page is its own request, so a list of several pages is whole only when
   * the mailbox did not change while they were read; one more read is tried.
   */
  async function readDraftList(box: Mailbox) {
    const schema = z.object({ id: mailDraftIdSchema, message: z.object({ id: mailIdSchema, threadId: mailIdSchema }).optional() });
    const position = async () => String((await box.call('/profile?fields=historyId')).historyId);
    let before = resume(box.accountId, box.syncCursor);
    for (let attempt = 0; ; attempt++) {
      const rows = new Map<string, DraftRow>();
      let unmapped = false;
      let token: string | null = null;
      let page = 0;
      for (; page < maxDrafts / 100; page++) {
        const params = new URLSearchParams({ maxResults: '100', fields: 'nextPageToken,drafts(id,message(id,threadId))' });
        if (token) params.set('pageToken', token);
        const result = await box.call('/drafts?' + params);
        for (const d of z.array(schema).default([]).parse(result.drafts)) {
          if (d.message) rows.set(d.id, { draftId: d.id, messageId: d.message.id, threadId: d.message.threadId });
          else unmapped = true;
        }
        token = typeof result.nextPageToken === 'string' ? result.nextPageToken : null;
        if (!token) break;
      }
      const shifted = page > 0 && await position() !== before;
      if (!shifted || attempt) return { rows: [...rows.values()], cut: unmapped || token !== null || shifted };
      before = await position();
    }
  }

  /** Replaces the draft mapping with Gmail's list. `missing` names the threads of listed drafts a reader would not see. */
  async function reconcileDrafts(box: Mailbox, account: string) {
    // Taken before the list is read: a change asked for during the read is not covered by it.
    const requested = (await store.state(account))!.draftsRequested;
    const { rows, cut } = await readDraftList(box);
    await store.replaceDrafts(account, rows);
    const shown = new Set((await store.drafts(account, maxDrafts)).items.map(t => t.draftId));
    const missing = rows.filter(r => !shown.has(r.draftId));
    return { requested, cut, partial: cut || missing.length > 0, missing: [...new Set(missing.map(r => r.threadId))] };
  }

  const nextStream = (s: SyncState): StreamName | undefined => {
    if (!s.recentReady) return 'all';
    if (!s.streams.drafts.done) return 'drafts';
    for (const name of ['all', 'spam', 'trash'] as const) if (!s.streams[name].done) return name;
    return undefined;
  };
  const hasWork = (s: SyncState) => s.pending.length > 0 || nextStream(s) !== undefined || s.recovering || (s.recentReady && !draftsRead(s));

  async function step(box: Mailbox, account: string, state: SyncState, name: StreamName, ctx: Context): Promise<SyncState> {
    if (name === 'drafts') {
      let list = await reconcileDrafts(box, account);
      // A draft not shown yet (saved after its thread was read) has its thread read whole. So is checked, against a whole
      // list only, a mirrored draft Gmail no longer lists. A batch per step, then the list once more.
      const unlisted = async () => list.cut ? [] : store.unlistedDrafts(account, maxDrafts);
      const unchecked = (ids: string[]) => ids.filter(id => !ctx.checked.has(id) && !ctx.skipped.has(id));
      const reread = unchecked([...new Set([...await unlisted(), ...list.missing])]).slice(0, batch);
      if (reread.length) {
        const known = await store.known(account, reread.filter(id => !list.missing.includes(id)));
        for (const id of reread) ctx.checked.add(id);
        try { await settledMap(reread, id => syncThread(box, account, id, known.get(id), ctx, state.sweep)); }
        finally { await flushSkips(account, ctx); }
        list = await reconcileDrafts(box, account);
      }
      // Not done while a draft Gmail dropped, or one it lists and the mirror cannot show, is still to be checked.
      const left = await unlisted();
      const { streams } = (await store.state(account))!;
      return store.patch(account, { streams: { ...streams, drafts: { ...stream(), done: !unchecked([...left, ...list.missing]).length,
        partial: list.partial || left.length > 0, listed: list.requested } } });
    }
    const progress = state.streams[name];
    const page = await list(box, account, state, name, progress.pageToken, ctx);
    const count = progress.count + page.count;
    const done = page.next === null;
    const streams = { ...state.streams, [name]: { pageToken: page.next, done, count } };
    if (name === 'all' && done) streams.drafts = stream();
    const ready = state.recentReady || (name === 'all' && (count >= recent || done));
    return store.patch(account, { streams, recentReady: ready, stage: ready ? 'history' : 'recent' });
  }

  /** Explicit Refresh only: re-reads threads whose body was cut short, a few at a time, so a transient truncated read does not stay a permanent gap. */
  async function revalidate(box: Mailbox, account: string, state: SyncState, ctx: Context) {
    if (now() - (lastRevalidated.get(account) ?? -Infinity) < minRevalidate) return;
    lastRevalidated.set(account, now());
    let rows = await store.recoverable(account, revalidateBatch, revalidateAfter.get(account));
    if (!rows.length && revalidateAfter.has(account)) rows = await store.recoverable(account, revalidateBatch);
    const last = rows.at(-1);
    if (last && rows.length >= revalidateBatch) revalidateAfter.set(account, last); else revalidateAfter.delete(account);
    if (!rows.length) return;
    const ids = rows.map(r => r.id);
    const knownThreads = await store.known(account, ids);
    ctx.revalidate = true;
    try { await settledMap(ids, id => syncThread(box, account, id, knownThreads.get(id), ctx, state.sweep)); }
    finally { ctx.revalidate = false; await flushSkips(account, ctx); }
  }

  /** Milliseconds until an explicit refresh of this thread may read Gmail again; 0 when it may go now. */
  function targetWait(account: string, id: string) {
    const t = now();
    const own = (lastTargeted.get(account + '\n' + id) ?? -Infinity) + minRevalidate - t;
    const reads = (targetedAt.get(account) ?? []).filter(at => t - at < minRevalidate);
    const cap = reads.length >= maxTargeted ? reads[0]! + minRevalidate - t : 0;
    return Math.max(own, cap, 0);
  }
  function targetTaken(account: string, id: string) {
    const t = now();
    for (const [key, at] of lastTargeted) if (t - at >= minRevalidate) lastTargeted.delete(key);
    lastTargeted.set(account + '\n' + id, t);
    targetedAt.set(account, [...(targetedAt.get(account) ?? []).filter(at => t - at < minRevalidate), t]);
  }

  /** Explicit Refresh of the open thread: re-reads only its truncated bodies, however old the thread is, and records what happened in `target`. */
  async function revalidateThread(box: Mailbox, account: string, state: SyncState, ctx: Context, target: BodyTarget) {
    const before = await store.thread(account, target.id);
    if (!before) { target.result = 'missing'; return; }
    if (!before.messages.some(isTruncated)) { target.result = 'complete'; return; }
    if (targetWait(account, target.id) > 0) return;
    targetTaken(account, target.id);
    const known = (await store.known(account, [target.id])).get(target.id);
    ctx.revalidate = true;
    try { await syncThread(box, account, target.id, known, ctx, state.sweep); }
    finally { ctx.revalidate = false; await flushSkips(account, ctx); }
    const after = await store.thread(account, target.id);
    target.result = !after ? 'missing' : after.messages.some(isTruncated) ? 'still_incomplete' : 'refreshed';
  }

  async function burst(box: Mailbox, account: string, start: SyncState, scope: RefreshScope | 'poll', only: boolean, target?: BodyTarget): Promise<SyncState> {
    let state = start;
    const ctx: Context = { changed: 0, recentOnly: false, skipped: new Set(start.skipped), skipDirty: false, checked: new Set() };
    if (scope === 'full') state = await recover(box, account, state);
    else if (!state.historyId) state = await store.patch(account, { historyId: resume(box.accountId, box.syncCursor) });
    else if (scope !== 'poll' || now() - (lastChecked.get(account) ?? 0) >= 5000) state = await incremental(box, account, state);
    // Counts are read before the changes behind them are applied, so a client that sees a change finds the matching count.
    // A failed read never holds the mail back: it is tried again, and reported, at the end of this run.
    if (!state.labelsAt) {
      state = await refreshLabels(box, account).catch(error => { if (fault(error).code === 429) throw error; return undefined; }) ?? state;
      cooldown.check(account);
    }
    const deadline = now() + slice;
    // A re-list (requested, or forced by expired history) starts from an empty skipped set and re-finds what is still unreadable.
    ctx.skipped = new Set(state.skipped);
    if (scope === 'recent' && !only) await list(box, account, state, 'all', null, ctx);
    if (scope === 'bodies') await (target ? revalidateThread(box, account, state, ctx, target) : revalidate(box, account, state, ctx));
    for (;;) {
      if (now() > deadline) break;
      if (state.pending.length) { state = await drain(box, account, state, ctx); continue; }
      if (only) break;
      const name = nextStream(state);
      if (!name) break;
      state = await step(box, account, state, name, ctx);
    }
    state = (await store.state(account))!;
    // A refresh stops after the changes, so an out of date draft list is read here, in the same run.
    while (state.recentReady && !state.pending.length && !draftsRead(state) && now() <= deadline) state = await step(box, account, state, 'drafts', ctx);
    if (!state.pending.length && !nextStream(state) && now() <= deadline) {
      if (state.recovering) {
        // Thread pages read while the mailbox changed can skip mail Gmail still has, so the drafts are checked again after pruning.
        await store.invalidateDrafts(account);
        await store.prune(account, state.sweep);
        state = await step(box, account, state, 'drafts', ctx);
      }
      if (state.stage !== 'idle' || !state.historyComplete || state.recovering) state = await store.patch(account, { stage: 'idle', historyComplete: true, recovering: false });
      if (ctx.changed > 0) await store.compact(account, changeKeep);
    }
    const age = state.labelsAt ? now() - Date.parse(state.labelsAt) : Infinity;
    if (age > labelsTtl || (ctx.changed > 0 && age > labelsAfterChange)) await refreshLabels(box, account);
    return store.patch(account, { lastSyncedAt: stamp(now()), failures: 0, error: null, nextAttemptAt: null });
  }

  function backoff(failures: number) {
    return Math.min(maxBackoff, 5000 * 2 ** Math.min(failures - 1, 10)) * (0.8 + random() * 0.4);
  }
  async function failed(account: string, error: unknown): Promise<Outcome> {
    const f = fault(cooldown.trip(account, error));
    const code = f.code === 429 ? 'throttled' : ['reconnect', 'permission', 'account_changed'].includes(f.reason) ? f.reason : f.reason === 'not_connected' ? 'reconnect' : 'unavailable';
    options.onError?.(account, code);
    try {
      const state = await store.state(account);
      const own = error instanceof OwnLimit;
      const failures = (state?.failures ?? 0) + (own ? 0 : 1);
      let delay = own ? f.retryAfterSeconds * 1000 : backoff(failures);
      if (f.code === 429) delay = Math.max(delay, f.retryAfterSeconds * 1000);
      if (code === 'reconnect' || code === 'permission' || code === 'account_changed') delay = Math.max(delay, 5 * 60_000);
      await store.patch(account, { failures, error: code, nextAttemptAt: stamp(now() + delay) });
    } catch { /* the store is also down: the next timer tick tries again */ }
    return 'wait';
  }

  async function runLocked(account: string, scope: RefreshScope | 'poll', force: boolean, only: boolean, target?: BodyTarget): Promise<Outcome> {
    let state = await store.state(account);
    state ??= await store.init(account, freshState());
    if (state.nextAttemptAt && Date.parse(state.nextAttemptAt) > now()) {
      const retryable = force && ['reconnect', 'permission', 'account_changed'].includes(state.error ?? '') && now() - (lastForced.get(account) ?? 0) >= minForced;
      if (!retryable) return 'wait';
    }
    if (force) lastForced.set(account, now());
    if (!await store.claim(account, holder, leaseMs)) return 'wait';
    try {
      cooldown.check(account);
      check(google?.openGmailSession, 503, 'not_connected');
      const signal = AbortSignal.any([stopper.signal, AbortSignal.timeout(leaseMs - 10_000)]);
      const session: GmailSession = await google.openGmailSession(signal);
      const metered = quota.meter(session, 'sync');
      const paced: GmailSession = { ...metered, call: (path, opts) => limit(signal, () => metered.call(path, opts), quotaUnits(path, opts?.method) / 40) };
      const box = await bindMailbox(paced, owner, account);
      options.onBound?.(connectionOf(session), account);
      state = await burst(box, account, state, scope, only, target);
      return hasWork(state) ? 'more' : 'idle';
    } catch (error) {
      return failed(account, error);
    } finally {
      await store.release(account, holder).catch(() => undefined);
    }
  }

  function run(account: string, opts: { scope?: RefreshScope | 'poll'; force?: boolean; only?: boolean; target?: BodyTarget } = {}): Promise<Outcome> {
    const scope = opts.scope ?? 'poll';
    const flight = running.get(account);
    if (flight) {
      // The run in progress may have read Gmail before this refresh was asked for, so one more follows it.
      if (scope === 'changes' || scope === 'recent' || scope === 'full') again.set(account, again.get(account) === 'full' ? 'full' : scope);
      else wake.add(account);
      return flight;
    }
    const task = (async () => {
      const first = await runLocked(account, scope, opts.force ?? false, opts.only ?? false, opts.target);
      const next = again.get(account);
      if (!next) return first;
      again.delete(account);
      return runLocked(account, next, true, next === 'changes');
    })()
      .then(outcome => (wake.delete(account) || again.has(account)) && outcome === 'idle' ? 'more' as const : outcome)
      .finally(() => running.delete(account));
    running.set(account, task);
    return task;
  }

  function schedule(account: string, delay: number) {
    if (options.autoDrive === false || stopper.signal.aborted) return;
    clearTimeout(timers.get(account));
    timers.set(account, setTimeout(() => { void drive(account); }, delay).unref());
  }
  async function drive(account: string) {
    timers.delete(account);
    if (stopper.signal.aborted) return;
    const outcome = await run(account).catch((): Outcome => 'wait');
    const state = await store.state(account).catch(() => undefined);
    let delay = pollMs * (0.8 + random() * 0.4);
    if (outcome === 'more') delay = 50;
    else if (outcome === 'idle' && state?.notifyState === 'watching') delay = 5 * 60_000;
    else if (outcome === 'wait') {
      const until = state?.nextAttemptAt ? Date.parse(state.nextAttemptAt) - now() : 5000;
      delay = Math.min(maxBackoff, Math.max(1000, until));
    }
    schedule(account, delay);
  }

  async function counts(account: string) {
    const hit = counted.get(account);
    if (hit && now() - hit.at < 10_000) return hit.value;
    const value = await store.counts(account);
    counted.set(account, { at: now(), value });
    return value;
  }

  return {
    run,
    /** The account's mirror exists and is being worked on. Safe to call on every request. */
    async ensure(account: string) {
      if (!ensured.has(account)) {
        if (!await store.state(account)) await store.init(account, freshState());
        ensured.add(account);
        schedule(account, 0);
      }
    },
    /** Starts the mirrors that already exist, for example after a restart. */
    async resume() {
      for (const [i, account] of (await store.accounts(owner)).entries()) { ensured.add(account); schedule(account, 500 + i * 2000); }
    },
    async refresh(account: string, scope: RefreshScope, waitMs = 2000) {
      await this.ensure(account);
      // Recorded now, so no draft list read before this refresh counts as covering it.
      if (scope !== 'bodies') await store.invalidateDrafts(account);
      const task = (async () => {
        // A revalidation must not be swallowed by a poll that is already running.
        if (scope === 'bodies') await running.get(account)?.catch(() => undefined);
        return run(account, { scope, force: true, only: scope === 'changes' || scope === 'bodies' });
      })();
      await Promise.race([task.catch(() => undefined), new Promise(resolve => setTimeout(resolve, waitMs).unref())]);
    },
    /**
     * Explicit Refresh of one open thread in its account, incomplete bodies only. Never relies on a status code: the result says whether it was refreshed,
     * is still incomplete, or was deferred (account backoff, another sync running, rate limit, or not finished within `waitMs`; see `retryAfterSeconds`).
     * A thread the mirror does not hold is 404 `not_synced`, one Gmail no longer has is 404 `missing`.
     */
    async refreshBodies(account: string, threadId: string, waitMs = 10_000): Promise<BodiesOutcome> {
      await this.ensure(account);
      const deferred = async (): Promise<BodiesOutcome> => {
        const next = (await store.state(account).catch(() => undefined))?.nextAttemptAt;
        const wait = Math.max(next ? Date.parse(next) - now() : 0, targetWait(account, threadId));
        return { threadId, result: 'deferred', retryAfterSeconds: Math.max(1, Math.ceil((wait > 0 ? wait : 5000) / 1000)) };
      };
      const before = await store.thread(account, threadId);
      check(before, 404, 'not_synced');
      if (!before.messages.some(isTruncated)) return { threadId, result: 'complete' };
      if (targetWait(account, threadId) > 0) return deferred();
      const target: BodyTarget = { id: threadId };
      const task = (async () => {
        // A revalidation must not be swallowed by a poll that is already running.
        await running.get(account)?.catch(() => undefined);
        return run(account, { scope: 'bodies', force: true, only: true, target });
      })();
      const finished = await Promise.race([task.then(() => true, () => true), new Promise<boolean>(resolve => setTimeout(() => resolve(false), waitMs).unref())]);
      check(target.result !== 'missing', 404, 'missing');
      return finished && target.result ? { threadId, result: target.result as BodiesResult } : deferred();
    },
    /** A write or a notification says Gmail changed: read the history soon, and never wait longer than `waitMs` for it. */
    async afterWrite(account: string, waitMs = 1500) {
      if (!ensured.has(account) && !await store.state(account)) return;
      await store.invalidateDrafts(account);
      const task = run(account, { scope: 'changes', force: true, only: true }).catch(() => undefined);
      await Promise.race([task, new Promise(resolve => setTimeout(resolve, waitMs).unref())]);
    },
    notify(account: string) {
      if (ensured.has(account)) void store.invalidateDrafts(account).then(() => run(account, { scope: 'changes', only: true })).catch(() => undefined);
    },
    async notifications(account: string, notifyState: SyncState['notifyState'], expiresAt: number | null) {
      if (await store.state(account)) await store.patch(account, { notifyState, notifyExpiresAt: expiresAt === null ? null : stamp(expiresAt) });
    },
    async describe(account: string): Promise<MailSyncState> {
      const state = await store.state(account) ?? freshState();
      const phase = state.error ? (state.error === 'reconnect' ? 'reconnect' : state.error === 'throttled' ? 'paused' : 'error')
        : state.recovering ? 'recovering' : state.stage;
      const c = await counts(account).catch(() => ({ threads: 0, messages: 0, bodiesUnavailable: 0, files: 0 }));
      return { accountId: account, phase, recentReady: state.recentReady, historyComplete: state.historyComplete,
        counts: { ...c, bodiesPending: state.pending.length }, syncCursor: syncCursor(account, state.generation, state.seq),
        lastSyncedAt: state.lastSyncedAt, nextAttemptAt: state.nextAttemptAt, notifications: { state: state.notifyState, expiresAt: state.notifyExpiresAt }, error: state.error };
    },
    stop() { stopper.abort(); for (const t of timers.values()) clearTimeout(t); timers.clear(); },
  };
}
export type MailSync = ReturnType<typeof createMailSync>;
