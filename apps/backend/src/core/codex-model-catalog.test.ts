import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { createCodexCatalogueReader } from './codex-model-catalog.js';
import { composeModelCatalogueReader, fallbackModelCatalogue } from './model-catalog.js';

function blobOf(payload: string) {
  return {
    download: vi.fn(async () => ({
      readableStreamBody: Readable.from([Buffer.from(payload, 'utf8')]),
    })),
  };
}

const sampleCatalogue = {
  schemaVersion: 1,
  source: 'runner',
  codexCliVersion: '0.177.3',
  codexAcpVersion: '2.12.1',
  generatedAt: '2026-12-10T10:00:00Z',
  publishedAt: '2026-12-10T10:05:00Z',
  runnerDigest: 'a'.repeat(64),
  models: [
    { id: 'gpt-6.2-sol', name: 'gpt-6.2-sol', reasoningEfforts: ['low', 'medium', 'high', 'xhigh'], defaultReasoningEffort: 'medium' },
    { id: 'gpt-6.3-astra', name: 'gpt-6.3-astra', reasoningEfforts: ['medium', 'high', 'xhigh'], defaultReasoningEffort: 'high' },
    { id: 'gpt-9-future', reasoningEfforts: ['medium', 'ultra'] },
  ],
};

describe('createCodexCatalogueReader', () => {
  it('reads, validates, and caches runner metadata within the TTL and supports fresh bypass and invalidate', async () => {
    let now = 1_000_000;
    const blob = blobOf(JSON.stringify(sampleCatalogue));
    const reader = createCodexCatalogueReader({ blob, now: () => now });

    const first = await reader.read();
    expect(first.codex?.codexCliVersion).toBe('0.177.3');
    expect(first.codex?.models.map((m) => m.id)).toEqual(['gpt-6.2-sol', 'gpt-6.3-astra', 'gpt-9-future']);
    expect(first.reason).toBeUndefined();
    expect(blob.download).toHaveBeenCalledTimes(1);

    // Within 5-minute TTL, uses cache without downloading again.
    now += 60_000;
    const second = await reader.read();
    expect(second.codex?.models).toHaveLength(3);
    expect(blob.download).toHaveBeenCalledTimes(1);

    // fresh: true bypasses the cache.
    await reader.read({ fresh: true });
    expect(blob.download).toHaveBeenCalledTimes(2);

    // invalidate() clears the cache.
    reader.invalidate?.();
    await reader.read();
    expect(blob.download).toHaveBeenCalledTimes(3);

    // After TTL expires, refreshes automatically.
    now += 6 * 60_000;
    await reader.read();
    expect(blob.download).toHaveBeenCalledTimes(4);
  });

  it('fails closed with zero static fallback on missing, malformed, invalid, or oversized blobs', async () => {
    const missing = createCodexCatalogueReader({
      blob: { download: vi.fn(async () => { throw Object.assign(new Error('not found'), { statusCode: 404 }); }) },
    });
    expect(await missing.read()).toEqual({ reason: 'Published Codex runner model catalogue has not been published yet.' });

    const malformed = createCodexCatalogueReader({ blob: blobOf('{not-json') });
    expect((await malformed.read()).codex).toBeUndefined();

    const invalid = createCodexCatalogueReader({
      blob: blobOf(JSON.stringify({ ...sampleCatalogue, models: [{ id: 'bad model id!', reasoningEfforts: ['high'] }] })),
    });
    expect((await invalid.read()).codex).toBeUndefined();

    const oversized = createCodexCatalogueReader({
      blob: blobOf('x'.repeat(130 * 1024)),
    });
    expect((await oversized.read()).codex).toBeUndefined();

    const unconfigured = createCodexCatalogueReader({});
    expect(await unconfigured.read()).toEqual({ reason: 'Runner metadata storage is not configured; Codex model discovery is unavailable.' });
  });

  it('reads a local runner metadata file when configured and composes cleanly onto ARM catalogue', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'jarvis-codex-cat-'));
    try {
      const file = join(dir, 'codex-models.json');
      await writeFile(file, JSON.stringify(sampleCatalogue), 'utf8');
      const codexReader = createCodexCatalogueReader({ localFilePath: file });
      const base = fallbackModelCatalogue();
      const composed = composeModelCatalogueReader({ read: async () => base }, codexReader);
      const result = await composed.read();
      expect(result.deployments).toEqual(base.deployments);
      expect(result.codex?.models.map((m) => m.id)).toEqual(['gpt-6.2-sol', 'gpt-6.3-astra', 'gpt-9-future']);
      expect(result.codexReason).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
