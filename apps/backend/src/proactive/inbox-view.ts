import { createHash } from 'node:crypto';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { FastifyBaseLogger, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { InboxIndex, InboxIndexRow } from '../inbox/item-index.js';
import { isInboxId, withoutIdComment } from '../inbox/note.js';
import type { InboxItem, InboxStore } from '../inbox/store.js';
import { safeErrorFields } from '../logging.js';
import { VaultFileTooLargeError } from '../vault/github-client.js';
import { findingMaterial, type AttachedSubject } from './conversation-context.js';
import type { ProactiveItemsStore } from './store.js';
import type { Item } from './types.js';

/** The exact card a client attaches to a Chat message. `revision` is opaque and changes with the item. */
export const inboxSubjectSchema = z.strictObject({
  kind: z.enum(['finding', 'capture']),
  id: z.string().min(8).max(36),
  revision: z.string().regex(/^[0-9a-f]{64}$/u),
});
export type InboxSubjectRef = z.infer<typeof inboxSubjectSchema>;

export interface InboxCard {
  readonly id: string;
  readonly title: string;
  readonly reason: string | null;
  readonly source: string;
  readonly createdAt: string;
  readonly state: 'open' | 'snoozed' | 'dismissed' | 'closed';
  readonly subject: InboxSubjectRef;
  /** Every finding merged into this card, so a push for any of them opens it. */
  readonly findingIds: readonly string[];
  readonly finding: ReturnType<typeof findingFields> | null;
  readonly capture: {
    readonly id: string; readonly path: string; readonly closed: boolean; readonly scope?: 'work' | 'personal';
    readonly lastFeedback?: 'up' | 'down'; readonly lastFeedbackAt?: string;
  } | null;
}

type AttachedKind = InboxSubjectRef['kind'];
export type InboxView = 'open' | 'history';

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu;
/** A nudge's finding key: `inbox:<note id>`, or the earlier key that also ended in its review date. */
const linkedKey = /^inbox:([0-9a-f]{8,32})(?::\d{4}-\d{2}-\d{2})?$/u;
const maxLinks = 1_000;
const maxRows = 200;
const maxNoteCharacters = 10_000;

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const findingRevision = (item: Item) => digest(['finding', item.id, findingMaterial(item)]);
const captureRevision = (note: InboxItem, linked: Item | undefined) =>
  digest(['capture', note.sha, linked?.id ?? null, linked ? findingMaterial(linked) : null]);
/** The newest finding still in play speaks for a note; a dismissed one only when nothing else is linked. */
const primary = (linked: readonly Item[]) => linked.find(item => item.state !== 'dismissed') ?? linked[0];
const snoozed = (item: Item, now: Date) => item.state === 'snoozed' &&
  (item.snoozedUntil === null || Date.parse(item.snoozedUntil) > now.getTime());

/** A note id can exist both live and closed; the live note is the item. */
function byNoteId(notes: readonly InboxItem[]): Map<string, InboxItem> {
  const found = new Map<string, InboxItem>();
  for (const note of notes) if (!found.has(note.id) || (found.get(note.id)!.closed && !note.closed)) found.set(note.id, note);
  return found;
}

function findingFields(item: Item) {
  return {
    id: item.id, state: item.state, feedback: item.feedback, category: item.category, urgency: item.urgency,
    dueAt: item.dueAt, snoozedUntil: item.snoozedUntil, todoAdded: item.todoAdded, fewerLikeThis: item.fewerLikeThis === true,
  };
}

function findingCard(item: Item, now: Date): InboxCard {
  return {
    id: `finding:${item.id}`,
    title: item.title,
    reason: item.body || null,
    source: [...new Set(item.evidence.map(({ label }) => label))].join(', ') || 'Jarvis',
    createdAt: item.createdAt,
    state: item.state === 'dismissed' ? 'dismissed' : snoozed(item, now) ? 'snoozed' : 'open',
    subject: { kind: 'finding', id: item.id, revision: findingRevision(item) },
    findingIds: [item.id],
    finding: findingFields(item),
    capture: null,
  };
}

function captureCard(note: InboxItem, linked: readonly Item[], row: InboxIndexRow | undefined, now: Date): InboxCard {
  const finding = primary(linked);
  const indexed = row && !note.closed && (row.path === null || row.path === note.path) ? row : undefined;
  const createdAt = note.date
    ? indexed?.createdAt.toISOString().startsWith(note.date) ? indexed.createdAt.toISOString() : `${note.date}T00:00:00.000Z`
    : indexed?.createdAt.toISOString() ?? finding?.createdAt ?? new Date(0).toISOString();
  return {
    id: `capture:${note.id}`,
    title: note.title,
    reason: finding?.body || note.excerpt || null,
    source: 'Inbox note',
    createdAt,
    state: note.closed ? 'closed' : finding && snoozed(finding, now) ? 'snoozed' : 'open',
    subject: { kind: 'capture', id: note.id, revision: captureRevision(note, finding) },
    findingIds: linked.map(({ id }) => id),
    finding: finding ? findingFields(finding) : null,
    capture: {
      id: note.id, path: note.path, closed: note.closed,
      ...(note.scope ? { scope: note.scope } : {}),
      ...(indexed?.lastFeedback ? { lastFeedback: indexed.lastFeedback } : {}),
      ...(indexed?.lastFeedbackAt ? { lastFeedbackAt: indexed.lastFeedbackAt.toISOString() } : {}),
    },
  };
}

function findingData(item: Item) {
  return {
    id: item.id, title: item.title, body: item.body, category: item.category, urgency: item.urgency, dueAt: item.dueAt,
    state: item.state, createdAt: item.createdAt, evidence: item.evidence, feedback: item.feedback, todoAdded: item.todoAdded,
  };
}

/** One Proactive Inbox over captured notes and findings. It only reads; every action keeps its existing endpoint. */
export function createProactiveInboxView(options: {
  readonly items: Pick<ProactiveItemsStore, 'list' | 'get' | 'listByKey'>;
  readonly inbox?: Pick<InboxStore, 'list' | 'findMany' | 'entries' | 'read'> | undefined;
  readonly index?: Pick<InboxIndex, 'rows'> | undefined;
  readonly now?: () => Date;
}) {
  const { items, inbox, index } = options;
  const clock = options.now ?? (() => new Date());

  async function linkedFindings(prefix: string): Promise<Map<string, Item[]>> {
    const grouped = new Map<string, Item[]>();
    for (const { key, item } of await items.listByKey(prefix, maxLinks)) {
      const id = linkedKey.exec(key)?.[1];
      if (id && item.kind === 'finding') grouped.set(id, [...grouped.get(id) ?? [], item]);
    }
    return grouped;
  }
  const linkedTo = async (id: string) => (await linkedFindings(`inbox:${id}`)).get(id) ?? [];

  /** The index is a cache; a missing or failing one only costs the capture time and rating. */
  async function indexRows(signal: AbortSignal): Promise<Map<string, InboxIndexRow>> {
    if (!index) return new Map();
    try {
      return new Map((await index.rows(signal)).map(row => [row.itemId, row]));
    } catch (error) {
      if (signal.aborted) throw error;
      return new Map();
    }
  }

  async function findNote(id: string, signal: AbortSignal): Promise<InboxItem | undefined> {
    if (!inbox || !isInboxId(id)) return undefined;
    return byNoteId(await inbox.findMany([id], signal)).get(id);
  }

  async function notesFor(view: InboxView, limit: number, signal: AbortSignal) {
    if (!inbox) return { notes: [] as InboxItem[], truncated: false };
    if (view === 'open') {
      const { items: notes, truncated } = await inbox.list({ limit: maxRows }, signal);
      return { notes: [...notes], truncated };
    }
    // Closed names start with their date, so the newest come first and an old archive never hides them.
    const closed = (await inbox.entries(signal)).filter(entry => entry.closed)
      .sort((left, right) => right.path.localeCompare(left.path));
    const notes: InboxItem[] = [];
    for (const { path } of closed.slice(0, limit)) {
      try {
        const note = await inbox.read(path, signal);
        if (note) notes.push(note);
      } catch (error) {
        if (!(error instanceof VaultFileTooLargeError)) throw error;
      }
    }
    return { notes, truncated: closed.length > limit };
  }

  async function list(view: InboxView, limit: number, signal: AbortSignal): Promise<{ cards: InboxCard[]; truncated: boolean }> {
    const now = clock();
    const [linked, rows, page, findings] = await Promise.all([
      inbox ? linkedFindings('inbox:') : new Map<string, Item[]>(),
      indexRows(signal),
      notesFor(view, limit, signal),
      items.list(view === 'open' ? 'open' : 'earlier', maxRows, now),
    ]);
    const notes = byNoteId(page.notes);
    const missing = [...linked.keys()].filter(id => !notes.has(id));
    if (inbox && missing.length > 0) {
      for (const [id, note] of byNoteId(await inbox.findMany(missing, signal))) notes.set(id, note);
    }
    // A finding shown on its note's card is never listed a second time.
    const merged = new Set([...linked].filter(([id]) => notes.has(id)).flatMap(([, group]) => group.map(({ id }) => id)));
    const cards = [
      ...[...notes.values()].map(note => captureCard(note, linked.get(note.id) ?? [], rows.get(note.id), now)),
      ...findings.filter(item => item.kind === 'finding' && !merged.has(item.id)).map(item => findingCard(item, now)),
    ].filter(card => (card.state === 'open') === (view === 'open'))
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt));
    return { cards: cards.slice(0, limit), truncated: page.truncated || findings.length >= maxRows || cards.length > limit };
  }

  async function get(id: string, signal: AbortSignal): Promise<InboxCard | undefined> {
    const now = clock();
    const key = id.replace(/^(?:capture|finding):/u, '');
    let noteId = key;
    let finding: Item | undefined;
    if (uuid.test(key)) {
      finding = await items.get(key);
      if (!finding || finding.kind !== 'finding') return undefined;
      const linked = inbox ? await linkedFindings('inbox:') : new Map<string, Item[]>();
      noteId = [...linked].find(([, group]) => group.some(item => item.id === finding!.id))?.[0] ?? '';
    }
    const note = await findNote(noteId, signal);
    if (!note) return finding ? findingCard(finding, now) : undefined;
    return captureCard(note, await linkedTo(note.id), (await indexRows(signal)).get(note.id), now);
  }

  const captureData = (note: InboxItem, linked: Item | undefined) => ({
    kind: 'capture', id: note.id, title: note.title,
    note: withoutIdComment(note.content).slice(0, maxNoteCharacters), closed: note.closed,
    ...(linked ? { linkedFinding: findingData(linked) } : {}),
  });

  /** The attached item as it is now. A changed or removed one is stale, never swapped for another. */
  async function resolveSubject(ref: InboxSubjectRef, signal: AbortSignal): Promise<AttachedSubject | 'stale'> {
    if (ref.kind === 'finding') {
      const item = uuid.test(ref.id) ? await items.get(ref.id) : undefined;
      if (!item || item.kind !== 'finding' || findingRevision(item) !== ref.revision) return 'stale';
      return {
        data: { kind: 'finding', ...findingData(item) },
        finding: { itemId: item.id, material: findingMaterial(item) },
      };
    }
    const note = await findNote(ref.id, signal);
    if (!note) return 'stale';
    const linked = primary(await linkedTo(note.id));
    if (captureRevision(note, linked) !== ref.revision) return 'stale';
    return {
      data: captureData(note, linked),
      captureId: note.id,
      ...(linked ? { finding: { itemId: linked.id, material: findingMaterial(linked) } } : {}),
    };
  }

  /** A saved attachment as it is now, whatever its revision; undefined once it is gone. */
  async function currentData(kind: AttachedKind, id: string, signal: AbortSignal): Promise<Record<string, unknown> | undefined> {
    if (kind === 'finding') {
      const item = uuid.test(id) ? await items.get(id) : undefined;
      return item?.kind === 'finding' ? { kind: 'finding', ...findingData(item) } : undefined;
    }
    const note = await findNote(id, signal);
    return note ? captureData(note, primary(await linkedTo(note.id))) : undefined;
  }

  return { list, get, resolveSubject, currentData };
}

