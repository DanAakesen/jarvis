import { MailError, type MailAdapter, type Receipt, type SendEvent, type SendStatus } from "./mail-types.ts";

/**
 * The send queue as the service reports it. The service owns the Undo window: `cancelUntil` is its deadline, set when it
 * committed the send, and nothing here invents, extends or restarts it. A receipt can arrive over HTTP (the send call, the
 * by-key recovery, the lookups) or over the owner event stream, in any order, so every one goes through `merge`.
 * Nothing polls: the only follow-ups are one read when the deadline passes and the recoveries named below.
 */

export type Entry = {
  sendId: string; status: SendStatus; cancelUntil: string; messageId?: string;
  /** The deadline has passed and the service has not reported a final state yet. */
  expired: boolean;
};
export type Pending = { key: string; draftId: string; revision: string; at: number; state: "pending" | "unsent" };
export type Storage = { get(): Pending[]; set(items: Pending[]): void };
export type Submitted =
  | { kind: "queued"; entry: Entry }
  /** The service does not know the key, so the send never started. The same key can be repeated safely. */
  | { kind: "unsent"; key: string }
  /** The answer was lost and the lookup failed too. Nothing is repeated until the lookup answers. */
  | { kind: "unknown"; key: string };

const terminal = new Set<SendStatus>(["cancelled", "sent", "failed", "uncertain"]);
const rank = (status: SendStatus) => status === "queued" ? 0 : status === "sending" ? 1 : 2;
export const isFinal = (status: SendStatus) => terminal.has(status);
export const memoryStorage = (): Storage => { let items: Pending[] = []; return { get: () => items.map(i => ({ ...i })), set: next => { items = next.map(i => ({ ...i })); } }; };

