import type { FastifyBaseLogger, FastifyInstance } from 'fastify';

/*
 * Dan's standalone "Stop", spoken or pressed as Stop all, ends everything running for him (#2762): Chat turns, the work of his
 * Voice and Live calls, background jobs, Factory tasks and continuous scrolls. Each source ends its own work through the cancel
 * contract it already has and captures what runs synchronously when asked, so work begun after a Stop is never touched. Nothing
 * scheduled, queued to send or already done is changed, and no call ends.
 */

/** `partial` counts work Stop reached but could not wholly end: too late, refused, or not yet confirmed. */
export type StopReport = number | { readonly stopped: number; readonly partial: number };

export interface OwnerWork {
  /** Ends what runs now for `owner` (lowercase object id) and reports how much it ended. */
  readonly stop: (owner: string) => StopReport | Promise<StopReport>;
  /** Whether Jarvis is saying "stop" aloud in it now, so another microphone hearing that is not Dan. */
  readonly saysStop?: (owner: string) => boolean;
}

export interface OwnerWorkRegistry {
  add(work: OwnerWork): () => void;
  /** `except` is the caller's own work, which it has already ended itself. */
  stopAll(owner: string, except?: OwnerWork): Promise<{
    readonly stopped: number; readonly partial: number; readonly failures: readonly unknown[];
  }>;
  saysStop(owner: string, except?: OwnerWork): boolean;
}

export function createOwnerWork(): OwnerWorkRegistry {
  const works = new Set<OwnerWork>();
  return {
    add(work) {
      works.add(work);
      return () => { works.delete(work); };
    },
    async stopAll(owner, except) {
      const key = owner.toLowerCase();
      // Every source is called before any is awaited, so each captures what runs at this moment.
      const asked = [...works].filter(work => work !== except).map(work => {
        try { return Promise.resolve(work.stop(key)); } catch (error) { return Promise.reject(error); }
      });
      const settled = await Promise.allSettled(asked);
      const reports = settled.flatMap(result => (result.status !== 'fulfilled' ? []
        : [typeof result.value === 'number' ? { stopped: result.value, partial: 0 } : result.value]));
      return {
        stopped: reports.reduce((total, report) => total + report.stopped, 0),
        partial: reports.reduce((total, report) => total + report.partial, 0),
        failures: settled.flatMap(result => (result.status === 'rejected' ? [result.reason as unknown] : [])),
      };
    },
    saysStop: (owner, except) => [...works].some(work => work !== except && work.saysStop?.(owner.toLowerCase()) === true),
  };
}

const errorName = (error: unknown): string =>
  (error instanceof Error ? error.name.replace(/[^A-Za-z0-9_]/gu, '').slice(0, 60) || 'Error' : 'unknown');

/** Stops the owner's work beyond the caller's own, logging counts and error names only. */
export async function stopOtherOwnerWork(
  registry: OwnerWorkRegistry, owner: string, except: OwnerWork | undefined, log: Pick<FastifyBaseLogger, 'info' | 'warn'>,
  language: 'en' | 'da',
): Promise<void> {
  const { stopped, partial, failures } = await registry.stopAll(owner, except);
  if (stopped > 0) log.info({ stopped, language }, 'voice.work_stopped');
  if (partial > 0) log.warn({ where: 'owner_stop', failure: 'PartialStop' }, 'voice.live_entry.error');
  for (const failure of failures) log.warn({ where: 'owner_stop', failure: errorName(failure) }, 'voice.live_entry.error');
}

type App = Pick<FastifyInstance, 'ownerWork' | 'ownerObjectId' | 'backgroundJobs' | 'workspaceCommands' | 'taskStore' | 'taskController'>;

/** The work no turn or call holds. Jobs and Factory tasks carry no owner: their own routes treat every one as the owner's. */
export function addBackgroundOwnerWork(app: App): void {
  const isOwner = (owner: string) => owner === app.ownerObjectId.toLowerCase();
  app.ownerWork.add({ stop: owner => (isOwner(owner) ? app.backgroundJobs.cancelRunning() : 0) });
  app.ownerWork.add({ stop: owner => (isOwner(owner) ? pauseRunningTasks(app) : 0) });
  app.ownerWork.add({ stop: owner => app.workspaceCommands.windowsBrowser.stopRunningMotions(owner) });
}

// Pause keeps a task's session, so Dan can resume it; cancel would delete it. Queued (Ready) tasks are not running and stay.
// A refused pause, or one the worker has not confirmed yet, is never counted as stopped.
async function pauseRunningTasks(app: App): Promise<StopReport> {
  const { taskStore, taskController } = app;
  if (!taskStore || !taskController) return 0;
  const at = Date.now();
  const tasks = await taskStore.list({ state: 'Running', limit: 100, offset: 0 });
  const results = await Promise.all(tasks
    // A task first started after the Stop is newer work.
    .filter(task => !task.startedAt || Date.parse(task.startedAt) <= at)
    .map(task => taskController.control(task.id, { action: 'pause' })));
  const stopped = results.filter(result => result.kind === 'ok' && result.task.state !== 'PauseRequested').length;
  return { stopped, partial: results.length - stopped };
}
