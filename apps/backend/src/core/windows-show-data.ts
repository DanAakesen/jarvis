import type { FastifyRequest } from 'fastify';
import {
  healthQuerySources,
  workoutMuscleGroups,
  type WorkoutMuscleGroup,
} from '@jarvis/contracts';
import { AuthenticationDenied } from '../auth/verify.js';
import type { AzureUsagePeriod } from '../operations/azure-cost.js';
import { VOICE_SUBPROTOCOL } from '../websocket.js';
import { ToolFailure, ToolRefusal, type JarvisTool } from './tool-registry.js';
import {
  DEFAULT_OWNER_TIME_ZONE,
  assertValidTimeZone,
  formatLocalTime,
  isValidDateKey,
  localDateKey,
  localDayStart,
  previousCalendarMonth,
  resolveCalendarDateRange,
  resolveHistoricalDateRange,
  shiftDateKey,
} from './windows-show-data-time.js';

export type WindowsShowDataTopic =
  | 'steps'
  | 'sleep'
  | 'training'
  | 'tasks'
  | 'calendar'
  | 'usage'
  | 'note';

export type WindowsShowDataPeriod =
  | 'today'
  | 'tomorrow'
  | 'last_month'
  | 'week'
  | 'month';

export type WindowsShowDataHistoricalPeriod = 'today' | 'week' | 'month' | 'last_month';
export type WindowsShowDataCalendarPeriod = 'today' | 'tomorrow' | 'week' | 'month';
export type WindowsShowDataTaskScope = 'work' | 'personal' | 'all';
export type WindowsShowDataTaskFilter = 'overdue';
export type WindowsShowDataCalendarFilter = 'free';
export type WindowsShowDataIntent = 'data' | 'view';

/**
 * Structural input for `resolveWindowsShowData` per #2563.
 * Note targets accept only server-side `period: 'yesterday'` or `noteTitle`, never raw `notePath`.
 */
export type WindowsDataRequest =
  | {
    readonly topic: 'steps';
    readonly period?: WindowsShowDataHistoricalPeriod;
    readonly intent?: WindowsShowDataIntent;
  }
  | {
    readonly topic: 'sleep';
    readonly period?: WindowsShowDataHistoricalPeriod;
    readonly intent?: WindowsShowDataIntent;
  }
  | {
    readonly topic: 'training';
    readonly period?: WindowsShowDataHistoricalPeriod;
    readonly muscle?: string;
    readonly intent?: WindowsShowDataIntent;
  }
  | {
    readonly topic: 'tasks';
    readonly scope?: WindowsShowDataTaskScope;
    readonly filter?: WindowsShowDataTaskFilter;
    readonly intent?: WindowsShowDataIntent;
  }
  | {
    readonly topic: 'calendar';
    readonly period?: WindowsShowDataCalendarPeriod;
    readonly filter?: WindowsShowDataCalendarFilter;
    readonly intent?: WindowsShowDataIntent;
  }
  | {
    readonly topic: 'usage';
    readonly period?: WindowsShowDataHistoricalPeriod;
    readonly intent?: WindowsShowDataIntent;
  }
  | {
    readonly topic: 'note';
    readonly period: 'yesterday';
    readonly noteTitle?: undefined;
    readonly intent?: WindowsShowDataIntent;
  }
  | {
    readonly topic: 'note';
    readonly period?: undefined;
    readonly noteTitle: string;
    readonly intent?: WindowsShowDataIntent;
  };

/** Plain outgoing #2563 `show-data` command without `commandId` (broker attaches `commandId`). */
export type WindowsShowDataCommand =
  | {
    readonly operation: 'show-data';
    readonly topic: 'steps';
    readonly period?: WindowsShowDataHistoricalPeriod;
  }
  | {
    readonly operation: 'show-data';
    readonly topic: 'sleep';
    readonly period?: WindowsShowDataHistoricalPeriod;
  }
  | {
    readonly operation: 'show-data';
    readonly topic: 'training';
    readonly period?: WindowsShowDataHistoricalPeriod;
    readonly muscle?: WorkoutMuscleGroup;
  }
  | {
    readonly operation: 'show-data';
    readonly topic: 'tasks';
    readonly scope?: WindowsShowDataTaskScope;
    readonly filter?: WindowsShowDataTaskFilter;
  }
  | {
    readonly operation: 'show-data';
    readonly topic: 'calendar';
    readonly period?: WindowsShowDataCalendarPeriod;
    readonly filter?: WindowsShowDataCalendarFilter;
  }
  | {
    readonly operation: 'show-data';
    readonly topic: 'usage';
    readonly period?: WindowsShowDataHistoricalPeriod;
  }
  | {
    readonly operation: 'show-data';
    readonly topic: 'note';
    readonly notePath: string;
  };

export interface WindowsShowDataResolution {
  readonly command: WindowsShowDataCommand;
  readonly answer: string;
}

export interface WindowsShowDataOptions {
  readonly now?: () => Date;
  readonly timeZone?: string;
}

export type WindowsShowDataErrorCode =
  | 'invalid_request'
  | 'unauthorized'
  | 'capability_unavailable'
  | 'upstream_unavailable'
  | 'not_found'
  | 'ambiguous'
  | 'aborted';

export class WindowsShowDataError extends Error {
  readonly code: WindowsShowDataErrorCode;
  readonly topic?: WindowsShowDataTopic;
  readonly candidateCount?: number;

  constructor(
    code: WindowsShowDataErrorCode,
    message: string,
    details?: { readonly topic?: WindowsShowDataTopic; readonly candidateCount?: number },
  ) {
    super(message);
    this.name = 'WindowsShowDataError';
    this.code = code;
    if (details?.topic !== undefined) this.topic = details.topic;
    if (details?.candidateCount !== undefined) this.candidateCount = details.candidateCount;
  }
}

const MAX_NOTE_PATH_LENGTH = 180;
const MAX_MUSCLE_LENGTH = 64;
const MAX_NOTE_TITLE_LENGTH = 200;
const MAX_HEALTH_PAGES = 5;
const MAX_NOTE_PAGES = 10;
const MAX_NOTE_TITLE_PAGES = 5;
const NOTES_PAGE_LIMIT = 100;
const LOOKUP_TIMEOUT_MS = 15_000;
const FREE_SLOT_DURATION_MINUTES = 15;
const VOICE_AUTH_PREFIX = 'jarvis.auth.';

const HISTORICAL_PERIODS = new Set<string>(['today', 'week', 'month', 'last_month']);
const CALENDAR_PERIODS = new Set<string>(['today', 'tomorrow', 'week', 'month']);
const TASK_SCOPES = new Set<string>(['work', 'personal', 'all']);
const INTENTS = new Set<string>(['data', 'view']);

const CANONICAL_MUSCLES = new Map<string, WorkoutMuscleGroup>(
  workoutMuscleGroups.map((muscle) => [muscle.toLowerCase(), muscle]),
);

