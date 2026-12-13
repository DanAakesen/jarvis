import { z } from 'zod';
import type { BackendModule } from '../modules.js';
import { isVaultNotePath } from './index.js';

const note = z.string().refine(isVaultNotePath);
const task = z.string().min(1).max(400).refine(id => !Array.from(id).some(ch => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127));
const noteSort = z.enum(['updated', 'title', 'manual']);
const taskSort = z.enum(['due', 'priority']);
const timestamp = z.iso.datetime({ offset: true });
const visit = z.strictObject({ path: note, openedAt: timestamp });
const noteList = z.array(note);
const taskList = z.array(task);
const operation = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('pinNote'), path: note }),
  z.strictObject({ op: z.literal('unpinNote'), path: note }),
  z.strictObject({ op: z.literal('pinTask'), id: task }),
  z.strictObject({ op: z.literal('unpinTask'), id: task }),
  z.strictObject({ op: z.literal('orderNotes'), paths: noteList }),
  z.strictObject({ op: z.literal('orderTasks'), ids: taskList }),
  z.strictObject({ op: z.literal('renameNote'), from: note, to: note }),
  z.strictObject({ op: z.literal('replaceTask'), from: task, to: task }),
  z.strictObject({ op: z.literal('visit'), path: note, openedAt: timestamp }),
  z.strictObject({ op: z.literal('removeNote'), path: note }),
  z.strictObject({ op: z.literal('noteSort'), value: noteSort }),
  z.strictObject({ op: z.literal('taskSort'), value: taskSort }),
  z.strictObject({ op: z.literal('initialize'), pinnedNotePaths: noteList, pinnedTaskIds: taskList,
    recentVisits: z.array(visit), noteSort: noteSort.optional(), taskSort: taskSort.optional() }),
]);
const batch = z.strictObject({
  clientId: z.uuid().transform(id => id.toLowerCase()), sequence: z.number().int().positive(),
  operations: z.array(operation).min(1).max(500),
});
export type NotesPreferenceBatch = z.infer<typeof batch>;
export type VaultPreferenceChange =
  | Extract<z.infer<typeof operation>, { op: 'renameNote' | 'removeNote' | 'replaceTask' | 'unpinTask' }>
  | FolderPreferenceChange;
/** Server-only: a folder rename or delete moves or removes many notes at once. It is not part of the client-facing batch. */
export type FolderPreferenceChange =
  | { readonly op: 'renameNotes'; readonly moves: readonly { readonly from: string; readonly to: string }[] }
  | { readonly op: 'removeNotes'; readonly paths: readonly string[] }
  | { readonly op: 'removeUnder'; readonly folder: string };
export interface NotesPreferences {
  renameRecovery?: 'finishing' | 'needs_review';
  renameRecoveryPaths?: { from: string; to: string };
  pinnedNotePaths: string[];
  pinnedTaskIds: string[];
  recentVisits: z.infer<typeof visit>[];
  noteSort: z.infer<typeof noteSort>;
  taskSort: z.infer<typeof taskSort>;
}
const version = z.string().regex(/^[a-f0-9]{64}$/u);
const gitSha = z.string().regex(/^[a-f0-9]{40}$/u);
const taskVersionChange = z.strictObject({ path: note, before: version, after: version });
export type TaskVersionChange = z.infer<typeof taskVersionChange>;
const renameIntent = z.strictObject({
  from: note, to: note, commit: gitSha, parent: gitSha, preparedAt: z.number().int().positive(),
  versions: z.array(taskVersionChange),
});
export type PendingRename = z.infer<typeof renameIntent>;

// Age only limits a new Git write. Published changes always need their matching SQL moves.
function validRenameIntent(value: unknown): value is PendingRename {
  const parsed = renameIntent.safeParse(value);
  return parsed.success && parsed.data.from !== parsed.data.to && parsed.data.commit !== parsed.data.parent;
}

export function canResumeRename(intent: PendingRename): boolean {
  const age = Date.now() - intent.preparedAt;
  return age >= -60_000 && age < 24 * 60 * 60_000;
}

