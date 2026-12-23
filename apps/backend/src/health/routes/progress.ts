import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { ToolFailure, ToolRefusal } from '../../core/tool-registry.js';
import { resolveHealthBrowserOwner } from '../owner.js';
import type { HealthProgressReader } from '../progress/service.js';

const periods = ['day', 'week', 'month', '7d', '30d'] as const;

/** Signed-in owner reads only; agents and connectors are refused. */
export function progressRoutes(reader: HealthProgressReader): FastifyPluginAsync {
  return async app => {
    const guard = (allowed: readonly string[]) => async (request: FastifyRequest, reply: FastifyReply) => {
      resolveHealthBrowserOwner(request);
      reply.header('Cache-Control', 'no-store');
      if (Object.keys(request.query as Record<string, unknown>).some(name => !allowed.includes(name))) {
        return reply.code(400).send({ error: 'Invalid health progress request' });
      }
    };
    const bounded = async <T>(request: FastifyRequest, reply: FastifyReply, work: (signal: AbortSignal) => Promise<T>) => {
      const controller = new AbortController();
      const cancel = () => { controller.abort(); };
      const disconnect = () => { if (!reply.raw.writableEnded) cancel(); };
      request.raw.once('aborted', cancel);
      reply.raw.once('close', disconnect);
      try { return await work(AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)])); }
      catch (error) {
        if (error instanceof ToolRefusal) return reply.code(400).send({ error: error.message });
        if (error instanceof ToolFailure) return reply.code(503).send({ error: error.message });
        throw error;
      } finally {
        request.raw.off('aborted', cancel);
        reply.raw.off('close', disconnect);
      }
    };

    app.get<{ Querystring: { period: typeof periods[number]; date?: string } }>('/health/progress', {
      onRequest: guard(['period', 'date']),
      schema: { querystring: { type: 'object', required: ['period'], properties: {
        period: { type: 'string', enum: [...periods] },
        date: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
      } } },
    }, async (request, reply) => bounded(request, reply, signal => reader.read(request.query, signal)));

    app.get('/health/progress/weekly', { onRequest: guard([]) }, async (request, reply) =>
      bounded(request, reply, signal => reader.weeklyAssessment(signal)));
  };
}
