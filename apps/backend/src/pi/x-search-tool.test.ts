import { describe, expect, it, vi } from 'vitest';
import type { FastifyRequest } from 'fastify';
import type { ProactiveStore } from '../proactive/store.js';
import type { SourceResult } from '../proactive/types.js';
import type { PiTurnGrant, PiTurnRegistry } from './turns.js';
import { createXSearchTool } from './x-search-tool.js';

const now = new Date('2026-12-07T10:00:00Z');
const result: SourceResult = { source: 'x', state: 'ok', reason: null, observedAt: now.toISOString(), facts: [
  { ref: 'x:post:123', kind: 'news', label: 'X post 123', text: 'Public announcement', observedAt: now.toISOString() },
] };

function harness(wake = true, search = vi.fn(async () => result)) {
  const grant = { brain: wake ? { runId: 'run', sent: [], wrote: [], looked: [] } : undefined,
    evidence: [], signal: new AbortController().signal } as unknown as PiTurnGrant;
  const registry = { findBrain: () => grant, resolveActivation: () => grant } as unknown as PiTurnRegistry;
  const settings = { read: async () => ({ paused: false, sources: { x: true } }) } as unknown as ProactiveStore['settings'];
  const tool = createXSearchTool({ registry, settings, now: () => now, search });
  const request = { agentPrincipal: { objectId: 'pi' }, jarvisPi: wake ? 'wake' : 'turn', headers: { 'x-jarvis-brain': 'run' } } as unknown as FastifyRequest;
  return { tool, request, search };
}

describe('background X research budget', () => {
  it('reuses the same page for a normalized identical query and its retry', async () => {
    const h = harness();
    const first = await h.tool.execute({ query: 'Open   Model Releases' }, h.request, new AbortController().signal);
    const retry = await h.tool.execute({ query: ' open model releases ' }, h.request, new AbortController().signal);
    expect(retry).toEqual(first);
    expect(h.search).toHaveBeenCalledTimes(1);
  });

  it('declines a second distinct page before calling the provider', async () => {
    const h = harness();
    await h.tool.execute({ query: 'first public topic' }, h.request, new AbortController().signal);
    await expect(h.tool.execute({ query: 'second public topic' }, h.request, new AbortController().signal))
      .rejects.toThrow('one recent X page');
    expect(h.search).toHaveBeenCalledTimes(1);
  });

  it('shares one in-flight request between concurrent identical calls', async () => {
    let release!: (value: SourceResult) => void;
    const search = vi.fn(() => new Promise<SourceResult>(resolve => { release = resolve; }));
    const h = harness(true, search);
    const signal = new AbortController().signal;
    const first = h.tool.execute({ query: 'same public topic' }, h.request, signal);
    const retry = h.tool.execute({ query: 'same public topic' }, h.request, signal);
    await vi.waitFor(() => expect(search).toHaveBeenCalledTimes(1));
    release(result);
    await expect(Promise.all([first, retry])).resolves.toEqual([{ posts: expect.any(Array) }, { posts: expect.any(Array) }]);
  });

  it('reserves the page slot before concurrent distinct calls can reach the provider', async () => {
    let release!: (value: SourceResult) => void;
    const search = vi.fn(() => new Promise<SourceResult>(resolve => { release = resolve; }));
    const h = harness(true, search);
    const signal = new AbortController().signal;
    const first = h.tool.execute({ query: 'first public topic' }, h.request, signal);
    const second = h.tool.execute({ query: 'second public topic' }, h.request, signal);
    const refused = expect(second).rejects.toThrow('one recent X page');
    await vi.waitFor(() => expect(search).toHaveBeenCalledTimes(1));
    await refused;
    release(result);
    await expect(first).resolves.toMatchObject({ posts: expect.any(Array) });
  });

  it('allows interactive owner research to make distinct searches', async () => {
    const h = harness(false);
    await h.tool.execute({ query: 'first public topic' }, h.request, new AbortController().signal);
    await h.tool.execute({ query: 'second public topic' }, h.request, new AbortController().signal);
    expect(h.search).toHaveBeenCalledTimes(2);
  });
});
