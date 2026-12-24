/**
 * One app opened ahead of the rest of a message: PI handles the whole request while the PC opens the app. The launch is
 * reserved for that message, so the app is opened once and PC work of the same turn starts after its receipt.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { currentConfirmationTurn } from './owner-interactions.js';
import { ToolFailure } from './tool-registry.js';

/** The longest message that may open an app before the rest of it is handled. The only length rule for that. */
export const appOpenMaxChars = 200;
const maxTurns = 64;

export type AppLaunchOutcome =
  | { readonly state: 'opened'; readonly receipt: Readonly<Record<string, unknown>> }
  | { readonly state: 'refused' | 'unknown'; readonly message: string };

export interface AppLaunch {
  /** Dan's words for the app. */
  readonly app: string;
  readonly settled: Promise<AppLaunchOutcome>;
  outcome?: AppLaunchOutcome;
}

// Keyed by the server's tool ledger, so separate servers never share a turn.
const launches = new WeakMap<object, Map<string, AppLaunch>>();
const launching = new AsyncLocalStorage<AppLaunch>();
const earlierLaunch = new AsyncLocalStorage<AppLaunch>();

const unknownAppLaunch = (app: string): string =>
  `${app} may or may not have opened. Check your PC before asking again.`;

/** Starts the message's one app launch without waiting for it. Undefined when the message already has one. */
export function startAppLaunch(
  scope: object, messageId: string, app: string, open: () => Promise<AppLaunchOutcome>,
): AppLaunch | undefined {
  let turns = launches.get(scope);
  if (!turns) launches.set(scope, turns = new Map());
  if (turns.has(messageId)) return undefined;
  let settle!: (outcome: AppLaunchOutcome) => void;
  const launch: AppLaunch = { app, settled: new Promise((resolve) => { settle = resolve; }) };
  turns.set(messageId, launch);
  if (turns.size > maxTurns) turns.delete(turns.keys().next().value!);
  const finish = (outcome: AppLaunchOutcome): void => {
    launch.outcome = outcome;
    settle(outcome);
  };
  void launching.run(launch, async () => open())
    .then(finish, () => finish({ state: 'unknown', message: unknownAppLaunch(app) }));
  return launch;
}

export function appLaunchOutcome(
  app: string, outcome: 'ok' | 'refused' | 'error', result: unknown,
): AppLaunchOutcome {
  const value = typeof result === 'object' && result !== null ? result as Record<string, unknown> : {};
  if (outcome === 'ok') return { state: 'opened', receipt: value };
  const reason = outcome === 'refused' ? value.refused : value.outcomeUnknown === true ? undefined : value.failure;
  if (outcome === 'refused' || typeof reason === 'string') {
    return {
      state: 'refused',
      message: `I could not open ${app}: ${typeof reason === 'string' ? reason : 'the PC refused it.'}`,
    };
  }
  return { state: 'unknown', message: unknownAppLaunch(app) };
}

/** What the turn that does the rest of the message is told. */
export const appLaunchNote = (app: string): string =>
  `[Opening ${app} for this message now. Not confirmed yet. Do not open it again. Do the rest of Dan's request.]`;

/** What Dan must be told once the launch has settled; nothing when the app opened. */
export const appLaunchProblem = (outcome: AppLaunchOutcome): string | undefined =>
  outcome.state === 'opened' ? undefined : outcome.message;

/** The launch a PC call of this turn must wait for: the turn's own, unless this call is that launch. */
export function turnAppLaunch(scope: object | undefined): AppLaunch | undefined {
  const turn = currentConfirmationTurn();
  if (!turn || !scope) return undefined;
  const launch = launches.get(scope)?.get(turn);
  return launch === launching.getStore() ? undefined : launch;
}

export const afterAppLaunch = <T>(launch: AppLaunch, run: () => T): T => earlierLaunch.run(launch, run);

export const isLaunchingApp = (): boolean => launching.getStore() !== undefined;

// A maker's name in front or a trailing "app"/"browser" does not change which app is meant.
const makers = new Set(['google', 'microsoft', 'mozilla', 'apple', 'adobe']);
const kinds = new Set(['app', 'appen', 'browser', 'browseren']);

function appKey(name: string): string {
  const words = name.toLowerCase().replace(/\.exe$/u, '').match(/[\p{L}\p{N}]+/gu) ?? [];
  const named = words.filter((word, index) =>
    !(index === 0 && makers.has(word)) && !(index === words.length - 1 && kinds.has(word)));
  return (named.length ? named : words).join('');
}

export function isSameApp(first: string, second: string): boolean {
  const key = appKey(first);
  return key !== '' && key === appKey(second);
}

/**
 * The answer to a PC call that asks again for the app this turn already launched: its receipt, or the unknown outcome,
 * which is never retried. Undefined means the call may run, also when it switches back from another window.
 */
export function repeatedAppOpen(app: string, heldWindowId: () => string | undefined): Record<string, unknown> | undefined {
  const launch = earlierLaunch.getStore();
  const outcome = launch?.outcome;
  if (!launch || !outcome || outcome.state === 'refused') return undefined;
  const receipt = outcome.state === 'opened' ? outcome.receipt : undefined;
  if (!isSameApp(app, launch.app) && !(typeof receipt?.app === 'string' && isSameApp(app, receipt.app))) return undefined;
  if (outcome.state === 'unknown') throw new ToolFailure(outcome.message, { outcomeUnknown: true });
  const held = heldWindowId();
  if (held && typeof receipt!.windowId === 'string' && receipt!.windowId !== held) return undefined;
  return { ...receipt, alreadyOpened: true };
}
