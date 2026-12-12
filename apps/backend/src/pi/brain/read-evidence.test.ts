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
});
