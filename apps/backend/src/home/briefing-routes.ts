import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import {
  homeBriefingFeedbackSchema, homeBriefingRefSchema, homeBriefingSeenSchema, homeBriefingSettingsPatchSchema, type HomeBriefingStatus,
} from '@jarvis/contracts';
import { z } from 'zod';
import { nilRevision, type HomeGenerator } from './generation.js';
import { unavailableBriefing, homeReadDeadlineMs, type HomeBriefingService } from './briefing.js';

declare module 'fastify' {
  interface FastifyInstance {
    homeBriefing?: Pick<HomeBriefingService, 'resolve'>;
  }
}

const empty = z.strictObject({});
const unavailableStatus: HomeBriefingStatus = {
  assessment: 'never', run: 'unavailable', generatedAt: null, retryAfterSeconds: null, revision: nilRevision,
  monthlyCeilingDkk: null, spentDkk: null, reservedDkk: null,
};
export function registerBriefingRoutes<Logger extends FastifyBaseLogger>(
  app: FastifyInstance<Server, IncomingMessage, ServerResponse, Logger>, owner: string, service?: HomeBriefingService,
  generation?: Pick<HomeGenerator, 'status' | 'patchSettings'>,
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
    // Installed readers check exact keys, so only one that asks with this header gets `seen`.
    routes.get('/home/briefing', async request =>
      service?.read(AbortSignal.timeout(homeReadDeadlineMs), request.headers['x-jarvis-home-seen'] === '1') ?? unavailableBriefing);
    // Read-only: derives state from stored rows and never calls a model.
    routes.get('/home/briefing/status', async () => generation?.status(AbortSignal.timeout(5000)) ?? unavailableStatus);
    routes.patch('/home/briefing/settings', async (request, reply) => {
      const input = homeBriefingSettingsPatchSchema.safeParse(request.body);
      if (!input.success) return reply.code(400).send({ error: 'invalid_briefing_request' });
      if (!generation) return reply.code(503).send({ error: 'briefing_unavailable' });
      const result = await generation.patchSettings(input.data.expectedRevision, input.data.monthlyCeilingDkk, AbortSignal.timeout(5000));
      const current = await generation.status(AbortSignal.timeout(5000));
      return result === 'conflict' ? reply.code(409).send({ error: 'stale_settings', current }) : current;
    });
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
    routes.post<{ Params: { id: string } }>('/home/briefing/:id/seen', async (request, reply) => {
      const input = homeBriefingSeenSchema.safeParse(request.body);
      const { id } = request.params;
      if (!input.success || !homeBriefingRefSchema.safeParse({ id, revision: input.data.expectedRevision }).success) {
        return reply.code(400).send({ error: 'invalid_briefing_request' });
      }
      if (!service) return reply.code(503).send({ error: 'briefing_unavailable' });
      const result = await service.seen(id, input.data.expectedRevision, AbortSignal.timeout(5000));
      return result === 'seen' ? reply.code(204).send() : reply.code(409).send(result);
    });
  });
}
