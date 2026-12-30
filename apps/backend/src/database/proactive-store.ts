import { standaloneSpend } from './pi-spend.js';
import { fencePiCommit, fencedPiStatement } from './pi-worker.js';
import { storedFeeds, updateFeeds } from '../proactive/source-priority.js';
import { backgroundTurnAllowance } from '@jarvis/contracts';
import { randomUUID } from 'node:crypto';
import sql from 'mssql';
import { readWakeLog } from './proactive-wake-log.js';
import { databaseReadRequest } from './wake-retry.js';
import {
  briefingSlotAliases,
  copenhagenDayStart,
  effectiveProactiveSchedule,
  isDefaultProactiveSchedule,
  parseProactiveScheduleJson,
} from '../proactive/time.js';
import { X_STREAM_CHECKPOINT_KEY } from '../proactive/tibo-reset-stream.js';
import {
  defaultProactiveSettings,
  sourceLabels,
  type FeedbackAction,
  type FeedbackGuard,
  type FindingInput,
  type FindingWriteGuard,
  type ProactiveSettingsPatch,
  type ProactiveStore,
} from '../proactive/store.js';
import {
  findingCategories, RELEASED_RUN_REASON, RUN_LEASE_MS, sourceIds, type FindingCategory, type Item, type ProactiveSettings,
  type RunSummary, type SourceId, type SourceStatus, type SuggestionScope,
} from '../proactive/types.js';
import { findingAllowed, itemAllowed } from '../proactive/policy.js';
import {
  effectiveDailyOutreachLimit,
  effectiveDailyXWatchChecksLimit,
  proactiveSettingsRevision,
  ProactiveSettingsConflictError,
} from '../proactive/preferences.js';
import { createSqlPriorityPolicyStore } from './proactive-priority-store.js';

interface ItemRow {
  id: string;
  kind: Item['kind'];
  title: string;
  body: string;
  category: Item['category'];
  owner_requested: boolean;
  suggestion_scope: SuggestionScope | null;
  urgency: Item['urgency'];
  due_at: Date | string | null;
  evidence_json: string | null;
  state: Item['state'];
  snoozed_until: Date | string | null;
  feedback: Item['feedback'];
  fewer_at: Date | string | null;
  asked_in_chat_at: Date | string | null;
  run_id: string | null;
  todo_added: boolean;
  created_at: Date | string;
}

interface RunRow {
  id: string;
  trigger: RunSummary['trigger'];
  slot_key: string | null;
  status: RunSummary['status'];
  reason: string | null;
  started_at: Date | string;
  finished_at: Date | string | null;
  finding_count: number;
  claim_generation: number;
  lease_until?: Date | string | null;
}

interface InternalEvidence {
  evidence: Item['evidence'];
  eventStartAt?: string | null;
  eventEndAt?: string | null;
  relatedCategories?: FindingCategory[];
}

