import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import type { BackgroundJob } from '@jarvis/contracts';
import type { TaskRecord, TaskStore } from '../factory/task-store.js';
import type { TaskState } from '../factory/task-lifecycle.js';
import type { ConversationStore } from './conversation-store.js';

/*
 * Dan's standalone "Stop", spoken or pressed as Stop all, ends everything running for him (#2762): Chat turns, the work of his
 * Voice and Live calls, PI's pass, the Home briefing run, background jobs, Factory tasks and continuous scrolls. Each source ends
 * its own work through the cancel contract it already has and captures what runs synchronously when asked, so work begun after a
 * Stop is never touched. Nothing scheduled, queued or already done is changed, and no call ends. What could not be confirmed as
 * ended is told once, in the conversation of the call that heard the Stop.
 */

/** Work a Stop could not confirm ended: what Dan's notice calls it. `key` names the thing, so it is not told twice. */
export interface StopGap {
  readonly key: string;
  readonly en: string;
  readonly da: string;
}

/**
 * What a source ended. `partial` had already finished or acted, so none of it still runs. `unconfirmed` may still run.
 */
export type StopReport = number |
  { readonly stopped: number; readonly partial?: number; readonly unconfirmed?: readonly StopGap[] };

export interface OwnerWork {
  /** Names the source in the notice when it fails or does not answer in time. */
  readonly gap?: StopGap;
  /** Ends what runs now for `owner` (lowercase object id) and reports how much it ended. */
  readonly stop: (owner: string) => StopReport | Promise<StopReport>;
  /** Whether Jarvis is saying "stop" aloud in it now, so another microphone hearing that is not Dan. */
  readonly saysStop?: (owner: string) => boolean;
}

export interface StopOutcome {
  readonly stopped: number;
  readonly partial: number;
  readonly unconfirmed: readonly StopGap[];
  readonly failures: readonly unknown[];
}

export interface OwnerWorkRegistry {
  add(work: OwnerWork): () => void;
  /** `except` is the caller's own work, which it has already ended itself. */
  stopAll(owner: string, except?: OwnerWork): Promise<StopOutcome>;
  saysStop(owner: string, except?: OwnerWork): boolean;
  /** Sends a notice for the gaps a Stop just before this one did not tell: one whose notice could not be sent is told again. */
  notify(owner: string, gaps: readonly StopGap[], send: (news: readonly StopGap[]) => Promise<void>): Promise<void>;
}

/** How long a Stop waits for a source before telling Dan it is unconfirmed. */
export const STOP_ANSWER_MS = 12_000;
/** How long one told gap is not told again. */
export const STOP_NOTICE_QUIET_MS = 30_000;
const otherGap: StopGap = { key: 'other', en: 'some running work', da: 'noget igangværende arbejde' };

class StopUnanswered extends Error {
  override readonly name = 'StopUnanswered';
}

function answered<T>(answer: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([answer, new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new StopUnanswered()), ms);
    timer.unref?.();
  })]).finally(() => clearTimeout(timer));
}

export function createOwnerWork(options: { readonly answerMs?: number; readonly now?: () => number } = {}): OwnerWorkRegistry {
  const answerMs = options.answerMs ?? STOP_ANSWER_MS;
  const now = options.now ?? Date.now;
  const works = new Set<OwnerWork>();
  const told = new Map<string, number>();
  // One notice at a time per owner, so one still being written is never mistaken for one Dan got.
  const telling = new Map<string, Promise<void>>();
  return {
    add(work) {
      works.add(work);
      return () => { works.delete(work); };
    },
    async stopAll(owner, except) {
      const key = owner.toLowerCase();
      // Every source is called before any is awaited, so each captures what runs at this moment.
      const asked = [...works].filter(work => work !== except).map(work => {
        let answer: Promise<StopReport>;
        try { answer = Promise.resolve(work.stop(key)); } catch (error) { answer = Promise.reject(error); }
        return { gap: work.gap ?? otherGap, answer: answered(answer, answerMs) };
      });
      const settled = await Promise.allSettled(asked.map(source => source.answer));
      let stopped = 0;
      let partial = 0;
      const unconfirmed: StopGap[] = [];
      const failures: unknown[] = [];
      settled.forEach((result, index) => {
        if (result.status === 'rejected') {
          failures.push(result.reason);
          unconfirmed.push(asked[index]!.gap);
          return;
        }
        const report = typeof result.value === 'number' ? { stopped: result.value } : result.value;
        stopped += report.stopped;
        partial += report.partial ?? 0;
        unconfirmed.push(...report.unconfirmed ?? []);
      });
      return { stopped, partial, unconfirmed, failures };
    },
    saysStop: (owner, except) => [...works].some(work => work !== except && work.saysStop?.(owner.toLowerCase()) === true),
    notify(owner, gaps, send) {
      const who = owner.toLowerCase();
      const turn = (telling.get(who) ?? Promise.resolve()).then(async () => {
        const at = now();
        for (const [key, until] of told) if (until <= at) told.delete(key);
        const news = gaps.filter(gap => !told.has(`${who}:${gap.key}`));
        if (news.length === 0) return;
        await answered(send(news), answerMs);
        for (const gap of news) told.set(`${who}:${gap.key}`, now() + STOP_NOTICE_QUIET_MS);
      });
      telling.set(who, turn.catch(() => undefined));
      return turn;
    },
  };
}

