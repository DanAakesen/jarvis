import type { FastifyBaseLogger, FastifyInstance } from 'fastify';

/*
 * Dan's standalone "Stop", spoken or pressed as Stop all, ends everything running for him (#2762): Chat turns, the work of his
 * Voice and Live calls, background jobs, Factory tasks and continuous scrolls. Each source ends its own work through the cancel
 * contract it already has and captures what runs synchronously when asked, so work begun after a Stop is never touched. Nothing
 * scheduled, queued to send or already done is changed, and no call ends.
 */

export interface OwnerWork {
  /** Ends what runs now for `owner` (lowercase object id) and returns how many items it ended. */
  readonly stop: (owner: string) => number | Promise<number>;
  /** Whether Jarvis is saying "stop" aloud in it now, so another microphone hearing that is not Dan. */
  readonly saysStop?: (owner: string) => boolean;
}

export interface OwnerWorkRegistry {
  add(work: OwnerWork): () => void;
  /** `except` is the caller's own work, which it has already ended itself. */
  stopAll(owner: string, except?: OwnerWork): Promise<{ readonly stopped: number; readonly failures: readonly unknown[] }>;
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
      return {
        stopped: settled.reduce((total, result) => total + (result.status === 'fulfilled' ? result.value : 0), 0),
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
  const { stopped, failures } = await registry.stopAll(owner, except);
  if (stopped > 0) log.info({ stopped, language }, 'voice.work_stopped');
  for (const failure of failures) log.warn({ where: 'owner_stop', failure: errorName(failure) }, 'voice.live_entry.error');
}

type App = Pick<FastifyInstance, 'ownerWork' | 'ownerObjectId' | 'backgroundJobs' | 'workspaceCommands' | 'taskStore' | 'taskController'> & {
  readonly log: Pick<FastifyBaseLogger, 'warn'>;
};

/** The work no turn or call holds. Jobs and Factory tasks carry no owner: their own routes treat every one as the owner's. */
export function addBackgroundOwnerWork(app: App): void {
  const isOwner = (owner: string) => owner === app.ownerObjectId.toLowerCase();
  app.ownerWork.add({ stop: owner => (isOwner(owner) ? app.backgroundJobs.cancelRunning() : 0) });
  app.ownerWork.add({ stop: owner => (isOwner(owner) ? pauseRunningTasks(app) : 0) });
  app.ownerWork.add({ stop: owner => app.workspaceCommands.windowsBrowser.stopRunningMotions(owner) });
}

// Pause keeps a task's session, so Dan can resume it; cancel would delete it. Queued (Ready) tasks are not running and stay.
async function pauseRunningTasks(app: App): Promise<number> {
  const { taskStore, taskController } = app;
  if (!taskStore || !taskController) return 0;
  const at = Date.now();
  const tasks = await taskStore.list({ state: 'Running', limit: 100, offset: 0 });
  const results = await Promise.all(tasks
    // A task first started after the Stop is newer work.
    .filter(task => !task.startedAt || Date.parse(task.startedAt) <= at)
    .map(task => taskController.control(task.id, { action: 'pause' })));
  const refused = results.filter(result => result.kind !== 'ok').length;
  if (refused > 0) app.log.warn({ where: 'owner_stop', failure: 'FactoryPauseRefused' }, 'voice.live_entry.error');
  return results.length - refused;
}
