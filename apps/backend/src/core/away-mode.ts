import { presenceModes, type PresenceMode, type PresenceSource } from '@jarvis/contracts';

export { presenceModes };
export type { PresenceMode };
export type AwayModeSource = PresenceSource;

export interface AwayModeState {
  mode: PresenceMode;
  source: AwayModeSource;
  changedAt: string | null;
}

export type AwayModeSetResult = AwayModeState & { ignored?: 'recent_manual' };

export interface AwayModeStore {
  read(): Promise<AwayModeState>;
  set(mode: PresenceMode, source?: AwayModeSource, at?: Date): Promise<AwayModeSetResult>;
  markPresent(at?: Date): Promise<AwayModeState>;
}

export const defaultAwayModeState: AwayModeState = {
  mode: 'present',
  source: 'manual',
  changedAt: null,
};

function validDate(candidate: unknown): candidate is string | null {
  return candidate === null || (typeof candidate === 'string' && Number.isFinite(Date.parse(candidate)));
}

function isPresenceMode(value: unknown): value is PresenceMode {
  return typeof value === 'string' && (presenceModes as readonly string[]).includes(value);
}

function isAwayModeSource(value: unknown): value is AwayModeSource {
  return value === 'manual' || value === 'device' || value === 'jarvis' || value === 'browser';
}

export function parseAwayModeState(value: unknown): AwayModeState {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return { ...defaultAwayModeState };
  const state = value as Record<string, unknown>;
  if (isPresenceMode(state.mode) && isAwayModeSource(state.source) && validDate(state.changedAt)) {
    return { mode: state.mode, source: state.source, changedAt: state.changedAt };
  }
  if (typeof state.away === 'boolean' && validDate(state.changedAt)) {
    const source = state.source === 'browser' ? 'browser' : state.source === 'jarvis' ? 'jarvis' : 'manual';
    return { mode: state.away ? 'away' : 'present', source, changedAt: state.changedAt };
  }
  return { ...defaultAwayModeState };
}

export function isLegacyAwayModeState(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const state = value as Record<string, unknown>;
  return typeof state.away === 'boolean' && validDate(state.changedAt) &&
    (state.source === undefined || state.source === null || state.source === 'manual' ||
      state.source === 'teams_presence' || state.source === 'browser') &&
    (!Object.hasOwn(state, 'presenceAwaySince') || validDate(state.presenceAwaySince)) &&
    Object.keys(state).every((key) => ['away', 'source', 'changedAt', 'presenceAwaySince'].includes(key));
}

function iso(at: Date): string {
  if (!Number.isFinite(at.getTime())) throw new TypeError('Invalid presence-mode time');
  return at.toISOString();
}

export function setPresenceMode(
  previous: AwayModeState,
  mode: PresenceMode,
  source: AwayModeSource,
  at: Date,
): AwayModeState {
  if (!isPresenceMode(mode)) throw new TypeError('Presence mode is invalid');
  const changed = previous.mode !== mode;
  const refreshSource = source === 'manual' || source === 'device';
  return {
    mode,
    source: changed || refreshSource ? source : previous.source,
    changedAt: changed || refreshSource ? iso(at) : previous.changedAt,
  };
}

export function updatePresenceMode(
  previous: AwayModeState,
  mode: PresenceMode,
  source: AwayModeSource,
  at: Date,
): { state: AwayModeState; ignored?: 'recent_manual' } {
  const manualChangedAt = previous.source === 'manual' && previous.changedAt !== null
    ? Date.parse(previous.changedAt)
    : Number.NaN;
  if (source === 'device' && Number.isFinite(manualChangedAt) &&
      at.getTime() - manualChangedAt < 2 * 60 * 60 * 1000) {
    return { state: previous, ignored: 'recent_manual' };
  }
  return { state: setPresenceMode(previous, mode, source, at) };
}
