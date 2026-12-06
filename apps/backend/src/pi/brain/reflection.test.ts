import { describe, expect, it, vi } from 'vitest';
import { createMemoryProfileReflectionCursorStore } from '../../database/profile-reflection-store.js';
import type { MemoryStore } from '../../database/memory-store.js';
import { createProfileReflectionJob } from './reflection.js';

const messages = [
  { id: '3', text: 'I started running at the lake before work.', at: new Date('2026-12-05T07:00:00Z') },
  { id: '4', text: 'I have kept the routine for a month.', at: new Date('2026-12-06T07:00:00Z') },
];

describe('daily PI profile reflection', () => {
  it('uses only new Dan messages, preserves every About me source and stores archive facts with provenance', async () => {
    let profile = 'Dan lives in Copenhagen.';
    const writes: Array<{ content: string; sourceMessageIds: readonly string[] }> = [];
    const saved: unknown[] = [];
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
  });

  it('does not call the model or move the cursor when no new owner messages exist', async () => {
    const generate = vi.fn(async () => '{}');
    const cursor = createMemoryProfileReflectionCursorStore('4');
    const job = createProfileReflectionJob({
      messages: { async readAfter() { return []; } }, cursor,
      profile: { async read() { return ''; }, async write() {} },
      memory: { supportsVectorSearch: () => false, async save() { throw new Error('unexpected'); } },
      embeddingModel: 'fake', generate, now: () => new Date('2026-12-06T21:00:00Z'),
    });
    await expect(job.run(new AbortController().signal)).resolves.toMatchObject({ outcome: 'idle', messages: 0 });
    expect(generate).not.toHaveBeenCalled();
    expect(await cursor.read()).toBe('4');
  });

  it('keeps the first About me draft pending owner review even when the model proposes text', async () => {
    const write = vi.fn(async () => {});
    const cursor = createMemoryProfileReflectionCursorStore('2');
    const job = createProfileReflectionJob({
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
