/**
 * Apps opened directly for a message, also while PI handles the whole request. Each launch is reserved for that message,
 * so an app is opened once and PC work of the same turn starts after the receipts.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { currentConfirmationTurn } from './owner-interactions.js';
import { ToolFailure, ToolRefusal } from './tool-registry.js';

const maxTurns = 64;

/** `blocked`: never sent, because an app it had to follow did not open or the turn was stopped first. */
export type AppLaunchOutcome =
  | { readonly state: 'opened'; readonly receipt: Readonly<Record<string, unknown>> }
  | { readonly state: 'refused' | 'unknown' | 'blocked'; readonly message: string };

export interface AppLaunch {
  /** Dan's words for the app. */
  readonly app: string;
  readonly settled: Promise<AppLaunchOutcome>;
  outcome?: AppLaunchOutcome;
}

// Keyed by the server's tool ledger, so separate servers never share a turn.
const launches = new WeakMap<object, Map<string, AppLaunch[]>>();
const launching = new AsyncLocalStorage<AppLaunch>();
const earlierLaunches = new AsyncLocalStorage<readonly AppLaunch[]>();

const unknownAppLaunch = (app: string): string =>
  `${app} may or may not have opened. Check your PC before asking again.`;

export const listedApps = (apps: readonly string[]): string =>
  apps.length < 2 ? apps.join('') : `${apps.slice(0, -1).join(', ')} and ${apps.at(-1)}`;

