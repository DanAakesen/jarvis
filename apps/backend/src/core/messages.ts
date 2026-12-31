import { createHash, randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { currentConfirmationTurn } from './owner-interactions.js';
import { phoneTurn, type PhoneTurnOrigin } from './phone-origin.js';
import { ToolRefusal, type JarvisTool } from './tool-registry.js';

const outcomes = ['cancelled', 'submitted', 'failed', 'unavailable', 'unknown'] as const;
export type MessageDraftOutcome = typeof outcomes[number];

export function messageDraftWords(value: unknown): string | undefined {
  switch (value) {
    case 'prepared': return 'Draft prepared on iPhone. Sending unconfirmed.';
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
const dispatched = new WeakSet<PhoneTurnOrigin>();
const bindings = new WeakMap<FastifyRequest, string>();
function binding(owner: string, login: string, message: string, command: string): string {
  return createHash('sha256').update(JSON.stringify([owner.toLowerCase(), login, message, command])).digest('hex');
}

export function messageDraftAudit(request: FastifyRequest, outcome: string) {
  const draftBinding = bindings.get(request);
  return draftBinding && outcome === 'ok' ? { draftBinding, messageDraft: 'prepared' } : undefined;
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
      throw new ToolRefusal('Messages drafts open in Chat or Live on the requesting iPhone.');
    }
    if (!validInput(input)) throw new ToolRefusal('No valid Messages draft or preview action was provided.');
    if (dispatched.has(phone)) throw new ToolRefusal('This request already has a Messages handoff. No second draft was opened.');
    const commandId = randomUUID();
    dispatched.add(phone);
    const command = { commandId, operation: 'message-draft', target: 'phone', ...phone.messages, messageId } as const;
    if (input.action) {
      // Capture comes from the authenticated stream at turn admission. The model never gets the phone's revision ID.
      const revision = phone.messageDraftRevision;
      if (!revision) throw new ToolRefusal('No current Messages preview was available for that request.');
      await request.server.workspaceCommands.execute(phone.ownerId, { ...command, ...input, revision }, signal);
      return { status: input.action === 'revise' ? 'revised' : input.action === 'cancel' ? 'cancellation_requested' : 'composer_requested',
        sending: 'unconfirmed', delivery: 'unconfirmed' };
    }
    await request.server.workspaceCommands.execute(phone.ownerId, { ...command, recipient: input.recipient.trim(), body: input.body }, signal);
    bindings.set(request, binding(phone.ownerId, phone.ownerSessionId, messageId, commandId));
    return { status: 'ready', sending: 'unconfirmed', delivery: 'unconfirmed' };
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
      const stored = await app.toolCallStore.settleMessageDraft(
        messageId, binding(app.ownerObjectId, request.ownerSession.id, messageId, commandId), outcome,
      );
      return stored ? reply.code(204).send() : reply.code(409).send({ error: 'No matching draft' });
    },
  );
}
