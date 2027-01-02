import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import {
  backgroundJobKinds,
  isBackgroundJob,
  isBackgroundJobDetails,
  type BackgroundJob,
  type BackgroundJobDetails,
  type BackgroundJobKind,
  type BackgroundJobResultDelivery,
  type BackgroundJobStep,
} from '@jarvis/contracts';
import type { JarvisActivityHub } from './activity.js';
import { ToolRefusal, type JarvisTool } from './tool-registry.js';
import { jobReadout, jobsReadout } from './job-readout.js';
import type {
  BackgroundJobStore,
  BackgroundJobDismissalResult,
  StoredBackgroundJobDetails,
} from '../database/background-job-store.js';

const retentionMs = 30 * 24 * 60 * 60_000;
const jobIdPattern = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/u;

function bounded(text: string, maximum: number): string {
  const clean = Array.from(text.trim()).filter((character) => {
    const code = character.charCodeAt(0);
    return code >= 32 && code !== 127;
  }).join('');
  return clean.length > maximum ? `${clean.slice(0, maximum - 1).trimEnd()}\u2026` : clean;
}

export function workspaceResultDelivery(error: unknown): BackgroundJobResultDelivery {
  if (error instanceof ToolRefusal) {
    return /^No .+ workspace is connected\./u.test(error.message) ? 'pending' : 'failed';
  }
  if (error instanceof Error && /may already have been applied|did not acknowledge the command/u.test(error.message)) {
    return 'unknown';
  }
  return 'failed';
}

export interface BackgroundJobHandle {
  readonly jobId: string;
  progress(step: number, detail?: string): Promise<void>;
  done(
    viewId: string,
    detail?: string,
    result?: { resultId: string; resultDelivery: BackgroundJobResultDelivery },
  ): Promise<void>;
  setResultDelivery(resultDelivery: BackgroundJobResultDelivery): Promise<void>;
  fail(detail: string): Promise<void>;
  cancelled(detail: string): Promise<void>;
}

interface TrackedJob {
  job: BackgroundJob;
  steps: BackgroundJobStep[];
  cancel?: () => void;
  finishedAt?: number;
  pending: Promise<void>;
}

/** Tracks local cancellation while SQL owns the durable job state and history. */
export class BackgroundJobRegistry {
  private readonly jobs = new Map<string, TrackedJob>();
  /** How many times Dan's "Stop" has run, so a job still being saved then is ended when it appears. */
  private stops = 0;

  constructor(
    private readonly hub: JarvisActivityHub,
    private readonly now: () => number = Date.now,
    private readonly store?: BackgroundJobStore,
  ) {}

  async initialize(): Promise<void> {
    for (const job of await this.store?.reconcileInterrupted() ?? []) this.publish(job);
  }

  async start(
    kind: BackgroundJobKind,
    title: string,
    steps: number,
    cancel?: () => void,
    detail?: string,
  ): Promise<BackgroundJobHandle> {
    if (!backgroundJobKinds.includes(kind)) throw new TypeError('Invalid background job kind');
    const at = new Date(this.now()).toISOString();
    const jobId = randomUUID();
    const job: BackgroundJob = {
      jobId,
      kind,
      title: bounded(title, 80) || 'Background task',
      status: 'running',
      step: 0,
      steps: Math.min(Math.max(Math.trunc(steps), 1), 20),
      ...(detail ? { detail: bounded(detail, 120) } : {}),
      startedAt: at,
      updatedAt: at,
    };
    const stops = this.stops;
    await this.store?.create(job);
    const initialStep: BackgroundJobStep = {
      status: job.status,
      step: job.step,
      ...(job.detail ? { detail: job.detail } : {}),
      updatedAt: job.updatedAt,
    };
    const tracked: TrackedJob = {
      job,
      steps: [initialStep],
      ...(cancel ? { cancel } : {}),
      pending: Promise.resolve(),
    };
    this.jobs.set(jobId, tracked);
    this.publish(tracked.job);
    // A Stop while this job was being saved ends it before it starts its work.
    if (stops !== this.stops && cancel) await this.abort(tracked);
    return this.handle(tracked);
  }

