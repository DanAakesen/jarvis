export const maxPriorityPolicyLength = 4_000;
export const minPriorityPolicyLength = 20;

const defaultRules = [
  'What matters to the owner, most important first.',
  '1. Things that just happened come first. A mail, a calendar change or a reminder from the last hours beats anything older.',
  '2. Anything that concerns the owner directly, such as their mail, calendar and reminders, matters more than automated activity.',
  '3. P0 items in the Vault matter. A change to the P0 note, or to a note marked critical, should reach the owner the same day.',
  '4. Things in the past lose priority. An event whose subject has already happened is rarely worth a message.',
  '5. Very little from GitHub matters. Pushes, workflow runs and routine repository activity score low. A failed deployment, or an event that carries a high importance marker, is the exception.',
] as const;
const oldClosing = 'Everything else scores low unless the track record shows that the owner found similar events useful.';

const defaultClosing = 'Judge what changes the next move against the current picture. A new concern can matter even without a match. Rank the rest low.';
/** Owner-editable text that says what matters, plus the numbers the code applies. The screen also supplies the current watch picture. */
export const DEFAULT_PRIORITY_POLICY_TEXT = [
  ...defaultRules,
  '6. A mail that confirms or changes something dated in the coming days, such as a booking, reservation, appointment, travel, or a payment or cancellation deadline, scores at least 60, also when the sender is automated.',
  defaultClosing,
].join('\n');

/**
 * Earlier built-in defaults, word for word. A stored policy whose text is still one of them was never edited by the owner, so
 * reading it stores the current default as a new version (#2263); a policy the owner edited is never touched.
 */
const previousDefaultTexts: readonly string[] = [
  [...defaultRules, oldClosing].join('\n'), DEFAULT_PRIORITY_POLICY_TEXT.replace(defaultClosing, oldClosing),
  [...defaultRules, defaultClosing].join('\n'),
];
export const isPreviousDefaultPolicyText = (text: string): boolean => previousDefaultTexts.includes(text);

/**
 * Every whole-number setting in one table: its policy column, its range and its default. Validation, parsing, the
 * SQL store and the settings API all read this table, so a number cannot be a constant in one place and a setting in another.
 */
export const priorityNumericFields = {
  /** Minutes after the target during which an unclaimed event loses half of its score. */
  halfLifeMinutes: { column: 'half_life_minutes', min: 15, max: 10_080, default: 360 },
  /** Events whose score is below this are closed without a turn, when a stored model score allows it. */
  floorScore: { column: 'floor_score', min: 0, max: 90, default: 10 },
  /**
   * Events scored by the model from the floor up to this wait to go along with the next full wake or scheduled look; at or
   * above it they wake PI now. 0 makes every event wake PI; the decay guard and screened scheduled looks stay.
   */
  wakeScore: { column: 'wake_score', min: 0, max: 100, default: 50 },
  /** Minutes an event may wait before it starts to lose score, and the line after which a claim counts as late. */
  targetMinutes: { column: 'target_minutes', min: 15, max: 1_440, default: 120 },
  /** Events of one class and group below the ceiling collapse into one summary once this many are waiting. */
  burstMinCount: { column: 'burst_min_count', min: 3, max: 50, default: 5 },
  burstCeilingScore: { column: 'burst_ceiling_score', min: 0, max: 100, default: 35 },
  /** Minutes ahead that count as soon, for the general-signal order used when the model cannot score. */
  soonMinutes: { column: 'soon_minutes', min: 15, max: 1_440, default: 120 },
  /** An event whose subject passed more recently than this is ranked low but never closed. */
  pastCloseMinutes: { column: 'past_close_minutes', min: 0, max: 10_080, default: 720 },
  /** How far back the track record looks, so a class that stops reaching the owner is judged fresh again. */
  historyDays: { column: 'history_days', min: 1, max: 90, default: 14 },
  /** The general-signal order used when the model cannot score: a base and what each signal adds or removes. */
  fallbackBase: { column: 'fallback_base', min: 0, max: 60, default: 20 },
  fallbackOwnerDirect: { column: 'fallback_owner_direct', min: 0, max: 60, default: 30 },
  fallbackCritical: { column: 'fallback_critical', min: 0, max: 80, default: 40 },
  fallbackHigh: { column: 'fallback_high', min: 0, max: 80, default: 25 },
  fallbackLow: { column: 'fallback_low', min: -50, max: 0, default: -10 },
  fallbackSoon: { column: 'fallback_soon', min: 0, max: 60, default: 25 },
  fallbackToday: { column: 'fallback_today', min: 0, max: 60, default: 15 },
  /** The most a track record moves a score, in either direction. */
  fallbackHistory: { column: 'fallback_history', min: 0, max: 30, default: 15 },
} as const;

export type PriorityNumericField = keyof typeof priorityNumericFields;
export const priorityNumericFieldNames = Object.keys(priorityNumericFields) as PriorityNumericField[];

export type PriorityPolicySettings = { readonly text: string } & { readonly [Field in PriorityNumericField]: number };

export interface PriorityPolicy extends PriorityPolicySettings {
  /** Starts at 1 and grows with every change, so a stored decision can name the policy that produced it. */
  readonly version: number;
  readonly updatedAt: Date;
}

export type PriorityPolicyPatch = Partial<PriorityPolicySettings>;

