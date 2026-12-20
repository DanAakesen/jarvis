import type { FastifyInstance } from 'fastify';
import { draftOwner, draftRevisionSchema } from './conversation-drafts.js';
import type { ConversationDraft } from './conversation-store.js';
import type { PassageResolution, StoppedPassageReference } from './windows-browser.js';

/** The longest chat draft the draft route accepts. */
const maxDraftChars = 20_000;

/** The Windows share a passage was read under. A handoff reads through it and never keeps what it read. */
export interface PassageSource {
  resolvePassage(owner: string, reference: StoppedPassageReference, signal: AbortSignal): Promise<PassageResolution>;
  passageShareStands(owner: string, reference: StoppedPassageReference): boolean;
}

export interface PassageDrafts {
  readDraft(owner: string): Promise<ConversationDraft>;
  writeDraft(owner: string, text: string, expectedRevision: number): Promise<{ applied: boolean; draft: ConversationDraft }>;
}

/**
 * `handed_off`: the verified passage is now in the owner's draft. `unavailable`: nothing was written and the draft is as it was, so
 * the client keeps it, marks the passage unavailable and offers to share the tab again. `conflict`: the draft changed first, so
 * nothing was written and the passage was not carried. `draft_full`: the passage would not fit.
 */
export interface PassageHandoff {
  readonly status: 'handed_off' | 'unavailable' | 'conflict' | 'draft_full';
  readonly draft: ConversationDraft;
}

/**
 * Carries the passage of one accepted Windows stop into the owner's unsent chat draft, on the owner's request and only while
 * the share it was accepted under stands. Nothing is read on a stale draft, after the share ended, or for any other stop. The text
 * is checked again with no await before the write starts, goes only into this draft and is kept nowhere else; once the write has
 * started it cannot be recalled, so a share that ends during the write ends only later reads. When the passage cannot be
 * verified there is no other source: a stop names no document or revision, so nothing else stands in for it.
 */
export async function handOffPassage(
  deps: { readonly source: PassageSource; readonly drafts: PassageDrafts },
  owner: string,
  input: { readonly reference: StoppedPassageReference; readonly expectedRevision: number },
  signal: AbortSignal,
): Promise<PassageHandoff> {
  const draft = await deps.drafts.readDraft(owner);
  if (draft.revision !== input.expectedRevision) return { status: 'conflict', draft };
  const resolved = await deps.source.resolvePassage(owner, input.reference, signal);
  if (resolved.status !== 'current' || signal.aborted || !deps.source.passageShareStands(owner, input.reference)) {
    return { status: 'unavailable', draft };
  }
  const text = draft.text.trim() === '' ? resolved.text : `${draft.text}\n\n${resolved.text}`;
  if (text.length > maxDraftChars) return { status: 'draft_full', draft };
  const written = await deps.drafts.writeDraft(owner, text, draft.revision);
  return { status: written.applied ? 'handed_off' : 'conflict', draft: written.draft };
}

const passageHandoffStatus = { handed_off: 200, conflict: 409, unavailable: 410, draft_full: 422 } as const;
const referenceId = { type: 'string', minLength: 1, maxLength: 100 } as const;

/**
 * Offline trial, off by default: `POST /conversation/draft/passage` names the stop's workspaceSessionId, tabId and stopId plus the
 * draft revision the client saw. The owner only, never cached, and never a model call.
 */
export function registerPassageHandoffRoute(app: FastifyInstance): void {
  app.post<{ Body: { expectedRevision: number; workspaceSessionId: string; tabId: string; stopId: string } }>('/conversation/draft/passage', {
    schema: { body: {
      type: 'object', additionalProperties: false, required: ['expectedRevision', 'workspaceSessionId', 'tabId', 'stopId'],
      properties: { expectedRevision: draftRevisionSchema, workspaceSessionId: referenceId, tabId: referenceId, stopId: referenceId },
    } },
  }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const owner = draftOwner(request);
    if (!owner) return reply.code(403).send({ error: 'Only the owner can hand a passage to a chat draft.' });
    const store = app.conversationStore;
    if (!store?.readDraft || !store.writeDraft) return reply.code(503).send({ error: 'Chat draft storage unavailable.' });
    const { expectedRevision, workspaceSessionId, tabId, stopId } = request.body;
    const result = await handOffPassage(
      {
        source: app.workspaceCommands.windowsBrowser,
        drafts: { readDraft: (id) => store.readDraft!(id), writeDraft: (id, text, revision) => store.writeDraft!(id, text, revision) },
      },
      owner, { reference: { workspaceSessionId, tabId, stopId }, expectedRevision }, AbortSignal.timeout(12_000),
    );
    return reply.code(passageHandoffStatus[result.status]).send(result);
  });
}
