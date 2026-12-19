import { defaultTiboResetWatch, type XWatch } from '@jarvis/contracts';
import type { FastifyRequest } from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { xWatchlistStoreKey, XWatchlistConflict, type SettingsStore } from '../core/settings.js';
import { proactiveXWatchTool } from './x-watch-tool.js';

const existing: XWatch = { ...defaultTiboResetWatch };

function fixture() {
  let watches = [existing];
  const read = vi.fn(async () => ({ [xWatchlistStoreKey]: JSON.stringify(watches) }));
  const write = vi.fn<SettingsStore['write']>(async (patch, _, snapshot) => {
    if (JSON.stringify(snapshot) !== JSON.stringify(watches)) throw new XWatchlistConflict();
    watches = patch.xWatchlist?.watches ?? watches;
  });
  const request = {
    jarvisPi: 'turn', agentPrincipal: {},
    server: { settingsStore: { read, write }, nowEventHub: { publish: vi.fn() } },
  } as unknown as FastifyRequest;
  const call = (input: unknown) => proactiveXWatchTool.execute(input, request, new AbortController().signal);
  return { request, read, write, call, setWatches: (entries: XWatch[]) => { watches = entries; } };
}

describe('proactive_x_watch', () => {
  it('appends a normalized person once and preserves the original list and delivery', async () => {
    const { call, write } = fixture();
    const input = { operation: 'add', kind: 'person', handle: '@Example', interest: ' New  battery recalls ' };
    const watch = expect.objectContaining({ handle: 'example', interest: 'New battery recalls', delivery: 'inbox', enabled: true });
    await expect(call(input)).resolves.toEqual({ status: 'saved', watch });
    await expect(call({ ...input, delivery: 'push' })).resolves.toEqual({ status: 'already_exists', watch });
    expect(write).toHaveBeenCalledOnce();
    await expect(call({ operation: 'list' })).resolves.toEqual({ watches: [existing, watch] });
  });

  it('keeps ranked rows across the PI add and the next settings read', async () => {
    const { call, setWatches } = fixture();
    const ranked = { ...existing, priority: 'normal' };
    setWatches([ranked]);
    await call({ operation: 'add', kind: 'topic', interest: 'Station repairs' });
    expect(await call({ operation: 'list' })).toMatchObject({ watches: [ranked, { priority: 'normal' }] });
  });

  it('rebases an add over an edit from another device', async () => {
    const { call, write, setWatches } = fixture();
    const edited = { ...existing, enabled: false };
    write.mockImplementationOnce(async () => {
      setWatches([edited]);
      throw new XWatchlistConflict();
    });
    await expect(call({ operation: 'add', kind: 'topic', interest: 'Vejle road closures', delivery: 'push' }))
      .resolves.toMatchObject({ status: 'saved', watch: { handle: null, delivery: 'push' } });
    expect(write.mock.calls[1]?.[2]).toEqual([edited]);
    await expect(call({ operation: 'list' })).resolves.toMatchObject({ watches: [edited, { interest: 'Vejle road closures' }] });
  });

  it('requires a handle and specific interest for a person and refuses background writes', async () => {
    const { request, call, write } = fixture();
    await expect(call({ operation: 'add', kind: 'person', interest: 'Battery recalls' })).rejects.toThrow('X handle');
    await expect(call({ operation: 'add', kind: 'person', handle: 'example', interest: 'All updates' })).rejects.toThrow('specific subject');
    request.jarvisPi = 'wake';
    await expect(call({ operation: 'list' })).resolves.toMatchObject({ watches: [existing] });
    await expect(call({ operation: 'add', kind: 'topic', interest: 'Battery recalls' })).rejects.toThrow('Chat or Voice');
    expect(write).not.toHaveBeenCalled();
  });
});
