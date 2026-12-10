import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { AuthenticationDenied } from '../../auth/verify.js';
import { ToolFailure, ToolRefusal } from '../../core/tool-registry.js';
import { parseLiftCreate, parseLiftPatch } from '../lifts/lifts.js';
import type { LiftCursor, LiftEntriesAccess } from '../lifts/lifts-store.js';
import { resolveHealthOwner } from '../owner.js';
import type { ApprovalModelPort } from '../../core/approval-interpreter.js';
import { createLiftCapture, LiftCaptureDeleted } from '../lifts/capture.js';

const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/iu;
const liftPrefixes = ['/health/max-lifts', '/health/lifts'] as const;

function integerParameter(value: unknown): number | null {
  return typeof value === 'string' && /^\d{1,3}$/u.test(value) ? Number(value) : null;
}

function parseHistoryQuery(query: Record<string, unknown>): {
  readonly ok: true;
  readonly limit: number;
  readonly lastPerExercise?: boolean;
  readonly cursor?: LiftCursor;
} | { readonly ok: false } {
  const allowed = new Set(['limit', 'lastPerExercise', 'cursorPerformedAt', 'cursorId']);
  if (Object.keys(query).some(key => !allowed.has(key))) return { ok: false };
  const limit = query.limit === undefined ? 50 : integerParameter(query.limit);
  if (limit === null || limit < 1 || limit > 100) return { ok: false };
  let lastPerExercise: boolean | undefined;
  if (query.lastPerExercise !== undefined) {
    if (query.lastPerExercise === 'true') lastPerExercise = true;
    else if (query.lastPerExercise === 'false') lastPerExercise = false;
    else return { ok: false };
  }
  let cursor: LiftCursor | undefined;
  const hasCursorAt = query.cursorPerformedAt !== undefined;
  const hasCursorId = query.cursorId !== undefined;
  if (hasCursorAt !== hasCursorId) return { ok: false };
  if (hasCursorAt && hasCursorId) {
    if (typeof query.cursorPerformedAt !== 'string' || query.cursorPerformedAt.length > 64 ||
        !Number.isFinite(Date.parse(query.cursorPerformedAt)) ||
        typeof query.cursorId !== 'string' || !uuid.test(query.cursorId)) {
      return { ok: false };
    }
    cursor = { performedAt: new Date(Date.parse(query.cursorPerformedAt)).toISOString(), id: query.cursorId.toLowerCase() };
  }
  return {
    ok: true,
    limit,
    ...(lastPerExercise === undefined ? {} : { lastPerExercise }),
    ...(cursor ? { cursor } : {}),
  };
}

export function liftRoutes(access: LiftEntriesAccess, model?: ApprovalModelPort): FastifyPluginAsync {
  const capture = createLiftCapture(access, model);
  return async app => {
    const authGuard = async (request: FastifyRequest, reply: FastifyReply) => {
      resolveHealthOwner(request);
      if (request.agentPrincipal || request.healthConnectorPrincipal) throw new AuthenticationDenied(403);
      reply.header('Cache-Control', 'no-store');
    };
    const noQueryGuard = async (request: FastifyRequest, reply: FastifyReply) => {
      await authGuard(request, reply);
      if (Object.keys(request.query as Record<string, unknown>).length) return reply.code(400).send({ error: 'Invalid max lift request' });
    };
    const bounded = async <T>(request: FastifyRequest, reply: FastifyReply, work: (signal: AbortSignal) => Promise<T>) => {
      const controller = new AbortController();
      const cancel = () => { controller.abort(); };
      const disconnect = () => { if (!reply.raw.writableEnded) cancel(); };
      request.raw.once('aborted', cancel);
      reply.raw.once('close', disconnect);
      try { return await work(controller.signal); }
      catch (error) {
        if (error instanceof LiftCaptureDeleted) return reply.code(410).send({ error: error.message, code: 'lift_deleted' });
        if (error instanceof ToolRefusal) return reply.code(400).send({ error: error.message });
        if (error instanceof ToolFailure) return reply.code(503).send({ error: error.message });
        throw error;
      } finally {
        request.raw.off('aborted', cancel);
        reply.raw.off('close', disconnect);
      }
    };

    for (const prefix of liftPrefixes) {
      app.get(prefix, { onRequest: authGuard }, async (request, reply) => {
        const parsed = parseHistoryQuery(request.query as Record<string, unknown>);
        if (!parsed.ok) return reply.code(400).send({ error: 'Invalid max lift request' });
        return bounded(request, reply, signal => access(request).history({
          limit: parsed.limit,
          ...(parsed.lastPerExercise === undefined ? {} : { lastPerExercise: parsed.lastPerExercise }),
          ...(parsed.cursor ? { cursor: parsed.cursor } : {}),
        }, signal));
      });

      app.post(`${prefix}/capture`, { bodyLimit: 16 * 1024, onRequest: noQueryGuard }, async (request, reply) =>
        bounded(request, reply, signal => capture(request.body, request, signal)));

      app.post(prefix, { bodyLimit: 1024, onRequest: noQueryGuard }, async (request, reply) => {
        const parsed = parseLiftCreate(request.body);
        if (!parsed.ok) return reply.code(400).send({ error: parsed.reason });
        return bounded(request, reply, async signal => {
          const result = await access(request).create(parsed.value, signal);
          return reply.code(result.replayed ? 200 : 201).send(result);
        });
      });

      app.patch(`${prefix}/:id`, { bodyLimit: 1024, onRequest: noQueryGuard }, async (request, reply) => {
        const id = (request.params as { id: string }).id;
        if (!uuid.test(id)) return reply.code(400).send({ error: 'Invalid max lift id' });
        const parsed = parseLiftPatch(request.body);
        if (!parsed.ok) return reply.code(400).send({ error: parsed.reason });
        return bounded(request, reply, async signal => {
          const entry = await access(request).update(id, parsed.patch, signal);
          return entry ? { entry } : reply.code(404).send({ error: 'Max lift entry not found.' });
        });
      });

      app.delete(`${prefix}/:id`, { onRequest: noQueryGuard }, async (request, reply) => {
        const id = (request.params as { id: string }).id;
        if (!uuid.test(id)) return reply.code(400).send({ error: 'Invalid max lift id' });
        return bounded(request, reply, async signal => {
          const entry = await access(request).delete(id, signal);
          return entry ? { entry } : reply.code(404).send({ error: 'Max lift entry not found.' });
        });
      });
    }

    app.get('/health/exercises', { onRequest: authGuard }, async (request, reply) => {
      const query = request.query as Record<string, unknown>;
      if (Object.keys(query).some(key => key !== 'limit')) {
        return reply.code(400).send({ error: 'Invalid exercise list request' });
      }
      const limit = query.limit === undefined ? 100 : integerParameter(query.limit);
      if (limit === null || limit < 1 || limit > 200) {
        return reply.code(400).send({ error: 'Invalid exercise list request' });
      }
      return bounded(request, reply, async signal => {
        const store = access(request);
        if (!store.exercises) throw new ToolFailure('Exercise list is unavailable.');
        return store.exercises({ limit }, signal);
      });
    });
  };
}
