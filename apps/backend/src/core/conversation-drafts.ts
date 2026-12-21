import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { draftHandoffDigest, draftHandoffPolicy } from './draft-handoff.js';
import type { ConversationDraft, ConversationStore, DraftProvenance, DraftRemainder, DraftSpan } from './conversation-store.js';

export const draftRevisionSchema = { type: 'integer', minimum: 0, maximum: 2_147_483_646 } as const;
/** The longest draft a client can save again with `PUT /conversation/draft`. The store itself has no limit. */
export const chatDraftTextLimit = 20_000;
const draftAppendAttempts = 3;
const blockSeparator = '\n\n';

/**
 * Whether the whole passage is a block of the draft: all of it, or between blank lines, at either end or in the middle. Words that
 * only occur inside other words ("art" in "start") or inside a longer block are not the passage.
 */
export function holdsPassage(draftText: string, passage: string): boolean {
  const block = passage.trim();
  if (!block) return false;
  const text = draftText.trim();
  return text === block || text.startsWith(`${block}${blockSeparator}`) || text.endsWith(`${blockSeparator}${block}`)
    || text.includes(`${blockSeparator}${block}${blockSeparator}`);
}

/**
 * What an append did. `added` is only ever this call's own write of the next revision (`draft`), with the passage starting at
 * `start` in its text, so it is the one outcome that may be claimed as made by the caller. `present` is a draft that already holds
 * the whole passage (typed, pasted or added earlier, by anyone) at `draft`'s revision: nothing was written and nothing about who
 * put it there is known (`draft.handoff` says it only when the store holds the provenance of exactly that revision). `refused`
 * left the draft untouched.
 */
export type DraftAppend =
  | { readonly outcome: 'added'; readonly draft: ConversationDraft; readonly start: number }
  | { readonly outcome: 'present'; readonly draft: ConversationDraft }
  | { readonly outcome: 'refused' };

/**
 * Adds text to the end of the owner's one shared Chat draft (the same draft iPhone and Windows edit), under its revision
 * check, so a change typed on another device in the meantime is kept and never overwritten, and nothing is sent. The draft's
 * existing text (and so the recipient it names) stays as it was. A passage already in the draft as a whole block is not added
 * twice. The draft is untouched when the outcome is `refused` (no storage, a draft that would pass the limit that clients can
 * save, a revision that keeps moving, or `permitted()` turning false). `permitted` is checked as the last step before the write is
 * issued, so an authority that ends while the draft is being read is still honoured.
 *
 * The write is exact: it is `added` only when it really made the next revision, never when another device saved the same words
 * first, so a caller can attach provenance to an `added` and to nothing else. With `handoff` the store keeps that provenance (the
 * stop, the passage digest and where the passage starts) in the same write that makes the revision, so it exists exactly as long
 * as the revision does and needs no second step.
 *
 * With `expectedRevision` the text goes only into that exact version of the draft and a draft that moved on is never merged
 * into: a draft sent or edited since is left as it is and the text is not added, so nothing lands in the empty draft that
 * follows a send. A moved draft that already holds the whole passage is reported as `present`, which claims nothing.
 */
export async function appendPassageToChatDraft(
  store: Pick<ConversationStore, 'readDraft' | 'writeDraft'> | undefined,
  owner: string,
  text: string,
  permitted: () => boolean = () => true,
  expectedRevision?: number,
  handoff?: { readonly id: string },
): Promise<DraftAppend> {
  const refused: DraftAppend = { outcome: 'refused' };
  if (!store?.readDraft || !store.writeDraft || !text) return refused;
  let draft = await store.readDraft(owner);
  const attempts = expectedRevision === undefined ? draftAppendAttempts : 1;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (holdsPassage(draft.text, text)) return { outcome: 'present', draft };
    if (expectedRevision !== undefined && draft.revision !== expectedRevision) return refused;
    const blank = !draft.text.trim();
    const next = blank ? text : `${draft.text}${blockSeparator}${text}`;
    if (next.length > chatDraftTextLimit || !permitted()) return refused;
    const start = blank ? 0 : draft.text.length + blockSeparator.length;
    const written = await store.writeDraft(owner, next, draft.revision, {
      exact: true,
      ...(handoff ? { handoff: { id: handoff.id, digest: draftHandoffDigest(text), start } } : {}),
    });
    if (written.applied) return { outcome: 'added', draft: written.draft, start };
    draft = written.draft;
  }
  // A concurrent identical append that won the write already put the passage there.
  return holdsPassage(draft.text, text) ? { outcome: 'present', draft } : refused;
}

