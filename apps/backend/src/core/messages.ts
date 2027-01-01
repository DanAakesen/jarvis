import { createHash, randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { currentConfirmationTurn } from './owner-interactions.js';
import { phoneTurn, type PhoneTurnOrigin } from './phone-origin.js';
import { ToolRefusal, type JarvisTool } from './tool-registry.js';

const outcomes = ['cancelled', 'submitted', 'failed', 'unavailable', 'unknown'] as const;
export type MessageDraftOutcome = typeof outcomes[number];

export function messageDraftWords(value: unknown): string | undefined {
  switch (value) {
    // The phone took the handoff. Its preview may not be on screen yet, and may still lack a number.
    case 'prepared': return 'Passed to iPhone. Sending unconfirmed.';
    // A follow-up records what that call did, so a later outcome never leaves its row reading as the current state.
    case 'revised': return 'Messages preview changed.';
    case 'composer_requested': return 'Apple’s composer requested on iPhone.';
    case 'cancelled': return 'Messages draft cancelled.';
    case 'submitted': return 'Accepted by Messages. Delivery unconfirmed.';
    case 'failed': return 'Messages reported a send failure.';
    case 'unavailable': return 'Messages unavailable. Nothing sent.';
    case 'unknown': return 'Messages outcome unconfirmed.';
    default: return undefined;
  }
}

// The PI turn owns the action. Its request and grant, the user-entered text and the selected number
// never go into the receipt. An identical tool replay is handled by PI's action ledger.
const dispatched = new WeakMap<PhoneTurnOrigin, Set<string>>();
// What each call left on the phone, for its live step and History. Only the first call's row takes the later receipt.
const handoffs = new WeakMap<FastifyRequest,
  { draftBinding?: string; messageDraft: 'prepared' | 'revised' | 'composer_requested' | 'cancelled' }>();
function binding(owner: string, login: string, message: string, command: string): string {
  return createHash('sha256').update(JSON.stringify([owner.toLowerCase(), login, message, command])).digest('hex');
}

// A phone can report before a slow insert has stored its row. That receipt waits for the row, but not without limit:
// the workspace command has 10 s, then SQL has 30 s to connect and 120 s to answer. The backend runs one replica.
const rowWaitMs = 180_000;
const unstored = new Map<string, { readonly row: Promise<void>; outcome?: MessageDraftOutcome }>();
const releases = new WeakMap<FastifyRequest, () => void>();

function holdReceipts(request: FastifyRequest, draftBinding: string) {
  let done!: () => void;
  unstored.set(draftBinding, { row: new Promise<void>(resolve => { done = resolve; }) });
  const release = () => { clearTimeout(timer); unstored.delete(draftBinding); done(); };
  const timer = setTimeout(release, rowWaitMs);
  timer.unref();
  releases.set(request, release);
}

/** This call's row is stored, or never will be, so an early receipt can now be answered from the store. */
export function releaseMessageDraftReceipts(request: FastifyRequest) {
  releases.get(request)?.();
}

export function messageDraftAudit(request: FastifyRequest, outcome: string) {
  return outcome === 'ok' ? handoffs.get(request) : undefined;
}

type DraftInput = { action?: undefined; recipient: string; body: string } |
  { action: 'revise'; revision: 'current'; recipient?: string; body?: string } |
  { action: 'approve' | 'cancel'; revision: 'current' };

function validInput(value: unknown): value is DraftInput {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => !['action', 'revision', 'recipient', 'body'].includes(key))) return false;
  const { action, revision, recipient, body } = value as Record<string, unknown>;
  if (recipient !== undefined && (typeof recipient !== 'string' || !recipient.trim() || recipient.length > 256 || /\p{Cc}/u.test(recipient))) return false;
  if (body !== undefined && (typeof body !== 'string' || !body.trim() || body.length > 20000)) return false;
  if (action === undefined) return revision === undefined && !!recipient && !!body;
  if (revision !== 'current') return false;
  if (action === 'revise') return !!recipient || !!body;
  return (action === 'approve' || action === 'cancel') && recipient === undefined && body === undefined;
}

