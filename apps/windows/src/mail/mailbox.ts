/**
 * The durable local copy of one Mail account, kept for the signed-in owner by the owner service (`electron/mailbox-blobs.mjs`).
 * This file is storage and queries only: rows, kept conversations, views, labels and the sync position. `durable.ts` decides when
 * to read it and when to ask the service. Nothing here talks to Google or to the Jarvis service.
 *
 * Layout under the account: `meta`, `views`, `t.00`..`t.1f` (thread rows, sharded), `d.<hash>` (one conversation), `a.<hash>` (one downloaded attachment),
 * `dr.<hash>` (one saved draft). Only validated content is written (`isThread`, `isDetail`), and a file that does not open is a miss.
 */
import type { Attachment, ContentGap, Detail, Draft, Label, Message, Status, Thread, ThreadsQuery } from "./mail-types.ts";
import { flagged, inArchive, unreadIn } from "./mail-unread.ts";

export type Blobs = {
  begin(): Promise<{ lease: string; owner: string }>;
  read(lease: string, account: string, name: string): Promise<Uint8Array | null>;
  write(lease: string, account: string, name: string, data: Uint8Array): Promise<void>;
  remove(lease: string, account: string, name: string): Promise<void>;
  list(lease: string, account: string, prefix?: string): Promise<{ name: string; size: number }[]>;
  purge(lease: string, account: string): Promise<void>;
};
/** The owner service's store over `window.jarvisWindow.mailbox`. */
export function bridgeBlobs(call: (operation: string, input?: Record<string, unknown>) => Promise<unknown>): Blobs {
  return {
    begin: () => call("begin") as Promise<{ lease: string; owner: string }>,
    async read(lease, account, name) { const data = await call("read", { lease, account, name }); return data instanceof Uint8Array ? data : data ? new Uint8Array(data as ArrayBuffer) : null; },
    async write(lease, account, name, data) { await call("write", { lease, account, name, data }); },
    async remove(lease, account, name) { await call("remove", { lease, account, name }); },
    list: (lease, account, prefix) => call("list", { lease, account, prefix }) as Promise<{ name: string; size: number }[]>,
    async purge(lease, account) { await call("purge", { lease, account }); },
  };
}

/** The owner changed (or signed out) while this work was running: its result is dropped, never written. */
export class StaleOwner extends Error { constructor() { super("The signed-in owner changed."); this.name = "StaleOwner"; } }

export function createVault(blobs: Blobs) {
  let lease: { lease: string; owner: string } | null = null, owner = "", generation = 0, starting: Promise<void> | null = null;
  const start = () => (starting ??= (async () => {
    const next = await blobs.begin();
    if (next.owner !== owner) { owner = next.owner; generation++; }
    lease = next;
  })().finally(() => { starting = null; }));
  return {
    get generation() { return generation; },
    /** The generation every box of this owner is built under. A different owner, or a release, makes a new one. */
    async ensure(): Promise<number> { if (!lease) await start(); return generation; },
    /** Runs one store call for work begun under `gen`. A lease the service no longer honours is renewed once, and only for the same owner. */
    async use<T>(gen: number, run: (lease: string) => Promise<T>): Promise<T> {
      if (gen !== generation) throw new StaleOwner();
      if (!lease) await start();
      if (gen !== generation) throw new StaleOwner();
      try { return await run(lease!.lease); }
      catch (error) {
        if (!/not available for this sign-in/.test(error instanceof Error ? error.message : "")) throw error;
        lease = null;
        await start();
        if (gen !== generation) throw new StaleOwner();
        return run(lease!.lease);
      }
    },
    /** Sign-out, an owner change in the window, or a stop: every box built so far is finished. */
    release() { lease = null; generation++; },
  };
}
export type Vault = ReturnType<typeof createVault>;

const text = new TextEncoder(), plain = new TextDecoder();
const encode = (value: unknown) => text.encode(JSON.stringify(value));
const decode = <T>(bytes: Uint8Array): T => JSON.parse(plain.decode(bytes)) as T;
/** A 128-bit name for a file (cyrb128): the thread id and the message id stay out of the folder listing. Not a secret; the blobs are what is encrypted. */
function digest(value: string): string {
  let h1 = 1779033703, h2 = 3144134277, h3 = 1013904242, h4 = 2773480762;
  for (let i = 0; i < value.length; i++) {
    const k = value.charCodeAt(i);
    h1 = h2 ^ Math.imul(h1 ^ k, 597399067); h2 = h3 ^ Math.imul(h2 ^ k, 2869860233);
    h3 = h4 ^ Math.imul(h3 ^ k, 951274213); h4 = h1 ^ Math.imul(h4 ^ k, 2716044179);
  }
  h1 = Math.imul(h3 ^ (h1 >>> 18), 597399067); h2 = Math.imul(h4 ^ (h2 >>> 22), 2869860233);
  h3 = Math.imul(h1 ^ (h3 >>> 17), 951274213); h4 = Math.imul(h2 ^ (h4 >>> 19), 2716044179);
  return [h1 ^ h2 ^ h3 ^ h4, h2 ^ h1, h3 ^ h1, h4 ^ h1].map(n => (n >>> 0).toString(16).padStart(8, "0")).join("");
}

