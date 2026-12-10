import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import type { GymNoteImportResult } from '@jarvis/contracts';
import { AuthenticationDenied } from '../../auth/verify.js';
import { ToolFailure, ToolRefusal } from '../../core/tool-registry.js';
import { parseGymNoteImportRequest, type GymNoteImportRequest } from '../gym/gym-import.js';
import { resolveHealthOwner } from '../owner.js';

export type GymNoteImportRunner = (
  request: FastifyRequest,
  input: GymNoteImportRequest,
  signal: AbortSignal,
) => Promise<GymNoteImportResult>;

export function trainingImportRoutes(runImport: GymNoteImportRunner): FastifyPluginAsync {
  return async app => {
    const guard = async (request: FastifyRequest, reply: FastifyReply) => {
      resolveHealthOwner(request);
      if (request.agentPrincipal || request.healthConnectorPrincipal) throw new AuthenticationDenied(403);
      reply.header('Cache-Control', 'no-store');
      if (Object.keys(request.query as Record<string, unknown>).length) {
        return reply.code(400).send({ error: 'Invalid Gym log import request' });
      }
    };

    app.post('/health/training/import-gym-notes', { bodyLimit: 1024, onRequest: guard }, async (request, reply) => {
      const parsed = parseGymNoteImportRequest(request.body);
      if (!parsed.ok) return reply.code(400).send({ error: parsed.reason });
      const controller = new AbortController();
      const timeout = AbortSignal.timeout(120_000);
      const cancel = () => { controller.abort(); };
      const disconnect = () => { if (!reply.raw.writableEnded) cancel(); };
      request.raw.once('aborted', cancel);
      reply.raw.once('close', disconnect);
      try {
        return await runImport(request, parsed.value, AbortSignal.any([controller.signal, timeout]));
      } catch (error) {
        if (error instanceof ToolRefusal) return reply.code(400).send({ error: error.message });
        if (error instanceof ToolFailure) return reply.code(503).send({ error: error.message });
        throw error;
      } finally {
        request.raw.off('aborted', cancel);
        reply.raw.off('close', disconnect);
      }
    });
  };
}