export interface RenameJournal {
  pending(): Promise<PendingRename | undefined>;
  prepare(intent: PendingRename): Promise<boolean>;
  finish(commit: string, outcome: boolean | ((intent: PendingRename) => Promise<boolean>)): Promise<void>;
}

export function createRenameJournal(
  load: () => Promise<StoredNotesPreferences>,
  modify: (apply: (state: StoredNotesPreferences, moveEvidence: (intent: PendingRename) => Promise<void>) =>
    boolean | Promise<boolean>) => Promise<StoredNotesPreferences>,
): RenameJournal {
  return {
    async pending() {
      const current = (await load()).pendingRename;
      if (current === undefined || validRenameIntent(current)) return current;
      // Keep the incompatible record for review outside the slot used to resume Git writes.
      const updated = await modify(state => {
        if (state.pendingRename === undefined || validRenameIntent(state.pendingRename)) return false;
        state.renameForReview = state.pendingRename;
        delete state.pendingRename;
        return true;
      });
      return updated.pendingRename;
    },
    async prepare(intent) {
      let saved = false;
      await modify(state => {
        if (state.pendingRename || !validRenameIntent(intent)) return false;
        state.pendingRename = intent;
        saved = true;
        return true;
      });
      return saved;
    },
    async finish(commit, outcome) {
      await modify(async (state, moveEvidence) => {
        const intent = state.pendingRename;
        if (!intent || intent.commit !== commit || !validRenameIntent(intent)) return false;
        // Serialize recovery attempts across expiry. A read-only check must not clear
        // the record while another worker is still completing the fast-forward.
        const published = typeof outcome === 'boolean' ? outcome : await outcome(intent);
        if (published) await moveEvidence(intent);
        return finishRename(state, commit, published);
      });
    },
  };
}

