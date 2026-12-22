/** Internal queue controls. Historical policy text is never loaded. */
export const priorityNumericFields = {
  /** Minutes after the target during which an unclaimed event loses half of its score. */
  halfLifeMinutes: { column: 'half_life_minutes', default: 360 },
  /** Events whose score is below this are closed without a turn, when a stored model score allows it. */
  floorScore: { column: 'floor_score', default: 10 },
  /**
   * Events scored by the model from the floor up to this wait to go along with the next full wake or scheduled look; at or
   * above it they wake PI now. 0 makes every event wake PI; the decay guard and screened scheduled looks stay.
   */
  wakeScore: { column: 'wake_score', default: 50 },
  /** Minutes an event may wait before it starts to lose score, and the line after which a claim counts as late. */
  targetMinutes: { column: 'target_minutes', default: 120 },
  /** Events of one class and group below the ceiling collapse into one summary once this many are waiting. */
  burstMinCount: { column: 'burst_min_count', default: 5 },
  burstCeilingScore: { column: 'burst_ceiling_score', default: 35 },
  /** Minutes ahead that count as soon, for the general-signal order used when the model cannot score. */
  soonMinutes: { column: 'soon_minutes', default: 120 },
  /** An event whose subject passed more recently than this is ranked low but never closed. */
  pastCloseMinutes: { column: 'past_close_minutes', default: 720 },
  /** How far back the track record looks, so a class that stops reaching the owner is judged fresh again. */
  historyDays: { column: 'history_days', default: 14 },
  /** The general-signal order used when the model cannot score: a base and what each signal adds or removes. */
  fallbackBase: { column: 'fallback_base', default: 20 },
  fallbackOwnerDirect: { column: 'fallback_owner_direct', default: 30 },
  fallbackCritical: { column: 'fallback_critical', default: 40 },
  fallbackHigh: { column: 'fallback_high', default: 25 },
  fallbackLow: { column: 'fallback_low', default: -10 },
  fallbackSoon: { column: 'fallback_soon', default: 25 },
  fallbackToday: { column: 'fallback_today', default: 15 },
  /** The most a track record moves a score, in either direction. */
  fallbackHistory: { column: 'fallback_history', default: 15 },
} as const;

export type PriorityNumericField = keyof typeof priorityNumericFields;
export const priorityNumericFieldNames = Object.keys(priorityNumericFields) as PriorityNumericField[];

export type PriorityPolicySettings = { readonly [Field in PriorityNumericField]: number };

export interface PriorityPolicy extends PriorityPolicySettings {
  /** Starts at 1 and grows with every change, so a stored decision can name the policy that produced it. */
  readonly version: number;
  readonly updatedAt: Date;
}

export function defaultPriorityPolicySettings(): PriorityPolicySettings {
  return Object.fromEntries(
    priorityNumericFieldNames.map((field) => [field, priorityNumericFields[field].default]),
  ) as PriorityPolicySettings;
}

export interface PriorityPolicyStore {
  current(): Promise<PriorityPolicy>;
}

export function createMemoryPriorityPolicyStore(): PriorityPolicyStore {
  const policy = { ...defaultPriorityPolicySettings(), version: 1, updatedAt: new Date() };
  return { current: async () => ({ ...policy }) };
}
