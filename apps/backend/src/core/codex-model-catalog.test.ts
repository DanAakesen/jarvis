import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import Fastify from 'fastify';
import { isModelCatalogue, type CodexModelCatalogue } from '@jarvis/contracts';
import { describe, expect, it, vi } from 'vitest';
import { createCodexCatalogueReader, type CodexCatalogueReader } from './codex-model-catalog.js';
import { composeModelCatalogueReader, fallbackModelCatalogue } from './model-catalog.js';
import { buildAgentSettingsPayload, flattenSettings, registerSettingsRoutes, type SettingsStore } from './settings.js';
import { applySettingsPatch, getSettingsTool } from './settings-tools.js';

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
    expect(await missing.read()).toEqual({
      reason: 'Published Codex runner model catalogue has not been published yet.',
      reasonCode: 'not_published',
    });

    const malformed = createCodexCatalogueReader({ blob: blobOf('{not-json') });
    expect((await malformed.read()).codex).toBeUndefined();
    expect((await malformed.read()).reasonCode).toBe('unavailable');

    const invalid = createCodexCatalogueReader({
      blob: blobOf(JSON.stringify({ ...sampleCatalogue, models: [{ id: 'bad model id!', reasoningEfforts: ['high'] }] })),
    });
    expect((await invalid.read()).codex).toBeUndefined();
    expect((await invalid.read()).reasonCode).toBe('invalid');

    const oversized = createCodexCatalogueReader({
      blob: blobOf('x'.repeat(130 * 1024)),
    });
    expect((await oversized.read()).codex).toBeUndefined();

    const unconfigured = createCodexCatalogueReader({});
    expect(await unconfigured.read()).toEqual({
      reason: 'Runner metadata storage is not configured; Codex model discovery is unavailable.',
      reasonCode: 'not_configured',
    });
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

