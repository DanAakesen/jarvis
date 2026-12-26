import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { SettingsStore } from '../../core/settings.js';
import type { EventQueueStore } from '../../proactive/events/event-queue.js';
import type { ProactiveStore } from '../../proactive/store.js';
import { PI_BACKGROUND_MODEL_KEY, UNSAVED_PI_MODEL_VERSION, type PiBackgroundSettingsService } from '../background-settings.js';
import { verifiedPiWakePreflightDkk } from '../pricing.js';
import type { PiBrainSelection } from '../gateway.js';
import { PiSettingsError } from '../settings.js';
import { BRAIN_ROUTE_KEY, parseBrainRoute, type BrainRoute, type BrainRoutePin } from './route.js';

/** Longer than a run's ten-minute lease, so a crashed worker's claims expire within one drain. */
const DRAIN_TIMEOUT_MS = 11 * 60_000;
const DRAIN_POLL_MS = 1_000;

export interface BrainRouteSwitchOptions {
  readonly settingsStore: Required<Pick<SettingsStore, 'readInternal' | 'compareAndWriteInternal'>>;
  readonly to: BrainRoute;
  /** A delayed operator command must never undo a later handover. */
  readonly expectedEpoch?: number;
  readonly requireUnsavedSeed?: boolean;
  /** Only a build that composes the direct route has PI's own model. */
  readonly background?: Pick<PiBackgroundSettingsService, 'refresh' | 'update'> | undefined;
  /** Explicit first PI selection, saved only when PI has none. */
  readonly seed?: { readonly model: string; readonly reasoningEffort: string } | undefined;
  /** Whether reflection and the inbox review, where this build runs them, could run on that model on the direct route. */
  readonly canJudge: (deployment: string, expected?: PiBrainSelection) => Promise<boolean>;
  readonly queue: Pick<EventQueueStore, 'recovery'>;
  readonly runs: Pick<ProactiveStore['runs'], 'running' | 'workerBusy'>;
  /** True while this process is still working a wake, sweep, reflection or inbox review. */
  readonly busy: () => boolean;
  readonly onSwitched?: ((pin: BrainRoutePin) => void) | undefined;
  readonly now?: (() => Date) | undefined;
  readonly drainTimeoutMs?: number | undefined;
  readonly wait?: ((ms: number, signal?: AbortSignal) => Promise<unknown>) | undefined;
}

export type BrainRouteSwitchResult =
  | { readonly outcome: 'switched' | 'resumed' | 'unchanged'; readonly pin: BrainRoutePin }
  | { readonly outcome: 'not_drained' | 'conflict' }
  | {
    readonly outcome: 'refused';
    readonly reason: 'route_unreadable' | 'route_unsupported' | 'model_unavailable' | 'judgment_unsupported';
  };

const refused = (reason: Extract<BrainRouteSwitchResult, { outcome: 'refused' }>['reason']) =>
  ({ outcome: 'refused', reason }) as const;

/**
 * Moves PI's background judgment to either route at a newer epoch: pause new claims, let claimed work finish, then flip
 * once. Nothing is replayed or moved; unclaimed events wait in the queue. Every write is a compare-and-set, and running
 * it again finishes or cancels a switch that stopped part-way. A called-off run writes nothing more than lifting its own
 * pause: a pause an earlier run left behind stays until a run finishes or cancels it.
 */
