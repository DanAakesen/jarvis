import { createHash } from 'node:crypto';
import type { ConversationDraft, DraftProvenance, DraftRun, DraftRunPassage, DraftSpan } from './conversation-store.js';

/**
 * Which revision of the owner's shared Chat draft the backend itself made by adding one verified Windows passage, so a client can
 * tell that passage from text typed or pasted on another device. The text carries no mark, and nothing a client sends can make
 * one. The marker rides on the draft responses (`GET` and `PUT /conversation/draft`) for exactly the revision it made and
 * nowhere else.
 *
 * The draft row is the one authority. The exact write that makes the revision stores the provenance (stop id, digest, start) in
 * the same statement, so there is no moment in which the revision exists without it, and it survives a restart and is the same on
 * every replica. A revision is never reused and each write makes the next one, so the provenance holds only for the revision it
 * was written with: any later write by any backend, and a send, end it without having to clear anything. `baseRevision` is the
 * revision before it. A client whose last seen revision is `baseRevision` and whose seen text is the start of the new text knows
 * that what follows is the passage and nothing else, and checks it against `digest`.
 *
 * The same row is the only proof the server has of where the passage starts inside the draft it made, so a Send of the previous
 * revision that commits after the passage was added can leave just the passage (`remainderAfterSend`). That proof is structural,
 * never textual: it holds only for exactly the revision the provenance was written with, only when the text from the stored
 * start is exactly the digested passage, and it never searches the draft or compares it with what was sent. Without it (a draft
 * an older backend or Dan wrote) the send only records the revision as sent and both versions stay in the draft for the owner to
 * sort out.
 *
 * Nothing here holds state: the class stays the `app.draftHandoffs` policy object the routes and the tool already use.
 *
 * Passages the backend adds one after another make a chain. The same write also stores the chain as one list with an entry for every
 * accepted passage (the revision it made, where it starts in the text and the digest of that passage alone), so a chain of any
 * length has evidence for every boundary. It is valid only for the revision it was written with, only when its last entry is that
 * write's own provenance, and only while the text from its first start is exactly those passages in that order, each with its
 * digest and each after a blank line. That is what lets a send of any revision inside the chain, from the one before its first
 * passage to the one before its last, leave exactly the passages after it, and lets the composites in between be refused by
 * revision alone. Nothing of the run rides on the draft responses: a client still reads only the latest marker.
 *
 * A revision the backend did not write between two entries (Dan's own edit) is a jump in the stored run, and a new passage after it
 * starts a new chain. The entries before the jump stay in the run, but only as the revisions they made (never read as text, since
 * Dan changed it), so a composite of an earlier chain is still refused by identity after a later one has begun. A stored run keeps
 * a bounded number of entries of its earlier chains.
 */
declare module 'fastify' {
  interface FastifyInstance {
    draftHandoffs: DraftHandoffs;
  }
}

export interface DraftHandoff {
  /** The Windows stop the passage came from: the same stop is the same handoff however often it is asked for. */
  readonly id: string;
  /** The one draft revision the passage was added to; the draft this rides on is the next revision. */
  readonly baseRevision: number;
  /** SHA-256 in hex of the added passage as UTF-8, exactly as it stands after the blank line that separates it from the text before it. */
  readonly digest: string;
}

export const draftHandoffDigest = (passage: string): string => createHash('sha256').update(passage, 'utf8').digest('hex');

/** The run as the store keeps it: one JSON array, nothing but the three fields of each entry. */
export const serializeDraftRun = (run: DraftRun): string =>
  JSON.stringify(run.map(({ revision, start, digest }) => ({ revision, start, digest })));

/**
 * The run the store kept, read strictly: an array of entries whose revisions only grow, and whose starts are at least a blank line
 * apart wherever the revisions follow one another. A jump in the revisions is a revision the backend did not write (Dan's own edit),
 * so the entries on either side of it are separate chains and nothing links their starts. Anything else (bad JSON, another shape,
 * a repeat or a revision that goes back) is no run at all, never a partly believed one. It looks at no text, so `verifiedRun`
 * still has to check it against the draft.
 */
export function parseDraftRun(stored: string | null): DraftRun | undefined {
  if (stored === null) return undefined;
  let value: unknown;
  try { value = JSON.parse(stored); } catch { return undefined; }
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const run: DraftRunPassage[] = [];
  for (const entry of value) {
    if (typeof entry !== 'object' || entry === null) return undefined;
    const { revision, start, digest } = entry as Record<string, unknown>;
    if (typeof revision !== 'number' || !Number.isInteger(revision) || revision < 1) return undefined;
    if (typeof start !== 'number' || !Number.isInteger(start) || start < 0) return undefined;
    if (typeof digest !== 'string' || !/^[0-9a-f]{64}$/u.test(digest)) return undefined;
    const previous = run[run.length - 1];
    if (previous && (revision <= previous.revision || (revision === previous.revision + 1 && start < previous.start + 2))) return undefined;
    run.push({ revision, start, digest });
  }
  return run;
}

/** The newest chain of a stored run (its entries after the last jump in the revisions) and the entries before it. */
export function splitRun(run: DraftRun): { readonly earlier: DraftRun; readonly chain: DraftRun } {
  let from = run.length - 1;
  while (from > 0 && run[from - 1]!.revision + 1 === run[from]!.revision) from -= 1;
  return { earlier: run.slice(0, Math.max(from, 0)), chain: run.slice(Math.max(from, 0)) };
}