export type Sends = ReturnType<typeof createSends>;
export function createSends(options: {
  adapter: MailAdapter; accountId: string; storage?: Storage; now?: () => number; uuid?: () => string;
}) {
  const { adapter, accountId } = options;
  const storage = options.storage ?? memoryStorage();
  const now = options.now ?? Date.now;
  const uuid = options.uuid ?? (() => crypto.randomUUID());
  const entries = new Map<string, Entry>();
  const cancelKeys = new Map<string, string>();
  const listeners = new Set<() => void>();
  let version = 0, snapshot: Entry[] = [], disposed = false, queuedRun: Promise<void> | null = null;
  const lookups = new Map<string, Promise<boolean>>();
  const reconciling = new Set<string>();

  const emit = () => { version++; snapshot = [...entries.values()]; for (const l of [...listeners]) l(); };
  const deadline = (e: { cancelUntil: string }) => Date.parse(e.cancelUntil);
  const pastDeadline = (e: { cancelUntil: string; status: SendStatus }) => e.status === "queued" && Number.isFinite(deadline(e)) && now() >= deadline(e);
  const touch = (e: Entry) => { e.expired = pastDeadline(e); return e; };

  const persist = (fn: (items: Pending[]) => Pending[]) => storage.set(fn(storage.get()));

  /** Folds one receipt in. Returns true when the service and this record disagree and a read is needed. */
  function merge(receipt: Receipt): boolean {
    if (disposed || !receipt?.sendId) return false;
    const held = entries.get(receipt.sendId);
    if (!held) {
      entries.set(receipt.sendId, touch({ sendId: receipt.sendId, status: receipt.status, cancelUntil: receipt.cancelUntil, messageId: receipt.messageId, expired: false }));
      emit(); return false;
    }
    const a = rank(held.status), b = rank(receipt.status);
    // A final state is never revived, and nothing moves backwards.
    if (b < a) return false;
    if (a === 2 && b === 2) {
      if (held.status === receipt.status) { if (receipt.messageId && !held.messageId) { held.messageId = receipt.messageId; emit(); } return false; }
      return true;
    }
    if (b === a && held.status === receipt.status) return false;
    // The first deadline stands, whatever a later receipt says.
    held.status = receipt.status;
    if (receipt.messageId) held.messageId = receipt.messageId;
    touch(held);
    emit();
    return false;
  }

  async function reconcile(sendId: string) {
    if (disposed || reconciling.has(sendId)) return;
    reconciling.add(sendId);
    try {
      const receipt = await adapter.receipt(sendId);
      if (disposed) return;
      const held = entries.get(sendId);
      if (!held) { merge(receipt); return; }
      // The service has the last word on a conflict, but a final state still never goes back to queued.
      if (rank(receipt.status) >= rank(held.status)) {
        held.status = receipt.status;
        if (receipt.messageId) held.messageId = receipt.messageId;
        touch(held); emit();
      }
    } catch { /* The entry keeps its last known state; the next recovery or event settles it. */ }
    finally { reconciling.delete(sendId); }
  }
  const apply = (receipt: Receipt) => { if (merge(receipt)) void reconcile(receipt.sendId); };

  const find = (draftId: string, revision: string) => storage.get().find(p => p.draftId === draftId && p.revision === revision);

  async function recoverKey(pending: Pending): Promise<Submitted> {
    try {
      const receipt = await adapter.receiptByKey(pending.key);
      apply(receipt);
      persist(items => items.filter(i => i.key !== pending.key));
      return { kind: "queued", entry: entries.get(receipt.sendId)! };
    } catch (error) {
      if (error instanceof MailError && error.code === "not-found") {
        persist(items => items.map(i => i.key === pending.key ? { ...i, state: "unsent" } : i));
        return { kind: "unsent", key: pending.key };
      }
      return { kind: "unknown", key: pending.key };
    }
  }

  return {
    accountId,
    get version() { return version; },
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    snapshot(): Entry[] { for (const e of entries.values()) touch(e); return snapshot; },
    get(sendId: string) { const e = entries.get(sendId); return e ? touch(e) : undefined; },
    dispose() { disposed = true; listeners.clear(); },
    pending: () => storage.get(),

    /**
     * Queues one draft revision. The key is written down before the call, so a crash or a lost answer can be settled by
     * asking the service for that key. A second call for the same revision never starts a second send.
     */
    async submit(draftId: string, revision: string): Promise<Submitted> {
      const held = find(draftId, revision);
      if (held) return recoverKey(held).then(async result => result.kind === "unsent" ? this.retry(held.key) : result);
      const key = uuid();
      persist(items => [...items, { key, draftId, revision, at: now(), state: "pending" }]);
      return this.retry(key);
    },

    /** Repeats a send with its original key; only for a key the service reported as unknown, or one never sent. */
    async retry(key: string): Promise<Submitted> {
      const pending = storage.get().find(p => p.key === key);
      if (!pending) return { kind: "unknown", key };
      try {
        const receipt = await adapter.send(pending.draftId, pending.revision, key);
        persist(items => items.filter(i => i.key !== key));
        apply(receipt);
        return { kind: "queued", entry: entries.get(receipt.sendId)! };
      } catch (error) {
        const lost = error instanceof MailError && (error.outcomeUnknown || error.code === "network" || error.code === "unavailable" || error.code === "server");
        if (!lost) { persist(items => items.filter(i => i.key !== key)); throw error; }
        return recoverKey(pending);
      }
    },

    /** Startup: settles every send whose answer was lost. */
    async recoverPending(): Promise<Submitted[]> {
      const out: Submitted[] = [];
      for (const p of storage.get().filter(i => i.state === "pending")) out.push(await recoverKey(p));
      return out;
    },
    discard(key: string) { persist(items => items.filter(i => i.key !== key)); },

    /** An event from the owner stream. Content-free; another account's is ignored. */
    ingest(event: SendEvent) {
      if (disposed || event?.accountId !== accountId || !event.receipt) return;
      apply(event.receipt);
    },

    /** Startup and reconnect: the cancellable sends the service holds. Overlapping calls share one request. */
    queued(): Promise<void> {
      if (queuedRun) return queuedRun;
      queuedRun = (async () => {
        try {
          const receipts = await adapter.queued();
          if (!disposed) for (const r of receipts) apply(r);
        } catch { /* Nothing is concluded from a failed read. */ }
        finally { queuedRun = null; }
      })();
      return queuedRun;
    },

    /** The send of a draft revision a Chat or Voice turn submitted. `null` from the service concludes nothing. */
    lookup(draftId: string, revision: string): Promise<boolean> {
      const id = draftId + "\n" + revision;
      const run = lookups.get(id);
      if (run) return run;
      const next = (async () => {
        try { const receipt = await adapter.sendLookup(draftId, revision); if (receipt && !disposed) { apply(receipt); return true; } return false; }
        catch { return false; /* as above */ }
        finally { lookups.delete(id); }
      })();
      lookups.set(id, next);
      return next;
    },

    /** A completed Chat or Voice `mail_send`. What the turn itself reports is never used; the service is asked for the draft revision captured at submission, else for the cancellable sends. */
    async chatSend(result: { draftId?: string; revision?: string }): Promise<void> {
      if (result.draftId && result.revision) await this.lookup(result.draftId, result.revision);
      else await this.queued();
    },

    /** Undo. Only while the original deadline is open; only a confirmed receipt shows as cancelled. */
    async cancel(sendId: string): Promise<Entry | undefined> {
      const held = entries.get(sendId);
      if (!held) return undefined;
      touch(held);
      if (held.status !== "queued" || held.expired) return held;
      let key = cancelKeys.get(sendId);
      if (!key) { key = uuid(); cancelKeys.set(sendId, key); }
      try { apply(await adapter.cancel(sendId, key)); }
      catch (error) {
        if (error instanceof MailError && (error.outcomeUnknown || error.code === "network" || error.code === "unavailable")) await reconcile(sendId);
        else throw error;
      }
      return entries.get(sendId);
    },

    /** Called when a deadline passes: one read for each expired entry, no repeats. */
    async tick(): Promise<void> {
      const due = [...entries.values()].filter(e => e.status === "queued" && pastDeadline(e));
      for (const e of due) { e.expired = true; }
      if (due.length) emit();
      await Promise.all(due.map(e => reconcile(e.sendId)));
    },
    /** The next moment `tick` has something to do, or null. */
    nextDeadline(): number | null {
      let at: number | null = null;
      for (const e of entries.values()) if (e.status === "queued" && !e.expired) { const d = deadline(e); if (Number.isFinite(d) && (at === null || d < at)) at = d; }
      return at;
    },
  };
}