function iso(value: Date | string | null): string | null {
  if (value === null) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function parseEvidence(value: string | null): InternalEvidence {
  if (!value) return { evidence: [] };
  try {
    const parsed: unknown = JSON.parse(value);
    if (Array.isArray(parsed)) return { evidence: parsed as Item['evidence'] };
    if (typeof parsed === 'object' && parsed !== null && Array.isArray((parsed as InternalEvidence).evidence)) {
      return parsed as InternalEvidence;
    }
  } catch { /* A malformed legacy value is exposed as empty evidence. */ }
  return { evidence: [] };
}

/** Run in the caller's transaction so evidence, task pins and the rename journal settle together. */
export async function renameTaskEvidence(
  transaction: sql.Transaction, owner: string, moves: readonly { from: string; to: string }[],
  versions: readonly { path: string; before: string; after: string }[] = [],
): Promise<number> {
  const byFrom = new Map(moves.map(({ from, to }) => [from, to]));
  const request = new sql.Request(transaction).input('owner', sql.UniqueIdentifier, owner);
  const newVersions = new Map(versions.map(v => [v.path + '#' + v.before, v.after]));
  const paths = new Set([...byFrom.keys(), ...versions.map(v => v.path)]);
  const conditions = [...paths].map((path, index) => {
    request.input(`from${index}`, sql.NVarChar(512), path);
    return `CHARINDEX(@from${index}, evidence_json) > 0`;
  });
  const rows = await request.query<{ id: string; evidence_json: string | null }>(
    `SELECT id, evidence_json FROM dbo.proactive_items WITH (UPDLOCK, HOLDLOCK)
     WHERE owner_object_id = @owner AND evidence_json IS NOT NULL AND (${conditions.join(' OR ')});`,
  );
  let updated = 0;
  for (const row of rows.recordset) {
    let raw: unknown;
    try { raw = row.evidence_json ? JSON.parse(row.evidence_json) : null; } catch { continue; }
    const parsed = parseEvidence(row.evidence_json);
    let changed = false;
    const evidence = parsed.evidence.map((entry) => {
      if (!entry.task) return entry;
      const { path, version } = entry.task;
      const nextPath = byFrom.get(path) ?? path;
      const nextVersion = newVersions.get(path + '#' + version) ?? version;
      if (nextPath === path && nextVersion === version) return entry;
      changed = true;
      return { ...entry, task: { ...entry.task, path: nextPath, version: nextVersion } };
    });
    if (!changed) continue;
    const nextJson = Array.isArray(raw) ? JSON.stringify(evidence) : JSON.stringify({ ...parsed, evidence });
    await new sql.Request(transaction)
      .input('owner', sql.UniqueIdentifier, owner)
      .input('id', sql.UniqueIdentifier, row.id)
      .input('evidence', sql.NVarChar(sql.MAX), nextJson)
      .query('UPDATE dbo.proactive_items SET evidence_json = @evidence WHERE id = @id AND owner_object_id = @owner;');
    updated += 1;
  }
  return updated;
}

function mapItem(row: ItemRow): Item {
  const parsedEvidence = parseEvidence(row.evidence_json);
  return {
    id: row.id.toLowerCase(),
    kind: row.kind,
    title: row.title,
    body: row.body,
    category: row.category,
    ...(row.owner_requested ? { ownerRequested: true } : {}),
    urgency: row.urgency,
    dueAt: iso(row.due_at),
    evidence: parsedEvidence.evidence,
    suggestionScope: row.suggestion_scope ?? 'unknown',
    ...(parsedEvidence.relatedCategories === undefined ? {} : { relatedCategories: parsedEvidence.relatedCategories }),
    state: row.state,
    ...(row.asked_in_chat_at ? { conversationState: 'asked_in_chat' } : {}),
    snoozedUntil: iso(row.snoozed_until),
    feedback: row.feedback,
    fewerLikeThis: row.fewer_at != null,
    runId: row.run_id?.toLowerCase() ?? null,
    todoAdded: row.todo_added,
    createdAt: iso(row.created_at)!,
  };
}

function mapRun(row: RunRow): RunSummary {
  return {
    id: row.id.toLowerCase(),
    trigger: row.trigger,
    slot: row.slot_key,
    status: row.status,
    reason: row.status === 'running' ? null : row.reason,
    startedAt: iso(row.started_at)!,
    finishedAt: iso(row.finished_at),
    findingCount: row.finding_count,
  };
}

function parseJson<T>(value: string | null, fallback: T): T {
  if (value === null) return fallback;
  try { return JSON.parse(value) as T; } catch { return fallback; }
}

function parseCategories(value: string | null, defaults: ProactiveSettings['categories']): ProactiveSettings['categories'] {
  const parsed = parseJson<unknown>(value, {});
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return { ...defaults };
  const record = parsed as Record<string, unknown>;
  return Object.fromEntries(findingCategories.map((category) => [
    category, typeof record[category] === 'boolean' ? record[category] : defaults[category],
  ])) as ProactiveSettings['categories'];
}

export interface ProactiveSettingsRow {
  paused: boolean;
  monthly_budget_dkk: number;
  background_turns_per_day: number;
  daily_outreach_limit?: number | null;
  daily_x_watch_checks_limit?: number | null;
  sources_json: string;
  categories_json: string | null;
  suggestion_scope: ProactiveSettings['suggestionScope'] | null;
  news_feeds_json: string;
  brain_instructions: string | null;
  schedule_json?: string | null;
}

export function proactiveSettingsFromRow(
  row: ProactiveSettingsRow,
  defaults: ProactiveSettings = defaultProactiveSettings(),
): ProactiveSettings {
  const { github, ...stored } = parseJson<Partial<ProactiveSettings['sources']> & { github?: unknown }>(row.sources_json, {});
  const schedule = parseProactiveScheduleJson(row.schedule_json);
  const dailyOutreachLimit = row.daily_outreach_limit == null
    ? undefined
    : effectiveDailyOutreachLimit({ dailyOutreachLimit: row.daily_outreach_limit });
  const dailyXWatchChecksLimit = row.daily_x_watch_checks_limit == null
    ? undefined
    : effectiveDailyXWatchChecksLimit({ dailyXWatchChecksLimit: row.daily_x_watch_checks_limit });
  return {
    paused: row.paused,
    monthlyBudgetDkk: row.monthly_budget_dkk,
    // The database allows more than the contract; every reader sees at most the contract maximum.
    backgroundTurnsPerDay: Math.min(row.background_turns_per_day, backgroundTurnAllowance.maximum),
    ...(dailyOutreachLimit === undefined ? {} : { dailyOutreachLimit }),
    ...(dailyXWatchChecksLimit === undefined ? {} : { dailyXWatchChecksLimit }),
    sources: { ...defaults.sources, ...stored },
    ...(github === true ? { repositoryEvents: true } : {}),
    categories: parseCategories(row.categories_json, defaults.categories),
    suggestionScope: row.suggestion_scope === 'personal' || row.suggestion_scope === 'work' || row.suggestion_scope === 'all'
      ? row.suggestion_scope : defaults.suggestionScope,
    ...storedFeeds(parseJson<unknown>(row.news_feeds_json, null), defaults.newsFeeds),
    ...(row.brain_instructions == null ? {} : { brainInstructions: row.brain_instructions }),
    ...(schedule ? { schedule } : {}),
  };
}

const itemColumns = [
  'id', 'kind', 'title', 'body', 'category', 'owner_requested', 'suggestion_scope', 'urgency', 'due_at', 'evidence_json', 'state',
  'snoozed_until', 'feedback', 'fewer_at', 'asked_in_chat_at', 'run_id', 'todo_added', 'created_at',
];
function itemSelect(prefix = ''): string {
  return itemColumns.map((column) => prefix ? `${prefix}.${column}` : column).join(', ');
}

/** The month's spend before `dayStart`, and wake and scoring spend since; the reservation passes its transaction's request. */
export async function readDayTotals(request: sql.Request, owner: string, month: string, dayStart: Date) {
  const { recordset } = await request
    .input('owner', sql.UniqueIdentifier, owner)
    .input('month', sql.Char(7), month)
    .input('dayStart', sql.DateTime2, dayStart)
    .query<{ before_day: number | null; day: number | null; reported: number | null }>(`SELECT
        SUM(CASE WHEN s.created_at < @dayStart THEN COALESCE(b.actual_dkk, s.cap_charge_dkk, s.estimated_dkk) END) AS before_day,
        SUM(CASE WHEN s.created_at >= @dayStart AND s.kind IN ('turn', 'scoring') THEN COALESCE(b.actual_dkk, s.cap_charge_dkk, s.estimated_dkk) END) AS day,
        SUM(CASE WHEN s.created_at >= @dayStart AND s.kind IN ('turn', 'scoring') THEN s.estimated_dkk END) AS reported
      FROM dbo.pi_budget_spend s WITH (HOLDLOCK)
      LEFT JOIN dbo.proactive_event_batches b ON b.owner_object_id = s.owner_object_id AND b.id = s.run_id
      WHERE s.owner_object_id = @owner AND s.month_key = @month;`);
  const day = Number(recordset[0]?.day ?? 0);
  const reportedDay = Number(recordset[0]?.reported ?? 0);
  return { beforeDay: Number(recordset[0]?.before_day ?? 0), day, ...(reportedDay === day ? {} : { reportedDay }) };
}

/**
 * The SQL twin of `itemAllowed`: appended to a statement on `dbo.proactive_items`, it hides a finding whose category,
 * related categories or suggestion scope the owner has switched off. Declares @categoryFlags, @suggestionScope and
 * @travelEnabled on `request`.
 */
export function itemPolicySql(request: sql.Request, settings: ProactiveSettings): string {
  request
    .input('categoryFlags', sql.NVarChar(sql.MAX), JSON.stringify(settings.categories))
    .input('suggestionScope', sql.NVarChar(16), settings.suggestionScope)
    .input('travelEnabled', sql.Bit, settings.categories.travel);
  return `AND (kind <> N'finding' OR category IS NULL OR owner_requested = 1 OR (
      EXISTS (SELECT 1 FROM OPENJSON(@categoryFlags) AS category_flag
        WHERE category_flag.[key] COLLATE Latin1_General_100_BIN2 = category
          AND category_flag.[value] = N'true')
      AND (@suggestionScope = N'all' OR suggestion_scope = @suggestionScope)
      AND (@travelEnabled = 1 OR (
        category <> N'travel' AND NOT EXISTS (
          SELECT 1 FROM OPENJSON(
            CASE WHEN ISJSON(evidence_json) = 1 THEN evidence_json ELSE N'{}' END, '$.relatedCategories'
          ) AS related
          WHERE related.[value] = N'travel'
        )
      ))
      AND NOT EXISTS (
        SELECT 1 FROM OPENJSON(
          CASE WHEN ISJSON(evidence_json) = 1 THEN evidence_json ELSE N'{}' END, '$.relatedCategories'
        ) AS related
        WHERE NOT EXISTS (SELECT 1 FROM OPENJSON(@categoryFlags) AS related_flag
          WHERE related_flag.[key] COLLATE Latin1_General_100_BIN2 = related.[value]
            AND related_flag.[value] = N'true')
      )
    ))`;
}

/**
 * Appended to a statement on `dbo.proactive_items`, it holds only while the finding still equals what the caller read
 * (state, snooze, feedback, text, due time and urgency). Declares the @expected* parameters on `request`.
 */
export function feedbackGuardSql(request: sql.Request, expected: FeedbackGuard): string {
  request.input('expectedState', sql.NVarChar(16), expected.state)
    .input('expectedSnooze', sql.DateTime2, expected.snoozedUntil ? new Date(expected.snoozedUntil) : null)
    .input('expectedFeedback', sql.NVarChar(16), expected.feedback)
    .input('expectedTitle', sql.NVarChar(200), expected.title)
    .input('expectedBody', sql.NVarChar(sql.MAX), expected.body)
    .input('expectedDue', sql.DateTime2, expected.dueAt ? new Date(expected.dueAt) : null)
    .input('expectedUrgency', sql.NVarChar(24), expected.urgency);
  return `AND state = @expectedState
    AND (snoozed_until = @expectedSnooze OR (snoozed_until IS NULL AND @expectedSnooze IS NULL))
    AND (feedback = @expectedFeedback OR (feedback IS NULL AND @expectedFeedback IS NULL))
    AND title = @expectedTitle AND body = @expectedBody AND urgency = @expectedUrgency
    AND (due_at = @expectedDue OR (due_at IS NULL AND @expectedDue IS NULL))`;
}

/** A read that leaves the queue for a connection, or the server, once `signal` aborts. */
async function cancellable<T>(request: sql.Request, signal: AbortSignal | undefined,
  run: (request: sql.Request) => Promise<T>): Promise<T> {
  if (!signal) return run(request);
  signal.throwIfAborted();
  const cancel = () => { request.cancel(); };
  signal.addEventListener('abort', cancel, { once: true });
  try { return await run(request); }
  finally { signal.removeEventListener('abort', cancel); }
}

export function createProactiveStore(pool: sql.ConnectionPool, ownerObjectId: string, announceChat?: () => void): ProactiveStore {
  const owner = ownerObjectId.toLowerCase();
  const { reserveSpend, releaseSpend, recoverSpend, settle, rehearsalTotals } = standaloneSpend(pool, owner);
  const defaults = defaultProactiveSettings();
  const preferenceListeners = new Set<() => void>();
  const readSettings = async (signal?: AbortSignal): Promise<ProactiveSettings> => {
    const { recordset } = await cancellable(databaseReadRequest(pool)
      .input('owner', sql.UniqueIdentifier, owner), signal, request => request
      .query<ProactiveSettingsRow>(`SELECT paused, monthly_budget_dkk, background_turns_per_day,
          daily_outreach_limit, daily_x_watch_checks_limit, sources_json, categories_json, suggestion_scope,
          news_feeds_json, brain_instructions, schedule_json
        FROM dbo.proactive_settings WHERE owner_object_id = @owner;`));
    return recordset[0] ? proactiveSettingsFromRow(recordset[0], defaults) : {
      ...defaults,
      sources: { ...defaults.sources },
      categories: { ...defaults.categories },
      newsFeeds: [...defaults.newsFeeds],
    };
  };
  const applyItemPolicy = itemPolicySql;
  return {
    recentWakes: limit => readWakeLog(pool, owner, limit),
    settings: {
      read: readSettings,
      async patch(patch: ProactiveSettingsPatch, expectedRevision?: string) {
        const transaction = new sql.Transaction(pool);
        await transaction.begin();
        try {
          const read = await new sql.Request(transaction)
            .input('owner', sql.UniqueIdentifier, owner)
            .query<ProactiveSettingsRow>(`SELECT paused, monthly_budget_dkk, background_turns_per_day,
                daily_outreach_limit, daily_x_watch_checks_limit, sources_json, categories_json, suggestion_scope,
                news_feeds_json, brain_instructions, schedule_json
              FROM dbo.proactive_settings WITH (UPDLOCK, HOLDLOCK) WHERE owner_object_id = @owner;`);
          const row = read.recordset[0];
          const current: ProactiveSettings = row ? proactiveSettingsFromRow(row, defaults) : defaults;
          if (expectedRevision !== undefined && proactiveSettingsRevision(current) !== expectedRevision) {
            throw new ProactiveSettingsConflictError();
          }
          const currentEffectiveSchedule = effectiveProactiveSchedule(current.schedule);
          const nextScheduleCandidate = patch.schedule === undefined
            ? current.schedule
            : effectiveProactiveSchedule({
              briefingTimes: patch.schedule.briefingTimes ?? currentEffectiveSchedule.briefingTimes,
              digestTimes: patch.schedule.digestTimes ?? currentEffectiveSchedule.digestTimes,
            });
          const nextSchedule = nextScheduleCandidate && !isDefaultProactiveSchedule(nextScheduleCandidate)
            ? nextScheduleCandidate
            : undefined;
          const { schedule: _ignoredSchedule, ...restPatch } = patch;
          void _ignoredSchedule;
          const updated: ProactiveSettings = {
            ...current,
            ...restPatch,
            sources: { ...current.sources, ...patch.sources },
            categories: { ...current.categories, ...patch.categories },
            ...updateFeeds(current, patch),
            ...(nextSchedule ? { schedule: nextSchedule } : {}),
          };
          if (!nextSchedule) delete updated.schedule;
          const disabledSources = sourceIds.filter((source) =>
            current.sources[source] && !updated.sources[source]);
          const invalidatedAt = new Date();
          await new sql.Request(transaction)
            .input('owner', sql.UniqueIdentifier, owner)
            .input('paused', sql.Bit, updated.paused)
            .input('budget', sql.Int, updated.monthlyBudgetDkk)
            .input('backgroundTurns', sql.Int, updated.backgroundTurnsPerDay)
            .input('dailyOutreachLimit', sql.Int, updated.dailyOutreachLimit ?? null)
            .input('dailyXWatchChecksLimit', sql.Int, updated.dailyXWatchChecksLimit ?? null)
            .input('sources', sql.NVarChar(sql.MAX), JSON.stringify({
              ...updated.sources,
              ...(updated.repositoryEvents === undefined ? {} : { github: updated.repositoryEvents }),
            }))
            .input('categories', sql.NVarChar(sql.MAX), JSON.stringify(updated.categories))
            .input('suggestionScope', sql.NVarChar(16), updated.suggestionScope)
            .input('feeds', sql.NVarChar(sql.MAX), JSON.stringify(updated.newsFeedItems?.some(item => item.priority !== 'normal') ? updated.newsFeedItems : updated.newsFeeds))
            .input('brain', sql.NVarChar(sql.MAX), updated.brainInstructions ?? null)
            .input('schedule', sql.NVarChar(sql.MAX), updated.schedule ? JSON.stringify(updated.schedule) : null)
            .query(`MERGE dbo.proactive_settings WITH (HOLDLOCK) AS target
              USING (SELECT @owner AS owner_object_id) AS source
              ON target.owner_object_id = source.owner_object_id
              WHEN MATCHED THEN UPDATE SET paused = @paused, monthly_budget_dkk = @budget,
                background_turns_per_day = @backgroundTurns,
                daily_outreach_limit = @dailyOutreachLimit,
                daily_x_watch_checks_limit = @dailyXWatchChecksLimit,
                sources_json = @sources, categories_json = @categories, suggestion_scope = @suggestionScope,
                news_feeds_json = @feeds, brain_instructions = @brain, schedule_json = @schedule,
                updated_at = SYSUTCDATETIME()
              WHEN NOT MATCHED THEN INSERT
                (owner_object_id, paused, monthly_budget_dkk, background_turns_per_day, daily_outreach_limit, daily_x_watch_checks_limit,
                 sources_json, categories_json, suggestion_scope, news_feeds_json, brain_instructions, schedule_json)
                VALUES (@owner, @paused, @budget, @backgroundTurns, @dailyOutreachLimit, @dailyXWatchChecksLimit,
                 @sources, @categories, @suggestionScope, @feeds, @brain, @schedule);`);
          if (disabledSources.length > 0) {
            await new sql.Request(transaction)
              .input('owner', sql.UniqueIdentifier, owner)
              .input('disabledSources', sql.NVarChar(sql.MAX), JSON.stringify(disabledSources))
              .input('invalidatedAt', sql.DateTime2, invalidatedAt)
              .query(`MERGE dbo.proactive_source_status WITH (HOLDLOCK) AS target
                USING (
                  SELECT [value] COLLATE Latin1_General_100_BIN2 AS source_id
                  FROM OPENJSON(@disabledSources)
                ) AS source
                ON target.owner_object_id = @owner AND target.source_id = source.source_id
                WHEN MATCHED THEN UPDATE SET
                  state = N'stale', reason = N'source_disabled',
                  invalidated_at = CASE
                    WHEN target.observed_at >= target.verified_at
                      AND target.observed_at > @invalidatedAt THEN target.observed_at
                    WHEN target.verified_at > @invalidatedAt THEN target.verified_at
                    ELSE @invalidatedAt END,
                  verified_at = CASE WHEN target.verified_at > @invalidatedAt
                    THEN target.verified_at ELSE @invalidatedAt END
                WHEN NOT MATCHED THEN INSERT (
                  owner_object_id, source_id, state, reason, observed_at, verified_at, invalidated_at
                ) VALUES (
                  @owner, source.source_id, N'stale', N'source_disabled',
                  @invalidatedAt, @invalidatedAt, @invalidatedAt
                );
                UPDATE authority
                  SET invalidated_at = status.invalidated_at,
                    stale_reason = N'source_disabled'
                FROM dbo.pi_situation_ref_authority AS authority
                INNER JOIN dbo.proactive_source_status AS status
                  ON status.owner_object_id = authority.owner_object_id
                  AND status.source_id COLLATE Latin1_General_100_BIN2 = authority.source_id
                INNER JOIN OPENJSON(@disabledSources) AS disabled
                  ON disabled.[value] COLLATE Latin1_General_100_BIN2 = authority.source_id
                WHERE authority.owner_object_id = @owner
                  AND authority.invalidated_at IS NULL;`);
          }
          await transaction.commit();
          if (patch.newsFeedItems || patch.newsFeeds || current.paused !== updated.paused ||
              current.backgroundTurnsPerDay !== updated.backgroundTurnsPerDay ||
              effectiveDailyOutreachLimit(current) !== effectiveDailyOutreachLimit(updated) ||
              effectiveDailyXWatchChecksLimit(current) !== effectiveDailyXWatchChecksLimit(updated) ||
              (current.repositoryEvents === true) !== (updated.repositoryEvents === true) ||
              JSON.stringify(effectiveProactiveSchedule(current.schedule)) !== JSON.stringify(effectiveProactiveSchedule(updated.schedule)) ||
              sourceIds.some((source) => current.sources[source] !== updated.sources[source]) ||
              current.suggestionScope !== updated.suggestionScope ||
              Object.keys(updated.categories).some((category) =>
                current.categories[category as FindingCategory] !== updated.categories[category as FindingCategory])) {
            for (const listener of preferenceListeners) {
              try { listener(); } catch { /* The SQL preference update is already committed. */ }
            }
          }
          return updated;
        } catch (error) {
          try { await transaction.rollback(); } catch { /* Preserve the store failure. */ }
          throw error;
        }
      },
      subscribePreferencesChanged(listener) {
        preferenceListeners.add(listener);
        return () => preferenceListeners.delete(listener);
      },
    },
    items: {
      async list(state, limit, now) {
        const settings = await readSettings();
        const request = databaseReadRequest(pool)
          .input('owner', sql.UniqueIdentifier, owner)
          .input('limit', sql.Int, limit)
          .input('now', sql.DateTime2, now);
        const policy = applyItemPolicy(request, settings);
        const where = state === 'asked_in_chat' ? 'AND asked_in_chat_at IS NOT NULL'
          : state === 'all' ? '' : state === 'fewer' ? 'AND fewer_at IS NOT NULL' : state === 'open'
          ? `AND (state IN (N'new', N'seen') OR (state = N'snoozed' AND snoozed_until <= @now))`
          : state === 'earlier' ? `AND (state = N'dismissed' OR (state = N'snoozed' AND (snoozed_until IS NULL OR snoozed_until > @now)))`
          : 'AND state = @state';
        if (state === 'new' || state === 'seen') request.input('state', sql.NVarChar(16), state);
        const { recordset } = await request.query<ItemRow>(`SELECT TOP (@limit) ${itemSelect()}
          FROM dbo.proactive_items WHERE owner_object_id = @owner ${where} ${policy}
          ORDER BY ${state === 'fewer' ? 'fewer_at' : 'created_at'} DESC, id DESC;`);
        return recordset.map(mapItem).filter((item) => itemAllowed(settings, item));
      },
      async get(id, markLoaded = false) {
        const settings = await readSettings();
        const request = (markLoaded ? pool.request() : databaseReadRequest(pool))
          .input('owner', sql.UniqueIdentifier, owner)
          .input('id', sql.UniqueIdentifier, id);
        const policy = applyItemPolicy(request, settings);
        const query = markLoaded
          ? `UPDATE dbo.proactive_items SET opened_at = COALESCE(opened_at, SYSUTCDATETIME())
              OUTPUT ${itemSelect('inserted')} WHERE owner_object_id = @owner AND id = @id ${policy};`
          : `SELECT ${itemSelect()} FROM dbo.proactive_items WHERE owner_object_id = @owner AND id = @id ${policy};`;
        const { recordset } = await request.query<ItemRow>(query);
        const item = recordset[0] ? mapItem(recordset[0]) : undefined;
        return item && itemAllowed(settings, item) ? item : undefined;
      },
      async getMany(ids) {
        const settings = await readSettings();
        const uniqueIds = [...new Set(ids.map((id) => id.toLowerCase()))];
        if (uniqueIds.length === 0) return [];
        const request = databaseReadRequest(pool).input('owner', sql.UniqueIdentifier, owner);
        const policy = applyItemPolicy(request, settings);
        const parameters = uniqueIds.map((id, index) => {
          const name = `item${index}`;
          request.input(name, sql.UniqueIdentifier, id);
          return `@${name}`;
        });
        const { recordset } = await request.query<{ id: string; state: Item['state'] }>(`
          SELECT id, state FROM dbo.proactive_items
          WHERE owner_object_id = @owner AND id IN (${parameters.join(', ')}) ${policy};`);
        return recordset.map((row) => ({ id: row.id.toLowerCase(), state: row.state }));
      },
      async snoozedIds(now) {
        const { recordset } = await databaseReadRequest(pool)
          .input('owner', sql.UniqueIdentifier, owner)
          .input('now', sql.DateTime2, now)
          .query<{ id: string }>(`SELECT id FROM dbo.proactive_items
            WHERE owner_object_id = @owner AND state = N'snoozed' AND snoozed_until > @now;`);
        return recordset.map((row) => row.id.toLowerCase());
      },
      async applyFeedback(id, action: FeedbackAction, snoozeUntil, expected) {
        const settings = await readSettings();
        const request = pool.request()
          .input('owner', sql.UniqueIdentifier, owner)
          .input('id', sql.UniqueIdentifier, id);
        const policy = applyItemPolicy(request, settings);
        const guardSql = expected ? feedbackGuardSql(request, expected) : '';
        const { recordset } = await request
          .input('action', sql.NVarChar(16), action)
          .input('snoozeUntil', sql.DateTime2, snoozeUntil ? new Date(snoozeUntil) : null)
          .query<ItemRow>(`UPDATE dbo.proactive_items
            SET state = CASE
                  WHEN @action = N'dismiss' THEN N'dismissed'
                  WHEN @action = N'seen' AND state = N'new' THEN N'seen'
                  WHEN @action = N'snooze' THEN N'snoozed'
                  ELSE state END,
                snoozed_until = CASE WHEN @action = N'snooze' THEN @snoozeUntil ELSE snoozed_until END,
                fewer_at = CASE WHEN @action = N'fewer' THEN COALESCE(fewer_at, SYSUTCDATETIME())
                                WHEN @action = N'undo_fewer' THEN NULL ELSE fewer_at END,
                feedback = CASE WHEN @action IN (N'useful', N'wrong') THEN @action ELSE feedback END
            OUTPUT ${itemSelect('inserted')}
            WHERE id = @id AND owner_object_id = @owner ${policy}
            ${guardSql};`);
        const item = recordset[0] ? mapItem(recordset[0]) : undefined;
        return item && itemAllowed(settings, item) ? item : undefined;
      },
      async upsertFinding(input: FindingInput, guard?: FindingWriteGuard) {
        const transaction = new sql.Transaction(pool);
        let activeRequest: sql.Request | undefined;
        let leaseUntil: number | undefined;
        const cancel = () => { activeRequest?.cancel(); };
        const check = () => {
          guard?.check();
          guard?.signal.throwIfAborted();
          if (guard && leaseUntil !== undefined && leaseUntil <= guard.now().getTime()) {
            throw new Error('lease_lost');
          }
        };
        const query = async <T>(request: sql.Request, statement: string) => {
          check();
          activeRequest = request;
          try { return await request.query<T>(statement); }
          finally { activeRequest = undefined; }
        };
        guard?.signal.addEventListener('abort', cancel);
        try {
          check();
          await transaction.begin();
          if (guard) {
            const lease = await query<RunRow>(new sql.Request(transaction)
              .input('owner', sql.UniqueIdentifier, owner)
              .input('runId', sql.UniqueIdentifier, guard.runId),
            `SELECT status, claim_generation, lease_until
              FROM dbo.proactive_runs WITH (UPDLOCK, HOLDLOCK)
              WHERE owner_object_id = @owner AND id = @runId;`);
            const run = lease.recordset[0];
            if (input.runId !== guard.runId || !run || run.status !== 'running' ||
                Number(run.claim_generation) !== guard.generation || !run.lease_until ||
                new Date(run.lease_until).getTime() <= guard.now().getTime()) {
              throw new Error('lease_lost');
            }
            leaseUntil = new Date(run.lease_until).getTime();
          }
          const currentSettings = await query<ProactiveSettingsRow>(new sql.Request(transaction)
            .input('owner', sql.UniqueIdentifier, owner),
          `SELECT paused, monthly_budget_dkk, background_turns_per_day, sources_json, categories_json, suggestion_scope,
              news_feeds_json, brain_instructions, schedule_json
            FROM dbo.proactive_settings WITH (UPDLOCK, HOLDLOCK) WHERE owner_object_id = @owner;`);
          const latest = currentSettings.recordset[0]
            ? proactiveSettingsFromRow(currentSettings.recordset[0], defaults) : defaults;
          if (input.ownerRequested !== true &&
              !findingAllowed(latest, input.category, input.suggestionScope ?? 'unknown', input.relatedCategories)) {
            throw new Error('finding_not_allowed');
          }
          const lockName = `jarvis.proactive.finding:${owner}:${input.dedupeKey}`;
          const lock = await query<{ result: number }>(new sql.Request(transaction)
            .input('resource', sql.NVarChar(255), lockName.slice(0, 255)),
            `DECLARE @result int;
              EXEC @result = sys.sp_getapplock @Resource = @resource, @LockMode = 'Exclusive',
                @LockOwner = 'Transaction', @LockTimeout = 10000;
              SELECT @result AS result;`);
          if ((lock.recordset[0]?.result ?? -1) < 0) throw new Error('Finding lock was not acquired');
          // Prefer the stable key, then an explicit dismissal, then the most recent dated Inbox card.
          const datedKey = `LEFT(dedupe_key, LEN(@key) + 1) = @key + N':' AND
            SUBSTRING(dedupe_key, LEN(@key) + 2, 64) LIKE N'[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'`;
          const keyFilter = input.adoptDatedInboxKey
            ? `(dedupe_key = @key OR (${datedKey}))
               ORDER BY CASE WHEN dedupe_key = @key THEN 0 WHEN state = N'dismissed' THEN 1 ELSE 2 END, dedupe_key DESC`
            : 'dedupe_key = @key';
          const existingResult = await query<ItemRow & { dedupe_key: string }>(new sql.Request(transaction)
            .input('owner', sql.UniqueIdentifier, owner)
            .input('key', sql.NVarChar(64), input.dedupeKey),
            `SELECT TOP (1) ${itemSelect()}, dedupe_key
              FROM dbo.proactive_items WITH (UPDLOCK, HOLDLOCK)
              WHERE owner_object_id = @owner AND ${keyFilter};`);
          const existingRow = existingResult.recordset[0];
          const existing = existingRow ? mapItem(existingRow) : undefined;
          const priorEvidence = existingRow ? parseEvidence(existingRow.evidence_json) : undefined;
          const changed = existing !== undefined && (
            existing.dueAt !== input.dueAt ||
            (priorEvidence?.eventStartAt ?? null) !== (input.eventStartAt ?? null) ||
            (priorEvidence?.eventEndAt ?? null) !== (input.eventEndAt ?? null) ||
            (input.urgency === 'time_critical' && existing.urgency !== 'time_critical')
          );
          const evidence: InternalEvidence = {
            evidence: input.evidence,
            eventStartAt: input.eventStartAt ?? null,
            eventEndAt: input.eventEndAt ?? null,
            ...(input.relatedCategories === undefined ? {} : { relatedCategories: [...input.relatedCategories] }),
          };
          const id = existing?.id ?? randomUUID();
          const state = existing
            ? existing.state === 'dismissed' && changed ? 'new' : existing.state
            : 'new';
          const request = new sql.Request(transaction)
            .input('id', sql.UniqueIdentifier, id)
            .input('owner', sql.UniqueIdentifier, owner)
            .input('key', sql.NVarChar(64), input.dedupeKey)
            .input('title', sql.NVarChar(200), input.title)
            .input('body', sql.NVarChar(500), input.body)
            .input('category', sql.NVarChar(32), input.category)
            .input('ownerRequested', sql.Bit, input.ownerRequested === true)
            .input('suggestionScope', sql.NVarChar(16), input.suggestionScope ?? 'unknown')
            .input('urgency', sql.NVarChar(24), input.urgency)
            .input('dueAt', sql.DateTime2, input.dueAt ? new Date(input.dueAt) : null)
            .input('evidence', sql.NVarChar(sql.MAX), JSON.stringify(evidence))
            .input('state', sql.NVarChar(16), state)
            .input('changed', sql.Bit, changed)
            .input('runId', sql.UniqueIdentifier, input.runId);
          const saved = existing
            ? await query<ItemRow>(request, `UPDATE dbo.proactive_items SET
                title = @title, body = @body, category = @category, suggestion_scope = @suggestionScope,
                  owner_requested = @ownerRequested,
                urgency = @urgency,
                due_at = @dueAt, evidence_json = @evidence, state = @state,
                asked_in_chat_at = CASE WHEN @changed = 1 THEN NULL ELSE asked_in_chat_at END,
                run_id = @runId, language = N'en', dedupe_key = @key
              OUTPUT ${itemSelect('inserted')}
              WHERE id = @id AND owner_object_id = @owner;`)
            : await query<ItemRow>(request, `INSERT dbo.proactive_items
                (id, owner_object_id, kind, title, body, delivery_state, category, suggestion_scope, urgency, due_at,
                 owner_requested, evidence_json, state, run_id, language, dedupe_key)
              OUTPUT inserted.${itemSelect().replaceAll(', ', ', inserted.').replaceAll('\n    ', '\n    inserted.')}
              VALUES (@id, @owner, N'finding', @title, @body, N'queued', @category, @suggestionScope, @urgency, @dueAt,
                @ownerRequested,
                @evidence, @state, @runId, N'en', @key);`);
          const row = saved.recordset[0];
          if (!row) throw new Error('Finding could not be saved');
          // The finding lock also serializes retries for this reminder occurrence.
          let newMessage = false;
          if (input.shareReminderInChat) {
            const occurrenceId = id.toLowerCase();
            const result = await query<{ stored: number }>(new sql.Request(transaction)
              .input('source', sql.NVarChar(128), 'task-reminder:' + occurrenceId)
              .input('text', sql.NVarChar(sql.MAX), input.reminderChatText ?? 'Reminder: ' + input.title)
              .input('metadata', sql.NVarChar(sql.MAX), JSON.stringify({ reminderItemId: occurrenceId })),
            `IF NOT EXISTS (SELECT 1 FROM dbo.messages WHERE source_item_id = @source AND role = N'jarvis')
              BEGIN
                DECLARE @session bigint;
                SELECT TOP (1) @session = s.id FROM dbo.jarvis_sessions s
                  OUTER APPLY (SELECT TOP (1) m.id FROM dbo.messages m WHERE m.jarvis_session_id = s.id ORDER BY m.id DESC) latest
                  WHERE s.channel = N'chat' AND NOT EXISTS (SELECT 1 FROM dbo.session_runtime_tests r WHERE r.jarvis_session_id = s.id)
                  ORDER BY latest.id DESC, s.id DESC;
                IF @session IS NULL
                BEGIN
                  INSERT dbo.jarvis_sessions (channel, language) VALUES (N'chat', N'en');
                  SET @session = CONVERT(bigint, SCOPE_IDENTITY());
                END;
                INSERT dbo.messages (jarvis_session_id, role, text, language, interrupted, source_item_id, metadata)
                  VALUES (@session, N'jarvis', @text, N'en', 0, @source, @metadata);
                SELECT 1 AS stored;
              END;`);
            newMessage = result.recordset?.[0]?.stored === 1;
          }
          if (input.adoptDatedInboxKey) {
            await query(new sql.Request(transaction)
              .input('owner', sql.UniqueIdentifier, owner)
              .input('key', sql.NVarChar(64), input.dedupeKey)
              .input('id', sql.UniqueIdentifier, id),
              `UPDATE dbo.proactive_items SET state = N'dismissed'
                WHERE owner_object_id = @owner AND kind = N'finding' AND id <> @id
                  AND state <> N'dismissed' AND ${datedKey};`);
          }
          check();
          await fencePiCommit(transaction, owner);
          await transaction.commit();
          if (newMessage) {
            try { announceChat?.(); } catch { /* History retains the committed reminder on reconnect. */ }
          }
          return mapItem(row);
        } catch (error) {
          try { await transaction.rollback(); } catch { /* Preserve the store failure. */ }
          throw error;
        } finally {
          guard?.signal.removeEventListener('abort', cancel);
        }
      },
      async markTodoAdded(itemIds: readonly string[]) {
        if (itemIds.length === 0) return;
        await pool.request()
          .input('owner', sql.UniqueIdentifier, owner)
          .input('ids', sql.NVarChar(sql.MAX), JSON.stringify(itemIds))
          .query(`UPDATE item SET todo_added = 1
            FROM dbo.proactive_items AS item
            INNER JOIN OPENJSON(@ids) WITH (id uniqueidentifier '$') AS requested ON requested.id = item.id
            WHERE item.owner_object_id = @owner AND item.kind = N'finding';`);
      },
      async renameEvidenceTaskPaths(moves: readonly { readonly from: string; readonly to: string }[]) {
        if (moves.length === 0) return 0;
        const transaction = new sql.Transaction(pool);
        await transaction.begin();
        try {
          const updated = await renameTaskEvidence(transaction, owner, moves);
          await transaction.commit();
          return updated;
        } catch (error) {
          try { await transaction.rollback(); } catch { /* Preserve the store failure. */ }
          throw error;
        }
      },
    },
    runs: {
      async acquireWorker(token) {
        const { rowsAffected } = await pool.request()
          .input('owner', sql.UniqueIdentifier, owner).input('token', sql.UniqueIdentifier, token)
          .input('duration', sql.Int, RUN_LEASE_MS)
          .query(`MERGE dbo.pi_worker WITH (HOLDLOCK) AS w
            USING (SELECT @owner AS owner_object_id) AS incoming ON w.owner_object_id = incoming.owner_object_id
            WHEN MATCHED AND w.lease_until <= SYSUTCDATETIME() THEN
              UPDATE SET token = @token, lease_until = DATEADD(millisecond, @duration, SYSUTCDATETIME())
            WHEN NOT MATCHED THEN INSERT (owner_object_id, token, lease_until)
              VALUES (@owner, @token, DATEADD(millisecond, @duration, SYSUTCDATETIME()));`);
        return rowsAffected[0] === 1;
      },
      async renewWorker(token) {
        const { rowsAffected } = await pool.request()
          .input('owner', sql.UniqueIdentifier, owner).input('token', sql.UniqueIdentifier, token)
          .input('duration', sql.Int, RUN_LEASE_MS)
          .query(`UPDATE dbo.pi_worker SET lease_until = DATEADD(millisecond, @duration, SYSUTCDATETIME())
            WHERE owner_object_id = @owner AND token = @token AND lease_until > SYSUTCDATETIME();`);
        return rowsAffected[0] === 1;
      },
      async releaseWorker(token) {
        await pool.request().input('owner', sql.UniqueIdentifier, owner).input('token', sql.UniqueIdentifier, token)
          .query('DELETE dbo.pi_worker WHERE owner_object_id = @owner AND token = @token;');
      },
      async workerBusy() {
        const { recordset } = await pool.request().input('owner', sql.UniqueIdentifier, owner)
          .query('SELECT 1 AS busy FROM dbo.pi_worker WHERE owner_object_id = @owner AND lease_until > SYSUTCDATETIME();');
        return recordset.length > 0;
      },
      async claim({ trigger, slot, now, preparing = false }) {
        const transaction = new sql.Transaction(pool);
        await transaction.begin();
        try {
          const slotAlt = slot === null ? null : briefingSlotAliases(slot).find((alias) => alias !== slot) ?? null;
          const request = new sql.Request(transaction)
            .input('owner', sql.UniqueIdentifier, owner)
            .input('slot', sql.NVarChar(16), slot)
            .input('slotAlt', sql.NVarChar(16), slotAlt)
            .input('phase', sql.NVarChar(64), preparing && slot ? 'preparing' : null)
            .input('trigger', sql.NVarChar(16), trigger)
            .input('id', sql.UniqueIdentifier, randomUUID())
            .input('now', sql.DateTime2, now)
            .input('dayStart', sql.DateTime2, copenhagenDayStart(now))
            .input('lease', sql.DateTime2, new Date(now.getTime() + RUN_LEASE_MS))
            .input('released', sql.NVarChar(64), RELEASED_RUN_REASON);
          const { recordset } = await request.query<RunRow>(`DECLARE @lockResult int;
            DECLARE @lockResource nvarchar(255) = CONCAT(N'jarvis.proactive.runs:', LOWER(CONVERT(nvarchar(36), @owner)));
            EXEC @lockResult = sys.sp_getapplock @Resource = @lockResource, @LockMode = 'Exclusive',
              @LockOwner = 'Transaction', @LockTimeout = 10000;
            IF @lockResult < 0 THROW 51001, 'Could not acquire proactive run claim lock', 1;
            DECLARE @expired TABLE (slot_key nvarchar(16), reason nvarchar(64));
            UPDATE dbo.proactive_runs WITH (UPDLOCK, HOLDLOCK)
              SET status = IIF(reason = N'preparing', N'skipped', N'failed'),
                reason = IIF(reason = N'preparing', @released, N'lease_lost'), finished_at = @now,
                claim_generation = claim_generation + 1
              OUTPUT inserted.slot_key, inserted.reason INTO @expired
              WHERE owner_object_id = @owner AND status = N'running' AND lease_until <= @now;
            IF EXISTS (SELECT 1 FROM @expired WHERE reason = @released AND slot_key = @slot)
              OR EXISTS (SELECT 1 FROM dbo.proactive_runs WITH (UPDLOCK, HOLDLOCK)
              WHERE owner_object_id = @owner AND status = N'running' AND lease_until > @now)
              SELECT CAST(NULL AS uniqueidentifier) AS id, CAST(NULL AS nvarchar(16)) AS [trigger],
                CAST(NULL AS nvarchar(16)) AS slot_key, CAST(NULL AS nvarchar(16)) AS status,
                CAST(NULL AS nvarchar(64)) AS reason, CAST(NULL AS datetime2) AS started_at,
                CAST(NULL AS datetime2) AS finished_at, CAST(NULL AS int) AS finding_count,
                CAST(NULL AS bigint) AS claim_generation;
            ELSE IF @slot IS NOT NULL AND EXISTS (SELECT 1 FROM dbo.proactive_runs WITH (UPDLOCK, HOLDLOCK)
              WHERE owner_object_id = @owner AND (slot_key = @slot OR (@slotAlt IS NOT NULL AND slot_key = @slotAlt))
                AND NOT (status = N'skipped' AND ISNULL(reason, N'') = @released))
              SELECT CAST(NULL AS uniqueidentifier) AS id, CAST(NULL AS nvarchar(16)) AS [trigger],
                CAST(NULL AS nvarchar(16)) AS slot_key, CAST(NULL AS nvarchar(16)) AS status,
                CAST(NULL AS nvarchar(64)) AS reason, CAST(NULL AS datetime2) AS started_at,
                CAST(NULL AS datetime2) AS finished_at, CAST(NULL AS int) AS finding_count,
                CAST(NULL AS bigint) AS claim_generation;
            -- Only released rows are left for this slot: write one again, because a slot has one row for good.
            ELSE IF @slot IS NOT NULL AND EXISTS (SELECT 1 FROM dbo.proactive_runs WITH (UPDLOCK, HOLDLOCK)
              WHERE owner_object_id = @owner AND (slot_key = @slot OR (@slotAlt IS NOT NULL AND slot_key = @slotAlt)))
              UPDATE TOP (1) dbo.proactive_runs SET [trigger] = @trigger, status = N'running', reason = @phase,
                started_at = @now, finished_at = NULL, finding_count = 0, lease_until = @lease,
                claim_generation = claim_generation + 1
              OUTPUT inserted.id, inserted.[trigger], inserted.slot_key, inserted.status, inserted.reason,
                inserted.started_at, inserted.finished_at, inserted.finding_count, inserted.claim_generation
              WHERE owner_object_id = @owner AND (slot_key = @slot OR (@slotAlt IS NOT NULL AND slot_key = @slotAlt));
            ELSE IF @trigger = N'manual' AND (
              EXISTS (SELECT 1 FROM dbo.proactive_runs WHERE owner_object_id = @owner
                AND [trigger] = N'manual' AND started_at > DATEADD(minute, -5, @now)
                AND NOT (status = N'skipped' AND ISNULL(reason, N'') = @released))
              OR (SELECT COUNT(*) FROM dbo.proactive_runs WHERE owner_object_id = @owner
                AND [trigger] = N'manual' AND started_at >= @dayStart
                AND NOT (status = N'skipped' AND ISNULL(reason, N'') = @released)) >= 6)
              SELECT CAST(NULL AS uniqueidentifier) AS id, CAST(NULL AS nvarchar(16)) AS [trigger],
                CAST(NULL AS nvarchar(16)) AS slot_key, CAST(NULL AS nvarchar(16)) AS status,
                CAST(NULL AS nvarchar(64)) AS reason, CAST(NULL AS datetime2) AS started_at,
                CAST(NULL AS datetime2) AS finished_at, CAST(NULL AS int) AS finding_count,
                CAST(NULL AS bigint) AS claim_generation;
            ELSE
              INSERT dbo.proactive_runs
                (id, owner_object_id, [trigger], slot_key, status, reason, started_at, finding_count, lease_until, claim_generation)
              OUTPUT inserted.id, inserted.[trigger], inserted.slot_key, inserted.status, inserted.reason,
                inserted.started_at, inserted.finished_at, inserted.finding_count, inserted.claim_generation
              VALUES (@id, @owner, @trigger, @slot, N'running', @phase, @now, 0, @lease, 1);`);
          await transaction.commit();
          const row = recordset[0];
          return row?.id ? { run: mapRun(row), generation: Number(row.claim_generation) } : null;
        } catch (error) {
          try { await transaction.rollback(); } catch { /* Preserve the store failure. */ }
          throw error;
        }
      },
      async beginWake(id, generation, now) {
        const { rowsAffected } = await pool.request()
          .input('owner', sql.UniqueIdentifier, owner)
          .input('id', sql.UniqueIdentifier, id)
          .input('generation', sql.BigInt, generation)
          .input('now', sql.DateTime2, now)
          .query(`UPDATE dbo.proactive_runs SET reason = NULL
            WHERE owner_object_id = @owner AND id = @id AND status = N'running' AND claim_generation = @generation
              AND lease_until > @now;`);
        return rowsAffected[0] === 1;
      },
      async ownsRun(id, generation, now) {
        const { recordset } = await pool.request()
          .input('owner', sql.UniqueIdentifier, owner)
          .input('id', sql.UniqueIdentifier, id)
          .input('generation', sql.BigInt, generation)
          .input('now', sql.DateTime2, now)
          .query(`SELECT 1 AS held FROM dbo.proactive_runs
            WHERE owner_object_id = @owner AND id = @id AND status = N'running' AND claim_generation = @generation
              AND lease_until > @now;`);
        return recordset.length === 1;
      },
      async heartbeat(id, generation, now) {
        const { rowsAffected } = await pool.request()
          .input('owner', sql.UniqueIdentifier, owner)
          .input('id', sql.UniqueIdentifier, id)
          .input('generation', sql.BigInt, generation)
          .input('now', sql.DateTime2, now)
          .input('lease', sql.DateTime2, new Date(now.getTime() + RUN_LEASE_MS))
          .query(`UPDATE dbo.proactive_runs SET lease_until = @lease
            WHERE owner_object_id = @owner AND id = @id AND status = N'running' AND claim_generation = @generation
              AND lease_until > @now;`);
        return (rowsAffected[0] ?? 0) === 1;
      },
      async finish(id, generation, status, reason, findingCount, finishedAt, freeReclaimed = false, review = false) {
        const request = pool.request()
          .input('owner', sql.UniqueIdentifier, owner)
          .input('id', sql.UniqueIdentifier, id)
          .input('generation', sql.BigInt, generation)
          .input('status', sql.NVarChar(16), status)
          .input('reason', sql.NVarChar(64), reason)
          .input('findingCount', sql.Int, findingCount)
          .input('finishedAt', sql.DateTime2, finishedAt)
          .input('free', sql.Bit, freeReclaimed && status === 'skipped' && reason === RELEASED_RUN_REASON)
          .input('review', sql.Bit, review && status === 'done');
        const statement = `UPDATE dbo.proactive_runs SET
              inbox_review_deferrals = CASE WHEN @review = 1 AND lease_until > @finishedAt THEN 0 END,
              status = CASE WHEN @status = N'done' AND lease_until <= @finishedAt THEN N'failed' ELSE @status END,
              reason = CASE WHEN @status = N'done' AND lease_until <= @finishedAt THEN N'claim_lost' ELSE @reason END,
              finding_count = @findingCount, finished_at = @finishedAt
            OUTPUT inserted.status
            WHERE owner_object_id = @owner AND id = @id AND ((status = N'running' AND claim_generation = @generation)
              OR (@free = 1 AND status = N'failed' AND reason IN (N'lease_lost', N'interrupted_by_restart')
                AND claim_generation = @generation + 1));`;
        const { recordset } = await request.query<{ status: string }>(review ? fencedPiStatement(request, statement, owner) : statement);
        return recordset[0]?.status === status;
      },
      async takeReview(token, runId) {
        const request = pool.request().input('owner', sql.UniqueIdentifier, owner).input('run', sql.UniqueIdentifier, runId ?? null)
          .input('token', sql.UniqueIdentifier, token);
        const result = await request.query<{ runId: string; trigger: RunSummary['trigger'] }>(fencedPiStatement(request, `
          ;WITH pending AS (SELECT TOP (1) * FROM dbo.proactive_runs WITH (UPDLOCK, HOLDLOCK)
            WHERE owner_object_id = @owner AND status = 'done' AND inbox_review_deferrals < 3
              AND (inbox_review_claim IS NULL OR inbox_review_claim = @token) AND (@run IS NULL OR id = @run)
            ORDER BY CASE WHEN inbox_review_claim = @token THEN 0 ELSE 1 END, inbox_review_deferrals, finished_at, id)
          UPDATE pending SET inbox_review_claim = @token
          OUTPUT LOWER(CONVERT(char(36), inserted.id)) AS runId, inserted.[trigger];`, owner));
        return result.recordset[0];
      },
      async finishReview(token, runId, deferred) {
        const request = pool.request().input('owner', sql.UniqueIdentifier, owner).input('run', sql.UniqueIdentifier, runId)
          .input('token', sql.UniqueIdentifier, token).input('deferred', sql.Bit, deferred);
        await request.query(fencedPiStatement(request, `UPDATE dbo.proactive_runs SET inbox_review_claim = NULL,
            inbox_review_deferrals = CASE WHEN @deferred = 1 THEN inbox_review_deferrals + 1 END
          WHERE owner_object_id = @owner AND id = @run AND inbox_review_claim = @token;`, owner));
      },
      async latest() {
        const { recordset } = await databaseReadRequest(pool)
          .input('owner', sql.UniqueIdentifier, owner)
          .query<RunRow>(`SELECT TOP (1) id, [trigger], slot_key, status, reason, started_at,
            finished_at, finding_count, claim_generation
            FROM dbo.proactive_runs WHERE owner_object_id = @owner ORDER BY started_at DESC, id DESC;`);
        return recordset[0] ? mapRun(recordset[0]) : null;
      },
      async running(now) {
        const { recordset } = await databaseReadRequest(pool)
          .input('owner', sql.UniqueIdentifier, owner)
          .input('now', sql.DateTime2, now)
          .query<RunRow>(`SELECT TOP (1) id, [trigger], slot_key, status, reason, started_at,
            finished_at, finding_count, claim_generation
            FROM dbo.proactive_runs WHERE owner_object_id = @owner AND status = N'running'
              AND lease_until > @now ORDER BY started_at DESC, id DESC;`);
        return recordset[0] ? mapRun(recordset[0]) : null;
      },
      async list(limit) {
        const { recordset } = await databaseReadRequest(pool)
          .input('owner', sql.UniqueIdentifier, owner)
          .input('limit', sql.Int, limit)
          .query<RunRow>(`SELECT TOP (@limit) id, [trigger], slot_key, status, reason, started_at,
            finished_at, finding_count, claim_generation
            FROM dbo.proactive_runs WHERE owner_object_id = @owner ORDER BY started_at DESC, id DESC;`);
        return recordset.map(mapRun);
      },
      async countManualSince(since) {
        const { recordset } = await databaseReadRequest(pool)
          .input('owner', sql.UniqueIdentifier, owner)
          .input('since', sql.DateTime2, since)
          .input('released', sql.NVarChar(64), RELEASED_RUN_REASON)
          .query<{ count: number }>(`SELECT COUNT(*) AS count FROM dbo.proactive_runs
            WHERE owner_object_id = @owner AND [trigger] = N'manual' AND started_at >= @since
              AND NOT (status = N'skipped' AND ISNULL(reason, N'') = @released);`);
        return recordset[0]?.count ?? 0;
      },
      async markInterruptedOnStartup(now = new Date()) {
        // Only an expired lease is provably abandoned: during a rollout the previous revision can still be running a valid one.
        const { rowsAffected } = await pool.request()
          .input('owner', sql.UniqueIdentifier, owner)
          .input('now', sql.DateTime2, now)
          .input('released', sql.NVarChar(64), RELEASED_RUN_REASON)
          .query(`UPDATE dbo.proactive_runs SET status = IIF(reason = N'preparing', N'skipped', N'failed'),
            reason = IIF(reason = N'preparing', @released, N'interrupted_by_restart'),
            finished_at = @now, claim_generation = claim_generation + 1
            WHERE owner_object_id = @owner AND status = N'running' AND lease_until <= @now;`);
        return rowsAffected[0] ?? 0;
      },
    },
    sources: {
      async list(signal) {
        const { recordset } = await cancellable(databaseReadRequest(pool)
          .input('owner', sql.UniqueIdentifier, owner), signal, request => request.query<{
            source_id: SourceId;
            state: SourceStatus['state'];
            reason: string | null;
            observed_at: Date | string;
            verified_at: Date | string;
            invalidated_at: Date | string | null;
          }>(
            `SELECT source_id, state, reason, observed_at, verified_at, invalidated_at
              FROM dbo.proactive_source_status WHERE owner_object_id = @owner;`));
        return recordset.map((row) => ({
          id: row.source_id,
          label: sourceLabels[row.source_id],
          enabled: true,
          state: row.state,
          reason: row.reason,
          observedAt: iso(row.observed_at),
          verifiedAt: iso(row.verified_at),
          invalidatedAt: row.invalidated_at ? iso(row.invalidated_at) : null,
        }));
      },
      async upsert(status, xStreamHolder) {
        const verifiedAt = status.verifiedAt ?? status.observedAt ?? new Date().toISOString();
        const request = pool.request()
          .input('owner', sql.UniqueIdentifier, owner)
          .input('source', sql.NVarChar(16), status.id)
          .input('state', sql.NVarChar(16), status.state)
          .input('reason', sql.NVarChar(64), status.reason)
          .input('observedAt', sql.DateTime2, status.observedAt ? new Date(status.observedAt) : new Date())
          .input('verifiedAt', sql.DateTime2, new Date(verifiedAt));
        // Only the stream depends on settings. Hold its lease lock through the status write.
        let guard = '';
        if (xStreamHolder !== undefined) {
          request.input('holder', sql.NVarChar(36), xStreamHolder)
            .input('checkpoint', sql.NVarChar(128), X_STREAM_CHECKPOINT_KEY);
          guard = `WHERE EXISTS (SELECT 1 FROM dbo.settings WITH (HOLDLOCK)
            WHERE scope = N'global' AND [key] = @checkpoint AND JSON_VALUE(value, '$.holder') = @holder
              AND updated_at >= DATEADD(second, -40, SYSUTCDATETIME()))`;
        }
        await request.query(`MERGE dbo.proactive_source_status WITH (HOLDLOCK) AS target
            USING (SELECT @owner AS owner_object_id, @source AS source_id ${guard}) AS source
            ON target.owner_object_id = source.owner_object_id AND target.source_id = source.source_id
            WHEN MATCHED AND @verifiedAt >= target.verified_at THEN UPDATE
              SET state = CASE WHEN target.invalidated_at IS NULL OR @verifiedAt > target.invalidated_at
                  THEN @state ELSE N'stale' END,
                reason = CASE WHEN target.invalidated_at IS NULL OR @verifiedAt > target.invalidated_at
                  THEN @reason ELSE N'observation_not_newer_than_source_invalidation' END,
                observed_at = @observedAt, verified_at = @verifiedAt
            WHEN NOT MATCHED THEN INSERT (
              owner_object_id, source_id, state, reason, observed_at, verified_at
            ) VALUES (@owner, @source, @state, @reason, @observedAt, @verifiedAt);`);
      },
    },
    spend: {
      reserveSpend, releaseSpend, recoverSpend, rehearsalTotals,
      async record(input) {
        if ((input.kind === 'rehearsal' || input.kind === 'scoring' || (input.kind === 'turn' && !input.wake)) && await settle(input)) return;
        const transaction = new sql.Transaction(pool);
        try {
          await transaction.begin();
          await new sql.Request(transaction)
            .input('id', sql.UniqueIdentifier, randomUUID())
            .input('owner', sql.UniqueIdentifier, owner)
            .input('run', sql.UniqueIdentifier, input.runId)
            .input('month', sql.Char(7), input.month)
            .input('judgmentCached', sql.Int, input.judgmentCache?.cachedTokens ?? null)
            .input('judgmentWrites', sql.Int, input.judgmentCache?.cacheWriteTokens ?? null)
            .input('cached', sql.Int, input.cache?.cachedTokens ?? null)
            .input('cacheWrites', sql.Int, input.cache?.cacheWriteTokens ?? null)
            .input('estimatedInput', sql.Bit, input.estimatedInput ?? (input.cache ? false : null))
            .input('inputTokens', sql.Int, input.inputTokens)
            .input('outputTokens', sql.Int, input.outputTokens)
            .input('estimated', sql.Decimal(9, 4), input.estimatedDkk)
            .input('capCharge', sql.Decimal(12, 6), input.capAccountedDkk ?? input.estimatedDkk)
            .input('capOverride', sql.Decimal(12, 6), input.capAccountedDkk !== input.estimatedDkk ? input.capAccountedDkk ?? null : null)
            .input('createdAt', sql.DateTime2, input.createdAt)
            .input('kind', sql.VarChar(16), input.kind ?? 'turn')
            .input('wake', sql.NVarChar(sql.MAX), input.wake ? JSON.stringify(input.wake) : null)
            .query(`DECLARE @lockResult int;
              -- The owner's background slot lock comes first, as in wake admission and Home runs. Settlement locks the batch
              -- row and then the spend rows, the reverse of the order they take them in, so without it a settlement and a
              -- Home claim for the same owner could each wait on the other.
              DECLARE @slot nvarchar(255) = CONCAT(N'jarvis.pi.background:', LOWER(CONVERT(nvarchar(36), @owner)));
              EXEC @lockResult = sys.sp_getapplock @Resource = @slot, @LockMode = 'Exclusive',
                @LockOwner = 'Transaction', @LockTimeout = 10000;
              IF @lockResult < 0 THROW 51001, 'Could not acquire PI background slot lock', 1;
              DECLARE @resource nvarchar(255) = CONCAT(
                N'jarvis.proactive.spend:', LOWER(CONVERT(nvarchar(36), @owner)), N':',
                LOWER(CONVERT(nvarchar(36), @run))
              );
              EXEC @lockResult = sys.sp_getapplock @Resource = @resource, @LockMode = 'Exclusive',
                @LockOwner = 'Transaction', @LockTimeout = 10000;
              IF @lockResult < 0 THROW 51001, 'Could not acquire proactive spend lock', 1;

              -- One recorder per run holds the lock above, so a plain read finds an earlier recording without range locks,
              -- which would otherwise span neighbouring owners' spend rows and deadlock with their admission reads.
              -- The spend row is written before the batch row is locked, the order admission and Home runs read them in.
              IF NOT EXISTS (
                SELECT 1 FROM dbo.proactive_spend WHERE owner_object_id = @owner AND run_id = @run
              )
                INSERT dbo.proactive_spend (
                  id, owner_object_id, run_id, month_key, input_tokens, output_tokens, estimated_dkk, created_at, kind,
                  cached_tokens, cache_write_tokens, estimated_input, cap_charge_dkk, judgment_cached_tokens, judgment_cache_write_tokens
                ) VALUES (@id, @owner, @run, @month, @inputTokens, @outputTokens, @estimated, @createdAt, @kind,
                  @cached, @cacheWrites, @estimatedInput, @capOverride, @judgmentCached, @judgmentWrites);
              SELECT id FROM dbo.proactive_event_batches WITH (UPDLOCK, HOLDLOCK)
                WHERE owner_object_id = @owner AND id = @run;

              -- The batch settles the reservation once. The spend row remains the reportable estimate.
              -- A later replay cannot replace either the original cost or its cap charge.
              UPDATE dbo.proactive_event_batches
                SET actual_dkk = @capCharge, reconciled_at = @createdAt,
                  wake_log_json = CASE WHEN DATALENGTH(@wake) <= 4096 AND ISJSON(@wake) = 1 THEN @wake END
                WHERE owner_object_id = @owner AND id = @run AND actual_dkk IS NULL;`);
          await transaction.commit();
        } catch (error) {
          try { await transaction.rollback(); } catch { /* Preserve the spend recording failure. */ }
          throw error;
        }
      },
      async monthTotal(month, view) {
        const { recordset } = await databaseReadRequest(pool)
          .input('owner', sql.UniqueIdentifier, owner)
          .input('month', sql.Char(7), month)
          .query<{ total: number | null }>(view === 'reported'
            ? `SELECT SUM(estimated_dkk) AS total FROM dbo.pi_budget_spend WITH (HOLDLOCK)
                WHERE owner_object_id = @owner AND month_key = @month
                  AND NOT (kind = 'home' AND input_tokens = 0 AND output_tokens = 0);`
            : `SELECT SUM(COALESCE(b.actual_dkk, s.cap_charge_dkk, s.estimated_dkk)) AS total FROM dbo.pi_budget_spend s WITH (HOLDLOCK)
                LEFT JOIN dbo.proactive_event_batches b ON b.owner_object_id = s.owner_object_id AND b.id = s.run_id
                WHERE s.owner_object_id = @owner AND s.month_key = @month;`);
        return recordset[0]?.total ?? 0;
      },
      async monthTotalOfKind(month, kind) {
        const { recordset } = await databaseReadRequest(pool)
          .input('owner', sql.UniqueIdentifier, owner)
          .input('month', sql.Char(7), month)
          .input('kind', sql.VarChar(16), kind)
          .query<{ total: number | null }>(`SELECT SUM(estimated_dkk) AS total FROM dbo.pi_budget_spend WITH (HOLDLOCK)
            WHERE owner_object_id = @owner AND month_key = @month AND kind = @kind;`);
        return recordset[0]?.total ?? 0;
      },
      dayTotals: (month, dayStart) => readDayTotals(databaseReadRequest(pool), owner, month, dayStart),
    },
    priorities: createSqlPriorityPolicyStore(pool, owner),
  };
}