const FORBIDDEN_NOTE_PATH_CHARS = /[?#%\\]/u;
const DRIVE_PREFIX_PATTERN = /^[A-Za-z]:/u;
const MARKDOWN_SUFFIX_PATTERN = /\.md$/iu;

function hasControlChar(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Validates a resolved vault-relative note path against the #2563 wire contract:
 * NFC, 1..180 chars, slash-separated, case-insensitive `.md` suffix, no absolute/drive/backslash,
 * no empty/`.`/`..`/hidden segments, no control characters, and no `?`, `#`, or `%`.
 */
export function isValidNotePath(value: unknown): value is string {
  if (typeof value !== 'string' || value.length < 1 || value.length > MAX_NOTE_PATH_LENGTH) return false;
  if (value.normalize('NFC') !== value) return false;
  if (value.startsWith('/') || value.endsWith('/')) return false;
  if (DRIVE_PREFIX_PATTERN.test(value)) return false;
  if (hasControlChar(value) || FORBIDDEN_NOTE_PATH_CHARS.test(value)) return false;
  if (!MARKDOWN_SUFFIX_PATTERN.test(value)) return false;
  const segments = value.split('/');
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..' || segment.startsWith('.')) return false;
  }
  return true;
}

function assertAllowedKeys(
  raw: Record<string, unknown>,
  allowed: readonly string[],
  topic?: WindowsShowDataTopic,
): void {
  if (Object.hasOwn(raw, 'notePath')) {
    throw new WindowsShowDataError(
      'invalid_request',
      'Raw note paths are not accepted; specify period "yesterday" or noteTitle.',
      topic ? { topic } : undefined,
    );
  }
  for (const key of Object.keys(raw)) {
    if (!allowed.includes(key)) {
      throw new WindowsShowDataError(
        'invalid_request',
        `Field "${key}" is not valid for this Windows data request.`,
        topic ? { topic } : undefined,
      );
    }
  }
}

function parseIntent(value: unknown, topic: WindowsShowDataTopic): WindowsShowDataIntent {
  if (value === undefined) return 'data';
  if (typeof value !== 'string' || !INTENTS.has(value)) {
    throw new WindowsShowDataError('invalid_request', 'Intent must be "data" or "view".', { topic });
  }
  return value as WindowsShowDataIntent;
}

function parseCanonicalMuscle(value: unknown): WorkoutMuscleGroup {
  if (typeof value !== 'string') {
    throw new WindowsShowDataError('invalid_request', 'Muscle must be a non-empty string.', { topic: 'training' });
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_MUSCLE_LENGTH || hasControlChar(trimmed)) {
    throw new WindowsShowDataError('invalid_request', 'Muscle must be 1 to 64 non-blank characters.', { topic: 'training' });
  }
  const canonical = CANONICAL_MUSCLES.get(trimmed.toLowerCase());
  if (!canonical) {
    throw new WindowsShowDataError(
      'invalid_request',
      'Muscle must be one of the supported workout muscle groups.',
      { topic: 'training' },
    );
  }
  return canonical;
}

type ValidatedRequest =
  | { readonly topic: 'steps'; readonly period: WindowsShowDataHistoricalPeriod; readonly intent: WindowsShowDataIntent }
  | { readonly topic: 'sleep'; readonly period: WindowsShowDataHistoricalPeriod; readonly intent: WindowsShowDataIntent }
  | {
    readonly topic: 'training';
    readonly period: WindowsShowDataHistoricalPeriod;
    readonly muscle?: WorkoutMuscleGroup;
    readonly intent: WindowsShowDataIntent;
  }
  | {
    readonly topic: 'tasks';
    readonly scope?: WindowsShowDataTaskScope;
    readonly filter?: WindowsShowDataTaskFilter;
    readonly intent: WindowsShowDataIntent;
  }
  | {
    readonly topic: 'calendar';
    readonly period: WindowsShowDataCalendarPeriod;
    readonly filter?: WindowsShowDataCalendarFilter;
    readonly intent: WindowsShowDataIntent;
  }
  | { readonly topic: 'usage'; readonly period: WindowsShowDataHistoricalPeriod; readonly intent: WindowsShowDataIntent }
  | { readonly topic: 'note'; readonly period: 'yesterday'; readonly intent: WindowsShowDataIntent }
  | { readonly topic: 'note'; readonly noteTitle: string; readonly intent: WindowsShowDataIntent };

/** Validates and normalizes an untrusted `WindowsDataRequest` against #2563 rules. */
export function validateWindowsDataRequest(input: unknown): WindowsDataRequest {
  const parsed = parseRequest(input);
  switch (parsed.topic) {
    case 'steps':
    case 'sleep':
    case 'usage':
      return { topic: parsed.topic, period: parsed.period, intent: parsed.intent };
    case 'training':
      return {
        topic: 'training',
        period: parsed.period,
        ...(parsed.muscle ? { muscle: parsed.muscle } : {}),
        intent: parsed.intent,
      };
    case 'tasks':
      return {
        topic: 'tasks',
        ...(parsed.scope ? { scope: parsed.scope } : {}),
        ...(parsed.filter ? { filter: parsed.filter } : {}),
        intent: parsed.intent,
      };
    case 'calendar':
      return {
        topic: 'calendar',
        period: parsed.period,
        ...(parsed.filter ? { filter: parsed.filter } : {}),
        intent: parsed.intent,
      };
    case 'note':
      return 'period' in parsed
        ? { topic: 'note', period: 'yesterday', intent: parsed.intent }
        : { topic: 'note', noteTitle: parsed.noteTitle, intent: parsed.intent };
  }
}

function parseRequest(input: unknown): ValidatedRequest {
  if (!isPlainRecord(input)) {
    throw new WindowsShowDataError('invalid_request', 'Windows data request must be a plain object.');
  }
  const topic = input.topic;
  if (typeof topic !== 'string') {
    throw new WindowsShowDataError('invalid_request', 'Windows data request requires a valid topic.');
  }
  switch (topic) {
    case 'steps':
    case 'sleep':
    case 'usage': {
      assertAllowedKeys(input, ['topic', 'period', 'intent'], topic);
      const intent = parseIntent(input.intent, topic);
      const defaultPeriod: WindowsShowDataHistoricalPeriod = topic === 'steps'
        ? 'today'
        : topic === 'sleep'
          ? 'week'
          : 'month';
      const period = input.period === undefined ? defaultPeriod : input.period;
      if (typeof period !== 'string' || !HISTORICAL_PERIODS.has(period)) {
        throw new WindowsShowDataError(
          'invalid_request',
          `Period for "${topic}" must be today, week, month, or last_month.`,
          { topic },
        );
      }
      return { topic, period: period as WindowsShowDataHistoricalPeriod, intent };
    }
    case 'training': {
      assertAllowedKeys(input, ['topic', 'period', 'muscle', 'intent'], 'training');
      const intent = parseIntent(input.intent, 'training');
      const period = input.period === undefined ? 'month' : input.period;
      if (typeof period !== 'string' || !HISTORICAL_PERIODS.has(period)) {
        throw new WindowsShowDataError(
          'invalid_request',
          'Period for "training" must be today, week, month, or last_month.',
          { topic: 'training' },
        );
      }
      const muscle = input.muscle === undefined ? undefined : parseCanonicalMuscle(input.muscle);
      return {
        topic: 'training',
        period: period as WindowsShowDataHistoricalPeriod,
        ...(muscle ? { muscle } : {}),
        intent,
      };
    }
    case 'tasks': {
      assertAllowedKeys(input, ['topic', 'scope', 'filter', 'intent'], 'tasks');
      const intent = parseIntent(input.intent, 'tasks');
      if (input.scope !== undefined && (typeof input.scope !== 'string' || !TASK_SCOPES.has(input.scope))) {
        throw new WindowsShowDataError(
          'invalid_request',
          'Task scope must be work, personal, or all.',
          { topic: 'tasks' },
        );
      }
      if (input.filter !== undefined && input.filter !== 'overdue') {
        throw new WindowsShowDataError(
          'invalid_request',
          'Task filter may only be "overdue".',
          { topic: 'tasks' },
        );
      }
      return {
        topic: 'tasks',
        ...(input.scope !== undefined ? { scope: input.scope as WindowsShowDataTaskScope } : {}),
        ...(input.filter !== undefined ? { filter: 'overdue' as const } : {}),
        intent,
      };
    }
    case 'calendar': {
      assertAllowedKeys(input, ['topic', 'period', 'filter', 'intent'], 'calendar');
      const intent = parseIntent(input.intent, 'calendar');
      const period = input.period === undefined ? 'today' : input.period;
      if (typeof period !== 'string' || !CALENDAR_PERIODS.has(period)) {
        throw new WindowsShowDataError(
          'invalid_request',
          'Period for "calendar" must be today, tomorrow, week, or month.',
          { topic: 'calendar' },
        );
      }
      if (input.filter !== undefined && input.filter !== 'free') {
        throw new WindowsShowDataError(
          'invalid_request',
          'Calendar filter may only be "free".',
          { topic: 'calendar' },
        );
      }
      return {
        topic: 'calendar',
        period: period as WindowsShowDataCalendarPeriod,
        ...(input.filter !== undefined ? { filter: 'free' as const } : {}),
        intent,
      };
    }
    case 'note': {
      assertAllowedKeys(input, ['topic', 'period', 'noteTitle', 'intent'], 'note');
      const intent = parseIntent(input.intent, 'note');
      const hasPeriod = input.period !== undefined;
      const hasTitle = input.noteTitle !== undefined;
      if (hasPeriod === hasTitle) {
        throw new WindowsShowDataError(
          'invalid_request',
          'Note lookup requires exactly one of period "yesterday" or noteTitle.',
          { topic: 'note' },
        );
      }
      if (hasPeriod) {
        if (input.period !== 'yesterday') {
          throw new WindowsShowDataError(
            'invalid_request',
            'Note period lookup supports only "yesterday".',
            { topic: 'note' },
          );
        }
        return { topic: 'note', period: 'yesterday', intent };
      }
      if (typeof input.noteTitle !== 'string') {
        throw new WindowsShowDataError('invalid_request', 'noteTitle must be a string.', { topic: 'note' });
      }
      const trimmed = input.noteTitle.normalize('NFC').trim();
      if (!trimmed || trimmed.length > MAX_NOTE_TITLE_LENGTH || hasControlChar(trimmed)) {
        throw new WindowsShowDataError(
          'invalid_request',
          'noteTitle must be 1 to 200 printable characters.',
          { topic: 'note' },
        );
      }
      return { topic: 'note', noteTitle: trimmed, intent };
    }
    default:
      throw new WindowsShowDataError('invalid_request', 'Unsupported Windows data topic.');
  }
}

function assertNotAborted(signal: AbortSignal, topic?: WindowsShowDataTopic): void {
  if (signal.aborted) {
    throw new WindowsShowDataError('aborted', 'Windows data lookup was cancelled.', topic ? { topic } : undefined);
  }
}

function assertOwnerAuthorized(request: FastifyRequest, topic?: WindowsShowDataTopic): void {
  const owner = request.server?.ownerObjectId;
  const user = request.principal;
  const agent = request.agentPrincipal;
  if (
    !owner ||
    request.nutritionExportPrincipal ||
    request.runnerPrincipal ||
    request.pcBridgePrincipal ||
    request.phoneEventGridPrincipal ||
    request.deployPrincipal ||
    request.healthConnectorPrincipal ||
    request.piMcpAccess ||
    request.jarvisPi === 'wake' ||
    (user && agent)
  ) {
    throw new WindowsShowDataError(
      'unauthorized',
      'Only an authenticated owner turn may resolve Windows data.',
      topic ? { topic } : undefined,
    );
  }
  if (user && user.objectId.toLowerCase() === owner.toLowerCase()) return;
  if (agent?.kind === 'jarvis-agent') return;
  throw new WindowsShowDataError(
    'unauthorized',
    'Only an authenticated owner turn may resolve Windows data.',
    topic ? { topic } : undefined,
  );
}

/**
 * Extracts the originating caller's own bearer credential (HTTP Authorization header or
 * Voice WebSocket subprotocol token) for in-process `server.inject` calls to owner-only routes.
 * Never fabricates or elevates credentials.
 */
function extractOriginatingAuthorization(request: FastifyRequest): string | undefined {
  const header = request.headers?.authorization;
  if (typeof header === 'string' && header.trim().length > 0) {
    return header;
  }
  if (
    request.method === 'GET' &&
    request.routeOptions?.url === '/voice' &&
    request.headers?.upgrade?.toLowerCase() === 'websocket'
  ) {
    const rawHeaders = request.raw?.rawHeaders;
    if (Array.isArray(rawHeaders)) {
      const count = rawHeaders.filter(
        (_value, index) => index % 2 === 0 && rawHeaders[index]?.toLowerCase() === 'sec-websocket-protocol',
      ).length;
      if (count > 1) return undefined;
    }
    const protocolHeader = request.headers['sec-websocket-protocol'];
    if (typeof protocolHeader !== 'string' || protocolHeader.length > 16_384) return undefined;
    const protocols = protocolHeader.split(',').map((entry) => entry.trim());
    if (
      protocols.length !== 2 ||
      new Set(protocols).size !== 2 ||
      !protocols.includes(VOICE_SUBPROTOCOL) ||
      protocols.includes('jarvis.voice.v1')
    ) {
      return undefined;
    }
    const tokenEntry = protocols.find((entry) => entry.startsWith(VOICE_AUTH_PREFIX));
    const token = tokenEntry?.slice(VOICE_AUTH_PREFIX.length);
    if (token && /^[\w-]+\.[\w-]+\.[\w-]+$/u.test(token)) {
      return `Bearer ${token}`;
    }
  }
  return undefined;
}

async function raceWithSignal<T>(
  work: Promise<T>,
  signal: AbortSignal,
  callerSignal: AbortSignal,
  topic: WindowsShowDataTopic,
): Promise<T> {
  assertNotAborted(callerSignal, topic);
  if (signal.aborted) {
    throw new WindowsShowDataError('upstream_unavailable', 'Windows data lookup timed out.', { topic });
  }
  let onAbort: (() => void) | undefined;
  const abortPromise = new Promise<never>((_resolve, reject) => {
    onAbort = () => {
      reject(
        callerSignal.aborted
          ? new WindowsShowDataError('aborted', 'Windows data lookup was cancelled.', { topic })
          : new WindowsShowDataError('upstream_unavailable', 'Windows data lookup timed out.', { topic }),
      );
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([work, abortPromise]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

function getRequiredTool(
  request: FastifyRequest,
  toolName: string,
  topic: WindowsShowDataTopic,
  capabilityLabel: string,
): JarvisTool {
  const tool = request.server?.jarvisTools?.get(toolName);
  if (!tool) {
    throw new WindowsShowDataError('capability_unavailable', `${capabilityLabel} is unavailable.`, { topic });
  }
  return tool;
}

async function invokeTool(
  tool: JarvisTool,
  input: Record<string, unknown>,
  request: FastifyRequest,
  callerSignal: AbortSignal,
  topic: WindowsShowDataTopic,
  serviceLabel: string,
): Promise<unknown> {
  assertNotAborted(callerSignal, topic);
  const boundedSignal = AbortSignal.any([callerSignal, AbortSignal.timeout(LOOKUP_TIMEOUT_MS)]);
  try {
    const result = await raceWithSignal(
      tool.execute(input, request, boundedSignal),
      boundedSignal,
      callerSignal,
      topic,
    );
    assertNotAborted(callerSignal, topic);
    return result;
  } catch (error) {
    if (error instanceof WindowsShowDataError) throw error;
    if (callerSignal.aborted) {
      throw new WindowsShowDataError('aborted', 'Windows data lookup was cancelled.', { topic });
    }
    if (error instanceof AuthenticationDenied) {
      throw new WindowsShowDataError('unauthorized', `${serviceLabel} access was denied.`, { topic });
    }
    if (error instanceof ToolRefusal) {
      throw new WindowsShowDataError('invalid_request', `${serviceLabel} rejected the request.`, { topic });
    }
    if (error instanceof ToolFailure) {
      throw new WindowsShowDataError('upstream_unavailable', `${serviceLabel} is currently unavailable.`, { topic });
    }
    throw new WindowsShowDataError('upstream_unavailable', `${serviceLabel} failed to return data.`, { topic });
  }
}

async function injectOwnerJsonGet(
  request: FastifyRequest,
  url: string,
  callerSignal: AbortSignal,
  topic: WindowsShowDataTopic,
  serviceLabel: string,
): Promise<unknown> {
  assertNotAborted(callerSignal, topic);
  if (!request.principal || request.agentPrincipal) {
    throw new WindowsShowDataError(
      'unauthorized',
      `${serviceLabel} requires originating owner credentials.`,
      { topic },
    );
  }
  const authorization = extractOriginatingAuthorization(request);
  if (!authorization) {
    throw new WindowsShowDataError(
      'unauthorized',
      `${serviceLabel} requires originating owner credentials.`,
      { topic },
    );
  }
  if (typeof request.server?.inject !== 'function') {
    throw new WindowsShowDataError('capability_unavailable', `${serviceLabel} is unavailable.`, { topic });
  }
  const boundedSignal = AbortSignal.any([callerSignal, AbortSignal.timeout(LOOKUP_TIMEOUT_MS)]);
  let response: Awaited<ReturnType<typeof request.server.inject>>;
  try {
    response = await raceWithSignal(
      Promise.resolve(request.server.inject({
        method: 'GET',
        url,
        headers: { authorization },
      })),
      boundedSignal,
      callerSignal,
      topic,
    );
  } catch (error) {
    if (error instanceof WindowsShowDataError) throw error;
    if (callerSignal.aborted) {
      throw new WindowsShowDataError('aborted', 'Windows data lookup was cancelled.', { topic });
    }
    throw new WindowsShowDataError('upstream_unavailable', `${serviceLabel} failed to respond.`, { topic });
  }
  assertNotAborted(callerSignal, topic);
  if (response.statusCode === 401 || response.statusCode === 403) {
    throw new WindowsShowDataError('unauthorized', `${serviceLabel} access was denied.`, { topic });
  }
  if (response.statusCode === 404) {
    throw new WindowsShowDataError('capability_unavailable', `${serviceLabel} is unavailable.`, { topic });
  }
  if (response.statusCode !== 200) {
    throw new WindowsShowDataError('upstream_unavailable', `${serviceLabel} is temporarily unavailable.`, { topic });
  }
  try {
    return response.json();
  } catch {
    throw new WindowsShowDataError('upstream_unavailable', `${serviceLabel} returned an invalid response.`, { topic });
  }
}

function formatInteger(value: number): string {
  return Math.round(value).toLocaleString('en-US');
}

function formatHours(hours: number): string {
  const totalMinutes = Math.round(hours * 60);
  const wholeHours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return minutes === 0 ? `${wholeHours} h` : `${wholeHours} h ${minutes} min`;
}

function formatMoney(amount: number, currency: string): string {
  const rounded = Math.round(amount * 100) / 100;
  return `${rounded.toFixed(2)} ${currency.toUpperCase()}`;
}

function periodPhrase(period: WindowsShowDataPeriod): string {
  switch (period) {
    case 'today': return 'today';
    case 'tomorrow': return 'tomorrow';
    case 'week': return 'the past 7 days';
    case 'month': return 'this month';
    case 'last_month': return 'last month';
  }
}

function viewOnlyAnswer(parsed: Exclude<ValidatedRequest, { topic: 'note' }>): string {
  switch (parsed.topic) {
    case 'steps':
      return `Opening steps view for ${periodPhrase(parsed.period)}.`;
    case 'sleep':
      return `Opening sleep view for ${periodPhrase(parsed.period)}.`;
    case 'training':
      return parsed.muscle
        ? `Opening ${parsed.muscle} training view for ${periodPhrase(parsed.period)}.`
        : `Opening training view for ${periodPhrase(parsed.period)}.`;
    case 'tasks': {
      const parts: string[] = [];
      if (parsed.filter === 'overdue') parts.push('overdue');
      if (parsed.scope === 'work') parts.push('Work');
      else if (parsed.scope === 'personal') parts.push('Personal');
      return parts.length > 0 ? `Opening ${parts.join(' ')} tasks.` : 'Opening tasks view.';
    }
    case 'calendar':
      return parsed.filter === 'free'
        ? `Opening free calendar periods for ${periodPhrase(parsed.period)}.`
        : `Opening calendar view for ${periodPhrase(parsed.period)}.`;
    case 'usage':
      return `Opening usage costs view for ${periodPhrase(parsed.period)}.`;
  }
}

async function queryAllHealthPages(
  tool: JarvisTool,
  baseInput: Record<string, unknown>,
  request: FastifyRequest,
  signal: AbortSignal,
  topic: WindowsShowDataTopic,
): Promise<{ readonly items: Record<string, unknown>[]; readonly truncated: boolean }> {
  const items: Record<string, unknown>[] = [];
  let cursor: unknown = undefined;
  let truncated = false;
  for (let page = 0; page < MAX_HEALTH_PAGES; page += 1) {
    const raw = await invokeTool(
      tool,
      { ...baseInput, limit: 100, ...(cursor !== undefined ? { cursor } : {}) },
      request,
      signal,
      topic,
      'Health service',
    );
    if (!isPlainRecord(raw) || !Array.isArray(raw.items)) {
      throw new WindowsShowDataError('upstream_unavailable', 'Health service returned an invalid payload.', { topic });
    }
    for (const item of raw.items) {
      if (isPlainRecord(item)) items.push(item);
    }
    const next = raw.next ?? null;
    if (next === null) {
      truncated = false;
      break;
    }
    cursor = next;
    truncated = true;
  }
  return { items, truncated };
}

async function resolveSteps(
  request: FastifyRequest,
  parsed: Extract<ValidatedRequest, { topic: 'steps' }>,
  todayKey: string,
  signal: AbortSignal,
): Promise<WindowsShowDataResolution> {
  const tool = getRequiredTool(request, 'health_query', 'steps', 'Health query service');
  const command: WindowsShowDataCommand = { operation: 'show-data', topic: 'steps', period: parsed.period };
  if (parsed.intent === 'view') {
    return { command, answer: viewOnlyAnswer(parsed) };
  }
  const { startDate, endDate } = resolveHistoricalDateRange(todayKey, parsed.period);
  const { items, truncated } = await queryAllHealthPages(
    tool,
    { source: healthQuerySources.metrics, startDate, endDate, metric: 'step_count' },
    request,
    signal,
    'steps',
  );
  const observations = items
    .map((row) => ({
      date: typeof row.metric_date === 'string' ? row.metric_date.slice(0, 10) : '',
      value: typeof row.value === 'number' && Number.isFinite(row.value) ? row.value : null,
    }))
    .filter((row) => isValidDateKey(row.date) && row.date >= startDate && row.date <= endDate && row.value !== null)
    .sort((left, right) => left.date.localeCompare(right.date));

  if (parsed.period === 'today') {
    const todayRows = observations.filter((row) => row.date === todayKey);
    const latest = todayRows.at(-1);
    if (!latest || latest.value === null) {
      return { command, answer: `No steps recorded for today (${todayKey}) yet.` };
    }
    return { command, answer: `Today (${todayKey}): ${formatInteger(latest.value)} steps.` };
  }

  if (observations.length === 0) {
    return { command, answer: `No step records found for ${startDate} to ${endDate}.` };
  }
  const total = observations.reduce((sum, row) => sum + row.value!, 0);
  const avg = total / observations.length;
  const latest = observations.at(-1)!;
  const partialNote = truncated ? ' (partial: pagination limit reached)' : '';
  return {
    command,
    answer: `Steps (${startDate} to ${endDate}): ${formatInteger(total)} total across ${observations.length} day${observations.length === 1 ? '' : 's'} (avg ${formatInteger(avg)}/day, latest ${latest.date}: ${formatInteger(latest.value!)})${partialNote}.`,
  };
}

async function resolveSleep(
  request: FastifyRequest,
  parsed: Extract<ValidatedRequest, { topic: 'sleep' }>,
  todayKey: string,
  signal: AbortSignal,
): Promise<WindowsShowDataResolution> {
  const tool = getRequiredTool(request, 'health_query', 'sleep', 'Health query service');
  const command: WindowsShowDataCommand = { operation: 'show-data', topic: 'sleep', period: parsed.period };
  if (parsed.intent === 'view') {
    return { command, answer: viewOnlyAnswer(parsed) };
  }
  const { startDate, endDate } = resolveHistoricalDateRange(todayKey, parsed.period);
  const { items, truncated } = await queryAllHealthPages(
    tool,
    { source: healthQuerySources.sleep, startDate, endDate },
    request,
    signal,
    'sleep',
  );
  const nights = items
    .map((row) => {
      const date = typeof row.sleep_date === 'string' ? row.sleep_date.slice(0, 10) : '';
      const asleep = typeof row.asleep_hours === 'number' && Number.isFinite(row.asleep_hours)
        ? row.asleep_hours
        : typeof row.total_sleep_hours === 'number' && Number.isFinite(row.total_sleep_hours)
          ? row.total_sleep_hours
          : null;
      return { date, hours: asleep };
    })
    .filter((row): row is { date: string; hours: number } =>
      isValidDateKey(row.date) && row.date >= startDate && row.date <= endDate && row.hours !== null)
    .sort((left, right) => left.date.localeCompare(right.date));

  if (nights.length === 0) {
    return { command, answer: `No sleep records found for ${startDate} to ${endDate}.` };
  }
  if (nights.length === 1) {
    const only = nights[0]!;
    return { command, answer: `Sleep on ${only.date}: ${formatHours(only.hours)}.` };
  }
  const avg = nights.reduce((sum, night) => sum + night.hours, 0) / nights.length;
  const min = Math.min(...nights.map((night) => night.hours));
  const max = Math.max(...nights.map((night) => night.hours));
  const latest = nights.at(-1)!;
  const midpoint = Math.floor(nights.length / 2);
  const earlierAvg = nights.slice(0, midpoint).reduce((sum, night) => sum + night.hours, 0) / midpoint;
  const recentSlice = nights.slice(midpoint);
  const recentAvg = recentSlice.reduce((sum, night) => sum + night.hours, 0) / recentSlice.length;
  const delta = recentAvg - earlierAvg;
  const trendLabel = Math.abs(delta) < 0.25
    ? 'steady'
    : delta > 0
      ? `trending up (+${delta.toFixed(1)} h)`
      : `trending down (${delta.toFixed(1)} h)`;
  const partialNote = truncated ? ' (partial: pagination limit reached)' : '';
  return {
    command,
    answer: `Sleep trend (${startDate} to ${endDate}, ${nights.length} nights): average ${formatHours(avg)}, range ${formatHours(min)}–${formatHours(max)}, latest ${latest.date} ${formatHours(latest.hours)}, ${trendLabel}${partialNote}.`,
  };
}

async function resolveTraining(
  request: FastifyRequest,
  parsed: Extract<ValidatedRequest, { topic: 'training' }>,
  todayKey: string,
  timeZone: string,
  signal: AbortSignal,
): Promise<WindowsShowDataResolution> {
  const tool = getRequiredTool(request, 'gym_sessions', 'training', 'Training sessions service');
  const command: WindowsShowDataCommand = {
    operation: 'show-data',
    topic: 'training',
    period: parsed.period,
    ...(parsed.muscle ? { muscle: parsed.muscle } : {}),
  };
  if (parsed.intent === 'view') {
    return { command, answer: viewOnlyAnswer(parsed) };
  }
  const { startDate, endDate } = resolveHistoricalDateRange(todayKey, parsed.period);
  const raw = await invokeTool(
    tool,
    {
      operation: 'list',
      limit: 100,
      ...(parsed.muscle ? { muscleGroup: parsed.muscle } : {}),
    },
    request,
    signal,
    'training',
    'Training sessions service',
  );
  if (!isPlainRecord(raw) || !Array.isArray(raw.items)) {
    throw new WindowsShowDataError('upstream_unavailable', 'Training sessions service returned an invalid payload.', { topic: 'training' });
  }
  const limited = raw.limited === true || raw.hasMore === true;
  const activeEntries = raw.items
    .filter((item): item is Record<string, unknown> => isPlainRecord(item) && (item.deletedAt === null || item.deletedAt === undefined))
    .map((item) => {
      let day: string | null = null;
      if (typeof item.gymDay === 'string' && isValidDateKey(item.gymDay)) {
        day = item.gymDay;
      } else if (typeof item.startedAt === 'string') {
        const parsedMs = Date.parse(item.startedAt);
        if (Number.isFinite(parsedMs)) day = localDateKey(new Date(parsedMs), timeZone);
      }
      const muscleGroups = Array.isArray(item.muscleGroups)
        ? item.muscleGroups.filter((entry): entry is string => typeof entry === 'string')
        : [];
      const durationMinutes = typeof item.durationMinutes === 'number' && Number.isFinite(item.durationMinutes)
        ? item.durationMinutes
        : null;
      return { day, muscleGroups, durationMinutes };
    })
    .filter((entry): entry is { day: string; muscleGroups: string[]; durationMinutes: number | null } => entry.day !== null);

  const oldestDay = activeEntries.reduce<string | null>(
    (oldest, entry) => (oldest === null || entry.day < oldest ? entry.day : oldest),
    null,
  );
  // If bounded history stopped before even reaching the requested window, refuse rather than reporting a false zero.
  if (limited && oldestDay !== null && oldestDay > endDate) {
    throw new WindowsShowDataError(
      'upstream_unavailable',
      'Training history limit was reached before the requested period.',
      { topic: 'training' },
    );
  }
  const matching = activeEntries
    .filter((entry) =>
      entry.day >= startDate &&
      entry.day <= endDate &&
      (!parsed.muscle || entry.muscleGroups.includes(parsed.muscle)))
    .sort((left, right) => left.day.localeCompare(right.day));

  const periodLabel = parsed.period === 'last_month'
    ? `last month (${previousCalendarMonth(todayKey).monthKey})`
    : `${startDate} to ${endDate}`;
  const subject = parsed.muscle ? `${parsed.muscle} training` : 'training';
  const mayBeTruncated = limited && (oldestDay === null || oldestDay >= startDate);
  const truncationNote = mayBeTruncated ? ' (older sessions in this period may be omitted by history limit)' : '';

  if (matching.length === 0) {
    return {
      command,
      answer: `No ${subject} sessions recorded for ${periodLabel}${truncationNote}.`,
    };
  }
  const totalMinutes = matching.reduce((sum, entry) => sum + (entry.durationMinutes ?? 0), 0);
  const measuredDurations = matching.filter((entry) => entry.durationMinutes !== null).length;
  const dateSummary = matching.length <= 5
    ? ` (${matching.map((entry) => entry.day).join(', ')})`
    : ` (latest ${matching.at(-1)!.day})`;
  const durationSummary = measuredDurations === matching.length && totalMinutes > 0
    ? `, total ${totalMinutes} min`
    : measuredDurations > 0 && totalMinutes > 0
      ? `, ${totalMinutes} min across ${measuredDurations} timed session${measuredDurations === 1 ? '' : 's'}`
      : '';
  return {
    command,
    answer: `${matching.length} ${subject} session${matching.length === 1 ? '' : 's'} in ${periodLabel}${dateSummary}${durationSummary}${truncationNote}.`,
  };
}

interface NormalizedTask {
  readonly text: string;
  readonly scope: 'work' | 'personal' | null;
  readonly done: boolean;
  readonly dueDate: string | null;
  readonly dueAt: string | null;
}

function isTaskOverdue(task: NormalizedTask, todayKey: string, nowMs: number): boolean {
  if (task.done) return false;
  if (task.dueAt !== null) {
    const dueMs = Date.parse(task.dueAt);
    if (Number.isFinite(dueMs)) return dueMs < nowMs;
  }
  if (task.dueDate !== null && isValidDateKey(task.dueDate)) {
    return task.dueDate < todayKey;
  }
  return false;
}

async function resolveTasks(
  request: FastifyRequest,
  parsed: Extract<ValidatedRequest, { topic: 'tasks' }>,
  todayKey: string,
  nowMs: number,
  signal: AbortSignal,
): Promise<WindowsShowDataResolution> {
  const hasOwnerRoute = Boolean(
    request.principal &&
    !request.agentPrincipal &&
    extractOriginatingAuthorization(request) &&
    typeof request.server?.hasRoute === 'function' &&
    request.server.hasRoute({ method: 'GET', url: '/vault/tasks' }),
  );
  const vaultSearchTool = request.server?.jarvisTools?.get('vault_search');
  if (!hasOwnerRoute && !vaultSearchTool) {
    throw new WindowsShowDataError('capability_unavailable', 'Vault tasks service is unavailable.', { topic: 'tasks' });
  }
  const command: WindowsShowDataCommand = {
    operation: 'show-data',
    topic: 'tasks',
    ...(parsed.scope ? { scope: parsed.scope } : {}),
    ...(parsed.filter ? { filter: parsed.filter } : {}),
  };
  if (parsed.intent === 'view') {
    return { command, answer: viewOnlyAnswer(parsed) };
  }
  const raw = hasOwnerRoute
    ? await injectOwnerJsonGet(request, '/vault/tasks?state=open', signal, 'tasks', 'Vault tasks service')
    : await invokeTool(
      vaultSearchTool!,
      { kind: 'tasks', state: 'open', k: 40 },
      request,
      signal,
      'tasks',
      'Vault tasks service',
    );
  if (!isPlainRecord(raw) || !Array.isArray(raw.items)) {
    throw new WindowsShowDataError('upstream_unavailable', 'Vault tasks service returned an invalid payload.', { topic: 'tasks' });
  }
  const truncated = raw.truncated === true;
  const tasks: NormalizedTask[] = raw.items
    .filter(isPlainRecord)
    .map((item): NormalizedTask => {
      const scope: NormalizedTask['scope'] = item.scope === 'work'
        ? 'work'
        : item.scope === 'personal'
          ? 'personal'
          : null;
      return {
        text: typeof item.text === 'string' ? item.text.trim() : '',
        scope,
        done: item.done === true,
        dueDate: typeof item.dueDate === 'string' ? item.dueDate : null,
        dueAt: typeof item.dueAt === 'string' ? item.dueAt : null,
      };
    })
    .filter((item) => !item.done && item.text.length > 0);

  const scoped = parsed.scope === 'work' || parsed.scope === 'personal'
    ? tasks.filter((task) => task.scope === parsed.scope)
    : tasks;
  const matched = parsed.filter === 'overdue'
    ? scoped.filter((task) => isTaskOverdue(task, todayKey, nowMs))
    : scoped;

  const descriptorParts: string[] = [];
  if (parsed.filter === 'overdue') descriptorParts.push('overdue');
  else descriptorParts.push('open');
  if (parsed.scope === 'work') descriptorParts.push('Work');
  else if (parsed.scope === 'personal') descriptorParts.push('Personal');
  const descriptor = descriptorParts.join(' ');
  const truncationNote = truncated ? ' (task list truncated)' : '';

  if (matched.length === 0) {
    return { command, answer: `No ${descriptor} tasks found${truncationNote}.` };
  }
  const preview = matched.slice(0, 5).map((task) =>
    task.dueDate ? `${task.text} (due ${task.dueDate})` : task.text,
  );
  const moreNote = matched.length > 5 ? ` and ${matched.length - 5} more` : '';
  return {
    command,
    answer: `${matched.length} ${descriptor} task${matched.length === 1 ? '' : 's'}: ${preview.join('; ')}${moreNote}${truncationNote}.`,
  };
}

async function resolveCalendar(
  request: FastifyRequest,
  parsed: Extract<ValidatedRequest, { topic: 'calendar' }>,
  todayKey: string,
  now: Date,
  timeZone: string,
  signal: AbortSignal,
): Promise<WindowsShowDataResolution> {
  const command: WindowsShowDataCommand = {
    operation: 'show-data',
    topic: 'calendar',
    period: parsed.period,
    ...(parsed.filter ? { filter: parsed.filter } : {}),
  };

  if (parsed.filter === 'free') {
    const tool = getRequiredTool(request, 'calendar_find_free_slots', 'calendar', 'Calendar free-slot service');
    if (parsed.intent === 'view') {
      return { command, answer: viewOnlyAnswer(parsed) };
    }
    const { startDate, endDate } = resolveCalendarDateRange(todayKey, parsed.period);
    const windowEnd = localDayStart(shiftDateKey(endDate, 1), timeZone);
    const windowStart = parsed.period === 'today'
      ? (now.getTime() < windowEnd.getTime() ? now : localDayStart(startDate, timeZone))
      : localDayStart(startDate, timeZone);

    const raw = await invokeTool(
      tool,
      {
        startDateTime: windowStart.toISOString(),
        endDateTime: windowEnd.toISOString(),
        durationMinutes: FREE_SLOT_DURATION_MINUTES,
      },
      request,
      signal,
      'calendar',
      'Calendar free-slot service',
    );
    if (!isPlainRecord(raw) || !Array.isArray(raw.slots)) {
      throw new WindowsShowDataError('upstream_unavailable', 'Calendar free-slot service returned an invalid payload.', { topic: 'calendar' });
    }
    let slotTz = timeZone;
    if (typeof raw.timeZone === 'string' && raw.timeZone.trim()) {
      try {
        slotTz = assertValidTimeZone(raw.timeZone.trim());
      } catch {
        throw new WindowsShowDataError('upstream_unavailable', 'Calendar free-slot service returned an invalid time zone.', { topic: 'calendar' });
      }
    }
    const slots = raw.slots
      .filter(isPlainRecord)
      .map((slot) => {
        const startMs = typeof slot.start === 'string' ? Date.parse(slot.start) : Number.NaN;
        const endMs = typeof slot.end === 'string' ? Date.parse(slot.end) : Number.NaN;
        if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return null;
        return {
          start: new Date(startMs),
          end: new Date(endMs),
        };
      })
      .filter((slot): slot is { start: Date; end: Date } => slot !== null);

    const periodLabel = startDate === endDate
      ? `${periodPhrase(parsed.period)} (${startDate})`
      : `${startDate} to ${endDate}`;
    if (slots.length === 0) {
      return { command, answer: `No free periods of at least ${FREE_SLOT_DURATION_MINUTES} minutes for ${periodLabel}.` };
    }
    const multiDay = startDate !== endDate;
    const formatted = slots.slice(0, 8).map(({ start, end }) => {
      const startDay = localDateKey(start, slotTz);
      const endDay = localDateKey(end, slotTz);
      const startClock = formatLocalTime(start, slotTz);
      const endClock = endDay !== startDay && formatLocalTime(end, slotTz) === '00:00'
        ? '24:00'
        : formatLocalTime(end, slotTz);
      return multiDay ? `${startDay} ${startClock}–${endClock}` : `${startClock}–${endClock}`;
    });
    const more = slots.length > 8 ? ` (+${slots.length - 8} more)` : '';
    const truncated = raw.truncated === true ? ' (truncated)' : '';
    return {
      command,
      answer: `Free periods ${periodLabel} (${slotTz}): ${formatted.join(', ')}${more}${truncated}.`,
    };
  }

  const tool = getRequiredTool(request, 'calendar_list_events', 'calendar', 'Calendar events service');
  if (parsed.intent === 'view') {
    return { command, answer: viewOnlyAnswer(parsed) };
  }
  const { startDate, endDate } = resolveCalendarDateRange(todayKey, parsed.period);
  const raw = await invokeTool(
    tool,
    { start: startDate, end: endDate, maxResults: 100 },
    request,
    signal,
    'calendar',
    'Calendar events service',
  );
  if (!isPlainRecord(raw) || !Array.isArray(raw.events)) {
    throw new WindowsShowDataError('upstream_unavailable', 'Calendar events service returned an invalid payload.', { topic: 'calendar' });
  }
  const events = raw.events.filter(isPlainRecord);
  const periodLabel = startDate === endDate
    ? `${periodPhrase(parsed.period)} (${startDate})`
    : `${startDate} to ${endDate}`;
  const truncated = raw.truncated === true ? ' (truncated)' : '';
  if (events.length === 0) {
    return { command, answer: `No personal calendar events scheduled for ${periodLabel}.` };
  }
  const summary = events.slice(0, 5).map((event) => {
    const title = typeof event.summary === 'string' && event.summary.trim() ? event.summary.trim() : 'Untitled event';
    const when = typeof event.startLocal === 'string'
      ? event.startLocal
      : typeof event.start === 'string'
        ? event.start
        : '';
    return when ? `${when} ${title}` : title;
  });
  const more = events.length > 5 ? ` and ${events.length - 5} more` : '';
  return {
    command,
    answer: `${events.length} calendar event${events.length === 1 ? '' : 's'} for ${periodLabel}: ${summary.join('; ')}${more}${truncated}.`,
  };
}

function mapUsagePeriod(period: WindowsShowDataHistoricalPeriod): {
  readonly modelPeriod: 'today' | '7d' | 'current_month' | 'last_month';
  readonly azurePeriod?: AzureUsagePeriod;
} {
  switch (period) {
    case 'today': return { modelPeriod: 'today' };
    case 'week': return { modelPeriod: '7d', azurePeriod: '7d' };
    case 'month': return { modelPeriod: 'current_month', azurePeriod: 'current_month' };
    case 'last_month': return { modelPeriod: 'last_month', azurePeriod: 'last_month' };
  }
}

async function resolveUsage(
  request: FastifyRequest,
  parsed: Extract<ValidatedRequest, { topic: 'usage' }>,
  signal: AbortSignal,
): Promise<WindowsShowDataResolution> {
  const { modelPeriod, azurePeriod } = mapUsagePeriod(parsed.period);
  const usageTool = request.server?.jarvisTools?.get('get_usage');
  const billing = request.server?.usageBilling ?? null;
  if (!usageTool && !(billing && azurePeriod)) {
    throw new WindowsShowDataError('capability_unavailable', 'Usage cost service is unavailable.', { topic: 'usage' });
  }
  const command: WindowsShowDataCommand = { operation: 'show-data', topic: 'usage', period: parsed.period };
  if (parsed.intent === 'view') {
    return { command, answer: viewOnlyAnswer(parsed) };
  }

  const boundedSignal = AbortSignal.any([signal, AbortSignal.timeout(LOOKUP_TIMEOUT_MS)]);
  const [modelRaw, azureRaw] = await Promise.all([
    usageTool
      ? invokeTool(usageTool, { period: modelPeriod }, request, signal, 'usage', 'Usage service')
      : Promise.resolve(undefined),
    billing && azurePeriod
      ? raceWithSignal(billing.azure(azurePeriod, 'service'), boundedSignal, signal, 'usage').catch((error) => {
        if (error instanceof WindowsShowDataError) throw error;
        if (signal.aborted) {
          throw new WindowsShowDataError('aborted', 'Windows data lookup was cancelled.', { topic: 'usage' });
        }
        throw new WindowsShowDataError('upstream_unavailable', 'Azure billing service is currently unavailable.', { topic: 'usage' });
      })
      : Promise.resolve(undefined),
  ]);

  const segments: string[] = [];

  if (modelRaw !== undefined) {
    if (!isPlainRecord(modelRaw) || !isPlainRecord(modelRaw.total)) {
      throw new WindowsShowDataError('upstream_unavailable', 'Usage service returned an invalid payload.', { topic: 'usage' });
    }
    const dkk = typeof modelRaw.total.dkk === 'number' && Number.isFinite(modelRaw.total.dkk) ? modelRaw.total.dkk : null;
    const usd = typeof modelRaw.total.usd === 'number' && Number.isFinite(modelRaw.total.usd) ? modelRaw.total.usd : null;
    if (dkk === null || usd === null) {
      throw new WindowsShowDataError('upstream_unavailable', 'Usage service returned incomplete totals.', { topic: 'usage' });
    }
    const notes: string[] = [];
    if (typeof modelRaw.total.estimatedEntries === 'number' && modelRaw.total.estimatedEntries > 0) {
      notes.push('includes estimates');
    }
    if (modelRaw.truncated === true) notes.push('truncated');
    const noteSuffix = notes.length > 0 ? ` (${notes.join(', ')})` : '';
    segments.push(`AI usage: ${formatMoney(dkk, 'DKK')} (${formatMoney(usd, 'USD')})${noteSuffix}`);
  }

  if (azureRaw !== undefined) {
    const bill = azureRaw.bill;
    if (bill.status === 'ok') {
      const currency = bill.currency ?? 'USD';
      const staleNote = bill.stale ? ' (cached)' : '';
      const throughNote = bill.billedThrough ? `, billed through ${bill.billedThrough}` : '';
      segments.push(`Azure bill: ${formatMoney(bill.total, currency)}${throughNote}${staleNote}`);
    } else if (bill.status === 'unavailable') {
      if (modelRaw === undefined) {
        throw new WindowsShowDataError('upstream_unavailable', 'Azure billing data is currently unavailable.', { topic: 'usage' });
      }
      segments.push('Azure bill: currently unavailable');
    } else if (bill.status === 'not_connected' && modelRaw === undefined) {
      throw new WindowsShowDataError('capability_unavailable', 'Usage billing is not connected.', { topic: 'usage' });
    }
  }

  if (segments.length === 0) {
    throw new WindowsShowDataError('capability_unavailable', 'Usage cost service is unavailable.', { topic: 'usage' });
  }
  return {
    command,
    answer: `Usage costs (${periodPhrase(parsed.period)}): ${segments.join('; ')}.`,
  };
}

interface IndexedNoteSummary {
  readonly path: string;
  readonly title: string;
  readonly updatedAt: string;
  readonly updatedMs: number;
}

function parseNotesPage(raw: unknown): { readonly notes: IndexedNoteSummary[]; readonly hasMore: boolean } {
  if (!isPlainRecord(raw) || !Array.isArray(raw.notes) || typeof raw.hasMore !== 'boolean') {
    throw new WindowsShowDataError('upstream_unavailable', 'Vault notes index returned an invalid payload.', { topic: 'note' });
  }
  const notes: IndexedNoteSummary[] = [];
  for (const item of raw.notes) {
    if (!isPlainRecord(item) || typeof item.path !== 'string' || typeof item.title !== 'string' || typeof item.updatedAt !== 'string') {
      throw new WindowsShowDataError('upstream_unavailable', 'Vault notes index returned a malformed note entry.', { topic: 'note' });
    }
    const updatedMs = Date.parse(item.updatedAt);
    if (!Number.isFinite(updatedMs)) {
      throw new WindowsShowDataError('upstream_unavailable', 'Vault notes index returned an invalid edit timestamp.', { topic: 'note' });
    }
    notes.push({ path: item.path, title: item.title, updatedAt: item.updatedAt, updatedMs });
  }
  return { notes, hasMore: raw.hasMore };
}

function fileStem(notePath: string): string {
  const base = notePath.slice(notePath.lastIndexOf('/') + 1);
  return base.replace(MARKDOWN_SUFFIX_PATTERN, '').normalize('NFC').trim().toLowerCase();
}

async function resolveNote(
  request: FastifyRequest,
  parsed: Extract<ValidatedRequest, { topic: 'note' }>,
  todayKey: string,
  timeZone: string,
  signal: AbortSignal,
): Promise<WindowsShowDataResolution> {
  if ('period' in parsed) {
    const yesterdayKey = shiftDateKey(todayKey, -1);
    const yesterdayStartMs = localDayStart(yesterdayKey, timeZone).getTime();
    const yesterdayEndExclusiveMs = localDayStart(todayKey, timeZone).getTime();

    const matches: IndexedNoteSummary[] = [];
    const seenPaths = new Set<string>();
    let offset = 0;
    let completedWindow = false;

    for (let page = 0; page < MAX_NOTE_PAGES; page += 1) {
      const raw = await injectOwnerJsonGet(
        request,
        `/notes?sort=updated&limit=${NOTES_PAGE_LIMIT}&offset=${offset}`,
        signal,
        'note',
        'Vault notes index',
      );
      const { notes, hasMore } = parseNotesPage(raw);
      for (const note of notes) {
        if (seenPaths.has(note.path)) continue;
        seenPaths.add(note.path);
        if (note.updatedMs >= yesterdayStartMs && note.updatedMs < yesterdayEndExclusiveMs) {
          matches.push(note);
        }
      }
      const reachedBeforeYesterday = notes.length === 0 || notes.at(-1)!.updatedMs < yesterdayStartMs;
      if (!hasMore || reachedBeforeYesterday) {
        completedWindow = true;
        break;
      }
      offset += notes.length;
    }

    if (!completedWindow) {
      throw new WindowsShowDataError(
        'upstream_unavailable',
        'Too many recently edited notes to determine a unique note edited yesterday.',
        { topic: 'note' },
      );
    }
    if (matches.length === 0) {
      throw new WindowsShowDataError('not_found', `No note was edited yesterday (${yesterdayKey}).`, { topic: 'note' });
    }
    if (matches.length > 1) {
      throw new WindowsShowDataError(
        'ambiguous',
        `Multiple notes (${matches.length}) were edited yesterday (${yesterdayKey}); specify which note to open.`,
        { topic: 'note', candidateCount: matches.length },
      );
    }
    const chosen = matches[0]!;
    if (!isValidNotePath(chosen.path)) {
      throw new WindowsShowDataError('upstream_unavailable', 'Resolved note path failed safety validation.', { topic: 'note' });
    }
    return {
      command: { operation: 'show-data', topic: 'note', notePath: chosen.path },
      answer: `Opening the note edited yesterday (${yesterdayKey}): ${chosen.title}.`,
    };
  }

  const normalizedTarget = parsed.noteTitle.normalize('NFC').trim().toLowerCase();
  const candidates: IndexedNoteSummary[] = [];
  const seenPaths = new Set<string>();
  let offset = 0;
  let completedScan = false;

  for (let page = 0; page < MAX_NOTE_TITLE_PAGES; page += 1) {
    const raw = await injectOwnerJsonGet(
      request,
      `/notes?query=${encodeURIComponent(parsed.noteTitle)}&sort=updated&limit=${NOTES_PAGE_LIMIT}&offset=${offset}`,
      signal,
      'note',
      'Vault notes index',
    );
    const { notes, hasMore } = parseNotesPage(raw);
    for (const note of notes) {
      if (seenPaths.has(note.path)) continue;
      seenPaths.add(note.path);
      candidates.push(note);
    }
    if (!hasMore || notes.length === 0) {
      completedScan = true;
      break;
    }
    offset += notes.length;
  }

  if (!completedScan) {
    throw new WindowsShowDataError(
      'upstream_unavailable',
      'Too many matching notes to resolve a unique note by title.',
      { topic: 'note' },
    );
  }

  const exactMatches = candidates.filter((note) => {
    const titleNorm = note.title.normalize('NFC').trim().toLowerCase();
    return titleNorm === normalizedTarget || fileStem(note.path) === normalizedTarget;
  });
  const resolved = exactMatches.length > 0
    ? exactMatches
    : candidates.filter((note) => {
      const titleNorm = note.title.normalize('NFC').trim().toLowerCase();
      return titleNorm.includes(normalizedTarget) || fileStem(note.path).includes(normalizedTarget);
    });

  if (resolved.length === 0) {
    throw new WindowsShowDataError('not_found', 'No note matched the requested title.', { topic: 'note' });
  }
  if (resolved.length > 1) {
    throw new WindowsShowDataError(
      'ambiguous',
      `Multiple notes (${resolved.length}) match the requested title; specify a more exact title.`,
      { topic: 'note', candidateCount: resolved.length },
    );
  }
  const chosen = resolved[0]!;
  if (!isValidNotePath(chosen.path)) {
    throw new WindowsShowDataError('upstream_unavailable', 'Resolved note path failed safety validation.', { topic: 'note' });
  }
  return {
    command: { operation: 'show-data', topic: 'note', notePath: chosen.path },
    answer: `Opening note: ${chosen.title}.`,
  };
}

/**
 * Resolves a structured #2563 Windows `show-data` request against authoritative backend services
 * under the originating owner's permissions. Returns a plain `show-data` command (without
 * `commandId`) and a factual owner-facing answer. Never logs personal data or performs writes.
 */
export async function resolveWindowsShowData(
  request: FastifyRequest,
  input: WindowsDataRequest,
  signal: AbortSignal,
  options?: WindowsShowDataOptions,
): Promise<WindowsShowDataResolution> {
  assertNotAborted(signal);
  let timeZone = DEFAULT_OWNER_TIME_ZONE;
  if (options?.timeZone !== undefined) {
    try {
      timeZone = assertValidTimeZone(options.timeZone);
    } catch {
      throw new WindowsShowDataError('invalid_request', 'Time zone must be a valid IANA identifier.');
    }
  }
  const parsed = parseRequest(input);
  assertOwnerAuthorized(request, parsed.topic);
  assertNotAborted(signal, parsed.topic);

  const now = options?.now ? options.now() : new Date();
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) {
    throw new WindowsShowDataError('upstream_unavailable', 'Server clock is invalid.', { topic: parsed.topic });
  }
  const todayKey = localDateKey(now, timeZone);

  switch (parsed.topic) {
    case 'steps':
      return resolveSteps(request, parsed, todayKey, signal);
    case 'sleep':
      return resolveSleep(request, parsed, todayKey, signal);
    case 'training':
      return resolveTraining(request, parsed, todayKey, timeZone, signal);
    case 'tasks':
      return resolveTasks(request, parsed, todayKey, now.getTime(), signal);
    case 'calendar':
      return resolveCalendar(request, parsed, todayKey, now, timeZone, signal);
    case 'usage':
      return resolveUsage(request, parsed, signal);
    case 'note':
      return resolveNote(request, parsed, todayKey, timeZone, signal);
  }
}
