import { createHash, timingSafeEqual } from 'node:crypto';

/**
 * The shared grocery list, contract v1. Apple Reminders is authoritative: `items` is only what the linked iPhone last read, and
 * every edit stays a queued change until that iPhone reports what Apple holds. Nothing here talks to Apple.
 */
export const groceryLinkStatuses = ['linked', 'needsAccess', 'missing'] as const;
export const groceryChangeKinds = ['add', 'rename', 'complete', 'reopen'] as const;
export const groceryReceiptStatuses = ['confirmed', 'conflict', 'uncertain', 'failed'] as const;

export type GroceryLinkStatus = typeof groceryLinkStatuses[number];
export type GroceryChangeKind = typeof groceryChangeKinds[number];
export type GroceryReceiptStatus = typeof groceryReceiptStatuses[number];
export type GroceryChangeStatus = 'pending' | GroceryReceiptStatus;

export interface GroceryItem { readonly id: string; readonly title: string; readonly completed: boolean; readonly revision: string }
export interface GroceryChange {
  readonly requestId: string; readonly kind: GroceryChangeKind; readonly itemId?: string; readonly title?: string;
  readonly expectedRevision?: string;
  /** The earlier edit of the same item this one was made on top of. The phone applies it only after that edit. */
  readonly afterRequestId?: string;
  readonly status: GroceryChangeStatus;
  /** Only on a replayed edit: a later confirmed edit of the same thing settled it. `status` is still its own outcome. */
  readonly superseded?: true;
}
export interface GroceryLink { readonly id: string; readonly name: string; readonly status: GroceryLinkStatus; readonly syncedAt: string }
export interface GroceryState { readonly link: GroceryLink | null; readonly items: readonly GroceryItem[]; readonly changes: readonly GroceryChange[] }

export interface GroceryRecord {
  readonly version: 1;
  /** `apnsToken` wakes the linked phone only; it is never returned, logged or used for alerts. */
  readonly link: (GroceryLink & { readonly keyHash: string; readonly apnsToken?: string }) | null;
  readonly items: readonly GroceryItem[];
  readonly changes: readonly GroceryChange[];
  /**
   * Edits of this link that have left `changes`, by request ID: `<outcome>:<digest of what was asked>`, plus `:superseded`
   * when a later confirmed edit settled it. No titles are kept, and it goes with the link.
   */
  readonly answered?: Readonly<Record<string, string>>;
  /** Links that were replaced or removed, so a delayed link request can never bring one back. */
  readonly retired: readonly { readonly id: string; readonly keyHash: string }[];
}

export interface GroceryChangeRequest {
  readonly linkId: string; readonly requestId: string; readonly kind: GroceryChangeKind; readonly itemId?: string;
  readonly title?: string; readonly expectedRevision?: string; readonly afterRequestId?: string;
}

export type GroceryErrorCode = 'grocery_link_changed' | 'grocery_key_rejected' | 'grocery_request_reused' |
  'grocery_queue_full' | 'grocery_change_invalid' | 'grocery_unavailable';

export class GroceryError extends Error {
  constructor(readonly code: GroceryErrorCode, readonly statusCode: 400 | 409 | 429 | 503) {
    super(code);
    this.name = 'GroceryError';
  }
}

export const maxPendingChanges = 500;
/** How many confirmed edits stay listed. Unconfirmed ones stay until something settles them. */
const maxListedConfirmed = 200;

export const emptyGroceryRecord = (): GroceryRecord => ({ version: 1, link: null, items: [], changes: [], retired: [] });

/** Compares titles the way Dan means them; titles themselves are never rewritten. */
export const titleKey = (title: string) => title.normalize('NFC').replace(/\s+/gu, ' ').trim().toLocaleLowerCase('da');

export const groceryKeyHash = (key: string) => createHash('sha256').update(key, 'utf8').digest('hex');

const sameHash = (left: string, right: string) =>
  left.length === right.length && timingSafeEqual(Buffer.from(left, 'hex'), Buffer.from(right, 'hex'));

