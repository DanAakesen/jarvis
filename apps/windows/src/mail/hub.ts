import { MailError, type MailAdapter, type SendEvent, type Status } from "./mail-types.ts";
import { createSends, type Sends, type Storage } from "./sends.ts";

/**
 * The app-level mail owner: one status read, and one send tracker for the connected account. It lives outside the Mail page,
 * so an Undo receipt, a startup recovery and a Chat `mail_send` all land here whether or not Mail is open.
 */
export type Hub = ReturnType<typeof createHub>;
export type TurnSource = "chat" | "voice";
/** A status read this recent is used as it is when Mail or Home opens; a person's Retry always asks again. */
export const RECENT_STATUS_MS = 20_000;
type Capture = { source: TurnSource; accountId: string; draft: { draftId: string; revision: string } | null; at: number; used: boolean };
const CAPTURE_MS = 30 * 60_000, CAPTURES_PER_SOURCE = 3;
export function createHub(options: {
  adapterFor: (accountId: string | null) => MailAdapter;
  storage?: (accountId: string) => Storage;
  now?: () => number;
}) {
  let status: Status | null = null, statusAt = 0;
  let current: Promise<Status> | null = null;
  let sends: Sends | null = null;
  let generation = 0;
  const listeners = new Set<() => void>();
  const clock = () => options.now?.() ?? Date.now();
  // The Chat or Voice turns that carried a Mail context, each bound to the account and the saved draft (id and MailDraft.revision) of that moment.
  let captures: Capture[] = [];
  const triggered = new Set<string>();
  let feedUp = false;
  const emit = () => { for (const l of [...listeners]) l(); };

  function drop() { sends?.dispose(); sends = null; captures = []; }

  /** The open capture a completed `mail_send` of this source belongs to: the newest one, once. */
  function claim(tracker: Sends, source: TurnSource): Capture | undefined {
    const limit = clock() - CAPTURE_MS;
    const found = [...captures].reverse().find(c => c.source === source && !c.used && c.accountId === tracker.accountId && c.at >= limit);
    if (found) found.used = true;
    return found;
  }
  /** Asks the service, read-only: for the captured draft revision when there is one (and nothing came of it), else for the cancellable sends. */
  async function settle(tracker: Sends, found: Capture | undefined) {
    if (found?.draft && await tracker.lookup(found.draft.draftId, found.draft.revision)) return;
    await tracker.queued();
  }

  /**
   * Reads the status and, for a ready account, makes sure its tracker exists. A known send keeps its Undo through every
   * transient answer (`unavailable`, `reconnect`, a failed or hung read): the tracker is dropped only for a ready answer that
   * names another account, `not_connected`, `reset` (sign-out, another owner) and `dispose`. A read that finishes after
   * any of those is ignored, so it can never bring a dropped tracker back.
   */
  function refresh(): Promise<Status> {
    if (current) return current;
    const run = generation;
    let mine!: Promise<Status>;
    mine = (async () => {
      try {
        const next = await options.adapterFor(null).status();
        if (run !== generation) return next;
        status = next; statusAt = clock();
        const id = next.state === "ready" ? next.accountId : null;
        // A ready answer for another account, or `not_connected` (the account was disconnected), ends the old tracker.
        if (sends && (next.state === "not_connected" || (id && sends.accountId !== id))) drop();
        if (id && !sends) sends = createSends({ adapter: options.adapterFor(id), accountId: id, storage: options.storage?.(id), now: options.now });
        emit();
        return next;
      } catch (error) {
        // Mail actions wait for a good answer; the tracker, and so the Undo of a queued send, stays. Expired Gmail access
        // (403 `reconnect`) reads as `reconnect`; every other failure as `unavailable`.
        if (run === generation) {
          const state = error instanceof MailError && error.code === "reconnect" ? "reconnect" : "unavailable";
          if (status ? status.state !== state : state === "reconnect") {
            status = { ...(status ?? { accountId: null, capabilities: { read: false, modify: false, labels: false, drafts: false, send: false, attachments: false, assist: false }, undoSeconds: 10, syncCursor: null }), state };
            emit();
          }
        }
        throw error;
      } finally { if (current === mine) current = null; }
    })();
    current = mine;
    return mine;
  }

  /** Startup and reconnect: refresh, settle lost sends, then read the cancellable ones. */
  async function connect() {
    await refresh();
    const tracker = sends;
    if (!tracker) return;
    await tracker.recoverPending();
    await tracker.queued();
  }

  return {
    get status() { return status; },
    get sends() { return sends; },
    refresh, connect,
    /**
     * The status as read within the last `ms` (a ready one only), else a new read. Navigating between Home and Mail, which both
     * want the status, then asks the service once, while a person's Retry (`refresh`) always asks.
     */
    recent(ms: number): Promise<Status> {
      if (status && status.state === "ready" && !current && clock() - statusAt < ms) return Promise.resolve(status);
      return refresh();
    },
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    /** Waits for the account to be known, then folds the event in; another account's event is dropped by the tracker. */
    async receive(event: SendEvent) {
      if (!sends) { try { await refresh(); } catch { return; } }
      sends?.ingest(event);
    },
    /**
     * A Chat or Voice turn went out with a Mail context. The account and the saved draft (its id and `MailDraft.revision`, not
     * the message revision) are kept for as long as the turn may take, whatever the person opens meanwhile.
     */
    capture(source: TurnSource, draft: { accountId: string; draftId: string; revision: string } | null) {
      const tracker = sends;
      if (!tracker) return;
      const target = draft && draft.accountId === tracker.accountId ? { draftId: draft.draftId, revision: draft.revision } : null;
      const at = clock();
      const same = captures.find(c => c.source === source && !c.used && c.draft?.draftId === target?.draftId && c.draft?.revision === target?.revision);
      if (same) { same.at = at; return; }
      captures = captures.filter(c => c.at >= at - CAPTURE_MS);
      const mine = captures.filter(c => c.source === source);
      if (mine.length >= CAPTURES_PER_SOURCE) captures = captures.filter(c => c !== mine[0]);
      captures.push({ source, accountId: tracker.accountId, draft: target, at, used: false });
    },
    /**
     * A named `mail_send` completion, from the Chat stream or `/now/events`, is only a prompt to ask the service. Whatever else it
     * carries is not read, nothing is inferred from it, and the same call arriving over both channels is handled once.
     */
    async sendFinished(trigger: { source: TurnSource; id?: string }) {
      if (trigger.id) {
        if (triggered.has(trigger.id)) return;
        triggered.add(trigger.id);
        if (triggered.size > 200) triggered.delete(triggered.values().next().value as string);
      }
      if (!sends) { try { await refresh(); } catch { return; } }
      const tracker = sends;
      if (tracker) await settle(tracker, claim(tracker, trigger.source));
    },
    /** Whether the owner event stream is up. While it is down a Voice tool finish may mean a lost receipt. */
    setFeed(up: boolean) { feedUp = up; },
    /** A Voice tool finished. Only with the event stream down and a Voice turn captured: one read for that capture. */
    async voiceToolFinished() {
      const tracker = sends;
      if (feedUp || !tracker) return;
      const found = claim(tracker, "voice");
      if (found) await settle(tracker, found);
    },
    /** A Chat or Voice turn, only when a mail account is connected: avoids a status read for every tool. */
    get ready() { return status?.state === "ready" && !!sends; },
    /** Sign-out or another Jarvis owner: a tracked send is let go, and a read still in flight cannot bring it back. */
    reset() { generation++; current = null; drop(); triggered.clear(); status = null; emit(); },
    dispose() { generation++; current = null; drop(); triggered.clear(); status = null; listeners.clear(); },
  };
}
