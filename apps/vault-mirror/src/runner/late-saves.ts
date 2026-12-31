import { createHash } from 'node:crypto';
import { contentHash, normalizeContent, normalizePath } from '../engine/normalize.js';
import { mergeThreeWay } from './merge.js';
import { DEVICE_NAME, ObCommandError } from './obsidian.js';
import type { MirrorState } from './state.js';
import type { ObsidianClient, ServerChange } from './types.js';
import type { UploadRecord } from './upload-record.js';

/** A note another device saved while Jarvis's upload of it was open or unconfirmed. Listed until settled. */
export interface LateSave {
  /** The text Jarvis sent, `null` for a delete. */
  readonly sent: string | null;
  /** The text Obsidian held when the change was planned, `null` for a new note. */
  readonly held: string | null;
  /** The CLI's record of the other save, when the run after a failed upload could still read it: not its text. */
  readonly save?: ServerChange;
  /** A deletion that may be real came after the save, so the save is never put back. */
  readonly deletedSince?: boolean;
}

/** The latest change the CLI has heard of for each note. */
export function latestChanges(changes: readonly ServerChange[]): Map<string, ServerChange> {
  return new Map([...changes].sort((a, b) => a.uid - b.uid).map(change => [normalizePath(change.path), change]));
}

/**
 * Notes another device saved while an upload of them went unconfirmed. Read before the next pull, which discards
 * the CLI's record of that save.
 */
export function findLateSaves(
  state: MirrorState,
  uploads: ReadonlyMap<string, UploadRecord>,
  changes: readonly ServerChange[],
  late: Map<string, LateSave>,
): void {
  for (const [path, pending] of Object.entries(state.pendingWriteBack)) {
    const record = uploads.get(path);
    if (!record) continue;
    const since = changes.filter(change => change.device !== DEVICE_NAME && change.uid > record.revision);
    const last = latestChanges(since).get(path);
    if (!last) continue;
    // Under Jarvis's delete, a deletion may be its own or a later real one: the save before it is the one to keep.
    // Deletions alone lose nothing.
    const deletedSince = pending.kind === 'delete' && last.deleted;
    const save = deletedSince ? latestChanges(since.filter(change => !change.deleted)).get(path) : last;
    if (!save) continue;
    late.set(path, {
      sent: pending.kind === 'write' ? pending.file.text : null, held: state.base[path]?.text ?? null, save,
      ...(deletedSince ? { deletedSince } : {}),
    });
  }
}

/**
 * What became of a listed note: Obsidian saved it again, the other save can go back, a deletion now lies over it, or
 * it stays listed.
 */
export function judgeLateSave(
  entry: LateSave,
  now: ServerChange | undefined,
): 'settled' | 'restore' | 'deleted-since' | 'listed' {
  if (!now) return 'listed';
  if (now.device !== DEVICE_NAME) {
    // A deletion's device does not show who made it: Jarvis's own may carry the previous writer's. So it settles
    // nothing about Jarvis's delete; only Obsidian saving the note again does.
    return !now.deleted || entry.sent !== null ? 'settled' : 'deleted-since';
  }
  // A deletion is never repeated over Jarvis's write, and a deleted note returns only while Jarvis's delete stands.
  return entry.save && !entry.save.deleted && !entry.deletedSince && now.uid > entry.save.uid &&
    (entry.sent !== null || now.deleted) ? 'restore' : 'listed';
}

/** The other save's text; undefined while it cannot be read from the server. */
export async function savedText(
  { held, save }: LateSave,
  obsidian: ObsidianClient,
  beforeWrite: () => Promise<void>,
): Promise<string | undefined> {
  if (held !== null && [held, held.replaceAll('\n', '\r\n')]
    .some(text => createHash('sha256').update(text).digest('hex') === save!.hash)) return held;
  try { return normalizeContent((await obsidian.changeContent(save!, beforeWrite)).toString('utf8')); }
  catch (error) {
    if (error instanceof ObCommandError) return undefined;
    throw error;
  }
}

/**
 * The other save put back over Jarvis's write, merged with Git. Text Obsidian held before is the newer choice over
 * what Jarvis sent; other text is a change beside it. Obsidian wins what cannot be merged.
 */
export function restoredText({ sent, held }: LateSave, saved: string, git: string | undefined): string {
  const base = held !== null && contentHash(saved) === contentHash(held) ? sent : held;
  if (base === null || git === undefined) return saved;
  const merged = mergeThreeWay(base, saved, git);
  return merged.clean ? merged.text : saved;
}
