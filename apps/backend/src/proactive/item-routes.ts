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
