import { createHash, randomUUID } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { receiptName } from '../core/tool-receipt.js';
import { type JarvisTool, ToolRefusal } from '../core/tool-registry.js';
import {
  answeredEdit, GroceryError, groceryView, requestGroceryChange, titleKey,
  type GroceryChange, type GroceryChangeKind, type GroceryChangeStatus, type GroceryItem, type GroceryRecord, type GroceryState,
} from './state.js';
import type { GroceryStore } from './store.js';

type Operation = 'read' | GroceryChangeKind;
interface Input {
  operation: Operation; titles?: string[]; title?: string; item?: string; itemId?: string; allowDuplicate?: boolean;
  afterRequestId?: string;
}

const maxNames = 8;
const staleAfterMs = 60_000;

const notLinked = 'No shared grocery list is linked, so handle this with ordinary tasks (vault_task_create) as before.';
const intents: Readonly<Record<GroceryChangeKind, string>> = {
  add: 'add to the grocery list', complete: 'tick an item off the grocery list',
  reopen: 'untick an item on the grocery list', rename: 'rename an item on the grocery list',
};

/** Apple allows a reminder without a title; it is shown as Untitled and never written back that way. */
const displayTitle = (title: string) => receiptName(title, 40) ?? 'Untitled';
const uuidPattern = '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';