// What is written must have the shape the screens rely on, and a bounded size.
const str = (v: unknown, max = 4000): v is string => typeof v === "string" && v.length <= max;
const strings = (v: unknown, max = 500): v is string[] => Array.isArray(v) && v.length <= max && v.every(x => str(x, 1100));
const addr = (v: unknown): boolean => !!v && typeof v === "object" && str((v as { email?: unknown }).email, 320) && ((v as { name?: unknown }).name === undefined || str((v as { name?: unknown }).name, 600));
const addrs = (v: unknown) => Array.isArray(v) && v.length <= 500 && v.every(addr);
/** A sender is an address or a sender the service could not verify; the name of the second is text and never an address. */
const sender = (v: unknown): boolean => !!v && typeof v === "object" && ("unknown" in (v as object) ? (v as { unknown?: unknown }).unknown === true && Object.keys(v as object).every(k => k === "unknown" || k === "name") && ((v as { name?: unknown }).name === undefined || str((v as { name?: unknown }).name, 600)) : addr(v));
const gapReasons = ["incomplete", "invalid", "unsupported_encoding", "too_large", "missing"];
const gap = (v: unknown): boolean => {
  const g = v as ContentGap;
  return !!g && typeof g === "object" && (g.status === "alternative" || g.status === "partial" || g.status === "unavailable") && Array.isArray(g.parts) && g.parts.length >= 1 && g.parts.length <= 8
    && g.parts.every(p => !!p && (p.part === "text" || p.part === "html") && gapReasons.includes(p.reason));
};
const attachment = (v: unknown): v is Attachment => !!v && typeof v === "object" && str((v as Attachment).id, 1100) && str((v as Attachment).name, 600) && str((v as Attachment).mimeType, 200) && Number.isFinite((v as Attachment).size) && (v as Attachment).size >= 0;
export function isThread(v: unknown): v is Thread {
  const t = v as Thread;
  return !!t && typeof t === "object" && str(t.threadId, 1100) && /^[\w-]{1,1024}$/.test(t.threadId) && str(t.messageId, 1100) && str(t.revision, 1100) && str(t.subject, 2000) && str(t.snippet, 4000) && sender(t.from)
    && str(t.at, 64) && Number.isFinite(Date.parse(t.at)) && strings(t.labelIds) && [t.unread, t.starred, t.important, t.hasAttachments].every(b => typeof b === "boolean") && Number.isInteger(t.count) && (t.draftId === undefined || str(t.draftId, 1100));
}
const isMessage = (v: unknown): v is Message => {
  const m = v as Message;
  return !!m && typeof m === "object" && str(m.threadId, 1100) && str(m.messageId, 1100) && str(m.revision, 1100) && str(m.subject, 2000) && sender(m.from) && str(m.at, 64) && strings(m.labelIds)
    && addrs(m.to) && addrs(m.cc) && addrs(m.replyTo) && str(m.text, 4_000_000) && (m.html === undefined || str(m.html, 8_000_000)) && Array.isArray(m.attachments) && m.attachments.length <= 200 && m.attachments.every(attachment)
    && (m.contentGap === undefined || gap(m.contentGap)) && (m.bodyState === undefined || m.bodyState === "ready" || m.bodyState === "pending" || m.bodyState === "unavailable");
};
export const isDetail = (v: unknown): v is Detail => !!v && typeof v === "object" && isThread((v as Detail).thread) && Array.isArray((v as Detail).messages) && (v as Detail).messages.length <= 500 && (v as Detail).messages.every(isMessage);
const isDraft = (v: unknown): v is Draft => !!v && typeof v === "object" && str((v as Draft).draftId, 1100) && str((v as Draft).revision, 1100) && addrs((v as Draft).to) && addrs((v as Draft).cc) && addrs((v as Draft).bcc) && str((v as Draft).subject, 2000) && str((v as Draft).text, 4_000_000) && Array.isArray((v as Draft).attachments) && (v as Draft).attachments.every(attachment);
const isLabel = (v: unknown): v is Label => !!v && typeof v === "object" && str((v as Label).id, 1100) && str((v as Label).name, 600) && ((v as Label).type === "system" || (v as Label).type === "user") && str((v as Label).revision, 1100);