describe('Codex catalogue HTTP contract and ordinary-path isolation', () => {
  const ownerObjectId = '00000000-0000-0000-0000-000000000001';

  function createMemorySettingsStore(initial: Record<string, string> = {}): SettingsStore {
    const data: Record<string, string> = { ...initial };
    return {
      read: async () => ({ ...data }),
      write: async (patch) => {
        for (const [key, value] of Object.entries(flattenSettings(patch))) {
          data[key] = JSON.stringify(value);
        }
      },
    };
  }

  function createSettingsApp(codexModelCatalogue: CodexCatalogueReader | null, initialSettings: Record<string, string> = {}) {
    const app = Fastify();
    const baseRead = vi.fn(async () => fallbackModelCatalogue());
    app.decorate('ownerObjectId', ownerObjectId);
    app.decorate('modelCatalogue', { read: baseRead });
    app.decorate('codexModelCatalogue', codexModelCatalogue);
    app.decorate('settingsStore', createMemorySettingsStore(initialSettings));
    app.decorate('credentialStatusStore', null);
    app.decorate('renewCodexCredential', null);
    app.decorate('projectStore', null);
    app.decorate('jarvisTools', { get: () => undefined, list: () => [] } as never);
    app.decorate('backendLogsConfigured', false);
    app.decorate('nowEventHub', { publish: vi.fn() } as never);
    app.addHook('preHandler', async (req) => {
      req.principal = { objectId: ownerObjectId, name: 'Dan', issuer: 'test', scopes: [] };
    });
    registerSettingsRoutes(app);
    return { app, baseRead };
  }

  it('keeps GET /models strictly legacy (source/deployments/reason only) with or without metadata and ?fresh=1, without reading runner metadata', async () => {
    const codexRead = vi.fn(async () => ({ codex: sampleCatalogue as CodexModelCatalogue }));
    const { app, baseRead } = createSettingsApp({ read: codexRead });
    try {
      for (const url of ['/models', '/models?fresh=1']) {
        const response = await app.inject({ method: 'GET', url });
        expect(response.statusCode).toBe(200);
        const body = response.json() as Record<string, unknown>;
        expect(isModelCatalogue(body)).toBe(true);
        expect(Object.keys(body).every((k) => ['source', 'deployments', 'reason'].includes(k))).toBe(true);
        expect(body).not.toHaveProperty('codex');
        expect(body).not.toHaveProperty('codexReason');
      }
      expect(baseRead).toHaveBeenNthCalledWith(1);
      expect(baseRead).toHaveBeenNthCalledWith(2, { fresh: true });
      // Ordinary /models requests never trigger runner metadata blob reads.
      expect(codexRead).not.toHaveBeenCalled();

      // GET /settings exposes additive Codex options and forwards ?fresh=1.
      const settingsRes = await app.inject({ method: 'GET', url: '/settings?fresh=1' });
      expect(settingsRes.statusCode).toBe(200);
      expect(codexRead).toHaveBeenCalledTimes(1);
      expect(codexRead).toHaveBeenCalledWith({ fresh: true });
      const settingsBody = settingsRes.json() as {
        options: { codexModels: string[]; roles: { codex: { models: string[] } } };
      };
      expect(settingsBody.options.codexModels).toEqual(['gpt-6.2-sol', 'gpt-6.3-astra', 'gpt-9-future']);
      expect(settingsBody.options.roles.codex.models).toEqual(['gpt-6.2-sol', 'gpt-6.3-astra', 'gpt-9-future']);
    } finally {
      await app.close();
    }
  });

  it('never reads runner metadata on ordinary Chat/PI agent settings or non-Codex settings tool paths', async () => {
    const codexRead = vi.fn(async () => ({ codex: sampleCatalogue as CodexModelCatalogue }));
    const { app } = createSettingsApp(
      { read: codexRead },
      { 'roles.codex.model': '"gpt-6.3-astra"', 'roles.codex.reasoning_effort': '"xhigh"' },
    );
    try {
      const agentSettings = await buildAgentSettingsPayload(app);
      expect(agentSettings.roles.codex).toEqual({ model: 'gpt-6.3-astra', reasoningEffort: 'xhigh' });
      expect(codexRead).not.toHaveBeenCalled();

      const fakeRequest = { server: app, jarvisPi: 'turn' } as never;
      const calendarSettings = await getSettingsTool.execute({ area: 'calendar' }, fakeRequest, new AbortController().signal);
      expect(calendarSettings).toHaveProperty('settings.calendar');
      expect(codexRead).not.toHaveBeenCalled();

      const updated = await applySettingsPatch(fakeRequest, { calendar: { eventAlerts: false } }, new AbortController().signal);
      expect(updated.calendar.eventAlerts).toBe(false);
      expect(updated.roles.codex).toEqual({ model: 'gpt-6.3-astra', reasoningEffort: 'xhigh' });
      expect(codexRead).not.toHaveBeenCalled();

      // Reading roles area DOES read runner metadata for Codex choices and exposes taskOnlyModels.
      const rolesSettings = await getSettingsTool.execute({ area: 'roles' }, fakeRequest, new AbortController().signal);
      expect(rolesSettings).toHaveProperty('options.codexModels', ['gpt-6.2-sol', 'gpt-6.3-astra', 'gpt-9-future']);
      expect(rolesSettings).toHaveProperty('options.taskOnlyModels');
      expect(codexRead).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
    }
  });

  it('does not cache failed or missing runner metadata reads for 5 minutes so recovery is immediate', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'codex-models-recovery-'));
    try {
      const filePath = join(dir, 'codex-models.json');
      let now = 1_000_000;
      const reader = createCodexCatalogueReader({ localFilePath: filePath, now: () => now });

      const missing = await reader.read();
      expect(missing.codex).toBeUndefined();
      expect(missing.reason).toContain('unavailable');

      // Blob appears 1 second later; without negative caching, the very next read recovers immediately.
      now += 1_000;
      await writeFile(filePath, JSON.stringify(sampleCatalogue), 'utf8');
      const recovered = await reader.read();
      expect(recovered.codex?.models.map((m) => m.id)).toEqual(['gpt-6.2-sol', 'gpt-6.3-astra', 'gpt-9-future']);
      expect(recovered.reason).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('tells clients the sandbox Codex catalogue is not published (404) without substituting another blob or model list, and preserves assignments', async () => {
    const download = vi.fn(async () => { throw Object.assign(new Error('not found'), { statusCode: 404 }); });
    const { app } = createSettingsApp(
      createCodexCatalogueReader({ blob: { download } }),
      { 'roles.codex.model': '"gpt-6.3-astra"', 'roles.codex.reasoning_effort': '"xhigh"' },
    );
    try {
      const res = await app.inject({ method: 'GET', url: '/settings' });
      expect(res.statusCode).toBe(200);
      const body = res.json() as {
        settings: { roles: { codex: unknown } };
        options: { codexSource?: unknown; codexModels: string[] };
      };
      expect(body.options.codexSource).toEqual({ status: 'unavailable', reason: 'not_published' });
      expect(body.options.codexModels).toEqual([]);
      expect(body.settings.roles.codex).toEqual({ model: 'gpt-6.3-astra', reasoningEffort: 'xhigh' });
      expect(JSON.stringify(body.options.codexSource)).not.toMatch(/blob|json|sandbox|storage/iu);
    } finally {
      await app.close();
    }

    const available = createSettingsApp(createCodexCatalogueReader({ blob: blobOf(JSON.stringify(sampleCatalogue)) }));
    try {
      const body = (await available.app.inject({ method: 'GET', url: '/settings' })).json() as { options: Record<string, unknown> };
      expect(body.options).not.toHaveProperty('codexSource');
      expect(body.options.codexModels).toEqual(['gpt-6.2-sol', 'gpt-6.3-astra', 'gpt-9-future']);
    } finally {
      await available.app.close();
    }
  });

  it('preserves saved Codex assignment and keeps unrelated settings working when runner metadata read fails', async () => {
    const failingCodexRead = vi.fn(async () => { throw new Error('blob timeout'); });
    const { app } = createSettingsApp(
      { read: failingCodexRead },
      { 'roles.codex.model': '"gpt-6.3-astra"', 'roles.codex.reasoning_effort': '"xhigh"' },
    );
    try {
      const getRes = await app.inject({ method: 'GET', url: '/settings' });
      expect(getRes.statusCode).toBe(200);
      const getBody = getRes.json() as {
        settings: { roles: { codex: { model: string; reasoningEffort: string } }; codex: { model: string; reasoning: string } };
        options: { codexModels: string[]; roles: { codex: { models: string[] } } };
      };
      expect(getBody.settings.roles.codex).toEqual({ model: 'gpt-6.3-astra', reasoningEffort: 'xhigh' });
      expect(getBody.settings.codex).toEqual({ model: 'gpt-6.3-astra', reasoning: 'xhigh' });
      expect(getBody.options.codexModels).toEqual([]);
      expect(getBody.options.roles.codex.models).toEqual([]);

      // Unrelated PATCH succeeds and preserves saved Codex assignment.
      const unrelatedPatch = await app.inject({
        method: 'PATCH',
        url: '/settings',
        payload: { settings: { calendar: { eventAlerts: false } } },
      });
      expect(unrelatedPatch.statusCode).toBe(200);
      const patchedBody = unrelatedPatch.json() as {
        settings: { calendar: { eventAlerts: boolean }; roles: { codex: { model: string; reasoningEffort: string } } };
      };
      expect(patchedBody.settings.calendar.eventAlerts).toBe(false);
      expect(patchedBody.settings.roles.codex).toEqual({ model: 'gpt-6.3-astra', reasoningEffort: 'xhigh' });

      // Attempting to change Codex role while runner metadata is unavailable fails closed without losing saved role.
      const codexPatch = await app.inject({
        method: 'PATCH',
        url: '/settings',
        payload: { settings: { roles: { codex: { model: 'gpt-6.2-sol' } } } },
      });
      expect(codexPatch.statusCode).toBe(400);

      const afterRes = await app.inject({ method: 'GET', url: '/settings' });
      expect(afterRes.statusCode).toBe(200);
      expect((afterRes.json() as { settings: { roles: { codex: unknown } } }).settings.roles.codex)
        .toEqual({ model: 'gpt-6.3-astra', reasoningEffort: 'xhigh' });
    } finally {
      await app.close();
    }
  });
});
