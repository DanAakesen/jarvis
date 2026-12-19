import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { homeBriefingFeedbackSchema, homeBriefingRefSchema } from '@jarvis/contracts';
import { z } from 'zod';
import { unavailableBriefing, type HomeBriefingService } from './briefing.js';

declare module 'fastify' {
  interface FastifyInstance {
    homeBriefing?: Pick<HomeBriefingService, 'resolve'>;
  }
}

const empty = z.strictObject({});
export function registerBriefingRoutes<Logger extends FastifyBaseLogger>(
  app: FastifyInstance<Server, IncomingMessage, ServerResponse, Logger>, owner: string, service?: HomeBriefingService,
) {
  if (service) app.decorate('homeBriefing', { resolve: service.resolve });
  app.register(async routes => {
    routes.addHook('onRequest', async (request, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      if (request.principal?.objectId.toLowerCase() !== owner.toLowerCase()) {
        return reply.code(401).send({ error: 'Unauthorized' });
      }
      if (!empty.safeParse(request.query).success) return reply.code(400).send({ error: 'invalid_briefing_request' });
    });
    routes.setErrorHandler((error, _request, reply) => {
      if (error instanceof Error && 'statusCode' in error && error.statusCode === 400) {
        return reply.code(400).send({ error: 'invalid_briefing_request' });
      }
      return reply.code(503).send({ error: 'briefing_unavailable' });
    });
    routes.get('/home/briefing', async () => service?.read(AbortSignal.timeout(5000)) ?? unavailableBriefing);
    routes.post('/home/briefing/refresh', async (request, reply) => {
      if (!empty.safeParse(request.body).success) return reply.code(400).send({ error: 'invalid_briefing_request' });
      return service?.refresh(AbortSignal.timeout(5000)) ??
        { outcome: 'unavailable', retryAfterSeconds: null, current: unavailableBriefing };
    });
    routes.post<{ Params: { id: string } }>('/home/briefing/:id/feedback', async (request, reply) => {
      const input = homeBriefingFeedbackSchema.safeParse(request.body);
      const { id } = request.params;
      if (!input.success || !homeBriefingRefSchema.safeParse({ id, revision: input.data.expectedRevision }).success) {
        return reply.code(400).send({ error: 'invalid_briefing_request' });
      }
      if (!service) return reply.code(503).send({ error: 'briefing_unavailable' });
      const result = await service.feedback(id, input.data, AbortSignal.timeout(5000));
      return 'error' in result ? reply.code(409).send(result) : result;
    });
  });
}
