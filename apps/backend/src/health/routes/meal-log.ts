import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import { resolveHealthBrowserOwner } from '../owner.js';
import { date, instant } from '../nutrition/model.js';

export interface MealLogRange {
  startDate?: string;
  endDate?: string;
  beforeAt?: string;
  beforeId?: string;
}

export type ReadMealLog = (request: FastifyRequest, range: MealLogRange, signal: AbortSignal) => Promise<unknown>;

export function mealLogRoutes(read: ReadMealLog): FastifyPluginAsync {
  return async app => {
    app.get<{ Querystring: MealLogRange }>('/health/meals', {
      onRequest: async (request, reply) => {
        resolveHealthBrowserOwner(request);
        reply.header('Cache-Control', 'no-store');
      },
    }, async (request, reply) => {
      const range = request.query;
      try {
        if (Object.keys(range).some(key => !['startDate', 'endDate', 'beforeAt', 'beforeId'].includes(key)) ||
            (range.startDate === undefined) !== (range.endDate === undefined) ||
            (range.beforeAt === undefined) !== (range.beforeId === undefined)) throw new TypeError();
        if (range.startDate !== undefined && range.endDate !== undefined) {
          date(range.startDate);
          date(range.endDate);
          if (range.startDate > range.endDate) throw new TypeError();
        }
        if (range.beforeAt !== undefined) {
          instant(range.beforeAt);
          if (typeof range.beforeId !== 'string' || !range.beforeId.length || range.beforeId.length > 256) throw new TypeError();
        }
      } catch {
        return reply.code(400).send({ error: 'Invalid meal list range or cursor' });
      }
      return read(request, range, AbortSignal.timeout(30_000));
    });
  };
}