export interface StoredNotesPreferences extends NotesPreferences {
  pendingRename?: PendingRename;
  renameForReview?: unknown;
  // A legacy import must never restore an item another client explicitly removed.
  unpinnedNotes: string[];
  unpinnedTasks: string[];
  removedNotes: string[];
  explicitNoteSort: boolean;
  explicitTaskSort: boolean;
  cursors: Record<string, number>;
}
export function emptyNotesPreferences(): StoredNotesPreferences {
  return { pinnedNotePaths: [], pinnedTaskIds: [], recentVisits: [], noteSort: 'updated', taskSort: 'due',
    unpinnedNotes: [], unpinnedTasks: [], removedNotes: [], explicitNoteSort: false, explicitTaskSort: false, cursors: {} };
}
export function publicNotesPreferences(state: StoredNotesPreferences): NotesPreferences {
  const { pinnedNotePaths, pinnedTaskIds, recentVisits, noteSort, taskSort } = state;
  const result: NotesPreferences = { pinnedNotePaths, pinnedTaskIds, recentVisits, noteSort, taskSort };
  const intent = state.pendingRename === undefined ? state.renameForReview : state.pendingRename;
  if (intent !== undefined || state.renameRecovery === 'needs_review') {
    result.renameRecovery = state.pendingRename !== undefined && validRenameIntent(intent) && canResumeRename(intent)
      ? 'finishing' : 'needs_review';
    const paths = z.object({ from: note, to: note }).safeParse(intent);
    if (paths.success) result.renameRecoveryPaths = paths.data;
  }
  return result;
}
export class SequenceGap extends Error {
  constructor(readonly expectedSequence: number) { super('Send the earlier Notes changes first.'); }
}
// Reorder only shared pins the sender actually saw. Preserve the slots of new pins from other clients.
function reorder(current: string[], desired: string[]): string[] {
  const pins = new Set(current);
  const known = new Set(desired.filter(key => pins.has(key)));
  const ordered = [...known];
  let index = 0;
  return current.map(key => known.has(key) ? ordered[index++]! : key);
}
function remove(list: string[], key: string): string[] { return list.filter(item => item !== key); }
function remember(list: string[], key: string): void { if (!list.includes(key)) list.push(key); }
function replacePinned(list: string[], from: string, to: string): string[] {
  return list.includes(from) ? remove(list, to).map(key => key === from ? to : key) : list;
}
function mergeVisits(visits: NotesPreferences['recentVisits']): NotesPreferences['recentVisits'] {
  const latest = new Map<string, number>();
  for (const { path, openedAt } of visits) latest.set(path, Math.max(latest.get(path) ?? -Infinity, Date.parse(openedAt)));
  return [...latest].sort(([a, x], [b, y]) => y - x || a.localeCompare(b)).slice(0, 50)
    .map(([path, time]) => ({ path, openedAt: new Date(time).toISOString() }));
}
export function applyNotesPreferences(state: StoredNotesPreferences, change: NotesPreferenceBatch): boolean {
  const previous = state.cursors[change.clientId] ?? 0;
  if (change.sequence <= previous) return false;
  if (change.sequence !== previous + 1) throw new SequenceGap(previous + 1);
  applyPreferenceOperations(state, change.operations);
  state.cursors[change.clientId] = change.sequence;
  return true;
}
export function applyPreferenceOperations(
  state: StoredNotesPreferences,
  operations: readonly (NotesPreferenceBatch['operations'][number] | FolderPreferenceChange)[],
): void {
  for (const op of operations) {
    switch (op.op) {
      case 'renameNotes':
        applyPreferenceOperations(state, op.moves.map(({ from, to }) => ({ op: 'renameNote' as const, from, to })));
        break;
      case 'removeNotes':
        applyPreferenceOperations(state, op.paths.map(path => ({ op: 'removeNote' as const, path })));
        break;
      case 'removeUnder': {
        // A repeated delete finds the folder already gone, so it drops what still points under that folder by prefix.
        const prefix = `${op.folder}/`;
        state.pinnedNotePaths = state.pinnedNotePaths.filter(path => !path.startsWith(prefix));
        state.recentVisits = state.recentVisits.filter(visit => !visit.path.startsWith(prefix));
        state.pinnedTaskIds = state.pinnedTaskIds.filter(id => !id.startsWith(prefix));
        break;
      }
      case 'initialize': {
        for (const path of op.pinnedNotePaths) if (!state.unpinnedNotes.includes(path)) remember(state.pinnedNotePaths, path);
        for (const id of op.pinnedTaskIds) {
          if (!state.unpinnedTasks.includes(id) && !state.removedNotes.includes(id.split('#')[0]!)) remember(state.pinnedTaskIds, id);
        }
        state.recentVisits = mergeVisits([...state.recentVisits, ...op.recentVisits.filter(v => !state.removedNotes.includes(v.path))]);
        if (op.noteSort && !state.explicitNoteSort) { state.noteSort = op.noteSort; state.explicitNoteSort = true; }
        if (op.taskSort && !state.explicitTaskSort) { state.taskSort = op.taskSort; state.explicitTaskSort = true; }
        break;
      }
      case 'pinNote':
        state.pinnedNotePaths = [op.path, ...remove(state.pinnedNotePaths, op.path)];
        state.unpinnedNotes = remove(state.unpinnedNotes, op.path);
        break;
      case 'unpinNote':
        state.pinnedNotePaths = remove(state.pinnedNotePaths, op.path);
        remember(state.unpinnedNotes, op.path);
        break;
      case 'pinTask':
        state.pinnedTaskIds = [op.id, ...remove(state.pinnedTaskIds, op.id)];
        state.unpinnedTasks = remove(state.unpinnedTasks, op.id);
        break;
      case 'unpinTask':
        state.pinnedTaskIds = remove(state.pinnedTaskIds, op.id);
        remember(state.unpinnedTasks, op.id);
        break;
      case 'orderNotes': state.pinnedNotePaths = reorder(state.pinnedNotePaths, op.paths); break;
      case 'orderTasks': state.pinnedTaskIds = reorder(state.pinnedTaskIds, op.ids); break;
      case 'noteSort': state.noteSort = op.value; state.explicitNoteSort = true; break;
      case 'taskSort': state.taskSort = op.value; state.explicitTaskSort = true; break;
      case 'visit':
        state.recentVisits = mergeVisits([...state.recentVisits, { path: op.path, openedAt: op.openedAt }]);
        break;
      case 'replaceTask':
        if (op.from !== op.to) {
          state.pinnedTaskIds = replacePinned(state.pinnedTaskIds, op.from, op.to);
          remember(state.unpinnedTasks, op.from);
        }
        break;
      case 'renameNote':
      case 'removeNote': {
        const path = op.op === 'renameNote' ? op.from : op.path;
        if (op.op === 'renameNote' && path === op.to) break;
        remember(state.unpinnedNotes, path);
        remember(state.removedNotes, path);
        if (op.op === 'renameNote') {
          state.pinnedNotePaths = replacePinned(state.pinnedNotePaths, path, op.to);
          state.recentVisits = mergeVisits(state.recentVisits.map(v => v.path === path ? { ...v, path: op.to } : v));
          state.pinnedTaskIds = [...new Set(state.pinnedTaskIds.map(id => id.startsWith(path + '#') ? op.to + id.slice(path.length) : id))];
        } else {
          state.pinnedNotePaths = remove(state.pinnedNotePaths, path);
          state.recentVisits = state.recentVisits.filter(v => v.path !== path);
          state.pinnedTaskIds = state.pinnedTaskIds.filter(id => !id.startsWith(path + '#'));
        }
        break;
      }
    }
  }
}
// The journal lives in the same locked row as pins and visits. A stale worker cannot replay
// an old move over a new pin, or clear a newer worker's intent.
function finishRename(state: StoredNotesPreferences, commit: string, published: boolean): boolean {
  const intent = state.pendingRename;
  if (!intent || intent.commit !== commit) return false;
  if (published) {
    // Replace versions in one pass so a renamed task cannot be mistaken for a second old ID.
    const changes = new Map(intent.versions.map(v => [v.path + '#' + v.before, v.path + '#' + v.after]));
    state.pinnedTaskIds = state.pinnedTaskIds.map(id => changes.get(id) ?? id);
    for (const id of changes.keys()) remember(state.unpinnedTasks, id);
    applyPreferenceOperations(state, [{ op: 'renameNote', from: intent.from, to: intent.to }]);
  }
  delete state.renameRecovery;
  delete state.pendingRename;
  return true;
}

