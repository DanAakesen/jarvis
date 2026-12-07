import type { FastifyRequest } from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { createPiAreaTools } from './area-tools.js';

const signal = new AbortController().signal;
const ownerRequest = { principal: { objectId: 'owner' } } as unknown as FastifyRequest;

describe('PI operational note tools', () => {
  it('paginates path listings so later rows remain reachable', async () => {
    const files = Array.from({ length: 120 }, (_, index) => ({
      path: `PI/Log/${String(index).padStart(3, '0')}.md`, sha: 'a'.repeat(40),
    }));
    const area = { list: vi.fn(async () => files), read: vi.fn() };
    const list = createPiAreaTools(area as never, 'owner').find(tool => tool.name === 'pi_notes_list')!;

    const first = await list.execute({ area: 'Log', limit: 50 }, ownerRequest, signal) as Record<string, unknown>;
    const second = await list.execute({ area: 'Log', offset: first.nextOffset, limit: 50 }, ownerRequest, signal) as Record<string, unknown>;
    const third = await list.execute({ area: 'Log', offset: second.nextOffset, limit: 50 }, ownerRequest, signal) as Record<string, unknown>;

    expect(first).toMatchObject({ count: 50, offset: 0, nextOffset: 50, total: 120 });
    expect(second).toMatchObject({ count: 50, offset: 50, nextOffset: 100, total: 120 });
    expect(third).toMatchObject({ count: 20, offset: 100, nextOffset: null, total: 120 });
    expect((third.paths as string[])[0]).toBe('PI/Log/019.md');
  });

  it('reads a large PI record in complete bounded pages', async () => {
    const content = 'x'.repeat(57_000);
    const area = { list: vi.fn(), read: vi.fn(async () => ({ content, sha: 'b'.repeat(40) })) };
    const read = createPiAreaTools(area as never, 'owner').find(tool => tool.name === 'pi_note_read')!;
    const pages: string[] = [];
    let offset = 0;
    let page: Record<string, unknown>;
    do {
      page = await read.execute({ path: 'PI/Log/2026-12-07 run.md', offset, limit: 6_000 }, ownerRequest, signal) as Record<string, unknown>;
      pages.push(page.content as string);
      offset = page.nextOffset as number | null ?? 0;
    } while (page.truncated === true);

    expect(pages.join('')).toBe(content);
    expect(page).toMatchObject({ truncated: false, nextOffset: null, totalCharacters: 57_000 });
    expect(area.read).toHaveBeenCalledTimes(10);
  });

  it('denies other principals and keeps the Vault map on its typed route', async () => {
    const area = { list: vi.fn(async () => []), read: vi.fn(async () => ({ content: 'map', sha: 'c'.repeat(40) })) };
    const tools = createPiAreaTools(area as never, 'owner');
    const list = tools.find(tool => tool.name === 'pi_notes_list')!;
    const read = tools.find(tool => tool.name === 'pi_note_read')!;
    const otherOwner = { principal: { objectId: 'other' } } as unknown as FastifyRequest;

    await expect(list.execute({ area: 'Log' }, otherOwner, signal)).rejects.toThrow('not authorized');
    await expect(read.execute({ path: 'PI/Notes/Vault map.md' }, ownerRequest, signal)).rejects.toThrow('exact PI record path');
    expect(area.list).not.toHaveBeenCalled();
    expect(area.read).not.toHaveBeenCalled();
  });
});