  async details(jobId: string): Promise<StoredBackgroundJobDetails | null> {
    if (!jobIdPattern.test(jobId)) return null;
    const stored = await this.store?.get(jobId);
    if (stored) {
      if (!isBackgroundJobDetails(stored.details)) throw new Error('Stored background job details are invalid');
      return stored;
    }
    const tracked = this.jobs.get(jobId.toLowerCase());
    if (!tracked) return null;
    const details: BackgroundJobDetails = {
      job: tracked.job,
      steps: tracked.steps.slice(-100),
      ...(tracked.job.status === 'failed' && tracked.job.detail ? { error: tracked.job.detail } : {}),
      ...(tracked.job.viewId ? { resultWindow: tracked.job.viewId } : {}),
      retryable: false,
    };
    if (!isBackgroundJobDetails(details)) throw new Error('Background job details are invalid');
    return { details };
  }

  private handle(tracked: TrackedJob): BackgroundJobHandle {
    return {
      jobId: tracked.job.jobId,
      progress: async (step, stepDetail) => {
        await this.update(tracked, {
          step: Math.min(Math.max(Math.trunc(step), 0), tracked.job.steps),
          ...(stepDetail ? { detail: stepDetail } : {}),
        });
      },
      done: async (viewId, doneDetail, result) => {
        await this.update(tracked, {
          status: 'done',
          step: tracked.job.steps,
          viewId,
          ...(doneDetail ? { detail: doneDetail } : {}),
          ...(result ? { ...result } : {}),
        });
      },
      setResultDelivery: async (resultDelivery) => {
        await this.updateResultDelivery(tracked, resultDelivery);
      },
      fail: async (failDetail) => { await this.update(tracked, { status: 'failed', detail: failDetail }); },
      cancelled: async (detail) => { await this.update(tracked, { status: 'cancelled', detail }); },
    };
  }

  private updateResultDelivery(
    tracked: TrackedJob,
    resultDelivery: BackgroundJobResultDelivery,
  ): Promise<boolean> {
    let changed = false;
    const operation = tracked.pending.then(async () => {
      if (tracked.job.status !== 'done' || !tracked.job.resultId ||
          tracked.job.resultDelivery === resultDelivery ||
          tracked.job.resultDelivery === 'delivered' && resultDelivery !== 'delivered') return;
      const next: BackgroundJob = {
        ...tracked.job,
        resultDelivery,
        updatedAt: new Date(this.now()).toISOString(),
      };
      const job = this.store ? await this.store.updateResultDelivery(next.jobId, resultDelivery) : next;
      if (!job) return;
      tracked.job = job;
      changed = true;
      this.publish(job);
    });
    tracked.pending = operation.catch(() => {});
    return operation.then(() => changed);
  }

  async recentFailures(from: Date, to: Date, signal: AbortSignal): Promise<{ count: number } | undefined> {
    if (this.store) return this.store.recentFailures?.(from, to, signal);
    signal.throwIfAborted();
    this.prune();
    let count = 0;
    for (const tracked of this.jobs.values()) {
      const at = Date.parse(tracked.job.updatedAt);
      if (tracked.job.status !== 'failed' || at < from.getTime() || at > to.getTime()) continue;
      count = Math.min(1_000, count + 1);
    }
    return { count };
  }

  async list(): Promise<BackgroundJob[]> {
    this.prune();
    const jobs = await this.store?.list() ?? [...this.jobs.values()].map(({ job }) => job)
      .sort((left, right) => right.startedAt.localeCompare(left.startedAt));
    for (const job of jobs) {
      const tracked = this.jobs.get(job.jobId);
      if (tracked && Date.parse(job.updatedAt) >= Date.parse(tracked.job.updatedAt)) tracked.job = job;
    }
    return jobs;
  }

  async visibleSnapshot(ownerObjectId: string): Promise<{ jobs: BackgroundJob[]; dismissedJobIds: string[] }> {
    const jobs = this.store?.listVisible ? await this.store.listVisible(ownerObjectId) : await this.list();
    const dismissedJobIds = await this.store?.listDismissed?.(ownerObjectId) ?? [];
    const dismissed = new Set(dismissedJobIds);
    const visible = jobs.filter((job) => !dismissed.has(job.jobId))
      .sort((left, right) => Number(right.status === 'running') - Number(left.status === 'running'));
    return { jobs: visible.slice(0, 1_000), dismissedJobIds: dismissedJobIds.slice(0, 1_000) };
  }

  async listVisible(ownerObjectId: string): Promise<BackgroundJob[]> {
    return (await this.visibleSnapshot(ownerObjectId)).jobs;
  }

  async dismiss(ownerObjectId: string, jobIds?: readonly string[], skipRunning = false): Promise<BackgroundJobDismissalResult> {
    if (!this.store?.dismiss || !this.store.listDismissed) {
      throw new Error('Background job dismissal persistence is unavailable');
    }
    return this.store.dismiss(ownerObjectId, jobIds, skipRunning);
  }