export function groceryView(record: GroceryRecord): GroceryState {
  if (!record.link) return { link: null, items: [], changes: [] };
  const { id, name, status, syncedAt } = record.link;
  return { link: { id, name, status, syncedAt }, items: record.items, changes: record.changes };
}

const digestOf = (change: GroceryChange | GroceryChangeRequest) => createHash('sha256')
  .update(JSON.stringify([change.kind, change.itemId, change.title, change.expectedRevision, change.afterRequestId]))
  .digest('base64url').slice(0, 16);

/** What is known about an edit that has left `changes`. */
export function answeredEdit(record: GroceryRecord, requestId: string) {
  const [status, digest, mark] = record.answered?.[requestId]?.split(':') ?? [];
  return status === undefined ? undefined : {
    status: status as GroceryReceiptStatus, digest,
    ...(mark === 'superseded' ? { superseded: true as const } : {}),
  };
}

/** What an edit is about, so a later confirmed edit of the same thing can settle an earlier unconfirmed one. */
const subjectOf = (change: GroceryChange) => change.kind === 'add'
  ? `add:${titleKey(change.title!)}` : `${change.kind === 'rename' ? 'name' : 'done'}:${change.itemId}`;

/** The earlier unconfirmed edits that a later confirmed edit of the same thing has settled. */
function superseded(changes: readonly GroceryChange[]): string[] {
  const confirmed = new Set<string>();
  return [...changes].reverse().flatMap(change => {
    if (change.status === 'confirmed') { confirmed.add(subjectOf(change)); return []; }
    return change.status !== 'pending' && confirmed.has(subjectOf(change)) ? [change.requestId] : [];
  });
}

/**
 * Pending edits stay listed until the phone answers them, and so do the edits they build on. Uncertain, failed and conflicting
 * ones stay listed so Dan can see they may not have reached Apple, until they are settled. Of the confirmed ones only the latest
 * stay listed. An edit that leaves keeps its identity and outcome, without titles, so it is never queued twice.
 */
function withHistory(record: GroceryRecord, changes: readonly GroceryChange[], offList: readonly string[] = []): GroceryRecord {
  const needed = new Set(changes.filter(change => change.status === 'pending').map(change => change.afterRequestId));
  const confirmed = changes.filter(change => change.status === 'confirmed' && !needed.has(change.requestId));
  const settled = new Set(superseded(changes));
  const leaving = new Set([
    ...confirmed.slice(0, Math.max(0, confirmed.length - maxListedConfirmed)).map(change => change.requestId),
    ...settled, ...offList,
  ].filter(requestId => !needed.has(requestId)));
  if (leaving.size === 0) return { ...record, changes };
  const answered = { ...record.answered };
  for (const change of changes) {
    if (!leaving.has(change.requestId)) continue;
    answered[change.requestId] = `${change.status}:${digestOf(change)}${settled.has(change.requestId) ? ':superseded' : ''}`;
  }
  return { ...record, changes: changes.filter(change => !leaving.has(change.requestId)), answered };
}

/** The phone can still settle an uncertain edit that is no longer listed. */
function withLaterEvidence(answered: GroceryRecord['answered'], receipts: ReadonlyMap<string, GroceryReceiptStatus>) {
  let result = answered;
  for (const [requestId, status] of receipts) {
    const past = result?.[requestId];
    if (past?.startsWith('uncertain:')) result = { ...result, [requestId]: `${status}${past.slice('uncertain'.length)}` };
  }
  return result;
}

/** Relinking is a manual step, so every earlier link is remembered: none of them may ever return. */
function retire(record: GroceryRecord): GroceryRecord['retired'] {
  return record.link
    ? [...record.retired, { id: record.link.id, keyHash: record.link.keyHash }]
    : record.retired;
}

/** The current link, proven by the phone's per-link key. */
function requirePhoneLink(record: GroceryRecord, linkId: string, keyHash: string) {
  if (record.link?.id !== linkId) throw new GroceryError('grocery_link_changed', 409);
  if (!sameHash(record.link.keyHash, keyHash)) throw new GroceryError('grocery_key_rejected', 409);
  return record.link;
}

