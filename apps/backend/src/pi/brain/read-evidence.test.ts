import { describe, expect, it } from 'vitest';
import type { PiBrainRun } from '../turns.js';
import { jobFor, jobQueue, reconcileJob } from './job.js';
import { createMemoryEventQueueStore } from '../../proactive/events/event-queue.js';
import { withWakeReadEvidence } from './read-evidence.js';

const run = (): PiBrainRun => ({ runId: '00000000-0000-4000-8000-000000000001', sent: [], wrote: [], looked: [] });
const mailRead = { messages: [{ id: 'm-1', receivedDateTime: '2026-11-16T09:00:00.000Z', body: 'Test body' }] };
const at = (minutes: number) => new Date(Date.UTC(2026, 10, 16, 10, minutes));

describe('citations of records read during a wake', () => {
  it('requires an original on a scheduled look and retires a refused calendar job without losing unknown writes', async () => {
    const brain: PiBrainRun = { ...run(), mailContext: true, incomplete: new Set(['change']) };
    const tool = 'calendar_create_event';
    const args = { mailThreadId: 'original', journey: { there: 'not_needed', back: 'not_needed' } };
    expect(jobFor(brain, tool, {})).toMatch(/mailThreadId/u);
    expect(jobFor(brain, tool, args)).toMatch(/original thread/u);
    withWakeReadEvidence(brain, 'mail_search', { messages: [{ ...mailRead.messages[0], threadId: 'original' }] }, at(0));
    brain.basis!.set('change', brain.basis!.get('thread:original')!);
    brain.evidence!.push({ ...brain.evidence![0]!, origin: 'event', ref: 'change' });
    const job = jobFor(brain, tool, args);
    if (!job || typeof job === 'string') throw new Error('Missing calendar job');
    const queue = createMemoryEventQueueStore();
    const close = await jobQueue(queue, () => at(0))(job);
    await reconcileJob(brain, job, close, 'error', { outcomeUnknown: true });
    expect(await queue.peekDue(at(20), 1)).toHaveLength(1);
    expect(brain.incomplete?.has('change')).toBe(true);
    await reconcileJob(brain, job, close, 'refused', { refused: 'The date changed.' });
    expect(await queue.peekDue(at(20), 1)).toHaveLength(0);
    expect(brain.incomplete?.size).toBe(0);
  });

  it('keeps the tuple of an earlier read of the same record citable after a later read', () => {
    const brain = run();
    const first = withWakeReadEvidence(brain, 'mail_search', mailRead, at(0)) as typeof mailRead & { messages: Array<{ evidence: unknown }> };
    withWakeReadEvidence(brain, 'mail_search', mailRead, at(5));
    expect(brain.evidence).toHaveLength(2);
    expect(brain.evidence).toContainEqual(expect.objectContaining(first.messages[0]!.evidence as object));
  });

  it('does not list a read twice when it repeats the same instants, and bounds the reads kept per record', () => {
    const brain = run();
    withWakeReadEvidence(brain, 'mail_search', mailRead, at(0));
    withWakeReadEvidence(brain, 'mail_search', mailRead, at(0));
    expect(brain.evidence).toHaveLength(1);
    for (const minute of [1, 2, 3, 4, 5]) withWakeReadEvidence(brain, 'mail_search', mailRead, at(minute));
    expect(brain.evidence).toHaveLength(4);
    expect(brain.evidence?.map(entry => entry.verifiedAt)).toEqual([at(2), at(3), at(4), at(5)].map(value => value.toISOString()));
  });

  it('issues todos evidence for vault_search task results and skips redacted or credential-marked tasks (#2584)', () => {
    const brain = run();
    const out = withWakeReadEvidence(brain, 'vault_search', {
      readAt: '2026-11-16T09:58:00.000Z',
      items: [
        { id: 'Personal/Tasks.md:12', path: 'Personal/Tasks.md', line: 12, text: 'Book bicycle brake inspection', version: 'sha-task-1', done: false },
        { id: 'Personal/Tasks.md:13', path: 'Personal/Tasks.md', line: 13, text: '[redacted]', version: 'sha-task-2', done: false },
        { id: 'Personal/Tasks.md:14', path: 'Personal/Tasks.md', line: 14, text: 'API token=ghp_123456789012345678901234567890123456', version: 'sha-task-3', done: false },
      ],
    }, at(0)) as { items: Array<{ evidence?: { source: string; ref: string; label: string } }> };

    expect(out.items[0]?.evidence).toMatchObject({
      source: 'todos',
      label: 'Book bicycle brake inspection',
    });
    expect(out.items[0]?.evidence?.ref).toMatch(/^vault-task:[0-9a-f]{64}$/u);
    expect(out.items[1]?.evidence).toBeUndefined();
    expect(out.items[2]?.evidence).toBeUndefined();
    expect(brain.evidence).toHaveLength(1);
    expect(brain.basis?.get('Personal/Tasks.md:12')).toMatchObject({
      source: 'todos',
      identity: 'Personal/Tasks.md:12',
      version: 'sha-task-1',
    });
  });
});