// ---- Views: which conversations a list holds, and the rules a conversation follows to belong to one.

const has = (t: Thread, label: string) => t.labelIds.includes(label);
const out = (t: Thread) => has(t, "TRASH") || has(t, "SPAM");
export const byRecent = (a: Thread, b: Thread) => Date.parse(b.at) - Date.parse(a.at) || (a.threadId < b.threadId ? 1 : -1);
/** Unread-only is the one search term a list can follow by itself; any other term needs the service's search, or the local one when it is away. */
export function splitUnread(q?: string) {
  const unread = /(?:^|\s)is:unread(?=\s|$)/i.test(q ?? "");
  return { unread, rest: (q ?? "").replace(/(?:^|\s)is:unread(?=\s|$)/gi, " ").trim() };
}
/** The Needs reply and Waiting lists are the service's own suggestions and Drafts is the provider's own list; no rule here can work them out. */
export const derivable = (q: Pick<ThreadsQuery, "folder" | "q">) => q.folder !== "needs_reply" && q.folder !== "waiting" && q.folder !== "drafts" && !splitUnread(q.q).rest;
export function inView(t: Thread, q: Pick<ThreadsQuery, "folder" | "labelId" | "q">): boolean {
  if (splitUnread(q.q).unread && !t.unread) return false;
  switch (q.folder) {
    // A message in the Inbox is never also in Trash or Spam, so a binned one beside it keeps the conversation here.
    case "inbox": return has(t, "INBOX");
    case "starred": return t.starred && !out(t);
    case "sent": return has(t, "SENT") && !out(t);
    case "drafts": return has(t, "DRAFT") || !!t.draftId;
    case "archive": return !has(t, "INBOX") && !has(t, "SENT") && !has(t, "DRAFT") && !out(t);
    case "spam": return has(t, "SPAM");
    case "trash": return has(t, "TRASH");
    case "label": return !!q.labelId && has(t, q.labelId) && !out(t);
    default: return false;
  }
}
export const viewKey = (q: Pick<ThreadsQuery, "folder" | "labelId" | "q">) => q.folder + "|" + (q.labelId ?? "") + "|" + (q.q ?? "").trim();

// ---- A list row speaks for its folder, the open conversation for all of it: each kept row holds both, so neither overwrites the other.

export const folderKey = (q: Pick<ThreadsQuery, "folder" | "labelId">) => q.folder === "label" ? "label:" + (q.labelId ?? "") : q.folder;

/** The conversation as the folder's list shows it: what that folder's list last said, or what its messages say. */
export function scoped(row: Row, q: Pick<ThreadsQuery, "folder" | "labelId">): Thread {
  const listed = row.f?.[folderKey(q)];
  return flagged(row.t, listed ?? (row.m?.length ? unreadIn(row.m, q.folder, q.labelId) : row.t.unread));
}
/** Whether this folder's list holds the conversation: the service listed it there, else its messages (Archive) or combined labels say so. */
export function shows(row: Row, q: Pick<ThreadsQuery, "folder" | "labelId" | "q">): boolean {
  if (splitUnread(q.q).unread && !scoped(row, q).unread) return false;
  if (row.f?.[folderKey(q)] !== undefined) return true;
  if (q.folder === "archive" && row.m?.length) return row.m.some(inArchive);
  return inView(row.t, { ...q, q: undefined });
}
/** The distinct label sets of a conversation's messages, enough to answer unread for any folder. */
const labelSets = (messages: readonly { labelIds: string[] }[]) => [...new Map(messages.map(m => { const set = [...m.labelIds].sort(); return [set.join(" "), set] as const; })).values()];

/**
 * A plain search of what is kept: words in the subject, snippet and sender name, `from:`, `subject:`, `is:`, `has:attachment` and `-word`. For when the service cannot be asked.
 * A term it cannot follow (`to:`, `label:` and any other operator) is left out of the match and named in `unsupported`; the words are never searched in message bodies. A result is a search of what is kept, never of the whole mailbox.
 */