/** Whether the text is now in the draft, however it got there. Callers that must know who put it there use `appendPassageToChatDraft`. */
export async function appendToChatDraft(
  store: Pick<ConversationStore, 'readDraft' | 'writeDraft'> | undefined,
  owner: string,
  text: string,
  permitted: () => boolean = () => true,
  expectedRevision?: number,
): Promise<boolean> {
  return (await appendPassageToChatDraft(store, owner, text, permitted, expectedRevision)).outcome !== 'refused';
}

/**
 * One owner's shared Chat draft as stored. The sent pair names the newest revision a message was accepted for.
 * `handoffRevision` is the revision the stored provenance was written with, kept after that revision is gone, and `handoff` is the
 * provenance itself only while the draft is still that revision. `handoffBase` is the revision the first passage of the chain that
 * ended at `handoffRevision` was added to, and `earlierHandoffs` are the chains before it, separated from it by revisions Dan edited.
 * `supersededRevision` is the last revision of the composites (the sent revision plus the passages added to it) that are no longer
 * sendable, because the sent revision's words were accepted without them.
 */
export interface StoredDraft {
  readonly text: string;
  readonly revision: number;
  readonly sentRevision: number | null;
  readonly sentMessageId: string | null;
  readonly handoff?: DraftProvenance;
  readonly handoffRevision?: number;
  readonly handoffBase?: number;
  readonly earlierHandoffs?: readonly DraftSpan[];
  readonly supersededRevision?: number;
}

export const noStoredDraft: StoredDraft = { text: '', revision: 0, sentRevision: null, sentMessageId: null };

export type DraftSend =
  /**
   * Nothing was stored. `messageId` is set only when the message accepted for exactly this revision is known, `sentMessageId` names
   * the message accepted for `sentRevision` when that is another revision. `currentRevision` is set only for a superseded
   * composite, which is refused because `sentRevision` already holds its words (see `sendDraft`).
   */
  | {
    readonly refused: {
      readonly sentRevision: number;
      readonly messageId?: string;
      readonly sentMessageId?: string;
      readonly currentRevision?: number;
    };
  }
  /** `null`: nothing to write. */
  | { readonly next: StoredDraft | null };

/**
 * What a message sent from draft `revision` does to the stored draft, decided under the row lock so both Chat routes and every
 * device agree. A revision is never reused, so it names one version of the draft and no text is compared. A revision at or
 * before the newest sent one is refused: the revision is older than something already accepted, and the newer draft is kept.
 * Revision 0 names no saved draft, so it is neither refused nor recorded, and a repeat with a new revision always passes.
 * The matching revision clears the draft with a new revision; an older one is recorded and leaves the newer edits alone.
 *
 * An older revision is not left alone when `remainder` proves the stored draft is that revision plus passages the backend added
 * (one or several, added one after another): the sent part is gone from it. The sent revision may be any revision of that run, so
 * what stays is exactly the passages after it (the earlier passages went with the send). What follows the sent words is kept at a
 * new revision (a revision is never reused, so every client sees a newer draft than the one that held the sent text), with the sent
 * revision recorded. `remainder` is a proof, not a search: it never looks for the sent words, and a draft it does not vouch for
 * (edited, typed back to the same words, written by anything else, or unknown to this process) stays whole as the older rule
 * leaves it.
 *
 * The composites that revision was added to are then superseded, however the draft went on: the row keeps the chains of revisions
 * whose provenance proved each was the previous one plus a passage (a `handoffBase` to `handoffRevision` span for the newest chain,
 * and `earlierHandoffs` for the chains before the revisions Dan edited, whether the passages were cut or Dan edited on top of
 * them first). A later send of exactly one of those intermediate revisions, which is after the sent one and before the current
 * draft, is refused with the revision and the message that already hold its words, instead of sending them twice or recording
 * what remains as sent. It is refused by identity alone: the current draft, a new message (revision 0), Dan's own edits between
 * the chains and any revision outside every span are never held back, and no text is compared. The opposite order needs no rule:
 * a send of a composite first leaves only what came after it, and the older revisions are then at or before the sent one.
 *
 * When the sent revision is proven to be inside a span but nothing can be cut (the stored run no longer describes the text), the
 * current draft is itself such a composite. Its text is kept whole, never guessed at, but it moves to a new revision, so that a
 * request still in flight for the revision it was at is refused as a superseded composite instead of sending the same words twice.
 */