export type ProactiveInboxView = ReturnType<typeof createProactiveInboxView>;

export function registerProactiveInboxRoutes<Logger extends FastifyBaseLogger>(
  app: FastifyInstance<Server, IncomingMessage, ServerResponse, Logger>,
  view: ProactiveInboxView,
  ownerObjectId: string,
): void {
  const ownerOnly = (request: FastifyRequest, reply: FastifyReply): boolean => {
    reply.header('Cache-Control', 'private, no-cache');
    if (!request.inboxCaptureCredentialHash && !request.agentPrincipal &&
        request.principal?.objectId.toLowerCase() === ownerObjectId.toLowerCase()) return true;
    void reply.code(403).send({ error: 'forbidden' });
    return false;
  };
  const unavailable = (request: FastifyRequest, reply: FastifyReply, error: unknown) => {
    request.log.warn(safeErrorFields(error), 'proactive.inbox_unavailable');
    return reply.code(503).send({ error: 'inbox_unavailable' });
  };

  app.get('/proactive/inbox', async (request, reply) => {
    if (!ownerOnly(request, reply)) return reply;
    const query = request.query as Record<string, unknown>;
    const state = query.view ?? 'open';
    const value = query.limit ?? '50';
    const limit = typeof value === 'string' && /^\d+$/u.test(value) ? Number(value) : Number.NaN;
    if (Object.keys(query).some(key => key !== 'view' && key !== 'limit') || (state !== 'open' && state !== 'history') ||
        !Number.isInteger(limit) || limit < 1 || limit > 100) {
      return reply.code(400).send({ error: 'invalid_request' });
    }
    try {
      // `chatSubject` tells a client that this server binds a card's subject to a Chat message.
      return { ...await view.list(state, limit, AbortSignal.timeout(20_000)), chatSubject: true };
    } catch (error) {
      return unavailable(request, reply, error);
    }
  });

  app.get<{ Params: { id: string } }>('/proactive/inbox/:id', async (request, reply) => {
    if (!ownerOnly(request, reply)) return reply;
    try {
      const card = await view.get(request.params.id, AbortSignal.timeout(20_000));
      return card ? { card, chatSubject: true } : reply.code(404).send({ error: 'not_found' });
    } catch (error) {
      return unavailable(request, reply, error);
    }
  });
}