export function linkGroceryList(record: GroceryRecord, input: {
  readonly linkId: string; readonly previousLinkId: string | null; readonly name: string; readonly items: readonly GroceryItem[];
  readonly apnsToken?: string;
}, keyHash: string, now: string): GroceryRecord {
  const token = input.apnsToken === undefined ? {} : { apnsToken: input.apnsToken.toLowerCase() };
  if (record.link?.id === input.linkId) {
    // A retried link request changes nothing but a rotated wake token.
    const link = requirePhoneLink(record, input.linkId, keyHash);
    return token.apnsToken === undefined || token.apnsToken === link.apnsToken
      ? record : { ...record, link: { ...link, ...token } };
  }
  if (record.retired.some(link => link.id === input.linkId) || (record.link?.id ?? null) !== input.previousLinkId) {
    throw new GroceryError('grocery_link_changed', 409);
  }
  return {
    version: 1,
    link: { id: input.linkId, name: input.name, status: 'linked', syncedAt: now, keyHash, ...token },
    items: input.items,
    changes: [],
    retired: retire(record),
  };
}

export function syncGroceryList(record: GroceryRecord, input: {
  readonly linkId: string; readonly name: string; readonly status: GroceryLinkStatus; readonly items: readonly GroceryItem[];
  readonly receipts: readonly { readonly requestId: string; readonly status: GroceryReceiptStatus }[];
  readonly apnsToken?: string;
}, keyHash: string, now: string): GroceryRecord {
  const link = requirePhoneLink(record, input.linkId, keyHash);
  const receipts = new Map(input.receipts.map(receipt => [receipt.requestId, receipt.status]));
  const refused = new Set<string>();
  const changes = record.changes.map(change => {
    const receipt = receipts.get(change.requestId);
    // Only an open change moves: a late or repeated receipt never rewrites a confirmed, refused or conflicting one.
    let status = receipt && (change.status === 'pending' || change.status === 'uncertain') ? receipt : change.status;
    // An edit built on one that was never applied can no longer be applied either. Predecessors come first in the queue.
    if (status === 'pending' && change.afterRequestId && refused.has(change.afterRequestId)) status = 'conflict';
    if (status === 'conflict' || status === 'failed') refused.add(change.requestId);
    return status === change.status ? change : { ...change, status };
  });
  const linked = input.status === 'linked';
  // Once the phone's list no longer holds a row, an unconfirmed edit of it has nothing left to redo. Only edits already
  // shown as unconfirmed go, so every outcome is listed at least once.
  const rows = new Set(input.items.map(item => item.id));
  const offList = !linked ? [] : record.changes
    .filter(change => change.status !== 'pending' && change.status !== 'confirmed' && change.itemId && !rows.has(change.itemId))
    .map(change => change.requestId);
  const answered = withLaterEvidence(record.answered, receipts);
  return withHistory({
    ...record,
    ...(answered ? { answered } : {}),
    link: {
      ...link, name: input.name, status: input.status, syncedAt: linked ? now : link.syncedAt,
      ...(input.apnsToken === undefined ? {} : { apnsToken: input.apnsToken.toLowerCase() }),
    },
    items: linked ? input.items : [],
  }, changes, offList);
}

export function unlinkGroceryList(record: GroceryRecord, linkId: string, keyHash: string): GroceryRecord {
  if (record.link?.id !== linkId) {
    // A repeated unlink of an already replaced or removed link succeeds without touching the current one.
    if (record.retired.some(link => link.id === linkId && sameHash(link.keyHash, keyHash))) return record;
    throw new GroceryError('grocery_link_changed', 409);
  }
  requirePhoneLink(record, linkId, keyHash);
  return { ...emptyGroceryRecord(), retired: retire(record) };
}