/** One short, truthful line: what was not confirmed as stopped. It never says anything was undone. */
export function stopNotice(gaps: readonly StopGap[], language: 'en' | 'da'): string {
  const all = [...new Set(gaps.map(gap => gap[language]))];
  const names = all.slice(0, 3).join(', ');
  const more = all.length - 3;
  if (language === 'da') {
    return `Dit stop er ikke bekræftet for ${names}${more > 0 ? ` og ${more} mere` : ''}. Det kan stadig være i gang.`;
  }
  return `Your Stop is not confirmed for ${names}${more > 0 ? ` and ${more} more` : ''}. It may still be running.`;
}

/** For a Stop that Jarvis's own words may explain, so it ends nothing and is not left unanswered. */
export function unclearStopNotice(language: 'en' | 'da'): string {
  return language === 'da'
    ? 'Jeg hørte “Stop”, mens jeg selv sagde det, så intet arbejde blev stoppet. Sig “Stop” igen, hvis du mente det.'
    : 'I heard “Stop” while I was saying it myself, so no work was stopped. Say “Stop” again if you meant it.';
}

/** Writes the notice into the call's conversation, which both apps show. Nothing is spoken and no model runs. */
export function conversationNotice(
  store: ConversationStore, refresh: () => void, sessionId: () => string | undefined, language: 'en' | 'da',
): (text: string) => Promise<void> {
  return async (text) => {
    const id = sessionId();
    const message = id === undefined ? undefined
      : await store.addMessage({ sessionId: id, role: 'jarvis', text, model: null, language, allowEndedSession: true });
    if (!message) throw new Error('Stop notice was not stored');
    refresh();
  };
}

const errorName = (error: unknown): string =>
  (error instanceof Error ? error.name.replace(/[^A-Za-z0-9_]/gu, '').slice(0, 60) || 'Error' : 'unknown');

/**
 * Stops the owner's work beyond the caller's own and, when something is unconfirmed, tells him through `tell`. Logs hold counts
 * and error names only.
 */
export async function stopOtherOwnerWork(
  registry: OwnerWorkRegistry, owner: string, except: OwnerWork | undefined, log: Pick<FastifyBaseLogger, 'info' | 'warn'>,
  language: 'en' | 'da', tell?: (text: string) => Promise<void>,
): Promise<void> {
  const { stopped, partial, unconfirmed, failures } = await registry.stopAll(owner, except);
  if (stopped > 0) log.info({ stopped, language }, 'voice.work_stopped');
  if (partial > 0 || unconfirmed.length > 0) log.warn({ where: 'owner_stop', failure: 'PartialStop' }, 'voice.live_entry.error');
  for (const failure of failures) log.warn({ where: 'owner_stop', failure: errorName(failure) }, 'voice.live_entry.error');
  if (!tell || unconfirmed.length === 0) return;
  await registry.notify(owner, unconfirmed, news => tell(stopNotice(news, language)))
    .catch(error => log.warn({ where: 'owner_stop_notice', failure: errorName(error) }, 'voice.live_entry.error'));
}

type App = Pick<FastifyInstance, 'ownerWork' | 'ownerObjectId' | 'backgroundJobs' | 'workspaceCommands' | 'taskStore' | 'taskController'>;