/**
 * Every chain of a stored run as the revisions it covers, oldest first. `base` is the revision the first passage was added to,
 * so a send of any revision from `base` up to the one before `last` names a text that every later revision of the chain contains.
 * A passage that is the whole draft was added to no text at all, and its `base` is its own revision: nothing is superseded by it.
 */
export function spansOf(run: DraftRun): readonly DraftSpan[] {
  const spans: DraftSpan[] = [];
  let from = 0;
  for (let index = 1; index <= run.length; index += 1) {
    if (index < run.length && run[index]!.revision === run[index - 1]!.revision + 1) continue;
    const first = run[from]!;
    spans.push({ base: first.start === 0 ? first.revision : first.revision - 1, last: run[index - 1]!.revision });
    from = index;
  }
  return spans;
}

/** The passage of a draft the store vouches for, cut at the boundary it recorded. */
export interface HandedOffPassage {
  readonly handoff: DraftHandoff;
  readonly passage: string;
  /** Where the passage starts in the draft text. Zero when the passage is the whole draft. */
  readonly start: number;
}

export class DraftHandoffs {
  /**
   * The passage in `draft` when the store wrote exactly this revision by adding exactly that passage: the provenance is the one
   * the store attached to this revision, the text from its start is the digested passage, and the passage follows a blank line
   * (or is the whole draft). Nothing else is a handoff, so a draft that merely contains the same words, or that was edited and
   * typed back, is not one.
   */
  passageOf(draft: ConversationDraft): HandedOffPassage | undefined {
    const held = draft.handoff;
    if (!held || draft.revision < 1) return undefined;
    const { start } = held;
    if (!Number.isInteger(start) || start < 0 || start > draft.text.length) return undefined;
    if (start > 0 && draft.text.slice(start - 2, start) !== '\n\n') return undefined;
    const passage = draft.text.slice(start);
    if (draftHandoffDigest(passage) !== held.digest) return undefined;
    return { handoff: { id: held.id, baseRevision: draft.revision - 1, digest: held.digest }, passage, start };
  }

  /**
   * The unbroken run of passages that ends at this revision, when the store vouches for it, one entry per accepted passage. The
   * stored run counts only through its newest chain (the entries after the last jump in the revisions, which is where Dan edited): it
   * counts only when its last entry is this revision's own provenance, and only while the text from its first start is exactly its
   * passages in order, each starting after a blank line and hashing to its digest. Entries of earlier chains describe text Dan has
   * since edited, so they are never read as text. Otherwise (and for a draft an older backend wrote, which recorded only the latest
   * passage) the run is the latest passage alone.
   */
  verifiedRun(draft: ConversationDraft): DraftRun | undefined {
    const latest = this.passageOf(draft);
    const held = draft.handoff;
    if (!latest || !held) return undefined;
    if (held.run) {
      const { chain } = splitRun(held.run);
      if (this.runHolds(draft, held, chain)) return chain;
    }
    return [{ revision: draft.revision, start: latest.start, digest: held.digest }];
  }

  private runHolds(draft: ConversationDraft, held: DraftProvenance, run: DraftRun): boolean {
    const last = run[run.length - 1];
    if (!last || last.revision !== draft.revision || last.start !== held.start || last.digest !== held.digest) return false;
    let end = draft.text.length;
    for (let index = run.length - 1; index >= 0; index -= 1) {
      const { revision, start, digest } = run[index]!;
      if (index > 0 && run[index - 1]!.revision + 1 !== revision) return false;
      if (!Number.isInteger(start) || start < 0 || start > end) return false;
      if (start > 0 && draft.text.slice(start - 2, start) !== '\n\n') return false;
      if (draftHandoffDigest(draft.text.slice(start, end)) !== digest) return false;
      end = start - 2;
    }
    return true;
  }

  /**
   * What stays in the draft when a Send of `sentRevision` commits after passages were added to it: the passages that came after
   * the sent words, or `undefined` when the draft is not exactly the run the store vouches for (then nothing is cut). The run
   * names the revision each passage made, so a sent revision from the one before the first passage to the one before the latest
   * leaves everything from the start of the passage that made the next revision; the draft itself, any older revision and any
   * revision outside the run cut nothing. It runs inside the transaction that stores the message, on the row it just locked, so it
   * reads and never changes anything, and it never searches or compares text.
   */
  remainderAfterSend(draft: ConversationDraft, sentRevision: number): string | undefined {
    const run = this.verifiedRun(draft);
    if (!run) return undefined;
    const next = run[sentRevision + 1 - run[0]!.revision];
    return next && next.start > 0 ? draft.text.slice(next.start) : undefined;
  }

  /** The draft as a client reads it: with the handoff that made exactly this revision, when the store vouches for one. */
  describe(draft: ConversationDraft): { readonly text: string; readonly revision: number; readonly handoff?: DraftHandoff } {
    const found = this.passageOf(draft);
    return found
      ? { text: draft.text, revision: draft.revision, handoff: found.handoff }
      : { text: draft.text, revision: draft.revision };
  }
}

/** The policy has no state, so a server without the decorated instance reads the same stored provenance the same way. */
export const draftHandoffPolicy = new DraftHandoffs();