  async cancel(jobId: string): Promise<'cancelled' | 'not-found' | 'finished' | 'not-cancellable'> {
    const job = (await this.list()).find((candidate) => candidate.jobId === jobId);
    if (!job) return 'not-found';
    if (job.status !== 'running') return 'finished';
    const tracked = this.jobs.get(jobId);
    if (!tracked?.cancel) return 'not-cancellable';
    const changed = await this.update(tracked, { status: 'cancelled' });
    if (!changed) return 'finished';
    tracked.cancel();
    return 'cancelled';
  }

  /**
   * Cancels the jobs running in this process now (Dan's "Stop", #2762), and any still being saved, never one started later.
   * Returns the running ones it could not confirm: not cancellable, or their cancellation not recorded.
   */
  async cancelRunning(): Promise<{ stopped: number; unconfirmed: BackgroundJob[] }> {
    this.stops += 1;
    const running = [...this.jobs.values()].filter(tracked => tracked.job.status === 'running');
    let stopped = 0;
    const unconfirmed: BackgroundJob[] = [];
    await Promise.all(running.map(async tracked => {
      if (!tracked.cancel) unconfirmed.push(tracked.job);
      else {
        try { if (await this.abort(tracked)) stopped += 1; } catch { unconfirmed.push(tracked.job); }
      }
    }));
    return { stopped, unconfirmed };
  }

  // The work is aborted before the record is written, so a failed write cannot leave it running.
  private abort(tracked: TrackedJob): Promise<boolean> {
    const recorded = this.update(tracked, { status: 'cancelled' });
    tracked.cancel!();
    return recorded;
  }

  async setResultDelivery(jobId: string, resultDelivery: BackgroundJobResultDelivery): Promise<void> {
    const normalizedId = jobId.toLowerCase();
    if (!jobIdPattern.test(normalizedId)) return;
    const tracked = this.jobs.get(normalizedId);
    if (tracked) {
      await this.updateResultDelivery(tracked, resultDelivery);
      return;
    }
    if (!this.store) return;
    const stored = await this.store.get(normalizedId);
    if (stored?.details.job.status !== 'done' || !stored.details.job.resultId) return;
    const updated = await this.store.updateResultDelivery(normalizedId, resultDelivery);
    if (updated) this.publish(updated);
  }

  private update(tracked: TrackedJob, change: Partial<BackgroundJob>): Promise<boolean> {
    let changed = false;
    const operation = tracked.pending.then(async () => {
      if (tracked.job.status !== 'running') return;
      const { detail: nextDetail, ...rest } = change;
      const next: BackgroundJob = { ...tracked.job, ...rest, updatedAt: new Date(this.now()).toISOString() };
      if (nextDetail === undefined) delete next.detail;
      else next.detail = bounded(nextDetail, 120);
      const job = await this.store?.update(next) ?? (this.store ? null : next);
      if (!job) return;
      tracked.job = job;
      const historyStep: BackgroundJobStep = {
        status: job.status,
        step: job.step,
        ...(job.detail ? { detail: job.detail } : {}),
        ...(job.viewId ? { viewId: job.viewId } : {}),
        updatedAt: job.updatedAt,
      };
      tracked.steps = [...tracked.steps, historyStep].slice(-100);
      if (job.status !== 'running') tracked.finishedAt = this.now();
      changed = true;
      this.publish(job);
    });
    tracked.pending = operation.catch(() => {});
    return operation.then(() => changed);
  }

  private publish(job: BackgroundJob): void {
    if (isBackgroundJob(job)) this.hub.publish({ type: 'job', job });
  }

  private prune(): void {
    const cutoff = this.now() - retentionMs;
    for (const [jobId, tracked] of this.jobs) {
      if (tracked.finishedAt !== undefined && tracked.finishedAt < cutoff) this.jobs.delete(jobId);
    }
  }
}

const jobIdSchema = { type: 'string', pattern: jobIdPattern.source };