/** The same words in the same turn name the same change, so a retried or repeated call never adds a second item. */
function requestIdFor(request: FastifyRequest, linkId: string, kind: GroceryChangeKind, target: string): string {
  const header = request.headers?.['x-jarvis-message-id'];
  const messageId = typeof header === 'string' ? header : request.jarvisMemorySourceMessageId;
  if (!messageId) return randomUUID();
  const hex = createHash('sha256').update(JSON.stringify([linkId, messageId, kind, target])).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

const listNames = (names: readonly string[]) => {
  const shown = names.slice(0, maxNames).map(name => `"${displayTitle(name)}"`);
  return names.length > maxNames ? `${shown.join(', ')} and ${names.length - maxNames} more` : shown.join(', ');
};

const unavailableNote = (state: GroceryState) => state.link?.status === 'needsAccess'
  ? ' Your iPhone needs access to Reminders first.'
  : state.link?.status === 'missing' ? ' The linked list is not found on your iPhone; choose it again in iPhone Settings.' : '';

const changeWords = (kind: GroceryChangeKind, what: string) => kind === 'add' ? `adding ${what} to`
  : kind === 'complete' ? `ticking off ${what} on` : kind === 'reopen' ? `unticking ${what} on` : `renaming ${what} on`;

const queuedSentence = (kind: GroceryChangeKind, names: readonly string[], list: string) =>
  `Queued ${changeWords(kind, listNames(names))} "${list}".`;

const itemTitle = (items: readonly GroceryItem[], change: GroceryChange) =>
  change.title ?? items.find(item => item.id === change.itemId)?.title;

function readResult(record: GroceryRecord) {
  const { link, items, changes } = groceryView(record);
  const open = items.filter(item => !item.completed);
  const done = items.filter(item => item.completed);
  const entry = ({ id, title, completed }: GroceryItem) => ({ itemId: id, title, completed });
  // Every row and its whole title, so any of them can be edited.
  return {
    status: 'ok',
    list: link!.name, access: link!.status, lastSyncedAt: link!.syncedAt,
    items: [...open, ...done].map(entry),
    // Edits Apple has not confirmed: pending ones are still on their way, the others need Dan's attention.
    unconfirmed: changes.filter(change => change.status !== 'confirmed').map(change => ({
      requestId: change.requestId, kind: change.kind, itemId: change.itemId, title: itemTitle(items, change), status: change.status,
      ...(change.afterRequestId ? { afterRequestId: change.afterRequestId } : {}),
    })),
  };
}

/** A repeat of a change already made reports what became of it and writes nothing. */
function replayResult(change: Pick<GroceryChange, 'requestId' | 'status' | 'superseded'>, name: string, list: string) {
  const what = listNames([name]);
  if (change.status === 'confirmed') {
    return { status: 'already_done', replayed: true, confirmation: `${what} is already saved on "${list}" in Apple Reminders.` };
  }
  if (change.superseded) {
    const earlier = change.status === 'uncertain' ? `I could not confirm the earlier change to ${what}`
      : `The earlier change to ${what} was not ${change.status === 'conflict' ? 'applied' : 'saved'}`;
    return {
      status: 'unchanged', replayed: true, superseded: true,
      confirmation: `${earlier}, but a later one was saved on "${list}" in Apple Reminders.`,
    };
  }
  if (change.status === 'pending') {
    return {
      replayed: true, requestId: change.requestId,
      confirmation: `${what} is already queued for "${list}" and waiting for your iPhone.`,
    };
  }
  if (change.status === 'uncertain') {
    return {
      status: 'unverified', replayed: true,
      confirmation: `I could not confirm whether the change to ${what} was saved. Check "${list}" before trying again.`,
    };
  }
  return {
    status: change.status, replayed: true,
    confirmation: change.status === 'conflict'
      ? `${what} was not changed because it changed on the list meanwhile.`
      : `${what} was not saved in Apple Reminders.`,
  };
}

/**
 * Where one title of an add stands, in words Jarvis already classifies: none of them says this call wrote to Apple. A mixed
 * repeat says each of them, never that everything was handled. `unchanged` is one a later request settled.
 */
type AddStatus = 'queued' | 'unverified' | 'failed' | 'conflict' | 'pending' | 'unchanged' | 'already_saved' | 'already_on_list';

const replayedAs: Readonly<Record<GroceryChangeStatus, AddStatus>> = {
  pending: 'pending', confirmed: 'already_saved', uncertain: 'unverified', failed: 'failed', conflict: 'conflict',
};

function addSentences(outcomes: readonly { title: string; status: AddStatus }[], list: string, access: string): string {
  const words: Readonly<Record<AddStatus, (names: string, was: string) => string>> = {
    queued: names => `Queued adding ${names} to "${list}". Waiting for your iPhone to save it in Apple Reminders.${access}`,
    unverified: (names, was) => `I could not confirm whether ${names} ${was} saved; check "${list}" before adding again.`,
    failed: (names, was) => `${names} ${was} not saved in Apple Reminders.`,
    conflict: (names, was) => `${names} ${was} not added because the list changed meanwhile.`,
    pending: names => `${names} already waiting to be added.`,
    unchanged: (names, was) => was === 'was'
      ? `A later request saved ${names} on "${list}"; the earlier one was not confirmed.`
      : `Later requests saved ${names} on "${list}"; the earlier ones were not confirmed.`,
    already_saved: names => `${names} already saved on "${list}" in Apple Reminders.`,
    already_on_list: names => `${names} already on "${list}".`,
  };
  return (Object.keys(words) as AddStatus[]).flatMap(status => {
    const titles = outcomes.filter(entry => entry.status === status).map(entry => entry.title);
    return titles.length ? [words[status](listNames(titles), titles.length > 1 ? 'were' : 'was')] : [];
  }).join(' ');
}

/** The one status of an add in which nothing new was queued: doubt first, then what did not happen. */
function addStatus(outcomes: readonly { status: AddStatus }[]) {
  const has = (...statuses: AddStatus[]) => outcomes.some(entry => statuses.includes(entry.status));
  if (has('unverified')) return 'unverified';
  if (has('failed', 'conflict')) {
    return has('pending', 'unchanged', 'already_saved', 'already_on_list') ? 'partial' : has('failed') ? 'failed' : 'conflict';
  }
  return has('pending') ? 'pending' : has('unchanged') ? 'unchanged' : 'already_exists';
}

async function add(store: GroceryStore, input: Input, request: FastifyRequest) {
  // Titles are written as given, apart from surrounding space; normalising is only for matching.
  const titles = (input.titles ?? (input.title === undefined ? [] : [input.title]))
    .map(title => title.trim()).filter(Boolean);
  if (!titles.length) throw new ToolRefusal('Say which items to add in titles.');
  // Each run of the transition recomputes its outcome, so a retried write never reports a stale one.
  let list = '';
  let access = '';
  let outcomes: { title: string; status: AddStatus; superseded?: true }[] = [];
  let replays: { change: Pick<GroceryChange, 'requestId' | 'status' | 'superseded'>; title: string }[] = [];
  const record = await store.apply(current => {
    const link = current.link;
    if (!link) return current;
    list = link.name;
    access = unavailableNote(groceryView(current));
    outcomes = [];
    replays = [];
    const seen = new Set<string>();
    let next = current;
    for (const title of titles) {
      const key = titleKey(title);
      const requestId = requestIdFor(request, link.id, 'add', key);
      if (seen.has(requestId)) continue;
      seen.add(requestId);
      const past = next.changes.find(change => change.requestId === requestId) ?? answeredEdit(next, requestId);
      if (past) {
        replays.push({ change: { ...past, requestId }, title });
        outcomes.push(past.superseded && past.status !== 'confirmed'
          ? { title, status: 'unchanged', superseded: true } : { title, status: replayedAs[past.status] });
        continue;
      }
      const open = next.changes.find(change => change.kind === 'add' && titleKey(change.title!) === key &&
        (change.status === 'pending' || change.status === 'uncertain'));
      // A possibly saved add is never sent again.
      if (open && !input.allowDuplicate) { outcomes.push({ title, status: replayedAs[open.status] }); continue; }
      if (!input.allowDuplicate && next.items.some(item => !item.completed && titleKey(item.title) === key)) {
        outcomes.push({ title, status: 'already_on_list' }); continue;
      }
      next = requestGroceryChange(next, { linkId: link.id, requestId, kind: 'add', title });
      outcomes.push({ title, status: 'queued' });
    }
    return next;
  });
  if (!record.link) return { status: 'not_configured', message: notLinked };
  if (outcomes.length === 1 && replays.length === 1) return replayResult(replays[0]!.change, replays[0]!.title, list);
  return {
    ...(outcomes.some(entry => entry.status === 'queued') ? { queued: true } : { status: addStatus(outcomes) }),
    list, outcomes, confirmation: addSentences(outcomes, list, access),
  };
}

type Target = { item: GroceryItem } | { result: Record<string, unknown> };

function targetOf(record: GroceryRecord, input: Input): Target {
  if (input.itemId) {
    const item = record.items.find(entry => entry.id === input.itemId);
    return item ? { item } : { result: { status: 'not_found', message: 'That item is no longer on the list. Read the list again.' } };
  }
  const name = input.item?.trim();
  if (!name) throw new ToolRefusal('Name the item (item) or give its itemId from a read.');
  const key = titleKey(name);
  let matches = record.items.filter(entry => titleKey(entry.title) === key);
  if (!matches.length) {
    // A new name still waiting for the iPhone names the same item.
    const renamed = new Set(record.changes.filter(change => change.kind === 'rename' && change.status === 'pending' &&
      titleKey(change.title!) === key).map(change => change.itemId));
    matches = record.items.filter(entry => renamed.has(entry.id));
  }
  const preferred = matches.filter(entry => entry.completed === (input.operation === 'reopen'));
  const candidates = preferred.length ? preferred : matches;
  if (candidates.length === 1) return { item: candidates[0]! };
  if (candidates.length > 1) {
    return { result: {
      status: 'needs_choice', message: `Several items are called ${listNames([name])}. Ask which one.`,
      candidates: candidates.map(({ id, title, completed }) => ({ itemId: id, title, completed })),
    } };
  }
  const queued = record.changes.some(change => change.kind === 'add' && change.status === 'pending' && titleKey(change.title!) === key);
  return { result: {
    status: 'not_found',
    message: queued ? `${listNames([name])} is still waiting to be saved by your iPhone, so it cannot be changed yet.`
      : `There is no ${listNames([name])} on the list.`,
  } };
}

async function change(store: GroceryStore, input: Input, request: FastifyRequest) {
  const kind = input.operation as Exclude<GroceryChangeKind, 'add'>;
  const title = kind === 'rename' ? input.title?.trim() : undefined;
  if (kind === 'rename' && !title) throw new ToolRefusal('Give the new name in title.');
  const after = input.afterRequestId;
  let result: Record<string, unknown> = {};
  const record = await store.apply(current => {
    const link = current.link;
    if (!link) return current;
    const requestId = requestIdFor(request, link.id, kind,
      JSON.stringify([input.itemId ?? titleKey(input.item ?? ''), title ?? null, after ?? null]));
    const known = current.changes.find(entry => entry.requestId === requestId);
    const past = known ?? answeredEdit(current, requestId);
    if (past) {
      const name = (known && itemTitle(current.items, known)) ?? current.items.find(item => item.id === input.itemId)?.title;
      result = replayResult({ ...past, requestId }, name ?? input.item ?? '', link.name);
      return current;
    }
    const target = targetOf(current, input);
    if ('result' in target) { result = target.result; return current; }
    const { item } = target;
    const waiting = [...current.changes].reverse().find(entry => entry.status === 'pending' && entry.itemId === item.id);
    if (waiting && waiting.kind === kind && waiting.title === title) {
      result = replayResult(waiting, item.title, link.name);
      return current;
    }
    if (!after && waiting) {
      result = {
        status: 'needs_previous_change', afterRequestId: waiting.requestId,
        message: `The earlier edit (${changeWords(waiting.kind, listNames([item.title]))} "${link.name}") is still waiting for ` +
          'the iPhone. If Dan\'s new edit builds on it, call again with this afterRequestId.',
      };
      return current;
    }
    const unchanged = kind === 'complete' ? item.completed : kind === 'reopen' ? !item.completed : item.title === title;
    if (!after && unchanged) {
      const already = kind === 'complete' ? 'already ticked off' : kind === 'reopen' ? 'not ticked off' : 'already called that';
      result = { status: 'unchanged', confirmation: `${listNames([item.title])} is ${already} on "${link.name}".` };
      return current;
    }
    const next = requestGroceryChange(current, {
      linkId: link.id, requestId, kind, itemId: item.id, expectedRevision: item.revision,
      ...(title ? { title } : {}), ...(after ? { afterRequestId: after } : {}),
    });
    const stored = next.changes.at(-1)!;
    result = stored.status === 'conflict'
      ? { status: 'conflict', confirmation: `${listNames([item.title])} was not changed because that earlier edit no longer applies. Read the list again.` }
      : {
        queued: true, requestId, list: link.name, itemId: item.id, title: title ?? item.title,
        confirmation: `${queuedSentence(kind, [item.title], link.name)} Waiting for your iPhone to save it in Apple Reminders.` +
          unavailableNote(groceryView(current)),
      };
    return next;
  });
  return record.link ? result : { status: 'not_configured', message: notLinked };
}

function readout(result: unknown, input: unknown, language?: 'da' | 'en'): string | undefined {
  const read = result as {
    status?: unknown; list?: unknown; items?: { title: string; completed: boolean }[];
    unconfirmed?: { status: string; title?: string }[];
  } | null;
  if ((input as Input | null)?.operation !== 'read' || read?.status !== 'ok' || typeof read.list !== 'string' || !Array.isArray(read.items)) return;
  const open = read.items.filter(item => !item.completed).map(item => displayTitle(item.title));
  const da = language === 'da';
  const some = (names: readonly string[]) => names.length > maxNames
    ? `${names.slice(0, maxNames).join(', ')} ${da ? `og ${names.length - maxNames} mere` : `and ${names.length - maxNames} more`}`
    : names.join(', ');
  const titlesOf = (...statuses: string[]) =>
    (read.unconfirmed ?? []).filter(entry => statuses.includes(entry.status)).map(entry => displayTitle(entry.title ?? ''));
  const waiting = titlesOf('pending').length;
  const unsure = titlesOf('uncertain');
  const notSaved = titlesOf('failed', 'conflict');
  return [
    open.length ? `${read.list}: ${some(open)}.` : da ? `${read.list} har ingen manglende varer.` : `Nothing left to buy on ${read.list}.`,
    ...(waiting ? [da ? `${waiting} ændring(er) venter på iPhonen.` : `${waiting} change(s) waiting for the iPhone.`] : []),
    ...(unsure.length ? [`${da ? 'Kunne ikke bekræftes' : 'Could not confirm'}: ${some(unsure)}.`] : []),
    ...(notSaved.length ? [`${da ? 'Ikke gemt' : 'Not saved'}: ${some(notSaved)}.`] : []),
  ].join(' ');
}

export function createGroceryTool(store: GroceryStore, wake: () => unknown, now: () => number = Date.now): JarvisTool {
  return {
    name: 'grocery_list',
    description: 'Dan\'s shared grocery and shopping list, the Apple Reminders list he picked in iPhone Settings. ' +
      'Use it for every grocery or shopping-list request in English or Danish (indkøbsliste, indkøb, handleliste): ' +
      'read what is on it, add items, tick off, untick (reopen) or rename an item. Edits are queued until Dan\'s iPhone ' +
      'saves them in Apple Reminders, so say they are waiting, never saved, until a read shows them confirmed. ' +
      'When Dan changes his mind about an edit that is still waiting, pass its requestId as afterRequestId. ' +
      'When the result says no list is linked, use ordinary tasks instead. Never put other tasks or reminders on it.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['operation'],
      properties: {
        operation: { type: 'string', enum: ['read', 'add', 'complete', 'reopen', 'rename'] },
        titles: { type: 'array', minItems: 1, maxItems: 50, items: { type: 'string', minLength: 1 }, description: 'add: the item names.' },
        item: { type: 'string', minLength: 1, description: 'complete, reopen, rename: the item\'s current name.' },
        itemId: { type: 'string', pattern: uuidPattern, description: 'complete, reopen, rename: an itemId from a read, instead of item.' },
        title: { type: 'string', minLength: 1, description: 'rename: the new name.' },
        allowDuplicate: { type: 'boolean', description: 'add: add even though an unticked or waiting item has the same name.' },
        afterRequestId: { type: 'string', pattern: uuidPattern, description: 'complete, reopen, rename: the waiting edit of this item that this one builds on.' },
      },
    },
    execution: {
      defaultEffect: 'unclassified',
      operation: { field: 'operation', effects: { read: 'read', add: 'action', complete: 'action', reopen: 'action', rename: 'action' } },
    },
    // The list is shared and only the current link's record holds it; audits keep the outcome, never item names.
    sensitive: true,
    receipt: {
      intent: (input) => intents[(input as Partial<Input>).operation as GroceryChangeKind] ?? 'change the grocery list',
      changed: (result) => result.queued === true && typeof result.confirmation === 'string' ? result.confirmation : undefined,
    },
    readout,
    async execute(raw, request) {
      const input = raw as Input;
      try {
        if (input.operation === 'read') {
          const record = await store.read();
          if (!record.link) return { status: 'not_configured', message: notLinked };
          // A Home check's read carries `x-jarvis-no-device`: it takes the list as last synced and leaves the iPhone alone.
          if (request.headers['x-jarvis-no-device'] !== '1' &&
              (now() - Date.parse(record.link.syncedAt) > staleAfterMs || record.changes.some(entry => entry.status === 'pending'))) {
            wake();
          }
          return readResult(record);
        }
        const result = input.operation === 'add' ? await add(store, input, request) : await change(store, input, request);
        if ('queued' in result && result.queued === true) wake();
        return result;
      } catch (error) {
        if (error instanceof GroceryError && error.code === 'grocery_queue_full') {
          throw new ToolRefusal('Too many grocery changes are already waiting for the iPhone. Open Jarvis on the iPhone first.');
        }
        throw error;
      }
    },
  };
}
