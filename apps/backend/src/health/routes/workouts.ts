import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import {
  isWorkoutHistoryDays, isWorkoutMuscleGroup, workoutHistoryDefaultLimit, workoutHistoryMaxLimit,
  type WorkoutMuscleGroup,
} from '@jarvis/contracts';
import { AuthenticationDenied } from '../../auth/verify.js';
import { ToolFailure, ToolRefusal } from '../../core/tool-registry.js';
import { parseWorkoutCreate, parseWorkoutPatch } from '../gym/workouts.js';
import { WorkoutLinkConflict, type WorkoutRoutesAccess } from '../gym/workouts-store.js';
import { resolveHealthOwner } from '../owner.js';

const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/iu;

function integerParameter(value: unknown): number | null {
  return typeof value === 'string' && /^\d{1,3}$/u.test(value) ? Number(value) : null;
}

function parseLink(value: unknown): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).join() !== 'appleWorkoutId') return null;
  const id = (value as { appleWorkoutId: unknown }).appleWorkoutId;
  return typeof id === 'string' && id.length >= 1 && id.length <= 256 && !/\p{Cc}/u.test(id) ? id : null;
}

export function workoutRoutes(access: WorkoutRoutesAccess): FastifyPluginAsync {
  return async app => {
    const guard = async (request: FastifyRequest, reply: FastifyReply) => {
      resolveHealthOwner(request);
      if (request.agentPrincipal || request.healthConnectorPrincipal) throw new AuthenticationDenied(403);
      reply.header('Cache-Control', 'no-store');
    };
    const noQuery = async (request: FastifyRequest, reply: FastifyReply) => {
      await guard(request, reply);
      if (Object.keys(request.query as Record<string, unknown>).length) return reply.code(400).send({ error: 'Invalid workout request' });
    };
    const bounded = async <T>(request: FastifyRequest, reply: FastifyReply, work: (signal: AbortSignal) => Promise<T>) => {
      const controller = new AbortController();
      const cancel = () => { controller.abort(); };
      const disconnect = () => { if (!reply.raw.writableEnded) cancel(); };
      request.raw.once('aborted', cancel);
      reply.raw.once('close', disconnect);
      try { return await work(controller.signal); }
      catch (error) {
        if (error instanceof WorkoutLinkConflict) return reply.code(409).send({ error: error.message });
        if (error instanceof ToolRefusal) return reply.code(400).send({ error: error.message });
        if (error instanceof ToolFailure) return reply.code(503).send({ error: error.message });
        throw error;
      } finally {
        request.raw.off('aborted', cancel);
        reply.raw.off('close', disconnect);
      }
    };

    app.get('/health/workouts', { onRequest: guard }, async (request, reply) => {
      const query = request.query as Record<string, unknown>;
      if (Object.keys(query).some(key => key !== 'days' && key !== 'limit' && key !== 'muscleGroup')) {
        return reply.code(400).send({ error: 'Invalid workout request' });
      }
      const days = query.days === undefined ? undefined : integerParameter(query.days);
      const limit = query.limit === undefined ? workoutHistoryDefaultLimit : integerParameter(query.limit);
      let muscleGroup: WorkoutMuscleGroup | undefined;
      if (query.muscleGroup !== undefined) {
        if (!isWorkoutMuscleGroup(query.muscleGroup)) return reply.code(400).send({ error: 'Invalid workout request' });
        muscleGroup = query.muscleGroup;
      }
      if (days === null || days !== undefined && !isWorkoutHistoryDays(days) ||
          limit === null || limit < 1 || limit > workoutHistoryMaxLimit) {
        return reply.code(400).send({ error: 'Invalid workout request' });
      }
      return bounded(request, reply, signal => access(request).history({
        limit,
        ...(days === undefined ? {} : { days }),
        ...(muscleGroup ? { muscleGroup } : {}),
      }, signal));
    });

    app.post('/health/workouts', { bodyLimit: 2048, onRequest: noQuery }, async (request, reply) => {
      const parsed = parseWorkoutCreate(request.body);
      if (!parsed.ok) return reply.code(400).send({ error: parsed.reason });
      return bounded(request, reply, async signal => {
        const result = await access(request).create(parsed.value, signal);
        return reply.code(result.replayed ? 200 : 201).send(result);
      });
    });

    app.patch('/health/workouts/:id', { bodyLimit: 2048, onRequest: noQuery }, async (request, reply) => {
      const id = (request.params as { id: string }).id;
      if (!uuid.test(id)) return reply.code(400).send({ error: 'Invalid workout id' });
      const parsed = parseWorkoutPatch(request.body);
      if (!parsed.ok) return reply.code(400).send({ error: parsed.reason });
      return bounded(request, reply, async signal => {
        const entry = await access(request).update(id, parsed.patch, signal);
        return entry ? { entry } : reply.code(404).send({ error: 'Workout entry not found.' });
      });
    });

    app.get('/health/workouts/:id/link-candidates', { onRequest: noQuery }, async (request, reply) => {
      const id = (request.params as { id: string }).id;
      if (!uuid.test(id)) return reply.code(400).send({ error: 'Invalid workout id' });
      return bounded(request, reply, async signal => {
        const items = await access(request).linkCandidates(id, signal);
        return items ? { items } : reply.code(404).send({ error: 'Workout entry not found.' });
      });
    });

    app.put('/health/workouts/:id/link', { bodyLimit: 2048, onRequest: noQuery }, async (request, reply) => {
      const id = (request.params as { id: string }).id;
      if (!uuid.test(id)) return reply.code(400).send({ error: 'Invalid workout id' });
      const appleWorkoutId = parseLink(request.body);
      if (!appleWorkoutId) return reply.code(400).send({ error: 'Choose one synced Watch workout.' });
      return bounded(request, reply, async signal => {
        const entry = await access(request).link(id, appleWorkoutId, signal);
        return entry ? { entry } : reply.code(404).send({ error: 'Workout entry not found.' });
      });
    });

    app.delete('/health/workouts/:id/link', { onRequest: noQuery }, async (request, reply) => {
      const id = (request.params as { id: string }).id;
      if (!uuid.test(id)) return reply.code(400).send({ error: 'Invalid workout id' });
      return bounded(request, reply, async signal => {
        const entry = await access(request).unlink(id, signal);
        return entry ? { entry } : reply.code(404).send({ error: 'Workout entry not found.' });
      });
    });

    app.delete('/health/workouts/:id', { onRequest: noQuery }, async (request, reply) => {
      const id = (request.params as { id: string }).id;
      if (!uuid.test(id)) return reply.code(400).send({ error: 'Invalid workout id' });
      return bounded(request, reply, async signal => {
        const entry = await access(request).delete(id, signal);
        return entry ? { entry } : reply.code(404).send({ error: 'Workout entry not found.' });
      });
    });
  };
}
