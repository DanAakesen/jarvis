import type { FastifyRequest } from 'fastify';
import type { ConversationMessage } from '../../core/conversation-store.js';
import { ToolRefusal } from '../../core/tool-registry.js';
import { readAttachedOwnerMessage } from '../../core/owner-message.js';

export async function currentHealthMessage(request: FastifyRequest, signal: AbortSignal): Promise<ConversationMessage> {
  const direct = request.jarvisConversationMessage;
  if (direct?.role === 'dan' && request.principal && !request.agentPrincipal) return direct;
  const id = request.headers['x-jarvis-message-id'] ?? request.jarvisMemorySourceMessageId;
  if (!request.agentPrincipal || typeof id !== 'string' || !/^[1-9]\d{0,18}$/u.test(id) ||
      BigInt(id) > 9223372036854775807n || !request.server.conversationStore) {
    throw new ToolRefusal('A verified current Dan message is required for a Health change.');
  }
  const message = await readAttachedOwnerMessage(request, signal);
  if (!message || message.id !== id) throw new ToolRefusal('The current Health message could not be verified.');
  return message;
}

export async function activeHealthSession(request: FastifyRequest, source: ConversationMessage, signal: AbortSignal, clock: number, allowLatestFoodRequest = false) {
  const old = source.at instanceof Date && clock - source.at.getTime() > 600_000;
  const newer = old && allowLatestFoodRequest ? await request.server.conversationStore?.getDanMessagesAfter({
    sessionId: source.sessionId, after: source.id, limit: 1,
  }) : undefined;
  if (!(source.at instanceof Date) || !Number.isFinite(source.at.getTime()) ||
      source.at.getTime() > clock + 300_000 || (old && newer?.length !== 0)) {
    throw new ToolRefusal('This Health change must come from a message Dan sent within the last 10 minutes, and this one did not. Nothing was changed; ask Dan to send the request again.');
  }
  const session = await request.server.conversationStore?.getSession(source.sessionId);
  signal.throwIfAborted();
  if (!session || session.id !== source.sessionId || session.channel === 'phone' || session.endedAt !== null) {
    throw new ToolRefusal('An active verified chat or voice session is required for a Health change.');
  }
  return session;
}
