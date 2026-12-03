import type { FastifyRequest } from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import type { WorkspaceArtifactStore } from '../database/workspace-artifact-store.js';
import { defaultSettings, flattenSettings, readSettings, validateSettingsPatch, type RoleModelSettings } from './settings.js';
import { FoundryClientError, type InvocationAccepted, type InvocationSnapshot } from '../foundry/client.js';
import { createImageGenerationModule } from './image-generation.js';

const artifactId = '56a2b0bd-af47-46b5-8e15-c6e9a718ae93';
const uploadKey = 'A'.repeat(43);
const job: InvocationAccepted = { invocationId: 'job-1', sessionId: 'session-1', agent: 'codex', status: 'queued' };

function setup(result: InvocationSnapshot['result'], error: string | null = null,
  selectModel: () => Promise<RoleModelSettings> = async () => defaultSettings.roles.image) {
  const runner = {
    startCodexTool: vi.fn(async () => job),
    status: vi.fn(async (): Promise<InvocationSnapshot> => ({
      ...job, status: error ? 'failed' : 'completed', startedAt: 0, finishedAt: 1, events: [], error, result,
    })),
    cancel: vi.fn(),
    deleteSession: vi.fn(),
  };
  const artifacts = { registerUpload: () => ({ artifactId, uploadKey }), releaseUpload: vi.fn(), readUrl: vi.fn() };
  const image = createImageGenerationModule({ runner, artifacts: artifacts as unknown as WorkspaceArtifactStore,
    selectModel, wait: async () => {} }).tools[0]!;
  const request = { agentPrincipal: {}, server: { ownerObjectId: 'owner', workspaceCommands: { isConnected: () => true } },
    log: { warn: vi.fn() } } as unknown as FastifyRequest;
  const generate = () => image.execute({ prompt: 'Draw a lighthouse' }, request, new AbortController().signal);
  return { runner, artifacts, generate };
}

describe('subscription image generation', () => {
  it('reports exhausted subscription usage and starts exactly one job', async () => {
    const { runner, artifacts, generate } = setup(null, 'Codex usage limit reached');
    await expect(generate()).rejects.toThrow(/usage limit/u);
    expect(runner.startCodexTool).toHaveBeenCalledExactlyOnceWith({
      task: 'Draw a lighthouse', model: 'gpt-6-luna', artifactUploadKey: uploadKey,
    }, { signal: expect.any(AbortSignal) });
    expect(runner.deleteSession).toHaveBeenCalledWith(job.sessionId, { signal: expect.any(AbortSignal) });
    expect(artifacts.releaseUpload).toHaveBeenCalledWith(uploadKey);
    expect(artifacts.readUrl).not.toHaveBeenCalled();
  });

  it('passes the configured image role and its reasoning to the subscription runner', async () => {
    const patch = validateSettingsPatch({ roles: { image: { model: 'gpt-6.2-sol', reasoningEffort: 'high' } } });
    expect(patch).not.toBeNull();
    const values = Object.fromEntries(flattenSettings(patch!).map(({ key, value }) => [key, value]));
    const { runner, generate } = setup(null, 'Codex subscription sign-in required',
      async () => (await readSettings({ read: async () => values, write: vi.fn() })).roles.image);
    await expect(generate()).rejects.toThrow('Codex subscription sign-in required');
    expect(runner.startCodexTool).toHaveBeenCalledExactlyOnceWith({
      task: 'Draw a lighthouse', model: 'gpt-6.2-sol', reasoning: 'high', artifactUploadKey: uploadKey,
    }, { signal: expect.any(AbortSignal) });
  });

  it('starts no job when the image role cannot be read', async () => {
    const { runner, generate } = setup(null, null, async () => { throw new Error('store unavailable'); });
    await expect(generate()).rejects.toThrow('Could not read the image prompt model setting');
    expect(runner.startCodexTool).not.toHaveBeenCalled();
  });

  it('rejects a result naming a different artifact', async () => {
    const { artifacts, generate } = setup({ artifact_id: 'other-image', content_type: 'image/png', size_bytes: 110 });
    await expect(generate()).rejects.toThrow(/artifact/u);
    expect(artifacts.readUrl).not.toHaveBeenCalled();
  });

  it.each(['interrupted', 'needs_attention', 'unknown'] as const)('surfaces %s runner outcomes without claiming an image', async status => {
    const { runner, artifacts, generate } = setup(null);
    runner.status.mockResolvedValueOnce({ ...job, status, startedAt: 0, finishedAt: 1, events: [], error: null, result: null });
    await expect(generate()).rejects.toMatchObject({ outcomeUnknown: true });
    expect(runner.startCodexTool).toHaveBeenCalledOnce();
    expect(artifacts.readUrl).not.toHaveBeenCalled();
  });

  it('retries interrupted status reads without starting another image job', async () => {
    const { runner, artifacts, generate } = setup(null);
    runner.status.mockRejectedValue(new FoundryClientError('transport', 'codex-tool-status'));
    await expect(generate()).rejects.toThrow();
    expect(runner.startCodexTool).toHaveBeenCalledOnce();
    expect(runner.status).toHaveBeenCalledTimes(3);
    expect(runner.cancel).toHaveBeenCalledWith(job.invocationId, { signal: expect.any(AbortSignal) });
    expect(runner.deleteSession).toHaveBeenCalledWith(job.sessionId, { signal: expect.any(AbortSignal) });
    expect(artifacts.releaseUpload).toHaveBeenCalledWith(uploadKey);
  });
});
