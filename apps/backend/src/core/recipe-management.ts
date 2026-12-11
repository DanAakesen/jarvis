import { routineUpdateSchema } from '@jarvis/contracts';
import type { BackendModule } from '../modules.js';

const routineIdSchema = { type: 'string', pattern: '^[a-f0-9]{64}$' };

/**
 * Compatibility routes kept for installed clients until they drop the retired Routines screen.
 * No tools are exposed and no database rows are read or modified.
 */
export function createRecipeModule(): BackendModule {
  return {
    id: 'task-recipes',
    tools: [],
    registerRoutes: async app => {
      for (const path of ['/routines', '/recipes']) {
        app.get(path, async (_request, reply) => {
          reply.header('Cache-Control', 'no-store');
          return path === '/recipes' ? { recipes: [] } : { routines: [] };
        });
      }
      for (const path of ['/routines/:id', '/recipes/:id']) {
        app.patch<{ Params: { id: string }; Body: { name: string } }>(path, {
          schema: {
            params: {
              type: 'object', additionalProperties: false, required: ['id'],
              properties: { id: routineIdSchema },
            },
            body: routineUpdateSchema,
          },
        }, async (_request, reply) => {
          reply.header('Cache-Control', 'no-store');
          return reply.code(404).send({ error: 'Routine not found' });
        });
      }
      for (const path of ['/routines/:id', '/recipes/:id']) {
        app.delete<{ Params: { id: string } }>(path, {
          schema: {
            params: {
              type: 'object', additionalProperties: false, required: ['id'],
              properties: { id: routineIdSchema },
            },
          },
        }, async (_request, reply) => {
          reply.header('Cache-Control', 'no-store');
          return reply.code(404).send({ error: 'Routine not found' });
        });
      }
    },
  };
}
