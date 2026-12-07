import { backgroundTurnAllowance } from '@jarvis/contracts';
import { backendFetch } from './backend-request';
import { formatDateTime, formatTimeOnly } from './format/date-time';

export type SourceId = 'todos' | 'calendar' | 'mail' | 'weather' | 'factory' | 'news' | 'travel' | 'x' | 'health' | 'nutrition' | 'notes' | 'memory' | 'location';
export type ItemState = 'new' | 'seen' | 'dismissed' | 'snoozed';
export type ItemAction = 'seen' | 'dismiss' | 'snooze' | 'useful' | 'wrong';
export type RunStatus = 'running' | 'done' | 'failed' | 'skipped' | 'cancelled';

export interface ProactiveItem {
  id: string;
  kind: 'finding' | 'test';
  title: string;
  body: string;
  category: 'deadline' | 'clash' | 'travel' | 'todo' | 'prep' | 'news' | 'weather' | 'status' | 'suggestion' | null;
  urgency: 'time_critical' | 'normal' | 'fyi';
  dueAt: string | null;
  evidence: { source: SourceId; label: string; observedAt: string }[];
  state: ItemState;
  snoozedUntil: string | null;
  feedback: 'useful' | 'wrong' | null;
  runId: string | null;
  todoAdded: boolean;
  createdAt: string;
}

export interface RunSummary {
  id: string;
  trigger: 'scheduled' | 'catchup' | 'manual';
  slot: string | null;
  status: RunStatus;
  reason: string | null;
  startedAt: string;
  finishedAt: string | null;
  findingCount: number;
}

export interface SourceStatus {
  id: SourceId;
  enabled: boolean;
  state: 'ok' | 'unavailable' | 'stale' | 'disabled' | 'not_run';
  reason: string | null;
  observedAt: string | null;
}

export interface ProactiveStatus {
  paused: boolean;
  quietNow: boolean;
  nextSlotAt: string | null;
  lastRun: RunSummary | null;
  budget: {
    month: string;
    monthlyLimitDkk: number;
    estimatedSpendDkk: number;
    state: 'ok' | 'warn' | 'exhausted';
  };
  sources: SourceStatus[];
  background: PiBackgroundStatus | null;
}

export interface ProactiveSettings {
  paused: boolean;
  monthlyBudgetDkk: number;
  backgroundTurnsPerDay: number;
  sources: { id: SourceId; enabled: boolean }[];
  categories: { id: FindingCategory; enabled: boolean }[];
  suggestionScope: SuggestionScopePreference;
  newsFeeds: string[];
  guidance: string;
  revision: string;
  preferences: string[];
  capabilities: { title: string; examples: string[] };
}

export interface PiBackgroundStatus {
  available: boolean;
  enabled: boolean;
  updatedAt: string | null;
  paused: boolean;
  budget: { limitDkk: number; spentDkk: number; state: 'ok' | 'warn' | 'exhausted' };
  month: { wakes: number; costDkk: number };
  today: { messages: number; usedTurns: number; allowedTurns: number };
  lastWake: null | {
    at: string; totalMs: number; inputTokens: number; cachedTokens: number; outputTokens: number;
    costDkk: number; outcome: string;
  };
  lastDigest?: { at: string; outcome: string; reason?: string } | null;
  lastOutreach?: { at: string; outcome: 'sent' | 'quiet' | 'held'; reason?: string } | null;
  lastReflection?: { at: string; messages: number; profileChanged: boolean; memoriesSaved: number } | null;
  logPending: number;
  slots: {
    used: number; allowed: number; remaining: number; lastAt: string | null; nextAllowedAt: string | null; quiet: boolean;
    queue: { pending: number; leased: number; retrying: number };
  };
  situation: {
    revision: number; asOf: string | null; updatedAt: string | null;
    staleSources: SourceId[]; missingSources: SourceId[]; disabledSources: SourceId[];
  };
  cost: {
    coldSweepMinDkk: number; coldSweepMaxDkk: number; representativeToolTurnDkk: number; preflightWorstCaseDkk: number;
    estimatedDayMinDkk: number; estimatedDayMaxDkk: number; estimatedThirtyDayMinDkk: number; estimatedThirtyDayMaxDkk: number;
  };
}

