import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { AuthenticationDenied } from '../../auth/verify.js';
import { ToolFailure } from '../../core/tool-registry.js';
import { resolveHealthOwner } from '../owner.js';
import { parseSleepHours, sleepTargetBound, type SleepTargetAccess, type StoredSleepTarget } from '../sleep-target.js';

/** Same shape as the training and nutrition targets, but hours may have decimals. */
const present = (stored: StoredSleepTarget) => ({
  targets: { sleepHours: stored.sleepHours },
  missing: stored.sleepHours === null ? ['sleepHours'] : [],
  updatedAt: stored.updatedAt,
  bounds: { sleepHours: sleepTargetBound },
});

function parsePatch(body: unknown): number | null {
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).join() !== 'sleepHours') return null;
  return parseSleepHours((body as { sleepHours: unknown }).sleepHours);
}

export function sleepTargetRoutes(access: SleepTargetAccess): FastifyPluginAsync {
  return async app => {
    const guard = async (request: FastifyRequest, reply: FastifyReply) => {
      resolveHealthOwner(request);
      if (request.agentPrincipal || request.healthConnectorPrincipal) throw new AuthenticationDenied(403);
      reply.header('Cache-Control', 'no-store');
      if (Object.keys(request.query as Record<string, unknown>).length) return reply.code(400).send({ error: 'Invalid sleep goal request' });
    };
    const bounded = async (reply: FastifyReply, work: (signal: AbortSignal) => Promise<StoredSleepTarget>) => {
      try { return present(await work(AbortSignal.timeout(30_000))); }
      catch (error) {
        if (error instanceof ToolFailure) return reply.code(503).send({ error: error.message });
        throw error;
      }
    };

    app.get('/health/sleep-target', { onRequest: guard }, async (request, reply) =>
      bounded(reply, signal => access(request).read(signal)));

    app.patch('/health/sleep-target', { bodyLimit: 1024, onRequest: guard }, async (request, reply) => {
      const hours = parsePatch(request.body);
      if (hours === null) {
        return reply.code(400).send({ error: `Send only sleepHours, from ${sleepTargetBound.min} to ${sleepTargetBound.max} hours.` });
      }
      return bounded(reply, async signal => {
        const saved = await access(request).write(hours, signal);
        app.nowEventHub.publish({ type: 'refresh' });
        return saved;
      });
    });
  };
}