/** Starts a launch of this app for the message without waiting for it, or returns the one the message already has. */
export function startAppLaunch(
  scope: object, messageId: string, app: string, open: () => Promise<AppLaunchOutcome>,
): AppLaunch {
  let turns = launches.get(scope);
  if (!turns) launches.set(scope, turns = new Map());
  let started = turns.get(messageId);
  const existing = started?.find((launch) => isSameApp(app, launch.app));
  if (existing) return existing;
  if (!started) {
    turns.set(messageId, started = []);
    if (turns.size > maxTurns) turns.delete(turns.keys().next().value!);
  }
  let settle!: (outcome: AppLaunchOutcome) => void;
  const launch: AppLaunch = { app, settled: new Promise((resolve) => { settle = resolve; }) };
  started.push(launch);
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
  // A PC app too old to make a new document refused before it opened anything.
  if (outcome === 'ok' && value.newDocument === false && value.opened !== true && typeof value.note === 'string') {
    return { state: 'refused', message: `I could not open ${app}: ${value.note}` };
  }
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

/**
 * Waits for the receipts of the launches an app has to follow. Returns why it must not be sent, or undefined when it may.
 * `needsSuccess` false means only the order matters, so an earlier failure does not hold it back.
 */
export async function heldAppLaunch(
  app: string, earlier: readonly (AppLaunch | undefined)[], needsSuccess: boolean, signal: AbortSignal,
): Promise<AppLaunchOutcome | undefined> {
  const settled = Promise.all(earlier.map((launch) => launch?.settled));
  let stop!: () => void;
  const stopped = new Promise<void>((resolve) => { stop = resolve; });
  signal.addEventListener('abort', stop, { once: true });
  try {
    if (!signal.aborted) await Promise.race([settled, stopped]);
  } finally {
    signal.removeEventListener('abort', stop);
  }
  if (signal.aborted) return { state: 'blocked', message: `I did not open ${app}: it was stopped before its turn.` };
  const outcomes = await settled;
  const failed = outcomes.findIndex((outcome) => outcome?.state !== 'opened');
  if (!needsSuccess || failed < 0) return undefined;
  const before = earlier[failed]?.app ?? 'an earlier app';
  return {
    state: 'blocked',
    message: `I did not open ${app} because ${before} ${outcomes[failed]?.state === 'unknown' ? 'may not have opened' : 'did not open'}.`,
  };
}

/** What the turn that does the rest of the message is told. */
export function appLaunchNote(apps: readonly string[], newDocuments: readonly string[], confirmedDocument: boolean): string {
  const receipt = confirmedDocument && newDocuments.length === 1
    ? JSON.stringify({ tool: 'pc_open', outcome: 'ok', result: { app: newDocuments[0], opened: true, newDocument: true } })
    : undefined;
  return (receipt ? `[${receipt} ` : `[Opening ${listedApps(apps)} for this message now. Not confirmed yet. `) +
    `Do not open ${apps.length > 1 ? 'them' : 'it'} again. Do the rest of Dan's request. ` +
    (newDocuments.length
      ? (receipt ? 'Type only there. ' : `A new empty document is being made in ${listedApps(newDocuments)}; type only there. `) +
        `pc_open with newDocument true returns that document without opening another.]`
      : `Only when text must go into a new, empty document there, pc_open that app with newDocument true first.]`);
}

/** What Dan must be told once every launch has settled; nothing when all the apps opened. */
export async function appLaunchProblem(started: readonly AppLaunch[]): Promise<string | undefined> {
  const outcomes = await Promise.all(started.map((launch) => launch.settled));
  return outcomes.flatMap((outcome) => outcome.state === 'opened' ? [] : [outcome.message]).join(' ') || undefined;
}

/** The launches a PC call of this turn must wait for: the turn's own, unless this call is one of them. */
export function turnAppLaunches(scope: object | undefined): readonly AppLaunch[] {
  const turn = currentConfirmationTurn();
  if (!turn || !scope || launching.getStore()) return [];
  return [...launches.get(scope)?.get(turn) ?? []];
}

export const afterAppLaunches = <T>(started: readonly AppLaunch[], run: () => T): T => earlierLaunches.run(started, run);

export const isLaunchingApp = (): boolean => launching.getStore() !== undefined;

// A maker's name in front or a trailing "app"/"browser" does not change which app is meant.
const makers = new Set(['google', 'microsoft', 'mozilla', 'apple', 'adobe']);
const kinds = new Set(['app', 'appen', 'browser', 'browseren']);
// What Danish Windows calls an app, where its process has another name.
const localNames = new Map([['notesblok', 'notepad']]);

function appKey(name: string): string {
  // "+" and "#" are part of a name ("Notepad++", "C#"); as the PC host does, read them as the words Dan says for them.
  const words = name.toLowerCase().replace(/\.exe$/u, '').replaceAll('+', 'plus').replaceAll('#', 'sharp')
    .match(/[\p{L}\p{N}]+/gu) ?? [];
  const named = words.filter((word, index) =>
    !(index === 0 && makers.has(word)) && !(index === words.length - 1 && kinds.has(word)));
  const key = (named.length ? named : words).join('');
  return localNames.get(key) ?? key;
}

export function isSameApp(first: string, second: string): boolean {
  const key = appKey(first);
  return key !== '' && key === appKey(second);
}

/**
 * The answer to a PC call that asks again for an app this turn already launched: its receipt, or the unknown outcome,
 * which is never retried. When another window is held, `switchTo` names that app's window, so it is brought forward
 * instead of launched again. Undefined means the call may run.
 */
export function repeatedAppOpen(
  app: string, heldWindowId: () => string | undefined,
): { readonly receipt: Record<string, unknown> } | { readonly switchTo: string } | undefined {
  const outcome = earlierLaunches.getStore()?.find((launch) => isSameApp(app, launch.app) ||
    launch.outcome?.state === 'opened' && typeof launch.outcome.receipt.app === 'string' &&
      isSameApp(app, launch.outcome.receipt.app))?.outcome;
  if (!outcome || outcome.state === 'refused') return undefined;
  if (outcome.state === 'blocked') throw new ToolRefusal(outcome.message);
  if (outcome.state !== 'opened') throw new ToolFailure(outcome.message, { outcomeUnknown: true });
  const held = heldWindowId();
  const windowId = outcome.receipt.windowId;
  if (held && typeof windowId === 'string' && windowId !== held) return { switchTo: windowId };
  return { receipt: { ...outcome.receipt, alreadyOpened: true } };
}
