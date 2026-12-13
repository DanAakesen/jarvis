import { describe, expect, it, vi } from 'vitest';
import { createMemoryProfileReflectionCursorStore } from '../../database/profile-reflection-store.js';
import type { MemoryStore } from '../../database/memory-store.js';
import { createFoundryJsonCompletion } from '../../core/approval-interpreter-foundry.js';
import { createProfileReflectionJob, reflectionResponseSchema } from './reflection.js';

const messages = [
  { id: '3', text: 'I started running at the lake before work.', at: new Date('2026-12-05T07:00:00Z') },
  { id: '4', text: 'I have kept the routine for a month.', at: new Date('2026-12-06T07:00:00Z') },
];

describe('daily PI profile reflection', () => {
  it('requests a strict reflection schema and accepts a tool-free response with an empty tool list', async () => {
    const content = JSON.stringify({ aboutMe: null, memories: [], vaultMap: null });
    const complete = createFoundryJsonCompletion({
      endpoint: new URL('https://fixture.invalid/openai/v1/chat/completions'), scope: 'fixture',
      getToken: async () => 'fixture', recordUsage: async () => {},
      selectModel: async () => ({ model: 'fixture', reasoningEffort: 'low', maxCompletionTokens: 3072 }),
      responseSchema: reflectionResponseSchema,
      fetcher: async (_url, init) => {
        expect(JSON.parse(String(init?.body)).response_format).toEqual({
          type: 'json_schema', json_schema: { ...reflectionResponseSchema, strict: true },
        });
        return Response.json({ choices: [{ finish_reason: 'stop', message: { content, tool_calls: [] } }],
          usage: { prompt_tokens: 10, completion_tokens: 5 } });
      },
    });
    await expect(complete({ system: 'Return JSON.', user: 'Review.' }, new AbortController().signal)).resolves.toBe(content);
  });

  it('uses only new Dan messages, preserves every About me source and stores archive facts with provenance', async () => {
    let profile = 'Dan lives in Copenhagen.';
    const writes: Array<{ content: string; sourceMessageIds: readonly string[] }> = [];
    const saved: unknown[] = [];
    const stages: string[] = [];
    const changes: string[] = [];
    const cursor = createMemoryProfileReflectionCursorStore('2');
    const generate = vi.fn(async (prompt: string) => {
      expect(prompt).toContain('Current About me (data):');
      expect(prompt).toContain('"id":"3"');
      expect(prompt).toContain('"id":"4"');
      expect(prompt).not.toContain('Calendar');
      return JSON.stringify({
        aboutMe: { content: 'Dan lives in Copenhagen and usually runs before work.', sourceMessageIds: ['3', '4'] },
        memories: [{ category: 'Exercise & routines', key: 'LAKE-Running', content: 'Dan runs at the lake before work.', sourceMessageId: '3' }],
      });
    });
    const job = createProfileReflectionJob({
      captureSettings: async () => ({ automaticCapture: true }),
      onStage: stage => stages.push(stage),
      onChange: change => changes.push(change),
      messages: { async readAfter(after, limit) { return messages.filter(row => BigInt(row.id) > BigInt(after)).slice(0, limit); } },
      cursor,
      profile: {
        async read() { return profile; },
        async write(content, sourceMessageIds) { profile = content; writes.push({ content, sourceMessageIds }); },
      },
      memory: {
        supportsVectorSearch: () => false,
        async save(input) { saved.push(input); return { memory: {} as never, created: true, changed: true }; },
      } as Pick<MemoryStore, 'supportsVectorSearch' | 'save'>,
      embeddingModel: 'fake', generate, now: () => new Date('2026-12-06T21:00:00Z'),
    });
    await expect(job.run(new AbortController().signal)).resolves.toMatchObject({
      outcome: 'completed', messages: 2, profileChanged: true, memoriesSaved: 1, cursorMessageId: '4',
    });
    expect(writes).toEqual([{ content: 'Dan lives in Copenhagen and usually runs before work.', sourceMessageIds: ['3', '4'] }]);
    expect(saved[0]).toMatchObject({ category: 'Exercise & routines', key: 'lake-running', source: { kind: 'conversation', messageId: '3' } });
    expect(await cursor.read()).toBe('4');
    expect(await cursor.lastReview()).toMatchObject({ messages: 2, profileChanged: true, memoriesSaved: 1 });
    expect(generate).toHaveBeenCalledOnce();
    expect(changes).toEqual(['profile', 'memory']);
    expect(stages).toEqual(['read_inputs', 'model_request', 'validate_proposal', 'write_profile', 'save_memory', 'advance_cursor']);
  });

  it('does not call the model or move the cursor when no new owner messages exist', async () => {
    const generate = vi.fn(async () => '{}');
    const cursor = createMemoryProfileReflectionCursorStore('4');
    const job = createProfileReflectionJob({
      captureSettings: async () => ({ automaticCapture: true }),
      messages: { async readAfter() { return []; } }, cursor,
      profile: { async read() { return ''; }, async write() {} },
      memory: { supportsVectorSearch: () => false, async save() { throw new Error('unexpected'); } },
      embeddingModel: 'fake', generate, now: () => new Date('2026-12-06T21:00:00Z'),
    });
    await expect(job.run(new AbortController().signal)).resolves.toMatchObject({ outcome: 'idle', messages: 0 });
    expect(generate).not.toHaveBeenCalled();
    expect(await cursor.read()).toBe('4');
  });

  it.each([false, true])('honors the capture switch at write time (enabled at start: %s)', async (enabledAtStart) => {
    let enabled = enabledAtStart;
    const save = vi.fn(async () => { throw new Error('unexpected memory write'); });
    const embed = vi.fn(async () => [0]);
    const job = createProfileReflectionJob({
      captureSettings: async () => ({ automaticCapture: enabled }),
      messages: { readAfter: async () => messages },
      cursor: createMemoryProfileReflectionCursorStore('2'),
      profile: { read: async () => '', write: async () => {} },
      memory: { supportsVectorSearch: () => true, save },
      embedder: { model: 'fixture', embed }, embeddingModel: 'fixture',
      generate: async prompt => {
        if (!enabledAtStart) expect(prompt).toContain('capture is off');
        enabled = false;
        return JSON.stringify({ memories: [{ category: 'Exercise', key: 'activity', content: 'Runs before work.', sourceMessageId: '3' }] });
      },
      now: () => new Date('2026-12-06T21:00:00Z'),
    });
    await expect(job.run(new AbortController().signal)).resolves.toMatchObject({ memoriesSaved: 0, cursorMessageId: '4' });
    expect(save).not.toHaveBeenCalled();
    expect(embed).not.toHaveBeenCalled();
  });

  it('curates and indexes the fixed Vault map in the same budgeted reflection completion', async () => {
    const cursor = createMemoryProfileReflectionCursorStore('2');
    const currentManaged = `Previous map ${'x'.repeat(5_000)}`;
    const currentNote = `# Vault map\n\n## Curated map\n\n<!-- jarvis-managed-vault-map:start -->\n<!-- source-index-sha256:${'c'.repeat(64)} -->\n${currentManaged}\n<!-- jarvis-managed-vault-map:end -->\n`;
    const update = vi.fn(async (_expected: string, _expectedExists: boolean, _sourceHash: string, next: string) => ({
      changed: true,
      content: `# Vault map\n\n## Curated map\n\n<!-- jarvis-managed-vault-map:start -->\n<!-- source-index-sha256:${'a'.repeat(64)} -->\n${next}\n<!-- jarvis-managed-vault-map:end -->\n`,
    }));
    const indexWritten = vi.fn(async () => {});
    const generate = vi.fn(async (prompt: string) => {
      expect(prompt).toContain('Projects/Jarvis.md');
      expect(prompt).toContain('Current managed Vault map');
      expect(prompt).not.toContain('x'.repeat(3_000));
      return JSON.stringify({
        aboutMe: null,
        memories: [],
        vaultMap: [0, 0, 999],
      });
    });
    const job = createProfileReflectionJob({
      captureSettings: async () => ({ automaticCapture: true }),
      messages: { async readAfter() { return [messages[0]!]; } }, cursor,
      profile: { async read() { return 'Dan builds Jarvis.'; }, async write() {} },
      memory: { supportsVectorSearch: () => false, async save() { throw new Error('unexpected'); } },
      vaultMap: {
        async readSources() { return [{ path: 'Projects/Jarvis.md', blobSha: 'b', title: 'Jarvis', updatedAt: new Date('2026-12-06T12:00:00Z') }]; },
        async readCurrent() { return currentNote; }, update, indexWritten,
      },
      embeddingModel: 'fake', generate, now: () => new Date('2026-12-06T21:00:00Z'),
    });
    await expect(job.run(new AbortController().signal)).resolves.toMatchObject({ outcome: 'completed', profileChanged: false });
    expect(generate).toHaveBeenCalledOnce();
    expect(update).toHaveBeenCalledOnce();
    expect(update.mock.calls[0]![0]).toBe(currentManaged);
    expect(update.mock.calls[0]![1]).toBe(true);
    expect(update.mock.calls[0]![2]).toMatch(/^[a-f0-9]{64}$/u);
    expect(update.mock.calls[0]![3]).toBe('- [Jarvis](../../Projects/Jarvis.md)');
    expect(indexWritten).toHaveBeenCalledOnce();
    expect(await cursor.read()).toBe('3');
  });

  it('stores a consented, source-cited private fact only in the runtime store', async () => {
    const fact = 'My medical exercise plan includes pool sessions on Tuesdays.';
    const save = vi.fn(async () => ({ changed: true, created: true, memory: {} as never }));
    const update = vi.fn(async () => ({ changed: true, content: 'unexpected' }));
    const job = createProfileReflectionJob({
      captureSettings: async () => ({ automaticCapture: true, captureHealthAndFinance: true }),
      messages: { readAfter: async () => [{ id: '18', text: fact, at: new Date('2026-01-03T00:00:00Z') }] },
      cursor: createMemoryProfileReflectionCursorStore('17'),
      profile: { read: async () => '', write: async () => {} },
      memory: { supportsVectorSearch: () => false, save }, embeddingModel: 'fixture',
      vaultMap: {
        readSources: async () => [{ path: 'Projects/Demo.md', blobSha: 'b', title: 'Demo', updatedAt: new Date() }],
        readCurrent: async () => null, update, indexWritten: async () => {},
      },
      generate: async () => JSON.stringify({
        memories: [{ category: 'exercise', key: 'pool', content: fact, sourceMessageId: '18' }], vaultMap: [0],
      }),
      now: () => new Date('2026-01-03T21:00:00Z'),
    });
    await expect(job.run(new AbortController().signal)).resolves.toMatchObject({ memoriesSaved: 1 });
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ content: fact, source: { kind: 'conversation', messageId: '18' } }), expect.any(AbortSignal));
    expect(update).toHaveBeenCalledOnce();
    expect(update.mock.calls[0]?.[3]).toContain('Projects/Demo.md');
    expect(update.mock.calls[0]?.[3]).not.toContain(fact);
  });

  it('keeps reflection working when the SQL Vault inventory is unavailable', async () => {
    const cursor = createMemoryProfileReflectionCursorStore('2');
    const update = vi.fn(async () => ({ changed: true, content: 'unexpected' }));
    const generate = vi.fn(async (prompt: string) => {
      expect(prompt).not.toContain('Vault index inventory');
      return JSON.stringify({ aboutMe: null, memories: [] });
    });
    const job = createProfileReflectionJob({
      captureSettings: async () => ({ automaticCapture: true }),
      messages: { async readAfter() { return [messages[0]!]; } }, cursor,
      profile: { async read() { return 'Dan builds Jarvis.'; }, async write() {} },
      memory: { supportsVectorSearch: () => false, async save() { throw new Error('unexpected'); } },
      vaultMap: {
        async readSources() { throw new Error('SQL index unavailable'); },
        async readCurrent() { return null; }, update, indexWritten: async () => {},
      },
      embeddingModel: 'fake', generate, now: () => new Date('2026-12-06T21:00:00Z'),
    });
    await expect(job.run(new AbortController().signal)).resolves.toMatchObject({ outcome: 'completed' });
    expect(generate).toHaveBeenCalledOnce();
    expect(update).not.toHaveBeenCalled();
    expect(await cursor.read()).toBe('3');
  });

  it('keeps reflection prose out of Git while applying valid private profile and memory updates', async () => {
    let profile = 'Dan lives in Copenhagen.';
    const saved: unknown[] = [];
    const update = vi.fn(async () => ({ changed: true, content: 'unexpected' }));
    const cursor = createMemoryProfileReflectionCursorStore('2');
    const job = createProfileReflectionJob({
      captureSettings: async () => ({ automaticCapture: true }),
      messages: { async readAfter() { return [messages[0]!]; } }, cursor,
      profile: { async read() { return profile; }, async write(content) { profile = content; } },
      memory: {
        supportsVectorSearch: () => false,
        async save(input) { saved.push(input); return { memory: {} as never, created: true, changed: true }; },
      } as Pick<MemoryStore, 'supportsVectorSearch' | 'save'>,
      vaultMap: {
        async readSources() { return [{ path: 'Projects/Jarvis.md', blobSha: 'b', title: 'Jarvis', updatedAt: new Date() }]; },
        async readCurrent() { return null; }, update,
        indexWritten: async () => {},
      },
      embeddingModel: 'fake',
      generate: async () => JSON.stringify({
        aboutMe: { content: 'Dan lives in Copenhagen and runs.', sourceMessageIds: ['3'] },
        memories: [{ category: 'Exercise', key: 'running', content: 'Dan started running.', sourceMessageId: '3' }],
        vaultMap: 'Private fixture from a conversation. This text must never enter a Git commit.',
      }),
      now: () => new Date('2026-12-06T21:00:00Z'),
    });
    await expect(job.run(new AbortController().signal)).resolves.toMatchObject({ outcome: 'completed', profileChanged: true, memoriesSaved: 1 });
    expect(profile).toContain('Dan lives in Copenhagen and runs.');
    expect(saved).toHaveLength(1);
    expect(update).not.toHaveBeenCalled();
    expect(await cursor.read()).toBe('3');
  });

  it('keeps the first About me draft pending owner review even when the model proposes text', async () => {
    const write = vi.fn(async () => {});
    const cursor = createMemoryProfileReflectionCursorStore('2');
    const job = createProfileReflectionJob({
      captureSettings: async () => ({ automaticCapture: true }),
      messages: { async readAfter() { return [messages[0]!]; } }, cursor,
      profile: { async read() { return ''; }, write },
      memory: { supportsVectorSearch: () => false, async save() { throw new Error('unexpected'); } },
      embeddingModel: 'fake',
      generate: async () => JSON.stringify({ aboutMe: { content: 'New fact', sourceMessageIds: ['3'] }, memories: [] }),
      now: () => new Date('2026-12-06T20:00:00Z'),
    });
    await expect(job.run(new AbortController().signal)).resolves.toMatchObject({
      outcome: 'completed', profileChanged: false,
    });
    expect(write).not.toHaveBeenCalled();
    expect(await cursor.read()).toBe('3');
  });

  it('rejects a proposal that cites a message outside the fetched Dan-only batch without advancing', async () => {
    const cursor = createMemoryProfileReflectionCursorStore('2');
    const write = vi.fn(async () => {});
    const job = createProfileReflectionJob({
      captureSettings: async () => ({ automaticCapture: true }),
      messages: { async readAfter() { return [messages[0]!]; } }, cursor,
      profile: { async read() { return ''; }, write },
      memory: { supportsVectorSearch: () => false, async save() { throw new Error('unexpected'); } },
      embeddingModel: 'fake',
      generate: async () => JSON.stringify({ aboutMe: { content: 'New fact', sourceMessageIds: ['999'] }, memories: [] }),
      now: () => new Date('2026-12-06T21:00:00Z'),
    });
    await expect(job.run(new AbortController().signal)).rejects.toThrow('reflection_profile_source_invalid');
    expect(write).not.toHaveBeenCalled();
    expect(await cursor.read()).toBe('2');
  });
});