/** Removes a wake token APNs rejected, unless the phone has already replaced it. */
export function forgetGroceryToken(record: GroceryRecord, apnsToken: string): GroceryRecord {
  if (record.link?.apnsToken !== apnsToken) return record;
  const { id, name, status, syncedAt, keyHash } = record.link;
  return { ...record, link: { id, name, status, syncedAt, keyHash } };
}

const sameChange = (change: GroceryChange, request: GroceryChangeRequest) => change.kind === request.kind &&
  change.itemId === request.itemId && change.title === request.title &&
  change.expectedRevision === request.expectedRevision && change.afterRequestId === request.afterRequestId;

/** Which fields each kind of change carries; anything else is a malformed request, never silently dropped. */
export function groceryChangeFieldsValid(request: GroceryChangeRequest): boolean {
  const targetsItem = request.itemId !== undefined && request.expectedRevision !== undefined;
  const hasTitle = request.title !== undefined;
  if (request.kind === 'add') {
    return hasTitle && request.itemId === undefined && request.expectedRevision === undefined && request.afterRequestId === undefined;
  }
  return targetsItem && (request.kind === 'rename' ? hasTitle : !hasTitle);
}

/**
 * Whether an edit may stand on the earlier one it names: the same item, and the latest edit of it that can still reach Apple, so
 * a second branch from the same point is refused. The revision is the last confirmed row the user saw.
 */
function chainHolds(record: GroceryRecord, request: GroceryChangeRequest, item: GroceryItem): boolean {
  const latest = [...record.changes].reverse().find(change => change.itemId === request.itemId &&
    change.status !== 'conflict' && change.status !== 'failed');
  return latest !== undefined && latest.requestId === request.afterRequestId &&
    (latest.status === 'pending' || latest.status === 'confirmed') &&
    (request.expectedRevision === item.revision || request.expectedRevision === latest.expectedRevision);
}

const changeOf = (request: GroceryChangeRequest, status: GroceryChangeStatus): GroceryChange => ({
  requestId: request.requestId, kind: request.kind,
  ...(request.itemId === undefined ? {} : { itemId: request.itemId }),
  ...(request.title === undefined ? {} : { title: request.title }),
  ...(request.expectedRevision === undefined ? {} : { expectedRevision: request.expectedRevision }),
  ...(request.afterRequestId === undefined ? {} : { afterRequestId: request.afterRequestId }),
  status,
});

/** What the sender of an edit gets back. One that has left the list of changes is listed again, from the request itself. */
export function groceryChangeView(record: GroceryRecord, request: GroceryChangeRequest): GroceryState {
  const view = groceryView(record);
  const past = answeredEdit(record, request.requestId);
  if (!past) return view;
  const replayed: GroceryChange = { ...changeOf(request, past.status), ...(past.superseded ? { superseded: true } : {}) };
  return { ...view, changes: [...view.changes, replayed] };
}

export function requestGroceryChange(record: GroceryRecord, request: GroceryChangeRequest): GroceryRecord {
  if (!groceryChangeFieldsValid(request)) throw new GroceryError('grocery_change_invalid', 400);
  if (record.link?.id !== request.linkId) throw new GroceryError('grocery_link_changed', 409);
  const existing = record.changes.find(change => change.requestId === request.requestId);
  if (existing) {
    if (!sameChange(existing, request)) throw new GroceryError('grocery_request_reused', 409);
    return record;
  }
  const past = answeredEdit(record, request.requestId);
  if (past) {
    if (past.digest !== digestOf(request)) throw new GroceryError('grocery_request_reused', 409);
    return record;
  }
  if (record.changes.filter(change => change.status === 'pending').length >= maxPendingChanges) {
    throw new GroceryError('grocery_queue_full', 429);
  }
  const item = request.itemId === undefined ? undefined : record.items.find(entry => entry.id === request.itemId);
  const stale = request.kind !== 'add' && (!item || (request.afterRequestId === undefined
    ? item.revision !== request.expectedRevision : !chainHolds(record, request, item)));
  return withHistory(record, [...record.changes, changeOf(request, stale ? 'conflict' : 'pending')]);
}
