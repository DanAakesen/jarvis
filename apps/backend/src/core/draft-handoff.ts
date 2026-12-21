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

export class DraftHandoffs {
  private readonly latest = new Map<string, DraftHandoff & { readonly revision: number }>();

  /** Notes that `revision` is `handoff.baseRevision` plus one passage. Anything but that single step is not a handoff and is not kept. */
  record(owner: string, handoff: DraftHandoff, revision: number): boolean {
    if (revision !== handoff.baseRevision + 1) return false;
    this.latest.set(owner.toLowerCase(), { ...handoff, revision });
    return true;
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
