import type { FastifyRequest } from 'fastify';
import { describe, expect, it } from 'vitest';
import { BackgroundJobRegistry, cancelJobTool } from './jobs.js';

async function running(...titles: string[]) {
  const jobs = new BackgroundJobRegistry({ publish: () => {} } as never);
  const cancelled: string[] = [];
  for (const title of titles) await jobs.start('image', title, 1, () => { cancelled.push(title); });
  const request = { server: { backgroundJobs: jobs } } as unknown as FastifyRequest;
  const cancel = (input: object) => cancelJobTool.execute(input, request, new AbortController().signal);
  return { cancelled, cancel };
}

describe('cancel_job by title words (#2913 BA-150)', () => {
  it('never cancels the only job for a title it does not have, and still takes it when nothing is named', async () => {
    const { cancelled, cancel } = await running('Poster');
    for (const query of ['x', 'a', '   ']) {
      await expect(cancel({ query })).rejects.toThrow('No running background job matches that.');
    }
    expect(cancelled).toEqual([]);
    await expect(cancel({})).resolves.toMatchObject({ cancelled: 'Poster' });
  });

  it('matches a one-letter word of a title', async () => {
    const { cancelled, cancel } = await running('Poster about bees', 'Plan B');
    await expect(cancel({ query: 'b' })).resolves.toMatchObject({ cancelled: 'Plan B' });
    expect(cancelled).toEqual(['Plan B']);
  });
});
