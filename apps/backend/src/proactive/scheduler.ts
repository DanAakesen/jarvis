import { errorClassName } from '../logging.js';
import { createReleasedRuns, type ReleasedRuns } from './released-runs.js';
import { isReleased, type ProactiveStore } from './store.js';
import { canonicalBriefingSlotIdentity, latestSlotAtOrBefore } from './time.js';
import { RELEASED_RUN_REASON, type RunClaim, type ScheduledRunResult } from './types.js';

/** Where the scheduler failed: what `proactive.failed` says besides `internal_error`. */
type FailureStage = 'startup' | 'slot' | 'run' | 'run_finish' | 'event_tick';

export interface ProactiveSchedulerOptions {
  store: ProactiveStore;
  now: () => Date;
  /** What a 07:00 or 18:00 slot starts. Without it only the event tick runs, so no slot is ever claimed. */
  run?: ((claim: RunClaim, signal?: AbortSignal) => Promise<ScheduledRunResult>) | undefined;
  /** Temporarily defer a slot before its durable one-per-slot claim (for example while wake spacing expires). */
  deferSlot?: ((slot: string, now: Date) => Promise<boolean>) | undefined;
  logger?: { warn: (fields: object, message: string) => void } | undefined;
  /** Runs on every tick after the slot check, also at night. The event pipeline reads its queue here. */
  onTick?: ((signal: AbortSignal) => Promise<unknown>) | undefined;
  /** Releases the database has not taken yet; shared with the manual check route. */
  releases?: ReleasedRuns | undefined;
}

export function createProactiveScheduler(options: ProactiveSchedulerOptions) {
  let stopped = false;
  let startup: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let ticking: Promise<void> | undefined;
  let active: { controller: AbortController; task: Promise<void> } | undefined;
  const shutdown = new AbortController();
  const handledSlots = new Set<string>();
  const releases = options.releases
    ?? createReleasedRuns({ runs: options.store.runs, now: options.now, logger: options.logger });

  /** Whether the slot has had its one run: a row of its own that is neither running, released nor still to be released. */
  async function slotSettled(slotIdentity: string) {
    return (await options.store.runs.list(50)).some((run) => run.slot !== null && run.status !== 'running' && !isReleased(run)
      && !releases.has(run.id)
      && (canonicalBriefingSlotIdentity(run.slot) ?? run.slot) === slotIdentity);
  }

  /** One `proactive.failed` line: where it failed and the class of what was thrown, never its message. */
  function warn(stage: FailureStage, error: unknown) {
    try {
      options.logger?.warn({ reason: 'internal_error', stage, errorClass: errorClassName(error) }, 'proactive.failed');
    } catch { /* Logging cannot change the scheduler. */ }
  }

  async function evaluate() {
    if (stopped || !options.run) return;
    const now = options.now();
    if (active) return;
    // First, or a release still waiting keeps its row running and refuses the claim.
    await releases.flush();
    const settings = await options.store.settings.read();
    if (stopped) return;
    const slot = latestSlotAtOrBefore(now, settings.schedule);
    const slotIdentity = canonicalBriefingSlotIdentity(slot.key) ?? slot.key;
    if (handledSlots.has(slotIdentity)) return;
    const age = now.getTime() - slot.at.getTime();
    if (age >= 12 * 60 * 60_000) {
      handledSlots.add(slotIdentity);
      return;
    }
    if (options.deferSlot && await options.deferSlot(slot.key, now)) return;
    // Nothing is claimed once the shutdown has begun: a run it cut off would settle the slot.
    if (stopped || releases.closing) return;
    const claim: RunClaim | null = await options.store.runs.claim({
      trigger: age < 5 * 60_000 ? 'scheduled' : 'catchup',
      slot: slot.key, preparing: true,
      now,
    });
    // Only a read and a claim that were answered settle the slot. One that threw is tried again on the next tick, until the slot is 12 hours old.
    // A refusal settles it only when the slot's own row says so. Another run holding its lease (for example one a restart orphaned)
    // is no answer about this slot, even when that run has finished since.
    if (!claim && !await slotSettled(slotIdentity)) return;
    handledSlots.add(slotIdentity);
    if (!claim) return;
    const skip = settings.paused ? 'paused'
      : !Object.values(settings.sources).some(Boolean) ? 'no_sources' : null;
    if (skip) {
      await options.store.runs.finish(claim.run.id, claim.generation, 'skipped', skip, 0, options.now());
      return;
    }
    const controller = new AbortController();
    if (stopped) controller.abort('interrupted_by_restart');
    const task = Promise.resolve().then(async () => {
      try {
        if (controller.signal.aborted) {
          await options.store.runs.finish(claim.run.id, claim.generation, 'cancelled',
            'interrupted_by_restart', 0, options.now());
        } else if (await options.run!(claim, controller.signal) === RELEASED_RUN_REASON) {
          // Nothing was done, so the slot is looked at again.
          handledSlots.delete(slotIdentity);
          await releases.release(claim.run.id, claim.generation, claim.freeReclaimed);
        }
      } catch (error) {
        const aborted = controller.signal.aborted;
        if (!aborted) warn('run', error);
        await options.store.runs.finish(claim.run.id, claim.generation,
          aborted ? 'cancelled' : 'failed',
          aborted ? String(controller.signal.reason) : 'internal_error', 0, options.now());
      }
    }).catch((error) => warn('run_finish', error)).finally(() => { active = undefined; });
    active = { controller, task };
  }

  async function tickEvents() {
    if (stopped || !options.onTick) return;
    try { await options.onTick(shutdown.signal); } catch (error) { if (!stopped) warn('event_tick', error); }
  }

  /** Never rejects: a failing slot check is logged and the event tick still runs. */
  function tick(): Promise<void> {
    ticking ??= (async () => {
      try { await evaluate(); } catch (error) { if (!stopped) warn('slot', error); }
      await tickEvents();
    })().finally(() => { ticking = undefined; });
    return ticking;
  }

  function schedule() {
    if (stopped) return;
    timer = setTimeout(() => {
      timer = undefined;
      void tick().finally(schedule);
    }, 30_000);
    timer.unref();
  }

  return {
    start(): Promise<void> {
      startup ??= (async () => {
        // Marking what a restart interrupted is housekeeping (the next claim reclaims a stale lease anyway), so a failed write is
        // logged and the scheduler, and with it the brain's tick, still starts.
        try { await options.store.runs.markInterruptedOnStartup(options.now()); } catch (error) { warn('startup', error); }
        await tick();
        schedule();
      })();
      return startup;
    },
    async stop(): Promise<void> {
      stopped = true;
      shutdown.abort('shutdown');
      if (timer) clearTimeout(timer);
      active?.controller.abort('interrupted_by_restart');
      // Before the waits below: a slot check or a run may itself be waiting on an older write that never answers.
      const released = releases.close();
      await Promise.allSettled([startup, ticking]);
      active?.controller.abort('interrupted_by_restart');
      await active?.task;
      await released;
    },
    tick,
  };
}