export interface NotesPreferencesStore {
  read(owner: string): Promise<NotesPreferences>;
  apply(owner: string, change: NotesPreferenceBatch): Promise<NotesPreferences & { appliedSequence: number }>;
}
export function createNotesPreferencesModule(store: NotesPreferencesStore): BackendModule {
  return {
    id: 'notes-preferences', tools: [],
    async registerRoutes(app) {
      app.get('/notes/preferences', async (request, reply) => {
        if (request.principal?.objectId.toLowerCase() !== app.ownerObjectId.toLowerCase()) return reply.code(403).send({ error: 'Forbidden' });
        try { return await store.read(app.ownerObjectId); }
        catch { return reply.code(503).send({ error: 'Notes preferences are unavailable.' }); }
      });
      app.patch('/notes/preferences', async (request, reply) => {
        if (request.principal?.objectId.toLowerCase() !== app.ownerObjectId.toLowerCase()) return reply.code(403).send({ error: 'Forbidden' });
        const parsed = batch.safeParse(request.body);
        if (!parsed.success) return reply.code(400).send({ error: 'Invalid Notes preferences update.' });
        try { return await store.apply(app.ownerObjectId, parsed.data); }
        catch (error) {
          if (error instanceof SequenceGap) return reply.code(409).send({ error: error.message, expectedSequence: error.expectedSequence });
          return reply.code(503).send({ error: 'Notes changes could not be saved. Retry this batch.' });
        }
      });
    },
  };
}