export function localSearch(threads: Thread[], q: string): { threads: Thread[]; unsupported: string[] } {
  const terms = q.match(/-?(?:\w+:)?(?:"[^"]*"|\S+)/g) ?? [];
  const supported = new Set(["from", "subject", "is", "has"]);
  const unsupported = new Set<string>();
  const used = terms.filter(raw => {
    const op = (raw.startsWith("-") ? raw.slice(1) : raw).split(":");
    if (op.length < 2 || supported.has(op[0])) return true;
    unsupported.add(op[0] + ":");
    return false;
  });
  const who = (t: Thread) => "unknown" in t.from ? (t.from.name ?? "") : t.from.email + " " + (t.from.name ?? "");
  return {
    unsupported: [...unsupported],
    threads: threads.filter(t => {
      const hay = [t.subject, t.snippet, who(t)].join(" ").toLowerCase();
      return used.every(raw => {
        const neg = raw.startsWith("-");
        const [op, ...rest] = (neg ? raw.slice(1) : raw).split(":");
        const value = (rest.length ? rest.join(":") : op).replace(/^"|"$/g, "").toLowerCase();
        let hit: boolean;
        if (!rest.length) hit = hay.includes(value);
        else if (op === "from") hit = who(t).toLowerCase().includes(value);
        else if (op === "subject") hit = t.subject.toLowerCase().includes(value);
        else if (op === "is") hit = value === "unread" ? t.unread : value === "starred" ? t.starred : value === "important" ? t.important : false;
        else hit = value === "attachment" && t.hasAttachments;
        return neg ? !hit : hit;
      });
    }),
  };
}

/** The labels an action sets, as the service applies it. */
export function applyAction(t: Thread, action: string, labelId?: string): Thread {
  const set = new Set(t.labelIds);
  const add = (...l: string[]) => l.forEach(x => set.add(x)), drop = (...l: string[]) => l.forEach(x => set.delete(x));
  switch (action) {
    case "read": drop("UNREAD"); break;
    case "unread": add("UNREAD"); break;
    case "star": add("STARRED"); break;
    case "unstar": drop("STARRED"); break;
    case "important": add("IMPORTANT"); break;
    case "unimportant": drop("IMPORTANT"); break;
    case "archive": drop("INBOX"); break;
    case "inbox": add("INBOX"); break;
    case "spam": add("SPAM"); drop("INBOX"); break;
    case "unspam": drop("SPAM"); add("INBOX"); break;
    // As Gmail and the service do: Trash takes the conversation out of the Inbox, and Restore puts it back there.
    case "trash": add("TRASH"); drop("INBOX"); break;
    case "restore": drop("TRASH", "SPAM"); add("INBOX"); break;
    case "add_label": if (labelId) add(labelId); break;
    case "remove_label": if (labelId) drop(labelId); break;
  }
  return { ...t, labelIds: [...set], unread: set.has("UNREAD"), starred: set.has("STARRED"), important: set.has("IMPORTANT") };
}

// ---- The box of one account.

export type Meta = {
  v: 3; account: string; epoch: number;
  /** The last position of the service's change feed that is applied here. Only `changes` and a first list move it. It is opaque and belongs to `source`. */
  syncCursor: string | null;
  /** Which feed the rows and the cursor come from: Gmail through the direct routes, or the service's Mail mirror. A switch starts the box over. */
  source: "gmail" | "mirror";
  labels: { items: Label[]; at: number; /** A change made or heard of since these were counted. */ outdated?: true } | null;
  /**
   * The mirror crawl of older mail: `folder` is the next folder to read, `cursor` the page within it. `done` is set when every folder was read to its end.
   * `complete` holds only if every page said so too (`complete: true`), the mirror reported its whole history (`partial` records that one of them did not) and every folder was read: it is what lets a list or search say it is exhaustive.
   */
  backfill: { folder: number; cursor: string | null; rows: number; done: boolean; complete: boolean; partial: boolean };
  /** The newest conversations were kept for offline reading (no mirror). */
  warmed: boolean;
  /** Drafts that may be gone and have not been confirmed either way. Written with the change position, so it cannot outrun them. */
  unsure?: string[];
};
export type Row = { t: Thread; /** The revision of the conversation kept in `d.<hash>`. */ d?: string; /** Something changed here that the kept conversation does not show yet. */ x?: true; /** A body in the kept conversation was not read yet by the mirror: a reopen asks again. */ p?: true;
  /** For the state `t.revision` names: what each folder's list said about unread, and the messages' label sets. */
  f?: Record<string, boolean>; m?: string[][] };
export type View = { query: Pick<ThreadsQuery, "folder" | "labelId" | "q">; ids: string[]; next: string | null; at: number; dirty?: true;
  /** The Drafts list's own rows, one per draft in the order of `ids`. They speak for the draft, never for its conversation, so they are not kept in `rows`. */
  own?: Thread[];
  /** What the mirror said of this list: whether it holds the whole history, the search terms it did not apply, and that it was behind. A list built here says its own. */
  complete?: boolean; unsupported?: string[]; behind?: true };

/** Where a saved draft sits: its conversation and its own message, which Gmail replaces on every save. */
export type DraftRef = { threadId?: string; messageId?: string };
const refOf = (d: Draft): DraftRef => ({ threadId: d.mailSelection?.threadId ?? d.threadId, messageId: d.mailSelection?.messageId });

const SHARDS = 128, VIEWS = 24, PERSISTED_IDS = 2000, DETAILS_IN_MEMORY = 30;
const shardOf = (id: string) => { let h = 2166136261; for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 16777619) >>> 0; return h % SHARDS; };
const shardName = (n: number) => "t." + n.toString(16).padStart(2, "0");
const blank = (account: string): Meta => ({ v: 3, account, epoch: 1, syncCursor: null, source: "gmail", labels: null, backfill: { folder: 0, cursor: null, rows: 0, done: false, complete: false, partial: false }, warmed: false });