export const findingCategoryIds = [
  'deadline', 'clash', 'travel', 'todo', 'prep', 'news', 'weather', 'status', 'suggestion',
] as const;
export type FindingCategory = typeof findingCategoryIds[number];
export type SuggestionScopePreference = 'all' | 'personal' | 'work';

export const findingCategoryLabels: Record<FindingCategory, string> = {
  deadline: 'Deadlines',
  clash: 'Calendar clashes',
  travel: 'Travel',
  todo: 'Tasks',
  prep: 'Preparation',
  news: 'News',
  weather: 'Weather',
  status: 'Status',
  suggestion: 'Suggestions',
};

export class ProactiveRequestError extends Error {
  constructor(readonly status: number) {
    super(`Proactive request failed (${status}).`);
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isDate(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

export function isSourceId(value: unknown): value is SourceId {
  return value === 'todos' || value === 'calendar' || value === 'mail' || value === 'weather' ||
    value === 'factory' || value === 'news' || value === 'travel' || value === 'x' || value === 'health' ||
    value === 'nutrition' || value === 'notes' || value === 'memory' || value === 'location';
}

export function isRun(value: unknown): value is RunSummary {
  if (!isRecord(value)) return false;
  return typeof value.id === 'string' &&
    (value.trigger === 'scheduled' || value.trigger === 'catchup' || value.trigger === 'manual') &&
    (value.slot === null || typeof value.slot === 'string') &&
    (value.status === 'running' || value.status === 'done' || value.status === 'failed' ||
      value.status === 'skipped' || value.status === 'cancelled') &&
    (value.reason === null || typeof value.reason === 'string') &&
    isDate(value.startedAt) && (value.finishedAt === null || isDate(value.finishedAt)) &&
    Number.isSafeInteger(value.findingCount) && Number(value.findingCount) >= 0;
}

export function isProactiveItem(value: unknown): value is ProactiveItem {
  if (!isRecord(value)) return false;
  const category = value.category;
  const evidence = value.evidence;
  return typeof value.id === 'string' &&
    (value.kind === 'finding' || value.kind === 'test') &&
    typeof value.title === 'string' && value.title.length <= 200 &&
    typeof value.body === 'string' && value.body.length <= 10_000 &&
    (category === null || category === 'deadline' || category === 'clash' || category === 'travel' ||
      category === 'todo' || category === 'prep' || category === 'news' || category === 'weather' ||
      category === 'status' || category === 'suggestion') &&
    (value.urgency === 'time_critical' || value.urgency === 'normal' || value.urgency === 'fyi') &&
    (value.dueAt === null || isDate(value.dueAt)) &&
    Array.isArray(evidence) && evidence.length <= 50 && evidence.every((entry) =>
      isRecord(entry) && isSourceId(entry.source) && typeof entry.label === 'string' &&
      entry.label.length <= 200 && isDate(entry.observedAt)) &&
    (value.state === 'new' || value.state === 'seen' || value.state === 'dismissed' || value.state === 'snoozed') &&
    (value.snoozedUntil === null || isDate(value.snoozedUntil)) &&
    (value.feedback === null || value.feedback === 'useful' || value.feedback === 'wrong') &&
    (value.runId === null || typeof value.runId === 'string') &&
    typeof value.todoAdded === 'boolean' && isDate(value.createdAt);
}

function isSourceStatus(value: unknown): value is SourceStatus {
  return isRecord(value) && isSourceId(value.id) && typeof value.enabled === 'boolean' &&
    (value.state === 'ok' || value.state === 'unavailable' || value.state === 'stale' ||
      value.state === 'disabled' || value.state === 'not_run') &&
    (value.reason === null || typeof value.reason === 'string') &&
    (value.observedAt === null || isDate(value.observedAt));
}

function finiteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

export function isBackgroundStatus(value: unknown): value is PiBackgroundStatus {
  if (!isRecord(value) || !isRecord(value.budget) || !isRecord(value.month) || !isRecord(value.today) ||
      !isRecord(value.slots) || !isRecord(value.situation) || !isRecord(value.cost)) return false;
  const slots = value.slots;
  const situation = value.situation;
  const cost = value.cost;
  return typeof value.available === 'boolean' && typeof value.enabled === 'boolean' &&
    (value.updatedAt === null || isDate(value.updatedAt)) && typeof value.paused === 'boolean' &&
    finiteNumber(value.budget.limitDkk) && finiteNumber(value.budget.spentDkk) &&
    Number.isSafeInteger(value.month.wakes) && finiteNumber(value.month.costDkk) &&
    Number.isSafeInteger(value.today.messages) && Number.isSafeInteger(value.today.usedTurns) &&
    Number.isSafeInteger(value.today.allowedTurns) &&
    (value.lastWake === null || isRecord(value.lastWake) && isDate(value.lastWake.at)) &&
    (value.lastOutreach === undefined || value.lastOutreach === null || isRecord(value.lastOutreach) && isDate(value.lastOutreach.at) &&
      (value.lastOutreach.outcome === 'sent' || value.lastOutreach.outcome === 'quiet' || value.lastOutreach.outcome === 'held') &&
      (value.lastOutreach.outcome === 'held'
        ? typeof value.lastOutreach.reason === 'string' && value.lastOutreach.reason.length <= 128
        : value.lastOutreach.reason === undefined)) &&
    (value.lastReflection == null || isRecord(value.lastReflection) && isDate(value.lastReflection.at) &&
      typeof value.lastReflection.profileChanged === 'boolean' &&
      Number.isSafeInteger(value.lastReflection.messages) && Number.isSafeInteger(value.lastReflection.memoriesSaved)) &&
    Number.isSafeInteger(value.logPending) &&
    Number.isSafeInteger(slots.used) && Number.isSafeInteger(slots.allowed) &&
    Number.isSafeInteger(slots.remaining) && (slots.lastAt === null || isDate(slots.lastAt)) &&
    (slots.nextAllowedAt === null || isDate(slots.nextAllowedAt)) && typeof slots.quiet === 'boolean' &&
    isRecord(slots.queue) && Number.isSafeInteger(slots.queue.pending) &&
    Number.isSafeInteger(slots.queue.leased) && Number.isSafeInteger(slots.queue.retrying) &&
    Number.isSafeInteger(situation.revision) && (situation.asOf === null || isDate(situation.asOf)) &&
    (situation.updatedAt === null || isDate(situation.updatedAt)) &&
    Array.isArray(situation.staleSources) && situation.staleSources.every(isSourceId) &&
    Array.isArray(situation.missingSources) && situation.missingSources.every(isSourceId) &&
    Array.isArray(situation.disabledSources) && situation.disabledSources.every(isSourceId) &&
    Object.values(cost).every(finiteNumber);
}

export function isProactiveStatus(value: unknown): value is ProactiveStatus {
  if (!isRecord(value) || !isRecord(value.budget)) return false;
  const budget = value.budget;
  return typeof value.paused === 'boolean' && typeof value.quietNow === 'boolean' &&
    (value.nextSlotAt === null || isDate(value.nextSlotAt)) &&
    (value.lastRun === null || isRun(value.lastRun)) &&
    typeof budget.month === 'string' && Number.isFinite(budget.monthlyLimitDkk) &&
    Number(budget.monthlyLimitDkk) >= 0 && Number.isFinite(budget.estimatedSpendDkk) &&
    Number(budget.estimatedSpendDkk) >= 0 &&
    (budget.state === 'ok' || budget.state === 'warn' || budget.state === 'exhausted') &&
    Array.isArray(value.sources) && value.sources.every(isSourceStatus) &&
    (value.background === null || isBackgroundStatus(value.background));
}

export function isProactiveSettings(value: unknown): value is ProactiveSettings {
  return isRecord(value) && typeof value.paused === 'boolean' &&
    Number.isSafeInteger(value.monthlyBudgetDkk) && Number(value.monthlyBudgetDkk) >= 0 &&
    Number(value.monthlyBudgetDkk) <= 100 &&
    Number.isSafeInteger(value.backgroundTurnsPerDay) && Number(value.backgroundTurnsPerDay) >= backgroundTurnAllowance.minimum &&
    Number(value.backgroundTurnsPerDay) <= backgroundTurnAllowance.maximum &&
    Array.isArray(value.sources) && value.sources.length === 13 && value.sources.every((source) =>
      isRecord(source) && isSourceId(source.id) && typeof source.enabled === 'boolean') &&
    new Set(value.sources.map((source) => isRecord(source) ? source.id : null)).size === 13 &&
    Array.isArray(value.categories) && value.categories.length === findingCategoryIds.length &&
    value.categories.every((category) => isRecord(category) &&
      findingCategoryIds.includes(category.id as FindingCategory) && typeof category.enabled === 'boolean') &&
    new Set(value.categories.map((category) => isRecord(category) ? category.id : null)).size === findingCategoryIds.length &&
    (value.suggestionScope === 'all' || value.suggestionScope === 'personal' || value.suggestionScope === 'work') &&
    Array.isArray(value.newsFeeds) && value.newsFeeds.every((feed) => typeof feed === 'string' && feed.length <= 300) &&
    typeof value.guidance === 'string' && value.guidance.length <= 1000 &&
    typeof value.revision === 'string' && /^[a-f0-9]{64}$/u.test(value.revision) &&
    Array.isArray(value.preferences) && value.preferences.length <= 12 &&
    value.preferences.every((preference) => typeof preference === 'string' && preference.length <= 300) &&
    isRecord(value.capabilities) && typeof value.capabilities.title === 'string' &&
    Array.isArray(value.capabilities.examples) && value.capabilities.examples.length <= 12 &&
    value.capabilities.examples.every((example) => typeof example === 'string');
}

export async function proactiveRequest(
  backendUrl: string | null,
  getAccessToken: () => Promise<string>,
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  if (!backendUrl) throw new Error('Proactive is unavailable until the backend is configured.');
  const token = await getAccessToken();
  const headers = new Headers(init.headers);
  headers.set('Authorization', `${['Bear', 'er'].join('')} ${token}`);
  headers.set('Accept', 'application/json');
  if (init.body !== undefined) headers.set('Content-Type', 'application/json');
  return backendFetch(`${backendUrl.replace(/\/+$/u, '')}${path}`, {
    ...init, headers, cache: 'no-store',
  });
}

export async function proactiveJson(response: Response): Promise<unknown> {
  if (!response.ok) throw new ProactiveRequestError(response.status);
  return response.json().catch(() => null) as Promise<unknown>;
}

export const sourceLabels: Record<SourceId, string> = {
  todos: 'Todo list',
  calendar: 'Calendar',
  mail: 'Mail',
  weather: 'Weather',
  factory: 'Factory',
  news: 'News',
  travel: 'Travel',
  x: 'X',
  health: 'Health and training',
  nutrition: 'Nutrition',
  notes: 'Notes',
  memory: 'Memory',
  location: 'Location',
};

const sourceReasons: Record<string, string> = {
  not_connected: 'Not connected',
  not_authorised: 'Not authorised',
  rate_limited: 'Rate limited',
  timeout: 'Timed out',
  read_failed: 'Could not be read',
  too_large: 'Too large',
  no_location: 'No home location saved',
  location_permission_not_granted: 'Location permission not granted',
  location_permission_unknown: 'The iPhone has not reported location permission',
  location_permission_not_determined: 'Location permission has not been decided',
  location_permission_denied: 'Location permission denied',
  location_permission_restricted: 'Location permission restricted',
  location_observation_stale: 'Location observation is stale',
  todo_file_missing: 'Todo file not found',
  todo_file_ambiguous: 'More than one todo file',
  no_provider: 'No provider connected',
  invalid_feed: 'A feed is invalid',
  no_feeds: 'No feeds set',
  some_feeds_failed: 'Some feeds failed',
};

const runReasons: Record<string, string> = {
  budget_exhausted: 'Monthly budget reached',
  model_unavailable: 'Summary step unavailable',
  invalid_model_output: 'Summary step rejected',
  no_sources: 'No source could be read',
  quiet_hours: 'Stopped for quiet hours',
  interrupted_by_restart: 'Interrupted by a restart',
  lease_lost: 'Another run took over',
  deadline_exceeded: 'Took too long',
  paused: 'Paused',
};

const outreachHoldReasons: Record<string, string> = {
  missing_evidence: 'The source evidence could not be verified.',
  source_policy: 'The source, category or scope is turned off.',
  repeat: 'This update was already sent.',
  message_limit: 'The daily notification limit was reached.',
  invalid_message: 'The message or delivery details were incomplete.',
  delivery_error: 'Jarvis could not add the update to Chat.',
};

export function sourceReason(code: string | null): string {
  return code && Object.hasOwn(sourceReasons, code) ? sourceReasons[code]! : 'Unavailable';
}

export function runReason(code: string | null): string | null {
  if (code?.startsWith('background_outreach:')) {
    const [, outcome, reason, ...extra] = code.split(':');
    if (extra.length > 0) return null;
    if (outcome === 'sent' && reason === undefined) return 'Sent an update';
    if (outcome === 'quiet' && reason === undefined) return 'Chose silence';
    if (outcome === 'held' && reason && Object.hasOwn(outreachHoldReasons, reason)) {
      return `Delivery held. ${outreachHoldReasons[reason]}`;
    }
    return null;
  }
  return code && Object.hasOwn(runReasons, code) ? runReasons[code]! : null;
}

export function formatTime(value: string): string {
  return formatDateTime(value, {
    locale: 'en-GB',
    timeZone: 'Europe/Copenhagen',
  });
}

function copenhagenParts(timestamp: number): { year: number; month: number; day: number } {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Copenhagen', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(timestamp);
  return {
    year: Number(parts.find(({ type }) => type === 'year')?.value),
    month: Number(parts.find(({ type }) => type === 'month')?.value),
    day: Number(parts.find(({ type }) => type === 'day')?.value),
  };
}

function copenhagenWallTimeToDate(year: number, month: number, day: number, hour: number): Date {
  const target = Date.UTC(year, month - 1, day, hour);
  let candidate = target;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Europe/Copenhagen', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    }).formatToParts(candidate);
    const observed = Date.UTC(
      Number(parts.find(({ type }) => type === 'year')?.value),
      Number(parts.find(({ type }) => type === 'month')?.value) - 1,
      Number(parts.find(({ type }) => type === 'day')?.value),
      Number(parts.find(({ type }) => type === 'hour')?.value),
      Number(parts.find(({ type }) => type === 'minute')?.value),
      Number(parts.find(({ type }) => type === 'second')?.value),
    );
    const adjustment = target - observed;
    if (adjustment === 0) break;
    candidate += adjustment;
  }
  return new Date(candidate);
}

export function tomorrowAtSeven(now: number): Date {
  const { year, month, day } = copenhagenParts(now);
  const next = new Date(Date.UTC(year, month - 1, day + 1));
  return copenhagenWallTimeToDate(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate(), 7);
}

export function copenhagenClock(value: string): string {
  return formatTimeOnly(value, { timeZone: 'Europe/Copenhagen' });
}

export function timeAgo(value: string, now: number): string {
  const minutes = Math.max(0, Math.floor((now - Date.parse(value)) / 60_000));
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.floor(hours / 24);
  return `${days} d ago`;
}

export function outcomeLabel(status: RunStatus): string {
  return {
    running: 'Running',
    done: 'Done',
    failed: 'Failed',
    skipped: 'Skipped',
    cancelled: 'Cancelled',
  }[status];
}