export function registerJobRoutes(app: FastifyInstance): void {
  const isOwner = (objectId: string | undefined) =>
    objectId !== undefined && objectId.toLowerCase() === app.ownerObjectId.toLowerCase();

  app.get('/jobs', async (request, reply) => {
    if (!isOwner(request.principal?.objectId)) return reply.code(403).send({ error: 'Forbidden' });
    reply.header('Cache-Control', 'no-store');
    try {
      return await app.backgroundJobs.visibleSnapshot(app.ownerObjectId);
    } catch {
      request.log.error('Background job visibility read failed');
      return reply.code(503).send({ error: 'Background job persistence is unavailable' });
    }
  });

  const dismiss = async (jobIds?: readonly string[], skipRunning = false) =>
    app.backgroundJobs.dismiss(app.ownerObjectId, jobIds, skipRunning);
  const unavailable = { error: 'Background job dismissal persistence is unavailable' };

  app.post<{ Params: { jobId: string } }>('/jobs/:jobId/dismiss', {
    schema: { params: { type: 'object', properties: { jobId: jobIdSchema }, required: ['jobId'] } },
  }, async (request, reply) => {
    if (!isOwner(request.principal?.objectId)) return reply.code(403).send({ error: 'Forbidden' });
    reply.header('Cache-Control', 'no-store');
    try {
      const result = await dismiss([request.params.jobId.toLowerCase()]);
      if (result.runningJobIds.length > 0) return reply.code(409).send({ error: 'Running jobs cannot be dismissed' });
      if (result.dismissedJobIds.length === 0) return reply.code(404).send({ error: 'Job not found' });
      return { dismissedJobIds: result.dismissedJobIds.slice(0, 1_000) };
    } catch {
      request.log.error('Background job dismissal failed');
      return reply.code(503).send(unavailable);
    }
  });

  app.post('/jobs/dismiss-finished', async (request, reply) => {
    if (!isOwner(request.principal?.objectId)) return reply.code(403).send({ error: 'Forbidden' });
    reply.header('Cache-Control', 'no-store');
    try {
      return { dismissedJobIds: (await dismiss()).dismissedJobIds.slice(0, 1_000) };
    } catch {
      request.log.error('Background job dismissal failed');
      return reply.code(503).send(unavailable);
    }
  });

  app.post<{ Body: { jobIds: string[] } }>('/jobs/dismissals/import', {
    preValidation: async (request, reply) => {
      const body: unknown = request.body;
      if (typeof body !== 'object' || body === null || Array.isArray(body) ||
          Object.keys(body).length !== 1 || !('jobIds' in body) || !Array.isArray(body.jobIds) ||
          body.jobIds.length > 1_000 || body.jobIds.some((id: unknown) => typeof id !== 'string' || !jobIdPattern.test(id))) {
        return reply.code(400).send({ error: 'Expected up to 1000 background job UUIDs' });
      }
    },
    schema: {
      body: {
        type: 'object',
        required: ['jobIds'],
        additionalProperties: false,
        properties: { jobIds: { type: 'array', maxItems: 1_000, items: jobIdSchema } },
      },
    },
  }, async (request, reply) => {
    if (!isOwner(request.principal?.objectId)) return reply.code(403).send({ error: 'Forbidden' });
    reply.header('Cache-Control', 'no-store');
    try {
      const requestedIds = [...new Set(request.body.jobIds.map((id) => id.toLowerCase()))];
      const result = await dismiss(requestedIds, true);
      // Success processes the whole legacy snapshot, including skipped absent, expired and running IDs.
      return { dismissedJobIds: result.dismissedJobIds.slice(0, 1_000) };
    } catch {
      request.log.error('Background job dismissal import failed');
      return reply.code(503).send(unavailable);
    }
  });

  app.post<{ Params: { jobId: string } }>('/jobs/:jobId/cancel', {
    schema: { params: { type: 'object', properties: { jobId: jobIdSchema }, required: ['jobId'] } },
  }, async (request, reply) => {
    if (!isOwner(request.principal?.objectId)) return reply.code(403).send({ error: 'Forbidden' });
    const result = await app.backgroundJobs.cancel(request.params.jobId);
    if (result === 'not-found') return reply.code(404).send({ error: 'Job not found' });
    if (result === 'finished') return reply.code(409).send({ error: 'Job already finished' });
    if (result === 'not-cancellable') return reply.code(409).send({ error: 'Job cannot be cancelled' });
    return reply.code(202).send({ status: 'cancelled' });
  });
}

function describeJob(job: BackgroundJob, now: number): Record<string, unknown> {
  const ageSeconds = Math.max(0, Math.round((now - Date.parse(job.startedAt)) / 1000));
  return {
    jobId: job.jobId,
    kind: job.kind,
    title: job.title,
    status: job.status,
    progress: `${job.step}/${job.steps}`,
    ...(job.detail ? { detail: job.detail } : {}),
    ...(job.viewId ? { resultWindow: job.viewId } : {}),
    ...(job.resultId ? { resultId: job.resultId } : {}),
    ...(job.resultDelivery ? { resultDelivery: job.resultDelivery } : {}),
    startedSecondsAgo: ageSeconds,
  };
}