export const draftMessageTool: JarvisTool = {
  name: 'draft_message',
  description: 'Prepare an editable Messages draft on the requesting iPhone using a name or phone number and message text. To revise, approve or cancel a preview, use its current revision. Approval opens Apple’s composer, where the user chooses Send or Cancel. Delivery is unconfirmed.',
  sensitive: true,
  inputSchema: {
    type: 'object', additionalProperties: false,
    properties: {
      action: { type: 'string', enum: ['revise', 'approve', 'cancel'] },
      revision: { type: 'string', enum: ['current'] },
      recipient: { type: 'string', minLength: 1, maxLength: 256 },
      body: { type: 'string', minLength: 1, maxLength: 20000 },
    },
  },
  validateInput: validInput,
  async execute(input, request, signal) {
    const phone = phoneTurn.getStore();
    const messageId = currentConfirmationTurn();
    if (request.jarvisPi !== 'turn' || !messageId || !phone?.messages || !phone.ownerSessionId ||
        phone.ownerId !== request.server.ownerObjectId) {
      throw new ToolRefusal('Messages drafts need an up-to-date Jarvis app on the requesting iPhone. Ask in Chat or Live there.');
    }
    if (!validInput(input)) throw new ToolRefusal('No valid Messages draft or preview action was provided.');
    // The preview belongs to the turn that saw it. Never take a newer revision during a retry.
    const revision = phone.messageDraftRevision;
    if (input.action && !revision) throw new ToolRefusal('No current Messages preview was available for that request.');
    const key = createHash('sha256').update(JSON.stringify([
      messageId, input.action, input.action ? revision : null,
      'recipient' in input ? input.recipient?.trim() : null, 'body' in input ? input.body : null,
    ])).digest('hex');
    const attempts = dispatched.get(phone) ?? new Set<string>();
    if (attempts.has(key)) throw new ToolRefusal('This Messages request was already attempted. No second draft was opened.');
    dispatched.set(phone, attempts);
    attempts.add(key);
    const commandId = randomUUID();
    const draftBinding = binding(phone.ownerId, phone.ownerSessionId, messageId, commandId);
    const command = { commandId, operation: 'message-draft', target: 'phone', ...phone.messages, messageId } as const;
    try {
      if (input.action) {
        await request.server.workspaceCommands.execute(phone.ownerId, { ...command, ...input, revision: revision! }, signal);
        const status = input.action === 'revise' ? 'revised' : input.action === 'cancel' ? 'cancellation_requested' : 'composer_requested';
        handoffs.set(request, { messageDraft: status === 'cancellation_requested' ? 'cancelled' : status });
        return { status, sending: 'unconfirmed', delivery: 'unconfirmed' };
      }
      // Held before dispatch: from here the phone has an id it can report.
      holdReceipts(request, draftBinding);
      await request.server.workspaceCommands.execute(phone.ownerId, { ...command, recipient: input.recipient.trim(), body: input.body }, signal);
    } catch (error) {
      releaseMessageDraftReceipts(request);
      // Only a definite refusal or an undelivered frame permits the same request to run again.
      // A timeout, disconnect or unexpected error can follow delivery. Keep its reservation.
      if (error instanceof ToolRefusal || (error instanceof Error && 'dispatchState' in error && error.dispatchState === 'not_sent')) {
        attempts.delete(key);
      }
      throw error;
    }
    handoffs.set(request, { draftBinding, messageDraft: 'prepared' });
    return { status: 'pending_on_iphone', sending: 'unconfirmed', delivery: 'unconfirmed' };
  },
};

// The workspace acknowledgement ends the tool promptly. The user's time in Contacts or Apple's
// editor is independent. A later receipt can settle only this login's exact redacted action row.
export function registerMessageDraftReceipt(app: FastifyInstance) {
  app.post<{ Body: { commandId: string; messageId: string; outcome: MessageDraftOutcome } }>(
    '/now/workspace/messages/receipt', {
      schema: { body: {
        type: 'object', additionalProperties: false, required: ['commandId', 'messageId', 'outcome'],
        properties: {
          commandId: { type: 'string', format: 'uuid' },
          messageId: { type: 'string', pattern: '^[1-9][0-9]{0,18}$' },
          outcome: { type: 'string', enum: outcomes },
        },
      } },
    }, async (request, reply) => {
      if (!request.ownerSession || request.principal?.objectId.toLowerCase() !== app.ownerObjectId.toLowerCase()) {
        return reply.code(403).send({ error: 'Forbidden' });
      }
      const { messageId, commandId, outcome } = request.body;
      if (BigInt(messageId) > 9_223_372_036_854_775_807n) return reply.code(400).send({ error: 'Invalid message' });
      if (!app.toolCallStore?.settleMessageDraft) return reply.code(503).send({ error: 'Receipt storage unavailable' });
      const draftBinding = binding(app.ownerObjectId, request.ownerSession.id, messageId, commandId);
      const early = unstored.get(draftBinding);
      if (early) {
        // The first outcome is the one to store, so a different one for the same draft already conflicts.
        if ((early.outcome ??= outcome) !== outcome) return reply.code(409).send({ error: 'No matching draft' });
        await early.row;
      }
      const stored = await app.toolCallStore.settleMessageDraft(messageId, draftBinding, outcome);
      if (!stored) return reply.code(409).send({ error: 'No matching draft' });
      // The outcome changed an older History row, which other screens only read again when told.
      app.nowEventHub.publish({ type: 'refresh' });
      return reply.code(204).send();
    },
  );
}
