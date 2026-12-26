import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import { itemIdPattern as uuidPattern } from './feedback.js';
import type { Item } from './types.js';

/** The same finding opens from native Inbox, a notification or the activity feed. */
export function registerItemRoutes<Logger extends FastifyBaseLogger>(
  app: FastifyInstance<Server, IncomingMessage, ServerResponse, Logger>,
  readItem?: (owner: string, id: string) => Promise<Item | undefined>,
): void {
  app.post<{ Params: { id: string } }>('/proactive/items/:id/conversation', async (request, reply) => {
    const owner = request.principal?.objectId;
    if (!owner) return reply.code(401).send({ error: 'Unauthorized' });
    if (!uuidPattern.test(request.params.id)) return reply.code(404).send({ error: 'not_found' });
    if (!app.proactiveConversationContext) return reply.code(503).send({ error: 'context_unavailable' });
    if (!await app.proactiveConversationContext.select(owner, request.params.id)) {
      return reply.code(404).send({ error: 'not_found' });
    }
    return reply.code(204).send();
  });

  app.post<{ Params: { id: string } }>('/proactive/messages/:id/conversation', async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    const owner = request.principal?.objectId;
    if (!owner) return reply.code(401).send({ error: 'Unauthorized' });
    const messageId = request.params.id;
    const valid = (id: unknown): id is string => typeof id === 'string' &&
      /^[1-9][0-9]{0,18}$/u.test(id) && BigInt(id) <= 9223372036854775807n;
    const body = request.body as Record<string, unknown> | undefined;
    const target = body && Object.keys(body).length === 1 && valid(messageId)
      ? valid(body.sessionId) ? { messageId, sessionId: body.sessionId }
        : typeof body.outreachId === 'string' && uuidPattern.test(body.outreachId)
          ? { messageId, outreachId: body.outreachId } : undefined
      : undefined;
    if (!target) return reply.code(400).send({ error: 'invalid_target' });
    const context = app.proactiveConversationContext;
    if (!context?.selectMessage) return reply.code(503).send({ error: 'context_unavailable' });
    const selected = await context.selectMessage(owner, target);
    if (!selected) return reply.code(404).send({ error: 'changed_or_unavailable' });
    return selected;
  });

  if (!readItem) return;
  app.get<{ Params: { id: string } }>('/proactive/items/:id', async (request, reply) => {
    const owner = request.principal?.objectId;
    if (!owner) return reply.code(401).send({ error: 'Unauthorized' });
    if (!uuidPattern.test(request.params.id)) return reply.code(404).send({ error: 'not_found' });
    const item = await readItem(owner, request.params.id);
    if (!item) return reply.code(404).send({ error: 'not_found' });
    return item;
  });
}