const jobGap = (job: BackgroundJob): StopGap =>
  ({ key: `job:${job.jobId}`, en: `the background job “${job.title}”`, da: `baggrundsjobbet “${job.title}”` });

/** The work no turn or call holds. Jobs and Factory tasks carry no owner: their own routes treat every one as the owner's. */
export function addBackgroundOwnerWork(app: App): void {
  const isOwner = (owner: string) => owner === app.ownerObjectId.toLowerCase();
  app.ownerWork.add({
    gap: { key: 'jobs', en: 'background jobs', da: 'baggrundsjob' },
    stop: async owner => {
      if (!isOwner(owner)) return 0;
      const { stopped, unconfirmed } = await app.backgroundJobs.cancelRunning();
      return { stopped, unconfirmed: unconfirmed.map(jobGap) };
    },
  });
  app.ownerWork.add({
    gap: { key: 'factory', en: 'Factory tasks', da: 'Factory-opgaver' },
    stop: owner => (isOwner(owner) ? pauseRunningTasks(app) : 0),
  });
  const scrollGap: StopGap = { key: 'scroll', en: 'scrolling on your PC', da: 'rulning på din pc' };
  app.ownerWork.add({
    gap: scrollGap,
    stop: async owner => {
      const { stopped, unconfirmed } = await app.workspaceCommands.windowsBrowser.stopRunningMotions(owner);
      return { stopped, unconfirmed: unconfirmed.map(motion => ({ ...scrollGap, key: `scroll:${motion}` })) };
    },
  });
}

const taskPage = 500;

/** Every task in a state: a Stop may not leave a tail beyond one page running. */
async function tasksIn(store: TaskStore, state: TaskState): Promise<TaskRecord[]> {
  const all: TaskRecord[] = [];
  for (;;) {
    const page = await store.list({ state, limit: taskPage, offset: all.length });
    all.push(...page);
    if (page.length < taskPage) return all;
  }
}

const taskGap = (id: string, title?: string): StopGap => ({
  key: `task:${id}`,
  en: title ? `the Factory task “${title}”` : `Factory task ${id}`,
  da: title ? `Factory-opgaven “${title}”` : `Factory-opgave ${id}`,
});

/*
 * Pause keeps a task's session, so Dan can resume it; cancel would delete it. Queued (Ready) tasks are not running and stay.
 * Only a task read as Paused is stopped. The worker confirms a pause of a running turn later, through its heartbeat, and may
 * not stop at all, so PauseRequested is unconfirmed, and so is a refusal unless the task is read as no longer running.
 */
async function pauseRunningTasks(app: App): Promise<StopReport> {
  const { taskStore, taskController } = app;
  if (!taskStore || !taskController) return 0;
  // A start under way has no session to pause yet; the dispatcher pauses it once it has one.
  const atStop = taskController.pauseStarting?.();
  const starting = new Set(atStop?.starting ?? []);
  const [running, pausing] = await Promise.all([tasksIn(taskStore, 'Running'), tasksIn(taskStore, 'PauseRequested')]);
  const unconfirmed = new Map<string, StopGap>();
  for (const id of starting) unconfirmed.set(id, taskGap(id, running.find(task => task.id === id)?.title));
  for (const task of pausing) unconfirmed.set(task.id, taskGap(task.id, task.title));
  let stopped = 0;
  let partial = 0;
  await Promise.all(running
    // A queued task that started after the Stop is newer work, however long ago it first started.
    .filter(task => !starting.has(task.id) && !atStop?.startedSince(task.id))
    .map(async task => {
      const result = await taskController.control(task.id, { action: 'pause' }).catch(() => undefined);
      if (result?.kind === 'not-found') return;
      const state = result?.kind === 'ok' ? result.task.state
        : (await taskStore.get(task.id, 0, 0).catch(() => null))?.state;
      if (result?.kind === 'ok' && state === 'Paused') stopped += 1;
      else if (state !== undefined && state !== 'Running' && state !== 'PauseRequested') partial += 1;
      else unconfirmed.set(task.id, taskGap(task.id, task.title));
    }));
  // Awaited last, so a slow claim never delays the pauses.
  const claimed = await atStop?.claimed;
  if (claimed) unconfirmed.set(claimed, taskGap(claimed, running.find(task => task.id === claimed)?.title));
  return { stopped, partial, unconfirmed: [...unconfirmed.values()] };
}