export function sendDraft(current: StoredDraft, revision: number, messageId: string, remainder?: DraftRemainder): DraftSend {
  if (revision > 0 && current.sentRevision !== null && revision <= current.sentRevision) {
    return {
      refused: {
        sentRevision: current.sentRevision,
        ...(current.sentMessageId === null ? {}
          : revision === current.sentRevision ? { messageId: current.sentMessageId }
          : { sentMessageId: current.sentMessageId }),
      },
    };
  }
  if (revision > 0 && current.sentRevision !== null && current.supersededRevision !== undefined
    && revision <= current.supersededRevision && revision < current.revision) {
    return {
      refused: {
        sentRevision: current.sentRevision,
        currentRevision: current.revision,
        ...(current.sentMessageId === null ? {} : { sentMessageId: current.sentMessageId }),
      },
    };
  }
  const consumes = revision === current.revision;
  const records = revision > 0 && revision <= current.revision;
  if (!consumes && !records) return { next: null };
  const kept = consumes ? undefined : remainder?.(current, revision);
  const newest = current.handoffRevision === undefined
    ? []
    : [{ base: current.handoffBase ?? current.handoffRevision - 1, last: current.handoffRevision }];
  const span = consumes ? undefined
    : [...(current.earlierHandoffs ?? []), ...newest].find(({ base, last }) => base <= revision && revision < last);
  const superseded = span?.last ?? current.supersededRevision;
  // A composite the stored run cannot cut stays whole, but not at the revision a request may still be in flight for.
  const moves = kept !== undefined || span?.last === current.revision;
  return {
    next: {
      text: consumes ? '' : kept ?? current.text,
      revision: consumes || moves ? current.revision + 1 : current.revision,
      sentRevision: records ? revision : current.sentRevision,
      sentMessageId: records ? messageId : current.sentMessageId,
      ...(superseded === undefined ? {} : { supersededRevision: superseded }),
    },
  };
}

const handoffPolicy = (app: FastifyInstance) => app.draftHandoffs ?? draftHandoffPolicy;

/** The draft a Chat send names, with the proof (read from the locked row, never kept in this process) that lets a send keep an added passage. */
export function draftToSend(app: FastifyInstance, owner: string, revision: number) {
  const policy = handoffPolicy(app);
  return { owner, revision, remainder: ((draft, sent) => policy.remainderAfterSend(draft, sent)) as DraftRemainder };
}

// Fastify normally coerces a JSON null to 0 or an empty string. Both are meaningful draft values.
export function rejectCoercedDraftRevision(request: FastifyRequest, reply: FastifyReply) {
  const body = request.body;
  if (body && typeof body === 'object' && 'draftRevision' in body && typeof body.draftRevision !== 'number') {
    return reply.code(400).send({ error: 'Invalid submitted draft revision.' });
  }
}

export function draftOwner(request: FastifyRequest): string | undefined {
  const owner = request.principal?.objectId;
  return owner?.toLowerCase() === request.server.ownerObjectId.toLowerCase() ? owner : undefined;
}

export function registerConversationDraftRoutes(app: FastifyInstance): void {
  app.get('/conversation/draft', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const owner = draftOwner(request);
    if (!owner) return reply.code(403).send({ error: 'Only the owner can read a chat draft.' });
    if (!app.conversationStore?.readDraft) return reply.code(503).send({ error: 'Chat draft storage unavailable.' });
    return withHandoff(app, await app.conversationStore.readDraft(owner));
  });
  app.put<{ Body: { expectedRevision: number; text: string } }>('/conversation/draft', {
    preValidation: async (request, reply) => {
      if (typeof request.body?.expectedRevision !== 'number' || typeof request.body?.text !== 'string') {
        return reply.code(400).send({ error: 'A draft needs text and a numeric revision.' });
      }
    },
    schema: { body: {
      type: 'object', additionalProperties: false, required: ['expectedRevision', 'text'],
      properties: { expectedRevision: draftRevisionSchema, text: { type: 'string', maxLength: chatDraftTextLimit } },
    } },
  }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const owner = draftOwner(request);
    if (!owner) return reply.code(403).send({ error: 'Only the owner can change a chat draft.' });
    if (!app.conversationStore?.writeDraft) return reply.code(503).send({ error: 'Chat draft storage unavailable.' });
    const result = await app.conversationStore.writeDraft(owner, request.body.text, request.body.expectedRevision);
    return reply.code(result.applied ? 200 : 409).send(withHandoff(app, result.draft));
  });
}

/** The draft as a client reads it, with the handoff that made exactly this revision when the backend added a verified Windows passage to it. */
function withHandoff(app: FastifyInstance, draft: ConversationDraft) {
  return handoffPolicy(app).describe(draft);
}