/** Lets Jarvis answer "how is the job going?" from the same state the shell's job tabs show. */
export const listJobsTool: JarvisTool = {
  name: 'list_jobs',
  description: 'List Jarvis background jobs (images, HTML apps) shown in the job tabs: running jobs with ' +
    'progress and current step, and jobs finished in the last 30 days (done with their result window, failed with ' +
    'the reason, or cancelled). Use it whenever Dan asks about a running or recent background task.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  reflexSafe: true,
  readout: jobsReadout,
  execute: async (_input, request) => {
    const now = Date.now();
    const jobs = await request.server.backgroundJobs.listVisible(request.server.ownerObjectId);
    if (request.headers?.['x-jarvis-smoke'] === 'true') {
      return {
        runningCount: jobs.filter((job) => job.status === 'running').length,
        finishedCount: jobs.filter((job) => job.status !== 'running').length,
      };
    }
    return {
      running: jobs.filter((job) => job.status === 'running').map((job) => describeJob(job, now)),
      finished: jobs.filter((job) => job.status !== 'running').map((job) => describeJob(job, now)),
    };
  },
};

export const getJobTool: JarvisTool = {
  name: 'get_job',
  description: 'Get a background job by jobId, including its bounded step history, failure reason and result window. Use when Dan asks how one background job went or why it failed.',
  inputSchema: {
    type: 'object',
    properties: { jobId: jobIdSchema },
    required: ['jobId'],
    additionalProperties: false,
  },
  reflexSafe: true,
  readout: jobReadout,
  execute: async (input, request) => {
    const { jobId } = (input ?? {}) as { jobId?: string };
    if (!jobId || !jobIdPattern.test(jobId)) throw new ToolRefusal('A valid background job ID is required.');
    const stored = await request.server.backgroundJobs.details(jobId);
    if (!stored) throw new ToolRefusal('No background job matches that ID.');
    return stored.details;
  },
};

// A query names a job by words of its title. A one-letter word must be a whole word, and a query without words names nothing.
function matchingJobs(jobs: readonly BackgroundJob[], query: string): BackgroundJob[] {
  const words = query.toLowerCase().split(/\s+/u).filter((word) => word.length > 0);
  if (words.length === 0) return [];
  return jobs.filter((job) => {
    const title = job.title.toLowerCase();
    const titleWords = new Set(title.split(/[^\p{L}\p{N}]+/u));
    return words.every((word) => (word.length > 1 ? title.includes(word) : titleWords.has(word)));
  });
}

/** Cancels a running job by id or by words from its title ("stop the image job"). */
export const cancelJobTool: JarvisTool = {
  name: 'cancel_job',
  description: 'Cancel a running background job. Pass jobId from list_jobs, or query with words from its title ' +
    '(for example "Ignite"). Cancelling only stops the work; nothing else is changed, so no confirmation is needed. ' +
    'If several running jobs match, ask Dan which one.',
  inputSchema: {
    type: 'object',
    properties: {
      jobId: { type: 'string', pattern: '^[0-9a-fA-F-]{36}$' },
      query: { type: 'string', minLength: 1, maxLength: 120 },
    },
    additionalProperties: false,
  },
  execute: async (input, request) => {
    const { jobId, query } = (input ?? {}) as { jobId?: string; query?: string };
    const running = (await request.server.backgroundJobs.list()).filter((job) => job.status === 'running');
    let target: BackgroundJob | undefined;
    if (jobId) {
      target = running.find((job) => job.jobId.toLowerCase() === jobId.toLowerCase());
    } else {
      // With nothing named, the only running job is meant.
      const matches = query === undefined ? running : matchingJobs(running, query);
      if (matches.length > 1) {
        throw new ToolRefusal(`Several running jobs match: ${matches.map((job) => job.title).join('; ')}. Ask Dan which one.`);
      }
      target = matches[0];
    }
    if (!target) throw new ToolRefusal('No running background job matches that.');
    const result = await request.server.backgroundJobs.cancel(target.jobId);
    if (result !== 'cancelled') throw new ToolRefusal(`"${target.title}" cannot be cancelled (${result}).`);
    return { cancelled: target.title, changed: true, confirmation: `Cancelled ${target.title}.` };
  },
};
