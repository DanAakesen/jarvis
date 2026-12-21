import { createHash } from 'node:crypto';

/**
 * Which revision of the owner's shared Chat draft the backend itself made by adding one verified Windows passage, so a client can
 * tell that passage from text typed or pasted on another device. The draft is only `{ text, revision }`; the text carries no
 * mark, and nothing a client sends can make one. The marker rides on the draft responses (`GET` and `PUT /conversation/draft`)
 * for exactly the revision it made and nowhere else.
 *
 * A revision is never reused and each write makes the next one, so `baseRevision` and the revision the marker rides on are
 * consecutive: a client whose last seen revision is `baseRevision` and whose seen text is the start of the new text knows that
 * what follows is the passage and nothing else, and checks it against `digest`. Any other seen revision, any later write on
 * either device and a send all end the marker, and the client keeps asking the owner as it does for any divergent draft.
 *
 * The marker lives in the process that made it, like the stop it came from (one backend replica). A restart loses it, which
 * only means a client asks; it can never name a revision it did not make.
 *
 * The same record is the only proof the server has of where the passage starts inside the draft it made, so a Send of the
 * previous revision that commits after the passage was added can leave just the passage (`remainderAfterSend`). That proof is
 * structural, never textual: it holds only for exactly the revision this process wrote, only when the text from the recorded
 * start is exactly the digested passage, and it never searches the draft or compares it with what was sent. Without it (a
 * restart, another replica, or the instant between the write committing and the record being made) the send only records the
 * revision as sent and both versions stay in the draft for the owner to sort out.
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

/** The passage of a draft this process made, cut at the boundary it recorded. */
export interface HandedOffPassage {
  readonly handoff: DraftHandoff;
  readonly passage: string;
  /** Where the passage starts in the draft text. Zero when the passage is the whole draft. */
  readonly start: number;
}

export class DraftHandoffs {
  private readonly latest = new Map<string, DraftHandoff & { readonly revision: number; readonly start?: number }>();

  /**
   * Notes that `revision` is `handoff.baseRevision` plus one passage that starts at `start` in the new text. Anything but that
   * single step is not a handoff and is not kept. Without `start` the handoff can still be shown to a client but is never used to
   * cut the passage out of the draft.
   */
  record(owner: string, handoff: DraftHandoff, revision: number, start?: number): boolean {
    if (revision !== handoff.baseRevision + 1) return false;
    this.latest.set(owner.toLowerCase(), { ...handoff, revision, ...(start === undefined ? {} : { start }) });
    return true;
  }

  /**
   * The passage in `draft` when this process made exactly this revision by adding exactly that passage: the revision is the held
   * one, the text from the recorded start is the digested passage, and the passage follows a blank line (or is the whole draft).
   * Nothing else is a handoff, so a draft that merely contains the same words, or that was edited and typed back, is not one.
   */
  passageOf(owner: string, draft: { readonly text: string; readonly revision: number }): HandedOffPassage | undefined {
    const held = this.latest.get(owner.toLowerCase());
    if (!held || held.start === undefined || held.revision !== draft.revision) return undefined;
    const { start } = held;
    if (start < 0 || start > draft.text.length) return undefined;
    if (start > 0 && draft.text.slice(start - 2, start) !== '\n\n') return undefined;
    const passage = draft.text.slice(start);
    if (draftHandoffDigest(passage) !== held.digest) return undefined;
    return { handoff: { id: held.id, baseRevision: held.baseRevision, digest: held.digest }, passage, start };
  }

  /**
   * What stays in the draft when a Send of `sentRevision` commits after this process added a passage to that revision: the
   * passage alone, or `undefined` when the draft is not exactly that revision plus that passage (then nothing is cut). It runs
   * inside the transaction that stores the message, so it reads and never changes anything.
   */
  remainderAfterSend(owner: string, draft: { readonly text: string; readonly revision: number }, sentRevision: number): string | undefined {
    const found = this.passageOf(owner, draft);
    return found && found.start > 0 && found.handoff.baseRevision === sentRevision ? found.passage : undefined;
  }

  /** The draft as a client reads it: with the handoff that made exactly this revision, when there is one. */
  describe<Draft extends { readonly revision: number }>(owner: string, draft: Draft): Draft | (Draft & { readonly handoff: DraftHandoff }) {
    const key = owner.toLowerCase();
    const held = this.latest.get(key);
    if (!held) return draft;
    if (held.revision !== draft.revision) {
      if (held.revision < draft.revision) this.latest.delete(key);
      return draft;
    }
    return { ...draft, handoff: { id: held.id, baseRevision: held.baseRevision, digest: held.digest } };
  }
}