export const priorityPolicyLimits = Object.fromEntries(
  priorityNumericFieldNames.map((field) => [field, { min: priorityNumericFields[field].min, max: priorityNumericFields[field].max }]),
) as { readonly [Field in PriorityNumericField]: { readonly min: number; readonly max: number } };

export function defaultPriorityPolicySettings(): PriorityPolicySettings {
  const numbers = Object.fromEntries(
    priorityNumericFieldNames.map((field) => [field, priorityNumericFields[field].default]),
  ) as { [Field in PriorityNumericField]: number };
  return { text: DEFAULT_PRIORITY_POLICY_TEXT, ...numbers };
}

/** The numbers for one policy as a plain object, for the settings response and the log. */
export function priorityNumbers(policy: PriorityPolicySettings): { [Field in PriorityNumericField]: number } {
  return Object.fromEntries(priorityNumericFieldNames.map((field) => [field, policy[field]])) as { [Field in PriorityNumericField]: number };
}

export class PriorityPolicyInvalidError extends Error {
  constructor(readonly field: keyof PriorityPolicySettings) {
    super(`Invalid priority policy field: ${field}`);
  }
}

export class PriorityPolicyConflictError extends Error {
  constructor() { super('The priority policy changed'); }
}

/** Returns a clean patch or throws for the first invalid field. Numbers are whole and inside their limits. */
export function validatePriorityPolicyPatch(patch: PriorityPolicyPatch): PriorityPolicyPatch {
  const clean: { -readonly [Key in keyof PriorityPolicySettings]?: PriorityPolicySettings[Key] } = {};
  if (patch.text !== undefined) {
    const text = patch.text.replace(/\r\n?/gu, '\n').trim();
    if (text.length < minPriorityPolicyLength || text.length > maxPriorityPolicyLength ||
        /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(text.replace(/\n/gu, ''))) throw new PriorityPolicyInvalidError('text');
    clean.text = text;
  }
  for (const field of priorityNumericFieldNames) {
    const value = patch[field];
    if (value === undefined) continue;
    const { min, max } = priorityNumericFields[field];
    if (!Number.isInteger(value) || value < min || value > max) throw new PriorityPolicyInvalidError(field);
    clean[field] = value;
  }
  return clean;
}

export function priorityPolicyChanged(current: PriorityPolicySettings, patch: PriorityPolicyPatch): boolean {
  return (Object.keys(patch) as (keyof PriorityPolicySettings)[]).some((field) => patch[field] !== current[field]);
}

/** Reads an untrusted object into a typed patch: right types only, no unknown keys and at least one field. Ranges are checked on update. */
export function parsePriorityPolicyPatch(
  value: unknown,
  extraKeys: readonly string[] = [],
  /** Owner-facing controls change what matters in words; the scoring numbers are an internal tuning surface. */
  textOnly = false,
): PriorityPolicyPatch | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const body = value as Record<string, unknown>;
  if (Object.keys(body).some((key) => key !== 'text' && !extraKeys.includes(key) &&
      (textOnly || !Object.hasOwn(priorityNumericFields, key)))) return undefined;
  const patch: { -readonly [Key in keyof PriorityPolicySettings]?: PriorityPolicySettings[Key] } = {};
  if (Object.hasOwn(body, 'text')) {
    if (typeof body.text !== 'string') return undefined;
    patch.text = body.text;
  }
  for (const field of priorityNumericFieldNames) {
    if (!Object.hasOwn(body, field)) continue;
    const entry = body[field];
    if (typeof entry !== 'number' || !Number.isInteger(entry)) return undefined;
    patch[field] = entry;
  }
  return Object.keys(patch).length > 0 ? patch : undefined;
}

/** Append-only: every change is a new version and old versions stay readable, so decisions can be traced. */
export interface PriorityPolicyStore {
  /**
   * The current version. The first read stores the built-in default as version 1, and a read of an unedited earlier default
   * stores the current default as the next version.
   */
  current(): Promise<PriorityPolicy>;
  at(version: number): Promise<PriorityPolicy | undefined>;
  /** Stores a new version when the patch changes anything. A stale `expectedVersion` is refused. */
  update(patch: PriorityPolicyPatch, expectedVersion: number | undefined, now: Date): Promise<PriorityPolicy>;
}

export function createMemoryPriorityPolicyStore(): PriorityPolicyStore {
  const versions: PriorityPolicy[] = [];
  const seed = (now: Date): PriorityPolicy => {
    if (versions.length === 0) versions.push({ ...defaultPriorityPolicySettings(), version: 1, updatedAt: now });
    return versions.at(-1)!;
  };
  return {
    async current() {
      const now = new Date();
      const current = seed(now);
      if (isPreviousDefaultPolicyText(current.text)) {
        versions.push({ ...current, text: DEFAULT_PRIORITY_POLICY_TEXT, version: current.version + 1, updatedAt: now });
      }
      return { ...versions.at(-1)! };
    },
    async at(version) {
      seed(new Date());
      const found = versions.find((entry) => entry.version === version);
      return found ? { ...found } : undefined;
    },
    async update(patch, expectedVersion, now) {
      const clean = validatePriorityPolicyPatch(patch);
      const current = seed(now);
      if (expectedVersion !== undefined && expectedVersion !== current.version) throw new PriorityPolicyConflictError();
      if (!priorityPolicyChanged(current, clean)) return { ...current };
      const next: PriorityPolicy = { ...current, ...clean, version: current.version + 1, updatedAt: now };
      versions.push(next);
      return { ...next };
    },
  };
}