export type BoxOptions = { defer?: (run: () => void) => void; now?: () => number };
export async function openBox(vault: Vault, blobs: Blobs, account: string, options: BoxOptions = {}) {
  const gen = await vault.ensure();
  const defer = options.defer ?? (run => { setTimeout(run, 250); });
  const now = options.now ?? (() => Date.now());
  let closed = false, seq = 0, held = false;
  const io = {
    read: (name: string) => (closed ? Promise.reject(new StaleOwner()) : vault.use(gen, lease => blobs.read(lease, account, name))),
    write: (name: string, data: Uint8Array) => (closed ? Promise.reject(new StaleOwner()) : vault.use(gen, lease => blobs.write(lease, account, name, data))),
    remove: (name: string) => (closed ? Promise.reject(new StaleOwner()) : vault.use(gen, lease => blobs.remove(lease, account, name))),
  };
  const readJson = async <T>(name: string, ok: (v: unknown) => boolean): Promise<T | null> => {
    const bytes = await io.read(name);
    if (!bytes) return null;
    try { const value = decode<unknown>(bytes); return ok(value) ? value as T : (await io.remove(name), null); }
    catch { await io.remove(name); return null; }
  };

  const stored = await readJson<Meta>("meta", v => !!v && (v as Meta).v === 3 && (v as Meta).account === account && ((v as Meta).source === "gmail" || (v as Meta).source === "mirror") && !!(v as Meta).backfill && typeof (v as Meta).backfill.folder === "number");
  let meta = stored ?? blank(account);
  if (meta.unsure !== undefined && !strings(meta.unsure)) delete meta.unsure;
  /** Meta is written with the first rows or lists, so a copy without one is not this format's. */
  let metaStored = !!stored;
  /** Everything but downloaded attachments goes, to be read again from the service. */
  const clear = async () => {
    const files = await vault.use(gen, lease => blobs.list(lease, account, ""));
    await Promise.all(files.filter(f => !f.name.startsWith("a.")).map(f => io.remove(f.name)));
  };
  // A row saved in an earlier format may hold another folder's unread or a Drafts row in place of its conversation, so such a copy is rebuilt.
  if (!stored) await clear();
  const rows = new Map<string, Row>();
  const shardLoad = await Promise.all(Array.from({ length: SHARDS }, (_, n) => readJson<Record<string, Row>>(shardName(n), v => !!v && typeof v === "object")));
  for (const shard of shardLoad) for (const [id, row] of Object.entries(shard ?? {})) {
    if (!row || !isThread(row.t) || row.t.threadId !== id) continue;
    if (row.f !== undefined && !(row.f && typeof row.f === "object" && Object.values(row.f).every(v => typeof v === "boolean"))) delete row.f;
    if (row.m !== undefined && !(Array.isArray(row.m) && row.m.every(strings))) delete row.m;
    rows.set(id, row);
  }
  const views = new Map<string, View & { used: number }>();
  let useCounter = 0;
  const storedViews = await readJson<{ items: [string, View][] }>("views", v => !!v && Array.isArray((v as { items?: unknown }).items));
  for (const [key, view] of storedViews?.items ?? []) if (view && Array.isArray(view.ids) && (view.own === undefined || (Array.isArray(view.own) && view.own.every(isThread)))) views.set(key, { ...view, used: ++useCounter });

  const dirty = { shards: new Set<number>(), meta: false, views: false };
  let tail: Promise<unknown> = Promise.resolve(), armed = false;
  const touched = new Map<string, number>();
  const names = new Map<string, string>();
  const kept = new Map<string, Detail>();
  // `latest` is the newest answer applied to each draft: a read counts from when it was asked, a save from when it was confirmed.
  const saved = new Map<string, DraftRef>(), retired = new Map<string, number>(), doubted = new Map<string, number>(), latest = new Map<string, number>();
  let scanned: Promise<void> | null = null;
  const remember = (id: string, detail: Detail) => { kept.delete(id); kept.set(id, detail); while (kept.size > DETAILS_IN_MEMORY) kept.delete(kept.keys().next().value!); };

  const run = <T>(work: () => Promise<T>): Promise<T> => { const next = tail.then(work, work); tail = next.catch(() => {}); return next; };
  const names_ = async (prefix: string, key: string) => { const id = prefix + key; let name = names.get(id); if (!name) { name = prefix + digest(account + "\n" + key); names.set(id, name); } return name; };
  async function flush(): Promise<void> {
    armed = false;
    if (closed) return;
    return run(async () => {
      const work = [...dirty.shards];
      const writeViews = dirty.views, writeMeta = dirty.meta || (!metaStored && (writeViews || work.length > 0));
      dirty.shards.clear(); dirty.meta = false; dirty.views = false;
      try {
        for (const n of work) {
          const shard: Record<string, Row> = {};
          for (const [id, row] of rows) if (shardOf(id) === n) shard[id] = row;
          await io.write(shardName(n), encode(shard));
        }
        if (writeViews) {
          const items = [...views].sort((a, b) => b[1].used - a[1].used).slice(0, VIEWS).map(([key, { used: _used, ...view }]) => [key, view.ids.length > PERSISTED_IDS ? { ...view, ids: view.ids.slice(0, PERSISTED_IDS), ...(view.own ? { own: view.own.slice(0, PERSISTED_IDS) } : {}), dirty: true as const } : view] as [string, View]);
          await io.write("views", encode({ items }));
        }
        if (writeMeta) { await io.write("meta", encode(meta)); metaStored = true; }
      } catch (error) {
        for (const n of work) dirty.shards.add(n);
        dirty.meta ||= writeMeta; dirty.views ||= writeViews;
        throw error;
      }
    });
  }
  const arm = () => { if (armed || closed || held) return; armed = true; defer(() => { void flush().catch(() => {}); }); };

  const box = {
    account,
    get meta() { return meta; },
    /** Alive while the owner this box was built for is the signed-in one and it was not wiped or closed. */
    alive: () => !closed && vault.generation === gen,
    /** A number that grows with every local change; a network read takes it before it starts and hands it back to `put`. */
    mark: () => seq,
    save() { dirty.meta = true; arm(); },
    flush,
    /** While a long run (the full-mailbox sync) fills the rows, they are written in larger batches by explicit `flush`; the position is written with them, so a stop loses only a replay. */
    batch(on: boolean) { held = on; if (!on && (dirty.meta || dirty.views || dirty.shards.size)) arm(); },
    close() { closed = true; },

    row: (id: string) => rows.get(id),
    rows: () => [...rows.values()],
    threads: () => [...rows.values()].map(r => r.t),
    /** Conversations whose bodies the mirror had not read when they were kept. */
    pending: () => [...rows].filter(([, r]) => r.p).map(([id]) => id),
    size: () => rows.size,
    /** A conversation from a network read; `folder` names the list it came from. A row changed here after the read began is kept as it is, so a late answer cannot undo it. */
    put(t: Thread, since?: number, folder?: string): boolean {
      if (closed || !isThread(t)) return false;
      if (since !== undefined && (touched.get(t.threadId) ?? 0) > since) return false;
      const old = rows.get(t.threadId), same = old?.t.revision === t.revision;
      const f = { ...(same ? old!.f : undefined), ...(folder ? { [folder]: t.unread } : {}) };
      rows.set(t.threadId, { t, ...(old?.d ? { d: old.d } : {}), ...(same && old!.x ? { x: true as const } : {}), ...(old?.p ? { p: true as const } : {}), ...(Object.keys(f).length ? { f } : {}), ...(same && old!.m ? { m: old!.m } : {}) });
      dirty.shards.add(shardOf(t.threadId)); arm();
      return true;
    },
    /** An action the service applied to the whole conversation, followed into every folder's answer. */
    acted(id: string, action: string, labelId?: string, revision?: string): boolean {
      if (!box.patch(id, t => ({ ...applyAction(t, action, labelId), ...(revision ? { revision } : {}) }), true)) return false;
      const row = rows.get(id)!;
      if (row.m) row.m = row.m.map(set => applyAction({ ...row.t, labelIds: set }, action, labelId).labelIds);
      if (row.f && (action === "read" || action === "unread")) row.f = Object.fromEntries(Object.keys(row.f).map(k => [k, action === "unread"]));
      // What a folder's list said stands unless the action can take the conversation out of it; a move into or out of Trash or Spam changes every folder.
      else if (row.f) {
        const out = action === "archive" ? ["inbox", "needs_reply"] : action === "inbox" ? ["archive"] : action === "unstar" ? ["starred"]
          : action === "remove_label" ? [folderKey({ folder: "label", labelId })] : ["trash", "restore", "spam", "unspam"].includes(action) ? Object.keys(row.f) : [];
        for (const k of out) delete row.f[k];
      }
      return true;
    },
    /** A change made here (an action, a removal): it outranks every network read that began earlier. */
    patch(id: string, change: (t: Thread) => Thread, flag = false): Thread | null {
      const row = rows.get(id);
      if (closed || !row) return null;
      touched.set(id, ++seq);
      row.t = change(row.t);
      if (flag) row.x = true;
      dirty.shards.add(shardOf(id)); arm();
      return row.t;
    },
    dirtyRow(id: string) { const row = rows.get(id); if (!closed && row) { touched.set(id, ++seq); row.x = true; dirty.shards.add(shardOf(id)); arm(); } },
    remove(id: string) {
      if (closed) return;
      touched.set(id, ++seq);
      if (rows.delete(id)) { dirty.shards.add(shardOf(id)); arm(); }
      kept.delete(id);
      void names_("d.", id).then(name => io.remove(name)).catch(() => {});
    },

    async detail(id: string): Promise<{ detail: Detail; fresh: boolean } | null> {
      const row = rows.get(id);
      if (!row?.d) return null;
      let detail = kept.get(id) ?? null;
      if (!detail) {
        detail = await readJson<Detail>(await names_("d.", id), isDetail);
        if (!detail) { delete row.d; dirty.shards.add(shardOf(id)); arm(); return null; }
        remember(id, detail);
      }
      return { detail, fresh: row.d === row.t.revision && !row.x && !row.p };
    },
    /** `authoritative` is for what the service just answered about one conversation: it replaces the row and outranks older reads. */
    async putDetail(detail: Detail, since?: number, authoritative = false): Promise<boolean> {
      if (closed || !isDetail(detail)) return false;
      const id = detail.thread.threadId;
      if (since !== undefined && (touched.get(id) ?? 0) > since) return false;
      const bytes = encode(detail);
      if (bytes.length > 16 * 1024 * 1024) return false;
      await io.write(await names_("d.", id), bytes);
      if (closed || (since !== undefined && (touched.get(id) ?? 0) > since)) return false;
      if (authoritative) touched.set(id, ++seq);
      const old = rows.get(id);
      rows.set(id, { t: detail.thread, d: detail.thread.revision, m: labelSets(detail.messages), ...(old?.f && old.t.revision === detail.thread.revision ? { f: old.f } : {}), ...(detail.messages.some(m => m.bodyState === "pending") ? { p: true as const } : {}) });
      remember(id, detail);
      dirty.shards.add(shardOf(id)); arm();
      return true;
    },

    view(key: string) { const v = views.get(key); if (v) v.used = ++useCounter; return v; },
    setView(key: string, view: View) { views.set(key, { ...view, used: ++useCounter }); while (views.size > VIEWS) { const oldest = [...views].sort((a, b) => a[1].used - b[1].used)[0][0]; views.delete(oldest); } dirty.views = true; arm(); },
    /** Every kept list, for a change that has to be followed into them; call `viewsChanged` after. */
    eachView(visit: (view: View) => void) { for (const view of views.values()) visit(view); },
    viewsChanged() { dirty.views = true; arm(); },

    /** Read after any write under way, so it is the newest one kept. */
    draft(id: string) { return run(async () => readJson<Draft>(await names_("dr.", id), isDraft)); },
    /** The drafts saved here with where each was: read once, then followed as they are written. */
    async heldDrafts(): Promise<[string, DraftRef][]> {
      scanned ??= (async () => {
        for (const file of await vault.use(gen, lease => blobs.list(lease, account, "dr."))) {
          const draft = await readJson<Draft>(file.name, isDraft);
          if (draft && !saved.has(draft.draftId)) saved.set(draft.draftId, refOf(draft));
        }
      })().catch(error => { scanned = null; throw error; });
      await scanned;
      return [...saved];
    },
    /** `since` is when its read was asked (`asking`): an answer older than what was applied since, or than a confirmed removal, is not kept. Draft files change one at a time. */
    putDraft(draft: Draft, since?: number) {
      return run(async () => {
        if (!isDraft(draft) || (since !== undefined && (box.retired(draft.draftId, since) || box.superseded(draft.draftId, since)))) return;
        if (since !== undefined) latest.set(draft.draftId, since);
        await io.write(await names_("dr.", draft.draftId), encode(draft));
        saved.set(draft.draftId, refOf(draft));
      });
    },
    dropDraft(id: string) { return run(async () => { await io.remove(await names_("dr.", id)); saved.delete(id); }); },
    /** The order of a draft read: each one is told apart from every other, so the later request wins whichever answers first. */
    asking: () => ++seq,
    /** The service confirmed a save: a read asked before now may still carry the text from before it. */
    wroteDraft(id: string) { latest.set(id, ++seq); },
    superseded: (id: string, since: number): boolean => (latest.get(id) ?? -1) > since,
    /** The provider said it is gone, or we deleted it: a read already under way cannot bring it back. */
    retireDraft(id: string) { retired.set(id, ++seq); box.settle(id); return box.dropDraft(id); },
    retired: (id: string, since = -1): boolean => (retired.get(id) ?? -1) > since,
    /** Confirmations still open. An answer to a read begun before the latest doubt does not close it. */
    doubts: (): string[] => meta.unsure ?? [],
    doubt(id: string) { doubted.set(id, ++seq); if (!box.doubts().includes(id)) { meta.unsure = [...box.doubts(), id]; box.save(); } },
    settle(id: string, since = seq) {
      if ((doubted.get(id) ?? 0) > since || !box.doubts().includes(id)) return;
      meta.unsure = box.doubts().filter(x => x !== id);
      box.save();
    },

    async download(messageId: string, attachmentId: string, declared?: number): Promise<{ mimeType: string; bytes: ArrayBuffer } | null> {
      const bytes = await io.read(await names_("a.", messageId + "\n" + attachmentId));
      if (!bytes || bytes.length < 4) return null;
      const head = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0);
      if (head > 400 || 4 + head > bytes.length) return null;
      try {
        const info = decode<{ mimeType: string; size: number }>(bytes.subarray(4, 4 + head));
        const body = bytes.subarray(4 + head);
        if (!str(info.mimeType, 127) || info.size !== body.length || (declared !== undefined && declared !== body.length)) return null;
        return { mimeType: info.mimeType, bytes: body.slice().buffer };
      } catch { return null; }
    },
    /** Only a download whose size is the one the message declared is kept. */
    async putDownload(messageId: string, attachmentId: string, file: { mimeType: string; bytes: ArrayBuffer }, declared?: number): Promise<boolean> {
      const body = new Uint8Array(file.bytes);
      if (!str(file.mimeType, 127) || (declared !== undefined && declared !== body.length) || body.length > 30 * 1024 * 1024) return false;
      const head = encode({ mimeType: file.mimeType, size: body.length });
      const all = new Uint8Array(4 + head.length + body.length);
      new DataView(all.buffer).setUint32(0, head.length);
      all.set(head, 4); all.set(body, 4 + head.length);
      await io.write(await names_("a.", messageId + "\n" + attachmentId), all);
      return true;
    },

    setLabels(items: Label[]) { if (!closed && items.every(isLabel)) { meta.labels = { items, at: now() }; box.save(); } },

    /** A new start: the service said the position is gone, or the feed it comes from changed. Everything but downloaded attachments is dropped and read again. */
    async reset(source: Meta["source"] = meta.source): Promise<void> {
      seq++;
      meta = { ...blank(account), source, epoch: meta.epoch + 1, ...(meta.unsure ? { unsure: meta.unsure } : {}) };
      rows.clear(); views.clear(); kept.clear(); touched.clear(); saved.clear(); scanned = null;
      dirty.shards.clear(); dirty.meta = false; dirty.views = false;
      await run(async () => {
        await clear();
        await io.write("meta", encode(meta));
        metaStored = true;
      });
    },
    /** The account was disconnected or is another one now: nothing of it stays, and nothing late can write into it. */
    async wipe(): Promise<void> {
      closed = true; seq++;
      rows.clear(); views.clear(); kept.clear();
      await run(() => vault.use(gen, lease => blobs.purge(lease, account)));
    },
  };
  return box;
}
export type Box = Awaited<ReturnType<typeof openBox>>;

/** The status is kept for the owner, not an account: the page asks for it before it knows which account it is. */
export const OWNER_SPACE = "owner-status";
export async function readStatus(vault: Vault, blobs: Blobs): Promise<Status | null> {
  const gen = await vault.ensure();
  const bytes = await vault.use(gen, lease => blobs.read(lease, OWNER_SPACE, "status"));
  if (!bytes) return null;
  try {
    const s = decode<Status>(bytes);
    return s && typeof s === "object" && (s.accountId === null || str(s.accountId, 1100)) && s.capabilities && typeof s.undoSeconds === "number" ? s : null;
  } catch { return null; }
}
export async function writeStatus(vault: Vault, blobs: Blobs, status: Status | null): Promise<void> {
  const gen = await vault.ensure();
  if (status) await vault.use(gen, lease => blobs.write(lease, OWNER_SPACE, "status", encode(status)));
  else await vault.use(gen, lease => blobs.remove(lease, OWNER_SPACE, "status"));
}
