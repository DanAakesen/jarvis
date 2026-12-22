import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { factoryProjectDefaultsOptions } from '@jarvis/contracts';
import { projectRoutes, type Project, type ProjectStore } from './projects.js';

function createMemoryProjectStore(initial: Project[]): ProjectStore {
  const rows = new Map(initial.map((project) => [project.id, { ...project }]));
  return {
    async list() {
      return [...rows.values()].map((project) => ({ ...project }));
    },
    async create(input) {
      const id = String(rows.size + 1);
      const created: Project = {
        id,
        name: input.name,
        description: input.description ?? null,
        repo: input.repo,
        default_branch: input.default_branch,
        default_agent: input.default_agent,
        policy: input.policy,
        merge_rules: input.merge_rules ?? null,
        sandbox_size: input.sandbox_size,
        tech: input.tech,
        max_parallel_tasks: input.max_parallel_tasks ?? 1,
        active: true,
      };
      rows.set(id, created);
      return { ...created };
    },
    async update(id, patch) {
      const existing = rows.get(id);
      if (!existing) return null;
      const updated: Project = { ...existing, ...patch };
      rows.set(id, updated);
      return { ...updated };
    },
    async archive(id) {
      return rows.delete(id);
    },
  };
}

describe('factory project defaults routes', () => {
  it('exposes validated default options with cost implications and persists project default updates without launching tasks', async () => {
    const store = createMemoryProjectStore([{
      id: '7',
      name: 'jarvis',
      description: 'Personal assistant',
      repo: 'DanAakesen/jarvis',
      default_branch: 'main',
      default_agent: 'codex',
      policy: 'deliver_pr',
      merge_rules: 'Require CI green',
      sandbox_size: '1x2',
      tech: 'node',
      max_parallel_tasks: 2,
      active: true,
    }]);
    const policyChanged = vi.fn(async () => undefined);
    const app = Fastify();
    app.decorate('projectStore', store);
    app.decorate('projectPolicyChanged', policyChanged);
    app.register(projectRoutes, { prefix: '/factory/projects' });
    await app.ready();

    try {
      const options = await app.inject({ method: 'GET', url: '/factory/projects/defaults-options' });
      expect(options.statusCode).toBe(200);
      expect(options.headers['cache-control']).toBe('private, no-store');
      expect(options.json()).toEqual(factoryProjectDefaultsOptions);

      const list = await app.inject({ method: 'GET', url: '/factory/projects' });
      expect(list.statusCode).toBe(200);
      expect(list.headers['cache-control']).toBe('private, no-store');
      expect(list.json()).toHaveLength(1);

      const updated = await app.inject({
        method: 'PATCH',
        url: '/factory/projects/7',
        payload: {
          default_agent: 'copilot',
          policy: 'complete_without_deployment',
          sandbox_size: '2x4',
          max_parallel_tasks: 4,
          merge_rules: null,
        },
      });
      expect(updated.statusCode).toBe(200);
      expect(updated.headers['cache-control']).toBe('private, no-store');
      expect(updated.json()).toMatchObject({
        id: '7',
        default_agent: 'copilot',
        policy: 'complete_without_deployment',
        sandbox_size: '2x4',
        max_parallel_tasks: 4,
        merge_rules: null,
      });
      expect(policyChanged).toHaveBeenCalledWith('7');

      const invalid = await app.inject({
        method: 'PATCH',
        url: '/factory/projects/7',
        payload: { sandbox_size: '8x16' },
      });
      expect(invalid.statusCode).toBe(400);
    } finally {
      await app.close();
    }
  });
});
