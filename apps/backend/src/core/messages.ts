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

function validInput(value: unknown): value is { recipient: string; body: string } {
  if (!value || typeof value !== 'object' || Object.keys(value).length !== 2 ||
      !('recipient' in value) || !('body' in value)) return false;
  return typeof value.recipient === 'string' && value.recipient.trim() !== '' && value.recipient.length <= 256 &&
    !/\p{Cc}/u.test(value.recipient) &&
    typeof value.body === 'string' && value.body.trim() !== '' && value.body.length <= 20000;
}

export const draftMessageTool: JarvisTool = {
  name: 'draft_message',
  description: 'Prepare an editable Messages draft on the requesting iPhone using a name or phone number and message text. The user chooses Send or Cancel in Apple’s composer. Delivery is unconfirmed.',
  sensitive: true,
  inputSchema: {
    type: 'object', additionalProperties: false, required: ['recipient', 'body'],
    properties: {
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
    if (!validInput(input)) throw new ToolRefusal('A name or phone number and the message text are needed.');
    if (dispatched.has(phone)) throw new ToolRefusal('This request already has a Messages handoff. No second draft was opened.');
    const commandId = randomUUID();
    dispatched.add(phone);
    await request.server.workspaceCommands.execute(phone.ownerId, {
      commandId, operation: 'message-draft', target: 'phone', ...phone.messages, messageId,
      recipient: input.recipient.trim(), body: input.body,
    }, signal);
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
