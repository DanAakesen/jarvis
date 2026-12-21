import { createHash } from 'node:crypto';
import type { ConversationDraft } from './conversation-store.js';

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
 * Passages the backend adds one after another make a run. The same write also stores where the run began (the revision its first
 * passage was added to, where it starts in the text and its digest), valid only for the revision it was written with and only while
 * every passage of the run followed the previous text exactly. That is what lets a send of the revision before the run's first
 * passage cut the whole run, and lets the composites in between be refused by revision alone. Nothing of the run rides on the
 * draft responses: a client still reads only the latest marker.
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
   * The unbroken run of passages that ends at this revision, when the store vouches for it: where it starts, and the revision its
   * first passage was added to. The run the store recorded counts only when the text from its start is exactly the digested run, it
   * starts at a block boundary and it does not begin after the latest passage; otherwise (and for a draft an older backend wrote,
   * which recorded only the latest passage) the run is the latest passage alone, added to the revision before this one.
   */
  verifiedRun(draft: ConversationDraft): { readonly base: number; readonly start: number } | undefined {
    const latest = this.passageOf(draft);
    if (!latest) return undefined;
    const run = draft.handoff?.run;
    if (run && Number.isInteger(run.base) && run.base >= 0 && run.base < draft.revision && Number.isInteger(run.start)
      && run.start >= 0 && run.start <= latest.start && (run.start === 0 || draft.text.slice(run.start - 2, run.start) === '\n\n')
      && draftHandoffDigest(draft.text.slice(run.start)) === run.digest) {
      return { base: run.base, start: run.start };
    }
    return { base: latest.handoff.baseRevision, start: latest.start };
  }

  /**
   * What stays in the draft when a Send of `sentRevision` commits after passages were added to it: the passages that came after
   * the sent words, or `undefined` when the draft is not exactly the run the store vouches for (then nothing is cut). A send of the
   * revision the run's first passage was added to leaves the whole run; a send of the revision before the latest passage (a
   * composite sent first) leaves the latest passage alone. A send between those two cannot be cut, because the row keeps only the
   * two boundaries. It runs inside the transaction that stores the message, on the row it just locked, so it reads and never
   * changes anything.
   */
  remainderAfterSend(draft: ConversationDraft, sentRevision: number): string | undefined {
    const latest = this.passageOf(draft);
    const run = this.verifiedRun(draft);
    if (!latest || !run) return undefined;
    if (sentRevision === latest.handoff.baseRevision) return latest.start > 0 ? latest.passage : undefined;
    return sentRevision === run.base && run.start > 0 ? draft.text.slice(run.start) : undefined;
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
