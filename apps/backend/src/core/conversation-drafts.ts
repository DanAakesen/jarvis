import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ConversationDraft, ConversationStore } from './conversation-store.js';

export const draftRevisionSchema = { type: 'integer', minimum: 0, maximum: 2_147_483_646 } as const;
/** The longest draft a client can save again with `PUT /conversation/draft`. The store itself has no limit. */
export const chatDraftTextLimit = 20_000;
const draftAppendAttempts = 3;

/**
 * Adds text to the end of the owner's one shared Chat draft (the same draft iPhone and Windows edit), under its revision
 * check, so a change typed on another device in the meantime is kept and never overwritten, and nothing is sent. The draft's
 * existing text (and so the recipient it names) stays as it was. Text already in the draft is not added twice. Returns whether
 * the text is now in the draft; the draft is untouched when it is not (no storage, a draft that would pass the limit that
 * clients can save, a revision that keeps moving, or `permitted()` turning false). `permitted` is checked as the last step
 * before the write is issued, so an authority that ends while the draft is being read is still honoured.
 *
 * With `expectedRevision` the text goes only into that exact version of the draft and a draft that moved on is never merged
 * into: a draft sent or edited since is left as it is and the text is not delivered, so nothing lands in the empty draft that
 * follows a send.
 */
export async function appendToChatDraft(
  store: Pick<ConversationStore, 'readDraft' | 'writeDraft'> | undefined,
  owner: string,
  text: string,
  permitted: () => boolean = () => true,
  expectedRevision?: number,
): Promise<boolean> {
  if (!store?.readDraft || !store.writeDraft || !text) return false;
  let draft = await store.readDraft(owner);
  const attempts = expectedRevision === undefined ? draftAppendAttempts : 1;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (draft.text.includes(text)) return true;
    if (expectedRevision !== undefined && draft.revision !== expectedRevision) return false;
    const next = draft.text.trim() ? `${draft.text}\n\n${text}` : text;
    if (next.length > chatDraftTextLimit || !permitted()) return false;
    const written = await store.writeDraft(owner, next, draft.revision);
    if (written.applied) return true;
    draft = written.draft;
  }
  // A concurrent identical append that won the write already put the text there.
  return draft.text.includes(text);
}

/** One owner's shared Chat draft as stored. The sent pair names the newest revision a message was accepted for. */
export interface StoredDraft {
  readonly text: string;
  readonly revision: number;
  readonly sentRevision: number | null;
  readonly sentMessageId: string | null;
}

export const noStoredDraft: StoredDraft = { text: '', revision: 0, sentRevision: null, sentMessageId: null };

export type DraftSend =
  /** Already accepted for this revision or a later one. `messageId` is set only for exactly this revision. */
  | { readonly refused: { readonly sentRevision: number; readonly messageId?: string } }
  /** `null`: nothing to write. */
  | { readonly next: StoredDraft | null };

/**
 * What a message sent from draft `revision` does to the stored draft, decided under the row lock so both Chat routes and every
 * device agree. A revision is never reused, so it names one version of the draft and no text is compared. A revision at or
 * before the newest sent one is refused: the revision is older than something already accepted, and the newer draft is kept.
 * Revision 0 names no saved draft, so it is neither refused nor recorded, and a repeat with a new revision always passes.
 * The matching revision clears the draft with a new revision; an older one is recorded and leaves the newer edits alone.
 */
export function sendDraft(current: StoredDraft, revision: number, messageId: string): DraftSend {
  if (revision > 0 && current.sentRevision !== null && revision <= current.sentRevision) {
    return {
      refused: {
        sentRevision: current.sentRevision,
        ...(revision === current.sentRevision && current.sentMessageId !== null ? { messageId: current.sentMessageId } : {}),
      },
    };
  }
  const consumes = revision === current.revision;
  const records = revision > 0 && revision <= current.revision;
  if (!consumes && !records) return { next: null };
  return {
    next: {
      text: consumes ? '' : current.text,
      revision: consumes ? current.revision + 1 : current.revision,
      sentRevision: records ? revision : current.sentRevision,
      sentMessageId: records ? messageId : current.sentMessageId,
    },
  };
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
    return withHandoff(app, owner, await app.conversationStore.readDraft(owner));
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
    return reply.code(result.applied ? 200 : 409).send(withHandoff(app, owner, result.draft));
  });
}

/** The draft as a client reads it, with the handoff that made exactly this revision when the backend added a verified Windows passage to it. */
function withHandoff(app: FastifyInstance, owner: string, draft: ConversationDraft) {
  return app.draftHandoffs ? app.draftHandoffs.describe(owner, draft) : draft;
}
