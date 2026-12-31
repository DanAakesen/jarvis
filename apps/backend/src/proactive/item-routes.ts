import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import type { ItemDeliveryStore } from '../database/push-store.js';
import type { OutreachStore } from './events/outreach-store.js';
import { itemIdPattern as uuidPattern, outreachRevision } from './feedback.js';
import type { ProactiveStore } from './store.js';

export interface ItemDetail {
  ownerObjectId: string;
  /** The owner's findings, present with Proactive or PI. */
  items?: Pick<ProactiveStore['items'], 'get'>;
  /** Push delivery's owner-scoped read, for items the findings above do not serve. */
  delivery?: Pick<ItemDeliveryStore, 'readItem'>;
  /** The messages findings were sent as. Read per request: the event path creates this store after the routes. */
  outreach: () => Pick<OutreachStore, 'getByItem'> | undefined;
}

/** The same finding opens from native Inbox, a notification or the activity feed. */
export function registerItemRoutes<Logger extends FastifyBaseLogger>(
  app: FastifyInstance<Server, IncomingMessage, ServerResponse, Logger>,
  detail?: ItemDetail,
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

  if (!detail) return;
  app.get<{ Params: { id: string } }>('/proactive/items/:id', async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    const owner = request.principal?.objectId;
    if (!owner) return reply.code(401).send({ error: 'Unauthorized' });
    const { id } = request.params;
    if (!uuidPattern.test(id)) return reply.code(404).send({ error: 'not_found' });
    const mine = owner.toLowerCase() === detail.ownerObjectId.toLowerCase();
    const item = mine && detail.items ? await detail.items.get(id, true) : await detail.delivery?.readItem(owner, id);
    if (!item) return reply.code(404).send({ error: 'not_found' });
    const outreach = mine ? detail.outreach() : undefined;
    if (!outreach) return item;
    // The linked-vote token of the newest outreach for this visible finding: a string, or null once the lookup confirmed
    // that none is linked. A failed lookup says so with `outreachRevisionUnavailable` and carries no token, so a client
    // never reads a read failure as "unlinked"; a server without an outreach store sends neither (legacy).
    try {
      const linked = await outreach.getByItem(item.id);
      return { ...item, outreachRevision: linked ? outreachRevision(linked) : null };
    } catch {
      app.log.warn({ reason: 'outreach_lookup_failed' }, 'proactive.failed');
      return { ...item, outreachRevisionUnavailable: true };
    }
  });
}