export async function switchBrainRoute(
  options: BrainRouteSwitchOptions,
  signal?: AbortSignal,
): Promise<BrainRouteSwitchResult> {
  const { settingsStore, to, queue, runs, busy } = options;
  const now = options.now ?? (() => new Date());
  const wait = options.wait ?? ((ms: number, abort?: AbortSignal) => sleep(ms, undefined, abort ? { signal: abort } : {}));
  const write = async (expected: string | undefined, value: unknown, guards?: Parameters<typeof settingsStore.compareAndWriteInternal>[3]) =>
    (await settingsStore.compareAndWriteInternal(BRAIN_ROUTE_KEY, expected, JSON.stringify(value), guards)).ok;

  /** Whether PI's saved model can run the direct route, with the guard that keeps it unchanged until the write. */
  const directModel = async () => {
    const { background, canJudge } = options;
    if (!background) return refused('route_unsupported');
    // Read before the check, so a model saved after it fails the write instead of running unchecked.
    const model = await settingsStore.readInternal(PI_BACKGROUND_MODEL_KEY);
    const selection = await background.refresh(true);
    if (!selection || verifiedPiWakePreflightDkk(selection.underlyingModel ?? null) === null) return refused('model_unavailable');
    if (!await canJudge(selection.model, selection)) return refused('judgment_unsupported');
    return { guards: [{ key: PI_BACKGROUND_MODEL_KEY, expected: model }],
      identity: JSON.stringify([selection.model, selection.underlyingModel, selection.effort]) };
  };

  let raw: string | undefined;
  try { raw = await settingsStore.readInternal(BRAIN_ROUTE_KEY); } catch { return refused('route_unreadable'); }
  const record = parseBrainRoute(raw);
  if (!record) return refused('route_unreadable');
  if (options.expectedEpoch !== undefined && options.expectedEpoch !== record.epoch) return { outcome: 'conflict' };
  const from: BrainRoutePin = { route: record.route, epoch: record.epoch };
  if (record.route === to) {
    // Already on direct is checked too: a model that no longer fits is reported, and a paused route stays paused.
    const checked = to === 'direct' ? await directModel() : { guards: [] };
    if ('outcome' in checked) return checked;
    if (!record.paused) return { outcome: 'unchanged', pin: from };
    signal?.throwIfAborted();
    return await write(raw, from, checked.guards) ? { outcome: 'resumed', pin: from } : { outcome: 'conflict' };
  }

  if (!Number.isSafeInteger(from.epoch + 1)) return refused('route_unreadable');
  let identity: string | undefined;
  let guards: Parameters<typeof settingsStore.compareAndWriteInternal>[3] = [];
  if (to === 'direct') {
    const { background, seed, canJudge } = options;
    if (!background) return refused('route_unsupported');
    const saved = seed && await settingsStore.readInternal(PI_BACKGROUND_MODEL_KEY);
    if (seed && options.requireUnsavedSeed && saved !== undefined) return { outcome: 'conflict' };
    if (seed && saved === undefined) {
      // Checked before it is saved, so a model that could not serve them never becomes PI's.
      if (!await canJudge(seed.model)) return refused('judgment_unsupported');
      signal?.throwIfAborted();
      try {
        // Saved only while PI still has no model. One saved meanwhile is a conflict, never overwritten.
        await background.update({ ...seed, expectedVersion: UNSAVED_PI_MODEL_VERSION }, from);
      } catch (error) {
        if (!(error instanceof PiSettingsError)) throw error;
        return error.statusCode === 409 ? { outcome: 'conflict' } : refused('model_unavailable');
      }
    }
    const checked = await directModel();
    if ('outcome' in checked) return checked;
    guards = checked.guards;
    identity = checked.identity;
  }

  let paused = raw!;
  const ownsPause = !record.paused;
  if (ownsPause) {
    signal?.throwIfAborted();
    paused = JSON.stringify({ route: 'paused', from: from.route, epoch: from.epoch, id: randomUUID() });
    const { ok } = await settingsStore.compareAndWriteInternal(BRAIN_ROUTE_KEY, raw, paused);
    if (!ok) return { outcome: 'conflict' };
  }
  const restore = async () => !ownsPause || write(paused, from);
  const pin: BrainRoutePin = { route: to, epoch: from.epoch + 1 };
  try {
    const deadline = now().getTime() + (options.drainTimeoutMs ?? DRAIN_TIMEOUT_MS);
    while (busy() || await runs.workerBusy(now()) || (await queue.recovery(now())).leased > 0 || await runs.running(now()) !== null) {
      if (now().getTime() >= deadline) return await restore() ? { outcome: 'not_drained' } : { outcome: 'conflict' };
      signal?.throwIfAborted();
      await wait(DRAIN_POLL_MS, signal);
      signal?.throwIfAborted();
    }
    if (to === 'direct') {
      // The saved value can remain identical while a deployment changes or loses a capability.
      // Keep the original write guard even though the catalogue and selection are read again.
      const current = await directModel();
      if (await settingsStore.readInternal(PI_BACKGROUND_MODEL_KEY) !== guards?.[0]?.expected) {
        await restore();
        return { outcome: 'conflict' };
      }
      if ('outcome' in current || current.identity !== identity) {
        if (!await restore()) return { outcome: 'conflict' };
        return 'outcome' in current ? current : refused('model_unavailable');
      }
    }
    // Idle queues never enter the loop, so the flip has its own check.
    signal?.throwIfAborted();
    if (!await write(paused, pin, guards)) {
      await restore();
      return { outcome: 'conflict' };
    }
  } catch (error) {
    await restore().catch(() => false);
    throw error;
  }
  options.onSwitched?.(pin);
  return { outcome: 'switched', pin };
}
